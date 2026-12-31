export type Segment = { type: "text"; text: string } | { type: "link"; text: string; href: string };

// Chinese, Japanese and Korean writing puts no space around an address, so its punctuation and words can follow one
// directly: 請看https://example.com/page，謝謝。 Full-width punctuation always ends the address. Letters of these scripts
// belong to it only where a part of the address starts with them (/wiki/台灣, ?q=東京, https://政府.中国), never straight
// after ASCII text (/page謝謝).
const CJK = String.raw`\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\u30fb\u30fc`;
const STOP = String.raw`\s<>"'${"`"}“”…—\u3001-\u3004\u3008-\u3020\u3030\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65`;
const URL_RE = new RegExp(
  String.raw`https?:\/\/(?:[${CJK}]+(?:\.[${CJK}]+)*)?(?:[\/?#&=_+(\-][${CJK}]+|[^${STOP}${CJK}])*`,
  "giu",
);
const TRAILING = /[.,;:!?)\]}»’]/;

/** Drops the punctuation that ends the sentence, not the address; a `)` that closes one inside it stays (Wikipedia links). */
function trimEnd(url: string): string {
  let open = 0;
  for (const c of url) open += c === "(" ? 1 : c === ")" ? -1 : 0;
  let end = url.length;
  while (end > 0 && TRAILING.test(url[end - 1]!)) {
    if (url[end - 1] === ")") {
      if (open >= 0) break;
      open++;
    }
    end--;
  }
  return url.slice(0, end);
}

/** Splits plain text into text and http(s) link segments. The result is rendered as React text nodes, never as HTML. */
export function linkify(input: string): Segment[] {
  const out: Segment[] = [];
  let last = 0;
  for (const m of input.matchAll(URL_RE)) {
    const url = trimEnd(m[0]);
    const start = m.index ?? 0;
    if (url.length <= "https://".length) continue;
    if (start > last) out.push({ type: "text", text: input.slice(last, start) });
    out.push({ type: "link", text: url, href: url });
    last = start + url.length;
  }
  if (last < input.length) out.push({ type: "text", text: input.slice(last) });
  return out;
}
