import { afterEach, describe, expect, it } from "vitest";
import { IMAGE_WINDOW, messagesToStrip, withoutPictures } from "../src/pi/older-images.ts";
import { requestItemHashes } from "../src/pi/steps.ts";
import { sayAndSettle } from "./helpers/approvals.ts";
import { startBrowserServer } from "./helpers/browser.ts";
import type { TestServer } from "./helpers/server.ts";
import { chat } from "./helpers/sessions.ts";

const picture = (id: number | string, bytes = 1_000) => ({
  type: "image",
  mimeType: "image/png",
  data: `${id}:`.padEnd(bytes, "A"),
});
const user = (text: string, ...pictures: unknown[]) => ({
  role: "user",
  content: [{ type: "text", text }, ...pictures],
});
const shot = (id: number | string, bytes?: number) => ({
  role: "toolResult",
  toolName: "browser_open",
  content: [{ type: "text", text: `Page ${id}` }, picture(id, bytes)],
});
const reply = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const project = (messages: unknown[]) => withoutPictures(messages, messagesToStrip(messages)) as { content: unknown }[];
const pictures = (messages: unknown[]) =>
  (project(messages) as { content: { type: string; data?: string }[] }[]).flatMap((m) =>
    Array.isArray(m.content) ? m.content.flatMap((p) => (p.type === "image" ? [p.data!.split(":")[0]!] : [])) : [],
  );
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => String(from + i));

describe("older pictures", () => {
  it("all go out while there are few, and the request is the very same array", () => {
    const messages = [user("look"), ...Array.from({ length: 24 }, (_, i) => shot(i + 1))];
    expect(withoutPictures(messages, messagesToStrip(messages))).toBe(messages);
  });

  it("are left out in one step once there are too many, with a line that says so", () => {
    const messages = [user("look"), ...Array.from({ length: 25 }, (_, i) => shot(i + 1))];
    expect(pictures(messages)).toEqual(range(14, 25));
    expect(project(messages)[1]!.content).toEqual([
      { type: "text", text: "Page 1" },
      {
        type: "text",
        text: "[A picture was here. Older pictures are left out of long chats. If you need to look again, open the file or take a new screenshot.]",
      },
    ]);
    // The chat keeps its pictures: only the request changed.
    expect(messages[1]).toEqual(shot(1));
  });

  it("count by size too, and the newest always stays", () => {
    const big = 7 * 1024 * 1024;
    expect(pictures([user("look"), shot(1, big), shot(2, big), shot(3, big)])).toEqual(["3"]);
    expect(pictures([user("look"), shot(1, 20 * 1024 * 1024)])).toEqual(["1"]);
  });

  it("never include the ones on the user's latest message, however many tools add after it", () => {
    const photos = Array.from({ length: 10 }, (_, i) => picture(`photo${i}`));
    const messages: unknown[] = [user("compare these", ...photos)];
    for (let i = 1; i <= 40; i++) messages.push(reply("next"), shot(i));
    const kept = pictures(messages);
    expect(kept.slice(0, 10)).toEqual(photos.map((p) => p.data.split(":")[0]));
    expect(kept.length).toBeLessThanOrEqual(10 + IMAGE_WINDOW.max);
    // After the next message they can go too, but only once the tools' older pictures have.
    messages.push(user("thanks"));
    expect(pictures(messages).filter((id) => id.startsWith("photo"))).toHaveLength(10);
    for (let i = 41; i <= 70; i++) messages.push(shot(i));
    expect(pictures(messages).some((id) => id.startsWith("photo"))).toBe(false);
    expect(JSON.stringify(project(messages)[0])).toContain("10 pictures were here");
  });

  it("change the start of a request only once every dozen pictures, so the prompt cache holds in between", async () => {
    const messages: unknown[] = [user("look")];
    let before: string[] = [];
    let rewrites = 0;
    let calls = 0;
    for (let i = 1; i <= 120; i++) {
      messages.push(reply(`step ${i}`), shot(i));
      const now = (await requestItemHashes({ messages: project(messages) }))!;
      calls++;
      if (before.some((hash, at) => now[at] !== hash)) rewrites++;
      before = now;
      expect(pictures(messages).at(-1)).toBe(String(i));
    }
    expect({ calls, rewrites }).toEqual({ calls: 120, rewrites: 8 });
  });

  it("stay out once they are out, whatever comes after", () => {
    const messages: unknown[] = [];
    let gone = new Set<unknown>();
    for (let i = 1; i <= 200; i++) {
      messages.push(i % 17 === 0 ? user(`q${i}`, picture(`u${i}`)) : shot(i));
      const now = messagesToStrip(messages);
      for (const message of gone) expect(now.has(message)).toBe(true);
      gone = now;
    }
    expect(gone.size).toBeGreaterThan(150);
  });
});

describe("a chat with many screenshots", () => {
  let server: TestServer | undefined;
  afterEach(async () => {
    await server?.destroy();
    server = undefined;
  });

  it("sends the newest ones, says where older ones were, and keeps every one in the chat", async () => {
    const s = await startBrowserServer();
    server = s;
    s.fake.page("https://shop.example/", { title: "Shop", snapshot: "", elements: {} });
    const id = await chat(s);
    const shots = 30;
    await sayAndSettle(s, id, `[tool: browser_open {"url":"https://shop.example/"}]`);
    for (let i = 0; i < shots; i += 10) await sayAndSettle(s, id, "[tool: browser_screenshot {}] ".repeat(10));

    const { db } = s.host.plane.store;
    const last = db.get<{ id: string }>(
      "SELECT id FROM steps WHERE session_id = ? AND type = 'llm.call' ORDER BY started_at DESC, id DESC LIMIT 1",
      id,
    )!;
    const request = JSON.stringify((await s.client.get(`/api/steps/${last.id}`)).body.llm.request);
    const sent = request.split('"type":"image"').length - 1;
    expect(sent).toBeGreaterThanOrEqual(IMAGE_WINDOW.keep);
    expect(sent).toBeLessThanOrEqual(IMAGE_WINDOW.max);
    expect(request.split("[A picture was here.").length - 1).toBe(shots - sent);
    expect(
      db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM step_images WHERE step_id IN (SELECT id FROM steps WHERE session_id = ?)",
        id,
      )!.n,
    ).toBe(shots);
  });
});
