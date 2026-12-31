// The device link's WebSocket (ADR 0033): GET /api/devices/current/link, routed here by node/upgrades.ts. Only a native
// device lends, so only its bearer credential is accepted: no cookie, and a request carrying an Origin header (any
// browser page) is denied. A failed check completes the handshake and closes with LIVE_CLOSE_DENIED, so the client can
// tell "denied" from a network error. Frames go to the DeviceLinks registry.
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { DEVICE_LINK_PATH, LINK_CLOSE_REVOKED, LIVE_CLOSE_DENIED, NATIVE_CLIENT_KINDS } from "@rei/protocol";
import { type RawData, WebSocketServer } from "ws";
import { type AuthService, bearerToken } from "../auth/service.ts";
import type { DeviceLinks } from "../devices/links.ts";
import type { Logger } from "../util/log.ts";
import type { UpgradeHandler } from "./upgrades.ts";

const PING_MS = 25_000;
/** A link that has not answered a ping for this long is closed. */
const DEAD_MS = 60_000;
/** A page snapshot, a screenshot, or a 25 MiB upload riding in one CDP message as base64 (about 34 MiB). */
const MAX_PAYLOAD = 64 * 1024 * 1024;

export interface DeviceLinkDeps {
  links: DeviceLinks;
  auth: Pick<AuthService, "device" | "watchDeviceRevocation">;
  log: Logger;
  /** Test hooks. */
  pingMs?: number;
  deadMs?: number;
}

const toBytes = (data: RawData): Uint8Array =>
  Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? new Uint8Array(data) : data;

export function deviceLinkUpgrade(deps: DeviceLinkDeps): UpgradeHandler {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
  const pingMs = deps.pingMs ?? PING_MS;
  const deadMs = deps.deadMs ?? DEAD_MS;

  const handle = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      // Frames that arrive while the credential is checked wait for it.
      const queued: { data: RawData; binary: boolean }[] = [];
      let connection: ReturnType<DeviceLinks["attach"]> | undefined;
      let unwatchRevocation: (() => void) | undefined;
      let lastPong = Date.now();
      ws.on("message", (data: RawData, binary: boolean) => {
        if (ws.readyState !== ws.OPEN) return;
        if (!connection) queued.push({ data, binary });
        else if (binary) connection.binary(toBytes(data));
        else connection.text(data.toString());
      });
      ws.on("pong", () => {
        lastPong = Date.now();
      });
      const alive = setInterval(() => {
        if (ws.readyState !== ws.OPEN) return;
        if (Date.now() - lastPong > deadMs) {
          deps.log.info("device.link_dead", {});
          ws.terminate();
          return;
        }
        ws.ping();
      }, pingMs);
      alive.unref();
      ws.on("close", () => {
        clearInterval(alive);
        unwatchRevocation?.();
        connection?.closed();
      });
      ws.on("error", () => ws.terminate());

      const deny = () => ws.close(LIVE_CLOSE_DENIED, "denied");
      void (async () => {
        const bearer = bearerToken(req.headers.authorization);
        if (!bearer || req.headers.origin !== undefined) return deny();
        const device = await deps.auth.device(bearer);
        if (!device || !NATIVE_CLIENT_KINDS.includes(device.kind)) return deny();
        if (ws.readyState !== ws.OPEN) return;
        unwatchRevocation = deps.auth.watchDeviceRevocation(device.id, () => {
          deps.links.close(device.id, LINK_CLOSE_REVOKED, "revoked");
          ws.close(LINK_CLOSE_REVOKED, "revoked");
        });
        if (!unwatchRevocation) {
          ws.close(LINK_CLOSE_REVOKED, "revoked");
          return;
        }
        connection = deps.links.attach(device, {
          sendText: (text) => ws.readyState === ws.OPEN && ws.send(text),
          sendBinary: (bytes) => ws.readyState === ws.OPEN && ws.send(bytes, { binary: true }),
          close: (code, reason) => ws.close(code, reason.slice(0, 100)),
        });
        for (const { data, binary } of queued.splice(0)) {
          if (binary) connection.binary(toBytes(data));
          else connection.text(data.toString());
        }
      })().catch((error: unknown) => {
        deps.log.warn("device.link_failed", { error: error instanceof Error ? error.name : "error" });
        ws.close(1011, "error");
      });
    });
  };

  return {
    matches: (pathname) => pathname === DEVICE_LINK_PATH,
    handle,
    close: () => {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}
