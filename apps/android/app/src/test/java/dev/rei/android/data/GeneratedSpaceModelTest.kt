package dev.rei.android.data

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

/** Spaces are read with the generated models; A2UI components keep every property the renderer reads. */
class GeneratedSpaceModelTest {
    private fun json(text: String): JsonObject = Json.parseToJsonElement(text).jsonObject

    private val summary =
        """{"id":"sp1","title":"Trip","description":"","tags":[],"status":"archived","pinned":false,"pinScheduleJson":null,
           "viewKind":"canvas","canvasAllowCdn":false,"canvasCdnHosts":[],"revision":4,"lastViewedRevision":3,
           "hasUnreadChanges":true,"taint":[],"pairedAgentId":null,"pairedSessionId":null,"createdAt":1.5e12,
           "updatedAt":1.6e12,"trashedAt":null,"addedLater":true}"""

    @Test
    fun detailKeepsComponentPropertiesAndMapsTheSummary() {
        val detail = json(
            """{"space":$summary,"catalogId":"rei/catalog/1","protocolVersion":"1.0",
               "components":[{"id":"root","component":"Text","text":"Hello","variant":"h1"}],"dataModel":{"count":2},
               "fallback":"","revisions":[{"spaceId":"sp1","revision":4,"actor":{"kind":"feed","id":null,"name":"News"},
                 "sessionId":null,"sessionTitle":null,"runId":null,"toolCallId":null,"hadOutsideContent":true,"summary":"Synced",
                 "changedPaths":["/count"],"createdAt":10,"components":[{"id":"root","component":"Text","text":"Old"}]}],
               "feeds":[]}""",
        ).spaceDetail()
        assertEquals(SpaceStatus.Archived, detail.space.status)
        assertEquals(SpaceViewKind.Canvas, detail.space.viewKind)
        assertEquals(4, detail.space.revision)
        assertEquals(1_600_000_000_000L, detail.space.updatedAt)
        assertNull(detail.space.trashedAt)
        assertEquals(JsonPrimitive("h1"), detail.components.single()["variant"])
        assertEquals(JsonPrimitive(2), detail.dataModel["count"])
        val revision = detail.revisions.single()
        assertEquals(SpaceActorKind.Feed, revision.actor.kind)
        assertEquals(JsonPrimitive("Old"), revision.components?.single()?.get("text"))
        assertNull(revision.dataModel)
    }

    @Test
    fun aSpaceMissingARequiredFieldIsRefused() {
        assertThrows(SerializationException::class.java) {
            json("""{"id":"sp1","title":"Trip","description":""}""").spaceSummary()
        }
    }
}
