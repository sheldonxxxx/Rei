package dev.rei.android.ui.components

import android.content.Context
import android.util.Log
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import dev.rei.android.R
import dev.rei.android.feature.chat.LocalVoiceEngine
import dev.rei.android.feature.chat.VoiceStatus
import dev.rei.android.feature.chat.VoiceUiState
import dev.rei.android.ui.components.chat.Composer
import dev.rei.android.ui.components.chat.ComposerState
import dev.rei.android.ui.theme.ReiTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Rule
import org.junit.Test

class ComposerVoiceTest {
    @get:Rule
    val compose = createComposeRule()

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private fun str(id: Int) = context.getString(id)

    @Test
    fun micButtonStartsDictation() {
        var started = 0
        compose.setContent {
            ReiTheme {
                Composer(
                    state = ComposerState(agentName = "Rei", voiceAvailable = true),
                    onDraftChange = {},
                    onSend = {},
                    onStop = {},
                    onAttach = {},
                    onRemoveAttachment = {},
                    onModel = {},
                    onVoiceStart = { started++ },
                )
            }
        }
        compose.onNodeWithContentDescription(str(R.string.composer_dictate)).assertIsDisplayed().performClick()
        assertEquals(1, started)
    }

    @Test
    fun activeListeningShowsPreviewElapsedStopAndCancel() {
        var stopped = 0
        var cancelled = 0
        compose.setContent {
            ReiTheme {
                Composer(
                    state = ComposerState(
                        agentName = "Rei",
                        voiceAvailable = true,
                        voice = VoiceUiState(
                            status = VoiceStatus.Listening,
                            streaming = true,
                            interimText = "Checking my notes",
                            level = 0.7f,
                            elapsedMs = 12_400,
                        ),
                    ),
                    onDraftChange = {},
                    onSend = {},
                    onStop = {},
                    onAttach = {},
                    onRemoveAttachment = {},
                    onModel = {},
                    onVoiceStart = {},
                    onVoiceStop = { stopped++ },
                    onVoiceCancel = { cancelled++ },
                )
            }
        }
        compose.onNodeWithText(str(R.string.composer_voice_listening)).assertIsDisplayed()
        compose.onNodeWithText("0:12").assertIsDisplayed()
        compose.onNodeWithText("Checking my notes").assertIsDisplayed()
        compose.onNodeWithText(str(R.string.composer_voice_cancel)).performClick()
        compose.onNodeWithContentDescription(str(R.string.composer_stop_dictating)).performClick()
        assertEquals(1, cancelled)
        assertEquals(1, stopped)
    }

    @Test
    fun errorWithKeepablePreviewOffersKeepAction() {
        var kept = 0
        compose.setContent {
            ReiTheme {
                Composer(
                    state = ComposerState(
                        agentName = "Rei",
                        voiceAvailable = true,
                        voice = VoiceUiState(
                            error = "Connection lost.",
                            keepablePreview = "Partial transcript",
                        ),
                    ),
                    onDraftChange = {},
                    onSend = {},
                    onStop = {},
                    onAttach = {},
                    onRemoveAttachment = {},
                    onModel = {},
                    onVoiceStart = {},
                    onVoiceKeepPreview = { kept++ },
                )
            }
        }
        compose.onNodeWithText("Connection lost.").assertIsDisplayed()
        compose.onNodeWithText(str(R.string.composer_voice_keep_preview)).performClick()
        assertEquals(1, kept)
    }

    @Test
    fun probesLocalVoiceAvailabilityOnEmulator() {
        val availability = LocalVoiceEngine.availability(context)
        Log.i("ComposerVoiceTest", "LocalVoiceEngine.availability=$availability sdk=${android.os.Build.VERSION.SDK_INT}")
        assertNotNull(availability)
    }
}
