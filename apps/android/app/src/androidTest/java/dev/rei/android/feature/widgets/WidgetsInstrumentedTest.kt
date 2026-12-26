package dev.rei.android.feature.widgets

import android.appwidget.AppWidgetManager
import android.content.Intent
import android.graphics.Bitmap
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
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.data.offline.OfflineCleanup
import dev.rei.android.data.offline.OfflinePayloads
import dev.rei.android.data.offline.OutboxOp
import dev.rei.android.data.offline.ShareHandoffStore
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

    private fun hasOpaquePixel(bitmap: Bitmap): Boolean {
        val pixels = IntArray(bitmap.width * bitmap.height)
        bitmap.getPixels(pixels, 0, bitmap.width, 0, 0, bitmap.width, bitmap.height)
        return pixels.any { Color.alpha(it) > 200 }
    }
}
