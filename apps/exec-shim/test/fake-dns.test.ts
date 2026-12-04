import { describe, expect, it } from "vitest";
import {
  buildResponse,
  classifyName,
  createDnsAnswerer,
  FakeAddresses,
  isFakeAddress,
  parseQuery,
  RCODE,
  TYPE_A,
  TYPE_AAAA,
} from "../src/fake-dns.ts";

/** A DNS query as a stub resolver sends it, with an EDNS OPT record when `edns` is set. */
function query(name: string, type = TYPE_A, options: { id?: number; flags?: number; edns?: boolean } = {}): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(options.id ?? 0x1234, 0);
  header.writeUInt16BE(options.flags ?? 0x0100, 2); // RD
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(options.edns ? 1 : 0, 10);
  const labels = name
    .split(".")
    .filter((l) => l !== "")
    .map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l, "latin1")]));
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(type, 0);
  tail.writeUInt16BE(1, 2);
  const opt = options.edns ? Buffer.from([0, 0, 41, 0x10, 0, 0, 0, 0, 0, 0, 0]) : Buffer.alloc(0);
  return Buffer.concat([header, ...labels, Buffer.from([0]), tail, opt]);
}

/** rcode and the A answers of a response. */
function read(response: Buffer): { id: number; rcode: number; flags: number; questions: number; answers: string[] } {
  const flags = response.readUInt16BE(2);
  const questions = response.readUInt16BE(4);
  const count = response.readUInt16BE(6);
  let at = 12;
  if (questions) {
    while (response[at] !== 0) at += (response[at] as number) + 1;
    at += 5;
  }
  const answers: string[] = [];
  for (let i = 0; i < count; i++) {
    expect(response.readUInt16BE(at)).toBe(0xc00c);
    expect(response.readUInt16BE(at + 2)).toBe(TYPE_A);
    answers.push([...response.subarray(at + 12, at + 16)].join("."));
    at += 16;
  }
  return { id: response.readUInt16BE(0), rcode: flags & 0xf, flags, questions, answers };
}

describe("FakeAddresses", () => {
  it("gives each name its own address in 198.18.0.0/15 and keeps it", () => {
    const pool = new FakeAddresses();
    const a = pool.addressFor("example.com");
    const b = pool.addressFor("pypi.org");
    expect(a).toBe("198.18.0.1");
    expect(b).toBe("198.18.0.2");
    expect(pool.addressFor("example.com")).toBe(a);
    expect(pool.nameFor(a)).toBe("example.com");
    expect(pool.nameFor(`::ffff:${b}`)).toBe("pypi.org");
    expect(pool.nameFor("198.18.0.99")).toBeUndefined();
    expect(pool.nameFor("10.0.0.1")).toBeUndefined();
    expect(pool.nameFor("not an address")).toBeUndefined();
  });

  it("reaches into the second /16 of the range", () => {
    const pool = new FakeAddresses();
    for (let i = 0; i < 65_535; i++) pool.addressFor(`n${i}.test`);
    expect(pool.addressFor("next.example")).toBe("198.19.0.0");
    expect(isFakeAddress("198.19.0.0")).toBe(true);
  });

  it("recycles the least recently used address when the range is full", () => {
    const pool = new FakeAddresses(2);
    const a = pool.addressFor("a.example");
    const b = pool.addressFor("b.example");
    pool.nameFor(a); // a is used again, so b is now the oldest
    const c = pool.addressFor("c.example");
    expect(c).toBe(b);
    expect(pool.nameFor(b)).toBe("c.example");
    expect(pool.addressFor("a.example")).toBe(a);
    expect(pool.size).toBe(2);
  });

  it("tells fake addresses from others", () => {
    expect(isFakeAddress("198.18.0.1")).toBe(true);
    expect(isFakeAddress("198.19.255.254")).toBe(true);
    expect(isFakeAddress("::ffff:198.18.3.4")).toBe(true);
    expect(isFakeAddress("198.20.0.1")).toBe(false);
    expect(isFakeAddress("198.17.255.255")).toBe(false);
    expect(isFakeAddress("198.18.0.256")).toBe(false);
    expect(isFakeAddress("::1")).toBe(false);
  });
});

describe("classifyName", () => {
  it("answers outside names, the proxy's name, and nothing else", () => {
    expect(classifyName("example.com", "egress")).toBe("outside");
    expect(classifyName("files.pythonhosted.org", "egress")).toBe("outside");
    expect(classifyName("nas.home.internal", "egress")).toBe("outside");
    expect(classifyName("egress", "egress")).toBe("proxy");
    expect(classifyName("control", "egress")).toBe("refused");
    expect(classifyName("rei-exec-1", "egress")).toBe("refused");
    expect(classifyName("localhost", "egress")).toBe("refused");
    expect(classifyName("app.localhost", "egress")).toBe("refused");
    expect(classifyName("1.0.0.127.in-addr.arpa", "egress")).toBe("refused");
    expect(classifyName("x.invalid", "egress")).toBe("refused");
    expect(classifyName("bad name.com", "egress")).toBe("refused");
    expect(classifyName("-bad.com", "egress")).toBe("refused");
    expect(classifyName("", "egress")).toBe("refused");
    expect(classifyName(`${"a".repeat(250)}.com`, "egress")).toBe("refused");
  });

  it("sees a short name through a search domain", () => {
    const search = ["corp.example"];
    expect(classifyName("egress.corp.example", "egress", search)).toBe("proxy");
    expect(classifyName("control.corp.example", "egress", search)).toBe("refused");
    expect(classifyName("pypi.org.corp.example", "egress", search)).toBe("outside");
  });
});

describe("DNS messages", () => {
  it("parses a query with EDNS and rejects responses and short messages", () => {
    const parsed = parseQuery(query("Example.COM.", TYPE_AAAA, { edns: true }));
    expect(parsed?.question).toMatchObject({ name: "example.com", type: TYPE_AAAA, klass: 1 });
    const response = Buffer.from(query("example.com"));
    response.writeUInt16BE(0x8100, 2);
    expect(parseQuery(response)).toBeNull();
    expect(parseQuery(Buffer.alloc(5))).toBeNull();
  });

  it("leaves out the question when it cannot be read", () => {
    const two = query("example.com");
    two.writeUInt16BE(2, 4);
    expect(parseQuery(two)?.question).toBeUndefined();
    const truncated = query("example.com").subarray(0, 16);
    expect(parseQuery(truncated)?.question).toBeUndefined();
    const pointer = Buffer.concat([query("x").subarray(0, 12), Buffer.from([0xc0, 0x0c, 0, 1, 0, 1])]);
    expect(parseQuery(pointer)?.question).toBeUndefined();
    const noType = Buffer.concat([query("x").subarray(0, 12), Buffer.from([1, 0x61, 0, 0])]);
    expect(parseQuery(noType)?.question).toBeUndefined();
  });

  it("builds an answer that echoes the id, the question and RD", () => {
    const q = parseQuery(query("example.com", TYPE_A, { id: 7 }));
    const r = read(buildResponse(q!, RCODE.ok, "198.18.0.9"));
    expect(r).toMatchObject({ id: 7, rcode: 0, questions: 1, answers: ["198.18.0.9"] });
    expect(r.flags & 0x8000).toBeTruthy(); // QR
    expect(r.flags & 0x0100).toBeTruthy(); // RD echoed
  });
});

describe("createDnsAnswerer", () => {
  const make = (proxy: string | null = "10.89.233.3") => {
    const addresses = new FakeAddresses();
    const answer = createDnsAnswerer({ addresses, proxyHost: "egress", proxyAddress: async () => proxy ?? undefined });
    return { addresses, ask: async (m: Buffer) => read((await answer(m))!), answer };
  };

  it("answers an outside name with its fake address, and AAAA with nothing", async () => {
    const { ask, addresses } = make();
    const a = await ask(query("pypi.org"));
    expect(a.rcode).toBe(RCODE.ok);
    expect(a.answers).toEqual(["198.18.0.1"]);
    expect(addresses.nameFor("198.18.0.1")).toBe("pypi.org");
    expect(await ask(query("pypi.org", TYPE_AAAA))).toMatchObject({ rcode: RCODE.ok, answers: [] });
    expect(await ask(query("pypi.org", 65))).toMatchObject({ rcode: RCODE.ok, answers: [] }); // HTTPS record
  });

  it("answers the proxy's name with its real address, or SERVFAIL when it cannot be resolved", async () => {
    expect((await make().ask(query("egress"))).answers).toEqual(["10.89.233.3"]);
    expect(await make(null).ask(query("egress"))).toMatchObject({ rcode: RCODE.servFail, answers: [] });
  });

  it("refuses stack names and odd messages without forwarding anything", async () => {
    const { ask, answer, addresses } = make();
    expect(await ask(query("control"))).toMatchObject({ rcode: RCODE.nxDomain, answers: [] });
    const chaos = query("version.bind");
    chaos.writeUInt16BE(3, chaos.length - 2);
    expect((await ask(chaos)).rcode).toBe(RCODE.notImp);
    expect((await ask(query("example.com", TYPE_A, { flags: 0x2900 }))).rcode).toBe(RCODE.notImp); // UPDATE opcode
    const two = query("example.com");
    two.writeUInt16BE(2, 4);
    expect((await ask(two)).rcode).toBe(RCODE.formErr);
    const response = query("example.com");
    response.writeUInt16BE(0x8100, 2);
    expect(await answer(response)).toBeNull();
    expect(addresses.size).toBe(0);
  });
});
