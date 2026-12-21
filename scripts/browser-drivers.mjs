#!/usr/bin/env node
// Runs every server suite that needs a real Chromium (the ones that read REI_BROWSER_CDP and skip without it) against a
// headless Chrome or Chromium started here, with the flags the browser container's wake.sh relies on. CHROME_PATH picks
// the browser; otherwise the first one found on PATH (or the usual macOS location) is used.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUITES } from "./browser-suites.mjs";

const CANDIDATES = [
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];

function findBrowser() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  for (const candidate of CANDIDATES) {
    if (candidate.startsWith("/")) {
      if (existsSync(candidate)) return candidate;
    } else if (spawnSync("which", [candidate], { stdio: "ignore" }).status === 0) {
      return candidate;
    }
  }
  return undefined;
}

const browser = findBrowser();
if (!browser) {
  console.error("No Chrome or Chromium found. Install one or set CHROME_PATH.");
  process.exit(1);
}

const profile = mkdtempSync(join(tmpdir(), "rei-browser-drivers-"));
const chrome = spawn(
  browser,
  [
    "--headless=new",
    `--user-data-dir=${profile}`,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-dev-shm-usage",
    "--disable-extensions",
    "--disable-sync",
    "--disable-component-update",
    // The ref generations treat a document the back-forward cache restores as gone (see containers/browser/wake.sh).
    "--disable-back-forward-cache",
    "--window-size=1280,900",
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "pipe"] },
);
let chromeLog = "";
chrome.stderr.on("data", (chunk) => {
  chromeLog = (chromeLog + chunk).slice(-8_000);
});

async function cleanUp() {
  if (chrome.exitCode === null && chrome.signalCode === null) {
    const exited = new Promise((resolve) => chrome.once("exit", resolve));
    chrome.kill("SIGKILL");
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
  }
  // Chrome's helper processes can still be writing the profile for a moment after the main one exits.
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

async function devtoolsPort() {
  const file = join(profile, "DevToolsActivePort");
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    if (chrome.exitCode !== null) break;
    if (existsSync(file)) {
      const port = readFileSync(file, "utf8").split("\n")[0]?.trim();
      if (port) return port;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${browser} did not open a DevTools port.\n${chromeLog}`);
}

let code = 1;
try {
  const endpoint = `http://127.0.0.1:${await devtoolsPort()}`;
  console.log(`Running ${SUITES.length} suites against ${browser} at ${endpoint}`);
  // One file at a time: the suites share this one Chrome, and run side by side they starve each other of windows and
  // dialogs (on a Mac, 52 of 136 tests failed in parallel and all passed in series).
  const run = spawnSync("npx", ["vitest", "run", "--project", "server", "--no-file-parallelism", ...SUITES], {
    stdio: "inherit",
    env: { ...process.env, REI_BROWSER_CDP: endpoint },
  });
  code = run.status ?? 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
} finally {
  await cleanUp().catch((error) => console.error(`Could not remove ${profile}: ${error.message}`));
}
process.exit(code);
