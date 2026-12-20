package dev.rei.android.feature.settings

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ServerAdministrationTest {
    @Test fun aBackupScheduleUsesTheServerTimeAndRetentionLimits() {
        val schedule = BackupSchedule(true, "04:15", "5", "3", "2")
        assertTrue(schedule.validRetention)
        assertTrue(schedule.validTime)
        assertFalse(schedule.copy(time = "24:00").validTime)
        assertFalse(schedule.copy(daily = "1000").validRetention)
        assertFalse(schedule.copy(daily = "0", weekly = "0", monthly = "0").validRetention)
        assertEquals("""{"enabled":true,"time":"04:15","retention":{"daily":5,"weekly":3,"monthly":2}}""", schedule.body().toString())
    }

    @Test fun tokenGrantsStayExplicitAndNeverContainTheSecret() {
        val body = knowledgeTokenBody(" Reader ", setOf("read"), setOf("folder-b", "folder-a"))
        assertEquals("""{"name":"Reader","permissions":{"read":true,"write":false,"delete":false},"allowedPageIds":["folder-a","folder-b"]}""",
            body.toString())
        assertNull(knowledgeTokenBody("Reader", setOf("read"), emptySet(), enabled = false, includeScope = false)["allowedPageIds"])
    }

    @Test fun theGatewayTotalsDistinguishUnreportedTokensFromZero() {
        val totals = Json.parseToJsonElement("""{"inputTotal":null,"inputCached":null,"inputUncached":null,"outputTotal":0,"totalProcessed":null,"cacheHitPercent":null,
            "calls":6,"callsReported":0,"callsUnreported":6,"ok":6,"errors":0,"upstreamLimited":0}""")
            .jsonObject.gatewayUsageTotals()
        assertNull(totals.inputTotal.value)
        assertEquals(0L, totals.outputTotal.value)
        assertEquals(6L, totals.calls)
        assertEquals(6L, totals.callsUnreported)
    }

    @Test fun exportsUseTheServerNameAndPinTheViewedSkillRevision() {
        assertEquals("search guide.zip", archiveFilename("attachment; filename*=UTF-8''search%20guide.zip", "fallback.zip"))
        assertEquals("archive.zip", archiveFilename("attachment; filename=\"../archive.zip\"", "fallback.zip"))
        assertEquals("export.zip", archiveFilename("attachment; filename=\"page.html\"", "fallback.zip"))
        assertEquals(mapOf("version" to "3"), PackageExportRequest("skills", "id", "name", 3).query)
        assertTrue(PackageExportRequest("plugins", "id", "name").query.isEmpty())
    }
}
