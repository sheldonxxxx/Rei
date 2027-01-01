package dev.rei.android.feature.knowledge

import android.content.ContentResolver
import android.net.Uri
import android.provider.DocumentsContract
import androidx.compose.runtime.Immutable
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.createSavedStateHandle
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import dev.rei.android.R
import dev.rei.android.data.KnowledgePageData
import dev.rei.android.data.KnowledgePageContentData
import dev.rei.android.data.KnowledgeDownload
import dev.rei.android.data.MessageMention
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.UndoAction
import dev.rei.android.data.WorkspaceRepository
import dev.rei.android.data.offline.KnowledgeSyncConflict
import dev.rei.android.data.offline.KnowledgeWritePayload
import dev.rei.android.data.offline.LongDrafts
import dev.rei.android.data.offline.OfflinePayloads
import dev.rei.android.data.offline.OfflineStore
import dev.rei.android.data.offline.OutboxOp
import dev.rei.android.data.offline.OutboxState
import dev.rei.android.data.offline.SavedText
import dev.rei.android.data.offline.SyncEngine
import dev.rei.android.data.offline.SyncScheduler
import dev.rei.android.data.offline.asUnconfirmed
import dev.rei.android.data.addTag
import dev.rei.android.data.createKnowledgePage
import dev.rei.android.data.knowledgePage
import dev.rei.android.data.knowledgeDownload
import dev.rei.android.data.patchKnowledgePage
import dev.rei.android.data.previewKnowledgeSource
import dev.rei.android.data.restoreKnowledgeRevision
import dev.rei.android.data.saveKnowledgeSource
import dev.rei.android.data.restoreKnowledgePage
import dev.rei.android.data.saveKnowledgePage
import dev.rei.android.data.setKnowledgePinned
import dev.rei.android.data.trashKnowledgePage
import dev.rei.android.di.AppContainer
import dev.rei.android.ui.UiText
import dev.rei.android.ui.asUiText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** The overlay target for "write a new page": no page id yet. */
const val NewPageTarget = "new"

/** The editor's working copy of the four things a page edit changes. */
data class PageDraft(
    val title: String = "",
    val description: String = "",
    val body: String = "",
    val tags: List<String> = emptyList(),
)

internal fun PageDraft.toSource(): String = buildString {
    appendLine("---")
    appendLine("title: ${JsonPrimitive(title)}")
    if (description.isNotBlank()) appendLine("description: ${JsonPrimitive(description)}")
    appendLine("tags: ${JsonArray(tags.map(::JsonPrimitive))}")
    appendLine("---")
    append(body)
}

internal fun KnowledgePageContentData.toDraft() = PageDraft(title, description, body, tags)

internal data class SyncReconcileResult(
    val state: PageUiState,
    val syncedRevision: Int? = null,
)

/** Reconciles cached sync state with [current], advancing base revision only when our own queued save synced. */
internal fun reconcileSyncConflictState(
    current: PageUiState,
    conflict: KnowledgeSyncConflict?,
    queued: Boolean,
    cached: KnowledgePageData?,
): SyncReconcileResult {
    val wasQueued = current.queuedOffline
    var next = current.copy(syncConflict = conflict, queuedOffline = queued)
    var syncedRevision: Int? = null
    if (!queued && conflict == null && cached != null) {
        if (!current.editing) {
            val merged = current.page?.let { prev ->
                cached.copy(
                    ancestors = cached.ancestors.ifEmpty { prev.ancestors },
                    children = cached.children.ifEmpty { prev.children },
                )
            } ?: cached
            next = next.copy(
                page = merged,
                draft = PageDraft(merged.title, merged.description, merged.body, merged.tags),
            )
        } else if (wasQueued && (current.page == null || cached.revision > current.page.revision)) {
            syncedRevision = cached.revision
            next = next.copy(
                page = (current.page ?: cached).copy(
                    title = cached.title,
                    description = cached.description,
                    body = cached.body,
                    tags = cached.tags,
                    revision = cached.revision,
                    updatedAt = cached.updatedAt,
                ),
            )
        }
    }
    return SyncReconcileResult(next, syncedRevision)
}

/** Keeps the queued local draft and its original base revision when displaying a server fetch with a pending save. */
internal fun resolveQueuedOfflinePage(
    serverPage: KnowledgePageData,
    queuedLocal: KnowledgePageData?,
    queuedBaseRevision: Int?,
): KnowledgePageData = queuedLocal?.let {
    serverPage.copy(
        title = it.title,
        description = it.description,
        body = it.body,
        tags = it.tags,
        revision = queuedBaseRevision ?: it.revision,
    )
} ?: serverPage

/** Builds the adopted page snapshot after an initial offline create synced before a second offline save. */
internal fun adoptedOfflineSavePage(
    targetId: String,
    parentId: String?,
    created: KnowledgePageData?,
    draft: PageDraft,
    revision: Int,
    nowMs: Long = System.currentTimeMillis(),
): KnowledgePageData = (created ?: KnowledgePageData(
    id = targetId,
    parentId = parentId,
    title = draft.title,
    description = draft.description,
    tags = draft.tags,
    revision = revision,
    locked = false,
    pinned = false,
    trashedAt = null,
    updatedAt = nowMs,
    updatedBy = "",
    body = draft.body,
    ancestors = emptyList(),
    children = emptyList(),
    inbox = false,
)).copy(
    title = draft.title,
    description = draft.description,
    body = draft.body,
    tags = draft.tags,
    revision = revision,
)

@Immutable
data class PageUiState(
    /** Null for a page being written; the id once it exists. */
    val pageId: String? = null,
    val page: KnowledgePageData? = null,
    val loading: Boolean = true,
    val error: UiText? = null,
    val editing: Boolean = false,
    val draft: PageDraft = PageDraft(),
    val tagEntry: String = "",
    val tagError: UiText? = null,
    val saving: Boolean = false,
    val saveError: UiText? = null,
    /** The server holds a newer revision than the one being edited (HTTP 409). */
    val conflict: Boolean = false,
    val conflictServer: KnowledgePageData? = null,
    val source: String? = null,
    val convertingSource: Boolean = false,
    val updatingPage: Boolean = false,
    /** A queued capture or save lost a race with another writer. */
    val syncConflict: KnowledgeSyncConflict? = null,
    /** The last save is on this phone and waits for a connection. */
    val queuedOffline: Boolean = false,
) {
    val isNew get() = pageId == null
    private val original get() = page?.let { PageDraft(it.title, it.description, it.body, it.tags) } ?: PageDraft()

    /** Anything differs from what was opened, so leaving would lose it. */
    val dirty get() = editing && (draft != original || source?.let { it != draft.toSource() } == true || tagEntry.isNotBlank())

    /** Title is the one required field. */
    val canSave get() = !loading && !saving && !convertingSource && (isNew || page != null && dirty) &&
        (source != null || draft.title.isNotBlank())
}

sealed interface PageEvent {
    data object Close : PageEvent
}

private const val KeyPageId = "knowledge_page_id"
private const val KeyEditing = "knowledge_page_editing"
private const val KeyDraftTitle = "knowledge_draft_title"
private const val KeyDraftDescription = "knowledge_draft_description"
private const val KeyDraftBody = "knowledge_draft_body"
private const val KeyDraftTags = "knowledge_draft_tags"
private const val KeyTagEntry = "knowledge_tag_entry"
private const val KeySource = "knowledge_draft_source"
private const val KeyBaseRevision = "knowledge_base_revision"
private const val KeyAskChat = "knowledge_ask_chat"
private const val KeyAskRequest = "knowledge_ask_request"
private const val KeyAskAgent = "knowledge_ask_agent"
private const val KeyAskQuestion = "knowledge_ask_question"
private const val KeyQueuedCreate = "knowledge_queued_create"

/**
 * One Knowledge page: read view first, an editor on demand, favorite, Trash and restore.
 * Scoped to its own NavBackStackEntry with [SavedStateHandle] so rotation and process death preserve unsaved edits.
 */
class KnowledgePageViewModel(
    initialTarget: String,
    private val session: SessionRepository,
    private val workspace: WorkspaceRepository,
    private val savedStateHandle: SavedStateHandle,
    private val parentId: String? = null,
    private val syncEngine: SyncEngine? = null,
    private val offlineStore: OfflineStore? = null,
    private val requestSync: () -> Unit = {},
    longDrafts: LongDrafts? = null,
) : ViewModel() {
    private val savedBody = SavedText(savedStateHandle, KeyDraftBody, longDrafts)
    private val savedSource = SavedText(savedStateHandle, KeySource, longDrafts)
    private val savedPageId: String? = if (savedStateHandle.contains(KeyPageId)) {
        savedStateHandle.get<String>(KeyPageId)
    } else {
        initialTarget.takeIf { it != NewPageTarget }
    }
    private val restoredEditing: Boolean = savedStateHandle.get<Boolean>(KeyEditing) ?: (savedPageId == null)
    private val restoredDraft = PageDraft(
        title = savedStateHandle.get<String>(KeyDraftTitle).orEmpty(),
        description = savedStateHandle.get<String>(KeyDraftDescription).orEmpty(),
        body = savedBody.value.orEmpty(),
        tags = savedStateHandle.get<ArrayList<String>>(KeyDraftTags)?.toList().orEmpty(),
    )

    private val mutable = MutableStateFlow(
        PageUiState(
            pageId = savedPageId,
            loading = savedPageId != null,
            editing = restoredEditing,
            draft = restoredDraft,
            tagEntry = savedStateHandle.get<String>(KeyTagEntry).orEmpty(),
            source = savedSource.value,
        ),
    )
    val state: StateFlow<PageUiState> = mutable.asStateFlow()

    private val eventsFlow = MutableSharedFlow<PageEvent>(extraBufferCapacity = 4)
    val events: SharedFlow<PageEvent> = eventsFlow.asSharedFlow()

    private var load: Job? = null
    private var pendingDownload: KnowledgeDownload? = null
    /** The editor already has the state from the save that emitted the next pages-changed signal. */
    private var skipOwnPagesChange = false
    private val api: ReiApi? get() = session.currentApi

    init {
        if (savedPageId != null) {
            fetch(savedPageId, keepEditing = restoredEditing)
        }
        viewModelScope.launch {
            offlineStore?.changes?.collect { refreshSyncConflict() }
        }
        viewModelScope.launch {
            workspace.pagesChanged.collect {
                if (skipOwnPagesChange) {
                    skipOwnPagesChange = false
                } else if (!mutable.value.editing) {
                    refreshRead()
                }
            }
        }
    }

    private fun refreshSyncConflict() {
        val store = offlineStore ?: return
        val engine = syncEngine ?: return
        val pageId = mutable.value.pageId
        if (pageId == null) {
            val queuedId = savedStateHandle.get<String>(KeyQueuedCreate) ?: return
            viewModelScope.launch {
                val created = withContext(Dispatchers.IO) {
                    val item = store.outboxItem(queuedId) ?: return@withContext null
                    if (item.state == OutboxState.Done && item.targetId != null) store.knowledgeBody(item.targetId)?.let { item.targetId } else null
                }
                val target = created ?: return@launch
                if (mutable.value.editing && mutable.value.dirty) return@launch
                val page = withContext(Dispatchers.IO) { cachedPage(target) } ?: return@launch
                adoptCreatedPage(page)
            }
            return
        }
        viewModelScope.launch {
            val snapshot = withContext(Dispatchers.IO) {
                val conflict = engine.knowledgeConflict(pageId)
                val queued = store.outboxForPage(pageId).any { it.op == OutboxOp.KnowledgeSave }
                val cached = cachedPage(pageId)
                Triple(conflict, queued, cached)
            }
            val (conflict, queued, cached) = snapshot
            var syncedRevision: Int? = null
            mutable.update { current ->
                val result = reconcileSyncConflictState(current, conflict, queued, cached)
                syncedRevision = result.syncedRevision
                result.state
            }
            syncedRevision?.let { savedStateHandle[KeyBaseRevision] = it }
        }
    }

    private fun adoptCreatedPage(page: KnowledgePageData) {
        savedStateHandle[KeyPageId] = page.id
        savedStateHandle.remove<String>(KeyQueuedCreate)
        clearSource()
        persistDraftState(editing = false, draft = PageDraft(page.title, page.description, page.body, page.tags), tagEntry = "")
        mutable.value = PageUiState(pageId = page.id, page = page, loading = false)
        workspace.notifyPagesChanged()
        workspace.showNotice(UiText.Resource(R.string.knowledge_saved_offline))
    }

    fun keepMineConflict() {
        val conflict = mutable.value.syncConflict ?: return
        viewModelScope.launch {
            withContext(Dispatchers.IO) { syncEngine?.keepMine(conflict.outboxId) }
            requestSync()
            mutable.update { it.copy(syncConflict = null) }
        }
    }

    fun keepServerConflict() {
        val conflict = mutable.value.syncConflict ?: return
        viewModelScope.launch {
            withContext(Dispatchers.IO) { syncEngine?.keepServer(conflict.outboxId) }
            val page = mutable.value.page
            val next = page?.copy(body = conflict.serverBody, revision = conflict.serverRevision)
            val draft = next?.let { PageDraft(it.title, it.description, it.body, it.tags) } ?: mutable.value.draft
            persistDraftState(editing = false, draft = draft, tagEntry = "")
            mutable.update { it.copy(syncConflict = null, saveError = null, page = next, draft = draft, editing = false) }
        }
    }

    fun saveConflictCopy() {
        val conflict = mutable.value.syncConflict ?: return
        viewModelScope.launch {
            withContext(Dispatchers.IO) { syncEngine?.saveAsCopy(conflict.outboxId) }
            requestSync()
            mutable.update { it.copy(syncConflict = null) }
            workspace.showNotice(UiText.Resource(R.string.sync_saved_copy))
        }
    }

    fun retry() {
        val id = mutable.value.pageId ?: return
        mutable.update { s -> s.copy(error = null, loading = true) }
        fetch(id, keepEditing = mutable.value.editing)
    }

    private fun fetch(id: String, keepEditing: Boolean = false) {
        val api = api ?: return
        load?.cancel()
        load = viewModelScope.launch {
            val cached = withContext(Dispatchers.IO) { cachedPage(id) }
            if (cached != null && mutable.value.page == null) {
                mutable.update { current ->
                    val preserveDraft = current.editing
                    current.copy(
                        page = cached,
                        loading = false,
                        error = null,
                        editing = preserveDraft,
                        draft = if (preserveDraft) current.draft else PageDraft(cached.title, cached.description, cached.body, cached.tags),
                    )
                }
            }
            if (session.state.value.offline) {
                if (cached == null && mutable.value.page == null) {
                    mutable.update {
                        it.copy(loading = false, error = UiText.Resource(R.string.knowledge_page_err_offline_uncached))
                    }
                }
                refreshSyncConflict()
                return@launch
            }
            try {
                val page = api.knowledgePage(id)
                val queuedSnapshot = withContext(Dispatchers.IO) {
                    val pendingSave = offlineStore?.outboxForPage(id)?.firstOrNull { it.op == OutboxOp.KnowledgeSave }
                    val local = if (pendingSave != null) cachedPage(id) else null
                    val baseRev = pendingSave?.baseRevision?.toIntOrNull() ?: local?.revision
                    local to baseRev
                }
                val (queuedLocal, queuedBaseRev) = queuedSnapshot
                withContext(Dispatchers.IO) { offlineStore?.cacheKnowledgePage(page) }
                val shown = resolveQueuedOfflinePage(page, queuedLocal, queuedBaseRev)
                mutable.update { current ->
                    val preserveDraft = current.editing
                    val nextDraft = if (preserveDraft) current.draft else PageDraft(shown.title, shown.description, shown.body, shown.tags)
                    current.copy(
                        page = shown,
                        loading = false,
                        error = null,
                        saving = false,
                        conflict = false,
                        conflictServer = null,
                        saveError = null,
                        editing = preserveDraft,
                        draft = nextDraft,
                        queuedOffline = queuedLocal != null,
                    )
                }
                refreshSyncConflict()
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                val fallback = cached ?: if (offlineFailure(failure)) withContext(Dispatchers.IO) { cachedPage(id) } else null
                if (fallback != null) {
                    mutable.update { current ->
                        val preserveDraft = current.editing
                        current.copy(
                            page = fallback,
                            loading = false,
                            error = null,
                            editing = preserveDraft,
                            draft = if (preserveDraft) current.draft else PageDraft(fallback.title, fallback.description, fallback.body, fallback.tags),
                        )
                    }
                } else {
                    mutable.update { it.copy(loading = false, error = failure.asUiText(UiText.Resource(R.string.knowledge_page_err_open))) }
                }
            }
        }
    }

    /** The last server copy kept on this phone, for opening a page when the network is down. */
    private fun cachedPage(id: String): KnowledgePageData? {
        val store = offlineStore ?: return null
        val node = store.knowledgeNode(id) ?: return null
        val body = store.knowledgeBody(id) ?: return null
        return KnowledgePageData(
            id = node.id,
            parentId = node.parentId,
            title = node.title,
            description = node.description,
            tags = body.tags,
            revision = body.baseRevision,
            locked = node.locked,
            pinned = node.pinned,
            trashedAt = null,
            updatedAt = node.updatedAt,
            updatedBy = "",
            body = body.body,
            ancestors = store.cachedKnowledgeAncestors(id),
            children = store.cachedKnowledgeChildren(id),
            inbox = node.inbox,
        )
    }

    fun edit() {
        val page = mutable.value.page ?: return
        if (page.trashed || mutable.value.updatingPage) return
        val draft = PageDraft(page.title, page.description, page.body, page.tags)
        savedStateHandle[KeyBaseRevision] = page.revision
        persistDraftState(editing = true, draft = draft, tagEntry = "")
        mutable.update { it.copy(editing = true, draft = draft, saveError = null, conflict = false, conflictServer = null, tagEntry = "", tagError = null) }
    }

    fun cancelEdit() {
        val page = mutable.value.page
        val draft = page?.let { PageDraft(it.title, it.description, it.body, it.tags) } ?: PageDraft()
        persistDraftState(editing = false, draft = draft, tagEntry = "")
        clearSource()
        mutable.update {
            it.copy(editing = false, saveError = null, conflict = false, conflictServer = null, tagEntry = "", tagError = null, draft = draft, source = null)
        }
    }

    fun refreshRead() {
        val current = mutable.value
        if (current.page != null && !current.editing && !current.updatingPage) fetch(current.page.id)
    }

    fun setSource(value: String) {
        savedSource.value = value
        mutable.update { it.copy(source = value, saveError = null) }
    }

    fun editSource() {
        val state = mutable.value
        addTag(state.draft.tags, state.tagEntry).fold(
            onSuccess = { tags ->
                val draft = state.draft.copy(tags = tags)
                persistDraftState(true, draft, "")
                mutable.update { it.copy(draft = draft, tagEntry = "", tagError = null) }
                setSource(draft.toSource())
            },
            onFailure = { failure -> mutable.update { it.copy(saveError = failure.asUiText(UiText.Resource(R.string.knowledge_page_err_save))) } },
        )
    }

    fun editForm() {
        val source = mutable.value.source ?: return
        val api = api ?: return
        if (mutable.value.convertingSource) return
        mutable.update { it.copy(convertingSource = true, saveError = null) }
        viewModelScope.launch {
            try {
                val draft = api.previewKnowledgeSource(source).toDraft()
                if (mutable.value.source != source) return@launch
                savedSource.value = null
                persistDraftState(true, draft, "")
                mutable.update { it.copy(draft = draft, source = null) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                mutable.update { it.copy(saveError = failure.asUiText(UiText.Resource(R.string.knowledge_page_err_save))) }
            } finally {
                mutable.update { it.copy(convertingSource = false) }
            }
        }
    }

    private fun clearSource() {
        savedSource.value = null
        savedStateHandle.remove<Int>(KeyBaseRevision)
    }

    fun setTitle(value: String) {
        savedStateHandle[KeyDraftTitle] = value
        mutable.update { it.copy(draft = it.draft.copy(title = value)) }
    }

    fun setDescription(value: String) {
        savedStateHandle[KeyDraftDescription] = value
        mutable.update { it.copy(draft = it.draft.copy(description = value)) }
    }

    fun setBody(value: String) {
        savedBody.value = value
        mutable.update { it.copy(draft = it.draft.copy(body = value)) }
    }

    fun setTagEntry(value: String) {
        savedStateHandle[KeyTagEntry] = value
        mutable.update { it.copy(tagEntry = value, tagError = null) }
    }

    fun commitTag() {
        val current = mutable.value
        addTag(current.draft.tags, current.tagEntry).fold(
            onSuccess = { tags ->
                savedStateHandle[KeyDraftTags] = ArrayList(tags)
                savedStateHandle[KeyTagEntry] = ""
                mutable.update { it.copy(draft = it.draft.copy(tags = tags), tagEntry = "", tagError = null) }
            },
            onFailure = { failure -> mutable.update { it.copy(tagError = failure.asUiText(UiText.Resource(R.string.workspace_tag_too_long))) } },
        )
    }

    fun removeTag(tag: String) {
        val next = mutable.value.draft.tags - tag
        savedStateHandle[KeyDraftTags] = ArrayList(next)
        mutable.update { it.copy(draft = it.draft.copy(tags = next)) }
    }

    /** Saves the draft: creates the page when new, otherwise replaces the revision that was opened. */
    fun save() {
        val api = api ?: return
        val current = mutable.value
        if (!current.canSave) return
        // A tag typed but not yet added is added now rather than silently dropped.
        val tags = addTag(current.draft.tags, current.tagEntry).getOrElse { failure ->
            mutable.update { it.copy(saveError = failure.asUiText(UiText.Resource(R.string.knowledge_page_err_save))) }
            return
        }
        val draft = current.draft.copy(title = current.draft.title.trim(), tags = tags)
        val baseRevision = savedStateHandle.get<Int>(KeyBaseRevision) ?: current.page?.revision
        val queuedCreate = current.pageId == null && savedStateHandle.get<String>(KeyQueuedCreate) != null
        val queuedSave = current.pageId != null && current.queuedOffline
        if (queuedCreate || queuedSave || session.state.value.offline) {
            mutable.update { it.copy(saving = true, saveError = null) }
            viewModelScope.launch { saveOffline(current, draft, baseRevision) }
            return
        }
        mutable.update { it.copy(saving = true, saveError = null, conflict = false, conflictServer = null) }
        viewModelScope.launch {
            try {
                val page = when {
                    current.source != null -> api.saveKnowledgeSource(current.pageId, parentId, baseRevision, current.source)
                    current.page == null -> api.createKnowledgePage(draft.title, draft.description, draft.body, draft.tags, parentId)
                    else -> api.saveKnowledgePage(current.page.id, baseRevision ?: current.page.revision, draft.title, draft.description, draft.body, draft.tags)
                }
                savedStateHandle[KeyPageId] = page.id
                savedStateHandle.remove<String>(KeyQueuedCreate)
                clearSource()
                persistDraftState(editing = false, draft = PageDraft(page.title, page.description, page.body, page.tags), tagEntry = "")
                mutable.value = PageUiState(pageId = page.id, page = page, loading = false)
                skipOwnPagesChange = true
                workspace.notifyPagesChanged()
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: ReiApiException) {
                if (failure.status in setOf(401, 426)) session.reportFailure(failure)
                if (failure.status == 409) {
                    val pageId = current.page?.id
                    val server = pageId?.let { runCatching { api.knowledgePage(it) }.getOrNull() }
                    mutable.update {
                        it.copy(
                            saving = false,
                            conflict = true,
                            conflictServer = server,
                            saveError = UiText.Resource(R.string.knowledge_page_err_conflict),
                        )
                    }
                } else if (offlineFailure(failure)) {
                    saveOffline(current, draft, baseRevision, unanswered = true)
                } else {
                    mutable.update { it.copy(saving = false, saveError = failure.asUiText(UiText.Resource(R.string.knowledge_page_err_save))) }
                }
            } catch (failure: Exception) {
                if (offlineFailure(failure)) saveOffline(current, draft, baseRevision, unanswered = true)
                else mutable.update { it.copy(saving = false, saveError = failure.asUiText(UiText.Resource(R.string.knowledge_page_err_save))) }
            }
        }
    }

    private fun offlineFailure(failure: Exception): Boolean {
        val status = (failure as? ReiApiException)?.status
        return when {
            status != null -> status == 0 || status in 500..599
            failure is java.io.IOException -> true
            else -> false
        }
    }

    /**
     * Queues the draft locally and lets the worker retry it; the editor stays open and says so. [unanswered] means the
     * server was just asked to save it and may have done so.
     */
    private suspend fun saveOffline(current: PageUiState, draft: PageDraft, baseRevision: Int?, unanswered: Boolean = false) {
        val store = offlineStore
        if (store == null) {
            mutable.update { it.copy(saving = false, saveError = UiText.Resource(R.string.knowledge_page_err_save)) }
            return
        }
        if (current.source != null) {
            mutable.update { it.copy(saving = false, saveError = UiText.Resource(R.string.knowledge_page_err_save)) }
            return
        }
        val page = current.page
        val write = KnowledgeWritePayload(
            title = draft.title,
            description = draft.description,
            body = draft.body,
            tags = draft.tags,
            parentId = if (page == null) parentId else null,
        )
        val payload = OfflinePayloads.knowledge(write)
        val queuedId = if (page == null) savedStateHandle.get<String>(KeyQueuedCreate) else null
        var newQueuedCreateId: String? = null
        var adoptedCreatedPage: KnowledgePageData? = null
        var updatedExistingPage: KnowledgePageData? = null
        withContext(Dispatchers.IO) {
            if (page == null) {
                val existing = queuedId?.let(store::outboxItem)
                if (existing != null && existing.state == OutboxState.Done && existing.targetId != null) {
                    // The initial offline create already synced: adopt its page id and queue this newer draft on it.
                    val targetId = existing.targetId
                    val created = cachedPage(targetId)
                    val revision = created?.revision ?: 1
                    val savePayload = OfflinePayloads.knowledge(
                        KnowledgeWritePayload(
                            title = draft.title,
                            description = draft.description,
                            body = draft.body,
                            tags = draft.tags,
                            parentId = null,
                        ),
                    )
                    store.writeKnowledgeDraft(targetId, draft.title, draft.description, draft.body, draft.tags, revision)
                    val pending = store.outboxForPage(targetId).firstOrNull { it.op == OutboxOp.KnowledgeSave }
                    if (pending != null) {
                        store.rewritePayload(pending.id, OutboxOp.KnowledgeSave, savePayload, revision.toString(), targetId)
                    } else {
                        store.enqueue(OutboxOp.KnowledgeSave, targetId, revision.toString(), savePayload)
                    }
                    adoptedCreatedPage = adoptedOfflineSavePage(targetId, parentId, created, draft, revision)
                    return@withContext
                }
                val queued = existing?.let { OfflinePayloads.decodeKnowledge(it.payloadJson) }
                val unconfirmed = when {
                    unanswered -> write.asUnconfirmed()
                    queued?.unconfirmed != null -> queued.unconfirmed
                    existing?.lastError != null -> queued?.asUnconfirmed()
                    else -> null
                }
                val create = OfflinePayloads.knowledge(write.copy(unconfirmed = unconfirmed))
                if (existing != null) {
                    store.rewritePayload(existing.id, OutboxOp.KnowledgeCreate, create, null)
                } else {
                    newQueuedCreateId = store.enqueue(OutboxOp.KnowledgeCreate, null, null, create)
                }
            } else {
                val revision = baseRevision ?: page.revision
                store.writeKnowledgeDraft(page.id, draft.title, draft.description, draft.body, draft.tags, revision)
                val pending = store.outboxForPage(page.id).firstOrNull { it.op == OutboxOp.KnowledgeSave }
                if (pending != null) {
                    store.rewritePayload(pending.id, OutboxOp.KnowledgeSave, payload, revision.toString(), page.id)
                } else {
                    store.enqueue(OutboxOp.KnowledgeSave, page.id, revision.toString(), payload)
                }
                updatedExistingPage = page.copy(title = draft.title, description = draft.description, body = draft.body, tags = draft.tags)
            }
        }
        newQueuedCreateId?.let { savedStateHandle[KeyQueuedCreate] = it }
        val adopted = adoptedCreatedPage
        if (adopted != null) {
            savedStateHandle[KeyPageId] = adopted.id
            savedStateHandle.remove<String>(KeyQueuedCreate)
            savedStateHandle[KeyBaseRevision] = adopted.revision
            persistDraftState(editing = true, draft = draft, tagEntry = "")
            mutable.update {
                it.copy(
                    pageId = adopted.id,
                    page = adopted,
                    draft = draft,
                    editing = true,
                    saving = false,
                    queuedOffline = true,
                    saveError = null,
                )
            }
        } else {
            updatedExistingPage?.let { updated ->
                mutable.update { it.copy(page = updated, draft = draft) }
            }
            mutable.update { it.copy(saving = false, queuedOffline = true, saveError = null) }
        }
        requestSync()
        workspace.notifyPagesChanged()
        workspace.showNotice(UiText.Resource(R.string.knowledge_saved_offline))
    }

    /** After a direct 409: save the draft over the revision the server just reported. */
    fun keepMineAfterConflict() {
        val server = mutable.value.conflictServer ?: return
        savedStateHandle[KeyBaseRevision] = server.revision
        mutable.update { it.copy(conflict = false, conflictServer = null, saveError = null) }
        save()
    }

    /** After a direct 409: create the local draft as a separate page and open it. */
    fun saveCopyAfterConflict() {
        val api = api ?: return
        val current = mutable.value
        val draft = current.draft.copy(title = current.draft.title.ifBlank { prefillTitle(current.draft.body) })
        if (draft.title.isBlank() && draft.body.isBlank()) return
        mutable.update { it.copy(saving = true, saveError = null) }
        viewModelScope.launch {
            try {
                val page = api.createKnowledgePage(
                    draft.title + " (Conflict copy)",
                    draft.description,
                    draft.body,
                    draft.tags,
                    parentId,
                )
                savedStateHandle[KeyPageId] = page.id
                savedStateHandle.remove<String>(KeyQueuedCreate)
                clearSource()
                persistDraftState(editing = false, draft = PageDraft(page.title, page.description, page.body, page.tags), tagEntry = "")
                mutable.value = PageUiState(pageId = page.id, page = page, loading = false)
                workspace.notifyPagesChanged()
                workspace.showNotice(UiText.Resource(R.string.sync_saved_copy))
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                mutable.update { it.copy(saving = false, saveError = failure.asUiText(UiText.Resource(R.string.knowledge_page_err_save))) }
            }
        }
    }

    private fun prefillTitle(body: String): String = body.lineSequence().firstOrNull()?.trim()?.take(80).orEmpty()

    /** After a conflict: drop the draft and load the newer revision. */
    fun reloadLatest() {
        val id = mutable.value.pageId ?: return
        clearSource()
        persistDraftState(editing = false, draft = PageDraft(), tagEntry = "")
        mutable.update { s -> s.copy(editing = false, conflict = false, conflictServer = null, saveError = null, loading = true, source = null) }
        fetch(id, keepEditing = false)
    }

    fun togglePinned() {
        changeFlag { api, page -> api.setKnowledgePinned(page.id, !page.pinned) }
    }

    fun setLocked(locked: Boolean) {
        changeFlag { api, page -> api.patchKnowledgePage(page.id, buildJsonObject { put("locked", locked) }) }
    }

    private fun changeFlag(change: suspend (ReiApi, KnowledgePageData) -> KnowledgePageData) {
        val api = api ?: return
        val page = mutable.value.page ?: return
        if (mutable.value.updatingPage) return
        mutable.update { it.copy(updatingPage = true) }
        viewModelScope.launch {
            try {
                applyChange(change(api, page))
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                workspace.showNotice(failure.asUiText(UiText.Resource(R.string.knowledge_page_err_save)))
            } finally {
                mutable.update { it.copy(updatingPage = false) }
            }
        }
    }

    internal suspend fun movePage(pageId: String, destination: String?) {
        val api = requireNotNull(api)
        applyChange(api.patchKnowledgePage(pageId, buildJsonObject { put("parentId", destination?.let(::JsonPrimitive) ?: JsonNull) }))
    }

    internal suspend fun restoreRevision(pageId: String, revision: Int, baseRevision: Int) {
        val api = requireNotNull(api)
        applyChange(api.restoreKnowledgeRevision(pageId, revision, baseRevision))
    }

    internal suspend fun prepareDownload(pageId: String): String {
        val download = requireNotNull(api).knowledgeDownload(pageId)
        pendingDownload = download
        return download.filename
    }

    internal fun saveDownload(resolver: ContentResolver, destination: Uri?) {
        val download = pendingDownload
        pendingDownload = null
        if (destination == null || download == null) return
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) {
                    try {
                        requireNotNull(resolver.openOutputStream(destination)).use { it.write(download.bytes) }
                    } catch (failure: Exception) {
                        runCatching { DocumentsContract.deleteDocument(resolver, destination) }
                        throw failure
                    }
                }
                workspace.showNotice(UiText.Resource(R.string.knowledge_download_success))
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                workspace.showNotice(failure.asUiText(UiText.Resource(R.string.workspace_download_failed)))
            }
        }
    }

    internal val pendingAskAgent get() = savedStateHandle.get<String>(KeyAskAgent)
    internal val pendingAskQuestion get() = savedStateHandle.get<String>(KeyAskQuestion).orEmpty()

    internal suspend fun askAboutPage(page: KnowledgePageData, agentId: String, question: String): String {
        val api = requireNotNull(api)
        var chat = savedStateHandle.get<String>(KeyAskChat)
        var request = savedStateHandle.get<String>(KeyAskRequest)
        if (chat != null && request != null) {
            check(pendingAskAgent == agentId)
            val accepted = try {
                api.session(chat).messages.any { it.requestId == request }
            } catch (failure: ReiApiException) {
                if (failure.status != 404) throw failure
                chat = null
                request = null
                false
            }
            if (accepted) {
                clearAsk()
                return requireNotNull(chat)
            }
        }
        val toSend = if (chat == null) question.trim() else pendingAskQuestion
        if (chat == null) {
            chat = api.createSession(agentId).id
            request = UUID.randomUUID().toString()
            savedStateHandle[KeyAskChat] = chat
            savedStateHandle[KeyAskRequest] = request
            savedStateHandle[KeyAskAgent] = agentId
            savedStateHandle[KeyAskQuestion] = toSend
        }
        val label = page.title.trim().take(240)
        api.sendMessage(chat, requireNotNull(request), "@$label $toSend",
            mentions = listOf(MessageMention("page", page.id, label, 0, label.length + 1)))
        clearAsk()
        return chat
    }

    private fun clearAsk() {
        for (key in listOf(KeyAskChat, KeyAskRequest, KeyAskAgent, KeyAskQuestion)) savedStateHandle.remove<String>(key)
    }

    private fun applyChange(page: KnowledgePageData) {
        mutable.update { it.copy(page = page, draft = PageDraft(page.title, page.description, page.body, page.tags)) }
        workspace.notifyPagesChanged()
    }

    fun trash() {
        val api = api ?: return
        val page = mutable.value.page ?: return
        viewModelScope.launch {
            try {
                api.trashKnowledgePage(page.id)
                workspace.notifyPagesChanged()
                workspace.showNotice(UiText.Resource(R.string.knowledge_page_notice_trashed, page.title), UndoAction.RestorePage(page.id))
                eventsFlow.tryEmit(PageEvent.Close)
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                workspace.showNotice(failure.asUiText(UiText.Resource(R.string.knowledge_page_err_trash)))
            }
        }
    }

    fun restore() {
        val api = api ?: return
        val page = mutable.value.page ?: return
        viewModelScope.launch {
            try {
                val restored = api.restoreKnowledgePage(page.id)
                val draft = PageDraft(restored.title, restored.description, restored.body, restored.tags)
                persistDraftState(editing = mutable.value.editing, draft = draft, tagEntry = mutable.value.tagEntry)
                mutable.update { it.copy(page = restored, draft = draft) }
                workspace.notifyPagesChanged()
                workspace.showNotice(UiText.Resource(R.string.knowledge_notice_restored, restored.title))
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                workspace.showNotice(failure.asUiText(UiText.Resource(R.string.knowledge_err_restore)))
            }
        }
    }

    private fun persistDraftState(editing: Boolean, draft: PageDraft, tagEntry: String) {
        savedStateHandle[KeyEditing] = editing
        savedStateHandle[KeyDraftTitle] = draft.title
        savedStateHandle[KeyDraftDescription] = draft.description
        savedBody.value = draft.body.takeIf { editing }
        savedStateHandle[KeyDraftTags] = ArrayList(draft.tags)
        savedStateHandle[KeyTagEntry] = tagEntry
    }

    companion object {
        fun factory(target: String, container: AppContainer, parentId: String? = null): ViewModelProvider.Factory = viewModelFactory {
            initializer {
                KnowledgePageViewModel(
                    initialTarget = target,
                    session = container.sessionRepository,
                    workspace = container.workspaceRepository,
                    savedStateHandle = createSavedStateHandle(),
                    parentId = parentId,
                    syncEngine = container.syncEngine,
                    offlineStore = container.offlineStore,
                    requestSync = { SyncScheduler.enqueue(container.appContext) },
                    longDrafts = LongDrafts(container.offlinePaths.drafts),
                )
            }
        }
    }
}
