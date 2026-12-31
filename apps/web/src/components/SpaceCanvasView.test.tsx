import { SPACE_CANVAS_CDN_ORIGINS, type SpaceSummary } from "@rei/protocol";
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/test/render.tsx";
import { buildCanvasCsp, SpaceCanvasView } from "./SpaceCanvasView.tsx";

function canvasSpace(over: Partial<SpaceSummary> = {}): SpaceSummary {
  return {
    id: "spc_canvas",
    title: "Budget Calculator",
    description: "Split expenses",
    tags: ["finance"],
    status: "active",
    pinned: false,
    pinScheduleJson: null,
    viewKind: "canvas",
    canvasAllowCdn: false,
    canvasCdnHosts: [],
    revision: 2,
    lastViewedRevision: 2,
    hasUnreadChanges: false,
    taint: [],
    pairedAgentId: null,
    pairedSessionId: null,
    createdAt: 1000,
    updatedAt: 2000,
    trashedAt: null,
    ...over,
  };
}

function extractNonce(srcUrl: string): string {
  const url = new URL(srcUrl, "http://localhost");
  const nonce = url.searchParams.get("nonce");
  if (!nonce) throw new Error("Nonce not found in iframe src URL");
  return nonce;
}

describe("SpaceCanvasView", () => {
  it("renders sandboxed iframe pointing to /api/spaces/:id/canvas, updates src on allowCdn change, and preserves src on dataModel mutations", () => {
    expect(buildCanvasCsp(false)).toContain("script-src 'unsafe-inline';");
    expect(buildCanvasCsp(false)).toContain("connect-src 'none'");
    expect(buildCanvasCsp(false)).toContain("frame-ancestors 'self'");
    for (const origin of SPACE_CANVAS_CDN_ORIGINS) {
      expect(buildCanvasCsp(false)).not.toContain(origin);
      expect(buildCanvasCsp(true)).toContain(origin);
    }
    expect(buildCanvasCsp(true)).toContain("connect-src 'none'");

    const { rerender } = render(
      <SpaceCanvasView
        space={canvasSpace({ canvasAllowCdn: false, revision: 2 })}
        canvasHtml="<div>Calc</div>"
        dataModel={{ count: 1 }}
        fallback="Plain summary fallback"
        onMutate={async () => 3}
        onAction={async () => {}}
        onNavigateSpace={() => {}}
        onNavigatePage={() => {}}
      />,
    );

    const iframe = screen.getByTitle("Budget Calculator") as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(iframe.getAttribute("srcdoc")).toBeNull();
    const initialSrc = iframe.getAttribute("src") ?? "";
    expect(initialSrc).toMatch(/^\/api\/spaces\/spc_canvas\/canvas\?nonce=.+&k=.+&scheme=/);

    // dataModel / revision update must NOT change src or reload the iframe
    rerender(
      <SpaceCanvasView
        space={canvasSpace({ canvasAllowCdn: false, revision: 3 })}
        canvasHtml="<div>Calc</div>"
        dataModel={{ count: 2 }}
        fallback="Plain summary fallback"
        onMutate={async () => 4}
        onAction={async () => {}}
        onNavigateSpace={() => {}}
        onNavigatePage={() => {}}
      />,
    );
    expect(iframe.getAttribute("src")).toBe(initialSrc);

    // Toggling canvasAllowCdn mints a new src + cache key
    rerender(
      <SpaceCanvasView
        space={canvasSpace({ canvasAllowCdn: true, revision: 3 })}
        canvasHtml="<div>Calc</div>"
        dataModel={{ count: 2 }}
        fallback="Plain summary fallback"
        onMutate={async () => 4}
        onAction={async () => {}}
        onNavigateSpace={() => {}}
        onNavigatePage={() => {}}
      />,
    );
    expect(iframe.getAttribute("src")).not.toBe(initialSrc);
  });

  it("handles nonce-verified postMessage bridge (mutate, action, openLink, error fallback) and rejects wrong nonce/source", async () => {
    const onMutate = vi.fn().mockResolvedValue(3);
    const onAction = vi.fn().mockResolvedValue(undefined);
    const onNavigateSpace = vi.fn();
    const onNavigatePage = vi.fn();
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    try {
      render(
        <SpaceCanvasView
          space={canvasSpace()}
          canvasHtml="<div>Interactive</div>"
          dataModel={{ count: 1 }}
          fallback="Offline summary for Budget Calculator"
          onMutate={onMutate}
          onAction={onAction}
          onNavigateSpace={onNavigateSpace}
          onNavigatePage={onNavigatePage}
        />,
      );

      const iframe = screen.getByTitle("Budget Calculator") as HTMLIFrameElement;
      const nonce = extractNonce(iframe.getAttribute("src") ?? "");
      const contentWin = { postMessage: vi.fn() } as unknown as Window;
      Object.defineProperty(iframe, "contentWindow", { value: contentWin, configurable: true });
      const postFromIframe = (data: unknown, source: Window | null = contentWin) => {
        window.dispatchEvent(new MessageEvent("message", { data, source: source as MessageEventSource }));
      };

      // Spoofed wrong nonce or wrong source are ignored
      await act(async () => {
        postFromIframe({ type: "rei:mutate", nonce: "wrong", callId: "1", op: "set", path: "/x", value: 1 });
        postFromIframe({ type: "rei:mutate", nonce, callId: "1", op: "set", path: "/x", value: 1 }, window);
      });
      expect(onMutate).not.toHaveBeenCalled();

      // Valid mutate & action
      await act(async () => {
        postFromIframe({ type: "rei:mutate", nonce, callId: "c1", op: "set", path: "/count", value: 5 });
      });
      await waitFor(() =>
        expect(onMutate).toHaveBeenCalledWith({ op: "set", path: "/count", value: 5, clearPath: undefined }),
      );

      // An action counts only on the channel the page's bridge sent first; one posted by the page's own code, or on a
      // channel of its own, starts nothing.
      const [bridge, own] = [new MessageChannel(), new MessageChannel()];
      const sendPort = (port: MessagePort) =>
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { type: "rei:bridge", nonce },
            source: contentWin as unknown as MessageEventSource,
            ports: [port],
          }),
        );
      const action = { type: "rei:action", nonce, name: "recalc", context: { count: 5 } };
      sendPort(bridge.port2);
      sendPort(own.port2);
      await act(async () => {
        postFromIframe({ ...action, callId: "posted" });
        own.port1.postMessage({ ...action, callId: "own" });
      });
      const refused = (callId: string) => expect.objectContaining({ type: "rei:reply", callId, ok: false });
      await waitFor(() => expect(contentWin.postMessage).toHaveBeenCalledWith(refused("own"), "*"));
      expect(contentWin.postMessage).toHaveBeenCalledWith(refused("posted"), "*");
      expect(onAction).not.toHaveBeenCalled();
      bridge.port1.postMessage({ ...action, callId: "c2" });
      await waitFor(() => expect(onAction).toHaveBeenCalledWith("recalc", { count: 5 }));
      for (const port of [bridge.port1, own.port1]) port.close();

      // openLink filters unsafe schemes and routes internal links
      await act(async () => {
        postFromIframe({ type: "rei:open-link", nonce, url: "javascript:alert(1)" });
        postFromIframe({ type: "rei:open-link", nonce, url: "space:spc_other" });
        postFromIframe({ type: "rei:open-link", nonce, url: "page:pg_notes" });
        postFromIframe({ type: "rei:open-link", nonce, url: "https://example.com/docs" });
      });
      expect(onNavigateSpace).toHaveBeenCalledWith("spc_other");
      expect(onNavigatePage).toHaveBeenCalledWith("pg_notes");
      expect(openSpy).toHaveBeenCalledWith("https://example.com/docs", "_blank", "noopener,noreferrer");

      // Error displays alert + fallback view
      await act(async () => {
        postFromIframe({ type: "rei:error", nonce, message: "ReferenceError: boom" });
      });
      expect(screen.getByRole("alert").textContent).toContain("ReferenceError: boom");
      fireEvent.click(screen.getByRole("button", { name: "Show text fallback" }));
      expect(screen.getByText("Offline summary for Budget Calculator")).toBeTruthy();
    } finally {
      openSpy.mockRestore();
    }
  });

  it("handles rei:file and file: open-link messages for Library assets inside sandboxed Canvas", async () => {
    const onOpenFile = vi.fn();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    );

    try {
      render(
        <SpaceCanvasView
          space={canvasSpace()}
          canvasHtml='<img src="file:file_canvas_1" />'
          dataModel={{}}
          fallback="Canvas with Library image"
          onMutate={async () => 2}
          onAction={async () => {}}
          onNavigateSpace={() => {}}
          onNavigatePage={() => {}}
          onOpenFile={onOpenFile}
        />,
      );

      const iframe = screen.getByTitle("Budget Calculator") as HTMLIFrameElement;
      const nonce = extractNonce(iframe.getAttribute("src") ?? "");
      const postMessage = vi.fn();
      const contentWin = { postMessage } as unknown as Window;
      Object.defineProperty(iframe, "contentWindow", { value: contentWin, configurable: true });
      const postFromIframe = (data: unknown) => {
        window.dispatchEvent(
          new MessageEvent("message", { data, source: contentWin as unknown as MessageEventSource }),
        );
      };

      await act(async () => {
        postFromIframe({ type: "rei:open-link", nonce, url: "file:file_doc_1@ver_3" });
      });
      expect(onOpenFile).toHaveBeenCalledWith("file_doc_1", "ver_3");

      await act(async () => {
        postFromIframe({ type: "rei:file", nonce, callId: "f1", ref: "file:file_canvas_1" });
      });
      await waitFor(() =>
        expect(fetchSpy).toHaveBeenCalledWith("/api/files/file_canvas_1/content?thumbnail=1", {
          credentials: "same-origin",
        }),
      );
      await waitFor(() =>
        expect(postMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "rei:reply",
            nonce,
            callId: "f1",
            ok: true,
            result: expect.objectContaining({ mediaType: "image/png" }),
          }),
          "*",
          expect.anything(),
        ),
      );

      await act(async () => {
        postFromIframe({ type: "rei:file", nonce, callId: "f2", ref: "file:../bad" });
      });
      await waitFor(() =>
        expect(postMessage).toHaveBeenCalledWith(
          { type: "rei:reply", nonce, callId: "f2", ok: false, error: "Invalid Library file reference." },
          "*",
        ),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("shows the page again after the text, on Dismiss and when the agent has changed the Canvas", async () => {
    const view = (canvasHtml: string) => (
      <SpaceCanvasView
        space={canvasSpace()}
        canvasHtml={canvasHtml}
        dataModel={{}}
        fallback="Text instead"
        onMutate={async () => 3}
        onAction={async () => {}}
        onNavigateSpace={() => {}}
        onNavigatePage={() => {}}
      />
    );
    const { rerender } = render(view("<p>broken</p>"));
    const fail = async () => {
      const iframe = screen.getByTitle("Budget Calculator") as HTMLIFrameElement;
      const contentWin = { postMessage: vi.fn() } as unknown as Window;
      Object.defineProperty(iframe, "contentWindow", { value: contentWin, configurable: true });
      const data = { type: "rei:error", nonce: extractNonce(iframe.getAttribute("src") ?? ""), message: "boom" };
      await act(async () => {
        window.dispatchEvent(new MessageEvent("message", { data, source: contentWin as MessageEventSource }));
      });
      fireEvent.click(screen.getByRole("button", { name: "Show text fallback" }));
      expect(screen.queryByTitle("Budget Calculator")).toBeNull();
    };
    await fail();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.getByTitle("Budget Calculator")).toBeTruthy();

    await fail();
    rerender(view("<p>fixed</p>"));
    expect(screen.getByTitle("Budget Calculator")).toBeTruthy();
    expect(screen.queryByText("Text instead")).toBeNull();
  });
});
