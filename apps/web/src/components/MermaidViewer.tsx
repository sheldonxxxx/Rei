import type { PointerEvent } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { IconButton } from "./IconButton.tsx";

const MIN_ZOOM = 1;
const MAX_ZOOM = 8;
const STEP = 1.25;

interface Box {
  /** The stage's layout size. */
  width: number;
  height: number;
  /** The diagram's height at the stage's width, before any transform. */
  diagram: number;
  /** The scale at which the whole diagram fits the stage; 100% in the toolbar. */
  fit: number;
}

interface View {
  /** A multiple of the fit scale. */
  zoom: number;
  x: number;
  y: number;
}

const round = (value: number) => Math.round(value * 1000) / 1000;
const span = (a: { x: number; y: number }, b: { x: number; y: number }) =>
  Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));

/**
 * A diagram in a viewer: it fits the stage at 100%, and zooms (buttons, ctrl/⌘ + wheel or a pinch) and pans (drag,
 * wheel, arrow keys). The transform sits on a canvas whose layout size never changes, so its natural height stays
 * measurable and a short diagram stays centred while a large one can be explored.
 */
export function MermaidViewer({ svg }: { svg: string }) {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const box = useRef<Box>({ width: 0, height: 0, diagram: 0, fit: 1 });
  const [view, setView] = useState<View>({ zoom: 1, x: 0, y: 0 });
  const current = useRef(view);
  const drag = useRef<{ pointerId: number; x: number; y: number; ox: number; oy: number } | null>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ distance: number; x: number; y: number; ox: number; oy: number; zoom: number } | null>(null);

  const commit = useCallback((next: View) => {
    const rounded = { zoom: next.zoom, x: round(next.x), y: round(next.y) };
    current.current = rounded;
    setView(rounded);
  }, []);

  /** A view kept inside the stage: centred while the diagram is smaller, edge-to-edge when it is larger. */
  const clamp = useCallback((x: number, y: number, zoom: number): View => {
    const d = box.current;
    const width = d.width * d.fit * zoom;
    const height = d.diagram * d.fit * zoom;
    return {
      zoom,
      x: width <= d.width ? (d.width - width) / 2 : Math.min(0, Math.max(d.width - width, x)),
      y: height <= d.height ? (d.height - height) / 2 : Math.min(0, Math.max(d.height - height, y)),
    };
  }, []);

  const fitView = useCallback(() => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    const diagram = canvas.offsetHeight;
    if (!width || !height || !diagram) {
      commit({ zoom: 1, x: 0, y: 0 });
      return;
    }
    const fit = Math.min(1, height / diagram);
    box.current = { width, height, diagram, fit };
    commit(clamp((width - width * fit) / 2, (height - diagram * fit) / 2, 1));
  }, [clamp, commit]);

  /** Zooms by `factor` while keeping the stage point (`px`, `py`) under the pointer, or the stage centre in view. */
  const zoomAt = useCallback(
    (factor: number, px: number, py: number) => {
      const start = current.current;
      const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, start.zoom * factor));
      if (zoom === start.zoom) return;
      const ratio = zoom / start.zoom;
      commit(clamp(px - (px - start.x) * ratio, py - (py - start.y) * ratio, zoom));
    },
    [clamp, commit],
  );

  const panBy = useCallback(
    (dx: number, dy: number) => {
      const start = current.current;
      commit(clamp(start.x + dx, start.y + dy, start.zoom));
    },
    [clamp, commit],
  );

  // Fit when the diagram or the stage changes size (a resize, a loaded web font, a new diagram).
  useLayoutEffect(() => {
    fitView();
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas) return;
    const observer = new ResizeObserver(fitView);
    observer.observe(stage);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [fitView]);

  // A native listener: React's wheel handler is passive, and the browser's own zoom must not take over.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = stage.getBoundingClientRect();
      if (event.ctrlKey || event.metaKey) {
        zoomAt(Math.exp(-event.deltaY * 0.0025), event.clientX - rect.left, event.clientY - rect.top);
      } else {
        panBy(-event.deltaX, -event.deltaY);
      }
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [panBy, zoomAt]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as Element).closest("[data-viewer-toolbar]")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.current.size === 1) {
      drag.current = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        ox: current.current.x,
        oy: current.current.y,
      };
      pinch.current = null;
      return;
    }
    if (pointers.current.size === 2) {
      const [a, b] = Array.from(pointers.current.values());
      const stage = stageRef.current;
      if (!a || !b || !stage) return;
      const rect = stage.getBoundingClientRect();
      pinch.current = {
        distance: span(a, b),
        x: (a.x + b.x) / 2 - rect.left,
        y: (a.y + b.y) / 2 - rect.top,
        ox: current.current.x,
        oy: current.current.y,
        zoom: current.current.zoom,
      };
      drag.current = null;
    }
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(event.pointerId)) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const start = pinch.current;
    if (start && pointers.current.size === 2) {
      const [a, b] = Array.from(pointers.current.values());
      const stage = stageRef.current;
      if (!a || !b || !stage) return;
      const rect = stage.getBoundingClientRect();
      const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, (start.zoom * span(a, b)) / start.distance));
      const ratio = zoom / start.zoom;
      const x = (a.x + b.x) / 2 - rect.left;
      const y = (a.y + b.y) / 2 - rect.top;
      commit(clamp(x - (start.x - start.ox) * ratio, y - (start.y - start.oy) * ratio, zoom));
      return;
    }
    const dragStart = drag.current;
    if (!dragStart || dragStart.pointerId !== event.pointerId) return;
    commit(
      clamp(
        dragStart.ox + (event.clientX - dragStart.x),
        dragStart.oy + (event.clientY - dragStart.y),
        current.current.zoom,
      ),
    );
  };

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(event.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    const [remaining] = pointers.current.entries();
    drag.current =
      pointers.current.size === 1 && remaining
        ? {
            pointerId: remaining[0],
            x: remaining[1].x,
            y: remaining[1].y,
            ox: current.current.x,
            oy: current.current.y,
          }
        : null;
  };

  // The viewer owns the arrow keys and +/- while it is open; the dialog still handles Escape.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
      const d = box.current;
      const distance = event.shiftKey ? 120 : 48;
      switch (event.key) {
        case "ArrowLeft":
          panBy(distance, 0);
          break;
        case "ArrowRight":
          panBy(-distance, 0);
          break;
        case "ArrowUp":
          panBy(0, distance);
          break;
        case "ArrowDown":
          panBy(0, -distance);
          break;
        case "+":
        case "=":
          zoomAt(STEP, d.width / 2, d.height / 2);
          break;
        case "-":
        case "_":
          zoomAt(1 / STEP, d.width / 2, d.height / 2);
          break;
        case "0":
          fitView();
          break;
        default:
          return;
      }
      event.preventDefault();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [fitView, panBy, zoomAt]);

  const percent = Math.round(view.zoom * 100);
  const centre = () => [box.current.width / 2, box.current.height / 2] as const;

  return (
    <div
      ref={stageRef}
      className="mermaid-viewer relative min-h-0 flex-1 touch-none cursor-grab overflow-hidden bg-card select-none active:cursor-grabbing"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
    >
      <div
        ref={canvasRef}
        className="mermaid-viewer-canvas w-full origin-top-left"
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom * box.current.fit})` }}
        aria-hidden="true"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: Mermaid's strict security level sanitizes the SVG it returns.
        dangerouslySetInnerHTML={{ __html: svg }}
      />
      <div
        className="absolute bottom-[calc(12px+var(--safe-b))] left-1/2 flex -translate-x-1/2 items-center gap-0.5 rounded-2xl border bg-popover p-1 shadow-xl"
        role="toolbar"
        aria-label="Diagram zoom"
        data-viewer-toolbar=""
      >
        <IconButton
          icon="minus"
          label="Zoom out"
          className="text-muted-foreground"
          disabled={view.zoom <= MIN_ZOOM}
          onClick={() => zoomAt(1 / STEP, ...centre())}
        />
        <span className="min-w-11 text-center text-xs text-muted-foreground tabular-nums" aria-live="polite">
          {percent}%
        </span>
        <IconButton
          icon="plus"
          label="Zoom in"
          className="text-muted-foreground"
          disabled={view.zoom >= MAX_ZOOM}
          onClick={() => zoomAt(STEP, ...centre())}
        />
        <span className="mx-0.5 h-5 w-px bg-border" aria-hidden="true" />
        <IconButton icon="reload" label="Fit to view" className="text-muted-foreground" onClick={fitView} />
      </div>
    </div>
  );
}
