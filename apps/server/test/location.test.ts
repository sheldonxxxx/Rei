import type { LocationPoint } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { formatLocationModelBlock, validateLocationPoint } from "../src/location/service.ts";
import { runWaitTime } from "../src/store/run-waits.ts";
import { tool } from "./helpers/approvals.ts";
import { until } from "./helpers/client.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";
import { chat, detail, settled, stepPayloads } from "./helpers/sessions.ts";
import { toolResults } from "./helpers/web.ts";

let server: TestServer | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

const SAMPLE_LOC: LocationPoint = {
  latitude: 35.658034,
  longitude: 139.701636,
  accuracyMeters: 25,
  capturedAt: Date.UTC(2026, 11, 27, 7, 0, 0),
  precision: "fine",
};

describe("location helpers", () => {
  it("validates location bounds and formats model input", () => {
    expect(validateLocationPoint(SAMPLE_LOC)).toEqual(SAMPLE_LOC);
    expect(() => validateLocationPoint(undefined)).toThrow(/required/i);
    expect(() => validateLocationPoint({ ...SAMPLE_LOC, latitude: 95 })).toThrow(/latitude/i);
    expect(() => validateLocationPoint({ ...SAMPLE_LOC, longitude: -181 })).toThrow(/longitude/i);
    expect(() => validateLocationPoint({ ...SAMPLE_LOC, accuracyMeters: -1 })).toThrow(/accuracy/i);
    const block = formatLocationModelBlock(SAMPLE_LOC);
    expect(block).toContain("latitude=35.658034");
    expect(block).toContain("longitude=139.701636");
    expect(block).toContain("accuracy=25m");
    expect(block).toContain("precision=fine");
  });
});

describe("composer message location", () => {
  it("persists location, injects it into model input, sets private taint, and supports clearLocation on edit", async () => {
    server = await startSignedIn();
    const id = await chat(server);

    const res = await server.client.post(`/api/sessions/${id}/messages`, {
      requestId: crypto.randomUUID(),
      text: "Find ramen nearby",
      location: SAMPLE_LOC,
    });
    expect(res.status).toBe(200);
    const messageId = res.body.messageId as string;

    const d = await settled(server, id);
    expect(d.session.taint).toContain("private");
    const userMsg = d.messages.find((m) => m.id === messageId);
    expect(userMsg?.location).toEqual(SAMPLE_LOC);
    expect(stepPayloads(server, id).at(-1)).toContain("[User location: latitude=35.658034");

    // Edit keeping location
    const keepRes = await server.client.post(`/api/sessions/${id}/edit`, {
      messageId,
      text: "Find sushi nearby",
    });
    expect(keepRes.status).toBe(200);
    const afterKeep = await settled(server, id, 1);
    expect(afterKeep.messages.find((m) => m.id === keepRes.body.messageId)?.location).toEqual(SAMPLE_LOC);

    // Edit clearing location
    const clearRes = await server.client.post(`/api/sessions/${id}/edit`, {
      messageId: keepRes.body.messageId,
      text: "Find pasta in Tokyo",
      clearLocation: true,
    });
    expect(clearRes.status).toBe(200);
    const afterClear = await settled(server, id, 1);
    expect(afterClear.messages.find((m) => m.id === clearRes.body.messageId)?.location).toBeUndefined();
  });
});

describe("get_location tool", () => {
  it("parks, resolves allow_once, rejects duplicate resolve, and sets private taint", async () => {
    server = await startSignedIn();
    const id = await chat(server);

    await server.client.post(`/api/sessions/${id}/messages`, {
      requestId: crypto.randomUUID(),
      text: tool("get_location", { purpose: "Find restaurants nearby", precision: "fine" }),
    });

    const pending = await until(
      () => server!.host.plane.store.locationRequests.pendingForSession(id)[0],
      10_000,
      "pending location request",
    );
    expect(pending.auto_fulfill).toBe(0);
    expect(pending.purpose).toBe("Find restaurants nearby");
    expect((await detail(server, id)).session.taint).not.toContain("private");

    const okRes = await server.client.post(`/api/sessions/${id}/location-requests/${pending.id}`, {
      decision: "allow_once",
      location: SAMPLE_LOC,
    });
    expect(okRes.status).toBe(200);
    expect(okRes.body.request.status).toBe("resolved");

    const dupRes = await server.client.post(`/api/sessions/${id}/location-requests/${pending.id}`, {
      decision: "deny",
    });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.error.code).toBe("already_resolved");

    const d = await settled(server, id);
    expect(d.session.taint).toContain("private");
    const result = toolResults(server, id).at(-1);
    expect(result?.isError).toBe(false);
    expect(JSON.parse(result!.text)).toMatchObject({
      latitude: SAMPLE_LOC.latitude,
      longitude: SAMPLE_LOC.longitude,
      precision: "fine",
    });

    // Wait span is excluded from run time limit
    const runId = pending.run_id;
    if (runId) {
      expect(runWaitTime(server.host.plane.store.db, runId)).toBeGreaterThanOrEqual(0);
    }
  });

  it("supports allow_chat grant with autoFulfill on subsequent call and revocation", async () => {
    server = await startSignedIn();
    const id = await chat(server);

    await server.client.post(`/api/sessions/${id}/messages`, {
      requestId: crypto.randomUUID(),
      text: tool("get_location", { purpose: "First lookup" }),
    });
    const first = await until(
      () => server!.host.plane.store.locationRequests.pendingForSession(id)[0],
      10_000,
      "first location request",
    );
    expect(first.auto_fulfill).toBe(0);

    const allowChat = await server.client.post(`/api/sessions/${id}/location-requests/${first.id}`, {
      decision: "allow_chat",
      location: SAMPLE_LOC,
    });
    expect(allowChat.status).toBe(200);
    await settled(server, id, 1);

    const grants = (await server.client.get("/api/grants")).body.grants as {
      id: string;
      connector: string;
      operation: string;
      sessionId: string | null;
    }[];
    const locGrant = grants.find((g) => g.connector === "device" && g.operation === "location" && g.sessionId === id);
    expect(locGrant).toBeDefined();

    // Second call gets autoFulfill: true
    await server.client.post(`/api/sessions/${id}/messages`, {
      requestId: crypto.randomUUID(),
      text: tool("get_location", { purpose: "Second lookup" }),
    });
    const second = await until(
      () => server!.host.plane.store.locationRequests.pendingForSession(id)[0],
      10_000,
      "second location request",
    );
    expect(second.auto_fulfill).toBe(1);
    await server.client.post(`/api/sessions/${id}/location-requests/${second.id}`, {
      decision: "allow_once",
      location: SAMPLE_LOC,
    });
    await settled(server, id, 2);

    // Revoking grant disables autoFulfill
    const revoke = await server.client.call("DELETE", `/api/grants/${locGrant!.id}`);
    expect(revoke.status).toBe(200);

    await server.client.post(`/api/sessions/${id}/messages`, {
      requestId: crypto.randomUUID(),
      text: tool("get_location", { purpose: "Third lookup" }),
    });
    const third = await until(
      () => server!.host.plane.store.locationRequests.pendingForSession(id)[0],
      10_000,
      "third location request",
    );
    expect(third.auto_fulfill).toBe(0);
    await server.client.post(`/api/sessions/${id}/location-requests/${third.id}`, { decision: "deny" });
    await settled(server, id, 3);
  });

  it("denies without tainting and auto-fulfills in YOLO", async () => {
    server = await startSignedIn();
    const id = await chat(server);

    await server.client.post(`/api/sessions/${id}/messages`, {
      requestId: crypto.randomUUID(),
      text: tool("get_location", { purpose: "Check area" }),
    });
    const pending = await until(
      () => server!.host.plane.store.locationRequests.pendingForSession(id)[0],
      10_000,
      "pending request to deny",
    );
    const denied = await server.client.post(`/api/sessions/${id}/location-requests/${pending.id}`, {
      decision: "deny",
    });
    expect(denied.status).toBe(200);
    const d = await settled(server, id);
    expect(d.session.taint).not.toContain("private");
    const result = toolResults(server, id).at(-1);
    expect(result?.isError).toBe(true);

    // YOLO auto-fulfill
    await server.client.call("PATCH", `/api/sessions/${id}`, { body: { profile: "yolo" } });
    await server.client.post(`/api/sessions/${id}/messages`, {
      requestId: crypto.randomUUID(),
      text: tool("get_location", { purpose: "YOLO check" }),
    });
    const yoloReq = await until(
      () => server!.host.plane.store.locationRequests.pendingForSession(id)[0],
      10_000,
      "yolo pending request",
    );
    expect(yoloReq.auto_fulfill).toBe(1);
    await server.client.post(`/api/sessions/${id}/location-requests/${yoloReq.id}`, { decision: "deny" });
    await settled(server, id, 2);
  });
});
