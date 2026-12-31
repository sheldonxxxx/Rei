package dev.rei.android.data

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationManager
import android.os.Build
import androidx.core.content.ContextCompat
import androidx.core.location.LocationManagerCompat
import androidx.core.os.CancellationSignal
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.math.max
import kotlin.math.roundToInt
import kotlin.math.roundToLong
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

const val LocationRequestTimeoutMs = 12_000L
const val LocationCachedMaxAgeMs = 120_000L

/** A precise request takes a fix this good at once; a rougher one waits [LocationGraceMs] for a better one. */
internal const val LocationGoodMeters = 50f
internal const val LocationGraceMs = 4_000L

/**
 * Asks every provider at the same time, because GPS can take the whole wait indoors while Wi-Fi knows at once. The first
 * fix that is [good] wins; otherwise the best one that came within [graceMs] of the first.
 */
internal suspend fun <P, T : Any> firstGoodFix(
    providers: List<P>,
    timeoutMs: Long,
    graceMs: Long,
    good: (T) -> Boolean,
    better: Comparator<T>,
    ask: suspend (P) -> T?,
): T? = coroutineScope {
    val fixes = Channel<T?>(providers.size)
    val asking = providers.map { provider ->
        launch {
            val fix = try {
                ask(provider)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                null
            }
            fixes.send(fix)
        }
    }
    var best: T? = null
    suspend fun take(left: Int): Int {
        val fix = fixes.receive()
        val now = best
        if (fix != null && (now == null || better.compare(fix, now) < 0)) best = fix
        return left - 1
    }
    var left = providers.size
    withTimeoutOrNull(timeoutMs) {
        while (left > 0 && best == null) left = take(left)
        withTimeoutOrNull(graceMs) { while (left > 0 && best?.let(good) != true) left = take(left) }
    }
    asking.forEach { it.cancel() }
    best
}

@Serializable
data class LocationFix(
    val latitude: Double,
    val longitude: Double,
    val accuracyMeters: Double,
    val capturedAt: Long,
    val precision: String, // "coarse" or "fine"
) {
    fun formatSummary(): String {
        val accuracy = if (accuracyMeters >= 1000.0) {
            "~${((accuracyMeters / 100.0).roundToInt() / 10.0)} km"
        } else {
            "~${accuracyMeters.roundToInt()}m"
        }
        return if (precision == "coarse") "Approx. location · $accuracy" else "Location · $accuracy"
    }

    fun formatCoords(): String {
        val fmt = if (precision == "coarse") "%.2f, %.2f (±%dm)" else "%.5f, %.5f (±%dm)"
        return String.format(java.util.Locale.US, fmt, latitude, longitude, accuracyMeters.roundToInt())
    }

    fun toWireJson(): JsonObject = buildJsonObject {
        put("latitude", latitude)
        put("longitude", longitude)
        put("accuracyMeters", accuracyMeters)
        put("capturedAt", capturedAt)
        put("precision", precision)
    }
}

internal fun JsonObject.locationRequestInfo(): LocationRequestInfo = LocationRequestInfo(
    id = string("id"),
    sessionId = string("sessionId"),
    purpose = optionalString("purpose").orEmpty(),
    precision = optionalString("precision") ?: "fine",
    autoFulfill = this["autoFulfill"]?.jsonPrimitive?.booleanOrNull == true,
    status = optionalString("status") ?: "pending",
    createdAt = this["createdAt"]?.jsonPrimitive?.longOrNull ?: 0L,
)

fun roundCoarseLocation(fix: LocationFix): LocationFix {
    val lat = (fix.latitude * 100.0).roundToLong() / 100.0
    val lon = (fix.longitude * 100.0).roundToLong() / 100.0
    return fix.copy(
        latitude = lat,
        longitude = lon,
        accuracyMeters = max(1000.0, fix.accuracyMeters),
        precision = "coarse",
    )
}

fun hasLocationPermission(context: Context, precision: String = "fine"): Boolean {
    val coarse = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) ==
        PackageManager.PERMISSION_GRANTED
    if (precision == "coarse") return coarse
    val fine = ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
        PackageManager.PERMISSION_GRANTED
    return fine || coarse
}

@SuppressLint("MissingPermission")
suspend fun fetchDeviceLocation(
    context: Context,
    precision: String = "fine",
    timeoutMs: Long = LocationRequestTimeoutMs,
): LocationFix {
    if (!hasLocationPermission(context, precision)) {
        throw IllegalStateException("Location permission is required.")
    }
    val manager = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
        ?: throw IllegalStateException("Location service is unavailable.")
    val providers = buildList {
        if (precision == "fine") {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) add(LocationManager.FUSED_PROVIDER)
            add(LocationManager.GPS_PROVIDER)
        }
        add(LocationManager.NETWORK_PROVIDER)
        if (precision == "coarse") add(LocationManager.PASSIVE_PROVIDER)
    }.filter { runCatching { manager.isProviderEnabled(it) }.getOrDefault(false) }

    val now = System.currentTimeMillis()
    val fix = firstGoodFix(
        providers = providers,
        timeoutMs = timeoutMs,
        graceMs = LocationGraceMs,
        good = { it: Location -> precision == "coarse" || it.accuracy <= LocationGoodMeters },
        better = compareBy(Location::getAccuracy),
        ask = { provider -> getCurrentFromProvider(context, manager, provider) },
    ) ?: providers.mapNotNull { provider ->
        runCatching { manager.getLastKnownLocation(provider) }.getOrNull()
    }.filter { now - it.time <= LocationCachedMaxAgeMs }
        .minByOrNull { it.accuracy }
        ?: throw IllegalStateException("Could not get your current location.")

    val raw = LocationFix(
        latitude = fix.latitude,
        longitude = fix.longitude,
        accuracyMeters = max(0.0, fix.accuracy.toDouble()),
        capturedAt = if (fix.time > 0L) fix.time else now,
        precision = if (precision == "coarse") "coarse" else "fine",
    )
    return if (precision == "coarse") roundCoarseLocation(raw) else raw
}

@SuppressLint("MissingPermission")
private suspend fun getCurrentFromProvider(
    context: Context,
    manager: LocationManager,
    provider: String,
): Location? = suspendCancellableCoroutine { cont ->
    val signal = CancellationSignal()
    cont.invokeOnCancellation { signal.cancel() }
    try {
        LocationManagerCompat.getCurrentLocation(
            manager,
            provider,
            signal,
            ContextCompat.getMainExecutor(context),
        ) { location ->
            if (cont.isActive) cont.resume(location)
        }
    } catch (error: Throwable) {
        if (cont.isActive) cont.resumeWithException(error)
    }
}
