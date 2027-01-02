import type { VoiceModel, VoiceModelsResponse } from "@rei/protocol";

export interface VoiceGatewayClient {
  models(signal?: AbortSignal): Promise<VoiceModel[]>;
  wsUrl(): string;
  token(): Promise<string | undefined>;
}

/** The gateway's voice routes: GET /voice/models and WS /voice/transcribe. */
export class GatewayVoice implements VoiceGatewayClient {
  readonly #base: string;
  readonly #token: () => Promise<string | undefined>;
  readonly #fetch: typeof fetch;

  constructor(gatewayUrl: string, token: () => Promise<string | undefined>, fetcher: typeof fetch = fetch) {
    this.#base = gatewayUrl.replace(/\/+$/, "");
    this.#token = token;
    this.#fetch = fetcher;
  }

  async token(): Promise<string | undefined> {
    return this.#token();
  }

  wsUrl(): string {
    const parsed = new URL(this.#base);
    const protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
    const path = parsed.pathname.replace(/\/+$/, "");
    return `${protocol}//${parsed.host}${path}/voice/transcribe`;
  }

  async models(signal?: AbortSignal): Promise<VoiceModel[]> {
    const token = await this.#token();
    if (!token) throw new Error("Rei's gateway credential is unavailable.");
    const timeout = AbortSignal.timeout(15_000);
    const res = await this.#fetch(`${this.#base}/voice/models`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) throw new Error(`The gateway could not list voice models (HTTP ${res.status}).`);
    return ((await res.json()) as VoiceModelsResponse).models;
  }
}
