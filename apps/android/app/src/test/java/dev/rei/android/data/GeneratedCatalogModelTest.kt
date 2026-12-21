package dev.rei.android.data

import dev.rei.android.data.api.EventSource
import dev.rei.android.data.api.ModelCatalog as ApiModelCatalog
import dev.rei.android.data.api.SandboxNetworkSettings
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

/** The model catalog, the sandbox whitelist and the event sources are read with the generated models. */
class GeneratedCatalogModelTest {
    private fun json(text: String): JsonObject = Json.parseToJsonElement(text).jsonObject

    @Test
    fun catalogFillsMissingLabelsAndLevels() {
        val bare = json("""{"default":"a/m","models":["a/m","b/n"]}""").decodeApi<ApiModelCatalog>().toCatalog()
        assertEquals(listOf("a/m", "b/n"), bare.models)
        assertEquals(emptyMap<String, String>(), bare.labels)
        assertEquals("n", bare.label("b/n"))

        val full = json(
            """{"default":"a/m","models":["a/m"],"labels":{"a/m":"Model M"},"thinkingLevels":{"a/m":["off","high"]},"later":1}""",
        ).decodeApi<ApiModelCatalog>().toCatalog()
        assertEquals("Model M", full.label("a/m"))
        assertEquals(listOf("off", "high"), full.thinkingLevels["a/m"])
    }

    @Test
    fun agentReadsItsModelAndHomeModel() {
        val same = json("""{"id":"a1","name":"Rei","homeSessionId":"s0","model":"a/m","homeModel":null,"thinkingLevel":"off"}""").chatAgent()
        assertEquals("a/m", same.model)
        assertEquals(null, same.homeModel)
        val own = json("""{"id":"a1","name":"Rei","homeSessionId":"s0","model":"a/m","homeModel":"b/n","thinkingLevel":"high"}""").chatAgent()
        assertEquals("b/n", own.homeModel)
        assertEquals("high", own.thinkingLevel)
    }

    @Test
    fun catalogWithoutDefaultFails() {
        assertThrows(SerializationException::class.java) {
            json("""{"models":[]}""").decodeApi<ApiModelCatalog>()
        }
    }

    @Test
    fun sandboxNetworkAndEventSourcesDecode() {
        val network = json("""{"whitelist":["example.com"],"defaults":["pypi.org"]}""").decodeApi<SandboxNetworkSettings>()
        assertEquals(listOf("example.com") to listOf("pypi.org"), network.whitelist to network.defaults)

        val sources = json(
            """{"sources":[{"id":"gh","name":"GitHub","status":"disabled","lastEventAt":null,"types":["push"]}]}""",
        ).getValue("sources").decodeApiValue<List<EventSource>>()
        assertEquals("GitHub", sources.single().name)
        assertEquals("disabled", sources.single().status)
    }
}
