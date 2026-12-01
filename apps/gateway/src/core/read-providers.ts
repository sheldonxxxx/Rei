import { ipFamily, isPrivateAddress, isRefusedAddress } from "@rei/network";
import type {
  FetchProviderId,
  FetchSetupSettings,
  ReadFailure,
  ReadResponse,
  SaveFetchSetupSettings,
} from "@rei/protocol";
import { FETCH_PROVIDER_IDS, READ_MAX_URL_CHARS, sectionsOf } from "@rei/protocol";
import { HttpError, sha256Hex } from "./http.ts";
import { asRecord, readLimited } from "./search/common.ts";
import type { SecretStore } from "./secrets.ts";

const STORE_KEY = "setup-fetch";
const TINYFISH_TIMEOUT_MS = 20_000;
const MAX_REPLY_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_CHARS = 2_000_000;
const MAX_TITLE_CHARS = 300;

export const publicAddress = (address: string): boolean => !isPrivateAddress(address) && !isRefusedAddress(address);

export function createFetchSetup(
  secrets: SecretStore,
  readerConfigured: boolean,
  searchKey: (() => Promise<string | null>) | undefined,
) {
  const withStatus = (saved: SaveFetchSetupSettings | undefined, key: string | null): FetchSetupSettings => ({
    providers: saved?.providers ?? ["reader"],
    providerOrder: saved?.providerOrder ?? [...FETCH_PROVIDER_IDS],
    providerStatus: [
      { id: "reader", configured: readerConfigured },
      { id: "tinyfish", configured: Boolean(key) },
    ],
  });
  const config = async (forRead = false) => {
    const saved = await secrets.read<SaveFetchSetupSettings>(STORE_KEY);
    const key =
      forRead && !saved?.providers.includes("tinyfish") ? null : saved?.apiKey || (await searchKey?.()) || null;
    return { settings: withStatus(saved, key), key };
  };
  return {
    config,
    async read(): Promise<FetchSetupSettings> {
      return (await config()).settings;
    },
    async save(body: Record<string, unknown>): Promise<FetchSetupSettings> {
      const { providers, providerOrder } = body;
      if (!isProviderList(providers)) throw new HttpError(400, "bad_request", "Choose valid web fetch providers.");
      if (!isProviderList(providerOrder) || providerOrder.length !== FETCH_PROVIDER_IDS.length)
        throw new HttpError(400, "bad_request", "Include every web fetch provider exactly once in the order.");
      const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : body.apiKey;
      if (apiKey !== undefined && (typeof apiKey !== "string" || (apiKey && !/^[\x21-\x7e]{8,512}$/.test(apiKey))))
        throw new HttpError(400, "bad_request", "Enter a valid TinyFish API key.");
      const saved = await secrets.modify<SaveFetchSetupSettings>(STORE_KEY, (current) => {
        const key = apiKey || current?.apiKey;
        return {
          providers: providerOrder.filter((id) => providers.includes(id)),
          providerOrder,
          ...(key ? { apiKey: key } : {}),
        };
      });
      return withStatus(saved, saved?.apiKey || (await searchKey?.()) || null);
    },
  };
}

function isProviderList(value: unknown): value is FetchProviderId[] {
  return (
    Array.isArray(value) &&
    value.length <= FETCH_PROVIDER_IDS.length &&
    new Set(value).size === value.length &&
    value.every((id) => FETCH_PROVIDER_IDS.some((provider) => provider === id))
  );
}

const destinationHost = (url: URL): string => url.hostname.replace(/^\[|\]$|\.$/g, "");

function cloudUrl(raw: unknown): URL | undefined {
  if (typeof raw !== "string" || raw.length > READ_MAX_URL_CHARS) return undefined;
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.port || url.username || url.password || url.hash)
      return undefined;
    const host = destinationHost(url);
    if (ipFamily(host)) return publicAddress(host) ? url : undefined;
    if (!host.includes(".") || /\.(?:localhost|local|internal|lan|home\.arpa|corp|intranet|onion)$/.test(host))
      return undefined;
    return url;
  } catch {
    return undefined;
  }
}

/** TinyFish does its own redirects. Accept a result only on the approved host; let the reader handle other hosts. */
export async function readWithTinyFish(
  request: Record<string, unknown>,
  apiKey: string,
  deps: {
    fetch: typeof fetch;
    signal: AbortSignal;
    isPublicHost: (host: string, signal: AbortSignal) => Promise<boolean>;
  },
): Promise<ReadResponse> {
  const started = performance.now();
  const details = (redirects = 0) => ({
    method: "tinyfish" as const,
    redirects,
    durationMs: Math.round(performance.now() - started),
  });
  const fail = (message: string): ReadFailure => ({ outcome: "failed", message, details: details() });
  const start = cloudUrl(request.url);
  if (!start || !Array.isArray(request.allowHosts) || !request.allowHosts.includes(start.hostname))
    return fail("TinyFish can only read approved public URLs.");
  const host = destinationHost(start);
  const signal = AbortSignal.any([deps.signal, AbortSignal.timeout(TINYFISH_TIMEOUT_MS)]);
  try {
    if (ipFamily(host) === 0 && !(await deps.isPublicHost(host, signal)))
      return fail("TinyFish can only read public URLs.");
    signal.throwIfAborted();
    const response = await deps.fetch("https://api.fetch.tinyfish.ai", {
      method: "POST",
      headers: { "x-api-key": apiKey, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ urls: [start.href], format: "markdown", ttl: 0, per_url_timeout_ms: 17_000 }),
      redirect: "manual",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 402 || response.status === 429)
        return fail("TinyFish's fetch allowance is temporarily unavailable.");
      if (response.status === 401 || response.status === 403)
        return fail("TinyFish did not accept the web fetch credential.");
      return fail(`TinyFish web fetch failed (HTTP ${response.status}).`);
    }
    const json = asRecord(JSON.parse(await readLimited(response, MAX_REPLY_BYTES)));
    const result = asRecord(Array.isArray(json?.results) ? json.results[0] : undefined);
    const final = cloudUrl(result?.final_url);
    if (!result || result.url !== start.href || !final || typeof result.text !== "string" || !result.text.trim())
      return fail("TinyFish returned no readable page.");
    if (final.hostname !== start.hostname)
      return fail("TinyFish returned a page from another site. Enable the built-in reader to follow this redirect.");
    if (request.maxRedirects === 0 && final.href !== start.href)
      return fail("TinyFish returned a redirect after the fetch reached its redirect limit.");
    const text = result.text.replace(/\r\n?/g, "\n").slice(0, MAX_TEXT_CHARS);
    return {
      outcome: "page",
      finalUrl: final.href,
      title:
        typeof result.title === "string" && result.title.trim()
          ? result.title.trim().slice(0, MAX_TITLE_CHARS)
          : final.hostname,
      text,
      sections: sectionsOf(text),
      quality: "success",
      extractor: "text",
      method: "tinyfish",
      contentHash: await sha256Hex(text),
      details: details(final.href === start.href ? 0 : 1),
    };
  } catch {
    return fail(
      signal.aborted ? "TinyFish did not finish reading the page in time." : "TinyFish could not read the page.",
    );
  }
}
