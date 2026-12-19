import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { nodeHttpFetch } from "../src/node-http-fetch.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
});

async function listen(
  handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void | Promise<void>,
): Promise<string> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void Promise.resolve(handler(req, res, Buffer.concat(chunks))).catch((error: unknown) => {
        res.destroy(error instanceof Error ? error : undefined);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("nodeHttpFetch", () => {
  it("sends method, headers and body, and returns streamed response headers and bytes", async () => {
    const base = await listen(async (req, res, body) => {
      const answer = JSON.stringify({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        contentType: req.headers["content-type"],
        contentLength: req.headers["content-length"],
        body: JSON.parse(body.toString("utf8")),
      });
      res.writeHead(200, [
        ["content-type", "application/json"],
        ["set-cookie", "a=1; Path=/"],
        ["set-cookie", "b=2; Path=/"],
        ["x-fixture", "yes"],
      ]);
      res.write(answer.slice(0, 10));
      res.end(answer.slice(10));
    });
    const res = await nodeHttpFetch(`${base}/echo?x=1`, {
      method: "POST",
      headers: { authorization: "Bearer fixture", "content-type": "application/json" },
      body: JSON.stringify({ ok: true }),
    });
    expect(res.status).toBe(200);
    expect(res.statusText).toBe("OK");
    expect(res.url).toBe(`${base}/echo?x=1`);
    expect(res.redirected).toBe(false);
    expect(res.headers.get("x-fixture")).toBe("yes");
    expect(res.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    expect(await res.json()).toEqual({
      method: "POST",
      url: "/echo?x=1",
      authorization: "Bearer fixture",
      contentType: "application/json",
      contentLength: String(Buffer.byteLength('{"ok":true}')),
      body: { ok: true },
    });
  });

  it("returns null bodies for 204, 205, 304 and HEAD responses", async () => {
    const base = await listen((req, res) => {
      if (req.url === "/head") {
        res.writeHead(200, { "content-type": "text/plain", "content-length": "5" });
        res.end("hello");
        return;
      }
      const status = Number((req.url ?? "/").slice(1));
      res.writeHead(status);
      res.end();
    });
    for (const path of ["/204", "/205", "/304"]) {
      const res = await nodeHttpFetch(`${base}${path}`);
      expect(res.status).toBe(Number(path.slice(1)));
      expect(res.body).toBeNull();
      expect(await res.text()).toBe("");
    }
    const head = await nodeHttpFetch(`${base}/head`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(await head.text()).toBe("");
  });

  it("follows cross-origin redirects without exporting credentials, and keeps redirect modes", async () => {
    let destination = "";
    const target = await listen((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          authorization: req.headers.authorization ?? null,
          cookie: req.headers.cookie ?? null,
          proxy: req.headers["proxy-authorization"] ?? null,
        }),
      );
    });
    destination = target;
    const base = await listen((req, res) => {
      if (req.url === "/moved") {
        res.writeHead(302, { location: `${destination}/final` });
        res.end("redirecting");
        return;
      }
      if (req.url === "/temporary") {
        res.writeHead(307, { location: "/final" });
        res.end();
        return;
      }
      if (req.url === "/loop") {
        res.writeHead(301, { location: "/loop" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ path: req.url }));
    });
    const followed = await nodeHttpFetch(`${base}/moved`, {
      headers: { authorization: "Bearer secret", cookie: "session=1", "proxy-authorization": "Basic x" },
    });
    expect(followed.status).toBe(200);
    expect(followed.url).toBe(`${target}/final`);
    expect(followed.redirected).toBe(true);
    expect(await followed.json()).toEqual({ authorization: null, cookie: null, proxy: null });

    const sameOrigin = await nodeHttpFetch(`${base}/temporary`, {
      headers: { authorization: "Bearer secret" },
    });
    expect(await sameOrigin.json()).toEqual({ path: "/final" });

    const manual = await nodeHttpFetch(`${base}/moved`, { redirect: "manual" });
    expect(manual.status).toBe(302);
    expect(manual.url).toBe(`${base}/moved`);
    expect(manual.redirected).toBe(false);
    expect(manual.headers.get("location")).toBe(`${target}/final`);
    expect(manual.body).toBeNull();
    await expect(nodeHttpFetch(`${base}/moved`, { redirect: "error" })).rejects.toThrow("Redirect blocked");
    await expect(nodeHttpFetch(`${base}/loop`)).rejects.toThrow("Too many redirects");
  });

  it("rejects with the abort reason before headers, and errors a streamed body after an abort", async () => {
    const base = await listen((req, res) => {
      if (req.url === "/stream") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("first");
        return;
      }
      // /slow-headers deliberately never answers.
    });
    await expect(nodeHttpFetch(`${base}/slow-headers`, { signal: AbortSignal.timeout(20) })).rejects.toMatchObject({
      name: "TimeoutError",
    });
    await expect(
      nodeHttpFetch(`${base}/slow-headers`, { signal: AbortSignal.abort(new Error("already aborted")) }),
    ).rejects.toThrow("already aborted");

    const controller = new AbortController();
    const res = await nodeHttpFetch(`${base}/stream`, { signal: controller.signal });
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("first");
    controller.abort(new Error("cancelled"));
    await expect(reader.read()).rejects.toThrow("cancelled");
  });

  it("cancels a response body and rejects unsupported URL schemes and connection failures", async () => {
    const base = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("partial");
    });
    const res = await nodeHttpFetch(`${base}/never-ends`);
    await res.body!.cancel();
    await expect(nodeHttpFetch("ftp://example.test/file")).rejects.toThrow(/supports only http and https/);

    const closed = await listen((_req, res) => {
      res.end();
    });
    await new Promise<void>((resolve) => {
      const server = servers.pop()!;
      server.close(() => resolve());
    });
    await expect(nodeHttpFetch(`${closed}/closed`)).rejects.toThrow();
  });
});
