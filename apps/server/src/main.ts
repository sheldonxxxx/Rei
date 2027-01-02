// Entry point of the control-plane server: `node src/main.ts`. Everything it reads comes from the environment
// (see src/node/config.ts); everything it does lives in createControlPlane.
import { serve } from "@hono/node-server";
import { browserLiveUpgrade } from "./node/browser-live.ts";
import { readConfig } from "./node/config.ts";
import { deviceLinkUpgrade } from "./node/device-link.ts";
import { createNodeHost } from "./node/host.ts";
import { attachUpgrades } from "./node/upgrades.ts";
import { voiceTranscribeUpgrade } from "./node/voice-ws.ts";
import { waitForRoom } from "./node/wait-for-room.ts";
import { surviveDiskFull } from "./util/disk-full.ts";
import { createLogger } from "./util/log.ts";

const config = readConfig();
// As the container's first process, Node gets no default action for these signals: until the server is up, just exit.
const exit = () => process.exit(0);
process.on("SIGTERM", exit);
process.on("SIGINT", exit);
await waitForRoom({
  dataDir: config.dataDir,
  host: config.host,
  port: config.port,
  log: createLogger((line) => process.stdout.write(`${line}\n`), undefined, config.logLevel),
});
process.off("SIGTERM", exit);
process.off("SIGINT", exit);
const host = await createNodeHost(config);
await host.plane.start();
// Only once it is up: a start that fails halfway must end, not carry on without its missing parts.
surviveDiskFull(process, host.log);

// Node's default gives a request 5 minutes to arrive in full, which a 1 GiB upload over a slow link can miss. An hour
// covers about 300 KB/s; headers still have to arrive within Node's own 60 seconds.
const REQUEST_TIMEOUT_MS = 60 * 60 * 1000;

const server = serve(
  {
    fetch: host.plane.app.fetch,
    port: config.port,
    hostname: config.host,
    serverOptions: { requestTimeout: REQUEST_TIMEOUT_MS },
  },
  (info) => {
    host.log.info("server.listening", { port: info.port, host: config.host, mode: config.control.mode });
  },
);

// WebSockets: the browser live view (when the browser is on) and the device link.
const closeSockets = attachUpgrades(server, [
  ...(host.plane.browser
    ? [
        browserLiveUpgrade({
          live: host.plane.browser.live,
          auth: host.plane.auth,
          store: host.plane.store,
          log: host.log,
          publicUrl: config.control.publicUrl,
        }),
      ]
    : []),
  deviceLinkUpgrade({ links: host.plane.deviceLinks, auth: host.plane.auth, log: host.log }),
  voiceTranscribeUpgrade({
    ...(host.plane.voice ? { voice: host.plane.voice } : {}),
    faux: config.control.mode === "faux",
    auth: host.plane.auth,
    store: host.plane.store,
    log: host.log,
    publicUrl: config.control.publicUrl,
  }),
]);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  host.log.info("server.stopping", { signal });
  const hardStop = setTimeout(() => process.exit(1), 15_000);
  hardStop.unref();
  closeSockets();
  server.close();
  (server as { closeAllConnections?: () => void }).closeAllConnections?.();
  await host.plane.stop();
  host.closeDb();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
