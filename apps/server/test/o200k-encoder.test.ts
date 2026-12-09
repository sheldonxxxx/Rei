import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { o200kEncoder } from "../src/tokens/o200k.ts";

// Building a Tiktoken instance fills a map over the o200k vocabulary's ~200k tokens, about 50 MB of heap. Three modules
// used to keep their own copy, which is roughly 150 MB of the control plane's live heap. One shared encoder keeps that
// cost to a single instance, and this guard keeps a new call site from paying it again.
const SRC = fileURLToPath(new URL("../src", import.meta.url));
const NEEDLE = "new Tiktoken(";
const OWNER = "tokens/o200k.ts";

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });

describe("o200k encoder", () => {
  it("is one instance for the whole process", () => {
    expect(o200kEncoder()).toBe(o200kEncoder());
  });

  it("is constructed in exactly one module", () => {
    const builders = files(SRC)
      .filter((file) => readFileSync(file, "utf8").includes(NEEDLE))
      .map((file) => relative(SRC, file));
    expect(builders).toEqual([OWNER]);
  });
});
