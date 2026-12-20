package dev.rei.android.feature.settings

import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.res.stringResource
import dev.rei.android.R
import dev.rei.android.data.ReiApi
import dev.rei.android.data.api.GatewayModelUsage
import dev.rei.android.data.api.GatewayModelUsageRow
import dev.rei.android.data.api.GatewayUsage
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
import kotlinx.serialization.json.JsonObject
import java.time.Instant
import java.time.ZoneOffset
import kotlin.math.ceil

private data class Caller(val id: String, val note: String, val revoked: Boolean, val lastUsed: Long?)
private data class Callers(val available: Boolean, val entries: List<Caller>)

private fun ApiUsageCallerSummary.toCaller() = Caller(id, note, revokedAt != null, lastUsedAt?.toLong())
private fun JsonObject.caller(): Caller = decodeApi<ApiUsageCallerSummary>().toCaller()

private fun gatewayTotals(
    inputTotal: Double?, inputCached: Double?, inputUncached: Double?, outputTotal: Double?, totalProcessed: Double?,
    calls: Long, callsUnreported: Long, cacheHitPercent: Double?,
) = UsageTotals(
    Metric(inputTotal?.toLong()), Metric(inputCached?.toLong()), Metric(inputUncached?.toLong()), Metric(outputTotal?.toLong()),
    Metric(totalProcessed?.toLong()), calls, callsUnreported, cacheHitPercent,
)

internal fun JsonObject.gatewayUsageTotals(): UsageTotals = decodeApi<GatewayModelUsage>().totals()

private fun GatewayModelUsage.totals() =
    gatewayTotals(inputTotal, inputCached, inputUncached, outputTotal, totalProcessed, calls, callsUnreported, cacheHitPercent)

private fun GatewayModelUsageRow.totals() =
    gatewayTotals(inputTotal, inputCached, inputUncached, outputTotal, totalProcessed, calls, callsUnreported, cacheHitPercent)

/** What the search, embedding and read services have in common, for one section each. */
private data class ServiceStats(val calls: Long, val ok: Long, val errors: Long, val averageMs: Long?, val inputTokens: Double? = null)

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
            .decodeApi<GatewayUsage>()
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
private fun GatewayReport(data: GatewayUsage, callers: List<Caller>, select: (String) -> Unit) {
    val summary = data.models.summary
    val totals = summary.totals()
    val search = data.search.let { ServiceStats(it.calls, it.ok, it.errors, it.averageMs) }
    val embeddings = data.embeddings.let { ServiceStats(it.calls, it.ok, it.errors, it.averageMs, it.inputTokens) }
    val reads = data.reads.let { ServiceStats(it.calls, it.ok, it.errors, it.averageMs) }
    val refusals = data.refusals
    val errors = data.errorBreakdown
    val refusalCount = refusals.sumOf { it.count }
    val totalErrors = summary.errors + search.errors + embeddings.errors + reads.errors
    val upstreamLimits = summary.upstreamLimited
    val selected = data.caller
    val scopes = selected?.scopes.orEmpty()
    val since = data.trackingSince.take(10)
    val from = data.from
    val to = data.to
    Text(stringResource(R.string.settings_usage_range_utc, from, to) + if (since.isNotEmpty())
        stringResource(R.string.settings_usage_tracking_since, since) else "")
    if (selected == null) Text(stringResource(R.string.settings_usage_combined_note))
    else {
        val info = selected.toCaller()
        val last = info.lastUsed?.let { Instant.ofEpochMilli(it).atOffset(ZoneOffset.UTC).toLocalDate().toString() }
            ?: stringResource(R.string.settings_usage_never)
        SettingsGroup {
            val title = info.note.ifBlank { info.id }
            SettingsRow(if (info.revoked) stringResource(R.string.settings_usage_revoked_caller, title) else title,
                summary = listOf(stringResource(R.string.settings_usage_caller_scopes, scopes.joinToString(" · ", transform = ::scopeLabel)),
                    stringResource(R.string.settings_usage_caller_last, last)).joinToString("\n"))
        }
    }
    if (totals.calls == 0L && listOf(search, embeddings, reads).all { it.calls == 0L } && refusalCount == 0L) {
        EmptyState(ReiIcons.Usage, stringResource(if (data.period == "all" || from == since)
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

    val byCaller = data.byCaller
    if (byCaller.isNotEmpty()) SettingsGroup(title = stringResource(R.string.settings_usage_by_caller)) {
        byCaller.forEach { row ->
            val id = row.caller
            val caller = callers.firstOrNull { it.id == id }
            val name = if (id == "rei") stringResource(R.string.settings_usage_rei) else caller?.note?.ifBlank { id } ?: id
            val amounts = stringResource(R.string.settings_usage_caller_tokens, metric(row.inputTotal), metric(row.inputCached), metric(row.outputTotal))
            val activity = stringResource(R.string.settings_usage_caller_calls, row.modelCalls, row.searchCalls, row.embeddingCalls, row.readCalls)
            val issues = stringResource(R.string.settings_usage_caller_problems, row.errors, row.upstreamLimited, row.refusals)
            SettingsRow(if (caller?.revoked == true) stringResource(R.string.settings_usage_revoked_caller, name) else name,
                summary = listOf(amounts, activity, issues).joinToString("\n"), onClick = { select(id) }, tabularSummary = true)
        }
    }
    Breakdown(stringResource(R.string.settings_usage_by_model), data.models.byModel.map {
        UsageRow(UiText.Literal("${it.providerName} / ${it.model}"), it.totals())
    }, cacheHit = true)
    GatewayService(stringResource(R.string.settings_usage_gateway_search), search, "search" in scopes,
        providers = data.search.byProvider.map { it.providerName.ifEmpty { it.provider } to ServiceStats(it.calls, it.ok, it.errors, it.averageMs) })
    GatewayService(stringResource(R.string.settings_usage_gateway_embeddings), embeddings, "embeddings" in scopes, tokens = true)
    GatewayService(stringResource(R.string.settings_usage_gateway_reads), reads, scopes.any { it == "read" || it == "read-local" })

    SettingsGroup(title = stringResource(R.string.settings_usage_gateway_limits)) {
        if (totalErrors == 0L && upstreamLimits == 0L && refusalCount == 0L) SettingsRow(stringResource(R.string.settings_usage_gateway_no_errors))
        else {
            SettingsRow(stringResource(R.string.settings_usage_caller_problems, totalErrors, upstreamLimits, refusalCount), tabularSummary = true)
            (errors + refusals).forEach { row -> SettingsRow(usageCodeLabel(row.code), summary = count(row.count), tabularSummary = true) }
        }
    }
}

@Composable
private fun metric(value: Double?) = Metric(value?.toLong()).text.asString()

@Composable
private fun GatewayService(name: String, data: ServiceStats, scoped: Boolean, providers: List<Pair<String, ServiceStats>> = emptyList(), tokens: Boolean = false) {
    if (data.calls == 0L && !scoped) return
    SettingsGroup(title = name) {
        if (data.calls == 0L) SettingsRow(stringResource(R.string.settings_usage_empty_period))
        else {
            SettingsRow(serviceCounts(data), summary = serviceTime(data))
            if (tokens) SettingsRow(stringResource(R.string.settings_usage_total_input), summary = metric(data.inputTokens))
            providers.forEach { (provider, stats) ->
                SettingsRow(provider, summary = listOfNotNull(serviceCounts(stats), serviceTime(stats)).joinToString(" · "))
            }
        }
    }
}

@Composable
private fun serviceCounts(data: ServiceStats) = stringResource(R.string.settings_usage_gateway_service_counts, data.calls, data.ok, data.errors)

@Composable
private fun serviceTime(data: ServiceStats): String? =
    data.averageMs?.toDouble()?.let {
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
