// @vitest-environment happy-dom
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type DownloadHint,
  downloadLimitError,
  downloadNameFromUrl,
  filenameFromDisposition,
  installDownloadIntercept,
  isAttachmentDisposition,
  isDownloadableContentType,
  isDownloadableResponseStatus,
  PageDownloadReceiver,
  type PageDownloadReceiverEvents,
  type ResponseBodyCdp,
  readPausedResponse,
  sanitizeDownloadName,
} from "../src/node/browser-download-intercept.ts";

interface InterceptPage extends Window {
  __reiDownloadInterceptInstalled?: boolean;
  __reiSaveFilePickerActive?: boolean;
  __reiDownloadConfig?: { binding: string; nonce: string; maxBytes: number };
  __reiDeliverDownload?: (source: Blob, meta: { name: string; mediaType?: string; url?: string }) => Promise<boolean>;
}

const page = window as unknown as InterceptPage & Record<string, unknown>;
const BINDING = "__reiDownloadBinding_test";
const NONCE = "test-nonce";

function bodyOf(chunks: string[]): ReadableStream<Uint8Array> {
  let index = 0;
  return {
    getReader() {
      return {
        read: async () =>
          index < chunks.length
            ? { done: false as const, value: new TextEncoder().encode(chunks[index++]!) }
            : { done: true as const, value: undefined },
        cancel: async () => undefined,
      };
    },
  } as unknown as ReadableStream<Uint8Array>;
}

function responseOf(
  body: string | string[],
  headers: Record<string, string>,
  init: { status?: number; ok?: boolean; type?: string } = {},
): Response {
  const map = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    type: init.type ?? "basic",
    headers: { get: (name: string) => map.get(name.toLowerCase()) ?? null },
    body: bodyOf(Array.isArray(body) ? body : [body]),
  } as unknown as Response;
}

const until = async (check: () => boolean, ms = 1_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting");
};

describe("page download interception", () => {
  let messages: Record<string, unknown>[];
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeAll(() => {
    delete page.__reiDownloadInterceptInstalled;
    installDownloadIntercept();
  });

  beforeEach(() => {
    messages = [];
    document.body.innerHTML = "";
    delete page.__reiSaveFilePickerActive;
    page.__reiDownloadConfig = { binding: BINDING, nonce: NONCE, maxBytes: 1024 * 1024 };
    page[BINDING] = (payload: string) => messages.push(JSON.parse(payload) as Record<string, unknown>);
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  const anchor = (attrs: Record<string, string>, text = "Download"): HTMLAnchorElement => {
    const element = document.createElement("a");
    element.textContent = text;
    element.href = attrs.href ?? "/file";
    if (attrs.download !== undefined) element.setAttribute("download", attrs.download);
    if (attrs.target !== undefined) element.setAttribute("target", attrs.target);
    document.body.append(element);
    return element;
  };

  it("intercepts a DOM click on an <a download>, streams the fetched bytes with the metadata, and prevents navigation", async () => {
    fetchMock.mockResolvedValue(
      responseOf("download body", {
        "content-type": "text/plain; charset=utf-8",
        "content-disposition": 'attachment; filename="server.txt"',
      }),
    );
    const link = anchor({ href: "https://app.example/file", download: "report.txt" });
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    const allowed = link.dispatchEvent(event);
    expect(allowed).toBe(false);
    expect(event.defaultPrevented).toBe(true);
    await until(() => messages.some((message) => message.type === "end"));
    expect(fetchMock).toHaveBeenCalledWith("https://app.example/file", { credentials: "include" });
    const start = messages.find((message) => message.type === "start")!;
    expect(start).toMatchObject({
      nonce: NONCE,
      name: "report.txt",
      mediaType: "text/plain; charset=utf-8",
      url: "https://app.example/file",
      size: 0,
    });
    const chunks = messages
      .filter((message) => message.type === "chunk")
      .map((message) => Buffer.from(String(message.data), "base64").toString("utf8"));
    expect(chunks.join("")).toBe("download body");
    expect(messages.at(-1)).toMatchObject({ type: "end", id: start.id });
  });

  it("intercepts programmatic a.click() for connected and detached anchors", async () => {
    fetchMock
      .mockResolvedValueOnce(responseOf("connected bytes", { "content-type": "text/plain" }))
      .mockResolvedValueOnce(responseOf("detached bytes", { "content-type": "text/plain" }));
    const attached = anchor({ href: "https://app.example/one", download: "one.txt" });
    attached.click();
    await until(() => messages.some((message) => message.type === "end"));
    expect(messages.find((message) => message.type === "start")).toMatchObject({ name: "one.txt" });
    expect(
      messages
        .filter((message) => message.type === "chunk")
        .map((message) => Buffer.from(String(message.data), "base64").toString("utf8"))
        .join(""),
    ).toBe("connected bytes");

    messages = [];
    const detached = document.createElement("a");
    detached.href = "https://app.example/two";
    detached.download = "two.txt";
    detached.click();
    await until(() => messages.some((message) => message.type === "end"));
    expect(messages.find((message) => message.type === "start")).toMatchObject({ name: "two.txt" });
  });

  it("handles blob: and data: hrefs, target=_blank, and header-derived filenames", async () => {
    fetchMock.mockResolvedValueOnce(responseOf("blob bytes", { "content-type": "application/octet-stream" }));
    const blob = anchor({ href: "blob:https://app.example/uuid", download: "blob.bin" });
    const blobEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    blob.dispatchEvent(blobEvent);
    expect(blobEvent.defaultPrevented).toBe(true);
    await until(() => messages.some((message) => message.type === "end"));
    expect(messages.find((message) => message.type === "start")).toMatchObject({ name: "blob.bin" });

    messages = [];
    fetchMock.mockResolvedValueOnce(
      responseOf("data bytes", {
        "content-type": "text/plain",
        "content-disposition": 'attachment; filename="from-header.txt"',
      }),
    );
    const data = anchor({ href: "data:text/plain,hello" });
    (data as HTMLAnchorElement).setAttribute("download", "");
    const dataEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    data.dispatchEvent(dataEvent);
    expect(dataEvent.defaultPrevented).toBe(true);
    await until(() => messages.some((message) => message.type === "end"));
    expect(messages.find((message) => message.type === "start")).toMatchObject({ name: "from-header.txt" });

    messages = [];
    fetchMock.mockResolvedValueOnce(responseOf("blank bytes", { "content-type": "text/plain" }));
    const blank = anchor({ href: "https://app.example/blank", download: "blank.txt", target: "_blank" });
    const blankEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    blank.dispatchEvent(blankEvent);
    expect(blankEvent.defaultPrevented).toBe(true);
    await until(() => messages.some((message) => message.type === "end"));
    expect(messages.find((message) => message.type === "start")).toMatchObject({ name: "blank.txt" });
  });

  it("respects defaultPrevented, skips restricted schemes, and stands down during takeover", async () => {
    fetchMock.mockResolvedValue(responseOf("should not fetch", { "content-type": "text/plain" }));
    const prevented = anchor({ href: "https://app.example/file", download: "no.txt" });
    prevented.addEventListener("click", (event) => event.preventDefault());
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    prevented.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    const restricted = anchor({ href: "file:///etc/passwd", download: "passwd" });
    const restrictedEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    restricted.dispatchEvent(restrictedEvent);
    expect(restrictedEvent.defaultPrevented).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    page.__reiSaveFilePickerActive = false;
    const takeover = anchor({ href: "https://app.example/file", download: "takeover.txt" });
    const takeoverEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    takeover.dispatchEvent(takeoverEvent);
    expect(takeoverEvent.defaultPrevented).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(messages).toEqual([]);
    delete page.__reiSaveFilePickerActive;
  });

  it("stops streaming immediately when the page-side limit is exceeded", async () => {
    page.__reiDownloadConfig = { binding: BINDING, nonce: NONCE, maxBytes: 5 };
    fetchMock.mockResolvedValue(responseOf(["1234", "5678"], { "content-type": "text/plain" }));
    const link = anchor({ href: "https://app.example/big", download: "big.txt" });
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await until(() => messages.some((message) => message.type === "abort"));
    expect(messages.find((message) => message.type === "abort")).toMatchObject({ reason: "limit" });
    expect(messages.some((message) => message.type === "chunk")).toBe(false);
    expect(messages.some((message) => message.type === "end")).toBe(false);
  });

  it("retries a cross-origin fetch without credentials on wildcard-CORS TypeError", async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(responseOf("signed bytes", { "content-type": "application/octet-stream" }));
    const link = anchor({ href: "https://storage.example/signed?x=1", download: "signed.bin" });
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await until(() => messages.some((message) => message.type === "end"));
    expect(fetchMock.mock.calls).toEqual([
      ["https://storage.example/signed?x=1", { credentials: "include" }],
      ["https://storage.example/signed?x=1", { credentials: "omit" }],
    ]);
    expect(messages.some((message) => message.type === "hint")).toBe(false);
    expect(messages.find((message) => message.type === "start")).toMatchObject({ name: "signed.bin" });
    expect(
      messages
        .filter((message) => message.type === "chunk")
        .map((message) => Buffer.from(String(message.data), "base64").toString("utf8"))
        .join(""),
    ).toBe("signed bytes");
  });

  it("records a CORS fallback hint when both credentialed and anonymous cross-origin fetches fail", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const link = document.createElement("a");
    link.href = "https://other.example/file.bin";
    link.download = "cross.bin";
    link.click();
    await until(() => messages.some((message) => message.type === "hint"));
    expect(fetchMock.mock.calls).toEqual([
      ["https://other.example/file.bin", { credentials: "include" }],
      ["https://other.example/file.bin", { credentials: "omit" }],
    ]);
    expect(messages.find((message) => message.type === "hint")).toMatchObject({
      nonce: NONCE,
      url: "https://other.example/file.bin",
      name: "cross.bin",
    });
    expect(messages.some((message) => message.type === "start")).toBe(false);
  });
});

describe("readPausedResponse", () => {
  function fakeCdp(handlers: Record<string, (params?: Record<string, unknown>) => Promise<unknown>>) {
    const calls: string[] = [];
    const cdp: ResponseBodyCdp = {
      send: async (method, params) => {
        calls.push(method);
        const handler = handlers[method];
        if (!handler) throw new Error(`unexpected ${method}`);
        return handler(params);
      },
    };
    return { cdp, calls };
  }

  it("uses getResponseBody only when taking the response stream fails", async () => {
    const body = Buffer.from("from body").toString("base64");
    const { cdp, calls } = fakeCdp({
      "Fetch.takeResponseBodyAsStream": async () => {
        throw new Error("stream unavailable");
      },
      "Fetch.getResponseBody": async () => ({ body, base64Encoded: true }),
    });
    const result = await readPausedResponse(cdp, "req-1", 100);
    expect(result).toMatchObject({ ok: true });
    if (result.ok) expect(new TextDecoder().decode(result.bytes)).toBe("from body");
    expect(calls).toEqual(["Fetch.takeResponseBodyAsStream", "Fetch.getResponseBody"]);
  });

  it("aborts and reports an interrupted failure on a mid-stream IO.read error without calling getResponseBody", async () => {
    let reads = 0;
    const { cdp, calls } = fakeCdp({
      "Fetch.takeResponseBodyAsStream": async () => ({ stream: "stream-1" }),
      "IO.read": async () => {
        reads++;
        if (reads === 1) return { data: "hello", base64Encoded: false, eof: false };
        throw new Error("read failed");
      },
      "IO.close": async () => ({}),
    });
    const result = await readPausedResponse(cdp, "req-2", 100);
    expect(result).toMatchObject({ ok: false, size: 5 });
    if (!result.ok && "failure" in result) expect(result.failure).toContain("read failed");
    expect(calls).toEqual(["Fetch.takeResponseBodyAsStream", "IO.read", "IO.read", "IO.close"]);
  });

  it("decodes base64 and UTF-8 chunks, enforces the limit, and closes the stream", async () => {
    const base = {
      "Fetch.takeResponseBodyAsStream": async () => ({ stream: "stream-2" }),
      "IO.close": async () => ({}),
    };
    const ok = fakeCdp({
      ...base,
      "IO.read": async () => ({ data: Buffer.from("bytes").toString("base64"), base64Encoded: true, eof: true }),
    });
    expect(await readPausedResponse(ok.cdp, "req-3", 100)).toMatchObject({ ok: true });
    expect(ok.calls).toContain("IO.close");

    const over = fakeCdp({
      ...base,
      "IO.read": async () => ({ data: "123456", base64Encoded: false, eof: false }),
    });
    expect(await readPausedResponse(over.cdp, "req-4", 5)).toEqual({ ok: false, limit: 5, size: 6 });
    expect(over.calls).toContain("IO.close");
  });
});

describe("PageDownloadReceiver", () => {
  function receiver(overrides: Partial<PageDownloadReceiverEvents> = {}) {
    const events: {
      started: [string, number][];
      completed: { name: string; size: number; mediaType: string; file: Uint8Array<ArrayBuffer> }[];
      failed: [string, number, string][];
      hinted: DownloadHint[];
    } = { started: [], completed: [], failed: [], hinted: [] };
    const instance = new PageDownloadReceiver({
      canStart: () => true,
      canContinue: () => true,
      limit: () => 1024,
      started: (name, totalBytes) => events.started.push([name, totalBytes]),
      completed: (download) => events.completed.push(download),
      failed: (name, size, error) => events.failed.push([name, size, error]),
      hinted: (hint) => events.hinted.push(hint),
      ...overrides,
    });
    const send = (message: object) => instance.message(JSON.stringify({ ...message, nonce: NONCE }), NONCE);
    return { instance, events, send };
  }

  it("assembles multi-chunk base64 deliveries and ignores wrong nonces", () => {
    const { events, send, instance } = receiver({ limit: () => 100 });
    instance.message(JSON.stringify({ type: "start", nonce: "wrong", id: "w", name: "bad.txt", size: 1 }), NONCE);
    send({ type: "start", id: "d1", name: "report.txt", mediaType: "text/plain", url: "https://x/file", size: 11 });
    send({ type: "chunk", id: "d1", data: Buffer.from("hello ").toString("base64") });
    send({ type: "chunk", id: "d1", data: Buffer.from("world").toString("base64") });
    send({ type: "end", id: "d1" });
    expect(events.started).toEqual([["report.txt", 11]]);
    expect(events.failed).toEqual([]);
    expect(events.completed).toHaveLength(1);
    expect(events.completed[0]).toMatchObject({ name: "report.txt", size: 11, mediaType: "text/plain" });
    expect(new TextDecoder().decode(events.completed[0]!.file)).toBe("hello world");
    expect(instance.active).toBe(0);
  });

  it("enforces download limits on declared size and on chunks", () => {
    const { events, send } = receiver({ limit: () => 5 });
    send({ type: "start", id: "a", name: "big-a.bin", size: 6 });
    expect(events.started).toEqual([["big-a.bin", 6]]);
    expect(events.failed).toEqual([["big-a.bin", 6, downloadLimitError(5)]]);

    send({ type: "start", id: "b", name: "big-b.bin", size: 0 });
    send({ type: "chunk", id: "b", data: Buffer.from("123456").toString("base64") });
    expect(events.failed.at(-1)).toEqual(["big-b.bin", 6, downloadLimitError(5)]);
    expect(events.completed).toEqual([]);
  });

  it("rejects starts when unsolicited and aborts in-flight transfers during takeover", () => {
    const unsolicited = receiver({ canStart: () => false });
    unsolicited.send({ type: "start", id: "u", name: "driveby.txt", size: 1 });
    unsolicited.send({ type: "chunk", id: "u", data: Buffer.from("x").toString("base64") });
    unsolicited.send({ type: "end", id: "u" });
    expect(unsolicited.events).toEqual({ started: [], completed: [], failed: [], hinted: [] });

    const takeover = receiver({ canContinue: () => false });
    takeover.send({ type: "start", id: "t", name: "taken.txt", size: 2 });
    takeover.send({ type: "chunk", id: "t", data: Buffer.from("ab").toString("base64") });
    expect(takeover.events.failed).toEqual([
      ["taken.txt", 0, "The download stopped because the user took over the browser."],
    ]);

    const aborted = receiver();
    aborted.send({ type: "start", id: "x", name: "active.txt", size: 1 });
    aborted.send({ type: "abort", id: "x", reason: "limit" });
    expect(aborted.events.failed.at(-1)).toEqual(["active.txt", 0, downloadLimitError(1024)]);
  });

  it("records valid http(s) hints only and ignores them during takeover", () => {
    const { events, send } = receiver();
    send({ type: "hint", url: "file:///etc/passwd", name: "bad" });
    expect(events.hinted).toEqual([]);
    send({ type: "hint", url: "https://other.example/a.bin", name: "a.bin" });
    expect(events.hinted[0]).toMatchObject({ url: "https://other.example/a.bin", name: "a.bin" });
    expect(events.hinted[0]!.at).toEqual(expect.any(Number));

    const takeover = receiver({ canContinue: () => false });
    takeover.send({ type: "hint", url: "https://other.example/a.bin", name: "a.bin" });
    expect(takeover.events.hinted).toEqual([]);
  });

  it("deduplicates starts and enforces concurrency, aggregate bytes, and per-window limits", () => {
    let now = 1_000;
    const events = {
      started: [] as [string, number][],
      completed: [] as string[],
      failed: [] as [string, number, string][],
      hinted: [] as DownloadHint[],
    };
    const instance = new PageDownloadReceiver(
      {
        canStart: () => true,
        canContinue: () => true,
        limit: () => 10,
        started: (name, size) => events.started.push([name, size]),
        completed: (dl) => events.completed.push(dl.name),
        failed: (name, size, err) => events.failed.push([name, size, err]),
        hinted: (h) => events.hinted.push(h),
      },
      { maxConcurrent: 2, maxBufferedBytes: 12, maxCompletedPerWindow: 2, windowMs: 1_000, now: () => now },
    );
    const send = (message: object) => instance.message(JSON.stringify({ ...message, nonce: NONCE }), NONCE);

    send({ type: "start", id: "a", name: "a.bin", size: 6 });
    send({ type: "start", id: "a", name: "a.bin", size: 6 });
    expect(events.started).toEqual([["a.bin", 6]]);

    send({ type: "start", id: "b", name: "b.bin", size: 6 });
    send({ type: "start", id: "c", name: "c.bin", size: 1 });
    expect(events.failed.at(-1)?.[2]).toContain("Too many simultaneous");

    send({ type: "chunk", id: "a", data: Buffer.from("1234567").toString("base64") });
    send({ type: "chunk", id: "b", data: Buffer.from("123456").toString("base64") });
    expect(events.failed.at(-1)?.[2]).toContain("Too much data");

    send({ type: "end", id: "a" });
    expect(events.completed).toEqual(["a.bin"]);
    send({ type: "start", id: "d", name: "d.bin", size: 1 });
    send({ type: "end", id: "d" });
    expect(events.completed).toEqual(["a.bin", "d.bin"]);

    send({ type: "start", id: "e", name: "e.bin", size: 1 });
    expect(events.failed.at(-1)?.[2]).toContain("Too many simultaneous or repeated");

    now += 1_500;
    send({ type: "start", id: "f", name: "f.bin", size: 1 });
    send({ type: "end", id: "f" });
    expect(events.completed).toEqual(["a.bin", "d.bin", "f.bin"]);
  });
});

describe("download helpers", () => {
  it("classifies attachment dispositions and binary MIME types", () => {
    expect(isAttachmentDisposition('attachment; filename="a.pdf"')).toBe(true);
    expect(isAttachmentDisposition(" Attachment ;filename=a.pdf")).toBe(true);
    expect(isAttachmentDisposition("attachment")).toBe(true);
    expect(isAttachmentDisposition('inline; filename="attachment.pdf"')).toBe(false);
    expect(isAttachmentDisposition('inline; filename="my attachment.pdf"')).toBe(false);
    expect(isAttachmentDisposition("")).toBe(false);
    expect(isDownloadableContentType("application/octet-stream")).toBe(true);
    expect(isDownloadableContentType("application/zip; charset=binary")).toBe(true);
    expect(isDownloadableContentType("application/x-7z-compressed")).toBe(true);
    expect(isDownloadableContentType("application/vnd.openxmlformats-officedocument.wordprocessingml.document")).toBe(
      true,
    );
    expect(isDownloadableContentType("application/msword")).toBe(true);
    expect(isDownloadableContentType("text/html; charset=utf-8")).toBe(false);
    expect(isDownloadableContentType("image/png")).toBe(false);
  });

  it("accepts only 2xx responses with a body as downloadable", () => {
    expect(isDownloadableResponseStatus(undefined)).toBe(true);
    expect(isDownloadableResponseStatus(200)).toBe(true);
    expect(isDownloadableResponseStatus(206)).toBe(true);
    expect(isDownloadableResponseStatus(204)).toBe(false);
    expect(isDownloadableResponseStatus(205)).toBe(false);
    expect(isDownloadableResponseStatus(302)).toBe(false);
    expect(isDownloadableResponseStatus(403)).toBe(false);
    expect(isDownloadableResponseStatus(404)).toBe(false);
    expect(isDownloadableResponseStatus(500)).toBe(false);
  });

  it("resolves names from headers and URLs and strips unsafe paths", () => {
    expect(filenameFromDisposition('attachment; filename="report.pdf"')).toBe("report.pdf");
    expect(filenameFromDisposition("attachment; filename*=UTF-8''hello%20world.txt")).toBe("hello world.txt");
    expect(downloadNameFromUrl("https://files.example/a/b/photo.png?x=1")).toBe("photo.png");
    expect(downloadNameFromUrl("blob:https://files.example/id")).toBe("");
    expect(sanitizeDownloadName("../evil.txt")).toBe("evil.txt");
    expect(sanitizeDownloadName("")).toBe("download");
  });
});
