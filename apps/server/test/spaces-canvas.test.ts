import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SPACE_CANVAS_CDN_ORIGINS, SPACE_CANVAS_LIMITS } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { initializeDatabase } from "../src/db/schema.ts";
import { openSqliteDb } from "../src/node/sqlite-db.ts";
import { detectCanvasCdnHosts, validateCanvasHtml } from "../src/spaces/canvas.ts";
import { validateSpaceA2ui } from "../src/spaces/service.ts";
import { sayAndSettle, tool } from "./helpers/approvals.ts";
import { startBrowserServer } from "./helpers/browser.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat } from "./helpers/sessions.ts";
import { toolResults } from "./helpers/web.ts";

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

  it("validates template list hints, Metric.tone DataBinding & negative tone, and executes space_preview diagnostics", async () => {
    // 1. Validator hint when template object is erroneously wrapped inside children: [...]
    const badTemplateErrs = validateSpaceA2ui(
      "spc_test",
      [
        { id: "root", component: "Column", children: [{ componentId: "row", path: "/tasks" }] as unknown as string[] },
        { id: "row", component: "CheckBox", label: { "@path": "title" }, value: { "@path": "done" } },
      ],
      { tasks: [{ title: "Pack bag", done: false }] },
    );
    expect(
      badTemplateErrs.some((e) => e.includes('template object {"componentId":"...","path":"/items"} directly')),
    ).toBe(true);

    // 2. Direct ChildList object + dynamic Metric.tone + "negative" pass cleanly
    const goodErrs = validateSpaceA2ui(
      "spc_test",
      [
        { id: "root", component: "Column", children: ["kpi", "list"] },
        { id: "kpi", component: "Metric", label: "Hotel", value: "Pending", tone: { "@path": "/hotelTone" } },
        { id: "list", component: "List", children: { componentId: "row", path: "/tasks" } },
        { id: "row", component: "CheckBox", label: { "@path": "title" }, value: { "@path": "done" } },
      ],
      { hotelTone: "negative", tasks: [{ title: "Pack bag", done: false }] },
    );
    expect(goodErrs).toEqual([]);
    expect(
      validateSpaceA2ui(
        "spc_test",
        [{ id: "root", component: "Metric", label: "Hotel", value: "Pending", tone: "negative" }],
        {},
      ),
    ).toEqual([]);
    expect(
      validateSpaceA2ui(
        "spc_test",
        [{ id: "root", component: "Metric", label: "Hotel", value: "Pending", tone: "bogus" as "neutral" }],
        {},
      ).length,
    ).toBeGreaterThan(0);

    // 3. space_preview renders Canvas HTML via BrowserDriver.previewHtml, respects canvasAllowCdn, and flags A2UI/scope
    const browserServer = await startBrowserServer();
    server = browserServer;
    const { store, spaces } = browserServer.host.plane;
    const sessionId = await chat(browserServer);

    await sayAndSettle(
      browserServer,
      sessionId,
      tool("space_create", {
        title: "Chart Preview",
        viewKind: "canvas",
        canvasHtml: '<script src="https://cdn.jsdelivr.net/npm/chart.js"></script><main id="app">Loaded</main>',
        dataModel: { total: 42 },
        fallback: "Chart preview fallback",
      }),
    );
    const canvasSpace = spaces.list().spaces.find((s) => s.title === "Chart Preview")!;

    browserServer.fake.previewResponder = (opts) => ({
      scrollWidth: opts.width + 48,
      hasHorizontalOverflow: true,
      pageErrors: ["ReferenceError: foo is not defined"],
      consoleErrors: ["warning: deprecated"],
      blockedRequests: ["https://cdn.jsdelivr.net/npm/chart.js (blocked by CSP/policy)"],
    });

    await sayAndSettle(
      browserServer,
      sessionId,
      tool("space_preview", {
        spaceId: canvasSpace.id,
        viewport: "mobile",
        scheme: "dark",
        fullPage: true,
      }),
    );

    expect(browserServer.fake.previews).toHaveLength(1);
    const firstCall = browserServer.fake.previews[0]!;
    expect(firstCall.width).toBe(390);
    expect(firstCall.height).toBe(844);
    expect(firstCall.fullPage).toBe(true);
    expect(firstCall.allowOrigins).toBeUndefined();
    expect(firstCall.html).toContain('data-scheme="dark"');
    expect(firstCall.html).toContain('"total":42');
    expect(firstCall.html).toContain("window.rei={");

    const previewOut = toolResults(browserServer, sessionId)
      .map((r) => r.text)
      .join("\n");
    expect(previewOut).toContain("Horizontal overflow: YES");
    expect(previewOut).toContain("ReferenceError: foo is not defined");
    expect(previewOut).toContain("cdn.jsdelivr.net");

    // Pre-existing external/default canvas taint stays tracked cleanly; allowCdn unlocks curated origins
    await browserServer.client.call("PATCH", `/api/spaces/${canvasSpace.id}`, {
      body: { canvasAllowCdn: true },
    });
    browserServer.fake.previewResponder = undefined;
    await sayAndSettle(browserServer, sessionId, tool("space_preview", { spaceId: canvasSpace.id }));
    expect(browserServer.fake.previews).toHaveLength(2);
    expect(browserServer.fake.previews[1]!.allowOrigins).toEqual(SPACE_CANVAS_CDN_ORIGINS);

    // Rejects A2UI Spaces with actionable guidance
    const a2uiRes = await browserServer.client.post("/api/spaces", {
      title: "Plain A2UI",
      components: [{ id: "root", component: "Column", children: [] }],
    });
    await sayAndSettle(browserServer, sessionId, tool("space_preview", { spaceId: a2uiRes.body.space.space.id }));
    const a2uiOut = toolResults(browserServer, sessionId).at(-1)?.text ?? "";
    expect(a2uiOut).toContain('only renders viewKind "canvas" Spaces');

    // Out-of-scope agent gets uniform not-found error
    const scopedAgent = await browserServer.client.post("/api/agents", {
      name: "Scoped",
      avatar: "bot:default",
    });
    expect(scopedAgent.status).toBe(200);
    const scopedId = scopedAgent.body.agent.id as string;
    await browserServer.client.call("PATCH", `/api/agents/${scopedId}`, {
      body: { capabilities: { spaces: "read" }, allowedSpaceIds: [a2uiRes.body.space.space.id] },
    });
    const scopedSes = await browserServer.client.post("/api/sessions", { agentId: scopedId });
    await sayAndSettle(browserServer, scopedSes.body.session.id, tool("space_preview", { spaceId: canvasSpace.id }));
    const scopedOut = toolResults(browserServer, scopedSes.body.session.id).at(-1)?.text ?? "";
    expect(scopedOut).toContain(`Space ${canvasSpace.id} is not accessible or does not exist.`);
    expect(JSON.parse(store.getSessionRow(scopedSes.body.session.id)!.taint)).toEqual([]);
  });
});
