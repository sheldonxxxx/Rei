package dev.rei.android.feature.spaces

import android.content.Context
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import dev.rei.android.R
import dev.rei.android.data.ChatAgent
import dev.rei.android.data.SpaceActor
import dev.rei.android.data.SpaceActorKind
import dev.rei.android.data.SpaceDetail
import dev.rei.android.data.SpaceRevision
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.shell.Destination
import dev.rei.android.shell.DrawerMode
import dev.rei.android.shell.LocalShell
import dev.rei.android.shell.ShellController
import dev.rei.android.ui.theme.ReiTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

/** Spaces index, New Space sheet, and detail header/catch-up, found by what TalkBack reads. */
class SpacesUiTest {
    @get:Rule
    val compose = createComposeRule()

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private fun str(id: Int, vararg args: Any) = context.getString(id, *args)

    private fun space(
        id: String,
        title: String,
        viewKind: SpaceViewKind = SpaceViewKind.A2ui,
        pinned: Boolean = false,
        pinScheduleJson: String? = null,
        unread: Boolean = false,
        taint: List<String> = emptyList(),
        tags: List<String> = emptyList(),
        status: SpaceStatus = SpaceStatus.Active,
        revision: Int = 3,
        lastViewed: Int = 1,
        trashedAt: Long? = null,
    ) = SpaceSummary(
        id = id,
        title = title,
        description = "A persistent plan for the trip",
        tags = tags,
        status = status,
        pinned = pinned,
        pinScheduleJson = pinScheduleJson,
        viewKind = viewKind,
        canvasAllowCdn = viewKind == SpaceViewKind.Canvas,
        canvasCdnHosts = listOf("https://cdn.jsdelivr.net"),
        revision = revision,
        lastViewedRevision = lastViewed,
        hasUnreadChanges = unread,
        taint = taint,
        pairedAgentId = "a1",
        pairedSessionId = null,
        createdAt = 1_700_000_000_000L,
        updatedAt = 1_700_000_100_000L,
        trashedAt = trashedAt,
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

    private fun detail(revisions: List<SpaceRevision> = emptyList()) = SpaceDetail(
        space = space(
            id = "spc_1",
            title = "Kyoto trip plan",
            viewKind = SpaceViewKind.Canvas,
            pinned = true,
            pinScheduleJson = """{"days":[1,2,3]}""",
            unread = revisions.isNotEmpty(),
            taint = listOf("web"),
            tags = listOf("Travel"),
        ),
        catalogId = "rei/catalog/1",
        protocolVersion = "1.0",
        components = emptyList(),
        dataModel = kotlinx.serialization.json.JsonObject(emptyMap()),
        canvasHtml = "<div>hello</div>",
        fallback = "Text version",
        revisions = revisions,
        feeds = emptyList(),
    )

    @Test
    fun indexShowsShelvesBadgesAndOpensOrCreatesASpace() {
        var opened: String? = null
        var createClicks = 0
        val active = space(
            id = "spc_1",
            title = "Kyoto trip plan",
            viewKind = SpaceViewKind.Canvas,
            pinned = true,
            pinScheduleJson = """{"days":[1]}""",
            unread = true,
            taint = listOf("web"),
            tags = listOf("Travel", "Food"),
        )
        val archived = space("spc_2", "Old budget", status = SpaceStatus.Archived)
        compose.setContent {
            Shell {
                SpacesContent(
                    state = SpacesUiState(
                        shelf = SpaceShelf.Active,
                        spaces = listOf(active, archived),
                        tags = listOf("Travel", "Food"),
                        loaded = true,
                        trashedCount = 2,
                    ),
                    onShelf = {}, onQuery = {}, onSelectTag = {}, onClearFilters = {},
                    onOpenSpace = { opened = it },
                    onRefresh = {}, onRetry = {}, onDismissActionError = {},
                    onRestore = {}, onPurge = {}, onNewSpace = { createClicks++ },
                )
            }
        }
        compose.onNodeWithText("New Space").assertIsDisplayed().performClick()
        assertEquals(1, createClicks)
        compose.onNodeWithText("Kyoto trip plan").performClick()
        assertEquals("spc_1", opened)
        compose.onNodeWithText("Scheduled").assertExists()
        compose.onNodeWithText("Outside content").assertExists()
        compose.onNodeWithText(str(R.string.spaces_index_tag_label, "Travel")).assertExists()
        assertEquals(true, compose.onAllNodesWithText("Canvas").fetchSemanticsNodes().isNotEmpty())
        compose.onNodeWithText(str(R.string.spaces_index_shelf_trash_count, 2)).assertIsDisplayed()
    }

    @Test
    fun trashRestoresOrConfirmsPermanentDeletionByName() {
        var restored: String? = null
        var purged: String? = null
        val trashed = space("spc_t", "Old notes", trashedAt = 1_700_000_000_000L)
        compose.setContent {
            Shell {
                SpacesContent(
                    state = SpacesUiState(
                        shelf = SpaceShelf.Trash,
                        trash = listOf(trashed),
                        trashedCount = 1,
                        loaded = true,
                    ),
                    onShelf = {}, onQuery = {}, onSelectTag = {}, onClearFilters = {},
                    onOpenSpace = {}, onRefresh = {}, onRetry = {}, onDismissActionError = {},
                    onRestore = { restored = it }, onPurge = { purged = it }, onNewSpace = {},
                )
            }
        }
        compose.onNodeWithText("Restore").performClick()
        assertEquals("spc_t", restored)
        compose.onNodeWithText("Delete permanently").performClick()
        compose.onNodeWithText(str(R.string.spaces_index_purge_title, "Old notes")).assertIsDisplayed()
        compose.onNodeWithText(str(R.string.spaces_index_purge_body)).assertIsDisplayed()
        compose.onNode(hasText("Delete permanently") and hasAnyAncestor(isDialog())).performClick()
        assertEquals("spc_t", purged)
    }

    @Test
    fun newSpaceSheetChoosesAStarterAndSubmitsOnce() {
        var starter: SpaceStarter? = null
        var submits = 0
        val agents = listOf(ChatAgent("a1", "Rei", "home-1"), ChatAgent("a2", "Researcher", "home-2"))
        compose.setContent {
            ReiTheme {
                NewSpaceSheet(
                    state = NewSpaceUiState(
                        visible = true,
                        title = "Kyoto",
                        agents = agents,
                        pairedAgentId = "a1",
                    ),
                    onDismiss = {},
                    onTitle = {}, onDescription = {}, onTags = {}, onSelectAgent = {},
                    onSelectStarter = { starter = it },
                    onRetryBlueprints = {},
                    onCreate = { submits++ },
                )
            }
        }
        compose.onNodeWithText("Blank Canvas").performClick()
        assertEquals(SpaceStarter.BlankCanvas, starter)
        compose.onNodeWithText("Create Space").performClick()
        assertEquals(1, submits)
    }

    @Test
    fun detailHeaderAndCatchUpBannerExposeMetadataAndActions() {
        var chats = 0
        var history = 0
        var caught = 0
        val unread = listOf(revision(3, "Added a board card"), revision(2, "Ticked a checklist item"))
        val loaded = detail(unread)
        compose.setContent {
            ReiTheme {
                Column {
                    SpaceDetailMetaRow(
                        detail = loaded,
                        outside = true,
                        archived = false,
                        pairedAgentName = "Rei",
                        chatOpening = false,
                        onChat = { chats++ },
                    )
                    SpaceCatchUpBanner(
                        space = loaded.space,
                        unread = unread,
                        busy = false,
                        onHistory = { history++ },
                        onMarkCaughtUp = { caught++ },
                    )
                }
            }
        }
        compose.onNodeWithText("Ask Rei").assertIsDisplayed().performClick()
        assertEquals(1, chats)
        compose.onNodeWithText("r3").assertDoesNotExist()
        compose.onNodeWithText("Canvas").assertIsDisplayed()
        compose.onNodeWithText("CDN").assertIsDisplayed()
        compose.onNodeWithText("Scheduled").assertIsDisplayed()
        compose.onNodeWithText("Outside content").assertIsDisplayed()
        compose.onNodeWithText(str(R.string.space_detail_updated_while_away, 1, 3)).assertIsDisplayed()
        compose.onNodeWithText("r3: Added a board card", substring = true).assertIsDisplayed()
        compose.onNodeWithText("View history").performClick()
        compose.onNodeWithText("Mark caught up").performClick()
        assertEquals(1, history)
        assertEquals(1, caught)
    }

    @androidx.compose.runtime.Composable
    private fun Shell(content: @androidx.compose.runtime.Composable () -> Unit) {
        ReiTheme {
            CompositionLocalProvider(
                LocalShell provides ShellController(Destination.Spaces, DrawerMode.Modal, {}, {}, {}),
                content = content,
            )
        }
    }
}
