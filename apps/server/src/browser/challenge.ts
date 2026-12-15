// Read-only interstitial and verification-challenge classifier (ticket 04). It inspects page titles/addresses and
// snapshot text only; it never solves or bypasses a challenge. Interactive challenges are handed to the owner through
// browser_takeover.

export type ChallengeKind = "none" | "transient" | "interactive_challenge" | "blocked";
export type InteractiveChallenge = "turnstile" | "recaptcha" | "waf";

export interface ChallengeInput {
  title?: string;
  url?: string;
  /** Snapshot text (ARIA tree, readable text) or other page-visible text. */
  text?: string;
}

export interface ChallengeClassification {
  kind: ChallengeKind;
  /** The matched page marker, normalized for a note or a transient wait. */
  marker?: string;
  /** Which interactive verification widget or prompt matched. */
  challenge?: InteractiveChallenge;
  /** Where a transient marker came from, so the settle wait knows whether to look at the body or the title. */
  source?: "title" | "text";
}

interface Rule {
  pattern: RegExp;
  challenge?: InteractiveChallenge;
}

/** How long a transient loading/interstitial is given to settle before the snapshot is taken anyway. */
export const TRANSIENT_SETTLE_TIMEOUT_MS = 12_000;

/** Long ordinary pages may mention challenge words in prose; only gate-like pages are matched in the body. */
const SHORT_PAGE_CHARS = 2_500;
const GATE_URL =
  /(?:\/cdn-cgi\/challenge-platform|challenges\.cloudflare\.com|google\.com\/sorry|\/sorry\/|\/recaptcha\/|\/hcaptcha\/)/i;

const BLOCKED_RULES: Rule[] = [
  { pattern: /\b403 forbidden\b/i },
  { pattern: /\b(?:http|error|status|error code)\s*[:#-]?\s*403\b/i },
  { pattern: /\baccess denied\b/i },
  { pattern: /\byou (?:do not|don't) have permission to access\b/i },
  { pattern: /\brequest blocked\b/i },
  { pattern: /\b(?:page|site|access|connection) (?:was |is |has been )?blocked\b/i },
  { pattern: /\bsorry,? you have been blocked\b/i },
  { pattern: /\byou have been blocked\b/i },
  { pattern: /\berror 1020\b/i },
  { pattern: /\bweb page blocked\b/i },
  { pattern: /\battention required!?\s*\|\s*cloudflare\b/i },
  { pattern: /\baccess to this page has been denied\b/i },
  { pattern: /\bincapsula incident\b/i },
  { pattern: /\brequest unsuccessful\b/i },
  { pattern: /\bblocked by (?:waf|firewall|security|cloudflare)\b/i },
];

/** Widget/iframe markers precise enough to match on any page length. */
const PRECISE_INTERACTIVE_RULES: Rule[] = [
  { pattern: /\bcheckbox\s+["']?i(?:'|’)?m not a robot\b/i, challenge: "recaptcha" },
  { pattern: /\bcheckbox\s+["']?i am not a robot\b/i, challenge: "recaptcha" },
  { pattern: /\b(?:checkbox|button)\s+["']?verify (?:that )?you are (?:a )?human\b/i, challenge: "turnstile" },
  { pattern: /\biframe\b[^\n]{0,200}\brecaptcha\b/i, challenge: "recaptcha" },
  {
    pattern:
      /\biframe\b[^\n]{0,200}\b(?:cloudflare|turnstile)\b[^\n]{0,200}\b(?:challenge|verification|widget|security)\b/i,
    challenge: "turnstile",
  },
  { pattern: /\biframe\b[^\n]{0,200}\b(?:captcha|human verification|verify you are human)\b/i, challenge: "waf" },
  { pattern: /\bselect all (?:squares|images) with\b/i, challenge: "recaptcha" },
];

/** Generic prompt phrases: only trusted on a short/gate-like page or in the title of a title-only page. */
const GENERIC_INTERACTIVE_RULES: Rule[] = [
  { pattern: /\bverify (?:that )?you are (?:a )?human\b/i, challenge: "turnstile" },
  { pattern: /\bturnstile\b/i, challenge: "turnstile" },
  { pattern: /\bhuman verification\b/i, challenge: "turnstile" },
  { pattern: /\bcomplete the (?:security )?(?:check|action) below\b/i, challenge: "turnstile" },
  { pattern: /\bi(?:'|’)?m not a robot\b/i, challenge: "recaptcha" },
  { pattern: /\bi am not a robot\b/i, challenge: "recaptcha" },
  { pattern: /\bselect all (?:squares|images) with\b/i, challenge: "recaptcha" },
  { pattern: /\brecaptcha (?:challenge|verification|widget)\b/i, challenge: "recaptcha" },
  { pattern: /\bcomplete the recaptcha\b/i, challenge: "recaptcha" },
  { pattern: /\bcaptcha challenge\b/i, challenge: "recaptcha" },
  { pattern: /\bsolve (?:the )?captcha\b/i, challenge: "recaptcha" },
  { pattern: /\benter the characters you see\b/i, challenge: "recaptcha" },
  { pattern: /\bcomplete the security check\b/i, challenge: "waf" },
  { pattern: /\bpress (?:&|and) hold\b/i, challenge: "waf" },
  { pattern: /\bverify your identity\b/i, challenge: "waf" },
];

const TRANSIENT_RULES: Rule[] = [
  { pattern: /\bchecking your browser\b/i },
  { pattern: /\bchecking if the site connection is secure\b/i },
  { pattern: /\bverifying you are (?:a )?human\b/i },
  { pattern: /\bverifying your browser\b/i },
  { pattern: /\bjust a moment\.{0,3}/i },
  { pattern: /\bone moment,? please\b/i },
  { pattern: /\bplease wait while we (?:check|verify|redirect)\b/i },
  { pattern: /\bbrowser verification (?:in progress|required)\b/i },
  { pattern: /\benable javascript and cookies to continue\b/i },
];

function clean(value: string | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function match(rules: Rule[], haystack: string): { marker: string; rule: Rule } | undefined {
  if (haystack === "") return undefined;
  for (const rule of rules) {
    const found = rule.pattern.exec(haystack);
    if (!found) continue;
    const marker = found[0].replace(/\s+/g, " ").trim().slice(0, 120);
    return { marker, rule };
  }
  return undefined;
}

/** Classifies a page from its title, URL and snapshot text. Read-only. */
export function classifyChallenge(input: ChallengeInput): ChallengeClassification {
  const title = clean(input.title);
  const text = input.text ?? "";
  const url = input.url ?? "";
  const shortPage = text.length <= SHORT_PAGE_CHARS;
  const gateUrl = GATE_URL.test(url);
  const bodyEligible = shortPage || gateUrl;

  const titleBlocked = match(BLOCKED_RULES, title);
  if (titleBlocked) return { kind: "blocked", marker: titleBlocked.marker, source: "title" };
  if (bodyEligible) {
    const bodyBlocked = match(BLOCKED_RULES, text);
    if (bodyBlocked) return { kind: "blocked", marker: bodyBlocked.marker, source: "text" };
  }

  const preciseText = match(PRECISE_INTERACTIVE_RULES, text);
  if (preciseText)
    return {
      kind: "interactive_challenge",
      marker: preciseText.marker,
      ...(preciseText.rule.challenge ? { challenge: preciseText.rule.challenge } : {}),
      source: "text",
    };
  const preciseTitle = match(PRECISE_INTERACTIVE_RULES, title);
  if (preciseTitle)
    return {
      kind: "interactive_challenge",
      marker: preciseTitle.marker,
      ...(preciseTitle.rule.challenge ? { challenge: preciseTitle.rule.challenge } : {}),
      source: "title",
    };
  if (bodyEligible) {
    const generic = match(GENERIC_INTERACTIVE_RULES, title);
    if (generic)
      return {
        kind: "interactive_challenge",
        marker: generic.marker,
        ...(generic.rule.challenge ? { challenge: generic.rule.challenge } : {}),
        source: "title",
      };
    const genericBody = match(GENERIC_INTERACTIVE_RULES, text);
    if (genericBody)
      return {
        kind: "interactive_challenge",
        marker: genericBody.marker,
        ...(genericBody.rule.challenge ? { challenge: genericBody.rule.challenge } : {}),
        source: "text",
      };
  }

  if (bodyEligible) {
    const titleTransient = match(TRANSIENT_RULES, title);
    if (titleTransient) {
      const bodyTransient = match(TRANSIENT_RULES, text);
      if (bodyTransient) return { kind: "transient", marker: bodyTransient.marker, source: "text" };
      return { kind: "transient", marker: titleTransient.marker, source: "title" };
    }
  }
  if (bodyEligible) {
    const bodyTransient = match(TRANSIENT_RULES, text);
    if (bodyTransient) return { kind: "transient", marker: bodyTransient.marker, source: "text" };
  }
  return { kind: "none" };
}

/** The structured note for a non-empty classification, or undefined when the page is ordinary. */
export function challengeNote(classification: ChallengeClassification): string | undefined {
  switch (classification.kind) {
    case "transient":
      return `Loading interstitial (transient): the page is still checking the browser (${classification.marker ?? "please wait"}).`;
    case "interactive_challenge":
      return `Verification challenge detected (interactive_challenge${classification.challenge ? `: ${classification.challenge}` : ""}): call browser_takeover now with a one-line reason so the user can complete it directly. Do not try to solve or bypass it.`;
    case "blocked":
      return `Access blocked (blocked${classification.marker ? `: ${classification.marker}` : ""}): the site refused this page. Stop retrying and tell the user clearly.`;
    case "none":
      return undefined;
  }
}
