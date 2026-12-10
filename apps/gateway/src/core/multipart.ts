// Reads one short text field from a buffered multipart/form-data body, for the call log only: the body itself is passed
// upstream unchanged. Web APIs only (this module also runs in a Worker).

const CRLF = [0x0d, 0x0a];
const MAX_HEADER_BYTES = 4 * 1024;
const MAX_VALUE_BYTES = 256;

/** The boundary from a multipart/form-data content type, or null when the type is something else. */
export function multipartBoundary(contentType: string | null): string | null {
  if (!contentType || !/^\s*multipart\/form-data\s*(;|$)/i.test(contentType)) return null;
  const match = /;\s*boundary=(?:"([^"]{1,70})"|([^\s;]{1,70}))/i.exec(contentType);
  return match?.[1] ?? match?.[2] ?? null;
}

function indexOf(haystack: Uint8Array, needle: Uint8Array, from: number): number {
  const first = needle[0];
  const last = haystack.length - needle.length;
  outer: for (let i = Math.max(0, from); i <= last; i++) {
    if (haystack[i] !== first) continue;
    for (let j = 1; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/**
 * The value of the text field `name` (a part without a filename), or null when there is none. Parts are found by their
 * boundary, so bytes inside a file part are never mistaken for a field. Values longer than 256 bytes are ignored.
 */
export function multipartField(body: Uint8Array, contentType: string | null, name: string): string | null {
  const boundary = multipartBoundary(contentType);
  if (!boundary) return null;
  const encoder = new TextEncoder();
  const delimiter = encoder.encode(`\r\n--${boundary}`);
  const headerEnd = new Uint8Array([...CRLF, ...CRLF]);
  const decoder = new TextDecoder();
  // The first delimiter may sit at the very start, without the leading CRLF.
  const opening = encoder.encode(`--${boundary}`);
  let cursor = indexOf(body, opening, 0);
  if (cursor < 0) return null;
  cursor += opening.length;
  for (;;) {
    // After a delimiter: "--" closes the body; otherwise CRLF starts the next part's headers.
    if (body[cursor] === 0x2d && body[cursor + 1] === 0x2d) return null;
    const headersStart = cursor + 2;
    const headersEnd = indexOf(
      body.subarray(0, Math.min(body.length, headersStart + MAX_HEADER_BYTES)),
      headerEnd,
      headersStart,
    );
    if (headersEnd < 0) return null;
    const next = indexOf(body, delimiter, headersEnd + headerEnd.length);
    if (next < 0) return null;
    const headers = decoder.decode(body.subarray(headersStart, headersEnd));
    const disposition = /^content-disposition:\s*form-data\s*;(.*)$/im.exec(headers)?.[1] ?? "";
    const partName = /(?:^|;)\s*name="([^"]*)"/i.exec(disposition)?.[1];
    if (partName === name && !/(?:^|;)\s*filename\*?=/i.test(disposition)) {
      const valueStart = headersEnd + headerEnd.length;
      if (next - valueStart > MAX_VALUE_BYTES) return null;
      return decoder.decode(body.subarray(valueStart, next));
    }
    cursor = next + delimiter.length;
  }
}
