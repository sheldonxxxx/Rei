# Device link

A signed-in native client can lend tools from its own machine to Rei's agents over one WebSocket it opens: folders a chat can work in, the owner's browser and local MCP servers. The decision and its reasons are in [ADR 0033](adr/0033-devices-lend-tools-over-a-link-they-open.md). This page is for client authors. What the agent can do with each lent tool, and how the owner turns it on, comes with the tools.

So far the server side of the link exists: the endpoint, the registry of linked devices and what they lend, calls, byte streams and file transfers, and the device list's link state. Nothing uses a lent tool yet.

## Connecting

`GET /api/devices/current/link` upgrades to a WebSocket.

- Send the device credential as `Authorization: Bearer <token>`. Only devices of a native kind (`macos`, `ios`, `android`, `windows`, `linux`, `cli`) can link. Cookies are not accepted, and a handshake that carries an `Origin` header is denied, so a web page cannot link.
- A rejected credential completes the handshake and closes with `4401`, so a client can tell "denied" from a network error.
- The server pings every 25 seconds and closes a link that has not answered for 60 seconds.
- One link per device: a new link closes the older one with `4409` once its `hello` arrives.
- Revoking the device, or signing it out, closes its link with `4410`. Stop reconnecting after `4401` or `4410` and ask the owner to sign in again.
- Each of these closes carries a fixed reason word: `denied` (4401), `replaced` (4409), `revoked` (4410). Some WebSocket clients do not report codes they do not know (Apple's `URLSessionWebSocketTask` among them), so read the reason when the code is missing.

Frames are capped at 32 MiB. The schemas are in `packages/protocol/src/contract/device-link.ts`; the server checks every text frame against `DeviceToServerSchema` and closes the link with `1008` on one that does not match.

## Messages

The first frame must be `hello`. The server answers `welcome`, and only then counts the device as linked.

From the device:

| Frame | Meaning |
| --- | --- |
| `{ type: "hello", protocol: 1, client: { kind, version }, offers }` | Link, and say what the device lends. Another protocol number closes the link with `1008`. |
| `{ type: "offers", offers }` | What the device lends changed (a switch, a folder, an MCP server). |
| `{ type: "result", id, result }` | The answer to call `id`. |
| `{ type: "error", id, code, message }` | Call `id` failed. `code` is `refused`, `unavailable`, `not_found`, `too_large`, `timeout`, `cancelled` or `failed`; `message` is shown to the agent as it stands, so write it for a reader ("Outside the added folders."). |
| `{ type: "event", channel, event, transfer? }` | Something happened on a channel. With `transfer`, a file follows (below). |

From the server:

| Frame | Meaning |
| --- | --- |
| `{ type: "welcome", deviceId, label, limits: { transferBytes } }` | Linked. `transferBytes` is the largest file transfer the server accepts. |
| `{ type: "call", id, channel, method, params, deadlineMs }` | Do something. Answer with `result` or `error` within `deadlineMs`. |
| `{ type: "cancel", id }` | The server gave up on call `id` (its deadline passed, or the agent stopped). Stop the work if you can; an answer that still arrives is ignored. |

Channels are `browser`, `env`, `env-outside` and `mcp:<key>`.

### Offers

```ts
{
  browser: { name, version, extension } | null,
  workspace: {
    folders: { key, name, path, readOnly }[],
    os: "macos" | "linux" | "windows", shell, home,
    sandboxNetwork: boolean,
    envVersion: string,
  } | null,
  mcp: { key, name, fingerprint }[],
}
```

`key`s are stable ids made of `a-z`, `0-9`, `_` and `-`. An MCP server's `fingerprint` is the SHA-256 (hex) of its command, arguments, environment variable names and folder, so a changed definition can be told from an unchanged one.

## Byte streams

`env`, `env-outside` and `mcp:<key>` carry byte streams to a program on the device. The server opens one with a call `{ method: "open", params: { stream, ... } }`, where `stream` is 16 random bytes as 32 lowercase hex digits; answer `result` once the program is running.

After that, both sides send binary frames: the 16 stream-id bytes, then up to 1 MiB of data. A frame with no data closes the stream; when the link closes, every stream ends.

## File transfers

An `event` with `transfer: { stream, size, sha256 }` is followed by binary frames on that stream id and a frame with no data. The server checks the size and the SHA-256 before it passes the event on with the file. Do not send the bytes of a file larger than `limits.transferBytes`: send the event without `transfer`.

Events on a link are delivered in the order they were sent, files included.

## In the device list

`GET /api/devices` gives each device a `link`: `null` for a device that cannot link (a browser), `{ online: false }` for a native device that is not linked, and `{ online: true, connectedAt, offers }` while it is.
