import type { IndexStatus, NotifyPayload } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { NOTIFY_AFTER_MS, readEmbeddingFailure, STALE_MS } from "../src/memory/embedder-health.ts";
import { until } from "./helpers/client.ts";
import { FakeEmbedder, withEmbedder } from "./helpers/fake-embedder.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat, detail, say, settled } from "./helpers/sessions.ts";

let server: (TestServer & { totpSecret: string }) | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});
const memory = () => server!.host.plane.memory;
const index = async (): Promise<IndexStatus> => (await server!.client.get("/api/memory/index")).body.index;
const notices = () =>
  memory()
    .store.db.all<{ payload: string }>("SELECT payload FROM outbox WHERE kind = 'notify'")
    .map((r) => JSON.parse(r.payload) as NotifyPayload)
    .filter((p) => p.event === "system_problem");
const recovered = () => until(async () => !(await index()).failing);
const talk = async (id: string, text: string) => {
  const before = (await detail(server!, id)).runs.length;
  await say(server!, id, text);
  await settled(server!, id, before + 1);
};

describe("embedding health", () => {
  it("says since when and why the provider fails, and clears once embedding works again", async () => {
    const fake = new FakeEmbedder();
    fake.status = 503;
    server = await startSignedIn(withEmbedder(fake));
    await talk(await chat(server), "Something to index about harbours");
    await memory().history.settle();

    const down = (await index()).failing!;
    expect(down.failures).toBeGreaterThan(0);
    expect(down.since).toBeGreaterThan(0);
    expect(down.error).toBe("The embedding provider answered with an error (503).");
    expect(readEmbeddingFailure(memory().store.db)).toMatchObject({ error: down.error, since: down.since });

    fake.status = undefined;
    memory().history.retry();
    await recovered();
    expect(readEmbeddingFailure(memory().store.db)).toBeNull();
  });

  it("clears after a recovery with nothing left to index", async () => {
    const fake = new FakeEmbedder();
    fake.down = true;
    server = await startSignedIn(withEmbedder(fake));
    memory().history.catchUp();
    await memory().history.settle();
    expect((await index()).failing?.error).toBe("The embedder cannot be reached.");
    fake.down = false;
    memory().history.retry();
    await recovered();
    await until(async () => (await index()).state === "ready");
  });

  it("does not let an answered query hide failing indexing until nothing retries it", async () => {
    const fake = new FakeEmbedder();
    server = await startSignedIn(withEmbedder(fake));
    await memory().history.settle();
    const model = memory().history.semanticModel()!;
    fake.status = 503;
    await expect(model.embedDocuments(["a page"])).rejects.toThrow();
    fake.status = undefined;
    await model.embedQuery("a question");
    expect((await index()).failing).toBeDefined();
    server.clock.advance(STALE_MS);
    await model.embedQuery("a question");
    expect((await index()).failing).toBeUndefined();
  });

  it("does not count a text the provider refuses as the provider failing", async () => {
    const fake = new FakeEmbedder();
    fake.refuse = ["REFUSEME"];
    server = await startSignedIn(withEmbedder(fake));
    await memory().history.settle();
    await expect(memory().history.semanticModel()!.embedDocuments(["REFUSEME"])).rejects.toThrow();
    expect((await index()).failing).toBeUndefined();
  });

  it("notifies once when the failure has lasted", async () => {
    const fake = new FakeEmbedder();
    server = await startSignedIn(withEmbedder(fake));
    await memory().history.settle();
    const model = memory().history.semanticModel()!;
    fake.status = 503;
    await expect(model.embedDocuments(["a page"])).rejects.toThrow();
    expect(notices()).toEqual([]);
    server.clock.advance(NOTIFY_AFTER_MS);
    await expect(model.embedDocuments(["a page"])).rejects.toThrow();
    await expect(model.embedDocuments(["a page"])).rejects.toThrow();
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toMatchObject({
      title: "Meaning search is off",
      body: "The embedding provider answered with an error (503). Keyword search still works.",
    });
  });
});
