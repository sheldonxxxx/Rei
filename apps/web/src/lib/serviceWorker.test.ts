import { expect, it, vi } from "vitest";
import source from "../../public/sw.js?raw";

/** One release's worker over a shared cache storage, oldest cache first as in the browser. */
function release(build: string, storage: Map<string, Map<string, string>>, online = true) {
  const listeners = new Map<string, (event: unknown) => void>();
  const open = (name: string) => {
    if (!storage.has(name)) storage.set(name, new Map());
    const store = storage.get(name)!;
    const key = (request: unknown) =>
      typeof request === "string" ? request : new URL((request as { url: string }).url).pathname;
    return {
      addAll: async (paths: string[]) => paths.forEach((p) => void store.set(p, `${p} of ${build}`)),
      put: async (request: unknown, body: string) => void store.set(key(request), body),
      match: async (request: unknown) => store.get(key(request)),
    };
  };
  const caches = {
    open: async (name: string) => open(name),
    keys: async () => [...storage.keys()],
    delete: async (name: string) => storage.delete(name),
    match: async (request: unknown) => {
      for (const name of storage.keys()) {
        const hit = await open(name).match(request);
        if (hit) return hit;
      }
    },
  };
  const self = {
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
    location: { origin: "https://ai.example.com" },
    skipWaiting: vi.fn(),
    clients: { claim: vi.fn() },
  };
  const fetch = async (request: { url: string }) => {
    if (!online) throw new TypeError("offline");
    const body = `${new URL(request.url).pathname} of ${build}`;
    return { ok: true, clone: () => body, toString: () => body };
  };
  new Function("self", "caches", "fetch", "importScripts", source.replace("__REI_BUILD__", build))(
    self,
    caches,
    fetch,
    () => {},
  );
  const fire = async (type: string, event: Record<string, unknown> = {}) => {
    const waits: Promise<unknown>[] = [];
    listeners.get(type)!({ ...event, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  };
  return {
    install: async () => {
      await fire("install");
      await fire("activate");
    },
    get: async (path: string, mode = "cors") => {
      let answer: Promise<unknown> = Promise.resolve();
      listeners.get("fetch")!({
        request: { url: `https://ai.example.com${path}`, method: "GET", mode, headers: new Headers() },
        respondWith: (p: Promise<unknown>) => {
          answer = p;
        },
      });
      const body = String(await answer);
      await new Promise((resolve) => setTimeout(resolve, 0));
      return body;
    },
  };
}

it("keeps the files of this release and the one before it, and drops older ones", async () => {
  const storage = new Map([["rei-shell-v0.0.1-engawa", new Map([["/assets/old.js", "old"]])]]);
  const one = release("one", storage);
  await one.install();
  await one.get("/assets/a.js");
  const two = release("two", storage);
  await two.install();
  await two.get("/assets/b.js");
  expect([...storage.keys()]).toEqual(["rei-shell-one", "rei-shell-two"]);
  // A tab still open on the release before finds its files.
  expect(await two.get("/assets/a.js")).toBe("/assets/a.js of one");
  await release("three", storage).install();
  expect([...storage.keys()]).toEqual(["rei-shell-two", "rei-shell-three"]);
});

it("opens this release's page offline, not the older one that is still kept", async () => {
  const storage = new Map<string, Map<string, string>>();
  await release("one", storage).install();
  await release("two", storage).install();
  expect(await release("two", storage, false).get("/s/ses_1", "navigate")).toBe("/ of two");
});
