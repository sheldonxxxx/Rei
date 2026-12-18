package dev.rei.android.ui.components.chat

import android.content.Context
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.hasAnyDescendant
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import dev.rei.android.R
import dev.rei.android.data.Message
import dev.rei.android.data.MessageMention
import dev.rei.android.ui.components.LocalWorkspaceOpener
import dev.rei.android.ui.components.WorkspaceOpener
import dev.rei.android.ui.theme.ReiTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

/** Sent-message mention links: tap, TalkBack actions, and no duplicated mention text. */
class MessageBubbleMentionsTest {
    @get:Rule
    val compose = createComposeRule()

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private class FakeOpener : WorkspaceOpener {
        var space: String? = null
        var page: String? = null
        var pageAnchor: String? = null
        override fun openFile(fileId: String, versionId: String?) {}
        override fun openPage(pageId: String, anchor: String?) { page = pageId; pageAnchor = anchor }
        override fun openSpace(spaceId: String) { space = spaceId }
    }

    private fun show(message: Message, opener: WorkspaceOpener = FakeOpener()) {
        compose.setContent {
            ReiTheme {
                CompositionLocalProvider(LocalWorkspaceOpener provides opener) {
                    UserBubble(message = message, onLongPress = {})
                }
            }
        }
    }

    @Test
    fun tappingAnInlineSpaceMentionOpensTheSpaceWithoutDuplicatingIt() {
        val opener = FakeOpener()
        show(
            Message(
                id = "u1", role = "user", text = "@Trip", status = "complete",
                mentions = listOf(MessageMention("space", "spc_1", "Trip", 0, 5)),
            ),
            opener,
        )
        compose.onAllNodesWithText("@Trip").assertCountEquals(1)
        compose.onNodeWithText("@Trip").performClick()
        compose.runOnIdle { assertEquals("spc_1", opener.space) }
    }

    @Test
    fun aSpaceMentionExposesATalkBackAction() {
        val opener = FakeOpener()
        show(
            Message(
                id = "u1", role = "user", text = "Check @Trip before Friday", status = "complete",
                mentions = listOf(MessageMention("space", "spc_1", "Trip", 6, 11)),
            ),
            opener,
        )
        val label = context.getString(R.string.chat_mention_open_space, "Trip")
        val node = compose.onNode(
            SemanticsMatcher.keyIsDefined(SemanticsActions.CustomActions) and hasAnyDescendant(hasText("Check @Trip before Friday")),
        ).fetchSemanticsNode()
        val action = node.config[SemanticsActions.CustomActions].single { it.label == label }
        compose.runOnIdle { assertTrue(action.action()) }
        assertEquals("spc_1", opener.space)
    }

    @Test
    fun anInlinePageMentionOpensThePage() {
        val opener = FakeOpener()
        show(
            Message(
                id = "u1", role = "user", text = "@Plan", status = "complete",
                mentions = listOf(MessageMention("page", "p1", "Plan", 0, 5)),
            ),
            opener,
        )
        compose.onNodeWithText("@Plan").performClick()
        compose.runOnIdle { assertEquals("p1", opener.page) }
    }

    @Test
    fun aMentionMissingFromTheBodyBecomesA48dpPill() {
        val opener = FakeOpener()
        show(
            Message(
                id = "u1", role = "user", text = "Look at the plan", status = "complete",
                mentions = listOf(MessageMention("space", "spc_1", "Trip", 0, 5)),
            ),
            opener,
        )
        compose.onNodeWithText("Look at the plan").assertExists()
        compose.onNodeWithText("@Trip").assertHeightIsAtLeast(48.dp).performClick()
        compose.runOnIdle { assertEquals("spc_1", opener.space) }
    }

    @Test
    fun aMentionWithRejectedSpanStillGetsA48dpPill() {
        val opener = FakeOpener()
        show(
            Message(
                id = "u1", role = "user", text = "Check @Trip before Friday", status = "complete",
                mentions = listOf(MessageMention("space", "spc_1", "Trip", 0, 5)),
            ),
            opener,
        )
        compose.onNodeWithText("Check @Trip before Friday").assertExists()
        compose.onNodeWithText("@Trip").assertHeightIsAtLeast(48.dp).performClick()
        compose.runOnIdle { assertEquals("spc_1", opener.space) }
    }

    @Test
    fun aCancelledMessageCanGoBackToTheComposerAndALongOneOpens() {
        var draft = 0
        val long = (1..12).joinToString("\n") { "Line $it" }
        compose.setContent {
            ReiTheme {
                UserBubble(
                    message = Message(id = "u1", role = "user", text = long, status = "aborted"),
                    onLongPress = {},
                    actions = UserActions(onCopy = {}, onUseDraft = { draft++ }),
                )
            }
        }
        compose.onNodeWithText(context.getString(R.string.chat_msg_cancelled)).assertExists()
        compose.onNodeWithText(context.getString(R.string.chat_msg_use_draft)).performClick()
        compose.runOnIdle { assertEquals(1, draft) }
        compose.onNodeWithText(context.getString(R.string.chat_msg_show_more)).performClick()
        compose.onNodeWithText(context.getString(R.string.chat_msg_show_less)).assertExists()
    }
}
