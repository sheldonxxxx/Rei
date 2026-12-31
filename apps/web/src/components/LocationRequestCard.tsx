import type { LocationPoint, LocationRequest, ResolveLocationRequest } from "@rei/protocol";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/primitives/button.tsx";
import { Card, CardContent } from "@/components/primitives/card.tsx";
import { cn } from "@/lib/utils.ts";
import { describeError } from "../api/client.ts";
import { getBrowserLocation, queryGeolocationPermission } from "../lib/location.ts";
import { HEAD, NEEDS_YOU, SUMMARY } from "./approvalStyles.ts";
import { Icon } from "./Icon.tsx";
import { InlineAlert } from "./InlineAlert.tsx";

interface Props {
  request: LocationRequest;
  onResolve: (requestId: string, body: ResolveLocationRequest) => Promise<void>;
}

const attemptedAutoFulfill = new Set<string>();

export function LocationRequestCard({ request, onResolve }: Props) {
  const [approximate, setApproximate] = useState(request.precision === "coarse");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  // Read when the location is ready, so a new handler from a redraw of the chat never restarts the request.
  const resolve = useRef(onResolve);
  resolve.current = onResolve;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Auto-fulfill only when permitted for this chat/YOLO, tab is visible, and browser permission is already granted.
  useEffect(() => {
    if (!request.autoFulfill || request.status !== "pending") return;
    if (attemptedAutoFulfill.has(request.id)) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;

    let cancelled = false;
    let sent = false;
    void (async () => {
      const state = await queryGeolocationPermission();
      if (cancelled || state !== "granted") return;
      attemptedAutoFulfill.add(request.id);
      if (mounted.current) setBusy(true);
      try {
        const location = await getBrowserLocation(request.precision);
        if (cancelled) return;
        sent = true;
        await resolve.current(request.id, { decision: "allow_once", location });
      } catch (e) {
        if ((!cancelled || sent) && mounted.current) setError(describeError(e));
      } finally {
        if ((!cancelled || sent) && mounted.current) setBusy(false);
      }
    })();

    return () => {
      cancelled = true;
      if (sent) return;
      // Stopped before anything was sent (the chat was closed, or the request changed): the next look may try again.
      if (attemptedAutoFulfill.delete(request.id)) setBusy(false);
    };
  }, [request.autoFulfill, request.id, request.precision, request.status]);

  async function share(decision: "allow_once" | "allow_chat") {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const location: LocationPoint = await getBrowserLocation(approximate ? "coarse" : "fine");
      await onResolve(request.id, { decision, location });
    } catch (e) {
      if (mounted.current) setError(describeError(e));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function deny() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onResolve(request.id, { decision: "deny" });
    } catch (e) {
      if (mounted.current) setError(describeError(e));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <Card className={cn("mx-auto mb-2.5 w-[calc(100%-2rem)] max-w-(--col)", NEEDS_YOU)}>
      <CardContent className="flex flex-col gap-2.5 p-3.5">
        <div className={HEAD}>
          <Icon name="mapPin" size="sm" />
          <span>Location requested</span>
        </div>
        <p className={SUMMARY}>{request.purpose}</p>
        <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={approximate}
            disabled={busy}
            onChange={(e) => setApproximate(e.target.checked)}
          />
          <span>Approximate (~1 km)</span>
        </label>
        {error && <InlineAlert>{error}</InlineAlert>}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" disabled={busy} onClick={() => void share("allow_once")}>
            {busy ? "Getting location…" : "Share once"}
          </Button>
          <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => void share("allow_chat")}>
            For this chat
          </Button>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void deny()}>
            Deny
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
