package dev.rei.android.feature

import android.content.Context
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import dev.rei.android.R
import dev.rei.android.feature.viewer.MediaPlaybackState
import dev.rei.android.feature.viewer.VideoPlaybackLayout
import dev.rei.android.ui.theme.ReiTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

/** The video player's stage, controls and failure state, driven without a real player. */
class VideoPreviewUiTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val context: Context get() = ApplicationProvider.getApplicationContext()

    private fun str(id: Int) = context.getString(id)

    private fun layout(
        state: MediaPlaybackState,
        onTogglePlay: () -> Unit = {},
        onDownload: () -> Unit = {},
    ) {
        compose.setContent {
            ReiTheme {
                VideoPlaybackLayout(
                    state = state,
                    onTogglePlay = onTogglePlay,
                    onSeek = {},
                    onDownload = onDownload,
                ) {
                    Box(Modifier.fillMaxSize().testTag("surface"))
                }
            }
        }
    }

    @Test
    fun aPausedVideoShowsItsSurfaceTimesAndPlay() {
        var toggles = 0
        layout(MediaPlaybackState(positionMs = 5_000L, durationMs = 65_000L), onTogglePlay = { toggles++ })
        compose.onNodeWithTag("surface", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("0:05").assertIsDisplayed()
        compose.onNodeWithText("1:05").assertIsDisplayed()
        compose.onNodeWithContentDescription(str(R.string.viewer_audio_position)).assertIsDisplayed()
        compose.onNodeWithContentDescription(str(R.string.viewer_video_play)).assertIsDisplayed().performClick()
        assertEquals(1, toggles)
    }

    @Test
    fun tappingTheVideoTogglesPlayback() {
        var toggles = 0
        layout(MediaPlaybackState(playing = true, durationMs = 10_000L), onTogglePlay = { toggles++ })
        compose.onNodeWithContentDescription(str(R.string.viewer_video_pause)).assertIsDisplayed()
        compose.onNodeWithTag("surface", useUnmergedTree = true).performClick()
        assertEquals(1, toggles)
    }

    @Test
    fun anUnplayableVideoExplainsTheProblemAndOffersDownload() {
        var downloads = 0
        layout(MediaPlaybackState(failed = true), onDownload = { downloads++ })
        compose.onNodeWithText(str(R.string.viewer_video_err_play)).assertIsDisplayed()
        compose.onNodeWithTag("surface", useUnmergedTree = true).assertDoesNotExist()
        compose.onNodeWithContentDescription(str(R.string.viewer_video_play)).assertDoesNotExist()
        compose.onNodeWithText(str(R.string.viewer_download)).assertIsDisplayed().performClick()
        assertEquals(1, downloads)
    }
}
