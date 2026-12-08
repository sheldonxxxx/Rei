import type { SpaceDataOpKind, SpaceSummary, SurfaceDataModel } from "@rei/protocol";
import { SPACE_CANVAS_CDN_ORIGINS } from "@rei/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { libraryFileContentUrl, libraryHref, parseFileUri } from "../lib/library.ts";
import { Icon } from "./Icon.tsx";

const CANVAS_BRIDGE_FILE_MAX_BYTES = 15 * 1024 * 1024;

const THEME_TOKEN_NAMES = [
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--border",
  "--destructive",
  "--radius",
] as const;

export function readHostTheme(): { scheme: "light" | "dark"; tokens: Record<string, string> } {
  if (typeof document === "undefined") {
    return { scheme: "light", tokens: {} };
  }
  const root = document.documentElement;
  const scheme = root.getAttribute("data-scheme") === "dark" ? "dark" : "light";
  const styles = typeof getComputedStyle === "function" ? getComputedStyle(root) : null;
  const tokens: Record<string, string> = {};
  if (styles) {
    for (const name of THEME_TOKEN_NAMES) {
      const value = styles.getPropertyValue(name).trim();
      if (value) tokens[name] = value;
    }
  }
  return { scheme, tokens };
}

export function buildCanvasCsp(allowCdn: boolean): string {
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
    "frame-ancestors 'self'",
  ].join("; ");
}

function shortHash(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function makeNonce(spaceId: string): string {
  const raw =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID().replace(/-/g, "")
      : `${spaceId.replace(/[^A-Za-z0-9_-]/g, "")}_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
  return raw.slice(0, 64);
}

function sendBridgeMessage(iframe: HTMLIFrameElement | null, nonce: string, payload: Record<string, unknown>): void {
  const win = iframe?.contentWindow;
  if (!win) return;
  win.postMessage({ ...payload, nonce }, "*");
}

export interface SpaceCanvasViewProps {
  space: SpaceSummary;
  canvasHtml: string;
  dataModel: SurfaceDataModel;
  fallback: string;
  onMutate: (input: { op: SpaceDataOpKind; path: string; value?: unknown; clearPath?: string }) => Promise<number>;
  onAction: (name: string, context?: Record<string, unknown>) => Promise<void>;
  onNavigateSpace: (spaceId: string) => void;
  onNavigatePage: (pageId: string) => void;
  onOpenFile?: (fileId: string, versionId: string | null) => void;
}

export function SpaceCanvasView({
  space,
  canvasHtml,
  dataModel,
  fallback,
  onMutate,
  onAction,
  onNavigateSpace,
  onNavigatePage,
  onOpenFile,
}: SpaceCanvasViewProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [frameHeight, setFrameHeight] = useState(420);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [showFallback, setShowFallback] = useState(false);

  const { bridgeNonce, frameUrl } = useMemo(() => {
    const nonce = makeNonce(space.id);
    const frameKey = shortHash(`${canvasHtml}\0${space.canvasAllowCdn ? "cdn" : "offline"}\0${space.status}`);
    const initialScheme = readHostTheme().scheme;
    const url = `/api/spaces/${encodeURIComponent(space.id)}/canvas?nonce=${encodeURIComponent(nonce)}&k=${encodeURIComponent(frameKey)}&scheme=${initialScheme}`;
    return { bridgeNonce: nonce, frameUrl: url };
  }, [space.id, canvasHtml, space.canvasAllowCdn, space.status]);

  const latestRef = useRef({
    dataModel,
    revision: space.revision,
    onMutate,
    onAction,
    onNavigateSpace,
    onNavigatePage,
    onOpenFile,
  });
  latestRef.current = {
    dataModel,
    revision: space.revision,
    onMutate,
    onAction,
    onNavigateSpace,
    onNavigatePage,
    onOpenFile,
  };

  useEffect(() => {
    if (bridgeNonce) setRuntimeError(null);
  }, [bridgeNonce]);

  useEffect(() => {
    sendBridgeMessage(iframeRef.current, bridgeNonce, {
      type: "rei:data",
      data: dataModel,
      revision: space.revision,
    });
  }, [dataModel, space.revision, bridgeNonce]);

  useEffect(() => {
    const syncTheme = () => {
      const theme = readHostTheme();
      sendBridgeMessage(iframeRef.current, bridgeNonce, {
        type: "rei:theme",
        scheme: theme.scheme,
        tokens: theme.tokens,
      });
    };
    syncTheme();
    if (typeof MutationObserver !== "function" || typeof document === "undefined") return;
    const obs = new MutationObserver(syncTheme);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-scheme", "class"] });
    return () => obs.disconnect();
  }, [bridgeNonce]);

  useEffect(() => {
    const onMessage = async (event: MessageEvent) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || event.source !== win) return;
      const msg = event.data as Record<string, unknown> | null;
      if (!msg || typeof msg !== "object" || msg.nonce !== bridgeNonce) return;

      if (msg.type === "rei:ready") {
        const theme = readHostTheme();
        sendBridgeMessage(iframeRef.current, bridgeNonce, {
          type: "rei:theme",
          scheme: theme.scheme,
          tokens: theme.tokens,
        });
        sendBridgeMessage(iframeRef.current, bridgeNonce, {
          type: "rei:data",
          data: latestRef.current.dataModel,
          revision: latestRef.current.revision,
        });
        return;
      }

      if (msg.type === "rei:resize" && typeof msg.height === "number" && Number.isFinite(msg.height)) {
        const clamped = Math.max(300, Math.min(2400, Math.ceil(msg.height) + 12));
        setFrameHeight(clamped);
        return;
      }

      if (msg.type === "rei:error" && typeof msg.message === "string") {
        setRuntimeError(msg.message);
        return;
      }

      if (msg.type === "rei:open-link" && typeof msg.url === "string") {
        const url = msg.url.trim();
        const fileRef = parseFileUri(url);
        if (fileRef) {
          if (latestRef.current.onOpenFile) latestRef.current.onOpenFile(fileRef.fileId, fileRef.versionId);
          else window.location.assign(libraryHref(fileRef.fileId));
        } else if (url.startsWith("space:")) {
          latestRef.current.onNavigateSpace(url.slice("space:".length));
        } else if (url.startsWith("page:")) {
          latestRef.current.onNavigatePage(url.slice("page:".length));
        } else if (/^https?:\/\//i.test(url)) {
          window.open(url, "_blank", "noopener,noreferrer");
        }
        return;
      }

      if (msg.type === "rei:file") {
        const callId = typeof msg.callId === "string" ? msg.callId : "";
        if (!callId) return;
        const rawRef = typeof msg.ref === "string" ? msg.ref.trim() : "";
        const normalized =
          rawRef && !rawRef.includes(":") && /^[A-Za-z0-9_-]+$/.test(rawRef) ? `file:${rawRef}` : rawRef;
        const fileRef = parseFileUri(normalized);
        if (!fileRef) {
          sendBridgeMessage(iframeRef.current, bridgeNonce, {
            type: "rei:reply",
            callId,
            ok: false,
            error: "Invalid Library file reference.",
          });
          return;
        }
        try {
          const res = await fetch(libraryFileContentUrl(fileRef.fileId, fileRef.versionId, { thumbnail: true }), {
            credentials: "same-origin",
          });
          if (!res.ok) throw new Error(`Failed to load Library file (${res.status}).`);
          const contentLen = Number(res.headers.get("content-length") ?? "0");
          if (Number.isFinite(contentLen) && contentLen > CANVAS_BRIDGE_FILE_MAX_BYTES) {
            throw new Error("Library file exceeds 15 MiB Canvas bridge limit.");
          }
          const bytes = await res.arrayBuffer();
          if (bytes.byteLength > CANVAS_BRIDGE_FILE_MAX_BYTES) {
            throw new Error("Library file exceeds 15 MiB Canvas bridge limit.");
          }
          const mediaType = res.headers.get("content-type") || "application/octet-stream";
          const targetWin = iframeRef.current?.contentWindow;
          if (!targetWin) return;
          try {
            targetWin.postMessage(
              { type: "rei:reply", nonce: bridgeNonce, callId, ok: true, result: { bytes, mediaType } },
              "*",
              [bytes],
            );
          } catch {
            sendBridgeMessage(iframeRef.current, bridgeNonce, {
              type: "rei:reply",
              callId,
              ok: true,
              result: { bytes, mediaType },
            });
          }
        } catch (err) {
          sendBridgeMessage(iframeRef.current, bridgeNonce, {
            type: "rei:reply",
            callId,
            ok: false,
            error: err instanceof Error ? err.message : "Failed to load Library file.",
          });
        }
        return;
      }

      if (msg.type === "rei:mutate") {
        const callId = typeof msg.callId === "string" ? msg.callId : "";
        const op = msg.op as SpaceDataOpKind;
        const path = typeof msg.path === "string" ? msg.path : "";
        if (!["set", "toggle", "append", "remove"].includes(op) || !path.startsWith("/")) {
          if (callId) {
            sendBridgeMessage(iframeRef.current, bridgeNonce, {
              type: "rei:reply",
              callId,
              ok: false,
              error: "Invalid mutate operation.",
            });
          }
          return;
        }
        try {
          const revision = await latestRef.current.onMutate({
            op,
            path,
            value: msg.value,
            clearPath: typeof msg.clearPath === "string" ? msg.clearPath : undefined,
          });
          if (callId) {
            sendBridgeMessage(iframeRef.current, bridgeNonce, {
              type: "rei:reply",
              callId,
              ok: true,
              result: { revision },
            });
          }
        } catch (err) {
          if (callId) {
            sendBridgeMessage(iframeRef.current, bridgeNonce, {
              type: "rei:reply",
              callId,
              ok: false,
              error: err instanceof Error ? err.message : "Mutation failed.",
            });
          }
        }
        return;
      }

      if (msg.type === "rei:action") {
        const callId = typeof msg.callId === "string" ? msg.callId : "";
        const name = typeof msg.name === "string" ? msg.name.trim() : "";
        if (!name) {
          if (callId) {
            sendBridgeMessage(iframeRef.current, bridgeNonce, {
              type: "rei:reply",
              callId,
              ok: false,
              error: "Action name is required.",
            });
          }
          return;
        }
        const context =
          msg.context && typeof msg.context === "object" && !Array.isArray(msg.context)
            ? (msg.context as Record<string, unknown>)
            : {};
        try {
          await latestRef.current.onAction(name, context);
          if (callId) {
            sendBridgeMessage(iframeRef.current, bridgeNonce, {
              type: "rei:reply",
              callId,
              ok: true,
              result: { ok: true },
            });
          }
        } catch (err) {
          if (callId) {
            sendBridgeMessage(iframeRef.current, bridgeNonce, {
              type: "rei:reply",
              callId,
              ok: false,
              error: err instanceof Error ? err.message : "Action dispatch failed.",
            });
          }
        }
      }
    };

    const listener = (ev: MessageEvent) => {
      void onMessage(ev);
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [bridgeNonce]);

  return (
    <div className="flex flex-col gap-3">
      {runtimeError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Icon name="alert" size="sm" className="shrink-0" />
            <span className="truncate">Canvas script error: {runtimeError}</span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button type="button" size="xs" variant="outline" onClick={() => setShowFallback((v) => !v)}>
              {showFallback ? "Hide fallback" : "Show text fallback"}
            </Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setRuntimeError(null)}>
              Dismiss
            </Button>
          </div>
        </div>
      )}

      {showFallback ? (
        <div className="rounded-xl border bg-muted/30 p-4 text-sm whitespace-pre-wrap text-foreground">
          {fallback || "No fallback summary provided."}
        </div>
      ) : (
        <iframe
          ref={iframeRef}
          title={space.title}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          src={frameUrl}
          onLoad={() => {
            const theme = readHostTheme();
            sendBridgeMessage(iframeRef.current, bridgeNonce, {
              type: "rei:theme",
              scheme: theme.scheme,
              tokens: theme.tokens,
            });
            sendBridgeMessage(iframeRef.current, bridgeNonce, {
              type: "rei:data",
              data: dataModel,
              revision: space.revision,
            });
          }}
          style={{ height: `${frameHeight}px` }}
          className="w-full min-h-[300px] rounded-xl border bg-background"
        />
      )}
    </div>
  );
}
