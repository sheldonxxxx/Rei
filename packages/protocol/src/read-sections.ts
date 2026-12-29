// The sections of a page's Markdown: one per ATX heading (headings inside fenced code do not count), plus "top" for the
// text before the first heading. Ids are slugs of the heading text, numbered when repeated, so the same page gives the same
// ids on every fetch and a section keeps its id when other sections change. Pure and portable.

import type { ReadSection } from "./read.ts";

export const TOP_SECTION = "top";
const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})/;

/** Linear-time ATX heading parser (avoids overlapping whitespace backtracking on CRLF lines). */
function parseHeading(rawLine: string): { level: number; heading: string } | null {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  const m = /^(#{1,6})[ \t]+/.exec(line);
  if (!m) return null;
  const start = m[0].length;
  let end = line.length;
  while (end > start && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
  let afterHashes = end;
  while (afterHashes > start && line[afterHashes - 1] === "#") afterHashes--;
  if (afterHashes < end) {
    end = afterHashes;
    while (end > start && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
  }
  if (end <= start) return null;
  const heading = line.slice(start, end);
  return heading.includes("\r") ? null : { level: m[1]!.length, heading };
}

/** A heading as an id: lower case, Markdown links and emphasis reduced to their text, letters (any script), digits and hyphens. */
export function slug(heading: string): string {
  return heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
}

export function sectionsOf(text: string): ReadSection[] {
  const heads: { level: number; heading: string; start: number }[] = [];
  let fence: string | undefined;
  for (let at = 0; at < text.length; ) {
    const nl = text.indexOf("\n", at);
    const end = nl < 0 ? text.length : nl;
    const line = text.slice(at, end);
    const open = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      if (open && open[0] === fence[0] && open.length >= fence.length && line.trim() === open) fence = undefined;
    } else if (open) {
      fence = open;
    } else {
      const m = parseHeading(line);
      if (m) heads.push({ level: m.level, heading: m.heading, start: at });
    }
    at = end + 1;
  }

  const sections: ReadSection[] = [];
  const firstStart = heads[0]?.start ?? text.length;
  if (text.slice(0, firstStart).trim() !== "")
    sections.push({ id: TOP_SECTION, level: 0, heading: "", path: [], start: 0, end: firstStart });

  const ids = new Set<string>([TOP_SECTION]);
  const nextNum = new Map<string, number>();
  const stack: { level: number; heading: string }[] = [];
  heads.forEach((h, i) => {
    while (stack.length > 0 && stack[stack.length - 1]!.level >= h.level) stack.pop();
    stack.push(h);
    const base = slug(h.heading) || "section";
    let id = base;
    if (ids.has(id)) {
      let n = nextNum.get(base) ?? 2;
      while (ids.has(`${base}-${n}`)) n++;
      id = `${base}-${n}`;
      nextNum.set(base, n + 1);
    }
    ids.add(id);
    sections.push({
      id,
      level: h.level,
      heading: h.heading,
      path: stack.map((s) => s.heading),
      start: h.start,
      end: heads[i + 1]?.start ?? text.length,
    });
  });
  return sections;
}
