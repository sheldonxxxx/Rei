import type { Device } from "@rei/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { type Api, describeError } from "../api/client.ts";

/** Polls the signed-in devices while mounted, so connected/lending state stays current. */
export function useDevices(api: Pick<Api, "getDevices">, pollMs = 5_000) {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [error, setError] = useState("");
  const alive = useRef(true);

  const reload = useCallback(async () => {
    if (typeof api.getDevices !== "function") return;
    try {
      const result = await api.getDevices();
      if (!alive.current) return;
      setDevices(result.devices);
      setError("");
    } catch (e) {
      if (alive.current) setError(describeError(e));
    }
  }, [api]);

  useEffect(() => {
    alive.current = true;
    void reload();
    if (pollMs <= 0) {
      return () => {
        alive.current = false;
      };
    }
    const refresh = () => {
      if (document.visibilityState !== "hidden") void reload();
    };
    const timer = window.setInterval(refresh, pollMs);
    const onVisible = () => {
      if (document.visibilityState === "visible") void reload();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      alive.current = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [reload, pollMs]);

  return { devices, error, reload };
}
