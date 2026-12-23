package dev.rei.android.shell

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Text
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.unit.dp
import dev.rei.android.feature.chat.HomeChatTopBar
import dev.rei.android.feature.offline.OfflineBanner
import dev.rei.android.ui.theme.ReiTheme
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

/** Verifies shell offline banners stay in-flow below top bars and never overlap screen content. */
class TopBarOfflineBannerUiTest {
    @get:Rule
    val compose = createComposeRule()

    private fun shellController() = ShellController(
        current = Destination.Library,
        drawerMode = DrawerMode.Modal,
        onOpenDrawer = {},
        onNavigate = {},
        onBack = {},
        offline = true,
    )

    @Test
    fun reiTopBarPlacesOfflineBannerInFlowAboveContent() {
        compose.setContent {
            ReiTheme {
                CompositionLocalProvider(
                    LocalShell provides shellController(),
                    LocalShellBanners provides {
                        OfflineBanner(
                            offline = true,
                            reconnecting = false,
                            onReconnect = {},
                            modifier = Modifier.testTag("offline_banner"),
                        )
                    },
                ) {
                    Column(Modifier.fillMaxSize()) {
                        ReiTopBar(title = "Library")
                        Text("First item", Modifier.testTag("body"))
                    }
                }
            }
        }
        val titleBounds = compose.onNodeWithText("Library").assertIsDisplayed().getUnclippedBoundsInRoot()
        val bannerBounds = compose.onNodeWithTag("offline_banner").assertIsDisplayed().getUnclippedBoundsInRoot()
        val bodyBounds = compose.onNodeWithTag("body").assertIsDisplayed().getUnclippedBoundsInRoot()
        assertTrue(
            "Expected banner top (${bannerBounds.top}) >= title bottom (${titleBounds.bottom})",
            bannerBounds.top >= titleBounds.bottom - 1.dp,
        )
        assertTrue(
            "Expected body top (${bodyBounds.top}) >= banner bottom (${bannerBounds.bottom})",
            bodyBounds.top >= bannerBounds.bottom - 1.dp,
        )
    }

    @Test
    fun homeChatTopBarPlacesOfflineBannerInFlowAboveContent() {
        compose.setContent {
            ReiTheme {
                CompositionLocalProvider(
                    LocalShell provides shellController(),
                    LocalShellBanners provides {
                        OfflineBanner(
                            offline = true,
                            reconnecting = false,
                            onReconnect = {},
                            modifier = Modifier.testTag("offline_banner"),
                        )
                    },
                ) {
                    Column(Modifier.fillMaxSize()) {
                        HomeChatTopBar(
                            name = "Rei",
                            avatar = null,
                            working = false,
                            scrolled = false,
                            onBack = null,
                            onOpenSettings = null,
                            actions = {},
                        )
                        Text("Chat message", Modifier.testTag("body"))
                    }
                }
            }
        }
        val titleBounds = compose.onNodeWithText("Rei").assertIsDisplayed().getUnclippedBoundsInRoot()
        val bannerBounds = compose.onNodeWithTag("offline_banner").assertIsDisplayed().getUnclippedBoundsInRoot()
        val bodyBounds = compose.onNodeWithTag("body").assertIsDisplayed().getUnclippedBoundsInRoot()
        assertTrue(
            "Expected banner top (${bannerBounds.top}) >= title bottom (${titleBounds.bottom})",
            bannerBounds.top >= titleBounds.bottom - 1.dp,
        )
        assertTrue(
            "Expected body top (${bodyBounds.top}) >= banner bottom (${bannerBounds.bottom})",
            bodyBounds.top >= bannerBounds.bottom - 1.dp,
        )
    }

    @Test
    fun suppressedDetailPaneHidesOfflineBanner() {
        compose.setContent {
            ReiTheme {
                CompositionLocalProvider(
                    LocalShell provides shellController(),
                    LocalShellBanners provides {
                        OfflineBanner(
                            offline = true,
                            reconnecting = false,
                            onReconnect = {},
                            modifier = Modifier.testTag("offline_banner"),
                        )
                    },
                    LocalSuppressShellBanners provides true,
                ) {
                    Column(Modifier.fillMaxSize()) {
                        ReiTopBar(title = "Detail")
                        Text("Detail content", Modifier.testTag("body"))
                    }
                }
            }
        }
        compose.onNodeWithTag("offline_banner").assertDoesNotExist()
        compose.onNodeWithTag("body").assertIsDisplayed()
    }
}
