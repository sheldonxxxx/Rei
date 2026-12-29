// A chat that works in a folder on a linked device (ADR 0033, ticket 08), end to end: the owner binds the chat to a
// folder the device lends, and read, write, edit and bash run there through a pi-env daemon on the device's link (a
// fake device that pipes the stream to a local `pi-env serve`, as Rei Link does without Seatbelt). Rei's own sandbox
// is off in these servers, so nothing could fall back to it.
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { DeviceOffers } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { readUploadSource } from "../src/browser/upload-source.ts";
import { approve, pending, setProfile, tool, waitPending } from "./helpers/approvals.ts";
import { until } from "./helpers/client.ts";
import { FakeEnvDevice, piEnvBinary } from "./helpers/fake-env-device.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat, detail, say, settled, stepPayloads, treeOf } from "./helpers/sessions.ts";
import { callTool, toolResults } from "./helpers/web.ts";

const enabled = piEnvBinary() !== undefined;

let server: TestServer | undefined;
let device: FakeEnvDevice | undefined;
const dirs: string[] = [];
afterEach(async () => {
  device?.drop();
  device = undefined;
  await server?.destroy();
  server = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const DEVICE_ID = "dev_mac1";

async function setup() {
  const s = await startSignedIn({});
  server = s;
  const project = realpathSync(mkdtempSync(join(tmpdir(), "rei-dw-project-")));
  const reference = realpathSync(mkdtempSync(join(tmpdir(), "rei-dw-reference-")));
  dirs.push(project, reference);
  writeFileSync(join(reference, "ref.txt"), "reference notes\n");
  const offers: DeviceOffers = {
    browser: null,
    workspace: {
      folders: [
        { key: "proj", name: "Project", path: project, readOnly: false },
        { key: "ref", name: "Reference", path: reference, readOnly: true },
      ],
      os: "macos",
      shell: "/bin/zsh",
      home: tmpdir(),
      sandboxNetwork: false,
      envVersion: "1",
    },
    mcp: [],
  };
  device = new FakeEnvDevice(s.host.plane.deviceLinks, { id: DEVICE_ID, label: "Mac", offers });
  device.link();
  await until(async () => s.host.plane.deviceLinks.offers(DEVICE_ID)?.workspace ?? undefined, 5_000, "the offer");
  return { s, device, project, reference };
}

const bind = (s: TestServer, id: string, folderKey: string | null) =>
  s.client.call("PATCH", `/api/sessions/${id}`, {
    body: { workspace: folderKey === null ? null : { deviceId: DEVICE_ID, folderKey } },
  });

const run = async (s: TestServer, id: string, text: string) => {
  const before = (await detail(s, id)).runs.length;
  await say(s, id, text);
  await settled(s, id, before + 1);
  return toolResults(s, id).at(-1);
};

describe.skipIf(!enabled)("a chat in a folder on a linked device", () => {
  it("is bound by the owner to a folder the device lends now, and shows it", async () => {
    const { s } = await setup();
    const id = await chat(s);
    const refused = await bind(s, id, "nope");
    expect(refused.status).toBe(400);
    expect(refused.body.error.code).toBe("bad_workspace");
    const elsewhere = await s.client.call("PATCH", `/api/sessions/${id}`, {
      body: { workspace: { deviceId: "dev_other", folderKey: "proj" } },
    });
    expect(elsewhere.status).toBe(400);

    const res = await bind(s, id, "proj");
    expect(res.status).toBe(200);
    expect(res.body.session.workspace).toEqual({
      deviceId: DEVICE_ID,
      folderKey: "proj",
      folderName: "Project",
      deviceLabel: "Mac",
    });
    // Switching before sending does not spam the chat transcript with notices.
    expect((await detail(s, id)).messages.filter((m) => m.role === "notice")).toEqual([]);
    // No tool can choose where a chat works: only the session PATCH sets it.
    expect([...s.host.plane.catalog.approvalTools.keys()].filter((name) => /workspace|folder/.test(name))).toEqual([]);

    // Switching back and forth before sending emits nothing when the message is sent in the sandbox.
    const back = await bind(s, id, null);
    expect(back.status).toBe(200);
    expect(back.body.session.workspace).toBeUndefined();
    await say(s, id, "hello sandbox");
    await settled(s, id, 1);
    expect((await detail(s, id)).messages.filter((m) => m.role === "notice")).toEqual([]);

    // Switching several times then sending emits only one notice for the final folder, right before the message.
    expect((await bind(s, id, "proj")).status).toBe(200);
    expect((await bind(s, id, "ref")).status).toBe(200);
    expect((await bind(s, id, "proj")).status).toBe(200);
    expect((await detail(s, id)).messages.filter((m) => m.role === "notice")).toEqual([]);

    await say(s, id, "hello project");
    await settled(s, id, 2);
    let d = await detail(s, id);
    const noticesAfterProject = d.messages.filter((m) => m.role === "notice");
    expect(noticesAfterProject.map((m) => m.text)).toEqual(["This chat now works in Project on Mac."]);
    expect(d.messages.findIndex((m) => m.role === "notice")).toBeLessThan(
      d.messages.findIndex((m) => m.role === "user" && m.text === "hello project"),
    );

    // Switching away and back to the already announced folder emits no duplicate notice on the next send.
    expect((await bind(s, id, null)).status).toBe(200);
    expect((await bind(s, id, "proj")).status).toBe(200);
    await say(s, id, "still project");
    await settled(s, id, 3);
    expect((await detail(s, id)).messages.filter((m) => m.role === "notice").map((m) => m.text)).toEqual([
      "This chat now works in Project on Mac.",
    ]);

    // Switching back to the sandbox and sending emits one sandbox notice.
    expect((await bind(s, id, null)).status).toBe(200);
    await say(s, id, "back to sandbox");
    await settled(s, id, 4);
    d = await detail(s, id);
    expect(d.messages.filter((m) => m.role === "notice").map((m) => m.text)).toEqual([
      "This chat now works in Project on Mac.",
      "This chat now works in Rei's sandbox.",
    ]);
  });

  it("reads, writes, edits and runs commands in the folder, and reads mark the chat as holding private data", async () => {
    const { s, device, project, reference } = await setup();
    const id = await chat(s);
    await setProfile(s, id, "standard");
    expect((await bind(s, id, "proj")).status).toBe(200);

    expect((await callTool(s, id, "write", { path: "hello.txt", content: "hi there\n" })).last?.isError).toBe(false);
    expect(readFileSync(join(project, "hello.txt"), "utf8")).toBe("hi there\n");
    expect((await detail(s, id)).session.taint).not.toContain("private");

    const read = await callTool(s, id, "read", { path: "hello.txt" });
    expect(read.last).toEqual({ text: expect.stringContaining("hi there"), isError: false });
    expect((await detail(s, id)).session.taint).toContain("private");

    const edit = await callTool(s, id, "edit", { path: "hello.txt", edits: [{ oldText: "there", newText: "Mac" }] });
    expect(edit.last?.isError).toBe(false);
    expect(readFileSync(join(project, "hello.txt"), "utf8")).toBe("hi Mac\n");

    const pwd = await callTool(s, id, "bash", { command: "pwd" });
    expect(pwd.last?.text).toContain(project);
    // Another added folder, by absolute path.
    const other = await callTool(s, id, "read", { path: join(reference, "ref.txt") });
    expect(other.last?.text).toContain("reference notes");

    expect(await pending(s)).toEqual([]);
    expect(device.opened).toEqual(["env"]);
    // The prompt tells the model where it is, from the device's offer, and how to leave the sandbox.
    const prompt = stepPayloads(s, id).join("\n");
    expect(prompt).toContain("You work on Mac, the user's own macOS computer");
    expect(prompt).toContain(`Your working directory is ${project} (the folder Project)`);
    expect(prompt).toContain(`${reference} (Reference, read only)`);
    expect(prompt).toContain("Sandboxed commands cannot use the network.");
    expect(prompt).toContain("outside_sandbox: true");
    expect(prompt).not.toContain("You have a sandbox: a Linux machine");
  });

  it("starts the device's sandbox again when it ended while a call was on its way", async () => {
    const { s, device, project } = await setup();
    const id = await chat(s);
    expect((await bind(s, id, "proj")).status).toBe(200);
    expect((await callTool(s, id, "bash", { command: "echo one >> ran.txt" })).last?.isError).toBe(false);
    device.endBeforeNextMessage();
    expect((await callTool(s, id, "bash", { command: "echo two >> ran.txt" })).last?.isError).toBe(false);
    expect(readFileSync(join(project, "ran.txt"), "utf8")).toBe("one\ntwo\n");
    expect(device.opened).toEqual(["env", "env"]);
  });

  it("asks before writes in Strict, never before reads; the card is for the device", async () => {
    const { s, project } = await setup();
    const id = await chat(s);
    await setProfile(s, id, "strict");
    await bind(s, id, "proj");

    await say(s, id, tool("bash", { command: "true" }));
    const [card] = await waitPending(s, id);
    expect(card).toMatchObject({
      tool: "bash",
      connector: "device",
      operation: "bash",
      destination: DEVICE_ID,
      actionClass: "write_device",
      summary: "Run on Mac: true",
    });
    await approve(s, id);

    writeFileSync(join(project, "seen.txt"), "seen\n");
    const read = await callTool(s, id, "read", { path: "seen.txt" });
    expect(read.last?.text).toContain("seen");
    expect((await pending(s)).filter((a) => a.sessionId === id)).toEqual([]);

    await say(s, id, tool("write", { path: "new.txt", content: "x" }));
    const [write] = await waitPending(s, id);
    expect(write).toMatchObject({ connector: "device", operation: "write", actionClass: "write_device" });
    await approve(s, id);
    expect(existsSync(join(project, "new.txt"))).toBe(true);
  });

  it("runs a command outside the device's sandbox only after the owner approves it, except in YOLO", async () => {
    const { s, device } = await setup();
    const id = await chat(s);
    await setProfile(s, id, "standard");
    await bind(s, id, "proj");

    await say(s, id, tool("bash", { command: "echo outside", outside_sandbox: true }));
    const [card] = await waitPending(s, id);
    expect(card).toMatchObject({
      connector: "device",
      operation: "bash_outside",
      destination: DEVICE_ID,
      summary: "Run outside the sandbox on Mac: echo outside",
      lengths: ["once", "session"],
    });
    await approve(s, id, { length: "session" });
    expect(toolResults(s, id).at(-1)?.text).toContain("outside");
    expect(device.opened).toContain("env-outside");
    // For this chat: the next one runs without a card.
    expect((await run(s, id, tool("bash", { command: "echo again", outside_sandbox: true })))?.text).toContain("again");
    expect((await pending(s)).filter((a) => a.sessionId === id)).toEqual([]);

    const yolo = await chat(s);
    await setProfile(s, yolo, "yolo");
    await bind(s, yolo, "proj");
    expect((await run(s, yolo, tool("bash", { command: "echo free", outside_sandbox: true })))?.text).toContain("free");
  });

  it("says the device is offline and never falls back to Rei's sandbox", async () => {
    const { s, device } = await setup();
    const id = await chat(s);
    await bind(s, id, "proj");
    device.drop();
    const read = await callTool(s, id, "read", { path: "hello.txt" });
    expect(read.last).toEqual({
      text: expect.stringContaining("Mac is offline; this chat works in Project on Mac."),
      isError: true,
    });
    const bash = await callTool(s, id, "bash", { command: "pwd" });
    expect(bash.last?.isError).toBe(true);
    // A folder the device no longer lends cannot be chosen.
    expect((await bind(s, await chat(s), "proj")).status).toBe(400);
  });

  it("carries the folder to branches, workers and trigger runs", async () => {
    const { s, project, device: activeDevice } = await setup();
    const plane = s.host.plane;
    const id = await chat(s);
    await bind(s, id, "proj");
    await callTool(s, id, "bash", { command: "true" });

    const reply = (await detail(s, id)).messages.findLast((m) => m.role === "assistant")!;
    const fork = await plane.adapter.forkSession(id, reply.id);
    expect(fork.workspace).toMatchObject({ deviceId: DEVICE_ID, folderKey: "proj" });

    const agentId = plane.store.agents.defaultAgentId()!;
    const home = plane.store.agents.getAgent(agentId)!.homeSessionId;
    expect((await bind(s, home, "proj")).status).toBe(200);
    const child = plane.store.createSpawned({
      callerId: home,
      spawnKey: "device-child",
      brief: "Do a task",
      title: "Child",
      agentId,
      maxDepth: 3,
      maxActive: 3,
    });
    expect(child.session.workspace).toMatchObject({ deviceId: DEVICE_ID, folderKey: "proj" });

    const made = await s.client.post("/api/triggers", {
      agentId,
      name: "Folder check",
      start: { kind: "schedule", schedule: { kind: "daily", times: ["09:00"], timeZone: "UTC" } },
      action: { kind: "prompt", prompt: tool("bash", { command: "pwd" }) },
      profile: "standard",
    });
    expect(made.status).toBe(201);
    const trigger = made.body.trigger.id as string;
    const patched = await s.client.call("PATCH", `/api/triggers/${trigger}`, {
      body: { workspace: { deviceId: DEVICE_ID, folderKey: "proj" } },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.trigger.workspace).toMatchObject({ folderKey: "proj", folderName: "Project" });
    const ran = await s.client.post(`/api/triggers/${trigger}/run`, {});
    expect(ran.status).toBe(200);
    const runSession = ran.body.run.sessionId as string;
    await until(
      async () => toolResults(s, runSession).some((r) => r.text.includes(project)) || undefined,
      20_000,
      "the trigger run's pwd",
    );
    expect((await detail(s, runSession)).session.workspace).toMatchObject({ folderKey: "proj" });
    await settled(s, runSession);
    await until(
      async () => {
        const res = await s.client.get(`/api/triggers/${trigger}`);
        const found = (res.body.runs as { id: string; status: string }[]).find((r) => r.id === ran.body.run.id);
        return found && found.status !== "running" ? found : undefined;
      },
      10_000,
      "first trigger run settled",
    );

    // While the device is offline, a trigger bound to the folder fails with the offline reason without running in the sandbox.
    activeDevice.drop();
    const offlineRun = await s.client.post(`/api/triggers/${trigger}/run`, {});
    expect(offlineRun.status).toBe(200);
    const offlineRunId = offlineRun.body.run.id as string;
    const failed = await until(
      async () => {
        const res = await s.client.get(`/api/triggers/${trigger}`);
        const found = (res.body.runs as { id: string; status: string; reason: string | null }[]).find(
          (r) => r.id === offlineRunId,
        );
        return found && found.status !== "running" ? found : undefined;
      },
      10_000,
      "offline trigger run failure",
    );
    expect(failed.status).toBe("failed");
    expect(failed.reason).toContain("Mac is offline; this chat works in Project on Mac.");
  });

  it("publishes Library files, stages skills and uploads from the folder, and keeps Rei's own copies out of it", async () => {
    const { s, project } = await setup();
    const plane = s.host.plane;
    const id = await chat(s);
    await setProfile(s, id, "standard");
    await bind(s, id, "proj");
    writeFileSync(join(project, "report.txt"), "the report\n");

    const published = await callTool(s, id, "publish_files", { files: [{ path: join(project, "report.txt") }] });
    expect(published.last?.isError).toBe(false);

    plane.skills.save({
      files: [
        {
          path: "SKILL.md",
          encoding: "text",
          content: "---\nname: dev-helper\ndescription: Device helper skill.\n---\n\nRun scripts/check.sh.\n",
        },
        { path: "scripts/check.sh", encoding: "text", content: "#!/bin/sh\necho ok\n" },
      ],
      author: "user",
      note: "Device skill test",
      log: false,
    });
    const used = await callTool(s, id, "use_skill", { name: "dev-helper" });
    expect(used.last?.isError).toBe(false);
    expect(used.last?.text).toContain("scripts/check.sh");
    expect(existsSync(join(project, ".skills"))).toBe(false);

    const tree = treeOf(s, id);
    const workspace = plane.workspaces!.forTree(tree);
    expect(workspace.kind).toBe("device");
    const scratch = await workspace.scratch(tree);
    expect(scratch.startsWith(project)).toBe(false);
    expect(scratch).toContain(`/rei/${tree}`);
    expect(existsSync(join(scratch, ".skills/dev-helper", id, "scripts/check.sh"))).toBe(true);

    const upload = await readUploadSource(
      { type: "sandbox", path: "report.txt" },
      plane.store.sessions.getSessionRow(id)!,
      { store: plane.store, workspaces: plane.workspaces },
      BACKGROUND_CONTEXT,
    );
    expect(new TextDecoder().decode(upload.bytes)).toBe("the report\n");
    expect(upload.name).toBe("report.txt");
  });
});
