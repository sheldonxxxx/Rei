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
    val source: String? = null,
    val convertingSource: Boolean = false,
    val updatingPage: Boolean = false,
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
) : ViewModel() {
    private val savedPageId: String? = if (savedStateHandle.contains(KeyPageId)) {
        savedStateHandle.get<String>(KeyPageId)
    } else {
        initialTarget.takeIf { it != NewPageTarget }
    }
    private val restoredEditing: Boolean = savedStateHandle.get<Boolean>(KeyEditing) ?: (savedPageId == null)
    private val restoredDraft = PageDraft(
        title = savedStateHandle.get<String>(KeyDraftTitle).orEmpty(),
        description = savedStateHandle.get<String>(KeyDraftDescription).orEmpty(),
        body = savedStateHandle.get<String>(KeyDraftBody).orEmpty(),
        tags = savedStateHandle.get<ArrayList<String>>(KeyDraftTags)?.toList().orEmpty(),
    )

    private val mutable = MutableStateFlow(
        PageUiState(
            pageId = savedPageId,
            loading = savedPageId != null,
            editing = restoredEditing,
            draft = restoredDraft,
            tagEntry = savedStateHandle.get<String>(KeyTagEntry).orEmpty(),
            source = savedStateHandle.get<String>(KeySource),
        ),
    )
    val state: StateFlow<PageUiState> = mutable.asStateFlow()

    private val eventsFlow = MutableSharedFlow<PageEvent>(extraBufferCapacity = 4)
    val events: SharedFlow<PageEvent> = eventsFlow.asSharedFlow()

    private var load: Job? = null
    private var pendingDownload: KnowledgeDownload? = null
    private val api: ReiApi? get() = session.currentApi

    init {
        if (savedPageId != null) {
            fetch(savedPageId, keepEditing = restoredEditing)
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
            try {
                val page = api.knowledgePage(id)
                mutable.update { current ->
                    val preserveDraft = keepEditing && current.editing
                    val nextDraft = if (preserveDraft) current.draft else PageDraft(page.title, page.description, page.body, page.tags)
                    current.copy(
                        page = page,
                        loading = false,
                        error = null,
                        saving = false,
                        conflict = false,
                        saveError = null,
                        editing = preserveDraft,
                        draft = nextDraft,
                    )
                }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                mutable.update { it.copy(loading = false, error = failure.asUiText(UiText.Resource(R.string.knowledge_page_err_open))) }
            }
        }
    }

    fun edit() {
        val page = mutable.value.page ?: return
        if (page.trashed || mutable.value.updatingPage) return
        val draft = PageDraft(page.title, page.description, page.body, page.tags)
        savedStateHandle[KeyBaseRevision] = page.revision
        persistDraftState(editing = true, draft = draft, tagEntry = "")
        mutable.update { it.copy(editing = true, draft = draft, saveError = null, conflict = false, tagEntry = "", tagError = null) }
    }

    fun cancelEdit() {
        val page = mutable.value.page
        val draft = page?.let { PageDraft(it.title, it.description, it.body, it.tags) } ?: PageDraft()
        persistDraftState(editing = false, draft = draft, tagEntry = "")
        clearSource()
        mutable.update {
            it.copy(editing = false, saveError = null, conflict = false, tagEntry = "", tagError = null, draft = draft, source = null)
        }
    }

    fun refreshRead() {
        val current = mutable.value
        if (current.page != null && !current.editing && !current.updatingPage) fetch(current.page.id)
    }

    fun setSource(value: String) {
        savedStateHandle[KeySource] = value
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
                savedStateHandle.remove<String>(KeySource)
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
        savedStateHandle.remove<String>(KeySource)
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
        savedStateHandle[KeyDraftBody] = value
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
        mutable.update { it.copy(saving = true, saveError = null, conflict = false) }
        viewModelScope.launch {
            try {
                val page = when {
                    current.source != null -> api.saveKnowledgeSource(current.pageId, parentId, baseRevision, current.source)
                    current.page == null -> api.createKnowledgePage(draft.title, draft.description, draft.body, draft.tags, parentId)
                    else -> api.saveKnowledgePage(current.page.id, baseRevision ?: current.page.revision, draft.title, draft.description, draft.body, draft.tags)
                }
                savedStateHandle[KeyPageId] = page.id
                clearSource()
                persistDraftState(editing = false, draft = PageDraft(page.title, page.description, page.body, page.tags), tagEntry = "")
                mutable.value = PageUiState(pageId = page.id, page = page, loading = false)
                workspace.notifyPagesChanged()
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: ReiApiException) {
                if (failure.status == 409) {
                    mutable.update { it.copy(saving = false, conflict = true, saveError = UiText.Resource(R.string.knowledge_page_err_conflict)) }
                } else {
                    mutable.update { it.copy(saving = false, saveError = failure.asUiText(UiText.Resource(R.string.knowledge_page_err_save))) }
                }
            } catch (failure: Exception) {
                mutable.update { it.copy(saving = false, saveError = failure.asUiText(UiText.Resource(R.string.knowledge_page_err_save))) }
            }
        }
    }

    /** After a conflict: drop the draft and load the newer revision. */
    fun reloadLatest() {
        val id = mutable.value.pageId ?: return
        clearSource()
        persistDraftState(editing = false, draft = PageDraft(), tagEntry = "")
        mutable.update { s -> s.copy(editing = false, conflict = false, saveError = null, loading = true, source = null) }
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
        savedStateHandle[KeyDraftBody] = draft.body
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
                )
            }
        }
    }
}
