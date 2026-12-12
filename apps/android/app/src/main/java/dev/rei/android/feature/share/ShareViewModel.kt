package dev.rei.android.feature.share

import android.net.Uri
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import dev.rei.android.R
import dev.rei.android.data.ChatAgent
import dev.rei.android.data.MediaPreset
import dev.rei.android.data.Session
import dev.rei.android.data.addTag
import dev.rei.android.data.offline.KnowledgeWritePayload
import dev.rei.android.data.offline.LargeUploadBytes
import dev.rei.android.data.offline.LibraryUploadPayload
import dev.rei.android.data.offline.OfflineCatalog
import dev.rei.android.data.offline.OfflinePayloads
import dev.rei.android.data.offline.OfflineStore
import dev.rei.android.data.offline.OutboxOp
import dev.rei.android.data.offline.PendingShareHandoff
import dev.rei.android.data.offline.ShareHandoffStore
import dev.rei.android.data.offline.StagedFile
import dev.rei.android.data.offline.deleteQuietly
import dev.rei.android.data.offline.SyncScheduler
import dev.rei.android.data.offline.localId
import dev.rei.android.data.ChatCatalogRepository
import dev.rei.android.data.SessionRepository
import dev.rei.android.data.AppBehaviorStore
import dev.rei.android.di.AppContainer
import dev.rei.android.feature.media.MediaPreprocessor
import dev.rei.android.feature.media.StageOptions
import dev.rei.android.ui.HasUiText
import dev.rei.android.ui.UiText
import dev.rei.android.ui.asUiText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** A share that cannot proceed, carrying words the sheet can show as it is. */
class ShareFailure(override val uiText: UiText, message: String) : IllegalArgumentException(message), HasUiText

enum class ShareTab(val labelRes: Int) {
    Knowledge(R.string.share_tab_knowledge),
    Library(R.string.share_tab_library),
    Chat(R.string.share_tab_chat),
}

sealed interface KnowledgeTarget {
    data object Inbox : KnowledgeTarget
    data class Page(val id: String) : KnowledgeTarget
    data object New : KnowledgeTarget
}

data class ShareUiState(
    val payload: SharePayload? = null,
    val signedIn: Boolean = false,
    val tab: ShareTab = ShareTab.Knowledge,
    val target: KnowledgeTarget = KnowledgeTarget.Inbox,
    val newParentId: String? = null,
    val title: String = "",
    val body: String = "",
    val tags: List<String> = emptyList(),
    val allTags: List<String> = emptyList(),
    val tagEntry: String = "",
    val tagError: UiText? = null,
    val nodes: List<dev.rei.android.data.offline.CachedKnowledgeNode> = emptyList(),
    val folders: List<dev.rei.android.data.offline.CachedLibraryFolder> = emptyList(),
    val folderFiles: List<dev.rei.android.data.offline.CachedLibraryFile> = emptyList(),
    val folderId: String? = null,
    val agents: List<ChatAgent> = emptyList(),
    val sessions: List<Session> = emptyList(),
    val agentId: String? = null,
    val chatSessionId: String? = null,
    val preset: MediaPreset = MediaPreset.Balanced,
    val stripGps: Boolean = true,
    val staging: Boolean = false,
    val error: UiText? = null,
) {
    val hasFiles get() = payload?.streams?.isNotEmpty() == true
    val canSave: Boolean
        get() = !staging && when (tab) {
            ShareTab.Knowledge -> title.isNotBlank() || body.isNotBlank() || hasFiles
            ShareTab.Library -> hasFiles
            ShareTab.Chat -> true
        }
}

/** One destination's worth of state and the staging/enqueue work each tab needs. */
class ShareViewModel(
    private val payload: SharePayload,
    shortcut: ShareDestination?,
    private val container: AppContainer,
) : ViewModel() {
    private val session: SessionRepository = container.sessionRepository
    private val store: OfflineStore = container.offlineStore
    private val catalog: OfflineCatalog = container.offlineCatalog
    private val chats: ChatCatalogRepository = container.chatCatalogRepository
    private val behavior: AppBehaviorStore = container.behaviorStore
    private val preprocessor: MediaPreprocessor = container.mediaPreprocessor
    private val handoff: ShareHandoffStore = container.shareHandoff

    private val mutable = MutableStateFlow(
        ShareUiState(
            payload = payload,
            signedIn = session.state.value.signedIn,
            title = prefillTitle(payload).orEmpty(),
            body = prefillBody(payload),
            preset = behavior.state.value.mediaPreset,
            stripGps = behavior.state.value.stripGps,
            target = when (shortcut) {
                is ShareDestination.Knowledge -> shortcut.pageId?.let(KnowledgeTarget::Page) ?: KnowledgeTarget.Inbox
                else -> KnowledgeTarget.Inbox
            },
            tab = when (shortcut) {
                is ShareDestination.Library -> ShareTab.Library
                ShareDestination.Chat -> ShareTab.Chat
                else -> ShareTab.Knowledge
            },
            folderId = (shortcut as? ShareDestination.Library)?.folderId,
        ),
    )
    val state: StateFlow<ShareUiState> = mutable.asStateFlow()

    init {
        reload()
        viewModelScope.launch {
            session.state.collect { value -> mutable.update { it.copy(signedIn = value.signedIn) } }
        }
        viewModelScope.launch {
            chats.state.collect { value ->
                mutable.update {
                    it.copy(
                        agents = value.agents,
                        sessions = value.sessions.filter { chat -> chat.origin != "home" }.take(20),
                        agentId = it.agentId ?: value.selectedAgentId ?: value.agents.firstOrNull()?.id,
                        chatSessionId = it.chatSessionId ?: value.sessionId,
                    )
                }
            }
        }
        viewModelScope.launch {
            store.changes.collect { reload() }
        }
        viewModelScope.launch {
            session.api.collect { api ->
                if (api != null) {
                    catalog.refreshKnowledgeInBackground()
                    catalog.refreshInBackground(mutable.value.folderId)
                }
                reload()
            }
        }
    }

    private fun reload() {
        val folderId = mutable.value.folderId
        viewModelScope.launch(Dispatchers.IO) {
            val nodes = store.knowledgeTree()
            val files = store.libraryFiles(folderId)
            val tags = store.knowledgeTags()
            val folders = store.libraryFolders()
            mutable.update {
                it.copy(nodes = nodes, allTags = tags, folders = folders, folderFiles = files)
            }
        }
    }

    fun setTab(tab: ShareTab) = mutable.update { it.copy(tab = tab, error = null) }

    fun setTarget(target: KnowledgeTarget) {
        val title = when (target) {
            is KnowledgeTarget.Page -> mutable.value.nodes.firstOrNull { it.id == target.id }?.title ?: mutable.value.title
            else -> mutable.value.title
        }
        mutable.update { it.copy(target = target, title = if (target == KnowledgeTarget.New) it.title else title) }
    }

    fun setTitle(value: String) = mutable.update { it.copy(title = value) }

    fun setNewParent(id: String?) = mutable.update { it.copy(newParentId = id) }

    fun setBody(value: String) = mutable.update { it.copy(body = value) }

    fun setTagEntry(value: String) = mutable.update { it.copy(tagEntry = value, tagError = null) }

    fun commitTag() {
        val current = mutable.value
        addTag(current.tags, current.tagEntry).fold(
            onSuccess = { tags -> mutable.update { it.copy(tags = tags, tagEntry = "", tagError = null) } },
            onFailure = { failure -> mutable.update { it.copy(tagError = failure.asUiText(UiText.Resource(R.string.workspace_tag_too_long))) } },
        )
    }

    fun toggleTag(tag: String) {
        val current = mutable.value
        mutable.update { it.copy(tags = if (tag in it.tags) it.tags - tag else it.tags + tag) }
    }

    fun removeTag(tag: String) = mutable.update { it.copy(tags = it.tags - tag) }

    fun setFolder(folderId: String?) {
        mutable.update { it.copy(folderId = folderId) }
        viewModelScope.launch(Dispatchers.IO) {
            val files = store.libraryFiles(folderId)
            mutable.update { it.copy(folderFiles = files) }
        }
        if (catalog.isStale(folderId)) catalog.refreshInBackground(folderId)
    }

    fun setAgent(id: String) = mutable.update { it.copy(agentId = id) }

    fun setChatSession(id: String?) = mutable.update { it.copy(chatSessionId = id) }

    /** A per-share override; the default stays whatever Settings says. */
    fun setPreset(preset: MediaPreset) = mutable.update { it.copy(preset = preset) }

    /** A per-share override; the default stays whatever Settings says. */
    fun setStripGps(strip: Boolean) = mutable.update { it.copy(stripGps = strip) }

    fun dismissError() = mutable.update { it.copy(error = null) }

    /** Stages first, then enqueues. [onSaved] finishes the sheet; [onError] leaves it open with the reason. */
    fun save(onSaved: (UiText) -> Unit, onError: (UiText) -> Unit, onOpenChat: () -> Unit) {
        val current = mutable.value
        if (current.staging) return
        if (session.state.value.signedIn.not()) {
            onError(UiText.Resource(R.string.share_sign_in_body))
            return
        }
        mutable.update { it.copy(staging = true, error = null) }
        viewModelScope.launch {
            try {
                when (current.tab) {
                    ShareTab.Knowledge -> {
                        withContext(Dispatchers.IO) { saveKnowledge(current) }
                        val filesOnly = current.body.isBlank() && current.title.isBlank() && current.hasFiles
                        onSaved(
                            UiText.Resource(
                                when {
                                    filesOnly -> R.string.share_saved_library
                                    current.hasFiles -> R.string.share_saved_knowledge_files
                                    else -> R.string.share_saved_knowledge
                                },
                            ),
                        )
                    }
                    ShareTab.Library -> {
                        withContext(Dispatchers.IO) { saveLibrary(current) }
                        onSaved(UiText.Resource(R.string.share_saved_library))
                    }
                    ShareTab.Chat -> {
                        saveChat(current)
                        onSaved(UiText.Resource(R.string.share_saved_chat))
                        onOpenChat()
                    }
                }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                val detail = (failure as? HasUiText)?.uiText
                    ?: failure.message?.takeIf { it.isNotBlank() }?.let(UiText::Literal)
                    ?: UiText.Resource(R.string.common_try_again)
                val message = UiText.Resource(R.string.share_staging_failed, detail)
                mutable.update { it.copy(error = message) }
                onError(message)
            } finally {
                mutable.update { it.copy(staging = false) }
            }
        }
    }

    private suspend fun saveKnowledge(current: ShareUiState) {
        val body = current.body.trim().ifBlank {
            if (current.target == KnowledgeTarget.New) "" else current.title.trim()
        }
        val title = current.title.trim().ifBlank {
            prefillTitle(payload) ?: body.lineSequence().firstOrNull()?.take(80) ?: ""
        }
        val filesOnly = body.isBlank() && title.isBlank() && current.payload?.streams?.isNotEmpty() == true
        if (title.isBlank() && body.isBlank() && current.payload?.streams.isNullOrEmpty()) {
            throw ShareFailure(UiText.Resource(R.string.share_nothing), "nothing_to_save")
        }
        // Stage files first: a staging failure must not leave a queued Knowledge edit behind for a retry to duplicate.
        if (current.payload?.streams?.isNotEmpty() == true) saveLibrary(current)
        if (!filesOnly) when (val target = current.target) {
            KnowledgeTarget.New -> store.enqueue(
                OutboxOp.KnowledgeCreate,
                targetId = null,
                baseRevision = null,
                payloadJson = OfflinePayloads.knowledge(
                    KnowledgeWritePayload(title = title, body = body, tags = current.tags, parentId = current.newParentId),
                ),
            )
            is KnowledgeTarget.Page -> appendToPage(target.id, body)
            KnowledgeTarget.Inbox -> {
                val inbox = store.inboxNode()
                if (inbox != null) appendToPage(inbox.id, body) else {
                    store.enqueue(
                        OutboxOp.KnowledgeAppend,
                        targetId = null,
                        baseRevision = null,
                        payloadJson = OfflinePayloads.knowledge(KnowledgeWritePayload(appendText = block(body))),
                    )
                }
            }
        }
        SyncScheduler.enqueue(container.appContext, requiresUnmetered = false)
    }

    private fun appendToPage(pageId: String, body: String) {
        val node = store.knowledgeNode(pageId)
        val cached = store.knowledgeBody(pageId)
        val text = block(body)
        if (cached != null) {
            val appended = if (cached.body.isBlank()) text.trim() else cached.body.trimEnd() + text
            store.writeKnowledgeDraft(pageId, node?.title.orEmpty(), node?.description.orEmpty(), appended, cached.tags, cached.baseRevision)
        }
        store.enqueue(
            OutboxOp.KnowledgeAppend,
            targetId = pageId,
            baseRevision = (cached?.baseRevision ?: node?.revision)?.toString(),
            payloadJson = OfflinePayloads.knowledge(KnowledgeWritePayload(appendText = text)),
        )
    }

    private fun block(body: String): String = buildString {
        if (body.isBlank()) return@buildString
        append("\n\n")
        append(body.trim())
    }

    private suspend fun saveLibrary(current: ShareUiState) {
        val staged = stageFiles(current)
        if (staged.isEmpty()) throw ShareFailure(UiText.Resource(R.string.share_nothing), "nothing_to_save")
        val settings = behavior.state.value
        var unmetered = false
        for (file in staged) {
            val id = localId()
            val payload = LibraryUploadPayload(
                localId = id,
                fileName = file.displayName,
                mimeType = file.mimeType,
                folderId = current.folderId,
            )
            store.insertPlaceholderFile(
                id = id,
                folderId = current.folderId,
                name = file.displayName,
                mimeType = file.mimeType,
                stagedPath = file.file.absolutePath,
                thumbPath = file.thumbnailPath,
            )
            val large = file.file.length() > LargeUploadBytes
            unmetered = unmetered || (large && settings.wifiOnlyLargeUploads)
            store.enqueue(
                OutboxOp.LibraryUploadNew,
                targetId = id,
                baseRevision = null,
                payloadJson = OfflinePayloads.upload(payload),
                stagedFilePath = file.file.absolutePath,
                requiresUnmetered = large,
            )
        }
        SyncScheduler.enqueue(container.appContext)
        if (unmetered) SyncScheduler.enqueue(container.appContext, requiresUnmetered = true)
        container.workspaceRepository.notifyFilesChanged()
    }

    private suspend fun saveChat(current: ShareUiState) {
        val api = session.currentApi ?: throw ShareFailure(UiText.Resource(R.string.share_chat_offline), "offline")
        val target = current.chatSessionId
            ?: current.agentId?.let { agent ->
                current.agents.firstOrNull { it.id == agent }?.homeSessionId?.takeIf { it.isNotBlank() }
                    ?: api.createSession(agent).id
            }
            ?: throw ShareFailure(UiText.Resource(R.string.share_no_chats), "no_chat")
        val staged = stageFiles(current)
        chats.openChat(target)
        handoff.offer(PendingShareHandoff(target, current.body.trim(), staged))
    }

    private suspend fun stageFiles(current: ShareUiState): List<StagedFile> {
        val streams = current.payload?.streams ?: emptyList()
        if (streams.size > 10) throw ShareFailure(UiText.Resource(R.string.share_too_many_files), "too_many")
        if (streams.isEmpty()) return emptyList()
        val staged = mutableListOf<StagedFile>()
        try {
            for (raw in streams) {
                val uri = Uri.parse(raw)
                if (isOwnDocumentsUri(raw, "${container.appContext.packageName}.documents")) {
                    throw ShareFailure(UiText.Resource(R.string.share_self_uri), "self_uri")
                }
                staged += preprocessor.stage(uri, StageOptions(preset = current.preset, stripGps = current.stripGps))
            }
        } catch (failure: Exception) {
            staged.forEach { it.file.deleteQuietly() }
            throw failure
        }
        return staged
    }

    companion object {
        fun factory(payload: SharePayload, shortcut: ShareDestination?, container: AppContainer): ViewModelProvider.Factory =
            viewModelFactory {
                initializer { ShareViewModel(payload, shortcut, container) }
            }
    }
}
