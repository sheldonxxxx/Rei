package dev.rei.android.feature.settings

import dev.rei.android.R
import dev.rei.android.ui.UiText
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class ConnectorsTest {
    private fun connector(
        auth: String = "oauth", header: String? = null, identity: String? = "id", revision: String? = "r1",
    ) = Connector("c1", "Notion", "https://mcp.notion.com/mcp", auth, header, "connected", null, 3, true, "always_ask", revision, identity, null, null, true)

    private fun tool(default: ToolClass, override: ToolClass? = null) = ConnectorTool("t", "", default, override, null, "fp")

    @Test fun `a name is guessed from the address`() {
        assertEquals("Notion", nameFromUrl("https://mcp.notion.com/mcp"))
        assertEquals("Example", nameFromUrl("example.com/mcp"))
        assertEquals("Localhost", nameFromUrl("http://localhost:8080/mcp"))
    }

    @Test fun `the catalog matches its own endpoint only`() {
        val notion = ConnectorCatalog.first { it.id == "notion" }
        assertTrue(matchesCatalogUrl("https://mcp.notion.com/mcp", notion))
        assertTrue(matchesCatalogUrl("https://mcp.notion.com/mcp/", notion))
        assertFalse(matchesCatalogUrl("https://mcp.notion.com/mcp?x=1", notion))
        assertFalse(matchesCatalogUrl("https://evil.example/mcp", notion))
    }

    @Test fun `a sign-in return carries state and code`() {
        val result = signInReturn("https://rei.example/settings/connectors?state=abc&code=x%2By&iss=https%3A%2F%2Fissuer")
        assertEquals(SignInReturn.Code("abc", "x+y", "https://issuer"), result)
        assertEquals("""{"state":"abc","code":"x+y","iss":"https://issuer"}""", finishBody(result as SignInReturn.Code).toString())
    }

    @Test fun `a sign-in return reports provider errors and missing codes`() {
        assertEquals(SignInReturn.Failed("access_denied"), signInReturn("https://rei.example/settings/connectors?oauth_error=access_denied"))
        assertEquals(SignInReturn.None, signInReturn("https://rei.example/settings/connectors"))
        assertEquals(SignInReturn.None, signInReturn("https://rei.example/?state=abc"))
        assertEquals(SignInReturn.None, signInReturn("not an address"))
    }

    @Test fun `choosing a tool's default class clears its override`() {
        val read = tool(ToolClass.Read)
        assertNull(overrideFor(read, ToolClass.Read))
        assertEquals(ToolClass.Write, overrideFor(read, ToolClass.Write))
        assertEquals(JsonNull, toolClassBody(read, null)["actionClass"])
        assertEquals("write_external", toolClassBody(read, ToolClass.Write)["actionClass"]?.jsonPrimitive?.content)
        assertEquals("fp", toolClassBody(read, null)["definitionFingerprint"]?.jsonPrimitive?.content)
    }

    @Test fun `an irreversible tool stays locked and irreversible`() {
        val danger = tool(ToolClass.Irreversible)
        assertTrue(danger.locked)
        assertEquals(ToolClass.Irreversible, danger.withOverride(ToolClass.Read).current)
        assertEquals(ToolClass.Write, tool(ToolClass.Read).withOverride(ToolClass.Write).current)
        assertEquals(ToolClass.Read, tool(ToolClass.Read, ToolClass.Write).withOverride(null).current)
    }

    @Test fun `the profile body carries identity and revision`() {
        val body = profileBody("read_only", connector(), confirmed = false)
        assertEquals("read_only", body["profile"]?.jsonPrimitive?.content)
        assertEquals("id", body["providerIdentity"]?.jsonPrimitive?.content)
        assertEquals("r1", body["expectedRevision"]?.jsonPrimitive?.content)
        assertFalse(body.containsKey("confirmYolo"))
        assertTrue(profileBody("yolo", connector(), confirmed = true).containsKey("confirmYolo"))
        assertFalse(connector(identity = null).canSetProfile())
        assertFalse(connector(revision = "").canSetProfile())
    }

    @Test fun `creating a connector trims, names and validates`() {
        val ready = connectorCreate(" https://x.example/mcp ", "", " tok ", "X-Key") as ConnectorCreate.Ready
        assertEquals("https://x.example/mcp", ready.body["url"]?.jsonPrimitive?.content)
        assertEquals("x.example", ready.body["name"]?.jsonPrimitive?.content)
        assertEquals("tok", ready.body["token"]?.jsonPrimitive?.content)
        assertEquals("X-Key", ready.body["tokenHeader"]?.jsonPrimitive?.content)
        val plain = connectorCreate("https://x.example/mcp", "Mine", "", "") as ConnectorCreate.Ready
        assertFalse(plain.body.containsKey("token"))
        assertTrue(connectorCreate("  ", "n", "", "") is ConnectorCreate.Invalid)
        assertTrue(connectorCreate("https://x.example/" + "a".repeat(2000), "n", "", "") is ConnectorCreate.Invalid)
    }

    @Test fun `authentication sends only what changed`() {
        val c = connector(auth = "token", header = "X-Key")
        assertNull(authenticationBody(c, "", "x-key"))
        assertEquals("""{"token":"new"}""", authenticationBody(c, " new ", "X-Key").toString())
        val cleared: JsonObject = authenticationBody(c, "", "")!!
        assertEquals(JsonNull, cleared["tokenHeader"])
        assertEquals(JsonPrimitive("Auth"), authenticationBody(c, "", "Auth")!!["tokenHeader"])
    }

    @Test fun `client details are sent only with a client id`() {
        assertEquals("{}", clientIdBody("", "secret").toString())
        assertEquals("""{"clientId":"id","clientSecret":"s"}""", clientIdBody(" id ", " s ").toString())
        assertEquals("""{"clientId":"id"}""", clientIdBody("id", "").toString())
    }

    @Test fun `tool counts and status read in words`() {
        assertEquals(UiText.Resource(R.string.settings_conn_tools_unlisted), toolCountText(null))
        assertEquals(UiText.Plural(R.plurals.settings_conn_tools_count, 1, 1L), toolCountText(1))
        assertEquals(UiText.Plural(R.plurals.settings_conn_tools_count, 4, 4L), toolCountText(4))
        assertEquals(UiText.Resource(R.string.settings_conn_status_needs_auth), statusWord("needs_auth"))
        assertEquals(UiText.Resource(R.string.settings_conn_status_error_msg, "boom"), statusText(connector().copy(status = "error", error = "boom")))
    }

    @Test fun `refresh is available for a connection error and sign-in is needed for authentication`() {
        assertTrue(connector().canRefreshTools())
        assertTrue(connector().copy(status = "error").canRefreshTools())
        assertFalse(connector().copy(status = "needs_auth").canRefreshTools())
    }

    @Test fun `a connector reads from the server's json`() {
        val json = buildJsonObject {
            put("id", "c1"); put("name", "Notion"); put("url", "https://mcp.notion.com/mcp"); put("auth", "none"); put("status", "connected")
            put("error", JsonNull); put("toolCount", 4); put("createdAt", 1); put("holdsPrivate", true)
            put("plugin", buildJsonObject { put("id", "p1"); put("name", "Docs"); put("enabled", false) })
        }
        val parsed = json.connector()
        assertEquals("none", parsed.auth)
        assertEquals("Docs", parsed.pluginName)
        assertFalse(parsed.pluginEnabled)
        assertTrue(parsed.holdsPrivate)
        assertEquals(4L, parsed.toolCount)
        assertThrows(SerializationException::class.java) { buildJsonObject { put("id", "c1"); put("name", "Notion") }.connector() }
    }

    @Test fun `agents that may use a connector follow each agent's scope`() {
        val body = buildJsonObject {
            put(
                "agents",
                JsonArray(
                    listOf(
                        buildJsonObject {
                            put("id", "a1"); put("name", "Stock Trading")
                            put("allowedConnectorIds", JsonArray(listOf(JsonPrimitive("c1"), JsonPrimitive(42))))
                        },
                        buildJsonObject {
                            put("id", "a2"); put("name", "Assistant")
                            put("allowedConnectorIds", JsonNull)
                        },
                        buildJsonObject {
                            put("id", "a3"); put("name", "Reader")
                            put("allowedConnectorIds", JsonArray(listOf(JsonPrimitive("c2"))))
                        },
                    ),
                ),
            )
        }
        val agents = connectorAgents(body)
        assertEquals(setOf("c1"), agents[0].allowedConnectorIds)
        assertNull(agents[1].allowedConnectorIds)
        assertEquals(listOf("a1", "a2"), connectorAgentIds("c1", agents))
        assertEquals(listOf("a2", "a3"), connectorAgentIds("c2", agents))
        assertEquals(
            UiText.Literal("Stock Trading, Assistant"),
            agentsLine(connectorAgentIds("c1", agents), agents.map { it.option }),
        )

        val unrestricted = listOf(ConnectorAgent("a1", "Stock Trading", null), ConnectorAgent("a2", "Assistant", null))
        assertNull(connectorAgentIds("c1", unrestricted))
        assertEquals(
            UiText.Resource(R.string.settings_skills_all_agents),
            agentsLine(connectorAgentIds("c1", unrestricted), unrestricted.map { it.option }),
        )

        val none = listOf(ConnectorAgent("a1", "Reader", setOf("c2")))
        assertEquals(emptyList<String>(), connectorAgentIds("c1", none))
        assertEquals(
            UiText.Resource(R.string.settings_skills_no_agents),
            agentsLine(connectorAgentIds("c1", none), none.map { it.option }),
        )
    }
}
