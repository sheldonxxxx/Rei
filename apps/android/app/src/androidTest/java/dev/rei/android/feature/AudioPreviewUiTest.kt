package dev.rei.android.feature

import android.content.Context
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import androidx.test.core.app.ApplicationProvider
import dev.rei.android.R
import dev.rei.android.feature.viewer.AudioPreview
import dev.rei.android.feature.viewer.AudioPlaybackCard
import dev.rei.android.feature.viewer.MediaPlaybackState
import dev.rei.android.ui.theme.ReiTheme
import java.io.ByteArrayOutputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

/** Audio preview controls and states, including real ExoPlayer decoding, seeking, end-of-playback and rotation. */
class AudioPreviewUiTest {
    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    private val context: Context get() = ApplicationProvider.getApplicationContext()

    private fun str(id: Int, vararg args: Any) = context.getString(id, *args)

    private fun card(
        state: MediaPlaybackState,
        onTogglePlay: () -> Unit = {},
        onSeek: (Long) -> Unit = {},
        onDownload: () -> Unit = {},
    ) {
        compose.setContent {
            ReiTheme {
                AudioPlaybackCard(
                    state = state,
                    name = "voice.mp3",
                    sizeBytes = 2048L,
                    onTogglePlay = onTogglePlay,
                    onSeek = onSeek,
                    onDownload = onDownload,
                )
            }
        }
    }

    private fun preview(bytes: ByteArray, onDownload: () -> Unit = {}) {
        compose.setContent {
            ReiTheme {
                AudioPreview(bytes, "tone.wav", onDownload)
            }
        }
    }

    private fun waitForDescription(id: Int, timeoutMillis: Long = 10_000) {
        compose.waitUntil(timeoutMillis) {
            compose.onAllNodesWithContentDescription(str(id)).fetchSemanticsNodes().isNotEmpty()
        }
    }

    @Test
    fun anIdleAudioCardShowsItsFileTimesAndPlay() {
        var plays = 0
        card(MediaPlaybackState(durationMs = 3_000L), onTogglePlay = { plays++ })
        compose.onNodeWithText("voice.mp3").assertIsDisplayed()
        compose.onNodeWithText(str(R.string.viewer_audio_meta, str(R.string.library_type_audio), "2.0 KiB")).assertIsDisplayed()
        compose.onNodeWithText("0:00").assertIsDisplayed()
        compose.onNodeWithText("0:03").assertIsDisplayed()
        compose.onNodeWithContentDescription(str(R.string.viewer_audio_position)).assertIsDisplayed()
        compose.onNodeWithContentDescription(str(R.string.viewer_audio_play)).assertIsDisplayed().performClick()
        assertEquals(1, plays)
    }

    @Test
    fun aPlayingAudioCardOffersPauseAndItsCurrentTime() {
        var pauses = 0
        card(MediaPlaybackState(playing = true, positionMs = 1_500L, durationMs = 3_000L), onTogglePlay = { pauses++ })
        compose.onNodeWithText("0:01").assertIsDisplayed()
        compose.onNodeWithContentDescription(str(R.string.viewer_audio_pause)).assertIsDisplayed().performClick()
        assertEquals(1, pauses)
    }

    @Test
    fun aFailedAudioCardExplainsTheProblemAndOffersDownload() {
        var downloads = 0
        card(MediaPlaybackState(failed = true), onDownload = { downloads++ })
        compose.onNodeWithText(str(R.string.viewer_audio_err_play)).assertIsDisplayed()
        compose.onNodeWithContentDescription(str(R.string.viewer_audio_play)).assertDoesNotExist()
        compose.onNodeWithText(str(R.string.viewer_download)).assertIsDisplayed().performClick()
        assertEquals(1, downloads)
    }

    @Test
    fun theSliderSeeksToTheChosenTimeWhenTheGestureFinishes() {
        val seeks = mutableListOf<Long>()
        card(MediaPlaybackState(durationMs = 10_000L), onSeek = { seeks += it })
        compose.onNodeWithContentDescription(str(R.string.viewer_audio_position))
            .performSemanticsAction(SemanticsActions.SetProgress) { it(0.4f) }
        compose.waitForIdle()
        assertEquals(listOf(4_000L), seeks)
    }

    @Test
    fun draggingTheSliderMovesTheThumbBeforeTheSeekIsCommitted() {
        val seeks = mutableListOf<Long>()
        card(MediaPlaybackState(durationMs = 10_000L), onSeek = { seeks += it })
        val slider = compose.onNodeWithContentDescription(str(R.string.viewer_audio_position)).assertIsDisplayed()
        slider.performTouchInput {
            down(center)
            moveTo(Offset(x = width * 0.8f, y = centerY))
        }
        compose.waitForIdle()
        val progress = slider.fetchSemanticsNode().config[SemanticsProperties.ProgressBarRangeInfo].current
        assertTrue("the thumb should follow the drag, progress=$progress", progress in 0.7f..0.9f)
        assertTrue("seeking waits for finger release", seeks.isEmpty())
        slider.performTouchInput { up() }
        compose.waitForIdle()
        assertEquals(1, seeks.size)
        assertTrue("seek target follows the drag, target=${seeks.single()}", seeks.single() in 7_500L..8_500L)
    }

    @Test
    fun corruptAudioShowsDownloadInsteadOfPlaybackControls() {
        var downloads = 0
        preview(byteArrayOf(1, 2, 3, 4, 5), onDownload = { downloads++ })
        compose.waitUntil(10_000) {
            compose.onAllNodesWithText(str(R.string.viewer_audio_err_play)).fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithContentDescription(str(R.string.viewer_audio_play)).assertDoesNotExist()
        compose.onNodeWithText(str(R.string.viewer_download)).assertIsDisplayed().performClick()
        assertEquals(1, downloads)
    }

    @Test
    fun aPlayableWavPreviewDeclaresItsDurationStartsAndPauses() {
        preview(silentWav(durationMs = 2_000))
        compose.waitUntil(10_000) {
            compose.onAllNodesWithText("0:02").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithContentDescription(str(R.string.viewer_audio_play)).assertIsDisplayed().performClick()
        waitForDescription(R.string.viewer_audio_pause)
        compose.onNodeWithContentDescription(str(R.string.viewer_audio_pause)).assertIsDisplayed().performClick()
        waitForDescription(R.string.viewer_audio_play)
        compose.onNodeWithText(str(R.string.viewer_audio_err_play)).assertDoesNotExist()
    }

    @Test
    fun seekingAfterPlaybackEndsStaysPausedUntilPlayIsPressed() {
        preview(silentWav(durationMs = 1_200))
        compose.waitUntil(10_000) {
            compose.onAllNodesWithText("0:01").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithContentDescription(str(R.string.viewer_audio_play)).performClick()
        waitForDescription(R.string.viewer_audio_pause)
        waitForDescription(R.string.viewer_audio_play)
        compose.onNodeWithContentDescription(str(R.string.viewer_audio_position))
            .performSemanticsAction(SemanticsActions.SetProgress) { it(0.2f) }
        compose.waitForIdle()
        compose.onNodeWithContentDescription(str(R.string.viewer_audio_play)).assertIsDisplayed()
        compose.onNodeWithContentDescription(str(R.string.viewer_audio_pause)).assertDoesNotExist()
        Thread.sleep(400)
        compose.waitForIdle()
        compose.onNodeWithContentDescription(str(R.string.viewer_audio_play)).assertIsDisplayed()
        compose.onNodeWithContentDescription(str(R.string.viewer_audio_play)).performClick()
        waitForDescription(R.string.viewer_audio_pause)
        compose.onNodeWithText(str(R.string.viewer_audio_err_play)).assertDoesNotExist()
    }

    @Test
    fun rotationKeepsPlaybackRunningInTheRetainedPlayer() {
        val wav = silentWav(durationMs = 10_000)
        preview(wav)
        compose.waitUntil(10_000) {
            compose.onAllNodesWithText("0:10").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithContentDescription(str(R.string.viewer_audio_play)).performClick()
        waitForDescription(R.string.viewer_audio_pause)
        compose.activityRule.scenario.recreate()
        compose.activityRule.scenario.onActivity { activity ->
            activity.setContent {
                ReiTheme {
                    AudioPreview(wav, "tone.wav", onDownload = {})
                }
            }
        }
        compose.waitForIdle()
        compose.waitUntil(10_000) {
            compose.onAllNodesWithText("0:10").fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithContentDescription(str(R.string.viewer_audio_pause)).assertIsDisplayed()
        compose.onNodeWithContentDescription(str(R.string.viewer_audio_pause)).performClick()
        waitForDescription(R.string.viewer_audio_play)
        compose.onNodeWithText(str(R.string.viewer_audio_err_play)).assertDoesNotExist()
        assertFalse(compose.onAllNodesWithContentDescription(str(R.string.viewer_audio_pause)).fetchSemanticsNodes().isNotEmpty())
    }

    /** A valid mono 16-bit PCM WAV of silence, so decoding works without emitting host sound. */
    private fun silentWav(durationMs: Int, sampleRate: Int = 16_000): ByteArray {
        val samples = sampleRate * durationMs / 1000
        val dataSize = samples * 2
        val out = ByteArrayOutputStream(44 + dataSize)
        fun ascii(text: String) = out.write(text.toByteArray(Charsets.US_ASCII))
        fun le16(value: Int) {
            out.write(value and 0xFF)
            out.write((value shr 8) and 0xFF)
        }
        fun le32(value: Int) {
            le16(value and 0xFFFF)
            le16((value ushr 16) and 0xFFFF)
        }
        ascii("RIFF")
        le32(36 + dataSize)
        ascii("WAVE")
        ascii("fmt ")
        le32(16)
        le16(1)
        le16(1)
        le32(sampleRate)
        le32(sampleRate * 2)
        le16(2)
        le16(16)
        ascii("data")
        le32(dataSize)
        out.write(ByteArray(dataSize))
        return out.toByteArray()
    }
}
