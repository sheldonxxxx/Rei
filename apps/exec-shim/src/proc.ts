// Which run a connection belongs to (ADR 0025): the bash tool puts the run's egress token in REI_EGRESS_TOKEN, and every
// process a command starts inherits it whether or not it reads proxy settings. The shim shares exec's network and process
// namespaces, so it finds the connecting socket in /proc/net/tcp, the process holding that socket, and the token in that
// process's environment. Reading another user's /proc/<pid>/fd and environ takes CAP_SYS_PTRACE and CAP_DAC_READ_SEARCH.
import { readdir, readFile, readlink } from "node:fs/promises";
import os from "node:os";

export interface Endpoint {
  address: string;
  port: number;
}

export const TOKEN_VARIABLE = "REI_EGRESS_TOKEN";
const TOKEN_SHAPE = /^[\x21-\x7e]{1,512}$/;
const LITTLE_ENDIAN = os.endianness() === "LE";

/** The IPv4 address of a /proc/net/tcp(6) hex address (IPv4-mapped for tcp6), or undefined for any other IPv6 one. */
export function procAddress(hex: string): string | undefined {
  if (!/^[0-9a-f]+$/i.test(hex) || (hex.length !== 8 && hex.length !== 32)) return undefined;
  // The kernel prints each 32-bit word in host byte order.
  const words: Buffer[] = [];
  for (let i = 0; i < hex.length; i += 8) {
    const word = Buffer.from(hex.slice(i, i + 8), "hex");
    words.push(LITTLE_ENDIAN ? word.reverse() : word);
  }
  const bytes = Buffer.concat(words);
  if (bytes.length === 4) return [...bytes].join(".");
  const mapped = bytes.subarray(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  return mapped ? [...bytes.subarray(12)].join(".") : undefined;
}

interface ProcSocket {
  local: Endpoint;
  remote: Endpoint;
  inode: string;
}

/** One line of /proc/net/tcp(6), or undefined for the header and lines that do not parse. */
export function parseProcNetLine(line: string): ProcSocket | undefined {
  const fields = line.trim().split(/\s+/);
  const endpoint = (text: string | undefined): Endpoint | undefined => {
    const [hex, port] = (text ?? "").split(":");
    const address = procAddress(hex ?? "");
    return address !== undefined && port && /^[0-9a-f]{4}$/i.test(port)
      ? { address, port: Number.parseInt(port, 16) }
      : undefined;
  };
  const local = endpoint(fields[1]);
  const remote = endpoint(fields[2]);
  const inode = fields[9];
  return local && remote && inode && /^\d+$/.test(inode) && inode !== "0" ? { local, remote, inode } : undefined;
}

const plain = (address: string) => address.replace(/^::ffff:/i, "");
const same = (a: Endpoint, b: Endpoint) => plain(a.address) === plain(b.address) && a.port === b.port;

/** The inode of the client's socket: the one whose local end is `client` and whose remote end is `server`. */
export async function socketInode(procRoot: string, client: Endpoint, server: Endpoint): Promise<string | undefined> {
  for (const table of ["tcp", "tcp6"]) {
    let text: string;
    try {
      text = await readFile(`${procRoot}/net/${table}`, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      const entry = parseProcNetLine(line);
      if (entry && same(entry.local, client) && same(entry.remote, server)) return entry.inode;
    }
  }
  return undefined;
}

/** The value of REI_EGRESS_TOKEN in a NUL-separated environment, or undefined when it is missing or not token-shaped. */
export function tokenFromEnviron(environ: string): string | undefined {
  const prefix = `${TOKEN_VARIABLE}=`;
  const entry = environ.split("\0").find((e) => e.startsWith(prefix));
  const token = entry?.slice(prefix.length);
  return token && TOKEN_SHAPE.test(token) ? token : undefined;
}

/**
 * The token of a process holding the socket: every process is checked, since a forked child shares its parent's socket.
 * Processes that vanish or cannot be read are skipped.
 */
export async function tokenOfSocket(
  procRoot: string,
  inode: string,
  selfPid = process.pid,
): Promise<string | undefined> {
  const link = `socket:[${inode}]`;
  let pids: string[];
  try {
    pids = (await readdir(procRoot)).filter((name) => /^\d+$/.test(name) && name !== String(selfPid));
  } catch {
    return undefined;
  }
  const holders = await Promise.all(
    pids.map(async (pid) => {
      try {
        const fds = await readdir(`${procRoot}/${pid}/fd`);
        for (const fd of fds) {
          if ((await readlink(`${procRoot}/${pid}/fd/${fd}`).catch(() => "")) === link) return pid;
        }
      } catch {
        // gone, or not ours to read
      }
      return undefined;
    }),
  );
  for (const pid of holders) {
    if (pid === undefined) continue;
    const environ = await readFile(`${procRoot}/${pid}/environ`, "latin1").catch(() => "");
    const token = tokenFromEnviron(environ);
    if (token) return token;
  }
  return undefined;
}

/** Looks up the run token of an accepted connection: `client` is its remote end, `server` its local (fake) end. */
export type TokenLookup = (client: Endpoint, server: Endpoint) => Promise<string | undefined>;

export function procTokenLookup(procRoot = "/proc"): TokenLookup {
  return async (client, server) => {
    const inode = await socketInode(procRoot, client, server);
    return inode ? tokenOfSocket(procRoot, inode) : undefined;
  };
}
