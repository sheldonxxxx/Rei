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
import dev.rei.android.data.Message
import dev.rei.android.data.Session
import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceSummary

/**
 * Read-only offline cache contract implemented by [OfflineStore]. Keeping it separate from [SyncStore] lets
 * repositories and ViewModels be unit-tested on the JVM without Robolectric or SQLite.
 */
interface OfflineReadCache {
    // ---- Chats & agents ----
    fun cacheChatCatalog(
        agents: List<ChatAgent>,
        defaultAgentId: String?,
        sessions: List<Session>,
        replaceSessions: Boolean,
    )
    fun upsertCachedSession(session: Session)
    fun removeCachedSessions(ids: Set<String>)
    fun upsertCachedAgent(agent: ChatAgent)
    fun removeCachedAgent(id: String)
    fun cachedAgents(): Pair<List<ChatAgent>, String?>
    fun cachedSessions(): List<Session>
    fun cacheChatTranscript(sessionId: String, beforeCursor: String?, messages: List<Message>)
    fun cachedChatTranscript(sessionId: String): CachedChatTranscript?
    fun cachedChatTranscriptTimestamp(sessionId: String): Long?
    fun searchCachedChats(query: String, agentId: String?, limit: Int = 50): List<HistoryHit>

    // ---- Spaces ----
    fun cacheSpaces(status: String, spaces: List<SpaceSummary>)
    fun upsertCachedSpace(space: SpaceSummary)
    fun removeCachedSpace(id: String)
    fun cachedSpaces(status: String? = "active", query: String? = null, tag: String? = null): List<SpaceSummary>
    fun cachedSpaceTags(): List<String>
    fun cacheSpaceDetail(detail: SpaceDetail)
    fun cachedSpaceDetail(spaceId: String): SpaceDetail?
    fun cacheSpaceCanvasFrame(spaceId: String, contentKey: String, nonce: String, html: String, csp: String?)
    fun cachedSpaceCanvasFrame(spaceId: String, contentKey: String): CachedCanvasFrame?

    // ---- Knowledge ----
    fun knowledgePageIdsNeedingBody(limit: Int = 100): List<String>
    fun cachedKnowledgeAncestors(pageId: String): List<KnowledgeLink>
    fun cachedKnowledgeChildren(pageId: String): List<KnowledgeNode>
    fun searchCachedKnowledge(query: String, tags: List<String>, limit: Int = 50): List<KnowledgeHit>

    // ---- Library ----
    fun cacheLibrary(folders: List<LibraryFolder>, files: List<LibraryFile>, folderId: String?)
    fun allLibraryFolders(): List<CachedLibraryFolder>
    fun cachedLibraryFiles(query: LibraryQuery): List<LibraryFile>
    fun cachedLibraryFileAsDetail(fileId: String): LibraryDetail?
    fun libraryFile(id: String): CachedLibraryFile?
    fun setLocalPaths(fileId: String, cachePath: String?, versionId: String?, thumbPath: String?)

    // ---- Maintenance ----
    fun clearReadCaches()
    fun pendingStagedAndPlaceholderPaths(): Set<String>
}
