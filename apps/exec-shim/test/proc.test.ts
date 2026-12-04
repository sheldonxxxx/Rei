import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseProcNetLine,
  procAddress,
  procTokenLookup,
  socketInode,
  tokenFromEnviron,
  tokenOfSocket,
} from "../src/proc.ts";

const LE = os.endianness() === "LE";
/** An IPv4 address and port as /proc/net/tcp prints them (each 32-bit word in host byte order). */
function hex4(address: string, port: number): string {
  const bytes = Buffer.from(address.split(".").map(Number));
  return `${(LE ? Buffer.from(bytes).reverse() : bytes).toString("hex").toUpperCase()}:${port.toString(16).padStart(4, "0").toUpperCase()}`;
}
/** The same, IPv4-mapped, as /proc/net/tcp6 prints it. */
function hex6(address: string, port: number): string {
  const bytes = Buffer.concat([
    Buffer.alloc(10),
    Buffer.from([0xff, 0xff]),
    Buffer.from(address.split(".").map(Number)),
  ]);
  let out = "";
  for (let i = 0; i < 16; i += 4) {
    const word = Buffer.from(bytes.subarray(i, i + 4));
    out += (LE ? word.reverse() : word).toString("hex").toUpperCase();
  }
  return `${out}:${port.toString(16).padStart(4, "0").toUpperCase()}`;
}
const HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
const line = (n: number, local: string, remote: string, inode: string, uid = 1000) =>
  `   ${n}: ${local} ${remote} 01 00000000:00000000 00:00000000 00000000  ${uid}        0 ${inode} 1 0000000000000000 20 4 30 10 -1`;

/** A fake procfs: net/tcp(6), and processes with fd symlinks and an environ. */
class FakeProc {
  readonly root = mkdtempSync(path.join(os.tmpdir(), "exec-shim-proc-"));
  constructor() {
    mkdirSync(path.join(this.root, "net"));
  }
  net(table: "tcp" | "tcp6", lines: string[]): void {
    writeFileSync(path.join(this.root, "net", table), [HEADER, ...lines, ""].join("\n"));
  }
  process(pid: number, fds: Record<string, string>, env: Record<string, string> | null): void {
    const dir = path.join(this.root, String(pid));
    mkdirSync(path.join(dir, "fd"), { recursive: true });
    for (const [fd, target] of Object.entries(fds)) symlinkSync(target, path.join(dir, "fd", fd));
    if (env)
      writeFileSync(
        path.join(dir, "environ"),
        `${Object.entries(env)
          .map(([k, v]) => `${k}=${v}`)
          .join("\0")}\0`,
      );
  }
  remove(): void {
    rmSync(this.root, { recursive: true, force: true });
  }
}

let proc: FakeProc | undefined;
afterEach(() => {
  proc?.remove();
  proc = undefined;
});

const client = { address: "198.18.0.1", port: 51_000 };
const server = { address: "198.18.0.5", port: 443 };

describe("/proc/net parsing", () => {
  it("reads IPv4 and IPv4-mapped addresses and ignores other IPv6 ones", () => {
    expect(procAddress(hex4("198.18.0.5", 443).split(":")[0]!)).toBe("198.18.0.5");
    expect(procAddress(hex6("198.18.0.5", 443).split(":")[0]!)).toBe("198.18.0.5");
    expect(procAddress("00000000000000000000000001000000")).toBeUndefined(); // ::1
    expect(procAddress("zz")).toBeUndefined();
    expect(procAddress("0100007F00")).toBeUndefined();
  });

  it("parses a socket line and skips the header and listening sockets without an inode", () => {
    expect(parseProcNetLine(line(0, hex4("198.18.0.1", 51_000), hex4("198.18.0.5", 443), "4242"))).toEqual({
      local: client,
      remote: server,
      inode: "4242",
    });
    expect(parseProcNetLine(HEADER)).toBeUndefined();
    expect(parseProcNetLine(line(1, hex4("0.0.0.0", 443), hex4("0.0.0.0", 0), "0"))).toBeUndefined();
    expect(parseProcNetLine("garbage")).toBeUndefined();
  });

  it("reads the token out of an environment, only when it is token-shaped", () => {
    expect(tokenFromEnviron("PATH=/bin\0REI_EGRESS_TOKEN=run1.abc\0HOME=/x\0")).toBe("run1.abc");
    expect(tokenFromEnviron("PATH=/bin\0")).toBeUndefined();
    expect(tokenFromEnviron("REI_EGRESS_TOKEN=\0")).toBeUndefined();
    expect(tokenFromEnviron("REI_EGRESS_TOKEN=has space\0")).toBeUndefined();
    expect(tokenFromEnviron(`REI_EGRESS_TOKEN=${"a".repeat(513)}\0`)).toBeUndefined();
  });
});

describe("token lookup", () => {
  it("finds the client's socket, the process holding it and its token", async () => {
    proc = new FakeProc();
    proc.net("tcp", [
      // the shim's accepted end (local and remote swapped) comes first and must not match
      line(0, hex4("198.18.0.5", 443), hex4("198.18.0.1", 51_000), "1111", 10053),
      line(1, hex4("198.18.0.1", 51_000), hex4("198.18.0.5", 443), "2222"),
    ]);
    proc.process(10, { "0": "/dev/null", "3": "socket:[9999]" }, { REI_EGRESS_TOKEN: "other-run" });
    proc.process(20, { "0": "/dev/null", "5": "socket:[2222]" }, { PATH: "/bin", REI_EGRESS_TOKEN: "run-20" });
    expect(await socketInode(proc.root, client, server)).toBe("2222");
    expect(await procTokenLookup(proc.root)(client, server)).toBe("run-20");
  });

  it("looks in tcp6 for IPv4-mapped sockets", async () => {
    proc = new FakeProc();
    proc.net("tcp", []);
    proc.net("tcp6", [line(0, hex6("198.18.0.1", 51_000), hex6("198.18.0.5", 443), "3333")]);
    proc.process(30, { "4": "socket:[3333]" }, { REI_EGRESS_TOKEN: "run-30" });
    expect(await procTokenLookup(proc.root)({ address: "::ffff:198.18.0.1", port: 51_000 }, server)).toBe("run-30");
  });

  it("takes the token of any holder when a forked child without one shares the socket", async () => {
    proc = new FakeProc();
    proc.net("tcp", [line(0, hex4("198.18.0.1", 51_000), hex4("198.18.0.5", 443), "4444")]);
    proc.process(40, { "3": "socket:[4444]" }, { PATH: "/bin" });
    proc.process(41, { "3": "socket:[4444]" }, { REI_EGRESS_TOKEN: "run-41" });
    expect(await tokenOfSocket(proc.root, "4444")).toBe("run-41");
  });

  it("has no token when no process holds the socket, the holder has none, or the socket is unknown", async () => {
    proc = new FakeProc();
    proc.net("tcp", [line(0, hex4("198.18.0.1", 51_000), hex4("198.18.0.5", 443), "5555")]);
    proc.process(50, { "3": "socket:[5555]" }, { PATH: "/bin" });
    proc.process(51, { "3": "socket:[5555]" }, null); // environ unreadable
    proc.process(52, {}, { REI_EGRESS_TOKEN: "unrelated" });
    const lookup = procTokenLookup(proc.root);
    expect(await lookup(client, server)).toBeUndefined();
    expect(await lookup({ address: "198.18.0.1", port: 1 }, server)).toBeUndefined();
    expect(await tokenOfSocket(proc.root, "7777")).toBeUndefined();
  });

  it("skips its own process and copes with a missing procfs", async () => {
    proc = new FakeProc();
    proc.process(60, { "3": "socket:[6666]" }, { REI_EGRESS_TOKEN: "mine" });
    expect(await tokenOfSocket(proc.root, "6666", 60)).toBeUndefined();
    expect(await tokenOfSocket(path.join(proc.root, "missing"), "6666")).toBeUndefined();
    expect(await socketInode(path.join(proc.root, "missing"), client, server)).toBeUndefined();
  });
});
