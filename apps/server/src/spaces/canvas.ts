// Tier 2 Sandboxed Canvas helpers: HTML validation, curated CDN host detection,
// default plain-text fallback generation, and static Markdown / HTML export.
// Workers-safe (no Node built-ins).

import { SPACE_CANVAS_CDN_ORIGINS, SPACE_CANVAS_LIMITS, type SpaceDetail, type SurfaceDataModel } from "@rei/protocol";

const CSP_META_RE = /<meta\b[^>]*http-equiv\s*=\s*(?:["']?Content-Security-Policy["']?)/i;
const URL_RE = /https?:\/\/[^\s"'`)<>]+/gi;

/** Extracts sorted unique curated CDN origins referenced by `html`. */
export function detectCanvasCdnHosts(html: string | null | undefined): string[] {
  if (!html) return [];
  const found = new Set<string>();
  for (const match of html.matchAll(URL_RE)) {
    const raw = match[0];
    try {
      const origin = new URL(raw).origin;
      if ((SPACE_CANVAS_CDN_ORIGINS as readonly string[]).includes(origin)) {
        found.add(origin);
      }
    } catch {
      // Ignore malformed URL-like text fragments.
    }
  }
  return [...found].sort();
}

export function validateCanvasHtml(
  html: unknown,
): { ok: true; html: string; cdnHosts: string[] } | { ok: false; errors: string[] } {
  if (typeof html !== "string" || html.trim().length === 0) {
    return { ok: false, errors: ["canvasHtml must be a non-empty HTML string."] };
  }
  const bytes = new TextEncoder().encode(html).length;
  if (bytes > SPACE_CANVAS_LIMITS.htmlBytes) {
    return {
      ok: false,
      errors: [`canvasHtml is ${bytes} bytes (max ${SPACE_CANVAS_LIMITS.htmlBytes} bytes).`],
    };
  }
  if (CSP_META_RE.test(html)) {
    return {
      ok: false,
      errors: ["canvasHtml cannot embed its own Content-Security-Policy meta tag; the host controls CSP."],
    };
  }
  return { ok: true, html, cdnHosts: detectCanvasCdnHosts(html) };
}

export function normalizeCanvasFallback(
  raw: string | undefined,
  title: string,
  description: string,
  dataModel: SurfaceDataModel,
): string {
  const trimmed = raw?.trim();
  if (trimmed) return trimmed.slice(0, SPACE_CANVAS_LIMITS.fallbackChars);
  const parts = [title];
  if (description.trim()) parts.push(description.trim());
  const keys = Object.keys(dataModel);
  if (keys.length > 0) {
    const json = JSON.stringify(dataModel, null, 2);
    parts.push(json.length > 1500 ? `${json.slice(0, 1500)}…` : json);
  }
  return parts.join("\n\n").slice(0, SPACE_CANVAS_LIMITS.fallbackChars);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

export function exportSpaceMarkdown(detail: SpaceDetail): string {
  const lines = [
    `# ${detail.space.title}`,
    "",
    `- **ID**: \`${detail.space.id}\``,
    `- **View**: \`${detail.space.viewKind}\``,
    `- **Status**: \`${detail.space.status}\``,
    `- **Revision**: r${detail.space.revision}`,
    ...(detail.space.tags.length > 0 ? [`- **Tags**: ${detail.space.tags.map((t) => `\`${t}\``).join(", ")}`] : []),
    ...(detail.space.description ? ["", detail.space.description] : []),
    "",
    "## Summary",
    "",
    detail.fallback || "_No summary._",
    "",
    "## Data",
    "",
    "```json",
    JSON.stringify(detail.dataModel, null, 2),
    "```",
    "",
  ];
  return lines.join("\n");
}

function buildCanvasCspDirectives(allowCdn: boolean, frameAncestorsSelf: boolean): string {
  const cdn = allowCdn ? ` ${SPACE_CANVAS_CDN_ORIGINS.join(" ")}` : "";
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline'${cdn}`,
    `style-src 'unsafe-inline'${cdn}`,
    `img-src data: blob:${cdn}`,
    `font-src data:${cdn}`,
    "connect-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    ...(frameAncestorsSelf ? ["frame-ancestors 'self'"] : []),
  ].join("; ");
}

/** HTTP Content-Security-Policy header for sandboxed Canvas iframe responses (`/api/spaces/:id/canvas`). */
export function buildCanvasFrameCsp(allowCdn: boolean): string {
  return buildCanvasCspDirectives(allowCdn, true);
}

function injectCanvasHead(title: string, canvasHtml: string, headHtml: string, scheme?: "light" | "dark"): string {
  const html = canvasHtml.trim();
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${headHtml}\n`);
  }
  if (/<html\b[^>]*>/i.test(html)) {
    return html.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head>${headHtml}</head>`);
  }
  const schemeAttr = scheme ? ` data-scheme="${scheme}"` : "";
  return `<!doctype html><html${schemeAttr}><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>${headHtml}</head><body>${html}</body></html>`;
}

function buildBridgeScript(nonce: string, readOnly: boolean): string {
  const serializedNonce = safeJsonScript(nonce);
  const ro = readOnly ? "true" : "false";
  return `<script>
(function(){
  var NONCE = ${serializedNonce};
  var READ_ONLY = ${ro};
  var currentData = null;
  var currentRevision = 1;
  var dataReady = false;
  var currentTheme = { scheme: document.documentElement.getAttribute("data-scheme") === "dark" ? "dark" : "light", tokens: {} };
  var dataWaiters = [];
  var dataSubs = new Set();
  var themeSubs = new Set();
  var pending = new Map();
  var seq = 0;

  function clone(v) {
    try { return structuredClone(v); } catch (_) { return JSON.parse(JSON.stringify(v === undefined ? null : v)); }
  }

  function applyTheme(theme) {
    if (!theme || typeof theme !== "object") return;
    currentTheme = theme;
    var root = document.documentElement;
    if (theme.scheme === "dark" || theme.scheme === "light") {
      root.setAttribute("data-scheme", theme.scheme);
      root.style.colorScheme = theme.scheme;
    }
    if (theme.tokens && typeof theme.tokens === "object") {
      Object.keys(theme.tokens).forEach(function(k) {
        root.style.setProperty(k, String(theme.tokens[k]));
      });
    }
    themeSubs.forEach(function(cb) {
      try { cb(clone(currentTheme)); } catch (e) { reportError(e); }
    });
  }

  function reportError(err) {
    var msg = err && err.message ? String(err.message) : String(err || "Canvas script error");
    window.parent.postMessage({ type: "rei:error", nonce: NONCE, message: msg }, "*");
  }

  function callHost(type, payload) {
    return new Promise(function(resolve, reject) {
      var callId = "c_" + (++seq);
      pending.set(callId, { resolve: resolve, reject: reject });
      window.parent.postMessage(Object.assign({ type: type, nonce: NONCE, callId: callId }, payload || {}), "*");
    });
  }

  window.addEventListener("message", function(ev) {
    var msg = ev.data;
    if (!msg || typeof msg !== "object" || msg.nonce !== NONCE) return;
    if (msg.type === "rei:data") {
      currentData = clone(msg.data || {});
      if (typeof msg.revision === "number") currentRevision = msg.revision;
      dataReady = true;
      var waiters = dataWaiters.splice(0, dataWaiters.length);
      waiters.forEach(function(fn) { fn(clone(currentData)); });
      dataSubs.forEach(function(cb) {
        try { cb(clone(currentData), currentRevision); } catch (e) { reportError(e); }
      });
      return;
    }
    if (msg.type === "rei:theme") {
      applyTheme({ scheme: msg.scheme, tokens: msg.tokens || {} });
      return;
    }
    if (msg.type === "rei:reply" && msg.callId && pending.has(msg.callId)) {
      var entry = pending.get(msg.callId);
      pending.delete(msg.callId);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error || "Host call failed"));
    }
  });

  window.addEventListener("error", function(ev) {
    reportError(ev.error || ev.message || "Script error");
  });
  window.addEventListener("unhandledrejection", function(ev) {
    reportError(ev.reason || "Unhandled promise rejection");
  });

  window.rei = {
    getData: function() {
      if (dataReady) return Promise.resolve(clone(currentData));
      return new Promise(function(resolve) { dataWaiters.push(resolve); });
    },
    getRevision: function() {
      return currentRevision;
    },
    onData: function(cb) {
      if (typeof cb !== "function") return function() {};
      dataSubs.add(cb);
      if (dataReady) {
        try { cb(clone(currentData), currentRevision); } catch (e) { reportError(e); }
      }
      return function() { dataSubs.delete(cb); };
    },
    mutate: function(op, path, value, clearPath) {
      if (READ_ONLY) return Promise.reject(new Error("This Space is archived and read-only."));
      return callHost("rei:mutate", { op: op, path: path, value: value, clearPath: clearPath });
    },
    action: function(name, context) {
      if (READ_ONLY) return Promise.reject(new Error("This Space is archived and read-only."));
      return callHost("rei:action", { name: name, context: context || {} });
    },
    openLink: function(url) {
      window.parent.postMessage({ type: "rei:open-link", nonce: NONCE, url: String(url || "") }, "*");
    },
    getTheme: function() {
      return clone(currentTheme);
    },
    onTheme: function(cb) {
      if (typeof cb !== "function") return function() {};
      themeSubs.add(cb);
      try { cb(clone(currentTheme)); } catch (e) { reportError(e); }
      return function() { themeSubs.delete(cb); };
    }
  };

  function postResize() {
    var h = Math.max(document.body ? document.body.scrollHeight : 0, document.documentElement ? document.documentElement.scrollHeight : 0);
    window.parent.postMessage({ type: "rei:resize", nonce: NONCE, height: h }, "*");
  }

  function boot() {
    if (typeof ResizeObserver === "function" && document.body) {
      new ResizeObserver(postResize).observe(document.body);
    }
    postResize();
    window.parent.postMessage({ type: "rei:ready", nonce: NONCE }, "*");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
</script>`;
}

function buildCanvasTokensCss(backgroundCss: string, bodyPadding: string): string {
  return [
    ":root{--background:#f7f5f1;--foreground:#292725;--card:#fffefc;--card-foreground:var(--foreground);--primary:#736052;--primary-foreground:var(--card);--secondary:#eeeae5;--secondary-foreground:var(--foreground);--muted:#f2efeb;--muted-foreground:#716b65;--accent:#ded7cf;--accent-foreground:var(--foreground);--border:#dcd6ce;--destructive:#a93636;--radius:0.625rem;--bg:var(--background);--bg-elevated:var(--card);--surface:var(--card);--fg:var(--foreground);--fg-muted:var(--muted-foreground);--accent-fg:var(--accent-foreground);--danger:var(--destructive);color-scheme:light;}",
    ':root[data-scheme="dark"]{--background:#1c1a19;--foreground:#eee9e2;--card:#302c29;--primary:#ae9680;--primary-foreground:var(--background);--secondary:var(--card);--muted:#242120;--muted-foreground:#b3aaa1;--accent:#544b45;--border:#49423d;--destructive:#ed998f;color-scheme:dark;}',
    `html,body{margin:0;padding:${bodyPadding};background:${backgroundCss};color:var(--foreground);font-family:system-ui,-apple-system,sans-serif;}`,
  ].join("");
}

/**
 * Renders the HTML document served from `GET /api/spaces/:id/canvas` inside `<iframe sandbox="allow-scripts">`.
 * Its security policy is enforced via the HTTP response `Content-Security-Policy` header rather than parent `WEB_CSP`.
 */
export function renderCanvasFrameDocument(opts: {
  detail: SpaceDetail;
  nonce: string;
  scheme: "light" | "dark";
}): string {
  const headHtml = [
    '<meta name="referrer" content="no-referrer">',
    `<style id="rei-theme-tokens">${buildCanvasTokensCss("transparent", "0")}</style>`,
    buildBridgeScript(opts.nonce, opts.detail.space.status === "archived"),
  ].join("\n");
  return injectCanvasHead(opts.detail.space.title, opts.detail.canvasHtml ?? "", headHtml, opts.scheme);
}

/**
 * Renders a Canvas Space into an isolated, self-contained HTML document with read-only pre-populated `window.rei` state
 * for headless screenshot & layout/runtime inspection (`space_preview`).
 */
export function renderCanvasPreviewDocument(opts: { detail: SpaceDetail; scheme: "light" | "dark" }): string {
  const csp = buildCanvasCspDirectives(opts.detail.space.canvasAllowCdn, false);
  const shim = `<script>(function(){var state={data:${safeJsonScript(opts.detail.dataModel)},revision:${opts.detail.space.revision}};var theme={scheme:${safeJsonScript(opts.scheme)},tokens:{}};var ro=function(){return Promise.resolve({ok:true,revision:state.revision});};window.rei={getData:function(){return Promise.resolve(structuredClone(state.data));},getRevision:function(){return state.revision;},onData:function(cb){if(typeof cb==="function")cb(structuredClone(state.data),state.revision);return function(){};},mutate:ro,action:function(){return Promise.resolve();},openLink:function(){},getTheme:function(){return structuredClone(theme);},onTheme:function(cb){if(typeof cb==="function")cb(structuredClone(theme));return function(){};}};})();</script>`;
  const headHtml = [
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">`,
    '<meta name="referrer" content="no-referrer">',
    `<style id="rei-theme-tokens">${buildCanvasTokensCss("var(--background)", "12px")}</style>`,
    shim,
  ].join("\n");
  return injectCanvasHead(opts.detail.space.title, opts.detail.canvasHtml ?? "", headHtml, opts.scheme);
}

/**
 * Wraps a Space into a self-contained static HTML snapshot safe to open offline.
 * Canvas exports embed the frozen `dataModel` behind a read-only `window.rei` shim and host-enforced CSP.
 */
export function exportSpaceHtml(detail: SpaceDetail): string {
  if (detail.space.viewKind === "canvas" && detail.canvasHtml) {
    const csp = buildCanvasCspDirectives(detail.space.canvasAllowCdn, false);
    const shim = `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">
<meta name="referrer" content="no-referrer">
<style>:root{--background:#f7f5f1;--foreground:#292725;--card:#fffefc;--border:#dcd6ce;--primary:#736052;--primary-foreground:#fffefc;--muted:#f2efeb;--muted-foreground:#716b65;--accent:#ded7cf;--accent-foreground:#292725;--destructive:#a93636;--bg:var(--background);--bg-elevated:var(--card);--surface:var(--card);--fg:var(--foreground);--fg-muted:var(--muted-foreground);--accent-fg:var(--accent-foreground);--danger:var(--destructive);--radius:10px;color-scheme:light;}body{margin:0;padding:16px;font-family:system-ui,-apple-system,sans-serif;background:var(--background);color:var(--foreground);}</style>
<script>(function(){var state={data:${safeJsonScript(detail.dataModel)},revision:${detail.space.revision}};var ro=function(){return Promise.reject(new Error("Static HTML export is read-only."));};var theme={scheme:"light",tokens:{}};window.rei={getData:function(){return Promise.resolve(structuredClone(state.data));},getRevision:function(){return state.revision;},onData:function(cb){cb(structuredClone(state.data),state.revision);return function(){};},mutate:ro,action:ro,openLink:function(){},getTheme:function(){return structuredClone(theme);},onTheme:function(cb){cb(structuredClone(theme));return function(){};}};})();</script>`;

    return injectCanvasHead(detail.space.title, detail.canvasHtml, shim);
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(detail.space.title)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #faf8f5; color: #201d1a; margin: 0; padding: 32px 20px; line-height: 1.55; }
  main { max-width: 820px; margin: 0 auto; background: #fff; border: 1px solid #e5dfd6; border-radius: 16px; padding: 24px 28px; }
  h1 { margin: 0 0 6px; font-size: 1.5rem; }
  .meta { color: #6b635a; font-size: 0.875rem; margin: 0 0 20px; }
  pre { background: #f2ede6; border-radius: 12px; padding: 14px; overflow-x: auto; font-size: 0.85rem; white-space: pre-wrap; }
</style>
</head>
<body>
  <main>
    <h1>${escapeHtml(detail.space.title)}</h1>
    <p class="meta">r${detail.space.revision} · ${escapeHtml(detail.space.status)}${detail.space.description ? ` · ${escapeHtml(detail.space.description)}` : ""}</p>
    <h2>Summary</h2>
    <pre>${escapeHtml(detail.fallback || "")}</pre>
    <h2>Data</h2>
    <pre>${escapeHtml(JSON.stringify(detail.dataModel, null, 2))}</pre>
  </main>
</body>
</html>`;
}
