package dev.rei.android.feature.spaces

import androidx.compose.runtime.Immutable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import dev.rei.android.R
import dev.rei.android.data.ChatCatalogRepository
import dev.rei.android.data.GlobalEvent
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.SpaceActionResponse
import dev.rei.android.data.SpaceArchivedException
import dev.rei.android.data.SpaceDataOp
import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceStaleRevisionException
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpacesRepository
import dev.rei.android.data.UpdateSpaceRequest
import dev.rei.android.data.ensureSpacePairedSession
import dev.rei.android.data.markSpaceViewed
import dev.rei.android.data.mutateSpace
import dev.rei.android.data.offline.OfflineReadCache
import dev.rei.android.data.space
import dev.rei.android.data.spaceAction
import dev.rei.android.data.trashSpace
import dev.rei.android.data.updateSpace
import dev.rei.android.di.AppContainer
import dev.rei.android.ui.UiText
import dev.rei.android.ui.asUiText
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** A snackbar-worthy action result: an A2UI action was sent to the paired chat. */
@Immutable
data class SpaceActionNotice(
    val sessionId: String,
    val agentName: String,
    val message: UiText,
)

@Immutable
data class SpaceDetailUiState(
    val detail: SpaceDetail? = null,
    val loading: Boolean = false,
    val loaded: Boolean = false,
    val error: UiText? = null,
    val actionError: UiText? = null,
    val busy: Boolean = false,
    val chatOpening: Boolean = false,
    val trashed: Boolean = false,
    val actionNotice: SpaceActionNotice? = null,
    val offline: Boolean = false,
    /** [detail] is the copy kept on this phone; the server has not confirmed it since this Space was opened. */
    val fromCache: Boolean = false,
    /** Why [detail] could not be brought up to date. It may be old. */
    val staleReason: UiText? = null,
) {
    /** The kept copy is only for looking at when the server could not be asked about it: a change would start from old data. */
    val savedCopyOnly: Boolean get() = fromCache && staleReason != null
}

/**
 * State and operations for one Space: live detail, explicit catch-up tracking, direct zero-LLM mutations,
 * agentic actions dispatched to the paired chat, and live refresh on `spaces.changed`.
 */
class SpaceDetailViewModel(
    private val session: SessionRepository,
    private val spaces: SpacesRepository,
    private val spaceId: String,
    private val catalog: ChatCatalogRepository? = null,
    private val offlineStore: OfflineReadCache? = null,
) : ViewModel() {
    private val mutableState = MutableStateFlow(SpaceDetailUiState(offline = session.state.value.offline))
    val state: StateFlow<SpaceDetailUiState> = mutableState.asStateFlow()

    private val mutationGate = Mutex()
    private var loadJob: kotlinx.coroutines.Job? = null

    init {
        viewModelScope.launch {
            session.state.map { it.offline }.distinctUntilChanged().collect { isOffline ->
                mutableState.update { it.copy(offline = isOffline) }
            }
        }
        viewModelScope.launch {
            session.state.map { it.offline }.distinctUntilChanged().drop(1).collect { isOffline ->
                if (!isOffline) reload(quiet = true)
            }
        }
        viewModelScope.launch {
            session.globalEvents.collect { event ->
                handleGlobalEvent(event)
            }
        }
        load()
    }

    internal fun handleGlobalEvent(event: GlobalEvent) {
        when (event) {
            is GlobalEvent.SpacesChanged ->
                if (event.spaceId == null || event.spaceId == spaceId) reload(quiet = true)
            is GlobalEvent.Snapshot -> reload(quiet = true)
            else -> Unit
        }
    }

    val spaceIdValue: String get() = spaceId

    fun load() = reload(quiet = false)

    fun retry() = reload(quiet = false)

    /** Reloads in the background (after a sheet changes feeds or access) without replacing the visible detail. */
    fun refreshQuietly() = reload(quiet = true)

    /** Runs a user-triggered write in the ViewModel scope so rotation or navigation does not cancel it. */
    fun launchWrite(block: suspend SpaceDetailViewModel.() -> Unit) {
        viewModelScope.launch {
            try {
                block()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // The ViewModel keeps the error in state so the screen can show it.
            }
        }
    }

    fun consumeActionNotice() {
        mutableState.update { it.copy(actionNotice = null) }
    }

    private fun reload(quiet: Boolean) {
        val api = session.currentApi ?: return
        if (mutableState.value.trashed) return
        if (!quiet && (loadJob?.isActive == true)) return
        loadJob?.cancel()
        loadJob = viewModelScope.launch {
            if (!quiet) mutableState.update { it.copy(loading = true, error = null) }
            val cached = if (mutableState.value.detail == null) {
                withContext(Dispatchers.IO) { offlineStore?.cachedSpaceDetail(spaceId) }
            } else {
                null
            }
            if (cached != null && mutableState.value.detail == null) {
                mutableState.update {
                    it.copy(detail = cached, loading = false, loaded = true, error = null, fromCache = true)
                }
            }
            if (session.state.value.offline) {
                val hasDetail = mutableState.value.detail != null
                mutableState.update {
                    it.copy(
                        loading = false,
                        loaded = true,
                        fromCache = hasDetail,
                        staleReason = null,
                        error = if (hasDetail) null else UiText.Resource(R.string.spaces_offline_uncached),
                    )
                }
                return@launch
            }
            try {
                val fetched = api.space(spaceId)
                if (session.currentApi !== api) return@launch
                withContext(Dispatchers.IO) { offlineStore?.cacheSpaceDetail(fetched) }
                mutableState.update {
                    val notice = it.actionNotice
                    it.copy(
                        detail = fetched,
                        loading = false,
                        loaded = true,
                        error = null,
                        fromCache = false,
                        staleReason = null,
                        actionNotice = notice,
                    )
                }
                spaces.applySpace(fetched.space)
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                if (failure is ReiApiException && failure.status in setOf(401, 426)) {
                    session.reportFailure(failure)
                }
                if (session.currentApi !== api) return@launch
                val hasDetail = mutableState.value.detail != null
                if (failure is ReiApiException && failure.status == 404) {
                    // Deleted or moved to Trash somewhere else. The kept copy goes too, here and in the widgets.
                    spaces.removeSpace(spaceId)
                    mutableState.update {
                        it.copy(
                            detail = null, loading = false, loaded = true, fromCache = false, staleReason = null,
                            error = UiText.Resource(R.string.space_detail_gone),
                        )
                    }
                } else if (hasDetail) {
                    mutableState.update {
                        it.copy(
                            loading = false, loaded = true, error = null,
                            staleReason = failure.asUiText(UiText.Resource(R.string.spaces_load_failed)),
                        )
                    }
                } else {
                    mutableState.update {
                        it.copy(
                            loading = false,
                            loaded = true,
                            error = failure.asUiText(UiText.Resource(R.string.spaces_load_failed)),
                        )
                    }
                }
            }
        }
    }

    /** Applies a detail returned by one of the management sheets and keeps the shared index in sync. */
    fun applyDetail(detail: SpaceDetail) {
        mutableState.update { it.copy(detail = detail, loaded = true, loading = false, error = null, fromCache = false, staleReason = null) }
        spaces.applySpace(detail.space)
        offlineStore?.let { store ->
            viewModelScope.launch(Dispatchers.IO) { runCatching { store.cacheSpaceDetail(detail) } }
        }
    }

    /** Takes over the Space's paired chat. The rest of the summary stays: it may have changed while the request ran. */
    private fun applyPairedChat(sessionId: String, agentId: String? = null) {
        var paired: SpaceSummary? = null
        mutableState.update { state ->
            val detail = state.detail ?: return@update state
            val space = detail.space.copy(pairedSessionId = sessionId, pairedAgentId = agentId ?: detail.space.pairedAgentId)
            paired = space
            state.copy(detail = detail.copy(space = space))
        }
        paired?.let(spaces::applySpace)
    }

    suspend fun togglePinned() {
        val detail = mutableState.value.detail ?: return
        performUpdate(UpdateSpaceRequest(pinned = !detail.space.pinned))
    }

    suspend fun toggleArchive() {
        val detail = mutableState.value.detail ?: return
        val next = if (detail.space.status == SpaceStatus.Archived) SpaceStatus.Active else SpaceStatus.Archived
        performUpdate(UpdateSpaceRequest(status = next))
    }

    suspend fun update(patch: UpdateSpaceRequest) {
        performUpdate(patch)
    }

    private suspend fun performUpdate(patch: UpdateSpaceRequest) {
        val api = session.currentApi ?: return
        mutableState.update { it.copy(busy = true, error = null) }
        try {
            val updated = api.updateSpace(spaceId, patch)
            applyDetail(updated)
        } catch (failure: CancellationException) {
            throw failure
        } catch (failure: Exception) {
            if (failure is ReiApiException && failure.status in setOf(401, 426)) session.reportFailure(failure)
            mutableState.update { it.copy(error = failure.asUiText(UiText.Resource(R.string.spaces_update_failed))) }
            throw failure
        } finally {
            mutableState.update { it.copy(busy = false) }
        }
    }

    suspend fun markCaughtUp() {
        val api = session.currentApi ?: return
        mutableState.update { it.copy(busy = true, error = null) }
        try {
            val updated = api.markSpaceViewed(spaceId)
            applyDetail(updated)
        } catch (failure: CancellationException) {
            throw failure
        } catch (failure: Exception) {
            if (failure is ReiApiException && failure.status in setOf(401, 426)) session.reportFailure(failure)
            mutableState.update { it.copy(error = failure.asUiText(UiText.Resource(R.string.spaces_update_failed))) }
            throw failure
        } finally {
            mutableState.update { it.copy(busy = false) }
        }
    }

    suspend fun trash() {
        val api = session.currentApi ?: return
        mutableState.update { it.copy(busy = true, error = null) }
        try {
            api.trashSpace(spaceId)
            spaces.removeSpace(spaceId, incrementTrash = true)
            mutableState.update { it.copy(busy = false, trashed = true) }
        } catch (failure: CancellationException) {
            throw failure
        } catch (failure: Exception) {
            if (failure is ReiApiException && failure.status in setOf(401, 426)) session.reportFailure(failure)
            mutableState.update {
                it.copy(
                    busy = false,
                    error = failure.asUiText(UiText.Resource(R.string.spaces_trash_failed)),
                )
            }
            throw failure
        }
    }

    /**
     * Applies a direct zero-LLM data operation against the latest space revision. A stale revision reloads the
     * Space and surfaces a clear refresh message. Serialised so rapid checklist/board moves cannot race.
     */
    suspend fun mutate(op: SpaceDataOp): JsonElement? = mutationGate.withLock {
        val api = session.currentApi ?: return@withLock null
        val before = mutableState.value.detail ?: return@withLock null
        if (before.space.status == SpaceStatus.Archived) {
            val failure = SpaceArchivedException()
            mutableState.update { it.copy(actionError = failure.uiText) }
            throw failure
        }
        mutableState.update { it.copy(actionError = null) }
        try {
            val updated = api.mutateSpace(spaceId, UUID.randomUUID().toString(), before.space.revision, op)
            applyDetail(updated)
            JsonPrimitive(updated.space.revision)
        } catch (failure: CancellationException) {
            throw failure
        } catch (failure: Exception) {
            handleWriteFailure(api, failure, R.string.spaces_update_failed)
        }
    }

    /** Unit-returning adapter for the A2UI SurfaceHost callback. */
    suspend fun mutateForSurface(op: SpaceDataOp) {
        mutate(op)
    }

    /**
     * Sends a full A2UI action envelope to POST /api/spaces/:id/actions and records its paired session.
     * [dataModel] is the surface's live local data (including unsaved input edits), defaulting to the loaded model.
     */
    suspend fun dispatchAction(actionEnvelope: JsonObject, dataModel: JsonObject? = null): SpaceActionResponse? {
        val api = session.currentApi ?: return null
        val detail = mutableState.value.detail ?: return null
        if (detail.space.status == SpaceStatus.Archived) {
            val failure = SpaceArchivedException()
            mutableState.update { it.copy(actionError = failure.uiText) }
            throw failure
        }
        return try {
            val response = api.spaceAction(
                id = spaceId,
                requestId = UUID.randomUUID().toString(),
                revision = detail.space.revision,
                action = actionEnvelope,
                dataModel = dataModel ?: detail.dataModel,
            )
            val agentName = pairedAgentName(detail.space)
            applyPairedChat(response.sessionId)
            mutableState.update {
                it.copy(
                    actionError = null,
                    actionNotice = SpaceActionNotice(
                        sessionId = response.sessionId,
                        agentName = agentName,
                        message = UiText.Resource(R.string.space_detail_sent_to, agentName),
                    ),
                )
            }
            response
        } catch (failure: CancellationException) {
            throw failure
        } catch (failure: Exception) {
            handleWriteFailure(api, failure, R.string.spaces_action_failed)
        }
    }

    /** Unit-returning adapter for the A2UI SurfaceHost callback. */
    suspend fun dispatchActionForSurface(actionEnvelope: JsonObject, dataModel: JsonObject) {
        dispatchAction(actionEnvelope, dataModel)
    }

    /**
     * Ensures the Space's paired chat session exists (reusing pairedSessionId when known, otherwise calling
     * POST /api/spaces/:id/paired-session with the paired agent), and returns its session id.
     */
    suspend fun openPairedChat(): String? {
        val api = session.currentApi ?: return null
        val detail = mutableState.value.detail ?: return null
        detail.space.pairedSessionId?.takeIf { it.isNotBlank() }?.let { return it }
        mutableState.update { it.copy(chatOpening = true, error = null) }
        return try {
            val agentId = detail.space.pairedAgentId?.takeIf { it.isNotBlank() }
            val paired = api.ensureSpacePairedSession(spaceId, agentId)
            applyPairedChat(paired.sessionId, paired.agentId.takeIf { it.isNotBlank() })
            paired.sessionId
        } catch (failure: CancellationException) {
            throw failure
        } catch (failure: Exception) {
            if (failure is ReiApiException && failure.status in setOf(401, 426)) session.reportFailure(failure)
            mutableState.update { it.copy(error = failure.asUiText(UiText.Resource(R.string.spaces_chat_failed))) }
            null
        } finally {
            mutableState.update { it.copy(chatOpening = false) }
        }
    }

    private fun pairedAgentName(space: SpaceSummary): String {
        val agents = catalog?.state?.value?.agents.orEmpty()
        val id = space.pairedAgentId ?: catalog?.state?.value?.selectedAgentId
        return agents.firstOrNull { it.id == id }?.name ?: agents.firstOrNull()?.name ?: "Rei"
    }

    private fun isStale(failure: Exception): Boolean =
        failure is ReiApiException && (failure.code == "stale_revision" || failure.code == "stale_surface" || failure.status == 409)

    /** Maps a failed write to localized state and throws the exception the surface/Canvas layer should surface. */
    private suspend fun handleWriteFailure(api: ReiApi, failure: Exception, fallbackRes: Int): Nothing {
        if (failure is ReiApiException && failure.status in setOf(401, 426)) session.reportFailure(failure)
        if (isStale(failure)) {
            runCatching { api.space(spaceId) }.onSuccess { fresh ->
                if (session.currentApi === api) applyDetail(fresh)
            }
            val stale = SpaceStaleRevisionException()
            mutableState.update { it.copy(actionError = stale.uiText) }
            throw stale
        }
        val message = failure.asUiText(UiText.Resource(fallbackRes))
        mutableState.update { it.copy(actionError = message) }
        throw failure
    }

    companion object {
        fun factory(container: AppContainer, spaceId: String): ViewModelProvider.Factory = viewModelFactory {
            initializer {
                SpaceDetailViewModel(
                    session = container.sessionRepository,
                    spaces = container.spacesRepository,
                    spaceId = spaceId,
                    catalog = container.chatCatalogRepository,
                    offlineStore = container.offlineStore,
                )
            }
        }
    }
}
