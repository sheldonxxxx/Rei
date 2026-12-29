// Whether an action's values, as an app sent them, are the ones its data model gives.
import { canonicalJson } from "../policy/decision.ts";

/** Leaves out object members that are null. A list keeps its nulls, because they hold places. */
const withoutNulls = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v !== null && v !== undefined)
      .map(([k, v]) => [k, withoutNulls(v)]),
  );
};

/**
 * Compares two action contexts by value. Key order does not matter, and neither does whether an empty value is null or
 * left out: the apps differ in that (the Mac leaves out a field with no value).
 */
export const sameContext = (a: unknown, b: unknown): boolean =>
  canonicalJson(withoutNulls(a)) === canonicalJson(withoutNulls(b));
