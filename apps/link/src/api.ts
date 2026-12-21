// The few HTTP calls Rei Link makes to the server: its version, signing in (by code or password), keeping the
// credential alive and signing out. Everything else travels over the link.
import { CLIENT_HEADER, clientIdHeader } from "@rei/protocol";

/** Sign-in by code and the `headless` offer need a server that speaks protocol 2 (ADR 0035). */
export const MIN_SERVER_PROTOCOL = 2;
const CLIENT = clientIdHeader("linux");

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface SignedIn {
  token: string;
  deviceId: string;
}

export interface DeviceCodeStart {
  deviceCode: string;
  userCode: string;
  expiresIn: number;
  interval: number;
}

/**
 * The server's origin from what the owner typed: https anywhere, http only for this machine's loopback (the
 * credential must not cross a network in the clear).
 */
export function parseOrigin(input: string): string {
  const typed = input.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(typed) ? typed : `https://${typed}`);
  } catch {
    throw new Error(`Not a server address: ${typed}`);
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    throw new Error("Use the server's https address. Plain http is allowed only for this machine (localhost).");
  return url.origin;
}

export class ServerApi {
  readonly origin: string;
  readonly #fetcher: typeof fetch;
  constructor(origin: string, fetcher: typeof fetch = fetch) {
    this.origin = origin;
    this.#fetcher = fetcher;
  }

  async #request<T>(method: string, path: string, options: { body?: unknown; token?: string } = {}): Promise<T> {
    const headers: Record<string, string> = { [CLIENT_HEADER]: CLIENT };
    if (options.body !== undefined) headers["content-type"] = "application/json";
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    let res: Response;
    try {
      res = await this.#fetcher(`${this.origin}${path}`, {
        method,
        headers,
        redirect: "error",
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
    } catch (error) {
      throw new ApiError(0, "unreachable", `Cannot reach ${this.origin}: ${(error as Error).message}`);
    }
    const text = await res.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    if (!res.ok) {
      const error = (body as { error?: { code?: string; message?: string } } | undefined)?.error;
      throw new ApiError(
        res.status,
        error?.code ?? `http_${res.status}`,
        error?.message ?? `The server answered ${res.status}.`,
      );
    }
    return body as T;
  }

  /** The server's protocol version; throws when it is too old for Rei Link. */
  async checkVersion(): Promise<number> {
    const health = await this.#request<{ protocolVersion?: number }>("GET", "/api/health");
    const version = health?.protocolVersion ?? 1;
    if (version < MIN_SERVER_PROTOCOL)
      throw new ApiError(
        426,
        "server_outdated",
        `This Rei server speaks protocol ${version}; Rei Link needs ${MIN_SERVER_PROTOCOL} or newer. Update the server.`,
      );
    return version;
  }

  authState(token?: string) {
    return this.#request<{ setupRequired: boolean; signedIn: boolean; totpEnabled: boolean }>(
      "GET",
      "/api/auth/state",
      token ? { token } : {},
    );
  }

  startDeviceCode(label: string): Promise<DeviceCodeStart> {
    return this.#request("POST", "/api/auth/device-codes", { body: { deviceLabel: label.slice(0, 60) } });
  }

  async pollDeviceCode(deviceCode: string): Promise<SignedIn> {
    const answer = await this.#request<{ deviceId: string; token?: string }>("POST", "/api/auth/device-codes/token", {
      body: { deviceCode },
    });
    if (!answer.token) throw new ApiError(500, "no_token", "The server did not hand over a credential.");
    return { token: answer.token, deviceId: answer.deviceId };
  }

  async login(password: string, totpCode: string | undefined, label: string): Promise<SignedIn> {
    const answer = await this.#request<{ deviceId: string; token?: string }>("POST", "/api/auth/login", {
      body: { password, ...(totpCode ? { totpCode } : {}), deviceLabel: label.slice(0, 60) },
    });
    if (!answer.token) throw new ApiError(500, "no_token", "The server did not hand over a credential.");
    return { token: answer.token, deviceId: answer.deviceId };
  }

  /** True while the credential works; every successful call also extends it by 30 days. */
  async touch(token: string): Promise<boolean> {
    return (await this.authState(token)).signedIn;
  }

  logout(token: string) {
    return this.#request("POST", "/api/auth/logout", { token, body: {} });
  }
}
