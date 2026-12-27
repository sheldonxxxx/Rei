import { describe, expect, it } from "vitest";
import { formatLocationCoords, formatLocationSummary, roundCoarse } from "./location.ts";

describe("location helpers", () => {
  it("rounds coarse coordinates to 2 decimals with at least 1 km accuracy", () => {
    const rounded = roundCoarse({
      latitude: 35.658034,
      longitude: 139.701636,
      accuracyMeters: 22,
      capturedAt: 1700000000000,
      precision: "fine",
    });
    expect(rounded).toEqual({
      latitude: 35.66,
      longitude: 139.7,
      accuracyMeters: 1000,
      capturedAt: 1700000000000,
      precision: "coarse",
    });
  });

  it("formats fine and coarse location labels", () => {
    expect(
      formatLocationSummary({
        latitude: 35.658034,
        longitude: 139.701636,
        accuracyMeters: 25,
        capturedAt: 1700000000000,
        precision: "fine",
      }),
    ).toBe("Location · ~25m");
    expect(
      formatLocationSummary({
        latitude: 35.66,
        longitude: 139.7,
        accuracyMeters: 1200,
        capturedAt: 1700000000000,
        precision: "coarse",
      }),
    ).toBe("Approx. location · ~1.2 km");
    expect(
      formatLocationCoords({
        latitude: 35.66,
        longitude: 139.7,
        accuracyMeters: 1000,
        capturedAt: 1700000000000,
        precision: "coarse",
      }),
    ).toBe("35.66, 139.70 (±1000m)");
  });
});
