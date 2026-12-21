// End to end: Rei Link for Linux (ADR 0035) against a real server process (src/main.ts, faux model). `rei-link login`
// signs in by code, approved through the API as the owner would in the web app; the real service runs with every
// module; a chat bound to the lent folder runs `bash` there inside bubblewrap, which writes in the folder but cannot
// read ~/.ssh or leave anything outside it; an MCP stub is offered as a connector; `rei-link stop` closes the link.
//
// Linux only, with bubblewrap able to create a sandbox. Elsewhere it is skipped, except in CI on Linux, where a sandbox
// that cannot run fails the test instead (the CI job installs bubblewrap and allows user namespaces).
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nullLogger } from "@rei/logging";
import type { Device, SessionTraceResponse } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { Ctx, Io } from "../../apps/link/src/commands.ts";
import { loadCredential } from "../../apps/link/src/credential.ts";
import { probeBubblewrap } from "../../apps/link/src/env.ts";
import { main } from "../../apps/link/src/main.ts";
import { MODULES } from "../../apps/link/src/modules.ts";
import { linkPaths } from "../../apps/link/src/paths.ts";
import { piEnvBinary } from "../../apps/link/src/pi-env.ts";
import { LinkService } from "../../apps/link/src/service.ts";
import { type Child, setUpAccount, startChild } from "../../apps/server/test/helpers/child.ts";
import { until } from "../../apps/server/test/helpers/client.ts";

const onLinux = process.platform === "linux";
const sandbox = onLinux ? probeBubblewrap() : "not Linux";
const binary = onLinux ? piEnvBinary() : "not Linux";
const why = sandbox ?? (typeof binary === "string" ? binary : undefined);
// CI on Linux must run it: a missing sandbox there is a failure, not a skip.
const run = onLinux && (why === undefined || process.env.CI === "true");
if (!run) console.info(`linux-link e2e skipped: ${why}`);

let dir: string | undefined;
let child: Child | undefined;
let service: LinkService | undefined;
afterEach(async () => {
  service?.close();
  if (child && child.proc.exitCode === null) await child.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
  service = child = dir = undefined;
});

const tool = (name: string, args: unknown) => `[tool: ${name} ${JSON.stringify(args)}]`;

describe.runIf(run)("Rei Link for Linux, end to end", () => {
  it("signs in by code, works in a lent folder inside bubblewrap, offers an MCP server and stops", async () => {
    expect(why, "bubblewrap and pi-env must work on this machine").toBeUndefined();
    dir = realpathSync(mkdtempSync(join(tmpdir(), "rei-linux-link-")));
    const server = await startChild(join(dir, "server"));
    child = server;
    await setUpAccount(server, join(dir, "server"));

    // The machine: its own home, a project folder, and a private key that must stay out of reach.
    const home = join(dir, "home");
    const project = join(home, "src/project");
    mkdirSync(project, { recursive: true });
    mkdirSync(join(home, ".ssh"), { recursive: true });
    writeFileSync(join(home, ".ssh/id_ed25519"), "PRIVATE KEY\n");
    const stub = join(home, "stub-mcp");
    writeFileSync(stub, "#!/bin/sh\nexec cat\n");
    chmodSync(stub, 0o755);

    const lines: string[] = [];
    const io: Io = {
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
      ask: async () => "",
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    };
    const ctx: Ctx = {
      paths: linkPaths({ HOME: home, XDG_RUNTIME_DIR: join(home, "run") }, home),
      io,
      version: "9.9.9",
    };
    const origin = `http://127.0.0.1:${server.port}`;

    // Sign in by code; the owner approves it from a signed-in client.
    const login = main(["login", origin, "--name", "basement"], ctx);
    const code = await until(
      async () => lines.map((l) => /\b([0-9A-Z]{4}-[0-9A-Z]{4})\b/.exec(l)?.[1]).find(Boolean),
      10_000,
      "the code",
    );
    const approve = await server.client.post(`/api/auth/device-codes/${code}/approve`, { label: "Basement box" });
    expect(approve.status).toBe(200);
    expect(await login).toBe(0);
    const credential = loadCredential(ctx.paths.credential);
    const deviceId = credential?.deviceId as string;

    // The service, with every module, then a folder and an MCP server added through the commands.
    service = new LinkService({
      paths: ctx.paths,
      log: nullLogger,
      version: "9.9.9",
      lenders: (context) => MODULES.flatMap((m) => (m.lender ? [m.lender(context)] : [])),
      defaultTarget: () => "multi-user.target",
    });
    await service.start();
    expect(await main(["folders", "add", project], ctx)).toBe(0);
    expect(await main(["mcp", "add", "Stub", "--", stub], ctx)).toBe(0);

    const device = async () =>
      ((await server.client.get("/api/devices")).body.devices as Device[]).find((d) => d.id === deviceId);
    await until(
      async () => {
        // The owner's name for it wins over the one asked for at login.
        expect((await device())?.label).toBe("Basement box");
        const offers = (await device())?.link?.offers;
        return offers?.workspace && offers.mcp.length === 1 ? offers : undefined;
      },
      15_000,
      "the offers",
    );
    // The owner's name for it wins over the one asked for at login.
    expect((await device())?.label).toBe("Basement box");
    const offers = (await device())?.link?.offers;
    expect(offers?.workspace).toMatchObject({
      os: "linux",
      headless: true,
      folders: [{ name: "project", path: project }],
    });
    expect(offers?.mcp).toEqual([
      { key: expect.any(String), name: "Stub", fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) },
    ]);

    // A chat bound to the folder runs bash there, in the sandbox.
    const session = (await server.client.post("/api/sessions", {})).body.session.id as string;
    const folderKey = offers?.workspace?.folders[0]?.key as string;
    const bind = await server.client.call("PATCH", `/api/sessions/${session}`, {
      body: { workspace: { deviceId, folderKey } },
    });
    expect(bind.status).toBe(200);
    const command = [
      "echo made > made.txt && echo wrote",
      "cat ~/.ssh/id_ed25519 2>/dev/null || echo no-ssh",
      "echo out > ~/outside.txt",
      "pwd",
    ].join("; ");
    await server.client.post(`/api/sessions/${session}/messages`, {
      requestId: crypto.randomUUID(),
      text: tool("bash", { command }),
    });
    await until(
      async () => {
        const runs = ((await server.client.get(`/api/sessions/${session}`)).body as { runs: { status: string }[] })
          .runs;
        return runs.length > 0 && runs.every((r) => r.status !== "queued" && r.status !== "running") ? true : undefined;
      },
      30_000,
      "the bash run",
    );
    const trace = (await server.client.get(`/api/sessions/${session}/trace`)).body as SessionTraceResponse;
    const call = trace.runs.flatMap((r) => r.steps).find((step) => step.type === "tool.call");
    expect(call, "the bash call").toBeDefined();
    const output = JSON.stringify((await server.client.get(`/api/steps/${call?.id}`)).body.tool.output);
    expect(output).toContain("wrote");
    expect(output).toContain("no-ssh");
    expect(output).not.toContain("PRIVATE KEY");
    expect(readFileSync(join(project, "made.txt"), "utf8")).toBe("made\n");
    // The sandbox's home is empty and its own: nothing written there reaches the real one.
    expect(existsSync(join(home, "outside.txt"))).toBe(false);

    // `rei-link stop` closes the link at once.
    expect(await main(["stop"], ctx)).toBe(0);
    await until(async () => ((await device())?.link?.online ? undefined : true), 10_000, "the device to go offline");
  });
});
