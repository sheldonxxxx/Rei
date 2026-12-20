// Where-a-chat-works notices are emitted when a message is sent, not on every workspace switch, so switching back and
// forth before sending does not fill the chat transcript.
import type { DeviceOffers } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { until } from "./helpers/client.ts";
import { FakeEnvDevice } from "./helpers/fake-env-device.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat, detail, say, settled } from "./helpers/sessions.ts";

let server: TestServer | undefined;
let device: FakeEnvDevice | undefined;
afterEach(async () => {
  device?.drop();
  device = undefined;
  await server?.destroy();
  server = undefined;
});

const DEVICE_ID = "dev_mac1";

async function setup() {
  const s = await startSignedIn({});
  server = s;
  const offers: DeviceOffers = {
    browser: null,
    workspace: {
      folders: [
        { key: "proj", name: "3d_test", path: "/tmp/3d_test", readOnly: false },
        { key: "ref", name: "Reference", path: "/tmp/ref", readOnly: true },
      ],
      os: "macos",
      shell: "/bin/zsh",
      home: "/tmp",
      sandboxNetwork: false,
      envVersion: "1",
    },
    mcp: [],
  };
  device = new FakeEnvDevice(s.host.plane.deviceLinks, { id: DEVICE_ID, label: "Rei for Mac", offers });
  device.link();
  await until(async () => s.host.plane.deviceLinks.offers(DEVICE_ID)?.workspace ?? undefined, 5_000, "the offer");
  return s;
}

const bind = (s: TestServer, id: string, folderKey: string | null) =>
  s.client.call("PATCH", `/api/sessions/${id}`, {
    body: { workspace: folderKey === null ? null : { deviceId: DEVICE_ID, folderKey } },
  });

const noticesOf = async (s: TestServer, id: string) =>
  (await detail(s, id)).messages.filter((m) => m.role === "notice").map((m) => m.text);

describe("workspace switch notices on send", () => {
  it("emits no notices while switching and only one notice for the final change when sending", async () => {
    const s = await setup();
    const id = await chat(s);

    expect((await bind(s, id, "proj")).status).toBe(200);
    expect((await bind(s, id, null)).status).toBe(200);
    expect((await bind(s, id, "proj")).status).toBe(200);
    expect((await bind(s, id, "ref")).status).toBe(200);
    expect((await bind(s, id, null)).status).toBe(200);
    expect(await noticesOf(s, id)).toEqual([]);

    // Returned to sandbox before sending: no notice.
    await say(s, id, "first message");
    await settled(s, id, 1);
    expect(await noticesOf(s, id)).toEqual([]);

    // Change several times and send in 3d_test: one notice right above the user message.
    expect((await bind(s, id, "proj")).status).toBe(200);
    expect((await bind(s, id, "ref")).status).toBe(200);
    expect((await bind(s, id, "proj")).status).toBe(200);
    expect(await noticesOf(s, id)).toEqual([]);

    await say(s, id, "second message");
    await settled(s, id, 2);
    const d = await detail(s, id);
    expect(d.messages.filter((m) => m.role === "notice").map((m) => m.text)).toEqual([
      "This chat now works in 3d_test on Rei for Mac.",
    ]);
    expect(d.messages.find((m) => m.role === "notice")?.runId).toBeNull();
    expect(d.messages.findIndex((m) => m.role === "notice")).toBeLessThan(
      d.messages.findIndex((m) => m.role === "user" && m.text === "second message"),
    );

    // Switching away and back to the already announced workspace emits no notice on send.
    expect((await bind(s, id, null)).status).toBe(200);
    expect((await bind(s, id, "proj")).status).toBe(200);
    await say(s, id, "third message");
    await settled(s, id, 3);
    expect(await noticesOf(s, id)).toEqual(["This chat now works in 3d_test on Rei for Mac."]);

    // Switching back to sandbox and sending emits one sandbox notice.
    expect((await bind(s, id, null)).status).toBe(200);
    await say(s, id, "fourth message");
    await settled(s, id, 4);
    expect(await noticesOf(s, id)).toEqual([
      "This chat now works in 3d_test on Rei for Mac.",
      "This chat now works in Rei's sandbox.",
    ]);
  });

  it("serializes concurrent workspace bindings and never writes consecutive identical notices", async () => {
    const s = await setup();
    const id = await chat(s);
    const before = s.logs.filter((line) => line.includes('"event":"session.workspace_changed"')).length;
    const responses = await Promise.all([bind(s, id, "proj"), bind(s, id, "proj"), bind(s, id, "proj")]);
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
    const after = s.logs.filter((line) => line.includes('"event":"session.workspace_changed"')).length;
    expect(after).toBe(before + 1);
    await say(s, id, "first in project");
    await settled(s, id, 1);
    expect(await noticesOf(s, id)).toEqual(["This chat now works in 3d_test on Rei for Mac."]);
    // A second message in the same workspace writes no repeated notice.
    await say(s, id, "second in project");
    await settled(s, id, 2);
    expect(await noticesOf(s, id)).toEqual(["This chat now works in 3d_test on Rei for Mac."]);
  });

  it("re-emits the workspace notice when editing the first message of a chat", async () => {
    const s = await setup();
    const id = await chat(s);

    expect((await bind(s, id, "proj")).status).toBe(200);
    await say(s, id, "opening");
    await settled(s, id, 1);
    const d1 = await detail(s, id);
    expect(d1.messages.filter((m) => m.role === "notice").map((m) => m.text)).toEqual([
      "This chat now works in 3d_test on Rei for Mac.",
    ]);

    const firstMsg = d1.messages.find((m) => m.role === "user")!;
    const edited = await s.client.call("POST", `/api/sessions/${id}/edit`, {
      body: { messageId: firstMsg.id, text: "opening edited" },
    });
    expect(edited.status).toBe(200);
    await settled(s, id, 1);
    const d2 = await detail(s, id);
    expect(d2.messages.filter((m) => m.role === "notice").map((m) => m.text)).toEqual([
      "This chat now works in 3d_test on Rei for Mac.",
    ]);
  });

  it("does not emit a spurious notice on a fork of a chat that already announced its workspace", async () => {
    const s = await setup();
    const id = await chat(s);

    expect((await bind(s, id, "proj")).status).toBe(200);
    await say(s, id, "opening");
    await settled(s, id, 1);
    const reply = (await detail(s, id)).messages.findLast((m) => m.role === "assistant")!;
    const fork = await s.host.plane.adapter.forkSession(id, reply.id);

    await say(s, fork.id, "follow up");
    await settled(s, fork.id, 1);
    expect(await noticesOf(s, fork.id)).toEqual(["This chat now works in 3d_test on Rei for Mac."]);
  });

  it("keeps existing worker sessions silent on their initial workspace", async () => {
    const s = await setup();
    const plane = s.host.plane;
    const agentId = plane.store.agents.defaultAgentId()!;
    const home = plane.store.agents.getAgent(agentId)!.homeSessionId;
    expect((await bind(s, home, "proj")).status).toBe(200);
    const child = plane.store.createSpawned({
      callerId: home,
      spawnKey: "notice-child",
      brief: "Do work",
      title: "Child",
      agentId,
      maxDepth: 3,
      maxActive: 3,
    });
    await say(s, child.session.id, "go");
    await settled(s, child.session.id, 1);
    expect(await noticesOf(s, child.session.id)).toEqual([]);
  });
});
