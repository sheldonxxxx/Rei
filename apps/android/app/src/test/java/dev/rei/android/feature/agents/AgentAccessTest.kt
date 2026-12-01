package dev.rei.android.feature.agents

import dev.rei.android.data.KnowledgeNode
import dev.rei.android.data.ReiApiException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AgentAccessTest {
    @Test
    fun olderAgentsUseWebDefaultsAndSendOnlyChangedCapabilities() {
        val saved = jsonObject("""{"canCreateTriggersForOtherAgents":true,"capabilities":{"web":false}}""").agentAccess()

        assertEquals("all", saved[AgentCapability.Triggers])
        assertEquals("false", saved[AgentCapability.Web])
        assertEquals("read_write", saved[AgentCapability.Knowledge])
        assertEquals(jsonObject("{}"), saved.patchFrom(saved))
        assertEquals(
            jsonObject("""{"capabilities":{"web":true,"knowledge":"read"}}"""),
            saved.update(AgentCapability.Web, "true").update(AgentCapability.Knowledge, "read").patchFrom(saved),
        )
    }

    @Test
    fun emptyScopesAndUnrestrictedScopesRoundTripIndependently() {
        val all = jsonObject("""{"allowedKnowledgePageIds":null}""").agentAccess()
        val empty = jsonObject("""{"allowedKnowledgePageIds":[],"allowedConnectorIds":[]}""").agentAccess()

        assertEquals(jsonObject("""{"allowedKnowledgePageIds":[],"allowedConnectorIds":[]}"""), empty.patchFrom(all))
        assertEquals(jsonObject("""{"allowedKnowledgePageIds":null,"allowedConnectorIds":null}"""), all.patchFrom(empty))
        assertEquals(
            jsonObject("""{"allowedConnectorIds":["calendar"]}"""),
            empty.copy(connectors = setOf("calendar")).patchFrom(empty),
        )
    }

    @Test
    fun selectingAnAncestorReplacesRedundantGrantsAndLeavesOtherSubtreesIntact() {
        val tree = KnowledgeScopeTree(listOf(
            node("travel"), node("rail", "travel"), node("tickets", "rail"), node("private"),
        ))
        val selected = tree.selection("travel", setOf("rail", "tickets", "private"))

        assertEquals(setOf("travel", "private"), selected)
        assertEquals("travel", tree.inheritedFrom("tickets", selected)?.id)
        assertNull(tree.inheritedFrom("private", selected))
        assertEquals(selected, tree.selection("tickets", selected))
        assertEquals(setOf("private"), tree.selection("travel", selected))
    }

    @Test
    fun aStaleFolderSaveReturnsToContextWhileAnUnknownFailureStaysInTheCurrentSection() {
        assertEquals(
            AgentSettingsSection.Context,
            ReiApiException(400, "bad_request", "Page pg_missing is not a live Knowledge page.").agentSettingsSection(),
        )
        assertNull(ReiApiException(503, "unavailable", "Try again.").agentSettingsSection())
    }

    private fun jsonObject(raw: String): JsonObject = Json.parseToJsonElement(raw).jsonObject

    private fun node(id: String, parentId: String? = null) = KnowledgeNode(
        id = id, parentId = parentId, title = id, description = "", updatedAt = 0, updatedBy = "user",
        locked = false, pinned = false, inbox = false, childCount = 0, trashedAt = null,
    )
}
