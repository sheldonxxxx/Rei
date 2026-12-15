import { describe, expect, it } from "vitest";
import { challengeNote, classifyChallenge } from "../src/browser/challenge.ts";

describe("classifyChallenge", () => {
  it("classifies auto-advancing loading interstitials as transient", () => {
    expect(
      classifyChallenge({
        title: "Just a moment...",
        url: "https://example.com/",
        text: '- heading "Checking your browser before accessing example.com"',
      }),
    ).toMatchObject({ kind: "transient" });
    expect(classifyChallenge({ text: "Please wait while we check your browser." })).toMatchObject({
      kind: "transient",
    });
    expect(classifyChallenge({ title: "Home", text: '- heading "Welcome"' })).toEqual({ kind: "none" });
  });

  it("classifies Turnstile, reCAPTCHA and WAF verification prompts as interactive challenges", () => {
    for (const [text, challenge] of [
      ['- checkbox "Verify you are human"', "turnstile"],
      ['- checkbox "I\'m not a robot"', "recaptcha"],
      ['- heading "Select all images with traffic lights"', "recaptcha"],
      ['- heading "Complete the security check"', "waf"],
    ] as const) {
      const result = classifyChallenge({ title: "Security check", text });
      expect(result).toMatchObject({ kind: "interactive_challenge", challenge });
      const note = challengeNote(result);
      expect(note).toContain("browser_takeover");
      expect(note).toMatch(/solve or bypass/);
    }
  });

  it("classifies explicit 403 and hard access-block pages as blocked", () => {
    expect(classifyChallenge({ title: "403 Forbidden", text: '- heading "403 Forbidden"' })).toMatchObject({
      kind: "blocked",
    });
    expect(
      classifyChallenge({
        text: '- heading "Access Denied"\n- paragraph "You don\'t have permission to access this."',
      }),
    ).toMatchObject({ kind: "blocked" });
    expect(challengeNote(classifyChallenge({ title: "Access Denied" }))).toMatch(/Stop retrying/);
  });

  it("prefers interactive challenge over transient loading text and blocked over everything", () => {
    expect(
      classifyChallenge({
        title: "Just a moment...",
        text: '- heading "Checking your browser"\n- checkbox "Verify you are human"',
      }),
    ).toMatchObject({ kind: "interactive_challenge" });
    expect(classifyChallenge({ text: '- heading "Access Denied"\n- checkbox "I\'m not a robot"' })).toMatchObject({
      kind: "blocked",
    });
  });

  it("distinguishes title-only interstitials and embedded challenge iframes and URL gates", () => {
    expect(classifyChallenge({ title: "Just a moment..." })).toMatchObject({
      kind: "transient",
      marker: "Just a moment...",
      source: "title",
    });
    expect(
      classifyChallenge({
        title: "Just a moment...",
        text: '- heading "Checking your browser"',
      }),
    ).toMatchObject({ kind: "transient", marker: "Checking your browser", source: "text" });
    expect(classifyChallenge({ text: '- iframe "reCAPTCHA"' })).toMatchObject({
      kind: "interactive_challenge",
      challenge: "recaptcha",
    });
    expect(classifyChallenge({ text: '- iframe "Widget containing a Cloudflare security challenge"' })).toMatchObject({
      kind: "interactive_challenge",
      challenge: "turnstile",
    });
    const long = "ordinary article paragraph ".repeat(120);
    expect(
      classifyChallenge({
        url: "https://example.com/cdn-cgi/challenge-platform/h/b",
        text: `${long}\nChecking your browser`,
      }),
    ).toMatchObject({ kind: "transient" });
  });

  it("does not flag long ordinary pages that merely mention challenge or block words", () => {
    const filler = "ordinary documentation paragraph with examples and explanation. ";
    for (const phrase of ["access denied", "403 forbidden", "just a moment", "turnstile", "press and hold"]) {
      const result = classifyChallenge({
        title: "Design systems in practice",
        url: "https://docs.example/guide",
        text: `${filler.repeat(70)}\nThe error page may say "${phrase}" in some cases.\n${filler.repeat(70)}`,
      });
      expect(result, phrase).toEqual({ kind: "none" });
    }
    // Even a long ordinary page whose title happens to be a transient phrase is not an interstitial.
    expect(
      classifyChallenge({
        title: "Just a moment...",
        url: "https://docs.example/essay",
        text: filler.repeat(180),
      }),
    ).toEqual({ kind: "none" });
  });
});
