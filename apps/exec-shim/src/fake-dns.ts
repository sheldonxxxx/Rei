// The sandbox's DNS (ADR 0025). Every outside name gets an address from 198.18.0.0/15, a range that is routed as local
// inside exec's network namespace, so a connection to it lands on the shim's listener and its local address says which
// name was asked for. Nothing is forwarded upstream: a name's real addresses are resolved only by the egress proxy, after
// the policy allows it, and a query cannot carry data out.

/** The fake range: 198.18.0.0/15 (RFC 2544 benchmarking, never routed). */
export const FAKE_NETWORK = "198.18.0.0/15";
const FAKE_BASE = ((198 << 24) | (18 << 16)) >>> 0;
const FAKE_SIZE = 2 ** 17;

const toAddress = (n: number): string => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
function toNumber(address: string): number | undefined {
  const parts = address.split(".");
  if (parts.length !== 4) return undefined;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return undefined;
    n = n * 256 + Number(part);
  }
  return n;
}

/** Whether an IPv4 address (or its IPv4-mapped IPv6 form) is in the fake range. */
export function isFakeAddress(address: string): boolean {
  const n = toNumber(address.replace(/^::ffff:/i, ""));
  return n !== undefined && n >= FAKE_BASE && n < FAKE_BASE + FAKE_SIZE;
}

/**
 * Name ↔ fake address, both ways. The same name keeps its address while it is in use; when every address is taken, the
 * one used least recently is given to the new name.
 */
export class FakeAddresses {
  readonly #byName = new Map<string, number>();
  readonly #byAddress = new Map<number, string>();
  readonly #capacity: number;
  #next = 1;

  /** capacity: how many names at once (default: the whole range but its first and last address). */
  constructor(capacity = FAKE_SIZE - 2) {
    this.#capacity = Math.max(1, Math.min(capacity, FAKE_SIZE - 2));
  }

  /** The name's fake address, giving it one if it has none. Counts as a use. */
  addressFor(name: string): string {
    const known = this.#byName.get(name);
    if (known !== undefined) {
      this.#touch(name, known);
      return toAddress(FAKE_BASE + known);
    }
    let offset: number;
    if (this.#byName.size < this.#capacity) {
      offset = this.#next++;
    } else {
      const [oldest, oldOffset] = this.#byName.entries().next().value as [string, number];
      this.#byName.delete(oldest);
      offset = oldOffset;
    }
    this.#byName.set(name, offset);
    this.#byAddress.set(offset, name);
    return toAddress(FAKE_BASE + offset);
  }

  /** The name a fake address was given to, or undefined. Counts as a use. */
  nameFor(address: string): string | undefined {
    const n = toNumber(address.replace(/^::ffff:/i, ""));
    if (n === undefined || n < FAKE_BASE || n >= FAKE_BASE + FAKE_SIZE) return undefined;
    const name = this.#byAddress.get(n - FAKE_BASE);
    if (name !== undefined) this.#touch(name, n - FAKE_BASE);
    return name;
  }

  get size(): number {
    return this.#byName.size;
  }

  // A Map iterates in insertion order, so moving a name to the end keeps the least recently used one first.
  #touch(name: string, offset: number): void {
    this.#byName.delete(name);
    this.#byName.set(name, offset);
  }
}

// ---- names ---------------------------------------------------------------------------------------------------------

/**
 * How a queried name is answered:
 *  - "outside": a fake address (A), nothing for AAAA;
 *  - "proxy": the proxy's real address, so programs that use the proxy variables keep working;
 *  - "refused": NXDOMAIN. The stack's own services (single labels), localhost, reverse lookups and names that are not
 *    host names.
 */
export type NameKind = "outside" | "proxy" | "refused";

const LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;
const REFUSED_SUFFIXES = ["localhost", "arpa", "invalid"];

/** name: lower-cased, no trailing dot. search: the resolver's search domains (a short name may arrive with one appended). */
export function classifyName(name: string, proxyHost: string, search: readonly string[] = []): NameKind {
  if (name.length === 0 || name.length > 253) return "refused";
  const labels = name.split(".");
  if (!labels.every((label) => LABEL.test(label))) return "refused";
  const short = search.reduce((n, domain) => (n.endsWith(`.${domain}`) ? n.slice(0, -domain.length - 1) : n), name);
  if (name === proxyHost || short === proxyHost) return "proxy";
  if (!short.includes(".")) return "refused";
  if (REFUSED_SUFFIXES.some((suffix) => name === suffix || name.endsWith(`.${suffix}`))) return "refused";
  return "outside";
}

// ---- messages ------------------------------------------------------------------------------------------------------

export const TYPE_A = 1;
export const TYPE_AAAA = 28;
const CLASS_IN = 1;
export const RCODE = { ok: 0, formErr: 1, servFail: 2, nxDomain: 3, notImp: 4 } as const;

export interface DnsQuestion {
  /** Lower-cased, without the trailing dot. */
  name: string;
  type: number;
  klass: number;
  /** The question section exactly as it arrived, echoed in the answer. */
  raw: Buffer;
}
export interface DnsQuery {
  id: number;
  flags: number;
  /** Absent when the message is not one question we can read (the answer is then FORMERR or NOTIMP). */
  question?: DnsQuestion;
}

/** Reads a query's header and its single question, or null for something that is not a query at all. */
export function parseQuery(message: Buffer): DnsQuery | null {
  if (message.length < 12) return null;
  const id = message.readUInt16BE(0);
  const flags = message.readUInt16BE(2);
  if (flags & 0x8000) return null; // a response, not a query
  if (message.readUInt16BE(4) !== 1) return { id, flags };
  const labels: string[] = [];
  let at = 12;
  for (;;) {
    const length = message[at];
    if (length === undefined || length & 0xc0) return { id, flags }; // truncated, or compression in a question
    at += 1;
    if (length === 0) break;
    if (at + length > message.length) return { id, flags };
    labels.push(message.toString("latin1", at, at + length).toLowerCase());
    at += length;
    if (at - 12 > 255) return { id, flags };
  }
  if (at + 4 > message.length) return { id, flags };
  return {
    id,
    flags,
    question: {
      name: labels.join("."),
      type: message.readUInt16BE(at),
      klass: message.readUInt16BE(at + 2),
      raw: message.subarray(12, at + 4),
    },
  };
}

/** An answer to a query: the rcode, and at most one A record. */
export function buildResponse(query: DnsQuery, rcode: number, address?: string, ttl = 60): Buffer {
  const question = query.question?.raw ?? Buffer.alloc(0);
  const answer = address !== undefined && query.question ? Buffer.alloc(16) : Buffer.alloc(0);
  if (answer.length > 0) {
    answer.writeUInt16BE(0xc00c, 0); // the name: a pointer to the question's
    answer.writeUInt16BE(TYPE_A, 2);
    answer.writeUInt16BE(CLASS_IN, 4);
    answer.writeUInt32BE(ttl, 6);
    answer.writeUInt16BE(4, 10);
    answer.writeUInt32BE(toNumber(address as string) ?? 0, 12);
  }
  const header = Buffer.alloc(12);
  header.writeUInt16BE(query.id, 0);
  // QR, the query's opcode and RD, AA (we are the authority for these answers), RA.
  header.writeUInt16BE(0x8000 | (query.flags & 0x7900) | 0x0400 | 0x0080 | (rcode & 0xf), 2);
  header.writeUInt16BE(query.question ? 1 : 0, 4);
  header.writeUInt16BE(answer.length > 0 ? 1 : 0, 6);
  return Buffer.concat([header, question, answer]);
}

export interface DnsOptions {
  addresses: FakeAddresses;
  /** The proxy's host name as the sandbox's proxy variables name it (egress). */
  proxyHost: string;
  /** The proxy's real IPv4 address, or undefined when it cannot be resolved right now. */
  proxyAddress: () => Promise<string | undefined>;
  search?: readonly string[];
  /** TTL of a fake answer, in seconds. */
  ttl?: number;
}

/** Answers one DNS message; null when it is not a query and gets no answer. */
export function createDnsAnswerer(options: DnsOptions): (message: Buffer) => Promise<Buffer | null> {
  const ttl = options.ttl ?? 60;
  return async (message) => {
    const query = parseQuery(message);
    if (!query) return null;
    if ((query.flags >> 11) & 0xf) return buildResponse(query, RCODE.notImp); // only standard queries
    const { question } = query;
    if (!question) return buildResponse(query, RCODE.formErr);
    if (question.klass !== CLASS_IN) return buildResponse(query, RCODE.notImp);
    const kind = classifyName(question.name, options.proxyHost, options.search);
    if (kind === "refused") return buildResponse(query, RCODE.nxDomain);
    // Only A records: an empty answer for AAAA (and anything else) makes clients use the IPv4 address.
    if (question.type !== TYPE_A) return buildResponse(query, RCODE.ok);
    if (kind === "proxy") {
      const address = await options.proxyAddress();
      return address ? buildResponse(query, RCODE.ok, address, 5) : buildResponse(query, RCODE.servFail);
    }
    return buildResponse(query, RCODE.ok, options.addresses.addressFor(question.name), ttl);
  };
}
