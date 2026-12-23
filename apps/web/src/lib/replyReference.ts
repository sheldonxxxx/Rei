import type { Message, MessagePart, MessageReference } from "@rei/protocol";
import type { ReplyPiece } from "./approvals.ts";

const REPLY_PREVIEW_MAX_CHARS = 200;

function partsText(parts: MessagePart[]): string {
  return parts
    .map((part) => (part.type === "text" ? part.text.trim() : part.surface.fallback.trim()))
    .filter(Boolean)
    .join("\n\n");
}

function messageText(message: Message): string {
  return message.parts?.length ? partsText(message.parts) : message.text.trim();
}

function hasMessageContent(message: Message): boolean {
  return messageText(message).length > 0 || Boolean(message.attachments?.length);
}

/**
 * Whether a message can be selected as a single whole-message reply target:
 * own sent user messages (not briefs, pending, or cancelled) and finished or
 * aborted assistant replies with non-empty content.
 */
export function canReferenceMessage(message: Message): boolean {
  if (message.internal) return false;
  if (message.role === "user") return !message.from && message.status !== "pending" && message.status !== "aborted";
  if (message.role === "assistant") {
    return (message.status === "complete" || message.status === "aborted") && hasMessageContent(message);
  }
  return false;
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

function truncateChars(value: string, maxChars: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  return `${chars
    .slice(0, maxChars - 1)
    .join("")
    .trimEnd()}…`;
}

/** Builds a client-side MessageReference preview from a message (using the whole reply when cut by approval cards). */
export function toMessageReference(message: Message): MessageReference {
  const whole = (message as ReplyPiece).whole ?? message;
  const stripped = stripPreviewMarkdown(messageText(whole));
  const attachments = whole.attachments ?? [];
  let preview = "";
  if (stripped.length > 0) {
    preview = truncateChars(stripped, REPLY_PREVIEW_MAX_CHARS);
  } else if (attachments.length === 1) {
    preview = truncateChars(attachments[0]!.name, REPLY_PREVIEW_MAX_CHARS);
  } else if (attachments.length > 1) {
    preview = truncateChars(`${attachments[0]!.name} (+${attachments.length - 1})`, REPLY_PREVIEW_MAX_CHARS);
  }
  return {
    messageId: whole.id,
    role: whole.role === "assistant" ? "assistant" : "user",
    preview,
  };
}

/** Display author name for a reply reference bar or quoted bubble block. */
export function replyAuthorLabel(role: MessageReference["role"], agentName?: string): string {
  return role === "user" ? "You" : agentName?.trim() || "Assistant";
}
