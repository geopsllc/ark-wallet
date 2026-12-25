import { addNames, hasNames, knownName, namesOlderThan, rememberNames } from "./names";
import { backend } from "./backend";
import { isAlreadyKnown, noteRateLimit, postWithRetry, RateLimitError, respectCooldown, withRetry, type RetryMode } from "./retry";
import type { ApiTransaction, Delegate, WalletData } from "./types";

export class ApiError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
  }
}

export interface Paged<T> {
  data: T[];
  totalCount: number;
  pageCount: number;
}

export interface NodeFeeConfig {
  dynamicEnabled: boolean;
  minFeePool: number;
  minFeeBroadcast: number;
  addonBytes: Record<string, number>;
  staticFees: Record<string, string>;
  /** 7-day stats from /node/fees: type name -> {min, avg, max} in arktoshi */
  stats: Record<string, { min: string; avg: string; max: string }>;
  explorer?: string;
  activeDelegates: number;
  pubKeyHash?: number;
}

export function trimBase(base: string) {
  return base.replace(/\/+$/, "");
}

export function get(base: string, path: string, mode: RetryMode = "interactive"): Promise<any> {
  return withRetry(() => getOnce(base, path, mode), mode);
}

async function getOnce(base: string, path: string, mode: RetryMode): Promise<any> {
  const url = trimBase(base) + path;
  await respectCooldown(url, mode);
  let res;
  try {
    res = await backend.httpGet(url);
  } catch (e: any) {
    throw new ApiError(String(e?.message ?? e)); // network error: no status, retried
  }
  if (res.status === 429) {
    noteRateLimit(url, res.retryAfter);
    throw new RateLimitError(res.retryAfter ?? 30);
  }
  if (res.status === 404) throw new ApiError("Not found", 404);
  if (res.status < 200 || res.status >= 300) {
    const msg = typeof res.body === "object" ? res.body?.message || res.body?.error : String(res.body).slice(0, 120);
    throw new ApiError(`API error ${res.status}${msg ? ": " + msg : ""}`, res.status);
  }
  return res.body;
}

function mapDelegate(d: any): Delegate {
  return {
    username: d.username,
    address: d.address,
    publicKey: d.publicKey,
    votes: String(d.votes ?? "0"),
    rank: d.rank ?? 0,
    isResigned: !!d.isResigned,
    approval: d.production?.approval,
    producedBlocks: d.blocks?.produced,
  };
}

/** Pages deeper than this many rows are read oldest-first when the total is known (see transactions()). */
const DEEP_OFFSET = 20_000;

const feeCache = new Map<string, { at: number; value: NodeFeeConfig }>();
/** address -> registered delegate username (or null), per API base; holds the in-flight promise to dedupe */
const nameCache = new Map<string, Promise<string | null>>();
const delegateCache = new Map<string, Delegate>();

/**
 * Every registered delegate (incl. resigned), by address, per API base. Transaction lists name
 * counterparties by delegate username; looking each address up separately cost one request per
 * row (up to 100 a page), which alone could exhaust the 200 requests/min limit after a few page
 * clicks. The whole directory is ~14 requests of 100, fetched once and refreshed every 30 min.
 */
const DIRECTORY_TTL_MS = 30 * 60_000;
/** The names saved on disk are used this long before all those pages are read again. */
const NAMES_TTL_MS = 12 * 60 * 60_000;
const directories = new Map<string, { at: number; value: Promise<Map<string, Delegate>> }>();

function delegateDirectory(base: string): Promise<Map<string, Delegate>> {
  const hit = directories.get(base);
  if (hit && Date.now() - hit.at < DIRECTORY_TTL_MS) return hit.value;
  const value = (async () => {
    // username order is stable while paging (rank order can shift under us when votes change)
    const page = (n: number) => get(base, `/delegates?limit=100&page=${n}&orderBy=username:asc`);
    const first = await page(1);
    const pageCount: number = first.meta?.pageCount ?? 1;
    const bodies = [first];
    for (let n = 2; n <= pageCount; n += 4) {
      // a few at a time, so a page the user is waiting on is never stuck behind all of them
      const batch = [];
      for (let k = n; k < Math.min(n + 4, pageCount + 1); k++) batch.push(page(k));
      bodies.push(...(await Promise.all(batch)));
    }
    const map = new Map<string, Delegate>();
    for (const b of bodies)
      for (const raw of b.data as any[]) {
        const d = mapDelegate(raw);
        map.set(d.address, d);
        delegateCache.set(base + d.publicKey, d);
      }
    rememberNames(base, [...map.values()].map((d) => [d.address, d.username] as [string, string]));
    return map;
  })();
  directories.set(base, { at: Date.now(), value });
  value.catch(() => {
    if (directories.get(base)?.value === value) directories.delete(base);
  });
  return value;
}

/** requests under way, shared by everything that needs their answer (see delegate) */
const delegateReads = new Map<string, Promise<Delegate>>();
const listReads = new Map<string, Promise<Paged<Delegate>>>();
/** the newest block seen, per API base (see tipHeight) */
const lastBlock = new Map<string, any>();

// The indexer's validators, kept current by its stream: used in place of the API while it runs. Its
// snapshot has the first 100 by rank; anything beyond those is still asked from the API.
let live: { base: string; on: boolean; supply: bigint; total: number; rows: Map<string, any> } | null = null;

/** The indexer's first 100 validators, by public key. Same calls as Mainsail's in mainsail.ts. */
export const liveDelegates = {
  /** takes the snapshot's validators; null forgets them */
  set(base: string, rows: any[] | null, supply: string | null = null, total = 0) {
    live = rows && { base, on: true, supply: BigInt(supply ?? 0), total, rows: new Map(rows.map((v) => [v.publicKey, v])) };
    if (rows) this.named(rows);
  },
  /** new votes and ranks of some validators; one not in the list has no name here, so it stays out */
  merge(rows: any[]) {
    for (const v of rows) {
      const had = live?.rows.get(v.publicKey);
      if (had) live!.rows.set(v.publicKey, { ...had, ...v });
    }
  },
  /** new or renamed validators, whole */
  replace(rows: any[]) {
    if (!live) return;
    for (const v of rows) {
      if (!live.rows.has(v.publicKey) && !delegateCache.has(live.base + v.publicKey)) live.total++;
      live.rows.set(v.publicKey, v);
      delegateCache.delete(live.base + v.publicKey);
    }
    this.named(rows);
  },
  /** off while the indexer can't be used */
  use(on: boolean) {
    if (live) live.on = on;
  },
  named(rows: any[]) {
    for (const v of rows) nameCache.delete(live!.base + v.address);
    addNames(live!.base, rows.map((v) => [v.address, v.username] as [string, string]));
  },
};
function liveRow(l: NonNullable<typeof live>, v: any): Delegate {
  return {
    username: v.username,
    address: v.address,
    publicKey: v.publicKey,
    votes: String(v.votes ?? "0"),
    rank: v.rank ?? 0,
    isResigned: !!v.resigned,
    approval: l.supply > 0n ? Number((BigInt(v.votes ?? 0) * 1_000_000n) / l.supply) / 10_000 : undefined,
    producedBlocks: v.produced,
  };
}
/** Ranks from..to, or null when the indexer doesn't have each of them. */
function liveRanks(base: string, from: number, to: number): Delegate[] | null {
  const l = live;
  if (!l?.on || l.base !== base) return null;
  const hits = [...l.rows.values()].filter((v) => !v.resigned && v.rank >= from && v.rank <= to).sort((a, b) => a.rank - b.rank);
  return hits.length === to - from + 1 && hits.every((v, i) => v.rank === from + i) ? hits.map((v) => liveRow(l, v)) : null;
}

export const ark = {
  async wallet(base: string, address: string, mode: RetryMode = "interactive"): Promise<WalletData> {
    try {
      const { data } = await get(base, `/wallets/${address}`, mode);
      const a = data.attributes ?? {};
      return {
        address,
        publicKey: data.publicKey ?? null,
        balance: String(data.balance ?? "0"),
        nonce: String(data.nonce ?? "0"),
        secondPublicKey: a.secondPublicKey ?? null,
        vote: a.vote ?? null,
        delegate: a.delegate
          ? {
              username: a.delegate.username,
              rank: a.delegate.rank,
              resigned: !!a.delegate.resigned,
              voteBalance: a.delegate.voteBalance,
            }
          : null,
        coldWallet: !data.publicKey,
        loadedAt: Date.now(),
      };
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        // Never seen on chain: empty cold wallet
        return {
          address,
          publicKey: null,
          balance: "0",
          nonce: "0",
          secondPublicKey: null,
          vote: null,
          delegate: null,
          coldWallet: true,
          loadedAt: Date.now(),
        };
      }
      throw e;
    }
  },

  /**
   * One page of a wallet's transactions, newest first.
   *
   * Deep pages are expensive for the API, and much more so newest-first: on api.ark.io a
   * newest-first query more than ~20k rows deep usually runs into the server's ~3.2s query
   * timeout (HTTP 500), while the same rows read oldest-first come back in 1-2.5s at any depth.
   * So once the total is known, deep pages are read oldest-first (reversed, so the result is
   * identical) and newest-first is only the fallback.
   */
  async transactions(
    base: string,
    address: string,
    page: number,
    filter: "all" | "sent" | "received",
    limit = 25,
    knownTotal = 0,
  ): Promise<Paged<ApiTransaction>> {
    const suffix = filter === "all" ? "" : `/${filter}`;
    const path = (p: number, dir: "asc" | "desc") =>
      `/wallets/${address}/transactions${suffix}?page=${p}&limit=${limit}&orderBy=timestamp:${dir}`;
    const offset = (page - 1) * limit;
    const newestFirst = async (mode: RetryMode = "interactive") => {
      const body = await get(base, path(page, "desc"), mode);
      return {
        data: body.data as ApiTransaction[],
        totalCount: body.meta?.totalCount ?? 0,
        pageCount: body.meta?.pageCount ?? 1,
      };
    };
    if (offset < DEEP_OFFSET || !knownTotal || offset >= knownTotal) return newestFirst();

    // same rows, read oldest-first: rows [start, start + take) in ascending order, reversed
    const oldestFirst = async (n: number, again = true): Promise<Paged<ApiTransaction>> => {
      const take = Math.min(limit, n - offset);
      const start = n - offset - take;
      const first = Math.floor(start / limit) + 1;
      const pages = (start % limit) + take > limit ? [first, first + 1] : [first];
      const bodies = await Promise.all(pages.map((p) => get(base, path(p, "asc"))));
      const total: number = bodies[0].meta?.totalCount ?? n;
      // new transactions arrived since the total was counted: the window moved, read it again
      if (total !== n && again && offset < total) return oldestFirst(total, false);
      const rows = bodies.flatMap((b) => b.data as ApiTransaction[]);
      return {
        data: rows.slice(start % limit, (start % limit) + take).reverse(),
        totalCount: total,
        pageCount: Math.max(1, Math.ceil(total / limit)),
      };
    };
    try {
      return await oldestFirst(knownTotal);
    } catch (e) {
      if (!(e instanceof ApiError) || (e.status !== undefined && e.status < 500)) throw e;
      return newestFirst("background");
    }
  },

  async delegates(base: string, page: number, search = "", limit = 51): Promise<Paged<Delegate>> {
    const q = search.trim() ? `&username=${encodeURIComponent(`%${search.trim().toLowerCase()}%`)}` : "";
    const known = q ? null : liveRanks(base, (page - 1) * limit + 1, page * limit);
    if (known) return { data: known, totalCount: live!.total, pageCount: Math.max(1, Math.ceil(live!.total / limit)) };
    const p = get(base, `/delegates?page=${page}&limit=${limit}&orderBy=rank:asc${q}`).then((body) => {
      const data = (body.data as any[]).map(mapDelegate);
      data.forEach((d) => delegateCache.set(base + d.publicKey, d));
      return { data, totalCount: body.meta?.totalCount ?? data.length, pageCount: body.meta?.pageCount ?? 1 };
    });
    if (page === 1 && !q) {
      listReads.set(base, p);
      const done = () => listReads.get(base) === p && listReads.delete(base);
      p.then(done, done);
    }
    return p;
  },

  async delegate(base: string, publicKey: string): Promise<Delegate> {
    const row = live?.on && live.base === base ? live.rows.get(publicKey) : undefined;
    if (row) return liveRow(live!, row);
    const key = base + publicKey;
    const cached = delegateCache.get(key);
    if (cached) return cached;
    if (/^0[23][0-9a-f]{64}$/i.test(publicKey) && directories.has(base)) {
      // the directory is loaded or on its way: wait for it rather than spend a request
      const found = await delegateDirectory(base).then(() => delegateCache.get(key), () => undefined);
      if (found) return found;
    }
    // several labels ask for the same validator at once: one request, or none when the list of
    // forging validators being read right now has it
    const running = delegateReads.get(key);
    if (running) return running;
    const p = (async () => {
      await null; // lets a caller that also wants the list start it first
      await listReads.get(base)?.catch(() => {});
      const listed = delegateCache.get(key);
      if (listed) return listed;
      const { data } = await get(base, `/delegates/${publicKey}`);
      const d = mapDelegate(data);
      delegateCache.set(key, d);
      return d;
    })().finally(() => delegateReads.delete(key));
    delegateReads.set(key, p);
    return p;
  },

  /** Known on-chain name for an address: its registered delegate username, if any. Cached. */
  addressName(base: string, address: string): Promise<string | null> {
    const key = base + address;
    let p = nameCache.get(key);
    if (!p && hasNames(base)) {
      // answer from the saved names at once; twice a day the list is read again in the background
      if (namesOlderThan(base, NAMES_TTL_MS)) delegateDirectory(base).catch(() => {});
      return Promise.resolve(knownName(base, address));
    }
    if (!p) {
      p = delegateDirectory(base).then(
        (dir) => dir.get(address)?.username ?? null,
        // directory unavailable (rate limit / outage): leave the address unnamed for now
        () => {
          nameCache.delete(key);
          return null;
        },
      );
      nameCache.set(key, p);
    }
    return p;
  },

  async fees(base: string, force = false): Promise<NodeFeeConfig> {
    const hit = feeCache.get(base);
    if (!force && hit && Date.now() - hit.at < 5 * 60_000) return hit.value;
    const [cfg, fees] = await Promise.all([get(base, "/node/configuration"), get(base, "/node/fees?days=7")]);
    const c = cfg.data;
    const dyn = c.transactionPool?.dynamicFees ?? {};
    const stats: NodeFeeConfig["stats"] = {};
    const g1 = fees?.data?.["1"] ?? {};
    for (const [k, v] of Object.entries<any>(g1)) stats[k] = { min: v.min, avg: v.avg, max: v.max };
    const staticFees: Record<string, string> = {};
    for (const [k, v] of Object.entries<any>(c.constants?.fees?.staticFees ?? {})) staticFees[k] = String(v);
    const value: NodeFeeConfig = {
      dynamicEnabled: !!dyn.enabled,
      minFeePool: Number(dyn.minFeePool ?? 0),
      minFeeBroadcast: Number(dyn.minFeeBroadcast ?? 0),
      addonBytes: dyn.addonBytes ?? {},
      staticFees,
      stats,
      explorer: c.explorer,
      activeDelegates: c.constants?.activeDelegates ?? 51,
    };
    feeCache.set(base, { at: Date.now(), value });
    return value;
  },

  /**
   * Current chain height. /blocks/last answers as fast as /blockchain and is the whole block, so
   * blocksInRange needs no second request for it. (/blocks?orderBy=height:desc takes 2.5-3.5s and
   * fails about half the time.)
   */
  async tipHeight(base: string): Promise<number> {
    const body = await get(base, "/blocks/last", "background");
    lastBlock.set(base, body);
    return body.data.height as number;
  },

  /** Whether this block is on the chain the API serves; null when it can't say. */
  async hasBlock(base: string, height: number, id: string): Promise<boolean | null> {
    try {
      const body = await get(base, `/blocks/${height}`, "background");
      return body.data?.id === undefined ? null : body.data.id === id;
    } catch (e) {
      return e instanceof ApiError && e.status === 404 ? false : null;
    }
  },

  /**
   * Blocks in a height range (inclusive), lowest first, one /blocks/{height} each: since
   * 2026-12-14 api.ark.io limits /blocks list queries (?height.from=…) to about one per 25 s per IP,
   * while single blocks are not limited. The watcher asks for at most MAX_BLOCK_GAP (20). A block
   * the API doesn't have yet is left out (the caller waits until every block is visible).
   */
  async blocksInRange(base: string, from: number, to: number): Promise<{ id: string; height: number; transactions: number }[]> {
    const heights = Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
    const got = await Promise.all(heights.map((h) => (lastBlock.get(base)?.data?.height === h ? lastBlock.get(base) : get(base, `/blocks/${h}`, "background").catch(() => null))));
    return got
      .filter((b) => b?.data?.id)
      .map((b) => ({ id: b.data.id, height: b.data.height, transactions: b.data.transactions ?? 0 }))
      .sort((a, b) => a.height - b.height);
  },

  /** All transactions in a block (a block holds at most 150). */
  async blockTransactions(base: string, blockId: string): Promise<ApiTransaction[]> {
    const out: ApiTransaction[] = [];
    for (let page = 1; page <= 3; page++) {
      const body = await get(base, `/blocks/${blockId}/transactions?limit=100&page=${page}`, "background");
      out.push(...body.data);
      if (!body.meta?.next) break;
    }
    return out;
  },

  /** Check a custom API URL: returns nethash + pubKeyHash + height. */
  async probe(base: string): Promise<{ pubKeyHash: number; nethash: string; height: number; version?: string }> {
    const [crypto, chain, cfg] = await Promise.all([
      get(base, "/node/configuration/crypto"),
      get(base, "/blockchain"),
      get(base, "/node/configuration").catch(() => null),
    ]);
    return {
      pubKeyHash: crypto.data.network.pubKeyHash,
      nethash: crypto.data.network.nethash,
      height: chain.data.block.height,
      version: cfg?.data?.core?.version,
    };
  },

  async broadcast(base: string, tx: Record<string, any>): Promise<{ accepted: boolean; message: string }> {
    const { res, retried } = await postWithRetry(() => backend.httpPost(trimBase(base) + "/transactions", { transactions: [tx] }));
    const body = res.body ?? {};
    const id = tx.id as string;
    const accepted: string[] = body?.data?.accept ?? [];
    if (res.status >= 200 && res.status < 300 && accepted.includes(id)) {
      return { accepted: true, message: "Transaction accepted by the network" };
    }
    const err = body?.errors?.[id];
    // an earlier post that only looked failed (a 502 on its way back) got it there
    if (retried && err && isAlreadyKnown(err)) return { accepted: true, message: "Transaction accepted by the network" };
    const msg =
      (err && (Array.isArray(err) ? err.map((e: any) => e.message).join("; ") : err.message)) ||
      body?.message ||
      `Node responded with status ${res.status}`;
    return { accepted: false, message: msg };
  },
};
