// The device link (ADR 0033, docs/device-link.md): a signed-in native client opens one WebSocket to the server and
// lends tools over it. Text frames are the JSON messages below; binary frames carry byte streams and file transfers.
// The server checks every text frame it receives against DeviceToServerSchema.

import {
  arr,
  bool,
  int,
  lit,
  nullable,
  obj,
  oneOf,
  opt,
  type Static,
  str,
  union,
  unknown,
} from "@earendil-works/pi-schema";
import { named } from "./define.ts";

export const DEVICE_LINK_PROTOCOL = 1;
export const DEVICE_LINK_PATH = "/api/devices/current/link";

/** A second link for the same device replaced this one. */
export const LINK_CLOSE_REPLACED = 4409;
/** The device was revoked or signed out. */
export const LINK_CLOSE_REVOKED = 4410;

/** Each binary frame starts with the 16-byte stream id; the rest is data. A frame with no data closes the stream. */
export const STREAM_ID_BYTES = 16;
/** The most data one binary frame carries. */
export const STREAM_CHUNK_BYTES = 1024 * 1024;

const key = str({ pattern: "^[a-z0-9_-]{1,40}$", description: "Stable id of a lent item on its device." });
const name = str({ minLength: 1, maxLength: 120 });
const streamId = str({ pattern: "^[0-9a-f]{32}$", description: "A stream id: 16 bytes as lowercase hex." });
const channel = str({
  pattern: "^[a-z][a-z0-9-]{0,30}(:[a-z0-9_-]{1,40})?$",
  description: "browser, env, env-outside, or mcp:<key>.",
});

export const LinkErrorCodeSchema = oneOf([
  "refused",
  "unavailable",
  "not_found",
  "too_large",
  "timeout",
  "cancelled",
  "failed",
]);
export type LinkErrorCode = Static<typeof LinkErrorCodeSchema>;

export const DeviceOffersSchema = named(
  "DeviceOffers",
  obj({
    /** The owner's browser, while its switch is on and the extension is connected. */
    browser: nullable(
      obj({
        name,
        version: str({ maxLength: 40 }),
        extension: str({ maxLength: 40 }),
        /** Optional: the owner enabled human-paced pointer movement and typing for this device browser. */
        humanInput: opt(bool()),
      }),
    ),
    /** Folders a chat can work in, while the switch is on and at least one folder is added. */
    workspace: nullable(
      obj({
        folders: arr(obj({ key, name, path: str({ minLength: 1, maxLength: 1024 }), readOnly: bool() }), {
          maxItems: 50,
        }),
        os: oneOf(["macos", "linux", "windows"]),
        shell: str({ maxLength: 200 }),
        home: str({ maxLength: 1024 }),
        sandboxNetwork: bool(),
        envVersion: str({ maxLength: 40 }),
        /** Optional (ADR 0035): the machine has no screen or desktop, such as a home server. */
        headless: opt(bool()),
      }),
    ),
    /** Local MCP servers. `fingerprint`: SHA-256 hex of the command, arguments, environment names and folder. */
    mcp: arr(obj({ key, name, fingerprint: str({ pattern: "^[0-9a-f]{64}$" }) }), { maxItems: 50 }),
  }),
);
export type DeviceOffers = Static<typeof DeviceOffersSchema>;

export const NO_OFFERS: DeviceOffers = { browser: null, workspace: null, mcp: [] };

/** A file that follows an event as binary frames on `stream`, checked against `size` and `sha256` when it ends. */
const TransferSchema = obj({ stream: streamId, size: int({ minimum: 0 }), sha256: str({ pattern: "^[0-9a-f]{64}$" }) });

export const DeviceToServerSchema = union([
  obj({
    type: lit("hello"),
    protocol: int(),
    client: obj({
      kind: oneOf(["ios", "android", "macos", "windows", "linux", "cli"]),
      version: str({ maxLength: 40 }),
    }),
    offers: DeviceOffersSchema,
  }),
  obj({ type: lit("offers"), offers: DeviceOffersSchema }),
  obj({ type: lit("result"), id: str({ maxLength: 40 }), result: unknown() }),
  obj({ type: lit("error"), id: str({ maxLength: 40 }), code: LinkErrorCodeSchema, message: str({ maxLength: 1000 }) }),
  obj({ type: lit("event"), channel, event: unknown(), transfer: opt(TransferSchema) }),
]);
export type DeviceToServer = Static<typeof DeviceToServerSchema>;

export const ServerToDeviceSchema = union([
  obj({
    type: lit("welcome"),
    deviceId: str(),
    label: str(),
    /** The largest file transfer the server accepts; a bigger one is sent as its event alone. */
    limits: obj({ transferBytes: int({ minimum: 0 }) }),
  }),
  obj({
    type: lit("call"),
    id: str(),
    channel,
    method: str({ maxLength: 60 }),
    params: unknown(),
    deadlineMs: int({ minimum: 0 }),
  }),
  obj({ type: lit("cancel"), id: str() }),
]);
export type ServerToDevice = Static<typeof ServerToDeviceSchema>;

/** What a device list says about a device's link. */
export const DeviceLinkStateSchema = named(
  "DeviceLinkState",
  obj({ online: bool(), connectedAt: opt(int()), offers: opt(DeviceOffersSchema) }),
);
export type DeviceLinkState = Static<typeof DeviceLinkStateSchema>;

const HEX = "0123456789abcdef";

/** A binary frame: the stream id, then the data (empty closes the stream). */
export function encodeStreamFrame(stream: string, data: Uint8Array): Uint8Array {
  if (!/^[0-9a-f]{32}$/.test(stream)) throw new Error("invalid stream id");
  const frame = new Uint8Array(STREAM_ID_BYTES + data.length);
  for (let i = 0; i < STREAM_ID_BYTES; i++) frame[i] = Number.parseInt(stream.slice(i * 2, i * 2 + 2), 16);
  frame.set(data, STREAM_ID_BYTES);
  return frame;
}

/** The stream id and data of a binary frame, or undefined when it is too short to hold an id. */
export function decodeStreamFrame(frame: Uint8Array): { stream: string; data: Uint8Array } | undefined {
  if (frame.length < STREAM_ID_BYTES) return undefined;
  let stream = "";
  for (let i = 0; i < STREAM_ID_BYTES; i++) {
    const byte = frame[i]!;
    stream += HEX[byte >> 4]! + HEX[byte & 15]!;
  }
  return { stream, data: frame.subarray(STREAM_ID_BYTES) };
}
