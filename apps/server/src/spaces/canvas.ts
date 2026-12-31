// Tier 2 Sandboxed Canvas helpers: HTML validation, curated CDN host detection,
// default plain-text fallback generation, and static Markdown / HTML export.
// Workers-safe (no Node built-ins).

import { SPACE_CANVAS_CDN_ORIGINS, SPACE_CANVAS_LIMITS, type SpaceDetail, type SurfaceDataModel } from "@rei/protocol";

const CSP_META_RE = /<meta\b[^>]*http-equiv\s*=\s*(?:["']?Content-Security-Policy["']?)/i;
const URL_RE = /https?:\/\/[^\s"'`)<>]+/gi;
export const CANVAS_FILE_URI_RE = /file:([A-Za-z0-9_-]+)(?:@([A-Za-z0-9_-]+))?/g;
const CANVAS_IMG_FILE_SRC_RE = /(<img\b[^>]*?)\ssrc=(["'])(file:[A-Za-z0-9_-]+(?:@[A-Za-z0-9_-]+)?)\2/gi;

export interface CanvasFileRef {
  raw: string;
  fileId: string;
  versionId: string | null;
}

/** Extracts deduplicated `file:<fileId>[@<versionId>]` Library references in Canvas HTML and `dataModel` (max 20). */
export function extractCanvasFileRefs(
  canvasHtml: string | null | undefined,
  dataModel?: SurfaceDataModel,
): CanvasFileRef[] {
  const found = new Map<string, CanvasFileRef>();
  const scan = (text: string) => {
    for (const m of text.matchAll(CANVAS_FILE_URI_RE)) {
      if (found.size >= 20) return;
      const raw = m[0];
      if (!found.has(raw)) found.set(raw, { raw, fileId: m[1]!, versionId: m[2] ?? null });
    }
  };
  if (canvasHtml) scan(canvasHtml);
  if (dataModel && found.size < 20) scan(JSON.stringify(dataModel));
  return [...found.values()];
}

function deferCanvasFileImgSrc(html: string): string {
  return html.replace(CANVAS_IMG_FILE_SRC_RE, "$1 data-rei-file=$2$3$2");
}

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
    ...(frameAncestorsSelf ? ["sandbox allow-scripts", "frame-ancestors 'self'"] : []),
  ].join("; ");
}

/** HTTP Content-Security-Policy header for sandboxed Canvas iframe responses (`/api/spaces/:id/canvas`). */
export function buildCanvasFrameCsp(allowCdn: boolean): string {
  return buildCanvasCspDirectives(allowCdn, true);
}

const LEADING_DOCTYPE_RE = /^<!doctype\b(?:[^>"']|"[^"]*"|'[^']*')*>/i;
const LEADING_HTML_OPEN_RE = /^<html\b((?:[^>"']|"[^"]*"|'[^']*')*)>/i;
const LEADING_HEAD_OPEN_RE = /^<head\b((?:[^>"']|"[^"]*"|'[^']*')*)>/i;

function withSchemeAttr(attrs: string, scheme?: "light" | "dark"): string {
  if (!scheme || /\bdata-scheme\s*=/i.test(attrs)) return attrs;
  return `${attrs} data-scheme="${scheme}"`;
}

function injectCanvasHead(title: string, canvasHtml: string, headHtml: string, scheme?: "light" | "dark"): string {
  const html = deferCanvasFileImgSrc(canvasHtml.replace(/^\uFEFF/, "").trim());
  const schemeAttr = scheme ? ` data-scheme="${scheme}"` : "";
  const doctypeMatch = LEADING_DOCTYPE_RE.exec(html);
  const doctype = doctypeMatch ? doctypeMatch[0] : "";
  const afterDoctype = doctypeMatch ? html.slice(doctype.length) : html;
  const trimmedAfterDoctype = afterDoctype.trimStart();
  const htmlMatch = LEADING_HTML_OPEN_RE.exec(trimmedAfterDoctype);
  if (htmlMatch) {
    const htmlAttrs = withSchemeAttr(htmlMatch[1] ?? "", scheme);
    const afterHtml = trimmedAfterDoctype.slice(htmlMatch[0].length);
    const trimmedAfterHtml = afterHtml.trimStart();
    const headMatch = LEADING_HEAD_OPEN_RE.exec(trimmedAfterHtml);
    const prefix = doctype ? `${doctype}\n` : "";
    if (headMatch) {
      const headOpen = headMatch[0];
      const rest = trimmedAfterHtml.slice(headOpen.length);
      return `${prefix}<html${htmlAttrs}>\n${headOpen}\n${headHtml}\n${rest}`;
    }
    return `${prefix}<html${htmlAttrs}>\n<head>${headHtml}</head>\n${afterHtml}`;
  }
  return `<!doctype html><html${schemeAttr}><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>${headHtml}</head><body>${html}</body></html>`;
}

function buildCanvasFileDomScript(): string {
  return `  function normalizeFileRef(ref) {
    if (typeof ref !== "string") return null;
    var s = ref.trim();
    if (!s) return null;
    if (/^[A-Za-z0-9_-]+$/.test(s)) s = "file:" + s;
    return /^file:[A-Za-z0-9_-]+(?:@[A-Za-z0-9_-]+)?$/.test(s) ? s : null;
  }

  function hydrateImgEl(el) {
    if (!el || el.tagName !== "IMG") return;
    var raw = el.getAttribute("data-rei-file") || el.getAttribute("src") || "";
    var ref = normalizeFileRef(raw.indexOf("file:") === 0 ? raw : "");
    if (!ref) return;
    if (el.getAttribute("src") && el.getAttribute("src").indexOf("file:") === 0) el.removeAttribute("src");
    if (el.dataset.reiResolved === ref) return;
    el.dataset.reiResolved = ref;
    window.rei.getFileUrl(ref).then(function(url) {
      if (el.dataset.reiResolved === ref) el.setAttribute("src", url);
    }).catch(function(e) {
      if (typeof reportError === "function") reportError(e);
    });
  }

  function hydrateFileImages(root) {
    if (!root || !root.querySelectorAll) return;
    if (root.tagName === "IMG") hydrateImgEl(root);
    var imgs = root.querySelectorAll('img[src^="file:"], img[data-rei-file^="file:"]');
    for (var i = 0; i < imgs.length; i++) hydrateImgEl(imgs[i]);
  }

  function setupFileLinksAndObserver() {
    document.addEventListener("click", function(ev) {
      var target = ev.target && ev.target.closest ? ev.target.closest("a[href]") : null;
      if (!target) return;
      var href = target.getAttribute("href") || "";
      if (/^(?:file|space|page):/i.test(href)) {
        ev.preventDefault();
        window.rei.openLink(href);
      }
    });
    hydrateFileImages(document);
    if (typeof MutationObserver === "function" && document.documentElement) {
      new MutationObserver(function(records) {
        for (var i = 0; i < records.length; i++) {
          var rec = records[i];
          if (rec.type === "attributes" && rec.target) hydrateImgEl(rec.target);
          else if (rec.addedNodes) {
            for (var j = 0; j < rec.addedNodes.length; j++) {
              if (rec.addedNodes[j].nodeType === 1) hydrateFileImages(rec.addedNodes[j]);
            }
          }
        }
      }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "data-rei-file"] });
    }
  }`;
}

/** How long after a click, tap or key press in a Canvas it may start the agent (as long as browsers allow a pop-up). */
export const CANVAS_ACTION_CLICK_MS = 5_000;

/**
 * `window.rei` inside a Canvas. It runs before any of the Canvas's own code, which is what makes the click rule hold:
 * it watches the real input events itself, and in the web app it hands actions over on a channel that only it holds.
 */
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
  var fileUrlCache = new Map();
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

  function callHost(type, payload, send) {
    return new Promise(function(resolve, reject) {
      var callId = "c_" + (++seq);
      pending.set(callId, { resolve: resolve, reject: reject });
      var message = Object.assign({ type: type, nonce: NONCE, callId: callId }, payload || {});
      if (send) send(message);
      else window.parent.postMessage(message, "*");
    });
  }

  var clock = performance.now.bind(performance);
  var usedAt = -Infinity;
  ["pointerup", "click", "keydown"].forEach(function(type) {
    window.addEventListener(type, function(ev) {
      if (ev.isTrusted !== true || ev.key === "Escape" || ev.key === "Tab") return;
      usedAt = clock();
    }, true);
  });
  // The phone and Mac apps show this page on its own (it is the top window) and take actions like any other message.
  var sendAction = null;
  if (window.top !== window) {
    var channel = new MessageChannel();
    sendAction = channel.port1.postMessage.bind(channel.port1);
    window.parent.postMessage({ type: "rei:bridge", nonce: NONCE }, "*", [channel.port2]);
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
      if (clock() - usedAt > ${CANVAS_ACTION_CLICK_MS}) {
        return Promise.reject(new Error("Rei starts the agent only just after a click or tap in this Canvas."));
      }
      usedAt = -Infinity; // one click starts the agent once
      return callHost("rei:action", { name: name, context: context || {} }, sendAction);
    },
    openLink: function(url) {
      window.parent.postMessage({ type: "rei:open-link", nonce: NONCE, url: String(url || "") }, "*");
    },
    getFileUrl: function(ref) {
      var norm = normalizeFileRef(ref);
      if (!norm) return Promise.reject(new Error("Invalid Library file reference: " + String(ref || "")));
      var hit = fileUrlCache.get(norm);
      if (hit) return hit;
      var p = callHost("rei:file", { ref: norm }).then(function(res) {
        if (!res || !res.bytes) throw new Error("Empty Library file response.");
        return URL.createObjectURL(new Blob([res.bytes], { type: res.mediaType || "application/octet-stream" }));
      }).catch(function(err) {
        fileUrlCache.delete(norm);
        throw err;
      });
      fileUrlCache.set(norm, p);
      return p;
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

${buildCanvasFileDomScript()}

  function postResize() {
    var h = Math.max(document.body ? document.body.scrollHeight : 0, document.documentElement ? document.documentElement.scrollHeight : 0);
    window.parent.postMessage({ type: "rei:resize", nonce: NONCE, height: h }, "*");
  }

  function boot() {
    setupFileLinksAndObserver();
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

function buildReadonlyBridgeScript(opts: {
  dataModel: SurfaceDataModel;
  revision: number;
  scheme: "light" | "dark";
  preloadedFiles?: Record<string, string>;
  mutateRejectMessage?: string;
}): string {
  const roBody = opts.mutateRejectMessage
    ? `function(){return Promise.reject(new Error(${safeJsonScript(opts.mutateRejectMessage)}));}`
    : "function(){return Promise.resolve({ok:true,revision:state.revision});}";
  return `<script>(function(){
  var state={data:${safeJsonScript(opts.dataModel)},revision:${opts.revision}};
  var preloaded=${safeJsonScript(opts.preloadedFiles ?? {})};
  var theme={scheme:${safeJsonScript(opts.scheme)},tokens:{}};
  var ro=${roBody};
${buildCanvasFileDomScript()}
  window.rei={
    getData:function(){return Promise.resolve(structuredClone(state.data));},
    getRevision:function(){return state.revision;},
    onData:function(cb){if(typeof cb==="function")cb(structuredClone(state.data),state.revision);return function(){};},
    mutate:ro,
    action:${opts.mutateRejectMessage ? "ro" : "function(){return Promise.resolve();}"},
    openLink:function(){},
    getFileUrl:function(ref){
      var norm=normalizeFileRef(ref);
      if(!norm||!Object.prototype.hasOwnProperty.call(preloaded,norm)){return Promise.reject(new Error("Library file not available: "+String(ref||"")));}
      return Promise.resolve(preloaded[norm]);
    },
    getTheme:function(){return structuredClone(theme);},
    onTheme:function(cb){if(typeof cb==="function")cb(structuredClone(theme));return function(){};}
  };
  if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",setupFileLinksAndObserver,{once:true});}
  else{setupFileLinksAndObserver();}
})();</script>`;
}

/**
 * Renders a Canvas Space into an isolated, self-contained HTML document with read-only pre-populated `window.rei` state
 * for headless screenshot & layout/runtime inspection (`space_preview`).
 */
export function renderCanvasPreviewDocument(opts: {
  detail: SpaceDetail;
  scheme: "light" | "dark";
  preloadedFiles?: Record<string, string>;
}): string {
  const csp = buildCanvasCspDirectives(opts.detail.space.canvasAllowCdn, false);
  const shim = buildReadonlyBridgeScript({
    dataModel: opts.detail.dataModel,
    revision: opts.detail.space.revision,
    scheme: opts.scheme,
    ...(opts.preloadedFiles ? { preloadedFiles: opts.preloadedFiles } : {}),
  });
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
export function exportSpaceHtml(detail: SpaceDetail, preloadedFiles?: Record<string, string>): string {
  if (detail.space.viewKind === "canvas" && detail.canvasHtml) {
    const csp = buildCanvasCspDirectives(detail.space.canvasAllowCdn, false);
    const shim = `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">
<meta name="referrer" content="no-referrer">
<style>:root{--background:#f7f5f1;--foreground:#292725;--card:#fffefc;--border:#dcd6ce;--primary:#736052;--primary-foreground:#fffefc;--muted:#f2efeb;--muted-foreground:#716b65;--accent:#ded7cf;--accent-foreground:#292725;--destructive:#a93636;--bg:var(--background);--bg-elevated:var(--card);--surface:var(--card);--fg:var(--foreground);--fg-muted:var(--muted-foreground);--accent-fg:var(--accent-foreground);--danger:var(--destructive);--radius:10px;color-scheme:light;}body{margin:0;padding:16px;font-family:system-ui,-apple-system,sans-serif;background:var(--background);color:var(--foreground);}</style>
${buildReadonlyBridgeScript({
  dataModel: detail.dataModel,
  revision: detail.space.revision,
  scheme: "light",
  ...(preloadedFiles ? { preloadedFiles } : {}),
  mutateRejectMessage: "Static HTML export is read-only.",
})}`;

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
