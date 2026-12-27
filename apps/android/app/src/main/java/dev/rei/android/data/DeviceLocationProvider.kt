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
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

const val LocationRequestTimeoutMs = 12_000L
const val LocationCachedMaxAgeMs = 120_000L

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
    val fix = withTimeoutOrNull(timeoutMs) {
        var found: Location? = null
        for (provider in providers) {
            val candidate = runCatching { getCurrentFromProvider(context, manager, provider) }.getOrNull()
            if (candidate != null) {
                found = candidate
                break
            }
        }
        found
    } ?: providers.mapNotNull { provider ->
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
