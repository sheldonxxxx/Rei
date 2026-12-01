// TinyFish TinySearch: GET / with the key in X-API-Key. A page holds at most ten results, which is the most a search asks
// for. Freshness is a minutes window; 402 means the daily allowance is spent and the wallet is empty, which is as final
// for now as a rate limit.

import type { Freshness, SearchProvider } from "./common.ts";
import { asRecord, ProviderError, parseJson, readLimited, throwForStatus, toResults } from "./common.ts";

const RECENCY_MINUTES: Record<Freshness, number> = { day: 1_440, week: 10_080, month: 43_200, year: 525_600 };

export const tinyfish: SearchProvider = {
  id: "tinyfish",
  needsKey: true,
  defaultBaseUrl: "https://api.search.tinyfish.ai",
  async search(q, ctx) {
    const url = new URL("/", ctx.baseUrl);
    url.searchParams.set("query", q.query);
    if (q.freshness) url.searchParams.set("recency_minutes", String(RECENCY_MINUTES[q.freshness]));
    const res = await ctx.fetch(url, {
      headers: { accept: "application/json", "x-api-key": ctx.key ?? "" },
      signal: ctx.signal,
      redirect: "manual",
    });
    // 402 is an exhausted allowance with no wallet balance: the provider is out of quota, so remember the cooldown. An
    // hour is the longest the other providers use, and retrying sooner cannot help until the daily reset or a top-up.
    if (res.status === 402)
      throw new ProviderError("rate_limited", "insufficient_credits", "TinyFish is out of search credits.", 3_600);
    throwForStatus(res, "TinyFish");
    const rows = asRecord(parseJson(await readLimited(res), "TinyFish"))?.results;
    if (!Array.isArray(rows)) return [];
    return toResults(
      rows.map((r) => {
        const row = asRecord(r) ?? {};
        return { title: row.title, url: row.url, snippet: row.snippet, published: row.date };
      }),
      q.count,
    );
  },
};
