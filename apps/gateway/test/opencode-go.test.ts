// A caller that is not the control plane (a pipeline, a script) may omit OpenCode Go's session header. The gateway
// fills one in, because Go answers 400 MissingSessionID otherwise, while a caller's own id is left alone.

import { OPENCODE_GO_BASE_URL } from "@rei/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Rig, startRig } from "./rig.ts";

describe("OpenCode Go proxy calls", () => {
  let rig: Rig;
  let goBase = "";
  const realFetch = globalThis.fetch.bind(globalThis);

  beforeAll(async () => {
    rig = await startRig({
      // Go's real host is not reachable from the test; its requests go to the rig's fake upstream instead.
      fetch: (input, init) => {
        const href = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
        return href.startsWith(OPENCODE_GO_BASE_URL)
          ? realFetch(goBase + href.slice(OPENCODE_GO_BASE_URL.length), init)
          : realFetch(input, init);
      },
    });
    goBase = rig.fake.url;
    const saved = await fetch(`${rig.base}/providers`, {
      method: "POST",
      headers: { authorization: `Bearer ${rig.standin}`, "content-type": "application/json" },
      body: JSON.stringify({
        id: "go-test",
        kind: "openai-compatible",
        name: "OpenCode Go",
        baseUrl: OPENCODE_GO_BASE_URL,
        apiKey: rig.access,
        models: ["chat-model"],
      }),
    });
    expect(saved.status).toBe(201);
  });
  afterAll(() => rig.stop());

  const call = (headers: Record<string, string> = {}) =>
    fetch(`${rig.base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rig.standin}`,
        "content-type": "application/json",
        "x-rei-provider-id": "go-test",
        ...headers,
      },
      body: JSON.stringify({
        model: "chat-model",
        stream: false,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

  it("adds a session id for a caller that sends none", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    await res.text();
    const rec = rig.fake.requests.at(-1)!;
    expect(rec.headers["x-opencode-session"]).toMatch(/^ses_[0-9a-f]{32}$/);
    expect(rec.headers.authorization).toBe(`Bearer ${rig.access}`);
  });

  it("keeps the session id a caller supplies", async () => {
    const res = await call({ "x-opencode-session": "ses_pipeline_conversation" });
    expect(res.status).toBe(200);
    await res.text();
    expect(rig.fake.requests.at(-1)?.headers["x-opencode-session"]).toBe("ses_pipeline_conversation");
  });
});
