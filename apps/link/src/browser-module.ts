// The browser module: `rei-link browser`, the browser relay's lender, and a doctor check. The browser needs a desktop
// with Chrome and the Rei extension on this machine; a headless machine can turn it on and pair once it has one.
import { browserLender } from "./browser.ts";
import { loadPaired, savePaired } from "./browser-pairing.ts";
import { type Check, CommandError, type Ctx, changeSettings } from "./commands.ts";
import { askControl } from "./control.ts";
import { isHeadless } from "./headless.ts";
import type { Module } from "./module.ts";
import { loadSettings } from "./settings.ts";

const USAGE = `Browser (Chrome with the Rei extension, on a machine with a desktop)
  rei-link browser                 Show the browser settings
  rei-link browser on|off          Lend the browser, or stop at once
  rei-link browser pair            Show a code to enter in the Rei extension's popup
  rei-link browser unpair          Forget the paired extension
  rei-link browser block add|remove <site>
                                   Keep a site (https://example.com) from Rei's agents
  rei-link browser tabs group|window
                                   Open agents' tabs in a "Rei" tab group or a separate window
  rei-link browser human-input on|off
                                   Move the pointer and type at a human pace
  rei-link browser downloads-copy on|off
                                   Also copy downloads to ~/Downloads`;

/** `https://example.com/x` or `example.com` → `https://example.com`; only http and https sites. */
export function siteOrigin(raw: string): string {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new CommandError(`${raw} is not a site. Give one like https://example.com.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new CommandError("Only http and https sites can be blocked.");
  return url.origin;
}

const onOff = (value: string | undefined, usage: string): boolean => {
  if (value !== "on" && value !== "off") throw new CommandError(`Usage: ${usage}`);
  return value === "on";
};

async function browser(ctx: Ctx, argv: string[]): Promise<void> {
  const [sub, a, b, ...extra] = argv;
  if (!sub) {
    const s = loadSettings(ctx.paths.settings);
    ctx.io.out(`Lent: ${s.browser ? "yes" : "no"}; paired: ${loadPaired(ctx.paths.browser) ? "yes" : "no"}.`);
    ctx.io.out(`Tabs: ${s.browserTabPlacement === "window" ? "a separate window" : 'a "Rei" tab group'}.`);
    ctx.io.out(
      `Human-paced input: ${s.browserHumanInput ? "on" : "off"}; copy downloads: ${s.browserSaveToDownloads ? "on" : "off"}.`,
    );
    ctx.io.out(`Blocked sites: ${s.blockedOrigins.length ? s.blockedOrigins.join(", ") : "none"}.`);
    return;
  }
  if (sub === "on" || sub === "off") {
    if (a) throw new CommandError("Usage: rei-link browser on|off");
    await changeSettings(ctx, (s) => ({ ...s, browser: sub === "on" }));
    ctx.io.out(
      sub === "on" ? "The browser is lent once the Rei extension connects." : "The browser is no longer lent.",
    );
    return;
  }
  if (sub === "pair") {
    const answer = await askControl(ctx.paths.control, { op: "browser-pair" });
    if (!answer) throw new CommandError("The service is not running: start it with rei-link install-service.");
    if (!answer.ok) throw new CommandError(answer.error);
    ctx.io.out(`Pairing code: ${String(answer.code)}`);
    ctx.io.out(
      "In Chrome on this machine, open the Rei extension's popup and enter the code. It works for 10 minutes.",
    );
    return;
  }
  if (sub === "unpair") {
    const answer = await askControl(ctx.paths.control, { op: "browser-unpair" });
    if (!answer) savePaired(ctx.paths.browser, undefined);
    else if (!answer.ok) throw new CommandError(answer.error);
    ctx.io.out("The extension is no longer paired.");
    return;
  }
  if (sub === "block") {
    if ((a !== "add" && a !== "remove") || !b || extra.length)
      throw new CommandError("Usage: rei-link browser block add|remove <site>");
    const origin = siteOrigin(b);
    await changeSettings(ctx, (s) => {
      if (a === "add")
        return s.blockedOrigins.includes(origin) ? s : { ...s, blockedOrigins: [...s.blockedOrigins, origin] };
      if (!s.blockedOrigins.includes(origin)) throw new CommandError(`${origin} is not blocked.`);
      return { ...s, blockedOrigins: s.blockedOrigins.filter((o) => o !== origin) };
    });
    ctx.io.out(a === "add" ? `Rei's agents can no longer open ${origin}.` : `${origin} is no longer blocked.`);
    return;
  }
  if (sub === "tabs") {
    if ((a !== "group" && a !== "window") || b) throw new CommandError("Usage: rei-link browser tabs group|window");
    await changeSettings(ctx, (s) => ({ ...s, browserTabPlacement: a }));
    ctx.io.out(`New tabs open in ${a === "group" ? 'a "Rei" tab group' : "a separate window"}.`);
    return;
  }
  if (sub === "human-input") {
    const value = onOff(a, "rei-link browser human-input on|off");
    await changeSettings(ctx, (s) => ({ ...s, browserHumanInput: value }));
    ctx.io.out(`Human-paced input is ${value ? "on" : "off"}.`);
    return;
  }
  if (sub === "downloads-copy") {
    const value = onOff(a, "rei-link browser downloads-copy on|off");
    await changeSettings(ctx, (s) => ({ ...s, browserSaveToDownloads: value }));
    ctx.io.out(`Downloads are ${value ? "also" : "no longer"} copied to ~/Downloads.`);
    return;
  }
  throw new CommandError(`Unknown command: rei-link browser ${sub}. Run rei-link help.`);
}

const CHECKS: Check[] = [
  {
    name: "Browser",
    run: async (ctx) => {
      const s = loadSettings(ctx.paths.settings);
      if (!s.browser) return { ok: true, detail: "Not lent." };
      if (isHeadless(s.headless))
        return {
          ok: "warn",
          detail: "Lent, but this machine has no desktop: Chrome with the Rei extension needs one.",
        };
      if (!loadPaired(ctx.paths.browser))
        return { ok: "warn", detail: "Lent but not paired: run rei-link browser pair." };
      return { ok: true, detail: "Lent and paired." };
    },
  },
];

export const browserModule: Module = {
  lender: (context) => browserLender(context),
  commands: { browser },
  checks: CHECKS,
  usage: USAGE,
};
