// The DNS-rebinding guard. A page on an attacker's domain can re-point that domain at this machine; its requests then
// reach Rei with the attacker's name in Host. So Rei answers only names that public DNS cannot point here: IP
// addresses, localhost, single-label names (Docker service names such as `control`) and names under suffixes kept for
// local networks, plus the host of REI_PUBLIC_URL and any name in REI_ALLOWED_HOSTS.

/** Suffixes nobody can register in public DNS: mDNS, the reserved home and private-use names, common router names. */
const LOCAL_SUFFIXES = [".local", ".localhost", ".home.arpa", ".internal", ".lan", ".localdomain"];

/** The names to allow besides the built-in ones, lower case and without a port. */
export function allowedHostNames(publicUrl: string | undefined, extra: readonly string[] = []): Set<string> {
  const names = new Set(extra.map(normalise).filter(Boolean));
  if (publicUrl) names.add(normalise(new URL(publicUrl).hostname));
  return names;
}

/** Whether a request to `hostname` (a URL's hostname: IPv6 in brackets, no port) may be answered. */
export function hostAllowed(hostname: string, allowed: ReadonlySet<string>): boolean {
  const name = normalise(hostname);
  if (name === "") return true; // no Host header: not a browser
  if (name.startsWith("[")) return true; // an IPv6 address
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name)) return true;
  if (!name.includes(".") || LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;
  return allowed.has(name);
}

function normalise(name: string): string {
  return name.trim().toLowerCase().replace(/\.$/, "");
}
