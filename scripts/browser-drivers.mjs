#!/usr/bin/env node
// Runs every server suite that needs a real Chromium (the ones that read REI_BROWSER_CDP and skip without it), each file
// against its own headless Chrome or Chromium started here, with the flags the browser container's wake.sh relies on.
// Suites that share one browser starve each other of windows and dialogs (on a Mac, 52 of 136 tests failed that way), so
// each gets its own; up to REI_BROWSER_JOBS of them run at once (default: half the CPUs, at least one). Name suite files
// as arguments to run only those. CHROME_PATH picks the browser; otherwise the first one found on PATH (or the usual
// macOS location) is used.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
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

/** Starts one headless Chrome with its own profile; resolves to its DevTools endpoint and a way to stop it. */
async function startChrome() {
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
  const stop = async () => {
    if (chrome.exitCode === null && chrome.signalCode === null) {
      const exited = new Promise((resolve) => chrome.once("exit", resolve));
      chrome.kill("SIGKILL");
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    }
    // Chrome's helper processes can still be writing the profile for a moment after the main one exits.
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (error) {
      console.error(`Could not remove ${profile}: ${error.message}`);
    }
  };
  try {
    const file = join(profile, "DevToolsActivePort");
    const end = Date.now() + 30_000;
    while (Date.now() < end && chrome.exitCode === null) {
      const port = existsSync(file) ? readFileSync(file, "utf8").split("\n")[0]?.trim() : undefined;
      if (port) return { endpoint: `http://127.0.0.1:${port}`, stop };
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`${browser} did not open a DevTools port.\n${chromeLog}`);
  } catch (error) {
    await stop();
    throw error;
  }
}

/** Runs one suite file against its own Chrome; its output is printed in one piece when it ends, so suites don't mix. */
async function runSuite(suite) {
  const started = Date.now();
  let chrome;
  let output = "";
  let code = 1;
  try {
    chrome = await startChrome();
    const child = spawn("npx", ["vitest", "run", "--project", "server", suite], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, REI_BROWSER_CDP: chrome.endpoint, FORCE_COLOR: process.env.FORCE_COLOR ?? "1" },
    });
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    code = await new Promise((resolve) => {
      child.once("error", (error) => {
        output += `${error.message}\n`;
        resolve(1);
      });
      child.once("close", (status) => resolve(status ?? 1));
    });
  } catch (error) {
    output += `${error instanceof Error ? error.message : error}\n`;
  } finally {
    await chrome?.stop();
  }
  const seconds = Math.round((Date.now() - started) / 1000);
  console.log(`\n=== ${suite}: ${code === 0 ? "passed" : "FAILED"} in ${seconds}s ===\n${output}`);
  return { suite, code, seconds };
}

const wanted = process.argv.slice(2);
const unknown = wanted.filter((suite) => !SUITES.includes(suite));
if (unknown.length > 0) {
  console.error(`Not a real-Chromium suite (scripts/browser-suites.mjs): ${unknown.join(", ")}`);
  process.exit(2);
}
const queue = wanted.length > 0 ? [...wanted] : [...SUITES];
const jobs = Math.max(1, Number(process.env.REI_BROWSER_JOBS) || Math.floor(availableParallelism() / 2));
console.log(`Running ${queue.length} suites with ${browser}, up to ${Math.min(jobs, queue.length)} at once`);
const results = [];
await Promise.all(
  Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    for (let suite = queue.shift(); suite; suite = queue.shift()) results.push(await runSuite(suite));
  }),
);
for (const { suite, code, seconds } of results) console.log(`${code === 0 ? "passed" : "FAILED"} ${seconds}s ${suite}`);
process.exit(results.every(({ code }) => code === 0) ? 0 : 1);
