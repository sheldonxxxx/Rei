package dev.rei.android.feature.settings

import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.res.stringResource
import dev.rei.android.R
import dev.rei.android.data.ReiApi
import dev.rei.android.data.api.UsageCallerSummary as ApiUsageCallerSummary
import dev.rei.android.data.decodeApi
import dev.rei.android.data.objects
import dev.rei.android.data.optionalString
import dev.rei.android.data.string
import dev.rei.android.ui.UiText
import dev.rei.android.ui.components.EmptyState
import dev.rei.android.ui.components.SettingsGroup
import dev.rei.android.ui.components.SettingsRow
import dev.rei.android.ui.components.StatusBanner
import dev.rei.android.ui.components.StatusKind
import dev.rei.android.ui.icons.ReiIcons
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.time.Instant
import java.time.ZoneOffset
import kotlin.math.ceil

private data class Caller(val id: String, val note: String, val revoked: Boolean, val lastUsed: Long?)
private data class Callers(val available: Boolean, val entries: List<Caller>)

private fun JsonObject.long(key: String) = optionalString(key)?.toLongOrNull()
private fun JsonObject.countOf(key: String) = long(key) ?: 0
private fun JsonObject.section(key: String) = this[key] as? JsonObject ?: JsonObject(emptyMap())
private fun JsonObject.caller(): Caller = decodeApi<ApiUsageCallerSummary>().let { Caller(it.id, it.note, it.revokedAt != null, it.lastUsedAt?.toLong()) }

internal fun JsonObject.gatewayUsageTotals(): UsageTotals =
    UsageTotals(Metric(long("inputTotal")), Metric(long("inputCached")), Metric(long("inputUncached")), Metric(long("outputTotal")),
        Metric(long("totalProcessed")), countOf("calls"), countOf("callsUnreported"), optionalString("cacheHitPercent")?.toDoubleOrNull())

@Composable
internal fun CallerUsageScreen(api: ReiApi, caller: String, select: (String) -> Unit, query: Map<String, String>,
    valid: Boolean, dates: @Composable () -> Unit, onBack: () -> Unit,
) {
    val callers = rememberResource("usage.callers", api) {
        val json = api.request("GET", listOf("api", "usage", "callers"))
        Callers(json.optionalString("available") == "true", json.objects("callers").map { it.caller() })
    }
    val list = callers.value
    LaunchedEffect(api) { if (callers.value != null && !callers.loading) callers.reload() }
    val report = if (valid && list?.available == true) rememberResource("usage.gateway", Triple(api, query, caller)) {
        api.request("GET", listOf("api", "usage", "gateway"), query = if (caller.isEmpty()) query else query + ("caller" to caller))
    } else null
    val reportError = report?.error
    SubScreen(stringResource(R.string.settings_usage_outside_callers), onBack, busy = callers.loading || report?.loading == true,
        error = callers.error ?: reportError, onRetry = { if (reportError != null) report?.reload() else callers.reload() }) {
        TextButton(onBack) { Text(stringResource(R.string.settings_usage_rei)) }
        if (list != null && !list.available) {
            StatusBanner(stringResource(R.string.settings_usage_gateway_unavailable), kind = StatusKind.Error,
                actionLabel = stringResource(R.string.common_try_again), onAction = callers::reload)
        }
        if (list?.available == true) {
            val choices = listOf(Choice("", stringResource(R.string.settings_usage_all_callers))) +
                list.entries.filter { !it.revoked || it.lastUsed != null || it.id == caller }.map {
                    val label = it.note.ifBlank { it.id }
                    Choice(it.id, if (it.revoked) stringResource(R.string.settings_usage_revoked_caller, label) else label)
                }
            if (choices.size == 1) StatusBanner(stringResource(R.string.settings_usage_no_callers))
            SettingsGroup { ChoiceRow(stringResource(R.string.settings_usage_caller), caller, choices, select) }
        }
        dates()
        report?.value?.let { GatewayReport(it, list?.entries.orEmpty()) { id -> if (id == "rei") onBack() else select(id) } }
    }
}

@Composable
private fun GatewayReport(data: JsonObject, callers: List<Caller>, select: (String) -> Unit) {
    val models = data.section("models")
    val summary = models.section("summary")
    val totals = summary.gatewayUsageTotals()
    val search = data.section("search")
    val embeddings = data.section("embeddings")
    val reads = data.section("reads")
    val refusals = data.objects("refusals")
    val errors = data.objects("errorBreakdown")
    val refusalCount = refusals.sumOf { it.countOf("count") }
    val totalErrors = listOf(summary, search, embeddings, reads).sumOf { it.countOf("errors") }
    val upstreamLimits = summary.countOf("upstreamLimited")
    val selected = data["caller"] as? JsonObject
    val scopes = (selected?.get("scopes") as? JsonArray).orEmpty().map { it.jsonPrimitive.content }
    val since = data.optionalString("trackingSince").orEmpty().take(10)
    val from = data.string("from")
    val to = data.string("to")
    Text(stringResource(R.string.settings_usage_range_utc, from, to) + if (since.isNotEmpty())
        stringResource(R.string.settings_usage_tracking_since, since) else "")
    if (selected == null) Text(stringResource(R.string.settings_usage_combined_note))
    else {
        val info = selected.caller()
        val last = info.lastUsed?.let { Instant.ofEpochMilli(it).atOffset(ZoneOffset.UTC).toLocalDate().toString() }
            ?: stringResource(R.string.settings_usage_never)
        SettingsGroup {
            val title = info.note.ifBlank { info.id }
            SettingsRow(if (info.revoked) stringResource(R.string.settings_usage_revoked_caller, title) else title,
                summary = listOf(stringResource(R.string.settings_usage_caller_scopes, scopes.joinToString(" · ", transform = ::scopeLabel)),
                    stringResource(R.string.settings_usage_caller_last, last)).joinToString("\n"))
        }
    }
    if (totals.calls == 0L && listOf(search, embeddings, reads).all { it.countOf("calls") == 0L } && refusalCount == 0L) {
        EmptyState(ReiIcons.Usage, stringResource(if (data.optionalString("period") == "all" || from == since)
            R.string.settings_usage_empty_all else R.string.settings_usage_empty_period))
    }
    if (selected == null || "models" in scopes || totals.calls > 0) {
        StatPairs(listOf(
            stringResource(R.string.settings_usage_total_processed) to totals.totalProcessed.text.asString(),
            stringResource(R.string.settings_usage_total_input) to totals.inputTotal.text.asString(),
            stringResource(R.string.settings_usage_cached_input) to totals.inputCached.text.asString(),
            stringResource(R.string.settings_usage_uncached_input) to totals.inputUncached.text.asString(),
            stringResource(R.string.settings_usage_output) to totals.outputTotal.text.asString(),
            stringResource(R.string.settings_usage_cache_hit) to cacheHitText(totals.cacheHitPercent).asString(),
            stringResource(R.string.settings_usage_model_calls) to compactCount(totals.calls),
        ))
        if (totals.callsUnreported > 0) StatusBanner(stringResource(R.string.settings_usage_unreported_calls, compactCount(totals.callsUnreported)))
    }

    val byCaller = data.objects("byCaller")
    if (byCaller.isNotEmpty()) SettingsGroup(title = stringResource(R.string.settings_usage_by_caller)) {
        byCaller.forEach { row ->
            val id = row.string("caller")
            val caller = callers.firstOrNull { it.id == id }
            val name = if (id == "rei") stringResource(R.string.settings_usage_rei) else caller?.note?.ifBlank { id } ?: id
            val amounts = stringResource(R.string.settings_usage_caller_tokens, metric(row, "inputTotal"), metric(row, "inputCached"), metric(row, "outputTotal"))
            val activity = stringResource(R.string.settings_usage_caller_calls, row.countOf("modelCalls"), row.countOf("searchCalls"),
                row.countOf("embeddingCalls"), row.countOf("readCalls"))
            val issues = stringResource(R.string.settings_usage_caller_problems, row.countOf("errors"), row.countOf("upstreamLimited"), row.countOf("refusals"))
            SettingsRow(if (caller?.revoked == true) stringResource(R.string.settings_usage_revoked_caller, name) else name,
                summary = listOf(amounts, activity, issues).joinToString("\n"), onClick = { select(id) }, tabularSummary = true)
        }
    }
    Breakdown(stringResource(R.string.settings_usage_by_model), models.objects("byModel").map {
        UsageRow(UiText.Literal(listOfNotNull(it.optionalString("providerName"), it.optionalString("model")).joinToString(" / ")), it.gatewayUsageTotals())
    }, cacheHit = true)
    GatewayService(stringResource(R.string.settings_usage_gateway_search), search, "search" in scopes, providers = search.objects("byProvider"))
    GatewayService(stringResource(R.string.settings_usage_gateway_embeddings), embeddings, "embeddings" in scopes, tokens = true)
    GatewayService(stringResource(R.string.settings_usage_gateway_reads), reads, scopes.any { it == "read" || it == "read-local" })

    SettingsGroup(title = stringResource(R.string.settings_usage_gateway_limits)) {
        if (totalErrors == 0L && upstreamLimits == 0L && refusalCount == 0L) SettingsRow(stringResource(R.string.settings_usage_gateway_no_errors))
        else {
            SettingsRow(stringResource(R.string.settings_usage_caller_problems, totalErrors, upstreamLimits, refusalCount), tabularSummary = true)
            (errors + refusals).forEach { row -> SettingsRow(usageCodeLabel(row.string("code")), summary = count(row.countOf("count")), tabularSummary = true) }
        }
    }
}

@Composable
private fun metric(row: JsonObject, key: String) = Metric(row.long(key)).text.asString()

@Composable
private fun GatewayService(name: String, data: JsonObject, scoped: Boolean, providers: List<JsonObject> = emptyList(), tokens: Boolean = false) {
    if (data.countOf("calls") == 0L && !scoped) return
    SettingsGroup(title = name) {
        if (data.countOf("calls") == 0L) SettingsRow(stringResource(R.string.settings_usage_empty_period))
        else {
            SettingsRow(serviceCounts(data), summary = serviceTime(data))
            if (tokens) SettingsRow(stringResource(R.string.settings_usage_total_input), summary = metric(data, "inputTokens"))
            providers.forEach {
                SettingsRow(it.optionalString("providerName") ?: it.string("provider"),
                    summary = listOfNotNull(serviceCounts(it), serviceTime(it)).joinToString(" · "))
            }
        }
    }
}

@Composable
private fun serviceCounts(data: JsonObject) = stringResource(R.string.settings_usage_gateway_service_counts,
    data.countOf("calls"), data.countOf("ok"), data.countOf("errors"))

@Composable
private fun serviceTime(data: JsonObject): String? =
    data.optionalString("averageMs")?.toDoubleOrNull()?.let {
        if (it > 1000) stringResource(R.string.settings_usage_average_seconds, ceil(it / 1000).toLong())
        else stringResource(R.string.settings_usage_average_ms, it.toLong())
    }

private fun scopeLabel(scope: String) = when (scope) {
    "search" -> "Web search"
    "read" -> "Page reads"
    "read-local" -> "Local reads"
    else -> scope.replace('-', ' ').replaceFirstChar { it.uppercase() }
}

private fun usageCodeLabel(code: String): String {
    val named = when (code) {
        "caller_concurrency" -> "Concurrency cap reached"
        "provider_not_allowed" -> "Provider disabled by budget"
        "route_not_allowed" -> "Route disabled by budget"
        "rate_limited" -> "Upstream rate limit"
        "usage_limit_reached" -> "Usage limit reached"
        "upstream_timeout" -> "Upstream timed out"
        "upstream_idle_timeout" -> "Upstream stream went silent"
        "upstream_unreachable" -> "Upstream could not be reached"
        "capped_call_timeout" -> "Call exceeded maximum duration"
        "client_aborted" -> "Caller disconnected"
        "stream_error" -> "Upstream stream error"
        "response_failed" -> "Upstream response failed"
        "response_incomplete" -> "Upstream response incomplete"
        "content_filter" -> "Stopped by content filter"
        "network_error" -> "Upstream stream interrupted"
        "search_timeout" -> "Search timed out"
        "search_rate_limited" -> "Search rate limited"
        "search_failed" -> "Search failed"
        "fetch_failed" -> "Search provider unreachable"
        "read_unavailable" -> "Page reader unavailable"
        else -> null
    }
    return named ?: Regex("^(upstream_|http_)([0-9]{3})$").matchEntire(code)?.let {
        (if (it.groupValues[1] == "upstream_") "Upstream HTTP " else "HTTP ") + it.groupValues[2]
    } ?: code.replace('_', ' ')
}
