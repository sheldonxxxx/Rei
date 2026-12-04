import { lexer, type MarkedToken, type Token } from "marked";

function readableText(tokens: Token[]): string {
  // The lexer uses only its built-in GFM token types here.
  return (tokens as MarkedToken[])
    .map((token) => {
      switch (token.type) {
        case "space":
        case "hr":
        case "br":
          return "\n";
        case "def":
          return "";
        case "blockquote":
          return `${readableText(token.tokens).replace(/^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][+-]?[ \t]*/i, "")}\n`;
        case "heading":
        case "paragraph":
        case "list_item":
          return `${readableText(token.tokens)}\n`;
        case "list":
          return `\n${readableText(token.items)}`;
        case "table":
          return `${[token.header, ...token.rows].map((row) => row.map((cell) => readableText(cell.tokens)).join(" · ")).join("\n")}\n`;
        case "code":
          return `${token.text}\n`;
        case "link":
          return token.raw.startsWith("[^") ? "" : readableText(token.tokens);
        case "text":
          return token.tokens ? readableText(token.tokens) : token.text;
        default:
          return "tokens" in token ? readableText(token.tokens) : token.text;
      }
    })
    .join("");
}

/** Push previews are plain text. Read Markdown before flattening and clipping it for the outbox. */
export function replyPreview(markdown: string): string {
  const fallback = "Open Rei to read the reply.";
  try {
    return readableText(lexer(markdown)).trim() || fallback;
  } catch {
    // A parser error must not prevent the run from settling and queuing its notification.
    return fallback;
  }
}
