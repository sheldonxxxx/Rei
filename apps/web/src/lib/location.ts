import type { LocationPoint, LocationPrecision } from "@rei/protocol";
import { UserError } from "./userError.ts";

export type GeolocationPermissionState = "granted" | "prompt" | "denied" | "unsupported";

export function roundCoarse(point: LocationPoint): LocationPoint {
  const lat = Math.round(point.latitude * 100) / 100;
  const lon = Math.round(point.longitude * 100) / 100;
  return {
    latitude: lat,
    longitude: lon,
    accuracyMeters: Math.max(1000, Math.round(point.accuracyMeters)),
    capturedAt: point.capturedAt,
    precision: "coarse",
  };
}

export async function queryGeolocationPermission(): Promise<GeolocationPermissionState> {
  if (typeof navigator === "undefined" || !("geolocation" in navigator)) return "unsupported";
  try {
    if (!navigator.permissions?.query) return "prompt";
    const status = await navigator.permissions.query({ name: "geolocation" as PermissionName });
    if (status.state === "granted" || status.state === "prompt" || status.state === "denied") return status.state;
    return "prompt";
  } catch {
    return "prompt";
  }
}

export function getBrowserLocation(precision: LocationPrecision = "fine", timeoutMs = 12_000): Promise<LocationPoint> {
  if (typeof navigator === "undefined" || !navigator.geolocation) {
    return Promise.reject(new UserError("Location is not supported in this browser."));
  }
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const raw: LocationPoint = {
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
          accuracyMeters: Number.isFinite(pos.coords.accuracy) ? Math.max(0, Math.round(pos.coords.accuracy)) : 50,
          capturedAt: Number.isFinite(pos.timestamp) ? Math.trunc(pos.timestamp) : Date.now(),
          precision,
        };
        resolve(precision === "coarse" ? roundCoarse(raw) : raw);
      },
      (err) => {
        const msg =
          err.code === err.PERMISSION_DENIED
            ? "Location permission was denied."
            : err.code === err.TIMEOUT
              ? "Timed out waiting for location."
              : "Could not get your location.";
        reject(new UserError(msg));
      },
      {
        enableHighAccuracy: precision === "fine",
        maximumAge: 120_000,
        timeout: timeoutMs,
      },
    );
  });
}

export function formatLocationSummary(loc: LocationPoint): string {
  const km = loc.accuracyMeters >= 1000;
  const accuracy = km ? `~${Math.round(loc.accuracyMeters / 100) / 10} km` : `~${Math.round(loc.accuracyMeters)}m`;
  return loc.precision === "coarse" ? `Approx. location · ${accuracy}` : `Location · ${accuracy}`;
}

export function formatLocationCoords(loc: LocationPoint): string {
  const digits = loc.precision === "coarse" ? 2 : 5;
  return `${loc.latitude.toFixed(digits)}, ${loc.longitude.toFixed(digits)} (±${Math.round(loc.accuracyMeters)}m)`;
}
