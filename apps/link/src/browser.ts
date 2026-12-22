// The owner's browser through the Rei extension (docs/device-link.md, "Your browser"), ported from the Mac's
// BrowserRelay.swift. While lending the browser is on, Rei Link listens on the first free loopback port of
// 47610–47619 at /extension; the paired extension connects, and Rei Link forwards the link's `browser` channel to it
// both ways. Pairing uses an ephemeral P-256 ECDH exchange and a code-derived key, and every connect proves both sides
// with HMAC-SHA256 before calls flow. Downloads the extension reports through `chrome.downloads` are read here and sent
// to the server as file transfers.
//
// A machine without a desktop can turn this on and wait: once a desktop and Chrome with the Rei extension are there,
// pairing works the same as on a Mac.
import { createHash } from "node:crypto";
import { copyFileSync, createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { basename, extname, join, sep } from "node:path";
import type { Duplex } from "node:stream";
import {
  authHmac,
  base64Url,
  constantTimeEqual,
  derivePairingKeys,
  deriveSharedSecret,
  formatPairingCode,
  fromBase64Url,
  generateEphemeralKeyPair,
  isBase64Url32,
  pairingAad,
  pairingHmac,
  RELAY_PATH,
  RELAY_PORTS,
  randomNonce,
  sealSecret,
} from "@rei/device-pairing";
import type { DeviceOffers } from "@rei/protocol";
import { type WebSocket, WebSocketServer } from "ws";
import { BrowserPairing, loadPaired, newSecret, savePaired, validExtensionId } from "./browser-pairing.ts";
import { ensurePrivateDir } from "./files.ts";
import { LinkCallError } from "./link-client.ts";
import type { Lender, LenderContext } from "./service.ts";
import type { LinkSettings } from "./settings.ts";
import { StagedDownloads } from "./staged-downloads.ts";

const HANDSHAKE_MS = 5000;
/** How often downloads the server never confirmed are looked for, while the browser is lent (and once when that starts). */
const SWEEP_MS = 86_400_000;
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
/** Chrome may still rename `.crdownload` to the final name just after it reports completion. */
const RETRY_DELAYS_MS = [100, 250, 500, 650];

const NOT_PAIRING = "Rei Link is not pairing now. On the machine, run rei-link browser pair.";
const NOT_PAIRED =
  "This browser is no longer paired with Rei Link. Pair it again: on the machine, run rei-link browser pair.";

interface BrowserInfo {
  name: string;
  version: string;
  extension: string;
}

type Handshake =
  | { state: "opening" }
  | {
      state: "pair";
      code: string;
      extensionId: string;
      browser: BrowserInfo;
      channelKey: Uint8Array;
      aad: string;
      expectedClientHmac: string;
    }
  | { state: "awaitHello" }
  | { state: "auth"; extensionId: string; browser: BrowserInfo; secret: string; expectedClientHmac: string };

/** The browser offer as the server's schema has it: name, version and the extension's version, each cut to 40. */
function browserInfo(raw: unknown): BrowserInfo {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const cut = (value: unknown, fallback: string) =>
    (typeof value === "string" && value ? value : fallback).slice(0, 40);
  return { name: cut(r.name, "Chrome"), version: cut(r.version, ""), extension: cut(r.extension, "") };
}

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** True only for an item strictly inside `dir`, after resolving symlinks. */
export function isInside(path: string, dir: string): boolean {
  try {
    const item = realpathSync(path);
    const root = realpathSync(dir);
    return item !== root && item.startsWith(root.endsWith(sep) ? root : root + sep);
  } catch {
    return false;
  }
}

/** A name in `folder` that does not exist yet: `name.ext`, `name-1.ext`, … */
export function availableDestination(source: string, folder: string): string {
  const ext = extname(source);
  const stem = basename(source, ext);
  let target = join(folder, basename(source));
  for (let n = 1; existsSync(target); n++) target = join(folder, `${stem}-${n}${ext}`);
  return target;
}

/** Waits for the file to appear, checks its size against the limit and hashes it without loading it whole. */
export async function prepareDownload(
  path: string,
  limit: number,
  sleep = (ms: number) => new Promise((r) => setTimeout(r, ms)),
): Promise<{ path: string; size: number; sha256: string }> {
  for (let attempt = 0; ; attempt++) {
    try {
      const { size } = statSync(path);
      if (limit > 0 && size > limit) throw new DownloadError(tooLarge(limit, path));
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) hash.update(chunk as Buffer);
      return { path, size, sha256: hash.digest("hex") };
    } catch (error) {
      if (error instanceof DownloadError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" && attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt] ?? 0);
        continue;
      }
      if (code === "ENOENT")
        throw new DownloadError(
          `The downloaded file was not found at ${path} after waiting for Chrome to finish writing it.`,
        );
      if (code === "EACCES" || code === "EPERM")
        throw new DownloadError(`Rei Link cannot read ${path}: permission denied.`);
      throw new DownloadError(`Rei Link could not read ${path}: ${(error as Error).message}`);
    }
  }
}

class DownloadError extends Error {}

const tooLarge = (limit: number, path: string) =>
  `The file is larger than the ${Math.max(1, Math.floor(limit / (1024 * 1024)))} MiB device download limit; it stays on this machine at ${path}.`;

export interface BrowserDeps {
  /** Ports to try, in order (tests use their own). */
  ports?: readonly number[];
  now?: () => number;
  /** Where `browserSaveToDownloads` copies to. */
  downloadsFolder?: string;
}

export function browserLender(context: LenderContext, deps: BrowserDeps = {}): Lender {
  const { link, paths, log } = context;
  const ports = deps.ports ?? RELAY_PORTS;
  const now = deps.now ?? Date.now;
  const downloadsFolder = deps.downloadsFolder ?? process.env.XDG_DOWNLOAD_DIR ?? join(paths.home, "Downloads");
  const pairing = new BrowserPairing(loadPaired(paths.browser));
  const handshakes = new Map<WebSocket, Handshake>();
  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  /** Downloads in the private folder awaiting `download.ack`. */
  const staged = new StagedDownloads({
    list: paths.stagedList,
    isStaged: (path) => isInside(path, paths.downloads),
    now,
    log,
  });
  let sweeping: NodeJS.Timeout | undefined;
  let server: Server | undefined;
  let wss: WebSocketServer | undefined;
  let port: number | undefined;
  let listenProblem: string | undefined;
  let connection: WebSocket | undefined;
  let browser: BrowserInfo | undefined;
  let nextCall = 0;
  let on = false;
  let headless = true;
  let settings: LinkSettings | undefined;
  let downloadProblem: string | undefined;

  const write = (socket: WebSocket, frame: unknown, then?: () => void) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame), () => then?.());
    else then?.();
  };
  const send = (frame: unknown) => {
    if (connection) write(connection, frame);
  };

  const drop = () => {
    const had = connection !== undefined;
    connection?.close();
    connection = undefined;
    browser = undefined;
    for (const call of pending.values())
      call.reject(new LinkCallError("unavailable", "The owner's browser disconnected."));
    pending.clear();
    if (had) context.changed();
  };

  const countPairFailure = (shake: Handshake | undefined) => {
    if (shake?.state !== "pair") return;
    if (pairing.shown(now())?.value !== shake.code) return;
    pairing.failAttempt(now());
    context.changed();
  };
  const abandon = (socket: WebSocket) => {
    const shake = handshakes.get(socket);
    if (!shake) return;
    handshakes.delete(socket);
    countPairFailure(shake);
  };
  const refuse = (socket: WebSocket, reason: string) => {
    countPairFailure(handshakes.get(socket));
    handshakes.delete(socket);
    write(socket, { type: "refused", reason }, () => socket.close());
  };
  const cancelHandshakes = () => {
    for (const socket of handshakes.keys()) socket.terminate();
    handshakes.clear();
  };

  const startPair = async (socket: WebSocket, frame: Record<string, unknown>) => {
    const at = now();
    const open = pairing.shown(at);
    if (!open) return refuse(socket, NOT_PAIRING);
    const active = [...handshakes.values()].filter((h) => h.state === "pair").length;
    if (!pairing.canStartPair(active, at))
      return refuse(socket, "Too many pairing attempts. Run rei-link browser pair again.");
    const extensionId = text(frame.id);
    const clientNonce = text(frame.clientNonce);
    if (!validExtensionId(extensionId) || !isBase64Url32(clientNonce) || port === undefined)
      return refuse(socket, "The browser's pairing request was not valid.");
    let clientPublicKey: Uint8Array;
    let salt: Uint8Array;
    try {
      clientPublicKey = fromBase64Url(text(frame.publicKey));
      salt = fromBase64Url(text(frame.salt));
    } catch {
      return refuse(socket, "The browser's pairing request was not valid.");
    }
    if (clientPublicKey.length !== 65 || salt.length !== 32)
      return refuse(socket, "The browser's pairing request was not valid.");
    try {
      const serverKey = await generateEphemeralKeyPair();
      const shared = await deriveSharedSecret(serverKey.privateKey, clientPublicKey);
      const keys = await derivePairingKeys(open.value, salt, shared);
      const serverNonce = randomNonce();
      const hmac = (role: "server" | "client") =>
        pairingHmac(keys.confirmKey, role, port as number, RELAY_PATH, clientNonce, serverNonce);
      if (!handshakes.has(socket)) return;
      handshakes.set(socket, {
        state: "pair",
        code: open.value,
        extensionId,
        browser: browserInfo(frame.browser),
        channelKey: keys.channelKey,
        aad: pairingAad(port as number, RELAY_PATH, clientNonce, serverNonce),
        expectedClientHmac: await hmac("client"),
      });
      write(socket, {
        type: "pair_challenge",
        publicKey: base64Url(serverKey.publicKey),
        serverNonce,
        hmac: await hmac("server"),
      });
    } catch {
      refuse(socket, "The browser's pairing request was not valid.");
    }
  };

  const finishPair = async (socket: WebSocket, shake: Extract<Handshake, { state: "pair" }>, hmac: string) => {
    const open = pairing.shown(now());
    if (!open || open.value !== shake.code)
      return refuse(socket, open ? "That code is not the one Rei Link shows." : NOT_PAIRING);
    if (!isBase64Url32(hmac) || !constantTimeEqual(shake.expectedClientHmac, hmac))
      return refuse(socket, "That code is not the one Rei Link shows.");
    const secret = newSecret();
    const sealed = await sealSecret(secret, shake.channelKey, shake.aad);
    const paired = pairing.complete(shake.code, shake.extensionId, secret, now());
    if (!paired) return refuse(socket, "Rei Link could not finish pairing.");
    savePaired(paths.browser, paired);
    handshakes.set(socket, { state: "awaitHello" });
    write(socket, { type: "paired", ...sealed });
    log.info("browser.paired", {});
    context.changed();
  };

  const startChallenge = async (socket: WebSocket, frame: Record<string, unknown>) => {
    const extensionId = text(frame.extensionId);
    const clientNonce = text(frame.clientNonce);
    const paired = pairing.pairedFor(extensionId);
    if (!validExtensionId(extensionId) || !isBase64Url32(clientNonce) || !paired || port === undefined)
      return refuse(socket, NOT_PAIRED);
    const serverNonce = randomNonce();
    const hmac = (role: "server" | "client") =>
      authHmac(paired.secret, role, port as number, RELAY_PATH, clientNonce, serverNonce);
    handshakes.set(socket, {
      state: "auth",
      extensionId,
      browser: browserInfo(frame.browser),
      secret: paired.secret,
      expectedClientHmac: await hmac("client"),
    });
    write(socket, { type: "challenge", serverNonce, hmac: await hmac("server") });
  };

  const finishAuth = (socket: WebSocket, shake: Extract<Handshake, { state: "auth" }>, hmac: string) => {
    const paired = pairing.pairedFor(shake.extensionId);
    if (
      !isBase64Url32(hmac) ||
      !paired ||
      !constantTimeEqual(paired.secret, shake.secret) ||
      !constantTimeEqual(shake.expectedClientHmac, hmac)
    )
      return refuse(socket, NOT_PAIRED);
    handshakes.delete(socket);
    // A newer connection of the extension (a restarted service worker) takes over.
    drop();
    connection = socket;
    browser = shake.browser;
    write(socket, {
      type: "ready",
      blocked: settings?.blockedOrigins ?? [],
      settings: { tabPlacement: settings?.browserTabPlacement ?? "group" },
      ...(downloadProblem ? {} : { downloadDir: paths.downloads }),
    });
    log.info("browser.connected", { name: shake.browser.name });
    context.changed();
  };

  const handshake = async (socket: WebSocket, frame: Record<string, unknown>) => {
    const shake = handshakes.get(socket);
    if (!shake) return socket.close();
    const type = text(frame.type);
    if (shake.state === "opening") {
      if (type === "pair") return startPair(socket, frame);
      if (type === "hello") return startChallenge(socket, frame);
    } else if (shake.state === "pair" && type === "pair_auth") return finishPair(socket, shake, text(frame.hmac));
    else if (shake.state === "awaitHello" && type === "hello") return startChallenge(socket, frame);
    else if (shake.state === "auth" && type === "auth") return finishAuth(socket, shake, text(frame.hmac));
    refuse(socket, "The browser sent an unexpected frame.");
  };

  const download = async (event: Record<string, unknown>) => {
    if (event.state === "interrupted") {
      const detail = text(event.error);
      link.sendEvent("browser", {
        ...event,
        ...(!text(event.fileError) && detail ? { fileError: `The download was interrupted: ${detail}` } : {}),
      });
      return;
    }
    const path = text(event.path);
    const id = String(event.downloadId ?? "");
    const limit = link.transferBytes;
    try {
      if (!path) throw new DownloadError("The browser reported a download without a file.");
      if (limit > 0 && typeof event.size === "number" && event.size > limit)
        throw new DownloadError(tooLarge(limit, path));
      const file = await prepareDownload(path, limit);
      if (settings?.browserSaveToDownloads && !isInside(path, downloadsFolder)) {
        try {
          ensurePrivateDir(downloadsFolder);
          copyFileSync(path, availableDestination(path, downloadsFolder));
        } catch {
          // The extra copy is a convenience; the transfer goes on.
        }
      }
      await staged.send(id, file.path, () => link.sendFileEvent("browser", event, file));
    } catch (error) {
      link.sendEvent("browser", { ...event, fileError: (error as Error).message });
    }
  };

  const relayed = (raw: string) => {
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = text(frame.id);
    if (frame.type === "result" && id) pending.get(id)?.resolve(frame.result ?? {});
    else if (frame.type === "error" && id)
      pending.get(id)?.reject(new LinkCallError("failed", text(frame.message) || "The browser failed."));
    else if (frame.type === "event") {
      const event = frame.event as Record<string, unknown> | undefined;
      if (!event || typeof event.type !== "string" || !event.type) return;
      if (event.type === "download") void download(event);
      else link.sendEvent("browser", event);
    } else if (frame.type === "ping") send({ type: "pong" });
    if (id) pending.delete(id);
  };

  const accept = (socket: WebSocket) => {
    handshakes.set(socket, { state: "opening" });
    // Frames are handled one at a time: the handshake steps are asynchronous.
    let queue = Promise.resolve();
    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      const raw = data.toString();
      queue = queue.then(async () => {
        if (socket === connection) return relayed(raw);
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return refuse(socket, "The browser sent a frame Rei Link could not read.");
        }
        await handshake(socket, frame);
      });
    });
    socket.on("close", () => {
      if (socket === connection) drop();
      else abandon(socket);
    });
    socket.on("error", () => socket.terminate());
    // Five seconds to finish pairing or prove the stored secret.
    const timer = setTimeout(() => {
      if (!handshakes.has(socket)) return;
      abandon(socket);
      socket.terminate();
    }, HANDSHAKE_MS);
    timer.unref();
  };

  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Only an extension origin gets past the handshake (the paired one, or any while a code is open); web pages never do.
    const path = (req.url ?? "").split("?")[0];
    if (path !== RELAY_PATH || !pairing.allows(req.headers.origin, now()) || !wss) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, accept);
  };

  const listen = (index = 0) => {
    const candidate = ports[index];
    if (candidate === undefined) {
      listenProblem = `No free port in ${ports[0]}–${ports[ports.length - 1]} for the browser relay.`;
      log.warn("browser.no_port", {});
      context.changed();
      return;
    }
    const next = createServer((_req, res) => res.writeHead(404).end());
    next.on("upgrade", upgrade);
    next.once("error", () => {
      next.close();
      if (server === next) {
        server = undefined;
        if (on) listen(index + 1);
      }
    });
    server = next;
    wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
    next.listen(candidate, "127.0.0.1", () => {
      if (server !== next) return;
      port = candidate;
      listenProblem = undefined;
      context.changed();
    });
  };

  const stopListening = () => {
    clearInterval(sweeping);
    server?.close();
    server = undefined;
    for (const client of wss?.clients ?? []) client.terminate();
    wss?.close();
    wss = undefined;
    port = undefined;
    pairing.cancel();
    cancelHandshakes();
    drop();
  };

  try {
    ensurePrivateDir(paths.downloads);
  } catch (error) {
    downloadProblem = `Rei Link cannot prepare ${paths.downloads}: ${(error as Error).message}`;
  }

  const lender: Lender = {
    channels: ["browser"],
    apply(next, lending, nextHeadless) {
      const before = settings;
      settings = next;
      headless = nextHeadless;
      if (before && before.browserTabPlacement !== next.browserTabPlacement)
        send({ type: "settings", settings: { tabPlacement: next.browserTabPlacement } });
      if (before && JSON.stringify(before.blockedOrigins) !== JSON.stringify(next.blockedOrigins))
        send({ type: "blocked", blocked: next.blockedOrigins });
      const want = lending && next.browser;
      if (want && !on) {
        on = true;
        listen();
        staged.sweep();
        sweeping = setInterval(() => staged.sweep(), SWEEP_MS);
        sweeping.unref();
      } else if (!want && on) {
        on = false;
        stopListening();
      }
    },
    offers(): Partial<DeviceOffers> {
      if (!on || !connection || !browser) return { browser: null };
      return { browser: { ...browser, humanInput: settings?.browserHumanInput ?? false } };
    },
    async call(_channel, method, params, signal) {
      const p = (params ?? {}) as Record<string, unknown>;
      if (method === "download.ack") {
        staged.confirm(String(p.downloadId ?? ""), p.saved === true);
        return {};
      }
      if (!connection || !browser)
        throw new LinkCallError("unavailable", "The owner's browser is not connected to Rei Link.");
      nextCall += 1;
      const id = `b${nextCall}`;
      return new Promise((resolve, reject) => {
        const abort = () => {
          pending.delete(id);
          reject(new DOMException("The call was cancelled.", "AbortError"));
        };
        if (signal.aborted) return abort();
        signal.addEventListener("abort", abort, { once: true });
        pending.set(id, {
          resolve: (value) => {
            signal.removeEventListener("abort", abort);
            resolve(value);
          },
          reject: (error) => {
            signal.removeEventListener("abort", abort);
            reject(error);
          },
        });
        send({ type: "call", id, method, params: p });
      });
    },
    status() {
      const at = now();
      const code = pairing.shown(at);
      let line: string;
      if (!on) line = "not lent (rei-link browser on).";
      else if (listenProblem) line = listenProblem;
      else if (code)
        line = `pairing: enter ${formatPairingCode(code.value)} in the Rei extension's popup (until ${new Date(code.expires).toLocaleTimeString()}).`;
      else if (!pairing.paired) line = "on, not paired: run rei-link browser pair.";
      else line = `paired, waiting for the browser on port ${port ?? "…"}.`;
      if (on && !connection && headless) line += " This machine has no desktop: the browser needs one.";
      return {
        line,
        paired: pairing.paired !== undefined,
        connected: connection !== undefined,
        ...(port ? { port } : {}),
        ...(downloadProblem ? { downloadProblem } : {}),
      };
    },
    ops: {
      "browser-pair": () => {
        if (!on || port === undefined)
          return { ok: false, error: listenProblem ?? "The browser is not lent: run rei-link browser on first." };
        const code = pairing.begin(now());
        context.changed();
        return { ok: true, code: formatPairingCode(code), expires: pairing.shown(now())?.expires ?? 0, port };
      },
      "browser-unpair": () => {
        pairing.forget();
        savePaired(paths.browser, undefined);
        cancelHandshakes();
        drop();
        return { ok: true };
      },
    },
    stop() {
      if (on) {
        on = false;
        stopListening();
      }
    },
  };
  return lender;
}
