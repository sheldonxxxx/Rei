package dev.rei.android.feature.spaces

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import dev.rei.android.R
import dev.rei.android.data.ReiApi
import dev.rei.android.data.SpaceActor
import dev.rei.android.data.SpaceActorKind
import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceFeed
import dev.rei.android.data.SpaceFeedConfig
import dev.rei.android.data.SpaceFeedSourceKind
import dev.rei.android.data.SpaceFeedStatus
import dev.rei.android.data.SpaceRevision
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.ui.theme.ReiTheme
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

/** Space management sheets: access toggling, details save, revision preview and confirmed restore. */
class SpaceManagementUiTest {
    @get:Rule
    val compose = createComposeRule()

    private fun json(body: String) = MockResponse().setBody(body).setHeader("Content-Type", "application/json")

    private fun agentsJson(selected: Boolean) =
        """{"agents":[
          {"agentId":"a1","agentName":"Off Agent","agentAvatar":"","capability":"off","scopeMode":"selected","hasAccess":false},
          {"agentId":"a2","agentName":"All Agent","agentAvatar":"","capability":"read_write","scopeMode":"all","hasAccess":true},
          {"agentId":"a3","agentName":"Selected Agent","agentAvatar":"","capability":"read_write","scopeMode":"selected","hasAccess":$selected}
        ]}"""

    private fun space(
        title: String = "Kyoto trip plan",
        tags: List<String> = listOf("Travel"),
        revision: Int = 1,
    ) = SpaceSummary(
        id = "spc_1",
        title = title,
        description = "Trip details",
        tags = tags,
        status = SpaceStatus.Active,
        pinned = false,
        pinScheduleJson = null,
        viewKind = SpaceViewKind.A2ui,
        canvasAllowCdn = false,
        canvasCdnHosts = emptyList(),
        revision = revision,
        lastViewedRevision = revision,
        hasUnreadChanges = false,
        taint = emptyList(),
        pairedAgentId = null,
        pairedSessionId = null,
        createdAt = 1_700_000_000_000L,
        updatedAt = 1_700_000_100_000L,
        trashedAt = null,
    )

    private fun revision(rev: Int, summary: String) = SpaceRevision(
        spaceId = "spc_1",
        revision = rev,
        actor = SpaceActor(SpaceActorKind.Agent, "a1", "Rei"),
        sessionId = null,
        sessionTitle = null,
        runId = null,
        toolCallId = null,
        hadOutsideContent = false,
        summary = summary,
        changedPaths = listOf("/items"),
        createdAt = 1_700_000_000_000L + rev,
    )

    private fun detail(
        space: SpaceSummary = space(revision = 2),
        revisions: List<SpaceRevision> = listOf(revision(2, "Newer summary"), revision(1, "Older summary")),
    ) = SpaceDetail(
        space = space,
        catalogId = "rei/catalog/1",
        protocolVersion = "1.0",
        components = emptyList(),
        dataModel = JsonObject(emptyMap()),
        canvasHtml = null,
        fallback = "",
        revisions = revisions,
        feeds = emptyList(),
    )

    private fun detailJson(space: SpaceSummary = space()): String {
        val tags = space.tags.joinToString(",") { "\"$it\"" }
        return """{"space":{"id":"spc_1","title":"${space.title}","description":"${space.description}","tags":[$tags],"status":"active","pinned":false,"pinScheduleJson":null,"viewKind":"a2ui","canvasAllowCdn":false,"canvasCdnHosts":[],"revision":${space.revision},"lastViewedRevision":${space.revision},"hasUnreadChanges":false,"taint":[],"pairedAgentId":null,"pairedSessionId":null,"createdAt":1,"updatedAt":2,"trashedAt":null},"catalogId":"rei/catalog/1","protocolVersion":"1.0","components":[],"dataModel":{},"fallback":"","revisions":[],"feeds":[]}"""
    }

    private fun prunedRevisionJson(rev: Int, summary: String) =
        """{"revision":{"spaceId":"spc_1","revision":$rev,"actor":{"kind":"agent","id":"a1","name":"Rei"},"sessionId":null,"sessionTitle":null,"runId":null,"toolCallId":null,"hadOutsideContent":false,"summary":"$summary","changedPaths":["/items"],"createdAt":1700000000001}}"""

    private fun snapshotRevisionJson(rev: Int, summary: String) =
        """{"revision":{"spaceId":"spc_1","revision":$rev,"actor":{"kind":"agent","id":"a1","name":"Rei"},"sessionId":null,"sessionTitle":null,"runId":null,"toolCallId":null,"hadOutsideContent":false,"summary":"$summary","changedPaths":["/items"],"createdAt":1700000000001,"components":[{"id":"root","component":"Text","text":"Older snapshot"}],"dataModel":{},"canvasHtml":null}}"""

    @Test
    fun accessSheetLocksOffAndAllRowsAndTogglesScopedAgent() {
        val patches = CopyOnWriteArrayList<String>()
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when {
                    request.path == "/api/spaces/spc_1/access" && request.method == "GET" -> json(agentsJson(selected = true))
                    request.path == "/api/spaces/spc_1/access" && request.method == "PATCH" -> {
                        val body = request.body.readUtf8()
                        patches += body
                        val allow = Json.parseToJsonElement(body).jsonObject["updates"]!!.jsonArray[0]!!.jsonObject["allow"]!!.jsonPrimitive.boolean
                        json(agentsJson(selected = allow))
                    }
                    else -> MockResponse().setResponseCode(404).setBody("{}")
                }
            }
            val api = ReiApi(server.url("/").toString(), "token")
            compose.setContent {
                ReiTheme {
                    SpaceAccessSheet(api = api, spaceId = "spc_1", onDismiss = {})
                }
            }
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText("Selected Agent").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText("Selected Agent").assertIsDisplayed()
            compose.onNodeWithText("Spaces off").assertIsDisplayed()
            compose.onNodeWithText("All Spaces (read & write)").assertIsDisplayed().assertIsNotEnabled()
            compose.onNodeWithText("Selected Spaces · read & write").assertIsDisplayed()
            compose.onNodeWithText("All Agent").assertIsNotEnabled()
            compose.onNodeWithText("Selected Agent").performClick()
            compose.waitUntil(5_000) { patches.isNotEmpty() }
            val update = Json.parseToJsonElement(patches.single()).jsonObject["updates"]!!.jsonArray[0]!!.jsonObject
            assertEquals("a3", update["agentId"]!!.jsonPrimitive.content)
            assertEquals(false, update["allow"]!!.jsonPrimitive.boolean)
        }
    }

    @Test
    fun detailsSheetSavesTitleAndTags() {
        val patches = CopyOnWriteArrayList<String>()
        var updatedTitle: String? = null
        var dismissed = 0
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when {
                    request.path == "/api/spaces/spc_1" && request.method == "PATCH" -> {
                        patches += request.body.readUtf8()
                        json("""{"space":${detailJson(space(title = "New title", tags = listOf("Travel", "Food"), revision = 2))}}""")
                    }
                    else -> MockResponse().setResponseCode(404).setBody("{}")
                }
            }
            val api = ReiApi(server.url("/").toString(), "token")
            val loaded = detail(space = space(title = "Old title", tags = listOf("Travel")))
            compose.setContent {
                ReiTheme {
                    SpaceDetailsSheet(
                        api = api,
                        detail = loaded,
                        agents = emptyList(),
                        onDismiss = { dismissed++ },
                        onUpdated = { updatedTitle = it.space.title },
                    )
                }
            }
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText("Old title").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText("Old title").performTextReplacement("New title")
            compose.onNodeWithText("Travel").performTextReplacement("Travel, Food")
            compose.onNodeWithText(str(R.string.common_save)).performScrollTo().performClick()
            compose.waitUntil(5_000) { patches.isNotEmpty() && updatedTitle != null }
            val body = Json.parseToJsonElement(patches.single()).jsonObject
            assertEquals("New title", body["title"]!!.jsonPrimitive.content)
            val tags = body["tags"]!!.jsonArray.map { it.jsonPrimitive.content }
            assertEquals(listOf("Travel", "Food"), tags)
            assertEquals("New title", updatedTitle)
            compose.runOnIdle { assertEquals(1, dismissed) }
        }
    }

    @Test
    fun historySheetPreviewsARevisionAndHidesRestoreWhenPruned() {
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when {
                    request.path == "/api/spaces/spc_1/revisions/1" && request.method == "GET" ->
                        json(prunedRevisionJson(1, "Older summary"))
                    else -> MockResponse().setResponseCode(404).setBody("{}")
                }
            }
            val api = ReiApi(server.url("/").toString(), "token")
            compose.setContent {
                ReiTheme {
                    SpaceHistorySheet(
                        api = api,
                        detail = detail(),
                        onDismiss = {},
                        onRestored = {},
                        onOpenChat = {},
                        onOpenSpace = {},
                    )
                }
            }
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText(str(R.string.space_mgmt_history_preview)).fetchSemanticsNodes().size >= 2
            }
            compose.onAllNodesWithText(str(R.string.space_mgmt_history_preview))[1].performClick()
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText(str(R.string.space_mgmt_history_pruned)).fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText(str(R.string.space_mgmt_history_restore)).assertDoesNotExist()
        }
    }

    @Test
    fun historySheetRestoresASnapshotRevisionAfterConfirmation() {
        val restored = CopyOnWriteArrayList<String>()
        var updatedRevision: Int? = null
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when {
                    request.path == "/api/spaces/spc_1/revisions/1" && request.method == "GET" ->
                        json(snapshotRevisionJson(1, "Older summary"))
                    request.path == "/api/spaces/spc_1/restore-revision" && request.method == "POST" -> {
                        restored += request.body.readUtf8()
                        json("""{"space":${detailJson(space = space(revision = 3))}}""")
                    }
                    else -> MockResponse().setResponseCode(404).setBody("{}")
                }
            }
            val api = ReiApi(server.url("/").toString(), "token")
            compose.setContent {
                ReiTheme {
                    SpaceHistorySheet(
                        api = api,
                        detail = detail(),
                        onDismiss = {},
                        onRestored = { updatedRevision = it.space.revision },
                        onOpenChat = {},
                        onOpenSpace = {},
                    )
                }
            }
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText(str(R.string.space_mgmt_history_preview)).fetchSemanticsNodes().size >= 2
            }
            compose.onAllNodesWithText(str(R.string.space_mgmt_history_preview))[1].performClick()
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText("Older snapshot").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText(str(R.string.space_mgmt_history_restore)).performClick()
            compose.onNodeWithText(str(R.string.space_mgmt_history_restore_title, 1)).assertIsDisplayed()
            compose.onNode(hasText(str(R.string.space_mgmt_history_restore_confirm)) and hasAnyAncestor(isDialog())).performClick()
            compose.waitUntil(5_000) { restored.isNotEmpty() && updatedRevision != null }
            val body = Json.parseToJsonElement(restored.single()).jsonObject
            assertEquals(1, body["revision"]!!.jsonPrimitive.content.toInt())
            assertEquals(3, updatedRevision)
        }
    }

    @Test
    fun feedsSheetRefreshesAndRemovesWithConfirmation() {
        val refreshed = CopyOnWriteArrayList<String>()
        val deleted = CopyOnWriteArrayList<String>()
        var changes = 0
        val feed = SpaceFeed(
            id = "f1",
            spaceId = "spc_1",
            targetPath = "/news",
            sourceKind = SpaceFeedSourceKind.ConnectorTool,
            config = SpaceFeedConfig(connectorId = "c1", tool = "search"),
            intervalSec = 900,
            status = SpaceFeedStatus.Idle,
            lastSyncedAt = null,
            lastError = null,
            createdAt = 1,
            updatedAt = 2,
        )
        val feedJson = """{"id":"f1","spaceId":"spc_1","targetPath":"/news","sourceKind":"connector_tool","config":{"connectorId":"c1","tool":"search"},"intervalSec":900,"status":"idle","lastSyncedAt":null,"lastError":null,"createdAt":1,"updatedAt":2}"""
        MockWebServer().use { server ->
            server.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse = when {
                    request.path == "/api/spaces/spc_1/feeds" && request.method == "GET" ->
                        json("""{"feeds":[$feedJson]}""")
                    request.path == "/api/spaces/spc_1/feeds/f1/refresh" && request.method == "POST" -> {
                        refreshed += request.body.readUtf8()
                        json("""{"feed":${feedJson.replace("\"lastSyncedAt\":null", "\"lastSyncedAt\":1700000000000")}}""")
                    }
                    request.path == "/api/spaces/spc_1/feeds/f1" && request.method == "DELETE" -> {
                        deleted += request.path.orEmpty()
                        json("""{"ok":true}""")
                    }
                    else -> MockResponse().setResponseCode(404).setBody("{}")
                }
            }
            val api = ReiApi(server.url("/").toString(), "token")
            val loaded = detail().copy(feeds = listOf(feed))
            compose.setContent {
                ReiTheme {
                    SpaceFeedsSheet(
                        api = api,
                        detail = loaded,
                        agents = emptyList(),
                        onDismiss = {},
                        onChanged = { changes++ },
                    )
                }
            }
            compose.waitUntil(5_000) {
                compose.onAllNodesWithText("/news").fetchSemanticsNodes().isNotEmpty()
            }
            compose.onNodeWithText(str(R.string.space_mgmt_feed_refresh)).performClick()
            compose.waitUntil(5_000) { refreshed.size == 1 && changes >= 1 }
            compose.onNodeWithText(str(R.string.space_mgmt_feed_remove)).performClick()
            compose.onNodeWithText(str(R.string.space_mgmt_feed_remove_title)).assertIsDisplayed()
            compose.onAllNodes(hasText(str(R.string.space_mgmt_feed_remove)) and hasAnyAncestor(isDialog()))[1].performClick()
            compose.waitUntil(5_000) { deleted.size == 1 && changes >= 2 }
            compose.onNodeWithText("/news").assertDoesNotExist()
        }
    }

    private fun str(id: Int, vararg args: Any) = androidx.test.core.app.ApplicationProvider
        .getApplicationContext<android.content.Context>().getString(id, *args)
}
