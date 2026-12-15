import { describe, expect, it } from "vitest";
import { humanClickDelay, humanPointerPath, humanTypingDelays, minimumJerk } from "../src/browser/human-input.ts";

describe("human-paced input", () => {
  it("quantizes minimum-jerk Bezier pointer curves to integer CSS pixels ending exactly at the target", () => {
    const path = humanPointerPath({ x: 10.4, y: 20.6 }, { x: 240, y: 160 }, { random: () => 0.25 });
    expect(path.length).toBeGreaterThanOrEqual(3);
    expect(path[0]).toEqual({ x: 10, y: 21 });
    expect(path.at(-1)).toEqual({ x: 240, y: 160 });
    expect(path.slice(1, -1).length).toBeGreaterThanOrEqual(1);
    for (const point of path) {
      expect(Number.isInteger(point.x)).toBe(true);
      expect(Number.isInteger(point.y)).toBe(true);
    }
    // The Bezier bow leaves the straight line (minimum-jerk alone would be collinear).
    const cross = (p: { x: number; y: number }) => (p.x - 10) * (160 - 21) - (p.y - 21) * (240 - 10);
    expect(path.slice(1, -1).some((point) => Math.abs(cross(point)) > 0)).toBe(true);
    expect(humanPointerPath({ x: 5, y: 5 }, { x: 5, y: 5 })).toEqual([{ x: 5, y: 5 }]);
  });

  it("bounds path segments and gives zero-velocity endpoints", () => {
    const path = humanPointerPath({ x: 0, y: 0 }, { x: 1000, y: 0 }, { maxSteps: 6, curve: 0 });
    expect(path.length).toBe(7);
    expect(minimumJerk(0)).toBe(0);
    expect(minimumJerk(1)).toBe(1);
    expect(minimumJerk(0.5)).toBeCloseTo(0.5);
    expect(minimumJerk(2)).toBe(1);
  });

  it("varies per-character typing cadence within fixed bounds", () => {
    const delays = humanTypingDelays("Hello, world!", { random: () => 0.5, minMs: 20, maxMs: 100 });
    expect(delays).toHaveLength("Hello, world!".length);
    expect(delays.every((delay) => delay >= 20 && delay <= 100)).toBe(true);
    const low = humanTypingDelays("abc", { random: () => 0, minMs: 10, maxMs: 100 });
    const high = humanTypingDelays("abc", { random: () => 1, minMs: 10, maxMs: 100 });
    expect(high.every((delay, i) => delay >= low[i]!)).toBe(true);
    expect(humanClickDelay(() => 0.5)).toBeGreaterThanOrEqual(35);
  });
});
