// Request bodies are read with a byte limit that holds even when the client sends no Content-Length (chunked), so a
// caller cannot make the gateway buffer an unbounded body.
import { describe, expect, it } from "vitest";
import { HttpError, readBodyLimited, readJsonObject, readTextLimited } from "../src/core/http.ts";

/** A POST whose body arrives in chunks with no Content-Length, as a chunked upload does. */
function chunked(chunks: string[], onCancel?: () => void): Request {
  const encoder = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(encoder.encode(chunks[i++]));
      else controller.close();
    },
    cancel() {
      onCancel?.();
    },
  });
  return new Request("http://gateway/x", { method: "POST", body, duplex: "half" } as RequestInit);
}

describe("bounded body reads", () => {
  it("stops reading a chunked body once it passes the limit", async () => {
    let cancelled = false;
    const req = chunked(["a".repeat(600), "b".repeat(600), "c".repeat(600)], () => {
      cancelled = true;
    });
    expect(req.headers.get("content-length")).toBeNull();
    expect(await readBodyLimited(req, 1000)).toBeNull();
    expect(cancelled).toBe(true);
  });

  it("refuses a declared length over the limit without reading", async () => {
    const req = new Request("http://gateway/x", { method: "POST", body: "x".repeat(2000) });
    expect(await readBodyLimited(req, 1000)).toBeNull();
  });

  it("returns a chunked body that fits, byte for byte", async () => {
    const bytes = await readBodyLimited(chunked(["héllo ", "wörld"]), 1000);
    expect(new TextDecoder().decode(bytes ?? new Uint8Array())).toBe("héllo wörld");
    expect(await readBodyLimited(new Request("http://gateway/x", { method: "POST" }), 10)).toEqual(new Uint8Array(0));
  });

  it("counts bytes, not characters", async () => {
    // Four characters, ten bytes.
    await expect(readTextLimited(chunked(["日本語!"]), 8)).rejects.toMatchObject({ status: 400 });
    expect(await readTextLimited(chunked(["日本語!"]), 10)).toBe("日本語!");
  });

  it("refuses an oversized JSON object as a bad request", async () => {
    const req = chunked(['{"input":"', "x".repeat(70 * 1024), '"}']);
    const refused = await readJsonObject(req).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(HttpError);
    expect((refused as HttpError).message).toBe("The request body is too large.");
    expect(await readJsonObject(chunked(['{"a":', "1}"]))).toEqual({ a: 1 });
  });
});
