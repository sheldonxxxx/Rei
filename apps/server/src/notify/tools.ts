// The "notify" extension: the core `ring` tool so agents can ring the user's phone for urgent alerts.
import type { Extension } from "@earendil-works/pi-durable";
import { defineExtension } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { MODEL_ONLY } from "../pi/callers.ts";
import { policyTool, type ToolCatalog } from "../pi/policy-ext.ts";
import type { AppStore, SessionRow } from "../store/store.ts";

type ToolText = { output: { type: "text"; text: string }[]; isError?: true };
const ok = (text: string): ToolText => ({ output: [{ type: "text", text }] });
const fail = (text: string): ToolText => ({ isError: true, output: [{ type: "text", text }] });
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();

export interface NotifyToolsDeps {
  treeId: string;
  store: AppStore;
  catalog: ToolCatalog;
}

export function createNotifyExtension(deps: NotifyToolsDeps): Extension {
  const { treeId, store, catalog } = deps;
  const callerOf = (conversationId: unknown): SessionRow | undefined =>
    store.sessions.sessionByConversation(treeId, String(conversationId));

  const ring = policyTool(
    catalog,
    {
      actionClass: "write_internal",
      connector: "notify",
      operation: "notify.ring",
      summary: (a: { title?: unknown; message?: unknown }) => {
        const label =
          typeof a.title === "string" && a.title.trim() ? a.title : typeof a.message === "string" ? a.message : "alert";
        return `Ring user: ${clip(flat(label), 80)}`;
      },
    },
    {
      name: "ring",
      callers: MODEL_ONLY,
      description:
        "Ring the user's phone continuously on devices that enabled phone ring alerts. Use sparingly — only for urgent or time-sensitive alerts the user must not miss. For normal updates, reply or use report() instead.",
      parameters: obj({
        message: str({ description: "Short, clear message explaining why you are ringing the user." }),
        title: opt(str({ description: "Optional short title (defaults to the current chat or trigger name)." })),
      }),
      replay: "safe",
      execute: async (args, api) => {
        const session = callerOf(api.conversationId);
        if (!session) return fail("This session is no longer available.");
        const message = (args.message ?? "").trim();
        if (!message) return fail("Give a short message explaining why you are ringing the user.");
        const named = session.title || "Rei";
        const title = (args.title ?? "").trim() || named;
        store.tx(() => {
          store.queueNotify({
            event: "ring",
            sessionId: session.id,
            title,
            hiddenTitle: named,
            body: message,
            ring: true,
            dedupe: `ring:${api.callId}`,
          });
        });
        return ok("Queued a ring alert for the user's devices.");
      },
    },
  );

  return defineExtension({
    name: "notify",
    tools: [ring],
  });
}
