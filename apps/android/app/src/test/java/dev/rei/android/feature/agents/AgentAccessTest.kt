package dev.rei.android.feature.agents

import dev.rei.android.data.KnowledgeNode
import dev.rei.android.data.ReiApiException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AgentAccessTest {
    @Test
    fun olderAgentsUseWebDefaultsAndSendOnlyChangedCapabilities() {
        val saved = jsonObject("""{"canCreateTriggersForOtherAgents":true,"capabilities":{"web":false}}""").agentAccess()

        assertEquals("all", saved[AgentCapability.Triggers])
        assertEquals("false", saved[AgentCapability.Web])
        assertEquals("read_write", saved[AgentCapability.Knowledge])
        assertEquals("read_write", saved[AgentCapability.Spaces])
        assertNull(saved.spaceIds)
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
    fun spacesCapabilityAndScopeDecodeAndDiffAsNullEmptyAndIds() {
        val all = jsonObject("""{"capabilities":{"spaces":"read_write"},"allowedSpaceIds":null}""").agentAccess()
        val empty = jsonObject("""{"capabilities":{"spaces":"read_write"},"allowedSpaceIds":[]}""").agentAccess()
        val scoped = jsonObject("""{"capabilities":{"spaces":"read"},"allowedSpaceIds":["spc_1","spc_2"]}""").agentAccess()

        assertEquals("read", scoped[AgentCapability.Spaces])
        assertEquals(setOf("spc_1", "spc_2"), scoped.spaceIds)
        assertEquals(emptySet<String>(), empty.spaceIds)
        assertNull(all.spaceIds)

        assertEquals(jsonObject("""{"capabilities":{"spaces":"off"}}"""), all.update(AgentCapability.Spaces, "off").patchFrom(all))
        assertEquals(jsonObject("""{"allowedSpaceIds":[]}"""), empty.patchFrom(all))
        assertEquals(jsonObject("""{"allowedSpaceIds":null}"""), all.patchFrom(empty))
        assertEquals(jsonObject("""{"allowedSpaceIds":["spc_1","spc_2"]}"""), scoped.copy(capabilities = all.capabilities).patchFrom(all))
        // Same IDs in a different order are not a change.
        assertEquals(
            jsonObject("{}"),
            all.copy(spaceIds = setOf("spc_1", "spc_2")).patchFrom(all.copy(spaceIds = setOf("spc_2", "spc_1"))),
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

    @Test
    fun staleAndMalformedSpaceErrorsReturnToContext() {
        val stale = ReiApiException(400, "bad_request", "Space spc_missing is not a live Space.")
        assertEquals(AgentSettingsSection.Context, stale.agentSettingsSection())
        assertTrue(stale.isUnavailableSpace())
        assertEquals(
            AgentSettingsSection.Context,
            ReiApiException(400, "bad_request", "Allowed Space IDs must be non-empty strings.").agentSettingsSection(),
        )
        assertEquals(
            AgentSettingsSection.Context,
            ReiApiException(400, "bad_request", "Invalid capabilities.spaces.").agentSettingsSection(),
        )
        assertEquals(
            AgentSettingsSection.Context,
            ReiApiException(400, "bad_request", "At most 200 allowed Spaces may be assigned per agent.").agentSettingsSection(),
        )
        assertTrue(!ReiApiException(400, "bad_request", "Page p1 is not a live Knowledge page.").isUnavailableSpace())
    }

    private fun jsonObject(raw: String): JsonObject = Json.parseToJsonElement(raw).jsonObject

    private fun node(id: String, parentId: String? = null) = KnowledgeNode(
        id = id, parentId = parentId, title = id, description = "", updatedAt = 0, updatedBy = "user",
        locked = false, pinned = false, inbox = false, childCount = 0, trashedAt = null,
    )
}
