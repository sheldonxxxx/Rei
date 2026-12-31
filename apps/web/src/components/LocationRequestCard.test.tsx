import type { LocationRequest } from "@rei/protocol";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocationRequestCard } from "./LocationRequestCard.tsx";

const BASE_REQ: LocationRequest = {
  id: "loc_1",
  sessionId: "ses_1",
  runId: "run_1",
  callId: "call_1",
  purpose: "Find coffee shops nearby",
  precision: "fine",
  autoFulfill: false,
  status: "pending",
  createdAt: 1700000000000,
  resolvedAt: null,
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("LocationRequestCard", () => {
  it("shares once with fine coordinates when clicked", async () => {
    Object.defineProperty(navigator, "geolocation", {
      configurable: true,
      value: {
        getCurrentPosition: vi.fn((ok: PositionCallback) =>
          ok({
            coords: { latitude: 35.658034, longitude: 139.701636, accuracy: 20 } as GeolocationCoordinates,
            timestamp: 1700000001000,
          } as GeolocationPosition),
        ),
      },
    });
    const onResolve = vi.fn(async () => undefined);
    render(<LocationRequestCard request={BASE_REQ} onResolve={onResolve} />);

    expect(screen.getByText("Find coffee shops nearby")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Share once" }));

    await waitFor(() =>
      expect(onResolve).toHaveBeenCalledWith("loc_1", {
        decision: "allow_once",
        location: {
          latitude: 35.658034,
          longitude: 139.701636,
          accuracyMeters: 20,
          capturedAt: 1700000001000,
          precision: "fine",
        },
      }),
    );
  });

  it("denies without reading geolocation", async () => {
    const getCurrentPosition = vi.fn();
    Object.defineProperty(navigator, "geolocation", {
      configurable: true,
      value: { getCurrentPosition },
    });
    const onResolve = vi.fn(async () => undefined);
    render(<LocationRequestCard request={{ ...BASE_REQ, id: "loc_2" }} onResolve={onResolve} />);

    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    await waitFor(() => expect(onResolve).toHaveBeenCalledWith("loc_2", { decision: "deny" }));
    expect(getCurrentPosition).not.toHaveBeenCalled();
  });

  it("auto-fulfills when autoFulfill is true, tab is visible, and permission is granted", async () => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    Object.defineProperty(navigator, "permissions", {
      configurable: true,
      value: { query: vi.fn(async () => ({ state: "granted" })) },
    });
    Object.defineProperty(navigator, "geolocation", {
      configurable: true,
      value: {
        getCurrentPosition: vi.fn((ok: PositionCallback) =>
          ok({
            coords: { latitude: 35.66, longitude: 139.7, accuracy: 15 } as GeolocationCoordinates,
            timestamp: 1700000002000,
          } as GeolocationPosition),
        ),
      },
    });
    const onResolve = vi.fn(async () => undefined);
    render(<LocationRequestCard request={{ ...BASE_REQ, id: "loc_auto", autoFulfill: true }} onResolve={onResolve} />);

    await waitFor(() =>
      expect(onResolve).toHaveBeenCalledWith("loc_auto", {
        decision: "allow_once",
        location: {
          latitude: 35.66,
          longitude: 139.7,
          accuracyMeters: 15,
          capturedAt: 1700000002000,
          precision: "fine",
        },
      }),
    );
  });
});

describe("LocationRequestCard: sharing by itself", () => {
  const point = {
    coords: { latitude: 35.66, longitude: 139.7, accuracy: 15 },
    timestamp: 1700000002000,
  } as GeolocationPosition;

  /** A browser that already allows location; `found` answers the lookup when the test says so. */
  function slowLocation() {
    const waiting: PositionCallback[] = [];
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    Object.defineProperty(navigator, "permissions", {
      configurable: true,
      value: { query: vi.fn(async () => ({ state: "granted" })) },
    });
    const getCurrentPosition = vi.fn((ok: PositionCallback) => void waiting.push(ok));
    const found = () =>
      act(async () => {
        for (const ok of waiting.splice(0)) ok(point);
      });
    Object.defineProperty(navigator, "geolocation", { configurable: true, value: { getCurrentPosition } });
    return { getCurrentPosition, found };
  }

  it("still sends the location when the chat was drawn again meanwhile, through the newest handler", async () => {
    const { getCurrentPosition, found } = slowLocation();
    const request = { ...BASE_REQ, id: "loc_redraw", autoFulfill: true };
    const first = vi.fn(async () => undefined);
    const second = vi.fn(async () => undefined);
    const { rerender } = render(<LocationRequestCard request={request} onResolve={first} />);
    expect(await screen.findByRole("button", { name: "Getting location…" })).toBeTruthy();
    rerender(<LocationRequestCard request={{ ...request }} onResolve={second} />);
    await found();
    expect(second).toHaveBeenCalledWith("loc_redraw", expect.objectContaining({ decision: "allow_once" }));
    expect(first).not.toHaveBeenCalled();
    expect(getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Share once" }).disabled).toBe(false);
  });

  it("tries again when the chat was left before the location was found", async () => {
    const { getCurrentPosition, found } = slowLocation();
    const request = { ...BASE_REQ, id: "loc_left", autoFulfill: true };
    const onResolve = vi.fn(async () => undefined);
    const left = render(<LocationRequestCard request={request} onResolve={onResolve} />);
    await waitFor(() => expect(getCurrentPosition).toHaveBeenCalledTimes(1));
    left.unmount();
    await found();
    expect(onResolve).not.toHaveBeenCalled();

    render(<LocationRequestCard request={request} onResolve={onResolve} />);
    await waitFor(() => expect(getCurrentPosition).toHaveBeenCalledTimes(2));
    await found();
    expect(onResolve).toHaveBeenCalledTimes(1);
  });
});

describe("LocationRequestCard: when the browser gives no location", () => {
  it.each([
    [1, "Location permission was denied."],
    [2, "Could not get your location."],
    [3, "Timed out waiting for location."],
  ])("says why (code %i)", async (code, sentence) => {
    const error = { code, PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3, message: "" };
    Object.defineProperty(navigator, "geolocation", {
      configurable: true,
      value: { getCurrentPosition: (_ok: unknown, fail: (e: unknown) => void) => fail(error) },
    });
    const onResolve = vi.fn();
    render(<LocationRequestCard request={BASE_REQ} onResolve={onResolve} />);
    fireEvent.click(screen.getByRole("button", { name: "Share once" }));
    expect(await screen.findByText(sentence)).toBeTruthy();
    expect(onResolve).not.toHaveBeenCalled();
  });
});
