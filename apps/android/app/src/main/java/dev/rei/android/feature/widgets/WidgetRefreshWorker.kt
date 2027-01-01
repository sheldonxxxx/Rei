package dev.rei.android.feature.widgets

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import dev.rei.android.ReiApplication
import dev.rei.android.data.ReiApi
import dev.rei.android.data.ReiApiException
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.data.chatAgent
import dev.rei.android.data.knowledgePage
import dev.rei.android.data.knowledgeTree
import dev.rei.android.data.objects
import dev.rei.android.data.space
import dev.rei.android.data.spaces
import dev.rei.android.data.suspendRunCatching
import dev.rei.android.feature.activity.buildActivity
import dev.rei.android.feature.activity.parseJobs
import dev.rei.android.feature.activity.parseTriggers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Refreshes cached widget data (activity, agents/chats, pinned Spaces, pinned Knowledge pages) in the background
 * and redraws all placed home-screen widgets. Never crashes on offline or auth failures.
 */
class WidgetRefreshWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val app = applicationContext as? ReiApplication ?: return Result.success()
        val container = app.container
        if (!WidgetUpdater.hasAnyWidgets(applicationContext)) {
            WidgetUpdater.cancelPeriodicRefresh(applicationContext)
            return Result.success()
        }

        // Taken before the sign-in is read: what comes back after you disconnect is dropped.
        val account = WidgetAccount.current()
        fun store(block: () -> Unit): Boolean = WidgetAccount.write(account) { runCatching(block) }
        val api = container.sessionRepository.currentApi ?: run {
            val saved = container.credentials.load()
            val token = saved?.token
            if (saved == null || token == null) {
                WidgetStore.setSignedIn(applicationContext, false)
                WidgetUpdater.refreshAll(applicationContext)
                return Result.success()
            }
            ReiApi(saved.serverUrl, token)
        }
        store { WidgetStore.setSignedIn(applicationContext, true) }

        val cache = container.offlineStore
        var authExpired = false

        withTimeoutOrNull(20_000L) {
            coroutineScope {
                val agentsJob = async {
                    suspendRunCatching {
                        api.request("GET", listOf("api", "agents")).objects("agents").map { it.chatAgent() }
                    }
                }
                val sessionsJob = async { suspendRunCatching { api.allSessions() } }
                val approvalsJob = async { suspendRunCatching { api.approvals() } }
                val jobsJob = async { suspendRunCatching { parseJobs(api.request("GET", listOf("api", "background"))) } }
                val triggersJob = async { suspendRunCatching { parseTriggers(api.request("GET", listOf("api", "triggers"))) } }
                val spacesJob = async { suspendRunCatching { api.spaces(status = "active") } }
                val knowledgeTreeJob = async { suspendRunCatching { api.knowledgeTree() } }

                val agentsResult = agentsJob.await()
                val sessionsResult = sessionsJob.await()
                val approvalsResult = approvalsJob.await()
                val jobsResult = jobsJob.await()
                val triggersResult = triggersJob.await()
                val spacesResult = spacesJob.await()
                val treeResult = knowledgeTreeJob.await()

                val allFailures = listOfNotNull(
                    agentsResult.exceptionOrNull(),
                    sessionsResult.exceptionOrNull(),
                    approvalsResult.exceptionOrNull(),
                    jobsResult.exceptionOrNull(),
                    triggersResult.exceptionOrNull(),
                    spacesResult.exceptionOrNull(),
                    treeResult.exceptionOrNull(),
                )
                if (allFailures.any { it is ReiApiException && it.status in setOf(401, 426) }) {
                    authExpired = true
                    return@coroutineScope
                }

                val agents = agentsResult.getOrNull()
                val sessions = sessionsResult.getOrNull()
                if (agents != null || sessions != null) {
                    store {
                        val (cachedAgents, cachedDefault) = cache.cachedAgents()
                        cache.cacheChatCatalog(
                            agents = agents ?: cachedAgents,
                            defaultAgentId = cachedDefault ?: agents?.firstOrNull()?.id,
                            sessions = sessions ?: cache.cachedSessions(),
                            replaceSessions = sessions != null,
                        )
                    }
                }

                val approvals = approvalsResult.getOrNull()
                val jobs = jobsResult.getOrNull()
                val triggers = triggersResult.getOrNull()
                // All three or none: with one missing the widget could say that all is clear while an approval waits. The
                // earlier state stays, and its age on the widget tells how old it is.
                if (approvals != null && jobs != null && triggers != null) {
                    val effectiveSessions = sessions ?: cache.cachedSessions()
                    val titles = effectiveSessions.associate { it.id to it.title }
                    val takeovers = effectiveSessions.filter { it.takeoverPending }.map { it.id }.toSet()
                    val agentNames = (agents ?: cache.cachedAgents().first).associate { it.id to it.name }
                    val feed = buildActivity(
                        approvals = approvals,
                        takeoverSessionIds = takeovers,
                        sessionTitles = titles,
                        jobs = jobs,
                        triggers = triggers,
                        changes = emptyMap(),
                        now = System.currentTimeMillis(),
                    )
                    val snapshot = buildActivityWidgetSnapshot(
                        feed = feed,
                        agentNames = agentNames,
                        resolveText = { it.asString(applicationContext) },
                        nowMs = System.currentTimeMillis(),
                    )
                    store { WidgetStore.saveActivitySnapshot(applicationContext, snapshot) }
                }

                spacesResult.getOrNull()?.let { page ->
                    store { cache.cacheSpaces("active", page.spaces) }
                }
                val spaceViewports = mutableMapOf<String, MutableSet<CanvasViewportDp>>()
                runCatching {
                    val awm = AppWidgetManager.getInstance(applicationContext)
                    val ids = awm.getAppWidgetIds(ComponentName(applicationContext, PinnedSpaceWidgetReceiver::class.java))
                    for (wid in ids) {
                        val spaceId = WidgetStore.loadSpaceConfig(applicationContext, wid)?.spaceId ?: continue
                        spaceViewports.getOrPut(spaceId) { LinkedHashSet() }
                            .add(resolveWidgetCanvasViewport(applicationContext, wid))
                    }
                }
                for (spaceId in WidgetStore.configuredSpaceIds(applicationContext)) {
                    suspendRunCatching { api.space(spaceId) }
                        .onFailure { failure ->
                            // Deleted or in Trash: the widget says so instead of showing the last copy for good.
                            if (failure is ReiApiException && failure.status == 404) store { cache.removeCachedSpace(spaceId) }
                        }
                        .getOrNull()
                        ?.let { detail ->
                            store { cache.cacheSpaceDetail(detail) }
                            if (detail.space.viewKind == SpaceViewKind.Canvas && !detail.canvasHtml.isNullOrBlank()) {
                                val viewports = spaceViewports[spaceId]
                                    ?.takeIf { it.isNotEmpty() }
                                    ?: setOf(canvasBodyViewportDp(340f, 220f))
                                for (viewport in viewports) {
                                    runCatching {
                                        CanvasWidgetSnapshotter.renderAndCache(
                                            applicationContext,
                                            detail,
                                            viewport,
                                            renderBothThemes = false,
                                            account = account,
                                        )
                                    }
                                }
                            }
                        }
                }

                treeResult.getOrNull()?.let { tree ->
                    store { cache.cacheKnowledgeTree(tree) }
                }
                val inboxId = cache.inboxNode()?.id
                val pageIds = WidgetStore.configuredKnowledgePageIds(applicationContext)
                    .mapNotNull { id -> if (id == KNOWLEDGE_INBOX_SENTINEL) inboxId else id }
                    .distinct()
                for (pageId in pageIds) {
                    suspendRunCatching { api.knowledgePage(pageId) }
                        .getOrNull()
                        ?.let { page -> store { cache.cacheKnowledgePage(page) } }
                }
            }
        }

        // Clearing also cancels this very refresh, so what is left to do must not wait to be allowed.
        withContext(NonCancellable) {
            if (authExpired && account == WidgetAccount.current()) {
                WidgetStore.clearAccountData(applicationContext, wipeLocal = false)
            }
            WidgetUpdater.refreshAll(applicationContext)
        }
        return Result.success()
    }
}
