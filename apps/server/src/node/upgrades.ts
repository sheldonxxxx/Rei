// WebSocket upgrades. Hono's Node server has no upgrade handling, so one listener on the http server's `upgrade` hands
// each request to the handler for its path (the browser live view, the device link) and destroys every other one.
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

export interface UpgradeHandler {
  /** True when this handler owns the request's path. */
  matches(pathname: string): boolean;
  handle(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** Closes this handler's sockets. */
  close(): void;
}

export type UpgradeServer = {
  on(event: "upgrade", listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void): unknown;
};

/** Routes upgrades on `server` to `handlers`. Returns a function that closes every handler's sockets. */
export function attachUpgrades(server: UpgradeServer, handlers: readonly UpgradeHandler[]): () => void {
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    try {
      const pathname = new URL(req.url ?? "/", "http://x").pathname;
      const handler = handlers.find((h) => h.matches(pathname));
      if (handler) handler.handle(req, socket, head);
      else socket.destroy();
    } catch {
      socket.destroy();
    }
  });
  return () => {
    for (const handler of handlers) handler.close();
  };
}
