import { describe, expect, it } from "vitest";
import { CdpNetworkCapture, consoleFromBinding } from "../src/node/browser-inspection.ts";

describe("CdpNetworkCapture", () => {
  it("keeps request ids distinct across OOPIF sessions and records redirect duration", async () => {
    const entries: Parameters<ConstructorParameters<typeof CdpNetworkCapture>[0]["emit"]>[0][] = [];
    const capture = new CdpNetworkCapture({
      emit: (entry) => entries.push(entry),
      readBody: async () => ({ body: "ok", base64Encoded: false }),
    });
    capture.onEvent(
      "Network.requestWillBeSent",
      { requestId: "req-1", timestamp: 10, request: { url: "https://child-a.test/one", method: "GET" } },
      "child-a",
    );
    capture.onEvent(
      "Network.requestWillBeSent",
      { requestId: "req-1", timestamp: 20, request: { url: "https://child-b.test/two", method: "GET" } },
      "child-b",
    );
    capture.onEvent(
      "Network.responseReceived",
      {
        requestId: "req-1",
        timestamp: 10.1,
        response: { status: 200, statusText: "OK", mimeType: "text/plain", headers: {} },
      },
      "child-a",
    );
    capture.onEvent(
      "Network.loadingFinished",
      { requestId: "req-1", timestamp: 10.3, encodedDataLength: 5 },
      "child-a",
    );
    await expect.poll(() => entries.length).toBe(1);
    expect(entries[0]).toMatchObject({
      id: "req-1",
      url: "https://child-a.test/one",
      status: 200,
      durationMs: 300,
      responseBody: "ok",
    });
    capture.onEvent(
      "Network.loadingFinished",
      { requestId: "req-1", timestamp: 20.05, encodedDataLength: 4 },
      "child-b",
    );
    await expect.poll(() => entries.length).toBe(2);
    expect(entries[1]).toMatchObject({ url: "https://child-b.test/two", durationMs: 50 });

    capture.onEvent("Network.requestWillBeSent", {
      requestId: "redirect-1",
      timestamp: 30,
      request: { url: "https://redirect.test/a", method: "GET" },
    });
    capture.onEvent("Network.requestWillBeSent", {
      requestId: "redirect-1",
      timestamp: 30.25,
      request: { url: "https://redirect.test/b", method: "GET" },
      redirectResponse: { status: 302, statusText: "Found", headers: { Location: "/b" } },
    });
    expect(entries).toHaveLength(3);
    expect(entries[2]).toMatchObject({
      url: "https://redirect.test/a",
      status: 302,
      durationMs: 250,
    });
  });
});

describe("console binding payloads", () => {
  it("maps page hook payloads into redactable console entries", () => {
    expect(
      consoleFromBinding(
        JSON.stringify({
          source: "console",
          level: "warning",
          text: "slow request",
          url: "https://app.test/page",
          line: 12,
          at: 1_700_000_000_000,
        }),
        5,
      ),
    ).toEqual({
      level: "warning",
      text: "slow request",
      at: 1_700_000_000_000,
      source: "console",
      url: "https://app.test/page",
      line: 12,
    });
    expect(consoleFromBinding(JSON.stringify({ source: "exception", level: "error", text: "Error: boom" }), 9)).toEqual(
      { level: "error", text: "Error: boom", at: 9, source: "exception" },
    );
    expect(consoleFromBinding("not json", 1)).toBeUndefined();
    expect(consoleFromBinding(JSON.stringify({ level: "error", text: "" }), 1)).toBeUndefined();
  });
});
