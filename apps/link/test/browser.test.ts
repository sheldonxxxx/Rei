import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import {
  authHmac,
  base64Url,
  derivePairingKeys,
  deriveSharedSecret,
  fromBase64Url,
  generateEphemeralKeyPair,
  openSecret,
  pairingAad,
  pairingHmac,
  RELAY_PATH,
  randomBytes,
  randomNonce,
} from "@rei/device-pairing";
import { nullLogger } from "@rei/logging";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { browserLender } from "../src/browser.ts";
import { siteOrigin } from "../src/browser-module.ts";
import { BrowserPairing, newCode } from "../src/browser-pairing.ts";
import { askControl } from "../src/control.ts";
import { saveCredential } from "../src/credential.ts";
import { LinkService } from "../src/service.ts";
import { DEFAULT_SETTINGS, saveSettings } from "../src/settings.ts";
import { cleanup, fakeLinkServer, onCleanup, tempPaths, until } from "./helpers.ts";

afterEach(cleanup);

const TOKEN = "tok_1234567890abcdefghij";
const EXTENSION = "abcdefghijklmnopabcdefghijklmnop";
const BROWSER = { name: "Chromium", version: "140.0", extension: "0.3.1" };

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

/** The extension's side of the socket: frames in order, and a way to send. */
async function extensionSocket(port: number, origin = `chrome-extension://${EXTENSION}`) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${RELAY_PATH}`, { headers: { origin } });
  onCleanup(() => socket.terminate());
  const frames: Record<string, unknown>[] = [];
  const waiters: ((frame: Record<string, unknown>) => void)[] = [];
  socket.on("message", (data) => {
    const frame = JSON.parse(data.toString()) as Record<string, unknown>;
    const waiter = waiters.shift();
    if (waiter) waiter(frame);
    else frames.push(frame);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
    socket.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
  return {
    socket,
    next: () =>
      new Promise<Record<string, unknown>>((resolve) => {
        const ready = frames.shift();
        if (ready) resolve(ready);
        else waiters.push(resolve);
      }),
    send: (frame: unknown) => socket.send(JSON.stringify(frame)),
  };
}

/** Pairs as the Rei extension does; answers the secret it was given. */
async function pair(port: number, code: string, ext: Awaited<ReturnType<typeof extensionSocket>>, checkServer = true) {
  const keys = await generateEphemeralKeyPair();
  const salt = randomBytes(32);
  const clientNonce = randomNonce();
  ext.send({
    type: "pair",
    id: EXTENSION,
    browser: BROWSER,
    publicKey: base64Url(keys.publicKey),
    salt: base64Url(salt),
    clientNonce,
  });
  const challenge = await ext.next();
  expect(challenge.type).toBe("pair_challenge");
  const shared = await deriveSharedSecret(keys.privateKey, fromBase64Url(challenge.publicKey as string));
  const derived = await derivePairingKeys(code, salt, shared);
  const serverNonce = challenge.serverNonce as string;
  if (checkServer)
    expect(challenge.hmac).toBe(
      await pairingHmac(derived.confirmKey, "server", port, RELAY_PATH, clientNonce, serverNonce),
    );
  ext.send({
    type: "pair_auth",
    hmac: await pairingHmac(derived.confirmKey, "client", port, RELAY_PATH, clientNonce, serverNonce),
  });
  const paired = await ext.next();
  if (paired.type !== "paired") return { refused: paired };
  const secret = await openSecret(
    paired as unknown as { iv: string; ciphertext: string; tag: string },
    derived.channelKey,
    pairingAad(port, RELAY_PATH, clientNonce, serverNonce),
  );
  return { secret };
}

async function hello(port: number, secret: string, ext: Awaited<ReturnType<typeof extensionSocket>>) {
  const clientNonce = randomNonce();
  ext.send({ type: "hello", extensionId: EXTENSION, browser: BROWSER, clientNonce });
  const challenge = await ext.next();
  expect(challenge.type).toBe("challenge");
  const serverNonce = challenge.serverNonce as string;
  expect(challenge.hmac).toBe(await authHmac(secret, "server", port, RELAY_PATH, clientNonce, serverNonce));
  ext.send({ type: "auth", hmac: await authHmac(secret, "client", port, RELAY_PATH, clientNonce, serverNonce) });
  return ext.next();
}

async function lendingBrowser(browserSaveToDownloads = false) {
  const paths = tempPaths();
  const port = await freePort();
  saveSettings(paths.settings, {
    ...DEFAULT_SETTINGS,
    browser: true,
    browserSaveToDownloads,
    blockedOrigins: ["https://bank.example"],
  });
  const server = await fakeLinkServer();
  onCleanup(server.close);
  saveCredential(paths.credential, { origin: server.origin, token: TOKEN, deviceId: "dev_box", label: "box" });
  const service = new LinkService({
    paths,
    log: nullLogger,
    version: "9.9.9",
    lenders: (context) => [browserLender(context, { ports: [port], downloadsFolder: join(paths.home, "Downloads") })],
    defaultTarget: () => "graphical.target",
    backoff: () => 20,
  });
  await service.start();
  onCleanup(() => service.close());
  await until(() => (service.status().lenders.browser as { port?: number }).port === port);
  return { paths, port, server, service };
}

describe("browser pairing state", () => {
  it("makes Crockford codes, admits only extension origins, and ends a code after five wrong tries", () => {
    expect(newCode(() => new Uint8Array([0, 0, 0, 0, 0]))).toBe("00000000");
    expect(newCode(() => new Uint8Array([255, 255, 255, 255, 255]))).toBe("ZZZZZZZZ");
    const pairing = new BrowserPairing(undefined);
    expect(pairing.allows(`chrome-extension://${EXTENSION}`, 0)).toBe(false);
    pairing.begin(0, "ABCD1234");
    expect(pairing.allows(`chrome-extension://${EXTENSION}`, 1)).toBe(true);
    expect(pairing.allows("https://evil.example", 1)).toBe(false);
    expect(pairing.allows(undefined, 1)).toBe(false);
    for (let i = 0; i < 4; i++) expect(pairing.failAttempt(1)).toBe(false);
    expect(pairing.failAttempt(1)).toBe(true);
    expect(pairing.shown(1)).toBeUndefined();
    pairing.begin(0, "ABCD1234");
    expect(pairing.shown(10 * 60 * 1000)).toBeUndefined();
  });

  it("blocks only http and https sites", () => {
    expect(siteOrigin("example.com/path")).toBe("https://example.com");
    expect(siteOrigin("http://x.test:8080/a")).toBe("http://x.test:8080");
    expect(() => siteOrigin("file:///etc/passwd")).toThrow(/http and https/);
  });
});

describe("the browser relay", () => {
  it("pairs, proves itself on reconnect, offers the browser and relays calls and events", async () => {
    const { paths, port, server } = await lendingBrowser();
    // Web pages and unpaired extensions are refused before the socket opens.
    await expect(extensionSocket(port, "https://evil.example")).rejects.toThrow(/403/);
    await expect(extensionSocket(port)).rejects.toThrow(/403/);

    const answer = await askControl(paths.control, { op: "browser-pair" });
    expect(answer).toMatchObject({ ok: true, code: expect.stringMatching(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/) });
    const code = String((answer as unknown as { code: string }).code);
    const first = await extensionSocket(port);
    const { secret } = await pair(port, code, first);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(paths.browser)).toBe(true);
    // The same socket goes on to prove the secret.
    const ready = await hello(port, secret as string, first);
    expect(ready).toMatchObject({
      type: "ready",
      blocked: ["https://bank.example"],
      settings: { tabPlacement: "group" },
    });
    first.socket.close();

    // A new connection (a restarted service worker) proves the stored secret.
    const ext = await extensionSocket(port);
    expect(await hello(port, secret as string, ext)).toMatchObject({ type: "ready" });
    let offers: Record<string, unknown> | undefined;
    await until(() => {
      offers = server.received.filter((f) => (f as { type: string }).type === "offers").at(-1) as typeof offers;
      return Boolean((offers?.offers as { browser?: unknown } | undefined)?.browser);
    });
    expect((offers?.offers as { browser?: unknown } | undefined)?.browser).toEqual({ ...BROWSER, humanInput: false });

    server.send({ type: "call", id: "c1", channel: "browser", method: "tab.list", params: {}, deadlineMs: 5000 });
    const call = await ext.next();
    expect(call).toMatchObject({ type: "call", method: "tab.list", params: {} });
    ext.send({ type: "result", id: call.id, result: { tabs: [] } });
    expect(await server.next("result")).toMatchObject({ id: "c1", result: { tabs: [] } });

    ext.send({ type: "event", event: { type: "tab.closed", tabId: "t1", reason: "owner" } });
    expect(await server.next("event")).toMatchObject({
      channel: "browser",
      event: { type: "tab.closed", tabId: "t1" },
    });
  });

  it("refuses a wrong code and a forged secret", async () => {
    const { paths, port } = await lendingBrowser();
    await askControl(paths.control, { op: "browser-pair" });
    const ext = await extensionSocket(port);
    const { refused } = await pair(port, "00000000", ext, false);
    expect(refused).toMatchObject({ type: "refused", reason: expect.stringMatching(/not the one/) });
    expect(existsSync(paths.browser)).toBe(false);
    // The code is still open (one wrong try of five), so the socket opens; an unpaired hello is refused.
    const other = await extensionSocket(port);
    other.send({ type: "hello", extensionId: EXTENSION, browser: BROWSER, clientNonce: randomNonce() });
    expect(await other.next()).toMatchObject({ type: "refused", reason: expect.stringMatching(/no longer paired/) });
  });

  it("sends a finished download as a file transfer and deletes the staged copy once saved", async () => {
    const { paths, port, server } = await lendingBrowser();
    const code = String(
      ((await askControl(paths.control, { op: "browser-pair" })) as unknown as { code: string }).code,
    );
    const ext = await extensionSocket(port);
    const { secret } = await pair(port, code, ext);
    const ready = await hello(port, secret as string, ext);
    const dir = ready.downloadDir as string;
    expect(dir).toBe(paths.downloads);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "report.pdf");
    writeFileSync(file, "pdf bytes");
    ext.send({
      type: "event",
      event: {
        type: "download",
        tabId: "t1",
        downloadId: 7,
        state: "complete",
        name: "report.pdf",
        size: 9,
        mediaType: "application/pdf",
        path: file,
      },
    });
    const event = await server.next("event");
    expect(event).toMatchObject({ transfer: { size: 9 }, event: { type: "download", downloadId: 7 } });
    await until(() => Buffer.concat(server.binaries.map((b) => b.data)).toString() === "pdf bytes");
    server.send({
      type: "call",
      id: "c2",
      channel: "browser",
      method: "download.ack",
      params: { downloadId: 7, saved: true },
      deadlineMs: 5000,
    });
    await server.next("result");
    expect(existsSync(file)).toBe(false);
  });

  it("copies a download to the owner's Downloads folder and leaves that folder's permissions alone", async () => {
    const { paths, port, server } = await lendingBrowser(true);
    const downloads = join(paths.home, "Downloads");
    mkdirSync(downloads);
    chmodSync(downloads, 0o755);
    const code = String(
      ((await askControl(paths.control, { op: "browser-pair" })) as unknown as { code: string }).code,
    );
    const ext = await extensionSocket(port);
    const { secret } = await pair(port, code, ext);
    const dir = (await hello(port, secret as string, ext)).downloadDir as string;
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "report.pdf");
    writeFileSync(path, "pdf bytes");
    ext.send({
      type: "event",
      event: { type: "download", tabId: "t1", downloadId: 8, state: "complete", name: "report.pdf", size: 9, path },
    });
    await server.next("event");
    expect(readFileSync(join(downloads, "report.pdf"), "utf8")).toBe("pdf bytes");
    expect(statSync(downloads).mode & 0o777).toBe(0o755);
  });

  it("stays closed: a browser that was connected does not make it link again", async () => {
    const { paths, port, server, service } = await lendingBrowser();
    const code = String(
      ((await askControl(paths.control, { op: "browser-pair" })) as unknown as { code: string }).code,
    );
    const ext = await extensionSocket(port);
    const { secret } = await pair(port, code, ext);
    await hello(port, secret as string, ext);
    await until(() => service.link.state === "lending");
    await service.close();
    // A new link would take a listen, a change and a connection: all local and done well within this.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(server.received.filter((frame) => (frame as { type: string }).type === "hello")).toHaveLength(1);
    expect(service.link.state).toBe("off");
    await expect(extensionSocket(port)).rejects.toThrow(/ECONNREFUSED/);
  });
});
