import type { NotifyPayload, Trigger } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { DROP_AFTER_MS, PRESENCE_MS, RETRY_DELAYS_MS, RING_DROP_AFTER_MS } from "../src/notify/service.ts";
import { TakeoverStore } from "../src/store/takeovers.ts";
import type { TriggerFields } from "../src/triggers/spec.ts";
import { setProfile, todo, tool, waitPending } from "./helpers/approvals.ts";
import { type BrowserServer, startBrowserServer } from "./helpers/browser.ts";
import { until } from "./helpers/client.ts";
import { STANDIN, startSignedIn, startTestServer, type TestServer } from "./helpers/server.ts";
import { chat, childrenOf, detail, homeChat, say, settled } from "./helpers/sessions.ts";
import { callTool } from "./helpers/web.ts";

let server: (TestServer & { totpSecret: string }) | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

const rows = (s: TestServer, state = "pending") =>
  s.host.plane.store.db
    .all<{ request_id: string; session_id: string; payload: string }>(
      "SELECT request_id, session_id, payload FROM outbox WHERE kind = 'notify' AND state = ? ORDER BY id",
      state,
    )
    .map((r) => ({
      requestId: r.request_id,
      sessionId: r.session_id,
      payload: JSON.parse(r.payload) as NotifyPayload,
    }));

describe("fresh database schema", () => {
  it("makes the notification tables", async () => {
    server = await startSignedIn();
    const cols = (t: string) =>
      server!.host.plane.store.db.all<{ name: string }>(`PRAGMA table_info(${t})`).map((c) => c.name);
    expect(cols("push_subscriptions")).toEqual(
      expect.arrayContaining(["endpoint", "p256dh", "auth", "label", "created_at", "last_ok_at", "failures"]),
    );
    expect(cols("notification_settings")).toEqual(expect.arrayContaining(["app_url"]));
    expect(cols("notify_deliveries")).toEqual(
      expect.arrayContaining(["outbox_id", "destination", "state", "attempts", "next_attempt_at"]),
    );
  });
});

describe("notification events", () => {
  it("writes a deduplicated row, with the path of the session, in the transaction it announces", async () => {
    server = await startSignedIn();
    const store = server.host.plane.store;
    const input = { event: "trigger_report" as const, sessionId: "ses_x", title: "T", body: "a\n\n  b", dedupe: "k1" };
    store.tx(() => {
      store.queueNotify(input);
      store.queueNotify(input);
    });
    store.queueNotify(input);
    expect(rows(server)).toHaveLength(1);
    expect(rows(server)[0]!.payload).toEqual({
      event: "trigger_report",
      sessionId: "ses_x",
      title: "T",
      body: "a b",
      path: "#/s/ses_x",
    });
    // Rolled back with the thing it announces.
    expect(() =>
      store.tx(() => {
        store.queueNotify({ ...input, dedupe: "k2" });
        throw new Error("boom");
      }),
    ).toThrow();
    expect(rows(server)).toHaveLength(1);
    // Long bodies are cut.
    store.queueNotify({ ...input, dedupe: "k3", body: "x".repeat(500) });
    expect(rows(server)[1]!.payload.body.length).toBe(200);

    store.queueNotify({
      ...input,
      dedupe: "k4",
      bodyIsMarkdown: true,
      body: `## Status\n\n- **[Report](https://example.com/${"path".repeat(100)})**\n  - *Reviewed*\n\n`,
    });
    expect(rows(server)[2]!.payload.body).toBe("Status Report Reviewed");
  });

  it("approval: when an approval becomes pending, once", async () => {
    server = await startSignedIn();
    const id = await chat(server);
    await setProfile(server, id, "standard");
    await setProfile(server, id, "strict");
    await say(server, id, todo("milk"));
    const [ap] = await waitPending(server, id);
    const list = rows(server);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ requestId: `notify:approval:${ap!.id}`, sessionId: id });
    expect(list[0]!.payload).toMatchObject({
      event: "approval",
      title: "Needs your approval",
      body: ap!.summary,
      path: `#/s/${id}`,
    });
    // The second prompt queues while the first approval is pending.
    await say(server, id, todo("milk"));
    expect(rows(server)).toHaveLength(1);
  });

  it("session_done: when a spawned session's report is delivered to its parent", async () => {
    server = await startSignedIn();
    const parent = homeChat(server);
    await say(server, parent, "[spawn: small job]");
    const child = await until(async () => (await childrenOf(server!, parent))[0], 10_000, "the child");
    await settled(server, child.id, 1);
    const done = await until(
      () => rows(server!).find((r) => r.payload.event === "session_done" && r.requestId.endsWith(":reply")),
      10_000,
      "the session_done row",
    );
    expect(done.payload).toMatchObject({
      event: "session_done",
      sessionId: parent,
      title: child.title,
      path: `#/s/${parent}`,
    });
    expect(done.payload.body.length).toBeGreaterThan(0);
    // It points at the report's message in the parent chat, which the parent's transcript shows under that id.
    expect(done.payload.messageId).toMatch(/^a:/);
    const id = done.payload.messageId;
    await until(async () => (await detail(server!, parent)).messages.some((m) => m.id === id), 10_000, "that message");
    expect(done.requestId).toMatch(/^notify:session_done:report:/);
    // The parent's own reply to you is a separate notification, and the report's is told once.
    expect(
      rows(server).filter((r) => r.payload.event === "session_done" && r.requestId.endsWith(":reply")),
    ).toHaveLength(1);
  });

  it("session_done: when a chat of yours finishes a reply, kept only if you were away", async () => {
    server = await startSignedIn();
    const id = await chat(server);
    await say(server, id, "hello");
    const done = await until(
      () => rows(server!).find((r) => r.payload.event === "session_done"),
      10_000,
      "the session_done row",
    );
    expect(done.sessionId).toBe(id);
    expect(done.requestId).toMatch(/^notify:session_done:.*:chat$/);
    expect(done.payload.messageId).toMatch(/^a:/);
    expect(done.payload.body.length).toBeGreaterThan(0);
    expect(rows(server).filter((r) => r.payload.event === "session_done")).toHaveLength(1);
  });

  describe("triggers", () => {
    const plane = () => server!.host.plane;
    const T = () => plane().triggers;
    const home = () => plane().store.agents.getAgent(plane().store.agents.defaultAgentId()!)!.homeSessionId;
    let n = 0;
    const make = (over: Partial<TriggerFields>): Trigger =>
      T().store.create({
        agentId: plane().store.agents.defaultAgentId()!,
        createdBySessionId: null,
        fields: {
          name: `Trigger ${++n}`,
          start: { kind: "schedule", schedule: { kind: "daily", times: ["09:00"], timeZone: "UTC" } },
          action: { kind: "prompt", prompt: "hello" },
          landing: "new",
          report: "on_change",
          hideInList: true,
          latenessMinutes: 120,
          catchUp: "once",
          overlap: "skip",
          profile: "standard",
          allow: [],
          ...over,
        },
      });
    const fireAt = (t: Trigger): void => T().scheduler.tick(T().store.row(t.id)!.next_fire_at! + 60_000);

    it("trigger_report: a report line", async () => {
      server = await startSignedIn();
      const t = make({ action: { kind: "notify", message: "Water the plants" } });
      fireAt(t);
      const list = rows(server).filter((r) => r.payload.event === "trigger_report");
      expect(list).toHaveLength(1);
      expect(list[0]!.payload).toMatchObject({
        title: t.name,
        body: "Water the plants",
        sessionId: home(),
        path: `#/s/${home()}`,
      });
      expect(list[0]!.payload.messageId).toMatch(/^t:/);
    });

    it("gives two reminders from one agent distinct messageIds matching the home transcript", async () => {
      server = await startSignedIn();
      const t = make({ action: { kind: "notify", message: "Reminder one" } });
      fireAt(t);
      fireAt(t);
      const list = rows(server).filter((r) => r.payload.event === "trigger_report");
      expect(list).toHaveLength(2);
      const ids = list.map((r) => r.payload.messageId);
      expect(ids[0]).toMatch(/^t:/);
      expect(ids[1]).toMatch(/^t:/);
      expect(ids[0]).not.toBe(ids[1]);
      const homeDetail = await detail(server, home());
      const triggerIds = homeDetail.messages.filter((m) => m.role === "trigger").map((m) => m.id);
      for (const id of ids) expect(triggerIds).toContain(id);
    });

    const triggerRunDone = (t: Trigger) =>
      until(
        () => {
          const status = plane().store.db.get<{ status: string }>(
            "SELECT status FROM trigger_runs WHERE trigger_id = ? ORDER BY created_at DESC LIMIT 1",
            t.id,
          )?.status;
          return status !== undefined && status !== "running" && status !== "queued";
        },
        10_000,
        "the trigger run to finish",
      );

    it("report never: the run is told on its own session like any chat, and not through the home chat", async () => {
      server = await startSignedIn();
      const t = make({ report: "never", hideInList: false });
      fireAt(t);
      const row = await until(
        () => rows(server!).find((r) => r.payload.event === "session_done"),
        10_000,
        "the session_done row",
      );
      expect(row.sessionId).not.toBe(home());
      expect(row.requestId).toMatch(/^notify:session_done:.*:chat$/);
      expect(row.payload).toMatchObject({ title: t.name, path: `#/s/${row.sessionId}` });
      expect(row.payload.body.length).toBeGreaterThan(0);
      await triggerRunDone(t);
      expect(rows(server).filter((r) => r.payload.event === "session_done")).toHaveLength(1);
      expect(rows(server).filter((r) => r.payload.event === "trigger_report")).toHaveLength(0);
    });

    it("report on_change with nothing to report is silent: the run's own session does not tell you", async () => {
      server = await startSignedIn();
      const t = make({ report: "on_change", hideInList: true });
      fireAt(t);
      await triggerRunDone(t);
      expect(rows(server)).toHaveLength(0);
    });

    it("report never: a failed run is told on its own session, once", async () => {
      server = await startSignedIn();
      const t = make({ report: "never", hideInList: false, action: { kind: "skill", skill: "gone" } });
      fireAt(t);
      await T().runner.idle();
      const failed = await until(
        () => rows(server!).find((r) => r.payload.event === "trigger_failed"),
        10_000,
        "the trigger_failed row",
      );
      expect(failed.requestId).toMatch(/^notify:trigger_failed:.*:chat$/);
      expect(failed.payload).toMatchObject({ title: t.name });
      expect(failed.payload.body).toContain("gone");
      expect(rows(server).filter((r) => r.payload.event === "trigger_failed")).toHaveLength(1);
    });

    it("trigger_failed, then trigger_paused after three failures in a row", async () => {
      server = await startSignedIn();
      const t = make({ action: { kind: "skill", skill: "gone" } });
      for (let i = 0; i < 3; i++) fireAt(t);
      await T().runner.idle();
      await settled(server, home(), 4);
      const failed = rows(server).filter((r) => r.payload.event === "trigger_failed");
      expect(failed).toHaveLength(3);
      expect(failed[0]!.payload).toMatchObject({ title: t.name, sessionId: home() });
      expect(failed[0]!.payload.body).toContain("gone");
      const paused = rows(server).filter((r) => r.payload.event === "trigger_paused");
      expect(paused).toHaveLength(1);
      expect(paused[0]!.payload).toMatchObject({ title: t.name });
      expect(paused[0]!.payload.body).toContain("Paused");
    });
  });
});

describe("takeover event", () => {
  let browser: BrowserServer | undefined;
  afterEach(async () => {
    await browser?.destroy();
    browser = undefined;
  });
  it("is written when the agent asks, with the reason", async () => {
    browser = await startBrowserServer({ config: { browser: { mode: "cdp", cdpUrl: "http://fake:9223" } } });
    const id = await chat(browser);
    await callTool(browser, id, "browser_open", { url: "https://bank.example/login" });
    await callTool(browser, id, "browser_takeover", { reason: "Sign in to the bank" });
    await callTool(browser, id, "browser_takeover", { reason: "again" });
    const list = rows(browser).filter((r) => r.payload.event === "takeover");
    expect(list).toHaveLength(1);
    expect(list[0]!.payload).toMatchObject({
      title: "Needs you in the browser",
      body: "Sign in to the bank",
      sessionId: id,
      path: `#/s/${id}`,
    });
    // Taking over by yourself does not notify you.
    const own = await chat(browser);
    await callTool(browser, own, "browser_open", { url: "https://bank.example/login" });
    expect((await browser.client.post(`/api/sessions/${own}/browser/takeover`, {})).status).toBe(200);
    expect(rows(browser).filter((r) => r.payload.event === "takeover")).toHaveLength(1);
  });
});

// ---- the worker and the API, against a fake gateway ----------------------------------------------------------------

interface Call {
  method: string;
  path: string;
  body: any;
  auth: string | null;
}
class FakeNotifyGateway {
  calls: Call[] = [];
  down = false;
  pushResult: (endpoint: string) => unknown = () => ({ ok: true });
  fetch: typeof fetch = async (input, init) => {
    if (this.down) throw new TypeError("fetch failed");
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.calls.push({
      method: init?.method ?? "GET",
      path: url.pathname,
      body,
      auth: new Headers(init?.headers).get("authorization"),
    });
    const json = (value: unknown, status = 200) => Response.json(value, { status });
    if (url.pathname === "/notify/webpush/key") return json({ publicKey: "BPublicKey" });
    if (url.pathname === "/notify/webpush/send") return json(this.pushResult(body.subscription.endpoint));
    if (url.pathname === "/notify/fcm/send") return json(this.pushResult(body.token));
    return json({ error: { code: "not_found", message: "no" } }, 404);
  };
  sent(path: string): Call[] {
    return this.calls.filter((c) => c.path === path);
  }
}

const sub = (n: number) => ({
  subscription: {
    endpoint: `https://fcm.googleapis.com/fcm/send/dev${n}`,
    keys: {
      p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
      auth: "tBHItJI5svbpez7KI4CCXg",
    },
  },
  label: `Device ${n}`,
});

async function start(gw: FakeNotifyGateway) {
  server = await startSignedIn({ gatewayUrl: "http://gateway.test", fetchImpl: gw.fetch });
  // A push's time to live, the retry times and the presence limit are all counted from this clock.
  server.clock.freeze();
  return server;
}
const queue = (
  s: TestServer,
  over: Partial<{
    event: NotifyPayload["event"];
    messageId: string;
    title: string;
    body: string;
    dedupe: string;
    ring: boolean;
  }> = {},
) => {
  const store = s.host.plane.store;
  store.tx(() =>
    store.queueNotify({
      event: "trigger_report",
      sessionId: "ses_abc",
      title: "Morning brief",
      body: "3 things to look at",
      dedupe: crypto.randomUUID(),
      ...over,
    }),
  );
};
const deliver = (s: TestServer) => s.host.plane.notifications.deliver();
const state = (s: TestServer, id: string) =>
  s.host.plane.store.db.get<{ state: string }>("SELECT state FROM outbox WHERE request_id = ?", id)?.state;
const restartNotify = async (
  s: TestServer & { totpSecret: string },
  gw: FakeNotifyGateway,
): Promise<TestServer & { totpSecret: string }> => {
  const { dir, clock } = s;
  const cookie = s.client.cookie;
  await s.stop();
  const next = await startTestServer({ dir, clock, gatewayUrl: "http://gateway.test", fetchImpl: gw.fetch });
  next.client.cookie = cookie;
  server = Object.assign(next, { totpSecret: s.totpSecret });
  return server;
};

describe("Firebase delivery", () => {
  it("sends a readable preview of a Markdown chat reply to Android", async () => {
    const gw = new FakeNotifyGateway();
    server = await startSignedIn({
      gatewayUrl: "http://gateway.test",
      fetchImpl: gw.fetch,
      config: { mode: "faux", fcmEnabled: true },
    });
    const channel = await server.client.post("/api/devices/current/channels", {
      kind: "fcm",
      token: "test-android-token",
    });
    expect(channel.status).toBe(200);
    const id = await chat(server);
    const sent = await say(server, id, "[md]");
    expect(sent.status).toBe(200);
    const push = await until(() => gw.sent("/notify/fcm/send")[0]?.body, 10_000, "the chat reply push to Android");
    expect(push).toMatchObject({
      token: "test-android-token",
      urgency: "high",
      data: {
        sessionId: id,
        event: "session_done",
        body: expect.stringContaining(
          "Pi Durable sessions and how a reply is made. How a turn runs The PWA posts your message with a requestId.",
        ),
      },
    });
    expect(push.data.body).not.toMatch(/[#*`]|\b1\./);
    const history = await detail(server, id);
    expect(history.messages.find((item) => item.role === "assistant")?.text).toContain("**Pi Durable**");
  });

  it("registers and rotates the Android channel, redacts previews, and retires an unregistered token", async () => {
    const gw = new FakeNotifyGateway();
    server = await startSignedIn({
      gatewayUrl: "http://gateway.test",
      fetchImpl: gw.fetch,
      config: { fcmEnabled: true },
    });
    const s = server;
    const device = (await s.client.get("/api/auth/state")).body.deviceId;
    const path = "/api/devices/current/channels";
    const initial = await s.client.post(path, { kind: "fcm", token: "test-initial-token" });
    expect(initial.body.channel).toMatchObject({ kind: "fcm", state: "active" });
    const rotated = await s.client.post(path, { kind: "fcm", token: "test-current-token" });
    const channels = s.host.plane.notifications.channels(device);
    expect(channels.map((channel) => channel.id)).toEqual([rotated.body.channel.id]);
    await s.client.call("PUT", "/api/notifications/preview", { body: { preview: false } });
    queue(s, { messageId: "message-for-notification", body: "private preview" });
    await deliver(s);
    expect(gw.sent("/notify/fcm/send").map((call) => call.body)).toMatchObject([
      {
        token: "test-current-token",
        urgency: "high",
        data: {
          deviceId: device,
          sessionId: "ses_abc",
          messageId: "message-for-notification",
          body: "A scheduled task has a report.",
        },
      },
    ]);
    gw.pushResult = () => ({ ok: false, gone: true, status: 404 });
    queue(s);
    await deliver(s);
    expect(s.host.plane.notifications.channels(device)).toEqual([]);
  });

  it("delivers ringing reminder triggers and agent ring calls with data.ring, high urgency, and bypasses active presence", async () => {
    const gw = new FakeNotifyGateway();
    server = await startSignedIn({
      gatewayUrl: "http://gateway.test",
      fetchImpl: gw.fetch,
      config: { mode: "faux", fcmEnabled: true },
    });
    const s = server;
    await s.client.post("/api/devices/current/channels", { kind: "fcm", token: "phone-token" });
    await s.client.post("/api/devices/current/presence", { visible: true });

    // Reminder trigger with ring: true bypasses presence and sets ring: "1" + urgency: "high".
    const T = s.host.plane.triggers;
    const t = T.store.create({
      agentId: s.host.plane.store.agents.defaultAgentId()!,
      createdBySessionId: null,
      fields: {
        name: "Take meds",
        start: { kind: "schedule", schedule: { kind: "daily", times: ["09:00"], timeZone: "UTC" } },
        action: { kind: "notify", message: "Time for meds", ring: true },
        landing: "new",
        report: "on_change",
        hideInList: true,
        latenessMinutes: 120,
        catchUp: "once",
        overlap: "skip",
        profile: "standard",
        allow: [],
      },
    });
    T.scheduler.tick(T.store.row(t.id)!.next_fire_at! + 60_000);
    await deliver(s);
    const reminderSend = await until(
      () => gw.sent("/notify/fcm/send").find((c) => c.body.data.title === "Take meds"),
      10_000,
      "ring reminder FCM send",
    );
    expect(reminderSend.body).toMatchObject({
      token: "phone-token",
      urgency: "high",
      data: {
        event: "trigger_report",
        title: "Take meds",
        body: "Time for meds",
        ring: "1",
      },
    });

    // Non-ringing notification stays held while the device is visible.
    queue(s, { title: "Quiet note", body: "Not urgent" });
    await deliver(s);
    expect(gw.sent("/notify/fcm/send").some((c) => c.body.data.title === "Quiet note")).toBe(false);

    // Agent ring tool queues event: "ring" with ring: true, deduplicates by callId, and respects hidden previews.
    const id = await chat(s);
    await say(s, id, tool("ring", { message: "Server disk is full", title: "Disk alert" }));
    const ringSend = await until(
      () => gw.sent("/notify/fcm/send").find((c) => c.body.data.event === "ring"),
      10_000,
      "agent ring FCM send",
    );
    expect(ringSend.body).toMatchObject({
      token: "phone-token",
      urgency: "high",
      data: {
        event: "ring",
        sessionId: id,
        title: "Disk alert",
        body: "Server disk is full",
        ring: "1",
      },
    });
    expect(gw.sent("/notify/fcm/send").filter((c) => c.body.data.event === "ring")).toHaveLength(1);

    // Empty message is refused by the ring tool.
    await say(s, id, tool("ring", { message: "   " }));
    await settled(s, id, 2);
    expect(gw.sent("/notify/fcm/send").filter((c) => c.body.data.event === "ring")).toHaveLength(1);

    // Hidden previews redact the ring body.
    await s.client.call("PUT", "/api/notifications/preview", { body: { preview: false } });
    s.host.plane.store.tx(() =>
      s.host.plane.store.queueNotify({
        event: "ring",
        sessionId: id,
        title: "Private ring",
        body: "Secret ring details",
        ring: true,
        dedupe: "ring-priv-2",
      }),
    );
    await deliver(s);
    const hiddenSend = gw.sent("/notify/fcm/send").find((c) => c.body.data.title === "Private ring");
    expect(hiddenSend?.body.data).toMatchObject({
      event: "ring",
      body: "Rei is trying to reach you with an urgent alert.",
      ring: "1",
    });

    // A title the agent wrote for the alert is as private as its text: the chat's name stands in.
    await say(s, id, tool("ring", { message: "Results are in", title: "Biopsy result arrived" }));
    const own = await until(
      () => gw.sent("/notify/fcm/send").filter((c) => c.body.data.event === "ring")[2],
      10_000,
      "the hidden agent ring",
    );
    expect(own.body.data.title).toBe((await detail(s, id)).session.title);
    expect(JSON.stringify(own.body)).not.toMatch(/Biopsy|Results are in/);
  });
});

describe("the App API", () => {
  it("needs a session, and the CSRF header on writes", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    const all = [
      ["GET", "/api/push/key"],
      ["GET", "/api/notifications"],
      ["POST", "/api/presence"],
      ["POST", "/api/push/subscriptions"],
      ["DELETE", "/api/push/subscriptions"],
      ["PUT", "/api/notifications/preview"],
      ["GET", "/api/devices/current/notifications"],
      ["PUT", "/api/devices/current/notifications"],
      ["POST", "/api/notifications/test"],
    ] as const;
    for (const [m, p] of all)
      expect(
        (await s.client.call(m, p, { cookie: false, ...(m === "GET" ? {} : { body: {} }) })).status,
        `${m} ${p}`,
      ).toBe(401);
    for (const [m, p] of all.filter(([m]) => m !== "GET")) {
      const r = await s.client.call(m, p, { csrf: false, body: {} });
      expect(r.status, `${m} ${p}`).toBe(403);
      expect(r.body.error.code).toBe("csrf");
    }
    expect(gw.calls).toHaveLength(0);
  });

  it("gives the push key from the gateway, with the stand-in", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    const r = await s.client.get("/api/push/key");
    expect(r.body).toEqual({ publicKey: "BPublicKey" });
    expect(gw.calls[0]).toMatchObject({ method: "GET", path: "/notify/webpush/key", auth: `Bearer ${STANDIN}` });
  });

  it("says so when there is no gateway", async () => {
    server = await startSignedIn();
    const r = await server.client.get("/api/push/key");
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe("gateway_unavailable");
  });

  it("subscribes (upsert by endpoint), counts devices, unsubscribes, and records the app origin", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    expect(
      (await s.client.post("/api/push/subscriptions", sub(1), { headers: { origin: "https://ai.example.com" } }))
        .status,
    ).toBe(204);
    expect((await s.client.post("/api/push/subscriptions", { ...sub(1), label: "iPhone · Safari" })).status).toBe(204);
    expect((await s.client.post("/api/push/subscriptions", sub(2))).status).toBe(204);
    expect((await s.client.get("/api/notifications")).body).toEqual({
      devices: 2,
      preview: true,
    });
    const db = s.host.plane.store.db;
    expect(
      db.get<{ label: string }>(
        "SELECT label FROM push_subscriptions WHERE endpoint = ?",
        sub(1).subscription.endpoint,
      )!.label,
    ).toBe("iPhone · Safari");
    expect(db.get<{ app_url: string | null }>("SELECT app_url FROM notification_settings")!.app_url).toBe(
      "https://ai.example.com",
    );
    expect(
      (await s.client.call("DELETE", "/api/push/subscriptions", { body: { endpoint: sub(1).subscription.endpoint } }))
        .status,
    ).toBe(204);
    expect((await s.client.get("/api/notifications")).body.devices).toBe(1);
  });

  it("validates subscriptions and presence", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    for (const body of [
      {},
      { ...sub(1), label: "" },
      { subscription: { endpoint: "http://insecure.example/x", keys: sub(1).subscription.keys }, label: "x" },
      {
        subscription: { endpoint: sub(1).subscription.endpoint, keys: { p256dh: "not base64!", auth: "abc" } },
        label: "x",
      },
      { subscription: { endpoint: sub(1).subscription.endpoint }, label: "x" },
    ]) {
      const r = await s.client.post("/api/push/subscriptions", body);
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe("bad_request");
    }
    expect((await s.client.call("DELETE", "/api/push/subscriptions", { body: {} })).status).toBe(400);
    expect((await s.client.post("/api/presence", { visible: "yes" })).status).toBe(400);
    expect((await s.client.post("/api/presence", { visible: true })).status).toBe(204);
  });

  it("sends a test to every subscribed device, and says when none are configured", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    const none = await s.client.post("/api/notifications/test", {});
    expect(none.status).toBe(400);
    expect(none.body.error.code).toBe("no_destinations");
    await s.client.post("/api/push/subscriptions", sub(1));
    expect((await s.client.post("/api/notifications/test", {})).status).toBe(204);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(1);
    expect(JSON.parse(gw.sent("/notify/webpush/send")[0]!.body.payload)).toMatchObject({ title: "Rei" });
    // Not through the outbox, and presence does not hold it back.
    expect(rows(s)).toHaveLength(0);
    await s.client.post("/api/presence", { visible: true });
    expect((await s.client.post("/api/notifications/test", {})).status).toBe(204);
  });
});

describe("what a device receives", () => {
  const settings = "/api/devices/current/notifications";
  const allOn = {
    approvals: true,
    takeovers: true,
    replies: true,
    trigger_results: true,
    trigger_problems: true,
    backups: true,
  };

  it("starts with every category on, and changes only the ones named", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    expect((await s.client.get(settings)).body).toEqual({ categories: allOn });
    const off = await s.client.call("PUT", settings, { body: { categories: { replies: false, backups: false } } });
    expect(off.body).toEqual({ categories: { ...allOn, replies: false, backups: false } });
    const back = await s.client.call("PUT", settings, { body: { categories: { replies: true } } });
    expect(back.body).toEqual({ categories: { ...allOn, backups: false } });
    expect((await s.client.get(settings)).body).toEqual(back.body);
    expect((await s.client.call("PUT", settings, { body: { categories: { replies: "no" } } })).status).toBe(400);
    expect((await s.client.call("PUT", settings, { body: {} })).status).toBe(400);
  });

  it("never sends a category the device turned off, on any of its channels, and sends it again once back on", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    await s.client.post("/api/devices/current/channels", { kind: "webpush", subscription: sub(1).subscription });
    await s.client.call("PUT", settings, { body: { categories: { trigger_results: false, trigger_problems: false } } });
    queue(s, { event: "trigger_report" });
    queue(s, { event: "trigger_failed" });
    queue(s, { event: "trigger_paused" });
    queue(s, { event: "approval", title: "Needs your approval" });
    await deliver(s);
    const sent = () => gw.sent("/notify/webpush/send").map((c) => JSON.parse(c.body.payload).event);
    expect(sent()).toEqual(["approval"]);
    // The skipped rows are finished, not held for later.
    expect(rows(s)).toHaveLength(0);
    await s.client.call("PUT", settings, { body: { categories: { trigger_results: true } } });
    queue(s, { event: "trigger_report" });
    queue(s, { event: "trigger_failed" });
    await deliver(s);
    expect(sent()).toEqual(["approval", "trigger_report"]);
  });

  it("drops a reply you were there to see, but still sends what needs you once you step away", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    await s.client.post("/api/push/subscriptions", sub(1));
    await s.client.post("/api/presence", { visible: true });
    queue(s, { event: "session_done", dedupe: "run1:chat" });
    queue(s, { event: "approval", title: "Needs your approval" });
    await deliver(s);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(0);
    s.clock.advance(PRESENCE_MS + 1_000);
    await deliver(s);
    expect(gw.sent("/notify/webpush/send").map((c) => JSON.parse(c.body.payload).event)).toEqual(["approval"]);
    expect(state(s, "notify:session_done:run1:chat")).toBe("dropped");
    // One that happened while you were away is sent.
    queue(s, { event: "session_done", dedupe: "run2:chat" });
    await deliver(s);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(2);
  });

  it("forgets a device's choices when it is revoked", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    const device = (await s.client.get("/api/auth/state")).body.deviceId;
    await s.client.call("PUT", settings, { body: { categories: { backups: false } } });
    const count = () =>
      s.host.plane.store.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM device_notification_muted WHERE device_id = ?",
        device,
      )!.n;
    expect(count()).toBe(1);
    s.host.plane.notifications.removeDevice(device);
    expect(count()).toBe(0);
  });
});

describe("delivery", () => {
  it("sends notifications to every subscribed device", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    await s.client.post("/api/push/subscriptions", sub(1), { headers: { origin: "https://ai.example.com" } });
    await s.client.post("/api/push/subscriptions", sub(2));
    queue(s, { event: "approval", title: "Needs your approval", body: "Send an email to Sam" });
    await deliver(s);
    const pushes = gw.sent("/notify/webpush/send");
    expect(pushes.map((c) => c.body.subscription.endpoint).sort()).toEqual([
      sub(1).subscription.endpoint,
      sub(2).subscription.endpoint,
    ]);
    expect(JSON.parse(pushes[0]!.body.payload)).toEqual({
      event: "approval",
      sessionId: "ses_abc",
      title: "Needs your approval",
      body: "Send an email to Sam",
      path: "#/s/ses_abc",
    });
    expect(pushes[0]!.body).toMatchObject({ urgency: "high", ttl: 86_400 });
    expect(rows(s)).toHaveLength(0);
    expect(rows(s, "delivered")).toHaveLength(1);

    queue(s, { event: "trigger_failed", title: "Morning brief", body: "Couldn't read the calendar" });
    await deliver(s);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(4);
    // A notification never carries a way to decide anything.
    for (const c of gw.calls) expect(JSON.stringify(c.body ?? "")).not.toMatch(/approve|deny|actions/i);
  });

  it("hides previews in push payloads when asked", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    await s.client.post("/api/devices/current/channels", { kind: "webpush", subscription: sub(1).subscription });
    await s.client.post("/api/devices/current/channels", { kind: "apns", token: "apns-token" });
    expect((await s.client.call("PUT", "/api/notifications/preview", { body: { preview: "no" } })).status).toBe(400);
    const off = await s.client.call("PUT", "/api/notifications/preview", { body: { preview: false } });
    expect(off.body.preview).toBe(false);
    queue(s, { event: "approval", title: "Needs your approval", body: "Send an email to Sam" });
    await deliver(s);
    const pushes = gw.sent("/notify/webpush/send");
    // Only the Web Push channel is sent to: an APNs channel has no adapter yet.
    expect(pushes).toHaveLength(1);
    expect(JSON.parse(pushes[0]!.body.payload)).toMatchObject({
      title: "Needs your approval",
      body: "An agent is waiting for your approval.",
    });
    expect(JSON.stringify(gw.calls)).not.toContain("Send an email");

    await s.client.call("PUT", "/api/notifications/preview", { body: { preview: true } });
    queue(s, { event: "trigger_report", title: "Brief", body: "Three meetings today", dedupe: "k2" });
    await deliver(s);
    expect(gw.sent("/notify/webpush/send")[1]!.body).toMatchObject({ urgency: "normal" });
    expect(JSON.parse(gw.sent("/notify/webpush/send")[1]!.body.payload).body).toBe("Three meetings today");
  });

  it("with nothing to send to, the row is simply done", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    queue(s);
    await deliver(s);
    expect(rows(s)).toHaveLength(0);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(0);
  });

  it("retries after 1 minute, 5 minutes and 30 minutes, only to the destination that failed, then gives up", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    await s.client.post("/api/push/subscriptions", sub(1));
    gw.pushResult = () => ({ ok: false, gone: false, status: 503 });
    queue(s);
    await deliver(s);
    const pushes = () => gw.sent("/notify/webpush/send").length;
    expect(pushes()).toBe(1);
    expect(rows(s)).toHaveLength(1);
    for (const [i, delay] of RETRY_DELAYS_MS.entries()) {
      s.clock.advance(delay - 1_000);
      await deliver(s);
      expect(pushes(), `before retry ${i + 1}`).toBe(i + 1);
      s.clock.advance(1_000);
      await deliver(s);
      expect(pushes(), `retry ${i + 1}`).toBe(i + 2);
    }
    // Four failures: that destination is given up on, and the row is finished.
    expect(rows(s)).toHaveLength(0);
    s.clock.advance(3_600_000);
    await deliver(s);
    expect(pushes()).toBe(4);
  });

  it("drops a notification that is more than 24 hours old", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    await s.client.post("/api/push/subscriptions", sub(1));
    gw.pushResult = () => ({ ok: false, gone: false, status: 500 });
    queue(s, { dedupe: "old" });
    await deliver(s);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(1);
    s.clock.advance(DROP_AFTER_MS + 1_000);
    await deliver(s);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(1);
    expect(state(s, "notify:trigger_report:old")).toBe("dropped");
  });

  it("holds everything back while a window is visible, and sends once it has not been seen for 90 seconds", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    await s.client.post("/api/push/subscriptions", sub(1));
    await s.client.post("/api/presence", { visible: true });
    queue(s);
    await deliver(s);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(0);
    s.clock.advance(PRESENCE_MS - 1_000);
    await deliver(s);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(0);
    s.clock.advance(2_000);
    await deliver(s);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(1);
    // A window that says it is hidden releases at once.
    await s.client.post("/api/presence", { visible: true });
    queue(s);
    await deliver(s);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(1);
    await s.client.post("/api/presence", { visible: false });
    await deliver(s);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(2);
  });

  it("keeps held notifications held across a restart while the device is still active", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    await s.client.post("/api/push/subscriptions", sub(1));
    await s.client.post("/api/presence", { visible: true });
    queue(s, { event: "approval", title: "Needs your approval" });
    await deliver(s);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(0);

    const next = await restartNotify(s, gw);
    await deliver(next);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(0);
    expect(rows(next)).toHaveLength(1);

    await next.client.post("/api/devices/current/presence", { visible: false });
    await deliver(next);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(1);
    expect(rows(next)).toHaveLength(0);
  });

  it("drops pending approval notifications once decided, expired, or cancelled", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    await s.client.post("/api/push/subscriptions", sub(1));
    await s.client.post("/api/presence", { visible: true });

    const id = await chat(s);
    const session = s.host.plane.store.sessions.getSessionRow(id)!;
    const makeApproval = (hash: string) =>
      s.host.plane.approvals.findOrCreate({
        session,
        runId: null,
        assignedBy: null,
        tool: "demo_send",
        args: { hash },
        argsHash: hash,
        connector: "demo",
        operation: "send",
        actionClass: "send",
        destination: "sam",
        summary: `Send ${hash}`,
        argsPreview: "{}",
        taint: [],
        lengths: ["once"],
        ttlMs: 60_000,
      }).approval;

    const approved = makeApproval("h-approve");
    expect(state(s, `notify:approval:${approved.id}`)).toBe("pending");
    s.host.plane.approvals.approve(approved.id, { length: "once" }, 60_000);
    expect(state(s, `notify:approval:${approved.id}`)).toBe("dropped");

    const denied = makeApproval("h-deny");
    expect(state(s, `notify:approval:${denied.id}`)).toBe("pending");
    s.host.plane.approvals.deny(denied.id);
    expect(state(s, `notify:approval:${denied.id}`)).toBe("dropped");

    const expired = makeApproval("h-expire");
    expect(state(s, `notify:approval:${expired.id}`)).toBe("pending");
    s.clock.advance(24 * 3_600_000);
    s.host.plane.approvals.expireDue();
    expect(state(s, `notify:approval:${expired.id}`)).toBe("dropped");

    // Pre-existing decided approval whose outbox row stayed pending is dropped defensively before delivery.
    const stale = makeApproval("h-stale");
    s.host.plane.store.db.run("UPDATE approvals SET status = 'cancelled' WHERE id = ?", stale.id);
    await s.client.post("/api/presence", { visible: false });
    await deliver(s);
    expect(state(s, `notify:approval:${stale.id}`)).toBe("dropped");
    expect(gw.sent("/notify/webpush/send")).toHaveLength(0);
  });

  it("drops a grouped approval notification only once every item in the group is decided", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    await s.client.post("/api/push/subscriptions", sub(1));
    await s.client.post("/api/presence", { visible: true });

    const id = await chat(s);
    const session = s.host.plane.store.sessions.getSessionRow(id)!;
    const base = {
      session,
      runId: null,
      assignedBy: null,
      tool: "demo_read",
      args: {},
      connector: "demo",
      operation: "read",
      actionClass: "read_external" as const,
      destination: null,
      summary: "Read item",
      argsPreview: "{}",
      taint: [] as const,
      lengths: ["once"] as const,
      ttlMs: 60_000,
    };
    const grp = s.host.plane.approvals.createGroup("grp_notify_test", [
      { ...base, callId: "c1", argsHash: "h1" },
      { ...base, callId: "c2", argsHash: "h2" },
    ]);
    expect(state(s, "notify:approval:grp_notify_test")).toBe("pending");
    s.host.plane.approvals.deny(grp[0]!.id);
    expect(state(s, "notify:approval:grp_notify_test")).toBe("pending");
    s.host.plane.approvals.deny(grp[1]!.id);
    expect(state(s, "notify:approval:grp_notify_test")).toBe("dropped");

    await s.client.post("/api/presence", { visible: false });
    await deliver(s);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(0);
  });

  it("drops pending takeover and location request notifications when they leave pending", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    await s.client.post("/api/push/subscriptions", sub(1));
    await s.client.post("/api/presence", { visible: true });

    const id = await chat(s);
    const session = s.host.plane.store.sessions.getSessionRow(id)!;
    const takeovers = new TakeoverStore(s.host.plane.store);
    const tk1 = takeovers.create({
      session,
      requestedBy: "agent",
      reason: "Sign in",
      url: "https://example.com",
      title: null,
      runId: null,
      ttlMs: 60_000,
    }).takeover;
    expect(state(s, `notify:takeover:${tk1.id}`)).toBe("pending");
    takeovers.start(tk1.id);
    expect(state(s, `notify:takeover:${tk1.id}`)).toBe("dropped");
    takeovers.end(tk1.id, "cancel", undefined);

    const tk2 = takeovers.create({
      session,
      requestedBy: "agent",
      reason: "Captcha",
      url: "https://example.com",
      title: null,
      runId: null,
      ttlMs: 60_000,
    }).takeover;
    expect(state(s, `notify:takeover:${tk2.id}`)).toBe("pending");
    takeovers.end(tk2.id, "cancel", undefined);
    expect(state(s, `notify:takeover:${tk2.id}`)).toBe("dropped");

    const locs = s.host.plane.store.locationRequests;
    const queueLoc = (locId: string) =>
      s.host.plane.store.tx(() =>
        s.host.plane.store.queueNotify({
          event: "approval",
          sessionId: id,
          title: "Location requested",
          body: "Find nearby",
          dedupe: `location:${locId}`,
        }),
      );
    const lr1 = locs.create({
      sessionId: id,
      runId: null,
      callId: "l1",
      taskId: null,
      purpose: "Nearby",
      precision: "coarse",
      autoFulfill: false,
    });
    queueLoc(lr1.id);
    expect(state(s, `notify:approval:location:${lr1.id}`)).toBe("pending");
    locs.resolve(id, lr1.id, { status: "denied" });
    expect(state(s, `notify:approval:location:${lr1.id}`)).toBe("dropped");

    const lr2 = locs.create({
      sessionId: id,
      runId: null,
      callId: "l2",
      taskId: null,
      purpose: "Nearby",
      precision: "coarse",
      autoFulfill: false,
    });
    queueLoc(lr2.id);
    locs.expire(lr2.id);
    expect(state(s, `notify:approval:location:${lr2.id}`)).toBe("dropped");

    const lr3 = locs.create({
      sessionId: id,
      runId: null,
      callId: "l3",
      taskId: null,
      purpose: "Nearby",
      precision: "coarse",
      autoFulfill: false,
    });
    queueLoc(lr3.id);
    locs.cancelPendingForSession(id);
    expect(state(s, `notify:approval:location:${lr3.id}`)).toBe("dropped");

    await s.client.post("/api/presence", { visible: false });
    await deliver(s);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(0);
  });

  it("drops a chat reply seen before a restart once the device goes idle", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    await s.client.post("/api/push/subscriptions", sub(1));
    await s.client.post("/api/presence", { visible: true });
    queue(s, { event: "session_done", dedupe: "run1:chat" });
    await deliver(s);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(0);

    const next = await restartNotify(s, gw);
    await deliver(next);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(0);
    await next.client.post("/api/devices/current/presence", { visible: false });
    await deliver(next);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(0);
    expect(state(next, "notify:session_done:run1:chat")).toBe("dropped");
  });

  it("removes a subscription the gateway says is gone", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    await s.client.post("/api/push/subscriptions", sub(1));
    await s.client.post("/api/push/subscriptions", sub(2));
    gw.pushResult = (endpoint) => (endpoint.endsWith("dev1") ? { ok: false, gone: true, status: 410 } : { ok: true });
    queue(s);
    await deliver(s);
    expect((await s.client.get("/api/notifications")).body.devices).toBe(1);
    expect(rows(s)).toHaveLength(0);
    queue(s);
    await deliver(s);
    expect(gw.sent("/notify/webpush/send").map((c) => c.body.subscription.endpoint.slice(-4))).toEqual([
      "dev1",
      "dev2",
      "dev2",
    ]);
  });

  it("keeps rows when the gateway cannot be reached, and delivers them later", async () => {
    const gw = new FakeNotifyGateway();
    const s = await start(gw);
    await s.client.post("/api/push/subscriptions", sub(1));
    gw.down = true;
    queue(s);
    await deliver(s);
    expect(rows(s)).toHaveLength(1);
    s.clock.advance(RETRY_DELAYS_MS[0] + 1_000);
    gw.down = false;
    await deliver(s);
    expect(rows(s)).toHaveLength(0);
    expect(gw.sent("/notify/webpush/send")).toHaveLength(1);
  });

  it("caps ring alert TTL, drops stale rings, and does not retry ambiguous failures", async () => {
    const gw = new FakeNotifyGateway();
    server = await startSignedIn({
      gatewayUrl: "http://gateway.test",
      fetchImpl: gw.fetch,
      config: { mode: "faux", fcmEnabled: true },
    });
    const s = server;
    await s.client.post("/api/devices/current/channels", { kind: "fcm", token: "phone-ring" });
    queue(s, { event: "ring", dedupe: "ring:fresh", title: "Alarm", body: "Now", ring: true });
    await deliver(s);
    const sent = gw.sent("/notify/fcm/send");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.ttl).toBeLessThanOrEqual(RING_DROP_AFTER_MS / 1000);
    expect(sent[0]!.body.ttl).toBeGreaterThan(0);

    // Stale ring past RING_DROP_AFTER_MS is dropped without sending.
    queue(s, { event: "ring", dedupe: "ring:stale", title: "Old alarm", body: "Late", ring: true });
    s.clock.advance(RING_DROP_AFTER_MS + 1_000);
    await deliver(s);
    expect(gw.sent("/notify/fcm/send")).toHaveLength(1);
    expect(state(s, "notify:ring:ring:stale")).toBe("dropped");

    // Ambiguous network timeout (status 0) never retries a ring alert.
    gw.down = true;
    queue(s, { event: "ring", dedupe: "ring:ambig", title: "Ambig", body: "Check", ring: true });
    await deliver(s);
    expect(state(s, "notify:ring:ring:ambig")).toBe("delivered");
    gw.down = false;
    s.clock.advance(RETRY_DELAYS_MS[0] + 1_000);
    await deliver(s);
    expect(gw.sent("/notify/fcm/send")).toHaveLength(1);
  });
});
