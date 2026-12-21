package dev.rei.android.data

import dev.rei.android.data.api.EmbeddingSetupSettings
import dev.rei.android.data.api.EventSource
import dev.rei.android.data.api.GatewayUsage
import dev.rei.android.data.api.Grant
import dev.rei.android.data.api.IndexStatus
import dev.rei.android.data.api.MemoryChange
import dev.rei.android.data.api.MemoryExtractionSettings
import dev.rei.android.data.api.MemoryOverview
import dev.rei.android.data.api.MemorySetupSettings
import dev.rei.android.data.api.ModelCatalog
import dev.rei.android.data.api.ModelSettings
import dev.rei.android.data.api.OpenAiOAuthStatus
import dev.rei.android.data.api.ProviderConnection
import dev.rei.android.data.api.SandboxNetworkSettings
import dev.rei.android.data.api.SpaceDetail
import dev.rei.android.data.api.TopSessionsUsage
import dev.rei.android.data.api.Trigger
import dev.rei.android.data.api.TriggerRunSummary
import dev.rei.android.data.api.UsageCallerSummary
import dev.rei.android.data.api.UsageReport
import java.io.File
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Assume.assumeTrue
import org.junit.Test

/**
 * The sample answers in packages/protocol/fixtures/responses.json, which the server checks against the contract,
 * decoded with the generated models. Each name has a full and a minimal answer.
 */
class GeneratedResponseFixturesTest {
    // Unit tests run from apps/android/app, three folders below the repository root.
    private val fixtures = Json.parseToJsonElement(File("../../../packages/protocol/fixtures/responses.json").readText()).jsonObject

    private val models: Map<String, KSerializer<*>> = mapOf(
        "MemoryOverview" to MemoryOverview.serializer(),
        "MemoryChange" to MemoryChange.serializer(),
        "MemoryExtractionSettings" to MemoryExtractionSettings.serializer(),
        "IndexStatus" to IndexStatus.serializer(),
        "MemorySetupSettings" to MemorySetupSettings.serializer(),
        "Grant" to Grant.serializer(),
        "SandboxNetworkSettings" to SandboxNetworkSettings.serializer(),
        "Trigger" to Trigger.serializer(),
        "TriggerRunSummary" to TriggerRunSummary.serializer(),
        "EventSource" to EventSource.serializer(),
        "UsageReport" to UsageReport.serializer(),
        "TopSessionsUsage" to TopSessionsUsage.serializer(),
        "GatewayUsage" to GatewayUsage.serializer(),
        "UsageCallerSummary" to UsageCallerSummary.serializer(),
        "ModelSettings" to ModelSettings.serializer(),
        "ModelCatalog" to ModelCatalog.serializer(),
        "ProviderConnection" to ProviderConnection.serializer(),
        "EmbeddingSetupSettings" to EmbeddingSetupSettings.serializer(),
        "OpenAiOAuthStatus" to OpenAiOAuthStatus.serializer(),
        "SpaceDetail" to SpaceDetail.serializer(),
    )

    @Test
    fun everyFixtureHasAModel() {
        assertEquals(fixtures.keys.filterNot { it.startsWith("_") }.toSet(), models.keys)
    }

    @Test
    fun fullAndMinimalAnswersDecode() {
        for ((name, serializer) in models) {
            val examples = fixtures.getValue(name) as JsonArray
            assertEquals(name, 2, examples.size)
            examples.forEachIndexed { index, example ->
                runCatching { ApiJson.decodeFromJsonElement(serializer, example) }
                    .onFailure { fail("$name[$index] does not decode: ${it.message}") }
            }
        }
    }

    /** Answers as each supported older server sends them (packages/protocol/fixtures/servers, docs/contract.md). */
    @Test
    fun olderServersAnswersDecode() {
        val servers = File("../../../packages/protocol/fixtures/servers")
            .listFiles { file -> File(file, "responses.json").isFile }
            ?.sortedBy { it.name }
            .orEmpty()
        // None while no released server speaks a supported protocol (see packages/protocol/fixtures/servers).
        assumeTrue("no supported older server", servers.isNotEmpty())
        for (server in servers) {
            val answers = Json.parseToJsonElement(File(server, "responses.json").readText()).jsonObject
            for ((name, examples) in answers.filterKeys { !it.startsWith("_") }) {
                val serializer = requireNotNull(models[name]) { "${server.name} answer $name has no model" }
                (examples as JsonArray).forEachIndexed { index, example ->
                    runCatching { ApiJson.decodeFromJsonElement(serializer, example) }
                        .onFailure { fail("${server.name} $name[$index] does not decode: ${it.message}") }
                }
            }
        }
    }

    @Test
    fun anAnswerWithoutARequiredFieldFails() {
        for ((name, serializer) in models) {
            val minimal = (fixtures.getValue(name) as JsonArray)[1].jsonObject
            val required = minimal.keys.sorted().firstOrNull { minimal[it] != JsonNull } ?: continue
            val result = runCatching { ApiJson.decodeFromJsonElement(serializer, JsonObject(minimal - required)) }
            assertTrue("$name decodes without $required", result.isFailure)
        }
    }
}
