// The MCP transport over a device link: newline-delimited JSON that arrives in pieces of any size.
import type { JSONRPCMessage } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import type { DeviceLinks } from "../src/devices/links.ts";
import { LinkTransport } from "../src/mcp/link-transport.ts";

async function open() {
  let push!: (bytes: Uint8Array) => void;
  let closed = 0;
  const links = {
    openStream: async () => ({
      onData: (listener: (bytes: Uint8Array) => void) => {
        push = listener;
      },
      onEnd: () => undefined,
      write: () => undefined,
      close: () => void closed++,
    }),
  } as unknown as DeviceLinks;
  const transport = new LinkTransport(links, "dev_1", "files");
  const got: JSONRPCMessage[] = [];
  const errors: string[] = [];
  transport.onmessage = (message) => void got.push(message);
  transport.onerror = (error) => void errors.push(error.message);
  await transport.start();
  const send = (text: string, size: number) => {
    const bytes = new TextEncoder().encode(text);
    for (let at = 0; at < bytes.length; at += size) push(bytes.subarray(at, at + size));
  };
  return { got, errors, send, closes: () => closed };
}
const line = (id: number, text: string) => JSON.stringify({ jsonrpc: "2.0", id, result: { text } });

describe("link transport", () => {
  it("puts messages together from pieces that cut lines and characters anywhere", async () => {
    for (const size of [1, 2, 3, 7, 1000]) {
      const { got, errors, send } = await open();
      send(`${line(1, "早安 👩‍💻")}\r\nnot a message\n\n${line(2, "b")}\n${line(3, "half")}`, size);
      expect(got.map((m) => (m as { id: number }).id)).toEqual([1, 2]);
      expect((got[0] as unknown as { result: { text: string } }).result.text).toBe("早安 👩‍💻");
      expect(errors).toHaveLength(1);
      send("\n", size);
      expect(got).toHaveLength(3);
    }
  });

  it("reads a large answer in time that grows with its size, not its square", async () => {
    const { got, send } = await open();
    const started = performance.now();
    send(`${line(1, "x".repeat(16 * 1024 * 1024))}\n`, 8 * 1024);
    expect(got).toHaveLength(1);
    // Searching the whole line again for each piece takes about 10 seconds here.
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});
