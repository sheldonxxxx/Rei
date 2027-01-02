package dev.rei.android.feature.chat

import android.content.ContentResolver
import android.content.SharedPreferences
import android.net.Uri
import androidx.compose.runtime.Immutable
import androidx.core.content.edit
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import dev.rei.android.R
import dev.rei.android.chatDraftKey
import dev.rei.android.data.ChatCatalogRepository
import dev.rei.android.data.ChatCatalogState
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.uploadBody
import dev.rei.android.di.AppContainer
import dev.rei.android.di.AppDispatchers
import dev.rei.android.ui.UiText
import dev.rei.android.data.AttachmentRef
import dev.rei.android.data.ChatAgent
import dev.rei.android.data.ChatProfile
import dev.rei.android.data.BusySendMode
import dev.rei.android.data.LocationFix
import dev.rei.android.data.MessageMention
import dev.rei.android.data.MessageReference
import dev.rei.android.data.busySendMode
import dev.rei.android.data.canReference
import dev.rei.android.data.toReference
import dev.rei.android.data.editMentions
import dev.rei.android.data.updateMentions
import dev.rei.android.data.ContextUsage
import dev.rei.android.data.Message
import dev.rei.android.data.ModelCatalog
import dev.rei.android.data.NotificationPrefetcher
import dev.rei.android.data.PrefetchedChat
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.ReiApproval
import dev.rei.android.data.RunTrace
import dev.rei.android.data.Session
import dev.rei.android.data.SessionDetail
import dev.rei.android.data.SessionEvent
import dev.rei.android.data.SkillOption
import dev.rei.android.data.continueRun
import dev.rei.android.data.contextUsage
import dev.rei.android.data.fileUploadBody
import dev.rei.android.data.homeChatScope
import dev.rei.android.data.models
import dev.rei.android.data.offline.OfflineReadCache
import dev.rei.android.data.offline.StagedFile
import dev.rei.android.data.offline.deleteQuietly
import dev.rei.android.data.AppBehaviorStore
import dev.rei.android.data.sessionSkills
import dev.rei.android.data.steerMessage
import dev.rei.android.data.switchVersion
import dev.rei.android.data.trace
import dev.rei.android.data.updateAgentSettings
import dev.rei.android.data.updateSessionProfile
import dev.rei.android.ui.components.chat.SurfaceDrafts
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import java.io.IOException
import java.util.UUID

/** While a run is going, its trace is fetched again this often: tool calls do not upsert messages. Matches the web. */
internal const val LiveTracePollMs = 3_000L

/**
 * Emits every [LiveTracePollMs] while a run is going, and stops as soon as it ends. The session stream carries messages
 * but not steps, so a live run's activity group (Simple mode) and its tool call rows (Detail mode) depend on this.
 */
internal fun liveTracePoll(busy: Flow<Boolean>): Flow<Unit> = busy.distinctUntilChanged().transformLatest { running ->
    while (running) {
        delay(LiveTracePollMs)
        emit(Unit)
    }
}

/**
 * Keeps messages evicted from the front of the live window inside [older] once the user has loaded older pages, so
 * scrolled-up history does not lose messages in the middle as a long chat continues.
 */
internal fun mergeLiveWindowIntoOlder(
    older: List<Message>,
    olderLoaded: Boolean,
    previousLive: List<Message>,
    nextLive: List<Message>,
    nextBefore: String?,
): Pair<List<Message>, Boolean> {
    if (!olderLoaded && older.isEmpty()) return older to olderLoaded
    if (previousLive.isEmpty()) return older to olderLoaded
    if (nextLive.isEmpty()) {
        return if (nextBefore == null) emptyList<Message>() to false else older to olderLoaded
    }
    val prevIndexById = previousLive.withIndex().associate { it.value.id to it.index }
    val firstOverlapInPrev = nextLive.firstNotNullOfOrNull { prevIndexById[it.id] }
    if (firstOverlapInPrev != null) {
        if (firstOverlapInPrev == 0) return older to olderLoaded
        val evicted = previousLive.subList(0, firstOverlapInPrev)
        val evictedById = evicted.associateBy(Message::id)
        val updatedOlder = older.map { evictedById[it.id] ?: it }
        val seen = updatedOlder.mapTo(HashSet()) { it.id }
        return (updatedOlder + evicted.filter { it.id !in seen }) to true
    }
    if (nextBefore != null && previousLive.last().createdAt <= nextLive.first().createdAt) {
        val evictedById = previousLive.associateBy(Message::id)
        val updatedOlder = older.map { evictedById[it.id] ?: it }
        val seen = updatedOlder.mapTo(HashSet()) { it.id }
        return (updatedOlder + previousLive.filter { it.id !in seen }) to true
    }
    if (nextBefore == null && older.none { o -> nextLive.any { it.id == o.id } }) {
        return emptyList<Message>() to false
    }
    return older to olderLoaded
}

/**
 * What stays above the window when the stream starts from a fresh one (a reconnect, or an edit or another version that
 * replaced the conversation), once older pages are loaded: the messages up to where they join it, those the window slid
 * past included, so nothing a rewind replaced is left above it. A window that begins at the chat's start keeps none.
 */
internal fun trimOlderToWindow(older: List<Message>, previousLive: List<Message>, window: List<Message>, before: String?): List<Message> {
    if (older.isEmpty() || before == null) return emptyList()
    val above = (older + previousLive).distinctBy(Message::id)
    val joins = above.indexOfFirst { it.id == before }
    if (joins >= 0) return above.take(joins + 1)
    val inWindow = window.mapTo(HashSet()) { it.id }
    val overlap = above.indexOfFirst { it.id in inWindow }
    return if (overlap >= 0) above.take(overlap) else emptyList()
}

/** An edited message on its way. [error] is why Rei did not take it; the sheet still holds the text. */
data class EditSend(val messageId: String, val sending: Boolean, val error: UiText? = null)

/** A message that has been sent, or is being sent, and that the transcript does not show yet. */
data class PendingSend(
    val requestId: String,
    val text: String,
    val attachments: List<AttachmentRef> = emptyList(),
    val skills: List<SkillOption> = emptyList(),
    /** The send did not reach Rei: shown under the message with Retry. */
    val failed: Boolean = false,
    val error: UiText? = null,
    val mentions: List<MessageMention> = emptyList(),
    val whenBusy: BusySendMode? = null,
    val replyTo: MessageReference? = null,
    val location: LocationFix? = null,
)

@Immutable
data class ChatUiState(
    val sessionId: String? = null,
    val session: Session? = null,
    val agent: ChatAgent? = null,
    /** The live view; null until the stream has delivered it. */
    val detail: SessionDetail? = null,
    val older: List<Message> = emptyList(),
    val olderCursor: String? = null,
    val olderLoaded: Boolean = false,
    val loadingOlder: Boolean = false,
    val runs: List<RunTrace> = emptyList(),
    val traceLoaded: Boolean = false,
    val traceOlder: String? = null,
    val draft: String = "",
    /** Changes when the draft is replaced from outside the composer (see `ComposerState.draftEpoch`). */
    val draftEpoch: Int = 0,
    val draftCursor: Int? = null,
    val mentions: List<MessageMention> = emptyList(),
    val replyTo: MessageReference? = null,
    val attachedLocation: LocationFix? = null,
    /** The phone is looking for its location, to attach it. */
    val locating: Boolean = false,
    /** The open edit sheet's send. */
    val editSend: EditSend? = null,
    val busySendMode: BusySendMode = BusySendMode.Steer,
    val voiceSettings: VoiceSettingsModel? = null,
    val steeringRequests: Set<String> = emptySet(),
    val steeringMessageIds: Set<String> = emptySet(),
    val referenceError: UiText? = null,
    val attachments: List<AttachmentRef> = emptyList(),
    val selectedSkills: List<SkillOption> = emptyList(),
    val skills: List<SkillOption> = emptyList(),
    val skillsLoaded: Boolean = false,
    val uploading: Boolean = false,
    val pending: PendingSend? = null,
    val sending: Boolean = false,
    val stopping: Boolean = false,
    /** The stream dropped and is being re-established. */
    val reconnecting: Boolean = false,
    val streamError: UiText? = null,
    /** A linked conversation may disappear while its Home chat is still in the back stack. */
    val unavailable: Boolean = false,
    /** A one-off message for a snackbar (something an action could not do). */
    val notice: UiText? = null,
    val showDetails: Boolean = false,
    val models: ModelCatalog? = null,
    val usage: ContextUsage? = null,
    /** The message to scroll to and highlight, once, then cleared by [ChatViewModel.consumeFocus]. */
    val focus: String? = null,
    /** The level being saved: shown instead of the session's own until Rei answers. */
    val profileChoice: ChatProfile? = null,
    val savingProfile: Boolean = false,
    /** Why the last change of level failed, for the permissions sheet. */
    val profileError: UiText? = null,
    /** True while the server cannot be reached. */
    val offline: Boolean = false,
    /** True while the shown transcript came from the local cache. */
    val fromCache: Boolean = false,
) {
    /** This chat's permission level. It follows the stream, so a change made on the web shows up here. */
    val profile: ChatProfile get() = profileChoice ?: (detail?.session ?: session)?.profile ?: ChatProfile.Standard

    /** Older messages first, then the live view. */
    val messages: List<Message> by lazy(LazyThreadSafetyMode.NONE) {
        val live = detail?.messages.orEmpty()
        val latestById = live.associateBy(Message::id)
        (older.map { latestById[it.id] ?: it } + live).distinctBy(Message::id).filterNot(Message::internal)
    }
    val olderPageCursor: String? get() = if (olderLoaded) olderCursor else detail?.before
    val olderAvailable: Boolean get() = olderPageCursor != null
    val busy: Boolean get() = detail?.busy == true
    val ready: Boolean get() = detail != null
    val title: String get() = (detail?.session ?: session)?.title.orEmpty()

    /** An approval is waiting in this chat: the composer says so and Send waits. */
    val waitingForAnswer: Boolean get() = messages.any { it.approval?.status == "pending" }
}

/**
 * The open chat: its stream, drafts, attachments, sending and stopping, retry/edit/fork, versions, older history, read
 * markers and presence. The shell keeps only which chat is open (`ReiViewModel.state.sessionId`); this follows it.
 */
class ChatViewModel(
    private val session: SessionRepository,
    private val catalog: ChatCatalogRepository,
    private val local: SharedPreferences,
    private val details: ShowDetailsStore,
    private val dispatchers: AppDispatchers = AppDispatchers(),
    private val linkedSessionId: String? = null,
    private val preprocessor: dev.rei.android.feature.media.MediaPreprocessor? = null,
    private val behavior: AppBehaviorStore? = null,
    private val offlineStore: OfflineReadCache? = null,
    private val prefetcher: NotificationPrefetcher? = null,
    private val clock: () -> Long = System::currentTimeMillis,
) : ViewModel() {
    private val mutableState = MutableStateFlow(ChatUiState(showDetails = details.enabled.value))
    val state: StateFlow<ChatUiState> = mutableState.asStateFlow()

    /** Every chat this device knows, to name the one a branch or a worker came from. */
    val chats: StateFlow<ChatCatalogState> = catalog.state
    private val requestedLinkedChat = MutableStateFlow<String?>(null)
    val linkedChatTarget: StateFlow<String?> = requestedLinkedChat.asStateFlow()
    private val homeClearPrompt = MutableStateFlow<HomeClearPrompt?>(null)
    internal val clearHomePrompt = homeClearPrompt.asStateFlow()

    private val visible = MutableStateFlow(false)
    private val retryTick = MutableStateFlow(0)
    private val atBottom = MutableStateFlow(true)
    private var lastRead: String? = null
    private var resolving = false
    /** The newest trace request wins: a slower earlier page must not overwrite fresher steps. */
    private var traceGeneration = 0
    /** Counts the fresh windows the stream started from. */
    private var windowBase = 0
    private var lastTranscriptPersistMs = 0L
    private var lastLiveDetailAt = 0L
    private var lastLiveTraceAt = 0L
    private var prefetchAttachJob: Job? = null
    private var uploadJob: Job? = null
    private val current get() = mutableState.value

    /**
     * What is typed right now. It is deliberately not in [ChatUiState]: a keystroke must not republish the whole chat (the
     * transcript would recompose per letter and the keyboard would lag). The composer owns the live text; this copy is for
     * Send and for the saved draft, and [ChatUiState.draft] only changes when the draft is replaced from outside.
     */
    private var typed = ""

    /** Answers in the forms this chat shows, for as long as the chat's screen state lives. */
    internal val surfaceDrafts = SurfaceDrafts()

    private data class Subject(val api: ReiApi?, val id: String?)

    init {
        viewModelScope.launch { details.enabled.collect { value -> mutableState.update { it.copy(showDetails = value) } } }
        viewModelScope.launch {
            session.state.map { it.offline }.distinctUntilChanged().collect { isOffline ->
                mutableState.update { it.copy(offline = isOffline, reconnecting = if (isOffline) false else it.reconnecting) }
            }
        }
        viewModelScope.launch {
            session.messageTarget.collect { target ->
                if (target != null && target.sessionId == current.sessionId) {
                    resolveLocalTarget(target.sessionId)
                }
            }
        }
        prefetcher?.let { targetPrefetcher ->
            viewModelScope.launch {
                targetPrefetcher.updates.collect { prefetched ->
                    if (prefetched.sessionId == current.sessionId && prefetched.serverUrl == session.currentApi?.serverUrl) {
                        applyPrefetched(prefetched)
                    }
                }
            }
        }
        viewModelScope.launch {
            // The catalog is the fallback for what the stream has not delivered yet: title, pin, the agent.
            catalog.state.collect { shell ->
                mutableState.update { chat ->
                    val item = shell.sessions.firstOrNull { it.id == chat.sessionId }
                    val agentId = (chat.detail?.session ?: item)?.agentId
                    chat.copy(session = item ?: chat.session, agent = shell.agents.firstOrNull { it.id == agentId } ?: chat.agent)
                }
            }
        }
        viewModelScope.launch {
            val selectedChat = if (linkedSessionId == null) catalog.state.map { it.sessionId }.distinctUntilChanged()
            else flowOf(linkedSessionId)
            val subjects = combine(session.api, selectedChat) { api, id ->
                Subject(api, id)
            }.distinctUntilChanged()
            val offlineFlow = session.state.map { it.offline }.distinctUntilChanged()
            var opened: Subject? = null
            combine(subjects, session.inForeground, visible, retryTick, offlineFlow) { subject, foreground, shown, tick, isOffline ->
                Run(subject, foreground && shown, tick, isOffline)
            }.distinctUntilChanged().collectLatest { (subject, active, _, isOffline) ->
                if (subject != opened) {
                    open(subject)
                    opened = subject
                } else if (active && subject.api != null && subject.id != null) {
                    attachPrefetch(subject.api, subject.id)
                }
                val api = subject.api
                val id = subject.id
                if (api == null || id == null || !active) {
                    if (api != null && id != null && !isOffline) reportPresence(api, false)
                    return@collectLatest
                }
                if (isOffline) return@collectLatest
                try {
                    run(api, id)
                } catch (failure: CancellationException) {
                    throw failure
                } catch (failure: Exception) {
                    if (failure is ReiApiException && failure.status == 404) {
                        unavailableChat(id)
                    } else if (failure is ReiApiException && failure.status in setOf(401, 426)) {
                        session.reportFailure(failure)
                    } else {
                        mutableState.update { it.copy(streamError = reason(failure), reconnecting = false) }
                    }
                }
            }
        }
    }

    private data class Run(val subject: Subject, val active: Boolean, val tick: Int, val offline: Boolean)


    /** The chat becomes the one on screen (or not). Streams and presence follow it. */
    fun setVisible(shown: Boolean) { visible.value = shown }

    fun retryStream() { retryTick.value += 1 }

    fun consumeLinkedChatTarget(id: String) {
        requestedLinkedChat.compareAndSet(id, null)
    }

    /** The end of the transcript is on screen: the read marker may move. */
    fun setAtBottom(value: Boolean) {
        atBottom.value = value
        if (value) markLatestRead()
    }

    private fun attachPrefetch(api: ReiApi, id: String, applyPeek: Boolean = true) {
        if (applyPeek) prefetcher?.peek(id, api.serverUrl)?.let(::applyPrefetched)
        prefetchAttachJob?.cancel()
        prefetchAttachJob = prefetcher?.let { targetPrefetcher ->
            viewModelScope.launch {
                targetPrefetcher.awaitInFlight(id, api.serverUrl)?.let { prefetched ->
                    if (current.sessionId == id && session.currentApi?.serverUrl == api.serverUrl) {
                        applyPrefetched(prefetched)
                    }
                }
            }
        }
    }

    private fun applyPrefetched(prefetched: PrefetchedChat) {
        if (current.sessionId != prefetched.sessionId) return
        val canApplyDetail = current.detail == null || current.fromCache || prefetched.startedAt >= lastLiveDetailAt
        val canApplyTrace = prefetched.trace != null && (!current.traceLoaded || prefetched.startedAt >= lastLiveTraceAt)
        if (!canApplyDetail && !canApplyTrace) return
        val trace = prefetched.trace
        mutableState.update { chat ->
            if (chat.sessionId != prefetched.sessionId) return@update chat
            val nextDetail = if (canApplyDetail) prefetched.detail else chat.detail
            val nextSession = if (canApplyDetail) prefetched.detail.session else chat.session
            val nextAgent = if (canApplyDetail) {
                catalog.state.value.agents.firstOrNull { it.id == prefetched.detail.session.agentId } ?: chat.agent
            } else chat.agent
            val nextRuns = if (canApplyTrace && trace != null) {
                val newest = trace.runs.map { it.runId }.toSet()
                val keptOlder = chat.runs.filter { it.runId !in newest }
                (keptOlder + trace.runs).distinctBy { it.runId }
            } else chat.runs
            val nextTraceOlder = if (canApplyTrace && trace != null) {
                if (chat.traceOlder != null && chat.runs.size > trace.runs.size) chat.traceOlder else trace.next
            } else chat.traceOlder
            val (nextOlder, nextOlderLoaded) = if (canApplyDetail && chat.detail != null) {
                mergeLiveWindowIntoOlder(
                    older = chat.older,
                    olderLoaded = chat.olderLoaded,
                    previousLive = chat.detail.messages,
                    nextLive = prefetched.detail.messages,
                    nextBefore = prefetched.detail.before,
                )
            } else chat.older to chat.olderLoaded
            chat.copy(
                detail = nextDetail,
                older = nextOlder,
                olderLoaded = nextOlderLoaded,
                olderCursor = if (nextOlderLoaded) chat.olderCursor else null,
                session = nextSession,
                agent = nextAgent,
                fromCache = if (canApplyDetail) true else chat.fromCache,
                steeringRequests = if (canApplyDetail && !prefetched.detail.busy) emptySet() else chat.steeringRequests,
                steeringMessageIds = if (canApplyDetail && !prefetched.detail.busy) emptySet() else chat.steeringMessageIds,
                runs = nextRuns,
                traceLoaded = chat.traceLoaded || canApplyTrace,
                traceOlder = nextTraceOlder,
            )
        }
        resolveLocalTarget(prefetched.sessionId)
    }

    private fun resolveLocalTarget(id: String) {
        val target = session.messageTarget.value?.takeIf { it.sessionId == id } ?: return
        if (current.sessionId != id || current.detail == null) return
        if (current.messages.any { it.id == target.messageId }) {
            session.consumeMessageTarget(target)
            mutableState.update { it.copy(focus = target.messageId) }
        }
    }

    private fun open(subject: Subject) {
        uploadJob?.cancel()
        uploadJob = null
        prefetchAttachJob?.cancel()
        prefetchAttachJob = null
        lastLiveDetailAt = 0L
        lastLiveTraceAt = 0L
        lastRead = null
        homeClearPrompt.value = null
        val api = subject.api
        val id = subject.id
        val shell = catalog.state.value
        val session = shell.sessions.firstOrNull { it.id == id }
        val fresh = ChatUiState(
            sessionId = id,
            session = session,
            agent = shell.agents.firstOrNull { it.id == session?.agentId },
            showDetails = details.enabled.value,
            offline = this@ChatViewModel.session.state.value.offline,
        )
        if (api == null || id == null) {
            mutableState.value = fresh
            return
        }
        val key = chatDraftKey(api.serverUrl, id)
        val request = local.getString("$key:request", null)
        typed = local.getString(key, "").orEmpty()
        val prefetched = prefetcher?.peek(id, api.serverUrl)
        mutableState.value = fresh.copy(
            session = prefetched?.detail?.session ?: fresh.session,
            agent = prefetched?.detail?.session?.let { s -> shell.agents.firstOrNull { it.id == s.agentId } } ?: fresh.agent,
            detail = prefetched?.detail,
            runs = prefetched?.trace?.runs.orEmpty(),
            traceLoaded = prefetched?.trace != null,
            traceOlder = prefetched?.trace?.next,
            fromCache = prefetched != null,
            draft = typed,
            draftEpoch = current.draftEpoch + 1,
            attachments = loadAttachments(key),
            selectedSkills = readList<SkillOption>("$key:skills"),
            mentions = readList<MessageMention>("$key:mentions"),
            replyTo = readValue<MessageReference>("$key:replyTo"),
            pending = request?.let {
                PendingSend(
                    it, local.getString("$key:request:text", "").orEmpty(), loadAttachments("$key:request"),
                    failed = true, error = UiText.Resource(R.string.chat_err_send_pending),
                    skills = readList<SkillOption>("$key:request:skills"),
                    mentions = readList<MessageMention>("$key:request:mentions"),
                    whenBusy = BusySendMode.entries.firstOrNull { mode -> mode.wire == local.getString("$key:request:mode", null) },
                    replyTo = readValue<MessageReference>("$key:request:replyTo"),
                    location = readValue<LocationFix>("$key:request:location"),
                )
            },
        )
        lastTranscriptPersistMs = 0L
        if (prefetched != null) {
            resolveLocalTarget(id)
        } else {
            offlineStore?.let { store ->
                viewModelScope.launch {
                    val cached = withContext(dispatchers.io) { store.cachedChatTranscript(id) } ?: return@launch
                    mutableState.update { chat ->
                        if (chat.sessionId != id || chat.detail != null) return@update chat
                        val fallbackSession = chat.session ?: Session(
                            id = id,
                            agentId = chat.agent?.id.orEmpty(),
                            title = "",
                            preview = "",
                            origin = "chat",
                            status = "idle",
                            unread = 0,
                        )
                        chat.copy(
                            detail = SessionDetail(fallbackSession, cached.messages, cached.beforeCursor, busy = false),
                            fromCache = true,
                        )
                    }
                    resolveLocalTarget(id)
                }
            }
        }
        attachPrefetch(api, id, applyPeek = false)
        if (!this@ChatViewModel.session.state.value.offline) {
            viewModelScope.launch {
                try {
                    val models = api.models()
                    mutableState.update { if (it.sessionId == id) it.copy(models = models) else it }
                } catch (failure: CancellationException) {
                    throw failure
                } catch (_: Exception) {
                    // The model chip falls back to the agent's own value.
                }
            }
        }
    }

    /** One live session: the stream, presence, the trace and the context meter, until cancelled. */
    @OptIn(FlowPreview::class)
    private suspend fun run(api: ReiApi, id: String) = coroutineScope {
        mutableState.update { it.copy(streamError = null, reconnecting = false) }
        if (current.models == null) {
            launch {
                try {
                    val models = api.models()
                    mutableState.update { if (it.sessionId == id) it.copy(models = models) else it }
                } catch (failure: CancellationException) {
                    throw failure
                } catch (_: Exception) {
                    // The model chip falls back to the agent's own value.
                }
            }
        }
        launch {
            while (true) {
                reportPresence(api, true)
                delay(30_000)
            }
        }
        launch {
            mutableState.map { chat -> chat.detail?.let { d -> d.messages.joinToString("|") { "${it.id}:${it.status}" } + "#${d.busy}" } }
                .distinctUntilChanged().debounce(250).collect { key ->
                    if (key == null) return@collect
                    refreshTrace(api, id)
                    refreshUsage(api, id)
                }
        }
        launch {
            // While a run is going, the meter and the trace follow it.
            liveTracePoll(mutableState.map { it.busy }).collect {
                refreshTrace(api, id)
                refreshUsage(api, id)
            }
        }
        launch {
            session.messageTarget.collect { resolveTarget(api, id) }
        }
        api.stream(id, connection = { up -> mutableState.update { if (up == it.reconnecting) it.copy(reconnecting = !up) else it } })
            .collect { event ->
                if (current.sessionId != id) return@collect
                when (event) {
                    SessionEvent.Removed -> unavailableChat(id)
                    is SessionEvent.Updated -> {
                        val liveAt = clock()
                        lastLiveDetailAt = liveAt
                        prefetcher?.invalidateOlderThan(id, liveAt)
                        val detail = event.detail
                        if (event.fresh) windowBase++
                        val agent = catalog.state.value.agents.firstOrNull { it.id == detail.session.agentId }
                        mutableState.update {
                            val (nextOlder, nextOlderLoaded) = if (event.fresh) {
                                trimOlderToWindow(it.older, it.detail?.messages.orEmpty(), detail.messages, detail.before)
                                    .let { kept -> kept to kept.isNotEmpty() }
                            } else mergeLiveWindowIntoOlder(
                                older = it.older,
                                olderLoaded = it.olderLoaded,
                                previousLive = it.detail?.messages.orEmpty(),
                                nextLive = detail.messages,
                                nextBefore = detail.before,
                            )
                            it.copy(
                                detail = detail,
                                older = nextOlder,
                                olderLoaded = nextOlderLoaded,
                                olderCursor = if (nextOlderLoaded) it.olderCursor else null,
                                session = detail.session,
                                agent = agent ?: it.agent,
                                streamError = null,
                                reconnecting = false,
                                fromCache = false,
                                steeringRequests = if (detail.busy) it.steeringRequests else emptySet(),
                                steeringMessageIds = if (detail.busy) it.steeringMessageIds else emptySet(),
                            )
                        }
                        persistTranscript(id, detail.busy)
                        reconcile(api, id, detail)
                        markLatestRead()
                        resolveTarget(api, id)
                    }
                }
            }
    }

    private fun unavailableChat(id: String) {
        if (current.sessionId != id || homeClearPrompt.value?.clearing == true) return
        if (linkedSessionId == null) {
            if (catalog.closeUnavailableChat(id)) {
                mutableState.update { it.copy(notice = UiText.Resource(R.string.chat_err_gone)) }
            }
        } else {
            mutableState.update { it.copy(unavailable = true, reconnecting = false) }
        }
    }

    private suspend fun refreshTrace(api: ReiApi, id: String) {
        val generation = ++traceGeneration
        val startedAt = clock()
        try {
            val page = api.trace(id)
            if (generation != traceGeneration) return
            lastLiveTraceAt = maxOf(lastLiveTraceAt, startedAt)
            mutableState.update { chat ->
                if (chat.sessionId != id) return@update chat
                val newest = page.runs.map { it.runId }.toSet()
                val keptOlder = chat.runs.filter { it.runId !in newest }
                chat.copy(
                    runs = (keptOlder + page.runs).distinctBy { it.runId },
                    traceLoaded = true,
                    traceOlder = if (chat.traceOlder != null && chat.runs.size > page.runs.size) chat.traceOlder else page.next,
                )
            }
        } catch (failure: CancellationException) {
            throw failure
        } catch (_: Exception) {
            mutableState.update { it.copy(traceLoaded = true) }
        }
    }

    fun loadOlderActivity() {
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        val before = current.traceOlder ?: return
        viewModelScope.launch {
            try {
                val page = api.trace(id, before)
                mutableState.update { chat ->
                    if (chat.sessionId != id) chat else chat.copy(runs = (page.runs + chat.runs).distinctBy { it.runId }, traceOlder = page.next)
                }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                fail(failure)
            }
        }
    }

    private suspend fun refreshUsage(api: ReiApi, id: String) {
        try {
            val usage = api.contextUsage(id)
            mutableState.update { if (it.sessionId == id) it.copy(usage = usage) else it }
        } catch (failure: CancellationException) {
            throw failure
        } catch (_: Exception) {
            // The meter is optional.
        }
    }

    private suspend fun reportPresence(api: ReiApi, shown: Boolean) {
        try {
            api.presence(shown)
        } catch (failure: IOException) {
            if (failure is ReiApiException && failure.status == 401) session.reportFailure(failure)
        }
    }

    private fun markLatestRead() {
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        if (!visible.value || !atBottom.value) return
        val latest = current.detail?.messages?.lastOrNull {
            it.createdAt > 0 && !it.internal &&
                (it.role == "assistant" || it.role == "trigger" && it.trigger != null && it.runId == null)
        } ?: return
        // The time too: a Continue writes into the same reply, which is then newer and unread again.
        val key = "${latest.id}:${latest.createdAt}"
        if (key == lastRead) return
        lastRead = key
        viewModelScope.launch {
            try {
                api.markRead(id, latest.id, latest.createdAt)
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: IOException) {
                lastRead = null
                if (failure is ReiApiException && failure.status == 401) session.reportFailure(failure)
            }
        }
    }

    // ---- opening at a message ----------------------------------------------------------------------------------

    private suspend fun resolveTarget(api: ReiApi, id: String) {
        val target = session.messageTarget.value?.takeIf { it.sessionId == id } ?: return
        if (resolving || current.detail == null) return
        if (current.fromCache) {
            resolveLocalTarget(id)
            return
        }
        resolving = true
        try {
            var cursor = if (current.olderLoaded) current.olderCursor else current.detail?.before
            while (current.sessionId == id && session.messageTarget.value == target) {
                if (current.messages.any { it.id == target.messageId }) {
                    session.consumeMessageTarget(target)
                    mutableState.update { it.copy(focus = target.messageId) }
                    return
                }
                val before = cursor ?: break
                val page = api.transcript(id, before)
                if (current.sessionId != id) return
                cursor = page.before?.takeUnless { it == before }
                mutableState.update {
                    it.copy(older = (page.items + it.older).distinctBy(Message::id), olderCursor = cursor, olderLoaded = true)
                }
            }
        } catch (failure: CancellationException) {
            throw failure
        } catch (_: IOException) {
            // The transcript is still readable if the target could not be found.
        } finally {
            resolving = false
        }
        session.consumeMessageTarget(target)
    }

    /** Scrolls the transcript to [messageId], loading older history pages when needed. */
    fun focusMessage(messageId: String) {
        if (current.messages.any { it.id == messageId }) {
            mutableState.update { it.copy(focus = messageId) }
            return
        }
        val api = session.currentApi ?: run {
            mutableState.update { it.copy(notice = UiText.Resource(R.string.chat_reply_source_unavailable)) }
            return
        }
        val id = current.sessionId ?: return
        viewModelScope.launch {
            var cursor = current.olderPageCursor
            var pages = 0
            var found = false
            try {
                while (current.sessionId == id && cursor != null && pages < 25) {
                    val before = cursor
                    val page = api.transcript(id, before)
                    if (current.sessionId != id) return@launch
                    cursor = page.before?.takeUnless { it == before }
                    pages++
                    mutableState.update {
                        it.copy(
                            older = (page.items + it.older).distinctBy(Message::id),
                            olderCursor = cursor,
                            olderLoaded = true,
                        )
                    }
                    if (page.items.any { it.id == messageId } || current.messages.any { it.id == messageId }) {
                        found = true
                        break
                    }
                }
            } catch (failure: CancellationException) {
                throw failure
            } catch (_: IOException) {
                // Handled below as unavailable if not found in loaded messages.
            }
            if (current.sessionId == id) {
                if (found || current.messages.any { it.id == messageId }) {
                    mutableState.update { it.copy(focus = messageId) }
                } else {
                    mutableState.update { it.copy(notice = UiText.Resource(R.string.chat_reply_source_unavailable)) }
                }
            }
        }
    }

    fun consumeFocus(messageId: String) {
        mutableState.update { if (it.focus == messageId) it.copy(focus = null) else it }
    }

    fun loadOlder() {
        if (session.state.value.offline) return
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        if (current.loadingOlder) return
        val cursor = current.olderPageCursor ?: return
        mutableState.update { it.copy(loadingOlder = true) }
        val base = windowBase
        viewModelScope.launch {
            try {
                val page = api.transcript(id, cursor)
                mutableState.update {
                    // A rewind while the page was on its way moved the start of the chat: this page belongs to the old one.
                    if (it.sessionId != id || (base != windowBase && it.olderPageCursor != cursor)) it
                    else it.copy(older = (page.items + it.older).distinctBy(Message::id), olderCursor = page.before, olderLoaded = true)
                }
                persistTranscript(id, busy = false, force = true)
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                if (current.sessionId == id) fail(failure)
            } finally {
                mutableState.update { if (it.sessionId == id) it.copy(loadingOlder = false) else it }
            }
        }
    }

    private fun persistTranscript(id: String, busy: Boolean, force: Boolean = false) {
        val store = offlineStore ?: return
        val now = System.currentTimeMillis()
        if (!force && busy && now - lastTranscriptPersistMs < LiveTracePollMs) return
        lastTranscriptPersistMs = now
        val snapshot = current
        if (snapshot.sessionId != id) return
        val messages = snapshot.messages
        val before = snapshot.olderPageCursor
        viewModelScope.launch(dispatchers.io) {
            runCatching { store.cacheChatTranscript(id, before, messages) }
        }
    }

    // ---- composing and sending ---------------------------------------------------------------------------------

    fun editDraft(text: String) {
        if (text == typed) return
        val mentions = updateMentions(typed, text, current.mentions)
        persistComposerText(text, mentions)
        mutableState.update { it.copy(mentions = mentions, referenceError = null) }
    }

    private fun persistComposerText(text: String, mentions: List<MessageMention>) {
        typed = text
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        val key = chatDraftKey(api.serverUrl, id)
        local.edit {
            putString(key, text)
            putString("$key:mentions", Json.encodeToString(mentions))
        }
    }

    internal fun addContext(choice: ContextChoice, draft: String? = null, start: Int? = null, end: Int? = null) {
        if (!choice.available) return
        if (draft != null) editDraft(draft)
        val from = start ?: typed.length
        val to = end ?: from
        if (from !in 0..typed.length || to !in from..typed.length) return
        val label = choice.title.trim().replace(Regex("\\s+"), " ").take(240)
        if (label.isBlank()) return
        val prefix = if (from > 0 && !typed[from - 1].isWhitespace()) " " else ""
        val token = "@$label"
        val inserted = "$prefix$token "
        val mentionStart = from + prefix.length
        val shifted = editMentions(current.mentions, from, to, inserted.length)
        replaceComposerText(
            typed.replaceRange(from, to, inserted),
            (shifted + MessageMention(choice.kind.wire, choice.id, label, mentionStart, mentionStart + token.length)).sortedBy { it.start },
            from + inserted.length,
        )
    }

    internal fun removeContext(mention: MessageMention, draft: String) {
        editDraft(draft)
        if (mention !in current.mentions) return
        val end = mention.end + if (typed.getOrNull(mention.end) == ' ') 1 else 0
        replaceComposerText(typed.removeRange(mention.start, end), editMentions(current.mentions, mention.start, end, 0), mention.start)
    }

    private fun replaceComposerText(text: String, mentions: List<MessageMention> = emptyList(), cursor: Int? = null) {
        persistComposerText(text, mentions)
        mutableState.update {
            it.copy(draft = text, draftEpoch = it.draftEpoch + 1, draftCursor = cursor, mentions = mentions, referenceError = null)
        }
    }

    private inline fun <reified T> readList(key: String): List<T> =
        local.getString(key, null)?.let { runCatching { Json.decodeFromString<List<T>>(it) }.getOrNull() }.orEmpty()

    private inline fun <reified T> readValue(key: String): T? =
        local.getString(key, null)?.let { runCatching { Json.decodeFromString<T>(it) }.getOrNull() }

    /** Selects a message as the single reply reference for the next send. */
    fun setReplyTo(message: Message) {
        if (!message.canReference()) return
        updateReplyTo(message.toReference())
    }

    /** Clears the active reply reference from the composer draft. */
    fun clearReplyTo() = updateReplyTo(null)

    fun setAttachedLocation(location: LocationFix?) {
        mutableState.update { it.copy(attachedLocation = location) }
    }

    /** Looks for the phone's location with [find] and attaches it, or says why it could not. */
    fun attachLocation(find: suspend () -> LocationFix) {
        val id = current.sessionId ?: return
        if (current.locating) return
        mutableState.update { it.copy(locating = true) }
        viewModelScope.launch {
            val fix = try {
                find()
            } catch (failure: CancellationException) {
                throw failure
            } catch (_: Exception) {
                null
            }
            mutableState.update {
                when {
                    it.sessionId != id -> it
                    fix == null -> it.copy(locating = false, notice = UiText.Resource(R.string.location_err_unavailable))
                    else -> it.copy(locating = false, attachedLocation = fix)
                }
            }
        }
    }

    fun locationRefused() = mutableState.update { it.copy(notice = UiText.Resource(R.string.location_err_permission_denied)) }

    suspend fun resolveLocationRequest(sessionId: String, requestId: String, decision: String, location: LocationFix?) {
        val api = session.currentApi ?: return
        api.resolveLocationRequest(sessionId, requestId, decision, location)
    }

    private fun updateReplyTo(reference: MessageReference?) {
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        val key = "${chatDraftKey(api.serverUrl, id)}:replyTo"
        local.edit {
            if (reference != null) putString(key, Json.encodeToString(reference))
            else remove(key)
        }
        mutableState.update { it.copy(replyTo = reference) }
    }

    internal fun refreshBusySendMode() {
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        viewModelScope.launch {
            try {
                val mode = api.busySendMode()
                mutableState.update { if (it.sessionId == id) it.copy(busySendMode = mode) else it }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // Keep the last loaded setting through temporary outages.
            }
        }
    }

    internal fun refreshVoiceSettings() {
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        viewModelScope.launch {
            try {
                val parsed = parseVoiceSettings(api.request("GET", listOf("api", "settings", "voice")))
                mutableState.update { if (it.sessionId == id) it.copy(voiceSettings = parsed) else it }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // Voice settings are optional while offline or against older servers.
            }
        }
    }

    /** Inserts dictated text at the cursor with smart boundary spaces and preserved mention offsets. */
    fun insertVoiceText(spoken: String, selectionStart: Int? = null, selectionEnd: Int? = null) {
        val trimmed = spoken.trim()
        if (trimmed.isEmpty()) return
        val start = selectionStart ?: typed.length
        val end = selectionEnd ?: start
        val spliced = spliceVoiceText(typed, start, end, trimmed, current.mentions)
        if (spliced.inserted.isEmpty()) return
        replaceComposerText(spliced.text, spliced.mentions, spliced.cursor)
        if (current.voiceSettings?.autoSend == true && !current.busy && !current.waitingForAnswer) {
            send()
        }
    }

    /** An unsent message goes back to the composer (unless you have already typed something new). */
    private fun restoreDraft(text: String) {
        if (typed.isBlank()) typed = text
        replaceComposerText(typed, current.mentions)
    }

    fun addAttachment(attachment: AttachmentRef) {
        val id = current.sessionId ?: return
        val error = tryAddAttachment(id, attachment) ?: return
        mutableState.update { it.copy(notice = error) }
    }

    private fun tryAddAttachment(sessionId: String, attachment: AttachmentRef): UiText? {
        if (current.sessionId != sessionId) return null
        val attachments = current.attachments
        if (attachments.any { it.versionId == attachment.versionId }) {
            return UiText.Resource(R.string.chat_err_already_attached)
        }
        if (attachments.size >= AttachmentRef.MaxCount || attachments.sumOf { it.size } + attachment.size > AttachmentRef.MaxTotalBytes) {
            return UiText.Resource(R.string.chat_err_attachment_limit)
        }
        updateAttachments(attachments + attachment)
        return null
    }

    fun removeAttachment(attachment: AttachmentRef) = updateAttachments(current.attachments - attachment)

    private fun updateAttachments(attachments: List<AttachmentRef>) {
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        local.edit { putString("${chatDraftKey(api.serverUrl, id)}:attachments", attachmentsJson(attachments)) }
        mutableState.update { it.copy(attachments = attachments) }
    }

    private fun loadAttachments(key: String): List<AttachmentRef> {
        val saved = local.getString("$key:attachments", null) ?: return emptyList()
        return runCatching { Json.parseToJsonElement(saved).jsonArray.map { AttachmentRef.fromJson(it.jsonObject) } }.getOrDefault(emptyList())
    }

    fun loadSkills() {
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        if (current.skillsLoaded) return
        viewModelScope.launch {
            try {
                val skills = api.sessionSkills(id)
                mutableState.update { if (it.sessionId == id) it.copy(skills = skills, skillsLoaded = true) else it }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                fail(failure)
            }
        }
    }

    fun selectSkill(skill: SkillOption) {
        val selected = current.selectedSkills
        if (selected.none { it.id == skill.id }) updateSkills(selected + skill)
    }

    fun removeSkill(skill: SkillOption) = updateSkills(current.selectedSkills - skill)

    private fun updateSkills(skills: List<SkillOption>) {
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        local.edit { putString("${chatDraftKey(api.serverUrl, id)}:skills", Json.encodeToString(skills)) }
        mutableState.update { it.copy(selectedSkills = skills) }
    }

    fun compact(instructions: String? = null) {
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        if (current.busy) {
            mutableState.update { it.copy(notice = UiText.Resource(R.string.chat_err_compact_busy)) }
            return
        }
        // The command leaves the composer at once, as a message does: the answer waits for the chat's queue, and by then
        // another chat may be open or something else typed.
        val command = typed
        replaceComposerText("")
        viewModelScope.launch {
            try {
                api.compactSession(id, UUID.randomUUID().toString(), instructions)
                mutableState.update { if (it.sessionId == id) it.copy(notice = UiText.Resource(R.string.chat_notice_compacting)) else it }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                giveBackText(api, id, command)
                fail(failure)
            }
        }
    }

    fun send(whenBusy: BusySendMode? = null) {
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        if (session.state.value.offline) {
            mutableState.update { it.copy(notice = UiText.Resource(R.string.chat_offline_draft_saved)) }
            return
        }
        val text = typed.trim()
        val offset = typed.indexOfFirst { !it.isWhitespace() }.coerceAtLeast(0)
        val mentions = current.mentions.map { it.at(-offset) }
        val attachments = current.attachments
        if ((text.isEmpty() && attachments.isEmpty()) || current.pending != null || current.uploading) return
        if (attachments.isEmpty() && current.selectedSkills.isEmpty() && mentions.isEmpty()) {
            val compactMatch = Regex("^/compact(?:\\s+([\\s\\S]*))?$", RegexOption.IGNORE_CASE).matchEntire(text)
            if (compactMatch != null) {
                compact(compactMatch.groupValues[1].trim().ifEmpty { null })
                return
            }
        }
        val key = chatDraftKey(api.serverUrl, id)
        val request = UUID.randomUUID().toString()
        val mode = (whenBusy ?: current.busySendMode).takeIf { current.busy }
        val replyTo = current.replyTo
        val location = current.attachedLocation
        val send = PendingSend(request, text, attachments, current.selectedSkills, mentions = mentions, whenBusy = mode, replyTo = replyTo, location = location)
        // Saved before the call, so an interrupted send can be checked and retried with the same request id.
        local.edit().putString("$key:request", request).putString("$key:request:text", text)
            .putString("$key:request:attachments", attachmentsJson(attachments))
            .putString("$key:request:skills", Json.encodeToString(send.skills))
            .putString("$key:request:mentions", Json.encodeToString(mentions))
            .putString("$key:request:mode", mode?.wire)
            .apply { if (replyTo != null) putString("$key:request:replyTo", Json.encodeToString(replyTo)) else remove("$key:request:replyTo") }
            .apply { if (location != null) putString("$key:request:location", Json.encodeToString(location)) else remove("$key:request:location") }
            .remove(key).remove("$key:attachments").remove("$key:skills").remove("$key:mentions").remove("$key:replyTo").apply()
        typed = ""
        mutableState.update {
            it.copy(pending = send, draft = "", draftEpoch = it.draftEpoch + 1, draftCursor = null,
                attachments = emptyList(), selectedSkills = emptyList(), mentions = emptyList(), replyTo = null, attachedLocation = null, referenceError = null,
                steeringRequests = if (mode == BusySendMode.Steer) it.steeringRequests + request else it.steeringRequests)
        }
        deliver(api, id, send)
    }

    fun retrySend() {
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        val send = current.pending?.takeIf { it.failed } ?: return
        mutableState.update { it.copy(pending = send.copy(failed = false, error = null)) }
        viewModelScope.launch {
            // It may have arrived while the answer was lost.
            try {
                if (api.session(id).messages.any { it.requestId == send.requestId }) {
                    clearPending(api, id, send.requestId)
                    return@launch
                }
            } catch (failure: CancellationException) {
                throw failure
            } catch (_: Exception) {
                // Send again below; the request id keeps it from running twice.
            }
            deliver(api, id, send.copy(failed = false, error = null))
        }
    }

    /** Give up on an unsent message: its text goes back to the composer. */
    fun discardPending() {
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        val send = current.pending ?: return
        clearPending(api, id, send.requestId)
        restoreSend(send)
    }

    private fun deliver(api: ReiApi, id: String, send: PendingSend) {
        mutableState.update { it.copy(sending = true) }
        viewModelScope.launch {
            try {
                api.sendMessage(id, send.requestId, send.text, send.attachments, send.skills, send.mentions, send.whenBusy, send.replyTo?.messageId, send.location)
                clearPersisted(api, id, send.requestId)
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: ReiApiException) {
                if (failure.status in setOf(401, 426)) {
                    session.reportFailure(failure)
                } else if (failure.status in 400..499 && failure.status != 408 && current.sessionId == id) {
                    // Rei refused it: back to the composer with the reason.
                    clearPending(api, id, send.requestId)
                    restoreSend(send)
                    mutableState.update {
                        if (failure.code == "bad_mention") it.copy(referenceError = UiText.Resource(
                            R.string.composer_reference_send_error, reason(failure)))
                        else it.copy(notice = reason(failure))
                    }
                } else {
                    markFailed(id, send.requestId, UiText.Resource(R.string.chat_err_not_sent_reason, reason(failure)))
                }
            } catch (failure: Exception) {
                markFailed(id, send.requestId, UiText.Resource(R.string.chat_err_not_sent_reason, reason(failure)))
            } finally {
                mutableState.update { it.copy(sending = false) }
            }
        }
    }

    private fun markFailed(id: String, request: String, message: UiText) {
        mutableState.update {
            if (it.sessionId == id && it.pending?.requestId == request) it.copy(pending = it.pending.copy(failed = true, error = message)) else it
        }
    }

    /** Puts a message that was cancelled before it ran back in the composer, before anything typed since. */
    fun useAsDraft(message: Message) = prependDraft(message.text, message.mentions, message.fileReferences, message.skills, message.replyTo)

    private fun prependDraft(
        text: String,
        mentions: List<MessageMention>,
        attachments: List<AttachmentRef>,
        skills: List<SkillOption>,
        replyTo: MessageReference? = null,
    ) {
        val prefix = if (typed.isBlank()) text else "$text\n"
        val next = if (typed.isBlank()) text else prefix + typed
        replaceComposerText(next, mentions + current.mentions.map { it.at(prefix.length) })
        updateAttachments((attachments + current.attachments).distinctBy { it.versionId })
        updateSkills((skills + current.selectedSkills).distinctBy { it.id })
        if (replyTo != null) updateReplyTo(replyTo)
    }

    /** Text Rei did not take goes back to its chat's draft, before anything typed since, also when another chat is open. */
    private fun giveBackText(api: ReiApi, id: String, text: String) {
        if (current.sessionId == id) {
            prependDraft(text, emptyList(), emptyList(), emptyList())
            return
        }
        val key = chatDraftKey(api.serverUrl, id)
        val since = local.getString(key, "").orEmpty()
        val prefix = if (since.isBlank()) text else "$text\n"
        val mentions = readList<MessageMention>("$key:mentions").map { it.at(prefix.length) }
        local.edit {
            putString(key, if (since.isBlank()) text else prefix + since)
            putString("$key:mentions", Json.encodeToString(if (since.isBlank()) emptyList() else mentions))
        }
    }

    private fun restoreSend(send: PendingSend) {
        prependDraft(send.text, send.mentions, send.attachments, send.skills, send.replyTo)
        mutableState.update {
            it.copy(steeringRequests = it.steeringRequests - send.requestId, attachedLocation = it.attachedLocation ?: send.location)
        }
    }

    private fun reconcile(api: ReiApi, id: String, detail: SessionDetail) {
        val pending = current.pending ?: return
        if (detail.messages.any { it.requestId == pending.requestId }) clearPending(api, id, pending.requestId)
    }

    private fun clearPersisted(api: ReiApi, id: String, request: String) {
        val key = chatDraftKey(api.serverUrl, id)
        if (local.getString("$key:request", null) != request) return
        local.edit {
            remove("$key:request").remove("$key:request:text").remove("$key:request:attachments")
            remove("$key:request:skills").remove("$key:request:mentions").remove("$key:request:mode").remove("$key:request:replyTo")
            remove("$key:request:location")
        }
    }

    private fun clearPending(api: ReiApi, id: String, request: String) {
        clearPersisted(api, id, request)
        mutableState.update { if (it.sessionId == id && it.pending?.requestId == request) it.copy(pending = null) else it }
    }

    fun stop() {
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        mutableState.update { it.copy(stopping = true) }
        viewModelScope.launch {
            try {
                api.cancel(id)
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                fail(failure)
            } finally {
                mutableState.update { it.copy(stopping = false) }
            }
        }
    }

    fun continueRun() = act { api, id -> api.continueRun(id) }

    // ---- message actions ---------------------------------------------------------------------------------------

    /** Edit a message you wrote: the chat rewinds to just before it and the new text runs there, as a new version. */
    fun edit(message: Message, text: String, clearReplyTo: Boolean = false, onAccepted: () -> Unit = {}) {
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        if (current.editSend?.sending == true) return
        mutableState.update { it.copy(editSend = EditSend(message.id, sending = true)) }
        viewModelScope.launch {
            try {
                rerun(api, id, message, text, clearReplyTo)
                mutableState.update { if (it.sessionId == id) it.copy(editSend = null) else it }
                onAccepted()
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                if (failure is ReiApiException && failure.status in setOf(401, 426)) session.reportFailure(failure)
                if (current.sessionId == id && current.editSend?.messageId == message.id) {
                    mutableState.update { it.copy(editSend = EditSend(message.id, sending = false, error = reason(failure))) }
                } else {
                    // The sheet that held the text is gone, so the chat's composer keeps it.
                    giveBackText(api, id, text)
                    mutableState.update { if (it.sessionId == id) it.copy(notice = reason(failure)) else it }
                }
            }
        }
    }

    /** The edit sheet closed. An edit still on its way comes back to the composer if Rei does not take it. */
    fun closeEdit() = mutableState.update { it.copy(editSend = null) }

    /** Run your message again from the same point. */
    fun retry(message: Message) = act { api, id -> rerun(api, id, message, message.text) }

    private suspend fun rerun(api: ReiApi, id: String, message: Message, text: String, clearReplyTo: Boolean = false) {
        val session = api.editMessage(id, message.id, text, clearReplyTo = clearReplyTo)
        if (session.id != id) openChat(session.id)
    }

    fun fork(message: Message) = act { api, id -> openChat(api.forkSession(id, message.id).id) }

    fun switchVersion(message: Message, next: Boolean) = act { api, id -> api.switchVersion(id, message.id, next) }

    fun steerMessage(message: Message) {
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        if (message.id in current.steeringMessageIds) return
        mutableState.update { it.copy(steeringMessageIds = it.steeringMessageIds + message.id) }
        viewModelScope.launch {
            try {
                api.steerMessage(id, message.id)
                mutableState.update { state ->
                    val requestId = message.requestId
                    state.copy(
                        steeringRequests = if (state.sessionId == id && requestId != null) {
                            state.steeringRequests + requestId
                        } else {
                            state.steeringRequests
                        },
                    )
                }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                fail(failure)
            } finally {
                mutableState.update { it.copy(steeringMessageIds = it.steeringMessageIds - message.id) }
            }
        }
    }

    private fun openChat(id: String) {
        if (linkedSessionId == null) catalog.openChat(id) else requestedLinkedChat.value = id
    }

    private fun act(block: suspend (ReiApi, String) -> Unit) {
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        viewModelScope.launch {
            try {
                block(api, id)
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                fail(failure)
            }
        }
    }

    /** Uploads picked files into [sessionId] on [viewModelScope] so rotating mid-upload does not abort them. */
    fun uploadAttachments(resolver: ContentResolver, sessionId: String, uris: List<Uri>) {
        val api = session.currentApi ?: return
        if (uris.isEmpty() || current.uploading || current.sessionId != sessionId) return
        uploadJob = viewModelScope.launch {
            mutableState.update { if (it.sessionId == sessionId) it.copy(uploading = true) else it }
            try {
                val result = uploadAttachmentBatch(
                    items = uris,
                    hasRoom = { current.sessionId == sessionId && current.attachments.size < AttachmentRef.MaxCount },
                    isStillActive = { current.sessionId == sessionId },
                    upload = { uri ->
                        val staged = preprocessor?.stage(
                            uri,
                            dev.rei.android.feature.media.StageOptions(
                                preset = behavior?.state?.value?.mediaPreset ?: dev.rei.android.data.MediaPreset.Balanced,
                                stripGps = behavior?.state?.value?.stripGps ?: true,
                            ),
                        )
                        if (staged != null) {
                            try {
                                api.uploadAttachment(sessionId, staged.displayName, fileUploadBody(staged.file, staged.mimeType))
                            } finally {
                                staged.file.deleteQuietly()
                            }
                        } else {
                            val (name, body) = withContext(dispatchers.io) { resolver.uploadBody(uri) }
                            api.uploadAttachment(sessionId, name, body)
                        }
                    },
                    attach = { attachment -> tryAddAttachment(sessionId, attachment) },
                )
                if (result.authFailure != null) session.reportFailure(result.authFailure)
                if (result.notice != null) {
                    mutableState.update { if (it.sessionId == sessionId) it.copy(notice = result.notice) else it }
                }
            } finally {
                mutableState.update { if (it.sessionId == sessionId) it.copy(uploading = false) else it }
            }
        }
    }

    /**
     * Applies a share handed off from ShareActivity: puts its text in the composer and uploads the already-staged files
     * as chat attachments. Each staged file is removed as soon as its upload succeeds, so a failed upload loses
     * nothing and the periodic staging sweep handles anything that was never accepted.
     */
    fun acceptShareHandoff(text: String, files: List<StagedFile>): Boolean {
        val api = session.currentApi ?: return false
        val sessionId = current.sessionId ?: return false
        if (current.uploading) {
            mutableState.update { it.copy(notice = UiText.Resource(R.string.share_chat_busy)) }
            return false
        }
        if (text.isNotBlank()) {
            val merged = if (typed.isBlank()) text else "$typed\n\n$text"
            // The shared text follows the draft, so every reference in the draft keeps its place.
            replaceComposerText(merged, current.mentions)
        }
        if (files.isEmpty()) return true
        uploadJob = viewModelScope.launch {
            mutableState.update { if (it.sessionId == sessionId) it.copy(uploading = true) else it }
            try {
                val result = uploadAttachmentBatch(
                    items = files,
                    hasRoom = { current.sessionId == sessionId && current.attachments.size < AttachmentRef.MaxCount },
                    isStillActive = { current.sessionId == sessionId },
                    upload = { staged ->
                        api.uploadAttachment(sessionId, staged.displayName, fileUploadBody(staged.file, staged.mimeType))
                            .also { staged.file.deleteQuietly() }
                    },
                    attach = { attachment -> tryAddAttachment(sessionId, attachment) },
                )
                if (result.authFailure != null) session.reportFailure(result.authFailure)
                if (result.notice != null) {
                    mutableState.update { if (it.sessionId == sessionId) it.copy(notice = result.notice) else it }
                }
            } finally {
                mutableState.update { if (it.sessionId == sessionId) it.copy(uploading = false) else it }
            }
        }
        return true
    }

    /** Decide an approval. Runs in the application scope so rotation does not cancel the HTTP request. */
    suspend fun decide(approval: ReiApproval, approve: Boolean, length: String, hours: Int?): ReiApproval =
        session.decideApproval(approval.id, approve, length, hours)

    // ---- agent settings and chat management ---------------------------------------------------------------------

    fun setModel(model: String) = updateAgent { api, agent -> api.updateAgentSettings(agent.id, model = model) }

    /** The model of the agent's home chat; null makes it the same as the agent's model. */
    fun setHomeModel(model: String?) = updateAgent { api, agent -> api.updateAgentSettings(agent.id, homeModel = model, clearHomeModel = model == null) }

    fun setEffort(level: String) = updateAgent { api, agent -> api.updateAgentSettings(agent.id, thinkingLevel = level) }

    private fun updateAgent(block: suspend (ReiApi, ChatAgent) -> ChatAgent) {
        val api = session.currentApi ?: return
        val agent = current.agent ?: return
        viewModelScope.launch {
            try {
                val updated = block(api, agent)
                mutableState.update { it.copy(agent = updated) }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                fail(failure)
            }
        }
    }

    /** Choose this chat's permission level. [onSaved] runs once Rei has saved it; on failure the level goes back and [ChatUiState.profileError] says why. */
    fun setProfile(next: ChatProfile, onSaved: () -> Unit = {}) {
        val api = session.currentApi ?: return
        val id = current.sessionId ?: return
        if (current.savingProfile) return
        if (next == current.profile) {
            onSaved()
            return
        }
        mutableState.update { it.startProfileChange(next) }
        viewModelScope.launch {
            try {
                api.updateSessionProfile(id, next)
                mutableState.update { if (it.sessionId == id) it.finishProfileChange(next) else it }
                onSaved()
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                if (failure is ReiApiException && failure.status in setOf(401, 426)) {
                    mutableState.update { if (it.sessionId == id) it.copy(profileChoice = null, savingProfile = false) else it }
                    session.reportFailure(failure)
                } else {
                    mutableState.update { if (it.sessionId == id) it.failProfileChange(reason(failure)) else it }
                }
            }
        }
    }

    fun clearProfileError() = mutableState.update { it.copy(profileError = null) }

    fun setShowDetails(value: Boolean) = details.set(value)

    fun rename(title: String) { current.sessionId?.let { catalog.renameChat(it, title) } }

    fun pin(pinned: Boolean) { current.sessionId?.let { catalog.pinChat(it, pinned) } }

    fun delete() { current.sessionId?.let { catalog.deleteChat(it, deleteForks = false) } }

    internal fun openClearHome() {
        val home = (current.detail?.session ?: current.session)?.takeIf { it.origin == "home" } ?: return
        val name = current.agent?.takeIf { it.id == home.agentId }?.name ?: home.title
        val prompt = HomeClearPrompt(home, name)
        homeClearPrompt.value = prompt
        loadHomeClearScope(prompt)
    }

    internal fun retryHomeClearScope() {
        val failed = homeClearPrompt.value?.takeIf { !it.loading && it.scope == null } ?: return
        val retry = failed.copy(loading = true, error = null)
        homeClearPrompt.value = retry
        loadHomeClearScope(retry)
    }

    private fun loadHomeClearScope(prompt: HomeClearPrompt) {
        val api = session.currentApi ?: return
        viewModelScope.launch {
            try {
                val scope = api.homeChatScope(prompt.home.id)
                homeClearPrompt.compareAndSet(prompt, prompt.copy(scope = scope, loading = false))
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                reportClearFailure(prompt, failure)
            }
        }
    }

    internal fun confirmClearHome(withBranches: Boolean) {
        val prompt = homeClearPrompt.value?.takeIf {
            !it.clearing && it.scope != null && current.sessionId == it.home.id
        } ?: return
        val pending = prompt.copy(clearing = true, error = null)
        homeClearPrompt.value = pending
        viewModelScope.launch {
            try {
                catalog.clearHomeChat(prompt.home, if (withBranches) prompt.scope?.forks.orEmpty() else emptySet())
                homeClearPrompt.compareAndSet(pending, null)
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                reportClearFailure(pending, failure)
            }
        }
    }

    internal fun dismissClearHome() {
        if (homeClearPrompt.value?.clearing != true) homeClearPrompt.value = null
    }

    private fun reportClearFailure(prompt: HomeClearPrompt, failure: Exception) {
        if (failure is ReiApiException && failure.status in setOf(401, 426)) session.reportFailure(failure)
        homeClearPrompt.compareAndSet(prompt, prompt.copy(loading = false, clearing = false, error = reason(failure)))
    }

    fun consumeNotice() = mutableState.update { it.copy(notice = null) }

    fun showNotice(message: String) = mutableState.update { it.copy(notice = UiText.Literal(message)) }

    private fun fail(failure: Exception) {
        if (failure is ReiApiException && failure.status in setOf(401, 426)) {
            session.reportFailure(failure)
        } else {
            mutableState.update { it.copy(notice = reason(failure)) }
        }
    }

    private fun reason(failure: Exception): UiText = when (failure) {
        is ReiApiException -> failure.message.orEmpty().takeIf { it.isNotBlank() }?.let(UiText::Literal)
            ?: UiText.Resource(R.string.chat_err_request)
        is IOException -> UiText.Resource(R.string.chat_err_network)
        else -> UiText.Resource(R.string.chat_err_unreadable)
    }

    private fun attachmentsJson(attachments: List<AttachmentRef>) = JsonArray(attachments.map { it.toJson() }).toString()

    companion object {
        fun factory(container: AppContainer, linkedSessionId: String? = null): ViewModelProvider.Factory = viewModelFactory {
            initializer {
                ChatViewModel(
                    session = container.sessionRepository,
                    catalog = container.chatCatalogRepository,
                    local = container.chatPreferences,
                    details = container.showDetailsStore,
                    dispatchers = container.dispatchers,
                    linkedSessionId = linkedSessionId,
                    preprocessor = container.mediaPreprocessor,
                    behavior = container.behaviorStore,
                    offlineStore = container.offlineStore,
                    prefetcher = container.notificationPrefetcher,
                )
            }
        }
    }
}
