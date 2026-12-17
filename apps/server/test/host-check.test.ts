import { CSRF_HEADER } from "@rei/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { allowedHostNames, hostAllowed } from "../src/http/host-check.ts";
import { startTestServer, type TestServer } from "./helpers/server.ts";

let server: TestServer | undefined;
afterEach(async () => {
  await server?.destroy();
  server = undefined;
});

describe("host check", () => {
  it("answers names public DNS cannot point here, and the configured ones", () => {
    const allowed = allowedHostNames("https://Rei.Example.ts.net", ["nas.example.com"]);
    for (const host of [
      "127.0.0.1",
      "192.168.1.20",
      "[::1]",
      "localhost",
      "app.localhost",
      "control",
      "mac-mini.local",
      "nas.lan",
      "rei.home.arpa",
      "rei.example.ts.net",
      "REI.EXAMPLE.TS.NET.",
      "nas.example.com",
      "",
    ]) {
      expect(hostAllowed(host, allowed), host).toBe(true);
    }
    for (const host of ["attacker.example", "127.0.0.1.nip.io", "local.attacker.example", "example.ts.net"]) {
      expect(hostAllowed(host, allowed), host).toBe(false);
    }
  });

  it("refuses a request whose Host is another domain, before the open sign-in routes", async () => {
    server = await startTestServer({ config: { allowedHosts: ["rei.lan"] } });
    const app = server.host.plane.app;
    const rebound = await app.request("http://attacker.example:8787/api/auth/state");
    expect(rebound.status).toBe(403);
    expect(((await rebound.json()) as { error: { code: string } }).error.code).toBe("host_not_allowed");
    const login = await app.request("http://attacker.example:8787/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
      body: JSON.stringify({ password: "anything at all" }),
    });
    expect(login.status).toBe(403);
    for (const origin of ["http://127.0.0.1:8787", "http://localhost:8787", "http://control:8787", "http://rei.lan"]) {
      expect((await app.request(`${origin}/api/auth/state`)).status, origin).toBe(200);
    }
  });
});
