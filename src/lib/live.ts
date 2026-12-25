// The optional indexer of a network (an ARK Gateway: github.com/geopsllc/ark-gateway): one snapshot, then
// one live stream of blocks with their transactions, instead of asking the API every 8 s. It is only
// told where to continue, never which addresses are yours. Whenever it can't be used, `usable()` is
// false and the block watcher polls the public API as before.
//
// Every event has a position "<run>-<n>", taken strictly in order: a gap or a `reset` means reading the
// snapshot again; a stream opened with `since` first sends what was missed. A Core v3 fork arrives as a
// `reset`: heights may go back and blocks already taken may be gone (state.svelte.ts compares their ids).
import type { HttpResponse } from "./backend";

/** a block's header, in one form for both chains */
export interface LiveBlock {
  height: number;
  id: string;
  /** how many it has */
  transactions: number;
}
export interface LiveSnapshot {
  position: string;
  /** another one means the network was reset */
  genesisHash: string;
  /** newest first */
  blocks: LiveBlock[];
  /** newest first, in the REST API's field names plus the block's height (txHeight) */
  transactions: any[];
  round: { validators: string[] };
  validators: any[];
  /** Core: how many validators there are; `validators` has only the first 100 */
  validatorsTotal?: number;
  supply: string | null;
}
export type LiveMsg = { kind: "open" } | { kind: "event"; id: string; name: string; data: string } | { kind: "closed"; status: number; error: string };

export interface LiveIo {
  get(url: string): Promise<HttpResponse>;
  /** opens the stream; an earlier one is closed */
  open(url: string, on: (m: LiveMsg) => void): Promise<void>;
  close(): void;
}
export interface LiveHandlers {
  /** false: not usable for this network (another chain) */
  snapshot(s: LiveSnapshot): Promise<boolean>;
  /** true when the block is as new as the newest one known */
  block(b: LiveBlock, transactions: any[]): boolean;
  votes(changed: any[]): void;
  /** new or renamed validators, whole (gateways from 0.1.2 on) */
  validators(changed: any[]): void;
  round(r: { validators: string[] }): void;
}

/** a block comes every 8 s: after this long without a new one the public API is asked */
export const STALE_MS = 24_000;
/** how much longer when the public API has no newer one either */
const CONFIRMED_MS = 12_000;
/** how long a reconnecting stream is waited for before polling */
const GRACE_MS = 5_000;
/** pauses between tries while it fails */
const RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000, 120_000];

export const trimIndexer = (url: string) => url.trim().replace(/\/+$/, "");

/** Mainsail says number/hash/transactionsCount, Core height/id/transactions */
const mapBlock = (b: any): LiveBlock => ({ height: b.height ?? b.number, id: b.id ?? b.hash, transactions: b.transactionsCount ?? b.transactions ?? 0 });
/** the height of the block a transaction from the indexer is in */
export const txHeight = (t: any): number => t.height ?? t.blockNumber;

/** The snapshot, or an error saying why it can't be used. */
export async function readSnapshot(io: Pick<LiveIo, "get">, url: string, resetAt = ""): Promise<LiveSnapshot> {
  const r = await io.get(`${url}/v1/snapshot${resetAt && `?p=${encodeURIComponent(resetAt)}`}`);
  if (r.status !== 200) throw new Error(`The indexer answered ${r.status}`);
  const s = r.body;
  if (!s?.position || !s.genesisHash || !s.blocks?.length || !Array.isArray(s.transactions) || !s.round?.validators?.length || !s.validators?.length)
    throw new Error("This is not an ARK Gateway");
  return { ...s, blocks: s.blocks.map(mapBlock) };
}

const parse = (id: string) => {
  const i = id.lastIndexOf("-");
  return { run: id.slice(0, i), n: Number(id.slice(i + 1)) };
};

export class LiveFeed {
  /** what it runs on; "" when stopped */
  url = "";
  private io: LiveIo;
  private on: LiveHandlers;
  private position = "";
  private resetAt = "";
  private freshAt = 0;
  private graceUntil = 0;
  /** refused or unreachable: poll until it opens again */
  private cut = true;
  private paused = false;
  private failures = 0;
  private openedAt = 0;
  /** counts connections, so messages of an earlier one are ignored */
  private gen = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;

  constructor(io: LiveIo, on: LiveHandlers) {
    this.io = io;
    this.on = on;
  }

  /** Nothing needs to be polled: the stream runs, is about to again, or rests while the app is hidden. */
  usable(): boolean {
    if (!this.url || !this.position) return false;
    return this.paused || (!this.cut && (Date.now() - this.freshAt < STALE_MS || Date.now() < this.graceUntil));
  }

  /** The public API has nothing newer either (turns were missed): not stale yet, look again soon. */
  confirm() {
    if (!this.cut) this.freshAt = Math.max(this.freshAt, Date.now() - STALE_MS + CONFIRMED_MS);
  }

  start(url: string) {
    this.stop();
    this.url = url;
    if (url) void this.restart();
  }

  stop() {
    this.hangUp();
    this.url = this.position = this.resetAt = "";
    this.cut = true;
    this.paused = false;
    this.failures = 0;
  }

  /** The app is hidden for long: give the stream's place to someone else. */
  pause() {
    if (this.paused || !this.usable()) return;
    this.hangUp();
    this.paused = true;
  }
  /** Shown again: go on where it stopped, so nothing is missed. */
  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.failures = 0;
    this.graceUntil = Date.now() + GRACE_MS;
    this.connect();
  }

  private hangUp() {
    this.gen++;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.io.close();
    this.openedAt = 0;
  }

  private later(fn: () => void, ms?: number) {
    const wait = ms ?? RETRY_MS[Math.min(this.failures++, RETRY_MS.length - 1)] * (0.8 + Math.random() * 0.4);
    clearTimeout(this.retry);
    this.retry = setTimeout(fn, wait);
  }

  /** Read the snapshot, then go on from there. */
  private async restart() {
    this.hangUp();
    const gen = this.gen;
    try {
      const s = await readSnapshot(this.io, this.url, this.resetAt);
      if (gen !== this.gen) return;
      const good = await this.on.snapshot(s);
      if (gen !== this.gen) return;
      if (!good) throw new Error("The indexer follows another chain");
      this.position = s.position;
      this.resetAt = "";
      this.freshAt = Date.now();
      this.connect();
    } catch {
      if (gen !== this.gen) return;
      this.cut = true;
      this.later(() => void this.restart());
    }
  }

  private connect() {
    this.hangUp();
    const gen = this.gen;
    const take = (m: LiveMsg) => {
      if (gen !== this.gen) return;
      if (m.kind === "open") {
        this.openedAt = Date.now();
        this.cut = false;
      } else if (m.kind === "event") this.event(m.name, m.id, m.data);
      else this.closed();
    };
    this.io.open(`${this.url}/v1/stream?since=${encodeURIComponent(this.position)}`, take).catch(() => gen === this.gen && this.closed());
  }

  private closed() {
    const ran = this.openedAt ? Date.now() - this.openedAt : 0;
    this.openedAt = 0;
    if (ran > 30_000) {
      // it worked until now (a restart, a dropped connection): straight back
      this.failures = 0;
      this.graceUntil = Date.now() + GRACE_MS;
      this.later(() => this.connect(), 500 + Math.random() * 1000);
    } else {
      this.cut = true;
      this.later(() => this.connect());
    }
  }

  private event(name: string, id: string, data: string) {
    try {
      const d = JSON.parse(data);
      if (name === "reset") {
        this.resetAt = String(d.position ?? "");
        this.reread();
        return;
      }
      const have = parse(this.position);
      const p = parse(id);
      if (p.run === have.run && p.n <= have.n) return;
      if (p.run !== have.run || p.n !== have.n + 1) return this.reread();
      this.position = id;
      if (name === "block") {
        this.failures = 0;
        if (this.on.block(mapBlock(d.block), d.transactions ?? [])) this.freshAt = Date.now();
      } else if (name === "votes") this.on.votes(d);
      else if (name === "validators") this.on.validators(d);
      else if (name === "round") this.on.round(d);
      // "fix" corrects the round or time of a block already taken: nothing here shows those
    } catch (e) {
      console.error(e);
      this.reread();
    }
  }

  /** The position is no use any more: a snapshot soon (and with growing pauses if that keeps happening). */
  private reread() {
    this.hangUp();
    this.graceUntil = Date.now() + GRACE_MS;
    if (this.failures) this.cut = true;
    this.later(() => void this.restart(), this.failures ? undefined : 500);
    if (!this.failures) this.failures = 1;
  }
}
