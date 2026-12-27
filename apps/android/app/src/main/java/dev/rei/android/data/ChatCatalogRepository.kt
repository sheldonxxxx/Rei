package dev.rei.android.data

import android.content.SharedPreferences
import androidx.core.content.edit
import dev.rei.android.MessageTarget
import dev.rei.android.NotificationTarget
import dev.rei.android.chatDraftKey
import dev.rei.android.data.offline.OfflineReadCache
import dev.rei.android.di.AppDispatchers
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Live catalog of agents, sessions, approvals, browser takeovers, and the currently open chat id. */
data class ChatCatalogState(
    val sessions: List<Session> = emptyList(),
    val agents: List<ChatAgent> = emptyList(),
    val selectedAgentId: String? = null,
    val nextCursor: String? = null,
    val historyLoaded: Boolean = false,
    val sessionId: String? = null,
    val waitingApprovals: List<ReiApproval> = emptyList(),
    val takeoverSessionIds: Set<String> = emptySet(),
    val locationRequests: List<LocationRequestInfo> = emptyList(),
    val loading: Boolean = false,
    val error: String? = null,
    val removedSessionIds: Set<String> = emptySet(),
    val homeReplacements: Map<String, String> = emptyMap(),
    val homeClearPending: Set<String> = emptySet(),
) {
    internal fun availableChatId(id: String): String? {
        var next = id
        while (next in homeReplacements) next = homeReplacements.getValue(next)
        return next.takeUnless { it in removedSessionIds }
    }

    internal fun withCurrentHome(agent: ChatAgent): ChatAgent =
        agent.copy(homeSessionId = availableChatId(agent.homeSessionId) ?: agent.homeSessionId)
}

/**
 * Owns the signed-in agent and chat catalog. Catalog paging/refresh uses a dedicated [loadJob] so user actions
 * (`newChat`, `pinChat`, `renameChat`, `deleteChat`) never drop behind an in-flight list load.
 */
class ChatCatalogRepository(
    private val scope: CoroutineScope,
    private val session: SessionRepository,
    private val preferences: SharedPreferences,
    private val dispatchers: AppDispatchers = AppDispatchers(),
    private val offlineStore: OfflineReadCache? = null,
    private val prefetcher: NotificationPrefetcher? = null,
) {
    private val mutableState = MutableStateFlow(ChatCatalogState())
    val state: StateFlow<ChatCatalogState> = mutableState.asStateFlow()

    private val current get() = mutableState.value
    private var loadJob: Job? = null
    private var hydrateJob: Job? = null
    private var pendingInitialJob: Job? = null
    private var hasOpenedInitialChat = false
    private var receivedSnapshot = false
    private var hadApi = false

    init {
        scope.launch(dispatchers.main) {
            session.api.collect { api ->
                loadJob?.cancel()
                hydrateJob?.cancel()
                pendingInitialJob?.cancel()
                hasOpenedInitialChat = false
                receivedSnapshot = false
                if (api == null) {
                    if (hadApi) {
                        // Drafts, attachments and last-chat pointers belong to the signed-in account, so they go with it.
                        preferences.edit { clear() }
                    }
                    hadApi = false
                    mutableState.value = ChatCatalogState()
                } else {
                    hadApi = true
                    mutableState.value = ChatCatalogState()
                    hydrateFromCache(api)
                }
            }
        }
        scope.launch(dispatchers.main) {
            session.globalEvents.collect { event ->
                val api = session.currentApi ?: return@collect
                applyGlobalEvent(api, event)
            }
        }
        prefetcher?.let { targetPrefetcher ->
            scope.launch(dispatchers.main) {
                targetPrefetcher.updates.collect { prefetched ->
                    if (session.currentApi?.serverUrl == prefetched.serverUrl) {
                        upsertSession(prefetched.detail.session)
                    }
                }
            }
        }
    }

    private fun openInitialChat(api: ReiApi, fallbackHome: String?) {
        if (hasOpenedInitialChat || session.currentApi !== api) return
        val notification = session.pendingNotification.value?.takeIf { it.sessionId.isNotBlank() }
        if (notification != null) {
            openNotification(notification)
            return
        }
        val saved = preferences.getString(lastKey(api), null)
        hasOpenedInitialChat = true
        val initial = current.sessionId ?: saved?.let(current::availableChatId) ?: fallbackHome
        if (!initial.isNullOrBlank()) openChat(initial)
    }

    private fun hydrateFromCache(api: ReiApi) {
        val store = offlineStore ?: return
        hydrateJob = scope.launch(dispatchers.main) {
            val (agents, defaultAgentId, sessions) = withContext(dispatchers.io) {
                val (cachedAgents, cachedDefault) = store.cachedAgents()
                Triple(cachedAgents, cachedDefault, store.cachedSessions())
            }
            if (session.currentApi !== api || receivedSnapshot) return@launch
            if (agents.isEmpty() && sessions.isEmpty()) return@launch
            val selected = (current.selectedAgentId ?: preferences.getString(agentKey(api), null))
                ?.takeIf { id -> agents.any { it.id == id } } ?: defaultAgentId ?: agents.firstOrNull()?.id
            mutableState.update {
                it.copy(
                    sessions = sessions.filterNot { item -> item.id in it.removedSessionIds },
                    agents = agents.map(it::withCurrentHome),
                    selectedAgentId = selected,
                    historyLoaded = true,
                )
            }
            if (!hasOpenedInitialChat) {
                if (session.resolvingNotification.value) {
                    session.resolvingNotification.first { !it }
                    if (session.currentApi !== api || receivedSnapshot || hasOpenedInitialChat) return@launch
                }
                val home = current.agents.firstOrNull { it.id == selected }?.homeSessionId
                openInitialChat(api, home)
            }
        }
    }

    private fun applyGlobalEvent(api: ReiApi, event: GlobalEvent) {
        when (event) {
            is GlobalEvent.Changed, is GlobalEvent.SpacesChanged -> Unit
            is GlobalEvent.Snapshot -> {
                receivedSnapshot = true
                hydrateJob?.cancel()
                val selected = (current.selectedAgentId ?: preferences.getString(agentKey(api), null))
                    ?.takeIf { id -> event.agents.any { it.id == id } } ?: event.defaultAgentId
                val liveSessions = event.sessions.filterNot { item -> item.id in current.removedSessionIds }
                mutableState.update {
                    it.copy(
                        sessions = liveSessions,
                        agents = event.agents.map(it::withCurrentHome),
                        selectedAgentId = selected,
                        nextCursor = null,
                        historyLoaded = true,
                        waitingApprovals = event.approvals.filterNot { approval -> approval.sessionId in it.removedSessionIds },
                        takeoverSessionIds = event.takeoverSessionIds - it.removedSessionIds,
                        locationRequests = event.locationRequests.filterNot { req -> req.sessionId in it.removedSessionIds },
                    )
                }
                offlineStore?.let { store ->
                    scope.launch(dispatchers.io) {
                        runCatching { store.cacheChatCatalog(event.agents, event.defaultAgentId, liveSessions, replaceSessions = true) }
                    }
                }
                if (!hasOpenedInitialChat) {
                    val home = current.agents.firstOrNull { it.id == selected }?.homeSessionId ?: event.homeSessionId
                    if (session.resolvingNotification.value) {
                        pendingInitialJob?.cancel()
                        pendingInitialJob = scope.launch(dispatchers.main) {
                            session.resolvingNotification.first { !it }
                            openInitialChat(api, home)
                        }
                    } else {
                        openInitialChat(api, home)
                    }
                }
            }
            is GlobalEvent.Upserted -> upsertSession(event.session)
            is GlobalEvent.ApprovalUpserted -> mutableState.update { state ->
                val others = state.waitingApprovals.filterNot { it.id == event.approval.id }
                val waiting = event.approval.status == "pending" && event.approval.sessionId !in state.removedSessionIds
                state.copy(waitingApprovals = if (waiting) others + event.approval else others)
            }
            is GlobalEvent.TakeoverUpserted -> mutableState.update { state ->
                state.copy(
                    takeoverSessionIds = if (event.open && event.sessionId !in state.removedSessionIds) state.takeoverSessionIds + event.sessionId
                    else state.takeoverSessionIds - event.sessionId,
                )
            }
            is GlobalEvent.LocationRequestUpserted -> mutableState.update { state ->
                val others = state.locationRequests.filterNot { it.id == event.request.id }
                val pending = event.request.status == "pending" && event.request.sessionId !in state.removedSessionIds
                state.copy(locationRequests = if (pending) others + event.request else others)
            }
            is GlobalEvent.Removed -> {
                val home = current.sessions.firstOrNull { it.id == event.id && it.origin == "home" }
                val replacement = home?.let { previous ->
                    current.agents.firstOrNull { it.id == previous.agentId }?.homeSessionId
                        ?.takeIf { it.isNotBlank() && it != event.id && event.id !in current.homeClearPending }
                        ?.let { HomeReplacement(previous, it) }
                }
                retireSessions(api, setOf(event.id), replacement)
            }
            is GlobalEvent.AgentUpdated -> {
                mutableState.update { state ->
                    val others = state.agents.filterNot { it.id == event.agent.id }
                    state.copy(agents = (others + state.withCurrentHome(event.agent)).sortedBy { it.name.lowercase() })
                }
                offlineStore?.let { store ->
                    scope.launch(dispatchers.io) { runCatching { store.upsertCachedAgent(event.agent) } }
                }
            }
            is GlobalEvent.AgentRemoved -> {
                offlineStore?.let { store ->
                    scope.launch(dispatchers.io) { runCatching { store.removeCachedAgent(event.id) } }
                }
                val available = current.agents.filterNot { it.id == event.id }
                mutableState.update { it.copy(agents = available) }
                if (current.selectedAgentId == event.id) {
                    available.firstOrNull()?.let(::selectAgent)
                        ?: mutableState.update { it.copy(selectedAgentId = null, nextCursor = null) }
                }
            }
        }
    }

    fun loadChats() {
        val api = session.currentApi ?: return
        val cursor = if (current.historyLoaded) current.nextCursor ?: return else null
        if (loadJob?.isActive == true) return
        val agent = current.selectedAgentId
        loadJob = scope.launch(dispatchers.main) {
            mutableState.update { it.copy(loading = true, error = null) }
            try {
                val page = api.sessions(cursor, agent)
                if (current.selectedAgentId != agent || session.currentApi !== api) return@launch
                mutableState.update {
                    it.copy(
                        sessions = (it.sessions + page.sessions).distinctBy(Session::id)
                            .filterNot { item -> item.id in it.removedSessionIds },
                        nextCursor = page.nextCursor,
                        historyLoaded = true,
                    )
                }
                offlineStore?.let { store ->
                    scope.launch(dispatchers.io) {
                        runCatching { store.cacheChatCatalog(emptyList(), null, page.sessions, replaceSessions = false) }
                    }
                }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                session.reportFailure(failure)
            } finally {
                mutableState.update { it.copy(loading = false) }
            }
        }
    }

    fun refreshChats() {
        val api = session.currentApi ?: return
        val agent = current.selectedAgentId
        loadJob?.cancel()
        loadJob = scope.launch(dispatchers.main) {
            mutableState.update { it.copy(loading = true, error = null) }
            try {
                val page = api.sessions(agentId = agent)
                if (current.selectedAgentId != agent || session.currentApi !== api) return@launch
                mutableState.update {
                    val unaffected = it.sessions.filter { session ->
                        session.origin == "home" || (agent != null && session.agentId != agent)
                    }
                    it.copy(
                        sessions = (unaffected + page.sessions).distinctBy(Session::id)
                            .filterNot { item -> item.id in it.removedSessionIds },
                        nextCursor = page.nextCursor,
                        historyLoaded = true,
                    )
                }
                offlineStore?.let { store ->
                    scope.launch(dispatchers.io) {
                        runCatching { store.cacheChatCatalog(emptyList(), null, page.sessions, replaceSessions = false) }
                    }
                }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                session.reportFailure(failure)
            } finally {
                mutableState.update { it.copy(loading = false) }
            }
        }
    }

    fun newChat(agentId: String? = null) = launchMutation { api ->
        val resolvedAgentId = agentId?.takeIf { id -> current.agents.any { it.id == id } }
            ?: agentId
            ?: current.selectedAgentId
            ?: current.agents.firstOrNull()?.id
        val created = api.createSession(resolvedAgentId)
        mutableState.update { it.copy(sessions = (listOf(created) + it.sessions).distinctBy(Session::id)) }
        openChat(created.id)
    }

    fun selectAgent(agent: ChatAgent) {
        val api = session.currentApi ?: return
        preferences.edit { putString(agentKey(api), agent.id) }
        mutableState.update { it.copy(selectedAgentId = agent.id, nextCursor = null) }
        agent.homeSessionId.takeIf(String::isNotBlank)?.let(::openChat)
    }

    fun openHistoryHit(hit: HistoryHit) {
        openChat(hit.sessionId)
        if (current.sessionId == hit.sessionId) session.setMessageTarget(MessageTarget(hit.sessionId, hit.messageId))
    }

    fun openNotification(target: NotificationTarget) {
        if (target.sessionId.isBlank()) return
        hasOpenedInitialChat = true
        openChat(target.sessionId)
        if (current.sessionId == target.sessionId) {
            session.setMessageTarget(target.messageId?.let { MessageTarget(target.sessionId, it) })
        }
    }

    fun renameChat(id: String, title: String) = launchMutation { api ->
        upsertSession(api.updateChat(id, title = title.trim()))
    }

    fun pinChat(id: String, pinned: Boolean) = launchMutation { api ->
        upsertSession(api.updateChat(id, pinned = pinned))
    }

    fun deleteChat(id: String, deleteForks: Boolean) = launchMutation { api ->
        api.deleteChat(id, deleteForks)
        if (session.currentApi === api) retireSessions(api, setOf(id))
    }

    /** Hold the open Home in place until DELETE identifies its replacement, even if removal reaches SSE first. */
    internal suspend fun clearHomeChat(home: Session, forks: Set<String>): String {
        check(home.origin == "home")
        val api = session.currentApi ?: throw IOException("not_connected")
        check(home.id !in current.homeClearPending)
        mutableState.update { it.copy(homeClearPending = it.homeClearPending + home.id) }
        try {
            var acknowledged = false
            val fresh = try {
                val returned = api.clearHomeChat(home.id, deleteForks = forks.isNotEmpty())
                acknowledged = true
                returned ?: currentServerHome(api, home) ?: throw IOException("missing_home_replacement")
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                // A lost response can leave a successful clear on the server. Resolve by reading the agent.
                if (failure is ReiApiException && failure.status in setOf(401, 426)) throw failure
                val recovered = try {
                    currentServerHome(api, home)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    null
                }
                recovered ?: throw failure
            }
            check(session.currentApi === api)
            val replacement = current.availableChatId(fresh) ?: fresh
            val removed = if (acknowledged) forks + home.id else setOf(home.id)
            retireSessions(api, removed, HomeReplacement(home, replacement))
            return replacement
        } finally {
            if (session.currentApi === api) mutableState.update { it.copy(homeClearPending = it.homeClearPending - home.id) }
        }
    }

    private suspend fun currentServerHome(api: ReiApi, home: Session): String? =
        current.agents.firstOrNull { it.id == home.agentId }?.homeSessionId
            ?.takeIf { home.id in current.removedSessionIds && it.isNotBlank() && it != home.id }
            ?: api.request("GET", listOf("api", "agents")).objects("agents").map { it.chatAgent() }
                .firstOrNull { it.id == home.agentId }?.homeSessionId?.takeIf { it.isNotBlank() && it != home.id }

    private data class HomeReplacement(val old: Session, val freshId: String)

    private fun retireSessions(api: ReiApi, ids: Set<String>, replacement: HomeReplacement? = null) {
        val open = current.sessionId
        val next = when {
            open == replacement?.old?.id && replacement != null -> replacement.freshId
            open in ids && open !in current.homeClearPending -> null
            else -> open
        }
        preferences.edit {
            for (id in ids) {
                val key = chatDraftKey(api.serverUrl, id)
                remove(key).remove("$key:attachments").remove("$key:request").remove("$key:request:text")
                    .remove("$key:request:attachments")
                    .remove("$key:skills").remove("$key:mentions").remove("$key:request:skills")
                    .remove("$key:request:mentions").remove("$key:request:mode")
            }
            if (next != open) {
                if (next == null) remove(lastKey(api)) else putString(lastKey(api), next)
            }
        }
        mutableState.update { state ->
            state.copy(
                sessions = state.sessions.filterNot { it.id in ids },
                agents = if (replacement == null) state.agents else state.agents.map { agent ->
                    if (agent.id == replacement.old.agentId) agent.copy(homeSessionId = replacement.freshId) else agent
                },
                sessionId = next,
                removedSessionIds = state.removedSessionIds + ids,
                homeReplacements = if (replacement == null) state.homeReplacements else
                    state.homeReplacements + (replacement.old.id to replacement.freshId),
                waitingApprovals = state.waitingApprovals.filterNot { it.sessionId in ids },
                takeoverSessionIds = state.takeoverSessionIds - ids,
            )
        }
        offlineStore?.let { store ->
            scope.launch(dispatchers.io) {
                runCatching {
                    store.removeCachedSessions(ids)
                    if (replacement != null) {
                        current.agents.firstOrNull { it.id == replacement.old.agentId }?.let { store.upsertCachedAgent(it) }
                    }
                }
            }
        }
    }

    fun openChat(id: String) {
        val api = session.currentApi ?: return
        val available = current.availableChatId(id) ?: return
        if (current.sessionId == available) return
        preferences.edit { putString(lastKey(api), available) }
        current.sessions.firstOrNull { it.id == available }?.agentId?.let { rememberAgent(api, it) }
        mutableState.update { it.copy(sessionId = available, error = null) }
    }

    internal fun closeUnavailableChat(id: String): Boolean {
        if (current.sessionId != id || id in current.homeClearPending || id in current.removedSessionIds) return false
        closeChat()
        return true
    }

    fun closeChat() {
        val api = session.currentApi ?: return
        preferences.edit { remove(lastKey(api)) }
        mutableState.update { it.copy(sessionId = null, error = null) }
    }

    private fun upsertSession(session: Session) {
        mutableState.update { state ->
            if (session.id in state.removedSessionIds) state
            else state.copy(sessions = (listOf(session) + state.sessions).distinctBy(Session::id))
        }
        if (session.id !in current.removedSessionIds) {
            offlineStore?.let { store ->
                scope.launch(dispatchers.io) { runCatching { store.upsertCachedSession(session) } }
            }
        }
    }

    private fun launchMutation(block: suspend (ReiApi) -> Unit) {
        val api = session.currentApi ?: return
        scope.launch(dispatchers.main) {
            try {
                block(api)
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                session.reportFailure(failure)
            }
        }
    }

    private fun rememberAgent(api: ReiApi, id: String) {
        if (current.selectedAgentId == id) return
        preferences.edit { putString(agentKey(api), id) }
        mutableState.update { it.copy(selectedAgentId = id, nextCursor = null) }
    }

    private fun agentKey(api: ReiApi) = "agent:${api.serverUrl}"
    private fun lastKey(api: ReiApi) = "last:${api.serverUrl}"
}
