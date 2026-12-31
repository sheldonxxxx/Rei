package dev.rei.android.feature.share

import android.content.Intent
import android.net.Uri
import android.widget.Toast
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
import dev.rei.android.data.offline.mergeTags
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
    /** Set once everything is queued: the sheet closes. */
    val finished: ShareResult? = null,
) {
    val hasFiles get() = payload?.streams?.isNotEmpty() == true
    val canSave: Boolean
        get() = !staging && when (tab) {
            ShareTab.Knowledge -> title.isNotBlank() || body.isNotBlank() || hasFiles
            ShareTab.Library -> hasFiles
            ShareTab.Chat -> true
        }
}

enum class ShareResult { Saved, OpenChat }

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

    fun setTarget(target: KnowledgeTarget) = mutable.update { it.copy(target = target) }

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

    /**
     * Stages first, then enqueues, in the application's scope: copying a long video goes on when the person switches
     * apps. The outcome is a toast, and [ShareUiState.finished] or [ShareUiState.error] for a sheet that is still open.
     */
    fun save() {
        val current = mutable.value
        if (current.staging) return
        if (session.state.value.signedIn.not()) {
            toast(UiText.Resource(R.string.share_sign_in_body))
            return
        }
        mutable.update { it.copy(staging = true, error = null) }
        val grants = holdGrants(current.payload?.streams.orEmpty())
        container.appScope.launch {
            try {
                val message = when (current.tab) {
                    ShareTab.Knowledge -> {
                        val wrote = withContext(Dispatchers.IO) { saveKnowledge(current) }
                        when {
                            !wrote -> R.string.share_saved_library
                            current.hasFiles -> R.string.share_saved_knowledge_files
                            else -> R.string.share_saved_knowledge
                        }
                    }
                    ShareTab.Library -> {
                        withContext(Dispatchers.IO) { saveLibrary(current) }
                        R.string.share_saved_library
                    }
                    ShareTab.Chat -> {
                        saveChat(current)
                        R.string.share_saved_chat
                    }
                }
                toast(UiText.Resource(message))
                mutable.update {
                    it.copy(finished = if (current.tab == ShareTab.Chat) ShareResult.OpenChat else ShareResult.Saved)
                }
            } catch (failure: CancellationException) {
                throw failure
            } catch (failure: Exception) {
                val detail = (failure as? HasUiText)?.uiText
                    ?: failure.message?.takeIf { it.isNotBlank() }?.let(UiText::Literal)
                    ?: UiText.Resource(R.string.common_try_again)
                val message = UiText.Resource(R.string.share_staging_failed, detail)
                mutable.update { it.copy(error = message) }
                toast(message)
            } finally {
                grants.forEach { uri ->
                    runCatching { container.appContext.revokeUriPermission(container.appContext.packageName, uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) }
                }
                mutable.update { it.copy(staging = false) }
            }
        }
    }

    /** Access to a shared file ends with the activity it was shared to. Rei passes its own on to itself for the copying. */
    private fun holdGrants(streams: List<String>): List<Uri> = streams.map(Uri::parse).filter { uri ->
        runCatching {
            container.appContext.grantUriPermission(container.appContext.packageName, uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }.isSuccess
    }

    private fun toast(message: UiText) {
        Toast.makeText(container.appContext, message.asString(container.appContext), Toast.LENGTH_SHORT).show()
    }

    /** Returns whether Knowledge changes; files alone go to the Library only. */
    private suspend fun saveKnowledge(current: ShareUiState): Boolean {
        val hasFiles = current.hasFiles
        val target = current.target
        val body = if (target == KnowledgeTarget.New) current.body.trim() else appendedText(current.title, current.body, hasFiles)
        val title = current.title.trim().ifBlank { prefillTitle(payload) ?: body.lineSequence().firstOrNull()?.take(80) ?: "" }
        val tags = if (target == KnowledgeTarget.Inbox) emptyList() else current.tags
        val writes = body.isNotEmpty() || if (target == KnowledgeTarget.New) title.isNotEmpty() else tags.isNotEmpty()
        if (!writes && !hasFiles) throw ShareFailure(UiText.Resource(R.string.share_nothing), "nothing_to_save")
        // Stage files first: a staging failure must not leave a queued Knowledge edit behind for a retry to duplicate.
        if (hasFiles) saveLibrary(current)
        if (writes) when (target) {
            KnowledgeTarget.New -> store.enqueue(
                OutboxOp.KnowledgeCreate,
                targetId = null,
                baseRevision = null,
                payloadJson = OfflinePayloads.knowledge(
                    KnowledgeWritePayload(title = title, body = body, tags = tags, parentId = current.newParentId),
                ),
            )
            is KnowledgeTarget.Page -> appendToPage(target.id, body, tags)
            KnowledgeTarget.Inbox -> {
                val inbox = store.inboxNode()
                if (inbox != null) appendToPage(inbox.id, body, tags) else {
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
        return writes
    }

    private fun appendToPage(pageId: String, body: String, tags: List<String>) {
        val node = store.knowledgeNode(pageId)
        val cached = store.knowledgeBody(pageId)
        val text = block(body)
        if (cached != null) {
            val appended = if (cached.body.isBlank()) text.trim() else cached.body.trimEnd() + text
            store.writeKnowledgeDraft(
                pageId, node?.title.orEmpty(), node?.description.orEmpty(), appended, mergeTags(cached.tags, tags), cached.baseRevision,
            )
        }
        store.enqueue(
            OutboxOp.KnowledgeAppend,
            targetId = pageId,
            baseRevision = (cached?.baseRevision ?: node?.revision)?.toString(),
            payloadJson = OfflinePayloads.knowledge(KnowledgeWritePayload(appendText = text, tags = tags)),
        )
    }

    private fun block(body: String): String = buildString {
        if (body.isBlank()) return@buildString
        append("\n\n")
        append(body.trim())
    }

    private suspend fun saveLibrary(current: ShareUiState) {
        val owner = store.ownerServerUrl()
        val staged = stageFiles(current)
        if (staged.isEmpty()) throw ShareFailure(UiText.Resource(R.string.share_nothing), "nothing_to_save")
        // Signing out or changing servers drops queued work, and this with it.
        if (store.ownerServerUrl() != owner) {
            staged.forEach { it.file.deleteQuietly() }
            throw ShareFailure(UiText.Resource(R.string.share_sign_in_body), "account_changed")
        }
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
