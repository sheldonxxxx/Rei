import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../android/tools/version-code.sh", import.meta.url));
const code = (version: string) =>
  Number(execFileSync("bash", [script, version], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));

describe("the Android version code of a release", () => {
  it("rises from each pre-release to the next one and to the final release", () => {
    const order = [
      "0.3.1",
      "0.4.0-alpha.1",
      "0.4.0-alpha.2",
      "0.4.0-beta.1",
      "0.4.0-rc.1",
      "0.4.0-rc.2",
      "0.4.0",
      "0.4.1-rc.1",
      "0.4.1",
      "0.10.0",
      "1.0.0",
    ];
    const codes = order.map(code);
    expect(codes).toEqual([...codes].sort((a, b) => a - b));
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("is above every code that was shipped with the former formula", () => {
    // 0.3.1 went out as 301; no version can be lower than 0.0.1.
    expect(code("0.0.1")).toBeLessThan(301);
    expect(code("0.3.2-alpha.0")).toBeGreaterThan(301);
  });

  it("stays below the limit of Android and refuses what does not fit", () => {
    expect(code("2099.99.99")).toBeLessThanOrEqual(2_100_000_000);
    for (const version of [
      "2100.0.0",
      "1.100.0",
      "1.0.100",
      "0.0.0",
      "v1.0.0",
      "1.0",
      "1.0.0-rc.30",
      "1.0.0-rc.100",
      "1.0.0-rc-1",
    ])
      expect(() => code(version), version).toThrow();
  });
});
