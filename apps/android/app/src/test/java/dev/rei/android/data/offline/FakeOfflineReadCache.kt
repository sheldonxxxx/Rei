package dev.rei.android.data.offline

import dev.rei.android.data.ChatAgent
import dev.rei.android.data.HistoryHit
import dev.rei.android.data.KnowledgeHit
import dev.rei.android.data.KnowledgeLink
import dev.rei.android.data.KnowledgeNode
import dev.rei.android.data.LibraryDetail
import dev.rei.android.data.LibraryFile
import dev.rei.android.data.LibraryFolder
import dev.rei.android.data.LibraryQuery
import dev.rei.android.data.LibraryTab
import dev.rei.android.data.LibraryVersion
import dev.rei.android.data.Message
import dev.rei.android.data.Session
import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.sortSpaces
import java.util.concurrent.ConcurrentHashMap

/** Minimal in-memory [OfflineReadCache] for JVM unit tests. */
class FakeOfflineReadCache : OfflineReadCache {
    val agents = ConcurrentHashMap<String, ChatAgent>()
    @Volatile var defaultAgentId: String? = null
    val sessions = ConcurrentHashMap<String, Session>()
    val transcripts = ConcurrentHashMap<String, CachedChatTranscript>()
    val spaces = ConcurrentHashMap<String, SpaceSummary>()
    val spaceDetails = ConcurrentHashMap<String, SpaceDetail>()
    val canvasFrames = ConcurrentHashMap<String, CachedCanvasFrame>()
    val folders = ConcurrentHashMap<String, CachedLibraryFolder>()
    val files = ConcurrentHashMap<String, CachedLibraryFile>()

    override fun cacheChatCatalog(
        agents: List<ChatAgent>,
        defaultAgentId: String?,
        sessions: List<Session>,
        replaceSessions: Boolean,
    ) {
        if (agents.isNotEmpty() || replaceSessions) {
            if (replaceSessions) this.agents.clear()
            agents.forEach { this.agents[it.id] = it }
            this.defaultAgentId = defaultAgentId
        }
        if (replaceSessions) this.sessions.clear()
        sessions.forEach { this.sessions[it.id] = it }
    }

    override fun upsertCachedSession(session: Session) { sessions[session.id] = session }
    override fun removeCachedSessions(ids: Set<String>) { ids.forEach { sessions.remove(it); transcripts.remove(it) } }
    override fun upsertCachedAgent(agent: ChatAgent) { agents[agent.id] = agent }
    override fun removeCachedAgent(id: String) { agents.remove(id) }
    override fun cachedAgents(): Pair<List<ChatAgent>, String?> =
        agents.values.sortedBy { it.name.lowercase() } to (defaultAgentId ?: agents.keys.firstOrNull())
    override fun cachedSessions(): List<Session> =
        sessions.values.sortedWith(compareByDescending<Session> { it.pinned }.thenByDescending { it.updatedAt })

    override fun cacheChatTranscript(sessionId: String, beforeCursor: String?, messages: List<Message>) {
        transcripts[sessionId] = CachedChatTranscript(sessionId, beforeCursor, messages.filterNot(Message::internal).takeLast(100), System.currentTimeMillis())
    }
    override fun cachedChatTranscript(sessionId: String): CachedChatTranscript? = transcripts[sessionId]
    override fun cachedChatTranscriptTimestamp(sessionId: String): Long? = transcripts[sessionId]?.fetchedAt
    override fun searchCachedChats(query: String, agentId: String?, limit: Int): List<HistoryHit> = emptyList()

    override fun cacheSpaces(status: String, spaces: List<SpaceSummary>) {
        this.spaces.entries.removeIf { it.value.status.wire == status }
        spaces.forEach { this.spaces[it.id] = it }
    }
    override fun upsertCachedSpace(space: SpaceSummary) { spaces[space.id] = space }
    override fun removeCachedSpace(id: String) { spaces.remove(id); spaceDetails.remove(id); canvasFrames.remove(id) }
    override fun cachedSpaces(status: String?, query: String?, tag: String?): List<SpaceSummary> =
        sortSpaces(
            spaces.values.filter { space ->
                (status.isNullOrBlank() || space.status.wire == status) &&
                    (query.isNullOrBlank() || space.title.contains(query, ignoreCase = true)) &&
                    (tag.isNullOrBlank() || space.tags.any { it.equals(tag, ignoreCase = true) })
            },
        )
    override fun cachedSpaceTags(): List<String> = spaces.values.flatMap { it.tags }.distinct().sorted()
    override fun cacheSpaceDetail(detail: SpaceDetail) {
        spaces[detail.space.id] = detail.space
        spaceDetails[detail.space.id] = detail
    }
    override fun cachedSpaceDetail(spaceId: String): SpaceDetail? = spaceDetails[spaceId]
    override fun cacheSpaceCanvasFrame(spaceId: String, contentKey: String, nonce: String, html: String, csp: String?) {
        canvasFrames[spaceId] = CachedCanvasFrame(spaceId, contentKey, nonce, html, csp, System.currentTimeMillis())
    }
    override fun cachedSpaceCanvasFrame(spaceId: String, contentKey: String): CachedCanvasFrame? =
        canvasFrames[spaceId]?.takeIf { it.contentKey == contentKey }

    override fun knowledgePageIdsNeedingBody(limit: Int): List<String> = emptyList()
    override fun cachedKnowledgeAncestors(pageId: String): List<KnowledgeLink> = emptyList()
    override fun cachedKnowledgeChildren(pageId: String): List<KnowledgeNode> = emptyList()
    override fun searchCachedKnowledge(query: String, tags: List<String>, limit: Int): List<KnowledgeHit> = emptyList()

    override fun cacheLibrary(folders: List<LibraryFolder>, files: List<LibraryFile>, folderId: String?) {
        folders.forEach { this.folders[it.id] = CachedLibraryFolder(it.id, it.parentId, it.name, 0L, System.currentTimeMillis()) }
        files.forEach { file ->
            val existing = this.files[file.id]
            this.files[file.id] = CachedLibraryFile(
                id = file.id,
                folderId = file.folderId,
                name = file.name,
                mimeType = file.current.mediaType,
                sizeBytes = file.current.size,
                latestVersionId = file.current.versionId,
                favorite = file.favorite,
                trashed = file.trashed,
                updatedAt = file.updatedAt,
                localCachePath = existing?.localCachePath,
                localCacheVersionId = existing?.localCacheVersionId,
                localThumbPath = existing?.localThumbPath,
            )
        }
    }

    override fun allLibraryFolders(): List<CachedLibraryFolder> = folders.values.sortedBy { it.name.lowercase() }
    override fun cachedLibraryFiles(query: LibraryQuery): List<LibraryFile> = files.values.filter { file ->
        file.trashed == (query.tab == LibraryTab.Trash) &&
            (query.tab != LibraryTab.Favorites || file.favorite) &&
            (query.folderId == file.folderId || (query.filtered && query.folderId == null)) &&
            (query.text.isBlank() || file.name.contains(query.text, ignoreCase = true))
    }.map { it.toLibraryFile() }

    override fun cachedLibraryFileAsDetail(fileId: String): LibraryDetail? {
        val file = files[fileId]?.toLibraryFile() ?: return null
        return LibraryDetail(file, listOf(file.current), file.folderId?.let { folders[it]?.name }, emptyList())
    }

    override fun libraryFile(id: String): CachedLibraryFile? = files[id]
    override fun setLocalPaths(fileId: String, cachePath: String?, versionId: String?, thumbPath: String?) {
        val existing = files[fileId] ?: return
        files[fileId] = existing.copy(localCachePath = cachePath, localCacheVersionId = versionId, localThumbPath = thumbPath)
    }

    override fun clearReadCaches() {
        agents.clear()
        sessions.clear()
        transcripts.clear()
        spaces.clear()
        spaceDetails.clear()
        canvasFrames.clear()
        files.entries.removeIf { !it.key.startsWith(LocalIdPrefix) }
        folders.entries.removeIf { !it.key.startsWith(LocalIdPrefix) }
    }

    override fun pendingStagedAndPlaceholderPaths(): Set<String> = emptySet()

    private fun CachedLibraryFile.toLibraryFile() = LibraryFile(
        id = id,
        name = name,
        origin = "upload",
        creator = "",
        createdAt = updatedAt,
        updatedAt = updatedAt,
        favorite = favorite,
        trashedAt = if (trashed) updatedAt else null,
        current = LibraryVersion(id, latestVersionId, 1, name, mimeType, sizeBytes, updatedAt, ""),
        folderId = folderId,
        localThumbPath = localThumbPath,
        pendingUpload = id.startsWith(LocalIdPrefix),
    )
}
