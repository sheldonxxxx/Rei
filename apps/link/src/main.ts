// `rei-link`: Rei Link for Linux (ADR 0035). It lends this machine to Rei's agents over a link it opens to the server:
// folders to work in (inside bubblewrap), local MCP servers and, with a desktop, the browser. `rei-link serve` is the
// service systemd runs; every other command configures it or reports on it.
import { parseArgs } from "node:util";
import { createLogger, parseLogLevel } from "@rei/logging";
import {
  CORE_CHECKS,
  CommandError,
  type Ctx,
  configHeadless,
  doctor,
  type Io,
  installService,
  login,
  logout,
  setLending,
  status,
  uninstallService,
} from "./commands.ts";
import { MODULES } from "./modules.ts";
import { ask } from "./prompt.ts";
import { LinkService } from "./service.ts";

const USAGE = `Rei Link for Linux: lend this machine to Rei's agents.

Sign in and run
  rei-link login <server> [--name <label>] [--password]
                                   Sign in by a code you approve in Rei (or with the password)
  rei-link install-service         Run Rei Link now and at every boot (systemd user service)
  rei-link start | stop            Turn lending on, or off at once
  rei-link status [--json]         What is lent and what Rei is doing here
  rei-link doctor                  Find problems and how to fix them
  rei-link logout                  Sign this machine out of Rei
  rei-link uninstall-service       Stop running at boot

Configure
  rei-link config headless auto|on|off
                                   Whether Rei treats this machine as a server with no screen

  rei-link serve                   The service itself (systemd runs this)
  rei-link --version`;

export function realIo(): Io {
  return {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    ask,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

async function serve(ctx: Ctx): Promise<void> {
  const log = createLogger({ service: "rei-link", level: parseLogLevel(process.env.REI_LOG_LEVEL) });
  const service = new LinkService({
    paths: ctx.paths,
    log,
    version: ctx.version,
    lenders: (context) => MODULES.flatMap((m) => (m.lender ? [m.lender(context)] : [])),
  });
  await service.start();
  const stop = async () => {
    await service.close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void stop());
  process.once("SIGINT", () => void stop());
  await new Promise(() => {});
}

export async function main(argv: string[], ctx: Ctx): Promise<number> {
  const [command, ...rest] = argv;
  const { io } = ctx;
  switch (command) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      io.out([USAGE, ...MODULES.flatMap((m) => (m.usage ? [m.usage] : []))].join("\n\n"));
      return 0;
    case "--version":
    case "version":
      io.out(ctx.version);
      return 0;
    case "login": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { password: { type: "boolean", default: false }, name: { type: "string" } },
      });
      await login(ctx, {
        ...(positionals[0] ? { server: positionals[0] } : {}),
        password: values.password ?? false,
        ...(values.name ? { name: values.name } : {}),
      });
      return 0;
    }
    case "logout":
      await logout(ctx);
      return 0;
    case "start":
    case "stop":
      await setLending(ctx, command === "start");
      return 0;
    case "status":
      await status(ctx, rest.includes("--json"));
      return 0;
    case "doctor":
      return (await doctor(ctx, [...CORE_CHECKS, ...MODULES.flatMap((m) => m.checks ?? [])])) ? 0 : 1;
    case "install-service":
      await installService(ctx, process.argv[1] ?? "");
      return 0;
    case "uninstall-service":
      await uninstallService(ctx);
      return 0;
    case "config":
      if (rest[0] !== "headless") throw new CommandError("Usage: rei-link config headless auto|on|off");
      await configHeadless(ctx, rest[1]);
      return 0;
    case "serve":
      await serve(ctx);
      return 0;
  }
  for (const module of MODULES) {
    const run = module.commands?.[command];
    if (run) {
      await run(ctx, rest);
      return 0;
    }
  }
  io.err(`Unknown command: ${command}\n\n${USAGE}`);
  return 2;
}
