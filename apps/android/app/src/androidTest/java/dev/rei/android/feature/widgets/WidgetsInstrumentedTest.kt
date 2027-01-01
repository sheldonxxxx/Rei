package dev.rei.android.feature.widgets

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import dev.rei.android.ReiApplication
import dev.rei.android.data.ChatAgent
import dev.rei.android.data.KnowledgeNode
import dev.rei.android.data.KnowledgePageData
import dev.rei.android.data.Session
import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.data.offline.OfflineCleanup
import dev.rei.android.data.offline.OfflinePayloads
import dev.rei.android.data.offline.OutboxOp
import dev.rei.android.data.offline.ShareHandoffStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

class WidgetsInstrumentedTest {
    @get:Rule
    val compose = createEmptyComposeRule()

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val appStore get() = (context.applicationContext as ReiApplication).container.offlineStore

    @After
    fun tearDown() {
        OfflineCleanup.run(context, appStore, ShareHandoffStore())
    }

    @Test
    fun allFiveWidgetsAreRegisteredWithAppWidgetManager() {
        val manager = AppWidgetManager.getInstance(context)
        val providers = manager.getInstalledProvidersForPackage(context.packageName, null)
        val byReceiver = providers.associateBy { it.provider.className }

        val expectedReceivers = setOf(
            QuickAskWidgetReceiver::class.java.name,
            ActivityWidgetReceiver::class.java.name,
            PinnedSpaceWidgetReceiver::class.java.name,
            AgentsChatsWidgetReceiver::class.java.name,
            PinnedKnowledgeWidgetReceiver::class.java.name,
        )
        for (receiver in expectedReceivers) {
            assertNotNull("Missing AppWidgetProviderInfo for $receiver", byReceiver[receiver])
        }

        assertEquals(
            QuickAskConfigActivity::class.java.name,
            byReceiver.getValue(QuickAskWidgetReceiver::class.java.name).configure?.className,
        )
        assertEquals(
            SpaceWidgetConfigActivity::class.java.name,
            byReceiver.getValue(PinnedSpaceWidgetReceiver::class.java.name).configure?.className,
        )
        assertEquals(
            AgentsChatsConfigActivity::class.java.name,
            byReceiver.getValue(AgentsChatsWidgetReceiver::class.java.name).configure?.className,
        )
        assertEquals(
            KnowledgeWidgetConfigActivity::class.java.name,
            byReceiver.getValue(PinnedKnowledgeWidgetReceiver::class.java.name).configure?.className,
        )
    }

    @Test
    fun avatarBitmapRendersAllAvatarKinds() {
        val inputs = listOf(
            "bot:sprout",
            "bot:cat",
            "bot:unknown",
            "R",
            "🌱",
            "data:image/png;base64,!!!invalid!!!",
        )
        for (input in inputs) {
            val bitmap = WidgetAvatarBitmap.render(input, sizePx = 96)
            assertFalse("Bitmap recycled for $input", bitmap.isRecycled)
            assertEquals(96, bitmap.width)
            assertEquals(96, bitmap.height)
            assertEquals(Bitmap.Config.ARGB_8888, bitmap.config)
            assertTrue("Expected drawn pixels for $input", hasOpaquePixel(bitmap))
        }
    }

    @Test
    fun offlineCleanupWipesWidgetStoreAndSnapshot() {
        WidgetStore.setSignedIn(context, true)
        WidgetStore.saveActivitySnapshot(
            context,
            WidgetActivitySnapshot(needsCount = 2, runningCount = 1, items = emptyList(), updatedAt = 1234L),
        )
        WidgetStore.saveQuickAskConfig(context, 9001, QuickAskConfig("agent-1"))
        WidgetStore.saveSpaceConfig(context, 9002, SpaceWidgetConfig("space-1"))
        WidgetStore.saveKnowledgeConfig(context, 9003, KnowledgeWidgetConfig("page-1"))

        assertTrue(WidgetStore.isSignedIn(context))
        assertNotNull(WidgetStore.loadActivitySnapshot(context))
        assertTrue(WidgetStore.configuredSpaceIds(context).contains("space-1"))
        assertTrue(WidgetStore.configuredKnowledgePageIds(context).contains("page-1"))

        OfflineCleanup.run(context, appStore, ShareHandoffStore())

        assertFalse(WidgetStore.isSignedIn(context))
        assertNull(WidgetStore.loadActivitySnapshot(context))
        assertTrue(WidgetStore.configuredSpaceIds(context).isEmpty())
        assertTrue(WidgetStore.configuredKnowledgePageIds(context).isEmpty())
    }

    @Test
    fun quickNoteCaptureStagesAppendAndUpdatesCachedBody() {
        val store = appStore
        WidgetStore.setSignedIn(context, true)
        store.cacheKnowledgePage(
            KnowledgePageData(
                id = "inbox-1",
                parentId = null,
                title = "Inbox",
                description = "",
                tags = emptyList(),
                revision = 3,
                locked = false,
                pinned = false,
                trashedAt = null,
                updatedAt = 1000L,
                updatedBy = "me",
                body = "Existing note",
                ancestors = emptyList(),
                children = emptyList(),
                inbox = true,
            ),
        )

        ActivityScenario.launch<WidgetCaptureActivity>(WidgetCaptureActivity.quickNoteIntent(context)).use {
            compose.onNodeWithText("Quick note").assertIsDisplayed()
            compose.onNode(SemanticsMatcher.keyIsDefined(SemanticsProperties.EditableText))
                .performTextInput("Buy coffee beans")
            compose.onNode(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Switch))
                .performClick()
            compose.onNodeWithText("Save").performClick()

            compose.waitUntil(timeoutMillis = 5_000L) {
                store.outbox().any { it.op == OutboxOp.KnowledgeAppend }
            }
        }

        val queued = store.outbox().first { it.op == OutboxOp.KnowledgeAppend }
        val payload = OfflinePayloads.decodeKnowledge(queued.payloadJson)
        assertEquals("inbox-1", queued.targetId)
        assertEquals("- [ ] Buy coffee beans", payload.appendText)

        val updatedBody = store.knowledgeBody("inbox-1")
        assertNotNull(updatedBody)
        assertTrue(updatedBody!!.body.contains("- [ ] Buy coffee beans"))
        assertTrue(updatedBody.localDirty)
    }

    @Test
    fun toggleTaskPersistsDraftAndCoalescesKnowledgeSaveOutbox() {
        val store = appStore
        WidgetStore.setSignedIn(context, true)
        store.cacheKnowledgePage(
            KnowledgePageData(
                id = "tasks-1",
                parentId = null,
                title = "Checklist",
                description = "",
                tags = emptyList(),
                revision = 2,
                locked = false,
                pinned = true,
                trashedAt = null,
                updatedAt = 1000L,
                updatedBy = "me",
                body = "- [ ] First\n- [ ] Second",
                ancestors = emptyList(),
                children = emptyList(),
                inbox = false,
            ),
        )

        val firstToggle = toggleTaskAtLine(store.knowledgeBody("tasks-1")!!.body, 0)!!
        store.writeKnowledgeDraft("tasks-1", "Checklist", "", firstToggle, emptyList(), 2)
        val firstPayload = OfflinePayloads.knowledge(
            dev.rei.android.data.offline.KnowledgeWritePayload(title = "Checklist", body = firstToggle),
        )
        val outboxId = store.enqueue(OutboxOp.KnowledgeSave, "tasks-1", "2", firstPayload)

        val secondToggle = toggleTaskAtLine(store.knowledgeBody("tasks-1")!!.body, 1)!!
        store.writeKnowledgeDraft("tasks-1", "Checklist", "", secondToggle, emptyList(), 2)
        val secondPayload = OfflinePayloads.knowledge(
            dev.rei.android.data.offline.KnowledgeWritePayload(title = "Checklist", body = secondToggle),
        )
        val existing = store.outboxForPage("tasks-1").first { it.op == OutboxOp.KnowledgeSave }
        assertEquals(outboxId, existing.id)
        store.rewritePayload(existing.id, OutboxOp.KnowledgeSave, secondPayload, "2", "tasks-1")

        assertEquals("- [x] First\n- [x] Second", store.knowledgeBody("tasks-1")!!.body)
        assertEquals(1, store.outboxForPage("tasks-1").count { it.op == OutboxOp.KnowledgeSave })
    }

    @Test
    fun configActivitiesRenderSeededData() {
        val store = appStore
        WidgetStore.setSignedIn(context, true)
        val agent = ChatAgent(id = "a-1", name = "Planner", homeSessionId = "s-home", avatar = "bot:sprout")
        val session = Session(id = "s-home", agentId = "a-1", title = "Home", preview = "", origin = "home", status = "idle", unread = 0)
        store.cacheChatCatalog(listOf(agent), "a-1", listOf(session), replaceSessions = true)

        val space = SpaceSummary(
            id = "sp-1",
            title = "Weekly Tracker",
            description = "Active sprint metrics",
            tags = emptyList(),
            status = SpaceStatus.Active,
            pinned = true,
            pinScheduleJson = null,
            viewKind = SpaceViewKind.A2ui,
            canvasAllowCdn = false,
            canvasCdnHosts = emptyList(),
            revision = 1,
            lastViewedRevision = 1,
            hasUnreadChanges = false,
            taint = emptyList(),
            pairedAgentId = null,
            pairedSessionId = null,
            createdAt = 100L,
            updatedAt = 200L,
            trashedAt = null,
        )
        store.cacheSpaces("active", listOf(space))

        store.cacheKnowledgeTree(
            listOf(
                KnowledgeNode("inbox-1", null, "Knowledge Inbox", "", 100L, "me", locked = false, pinned = false, inbox = true, childCount = 0, trashedAt = null),
                KnowledgeNode("page-2", null, "Grocery List", "Weekend items", 200L, "me", locked = false, pinned = true, inbox = false, childCount = 0, trashedAt = null),
            ),
        )

        val dummyId = 9991
        fun configIntent(cls: Class<*>) = Intent(context, cls).putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, dummyId)

        ActivityScenario.launch<QuickAskConfigActivity>(configIntent(QuickAskConfigActivity::class.java)).use {
            compose.onNodeWithText("Quick Ask agent").assertIsDisplayed()
            compose.onNodeWithText("Default agent").assertIsDisplayed()
            compose.waitUntil(timeoutMillis = 5_000L) {
                runCatching { compose.onNodeWithText("Planner").assertIsDisplayed() }.isSuccess
            }
        }

        ActivityScenario.launch<SpaceWidgetConfigActivity>(configIntent(SpaceWidgetConfigActivity::class.java)).use {
            compose.onNodeWithText("Choose a Space").assertIsDisplayed()
            compose.waitUntil(timeoutMillis = 5_000L) {
                runCatching { compose.onNodeWithText("Weekly Tracker").assertIsDisplayed() }.isSuccess
            }
        }

        ActivityScenario.launch<AgentsChatsConfigActivity>(configIntent(AgentsChatsConfigActivity::class.java)).use {
            compose.onNodeWithText("Agents & Chats settings").assertIsDisplayed()
            compose.onNodeWithText("Show message previews").assertIsDisplayed()
            compose.onNode(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Switch)).assertIsOff()
        }

        ActivityScenario.launch<KnowledgeWidgetConfigActivity>(configIntent(KnowledgeWidgetConfigActivity::class.java)).use {
            compose.onNodeWithText("Choose a Knowledge page").assertIsDisplayed()
            compose.waitUntil(timeoutMillis = 5_000L) {
                runCatching { compose.onNodeWithText("Grocery List").assertIsDisplayed() }.isSuccess
            }
        }
    }

    @Test
    fun spaceConfigActivitySelectsCanvasSpaceAndBumpsRevision() {
        val store = appStore
        WidgetStore.setSignedIn(context, true)
        val canvasSpace = SpaceSummary(
            id = "sp-canvas-1",
            title = "Trip Budget",
            description = "Shared trip expenses",
            tags = listOf("travel"),
            status = SpaceStatus.Active,
            pinned = true,
            pinScheduleJson = null,
            viewKind = SpaceViewKind.Canvas,
            canvasAllowCdn = false,
            canvasCdnHosts = emptyList(),
            revision = 3,
            lastViewedRevision = 2,
            hasUnreadChanges = true,
            taint = emptyList(),
            pairedAgentId = null,
            pairedSessionId = null,
            createdAt = 100L,
            updatedAt = 2_000L,
            trashedAt = null,
        )
        store.cacheSpaces("active", listOf(canvasSpace))

        val appWidgetId = 9992
        val startRevision = WidgetUpdater.revision(WidgetKind.Space).value
        val intent = Intent(context, SpaceWidgetConfigActivity::class.java)
            .putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId)

        ActivityScenario.launchActivityForResult<SpaceWidgetConfigActivity>(intent).use { scenario ->
            compose.waitUntil(timeoutMillis = 5_000L) {
                runCatching { compose.onNodeWithText("Trip Budget").assertIsDisplayed() }.isSuccess
            }
            compose.onNodeWithText("Canvas").assertIsDisplayed()
            compose.onNodeWithText("Trip Budget").performClick()

            compose.waitUntil(timeoutMillis = 5_000L) {
                WidgetStore.loadSpaceConfig(context, appWidgetId)?.spaceId == canvasSpace.id &&
                    WidgetUpdater.revision(WidgetKind.Space).value > startRevision
            }
            assertEquals(Activity.RESULT_OK, scenario.result.resultCode)
            assertEquals(
                appWidgetId,
                scenario.result.resultData?.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID),
            )
        }
    }

    @Test
    fun pinnedSpaceProjectsCachedCanvasWithAndWithoutDetail() {
        val store = appStore
        val canvasSpace = SpaceSummary(
            id = "sp-canvas-proj",
            title = "Budget Canvas",
            description = "",
            tags = emptyList(),
            status = SpaceStatus.Active,
            pinned = true,
            pinScheduleJson = null,
            viewKind = SpaceViewKind.Canvas,
            canvasAllowCdn = false,
            canvasCdnHosts = emptyList(),
            revision = 2,
            lastViewedRevision = 1,
            hasUnreadChanges = true,
            taint = emptyList(),
            pairedAgentId = null,
            pairedSessionId = null,
            createdAt = 100L,
            updatedAt = 5_000L,
            trashedAt = null,
        )
        store.cacheSpaces("active", listOf(canvasSpace))

        val missingDetailProjection = projectSpaceForWidget(
            store.cachedSpaces(status = null).first { it.id == canvasSpace.id },
            store.cachedSpaceDetail(canvasSpace.id),
        )
        assertFalse(missingDetailProjection.hasDetail)
        assertEquals("Budget Canvas", missingDetailProjection.title)

        val detail = SpaceDetail(
            space = canvasSpace,
            catalogId = "rei/catalog/1",
            protocolVersion = "1.0",
            components = emptyList(),
            dataModel = buildJsonObject {
                put("travelers", 2)
                put("budgetUsd", 1800)
                put("expenses", buildJsonArray {
                    add(buildJsonObject {
                        put("label", "Rail pass")
                        put("usd", 420)
                    })
                })
            },
            canvasHtml = "<div><p>Syncing…</p></div>",
            fallback = "",
            revisions = emptyList(),
            feeds = emptyList(),
        )
        store.cacheSpaceDetail(detail)

        val hydrated = projectSpaceForWidget(
            store.cachedSpaces(status = null).first { it.id == canvasSpace.id },
            store.cachedSpaceDetail(canvasSpace.id),
        )
        assertTrue(hydrated.hasDetail)
        assertEquals(2, hydrated.metrics.size)
        assertEquals("$1,800", hydrated.metrics[1].value)
        assertEquals("Rail pass", hydrated.lines[0].text)
        assertEquals("$420", hydrated.lines[0].secondary)
    }

    @Test
    fun canvasSnapshotterRendersHtmlCssJsToNonBlankBitmap() {
        CanvasWidgetSnapshotter.clearCache(context)
        val viewport = CanvasViewportDp(widthDp = 336, heightDp = 544)
        val space = SpaceSummary(
            id = "sp-canvas-snap",
            title = "Live HTML",
            description = "",
            tags = emptyList(),
            status = SpaceStatus.Active,
            pinned = true,
            pinScheduleJson = null,
            viewKind = SpaceViewKind.Canvas,
            canvasAllowCdn = false,
            canvasCdnHosts = emptyList(),
            revision = 1,
            lastViewedRevision = 0,
            hasUnreadChanges = true,
            taint = emptyList(),
            pairedAgentId = null,
            pairedSessionId = null,
            createdAt = 100L,
            updatedAt = 200L,
            trashedAt = null,
        )
        val detail = SpaceDetail(
            space = space,
            catalogId = "rei/catalog/1",
            protocolVersion = "1.0",
            components = emptyList(),
            dataModel = buildJsonObject {
                put("metric", "98%")
                put("accent", "#d9534f")
            },
            canvasHtml = """
                <style>
                  body { margin: 0; padding: 12px; display: flex; flex-direction: column; gap: 14px; }
                  .hero { background: #1e3a5f; color: #ffffff; padding: 20px; border-radius: 12px; font-size: 24px; font-weight: bold; }
                  .bar { height: 24px; background: #2e8b57; width: 85%; border-radius: 6px; }
                  .day { background: #5c4033; color: #fff; padding: 16px; border-radius: 10px; font-size: 16px; }
                </style>
                <div class="hero" id="metric">Loading</div>
                <div class="bar"></div>
                <canvas id="c" width="280" height="80"></canvas>
                <div class="day">Day 1 · 台北車站 → 松山</div>
                <div class="day">Day 2 · 大巨蛋 18:00 演出</div>
                <div class="day">Day 3 · 陽明山賞鳥攝影</div>
                <div class="day">Day 4 · 桃園 T1 回程</div>
                <script>
                  window.rei.onData(function(d) {
                    document.getElementById("metric").textContent = "Trip " + d.metric;
                    var ctx = document.getElementById("c").getContext("2d");
                    ctx.fillStyle = d.accent;
                    ctx.fillRect(0, 10, 240, 60);
                  });
                </script>
            """.trimIndent(),
            fallback = "",
            revisions = emptyList(),
            feeds = emptyList(),
        )

        val rendered = runBlocking {
            CanvasWidgetSnapshotter.renderAndCache(context, detail, viewport, renderBothThemes = false)
        }
        assertTrue("Expected offscreen WebView render to succeed", rendered)

        val dark = isSystemDarkTheme(context)
        val fp = canvasSnapshotFingerprint(detail)
        val snapshot = CanvasWidgetSnapshotter.loadCachedSnapshot(context, space.id, dark, viewport, fp)
        assertNotNull("Expected cached snapshot to load", snapshot)
        assertTrue(snapshot!!.isExactMatch)
        assertEquals("content", snapshot.uri.scheme)
        assertEquals("${context.packageName}.widgetfiles", snapshot.uri.authority)
        assertTrue("Snapshot file must exist", snapshot.file.isFile && snapshot.file.length() > 0L)

        val bmp = BitmapFactory.decodeFile(snapshot.file.absolutePath)
        assertNotNull("Expected PNG to decode", bmp)
        assertEquals(Bitmap.Config.ARGB_8888, bmp.config)
        assertTrue("Expected crisp width >= 600, got ${bmp.width}", bmp.width >= 600)
        assertTrue("Expected tall height >= 1000, got ${bmp.height}", bmp.height >= 1000)

        val topHalf = Bitmap.createBitmap(bmp, 0, 0, bmp.width, bmp.height / 2)
        val bottomHalf = Bitmap.createBitmap(bmp, 0, bmp.height / 2, bmp.width, bmp.height / 2)
        val topColors = distinctSampleColors(topHalf)
        val bottomColors = distinctSampleColors(bottomHalf)
        assertTrue("Expected rendered colors in top hero, found $topColors", topColors.size >= 3)
        assertTrue("Expected rendered colors in lower itinerary, found $bottomColors", bottomColors.size >= 2)
        topHalf.recycle()
        bottomHalf.recycle()
        bmp.recycle()

        CanvasWidgetSnapshotter.clearCache(context)
    }

    private fun distinctSampleColors(bitmap: Bitmap): Set<Int> {
        val out = HashSet<Int>()
        val stepX = (bitmap.width / 20).coerceAtLeast(1)
        val stepY = (bitmap.height / 20).coerceAtLeast(1)
        for (y in 0 until bitmap.height step stepY) {
            for (x in 0 until bitmap.width step stepX) {
                val c = bitmap.getPixel(x, y)
                // Quantize slightly so anti-aliasing doesn't inflate color counts.
                val q = ((Color.red(c) / 16) shl 8) or ((Color.green(c) / 16) shl 4) or (Color.blue(c) / 16)
                out += q
            }
        }
        return out
    }

    private fun hasOpaquePixel(bitmap: Bitmap): Boolean {
        val pixels = IntArray(bitmap.width * bitmap.height)
        bitmap.getPixels(pixels, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
        return pixels.any { Color.alpha(it) > 200 }
    }
}
