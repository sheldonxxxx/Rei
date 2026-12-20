package dev.rei.android.feature.settings

import dev.rei.android.R
import dev.rei.android.ui.UiText
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class UsageTest {
    private fun json(text: String) = Json.parseToJsonElement(text).jsonObject

    private fun totals(processed: Long?, input: Long? = processed, output: Long? = 0, calls: Long = 1) = UsageTotals(
        Metric(input), Metric(0), Metric(input), Metric(output), Metric(processed), calls, 0, null,
    )

    @Test fun metricsReadAsTheWebDoes() {
        assertEquals(UiText.Literal("1.2K"), Metric(1_234).text)
        assertEquals(UiText.Literal("≥1.2K"), Metric(1_234, lowerBound = true).text)
        assertEquals(UiText.Resource(R.string.settings_usage_unavailable), Metric(null).text)
        assertEquals(UiText.Literal("0"), Metric(0).text)
    }

    @Test fun totalsMarkLowerBoundsWhereCallsDidNotReport() {
        val parsed = json(
            """{"modelCalls":12,"callsReported":10,"callsUnreported":2,"cacheHitPercent":60,"tokens":{"inputTotal":3400,"outputTotal":900,"totalProcessed":4300},"unknown":{"inputTotal":2,"outputTotal":0}}""",
        ).usageTotals()
        assertEquals(UiText.Literal("≥3.4K"), parsed.inputTotal.text)
        assertEquals(UiText.Literal("900"), parsed.outputTotal.text)
        assertEquals(UiText.Resource(R.string.settings_usage_unavailable), parsed.inputCached.text)
        assertEquals(12L, parsed.calls)
        assertEquals(2L, parsed.callsUnreported)
        assertEquals(UiText.Literal("60.0%"), cacheHitText(parsed.cacheHitPercent))
        assertEquals(UiText.Resource(R.string.settings_usage_unavailable), cacheHitText(null))
    }

    @Test fun barsAreSharesOfTheLargestRow() {
        val rows = listOf(
            UsageRow(UiText.Literal("a"), totals(1000)),
            UsageRow(UiText.Literal("b"), totals(250)),
            UsageRow(UiText.Literal("c"), totals(0)),
            UsageRow(UiText.Literal("d"), totals(1)),
        )
        val bars = shares(rows)
        assertEquals(1f, bars[0], 0.0001f)
        assertEquals(0.25f, bars[1], 0.0001f)
        assertEquals(0f, bars[2], 0f)
        assertEquals(0.02f, bars[3], 0.0001f)
        assertEquals(listOf(0f), shares(listOf(UsageRow(UiText.Literal("z"), totals(0)))))
        assertTrue(shares(emptyList()).isEmpty())
    }

    @Test fun barsFallBackToInputPlusOutputWhenTotalIsMissing() {
        val row = UsageRow(UiText.Literal("a"), totals(processed = null, input = 300, output = 200))
        assertEquals(500L, row.weight)
    }

    @Test fun parsesTheUsageAnswer() {
        val data = usageData(
            json(
                """{"period":"30d","from":"2026-01-01","to":"2026-01-30","trackingSince":"2025-12-20T00:00:00Z",
                "summary":{"modelCalls":3,"tokens":{"totalProcessed":4000},"unknown":{},"callsReported":0,"callsUnreported":0,"cacheHitPercent":null},
                "byPurpose":[{"purpose":"agent_task","usage":{"modelCalls":1,"tokens":{"totalProcessed":10},"unknown":{},"callsReported":0,"callsUnreported":0,"cacheHitPercent":null}}],
                "byModel":[{"provider":"acme","providerName":"Acme","model":"big-1","usage":{"modelCalls":2,"tokens":{"totalProcessed":3990},"unknown":{},"callsReported":0,"callsUnreported":0,"cacheHitPercent":null},"outputThroughput":{"tokensPerSecond":84.3,"measuredCalls":1}}],
                "byAgent":[{"agentId":null,"usage":{"modelCalls":1,"tokens":{},"unknown":{},"callsReported":0,"callsUnreported":0,"cacheHitPercent":null}},{"agentId":"a1","usage":{"modelCalls":1,"tokens":{},"unknown":{},"callsReported":0,"callsUnreported":0,"cacheHitPercent":null}},{"agentId":"gone","usage":{"modelCalls":1,"tokens":{},"unknown":{},"callsReported":0,"callsUnreported":0,"cacheHitPercent":null}}],
                "daily":[{"day":"2026-01-02","usage":{"modelCalls":3,"tokens":{"totalProcessed":4000},"unknown":{},"callsReported":0,"callsUnreported":0,"cacheHitPercent":null}}],
                "timezone":"UTC","search":$EmptySearch,"images":$EmptyImages}""",
            ),
            mapOf("a1" to "Scout"),
        )
        assertEquals("2025-12-20", data.trackingSince)
        assertEquals(UiText.Literal("4K"), data.summary.totalProcessed.text)
        assertEquals(UiText.Resource(R.string.settings_usage_purpose_agent_task), data.byPurpose.single().label)
        assertEquals(UiText.Literal("Acme / big-1"), data.byModel.single().label)
        assertEquals(84.3, data.byModel.single().outputTokensPerSecond)
        assertEquals(1L, data.byModel.single().throughputMeasuredCalls)
        assertEquals(
            listOf(UiText.Resource(R.string.settings_usage_unassigned), UiText.Literal("Scout"), UiText.Literal("gone")),
            data.byAgent.map { it.label },
        )
        assertEquals(UiText.Literal("2026-01-02"), data.daily.single().label)
        assertEquals(0L, data.search?.searches)
    }

    @Test fun emptyAnswersNameTheirPeriod() {
        val base = usageData(
            json(
                """{"period":"7d","timezone":"UTC","from":"2026-01-01","to":"2026-01-07","trackingSince":"2025-12-20","summary":$EmptyTotals,
                "byPurpose":[],"byModel":[],"byAgent":[],"daily":[],"search":$EmptySearch,"images":$EmptyImages}""",
            ),
            emptyMap(),
        )
        assertEquals(UiText.Resource(R.string.settings_usage_empty_period), emptyUsageMessage(base))
        assertEquals(UiText.Resource(R.string.settings_usage_empty_all), emptyUsageMessage(base.copy(period = "all")))
        assertEquals(UiText.Resource(R.string.settings_usage_empty_all), emptyUsageMessage(base.copy(from = "2025-12-20")))
    }

    @Test fun searchUsageCountsAttemptsAndExplainsProblems() {
        val search = json(
            """{"searches":10,"answered":7,"empty":2,"failed":1,"searchesWithFallback":3,
            "byProvider":[{"provider":"finder","providerName":"Finder","succeeded":7,"empty":2,"failed":1,"skipped":4,"fallback":3,"answeredAfterFallback":2,"averageMs":1234,
            "details":[{"outcome":"succeeded","reason":null,"fallback":false,"calls":7},{"outcome":"failed","reason":"search_timeout","fallback":true,"calls":1},{"outcome":"skipped","reason":"not_configured","fallback":false,"calls":4}]}]}""",
        ).searchUsage()
        assertEquals(10L, search.searches)
        assertEquals(3L, search.withFallback)
        val provider = search.providers.single()
        assertEquals(10L, provider.searched)
        assertEquals(
            listOf(
                UiText.Resource(
                    R.string.settings_usage_detail_fallback,
                    UiText.Resource(
                        R.string.settings_usage_detail_with_reason,
                        UiText.Resource(R.string.settings_usage_outcome_failed),
                        UiText.Resource(R.string.settings_usage_reason_timeout),
                    ),
                ),
                UiText.Resource(
                    R.string.settings_usage_detail_with_reason,
                    UiText.Resource(R.string.settings_usage_outcome_skipped),
                    UiText.Resource(R.string.settings_usage_reason_not_configured),
                ),
            ),
            provider.problems.map(::searchDetailLabel),
        )
        assertEquals(UiText.Resource(R.string.settings_usage_avg_ms, "1,234"), averageText(provider.averageMs))
        assertEquals(UiText.Literal("—"), averageText(null))
        assertEquals(UiText.Literal("some odd reason"), searchReason("some_odd_reason"))
    }

    @Test fun customRangesAreChecked() {
        assertEquals(UiText.Resource(R.string.settings_usage_range_both), rangeProblem("", "2026-01-02"))
        assertEquals(UiText.Resource(R.string.settings_usage_range_order), rangeProblem("2026-01-03", "2026-01-02"))
        assertNull(rangeProblem("2026-01-02", "2026-01-02"))
    }

    @Test fun onlyCustomQueriesCarryDates() {
        assertEquals(mapOf("period" to "7d"), usageQuery("7d", "2026-01-01", "2026-01-02"))
        assertEquals(mapOf("period" to "custom", "from" to "2026-01-01", "to" to "2026-01-02"), usageQuery("custom", "2026-01-01", "2026-01-02"))
    }

    @Test fun daysAreUtc() {
        val millis = utcDayMillis("2026-03-05")!!
        assertEquals("2026-03-05", utcDay(millis))
        assertEquals("2026-03-05", utcDay(millis + 86_399_999))
        assertEquals("2026-03-06", utcDay(millis + 86_400_000))
        assertNull(utcDayMillis("not a date"))
        assertEquals("2026-02-04" to "2026-03-05", defaultRange(millis))
    }

    @Test fun parsesTheTopSessionsAnswer() {
        val rows = topSessionsData(
            json(
                """{"period":"30d","timezone":"UTC","from":"2026-01-01","to":"2026-01-30","sessions":[
                    {"sessionId":"s1","title":"Plan the trip","agentId":"main","usage":{"modelCalls":3,"callsUnreported":0,"cacheHitPercent":92.5,"tokens":{"inputTotal":9000,"inputCached":8000,"inputUncached":1000,"outputTotal":500,"totalProcessed":9500},"unknown":{},"callsReported":0}},
                    {"sessionId":"s2","title":"  ","agentId":"main","usage":{"modelCalls":1,"callsUnreported":0,"tokens":{"totalProcessed":10},"unknown":{},"callsReported":0,"cacheHitPercent":null}}]}""",
            ),
        )
        assertEquals(2, rows.size)
        assertEquals(UiText.Literal("Plan the trip"), rows[0].label)
        assertEquals(UiText.Literal("9.5K"), rows[0].totals.totalProcessed.text)
        assertEquals(3L, rows[0].totals.calls)
        assertEquals(UiText.Resource(R.string.settings_usage_untitled_chat), rows[1].label)
        assertTrue(topSessionsData(json("""{"period":"7d","timezone":"UTC","from":"a","to":"b","sessions":[]}""")).isEmpty())
        assertThrows(SerializationException::class.java) { topSessionsData(json("{}")) }
    }

    @Test fun parsesOneChatsUsage() {
        val usage = sessionUsageData(
            json(
                """{"sessionId":"s1",
                    "summary":{"modelCalls":5,"callsUnreported":1,"cacheHitPercent":75,"tokens":{"inputTotal":78000,"inputCached":45000,"inputUncached":33000,"outputTotal":3200,"totalProcessed":81200},"unknown":{"inputTotal":1},"callsReported":0},
                    "byPurpose":[{"purpose":"chat","usage":{"modelCalls":4,"tokens":{"totalProcessed":80000},"unknown":{},"callsReported":0,"callsUnreported":0,"cacheHitPercent":null}},{"purpose":"title","usage":{"modelCalls":1,"tokens":{"totalProcessed":1200},"unknown":{},"callsReported":0,"callsUnreported":0,"cacheHitPercent":null}}],
                    "byModel":[{"provider":"openai","providerName":"OpenAI","model":"gpt-5-mini","usage":{"modelCalls":5,"tokens":{"totalProcessed":81200},"unknown":{},"callsReported":0,"callsUnreported":0,"cacheHitPercent":null}}]}""",
            ),
        )
        assertEquals(UiText.Literal("≥78K"), usage.summary.inputTotal.text)
        assertEquals(5L, usage.summary.calls)
        assertEquals(1L, usage.summary.callsUnreported)
        assertEquals(listOf<UiText>(UiText.Resource(R.string.settings_usage_purpose_chat), UiText.Resource(R.string.settings_usage_purpose_title)), usage.byPurpose.map { it.label })
        assertEquals(UiText.Literal("OpenAI / gpt-5-mini"), usage.byModel.single().label)
        // The contract requires the summary, so an answer without one is refused.
        assertThrows(SerializationException::class.java) { sessionUsageData(json("""{"summary":{"modelCalls":1}}""")) }
    }

    private companion object {
        const val EmptySearch = """{"searches":0,"answered":0,"empty":0,"failed":0,"searchesWithFallback":0,"byProvider":[]}"""
        const val EmptyImages = """{"requests":0,"succeeded":0,"failed":0,"generated":0,"edited":0,"averageMs":null,"failures":[],"byModel":[]}"""
        const val EmptyTotals = """{"tokens":{},"unknown":{},"modelCalls":0,"callsReported":0,"callsUnreported":0,"cacheHitPercent":null}"""
    }
}
