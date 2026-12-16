package dev.rei.android.shell

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import dev.rei.android.data.SpaceStatus
import dev.rei.android.data.SpaceSummary
import dev.rei.android.data.SpaceViewKind
import dev.rei.android.ui.theme.ReiTheme
import org.junit.Rule
import org.junit.Test

/** The drawer highlights the pinned Space currently open in the detail pane. */
class DrawerPinnedSpaceUiTest {
    @get:Rule
    val compose = createComposeRule()

    private val actions = DrawerActions(
        onSearch = {},
        onNewChat = {},
        onNavigate = {},
        onSelectAgent = {},
        onNewAgent = {},
        onOpenChat = {},
        onChatActions = {},
        onShowTriggers = {},
        onLoadMore = {},
    )

    private fun pinnedSpace() = SpaceSummary(
        id = "spc_1",
        title = "Kyoto trip plan",
        description = "",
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
        createdAt = 1L,
        updatedAt = 2L,
        trashedAt = null,
    )

    private fun show(openSpaceId: String?) {
        compose.setContent {
            ReiTheme {
                ReiDrawerContent(
                    state = DrawerUiState(
                        pinnedSpaces = listOf(pinnedSpace()),
                        openSpaceId = openSpaceId,
                        loaded = true,
                    ),
                    current = Destination.Spaces,
                    actions = actions,
                )
            }
        }
    }

    @Test
    fun openPinnedSpaceIsSelectedInTheDrawer() {
        show(openSpaceId = "spc_1")
        compose.onNodeWithText("Kyoto trip plan").assertIsDisplayed().assertIsSelected()
    }

    @Test
    fun otherPinnedSpacesAreNotSelected() {
        show(openSpaceId = "spc_other")
        compose.onNodeWithText("Kyoto trip plan").assertIsNotSelected()
    }
}
