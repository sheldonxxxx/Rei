package dev.rei.android.data.api

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The generated models (scripts/native-models.mjs) decode the server's shapes and tolerate fields added later. */
class ApiModelsTest {
    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun sessionDecodesRequiredNullableAndMissingOptionalFields() {
        val session = json.decodeFromString<Session>(
            """
            {"id":"s_1","agentId":"a_1","origin":"user","pinned":false,"title":"Plan","status":"idle","preview":"",
             "parentSessionId":null,"forkedFrom":null,"depth":0,"profile":"standard","taint":["external"],
             "pendingApprovals":2,"unread":1,"browser":null,"createdAt":1.5e12,"updatedAt":1.6e12,
             "addedByANewerServer":true}
            """.trimIndent(),
        )
        assertEquals("s_1", session.id)
        assertEquals(listOf("external"), session.taint)
        assertEquals(2L, session.pendingApprovals)
        assertNull(session.workspace)
        assertNull(session.hideInList)
    }
}
