package dev.rei.android.ui.components.chat

import dev.rei.android.data.SpaceDataOp
import dev.rei.android.data.SpaceDataOpKind
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SurfacePointerTest {
    @Test
    fun surfaceResolvesScopedBindingsAndRetainsNestedSiblingsOnEdit() {
        val data = Json.parseToJsonElement("""{"items":[{"label":"First","enabled":false},{"label":"Second"}],"a/b":5}""").jsonObject
        val changed = pointerSet(data, "/items/0/enabled", JsonPrimitive(true)) as JsonObject
        assertEquals(JsonPrimitive("First"), pointerGet(changed, "/items/0/label"))
        assertEquals(JsonPrimitive("Second"), pointerGet(changed, "/items/1/label"))
        assertEquals(JsonPrimitive(true), surfaceValue(Json.parseToJsonElement("""{"@path":"enabled"}"""), changed, "/items/0"))
        assertEquals(JsonPrimitive(5), pointerGet(changed, "/a~1b"))
        val dynamic = Json.parseToJsonElement("""{"@call":"formatString","args":{"value":"Item ${'$'}{label}"}}""")
        assertEquals(JsonPrimitive("Item First"), surfaceValue(dynamic, changed, "/items/0"))
    }


    @Test
    fun resolveDeepFollowsPathCallAndDepthLimit() {
        val data = Json.parseToJsonElement("""{"items":[{"title":"First","done":false}],"total":3,"x":"ok"}""").jsonObject
        val value = Json.parseToJsonElement(
            """{
              "at":{"@path":"title"},
              "index":{"@call":"@index","args":{"offset":1}},
              "formatted":{"@call":"formatString","args":{"value":"${'$'}{title} ${'$'}{/total}"}},
              "list":[{"@path":"done"},{"@path":"title"}],
              "nested":{"keep":[{"@path":"/total"}]}
            }""",
        )
        val resolved = resolveDeep(value, data, "/items/0")?.jsonObject ?: error("missing")
        assertEquals(JsonPrimitive("First"), resolved["at"])
        assertEquals(JsonPrimitive(1), resolved["index"])
        assertEquals(JsonPrimitive("First 3"), resolved["formatted"])
        assertEquals(JsonArray(listOf(JsonPrimitive(false), JsonPrimitive("First"))), resolved["list"])
        assertEquals(JsonPrimitive(3), resolved["nested"]?.jsonObject?.get("keep")?.jsonArray?.single())
        fun nest(depth: Int): JsonElement {
            var node: JsonElement = Json.parseToJsonElement("""{"@path":"/x"}""")
            repeat(depth) { node = Json.parseToJsonElement("""{"next":$node}""") }
            return node
        }
        assertTrue(resolveDeep(nest(8), data, "").toString().contains("\"ok\""))
        assertFalse(resolveDeep(nest(8), data, "").toString().contains("@path"))
        assertTrue(resolveDeep(nest(9), data, "").toString().contains("@path"))
    }

    @Test
    fun reiMutateResolvesOpPathValueAndClearPathInTemplateScope() {
        val data = Json.parseToJsonElement(
            """{
              "op":"set",
              "items":[
                {"id":"a","target":"done","count":2,"meta":{"note":"old"}},
                {"id":"b","target":"done","count":5,"meta":{"note":"old"}}
              ]
            }""",
        ).jsonObject
        val event = Json.parseToJsonElement(
            """{
              "name":"rei:mutate",
              "context":{
                "op":{"@path":"/op"},
                "path":{"@path":"target"},
                "value":{
                  "item":{"@path":"id"},
                  "index":{"@call":"@index"},
                  "label":{"@call":"formatString","args":{"value":"Item ${'$'}{id} (${'$'}{count})"}}
                },
                "clearPath":"meta/note"
              }
            }""",
        ).jsonObject
        val op = resolveReiMutate(event, data, "/items/1")
        assertEquals(SpaceDataOpKind.Set, op.op)
        assertEquals("/items/1/done", op.path)
        val value = op.value as JsonObject
        assertEquals(JsonPrimitive("b"), value["item"])
        assertEquals(JsonPrimitive(1), value["index"])
        assertEquals(JsonPrimitive("Item b (5)"), value["label"])
        assertEquals("/items/1/meta/note", op.clearPath)

        val appendEvent = Json.parseToJsonElement(
            """{"name":"rei:mutate","context":{"op":"append","path":"/log","value":{"text":"x"}}}""",
        ).jsonObject
        val append = resolveReiMutate(appendEvent, data, "")
        assertEquals(SpaceDataOpKind.Append, append.op)
        assertEquals("/log", append.path)
        assertEquals(JsonPrimitive("x"), (append.value as JsonObject)["text"])
        assertNull(append.clearPath)

        val empty = resolveReiMutate(Json.parseToJsonElement("{}").jsonObject, data, "")
        assertEquals(SpaceDataOp(SpaceDataOpKind.Set, "/", null, null), empty)
    }
}
