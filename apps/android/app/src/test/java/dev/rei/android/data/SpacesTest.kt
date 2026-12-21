package dev.rei.android.data

import dev.rei.android.data.api.ApiProtocol
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SpacesTest {
    @Test
    fun listSpacesEncodesFiltersAndDecodesSummaries() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(json("""{"spaces":[${summaryJson(status = "archived")}],"trashedCount":2}"""))
            server.enqueue(json("""{"spaces":[${summaryJson()}],"trashedCount":0}"""))
            val api = ReiApi(server.url("/").toString(), "token")

            val filtered = api.spaces(status = "archived", query = "  roadmap  ", tag = "ops")
            assertEquals(2, filtered.trashedCount)
            assertRoadmapSummary(filtered.spaces.single(), SpaceStatus.Archived)
            val first = server.takeRequest()
            assertEquals("GET", first.method)
            assertEquals("/api/spaces", first.requestUrl?.encodedPath)
            assertEquals("archived", first.requestUrl?.queryParameter("status"))
            assertEquals("roadmap", first.requestUrl?.queryParameter("q"))
            assertEquals("ops", first.requestUrl?.queryParameter("tag"))
            assertEquals("Bearer token", first.getHeader("Authorization"))
            assertEquals("android/${ApiProtocol.VERSION}", first.getHeader("x-rei-client"))

            val defaults = api.spaces()
            assertRoadmapSummary(defaults.spaces.single())
            val second = server.takeRequest()
            assertEquals("GET", second.method)
            assertEquals("/api/spaces", second.requestUrl?.encodedPath)
            assertEquals("active", second.requestUrl?.queryParameter("status"))
            assertNull(second.requestUrl?.queryParameter("q"))
            assertNull(second.requestUrl?.queryParameter("tag"))
        }
    }

    @Test
    fun blueprintsTrashAndTagsAreDecoded() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(
                json(
                    """{"blueprints":[{"id":"bp-1","source":"skill","skillId":"sk-1","name":"CRM","description":"Customer board","viewKind":"canvas","tags":["crm","sales"]},{"id":"bp-2","source":"builtin","name":"Kanban","description":"Starter","viewKind":"a2ui","tags":[]}]}""",
                ),
            )
            server.enqueue(json("""{"spaces":[${summaryJson(id = "trashed-1", title = "Old roadmap", trashedAt = 1700000000000L)}]}"""))
            server.enqueue(json("""{"tags":["ops","planning"]}"""))
            val api = ReiApi(server.url("/").toString(), "token")

            val blueprints = api.spaceBlueprints()
            assertEquals(2, blueprints.size)
            val skill = blueprints[0]
            assertEquals("bp-1", skill.id)
            assertEquals("skill", skill.source)
            assertEquals("sk-1", skill.skillId)
            assertEquals("CRM", skill.name)
            assertEquals("Customer board", skill.description)
            assertEquals(SpaceViewKind.Canvas, skill.viewKind)
            assertEquals(listOf("crm", "sales"), skill.tags)
            val builtin = blueprints[1]
            assertEquals("bp-2", builtin.id)
            assertEquals("builtin", builtin.source)
            assertNull(builtin.skillId)
            assertEquals(SpaceViewKind.A2ui, builtin.viewKind)
            val blueprintsRequest = server.takeRequest()
            assertEquals("GET", blueprintsRequest.method)
            assertEquals("/api/spaces/blueprints", blueprintsRequest.requestUrl?.encodedPath)

            val trash = api.spaceTrash()
            assertEquals("trashed-1", trash.single().id)
            assertEquals("Old roadmap", trash.single().title)
            assertEquals(1700000000000L, trash.single().trashedAt)
            val trashRequest = server.takeRequest()
            assertEquals("GET", trashRequest.method)
            assertEquals("/api/spaces/trash", trashRequest.requestUrl?.encodedPath)

            assertEquals(listOf("ops", "planning"), api.spaceTags())
            val tagsRequest = server.takeRequest()
            assertEquals("GET", tagsRequest.method)
            assertEquals("/api/spaces/tags", tagsRequest.requestUrl?.encodedPath)
        }
    }

    @Test
    fun createGetAndUpdateSpaceRoundTripPayloads() = runBlocking {
        MockWebServer().use { server ->
            val createdSummary = summaryJson(id = "s-new", title = "New Space", revision = 1)
            server.enqueue(
                json("""{"space":${detailJson(summary = createdSummary, canvasHtml = "<div>Hi</div>")}}""")
                    .setResponseCode(201),
            )
            server.enqueue(json("""{"space":${detailJson()}}"""))
            val updatedSummary = summaryJson(
                title = "Updated",
                status = "archived",
                pinned = false,
                pinScheduleJson = null,
                revision = 5,
            )
            server.enqueue(json("""{"space":${detailJson(summary = updatedSummary)}}"""))
            val api = ReiApi(server.url("/").toString(), "token")

            val create = api.createSpace(
                CreateSpaceRequest(
                    title = "  New Space  ",
                    description = "Desc",
                    tags = listOf("ops"),
                    pinned = true,
                    pinScheduleJson = """{"days":[1]}""",
                    pairedAgentId = "a1",
                    viewKind = SpaceViewKind.Canvas,
                    blueprintId = "bp-1",
                    components = listOf(buildJsonObject { put("id", "root"); put("component", "Column") }),
                    dataModel = buildJsonObject { put("count", 0) },
                    canvasHtml = "<div>Hi</div>",
                    canvasAllowCdn = true,
                    fallback = "Fallback",
                ),
            )
            assertEquals("s-new", create.space.id)
            assertEquals("New Space", create.space.title)
            assertEquals("<div>Hi</div>", create.canvasHtml)
            val createRequest = server.takeRequest()
            assertEquals("POST", createRequest.method)
            assertEquals("/api/spaces", createRequest.requestUrl?.encodedPath)
            assertEquals("Bearer token", createRequest.getHeader("Authorization"))
            assertTrue(createRequest.getHeader("Content-Type")!!.startsWith("application/json"))
            val createBody = jsonBody(createRequest)
            assertEquals("New Space", createBody.string("title"))
            assertEquals("Desc", createBody.string("description"))
            assertEquals(listOf("ops"), createBody.array("tags")!!.map { it.jsonPrimitive.content })
            assertTrue(createBody.getValue("pinned").jsonPrimitive.boolean)
            assertEquals("""{"days":[1]}""", createBody.string("pinScheduleJson"))
            assertEquals("a1", createBody.string("pairedAgentId"))
            assertEquals("canvas", createBody.string("viewKind"))
            assertEquals("bp-1", createBody.string("blueprintId"))
            assertEquals("root", createBody.objects("components").single().string("id"))
            assertEquals(0, createBody.obj("dataModel").getValue("count").jsonPrimitive.int)
            assertEquals("<div>Hi</div>", createBody.string("canvasHtml"))
            assertTrue(createBody.getValue("canvasAllowCdn").jsonPrimitive.boolean)
            assertEquals("Fallback", createBody.string("fallback"))

            val detail = api.space("s / ?")
            assertRoadmapSummary(detail.space)
            assertEquals("rei/catalog/1", detail.catalogId)
            assertEquals("1.0", detail.protocolVersion)
            assertEquals(2, detail.components.size)
            assertEquals("Column", detail.components.first().string("component"))
            assertEquals("Hello", detail.components.last().string("text"))
            assertEquals("2", detail.dataModel.string("count"))
            assertEquals("false", detail.dataModel.string("done"))
            assertEquals("<div id=\"app\">Canvas</div>", detail.canvasHtml)
            assertEquals("Fallback text", detail.fallback)
            val revision = detail.revisions.single()
            assertEquals(3, revision.revision)
            assertEquals(SpaceActorKind.Agent, revision.actor.kind)
            assertEquals("Planner", revision.actor.name)
            assertTrue(revision.hadOutsideContent)
            assertEquals("Updated items", revision.summary)
            assertEquals("<div>hi</div>", revision.canvasHtml)
            val feed = detail.feeds.single()
            assertEquals("f1", feed.id)
            assertEquals(SpaceFeedSourceKind.ConnectorTool, feed.sourceKind)
            assertEquals(300, feed.intervalSec)
            assertEquals(1500L, feed.lastSyncedAt)
            val getRequest = server.takeRequest()
            assertEquals("GET", getRequest.method)
            assertEquals("/api/spaces/s%20%2F%20%3F", getRequest.path)

            val updated = api.updateSpace(
                "s1",
                UpdateSpaceRequest(
                    title = "Updated",
                    description = "",
                    tags = listOf("ops", "new"),
                    status = SpaceStatus.Archived,
                    pinned = false,
                    clearPinSchedule = true,
                    clearPairedAgentId = true,
                    canvasAllowCdn = true,
                ),
            )
            assertEquals("Updated", updated.space.title)
            assertEquals(SpaceStatus.Archived, updated.space.status)
            assertFalse(updated.space.pinned)
            assertNull(updated.space.pinScheduleJson)
            val updateRequest = server.takeRequest()
            assertEquals("PATCH", updateRequest.method)
            assertEquals("/api/spaces/s1", updateRequest.requestUrl?.encodedPath)
            val updateBody = jsonBody(updateRequest)
            assertEquals("Updated", updateBody.string("title"))
            assertEquals("", updateBody.string("description"))
            assertEquals(listOf("ops", "new"), updateBody.array("tags")!!.map { it.jsonPrimitive.content })
            assertEquals("archived", updateBody.string("status"))
            assertFalse(updateBody.getValue("pinned").jsonPrimitive.boolean)
            assertTrue(updateBody.containsKey("pinScheduleJson"))
            assertEquals(JsonNull, updateBody["pinScheduleJson"])
            assertTrue(updateBody.containsKey("pairedAgentId"))
            assertEquals(JsonNull, updateBody["pairedAgentId"])
            assertTrue(updateBody.getValue("canvasAllowCdn").jsonPrimitive.boolean)
        }
    }

    @Test
    fun canvasFrameReturnsRawHtmlAndCspHeader() = runBlocking {
        MockWebServer().use { server ->
            val html = """<!doctype html><html><head><script nonce="nonce-12345678">window.parent.postMessage({}, "*")</script></head><body>Canvas</body></html>"""
            val csp = "default-src 'none'; script-src 'nonce-nonce-12345678'; style-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'"
            server.enqueue(
                MockResponse()
                    .setHeader("Content-Type", "text/html; charset=utf-8")
                    .setHeader("Content-Security-Policy", csp)
                    .setBody(html),
            )
            val frame = ReiApi(server.url("/").toString(), "token")
                .spaceCanvasFrame("s1", "nonce-12345678", "frame-key", "dark")
            assertEquals(html, frame.html)
            assertEquals(csp, frame.csp)
            val request = server.takeRequest()
            assertEquals("GET", request.method)
            assertEquals("/api/spaces/s1/canvas", request.requestUrl?.encodedPath)
            assertEquals("nonce-12345678", request.requestUrl?.queryParameter("nonce"))
            assertEquals("frame-key", request.requestUrl?.queryParameter("k"))
            assertEquals("dark", request.requestUrl?.queryParameter("scheme"))
            assertEquals("Bearer token", request.getHeader("Authorization"))
        }
    }

    @Test
    fun exportReturnsRawBytesFilenameAndMediaType() = runBlocking {
        MockWebServer().use { server ->
            val markdown = "# Roadmap\n\n- café\n"
            val html = "<!doctype html><html><body>café</body></html>"
            server.enqueue(
                MockResponse()
                    .setHeader("Content-Type", "text/markdown; charset=utf-8")
                    .setHeader("Content-Disposition", "attachment; filename=\"roadmap.md\"")
                    .setBody(markdown),
            )
            server.enqueue(
                MockResponse()
                    .setHeader("Content-Type", "text/html; charset=utf-8")
                    .setHeader("Content-Disposition", "attachment; filename*=UTF-8''caf%C3%A9.html")
                    .setBody(html),
            )
            val api = ReiApi(server.url("/").toString(), "token")

            val md = api.spaceExport("s1", "md")
            assertEquals("roadmap.md", md.filename)
            assertEquals("text/markdown", md.mediaType)
            assertEquals(markdown, String(md.bytes, Charsets.UTF_8))
            val mdRequest = server.takeRequest()
            assertEquals("GET", mdRequest.method)
            assertEquals("/api/spaces/s1/export", mdRequest.requestUrl?.encodedPath)
            assertEquals("md", mdRequest.requestUrl?.queryParameter("format"))

            val asHtml = api.spaceExport("s1", "html")
            assertEquals("café.html", asHtml.filename)
            assertEquals("text/html", asHtml.mediaType)
            assertEquals(html, String(asHtml.bytes, Charsets.UTF_8))
            val htmlRequest = server.takeRequest()
            assertEquals("/api/spaces/s1/export", htmlRequest.requestUrl?.encodedPath)
            assertEquals("html", htmlRequest.requestUrl?.queryParameter("format"))
        }
    }

    @Test
    fun revisionGetDecodesSnapshotAndPrunedRevisions() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(json("""{"revision":${revisionJson(revision = 3, withSnapshot = true)}}"""))
            server.enqueue(json("""{"revision":${revisionJson(revision = 1, withSnapshot = false)}}"""))
            val api = ReiApi(server.url("/").toString(), "token")

            val current = api.spaceRevision("s1", 3)
            assertEquals("s1", current.spaceId)
            assertEquals(3, current.revision)
            assertEquals(SpaceActorKind.Agent, current.actor.kind)
            assertEquals("a1", current.actor.id)
            assertEquals("Planner", current.actor.name)
            assertEquals("sess-1", current.sessionId)
            assertEquals("Roadmap chat", current.sessionTitle)
            assertEquals("run-1", current.runId)
            assertEquals("call-1", current.toolCallId)
            assertTrue(current.hadOutsideContent)
            assertEquals("Updated items", current.summary)
            assertEquals(listOf("/count"), current.changedPaths)
            assertEquals(1500L, current.createdAt)
            assertEquals("root", current.components?.single()?.string("id"))
            assertEquals("2", current.dataModel?.string("count"))
            assertEquals("<div>hi</div>", current.canvasHtml)
            val request = server.takeRequest()
            assertEquals("GET", request.method)
            assertEquals("/api/spaces/s1/revisions/3", request.requestUrl?.encodedPath)

            val pruned = api.spaceRevision("s1", 1)
            assertEquals(1, pruned.revision)
            assertNull(pruned.components)
            assertNull(pruned.dataModel)
            assertNull(pruned.canvasHtml)
            val second = server.takeRequest()
            assertEquals("/api/spaces/s1/revisions/1", second.requestUrl?.encodedPath)
        }
    }

    @Test
    fun mutateActionViewedAndRestoreRevisionVerifyBodies() = runBlocking {
        MockWebServer().use { server ->
            repeat(2) { server.enqueue(json("""{"space":${detailJson(summaryJson(revision = 5))}}""")) }
            server.enqueue(json("""{"sessionId":"sess-1","messageId":"msg-1","runId":"run-1"}"""))
            server.enqueue(json("""{"space":${detailJson(summaryJson(revision = 5))}}"""))
            server.enqueue(json("""{"space":${detailJson(summaryJson(revision = 5))}}"""))
            val api = ReiApi(server.url("/").toString(), "token")

            val toggled = api.mutateSpace(
                id = "s1",
                requestId = "req-mutate",
                baseRevision = 4,
                op = SpaceDataOp(op = SpaceDataOpKind.Toggle, path = "/items/0/done"),
            )
            assertEquals(5, toggled.space.revision)
            val mutateRequest = server.takeRequest()
            assertEquals("POST", mutateRequest.method)
            assertEquals("/api/spaces/s1/mutate", mutateRequest.requestUrl?.encodedPath)
            val mutateBody = jsonBody(mutateRequest)
            assertEquals("req-mutate", mutateBody.string("requestId"))
            assertEquals(4, mutateBody.getValue("baseRevision").jsonPrimitive.int)
            assertEquals("toggle", mutateBody.string("op"))
            assertEquals("/items/0/done", mutateBody.string("path"))
            assertFalse(mutateBody.containsKey("value"))
            assertFalse(mutateBody.containsKey("clearPath"))

            api.mutateSpace(
                id = "s1",
                requestId = "req-set",
                baseRevision = 5,
                op = SpaceDataOp(
                    op = SpaceDataOpKind.Set,
                    path = "/title",
                    value = JsonPrimitive("Updated"),
                    clearPath = "/note",
                ),
            )
            val setRequest = server.takeRequest()
            assertEquals("/api/spaces/s1/mutate", setRequest.requestUrl?.encodedPath)
            val setBody = jsonBody(setRequest)
            assertEquals("req-set", setBody.string("requestId"))
            assertEquals(5, setBody.getValue("baseRevision").jsonPrimitive.int)
            assertEquals("set", setBody.string("op"))
            assertEquals("/title", setBody.string("path"))
            assertEquals("Updated", setBody.string("value"))
            assertEquals("/note", setBody.string("clearPath"))

            val action = api.spaceAction(
                id = "s1",
                requestId = "req-action",
                revision = 5,
                action = buildJsonObject {
                    put("name", "submit")
                    put("surfaceId", "s1")
                    put("sourceComponentId", "form")
                    put("context", buildJsonObject { put("draft", "hi") })
                },
                dataModel = buildJsonObject { put("draft", "hi") },
            )
            assertEquals(SpaceActionResponse("sess-1", "msg-1", "run-1"), action)
            val actionRequest = server.takeRequest()
            assertEquals("POST", actionRequest.method)
            assertEquals("/api/spaces/s1/actions", actionRequest.requestUrl?.encodedPath)
            val actionBody = jsonBody(actionRequest)
            assertEquals("req-action", actionBody.string("requestId"))
            assertEquals(5, actionBody.getValue("revision").jsonPrimitive.int)
            assertEquals("submit", actionBody.obj("action").string("name"))
            assertEquals("hi", actionBody.obj("action").obj("context").string("draft"))
            assertEquals("hi", actionBody.obj("dataModel").string("draft"))

            val viewed = api.markSpaceViewed("s1")
            assertEquals(5, viewed.space.revision)
            val viewedRequest = server.takeRequest()
            assertEquals("POST", viewedRequest.method)
            assertEquals("/api/spaces/s1/viewed", viewedRequest.requestUrl?.encodedPath)
            assertEquals("{}", viewedRequest.body.readUtf8())

            val restored = api.restoreSpaceRevision("s1", 2)
            assertEquals(5, restored.space.revision)
            val restoreRequest = server.takeRequest()
            assertEquals("POST", restoreRequest.method)
            assertEquals("/api/spaces/s1/restore-revision", restoreRequest.requestUrl?.encodedPath)
            assertEquals(2, jsonBody(restoreRequest).getValue("revision").jsonPrimitive.int)
        }
    }

    @Test
    fun trashRestoreAndPurgeUseTheirMethodsAndConfirmationBody() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(
                json("""{"space":${detailJson(summary = summaryJson(id = "s1", pinned = false, trashedAt = 1700000000000L, revision = 5))}}""")
            )
            server.enqueue(
                json("""{"space":${detailJson(summary = summaryJson(id = "s1", pinned = false, revision = 5))}}""")
            )
            server.enqueue(json("""{"ok":true}"""))
            val api = ReiApi(server.url("/").toString(), "token")

            val trashed = api.trashSpace("s1")
            assertEquals(1700000000000L, trashed.space.trashedAt)
            val trashRequest = server.takeRequest()
            assertEquals("POST", trashRequest.method)
            assertEquals("/api/spaces/s1/trash", trashRequest.requestUrl?.encodedPath)
            assertEquals("{}", trashRequest.body.readUtf8())

            val restored = api.restoreSpace("s1")
            assertNull(restored.space.trashedAt)
            val restoreRequest = server.takeRequest()
            assertEquals("POST", restoreRequest.method)
            assertEquals("/api/spaces/s1/restore", restoreRequest.requestUrl?.encodedPath)
            assertEquals("{}", restoreRequest.body.readUtf8())

            api.purgeSpace("s1")
            val purgeRequest = server.takeRequest()
            assertEquals("DELETE", purgeRequest.method)
            assertEquals("/api/spaces/s1", purgeRequest.requestUrl?.encodedPath)
            assertTrue(jsonBody(purgeRequest).getValue("confirm").jsonPrimitive.boolean)
        }
    }

    @Test
    fun accessGetAndPatchDecodeAndEncodeAgentUpdates() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(
                json(
                    """{"agents":[{"agentId":"a1","agentName":"Planner","agentAvatar":"avatar-1","capability":"read_write","scopeMode":"all","hasAccess":true},{"agentId":"a2","agentName":"Researcher","agentAvatar":"avatar-2","capability":"read_only","scopeMode":"selected","hasAccess":false}]}""",
                ),
            )
            server.enqueue(
                json(
                    """{"agents":[{"agentId":"a1","agentName":"Planner","agentAvatar":"avatar-1","capability":"read_write","scopeMode":"selected","hasAccess":false},{"agentId":"a2","agentName":"Researcher","agentAvatar":"avatar-2","capability":"read_only","scopeMode":"selected","hasAccess":true}]}""",
                ),
            )
            val api = ReiApi(server.url("/").toString(), "token")

            val access = api.spaceAccess("s1")
            assertEquals(2, access.size)
            val planner = access[0]
            assertEquals("a1", planner.agentId)
            assertEquals("Planner", planner.agentName)
            assertEquals("avatar-1", planner.agentAvatar)
            assertEquals("read_write", planner.capability)
            assertEquals("all", planner.scopeMode)
            assertTrue(planner.hasAccess)
            val researcher = access[1]
            assertEquals("a2", researcher.agentId)
            assertEquals("Researcher", researcher.agentName)
            assertEquals("avatar-2", researcher.agentAvatar)
            assertEquals("read_only", researcher.capability)
            assertEquals("selected", researcher.scopeMode)
            assertFalse(researcher.hasAccess)
            val accessRequest = server.takeRequest()
            assertEquals("GET", accessRequest.method)
            assertEquals("/api/spaces/s1/access", accessRequest.requestUrl?.encodedPath)

            val updated = api.updateSpaceAccess(
                "s1",
                listOf(SpaceAccessUpdate("a1", false), SpaceAccessUpdate("a2", true)),
            )
            assertFalse(updated.first { it.agentId == "a1" }.hasAccess)
            assertTrue(updated.first { it.agentId == "a2" }.hasAccess)
            val updateRequest = server.takeRequest()
            assertEquals("PATCH", updateRequest.method)
            assertEquals("/api/spaces/s1/access", updateRequest.requestUrl?.encodedPath)
            val updates = jsonBody(updateRequest).array("updates")!!
            assertEquals(2, updates.size)
            val firstUpdate = updates[0].jsonObject
            assertEquals("a1", firstUpdate.string("agentId"))
            assertFalse(firstUpdate.getValue("allow").jsonPrimitive.boolean)
            val secondUpdate = updates[1].jsonObject
            assertEquals("a2", secondUpdate.string("agentId"))
            assertTrue(secondUpdate.getValue("allow").jsonPrimitive.boolean)
        }
    }

    @Test
    fun feedsListCreateDeleteAndRefreshRoundTripFeedConfigs() = runBlocking {
        MockWebServer().use { server ->
            val workerConfig = """{"agentId":"a1","prompt":"Summarize"}"""
            val connectorConfig = """{"connectorId":"c1","tool":"fetch","args":{"page":2},"transformPath":"/data/items"}"""
            server.enqueue(
                json(
                    """{"feeds":[${feedJson()},${feedJson(id = "f2", sourceKind = "worker_session", config = workerConfig, intervalSec = "null", status = "error", lastSyncedAt = "null", lastError = "\"boom\"")}]}""",
                ),
            )
            server.enqueue(json("""{"feed":${feedJson(id = "f-new", sourceKind = "worker_session", config = workerConfig, intervalSec = "null", lastSyncedAt = "null")}}""").setResponseCode(201))
            server.enqueue(json("""{"feed":${feedJson(id = "f-connector", config = connectorConfig, intervalSec = "600")}}""").setResponseCode(201))
            server.enqueue(json("""{"ok":true}"""))
            server.enqueue(json("""{"feed":${feedJson(id = "f1", lastSyncedAt = "3000")}}"""))
            val api = ReiApi(server.url("/").toString(), "token")

            val feeds = api.spaceFeeds("s1")
            assertEquals(2, feeds.size)
            val connector = feeds[0]
            assertEquals("f1", connector.id)
            assertEquals("s1", connector.spaceId)
            assertEquals("/metrics", connector.targetPath)
            assertEquals(SpaceFeedSourceKind.ConnectorTool, connector.sourceKind)
            assertEquals("c1", connector.config.connectorId)
            assertEquals("list", connector.config.tool)
            assertEquals("5", connector.config.args?.string("limit"))
            assertEquals("data.items", connector.config.transformPath)
            assertEquals("a1", connector.config.agentId)
            assertEquals("sess-2", connector.config.sessionId)
            assertEquals("Summarize", connector.config.prompt)
            assertEquals(300, connector.intervalSec)
            assertEquals(SpaceFeedStatus.Idle, connector.status)
            assertEquals(1500L, connector.lastSyncedAt)
            assertNull(connector.lastError)
            assertEquals(1000L, connector.createdAt)
            assertEquals(2000L, connector.updatedAt)
            val worker = feeds[1]
            assertEquals("f2", worker.id)
            assertEquals(SpaceFeedSourceKind.WorkerSession, worker.sourceKind)
            assertEquals("a1", worker.config.agentId)
            assertEquals("Summarize", worker.config.prompt)
            assertNull(worker.config.connectorId)
            assertNull(worker.config.tool)
            assertNull(worker.config.args)
            assertNull(worker.intervalSec)
            assertEquals(SpaceFeedStatus.Error, worker.status)
            assertNull(worker.lastSyncedAt)
            assertEquals("boom", worker.lastError)
            val feedsRequest = server.takeRequest()
            assertEquals("GET", feedsRequest.method)
            assertEquals("/api/spaces/s1/feeds", feedsRequest.requestUrl?.encodedPath)

            val manual = api.createSpaceFeed(
                "s1",
                CreateSpaceFeedRequest(
                    targetPath = "/new/path",
                    sourceKind = SpaceFeedSourceKind.WorkerSession,
                    config = SpaceFeedConfig(
                        agentId = "a1",
                        prompt = "Summarize",
                        args = buildJsonObject { put("limit", 5) },
                    ),
                    manual = true,
                ),
            )
            assertEquals("f-new", manual.id)
            assertEquals(SpaceFeedSourceKind.WorkerSession, manual.sourceKind)
            assertNull(manual.intervalSec)
            assertEquals("Summarize", manual.config.prompt)
            val manualRequest = server.takeRequest()
            assertEquals("POST", manualRequest.method)
            assertEquals("/api/spaces/s1/feeds", manualRequest.requestUrl?.encodedPath)
            val manualBody = jsonBody(manualRequest)
            assertEquals("/new/path", manualBody.string("targetPath"))
            assertEquals("worker_session", manualBody.string("sourceKind"))
            assertTrue(manualBody.containsKey("intervalSec"))
            assertEquals(JsonNull, manualBody["intervalSec"])
            val manualConfig = manualBody.obj("config")
            assertEquals("a1", manualConfig.string("agentId"))
            assertEquals("Summarize", manualConfig.string("prompt"))
            assertEquals("5", manualConfig.obj("args").string("limit"))
            assertFalse(manualConfig.containsKey("connectorId"))
            assertFalse(manualConfig.containsKey("tool"))

            val scheduled = api.createSpaceFeed(
                "s1",
                CreateSpaceFeedRequest(
                    targetPath = "/connector",
                    sourceKind = SpaceFeedSourceKind.ConnectorTool,
                    config = SpaceFeedConfig(
                        connectorId = "c1",
                        tool = "fetch",
                        args = buildJsonObject { put("page", 2) },
                        transformPath = "/data/items",
                    ),
                    intervalSec = 600,
                ),
            )
            assertEquals("f-connector", scheduled.id)
            assertEquals(600, scheduled.intervalSec)
            val scheduledRequest = server.takeRequest()
            assertEquals("POST", scheduledRequest.method)
            assertEquals("/api/spaces/s1/feeds", scheduledRequest.requestUrl?.encodedPath)
            val scheduledBody = jsonBody(scheduledRequest)
            assertEquals("/connector", scheduledBody.string("targetPath"))
            assertEquals("connector_tool", scheduledBody.string("sourceKind"))
            assertEquals(600, scheduledBody.getValue("intervalSec").jsonPrimitive.int)
            val scheduledConfig = scheduledBody.obj("config")
            assertEquals("c1", scheduledConfig.string("connectorId"))
            assertEquals("fetch", scheduledConfig.string("tool"))
            assertEquals("2", scheduledConfig.obj("args").string("page"))
            assertEquals("/data/items", scheduledConfig.string("transformPath"))
            assertFalse(scheduledConfig.containsKey("agentId"))
            assertFalse(scheduledConfig.containsKey("prompt"))

            api.deleteSpaceFeed("s1", "feed-2")
            val deleteRequest = server.takeRequest()
            assertEquals("DELETE", deleteRequest.method)
            assertEquals("/api/spaces/s1/feeds/feed-2", deleteRequest.requestUrl?.encodedPath)
            assertEquals("", deleteRequest.body.readUtf8())

            val refreshed = api.refreshSpaceFeed("s1", "f1")
            assertEquals(3000L, refreshed.lastSyncedAt)
            val refreshRequest = server.takeRequest()
            assertEquals("POST", refreshRequest.method)
            assertEquals("/api/spaces/s1/feeds/f1/refresh", refreshRequest.requestUrl?.encodedPath)
            assertEquals("{}", refreshRequest.body.readUtf8())
        }
    }

    @Test
    fun pairedSessionSendsOptionalAgentId() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(json("""{"sessionId":"sess-1","agentId":"a1"}"""))
            server.enqueue(json("""{"sessionId":"sess-1","agentId":"a2"}"""))
            val api = ReiApi(server.url("/").toString(), "token")

            val withAgent = api.ensureSpacePairedSession("s1", "a1")
            assertEquals(SpacePairedSessionResponse("sess-1", "a1"), withAgent)
            val first = server.takeRequest()
            assertEquals("POST", first.method)
            assertEquals("/api/spaces/s1/paired-session", first.requestUrl?.encodedPath)
            assertEquals("a1", jsonBody(first).string("agentId"))

            val withoutAgent = api.ensureSpacePairedSession("s1")
            assertEquals(SpacePairedSessionResponse("sess-1", "a2"), withoutAgent)
            val second = server.takeRequest()
            assertEquals("POST", second.method)
            assertEquals("/api/spaces/s1/paired-session", second.requestUrl?.encodedPath)
            assertFalse(jsonBody(second).containsKey("agentId"))
        }
    }

    private fun json(body: String): MockResponse =
        MockResponse().setHeader("Content-Type", "application/json").setBody(body)

    private fun jsonBody(request: RecordedRequest): JsonObject =
        Json.parseToJsonElement(request.body.readUtf8()).jsonObject

    private fun summaryJson(
        id: String = "s1",
        title: String = "Roadmap",
        status: String = "active",
        pinned: Boolean = true,
        pinScheduleJson: String? = """{"days":[1,3]}""",
        viewKind: String = "canvas",
        revision: Int = 4,
        trashedAt: Long? = null,
        updatedAt: Long = 2000L,
    ): String {
        val schedule = pinScheduleJson?.let { JsonPrimitive(it).toString() } ?: "null"
        val trashed = trashedAt?.toString() ?: "null"
        return """{"id":"$id","title":"$title","description":"Q1 planning","tags":["ops","planning"],"status":"$status","pinned":$pinned,"pinScheduleJson":$schedule,"viewKind":"$viewKind","canvasAllowCdn":true,"canvasCdnHosts":["cdn.jsdelivr.net"],"revision":$revision,"lastViewedRevision":2,"hasUnreadChanges":true,"taint":["external"],"pairedAgentId":"a1","pairedSessionId":"sess-1","createdAt":1000,"updatedAt":$updatedAt,"trashedAt":$trashed}"""
    }

    private fun feedJson(
        id: String = "f1",
        sourceKind: String = "connector_tool",
        config: String = """{"connectorId":"c1","tool":"list","args":{"limit":5},"transformPath":"data.items","agentId":"a1","sessionId":"sess-2","prompt":"Summarize"}""",
        intervalSec: String = "300",
        status: String = "idle",
        lastSyncedAt: String = "1500",
        lastError: String = "null",
    ): String = """{"id":"$id","spaceId":"s1","targetPath":"/metrics","sourceKind":"$sourceKind","config":$config,"intervalSec":$intervalSec,"status":"$status","lastSyncedAt":$lastSyncedAt,"lastError":$lastError,"createdAt":1000,"updatedAt":2000}"""

    private fun revisionJson(revision: Int = 3, withSnapshot: Boolean = true): String {
        val snapshot = if (withSnapshot) {
            ",\"components\":[{\"id\":\"root\",\"component\":\"Column\",\"children\":[\"intro\"]}],\"dataModel\":{\"count\":2,\"items\":[1,2]},\"canvasHtml\":\"<div>hi</div>\""
        } else {
            ""
        }
        return """{"spaceId":"s1","revision":$revision,"actor":{"kind":"agent","id":"a1","name":"Planner"},"sessionId":"sess-1","sessionTitle":"Roadmap chat","runId":"run-1","toolCallId":"call-1","hadOutsideContent":true,"summary":"Updated items","changedPaths":["/count"],"createdAt":1500$snapshot}"""
    }

    private fun detailJson(
        summary: String = summaryJson(),
        revision: String = revisionJson(),
        canvasHtml: String? = "<div id=\"app\">Canvas</div>",
        feed: String = feedJson(),
    ): String {
        val canvas = canvasHtml?.let { JsonPrimitive(it).toString() } ?: "null"
        return """{"space":$summary,"catalogId":"rei/catalog/1","protocolVersion":"1.0","components":[{"id":"root","component":"Column","children":["intro"]},{"id":"intro","component":"Markdown","text":"Hello"}],"dataModel":{"count":2,"done":false},"canvasHtml":$canvas,"fallback":"Fallback text","revisions":[$revision],"feeds":[$feed]}"""
    }

    private fun assertRoadmapSummary(space: SpaceSummary, status: SpaceStatus = SpaceStatus.Active) {
        assertEquals("s1", space.id)
        assertEquals("Roadmap", space.title)
        assertEquals("Q1 planning", space.description)
        assertEquals(listOf("ops", "planning"), space.tags)
        assertEquals(status, space.status)
        assertTrue(space.pinned)
        assertEquals("""{"days":[1,3]}""", space.pinScheduleJson)
        assertEquals(SpaceViewKind.Canvas, space.viewKind)
        assertTrue(space.canvasAllowCdn)
        assertEquals(listOf("cdn.jsdelivr.net"), space.canvasCdnHosts)
        assertEquals(4, space.revision)
        assertEquals(2, space.lastViewedRevision)
        assertTrue(space.hasUnreadChanges)
        assertEquals(listOf("external"), space.taint)
        assertEquals("a1", space.pairedAgentId)
        assertEquals("sess-1", space.pairedSessionId)
        assertEquals(1000L, space.createdAt)
        assertEquals(2000L, space.updatedAt)
        assertNull(space.trashedAt)
    }
}
