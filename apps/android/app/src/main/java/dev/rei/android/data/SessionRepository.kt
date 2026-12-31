package dev.rei.android.data

import android.app.Activity
import android.content.Intent
import dev.rei.android.MessageTarget
import dev.rei.android.NotificationTarget
import dev.rei.android.R
import dev.rei.android.ReiNotifications
import dev.rei.android.authenticateWithPasskey
import dev.rei.android.di.AppDispatchers
import dev.rei.android.feature.widgets.WidgetLaunchTarget
import dev.rei.android.feature.widgets.parseWidgetLaunchIntent
import dev.rei.android.ui.HasUiText
import dev.rei.android.ui.ReiInputException
import dev.rei.android.ui.UiText
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** Auth, connection, and global-stream status exposed to the app shell and connect screen (never carries [ReiApi]). */
data class SessionState(
    val serverUrl: String = "",
    val auth: AuthState? = null,
    val signedIn: Boolean = false,
    val working: Boolean = false,
    val error: UiText? = null,
    val errorCode: String? = null,
    val upgradeRequired: Boolean = false,
    val restoring: Boolean = true,
    /** The saved credential is usable, but the server could not be reached. */
    val offline: Boolean = false,
    /** A reconnect check against the server is currently running. */
    val reconnecting: Boolean = false,
)

/** The recorded owner of local data when nothing says which server it came from. Never equal to a server's address. */
const val UnknownOwner = "unknown"

/**
 * Single source of truth for the active server connection, sign-in credentials, foreground-aware global SSE stream,
 * notification deep-link targets, and centralized 401/426 failure handling.
 */
class SessionRepository(
    private val scope: CoroutineScope,
    private val credentials: CredentialsGateway,
    private val dispatchers: AppDispatchers = AppDispatchers(),
    private val apiFactory: (serverUrl: String, token: String?) -> ReiApi = { url, token -> ReiApi(url, token) },
    private val passkeyAuthenticator: suspend (Activity, ReiApi, String) -> String? = ::authenticateWithPasskey,
    private val onSyncPush: () -> Unit = {},
    private val onSignedOut: () -> Unit = {},
    /** Called when a connection is cleared; [wipeLocal] is false for a 401/426 pause, whose queued work must survive. */
    private val onAccountCleared: suspend (wipeLocal: Boolean) -> Unit = {},
    private val onOutdated: () -> Unit = {},
    private val openNotificationIntent: suspend (Intent) -> NotificationTarget? = { null },
    private val isNotificationIntent: (Intent) -> Boolean = ReiNotifications::isOpenIntent,
    private val isNetworkAvailable: () -> Boolean = { true },
    private val onReconnected: () -> Unit = {},
    private val localOwnerServerUrl: () -> String? = { null },
    private val hasUnownedLocalData: () -> Boolean = { false },
    /**
     * Whether local data whose server was not recorded may stay for the server just signed in to. Throws when that
     * server cannot be asked.
     */
    private val mayKeepUnownedData: suspend (ReiApi) -> Boolean = { true },
    private val onBindLocalOwner: suspend (String) -> Unit = {},
    autoRestore: Boolean = true,
) {
    private val mutableState = MutableStateFlow(SessionState())
    val state: StateFlow<SessionState> = mutableState.asStateFlow()

    private val apiState = MutableStateFlow<ReiApi?>(null)
    val api: StateFlow<ReiApi?> = apiState.asStateFlow()
    val currentApi: ReiApi? get() = apiState.value

    private val foregroundState = MutableStateFlow(false)
    val inForeground: StateFlow<Boolean> = foregroundState.asStateFlow()

    private val changeNotices = MutableSharedFlow<String>(extraBufferCapacity = 16)
    val changes: SharedFlow<String> = changeNotices.asSharedFlow()

    private val globalEventsFlow = MutableSharedFlow<GlobalEvent>(extraBufferCapacity = 32)
    val globalEvents: SharedFlow<GlobalEvent> = globalEventsFlow.asSharedFlow()

    private val pendingNotificationState = MutableStateFlow<NotificationTarget?>(null)
    val pendingNotification: StateFlow<NotificationTarget?> = pendingNotificationState.asStateFlow()

    private val pendingLaunchState = MutableStateFlow<WidgetLaunchTarget?>(null)
    val pendingLaunch: StateFlow<WidgetLaunchTarget?> = pendingLaunchState.asStateFlow()

    private val resolvingNotificationState = MutableStateFlow(false)
    val resolvingNotification: StateFlow<Boolean> = resolvingNotificationState.asStateFlow()
    private var resolvingNotificationCount = 0

    private val messageTargetState = MutableStateFlow<MessageTarget?>(null)
    val messageTarget: StateFlow<MessageTarget?> = messageTargetState.asStateFlow()

    private var globalJob: Job? = null
    private var authOperation: Job? = null
    private var reconnectJob: Job? = null
    private var verifyJob: Job? = null
    private val current get() = mutableState.value

    init {
        if (autoRestore) restore()
    }

    fun restore() {
        runAuthOperation {
            try {
                val saved = withContext(dispatchers.io) { credentials.load() } ?: return@runAuthOperation
                mutableState.update { it.copy(serverUrl = saved.serverUrl) }
                val candidate = apiFactory(saved.serverUrl, saved.token)
                if (saved.token != null) {
                    if (!isNetworkAvailable()) {
                        enter(candidate, offline = true)
                    } else {
                        enter(candidate, offline = false)
                        verifyRestoredSession(candidate)
                    }
                    return@runAuthOperation
                }
                try {
                    probe(candidate, fast = true)
                } catch (failure: CancellationException) {
                    throw failure
                } catch (failure: Exception) {
                    // Record error/errorCode/upgradeRequired before clearing restoring in finally.
                    handleFailure(failure)
                }
            } finally {
                mutableState.update { it.copy(restoring = false) }
            }
        }
    }

    /**
     * Whether someone is signed in, once the saved sign-in has been read. Android may have started the app just now for
     * the caller, and until then nobody seems to be.
     */
    suspend fun awaitSignedIn(timeoutMs: Long): Boolean =
        withTimeoutOrNull(timeoutMs) { state.first { it.signedIn || !it.restoring } }?.signedIn ?: current.signedIn

    fun connect(serverUrl: String) = runAuthOperation {
        val candidate = apiFactory(serverUrl, null)
        val saved = withContext(dispatchers.io) { credentials.load() }
        val localOwner = knownOwner()
        val unownedData = withContext(dispatchers.io) {
            localOwnerServerUrl() == UnknownOwner || (localOwner == null && saved == null && hasUnownedLocalData())
        }
        // Version 0.3.1 and earlier kept queued work after a forced sign-out, but not its server. Only a server someone
        // is signed in to can tell whether it is its own, so it waits for that, however many addresses are tried first.
        if (unownedData) onBindLocalOwner(UnknownOwner)
        val switching = !unownedData && (
            (saved != null && saved.serverUrl != candidate.serverUrl) ||
                (localOwner != null && localOwner != candidate.serverUrl) ||
                (current.serverUrl.isNotBlank() && current.serverUrl != candidate.serverUrl)
            )
        val previousServerUrl = current.serverUrl
        val token = saved?.takeIf { it.serverUrl == candidate.serverUrl }?.token
        mutableState.update { it.copy(serverUrl = candidate.serverUrl, auth = null) }
        val target = if (token == null) candidate else apiFactory(candidate.serverUrl, token)
        try {
            probe(target, wipeLocalOnSuccess = switching)
        } catch (failure: CancellationException) {
            mutableState.update { if (it.serverUrl == candidate.serverUrl && !it.signedIn) it.copy(serverUrl = previousServerUrl) else it }
            throw failure
        } catch (failure: Exception) {
            if (!switching && token != null && offlineFailure(failure)) {
                enter(target, offline = true)
            } else {
                mutableState.update { if (it.serverUrl == candidate.serverUrl && !it.signedIn) it.copy(serverUrl = previousServerUrl) else it }
                throw failure
            }
        }
    }

    /** The server local data belongs to, or null when none is recorded. */
    private suspend fun knownOwner(): String? = withContext(dispatchers.io) {
        localOwnerServerUrl()?.takeIf { it.isNotBlank() && it != UnknownOwner }?.let { apiFactory(it, null).serverUrl }
    }

    /** Settles whose the local data of unknown origin is, before the new session can show or send any of it. */
    private suspend fun settleUnknownOwner(activeApi: ReiApi) {
        if (withContext(dispatchers.io) { localOwnerServerUrl() } != UnknownOwner) return
        if (!mayKeepUnownedData(activeApi)) onAccountCleared(true)
        onBindLocalOwner(activeApi.serverUrl)
    }

    private suspend fun probeParallel(candidate: ReiApi, fast: Boolean): Pair<Health, AuthState> = coroutineScope {
        val healthDeferred = async { suspendRunCatching { candidate.health(fast = fast) } }
        val authDeferred = async { suspendRunCatching { candidate.authState(fast = fast) } }
        val health = healthDeferred.await().getOrThrow()
        val auth = authDeferred.await().getOrThrow()
        health to auth
    }

    private suspend fun probe(candidate: ReiApi, wipeLocalOnSuccess: Boolean = false, fast: Boolean = false) {
        val (_, auth) = probeParallel(candidate, fast = fast)
        if (wipeLocalOnSuccess) {
            withContext(dispatchers.io) { credentials.clear() }
            onSignedOut()
            onAccountCleared(true)
        }
        if (auth.signedIn) {
            enter(candidate)
        } else {
            withContext(dispatchers.io) { credentials.save(candidate.serverUrl, null) }
            mutableState.update { it.copy(auth = auth, serverUrl = candidate.serverUrl, signedIn = false) }
        }
    }

    private fun verifyRestoredSession(candidate: ReiApi) {
        verifyJob?.cancel()
        verifyJob = scope.launch {
            try {
                val (_, auth) = probeParallel(candidate, fast = true)
                if (currentApi !== candidate) return@launch
                if (auth.signedIn) {
                    val wasOffline = current.offline
                    if (wasOffline || current.reconnecting) {
                        mutableState.update { it.copy(offline = false, reconnecting = false, error = null) }
                    }
                    if (foregroundState.value && globalJob?.isActive != true) {
                        observeGlobal(candidate)
                    }
                    if (wasOffline) onReconnected()
                } else {
                    reset(candidate.serverUrl, UiText.Resource(R.string.session_err_signed_out), wipeLocal = false)
                }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                if (currentApi !== candidate) return@launch
                val apiError = failure as? ReiApiException
                when {
                    apiError?.status == 426 -> {
                        onOutdated()
                        reset(candidate.serverUrl, apiError.uiText, errorCode = apiError.code, upgrade = true, wipeLocal = false)
                    }
                    apiError?.code == "server_outdated" -> {
                        reset(candidate.serverUrl, apiError.uiText, errorCode = apiError.code, wipeLocal = false, clearCredentials = false)
                    }
                    offlineFailure(failure) -> {
                        mutableState.update { it.copy(offline = true, reconnecting = false) }
                    }
                    else -> handleFailure(failure)
                }
            }
        }
    }

    fun signIn(password: String, code: String, deviceLabel: String) = runAuthOperation {
        val auth = current.auth ?: return@runAuthOperation
        val candidate = apiFactory(current.serverUrl, null)
        val token = if (auth.setupRequired) {
            candidate.setup(code.trim(), password, deviceLabel.trim())
        } else {
            candidate.login(password, code.trim().ifEmpty { null }, deviceLabel.trim())
        }
        saveSignedInDevice(candidate, token)
    }

    fun signInWithPasskey(activity: Activity, deviceLabel: String) = runAuthOperation {
        val candidate = apiFactory(current.serverUrl, null)
        if (current.auth?.passkeys != true) return@runAuthOperation
        val token = passkeyAuthenticator(activity, candidate, deviceLabel.trim()) ?: return@runAuthOperation
        saveSignedInDevice(candidate, token)
    }

    private suspend fun saveSignedInDevice(candidate: ReiApi, token: String) {
        val signedIn = apiFactory(candidate.serverUrl, token)
        settleUnknownOwner(signedIn)
        withContext(dispatchers.io) { credentials.save(candidate.serverUrl, token) }
        enter(signedIn)
    }

    private suspend fun enter(activeApi: ReiApi, offline: Boolean = false) {
        settleUnknownOwner(activeApi)
        val localOwner = knownOwner()
        val saved = withContext(dispatchers.io) { credentials.load() }
        val wrongOwner = (localOwner != null && localOwner != activeApi.serverUrl) ||
            (localOwner == null && saved?.serverUrl != activeApi.serverUrl && withContext(dispatchers.io) { hasUnownedLocalData() })
        if (wrongOwner) {
            onAccountCleared(true)
        }
        onBindLocalOwner(activeApi.serverUrl)
        apiState.value = activeApi
        mutableState.update {
            SessionState(
                serverUrl = activeApi.serverUrl,
                signedIn = true,
                working = it.working,
                restoring = false,
                offline = offline,
                reconnecting = false,
            )
        }
        if (foregroundState.value && !offline) {
            observeGlobal(activeApi)
        }
        onSyncPush()
    }

    fun signOut() = runAuthOperation {
        val active = currentApi ?: return@runAuthOperation
        val revoked = revoke(active)
        reset(
            active.serverUrl,
            if (!revoked) UiText.Resource(R.string.session_err_sign_out_unrevoked) else null,
        )
        if (revoked) probe(apiFactory(active.serverUrl, null))
    }

    fun disconnect() = runAuthOperation {
        val active = currentApi
        val revoked = active == null || revoke(active)
        // Going back from an address that was only tried must not drop work that may belong to another server.
        val undecided = active == null && withContext(dispatchers.io) { localOwnerServerUrl() } == UnknownOwner
        reset(
            error = if (!revoked) UiText.Resource(R.string.session_err_disconnect_unrevoked) else null,
            wipeLocal = !undecided,
        )
    }

    private suspend fun revoke(active: ReiApi): Boolean = try {
        active.logout()
        true
    } catch (failure: IOException) {
        failure is ReiApiException && failure.status == 401
    }

    private suspend fun reset(
        serverUrl: String = "",
        error: UiText? = null,
        errorCode: String? = null,
        upgrade: Boolean = false,
        wipeLocal: Boolean = true,
        clearCredentials: Boolean = true,
    ) {
        val caller = currentCoroutineContext()[Job]
        listOf(globalJob, reconnectJob, verifyJob).filter { it != caller }.forEach { it?.cancel() }
        globalJob = null
        reconnectJob = null
        verifyJob = null
        pendingNotificationState.value = null
        pendingLaunchState.value = null
        messageTargetState.value = null
        apiState.value = null
        if (!wipeLocal && serverUrl.isNotBlank()) {
            val normalized = apiFactory(serverUrl, null).serverUrl
            val existingOwner = withContext(dispatchers.io) { localOwnerServerUrl() }
            if (existingOwner.isNullOrBlank()) onBindLocalOwner(normalized)
        }
        if (clearCredentials) {
            withContext(dispatchers.io) { credentials.clear() }
            onSignedOut()
        }
        onAccountCleared(wipeLocal)
        mutableState.value = SessionState(
            serverUrl = serverUrl,
            signedIn = false,
            error = error,
            errorCode = errorCode,
            upgradeRequired = upgrade,
            restoring = false,
        )
    }

    fun foreground(visible: Boolean) {
        foregroundState.value = visible
        val active = currentApi ?: return
        if (visible) {
            onSyncPush()
            if (current.offline) {
                reconnect()
            } else if (globalJob?.isActive != true) {
                observeGlobal(active)
            }
        } else {
            // Pause the background SSE drain when the app leaves the screen; onForeground resumes it cleanly.
            globalJob?.cancel()
            globalJob = null
        }
    }

    /** Attempts to recover from offline mode, either by restarting the global stream or probing the server. */
    fun reconnect(manual: Boolean = false) {
        val activeApi = currentApi ?: return
        if (!current.signedIn || !current.offline) return
        if (globalJob?.isActive == true) {
            if (foregroundState.value && (manual || !current.reconnecting)) {
                mutableState.update { it.copy(reconnecting = true) }
                observeGlobal(activeApi)
            }
            return
        }
        if (reconnectJob?.isActive == true) return
        reconnectJob = scope.launch {
            mutableState.update { it.copy(reconnecting = true) }
            try {
                val (_, auth) = probeParallel(activeApi, fast = true)
                if (currentApi !== activeApi) return@launch
                if (auth.signedIn) {
                    mutableState.update { it.copy(offline = false, reconnecting = false, error = null) }
                    if (foregroundState.value && globalJob?.isActive != true) {
                        observeGlobal(activeApi)
                    }
                    onSyncPush()
                    onReconnected()
                } else {
                    reset(activeApi.serverUrl, UiText.Resource(R.string.session_err_signed_out), wipeLocal = false)
                }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                val status = (failure as? ReiApiException)?.status
                if (status == 426) {
                    onOutdated()
                    val message = (failure as? ReiApiException)?.uiText ?: UiText.Resource(R.string.api_err_client_outdated)
                    reset(activeApi.serverUrl, message, errorCode = (failure as? ReiApiException)?.code, upgrade = true, wipeLocal = false)
                } else {
                    mutableState.update { it.copy(offline = true, reconnecting = false) }
                }
            }
        }
    }

    fun handleLaunchIntent(intent: Intent) {
        val target = parseWidgetLaunchIntent(intent)
        if (target != null) {
            pendingLaunchState.value = target
            return
        }
        handleNotificationIntent(intent)
    }

    fun consumePendingLaunch(target: WidgetLaunchTarget) {
        pendingLaunchState.update { if (it == target) null else it }
    }

    fun handleNotificationIntent(intent: Intent) {
        if (!isNotificationIntent(intent)) return
        resolvingNotificationCount++
        resolvingNotificationState.value = true
        scope.launch {
            try {
                val target = openNotificationIntent(intent)
                if (target != null && target.sessionId.isNotBlank()) {
                    pendingNotificationState.value = target
                }
            } finally {
                resolvingNotificationCount = (resolvingNotificationCount - 1).coerceAtLeast(0)
                resolvingNotificationState.value = resolvingNotificationCount > 0
            }
        }
    }

    fun consumePendingNotification(target: NotificationTarget) {
        pendingNotificationState.update { if (it == target) null else it }
    }

    fun setMessageTarget(target: MessageTarget?) {
        messageTargetState.value = target
    }

    fun consumeMessageTarget(target: MessageTarget) {
        messageTargetState.update { if (it == target) null else it }
    }

    /** Executes an approval decision in the application scope so rotation does not cancel the HTTP mutation. */
    suspend fun decideApproval(
        approvalId: String,
        approve: Boolean,
        length: String = "once",
        hours: Int? = null,
    ): ReiApproval {
        val active = currentApi ?: throw IOException("not_connected")
        return scope.async {
            try {
                active.decideApproval(approvalId, approve, length, hours)
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                if (failure is ReiApiException && failure.status in setOf(401, 426)) {
                    reportFailure(failure)
                }
                throw failure
            }
        }.await()
    }

    fun reportFailure(failure: Exception) {
        scope.launch { handleFailure(failure) }
    }

    private fun observeGlobal(activeApi: ReiApi) {
        globalJob?.cancel()
        globalJob = scope.launch {
            try {
                activeApi.globalStream(
                    connection = { up ->
                        if (up) {
                            val wasOffline = current.offline
                            if (wasOffline || current.reconnecting) {
                                mutableState.update { it.copy(offline = false, reconnecting = false, error = null) }
                            }
                            if (wasOffline) onReconnected()
                        } else {
                            mutableState.update { it.copy(offline = true, reconnecting = false) }
                        }
                    },
                ).collect { event ->
                    if (event is GlobalEvent.Changed) {
                        changeNotices.tryEmit(event.type)
                    } else if (event is GlobalEvent.Snapshot) {
                        changeNotices.tryEmit("snapshot")
                    }
                    globalEventsFlow.emit(event)
                }
            } catch (failure: Exception) {
                handleFailure(failure)
            }
        }
    }

    /** Any failure except a real server upgrade requirement, outdated server, or malformed URL keeps a saved token offline. */
    private fun offlineFailure(failure: Exception): Boolean {
        if (failure is ReiInputException) return false
        if (failure is ReiApiException) {
            if (failure.status == 426 || failure.code == "server_outdated") return false
            return true
        }
        return true
    }

    private fun runAuthOperation(block: suspend () -> Unit) {
        verifyJob?.cancel()
        verifyJob = null
        authOperation?.cancel()
        authOperation = scope.launch {
            mutableState.update { it.copy(working = true, error = null, errorCode = null, upgradeRequired = false) }
            try {
                block()
            } catch (failure: Exception) {
                handleFailure(failure)
            } finally {
                mutableState.update { it.copy(working = false) }
            }
        }
    }

    private suspend fun handleFailure(failure: Exception) {
        if (failure is CancellationException) throw failure
        val message: UiText = when (failure) {
            is ReiApiException -> if (failure.message.isNullOrBlank()) UiText.Resource(R.string.chat_err_request) else failure.uiText
            is HasUiText -> failure.uiText
            is IllegalArgumentException, is IllegalStateException -> failure.message?.let(UiText::Literal) ?: UiText.Resource(R.string.session_err_check_address)
            is IOException -> UiText.Resource(R.string.chat_err_network)
            else -> UiText.Resource(R.string.chat_err_unreadable)
        }
        val status = (failure as? ReiApiException)?.status
        if (status == 426) onOutdated()
        if (status == 401 && currentApi != null) {
            reset(current.serverUrl, UiText.Resource(R.string.session_err_signed_out), wipeLocal = false)
        } else if (status == 426 && currentApi != null) {
            reset(current.serverUrl, message, upgrade = true, wipeLocal = false)
        } else {
            mutableState.update {
                it.copy(
                    error = message,
                    errorCode = (failure as? ReiApiException)?.code,
                    upgradeRequired = status == 426,
                )
            }
        }
    }
}
