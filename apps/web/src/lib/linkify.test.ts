import { describe, expect, it } from "vitest";
import { linkify } from "./linkify.ts";

describe("linkify", () => {
  it("finds http(s) links and trims trailing punctuation", () => {
    expect(linkify("see https://example.com/a?b=1, then (http://x.org).")).toEqual([
      { type: "text", text: "see " },
      { type: "link", text: "https://example.com/a?b=1", href: "https://example.com/a?b=1" },
      { type: "text", text: ", then (" },
      { type: "link", text: "http://x.org", href: "http://x.org" },
      { type: "text", text: ")." },
    ]);
  });
  it("keeps a balanced paren inside the URL", () => {
    const [seg] = linkify("https://en.wikipedia.org/wiki/Foo_(bar)");
    expect(seg).toMatchObject({ type: "link", href: "https://en.wikipedia.org/wiki/Foo_(bar)" });
  });
  it("ignores other schemes and returns plain text unchanged", () => {
    expect(linkify("javascript:alert(1) and <b>hi</b>")).toEqual([
      { type: "text", text: "javascript:alert(1) and <b>hi</b>" },
    ]);
  });
  it("keeps the closing paren of an address when the sentence goes on after it", () => {
    const link = "https://en.wikipedia.org/wiki/Foo_(bar)";
    for (const [text, rest] of [
      [`${link}.`, "."],
      [`${link}, too`, ", too"],
      [`(${link})`, ")"],
      [`(${link}).`, ")."],
    ] as const) {
      const parts = linkify(text);
      expect(parts.find((s) => s.type === "link")).toMatchObject({ href: link });
      expect(parts.at(-1)).toEqual({ type: "text", text: rest });
    }
  });
  it("trims a long run of closing brackets without slowing down", () => {
    const started = performance.now();
    expect(linkify(`https://example.com/a${")".repeat(200_000)}`)[0]).toMatchObject({ href: "https://example.com/a" });
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  const links = (text: string) => linkify(text).flatMap((s) => (s.type === "link" ? [s.href] : []));
  it("ends an address at Chinese and Japanese punctuation", () => {
    expect(linkify("請看https://example.com/page，謝謝。")).toEqual([
      { type: "text", text: "請看" },
      { type: "link", text: "https://example.com/page", href: "https://example.com/page" },
      { type: "text", text: "，謝謝。" },
    ]);
    expect(links("見https://a.com/x。另見（https://b.com/y）和「https://c.com/z」。")).toEqual([
      "https://a.com/x",
      "https://b.com/y",
      "https://c.com/z",
    ]);
    for (const end of "，。、；：！？（）「」『』【】《》〈〉〔〕…—“”")
      expect(links(`https://example.com/a${end}后面`)).toEqual(["https://example.com/a"]);
    expect(links("詳細は https://example.com/a?b=1&c=2、または電話で。")).toEqual(["https://example.com/a?b=1&c=2"]);
  });
  it("ends an address where Chinese, Japanese or Korean text follows it directly", () => {
    expect(links("https://example.com/page謝謝")).toEqual(["https://example.com/page"]);
    expect(links("https://example.com/pageをご覧ください")).toEqual(["https://example.com/page"]);
    expect(links("https://example.com/page에서 확인하세요")).toEqual(["https://example.com/page"]);
    expect(links("https://example.com看看https://b.com吧")).toEqual(["https://example.com", "https://b.com"]);
  });
  it("keeps Chinese, Japanese and Korean words that are part of the address", () => {
    for (const url of [
      "https://zh.wikipedia.org/wiki/台灣",
      "https://zh.wikipedia.org/wiki/台灣_(島)",
      "https://ja.wikipedia.org/wiki/コーヒー",
      "https://example.com/search?q=東京&lang=ja#結果",
      "https://政府.中国/公告",
      "https://zh.wikipedia.org/wiki/%E5%8F%B0%E7%81%A3",
    ])
      expect(links(`看 ${url}，謝謝`)).toEqual([url]);
  });
});
