import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SPACE_CANVAS_LIMITS } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { initializeDatabase } from "../src/db/schema.ts";
import { openSqliteDb } from "../src/node/sqlite-db.ts";
import { detectCanvasCdnHosts, validateCanvasHtml } from "../src/spaces/canvas.ts";
import { sayAndSettle, tool } from "./helpers/approvals.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat } from "./helpers/sessions.ts";

let server: (TestServer & { totpSecret: string }) | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

describe("Tier 2 Canvas Spaces: validation, migration, tools, actions & /demo canvas", () => {
  it("validates Canvas HTML size and detects curated vs non-curated hosts", () => {
    expect(validateCanvasHtml("<div>Hello</div>")).toEqual({ ok: true, html: "<div>Hello</div>", cdnHosts: [] });
    const emptyRes = validateCanvasHtml("");
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) expect(emptyRes.errors).toHaveLength(1);
    const bigRes = validateCanvasHtml("x".repeat(SPACE_CANVAS_LIMITS.htmlBytes + 1));
    expect(bigRes.ok).toBe(false);
    if (!bigRes.ok) expect(bigRes.errors).toHaveLength(1);

    const detected = detectCanvasCdnHosts(
      '<script src="https://cdn.jsdelivr.net/npm/chart.js"></script><link rel="stylesheet" href="https://unpkg.com/mvp.css">',
    );
    expect(detected).toEqual(["https://cdn.jsdelivr.net", "https://unpkg.com"]);
    expect(detectCanvasCdnHosts('<img src="https://evil.invalid/x.png">')).toEqual([]);
  });

  it("migrates legacy Phase 1 spaces schema in place without cascading deletes on revisions or feeds", () => {
    const dir = mkdtempSync(join(tmpdir(), "rei-spc-mig-"));
    try {
      const db = openSqliteDb(join(dir, "test.db"));
      initializeDatabase(db);
      db.exec("PRAGMA foreign_keys = OFF");
      db.exec(`
        DROP TABLE IF EXISTS space_feeds;
        DROP TABLE IF EXISTS space_requests;
        DROP TABLE IF EXISTS space_revisions;
        DROP TABLE IF EXISTS space_fts;
        DROP TABLE IF EXISTS spaces;
        CREATE TABLE spaces (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          tags_json TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
          pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
          pin_schedule_json TEXT,
          view_kind TEXT NOT NULL DEFAULT 'a2ui' CHECK (view_kind IN ('a2ui')),
          catalog_id TEXT NOT NULL,
          protocol_version TEXT NOT NULL,
          components_json TEXT NOT NULL,
          data_model_json TEXT NOT NULL DEFAULT '{}',
          fallback_text TEXT NOT NULL DEFAULT '',
          revision INTEGER NOT NULL DEFAULT 1,
          last_viewed_revision INTEGER NOT NULL DEFAULT 1,
          paired_agent_id TEXT,
          paired_session_id TEXT,
          taint_json TEXT NOT NULL DEFAULT '[]',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          trashed_at INTEGER
        );
        CREATE TABLE space_revisions (
          space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
          revision INTEGER NOT NULL,
          actor_kind TEXT NOT NULL,
          actor_id TEXT,
          session_id TEXT,
          run_id TEXT,
          tool_call_id TEXT,
          had_outside_content INTEGER NOT NULL DEFAULT 0,
          summary TEXT NOT NULL DEFAULT '',
          changed_paths_json TEXT NOT NULL DEFAULT '[]',
          components_json TEXT,
          data_model_json TEXT,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (space_id, revision)
        ) WITHOUT ROWID;
        CREATE TABLE space_feeds (
          id TEXT PRIMARY KEY,
          space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
          target_path TEXT NOT NULL,
          source_kind TEXT NOT NULL,
          config_json TEXT NOT NULL,
          interval_sec INTEGER,
          status TEXT NOT NULL DEFAULT 'idle',
          last_synced_at INTEGER,
          last_hash TEXT,
          last_error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO spaces (id, title, catalog_id, protocol_version, components_json, data_model_json, fallback_text, created_at, updated_at)
        VALUES ('spc_legacy', 'Legacy', 'rei/catalog/1', '1.0', '[]', '{}', 'Legacy', 10, 10);
        INSERT INTO space_revisions (space_id, revision, actor_kind, summary, components_json, data_model_json, created_at)
        VALUES ('spc_legacy', 1, 'user', 'Init', '[]', '{}', 10);
        INSERT INTO space_feeds (id, space_id, target_path, source_kind, config_json, created_at, updated_at)
        VALUES ('sfd_1', 'spc_legacy', '/x', 'connector_tool', '{}', 10, 10);
        PRAGMA foreign_keys = ON;
      `);
      // Run full initializeDatabase which executes ensureSpacesCanvasSchemaBeforeTx cleanly.
      initializeDatabase(db);

      const spaceRow = db.get<{ view_kind: string; canvas_allow_cdn: number }>(
        "SELECT view_kind, canvas_allow_cdn FROM spaces WHERE id = 'spc_legacy'",
      );
      expect(spaceRow).toEqual({ view_kind: "a2ui", canvas_allow_cdn: 0 });
      expect(
        db.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM space_revisions WHERE space_id = 'spc_legacy'")?.cnt,
      ).toBe(1);
      expect(
        db.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM space_feeds WHERE space_id = 'spc_legacy'")?.cnt,
      ).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports Canvas creation via /demo canvas, CDN opt-in default false, space_read includeCanvas, Canvas action dispatch & revision restore", async () => {
    server = await startSignedIn();
    const { spaces } = server.host.plane;
    const sessionId = await chat(server);

    // /demo canvas creates interactive Trip Budget Calculator
    await sayAndSettle(server, sessionId, "/demo canvas");
    const listRes = await server.client.get("/api/spaces");
    expect(listRes.body).toEqual(expect.objectContaining({ spaces: expect.any(Array) }));
    expect(listRes.status).toBe(200);
    expect(listRes.body.spaces).toHaveLength(1);
    const spaceId = listRes.body.spaces[0].id as string;
    expect(listRes.body.spaces[0].viewKind).toBe("canvas");
    expect(listRes.body.spaces[0].canvasAllowCdn).toBe(false);

    // Zero-LLM mutation inside Canvas Space
    const mutRes = await server.client.post(`/api/spaces/${spaceId}/mutate`, {
      requestId: "canv_mut_1",
      baseRevision: 1,
      op: "set",
      path: "/travelers",
      value: 4,
    });
    expect(mutRes.status).toBe(200);
    expect(mutRes.body.space.space.revision).toBe(2);
    expect(mutRes.body.space.dataModel.travelers).toBe(4);

    // Canvas window.rei.action() dispatches paired chat turn
    const actRes = await server.client.post(`/api/spaces/${spaceId}/actions`, {
      requestId: "canv_act_1",
      revision: 2,
      action: {
        version: "1.0",
        action: {
          name: "optimize_budget",
          surfaceId: spaceId,
          sourceComponentId: "canvas",
          timestamp: new Date().toISOString(),
          context: { travelers: 4 },
        },
      },
      dataModel: mutRes.body.space.dataModel,
    });
    expect(actRes.status).toBe(200);
    expect(actRes.body.sessionId).toBeTruthy();

    // Agent-created Canvas Space with CDN links forces canvasAllowCdn: false and lists detected hosts
    await sayAndSettle(
      server,
      sessionId,
      tool("space_create", {
        title: "Chart Lab",
        viewKind: "canvas",
        canvasHtml: '<script src="https://cdn.jsdelivr.net/npm/chart.js"></script><canvas id="c"></canvas>',
        dataModel: { series: [1, 2, 3] },
        fallback: "Chart Lab fallback",
      }),
    );
    const chartSpace = spaces.list().spaces.find((s) => s.title === "Chart Lab")!;
    expect(chartSpace.viewKind).toBe("canvas");
    expect(chartSpace.canvasAllowCdn).toBe(false);
    expect(chartSpace.canvasCdnHosts).toEqual(["https://cdn.jsdelivr.net"]);

    // User opts in to CDN libraries over PATCH
    const optInRes = await server.client.call("PATCH", `/api/spaces/${chartSpace.id}`, {
      body: { canvasAllowCdn: true },
    });
    expect(optInRes.status).toBe(200);
    expect(optInRes.body.space.space.canvasAllowCdn).toBe(true);

    // Dedicated Canvas frame route serves HTML with its own isolated HTTP CSP header
    const frameCdn = await server.client.raw(
      "GET",
      `/api/spaces/${chartSpace.id}/canvas?nonce=nonce_12345678&scheme=dark`,
    );
    expect(frameCdn.status).toBe(200);
    expect(frameCdn.headers.get("content-type")).toContain("text/html");
    const cspCdn = frameCdn.headers.get("content-security-policy") ?? "";
    expect(cspCdn).toContain("default-src 'none'");
    expect(cspCdn).toContain("script-src 'unsafe-inline'");
    expect(cspCdn).toContain("https://cdn.jsdelivr.net");
    expect(cspCdn).toContain("connect-src 'none'");
    expect(cspCdn).toContain("frame-ancestors 'self'");
    const frameHtml = await frameCdn.text();
    expect(frameHtml).toContain('data-scheme="dark"');
    expect(frameHtml).toContain('var NONCE = "nonce_12345678";');

    // Non-CDN canvas keeps external CDNs blocked in its HTTP CSP
    const frameOffline = await server.client.raw(
      "GET",
      `/api/spaces/${spaceId}/canvas?nonce=nonce_87654321&scheme=light`,
    );
    expect(frameOffline.status).toBe(200);
    const cspOffline = frameOffline.headers.get("content-security-policy") ?? "";
    expect(cspOffline).toContain("script-src 'unsafe-inline';");
    expect(cspOffline).not.toContain("cdn.jsdelivr.net");
    expect(cspOffline).toContain("frame-ancestors 'self'");

    // Rejects invalid nonce, unauthenticated callers, and non-canvas Spaces
    const badNonce = await server.client.get(`/api/spaces/${spaceId}/canvas?nonce=bad%20!`);
    expect(badNonce.status).toBe(400);
    const unauth = await server.client.raw("GET", `/api/spaces/${spaceId}/canvas?nonce=nonce_12345678`, {
      cookie: false,
    });
    expect(unauth.status).toBe(401);
    const a2uiRes = await server.client.post("/api/spaces", {
      title: "Regular A2UI",
      components: [{ id: "root", component: "Column", children: [] }],
    });
    const nonCanvas = await server.client.get(`/api/spaces/${a2uiRes.body.space.space.id}/canvas?nonce=nonce_12345678`);
    expect(nonCanvas.status).toBe(400);

    // Update canvasHtml in rev 2, then restore rev 1
    await sayAndSettle(
      server,
      sessionId,
      tool("space_update", {
        spaceId: chartSpace.id,
        baseRevision: 1,
        canvasHtml: "<div>Updated Canvas v2</div>",
        summary: "Switched HTML",
      }),
    );
    expect(spaces.get(chartSpace.id).canvasHtml).toContain("Updated Canvas v2");

    // Agent reads back canvas source via includeCanvas: true
    await sayAndSettle(
      server,
      sessionId,
      tool("space_read", {
        spaceId: chartSpace.id,
        includeCanvas: true,
      }),
    );

    const restoreRes = await server.client.post(`/api/spaces/${chartSpace.id}/restore-revision`, { revision: 1 });
    expect(restoreRes.status).toBe(200);
    expect(restoreRes.body.space.canvasHtml).toContain("cdn.jsdelivr.net");
  });
});
