// `tolerate` (util/log.ts): a step that may fail without harm resolves to undefined and leaves a debug line with the
// error's class and code, never its message.
import { describe, expect, it } from "vitest";
import { createLogger, tolerate } from "../src/util/log.ts";

const now = () => 0;

describe("tolerate", () => {
  it("resolves a failed step to undefined and logs its class and code at debug level", async () => {
    const lines: string[] = [];
    const log = createLogger((line) => lines.push(line), now);
    const failure = Object.assign(new Error("Target closed: secret detail"), { code: "TARGET_CLOSED" });
    const step = Promise.reject(failure).catch(tolerate(log, "browser.step_tolerated", { driver: "direct" }));
    expect(await step).toBeUndefined();
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({
        level: "debug",
        event: "browser.step_tolerated",
        driver: "direct",
        errorCode: "target_closed",
        errorClass: "Error",
      }),
    ]);
    expect(lines.join("")).not.toContain("secret detail");
  });

  it("writes nothing when the service log is above debug", async () => {
    const lines: string[] = [];
    const log = createLogger((line) => lines.push(line), now, "info");
    expect(await Promise.reject(new Error("gone")).catch(tolerate(log, "browser.step_tolerated"))).toBeUndefined();
    expect(lines).toEqual([]);
  });
});
