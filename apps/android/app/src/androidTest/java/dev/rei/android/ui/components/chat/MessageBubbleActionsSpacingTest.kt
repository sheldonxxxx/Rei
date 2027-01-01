package dev.rei.android.ui.components.chat

import android.content.Context
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import dev.rei.android.R
import dev.rei.android.data.Message
import dev.rei.android.data.MessageVersions
import dev.rei.android.ui.theme.ReiTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

/** Checks compact spacing, alignment, and tap behavior for assistant and user message footer actions. */
class MessageBubbleActionsSpacingTest {
    @get:Rule
    val compose = createComposeRule()

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    @Test
    fun assistantFooterIconsUseCompactSpacingAndAlignWithTimestamp() {
        var copyClicks = 0
        var replyClicks = 0
        var branchClicks = 0
        var inspectClicks = 0
        val message = Message(
            id = "a1",
            role = "assistant",
            text = "All checks passed.",
            status = "complete",
            finishedAt = 1796343600000L,
        )
        compose.setContent {
            ReiTheme {
                Column(Modifier.width(360.dp)) {
                    AssistantBubble(
                        message = message,
                        text = message.text,
                        api = null,
                        sessionId = "ses1",
                        agentName = "Rei",
                        onLongPress = {},
                        actions = ReplyActions(
                            onCopy = { copyClicks++ },
                            onReply = { replyClicks++ },
                            onBranch = { branchClicks++ },
                            onInspect = { inspectClicks++ },
                        ),
                    )
                }
            }
        }

        val finishedBounds = compose.onNodeWithText("Finished ", substring = true).assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        val copy = compose.onNodeWithContentDescription(context.getString(R.string.common_copy))
        val reply = compose.onNodeWithContentDescription(context.getString(R.string.chat_msg_reply))
        val branch = compose.onNodeWithContentDescription(context.getString(R.string.chat_msg_branch))
        val inspect = compose.onNodeWithContentDescription(context.getString(R.string.chat_msg_inspect))

        val copyBounds = copy.assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        val replyBounds = reply.assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        val branchBounds = branch.assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        val inspectBounds = inspect.assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        val density = copy.fetchSemanticsNode().layoutInfo.density.density
        val slotPx = MessageActionSlotSize.value * density

        assertEquals(slotPx, replyBounds.center.x - copyBounds.center.x, 1f)
        assertEquals(slotPx, branchBounds.center.x - replyBounds.center.x, 1f)
        assertEquals(slotPx, inspectBounds.center.x - branchBounds.center.x, 1f)

        // The 16dp icon inside the 36dp slot starts 10dp past the slot edge; -6dp offset lines it up with the 4dp timestamp start.
        val copyIconLeft = copyBounds.left + 10f * density
        assertEquals(finishedBounds.left, copyIconLeft, 1.5f)

        copy.performClick()
        reply.performClick()
        branch.performClick()
        inspect.performClick()
        compose.runOnIdle {
            assertEquals(1, copyClicks)
            assertEquals(1, replyClicks)
            assertEquals(1, branchClicks)
            assertEquals(1, inspectClicks)
        }
    }

    @Test
    fun userActionRowBalancesVersionLabelAndIconsWithoutSwitchArrows() {
        var copyClicks = 0
        var replyClicks = 0
        val message = Message(
            id = "u1",
            role = "user",
            text = "Run it once",
            status = "complete",
            versions = MessageVersions(index = 2, count = 2),
        )
        compose.setContent {
            ReiTheme {
                Column(Modifier.width(360.dp)) {
                    UserBubble(
                        message = message,
                        onLongPress = {},
                        actions = UserActions(
                            onCopy = { copyClicks++ },
                            onReply = { replyClicks++ },
                        ),
                    )
                }
            }
        }

        val versionBounds = compose.onNodeWithText("2/2").assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        val reply = compose.onNodeWithContentDescription(context.getString(R.string.chat_msg_reply))
        val copy = compose.onNodeWithContentDescription(context.getString(R.string.common_copy))
        val replyBounds = reply.assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        val copyBounds = copy.assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        val density = copy.fetchSemanticsNode().layoutInfo.density.density
        val slotPx = MessageActionSlotSize.value * density

        assertEquals(slotPx, copyBounds.center.x - replyBounds.center.x, 1f)
        // Visual gap between "2/2" and Reply icon (8dp + 10dp = 18dp) should stay close to Reply-to-Copy icon gap (20dp).
        val versionToReplyGapDp = ((replyBounds.left + 10f * density) - versionBounds.right) / density
        assertTrue("Expected balanced version-to-reply gap, was ${versionToReplyGapDp}dp", versionToReplyGapDp in 16f..20f)
        // Trailing edge of Copy icon sits ~4dp inside the 360dp right edge.
        val copyIconRight = copyBounds.right - 10f * density
        assertEquals(356f * density, copyIconRight, 1.5f)

        reply.performClick()
        copy.performClick()
        compose.runOnIdle {
            assertEquals(1, replyClicks)
            assertEquals(1, copyClicks)
        }
    }

    @Test
    fun queuedUserBubbleOffersSteerAndHidesItWhenSteering() {
        var steerClicks = 0
        val message = Message(
            id = "u:2",
            role = "user",
            text = "Change course",
            status = "pending",
        )
        compose.setContent {
            ReiTheme {
                Column(Modifier.width(360.dp)) {
                    UserBubble(
                        message = message,
                        onLongPress = {},
                        steering = false,
                        actions = UserActions(
                            onCopy = {},
                            onSteer = { steerClicks++ },
                        ),
                    )
                    UserBubble(
                        message = message.copy(id = "u:3", steer = true),
                        onLongPress = {},
                        steering = true,
                        actions = UserActions(onCopy = {}),
                    )
                }
            }
        }

        compose.onNodeWithText(context.getString(R.string.chat_msg_queued)).assertIsDisplayed()
        compose.onNodeWithText(context.getString(R.string.chat_msg_steering)).assertIsDisplayed()
        compose.onNodeWithText(context.getString(R.string.chat_msg_steer)).assertIsDisplayed().performClick()
        compose.runOnIdle { assertEquals(1, steerClicks) }
    }

    @Test
    fun completedUserBubbleDoesNotShowSteeringEvenWhenFlagged() {
        val message = Message(
            id = "u:4",
            role = "user",
            text = "Already answered",
            status = "complete",
            steer = true,
        )
        compose.setContent {
            ReiTheme {
                Column(Modifier.width(360.dp)) {
                    UserBubble(
                        message = message,
                        onLongPress = {},
                        steering = true,
                        actions = UserActions(onCopy = {}),
                    )
                }
            }
        }

        compose.onNodeWithText(context.getString(R.string.chat_msg_steering)).assertDoesNotExist()
        compose.onNodeWithText(context.getString(R.string.chat_msg_queued)).assertDoesNotExist()
    }

    @Test
    fun aSwipeToReplyOutlivesTheRedrawsOfAStreamingReply() {
        var words by mutableIntStateOf(1)
        val replies = mutableListOf<Int>()
        compose.setContent {
            ReiTheme {
                val now = words
                Column(Modifier.width(360.dp)) {
                    AssistantBubble(
                        message = Message("a1", "assistant", "Word", "streaming"),
                        text = "Word",
                        api = null,
                        sessionId = "ses1",
                        agentName = "Rei",
                        onLongPress = {},
                        actions = ReplyActions(onCopy = {}, onReply = { replies += now }),
                    )
                }
            }
        }
        val bubble = compose.onNodeWithText("Word")
        bubble.performTouchInput { down(center); moveBy(Offset(60.dp.toPx(), 0f)); moveBy(Offset(60.dp.toPx(), 0f)) }
        compose.runOnIdle { words = 2 }
        compose.waitForIdle()
        bubble.performTouchInput { moveBy(Offset(1f, 0f)); up() }
        compose.runOnIdle { assertEquals("the newest callback, once", listOf(2), replies) }
    }
}
