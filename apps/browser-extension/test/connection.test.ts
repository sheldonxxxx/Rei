import { readFileSync } from "node:fs";
import {
  authHmac,
  type BrowserSettings,
  base64Url,
  constantTimeEqual,
  derivePairingKeys,
  deriveSharedSecret,
  type FromRelay,
  formatPairingCode,
  formatPairingInput,
  fromBase64Url,
  generateEphemeralKeyPair,
  importEphemeralPrivateKey,
  isBase64Url32,
  normalizePairingCode,
  openSecret,
  pairingAad,
  pairingHmac,
  RELAY_PATH,
  randomBytes,
  randomNonce,
  sealSecret,
} from "@rei/device-pairing";
import { describe, expect, it } from "vitest";
import { type ConnectionState, RelayConnection, SECRET_KEY, type SocketLike } from "../src/connection.ts";

class FakeSocket implements SocketLike {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  readonly received: (FromRelay | string)[] = [];
  closed = false;
  onSend?: (frame: Record<string, unknown>) => void;
  onClosed?: () => void;
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  send(data: string): void {
    const frame = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(frame);
    this.onSend?.(frame);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onClosed?.();
  }
  open(): void {
    if (this.closed) return;
    this.readyState = 1;
    this.onopen?.();
  }
  answer(frame: FromRelay | string): void {
    this.received.push(frame);
    this.onmessage?.({ data: typeof frame === "string" ? frame : JSON.stringify(frame) });
  }
  fail(): void {
    this.readyState = 3;
    this.onerror?.();
  }
  drop(): void {
    this.readyState = 3;
    this.onclose?.();
  }
}

interface PendingPair {
  code: string;
  extensionId: string;
  channelKey: Uint8Array;
  aad: string;
  expectedClientHmac: string;
}

interface PendingAuth {
  secret: string;
  expectedClientHmac: string;
}

interface ServerSocketState {
  phase: "none" | "pair" | "await_hello" | "auth" | "connected" | "refused";
  pair?: PendingPair;
  auth?: PendingAuth;
}

/** A reference Rei Link peer using the shared pairing/auth crypto, for end-to-end connection tests. */
class FakeRelayServer {
  readonly port: number;
  code?: string;
  secret?: string;
  extensionId?: string;
  wrong = 0;
  pairAuthAttempts = 0;
  authAttempts = 0;
  readonly frames: Record<string, unknown>[] = [];
  readonly sockets: FakeSocket[] = [];
  badServerHmac?: string;
  activePairs = 0;
  blocked: string[] = [];
  downloadDir?: string;
  settings: BrowserSettings = { tabPlacement: "window" };
  private readonly states = new WeakMap<FakeSocket, ServerSocketState>();

  constructor(port: number) {
    this.port = port;
  }

  beginPairing(code: string): void {
    this.code = code;
    this.wrong = 0;
  }

  setPaired(secret: string, extensionId: string): void {
    this.secret = secret;
    this.extensionId = extensionId;
  }

  attach(socket: FakeSocket): void {
    this.sockets.push(socket);
    this.states.set(socket, { phase: "none" });
    socket.onSend = (frame) => {
      void this.receive(socket, frame).catch((error: unknown) => {
        socket.answer({ type: "refused", reason: error instanceof Error ? error.message : String(error) });
      });
    };
    socket.onClosed = () => this.closed(socket);
  }

  private state(socket: FakeSocket): ServerSocketState {
    const state = this.states.get(socket);
    if (!state) throw new Error("socket was not attached");
    return state;
  }

  private failAttempt(code: string): void {
    if (this.code !== code) return;
    this.wrong++;
    if (this.wrong >= 5) this.code = undefined;
  }

  private closed(socket: FakeSocket): void {
    const state = this.state(socket);
    if (state.phase === "pair" && state.pair) {
      const pending = state.pair;
      state.phase = "refused";
      state.pair = undefined;
      this.activePairs--;
      this.failAttempt(pending.code);
    }
  }

  private refuse(socket: FakeSocket, reason: string): void {
    const state = this.state(socket);
    const pending = state.phase === "pair" ? state.pair : undefined;
    if (pending) this.activePairs--;
    state.phase = "refused";
    state.pair = undefined;
    state.auth = undefined;
    if (pending) this.failAttempt(pending.code);
    socket.answer({ type: "refused", reason });
  }

  private async receive(socket: FakeSocket, frame: Record<string, unknown>): Promise<void> {
    this.frames.push(frame);
    const state = this.state(socket);
    switch (frame.type) {
      case "pair": {
        const extensionId = frame.id;
        const publicKey = frame.publicKey;
        const salt = frame.salt;
        const clientNonce = frame.clientNonce;
        if (
          state.phase !== "none" ||
          typeof extensionId !== "string" ||
          typeof publicKey !== "string" ||
          typeof salt !== "string" ||
          !isBase64Url32(clientNonce)
        ) {
          this.refuse(socket, "The browser's pairing request was not valid.");
          return;
        }
        const code = this.code;
        if (!code) {
          this.refuse(
            socket,
            "Rei is not pairing now. In Rei, open Settings → This Mac → Browser and choose Pair a Browser.",
          );
          return;
        }
        if (this.wrong + this.activePairs >= 5) {
          this.refuse(socket, "Too many pairing attempts. In Rei, choose Pair a Browser again.");
          return;
        }
        this.activePairs++;
        const computed = await (async () => {
          const serverEphemeral = await generateEphemeralKeyPair();
          const shared = await deriveSharedSecret(serverEphemeral.privateKey, fromBase64Url(publicKey));
          const saltBytes = fromBase64Url(salt);
          const keys = await derivePairingKeys(code, saltBytes, shared);
          const serverNonce = randomNonce();
          const serverHmac = await pairingHmac(
            keys.confirmKey,
            "server",
            this.port,
            RELAY_PATH,
            clientNonce,
            serverNonce,
          );
          const clientHmac = await pairingHmac(
            keys.confirmKey,
            "client",
            this.port,
            RELAY_PATH,
            clientNonce,
            serverNonce,
          );
          return { serverEphemeral, keys, serverNonce, serverHmac, clientHmac };
        })().catch((error: unknown) => {
          this.activePairs--;
          throw error;
        });
        const { serverEphemeral, keys, serverNonce, serverHmac, clientHmac } = computed;
        state.phase = "pair";
        state.pair = {
          code,
          extensionId,
          channelKey: keys.channelKey,
          aad: pairingAad(this.port, RELAY_PATH, clientNonce, serverNonce),
          expectedClientHmac: clientHmac,
        };
        socket.answer({
          type: "pair_challenge",
          publicKey: base64Url(serverEphemeral.publicKey),
          serverNonce,
          hmac: serverHmac,
        });
        return;
      }
      case "pair_auth": {
        if (state.phase !== "pair" || !state.pair || typeof frame.hmac !== "string") {
          this.refuse(socket, "The browser sent an unexpected frame.");
          return;
        }
        this.pairAuthAttempts++;
        const pending = state.pair;
        state.pair = undefined;
        this.activePairs--;
        if (this.code !== pending.code) {
          state.phase = "refused";
          socket.answer({
            type: "refused",
            reason: "Rei is not pairing now. In Rei, open Settings → This Mac → Browser and choose Pair a Browser.",
          });
          return;
        }
        if (!isBase64Url32(frame.hmac) || !constantTimeEqual(pending.expectedClientHmac, frame.hmac)) {
          state.phase = "refused";
          this.failAttempt(pending.code);
          socket.answer({ type: "refused", reason: "That code is not the one Rei shows." });
          return;
        }
        const secret = Array.from(randomBytes(32), (byte) => byte.toString(16).padStart(2, "0")).join("");
        const sealed = await sealSecret(secret, pending.channelKey, pending.aad);
        this.secret = secret;
        this.extensionId = pending.extensionId;
        this.code = undefined;
        this.wrong = 0;
        state.phase = "await_hello";
        socket.answer({ type: "paired", ...sealed });
        return;
      }
      case "hello": {
        if (
          (state.phase !== "none" && state.phase !== "await_hello") ||
          typeof frame.extensionId !== "string" ||
          !isBase64Url32(frame.clientNonce)
        ) {
          this.refuse(socket, "The browser sent an unexpected frame.");
          return;
        }
        if (!this.secret || this.extensionId !== frame.extensionId) {
          this.refuse(
            socket,
            "This browser is no longer paired with Rei. Pair it again under Settings → This Mac → Browser.",
          );
          return;
        }
        const secret = this.secret;
        const serverNonce = randomNonce();
        const serverHmac = await authHmac(secret, "server", this.port, RELAY_PATH, frame.clientNonce, serverNonce);
        const clientHmac = await authHmac(secret, "client", this.port, RELAY_PATH, frame.clientNonce, serverNonce);
        state.phase = "auth";
        state.auth = { secret, expectedClientHmac: clientHmac };
        socket.answer({ type: "challenge", serverNonce, hmac: this.badServerHmac ?? serverHmac });
        return;
      }
      case "auth": {
        if (state.phase !== "auth" || !state.auth || !isBase64Url32(frame.hmac)) {
          this.refuse(socket, "The browser sent an unexpected frame.");
          return;
        }
        this.authAttempts++;
        const pending = state.auth;
        state.auth = undefined;
        if (this.secret !== pending.secret || !constantTimeEqual(pending.expectedClientHmac, frame.hmac)) {
          this.refuse(
            socket,
            "This browser is no longer paired with Rei. Pair it again under Settings → This Mac → Browser.",
          );
          return;
        }
        state.phase = "connected";
        socket.answer({
          type: "ready",
          blocked: this.blocked,
          ...(this.downloadDir ? { downloadDir: this.downloadDir } : {}),
          settings: this.settings,
        });
        return;
      }
      case "ping":
        if (state.phase === "pair") {
          this.refuse(socket, "The browser sent an unexpected frame.");
        } else if (state.phase === "connected") {
          socket.answer({ type: "pong" });
        }
        return;
      default:
        if (state.phase === "pair") this.refuse(socket, "The browser sent an unexpected frame.");
        return;
    }
  }
}

function setup(options: { stored?: Record<string, unknown>; servers?: FakeRelayServer[] } = {}) {
  const store = new Map(Object.entries(options.stored ?? {}));
  const sockets: FakeSocket[] = [];
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const states: ConnectionState["state"][] = [];
  const calls: string[] = [];
  const blocked: string[][] = [];
  const downloadDirs: (string | undefined)[] = [];
  const settings: { tabPlacement?: string }[] = [];
  let disconnects = 0;
  const servers = new Map((options.servers ?? []).map((server) => [server.port, server]));
  const connection = new RelayConnection({
    storage: {
      get: async (keys) => Object.fromEntries(keys.filter((k) => store.has(k)).map((k) => [k, store.get(k)])),
      set: async (items) => {
        for (const [k, v] of Object.entries(items)) store.set(k, v);
      },
      remove: async (keys) => {
        for (const k of keys) store.delete(k);
      },
    },
    browser: { name: "Chrome", version: "158", extension: "0.2.0" },
    extensionId: "abcdefghijklmnop",
    socket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      const server = servers.get(Number(new URL(url).port));
      if (server) {
        server.attach(s);
        queueMicrotask(() => {
          if (!s.closed && s.readyState === 0) s.open();
        });
      } else if (options.servers) {
        queueMicrotask(() => {
          if (!s.closed && s.readyState === 0) s.fail();
        });
      }
      return s;
    },
    onCall: async (method, params) => {
      calls.push(method);
      if (method === "boom") throw new Error("it broke");
      return { echoed: params };
    },
    onBlocked: (b) => blocked.push(b),
    onDownloadDir: (dir) => downloadDirs.push(dir),
    onSettings: (next) => settings.push(next),
    onDisconnect: () => {
      disconnects++;
    },
    onState: (s) => states.push(s.state),
    setTimeout: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimeout: (t) => {
      (t as { cleared: boolean }).cleared = true;
    },
  });
  const last = () => sockets.at(-1)!;
  /** Runs the pending timers with exactly `ms`. */
  const fire = (ms: number) => {
    for (const t of timers.filter((t) => !t.cleared && t.ms === ms)) {
      t.cleared = true;
      t.fn();
    }
  };
  return {
    connection,
    store,
    sockets,
    last,
    fire,
    timers,
    states,
    calls,
    blocked,
    downloadDirs,
    settings,
    disconnects: () => disconnects,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

async function until(check: () => boolean, label = "condition"): Promise<void> {
  const end = Date.now() + 5_000;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function answerChallenge(socket: FakeSocket, secret: string, port = 47610): Promise<void> {
  await until(() => socket.sent.some((frame) => frame.type === "hello"), "hello frame");
  const hello = socket.sent.find((frame) => frame.type === "hello")!;
  const clientNonce = hello.clientNonce as string;
  const serverNonce = randomNonce();
  const serverHmac = await authHmac(secret, "server", port, RELAY_PATH, clientNonce, serverNonce);
  const clientHmac = await authHmac(secret, "client", port, RELAY_PATH, clientNonce, serverNonce);
  socket.answer({ type: "challenge", serverNonce, hmac: serverHmac });
  await until(() => socket.sent.at(-1)?.type === "auth", "auth frame");
  expect(socket.sent.at(-1)).toEqual({ type: "auth", hmac: clientHmac });
}

interface PairingFixture {
  codes: {
    alphabet: string;
    generated: { value: number; code: string; formatted: string }[];
    valid: { input: string; normalized: string; formatted: string }[];
    invalid: string[];
  };
  pairing: {
    code: string;
    salt: string;
    clientPrivateKey: string;
    serverPublicKey: string;
    clientPublicKey: string;
    sharedSecret: string;
    codeKey: string;
    channelKey: string;
    confirmKey: string;
    port: number;
    route: string;
    clientNonce: string;
    serverNonce: string;
    serverHmac: string;
    clientHmac: string;
    iv: string;
    secret: string;
    aad: string;
    ciphertext: string;
    tag: string;
  };
  auth: {
    secret: string;
    port: number;
    route: string;
    clientNonce: string;
    serverNonce: string;
    serverHmac: string;
    clientHmac: string;
  };
}

const fixture = JSON.parse(
  readFileSync(new URL("../../../packages/protocol/fixtures/browser-pairing.json", import.meta.url), "utf8"),
) as PairingFixture;

describe("pairing protocol vectors and input formatting", () => {
  it("matches the shared Crockford Base32, ECDH, KDF, HMAC and AES-GCM vectors", async () => {
    expect(fixture.codes.alphabet).toBe("0123456789ABCDEFGHJKMNPQRSTVWXYZ");
    for (const example of fixture.codes.valid) {
      expect(normalizePairingCode(example.input)).toBe(example.normalized);
      expect(formatPairingCode(example.input)).toBe(example.formatted);
      expect(formatPairingInput(example.input)).toBe(example.formatted);
    }
    for (const invalid of fixture.codes.invalid) {
      expect(normalizePairingCode(invalid)).toBeUndefined();
    }
    expect(formatPairingInput("7k3m-9q2x")).toBe("7K3M-9Q2X");
    expect(formatPairingInput("o0i1l234")).toBe("0011-1234");
    expect(formatPairingInput("7k3m")).toBe("7K3M");
    expect(formatPairingInput("7k3m-9q2u")).toBe("7K3M-9Q2");

    const vector = fixture.pairing;
    expect(isBase64Url32(vector.clientNonce)).toBe(true);
    expect(isBase64Url32(vector.serverNonce)).toBe(true);
    expect(isBase64Url32(vector.serverHmac)).toBe(true);
    expect(isBase64Url32("")).toBe(false);
    expect(isBase64Url32(`${"A".repeat(42)}\n`)).toBe(false);
    expect(isBase64Url32("A".repeat(42))).toBe(false);
    expect(isBase64Url32(vector.clientNonce + "A")).toBe(false);
    const clientPrivate = await importEphemeralPrivateKey(
      fromBase64Url(vector.clientPrivateKey),
      fromBase64Url(vector.clientPublicKey),
    );
    const shared = await deriveSharedSecret(clientPrivate, fromBase64Url(vector.serverPublicKey));
    expect(base64Url(shared)).toBe(vector.sharedSecret);
    const keys = await derivePairingKeys(vector.code, fromBase64Url(vector.salt), shared);
    expect(base64Url(keys.codeKey)).toBe(vector.codeKey);
    expect(base64Url(keys.channelKey)).toBe(vector.channelKey);
    expect(base64Url(keys.confirmKey)).toBe(vector.confirmKey);
    expect(
      await pairingHmac(keys.confirmKey, "server", vector.port, vector.route, vector.clientNonce, vector.serverNonce),
    ).toBe(vector.serverHmac);
    expect(
      await pairingHmac(keys.confirmKey, "client", vector.port, vector.route, vector.clientNonce, vector.serverNonce),
    ).toBe(vector.clientHmac);
    const aad = pairingAad(vector.port, vector.route, vector.clientNonce, vector.serverNonce);
    expect(base64Url(new TextEncoder().encode(aad))).toBe(vector.aad);
    const sealed = { iv: vector.iv, ciphertext: vector.ciphertext, tag: vector.tag };
    expect(await openSecret(sealed, keys.channelKey, aad)).toBe(vector.secret);
    expect(await sealSecret(vector.secret, keys.channelKey, aad, fromBase64Url(vector.iv))).toEqual(sealed);

    const auth = fixture.auth;
    expect(await authHmac(auth.secret, "server", auth.port, auth.route, auth.clientNonce, auth.serverNonce)).toBe(
      auth.serverHmac,
    );
    expect(await authHmac(auth.secret, "client", auth.port, auth.route, auth.clientNonce, auth.serverNonce)).toBe(
      auth.clientHmac,
    );
    expect(
      await authHmac(auth.secret, "client", auth.port + 1, auth.route, auth.clientNonce, auth.serverNonce),
    ).not.toBe(auth.clientHmac);
  });
});

describe("RelayConnection", () => {
  it("waits for a code when unpaired, then performs full ECDH pairing, stores the sealed secret and serves calls", async () => {
    const server = new FakeRelayServer(47610);
    server.beginPairing("7K3M9Q2X");
    server.blocked = ["bank.example"];
    server.downloadDir = "/tmp/rei-downloads";
    const t = setup({ servers: [server] });
    await t.connection.start();
    expect(t.connection.state).toEqual({ state: "unpaired" });
    await t.connection.pair("12 34 5");
    expect(t.connection.state.state).toBe("refused");
    expect(t.sockets).toHaveLength(0);

    await t.connection.pair(" 7k3m 9q2x ");
    await until(() => t.connection.state.state === "connected", "connected after pairing");
    expect(t.connection.state).toEqual({ state: "connected", port: 47610 });
    expect(t.blocked).toEqual([["bank.example"]]);
    expect(t.downloadDirs).toEqual(["/tmp/rei-downloads"]);
    expect(t.settings).toEqual([{ tabPlacement: "window" }]);
    const secret = server.secret!;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(t.store.get(SECRET_KEY)).toBe(secret);

    // Every opening frame uses the protocol proof; neither code nor secret is in plaintext.
    const socket = t.last();
    expect(socket.sent.map((frame) => frame.type)).toEqual(["pair", "pair_auth", "hello", "auth"]);
    const pairFrame = socket.sent[0]!;
    expect(pairFrame).toMatchObject({ type: "pair", id: "abcdefghijklmnop" });
    expect(pairFrame).not.toHaveProperty("code");
    expect(pairFrame).not.toHaveProperty("secret");
    expect(JSON.stringify(socket.sent)).not.toContain("7K3M9Q2X");
    expect(JSON.stringify(socket.sent)).not.toContain(secret);
    expect(JSON.stringify(socket.sent)).not.toContain("7k3m 9q2x");
    expect(server.pairAuthAttempts).toBe(1);
    expect(server.authAttempts).toBe(1);

    socket.answer({ type: "call", id: "c1", method: "tab.open", params: { url: "x" } });
    socket.answer({ type: "call", id: "c2", method: "boom", params: {} });
    socket.answer({ type: "blocked", blocked: [] });
    socket.answer({ type: "settings", settings: { tabPlacement: "group" } });
    await until(() => socket.sent.length === 6, "call results");
    expect(socket.sent.map((frame) => frame.type)).toEqual(["pair", "pair_auth", "hello", "auth", "result", "error"]);
    expect(socket.sent.slice(4)).toEqual([
      { type: "result", id: "c1", result: { echoed: { url: "x" } } },
      { type: "error", id: "c2", message: "it broke" },
    ]);
    expect(t.blocked.at(-1)).toEqual([]);
    expect(t.settings).toEqual([{ tabPlacement: "window" }, { tabPlacement: "group" }]);
    t.connection.event({ type: "tab.closed", tabId: "1", reason: "closed" });
    expect(socket.sent.at(-1)).toEqual({
      type: "event",
      event: { type: "tab.closed", tabId: "1", reason: "closed" },
    });

    // Keep-alive while connected.
    t.fire(20_000);
    expect(socket.sent.at(-1)).toEqual({ type: "ping" });

    // The link goes; the next attempt authenticates with the stored secret (never sending it).
    socket.drop();
    expect(t.disconnects()).toBe(1);
    expect(t.connection.state.state).toBe("offline");
    t.fire(1_000);
    await until(() => t.connection.state.state === "connected" && t.last() !== socket, "reconnect");
    expect(t.last().sent.map((frame) => frame.type)).toEqual(["hello", "auth"]);
    expect(t.last().sent[0]).not.toHaveProperty("secret");
    expect(t.last().sent[0]).toMatchObject({ type: "hello", extensionId: "abcdefghijklmnop" });
  });

  it("lets go of every tab when the owner unpairs, once", async () => {
    const server = new FakeRelayServer(47610);
    server.beginPairing("7K3M9Q2X");
    const t = setup({ servers: [server] });
    await t.connection.pair("7K3M-9Q2X");
    await until(() => t.connection.state.state === "connected", "connected after pairing");
    expect(t.disconnects()).toBe(0);
    await t.connection.unpair();
    expect(t.connection.state).toEqual({ state: "unpaired" });
    await t.connection.unpair();
    expect(t.disconnects()).toBe(1);
  });

  it("tries each port in turn, waits with backoff when none answers, and skips a port that says something else", async () => {
    const t = setup({ stored: { [SECRET_KEY]: "abc" } });
    await t.connection.start();
    t.last().fail();
    expect(t.last().url).toContain(":47611/");
    t.last().open();
    t.last().answer("not json");
    expect(t.last().url).toContain(":47612/");
    t.last().open();
    t.last().answer({ type: "pong" });
    expect(t.last().url).toContain(":47613/");
    t.last().open();
    // No answer in time.
    t.fire(3_000);
    expect(t.last().url).toContain(":47614/");
    for (let i = 0; i < 6; i++) t.last().fail();
    expect(t.connection.state.state).toBe("offline");
    expect(t.sockets).toHaveLength(10);
    t.fire(1_000);
    expect(t.sockets).toHaveLength(11);
    for (let i = 0; i < 10; i++) t.last().fail();
    expect(t.timers.filter((x) => !x.cleared).at(-1)!.ms).toBe(2_000);
    t.fire(2_000);
    t.last().open();
    await answerChallenge(t.last(), "abc");
    t.last().answer({ type: "ready", blocked: [] });
    await flush();
    expect(t.connection.state).toEqual({ state: "connected", port: 47610 });
  });

  it("rejects a fake server with an invalid HMAC before sending auth and tries the next port", async () => {
    const secret = "paired-secret";
    const fake = new FakeRelayServer(47610);
    fake.setPaired(secret, "abcdefghijklmnop");
    fake.badServerHmac = "AAAA";
    const real = new FakeRelayServer(47611);
    real.setPaired(secret, "abcdefghijklmnop");
    const t = setup({ stored: { [SECRET_KEY]: secret }, servers: [fake, real] });
    await t.connection.start();
    await until(() => t.connection.state.state === "connected", "connection through fake port");
    expect(t.connection.state).toEqual({ state: "connected", port: 47611 });
    expect(fake.sockets).toHaveLength(1);
    expect(fake.sockets[0]!.closed).toBe(true);
    expect(fake.sockets[0]!.sent.map((frame) => frame.type)).toEqual(["hello"]);
    expect(fake.authAttempts).toBe(0);
    expect(fake.frames.some((frame) => frame.type === "auth")).toBe(false);
    expect(real.authAttempts).toBe(1);
    expect(t.last().url).toContain(":47611/");
    expect(t.last().sent.map((frame) => frame.type)).toEqual(["hello", "auth"]);
    expect(t.last().sent[0]).not.toHaveProperty("secret");
    expect(t.last().sent[1]).not.toHaveProperty("secret");
  });

  it("does not wipe the stored secret or stop at an unauthenticated refused frame from a port squatter", async () => {
    const secret = "paired-secret";
    const squatter = new FakeRelayServer(47610);
    const real = new FakeRelayServer(47611);
    real.setPaired(secret, "abcdefghijklmnop");
    const t = setup({ stored: { [SECRET_KEY]: secret }, servers: [squatter, real] });
    await t.connection.start();
    await until(() => t.connection.state.state === "connected", "connection despite squatter refusal");
    expect(t.connection.state).toEqual({ state: "connected", port: 47611 });
    expect(t.store.get(SECRET_KEY)).toBe(secret);
    expect(squatter.sockets[0]!.closed).toBe(true);
    expect(squatter.sockets[0]!.sent.map((frame) => frame.type)).toEqual(["hello"]);
  });

  it("generates fresh pairing crypto for each candidate port", async () => {
    const t = setup();
    await t.connection.pair("7K3M-9Q2X");
    t.last().open();
    await until(() => t.last().sent[0]?.type === "pair", "first pair frame");
    const first = t.last().sent[0]!;
    t.last().drop();
    await until(() => t.sockets.length === 2, "second port socket");
    t.last().open();
    await until(() => t.last().sent[0]?.type === "pair", "second pair frame");
    const second = t.last().sent[0]!;
    expect(first.publicKey).not.toBe(second.publicKey);
    expect(first.salt).not.toBe(second.salt);
    expect(first.clientNonce).not.toBe(second.clientNonce);
    expect(isBase64Url32(first.clientNonce)).toBe(true);
    expect(isBase64Url32(second.clientNonce)).toBe(true);
    await t.connection.unpair();
  });

  it("drops a port when a duplicate challenge arrives mid-verification and never sends auth", async () => {
    const secret = "paired-secret";
    const t = setup({ stored: { [SECRET_KEY]: secret } });
    await t.connection.start();
    t.last().open();
    await until(() => t.last().sent[0]?.type === "hello", "hello frame");
    const hello = t.last().sent[0]!;
    const serverNonce = randomNonce();
    const challenge = {
      type: "challenge",
      serverNonce,
      hmac: await authHmac(secret, "server", 47610, RELAY_PATH, hello.clientNonce as string, serverNonce),
    } as const;
    t.last().answer(challenge);
    t.last().answer(challenge);
    await until(() => t.sockets.length === 2, "next port after duplicate challenge");
    expect(t.sockets[0]!.sent.map((frame) => frame.type)).toEqual(["hello"]);
    expect(t.sockets[0]!.closed).toBe(true);
    expect(t.store.get(SECRET_KEY)).toBe(secret);
    await t.connection.unpair();
  });

  it("rejects malformed nonces in challenges before sending auth", async () => {
    const secret = "paired-secret";
    const t = setup({ stored: { [SECRET_KEY]: secret } });
    await t.connection.start();
    t.last().open();
    await until(() => t.last().sent[0]?.type === "hello", "hello frame");
    t.last().answer({ type: "challenge", serverNonce: `${"A".repeat(42)}\n`, hmac: "A".repeat(43) });
    await until(() => t.sockets.length === 2, "next port after malformed nonce");
    expect(t.sockets[0]!.sent.map((frame) => frame.type)).toEqual(["hello"]);
    expect(t.store.get(SECRET_KEY)).toBe(secret);
    await t.connection.unpair();
  });

  it("rejects an empty sealed secret without storing it", async () => {
    const t = setup();
    await t.connection.pair("7K3M-9Q2X");
    t.last().open();
    await until(() => t.last().sent[0]?.type === "pair", "pair frame");
    const pairFrame = t.last().sent[0]!;
    const clientPublic = fromBase64Url(pairFrame.publicKey as string);
    const salt = fromBase64Url(pairFrame.salt as string);
    const clientNonce = pairFrame.clientNonce as string;
    const server = await generateEphemeralKeyPair();
    const shared = await deriveSharedSecret(server.privateKey, clientPublic);
    const keys = await derivePairingKeys("7K3M9Q2X", salt, shared);
    const serverNonce = randomNonce();
    const serverHmac = await pairingHmac(keys.confirmKey, "server", 47610, RELAY_PATH, clientNonce, serverNonce);
    const clientHmac = await pairingHmac(keys.confirmKey, "client", 47610, RELAY_PATH, clientNonce, serverNonce);
    t.last().answer({
      type: "pair_challenge",
      publicKey: base64Url(server.publicKey),
      serverNonce,
      hmac: serverHmac,
    });
    await until(() => t.last().sent.at(-1)?.type === "pair_auth", "pair_auth frame");
    expect(t.last().sent.at(-1)).toEqual({ type: "pair_auth", hmac: clientHmac });
    const sealed = await sealSecret("", keys.channelKey, pairingAad(47610, RELAY_PATH, clientNonce, serverNonce));
    t.last().answer({ type: "paired", ...sealed });
    await until(() => t.sockets.length === 2, "next port after empty secret");
    expect(t.store.has(SECRET_KEY)).toBe(false);
    expect(t.sockets[0]!.sent.some((frame) => frame.type === "hello")).toBe(false);
    await t.connection.unpair();
  });

  it("counts malformed and excess pairing handshakes in the reference server", async () => {
    const server = new FakeRelayServer(47610);
    server.beginPairing("7K3M9Q2X");
    const browser = { name: "Chrome", version: "158", extension: "0.2.0" };
    const client = await generateEphemeralKeyPair();
    const pairFrame = (nonce = randomNonce()) => ({
      type: "pair",
      id: "abcdefghijklmnop",
      browser,
      publicKey: base64Url(client.publicKey),
      salt: base64Url(randomBytes(32)),
      clientNonce: nonce,
    });
    const malformed = new FakeSocket("ws://127.0.0.1:47610/extension");
    server.attach(malformed);
    malformed.open();
    malformed.send(JSON.stringify(pairFrame()));
    await until(
      () => malformed.received.some((frame) => typeof frame !== "string" && frame.type === "pair_challenge"),
      "challenge",
    );
    malformed.send(JSON.stringify({ type: "ping" }));
    await until(
      () => malformed.received.some((frame) => typeof frame !== "string" && frame.type === "refused"),
      "refused",
    );
    expect(server.wrong).toBe(1);
    malformed.close();
    expect(server.wrong).toBe(1);
    expect(server.activePairs).toBe(0);

    server.beginPairing("7K3M9Q2X");
    const sockets = Array.from({ length: 5 }, () => new FakeSocket("ws://127.0.0.1:47610/extension"));
    for (const socket of sockets) {
      server.attach(socket);
      socket.open();
      socket.send(JSON.stringify(pairFrame()));
    }
    await until(
      () =>
        sockets.every((socket) =>
          socket.received.some((frame) => typeof frame !== "string" && frame.type === "pair_challenge"),
        ),
      "parallel challenges",
    );
    const extra = new FakeSocket("ws://127.0.0.1:47610/extension");
    server.attach(extra);
    extra.open();
    extra.send(JSON.stringify(pairFrame()));
    await until(
      () => extra.received.some((frame) => typeof frame !== "string" && frame.type === "refused"),
      "extra pairing refused",
    );
    expect(server.activePairs).toBe(5);
    for (const socket of sockets) socket.close();
    expect(server.code).toBeUndefined();
    expect(server.wrong).toBe(5);
    expect(server.activePairs).toBe(0);
  });

  it("locks pairing out after five wrong-code attempts and shows the server refusal", async () => {
    const server = new FakeRelayServer(47610);
    server.beginPairing("7K3M9Q2X");
    const t = setup({ servers: [server] });
    const wrongCode = "00000000";
    for (let attempt = 1; attempt <= 5; attempt++) {
      await t.connection.pair(wrongCode);
      await until(() => t.connection.state.state === "refused", `wrong attempt ${attempt}`);
      expect(server.wrong).toBe(attempt);
      expect(server.pairAuthAttempts).toBe(0);
      expect(t.sockets.at(-1)!.sent.some((frame) => frame.type === "pair_auth")).toBe(false);
    }
    expect(server.code).toBeUndefined();
    expect(server.secret).toBeUndefined();
    expect(t.connection.state).toEqual({
      state: "refused",
      reason: expect.stringContaining("That code is not the one Rei shows"),
    });
    const socketsBefore = t.sockets.length;
    await t.connection.pair("7K3M9Q2X");
    await until(() => t.connection.state.state === "refused", "locked-out refusal");
    expect(t.sockets.length).toBeGreaterThan(socketsBefore);
    expect(t.connection.state).toEqual({
      state: "refused",
      reason: expect.stringContaining("Rei is not pairing now"),
    });
    expect(server.secret).toBeUndefined();
  });

  it("keeps the stored secret on an unauthenticated refusal and stops trying; unpair forgets it too", async () => {
    const server = new FakeRelayServer(47610);
    const t = setup({ stored: { [SECRET_KEY]: "old" }, servers: [server] });
    await t.connection.start();
    await until(() => t.connection.state.state === "refused", "refused secret");
    expect(t.connection.state).toEqual({
      state: "refused",
      reason: "This browser is no longer paired with Rei. Pair it again under Settings → This Mac → Browser.",
    });
    expect(t.store.get(SECRET_KEY)).toBe("old");
    expect(t.timers.filter((x) => !x.cleared)).toEqual([]);

    await t.connection.pair("0000-0000");
    await until(() => t.connection.state.state === "refused", "wrong code refusal");
    expect(t.store.get(SECRET_KEY)).toBe("old");

    server.beginPairing("7K3M9Q2X");
    await t.connection.pair("7K3M-9Q2X");
    await until(() => t.connection.state.state === "connected", "paired again");
    const pairedSecret = server.secret!;
    expect(t.store.get(SECRET_KEY)).toBe(pairedSecret);

    await t.connection.unpair();
    expect(t.store.has(SECRET_KEY)).toBe(false);
    expect(t.last().closed).toBe(true);
    expect(t.connection.state).toEqual({ state: "unpaired" });
    // Nothing is sent once the socket is gone.
    const socket = t.last();
    const count = socket.sent.length;
    t.connection.event({ type: "tab.closed", tabId: "1", reason: "x" });
    expect(socket.sent).toHaveLength(count);
  });

  it("reconnects with stored secrets and drops to offline when the paired server goes away", async () => {
    const secret = "kept";
    const server = new FakeRelayServer(47610);
    server.setPaired(secret, "abcdefghijklmnop");
    const t = setup({ stored: { [SECRET_KEY]: secret }, servers: [server] });
    await t.connection.start();
    await until(() => t.connection.state.state === "connected", "connected with stored secret");
    expect(t.store.get(SECRET_KEY)).toBe(secret);
    const socket = t.last();
    socket.drop();
    expect(t.connection.state.state).toBe("offline");
    expect(t.disconnects()).toBe(1);
    t.fire(1_000);
    await until(() => t.connection.state.state === "connected" && t.last() !== socket, "reconnected");
    expect(t.last().sent[0]).toMatchObject({ type: "hello", extensionId: "abcdefghijklmnop" });
    expect(t.last().sent).toHaveLength(2);
    expect(t.last().sent[1]?.type).toBe("auth");
  });
});
