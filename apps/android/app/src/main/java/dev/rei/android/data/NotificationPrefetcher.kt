package dev.rei.android.data

import dev.rei.android.data.offline.OfflineReadCache
import dev.rei.android.di.AppDispatchers
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withTimeoutOrNull

/** A notified chat snapshot fetched ahead of tap, paired with optional trace runs for Detail mode. */
data class PrefetchedChat(
    val serverUrl: String,
    val sessionId: String,
    val detail: SessionDetail,
    val trace: TracePage? = null,
    /** Timestamp recorded before the HTTP request began, preventing slower prefetches from overwriting fresher live SSE. */
    val startedAt: Long,
    val fetchedAt: Long,
)

/**
 * Prefetches notified chat sessions in parallel (`session` + `trace`), persists the transcript to [OfflineReadCache],
 * and keeps coalesced in-memory state so tapping a notification renders immediately even mid-flight or on warm return.
 */
class NotificationPrefetcher(
    private val scope: CoroutineScope,
    private val offlineStore: OfflineReadCache,
    private val apiProvider: () -> ReiApi?,
    private val credentials: CredentialsGateway,
    private val apiFactory: (serverUrl: String, token: String?) -> ReiApi = { url, token -> ReiApi(url, token) },
    private val dispatchers: AppDispatchers = AppDispatchers(),
    private val clock: () -> Long = System::currentTimeMillis,
    private val timeoutMs: Long = DefaultTimeoutMs,
    private val traceGraceMs: Long = DefaultTraceGraceMs,
    private val ttlMs: Long = DefaultTtlMs,
) {
    private data class InFlight(
        val serverUrl: String?,
        val messageId: String?,
        val deferred: Deferred<PrefetchedChat?>,
    )

    private val updatesFlow = MutableSharedFlow<PrefetchedChat>(extraBufferCapacity = 16)
    val updates: SharedFlow<PrefetchedChat> = updatesFlow.asSharedFlow()

    private val latest = ConcurrentHashMap<String, PrefetchedChat>()
    private val lock = Any()
    private val inFlight = HashMap<String, InFlight>()

    fun peek(sessionId: String, serverUrl: String): PrefetchedChat? {
        val entry = latest[sessionId] ?: return null
        if (entry.serverUrl != serverUrl) return null
        if (clock() - entry.fetchedAt > ttlMs) {
            latest.remove(sessionId, entry)
            return null
        }
        return entry
    }

    fun invalidateOlderThan(sessionId: String, timestampMs: Long) {
        latest.computeIfPresent(sessionId) { _, entry ->
            if (entry.startedAt < timestampMs) null else entry
        }
    }

    fun clear() {
        latest.clear()
        val active = synchronized(lock) {
            val copy = inFlight.values.map { it.deferred }
            inFlight.clear()
            copy
        }
        active.forEach { it.cancel() }
    }

    suspend fun awaitInFlight(sessionId: String, serverUrl: String): PrefetchedChat? {
        val deferred = synchronized(lock) {
            inFlight[sessionId]?.takeIf { it.serverUrl == null || it.serverUrl == serverUrl }?.deferred
        } ?: return null
        return awaitDeferred(deferred)
    }

    suspend fun prefetch(
        sessionId: String,
        messageId: String? = null,
        expectedServerUrl: String? = null,
        savedConnection: SavedConnection? = null,
    ): PrefetchedChat? {
        if (sessionId.isBlank()) return null
        val (deferred, superseded) = synchronized(lock) {
            val existing = inFlight[sessionId]
            if (existing != null && existing.deferred.isActive) {
                if (existing.messageId == messageId && (expectedServerUrl == null || existing.serverUrl == expectedServerUrl)) {
                    return@synchronized existing.deferred to null
                }
            }
            val next = scope.async(dispatchers.io) {
                executePrefetch(sessionId, expectedServerUrl, savedConnection)
            }
            val entry = InFlight(expectedServerUrl ?: savedConnection?.serverUrl, messageId, next)
            inFlight[sessionId] = entry
            next.invokeOnCompletion {
                synchronized(lock) {
                    if (inFlight[sessionId] === entry) inFlight.remove(sessionId)
                }
            }
            next to existing?.deferred
        }
        superseded?.cancel()
        return awaitDeferred(deferred)
    }

    private suspend fun awaitDeferred(deferred: Deferred<PrefetchedChat?>): PrefetchedChat? = try {
        deferred.await()
    } catch (failure: CancellationException) {
        if (!currentCoroutineContext().isActive) throw failure
        null
    } catch (_: Exception) {
        null
    }

    private suspend fun executePrefetch(
        sessionId: String,
        expectedServerUrl: String?,
        savedConnection: SavedConnection?,
    ): PrefetchedChat? = withTimeoutOrNull(timeoutMs) {
        suspendRunCatching {
            val active = apiProvider()?.takeIf { expectedServerUrl == null || it.serverUrl == expectedServerUrl }
            val api = if (active != null) {
                active
            } else {
                val saved = savedConnection ?: credentials.load() ?: return@suspendRunCatching null
                val token = saved.token ?: return@suspendRunCatching null
                if (expectedServerUrl != null && saved.serverUrl != expectedServerUrl) return@suspendRunCatching null
                apiFactory(saved.serverUrl, token)
            }
            val startedAt = clock()
            coroutineScope {
                val detailDeferred = async(dispatchers.io) { api.session(sessionId) }
                val traceDeferred = async(dispatchers.io) {
                    suspendRunCatching { api.trace(sessionId) }.getOrNull()
                }
                val detail = detailDeferred.await()
                if (!matchesAccount(api.serverUrl)) {
                    traceDeferred.cancel()
                    return@coroutineScope null
                }
                runCatching {
                    offlineStore.upsertCachedSession(detail.session)
                    offlineStore.cacheChatTranscript(sessionId, detail.before, detail.messages)
                }
                if (traceDeferred.isCompleted) {
                    val trace = traceDeferred.await()
                    val entry = PrefetchedChat(api.serverUrl, sessionId, detail, trace, startedAt, clock())
                    putLatest(entry)
                    updatesFlow.tryEmit(entry)
                    entry
                } else {
                    val initial = PrefetchedChat(api.serverUrl, sessionId, detail, trace = null, startedAt, clock())
                    putLatest(initial)
                    updatesFlow.tryEmit(initial)
                    val trace = withTimeoutOrNull(traceGraceMs) { traceDeferred.await() }
                    if (traceDeferred.isActive) traceDeferred.cancel()
                    if (trace != null && matchesAccount(api.serverUrl)) {
                        val withTrace = initial.copy(trace = trace, fetchedAt = clock())
                        val updated = latest.computeIfPresent(sessionId) { _, current ->
                            if (current.serverUrl == api.serverUrl && current.startedAt == startedAt) withTrace else current
                        }
                        if (updated === withTrace) {
                            updatesFlow.tryEmit(withTrace)
                            withTrace
                        } else {
                            initial
                        }
                    } else {
                        initial
                    }
                }
            }
        }.getOrNull()
    }

    private fun matchesAccount(serverUrl: String): Boolean {
        val active = apiProvider()
        if (active != null) return active.serverUrl == serverUrl
        return credentials.load()?.let { it.token != null && it.serverUrl == serverUrl } == true
    }

    private fun putLatest(entry: PrefetchedChat) {
        val now = clock()
        latest.compute(entry.sessionId) { _, existing ->
            if (existing != null && existing.serverUrl == entry.serverUrl && existing.startedAt > entry.startedAt) {
                existing
            } else {
                entry
            }
        }
        if (latest.size > MaxInMemoryEntries) {
            latest.entries
                .filter { now - it.value.fetchedAt > ttlMs }
                .forEach { latest.remove(it.key, it.value) }
            while (latest.size > MaxInMemoryEntries) {
                val oldest = latest.entries.minByOrNull { it.value.fetchedAt } ?: break
                latest.remove(oldest.key, oldest.value)
            }
        }
    }

    companion object {
        const val DefaultTimeoutMs = 7_000L
        const val DefaultTraceGraceMs = 1_500L
        const val DefaultTtlMs = 5 * 60_000L
        private const val MaxInMemoryEntries = 16
    }
}
