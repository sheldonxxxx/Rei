import { describe, expect, it } from "vitest";
import type { NetworkEntry } from "../src/browser/driver.ts";
import {
  isSensitiveKey,
  MAX_CACHED_SECRETS,
  REDACTED,
  redactConsoleEntry,
  redactNetworkEntry,
  SecretRedactor,
} from "../src/browser/redaction.ts";

describe("SecretRedactor", () => {
  it("recognizes sensitive header, query and field names", () => {
    for (const key of [
      "authorization",
      "Proxy-Authorization",
      "Cookie",
      "Set-Cookie",
      "X-CSRF-Token",
      "access_token",
      "refresh_token",
      "api_key",
      "x-api-key",
      "password",
      "passwd",
      "otp",
      "client_secret",
      "session_id",
      "credentials",
    ]) {
      expect(isSensitiveKey(key), key).toBe(true);
    }
    for (const key of ["content-type", "user-agent", "accept", "author", "x-request-id", "page"]) {
      expect(isSensitiveKey(key), key).toBe(false);
    }
  });

  it("scrubs sensitive headers, caches their secrets and cross-redacts later occurrences", () => {
    const redactor = new SecretRedactor();
    const headers = redactor.redactHeaders({
      Authorization: "Bearer sk_live_super_secret_token",
      Cookie: "sid=abcdef123456; theme=dark",
      "X-CSRF-Token": "csrf-secret-9876",
      "Content-Type": "application/json",
      "X-Debug": "trace abcdef123456",
    });
    expect(headers.Authorization).toBe(REDACTED);
    expect(headers.Cookie).toBe(REDACTED);
    expect(headers["X-CSRF-Token"]).toBe(REDACTED);
    expect(headers["Content-Type"]).toBe("application/json");
    // The cookie value was cached while the Cookie header was scrubbed.
    expect(headers["X-Debug"]).toBe(`trace ${REDACTED}`);
    expect(redactor.cachedCount).toBeGreaterThanOrEqual(3);

    // Seen later in an ordinary query parameter, a path and a console string.
    expect(redactor.redactUrl("https://api.example/v1/items?debug=abcdef123456")).toBe(
      `https://api.example/v1/items?debug=${REDACTED}`,
    );
    expect(redactor.redactString("failed with sk_live_super_secret_token")).toBe(`failed with ${REDACTED}`);
  });

  it("scrubs sensitive URL parameters and userinfo while preserving harmless parts", () => {
    const redactor = new SecretRedactor();
    const url = redactor.redactUrl(
      "https://user:password123@api.example/v1/items?api_key=key_123456789&page=2&token=urlSecretValue123#section",
    );
    expect(url).not.toContain("password123");
    expect(url).not.toContain("key_123456789");
    expect(url).not.toContain("urlSecretValue123");
    expect(url).toContain("page=2");
    expect(url).toContain("#section");
    expect(url).toContain(`${REDACTED}@api.example`);
    // The key parameter secret is remembered for later ordinary fields and URLs.
    expect(redactor.redactUrl("https://api.example/files/key_123456789/report")).toBe(
      `https://api.example/files/${REDACTED}/report`,
    );
    expect(redactor.redactString('note: "urlSecretValue123"')).toBe(`note: "${REDACTED}"`);
  });

  it("reads long URLs made of separators in time that grows with their length", () => {
    for (const filler of ["?", "&", "#", "?a", "a?", "?=", "&a?"]) {
      const redactor = new SecretRedactor();
      const url = `https://api.example/${filler.repeat(16_000)}`;
      const start = performance.now();
      for (let i = 0; i < 25; i++) redactor.redactUrl(url);
      expect(performance.now() - start, filler).toBeLessThan(750);
    }
  });

  it("finds a parameter after more than one question mark", () => {
    const redactor = new SecretRedactor();
    const value = "urlSecretValue123";
    for (const query of ["?a?token=", "??token=", "?q=1&token?="])
      expect(redactor.redactUrl(`https://api.example/${query}${value}`)).not.toContain(value);
  });

  it("recursively scrubs JSON and form bodies and remembers 8+ character values", () => {
    const redactor = new SecretRedactor();
    const body = redactor.redactBody(
      JSON.stringify({
        email: "ada@example.com",
        password: "hunter2long",
        profile: { token: "tok_abcdefgh", note: "keep me" },
        nested: [{ secret: "nested-secret-123" }],
      }),
      "application/json",
    );
    expect(body).not.toContain("hunter2long");
    expect(body).not.toContain("tok_abcdefgh");
    expect(body).not.toContain("nested-secret-123");
    expect(JSON.parse(body)).toEqual({
      email: "ada@example.com",
      password: REDACTED,
      profile: { token: REDACTED, note: "keep me" },
      nested: [{ secret: REDACTED }],
    });
    // Later ordinary JSON fields and console text containing the same secret are redacted.
    expect(redactor.redactData({ memo: "hunter2long", value: "tok_abcdefgh" })).toEqual({
      memo: REDACTED,
      value: REDACTED,
    });
    expect(redactor.redactString("login failed for hunter2long")).toBe(`login failed for ${REDACTED}`);

    const form = redactor.redactBody(
      "email=ada%40example.com&otp=123456&api_key=formkey12345",
      "application/x-www-form-urlencoded",
    );
    expect(form).toBe(`email=ada%40example.com&otp=${REDACTED}&api_key=${REDACTED}`);
    expect(form).not.toContain("formkey12345");
    expect(redactor.redactUrl("https://api.example/?q=formkey12345")).toBe(`https://api.example/?q=${REDACTED}`);
  });

  it("redacts inline credentials in console strings, including truncated JSON", () => {
    const redactor = new SecretRedactor();
    expect(redactor.redactString("GET /api failed authorization: Bearer console-token-1234")).not.toContain(
      "console-token-1234",
    );
    expect(redactor.redactString('{"token":"json-console-secret-1"} trailing')).not.toContain("json-console-secret-1");
    expect(redactor.redactString("retry with console-token-1234")).toBe(`retry with ${REDACTED}`);
    const truncated = redactor.redactBody('{"password":"truncated-secret-123","other":"x', "application/json");
    expect(truncated).not.toContain("truncated-secret-123");
    expect(redactor.redactUrl("https://api.example/?q=truncated-secret-123")).toBe(
      `https://api.example/?q=${REDACTED}`,
    );
  });

  it("redacts complete network and console entries and cross-redacts within an entry", () => {
    const redactor = new SecretRedactor();
    const entry: NetworkEntry = {
      id: "r1",
      url: "https://api.example/users?memo=shared-secret-123",
      method: "POST",
      status: 401,
      startedAt: 1_000,
      durationMs: 42,
      requestHeaders: { Authorization: "Bearer header-secret-123", "Content-Type": "application/json" },
      responseHeaders: { "Set-Cookie": "session=cookie-secret-123; HttpOnly" },
      requestBody: JSON.stringify({ password: "body-secret-123", keep: "visible" }),
      responseBody: JSON.stringify({ token: "shared-secret-123", message: "with shared-secret-123" }),
      mimeType: "application/json",
    };
    const redacted = redactNetworkEntry(redactor, entry);
    const serialized = JSON.stringify(redacted);
    for (const secret of ["shared-secret-123", "header-secret-123", "cookie-secret-123", "body-secret-123"]) {
      expect(serialized, secret).not.toContain(secret);
    }
    expect(redacted.requestHeaders?.Authorization).toBe(REDACTED);
    expect(redacted.responseHeaders?.["Set-Cookie"]).toBe(REDACTED);
    expect(redacted.status).toBe(401);
    expect(redacted.durationMs).toBe(42);
    expect(redacted.url).toContain("memo=");
    expect(redacted.url).not.toContain("shared-secret-123");

    const consoleEntry = redactConsoleEntry(redactor, {
      level: "error",
      text: "failed with shared-secret-123 and header-secret-123",
      at: 1,
      url: "https://api.example/?debug=body-secret-123",
    });
    expect(consoleEntry.text).not.toContain("shared-secret-123");
    expect(consoleEntry.text).not.toContain("header-secret-123");
    expect(consoleEntry.url).not.toContain("body-secret-123");
    // Newly seen console secret is remembered for the next network entry.
    const later = redactConsoleEntry(redactor, { level: "error", text: "token=console-secret-999", at: 2 });
    expect(later.text).not.toContain("console-secret-999");
    const laterEntry = redactNetworkEntry(redactor, {
      id: "r2",
      url: "https://api.example/?q=console-secret-999",
      method: "GET",
      startedAt: 2,
      responseBody: '{"memo":"console-secret-999"}',
    });
    expect(JSON.stringify(laterEntry)).not.toContain("console-secret-999");
  });

  it("does not cache Set-Cookie attributes or corrupt later URLs and headers", () => {
    const redactor = new SecretRedactor();
    const headers = redactor.redactHeaders({
      "Set-Cookie":
        "sid=cookie-secret-123; Domain=example.com; Path=/api/v1/users; Expires=Wed, 21 Oct 2026 07:28:00 GMT; HttpOnly; Secure",
      "set-cookie": "theme=dark; Path=/; Max-Age=3600\nprefs=long-preference-value; Domain=example.com; SameSite=Lax",
    });
    expect(headers["Set-Cookie"]).toBe(REDACTED);
    expect(headers["set-cookie"]).toBe(REDACTED);
    // The cookie values are secrets.
    expect(redactor.redactString("value cookie-secret-123")).toBe(`value ${REDACTED}`);
    expect(redactor.redactString("value long-preference-value")).toBe(`value ${REDACTED}`);
    // Attributes and unrelated short cookie values are not.
    expect(redactor.redactUrl("https://example.com/api/v1/users?page=1")).toBe(
      "https://example.com/api/v1/users?page=1",
    );
    expect(redactor.redactHeaders({ Origin: "https://example.com", Host: "example.com" })).toEqual({
      Origin: "https://example.com",
      Host: "example.com",
    });
    expect(redactor.redactString("Wed, 21 Oct 2026 07:28:00 GMT")).toBe("Wed, 21 Oct 2026 07:28:00 GMT");
    expect(redactor.redactString("theme=dark")).toBe("theme=dark");
  });

  it("handles Base64 padding, fragment tokens and encoded forms of secrets", () => {
    const redactor = new SecretRedactor();
    expect(redactor.redactString("Authorization header: Basic dXNlcjpwYXNz==")).toBe(
      `Authorization header: Basic ${REDACTED}`,
    );
    expect(redactor.redactString("retry dXNlcjpwYXNz==")).toBe(`retry ${REDACTED}`);

    const fragment = redactor.redactUrl(
      "https://app.example/callback?state=keep#access_token=fragment-secret-123&expires=3600",
    );
    expect(fragment).toContain("state=keep");
    expect(fragment).toContain("expires=3600");
    expect(fragment).not.toContain("fragment-secret-123");
    expect(fragment).toContain("access_token=[REDACTED]");
    expect(redactor.redactString("later fragment-secret-123")).toBe(`later ${REDACTED}`);

    const encoded = redactor.redactUrl("https://api.example/?token=my%20secret%2Fvalue%2B123");
    expect(encoded).not.toContain("my%20secret");
    expect(encoded).not.toContain("my%20secret%2Fvalue%2B123");
    // Both the decoded and encoded forms are remembered for later contexts.
    expect(redactor.redactString("decoded my secret/value+123")).toBe(`decoded ${REDACTED}`);
    expect(redactor.redactUrl("https://api.example/path?q=my%20secret%2Fvalue%2B123")).toBe(
      `https://api.example/path?q=${REDACTED}`,
    );
  });

  it("uses the request Content-Type for single-pair form bodies", () => {
    const redactor = new SecretRedactor();
    const entry = redactNetworkEntry(redactor, {
      id: "form-1",
      url: "https://api.example/login",
      method: "POST",
      startedAt: 1,
      requestHeaders: { "Content-Type": "application/x-www-form-urlencoded" },
      requestBody: "password=my%20secret",
    });
    expect(entry.requestBody).toBe(`password=${REDACTED}`);
    expect(redactor.redactString("used my secret")).toBe(`used ${REDACTED}`);
    expect(redactor.redactUrl("https://api.example/?q=my%20secret")).toBe(`https://api.example/?q=${REDACTED}`);
  });

  it("caps the cached secret set to keep long-lived windows bounded", () => {
    const redactor = new SecretRedactor();
    for (let i = 0; i < MAX_CACHED_SECRETS + 20; i++) {
      redactor.redactString(`token=secret-value-${String(i).padStart(4, "0")}`);
    }
    expect(redactor.cachedCount).toBe(MAX_CACHED_SECRETS);
    // The oldest secret was evicted; the newest is still remembered.
    expect(redactor.redactString("plain secret-value-0000")).toBe("plain secret-value-0000");
    expect(redactor.redactString("plain secret-value-0275")).toBe(`plain ${REDACTED}`);
  });

  it("redacts huge URLs and headers in linear time without losing secrets", () => {
    const redactor = new SecretRedactor();
    const start = performance.now();
    const entry = redactNetworkEntry(redactor, {
      id: "big-1",
      url: `https://api.example/${"a".repeat(100_000)}?token=huge-url-secret`,
      method: "GET",
      startedAt: 1,
      requestHeaders: {
        "X-Large": `${"a".repeat(100_000)}`,
        "X-Auth-Line": `authorization: Bearer header-secret-abc ${"b".repeat(100_000)}`,
      },
      responseBody: "c".repeat(50_000),
    });
    expect(performance.now() - start).toBeLessThan(200);
    expect(entry.url.length).toBeLessThanOrEqual(16_384);
    expect(entry.url).not.toContain("huge-url-secret");
    expect(entry.requestHeaders?.["X-Large"]?.length).toBeLessThanOrEqual(16_384);
    expect(entry.requestHeaders?.["X-Auth-Line"]).not.toContain("header-secret-abc");
  });
});
