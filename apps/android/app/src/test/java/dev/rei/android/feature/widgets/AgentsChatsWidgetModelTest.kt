package dev.rei.android.feature.widgets

import dev.rei.android.data.ChatAgent
import dev.rei.android.data.Session
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AgentsChatsWidgetModelTest {
    @Test
    fun aggregatesUnreadAndRedactsPreviewsWhenDisabled() {
        val agents = listOf(
            ChatAgent(id = "a1", name = "Alpha", homeSessionId = "h1", avatar = "bot:sprout"),
            ChatAgent(id = "a2", name = "Beta", homeSessionId = "h2", avatar = "bot:cat"),
        )
        val sessions = listOf(
            Session(id = "h1", agentId = "a1", title = "Home", preview = "secret home", origin = "home", status = "idle", unread = 0),
            Session(
                id = "c1",
                agentId = "a2",
                title = "Pinned Thread",
                preview = "Sensitive preview",
                origin = "chat",
                status = "idle",
                unread = 2,
                pinned = true,
                updatedAt = 100L,
                pendingApprovals = 1,
            ),
            Session(
                id = "c2",
                agentId = "a1",
                title = "Recent Thread",
                preview = "Latest update",
                origin = "chat",
                status = "idle",
                unread = 0,
                pinned = false,
                updatedAt = 500L,
            ),
        )

        val privateSnapshot = buildAgentsChatsSnapshot(agents, sessions, showPreviews = false)
        assertEquals("a2", privateSnapshot.agents.first().id)
        assertTrue(privateSnapshot.agents.first().hasAttention)
        assertEquals(2, privateSnapshot.agents.first().unreadCount)
        assertEquals("c1", privateSnapshot.chats.first().id)
        assertNull(privateSnapshot.chats.first().preview)

        val withPreviews = buildAgentsChatsSnapshot(agents, sessions, showPreviews = true)
        assertEquals("Sensitive preview", withPreviews.chats.first().preview)
    }
}
