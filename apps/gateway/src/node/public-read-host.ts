import { lookup } from "node:dns/promises";
import { publicAddress } from "../core/read-providers.ts";

export async function isPublicReadHost(host: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  let onAbort: () => void = () => {};
  try {
    const cancelled = new Promise<null>((resolve) => {
      onAbort = () => resolve(null);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const addresses = await Promise.race([lookup(host, { all: true }), cancelled]);
    return Boolean(addresses?.length && addresses.every(({ address }) => publicAddress(address)));
  } catch {
    return false;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
