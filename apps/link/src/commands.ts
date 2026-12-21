// The `rei-link` commands that sign in, run and report the service (spec §4.2). What the machine lends (folders, MCP
// servers, the browser) has its own commands next to its lender. Every command that changes settings edits the file,
// then asks the running service to reload, so it takes effect at once; without a service it applies at the next start.
import { realpathSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { ApiError, MIN_SERVER_PROTOCOL, parseOrigin, ServerApi, type SignedIn } from "./api.ts";
import { askControl, type ControlAnswer } from "./control.ts";
import { credentialExposure, loadCredential, removeCredential, saveCredential } from "./credential.ts";
import { exposure } from "./files.ts";
import { isHeadless } from "./headless.ts";
import type { Paths } from "./paths.ts";
import type { ServiceStatus } from "./service.ts";
import { type HeadlessSetting, type LinkSettings, loadSettings, saveSettings } from "./settings.ts";
import { lingering, serviceActive, systemctl, writeUnit } from "./systemd.ts";

export interface Io {
  out(line: string): void;
  err(line: string): void;
  ask(question: string, options?: { secret?: boolean }): Promise<string>;
  sleep(ms: number): Promise<void>;
  fetcher?: typeof fetch;
}

export interface Ctx {
  paths: Paths;
  io: Io;
  version: string;
}

/** A command failed in a way the owner can act on; main prints the message and exits 1. */
export class CommandError extends Error {}

// ---- settings ---------------------------------------------------------------------------------------------------------

/** Changes the saved settings, then tells the running service. Answers what the service said, if it runs. */
export async function changeSettings(
  ctx: Ctx,
  change: (settings: LinkSettings) => LinkSettings,
): Promise<ControlAnswer | undefined> {
  const next = change(loadSettings(ctx.paths.settings));
  saveSettings(ctx.paths.settings, next);
  return reloadService(ctx);
}

export async function reloadService(ctx: Ctx): Promise<ControlAnswer | undefined> {
  const answer = await askControl(ctx.paths.control, { op: "reload" });
  if (!answer) ctx.io.out("The service is not running; this applies when it starts (rei-link install-service).");
  else if (!answer.ok) throw new CommandError(answer.error);
  return answer;
}

// ---- login and logout -------------------------------------------------------------------------------------------------

export async function login(ctx: Ctx, args: { server?: string; password: boolean; name?: string }): Promise<void> {
  const { io, paths } = ctx;
  const previous = loadCredential(paths.credential);
  const typed = args.server ?? previous?.origin;
  if (!typed) throw new CommandError("Name the server: rei-link login https://rei.example.com");
  let origin: string;
  try {
    origin = parseOrigin(typed);
  } catch (error) {
    throw new CommandError((error as Error).message);
  }
  const api = new ServerApi(origin, io.fetcher);
  const label = (args.name ?? hostname()).trim().slice(0, 60) || "Linux machine";
  let signedIn: SignedIn;
  try {
    await api.checkVersion();
    signedIn = args.password ? await passwordLogin(api, io, label) : await codeLogin(api, io, label);
  } catch (error) {
    if (error instanceof ApiError || error instanceof CommandError) throw new CommandError(error.message);
    throw error;
  }
  saveCredential(paths.credential, { origin, token: signedIn.token, deviceId: signedIn.deviceId, label });
  io.out(`Signed in to ${origin} as "${label}".`);
  const answer = await askControl(paths.control, { op: "reload" });
  // A machine signs in once: the device it replaces is signed out (after the service moved to the new credential), so
  // the device list keeps one entry for it.
  if (previous) await new ServerApi(previous.origin, io.fetcher).logout(previous.token).catch(() => undefined);
  if (answer?.ok) io.out(statusLine(answer.status as ServiceStatus));
  else io.out("Next: rei-link install-service, to run Rei Link now and at every boot.");
}

async function passwordLogin(api: ServerApi, io: Io, label: string): Promise<SignedIn> {
  const state = await api.authState();
  if (state.setupRequired) throw new CommandError("This server has no account yet. Set it up in a browser first.");
  const password = await io.ask("Password: ", { secret: true });
  const totp = state.totpEnabled ? (await io.ask("Authenticator code: ")).trim() : undefined;
  return api.login(password, totp, label);
}

async function codeLogin(api: ServerApi, io: Io, label: string): Promise<SignedIn> {
  const start = await api.startDeviceCode(label);
  io.out("");
  io.out(`To sign in this machine, open Rei (${api.origin}) where you are already signed in, go to`);
  io.out("Settings → General → Account → Devices → Approve a device, and type this code:");
  io.out("");
  io.out(`    ${start.userCode}`);
  io.out("");
  io.out(`It works once, for ${Math.round(start.expiresIn / 60)} minutes. Waiting for approval…`);
  let interval = start.interval;
  const deadline = Date.now() + start.expiresIn * 1000 + 30_000;
  while (Date.now() < deadline) {
    await io.sleep(interval * 1000);
    try {
      return await api.pollDeviceCode(start.deviceCode);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.code === "authorization_pending" || error.code === "unreachable") continue;
      if (error.code === "slow_down") {
        interval += 5;
        continue;
      }
      if (error.code === "denied") throw new CommandError("The sign-in was refused in Rei.");
      if (error.code === "expired") throw new CommandError("The code expired. Run rei-link login again.");
      throw error;
    }
  }
  throw new CommandError("The code expired. Run rei-link login again.");
}

export async function logout(ctx: Ctx): Promise<void> {
  const credential = loadCredential(ctx.paths.credential);
  if (!credential) {
    ctx.io.out("This machine is not signed in.");
    return;
  }
  try {
    await new ServerApi(credential.origin, ctx.io.fetcher).logout(credential.token);
    ctx.io.out(`Signed out of ${credential.origin}; Rei no longer lists this machine.`);
  } catch (error) {
    ctx.io.err(
      `Could not reach ${credential.origin} to sign out (${(error as Error).message}). Sign this machine out under Settings → Devices.`,
    );
  }
  removeCredential(ctx.paths.credential);
  await askControl(ctx.paths.control, { op: "reload" });
}

// ---- start, stop, status ----------------------------------------------------------------------------------------------

export async function setLending(ctx: Ctx, on: boolean): Promise<void> {
  const answer = await askControl(ctx.paths.control, { op: on ? "start" : "stop" });
  if (answer && !answer.ok) throw new CommandError(answer.error);
  if (!answer) {
    saveSettings(ctx.paths.settings, { ...loadSettings(ctx.paths.settings), lend: on });
    ctx.io.out(
      on ? "Lending is on. The service is not running: start it with rei-link install-service." : "Lending is off.",
    );
    return;
  }
  ctx.io.out(on ? "Lending is on." : "Lending is off: the link is closed and everything Rei started here has stopped.");
  ctx.io.out(statusLine(answer.status as ServiceStatus));
}

/** One line on the link. */
export function statusLine(status: ServiceStatus): string {
  if (status.state === "signed_out") return `Link: signed out. ${status.problem ?? "Run: rei-link login <server>"}`;
  if (!status.lending) return "Link: off (lending is off; rei-link start turns it on).";
  if (status.state === "lending")
    return `Link: lending to ${status.origin} as "${status.label ?? "this machine"}"${status.connectedAt ? ` since ${new Date(status.connectedAt).toLocaleString()}` : ""}.`;
  return `Link: connecting to ${status.origin}${status.problem ? ` (${status.problem})` : ""}.`;
}

/** What `rei-link status` prints: the link, the machine, then each lender's lines. */
export function formatStatus(status: ServiceStatus, version: string): string[] {
  const lines = [`Rei Link ${version} · service running`, statusLine(status)];
  lines.push(`Machine: ${status.headless ? "headless (Rei calls it a server)" : "has a desktop"}.`);
  const { workspace, mcp, browser } = status.offers;
  const env = status.lenders.env as
    | {
        problem?: string;
        activity?: { folder: string; command: string; outsideSandbox: boolean }[];
        missing?: string[];
        readOnlyNow?: Record<string, string>;
        quarantined?: { from: string; to: string }[];
        guardProblem?: string;
      }
    | undefined;
  if (workspace)
    lines.push(
      `Folders: ${workspace.folders.map((f) => `${f.name}${f.readOnly ? " (read only)" : ""}`).join(", ")}; sandbox network ${workspace.sandboxNetwork ? "on" : "off"}.`,
    );
  else lines.push(`Folders: ${env?.problem ?? "none lent."}`);
  for (const run of env?.activity ?? [])
    lines.push(`  running in ${run.folder}${run.outsideSandbox ? " OUTSIDE the sandbox" : ""}: ${run.command}`);
  if (env?.missing?.length) lines.push(`  missing, so not lent: ${env.missing.join(", ")}`);
  for (const [name, why] of Object.entries(env?.readOnlyNow ?? {})) lines.push(`  ${name}: ${why}`);
  if (env?.guardProblem) lines.push(`  ${env.guardProblem}`);
  for (const moved of env?.quarantined ?? [])
    lines.push(
      `  a sandboxed command made ${moved.from}; Rei Link moved it to ${moved.to} (check it before using git there)`,
    );
  const servers = (
    status.lenders.mcp as
      | { servers?: { name: string; state: string; lastLine?: string; missing?: string[] }[] }
      | undefined
  )?.servers;
  if (mcp.length === 0 && !servers?.length) lines.push("MCP servers: none lent.");
  else
    lines.push(
      `MCP servers: ${(servers ?? mcp).map((s) => ("state" in s ? `${s.name} (${s.state})` : s.name)).join(", ")}.`,
    );
  for (const s of servers ?? []) {
    if (s.lastLine) lines.push(`  ${s.name}: ${s.lastLine}`);
    if (s.missing?.length) lines.push(`  ${s.name} has no value for ${s.missing.join(", ")}`);
  }
  const browserStatus = status.lenders.browser as { line?: string } | undefined;
  lines.push(
    browser
      ? `Browser: ${browser.name} ${browser.version}, Rei extension ${browser.extension}.`
      : `Browser: ${browserStatus?.line ?? "not lent."}`,
  );
  if (status.busy > 0) lines.push(`Rei is working here now (${status.busy} call${status.busy === 1 ? "" : "s"}).`);
  return lines;
}

export async function status(ctx: Ctx, json: boolean): Promise<void> {
  const answer = await askControl(ctx.paths.control, { op: "status" });
  if (answer?.ok) {
    const value = answer.status as ServiceStatus;
    if (json) ctx.io.out(JSON.stringify(value, null, 2));
    else for (const line of formatStatus(value, ctx.version)) ctx.io.out(line);
    return;
  }
  const credential = loadCredential(ctx.paths.credential);
  const settings = loadSettings(ctx.paths.settings);
  if (json) {
    ctx.io.out(JSON.stringify({ running: false, signedIn: Boolean(credential), lending: settings.lend }, null, 2));
    return;
  }
  ctx.io.out(`Rei Link ${ctx.version} · service not running (rei-link install-service starts it).`);
  ctx.io.out(
    credential
      ? `Signed in to ${credential.origin} as "${credential.label}".`
      : "Not signed in: rei-link login <server>.",
  );
  ctx.io.out(
    `Lending is ${settings.lend ? "on" : "off"}; ${settings.folders.length} folder(s), ${settings.mcpServers.length} MCP server(s).`,
  );
}

// ---- the systemd service ----------------------------------------------------------------------------------------------

export async function installService(ctx: Ctx, script: string): Promise<void> {
  const { io, paths } = ctx;
  let real: string;
  try {
    real = realpathSync(script);
  } catch {
    real = script;
  }
  if (/[\\/]_npx[\\/]/.test(real))
    throw new CommandError(
      "Install Rei Link first (npm i -g rei-link), then run rei-link install-service: npx's copy goes away.",
    );
  writeUnit(paths.unit, process.execPath, real);
  io.out(`Wrote ${paths.unit}.`);
  try {
    systemctl("daemon-reload");
    systemctl("enable", "rei-link.service");
    systemctl("restart", "rei-link.service");
  } catch (error) {
    throw new CommandError(
      `systemctl --user failed: ${(error as { stderr?: string }).stderr?.trim() || (error as Error).message}. Is this a systemd system with a user session?`,
    );
  }
  io.out(
    serviceActive()
      ? "Rei Link is running and starts at every boot."
      : "Rei Link did not start: journalctl --user -u rei-link",
  );
  const linger = lingering();
  if (linger === false)
    io.out(`To keep it running without a login, turn on lingering once: loginctl enable-linger ${userInfo().username}`);
  if (!loadCredential(paths.credential)) io.out("Next: rei-link login <server>");
}

export async function uninstallService(ctx: Ctx): Promise<void> {
  try {
    systemctl("disable", "--now", "rei-link.service");
  } catch {
    // Not installed or already stopped.
  }
  ctx.io.out("Rei Link no longer runs at boot. Your settings and sign-in stay (rei-link logout signs out).");
}

// ---- headless ---------------------------------------------------------------------------------------------------------

export async function configHeadless(ctx: Ctx, value: string | undefined): Promise<void> {
  if (value !== "auto" && value !== "on" && value !== "off") {
    const settings = loadSettings(ctx.paths.settings);
    ctx.io.out(
      `headless: ${settings.headless} (this machine counts as ${isHeadless(settings.headless) ? "headless" : "having a desktop"}).`,
    );
    ctx.io.out("Change it with: rei-link config headless auto|on|off");
    return;
  }
  await changeSettings(ctx, (s) => ({ ...s, headless: value as HeadlessSetting }));
  ctx.io.out(`headless: ${value}.`);
}

// ---- doctor -----------------------------------------------------------------------------------------------------------

export interface Check {
  name: string;
  run(ctx: Ctx): Promise<{ ok: boolean | "warn"; detail: string }>;
}

export const CORE_CHECKS: Check[] = [
  {
    name: "Linux",
    run: async () =>
      process.platform === "linux"
        ? { ok: true, detail: "Linux." }
        : { ok: false, detail: `Rei Link for Linux runs on Linux; this is ${process.platform}.` },
  },
  {
    name: "Node.js",
    run: async () => {
      const major = Number(process.versions.node.split(".")[0]);
      return major >= 26
        ? { ok: true, detail: `Node.js ${process.versions.node}.` }
        : { ok: false, detail: `Node.js ${process.versions.node}; Rei Link needs 26 or newer.` };
    },
  },
  {
    name: "Private files",
    run: async (ctx) => {
      const problems = [ctx.paths.credential, ctx.paths.secrets, ctx.paths.browser, ctx.paths.settings]
        .map(exposure)
        .filter((p): p is string => p !== undefined);
      return problems.length
        ? { ok: false, detail: problems.join(" ") }
        : { ok: true, detail: "Only you can read them." };
    },
  },
  {
    name: "Sign-in",
    run: async (ctx) => {
      if (credentialExposure(ctx.paths.credential))
        return { ok: false, detail: "The credential file is readable by others." };
      const credential = loadCredential(ctx.paths.credential);
      if (!credential) return { ok: false, detail: "Not signed in: rei-link login <server>." };
      const api = new ServerApi(credential.origin, ctx.io.fetcher);
      try {
        const protocol = await api.checkVersion();
        const signedIn = await api.touch(credential.token);
        return signedIn
          ? { ok: true, detail: `Signed in to ${credential.origin} (protocol ${protocol}).` }
          : { ok: false, detail: `${credential.origin} no longer accepts this machine's sign-in: rei-link login.` };
      } catch (error) {
        return {
          ok: false,
          detail:
            error instanceof ApiError && error.code === "server_outdated"
              ? error.message
              : `Cannot check ${credential.origin}: ${(error as Error).message} (needs protocol ${MIN_SERVER_PROTOCOL}).`,
        };
      }
    },
  },
  {
    name: "Service",
    run: async (ctx) => {
      const answer = await askControl(ctx.paths.control, { op: "status" }, 5000).catch(() => undefined);
      if (answer?.ok) return { ok: true, detail: statusLine(answer.status as ServiceStatus) };
      return { ok: false, detail: "Not running: rei-link install-service (logs: journalctl --user -u rei-link)." };
    },
  },
  {
    name: "Start at boot",
    run: async () => {
      const linger = lingering();
      if (linger === undefined) return { ok: "warn", detail: "Cannot tell whether lingering is on (no loginctl)." };
      return linger
        ? { ok: true, detail: "Lingering is on: Rei Link starts at boot without a login." }
        : {
            ok: "warn",
            detail: `Lingering is off: Rei Link stops when you log out. loginctl enable-linger ${userInfo().username}`,
          };
    },
  },
];

export async function doctor(ctx: Ctx, checks: readonly Check[]): Promise<boolean> {
  let healthy = true;
  for (const check of checks) {
    let result: { ok: boolean | "warn"; detail: string };
    try {
      result = await check.run(ctx);
    } catch (error) {
      result = { ok: false, detail: (error as Error).message };
    }
    if (result.ok === false) healthy = false;
    const mark = result.ok === true ? "✓" : result.ok === "warn" ? "!" : "✗";
    ctx.io.out(`${mark} ${check.name}: ${result.detail}`);
  }
  return healthy;
}
