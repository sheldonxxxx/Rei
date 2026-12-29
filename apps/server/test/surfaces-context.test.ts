import { describe, expect, it } from "vitest";
import { sameContext } from "../src/surfaces/context.ts";

describe("comparing an action's values", () => {
  it("takes null and a left out member as the same, at any depth", () => {
    expect(sameContext({ a: 1, b: null }, { a: 1 })).toBe(true);
    expect(sameContext({ a: { b: null, c: [{ d: null }] } }, { a: { c: [{}] } })).toBe(true);
    expect(sameContext({}, { a: null })).toBe(true);
  });

  it("does not depend on key order", () => {
    expect(sameContext({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 })).toBe(true);
  });

  it("tells every other value apart, and keeps the places in a list", () => {
    for (const other of [0, "", false, [], {}]) expect(sameContext({ a: null }, { a: other })).toBe(false);
    expect(sameContext({ a: [null, 1] }, { a: [1] })).toBe(false);
    expect(sameContext({ a: 1 }, { a: 1, b: 2 })).toBe(false);
  });
});
