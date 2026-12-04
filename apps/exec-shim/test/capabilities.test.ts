import { describe, expect, it } from "vitest";
import { privilegeProblem } from "../src/capabilities.ts";

type Set = "CapInh" | "CapPrm" | "CapEff" | "CapBnd" | "CapAmb";
const status = (uid: string, caps: Partial<Record<Set, string>> = {}, euid = uid) =>
  [
    "Name:\tnode",
    `Uid:\t${uid}\t${euid}\t${uid}\t${uid}`,
    ...(["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"] as const).map(
      (name) => `${name}:\t${caps[name] ?? "0000000000080404"}`,
    ),
    "NoNewPrivs:\t1",
  ].join("\n");

describe("privilegeProblem", () => {
  it("accepts exactly the three capabilities as a non-root user", () => {
    expect(privilegeProblem(status("10053"))).toBeUndefined();
    expect(privilegeProblem(status("10053", { CapInh: "0000000000000000" }))).toBeUndefined();
  });

  it("refuses root, in any of the uids", () => {
    expect(privilegeProblem(status("0"))).toBe("root");
    expect(privilegeProblem(status("10053", {}, "0"))).toBe("root");
  });

  it("refuses NET_ADMIN or anything else beyond the three, in any set", () => {
    // What setpriv leaves without SETPCAP: SETGID, SETUID and NET_ADMIN still in the bounding set.
    expect(privilegeProblem(status("10053", { CapBnd: "00000000000814c4" }))).toBe("CapBnd:0x10c0");
    expect(privilegeProblem(status("10053", { CapEff: "0000000000081404" }))).toBe("CapEff:0x1000");
    expect(privilegeProblem(status("10053", { CapInh: "0000000000001000" }))).toBe("CapInh:0x1000");
  });

  it("refuses a process that lacks one of the three", () => {
    expect(privilegeProblem(status("10053", { CapEff: "0000000000080400" }))).toBe("CapEff-missing:0x4");
    expect(privilegeProblem(status("10053", { CapAmb: "0000000000000000" }))).toBe("CapAmb-missing:0x80404");
    expect(privilegeProblem(status("10053", { CapBnd: "0000000000000404" }))).toBe("CapBnd-missing:0x80000");
  });

  it("refuses a status it cannot read", () => {
    expect(privilegeProblem("Name:\tnode")).toBe("no_Uid");
    expect(privilegeProblem("Uid:\t10053\t10053\t10053\t10053\nCapPrm:\tzz")).toBe("no_CapInh");
  });
});
