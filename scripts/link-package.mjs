#!/usr/bin/env node
// Builds the npm package rei-link from apps/link: Rei Link for Linux (ADR 0035), `npm i -g rei-link`.
//
//   node scripts/link-package.mjs [--out <dir>] [--version <x.y.z>] [--tag <vX.Y.Z>]
//
// It writes <out> (default apps/link/dist/npm): package.json, dist/rei-link.mjs (the command as one file, with
// @rei/protocol, @rei/device-pairing and @rei/logging bundled in), pi-env.sha256, README.md and LICENSE. Two runtime
// dependencies stay real packages, pinned to the versions the repository locks: ws, and @earendil-works/pi-env, whose
// Linux binaries Rei Link runs after checking them against pi-env.sha256. `npm publish <out>` or `npm pack <out>` takes
// it from there. apps/link stays a private workspace; this folder is generated, never committed.
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { build } from "esbuild";

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "..");
const LINK = join(ROOT, "apps/link");
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const fail = (message) => {
  console.error(`link-package: ${message}`);
  process.exit(1);
};

const { values: opts } = parseArgs({
  options: { out: { type: "string" }, version: { type: "string" }, tag: { type: "string" } },
});
const rootManifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const linkManifest = JSON.parse(readFileSync(join(LINK, "package.json"), "utf8"));
const version = opts.version ?? linkManifest.version;
if (!SEMVER.test(version)) fail(`not a release version: ${version}`);
if (opts.tag !== undefined && opts.tag !== `v${version}`)
  fail(`the version ${version} does not match the tag ${opts.tag}`);

const out = resolve(opts.out ?? join(LINK, "dist/npm"));
const above = relative(out, ROOT);
if (!above.startsWith("..") && !isAbsolute(above))
  fail("--out must be a folder of its own, not the repository or above it");
rmSync(out, { recursive: true, force: true });

const RUNTIME = ["ws", "@earendil-works/pi-env"];
const bundle = join(out, "dist/rei-link.mjs");
await build({
  entryPoints: [join(LINK, "src/bin.ts")],
  outfile: bundle,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node26",
  external: RUNTIME,
  legalComments: "eof",
  define: { __REI_LINK_VERSION__: JSON.stringify(version) },
  banner: {
    js: 'import { createRequire as __reiCreateRequire } from "node:module";\nconst require = __reiCreateRequire(import.meta.url);',
  },
  logLevel: "warning",
});
chmodSync(bundle, 0o755);

// The locked versions of the runtime dependencies, so the package runs what the tests ran.
const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8"));
const dependencies = {};
for (const name of RUNTIME) {
  const locked = lock.packages?.[`node_modules/${name}`]?.version;
  if (!locked) fail(`${name} is not in package-lock.json`);
  dependencies[name] = locked;
}
if (
  dependencies["@earendil-works/pi-env"] !==
  (linkManifest.dependencies["@earendil-works/pi-env"] ?? dependencies["@earendil-works/pi-env"])
)
  fail("apps/link pins another pi-env than the lock file holds");

copyFileSync(join(LINK, "pi-env.sha256"), join(out, "pi-env.sha256"));
copyFileSync(join(ROOT, "LICENSE"), join(out, "LICENSE"));
copyFileSync(join(LINK, "README.npm.md"), join(out, "README.md"));
const repository = rootManifest.repository ?? "https://github.com/sheldonxxxx/Rei";
const repoUrl = (typeof repository === "string" ? repository : repository.url)
  .replace(/^git\+/, "")
  .replace(/\.git$/, "");
mkdirSync(out, { recursive: true });
writeFileSync(
  join(out, "package.json"),
  `${JSON.stringify(
    {
      name: "rei-link",
      version,
      description: "Rei Link for Linux: lend a Linux machine's folders, local MCP servers and browser to Rei's agents.",
      license: "MIT",
      type: "module",
      bin: { "rei-link": "dist/rei-link.mjs" },
      files: ["dist/", "pi-env.sha256"],
      os: ["linux"],
      engines: { node: ">=26" },
      dependencies,
      repository: { type: "git", url: `git+${repoUrl}.git` },
      homepage: repoUrl,
      bugs: { url: `${repoUrl}/issues` },
      keywords: ["ai", "agent", "self-hosted", "linux", "mcp"],
    },
    null,
    2,
  )}\n`,
);
console.log(`rei-link ${version} → ${relative(process.cwd(), out) || "."}`);
