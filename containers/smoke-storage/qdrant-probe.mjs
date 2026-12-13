// Run by run.sh inside a throwaway container, with no dependencies. Prints "<check> <observed>" lines: an HTTP status
// or "blocked" (no answer). Never prints the token or a response body.
//   SMOKE_MODE=access   as the caller, with SMOKE_TOKEN: its own collections SMOKE_LEXICAL and SMOKE_DENSE (dims 4),
//                       Rei's SMOKE_REI_COLLECTION, dodai_grants, making a collection, cluster-wide endpoints
//   SMOKE_MODE=refused  one read of SMOKE_LEXICAL with SMOKE_TOKEN (after rotate or revoke): the status
// SMOKE_QDRANT_URL defaults to http://rei-qdrant:6333.
const mode = process.env.SMOKE_MODE ?? "";
const base = process.env.SMOKE_QDRANT_URL ?? "http://rei-qdrant:6333";
const token = process.env.SMOKE_TOKEN ?? "";
const lexical = process.env.SMOKE_LEXICAL ?? "";
const dense = process.env.SMOKE_DENSE ?? "";
const reiCollection = process.env.SMOKE_REI_COLLECTION ?? "rei_history_lexical_v1";

async function call(method, path, body, auth = true) {
  try {
    const res = await fetch(base + path, {
      method,
      headers: {
        "content-type": "application/json",
        ...(auth ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {}
    return { status: res.status, json };
  } catch {
    return { status: "blocked", json: null };
  }
}
const say = (check, value) => console.log(`${check} ${value}`);

if (mode === "access") {
  const id = "6a1f0c2e-0000-5000-8000-000000000001";
  say("info-own", (await call("GET", `/collections/${lexical}`)).status);
  say(
    "index-own",
    (
      await call("PUT", `/collections/${lexical}/index?wait=true`, {
        field_name: "tokens",
        field_schema: { type: "text", tokenizer: "word", lowercase: true, scoring: true },
      })
    ).status,
  );
  say(
    "upsert-own",
    (
      await call("PUT", `/collections/${lexical}/points?wait=true`, {
        points: [{ id, vector: {}, payload: { tokens: "smoke check passage" } }],
      })
    ).status,
  );
  const bm25 = await call("POST", `/collections/${lexical}/points/query`, {
    query: { text: "passage" },
    using: "tokens",
    limit: 3,
  });
  say("bm25-own", `${bm25.status}:${bm25.json?.result?.points?.[0]?.id === id ? "hit" : "miss"}`);
  say(
    "upsert-dense",
    (
      await call("PUT", `/collections/${dense}/points?wait=true`, {
        points: [{ id, vector: [1, 0, 0, 0], payload: {} }],
      })
    ).status,
  );
  const near = await call("POST", `/collections/${dense}/points/query`, { query: [1, 0, 0, 0], limit: 1 });
  say("dense-own", `${near.status}:${near.json?.result?.points?.[0]?.id === id ? "hit" : "miss"}`);
  const list = await call("GET", "/collections");
  const names = (list.json?.result?.collections ?? []).map((c) => c.name).sort();
  say("list", `${list.status}:${names.join(",")}`);
  say("info-rei", (await call("GET", `/collections/${reiCollection}`)).status);
  say("scroll-rei", (await call("POST", `/collections/${reiCollection}/points/scroll`, { limit: 1 })).status);
  say("upsert-rei", (await call("PUT", `/collections/${reiCollection}/points`, { points: [] })).status);
  say("grants", (await call("POST", "/collections/dodai_grants/points/scroll", { limit: 1 })).status);
  say("create", (await call("PUT", `/collections/${lexical}_extra`, { vectors: {} })).status);
  say("drop-own", (await call("DELETE", `/collections/${lexical}`)).status);
  // Qdrant 1.20 answers telemetry to a collection token, filtered to its own collections; metrics it refuses.
  const telemetry = await call("GET", "/telemetry?details_level=3");
  const seen = (telemetry.json?.result?.collections?.collections ?? []).map((c) => c.id).sort();
  say("telemetry", telemetry.status === 200 ? `200:${seen.join(",")}` : telemetry.status);
  say("metrics", (await call("GET", "/metrics")).status);
  say("snapshot-all", (await call("POST", "/snapshots")).status);
  say("no-token", (await call("GET", "/collections", undefined, false)).status);
  say("delete-own", (await call("POST", `/collections/${lexical}/points/delete?wait=true`, { points: [id] })).status);
} else if (mode === "refused") {
  say("refused", (await call("GET", `/collections/${lexical}`)).status);
} else {
  console.log(`unknown mode ${mode}`);
  process.exit(2);
}
