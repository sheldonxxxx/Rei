// The server suites that need a real Chromium: each reads REI_BROWSER_CDP and skips without it, so the ordinary test run
// never runs them. scripts/browser-drivers.mjs runs them all against a headless Chrome (CI's browser-drivers job), and
// tests/quality/browser-suites.test.mjs checks that this list names every such file. The longest run first, so the files
// that run side by side finish close together.
export const SUITES = [
  "apps/server/test/browser-cdp.test.ts",
  "apps/server/test/browser-driver-conformance.test.ts",
  "apps/server/test/direct-cdp-driver.test.ts",
  "apps/server/test/browser-device.test.ts",
  "apps/server/test/device-cdp-relay.test.ts",
];
