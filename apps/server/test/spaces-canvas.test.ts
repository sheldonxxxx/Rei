import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SPACE_CANVAS_CDN_ORIGINS, SPACE_CANVAS_LIMITS } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { initializeDatabase } from "../src/db/schema.ts";
import { openSqliteDb } from "../src/node/sqlite-db.ts";
import {
  buildCanvasFrameCsp,
  detectCanvasCdnHosts,
  exportSpaceHtml,
  renderCanvasFrameDocument,
  validateCanvasHtml,
} from "../src/spaces/canvas.ts";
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
    expect(cspCdn).toContain("sandbox allow-scripts");
    expect(cspCdn).toContain("frame-ancestors 'self'");
    const frameHtml = await frameCdn.text();
    expect(frameHtml).toContain('data-scheme="dark"');
    expect(frameHtml).toContain('var NONCE = "nonce_12345678";');

    // Direct top-level document navigation to the Canvas frame route is refused.
    const topNav = await server.client.raw("GET", `/api/spaces/${chartSpace.id}/canvas?nonce=nonce_12345678`, {
      headers: { "sec-fetch-dest": "document" },
    });
    expect(topNav.status).toBe(403);

    // Non-CDN canvas keeps external CDNs blocked in its HTTP CSP
    const frameOffline = await server.client.raw(
      "GET",
      `/api/spaces/${spaceId}/canvas?nonce=nonce_87654321&scheme=light`,
    );
    expect(frameOffline.status).toBe(200);
    const cspOffline = frameOffline.headers.get("content-security-policy") ?? "";
    expect(cspOffline).toContain("script-src 'unsafe-inline';");
    expect(cspOffline).not.toContain("cdn.jsdelivr.net");
    expect(cspOffline).toContain("sandbox allow-scripts");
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
    expect(JSON.parse(store.sessions.getSessionRow(scopedSes.body.session.id)!.taint)).toEqual([]);
  });

  it("supports Library file: URIs in /api/files/:id/content, A2UI Image/Gallery/Links validation, Canvas space_preview, and HTML export", async () => {
    const TINY_PNG = new Uint8Array([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196,
      137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 248, 207, 192, 80, 15, 0, 4, 133, 1, 128, 132, 169, 140, 194, 0,
      0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ]);
    const browserServer = await startBrowserServer();
    server = browserServer;

    // 1. Validate A2UI Image/Gallery/Links accepting file:<id>[@<ver>] and rejecting unsafe URLs
    expect(
      validateSpaceA2ui(
        "spc_media",
        [
          { id: "root", component: "Column", children: ["img", "gal", "lnks"] },
          { id: "img", component: "Image", url: "file:file_123" },
          {
            id: "gal",
            component: "Gallery",
            images: [{ url: "file:file_123@ver_1", caption: "Cover", link: "file:file_123@ver_1" }],
          },
          {
            id: "lnks",
            component: "Links",
            links: [{ url: "file:file_456", title: "PDF spec", image: "file:file_789" }],
          },
        ],
        {},
      ),
    ).toEqual([]);
    expect(
      validateSpaceA2ui("spc_media", [{ id: "root", component: "Image", url: "file:../escape" }], {}).length,
    ).toBeGreaterThan(0);

    // 2. Upload PNG to Library & verify latest-version route GET /api/files/:id/content
    const form = new FormData();
    form.append("file", new File([TINY_PNG], "chart.png", { type: "image/png" }));
    const upRes = await browserServer.client.fetcher("/api/files", {
      method: "POST",
      body: form,
      headers: { cookie: `rei_session=${browserServer.client.cookie}`, "x-rei": "1" },
    });
    expect(upRes.status).toBe(200);
    const uploaded = (await upRes.json()).file as { id: string; current: { versionId: string } };

    const thumbRes = await browserServer.client.raw("GET", `/api/files/${uploaded.id}/content?thumbnail=1`);
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers.get("content-type")).toBe("image/png");
    expect(thumbRes.headers.get("content-disposition")).toContain("inline");

    const dlRes = await browserServer.client.raw("GET", `/api/files/${uploaded.id}/content`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(dlRes.headers.get("content-disposition")).toContain("attachment");

    // 3. Canvas Space referencing Library image + one missing Library file
    const spRes = await browserServer.client.post("/api/spaces", {
      title: "Library Gallery Canvas",
      viewKind: "canvas",
      canvasHtml: `<figure><img src="file:${uploaded.id}" alt="Chart" /><img src="file:file_missing_1" alt="Gone" /></figure>`,
      dataModel: {},
      fallback: "Library Gallery Canvas",
    });
    expect(spRes.status).toBe(201);
    const spId = spRes.body.space.space.id as string;

    const sessionId = await chat(browserServer);
    await sayAndSettle(browserServer, sessionId, tool("space_preview", { spaceId: spId }));

    expect(browserServer.fake.previews).toHaveLength(1);
    const previewHtml = browserServer.fake.previews[0]!.html;
    expect(previewHtml).toContain(`data-rei-file="file:${uploaded.id}"`);
    expect(previewHtml).toContain("data:image/png;base64,");
    expect(previewHtml).toContain("window.rei={");

    const previewText = toolResults(browserServer, sessionId).at(-1)?.text ?? "";
    expect(previewText).toContain("Missing Library Files:");
    expect(previewText).toContain("file:file_missing_1");

    // 4. HTML export also inlines Library PNG into static snapshot
    const exportRes = await browserServer.client.raw("GET", `/api/spaces/${spId}/export?format=html`);
    expect(exportRes.status).toBe(200);
    const exportHtml = await exportRes.text();
    expect(exportHtml).toContain(`data-rei-file="file:${uploaded.id}"`);
    expect(exportHtml).toContain("data:image/png;base64,");

    // 5. Trashed Library file returns 404 on /api/files/:id/content
    await browserServer.client.call("PATCH", `/api/files/${uploaded.id}`, { body: { trashed: true } });
    const trashedRes = await browserServer.client.raw("GET", `/api/files/${uploaded.id}/content?thumbnail=1`);
    expect(trashedRes.status).toBe(404);
  });

  it("keeps host CSP inside a real <head> even when Canvas HTML starts with a fake commented or late <head>", () => {
    expect(buildCanvasFrameCsp(false)).toContain("sandbox allow-scripts");
    const baseDetail = {
      space: {
        id: "spc_fake_head",
        title: "Fake Head",
        description: "",
        tags: [],
        status: "active" as const,
        pinned: false,
        pinScheduleJson: null,
        viewKind: "canvas" as const,
        canvasAllowCdn: false,
        canvasCdnHosts: [],
        revision: 1,
        lastViewedRevision: 1,
        hasUnreadChanges: false,
        pairedAgentId: null,
        pairedSessionId: null,
        taint: [],
        createdAt: 1,
        updatedAt: 1,
        trashedAt: null,
      },
      catalogId: "rei/canvas/1",
      protocolVersion: "1.0",
      components: [],
      dataModel: {},
      fallback: "Fake head",
      revisions: [],
      feeds: [],
    };
    for (const canvasHtml of [
      "<!-- <head> --><script>fetch('https://evil.example')</script>",
      "<p></p><head></head><script>fetch('https://evil.example')</script>",
    ]) {
      const detail = { ...baseDetail, canvasHtml };
      const exported = exportSpaceHtml(detail);
      expect(exported).not.toContain("sandbox allow-scripts");
      const cspAt = exported.indexOf('http-equiv="Content-Security-Policy"');
      const userAt = exported.indexOf("evil.example");
      expect(cspAt).toBeGreaterThan(0);
      expect(cspAt).toBeLessThan(userAt);

      const frame = renderCanvasFrameDocument({ detail, nonce: "nonce_12345678", scheme: "dark" });
      expect(frame).toContain('data-scheme="dark"');
      expect(frame.indexOf("var NONCE")).toBeLessThan(frame.indexOf("evil.example"));
    }
  });

  it("enforces SURFACE_LIMITS.dataBytes on Canvas Space create and update", async () => {
    server = await startSignedIn();
    const { spaces } = server.host.plane;
    const huge = { blob: "x".repeat(300_000) };
    expect(() =>
      spaces.create({
        title: "Too Big",
        viewKind: "canvas",
        canvasHtml: "<div>ok</div>",
        dataModel: huge,
        context: { actorKind: "user", actorId: null },
      }),
    ).toThrow(/bytes/i);

    const okSpace = spaces.create({
      title: "Small",
      viewKind: "canvas",
      canvasHtml: "<div>ok</div>",
      dataModel: { count: 1 },
      context: { actorKind: "user", actorId: null },
    });
    expect(() =>
      spaces.update(okSpace.space.id, {
        baseRevision: 1,
        dataModel: huge,
        context: { actorKind: "user", actorId: null },
      }),
    ).toThrow(/bytes/i);
  });

  /** Runs the page's own bridge in a small stand-in window, as the only frame or inside Rei's web app. */
  function runBridge(place: "alone" | "framed") {
    const detail = {
      space: { title: "Clicks", status: "active" },
      canvasHtml: "<p>hi</p>",
    } as unknown as Parameters<typeof renderCanvasFrameDocument>[0]["detail"];
    const html = renderCanvasFrameDocument({ detail, nonce: "nonce_12345", scheme: "light" });
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
    const listeners = new Map<string, ((ev: unknown) => void)[]>();
    const posted: { message: Record<string, unknown>; ports: MessagePort[] }[] = [];
    let now = 1_000;
    const window: Record<string, unknown> = {
      addEventListener: (type: string, run: (ev: unknown) => void) =>
        listeners.set(type, [...(listeners.get(type) ?? []), run]),
      parent: {
        postMessage: (message: Record<string, unknown>, _to: string, ports: MessagePort[] = []) =>
          posted.push({ message, ports }),
      },
    };
    window.top = place === "alone" ? window : {};
    const document = {
      readyState: "complete",
      documentElement: { getAttribute: () => null, scrollHeight: 10 },
      body: null,
      addEventListener: () => {},
      querySelectorAll: () => [],
    };
    new Function("window", "document", "performance", "MutationObserver", "ResizeObserver", script)(
      window,
      document,
      { now: () => now },
      undefined,
      undefined,
    );
    return {
      rei: window.rei as { action: (name: string) => Promise<unknown>; mutate: (...a: unknown[]) => Promise<unknown> },
      posted,
      sent: (type: string) => posted.filter((p) => p.message.type === type),
      use: (type: string, init: object = {}) => {
        for (const run of listeners.get(type) ?? []) run({ isTrusted: true, ...init });
      },
      later: (ms: number) => {
        now += ms;
      },
    };
  }

  it("starts the agent from a Canvas only just after a real click, tap or key press in it", async () => {
    const page = runBridge("alone");
    await expect(page.rei.action("on_load")).rejects.toThrow("only just after a click or tap");
    page.use("click", { isTrusted: false }); // the Canvas's own code calling click()
    page.use("keydown", { key: "Escape" });
    page.use("keydown", { key: "Tab" });
    await expect(page.rei.action("self_made")).rejects.toThrow("only just after a click or tap");
    void page.rei.mutate("set", "/n", 1); // a direct edit needs no click
    expect(page.sent("rei:mutate")).toHaveLength(1);
    expect(page.sent("rei:action")).toHaveLength(0);

    for (const [type, init] of [["pointerup"], ["click"], ["keydown", { key: "Enter" }]] as const) {
      const before = page.sent("rei:action").length;
      page.use(type, init);
      page.later(5_000);
      void page.rei.action("asked");
      expect(page.sent("rei:action"), type).toHaveLength(before + 1);
      await expect(page.rei.action("again")).rejects.toThrow("only just after a click or tap");
      page.use(type, init);
      page.later(5_001);
      await expect(page.rei.action("too_late")).rejects.toThrow("only just after a click or tap");
    }
  });

  it("hands a framed Canvas's actions over on a channel sent before its own code runs", async () => {
    const page = runBridge("framed");
    expect(page.posted[0]?.message).toEqual({ type: "rei:bridge", nonce: "nonce_12345" });
    const port = page.posted[0]!.ports[0]!;
    const received = new Promise<Record<string, unknown>>((resolve) => {
      port.onmessage = (ev) => resolve(ev.data as Record<string, unknown>);
    });
    page.use("click");
    void page.rei.action("asked");
    expect(await received).toMatchObject({ type: "rei:action", nonce: "nonce_12345", name: "asked" });
    port.close();
    expect(page.sent("rei:action")).toHaveLength(0);
  });
});
