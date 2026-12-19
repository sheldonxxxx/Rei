package dev.rei.android.ui.components.markdown

import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.commonmark.node.Code
import org.commonmark.node.Heading
import org.commonmark.node.Node
import org.commonmark.node.Text
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The shared rendering conformance fixtures (packages/protocol/fixtures/rendering.json, docs/rendering.md), which the
 * web and Mac clients also run. This covers task chips and section anchors; block structure is not compared yet.
 */
class RenderingFixturesTest {
    private val fixtures: JsonObject by lazy {
        // Gradle runs unit tests from apps/android/app; walk up to the repository root rather than assume the depth.
        val start = File(System.getProperty("user.dir")).absoluteFile
        val file = generateSequence(start) { it.parentFile }
            .map { File(it, "packages/protocol/fixtures/rendering.json") }
            .first { it.isFile }
        Json.parseToJsonElement(file.readText()).jsonObject
    }

    private fun cases(group: String): List<JsonObject> = fixtures.getValue(group).jsonArray.map { it.jsonObject }

    private fun JsonObject.text(key: String): String = getValue(key).jsonPrimitive.content

    private fun kids(node: Node): List<Node> = generateSequence(node.firstChild) { it.next }.toList()

    private fun plain(node: Node): String = kids(node).joinToString("") {
        when (it) {
            is Text -> it.literal
            is Code -> it.literal
            else -> plain(it)
        }
    }

    private fun chip(element: JsonElement): Chip {
        val chip = element.jsonObject
        return when (val kind = chip.text("t")) {
            "text" -> Chip.Plain(chip.text("text"))
            "mention" -> Chip.Mention(chip.text("name"))
            "due" -> Chip.Due(chip.text("date"))
            else -> error("Unknown chip kind $kind")
        }
    }

    @Test
    fun taskChipsMatchTheSharedFixtures() {
        val chips = cases("chips")
        assertTrue(chips.isNotEmpty())
        for (case in chips) {
            val expected = case.getValue("expected").jsonArray.map(::chip)
            assertEquals(case.text("name"), expected, splitChips(case.text("input")))
        }
    }

    @Test
    fun sectionAnchorsMatchTheSharedFixtures() {
        val slugs = cases("slugs")
        assertTrue(slugs.isNotEmpty())
        for (case in slugs) {
            val name = case.text("name")
            // The same headings the reader scrolls to: top-level headings only, as in ReiMarkdown.
            val headings = kids(parseMarkdown(case.text("input"))).filterIsInstance<Heading>().map(::plain)
            val expected = case.getValue("expected").jsonArray.map { it.jsonPrimitive.content }
            assertEquals("$name: heading count", expected.size, headings.size)
            expected.forEachIndexed { index, slug ->
                assertEquals("$name: $slug", index, findKnowledgeHeading(headings, slug))
            }
            for (lookup in (case["lookups"] as? JsonArray).orEmpty().map { it.jsonObject }) {
                val index = lookup["index"]?.takeUnless { it is JsonNull }?.jsonPrimitive?.int ?: -1
                assertEquals("$name: ${lookup.text("anchor")}", index, findKnowledgeHeading(headings, lookup.text("anchor")))
            }
        }
    }
}
