#!/usr/bin/env node
// The `rei-link` command (npm bin). Everything is in main.ts; this file only runs it.
import { CommandError, type Ctx } from "./commands.ts";
import { main, realIo } from "./main.ts";
import { linkPaths } from "./paths.ts";
import { linkVersion } from "./version.ts";

const ctx: Ctx = { paths: linkPaths(), io: realIo(), version: linkVersion() };
const command = process.argv[2];
if (process.platform !== "linux" && !["--version", "version", "help", "--help", "-h", undefined].includes(command)) {
  ctx.io.err(`Rei Link for Linux runs on Linux; this is ${process.platform}. On a Mac, Rei for Mac lends instead.`);
  process.exit(1);
}
const major = Number(process.versions.node.split(".")[0]);
if (major < 26) {
  ctx.io.err(`Rei Link needs Node.js 26 or newer; this is ${process.versions.node}.`);
  process.exit(1);
}
main(process.argv.slice(2), ctx).then(
  (code) => process.exit(code),
  (error: unknown) => {
    ctx.io.err(error instanceof CommandError ? error.message : `Rei Link failed: ${(error as Error).stack ?? error}`);
    process.exit(1);
  },
);
