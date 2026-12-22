// Which pictures a model request still carries in full (ADR 0039). Every picture used to go out again with every call.

type Part = { type?: unknown; text?: unknown; data?: unknown };
type Message = { role?: unknown; content?: unknown };

/**
 * Once a chat has more pictures than `max` or `maxBytes`, the oldest are left out until `keep` and `keepBytes` are
 * left. The gap between the two is what the prompt cache lives on: a request changes near its start once per gap, and
 * is the last one plus what is new the rest of the time. Bytes are base64, as sent.
 */
export const IMAGE_WINDOW = { max: 24, keep: 12, maxBytes: 16 * 1024 * 1024, keepBytes: 8 * 1024 * 1024 } as const;

const isImage = (part: Part | null | undefined): boolean => part?.type === "image";

function weigh(message: Message): { count: number; bytes: number } {
  let count = 0;
  let bytes = 0;
  if ((message?.role === "user" || message?.role === "toolResult") && Array.isArray(message.content))
    for (const part of message.content as Part[])
      if (isImage(part)) {
        count++;
        if (typeof part.data === "string") bytes += part.data.length;
      }
  return { count, bytes };
}

/**
 * The messages whose pictures are left out of a request. Decided by going through the chat in order, so the answer for
 * the messages so far never changes when more arrive: a picture that went stays gone, and a restart decides the same.
 *
 * The pictures of the user's latest message always stay. From their next message on they are among the others, at the
 * new end of the line, so what a tool showed in the meantime goes first. The newest message with pictures stays too.
 */
export function messagesToStrip(
  messages: readonly unknown[],
  window: { max: number; keep: number; maxBytes: number; keepBytes: number } = IMAGE_WINDOW,
): Set<unknown> {
  const stripped = new Set<unknown>();
  /** Messages with pictures that still go out, next to go first; the user's latest message is not among them. */
  const sent: { message: unknown; count: number; bytes: number }[] = [];
  let count = 0;
  let bytes = 0;
  let latest: (typeof sent)[number] | undefined;
  const add = (entry: (typeof sent)[number]) => {
    sent.push(entry);
    count += entry.count;
    bytes += entry.bytes;
  };
  for (const message of messages as readonly Message[]) {
    const weight = weigh(message);
    if (message?.role === "user") {
      if (latest) add(latest);
      latest = weight.count > 0 ? { message, ...weight } : undefined;
    } else if (weight.count > 0) add({ message, ...weight });
    else continue;
    if (count <= window.max && bytes <= window.maxBytes) continue;
    while (sent.length > 1 && (count > window.keep || bytes > window.keepBytes)) {
      const oldest = sent.shift()!;
      stripped.add(oldest.message);
      count -= oldest.count;
      bytes -= oldest.bytes;
    }
  }
  return stripped;
}

const note = (count: number, byUser: boolean): string => {
  const what = count === 1 ? "A picture was here" : `${count} pictures were here`;
  const again = byUser
    ? "Its file is named in this message: open that file if you need to look again, or ask the user to send it again."
    : "If you need to look again, open the file or take a new screenshot.";
  return `[${what}. Older pictures are left out of long chats. ${again}]`;
};

/** `messages` with the pictures of `stripped` replaced by one line. The chat itself keeps them. */
export function withoutPictures(messages: unknown, stripped: ReadonlySet<unknown>): unknown {
  if (stripped.size === 0 || !Array.isArray(messages)) return messages;
  return messages.map((message: Message) => {
    if (!stripped.has(message)) return message;
    const content = message.content as Part[];
    const at = content.findIndex(isImage);
    const line = { type: "text", text: note(content.filter(isImage).length, message.role === "user") };
    return { ...message, content: content.flatMap((part, i) => (i === at ? [line] : isImage(part) ? [] : [part])) };
  });
}
