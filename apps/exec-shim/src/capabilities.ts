// The shim must hold exactly three capabilities once it runs (ADR 0025): SYS_PTRACE and DAC_READ_SEARCH to read another
// uid's /proc/<pid>/fd and environ, NET_BIND_SERVICE for ports 80, 443 and 53. The container starts as root to set up
// exec's network namespace and drops to its own uid with setpriv (containers/exec-shim/start.sh), which leaves the bounding
// set as it was, without a word, when it lacks SETPCAP. So the process checks what it was left with and fails closed: it
// refuses to start as root, with any capability beyond the three in any set (NET_ADMIN above all), or without one of them.

/** CAP_DAC_READ_SEARCH (2), CAP_NET_BIND_SERVICE (10), CAP_SYS_PTRACE (19). */
export const SHIM_CAPABILITIES = (1n << 2n) | (1n << 10n) | (1n << 19n);

/**
 * A log-safe code for what is wrong with the privileges a /proc/self/status shows (`root`, `CapBnd:0x10c0` for
 * capabilities beyond the three, `CapEff-missing:0x4` for one of the three it lacks, `no_CapPrm`), or undefined when the
 * process is not root and holds exactly the three.
 */
export function privilegeProblem(status: string, required = SHIM_CAPABILITIES): string | undefined {
  const field = (name: string) =>
    /^\s*(\S+)/.exec(
      status
        .split("\n")
        .find((l) => l.startsWith(`${name}:`))
        ?.slice(name.length + 1) ?? "",
    )?.[1];
  const uids = status
    .split("\n")
    .find((l) => l.startsWith("Uid:"))
    ?.slice(4)
    .trim()
    .split(/\s+/);
  if (uids?.length !== 4) return "no_Uid";
  if (uids.includes("0")) return "root";
  for (const name of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
    const hex = field(name);
    if (hex === undefined || !/^[0-9a-f]{1,16}$/i.test(hex)) return `no_${name}`;
    const caps = BigInt(`0x${hex}`);
    const extra = caps & ~required;
    if (extra !== 0n) return `${name}:0x${extra.toString(16)}`;
    // The inheritable set may hold less; the ones the shim uses, and the ambient set that keeps them, must hold all three.
    const missing = required & ~caps;
    if (name !== "CapInh" && missing !== 0n) return `${name}-missing:0x${missing.toString(16)}`;
  }
  return undefined;
}
