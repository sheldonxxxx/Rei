package dev.rei.android.ui.components

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.longClick
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.input.key.Key
import androidx.test.core.app.ApplicationProvider
import dev.rei.android.R
import dev.rei.android.data.AttachmentRef
import dev.rei.android.data.BusySendMode
import dev.rei.android.data.MessageMention
import dev.rei.android.data.SkillOption
import dev.rei.android.feature.chat.ContextChoice
import dev.rei.android.feature.chat.ContextKind
import dev.rei.android.ui.components.chat.Composer
import dev.rei.android.ui.components.chat.ComposerState
import dev.rei.android.ui.theme.ReiTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

/** The composer, found the way TalkBack finds it: by content description. */
class ComposerTest {
    @get:Rule
    val compose = createComposeRule()

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private fun str(id: Int, vararg args: Any) = context.getString(id, *args)

    private var sent = 0
    private var stopped = 0
    private var attached = 0
    private var model = 0
    private var usage = 0
    private var removed: AttachmentRef? = null

    private fun show(
        initial: ComposerState = ComposerState(agentName = "Rei"),
        hostState: (ComposerState) -> ComposerState = { it },
        onBusySend: ((BusySendMode) -> Unit)? = null,
        references: List<ContextChoice> = emptyList(),
        onContextSelect: ((ContextChoice, String, Int, Int) -> Unit)? = null,
        selectedSkills: List<SkillOption> = emptyList(),
    ) {
        compose.setContent {
            ReiTheme {
                var state by androidx.compose.runtime.remember { mutableStateOf(initial) }
                Composer(
                    state = hostState(state),
                    onDraftChange = { state = state.copy(draft = it) },
                    onSend = { sent++ },
                    onStop = { stopped++ },
                    onAttach = { attached++ },
                    onRemoveAttachment = { removed = it },
                    onModel = { model++ },
                    onContextUsage = { usage++ },
                    onBusySend = onBusySend,
                    references = references,
                    onContextSelect = onContextSelect,
                    selectedSkills = selectedSkills,
                )
            }
        }
    }

    @Test
    fun sendWaitsForSomethingToSend() {
        show()
        compose.onNodeWithContentDescription(str(R.string.composer_send)).assertIsNotEnabled()
        compose.onNodeWithContentDescription(str(R.string.composer_placeholder_generic)).performTextInput("Hello")
        compose.onNodeWithContentDescription(str(R.string.composer_send)).assertIsEnabled().performClick()
        assertEquals(1, sent)
    }

    @Test
    fun aRunningReplyOffersStopInPlaceOfSend() {
        show(ComposerState(agentName = "Rei", running = true))
        compose.onNodeWithContentDescription(str(R.string.composer_stop)).assertIsEnabled().performClick()
        assertEquals(1, stopped)
        assertEquals(0, sent)
    }

    @Test
    fun aDraftDuringAReplyBringsSendBackBesideStopWithTheOtherWayOnALongPress() {
        val modes = mutableListOf<BusySendMode>()
        show(ComposerState(draft = "Keep this draft", running = true, busySendMode = BusySendMode.Queue), onBusySend = { modes += it })
        val send = compose.onNodeWithContentDescription(str(R.string.composer_queue_reply))
        send.performClick()
        send.performTouchInput { longClick() }
        compose.onNodeWithText(str(R.string.composer_steer_reply)).performClick()
        compose.onNodeWithContentDescription(str(R.string.composer_stop)).performClick()
        compose.onNodeWithText("Keep this draft").assertExists()
        compose.onNodeWithText(str(R.string.composer_hint_queue)).assertExists()
        assertEquals(listOf(BusySendMode.Queue, BusySendMode.Steer), modes)
        assertEquals(1, stopped)
    }

    @Test
    fun talkBackCanSendTheOtherWayWithoutALongPress() {
        val modes = mutableListOf<BusySendMode>()
        show(ComposerState(draft = "Also check the fares", running = true, busySendMode = BusySendMode.Steer), onBusySend = { modes += it })
        val actions = compose.onNodeWithContentDescription(str(R.string.composer_steer_reply))
            .fetchSemanticsNode().config[SemanticsActions.CustomActions]
        compose.runOnIdle { actions.single { it.label == str(R.string.composer_queue_reply) }.action() }
        assertEquals(listOf(BusySendMode.Queue), modes)
    }

    @Test
    fun stopSaysItAlsoCancelsWaitingMessages() {
        show(ComposerState(running = true, queued = true), onBusySend = {})
        compose.onNodeWithText(str(R.string.composer_hint_stop)).assertExists()
        compose.onNodeWithContentDescription(str(R.string.composer_steer_reply)).assertDoesNotExist()
    }

    @Test
    fun tabCompletesTheReferenceAtTheCaret() {
        val packing = ContextChoice(ContextKind.Knowledge, "page", "Packing list")
        var selected: Pair<ContextChoice, IntRange>? = null
        show(references = listOf(packing), onContextSelect = { choice, _, start, end -> selected = choice to (start until end) })
        val input = compose.onNodeWithContentDescription(str(R.string.composer_placeholder_generic))
        input.performTextInput("Read @pac")
        compose.onNodeWithText("Packing list").assertExists()
        input.performKeyInput { pressKey(Key.Tab) }
        compose.runOnIdle { assertEquals(packing to (5 until 9), selected) }
    }

    @Test
    fun tabCompletesASpaceReferenceAndSendsItAsASpaceMention() {
        val trip = ContextChoice(ContextKind.Space, "spc_1", "Trip")
        var selected: ContextChoice? = null
        show(references = listOf(trip), onContextSelect = { choice, _, _, _ -> selected = choice })
        val input = compose.onNodeWithContentDescription(str(R.string.composer_placeholder_generic))
        input.performTextInput("Update @Tri")
        compose.onNodeWithText("Trip").assertExists()
        input.performKeyInput { pressKey(Key.Tab) }
        compose.runOnIdle {
            assertEquals(trip, selected)
            assertEquals("space", selected?.kind?.wire)
        }
    }

    @Test
    fun theContextRingOpensTheBreakdownAndSaysItsNumberOnceItMatters() {
        show(ComposerState(contextPercent = 69))
        compose.onNodeWithContentDescription(str(R.string.composer_context_desc, 69)).performClick()
        assertEquals(1, usage)
    }

    @Test
    fun anApprovalWaitingSaysSoAndHoldsSend() {
        show(ComposerState(agentName = "Rei", waitingForAnswer = true))
        compose.onNodeWithText(str(R.string.composer_approval_waiting_jump)).assertExists()
        compose.onNodeWithContentDescription(str(R.string.composer_send)).assertIsNotEnabled()
    }

    @Test
    fun aDraftKeptWhileWaitingStillCannotBeSent() {
        show(ComposerState(agentName = "Rei", draft = "later", waitingForAnswer = true))
        compose.onNodeWithContentDescription(str(R.string.composer_send)).assertIsNotEnabled()
    }

    @Test
    fun theAttachButtonAndModelChipAreReachable() {
        show(ComposerState(agentName = "Rei", modelLabel = "GPT 5", effortLabel = "Medium"))
        compose.onNodeWithContentDescription(str(R.string.composer_attach)).performClick()
        compose.onNodeWithContentDescription(str(R.string.composer_model_effort_desc, "GPT 5", "Medium")).performClick()
        assertEquals(1, attached)
        assertEquals(1, model)
    }

    @Test
    fun attachmentsShowAsChipsYouCanRemove() {
        val file = AttachmentRef("f", "v", "notes.txt", 12)
        show(ComposerState(agentName = "Rei", attachments = listOf(file)))
        compose.onNodeWithText("notes.txt").assertExists()
        compose.onNodeWithContentDescription(str(R.string.composer_remove_target, "notes.txt")).performClick()
        assertTrue(removed == file)
    }

    @Test
    fun mixedReferencesKeepRemovalControlsOnScreen() {
        val file = AttachmentRef("f", "v", "fixture-packing.txt", 12)
        val page = MessageMention("page", "page", "Packing list", 0, 13)
        val skill = SkillOption("skill", "fixture-checklist", "", 1)
        show(ComposerState(draft = "@Packing list", attachments = listOf(file), mentions = listOf(page)),
            selectedSkills = listOf(skill))
        for (label in listOf(file.name, "/${skill.name}", page.label)) {
            compose.onNodeWithContentDescription(str(R.string.composer_remove_target, label)).assertIsDisplayed()
        }
    }

    @Test
    fun aSpaceMentionShowsAsARemovableChipWithItsLabel() {
        val space = MessageMention("space", "spc_1", "Trip", 0, 5)
        show(ComposerState(agentName = "Rei", draft = "@Trip", mentions = listOf(space)))
        compose.onNodeWithContentDescription(str(R.string.composer_remove_target, "Trip")).assertIsDisplayed()
    }

    @Test
    fun theContextRingIsAbsentUntilTheModelHasReported() {
        show(ComposerState(agentName = "Rei", modelLabel = "GPT 5"))
        compose.onNodeWithContentDescription(str(R.string.composer_context_desc, 0)).assertDoesNotExist()
    }
}
