import { chmodSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nullLogger } from "@rei/logging";
import vectors from "@rei/protocol/fixtures/mcp-fingerprint.json" with { type: "json" };
import { afterEach, describe, expect, it } from "vitest";
import { status } from "../src/commands.ts";
import { saveCredential } from "../src/credential.ts";
import { type McpDeps, mcpLender, readSecrets, resolveLaunch, writeSecrets } from "../src/mcp.ts";
import { mcpModule, parseMcpImport } from "../src/mcp-module.ts";
import type { Paths } from "../src/paths.ts";
import { LinkService } from "../src/service.ts";
import { DEFAULT_SETTINGS, loadSettings, type McpServerConfig, mcpFingerprint, saveSettings } from "../src/settings.ts";
import { cleanup, fakeLinkServer, onCleanup, tempPaths, testCtx, testIo, until } from "./helpers.ts";

afterEach(cleanup);

const TOKEN = "tok_1234567890abcdefghij";
const STREAM = "0123456789abcdef0123456789abcdef";
const STREAM_B = "fedcba9876543210fedcba9876543210";
const SECRET = "s3cret-value-123";

/** A stand-in MCP server: prints what it was given, says something on stderr, then echoes stdin. */
const STUB = `#!/bin/sh
echo "stub started" >&2
printf 'ENV:%s|%s|%s|%s\\n' "\${LISTED-unset}" "\${OTHER-unset}" "\${REI_TEST_LEAK-unset}" "$PWD"
exec cat
`;
const EXITS = '#!/bin/sh\necho "boom" >&2\nexit 1\n';

function script(paths: Paths, name: string, body: string): string {
  const path = join(paths.home, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

const bytes = (server: { binaries: { stream: string; data: Buffer }[] }, stream = STREAM) =>
  Buffer.concat(server.binaries.filter((b) => b.stream === stream).map((b) => b.data)).toString();
const closedByUs = (server: { binaries: { stream: string; data: Buffer }[] }, stream = STREAM) =>
  server.binaries.some((b) => b.stream === stream && b.data.length === 0);

interface LendingOptions {
  command?: (paths: Paths) => string;
  servers?: Partial<McpServerConfig>[];
  deps?: McpDeps;
  secrets?: Record<string, Record<string, string>>;
}

async function lending(options: LendingOptions = {}) {
  const paths = tempPaths();
  const command = options.command ? options.command(paths) : script(paths, "stub-mcp", STUB);
  const base: McpServerConfig = {
    key: "stub",
    name: "Stub",
    command,
    arguments: [],
    environment: ["LISTED"],
    enabled: true,
  };
  const servers = (options.servers ?? [{}]).map((s) => ({ ...base, ...s }));
  saveSettings(paths.settings, { ...DEFAULT_SETTINGS, mcpServers: servers });
  writeSecrets(paths.secrets, options.secrets ?? { stub: { LISTED: SECRET, OTHER: "not-listed" } });
  const server = await fakeLinkServer();
  onCleanup(server.close);
  saveCredential(paths.credential, { origin: server.origin, token: TOKEN, deviceId: "dev_box", label: "box" });
  const service = new LinkService({
    paths,
    log: nullLogger,
    version: "9.9.9",
    lenders: (context) => [
      mcpLender(context, { shell: "/bin/sh", path: async () => "/usr/bin:/bin", settleMs: 20, ...options.deps }),
    ],
    defaultTarget: () => "multi-user.target",
    backoff: () => 20,
  });
  await service.start();
  onCleanup(() => service.close());
  await server.next("hello");
  await until(() => service.link.state === "lending");
  const states = () =>
    (service.status().lenders.mcp as { servers: { key: string; state: string; lastLine?: string }[] }).servers;
  const call = (id: string, stream = STREAM, key = "stub") =>
    server.send({ type: "call", id, channel: `mcp:${key}`, method: "open", params: { stream }, deadlineMs: 5000 });
  return { paths, server, service, command, states, call };
}

describe("lending MCP servers", () => {
  it("offers the fingerprint, and relays the program's stdio both ways without leaking secrets", async () => {
    process.env.REI_TEST_LEAK = "leaked";
    onCleanup(() => {
      delete process.env.REI_TEST_LEAK;
    });
    const { paths, server, call, states } = await lending();
    const settings = loadSettings(paths.settings);
    const hello = (server.received[0] as { offers: { mcp: unknown[] } }).offers;
    expect(hello.mcp).toEqual([
      { key: "stub", name: "Stub", fingerprint: mcpFingerprint(settings.mcpServers[0] as McpServerConfig) },
    ]);
    call("c1");
    expect(await server.next("result")).toMatchObject({ id: "c1", result: {} });
    // Only the listed variable arrives, from secrets.json; nothing of Rei Link's own environment.
    await until(() => bytes(server).includes("\n"));
    expect(bytes(server)).toBe(`ENV:${SECRET}|unset|unset|${realpathSync(paths.home)}\n`);
    server.sendStream(STREAM, Buffer.from("hello"));
    await until(() => bytes(server).endsWith("hello"));
    expect(states()).toEqual([{ key: "stub", name: "Stub", state: "running" }]);
    const log = join(paths.state, "mcp-stub.log");
    await until(() => readFileSync(log, "utf8").includes("stub started"));
    expect(statSync(log).mode & 0o777).toBe(0o600);
    // The value is in secrets.json (0600) and nowhere else Rei Link writes or sends.
    expect(statSync(paths.secrets).mode & 0o777).toBe(0o600);
    expect(readFileSync(paths.settings, "utf8")).not.toContain(SECRET);
    expect(readFileSync(log, "utf8")).not.toContain(SECRET);
    expect(JSON.stringify(server.received)).not.toContain(SECRET);
    const ctx = testCtx(paths);
    await status(ctx, false);
    expect(ctx.io.lines).toContain("MCP servers: Stub (running).");
    // Rei closing the stream ends the program; nothing is reported as a failure.
    server.sendStream(STREAM, new Uint8Array());
    await until(() => states()[0]?.state === "stopped");
    expect(states()[0]).not.toHaveProperty("lastLine");
    // Another call starts it again.
    call("c2", STREAM_B);
    expect(await server.next("result")).toMatchObject({ id: "c2" });
    await until(() => bytes(server, STREAM_B).includes("\n"));
  });

  it("stops a server after the idle limit, and traffic keeps it alive", async () => {
    let t = 1_000_000;
    const { server, call, states } = await lending({ deps: { idleMs: 300, idleCheckMs: 5, now: () => t } });
    call("c1");
    await server.next("result");
    await until(() => bytes(server).includes("\n"));
    // Bytes either way count as use: 8 x 200 ms on its clock is far past the limit, but no gap reaches it.
    for (let i = 1; i <= 8; i++) {
      t += 200;
      server.sendStream(STREAM, Buffer.from("x"));
      await until(() => bytes(server).endsWith(`\n${"x".repeat(i)}`));
      // Leave the idle check time to look at this moment.
      await new Promise((r) => setTimeout(r, 15));
      expect(states()[0]?.state).toBe("running");
    }
    t += 301;
    await until(() => states()[0]?.state === "stopped");
    await until(() => closedByUs(server));
  });

  it("starts a program at most three times a minute and says so", async () => {
    let t = 1_000_000;
    const { server, call, states } = await lending({
      command: (paths) => script(paths, "exits", EXITS),
      deps: { now: () => t },
    });
    for (const id of ["c1", "c2", "c3"]) {
      call(id, STREAM);
      expect(await server.next("result")).toMatchObject({ id });
      await until(() => states()[0]?.state === "failed");
      expect(states()[0]?.lastLine).toBe("boom");
      t += 1000;
    }
    call("c4");
    expect(await server.next("error")).toMatchObject({
      id: "c4",
      code: "unavailable",
      message: expect.stringMatching(/Stub on this machine stopped 3 times in the last minute.*mcp-stub\.log/),
    });
    expect(states()[0]).toMatchObject({ state: "failed", lastLine: expect.stringMatching(/stopped 3 times/) });
    t += 60_000;
    call("c5");
    expect(await server.next("result")).toMatchObject({ id: "c5" });
  });

  it("refuses what it cannot start, with the reason in the status", async () => {
    const { server, call, states } = await lending({ command: () => "no-such-program-rei" });
    call("c1");
    expect(await server.next("error")).toMatchObject({
      id: "c1",
      code: "failed",
      message: "Stub on this machine could not start: no-such-program-rei was not found on this machine's PATH.",
    });
    expect(states()[0]).toMatchObject({ state: "failed", lastLine: expect.stringMatching(/not found/) });
    call("c2", "not-a-stream");
    expect(await server.next("error")).toMatchObject({ id: "c2", code: "failed" });
    call("c3", STREAM, "other");
    expect(await server.next("error")).toMatchObject({ id: "c3", code: "unavailable" });
  });

  it("offers again when a definition changes, and stops the old program", async () => {
    const { paths, server, service, call, states } = await lending();
    call("c1");
    await server.next("result");
    await until(() => states()[0]?.state === "running");
    const before = loadSettings(paths.settings);
    // A new argument is a new definition: new fingerprint offered, program stopped.
    const changed: McpServerConfig = { ...(before.mcpServers[0] as McpServerConfig), arguments: ["--x"] };
    saveSettings(paths.settings, { ...before, mcpServers: [changed] });
    service.reload();
    const offered = await server.next("offers");
    expect(offered.offers).toMatchObject({ mcp: [{ key: "stub", fingerprint: mcpFingerprint(changed) }] });
    await until(() => states()[0]?.state === "stopped");
    await until(() => closedByUs(server));
    expect(mcpFingerprint(changed)).not.toBe(mcpFingerprint({ ...changed, arguments: [] }));
    // Switching it off withdraws the offer.
    saveSettings(paths.settings, { ...before, mcpServers: [{ ...changed, enabled: false }] });
    service.reload();
    expect(await server.next("offers")).toMatchObject({ offers: { mcp: [] } });
    expect(states()[0]?.state).toBe("disabled");
  });

  it("stops everything when lending stops", async () => {
    const { server, service, call, states } = await lending();
    call("c1");
    await server.next("result");
    await until(() => states()[0]?.state === "running");
    service.setLending(false);
    expect(states()[0]?.state).toBe("stopped");
    await until(() => closedByUs(server));
  });

  it("restarts a running program when `rei-link mcp env set` changes its values", async () => {
    const { paths, server, call, states } = await lending();
    call("c1");
    await server.next("result");
    await until(() => states()[0]?.state === "running");
    const asked: { question: string; secret?: boolean }[] = [];
    const io = {
      ...testIo(),
      ask: async (question: string, o?: { secret?: boolean }) => {
        asked.push({ question, ...(o?.secret !== undefined ? { secret: o.secret } : {}) });
        return "new-value";
      },
    };
    await mcpModule.commands?.mcp?.(testCtx(paths, io), ["env", "Stub", "set", "LISTED"]);
    await until(() => states()[0]?.state === "stopped");
    expect(asked).toEqual([{ question: expect.stringContaining("LISTED"), secret: true }]);
    expect(readSecrets(paths.secrets).stub?.LISTED).toBe("new-value");
  });
});

describe("starting a program", () => {
  const server: McpServerConfig = {
    key: "s",
    name: "S",
    command: "stub-mcp",
    arguments: ["a"],
    environment: ["A", "B"],
    enabled: true,
  };

  it("finds a bare name on the login PATH and uses a path as is", () => {
    const paths = tempPaths();
    const bin = join(paths.home, "bin");
    mkdirSync(bin);
    script({ ...paths, home: bin }, "stub-mcp", STUB);
    const context = { path: `/nonexistent:${bin}`, home: paths.home, shell: "/bin/sh", values: {}, inherited: {} };
    expect(resolveLaunch(server, context).executable).toBe(join(bin, "stub-mcp"));
    expect(resolveLaunch({ ...server, command: join(bin, "stub-mcp") }, context).executable).toBe(
      join(bin, "stub-mcp"),
    );
    expect(() => resolveLaunch({ ...server, command: "missing-rei" }, context)).toThrow(
      /was not found on this machine's PATH/,
    );
    expect(() => resolveLaunch({ ...server, command: join(bin, "nope") }, context)).toThrow(/not a program it can run/);
    expect(() => resolveLaunch({ ...server, workingDirectory: join(paths.home, "none") }, context)).toThrow(
      /folder .* does not exist/,
    );
  });

  it("gives only the environment the server lists, plus a small fixed set", () => {
    const paths = tempPaths();
    const bin = script(paths, "p", STUB);
    const launch = resolveLaunch(
      { ...server, command: bin, workingDirectory: "~" },
      {
        path: "/usr/bin:/bin",
        home: paths.home,
        shell: "/bin/sh",
        values: { A: "1", C: "3" },
        inherited: { LANG: "de_DE.UTF-8", AWS_SECRET: "x" },
      },
    );
    expect(launch.cwd).toBe(paths.home);
    expect(launch.args).toEqual(["a"]);
    expect(Object.keys(launch.env).sort()).toEqual(["A", "HOME", "LANG", "LOGNAME", "PATH", "SHELL", "TMPDIR", "USER"]);
    expect(launch.env).toMatchObject({ A: "1", LANG: "de_DE.UTF-8", PATH: "/usr/bin:/bin", SHELL: "/bin/sh" });
  });
});

describe("the fingerprint", () => {
  it("matches the shared vectors", () => {
    expect(vectors.vectors.length).toBeGreaterThan(3);
    for (const v of vectors.vectors) expect(mcpFingerprint(v.server), v.name).toBe(v.fingerprint);
  });

  it("ignores the name and the order of environment names, and notices everything else", () => {
    const base = { command: "npx", arguments: ["-y", "x"], environment: ["A", "B"] };
    expect(mcpFingerprint({ ...base, environment: ["B", "A"] })).toBe(mcpFingerprint(base));
    for (const change of [
      { command: "node" },
      { arguments: ["-y"] },
      { environment: ["A"] },
      { workingDirectory: "/x" },
    ])
      expect(mcpFingerprint({ ...base, ...change })).not.toBe(mcpFingerprint(base));
  });
});

describe("rei-link mcp", () => {
  const run = async (paths: Paths, argv: string[], answers: string[] = []) => {
    const io = testIo(answers);
    await mcpModule.commands?.mcp?.(testCtx(paths, io), argv);
    return io;
  };

  it("adds, lists, switches and removes servers; values live only in secrets.json", async () => {
    const paths = tempPaths();
    const cwd = join(paths.home, "work");
    mkdirSync(cwd);
    const add = await run(paths, [
      "add",
      "GitHub",
      "--env",
      "TOKEN",
      "--env",
      "TOKEN",
      "--cwd",
      cwd,
      "--",
      "docker",
      "run",
      "-i",
      "--rm",
    ]);
    expect(add.lines.join("\n")).toContain("rei-link mcp env GitHub set TOKEN");
    const [server] = loadSettings(paths.settings).mcpServers;
    expect(server).toMatchObject({
      name: "GitHub",
      command: "docker",
      arguments: ["run", "-i", "--rm"],
      workingDirectory: cwd,
      environment: ["TOKEN"],
      enabled: true,
    });
    await expect(run(paths, ["add", "GitHub", "--", "x"])).rejects.toThrow(/already exists/);
    await expect(run(paths, ["add", "x"])).rejects.toThrow(/Usage/);
    await expect(run(paths, ["add", "y", "--env", "bad-name", "--", "x"])).rejects.toThrow(
      /not an environment variable name/,
    );

    // The value is asked for without echo, then kept in secrets.json.
    const asked: { secret?: boolean }[] = [];
    const io = testIo();
    io.ask = async (_q, o) => {
      asked.push(o ?? {});
      return "ghp_secret";
    };
    await mcpModule.commands?.mcp?.(testCtx(paths, io), ["env", "GitHub", "set", "TOKEN"]);
    expect(asked).toEqual([{ secret: true }]);
    expect(readSecrets(paths.secrets)).toEqual({ [server?.key ?? ""]: { TOKEN: "ghp_secret" } });
    expect(statSync(paths.secrets).mode & 0o777).toBe(0o600);
    expect(readFileSync(paths.settings, "utf8")).not.toContain("ghp_secret");
    expect(io.lines.join("\n")).not.toContain("ghp_secret");

    // A new name joins the definition (and so the fingerprint).
    const before = mcpFingerprint(loadSettings(paths.settings).mcpServers[0] as McpServerConfig);
    await run(paths, ["env", "GitHub", "set", "ORG"], ["acme"]);
    expect(loadSettings(paths.settings).mcpServers[0]?.environment).toEqual(["TOKEN", "ORG"]);
    expect(mcpFingerprint(loadSettings(paths.settings).mcpServers[0] as McpServerConfig)).not.toBe(before);
    await expect(run(paths, ["env", "GitHub", "set", "ORG"], [""])).rejects.toThrow(/Nothing was typed/);

    const list = await run(paths, []);
    expect(list.lines.join("\n")).toContain("GitHub  docker run -i --rm");
    expect(list.lines.join("\n")).not.toContain("ghp_secret");
    expect((await run(paths, ["env", "GitHub"])).lines).toEqual(["TOKEN  saved", "ORG  saved"]);

    await run(paths, ["env", "GitHub", "unset", "ORG"]);
    expect(loadSettings(paths.settings).mcpServers[0]?.environment).toEqual(["TOKEN"]);
    expect(readSecrets(paths.secrets)[server?.key ?? ""]).toEqual({ TOKEN: "ghp_secret" });

    await run(paths, ["off", "GitHub"]);
    expect(loadSettings(paths.settings).mcpServers[0]?.enabled).toBe(false);
    expect((await run(paths, [])).lines[0]).toContain("(off)");
    await run(paths, ["on", server?.key ?? ""]);
    expect(loadSettings(paths.settings).mcpServers[0]?.enabled).toBe(true);

    await run(paths, ["remove", "GitHub"]);
    expect(loadSettings(paths.settings).mcpServers).toEqual([]);
    expect(readSecrets(paths.secrets)).toEqual({});
    await expect(run(paths, ["remove", "GitHub"])).rejects.toThrow(/No MCP server is named/);
  });

  it("imports the stdio servers of a Claude Desktop style file", async () => {
    const paths = tempPaths();
    const file = join(paths.home, "claude_desktop_config.json");
    writeFileSync(
      file,
      JSON.stringify({
        mcpServers: {
          files: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] },
          github: {
            command: "docker",
            args: ["run", "-i"],
            env: { GITHUB_TOKEN: "ghp_secret_value", EMPTY: "" },
            cwd: "~/src",
          },
          remote: { url: "https://mcp.example/sse" },
        },
      }),
    );
    const io = await run(paths, ["import", file]);
    const { mcpServers } = loadSettings(paths.settings);
    expect(mcpServers.map((s) => s.name)).toEqual(["files", "github"]);
    const github = mcpServers[1] as McpServerConfig;
    expect(github).toMatchObject({
      command: "docker",
      arguments: ["run", "-i"],
      workingDirectory: "~/src",
      environment: ["EMPTY", "GITHUB_TOKEN"],
    });
    expect(new Set(mcpServers.map((s) => s.key)).size).toBe(2);
    expect(readSecrets(paths.secrets)).toEqual({ [github.key]: { GITHUB_TOKEN: "ghp_secret_value" } });
    expect(readFileSync(paths.settings, "utf8")).not.toContain("ghp_secret_value");
    const out = io.lines.join("\n");
    expect(out).toContain("Imported 2 servers: files, github.");
    expect(out).toContain("Skipped, not stdio servers (no command): remote.");
    expect(out).not.toContain("ghp_secret_value");
    // Importing again adds nothing: the names are taken.
    const again = await run(paths, ["import", file]);
    expect(again.lines.join("\n")).toContain("Skipped files: a server with that name is already lent.");
    expect(loadSettings(paths.settings).mcpServers).toHaveLength(2);
  });

  it("reads the other file shapes, and refuses what is not a server file", () => {
    expect(parseMcpImport('{"servers": {"a": {"command": "uvx", "args": ["x", 1]}}}').servers).toMatchObject([
      { name: "a", command: "uvx", arguments: ["x", "1"] },
    ]);
    expect(parseMcpImport('{"b": {"command": "uvx"}, "a": {"command": "node"}}').servers.map((s) => s.name)).toEqual([
      "a",
      "b",
    ]);
    expect(parseMcpImport('{"mcpServers": {"r": {"url": "https://x"}}}')).toEqual({ servers: [], skipped: ["r"] });
    expect(() => parseMcpImport("[]")).toThrow(/not JSON/);
    expect(() => parseMcpImport("nope")).toThrow(/not JSON/);
    expect(() => parseMcpImport("{}")).toThrow(/No MCP servers/);
  });
});
