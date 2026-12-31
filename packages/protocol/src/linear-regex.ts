// Tests a surface check's text pattern in time that grows with the text, not with the ways the pattern could match it.
// JavaScript's own RegExp tries every way in turn, so a pattern such as ^([a-z]+\s?)*$ can hold the page (or the
// server) for minutes on forty characters. This follows all ways at once instead. It answers only yes or no.

interface CharNode {
  t: "char";
  test: (char: string) => boolean;
}
type Node =
  | CharNode
  | { t: "cat"; items: Node[] }
  | { t: "alt"; items: Node[] }
  | { t: "repeat"; node: Node; min: number; max: number }
  | { t: "assert"; kind: "start" | "end" | "word" | "notWord" }
  | { t: "ahead"; node: Node; negative: boolean };

type State =
  | { op: "char"; test: (char: string) => boolean; out: number }
  | { op: "split"; outs: number[] }
  | { op: "assert"; kind: "start" | "end" | "word" | "notWord"; out: number }
  | { op: "ahead"; start: number; negative: boolean; out: number }
  | { op: "match" };

interface Program {
  states: State[];
  start: number;
}

/** A pattern that repeats more than this many parts is refused. */
const MAX_STATES = 20_000;
/** Work allowed for one test; a text that needs more does not match. */
const MAX_STEPS = 20_000_000;
const MAX_CACHED = 200;

/** Thrown for syntax that cannot be followed this way (back-references, lookbehind, inline flags). */
class Unsupported extends Error {}

function charTest(source: string): (char: string) => boolean {
  const one = new RegExp(`^(?:${source})$`, "u");
  const seen = new Map<string, boolean>();
  return (char) => {
    let hit = seen.get(char);
    if (hit === undefined) {
      hit = one.test(char);
      if (seen.size < 4_096) seen.set(char, hit);
    }
    return hit;
  };
}

/** Parses a pattern that `new RegExp(pattern, "u")` already accepted. */
function parse(pattern: string): Node {
  let at = 0;

  const escapeEnd = (from: number): number => {
    const next = pattern[from + 1] ?? "";
    if (/[1-9]/.test(next) || next === "k") throw new Unsupported();
    if (next === "x") return from + 4;
    if (next === "c") return from + 3;
    if (next === "u" || next === "p" || next === "P") {
      if (pattern[from + 2] === "{") return pattern.indexOf("}", from) + 1;
      // A surrogate pair written as two escapes is one character.
      const pair = /^\\u[dD][89abAB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}/.exec(pattern.slice(from, from + 12));
      return from + (pair ? 12 : 6);
    }
    return from + 1 + ((pattern.codePointAt(from + 1) ?? 0) > 0xffff ? 2 : 1);
  };

  const char = (end: number): Node => {
    const source = pattern.slice(at, end);
    at = end;
    return { t: "char", test: charTest(source) };
  };

  const atom = (): Node => {
    const c = pattern[at] as string;
    if (c === "^") {
      at++;
      return { t: "assert", kind: "start" };
    }
    if (c === "$") {
      at++;
      return { t: "assert", kind: "end" };
    }
    if (c === "(") {
      let ahead: boolean | undefined;
      if (pattern.startsWith("(?:", at)) at += 3;
      else if (pattern.startsWith("(?=", at) || pattern.startsWith("(?!", at)) {
        ahead = pattern[at + 2] === "!";
        at += 3;
      } else if (pattern[at + 1] === "?") throw new Unsupported();
      else at += 1;
      const inner = alternatives();
      at++; // the closing bracket
      return ahead === undefined ? inner : { t: "ahead", node: inner, negative: ahead };
    }
    if (c === "[") {
      let end = at + 1;
      while (pattern[end] !== "]") end += pattern[end] === "\\" ? 2 : 1;
      return char(end + 1);
    }
    if (c === "\\") {
      const next = pattern[at + 1];
      if (next === "b" || next === "B") {
        at += 2;
        return { t: "assert", kind: next === "b" ? "word" : "notWord" };
      }
      return char(escapeEnd(at));
    }
    return char(at + ((pattern.codePointAt(at) ?? 0) > 0xffff ? 2 : 1));
  };

  const quantified = (): Node => {
    const node = atom();
    const quantifier = /^(?:[*+?]|\{(\d+)(?:(,)(\d*))?\})\??/.exec(pattern.slice(at, at + 40));
    if (!quantifier) return node;
    at += quantifier[0].length;
    const sign = quantifier[0][0];
    if (sign === "*") return { t: "repeat", node, min: 0, max: Number.POSITIVE_INFINITY };
    if (sign === "+") return { t: "repeat", node, min: 1, max: Number.POSITIVE_INFINITY };
    if (sign === "?") return { t: "repeat", node, min: 0, max: 1 };
    const min = Number(quantifier[1]);
    const max = quantifier[2] ? (quantifier[3] ? Number(quantifier[3]) : Number.POSITIVE_INFINITY) : min;
    return { t: "repeat", node, min, max };
  };

  const alternatives = (): Node => {
    const options: Node[] = [];
    let items: Node[] = [];
    while (at < pattern.length && pattern[at] !== ")") {
      if (pattern[at] === "|") {
        at++;
        options.push({ t: "cat", items });
        items = [];
      } else items.push(quantified());
    }
    options.push({ t: "cat", items });
    return options.length === 1 ? (options[0] as Node) : { t: "alt", items: options };
  };

  return alternatives();
}

function compile(pattern: string): Program {
  const states: State[] = [];
  const add = (state: State): number => {
    if (states.length >= MAX_STATES) throw new Unsupported();
    return states.push(state) - 1;
  };
  /** Adds the states of `node` and returns the first; when it is through, it goes on to `next`. */
  const build = (node: Node, next: number): number => {
    switch (node.t) {
      case "char":
        return add({ op: "char", test: node.test, out: next });
      case "assert":
        return add({ op: "assert", kind: node.kind, out: next });
      case "ahead":
        return add({
          op: "ahead",
          start: build(node.node, add({ op: "match" })),
          negative: node.negative,
          out: next,
        });
      case "cat":
        return node.items.reduceRight((after, item) => build(item, after), next);
      case "alt":
        return add({ op: "split", outs: node.items.map((item) => build(item, next)) });
      case "repeat": {
        let after = next;
        if (node.max === Number.POSITIVE_INFINITY) {
          const loop: State = { op: "split", outs: [next] };
          after = add(loop);
          loop.outs.push(build(node.node, after));
        } else
          for (let i = node.min; i < node.max; i++) after = add({ op: "split", outs: [next, build(node.node, after)] });
        for (let i = 0; i < node.min; i++) {
          const before = states.length;
          after = build(node.node, after);
          if (states.length === before) break; // nothing in it to repeat
        }
        return after;
      }
    }
  };
  const start = build(parse(pattern), add({ op: "match" }));
  return { states, start };
}

const cache = new Map<string, Program | null>();

/** The pattern ready to run, or null when it does not compile or cannot be followed this way. */
function program(pattern: string): Program | null {
  const hit = cache.get(pattern);
  if (hit !== undefined) return hit;
  let made: Program | null = null;
  try {
    new RegExp(pattern, "u");
    made = compile(pattern);
  } catch {
    made = null;
  }
  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value as string);
  cache.set(pattern, made);
  return made;
}

const isWord = (char: string | undefined) => char !== undefined && /^[A-Za-z0-9_]$/.test(char);

function run({ states, start }: Program, text: string): boolean {
  const chars = [...text];
  let steps = 0;
  const aheads = new Map<number, boolean>();

  const matches = (from: number, first: number, anywhere: boolean): boolean => {
    // `mark[s]` is the position at which state s was last added, so each state is looked at once per character.
    const mark = new Int32Array(states.length).fill(-1);
    steps += states.length;
    let current: number[] = [];
    let found = false;
    const reach = (state: number, pos: number, into: number[]) => {
      const stack = [state];
      while (stack.length > 0) {
        const id = stack.pop() as number;
        if (mark[id] === pos) continue;
        mark[id] = pos;
        steps++;
        const s = states[id] as State;
        if (s.op === "match") {
          found = true;
          return;
        }
        if (s.op === "char") into.push(id);
        else if (s.op === "split") for (const out of s.outs) stack.push(out);
        else if (s.op === "assert") {
          const boundary = isWord(chars[pos - 1]) !== isWord(chars[pos]);
          const holds =
            s.kind === "start"
              ? pos === 0
              : s.kind === "end"
                ? pos === chars.length
                : s.kind === "word"
                  ? boundary
                  : !boundary;
          if (holds) stack.push(s.out);
        } else {
          const key = id * (chars.length + 1) + pos;
          let seen = aheads.get(key);
          if (seen === undefined) {
            seen = matches(pos, s.start, false);
            aheads.set(key, seen);
          }
          if (seen !== s.negative) stack.push(s.out);
        }
      }
    };
    reach(first, from, current);
    for (let pos = from; pos < chars.length && !found; pos++) {
      if (steps > MAX_STEPS) return false;
      if (current.length === 0 && !anywhere) return false;
      const next: number[] = [];
      for (const id of current) {
        steps++;
        const s = states[id] as Extract<State, { op: "char" }>;
        if (s.test(chars[pos] as string)) reach(s.out, pos + 1, next);
        if (found) return true;
      }
      if (anywhere) reach(first, pos + 1, next);
      current = next;
    }
    return found;
  };

  return matches(0, start, true);
}

/** Whether a check may use this pattern: it compiles, and `testPattern` can follow it. */
export function patternSupported(pattern: string): boolean {
  return program(pattern) !== null;
}

/** Like `new RegExp(pattern, "u").test(text)`, without its slow cases. A pattern it cannot follow never matches. */
export function testPattern(pattern: string, text: string): boolean {
  const ready = program(pattern);
  return ready !== null && run(ready, text);
}
