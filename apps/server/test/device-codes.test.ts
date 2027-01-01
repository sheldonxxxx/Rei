// Sign-in by code (ADR 0035): a native device with no screen starts a code and polls; a signed-in client approves it.
import { afterEach, describe, expect, it } from "vitest";
import {
  DEVICE_CODE_INTERVAL_S,
  DEVICE_CODE_MAX_PENDING,
  DEVICE_CODE_TTL_MS,
  normalizeUserCode,
} from "../src/auth/service.ts";
import { startSignedIn, type TestServer } from "./helpers/server.ts";

let server: TestServer | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

const json = { "content-type": "application/json" };
const linux = { ...json, "x-rei-client": "linux/3" };

async function start(s: TestServer, label = "homeserver", headers: Record<string, string> = linux) {
  const res = await s.host.plane.app.request("/api/auth/device-codes", {
    method: "POST",
    headers,
    body: JSON.stringify({ deviceLabel: label }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function poll(s: TestServer, deviceCode: string) {
  const res = await s.host.plane.app.request("/api/auth/device-codes/token", {
    method: "POST",
    headers: linux,
    body: JSON.stringify({ deviceCode }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** Waits one polling interval on the server's clock. */
const wait = (s: TestServer, seconds = DEVICE_CODE_INTERVAL_S) => s.clock.advance(seconds * 1000);

describe("sign-in by code", () => {
  it("reads typed codes leniently", () => {
    expect(normalizeUserCode("abcd-efgh")).toBe("ABCDEFGH");
    expect(normalizeUserCode(" o1il 2345 ")).toBe("01112345");
    expect(normalizeUserCode("ABCD-EFG")).toBeUndefined();
    expect(normalizeUserCode("ABCD-EFGU")).toBeUndefined();
  });

  it("hands the approved device its credential once, under the name the owner chose", async () => {
    server = await startSignedIn();
    const started = await start(server);
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({ expiresIn: DEVICE_CODE_TTL_MS / 1000, interval: DEVICE_CODE_INTERVAL_S });
    const userCode = started.body.userCode as string;
    const deviceCode = started.body.deviceCode as string;
    expect(userCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);

    expect((await poll(server, deviceCode)).body).toMatchObject({ error: { code: "authorization_pending" } });

    const lookup = await server.client.get(`/api/auth/device-codes/${userCode.toLowerCase()}`);
    expect(lookup.status).toBe(200);
    expect(lookup.body).toMatchObject({ label: "homeserver", kind: "linux" });

    const approve = await server.client.post(`/api/auth/device-codes/${userCode}/approve`, { label: "Basement box" });
    expect(approve.status).toBe(200);
    // Approved codes cannot be looked up or approved again.
    expect((await server.client.get(`/api/auth/device-codes/${userCode}`)).status).toBe(404);

    wait(server);
    const signedIn = await poll(server, deviceCode);
    expect(signedIn.status).toBe(200);
    expect(signedIn.body).toMatchObject({ ok: true });
    const token = signedIn.body.token as string;
    expect(token.length).toBeGreaterThan(20);

    // The credential works as a native bearer and names the device.
    const devices = await server.host.plane.app.request("/api/devices", {
      headers: { authorization: `Bearer ${token}`, "x-rei-client": "linux/3" },
    });
    const list = (
      (await devices.json()) as { devices: { id: string; label: string; kind: string; current: boolean }[] }
    ).devices;
    expect(list.find((d) => d.current)).toMatchObject({ label: "Basement box", kind: "linux" });

    // Once handed over, the code is gone.
    wait(server);
    expect((await poll(server, deviceCode)).body).toMatchObject({ error: { code: "expired" } });
  });

  it("asks a device that polls too fast to slow down", async () => {
    server = await startSignedIn();
    const { deviceCode } = (await start(server)).body as { deviceCode: string };
    expect((await poll(server, deviceCode)).body).toMatchObject({ error: { code: "authorization_pending" } });
    wait(server, 1);
    expect((await poll(server, deviceCode)).body).toMatchObject({ error: { code: "slow_down" } });
    wait(server, DEVICE_CODE_INTERVAL_S + 5);
    expect((await poll(server, deviceCode)).body).toMatchObject({ error: { code: "authorization_pending" } });
  });

  it("refuses a denied device and forgets an expired code", async () => {
    server = await startSignedIn();
    const denied = (await start(server)).body as { deviceCode: string; userCode: string };
    expect((await server.client.post(`/api/auth/device-codes/${denied.userCode}/deny`, {})).status).toBe(200);
    expect((await poll(server, denied.deviceCode)).body).toMatchObject({ error: { code: "denied" } });
    wait(server);
    expect((await poll(server, denied.deviceCode)).body).toMatchObject({ error: { code: "expired" } });

    const late = (await start(server)).body as { deviceCode: string; userCode: string };
    server.clock.advance(DEVICE_CODE_TTL_MS);
    expect((await server.client.get(`/api/auth/device-codes/${late.userCode}`)).status).toBe(404);
    expect((await poll(server, late.deviceCode)).body).toMatchObject({ error: { code: "expired" } });
    expect((await poll(server, "not-a-code")).body).toMatchObject({ error: { code: "expired" } });
  });

  it("is for native apps only, and limits waiting devices and wrong codes", async () => {
    server = await startSignedIn();
    const browser = await start(server, "x", { ...json, "x-rei": "1" });
    expect(browser.status).toBe(403);
    expect(browser.body).toMatchObject({ error: { code: "native_only" } });

    for (let i = 0; i < DEVICE_CODE_MAX_PENDING; i++) expect((await start(server)).status).toBe(200);
    expect((await start(server)).body).toMatchObject({ error: { code: "rate_limited" } });

    for (let i = 0; i < 5; i++) expect((await server.client.get("/api/auth/device-codes/ZZZZ-ZZZZ")).status).toBe(404);
    expect((await server.client.get("/api/auth/device-codes/ZZZZ-ZZZZ")).body).toMatchObject({
      error: { code: "rate_limited" },
    });
  });

  it("needs a signed-in client to look up, approve or deny", async () => {
    server = await startSignedIn();
    const { userCode } = (await start(server)).body as { userCode: string };
    for (const [method, path] of [
      ["GET", `/api/auth/device-codes/${userCode}`],
      ["POST", `/api/auth/device-codes/${userCode}/approve`],
      ["POST", `/api/auth/device-codes/${userCode}/deny`],
    ] as const) {
      const res = await server.host.plane.app.request(path, {
        method,
        headers: linux,
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      expect(res.status).toBe(401);
    }
  });

  it("never logs codes, credentials or labels", async () => {
    server = await startSignedIn();
    const started = (await start(server, "secret-label")).body as { deviceCode: string; userCode: string };
    await server.client.post(`/api/auth/device-codes/${started.userCode}/approve`, {});
    const signedIn = await poll(server, started.deviceCode);
    const logged = server.logs.join("\n");
    for (const secret of [started.deviceCode, started.userCode, signedIn.body.token as string, "secret-label"])
      expect(logged).not.toContain(secret);
  });

  it("keeps the limit when many devices ask at the same moment", async () => {
    server = await startSignedIn();
    const device = { label: "homeserver", kind: "linux" as const };
    const asked = await Promise.allSettled(
      Array.from({ length: 30 }, () => server!.host.plane.auth.startDeviceCode(device)),
    );
    expect(asked.filter((r) => r.status === "fulfilled")).toHaveLength(DEVICE_CODE_MAX_PENDING);
  });
});
