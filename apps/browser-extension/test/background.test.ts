import { describe, expect, it } from "vitest";
import { browserInfo, startExtension } from "../src/background.ts";
import { popupStatus } from "../src/popup-protocol.ts";
import { FakeChrome } from "./fake-chrome.ts";

describe("the service worker", () => {
  it("names the browser from its brands", () => {
    expect(
      browserInfo(
        {
          userAgent: "",
          userAgentData: {
            brands: [
              { brand: "Not)A;Brand", version: "8" },
              { brand: "Chromium", version: "158" },
              { brand: "Google Chrome", version: "158" },
            ],
          },
        },
        "0.2.0",
      ),
    ).toEqual({ name: "Chrome", version: "158", extension: "0.2.0" });
    expect(
      browserInfo({ userAgent: "", userAgentData: { brands: [{ brand: "Brave", version: "1" }] } }, "x").name,
    ).toBe("Brave");
    expect(browserInfo({ userAgent: "Mozilla/5.0 Chrome/157.0.1 Safari" }, "x")).toEqual({
      name: "Chrome",
      version: "157",
      extension: "x",
    });
  });

  it("answers the popup: lending needs Rei connected, and taking back works on the current tab", async () => {
    const chrome = new FakeChrome();
    let listener: ((m: unknown, s: unknown, reply: (a: unknown) => void) => boolean | undefined) | undefined;
    const runtime = {
      id: "abcdefghijklmnop",
      getManifest: () => ({ version: "0.2.0" }),
      onMessage: { addListener: (l: typeof listener) => (listener = l) },
      onStartup: { addListener: () => undefined },
    };
    const sockets: { url: string }[] = [];
    const ext = startExtension(chrome.api, runtime as never, { name: "Chrome", version: "158", extension: "0.2.0" }, ((
      url: string,
    ) => {
      const s = { url, send: () => undefined, close: () => undefined, readyState: 0 };
      sockets.push(s);
      return s;
    }) as never);
    await new Promise((r) => setTimeout(r, 0));
    chrome.ownerTab("https://docs.example/", "Doc");
    expect((await ext.answer({ type: "status" })).state).toBe("unpaired");
    const lend = await ext.answer({ type: "lend" });
    expect(lend.error).toContain("Rei is not connected");
    expect(lend.tab).toBeNull();
    const reply = await new Promise((r) => listener!({ type: "status" }, {}, r));
    expect(reply).toMatchObject({ state: "unpaired", tab: null });
    expect((await ext.answer({ type: "takeBack" })).error).toBeNull();
    // The popup names its tab; Rei is not connected, so lending it fails the same way.
    expect((await ext.answer({ type: "lend", tabId: 12345 })).error).toContain("Rei is not connected");
    expect((await ext.answer({ type: "pair", code: "123456" })).state).toBe("connecting");
    expect(sockets[0]!.url).toBe("ws://127.0.0.1:47610/extension");
    expect((await ext.answer({ type: "unpair" })).state).toBe("unpaired");
  });

  it("words each state for the popup", () => {
    expect(popupStatus({ state: "connected", port: 1 }, "lent").text).toContain("Connected");
    expect(popupStatus({ state: "offline" }, undefined).text).toContain("not lending");
    expect(popupStatus({ state: "connecting" }, undefined).text).toContain("Connecting");
    expect(popupStatus({ state: "refused", reason: "Wrong code." }, undefined, "x")).toEqual({
      state: "refused",
      text: "Rei refused: Wrong code.",
      tab: null,
      error: "x",
    });
  });
});
