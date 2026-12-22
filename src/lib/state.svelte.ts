import { backend } from "./backend";
import { chain, sameAddress } from "./chain";
import { ms, noteBlockTransactions } from "./mainsail";
import { fetchHistory, fetchPrice, type PriceInfo } from "./price";
import { describeTx, involves, type TxRow } from "./txinfo";
import { pickColor } from "./colors";
import { forgetPages } from "./txcache";
import type { RetryMode } from "./retry";
import {
  DEFAULT_SETTINGS,
  NETWORKS,
  type FeeChoice,
  type NetworkId,
  type PersistedState,
  type Settings,
  type DrainRecord,
  type PayoutAddress,
  type ApiTransaction,
  type Contact,
  type WalletData,
  type WalletEntry,
  isMainsail,
} from "./types";

export type View = { name: "dashboard" } | { name: "wallet"; id: string } | { name: "contacts" } | { name: "settings" };

/** A confirmed on-chain transaction touching one of the user's wallets, shown as an overlay card. */
export interface TxEvent {
  key: string;
  walletId: string;
  network: NetworkId;
  tx: ApiTransaction;
  row: TxRow;
  at: number;
}

/** New blocks are checked this often (ARK block time is 8 s). */
const BLOCK_POLL_MS = 8000;
/** More new blocks than this since the last poll (asleep/offline): reload wallets instead of scanning blocks. */
const MAX_BLOCK_GAP = 20;

interface Toast {
  id: number;
  kind: "ok" | "error" | "info";
  text: string;
  link?: { label: string; url: string };
}

/** Page sizes offered for transaction tables (the Core API allows up to 100). */
export const TX_PAGE_SIZES = [25, 50, 100];

class AppState {
  loaded = $state(false);
  wallets = $state<WalletEntry[]>([]);
  contacts = $state<Contact[]>([]);
  settings = $state<Settings>({ ...DEFAULT_SETTINGS });
  drains = $state<DrainRecord[]>([]);
  #view = $state<View>({ name: "dashboard" });
  /** Panels visited before the current one, oldest first (for Back). */
  #history: View[] = [];
  /** Panels left with Back, most recent last (for Forward); cleared when you open a new panel. */
  #forward: View[] = [];

  get view(): View {
    return this.#view;
  }
  /** Switching panels remembers the previous one so Back can return to it. */
  set view(v: View) {
    const cur = this.#view;
    const same = cur.name === v.name && (cur as any).id === (v as any).id;
    if (!same) {
      this.#history.push(cur);
      if (this.#history.length > 50) this.#history.shift();
      this.#forward = [];
    }
    this.#view = v;
  }

  /** Go back to the last panel that still exists. Returns false when there is nowhere to go. */
  back(): boolean {
    while (this.#history.length) {
      const v = this.#history.pop()!;
      if (v.name === "wallet" && !this.wallet(v.id)) continue; // wallet was removed since
      if (v.name === this.#view.name && (v as any).id === (this.#view as any).id) continue;
      this.#forward.push(this.#view);
      this.#view = v;
      return true;
    }
    return false;
  }

  /** Undo the last Back. Returns false when there is nowhere to go. */
  forward(): boolean {
    while (this.#forward.length) {
      const v = this.#forward.pop()!;
      if (v.name === "wallet" && !this.wallet(v.id)) continue;
      if (v.name === this.#view.name && (v as any).id === (this.#view as any).id) continue;
      this.#history.push(this.#view);
      this.#view = v;
      return true;
    }
    return false;
  }

  data = $state<Record<string, WalletData>>({});
  errors = $state<Record<string, string>>({});
  loading = $state<Record<string, boolean>>({});
  /** wallets loaded since launch; the others are retried until they load */
  private fresh = new Set<string>();
  /** whether the wallet's figures were read since launch (not just last session's) */
  isFresh(address: string): boolean {
    return this.fresh.has(address);
  }
  /** counts the Refresh clicks per address: the open tab reads its own list again too */
  refreshes = $state<Record<string, number>>({});
  refreshNow(w: WalletEntry) {
    this.refreshes[w.address] = (this.refreshes[w.address] ?? 0) + 1;
    this.refreshWallet(w);
  }
  private retryIn: Record<string, number> = {};
  private retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** highest nonce we broadcast per address but the API may not reflect yet */
  pendingNonce = $state<Record<string, bigint>>({});

  price = $state<PriceInfo | null>(null);
  priceError = $state<string | null>(null);
  history = $state<[number, number][]>([]);

  toasts = $state<Toast[]>([]);
  events = $state<TxEvent[]>([]);
  height = $state<Partial<Record<NetworkId, number>>>({});
  /** validators seated per round, from the node where it says (Mainsail milestones change it) */
  seats = $state<Partial<Record<NetworkId, number>>>({});
  private seatsAt: Partial<Record<NetworkId, number>> = {};
  private epoch: Partial<Record<NetworkId, string>> = {};
  producers(n: NetworkId): number {
    return this.seats[n] ?? NETWORKS[n].activeProducers;
  }
  private lastHeight: Partial<Record<NetworkId, number>> = {};
  private watching: Partial<Record<NetworkId, boolean>> = {};
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  private toastSeq = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  apiUrl(network: NetworkId): string {
    return (this.settings.apiUrls[network] || NETWORKS[network].defaultApi).replace(/\/+$/, "");
  }
  /** Mainsail: where signed transactions go */
  txApiUrl(network: NetworkId): string {
    return (this.settings.txApiUrls?.[network] || NETWORKS[network].defaultTxApi || this.apiUrl(network)).replace(/\/+$/, "");
  }
  /** Mainsail: JSON-RPC (gas estimates, contract reads) */
  rpcUrl(network: NetworkId): string {
    return (this.settings.rpcUrls?.[network] || NETWORKS[network].defaultRpc || "").replace(/\/+$/, "");
  }

  explorerTx(network: NetworkId, id: string) {
    return `${NETWORKS[network].explorer}/transactions/${id}`;
  }
  explorerAddress(network: NetworkId, address: string) {
    return `${NETWORKS[network].explorer}/addresses/${address}`;
  }

  wallet(id: string): WalletEntry | undefined {
    return this.wallets.find((w) => w.id === id);
  }

  async init() {
    try {
      const s = (await backend.loadState()) as PersistedState | null;
      if (s && s.wallets) {
        this.wallets = s.wallets;
        this.settings = { ...DEFAULT_SETTINGS, ...s.settings, apiUrls: { ...(s.settings?.apiUrls ?? {}) } };
        this.drains = Array.isArray(s.drains) ? s.drains : [];
        this.contacts = (s.contacts ?? []).filter((c) => c.network in NETWORKS);
        // the prototype's single Worker setting becomes the first named payout address
        const old = (this.settings as any).drain;
        if (old) {
          if (old.payoutAddress && !this.settings.payoutAddresses?.length)
            this.settings.payoutAddresses = [{ id: crypto.randomUUID(), name: "Payout", coin: "usdc", network: "polygon", address: old.payoutAddress }];
          delete (this.settings as any).drain;
          this.persist();
        }
        // address book entries from before networks were stored with them were Polygon
        for (const p of this.settings.payoutAddresses ?? []) {
          if (!p.network) p.network = "polygon";
          if (!p.coin) p.coin = "usdc"; // entries from before USDT were USDC
        }
        delete (this.settings as any).exchangeNetwork;
        // ARK Devnet was replaced by the Mainsail Testnet (different addresses and keys): its wallets
        // and custom API are dropped; mainnet wallets are untouched
        const before = this.wallets.length;
        this.wallets = this.wallets.filter((w) => w.network in NETWORKS);
        const apis = this.settings.apiUrls as Record<string, string>;
        if (before !== this.wallets.length || "devnet" in apis) {
          delete apis.devnet;
          this.persist();
        }
        // give older wallets distinct colors once
        let assigned = false;
        for (const w of this.wallets) {
          if (!w.color) {
            w.color = pickColor(this.wallets.map((x) => x.color));
            assigned = true;
          }
        }
        if (assigned) this.persist();
      }
    } catch (e) {
      this.toast("error", `Could not load saved data: ${e}`);
    }
    this.loaded = true;
    // last loaded figures show at once (and stay if a first load fails); the load below replaces them
    for (const w of this.wallets) {
      const d = lastData()[w.address];
      if (d && !this.data[w.address]) this.data[w.address] = d;
    }
    this.refreshAll();
    this.refreshPrice();
    this.restartTimer();
    this.startWatcher();
  }

  // ---------- live block watcher ----------

  startWatcher() {
    if (this.watchTimer) clearInterval(this.watchTimer);
    const tick = () => {
      const nets = new Set(this.wallets.map((w) => w.network));
      for (const n of nets) this.watchNetwork(n);
    };
    tick();
    this.watchTimer = setInterval(tick, BLOCK_POLL_MS);
    // read the delegate / validator names now, so transaction tables draw names on their first visit
    for (const n of new Set(this.wallets.map((w) => w.network))) chain(n).addressName(this.apiUrl(n), "").catch(() => {});
  }

  /** The network was reset under a running app: forget what was learned on the old chain and reload. */
  private chainReset(net: NetworkId) {
    const mine = this.wallets.filter((w) => w.network === net);
    for (const w of mine) delete this.pendingNonce[w.address];
    this.lastHeight[net] = undefined;
    this.seatsAt[net] = 0;
    mine.forEach((w) => this.refreshWallet(w, "background"));
  }

    private async watchNetwork(net: NetworkId) {
    if (this.watching[net]) return;
    this.watching[net] = true;
    try {
      const base = this.apiUrl(net);
      if (NETWORKS[net].family === "mainsail" && Date.now() - (this.seatsAt[net] ?? 0) > 10 * 60_000) {
        this.seatsAt[net] = Date.now();
        ms.chainInfo(base)
          .then(({ epoch, seats }) => {
            if (seats) this.seats[net] = seats;
            const was = this.epoch[net];
            this.epoch[net] = epoch;
            if (was !== undefined && epoch && was !== epoch) this.chainReset(net);
          })
          .catch(() => (this.seatsAt[net] = 0));
      }
      const newest = await chain(net).tipHeight(base);
      const last = this.lastHeight[net] ?? 0;
      // a node a few blocks behind the one that answered last time: nothing new
      if (newest < last && last - newest <= MAX_BLOCK_GAP) return;
      if (newest < last) {
        // the chain went backwards: a reset (or a different node behind the URL)
        this.chainReset(net);
        this.lastHeight[net] = newest;
        return;
      }
      const prev = this.lastHeight[net];
      this.height[net] = newest;
      if (prev === undefined || newest <= prev) {
        this.lastHeight[net] ??= newest;
        return;
      }
      const mine = this.wallets.filter((w) => w.network === net);
      if (newest - prev > MAX_BLOCK_GAP) {
        // we were asleep / offline for a while: just reload everything quietly
        mine.forEach((w) => this.refreshWallet(w, "background"));
        this.lastHeight[net] = newest;
        return;
      }
      const blocks = await chain(net).blocksInRange(base, prev + 1, newest);
      // the API can lag a moment behind /blockchain: only advance once every block is visible
      if (blocks.length < newest - prev) return;
      const touched = new Set<string>();
      for (const b of blocks.filter((b) => b.transactions > 0)) {
        const txs = await chain(net).blockTransactions(base, b.id);
        if (NETWORKS[net].family === "mainsail") noteBlockTransactions(base, txs);
        for (const tx of txs) {
          const hit = mine.filter((w) => involves(tx, w.address));
          if (!hit.length) continue;
          hit.forEach((w) => touched.add(w.id));
          // one card per transaction: a transfer between your own wallets shows once, from the
          // sending wallet ("Sent … to <your other wallet>"), not as a Sent and a Received card
          const w = hit.find((x) => sameAddress(x.address, tx.sender)) ?? hit[0];
          const key = tx.id;
          if (!this.events.some((e) => e.key === key)) {
            this.events.push({ key, walletId: w.id, network: net, tx, row: describeTx(tx, w.address), at: Date.now() });
          }
        }
      }
      this.lastHeight[net] = newest;
      for (const w of mine) if (touched.has(w.id)) this.refreshWallet(w, "background");
    } catch {
      // background calls do not retry; lastHeight is unchanged, so the next poll covers this gap
    } finally {
      this.watching[net] = false;
    }
  }

  dismissEvent(key: string) {
    this.events = this.events.filter((e) => e.key !== key);
  }

  restartTimer() {
    if (this.timer) clearInterval(this.timer);
    const secs = Math.max(10, this.settings.refreshSeconds || 60);
    let tick = 0;
    this.timer = setInterval(() => {
      tick++;
      this.refreshAll("background");
      if ((tick * secs) % 300 < secs) this.refreshPrice();
    }, secs * 1000);
  }

  async persist() {
    const state: PersistedState = {
      version: 1,
      wallets: $state.snapshot(this.wallets),
      settings: $state.snapshot(this.settings),
      drains: $state.snapshot(this.drains),
      contacts: $state.snapshot(this.contacts),
    };
    try {
      await backend.saveState(state);
    } catch (e) {
      this.toast("error", `Could not save: ${e}`);
    }
  }

  // ---------- contacts ----------

  /** The contact saved for an address, if any. */
  contact(network: NetworkId, address: string): Contact | undefined {
    return this.contacts.find((c) => c.network === network && sameAddress(c.address, address));
  }

  /** Save a contact (a new one, or changes to the one with `id`). Returns an error text, or "". */
  saveContact(c: Omit<Contact, "id"> & { id?: string }): string {
    const name = c.name.trim();
    if (!name) return "Enter a name";
    if (this.wallets.some((w) => w.network === c.network && sameAddress(w.address, c.address))) return "That address is one of your wallets";
    const dup = this.contacts.find((x) => x.id !== c.id && x.network === c.network && sameAddress(x.address, c.address));
    if (dup) return `That address is saved as "${dup.name}"`;
    const entry: Contact = { id: c.id ?? crypto.randomUUID(), name, network: c.network, address: c.address, note: c.note?.trim() || undefined };
    const i = this.contacts.findIndex((x) => x.id === entry.id);
    if (i >= 0) this.contacts[i] = entry;
    else this.contacts.push(entry);
    this.contacts.sort((a, b) => a.name.localeCompare(b.name));
    this.persist();
    return "";
  }

  removeContact(id: string) {
    this.contacts = this.contacts.filter((c) => c.id !== id);
    this.persist();
  }

  // ---------- wallets ----------

  addWallet(entry: Omit<WalletEntry, "id" | "addedAt" | "autoName">): WalletEntry | null {
    if (this.wallets.some((w) => w.network === entry.network && sameAddress(w.address, entry.address))) {
      this.toast("info", "That wallet is already in your collection");
      return null;
    }
    const auto = !entry.name.trim();
    this.wallets.push({
      ...entry,
      name: auto ? `Wallet ${this.wallets.length + 1}` : entry.name.trim(),
      autoName: auto,
      color: pickColor(this.wallets.map((x) => x.color)),
      id: crypto.randomUUID(),
      addedAt: Date.now(),
    });
    const w = this.wallets[this.wallets.length - 1]; // the reactive proxy
    this.persist();
    this.refreshWallet(w);
    return w;
  }

  renameWallet(id: string, name: string) {
    const w = this.wallet(id);
    if (!w) return;
    w.name = name.trim() || w.name;
    w.autoName = false;
    this.persist();
  }

  removeWallet(id: string) {
    const gone = this.wallet(id);
    if (gone && !this.wallets.some((w) => w.id !== id && w.address === gone.address)) forgetPages(gone.address);
    this.wallets = this.wallets.filter((w) => w.id !== id);
    if (this.view.name === "wallet" && this.view.id === id) this.view = { name: "dashboard" };
    this.persist();
  }

  moveWallet(id: string, delta: number) {
    const i = this.wallets.findIndex((w) => w.id === id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= this.wallets.length) return;
    const arr = [...this.wallets];
    [arr[i], arr[j]] = [arr[j], arr[i]];
    this.wallets = arr;
    this.persist();
  }

  /**
   * Reload a wallet. "interactive" (user action, first load) retries transient errors and reports
   * failures; "background" (timer, block watcher) makes a single attempt and, when it fails but we
   * already have data, keeps the data quietly: the next poll will catch up.
   */
  async refreshWallet(entry: WalletEntry, mode: RetryMode = "interactive") {
    const w = this.wallets.find((x) => x.id === entry.id) ?? entry; // always mutate the reactive copy
    this.loading[w.address] = true;
    try {
      const d = await chain(w.network).wallet(this.apiUrl(w.network), w.address, mode);
      this.data[w.address] = d;
      delete this.errors[w.address];
      this.fresh.add(w.address);
      delete this.retryIn[w.address];
      rememberData(d);
      let changed = false;
      if (d.publicKey && !w.publicKey) {
        w.publicKey = d.publicKey;
        changed = true;
      }
      // Unnamed wallets (or ones still on a default "Wallet N" name) take their delegate username
      const auto = w.autoName ?? /^Wallet \d+$/.test(w.name);
      const onChainName = d.delegate?.username || d.username;
      if (auto && onChainName && w.name !== onChainName) {
        w.name = onChainName;
        w.autoName = true;
        changed = true;
      }
      if (changed) this.persist();
      const pend = this.pendingNonce[w.address];
      // Core reports the last used nonce, Mainsail the next one to use
      const confirmed = isMainsail(w.network) ? BigInt(d.nonce) > (pend ?? 0n) : BigInt(d.nonce) >= (pend ?? 0n);
      if (pend !== undefined && confirmed) delete this.pendingNonce[w.address];
    } catch (e: any) {
      if (mode === "interactive" || !this.data[w.address]) this.errors[w.address] = e?.message ?? String(e);
      // not loaded since launch (nothing, or only last session's figures): try again soon, backing
      // off to a minute, rather than waiting for the next refresh or a block that touches it
      if (!this.fresh.has(w.address) && !this.retryTimers.has(w.address)) {
        const wait = (this.retryIn[w.address] = Math.min(60_000, (this.retryIn[w.address] ?? 2_500) * 2));
        this.retryTimers.set(
          w.address,
          setTimeout(() => {
            this.retryTimers.delete(w.address);
            const still = this.wallets.find((x) => x.id === w.id);
            if (still && !this.fresh.has(w.address)) this.refreshWallet(still, "background");
          }, wait),
        );
      }
    } finally {
      this.loading[w.address] = false;
    }
  }

  refreshAll(mode: RetryMode = "interactive") {
    for (const w of this.wallets) this.refreshWallet(w, mode);
  }

  /** Nonce to use for the next transaction from this wallet. */
  nextNonce(address: string, network: NetworkId = "mainnet"): string {
    const d = this.data[address];
    const n = BigInt(d?.nonce ?? "0");
    const p = this.pendingNonce[address];
    if (isMainsail(network)) {
      // Mainsail: the API nonce is the next one to use
      return (p !== undefined && p + 1n > n ? p + 1n : n).toString();
    }
    return ((p !== undefined && p > n ? p : n) + 1n).toString();
  }

  markBroadcast(address: string, nonce: string) {
    this.pendingNonce[address] = BigInt(nonce);
    const w = this.wallets.find((x) => sameAddress(x.address, address));
    if (!w) return;
    // Watch for the confirmation instead of guessing when it lands: read the wallet every 2 s
    // (Core: 4 s, its API is shared and stricter) until its nonce moves, for up to a minute, then
    // refresh it once. A block takes ~8 s, so the new state shows ~2 s after the block rather than
    // whenever the block watcher's next poll or a fixed timer comes round.
    const mainsail = isMainsail(w.network);
    const every = mainsail ? 2000 : 4000;
    const until = Date.now() + 60_000;
    const sent = BigInt(nonce);
    const check = async () => {
      if (this.pendingNonce[w.address] !== sent) return; // confirmed and refreshed meanwhile, or a newer send took over
      try {
        const d = await chain(w.network).wallet(this.apiUrl(w.network), w.address, "background");
        const n = BigInt(d.nonce);
        if (mainsail ? n > sent : n >= sent) {
          this.refreshWallet(w, "background");
          return;
        }
      } catch {
        // the next check (or the block watcher) covers it
      }
      if (Date.now() < until) setTimeout(check, every);
      else this.refreshWallet(w, "background");
    };
    setTimeout(check, every);
  }

  // ---------- price ----------

  async refreshPrice() {
    const cur = this.settings.currency;
    try {
      this.price = await fetchPrice(cur);
      this.priceError = null;
    } catch (e: any) {
      this.priceError = e?.message ?? String(e);
    }
    try {
      this.history = await fetchHistory(cur, 7);
    } catch {
      /* chart is optional */
    }
  }

  isDelegate(w: WalletEntry): boolean {
    return !!this.data[w.address]?.delegate;
  }
  /** Wallets counted in the portfolio total: mainnet, and delegates only when the setting says so
   *  (by default they're left out, because a delegate's balance is shared out to voters). */
  get portfolioWallets(): WalletEntry[] {
    const all = this.settings.includeDelegates;
    return this.wallets.filter((w) => w.network === "mainnet" && (all || !this.isDelegate(w)));
  }
  get portfolioArk(): bigint {
    return this.portfolioWallets.reduce((s, w) => s + BigInt(this.data[w.address]?.balance ?? "0"), 0n);
  }
  get delegateArk(): bigint {
    return this.wallets
      .filter((w) => w.network === "mainnet" && this.isDelegate(w))
      .reduce((s, w) => s + BigInt(this.data[w.address]?.balance ?? "0"), 0n);
  }
  get portfolioFiat(): number | null {
    return this.price ? (Number(this.portfolioArk) / 1e8) * this.price.price : null;
  }

  fiatValue(network: NetworkId, arktoshi: string | bigint | undefined): number | null {
    if (!NETWORKS[network].hasFiatValue || !this.price || arktoshi === undefined) return null;
    return (Number(BigInt(arktoshi)) / 1e8) * this.price.price;
  }

  // ---------- settings ----------

  /** Rows per page for every transaction table; saved with the settings. */
  get txPageSize(): number {
    const n = this.settings.txPageSize ?? 25;
    return TX_PAGE_SIZES.includes(n) ? n : 25;
  }
  setTxPageSize(n: number) {
    if (TX_PAGE_SIZES.includes(n) && this.settings.txPageSize !== n) {
      this.settings.txPageSize = n;
      this.persist();
    }
  }

  get payoutAddresses(): PayoutAddress[] {
    return this.settings.payoutAddresses ?? [];
  }
  addPayoutAddress(name: string, coin: string, network: string, address: string): PayoutAddress {
    const p = { id: crypto.randomUUID(), name: name.trim(), coin, network, address: address.trim() };
    this.settings.payoutAddresses = [...this.payoutAddresses, p];
    this.persist();
    return p;
  }
  updatePayoutAddress(id: string, patch: Partial<Omit<PayoutAddress, "id">>) {
    const p = this.payoutAddresses.find((x) => x.id === id);
    if (p) {
      Object.assign(p, patch);
      this.persist();
    }
  }
  removePayoutAddress(id: string) {
    this.settings.payoutAddresses = this.payoutAddresses.filter((x) => x.id !== id);
    if (this.settings.lastPayoutId === id) delete this.settings.lastPayoutId;
    this.persist();
  }
  setLastPayout(id: string) {
    if (this.settings.lastPayoutId !== id) {
      this.settings.lastPayoutId = id;
      this.persist();
    }
  }
  addDrain(r: DrainRecord) {
    this.drains = [r, ...this.drains].slice(0, 200);
    this.persist();
  }
  /** Forget the exchange history of one wallet (the orders themselves are unaffected). */
  clearDrains(walletId: string) {
    this.drains = this.drains.filter((d) => d.walletId !== walletId);
    this.persist();
  }
  updateDrain(id: string, patch: Partial<DrainRecord>) {
    const r = this.drains.find((x) => x.id === id);
    if (r) {
      Object.assign(r, patch);
      this.persist();
    }
  }

  setIncludeDelegates(on: boolean) {
    if (!!this.settings.includeDelegates !== on) {
      this.settings.includeDelegates = on;
      this.persist();
    }
  }

  setFeeChoice(c: FeeChoice) {
    if (this.settings.feeChoice !== c) {
      this.settings.feeChoice = c;
      this.persist();
    }
  }

  setCurrency(c: string) {
    this.settings.currency = c;
    this.persist();
    this.refreshPrice();
  }

  /** Mainsail: custom transaction API / JSON-RPC (null = the official one). Saved with the next setApiUrl. */
  setMainsailUrls(network: NetworkId, txApi: string | null, rpc: string | null) {
    const n = NETWORKS[network];
    const tx = { ...(this.settings.txApiUrls ?? {}) };
    const rp = { ...(this.settings.rpcUrls ?? {}) };
    if (txApi && txApi.trim().replace(/\/+$/, "") !== n.defaultTxApi) tx[network] = txApi.trim();
    else delete tx[network];
    if (rpc && rpc.trim().replace(/\/+$/, "") !== n.defaultRpc) rp[network] = rpc.trim();
    else delete rp[network];
    this.settings.txApiUrls = tx;
    this.settings.rpcUrls = rp;
  }

  setApiUrl(network: NetworkId, url: string | null) {
    if (url && url.replace(/\/+$/, "") !== NETWORKS[network].defaultApi) this.settings.apiUrls[network] = url.trim();
    else delete this.settings.apiUrls[network];
    this.persist();
    this.data = {};
    delete this.lastHeight[network];
    this.refreshAll();
  }

  // ---------- toasts ----------

  toast(kind: Toast["kind"], text: string, link?: Toast["link"], ms = 6000) {
    const id = ++this.toastSeq;
    this.toasts.push({ id, kind, text, link });
    setTimeout(() => this.dismiss(id), ms);
  }
  dismiss(id: number) {
    this.toasts = this.toasts.filter((t) => t.id !== id);
  }
}

export const app = new AppState();

// ---------- last loaded wallet figures (shown while a load fails) ----------

const DATA_KEY = "walletData.v1";
let lastDataCache: Record<string, WalletData> | null = null;

function lastData(): Record<string, WalletData> {
  if (!lastDataCache) {
    try {
      lastDataCache = JSON.parse(localStorage.getItem(DATA_KEY) ?? "{}");
    } catch {
      lastDataCache = {};
    }
  }
  return lastDataCache!;
}

function rememberData(d: WalletData) {
  const all = lastData();
  all[d.address] = d;
  try {
    localStorage.setItem(DATA_KEY, JSON.stringify(all));
  } catch {}
}
