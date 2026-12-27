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
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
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
        WidgetStore.setSignedIn(applicationContext, true)

        val store = container.offlineStore
        var authExpired = false

        withTimeoutOrNull(20_000L) {
            coroutineScope {
                val agentsJob = async {
                    suspendRunCatching {
                        api.request("GET", listOf("api", "agents")).objects("agents").map { it.chatAgent() }
                    }
                }
                val sessionsJob = async { suspendRunCatching { api.sessions() } }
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
                val sessions = sessionsResult.getOrNull()?.sessions
                if (agents != null || sessions != null) {
                    runCatching {
                        val (cachedAgents, cachedDefault) = store.cachedAgents()
                        store.cacheChatCatalog(
                            agents = agents ?: cachedAgents,
                            defaultAgentId = cachedDefault ?: agents?.firstOrNull()?.id,
                            sessions = sessions ?: store.cachedSessions(),
                            replaceSessions = sessions != null,
                        )
                    }
                }

                val approvals = approvalsResult.getOrNull()
                val jobs = jobsResult.getOrNull()
                val triggers = triggersResult.getOrNull()
                if (approvals != null || jobs != null || triggers != null) {
                    val effectiveSessions = sessions ?: store.cachedSessions()
                    val titles = effectiveSessions.associate { it.id to it.title }
                    val takeovers = effectiveSessions.filter { it.takeoverPending }.map { it.id }.toSet()
                    val agentNames = (agents ?: store.cachedAgents().first).associate { it.id to it.name }
                    val feed = buildActivity(
                        approvals = approvals.orEmpty(),
                        takeoverSessionIds = takeovers,
                        sessionTitles = titles,
                        jobs = jobs.orEmpty(),
                        triggers = triggers.orEmpty(),
                        changes = emptyMap(),
                        now = System.currentTimeMillis(),
                    )
                    val snapshot = buildActivityWidgetSnapshot(
                        feed = feed,
                        agentNames = agentNames,
                        resolveText = { it.asString(applicationContext) },
                        nowMs = System.currentTimeMillis(),
                    )
                    WidgetStore.saveActivitySnapshot(applicationContext, snapshot)
                }

                spacesResult.getOrNull()?.let { page ->
                    runCatching { store.cacheSpaces("active", page.spaces) }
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
                        .getOrNull()
                        ?.let { detail ->
                            runCatching { store.cacheSpaceDetail(detail) }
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
                                        )
                                    }
                                }
                            }
                        }
                }

                treeResult.getOrNull()?.let { tree ->
                    runCatching { store.cacheKnowledgeTree(tree) }
                }
                val inboxId = store.inboxNode()?.id
                val pageIds = WidgetStore.configuredKnowledgePageIds(applicationContext)
                    .mapNotNull { id -> if (id == KNOWLEDGE_INBOX_SENTINEL) inboxId else id }
                    .distinct()
                for (pageId in pageIds) {
                    suspendRunCatching { api.knowledgePage(pageId) }
                        .getOrNull()
                        ?.let { page -> runCatching { store.cacheKnowledgePage(page) } }
                }
            }
        }

        if (authExpired) {
            WidgetStore.clearAccountData(applicationContext, wipeLocal = false)
        }
        WidgetUpdater.refreshAll(applicationContext)
        return Result.success()
    }
}
