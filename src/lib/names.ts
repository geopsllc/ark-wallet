// On-chain names (delegate / validator usernames) by address, kept on disk per API so tables draw
// names on their first paint instead of addresses that later turn into names. Refreshed whenever the
// app reads the full delegate or validator list again.

const PREFIX = "names.v1:";
const AT = "names.at:";
const mem = new Map<string, Record<string, string>>();

const norm = (address: string) => (address.startsWith("0x") || address.startsWith("0X") ? address.toLowerCase() : address);

function load(base: string): Record<string, string> {
  let m = mem.get(base);
  if (!m) {
    try {
      m = JSON.parse(localStorage.getItem(PREFIX + base) ?? "{}") as Record<string, string>;
    } catch {
      m = {};
    }
    mem.set(base, m);
  }
  return m;
}

/** The name last seen for this address, or null (synchronous, for a first paint). */
export function knownName(base: string, address: string): string | null {
  return load(base)[norm(address)] || null;
}

/** Whether a full list was saved for this API (then an address missing from it has no name). */
export function hasNames(base: string): boolean {
  return Object.keys(load(base)).length > 0;
}

/** Whether the saved names are older than `ms` (or there are none). */
export function namesOlderThan(base: string, ms: number): boolean {
  try {
    return !hasNames(base) || !(Date.now() - Number(localStorage.getItem(AT + base)) < ms);
  } catch {
    return true;
  }
}

/** Adds names to the saved ones (new or renamed validators), without counting as a full list. */
export function addNames(base: string, entries: Iterable<[string, string]>) {
  if (!hasNames(base)) return; // the first full list is still to be read
  const m = load(base);
  for (const [address, name] of entries) if (address && name) m[norm(address)] = name;
  try {
    localStorage.setItem(PREFIX + base, JSON.stringify(m));
  } catch {}
}

/** Replaces the saved names with a freshly read full list. */
export function rememberNames(base: string, entries: Iterable<[string, string]>) {
  const m: Record<string, string> = {};
  for (const [address, name] of entries) if (address && name) m[norm(address)] = name;
  mem.set(base, m);
  try {
    localStorage.setItem(PREFIX + base, JSON.stringify(m));
    localStorage.setItem(AT + base, String(Date.now()));
  } catch {}
}
