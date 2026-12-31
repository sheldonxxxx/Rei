import { expect, it } from "vitest";
import { ago } from "./time.ts";

it("never says that something was 0 years ago", () => {
  const now = Date.UTC(2026, 11, 31);
  const days = (n: number) => ago(now - n * 86_400_000, now);
  expect(days(359)).toBe("11 months ago");
  expect(days(360)).toBe("1 year ago");
  expect(days(364)).toBe("1 year ago");
  expect(days(365)).toBe("1 year ago");
  expect(days(730)).toBe("2 years ago");
});
