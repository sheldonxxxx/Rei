package dev.rei.android.feature.settings

import dev.rei.android.data.api.ModelSettings
import dev.rei.android.data.decodeApi
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class ModelsTest {
    @Test
    fun readsCapabilitiesWithNullValues() {
        val setting = buildJsonObject { put("model", "a/gpt"); put("firstEventMs", 1); put("idleMs", 1); put("totalMs", 1) }
        val body = buildJsonObject {
            put("fast", setting)
            put("standard", setting)
            put("capabilities", buildJsonArray {
                add(buildJsonObject {
                    put("id", "a/gpt")
                    put("contextWindow", buildJsonObject { put("value", 128000); put("source", "custom") })
                    put("maxTokens", buildJsonObject { put("value", JsonNull); put("source", "unknown") })
                })
            })
        }
        val capability = parseCapabilities(body.decodeApi<ModelSettings>()).single()
        assertEquals("a/gpt", capability.id)
        assertEquals(Limit(128000, "custom"), capability.contextWindow)
        assertEquals(Limit(null, "unknown"), capability.maxTokens)
    }

    @Test
    fun onlyUserValuesAreEditable() {
        assertEquals("128000", customLimitText(Limit(128000, "custom")))
        assertEquals("", customLimitText(Limit(128000, "detected")))
        assertEquals("", customLimitText(Limit(null, null)))
    }

    @Test
    fun limitPatchSetsAndClears() {
        val (patch, message) = limitPatch("Model", "200000", "")
        assertNull(message)
        assertNotNull(patch)
        assertEquals(JsonPrimitive(200000L), patch!!["contextWindow"])
        assertEquals(JsonNull, patch["maxTokens"])
    }

    @Test
    fun limitPatchNamesTheBadField() {
        val (patch, message) = limitPatch("Model", "12", "abc")
        assertNull(patch)
        assertEquals(
            dev.rei.android.ui.UiText.Resource(
                dev.rei.android.R.string.settings_models_limit_error,
                dev.rei.android.ui.UiText.Resource(dev.rei.android.R.string.settings_models_max_output),
                "Model",
            ),
            message,
        )
        assertEquals(
            dev.rei.android.ui.UiText.Resource(
                dev.rei.android.R.string.settings_models_limit_error,
                dev.rei.android.ui.UiText.Resource(dev.rei.android.R.string.settings_models_context_window),
                "Model",
            ),
            limitPatch("Model", "0", "").second,
        )
    }
}
