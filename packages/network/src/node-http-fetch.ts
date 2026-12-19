// Node's built-in fetch (undici) gives up waiting for response headers after 300 seconds. MCP clients keep some HTTP
// responses open much longer than that, so Node hosts inject this transport for those connector calls. The core
// gateway and server modules accept it through their normal fetch seam and stay Web-API only.

import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { pipeline, type Readable } from "node:stream";
import { constants, createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 20;

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function responseHeaders(message: IncomingMessage): Headers {
  const headers = new Headers();
  const raw = message.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) headers.append(raw[i]!, raw[i + 1]!);
  return headers;
}

/** The headers fetch adds when the caller sets none; some servers refuse a request without a user agent. */
const DEFAULT_HEADERS = { accept: "*/*", "accept-encoding": "gzip, br", "user-agent": "node" };

/** A connection failure as fetch reports it. Node's own message can be empty (every address of a host refused). */
function fetchFailed(cause: unknown): TypeError {
  const code = (cause as { code?: unknown } | null)?.code;
  return new TypeError(typeof code === "string" ? `fetch failed (${code})` : "fetch failed", { cause });
}

// Sync flushes: a compressed event stream arrives as it is sent, and a body cut short at a block boundary still ends.
const ZLIB = { flush: constants.Z_SYNC_FLUSH, finishFlush: constants.Z_SYNC_FLUSH };
const BROTLI = { flush: constants.BROTLI_OPERATION_FLUSH, finishFlush: constants.BROTLI_OPERATION_FLUSH };
const DECODERS: Record<string, () => NodeJS.ReadWriteStream> = {
  gzip: () => createGunzip(ZLIB),
  "x-gzip": () => createGunzip(ZLIB),
  deflate: () => createInflate(ZLIB),
  br: () => createBrotliDecompress(BROTLI),
};

/** The body with its content encodings undone, as fetch does; an encoding this does not know is passed through. */
function decoded(response: IncomingMessage): Readable {
  const codings = (response.headers["content-encoding"] ?? "")
    .split(",")
    .map((c) => c.trim().toLowerCase())
    .filter((c) => c !== "" && c !== "identity");
  if (codings.length === 0 || codings.some((c) => !Object.hasOwn(DECODERS, c))) return response;
  // The last stream reports every failure of the chain, so the callback has nothing left to do.
  const streams = [response, ...codings.reverse().map((c) => DECODERS[c]!())];
  return pipeline(streams, () => undefined) as unknown as Readable;
}

function openRequest(
  url: URL,
  method: string,
  headers: Headers,
  body: Buffer | undefined,
  signal: AbortSignal,
): Promise<{ response: IncomingMessage; cleanup: () => void }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortReason(signal));
      return;
    }
    const requestFn = url.protocol === "https:" ? httpsRequest : httpRequest;
    let settled = false;
    let response: IncomingMessage | undefined;
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      const reason = abortReason(signal);
      if (!settled) {
        settled = true;
        cleanup();
        request.destroy(reason instanceof Error ? reason : undefined);
        reject(reason);
        return;
      }
      response?.destroy(reason instanceof Error ? reason : undefined);
    };
    const outgoing: OutgoingHttpHeaders = {};
    headers.forEach((value, name) => {
      outgoing[name] = value;
    });
    const options: RequestOptions = { method, headers: outgoing };
    const request = requestFn(url, options, (message) => {
      settled = true;
      response = message;
      resolve({ response: message, cleanup });
    });
    request.on("error", (cause) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(fetchFailed(cause));
    });
    signal.addEventListener("abort", onAbort, { once: true });
    if (body) request.end(body);
    else request.end();
  });
}

function bodyStream(response: IncomingMessage, signal: AbortSignal, cleanup: () => void): ReadableStream<Uint8Array> {
  const source = decoded(response);
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    cleanup();
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const failed = (cause?: unknown) => {
        if (finished) return;
        finish();
        controller.error(signal.aborted ? abortReason(signal) : new TypeError("terminated", { cause }));
      };
      source.on("data", (chunk: Buffer | string) => {
        if (finished) return;
        controller.enqueue(
          typeof chunk === "string"
            ? new TextEncoder().encode(chunk)
            : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
        );
        if ((controller.desiredSize ?? 0) <= 0) source.pause();
      });
      source.on("end", () => {
        if (finished) return;
        finish();
        controller.close();
      });
      source.on("error", failed);
      source.on("close", () => failed());
    },
    pull() {
      source.resume();
    },
    cancel(reason) {
      finish();
      response.destroy(reason instanceof Error ? reason : undefined);
    },
  });
}

function sameOrigin(a: URL, b: URL): boolean {
  return a.protocol === b.protocol && a.host === b.host;
}

function responseMeta(response: Response, url: URL, redirected: boolean): Response {
  Object.defineProperty(response, "url", { value: url.href });
  Object.defineProperty(response, "redirected", { value: redirected });
  return response;
}

/** `fetch()` over `node:http`/`node:https` for long-lived Node-only requests. */
export async function nodeHttpFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const initial = new Request(input, init);
  const signal = initial.signal;
  const redirect = initial.redirect;
  let url = new URL(initial.url);
  let method = initial.method;
  const headers = new Headers(initial.headers);
  for (const [name, value] of Object.entries(DEFAULT_HEADERS)) if (!headers.has(name)) headers.set(name, value);
  let body = method === "GET" || method === "HEAD" ? undefined : Buffer.from(await initial.arrayBuffer());
  if (body && !headers.has("content-length")) headers.set("content-length", String(body.length));
  let redirects = 0;
  let redirected = false;

  for (;;) {
    if (url.protocol !== "http:" && url.protocol !== "https:")
      throw new TypeError(`nodeHttpFetch supports only http and https URLs: ${url.protocol}`);
    const { response, cleanup } = await openRequest(url, method, headers, body, signal);
    const status = response.statusCode ?? 502;
    const outHeaders = responseHeaders(response);
    if (REDIRECTS.has(status) && outHeaders.has("location")) {
      const location = outHeaders.get("location")!;
      if (redirect === "manual") {
        response.resume();
        cleanup();
        return responseMeta(
          new Response(null, { status, statusText: response.statusMessage, headers: outHeaders }),
          url,
          false,
        );
      }
      if (redirect === "error") {
        response.resume();
        cleanup();
        throw new TypeError("Redirect blocked");
      }
      if (++redirects > MAX_REDIRECTS) {
        response.resume();
        cleanup();
        throw new TypeError("Too many redirects");
      }
      const next = new URL(location, url);
      const switchToGet =
        (status === 303 && method !== "GET" && method !== "HEAD") ||
        ((status === 301 || status === 302) && method === "POST");
      if (switchToGet) {
        method = "GET";
        body = undefined;
        headers.delete("content-length");
        headers.delete("content-type");
      }
      if (!sameOrigin(url, next)) {
        headers.delete("authorization");
        headers.delete("cookie");
        headers.delete("proxy-authorization");
      }
      response.resume();
      cleanup();
      url = next;
      redirected = true;
      continue;
    }
    if (method === "HEAD" || status === 204 || status === 205 || status === 304) {
      response.resume();
      cleanup();
      return responseMeta(
        new Response(null, { status, statusText: response.statusMessage, headers: outHeaders }),
        url,
        redirected,
      );
    }
    return responseMeta(
      new Response(bodyStream(response, signal, cleanup), {
        status,
        statusText: response.statusMessage,
        headers: outHeaders,
      }),
      url,
      redirected,
    );
  }
}
