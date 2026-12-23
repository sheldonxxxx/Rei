import type { ChatItem, MessageReference } from "@rei/protocol";

export const REPLY_PREVIEW_MAX_CHARS = 200;
export const REPLY_MODEL_MAX_CHARS = 2_000;

/**
 * Whether a transcript item can be selected as a reply target:
 * non-internal user messages (excluding agent briefs and cancelled sends) and
 * complete or aborted assistant replies with non-empty content.
 */
export function isReferenceableMessage(item: ChatItem): boolean {
  if (item.internal) return false;
  if (item.role === "user") return !item.from && item.status !== "aborted";
  if (item.role === "assistant") {
    if (item.status !== "complete" && item.status !== "aborted") return false;
    return extractReferenceText(item).length > 0 || Boolean(item.attachments?.length);
  }
  return false;
}

/** Extracts plain/markdown text from a chat item (joining text and surface fallback parts when present). */
export function extractReferenceText(item: ChatItem): string {
  if (item.parts?.length) {
    return item.parts
      .map((part) => (part.type === "text" ? part.text.trim() : part.surface.fallback.trim()))
      .filter(Boolean)
      .join("\n\n");
  }
  return item.text.trim();
}

function truncateChars(value: string, maxChars: number): { text: string; truncated: boolean } {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return { text: value, truncated: false };
  return {
    text: `${chars
      .slice(0, maxChars - 1)
      .join("")
      .trimEnd()}…`,
    truncated: true,
  };
}

function stripPreviewMarkdown(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/[*`]+/g, "")
    .replace(/(?<!\w)_+|_+(?!\w)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Builds a compact single-line preview (up to 200 chars), falling back to attachment names when empty. */
export function buildReferencePreview(item: ChatItem): string {
  const stripped = stripPreviewMarkdown(extractReferenceText(item));
  if (stripped.length > 0) return truncateChars(stripped, REPLY_PREVIEW_MAX_CHARS).text;
  const attachments = item.attachments ?? [];
  if (attachments.length === 1) return truncateChars(attachments[0]!.name, REPLY_PREVIEW_MAX_CHARS).text;
  if (attachments.length > 1) {
    return truncateChars(`${attachments[0]!.name} (+${attachments.length - 1})`, REPLY_PREVIEW_MAX_CHARS).text;
  }
  return "";
}

/** Creates the authoritative snapshot stored on the new user message. */
export function buildMessageReference(item: ChatItem): MessageReference {
  return {
    messageId: item.id,
    role: item.role as "user" | "assistant",
    preview: buildReferencePreview(item),
  };
}

/**
 * Formats the quoted message block prepended to model input so the agent knows
 * exactly which earlier message is referenced, even after compaction or far back in history.
 */
export function formatReplyModelBlock(sessionId: string, ref: MessageReference, sourceItem?: ChatItem): string {
  const raw = sourceItem ? extractReferenceText(sourceItem) : ref.preview;
  const body = raw.length > 0 ? raw : ref.preview;
  const { text: clipped, truncated } = truncateChars(body, REPLY_MODEL_MAX_CHARS);
  const lines = [`Replying to earlier ${ref.role} message (message_id: ${JSON.stringify(ref.messageId)}):`];
  if (clipped.length > 0) {
    for (const line of clipped.split(/\r?\n/)) {
      lines.push(line.length > 0 ? `> ${line}` : ">");
    }
  }
  const attachments = sourceItem?.attachments ?? [];
  if (attachments.length > 0) {
    lines.push(`> [Attachments: ${attachments.map((file) => file.name).join(", ")}]`);
  }
  if (truncated) {
    lines.push(
      `> … (truncated; call read_chat with session_id=${JSON.stringify(sessionId)} and message_id=${JSON.stringify(ref.messageId)} for the full message)`,
    );
  }
  return lines.join("\n");
}
