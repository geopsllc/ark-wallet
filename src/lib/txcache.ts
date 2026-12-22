// Transaction pages already read. The first page of each wallet is also kept on disk, so opening a
// wallet draws its latest transactions at once (even while the API is failing) and then updates them.
import type { ApiTransaction } from "./types";

export interface TxPage {
  data: ApiTransaction[];
  totalCount: number;
  pageCount: number;
  /** when it was read (ms); 0 = from an earlier session */
  at: number;
  /** the wallet's nonce and balance when it was asked for */
  stamp: string;
}

const PREFIX = "txs.v1:";
/** pages kept in memory */
const MAX_PAGES = 40;
/** rows and characters kept on disk per wallet */
const DISK_ROWS = 25;
const DISK_CHARS = 300_000;

const mem = new Map<string, TxPage>();
const diskKey = (base: string, address: string) => `${PREFIX}${base}|${address}`;
const keyOf = (base: string, address: string, filter: string, page: number, size: number) => `${base}|${address}|${filter}|${page}|${size}`;

export function savedPage(base: string, address: string, filter: string, page: number, size: number): TxPage | null {
  const hit = mem.get(keyOf(base, address, filter, page, size));
  if (hit) return hit;
  if (filter !== "all" || page !== 1) return null;
  try {
    const p = JSON.parse(localStorage.getItem(diskKey(base, address)) ?? "null") as TxPage | null;
    if (!p || !Array.isArray(p.data)) return null;
    return { ...p, pageCount: Math.max(1, Math.ceil(p.totalCount / size)), at: 0 };
  } catch {
    return null;
  }
}

/** A payout received: of its (often hundreds of) recipients, only this wallet's part is shown, so only that is kept. */
function slim(t: ApiTransaction, address: string): ApiTransaction {
  const payments = t.asset?.payments as { recipientId: string }[] | undefined;
  const same = (a: string) => a?.toLowerCase() === address.toLowerCase();
  if (!payments || payments.length < 2 || same(t.sender)) return t;
  return { ...t, asset: { ...t.asset, payments: payments.filter((x) => same(x.recipientId)) } };
}

export function savePage(base: string, address: string, filter: string, page: number, size: number, p: TxPage) {
  const key = keyOf(base, address, filter, page, size);
  mem.delete(key);
  mem.set(key, p);
  if (mem.size > MAX_PAGES) mem.delete(mem.keys().next().value!);
  if (filter !== "all" || page !== 1) return;
  try {
    // payouts sent keep all their recipients: when 25 such rows are too much, fewer are kept
    for (let rows = DISK_ROWS; rows > 0; rows = Math.floor(rows / 2)) {
      const text = JSON.stringify({ ...p, data: p.data.slice(0, rows).map((t) => slim(t, address)) });
      if (text.length > DISK_CHARS) continue;
      localStorage.setItem(diskKey(base, address), text);
      return;
    }
    localStorage.removeItem(diskKey(base, address));
  } catch {}
}

/** A removed wallet leaves nothing behind. */
export function forgetPages(address: string) {
  for (const k of [...mem.keys()]) if (k.includes(`|${address}|`)) mem.delete(k);
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(PREFIX) && k.endsWith(`|${address}`)) localStorage.removeItem(k);
  } catch {}
}
