<script lang="ts">
  import Pager from "./Pager.svelte";
  import PartyName from "./PartyName.svelte";
  import Sym from "./Sym.svelte";
  import Icon from "./Icon.svelte";
  import DelegateName from "./DelegateName.svelte";
  import { app, TX_PAGE_SIZES } from "../lib/state.svelte";
  import { tick, untrack } from "svelte";
  import { chain, sameAddress } from "../lib/chain";
  import { autoRetryIn } from "../lib/retry";
  import { savedPage, savePage, type TxPage } from "../lib/txcache";
  import { openExternal } from "../lib/backend";
  import { formatArk, formatDate, shortAddress, timeAgo } from "../lib/format";
  import { NETWORKS, type ApiTransaction, type WalletEntry } from "../lib/types";
  import { describeTx } from "../lib/txinfo";

  let { wallet }: { wallet: WalletEntry } = $props();
  const net = $derived(NETWORKS[wallet.network]);

  let filter = $state<"all" | "sent" | "received">("all");
  let page = $state(1);
  let pageCount = $state(1);
  let total = $state(0);
  let txs = $state<ApiTransaction[]>([]);
  let loading = $state(false);
  let error = $state("");

  // Total for the current wallet + filter; lets deep pages be read from the cheaper end (see ark.transactions)
  let totalKey = "";
  /** which page the rows on screen are */
  let shownKey = "";
  let seq = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryIn = $state(0);
  let tries = 0;

  /** Changes with every transaction of this wallet: a page read at the same stamp is still right. */
  const stamp = $derived(app.data[wallet.address] ? `${app.data[wallet.address].nonce}|${app.data[wallet.address].balance}` : "");
  /** a page is read again after this long even if nothing seems to have changed */
  const KEEP_MS = 5 * 60_000;
  const pageKey = () => `${wallet.address}|${filter}|${page}|${app.txPageSize}`;

  function show(r: Pick<TxPage, "data" | "totalCount" | "pageCount">) {
    txs = r.data;
    pageCount = Math.max(1, r.pageCount);
    total = r.totalCount;
    totalKey = `${wallet.address}|${filter}`;
    shownKey = pageKey();
  }

  async function load() {
    const my = ++seq; // only the latest request may update the table (fast page clicks overlap)
    clearTimeout(retryTimer);
    retryIn = 0;
    loading = true;
    const key = `${wallet.address}|${filter}`;
    const want = pageKey();
    if (want !== shownKey) error = ""; // a retry keeps the message until it succeeds
    const base = app.apiUrl(wallet.network);
    const at = stamp;
    const args = [base, wallet.address, filter, page, app.txPageSize] as const;
    try {
      // transient API failures are retried automatically inside ark.* (see lib/retry.ts)
      const r = await chain(wallet.network).transactions(base, wallet.address, page, filter, app.txPageSize, key === totalKey ? total : 0);
      savePage(...args, { ...r, at: Date.now(), stamp: at }); // kept even when you moved on meanwhile
      if (my !== seq) return;
      // the wallet changed but no newer transaction is here yet: the API lists it a moment later.
      // (A validator's balance also grows by the blocks it makes, without a transaction.)
      const lagging = shownAt !== "" && at !== shownAt && want === shownKey && page === 1 && r.totalCount === total && !app.data[wallet.address]?.delegate;
      show(r);
      shownAt = at;
      error = "";
      tries = 0;
      if (lagging) retryTimer = setTimeout(load, 8000);
    } catch (e: any) {
      if (my !== seq) return;
      error = String(e?.message ?? e);
      if (want !== shownKey) txs = []; // rows of this very page stay
      // keep the pager as it was, so another page can still be picked
      if (key !== totalKey) {
        total = 0;
        pageCount = 1;
      }
      // rate limits, 502s and network errors: try again by itself
      retryIn = autoRetryIn(e, tries++);
      if (retryIn) {
        const countdown = () => {
          if (my !== seq) return;
          if (--retryIn <= 0) load();
          else retryTimer = setTimeout(countdown, 1000);
        };
        retryTimer = setTimeout(countdown, 1000);
      }
    } finally {
      if (my === seq) loading = false;
    }
  }
  /** the stamp the rows on screen were read at; "" = rows from an earlier session */
  let shownAt = "";

  /** Draw the page from memory or disk at once, and read it only when it may have changed. */
  function open(force: boolean) {
    const hit = savedPage(app.apiUrl(wallet.network), wallet.address, filter, page, app.txPageSize);
    if (hit && pageKey() !== shownKey) {
      show(hit);
      shownAt = hit.at ? hit.stamp : "";
      error = "";
    }
    const current =
      !!hit && hit.stamp === stamp && Date.now() - hit.at < KEEP_MS && app.isFresh(wallet.address) && hit.data.every((t) => (t.confirmations ?? 1) > 0);
    if (current && !force) {
      seq++; // a request still running is for another page
      clearTimeout(retryTimer);
      retryIn = 0;
      loading = false;
    } else load();
  }

  $effect(() => () => {
    seq++;
    clearTimeout(retryTimer);
  });

  // page / filter / wallet changes, a transaction of this wallet (its nonce or balance moves), Refresh
  let clicks = -1;
  $effect(() => {
    void page;
    void filter;
    void app.txPageSize;
    void wallet.address;
    void stamp;
    const n = app.refreshes[wallet.address] ?? 0;
    const force = clicks !== -1 && n !== clicks;
    clicks = n;
    untrack(() => open(force));
  });
  // rows still waiting for their first confirmation are read again with every refresh of the wallet
  $effect(() => {
    void app.data[wallet.address];
    untrack(() => {
      if (!loading && txs.some((t) => (t.confirmations ?? 1) < 1)) load();
    });
  });

  // Keep the toolbar on one line. First the transaction count gives way; if that is not enough,
  // the pager shows fewer page numbers. Both come back when there is room. Each check runs
  // before the browser paints, so there is no visible flicker.
  let bar = $state<HTMLDivElement>();
  let countEl = $state<HTMLSpanElement>();
  let showCount = $state(true);
  let compact = $state(false);
  let fitting = false;

  function wraps(): boolean {
    if (!bar) return false;
    const items = [...bar.children].filter(
      (el) => !el.classList.contains("spacer") && (el as HTMLElement).offsetParent !== null,
    ) as HTMLElement[];
    if (items.length < 2) return false;
    const mid = (el: HTMLElement) => el.offsetTop + el.offsetHeight / 2;
    const first = mid(items[0]);
    return items.some((el) => Math.abs(mid(el) - first) > 4);
  }

  let again = false;
  async function fit() {
    if (!bar) return;
    if (fitting) {
      again = true; // a resize or page change arrived mid-check: run once more afterwards
      return;
    }
    fitting = true;
    do {
      again = false;
      showCount = true;
      compact = false;
      await tick();
      if (wraps()) {
        showCount = false;
        await tick();
        if (wraps()) {
          compact = true;
          await tick();
        }
      }
    } while (again);
    fitting = false;
  }

  $effect(() => {
    if (!bar) return;
    let lastW = -1;
    const ro = new ResizeObserver(() => {
      const w = bar!.clientWidth;
      if (w !== lastW) {
        lastW = w;
        fit();
      }
    });
    ro.observe(bar);
    return () => ro.disconnect();
  });
  // the pager's width changes with the page numbers; re-check whenever they change
  $effect(() => {
    void page;
    void pageCount;
    void total;
    void app.txPageSize;
    fit();
  });

  /** Change rows per page, staying on the page that holds the first row you were looking at. */
  function setPageSize(n: number) {
    const first = (page - 1) * app.txPageSize;
    app.setTxPageSize(n);
    page = Math.floor(first / n) + 1;
  }

  function setFilter(f: typeof filter) {
    filter = f;
    page = 1;
  }

  const describe = (t: ApiTransaction) => describeTx(t, wallet.address);

  /** Multipayment recipient to name in the row: one of your other wallets if it's among them, else the first. */
  function shownRecipient(payments: { recipientId: string }[]): string {
    const own = new Set(app.wallets.filter((w) => w.address !== wallet.address).map((w) => w.address));
    return (payments.find((p) => own.has(p.recipientId)) ?? payments.find((p) => p.recipientId === wallet.address) ?? payments[0]).recipientId;
  }

</script>

<div class="stack fitlist">
  <div class="row" style="flex-wrap:wrap; row-gap:8px" bind:this={bar}>
    <div class="seg">
      <button class:on={filter === "all"} onclick={() => setFilter("all")}>All</button>
      <button class:on={filter === "received"} onclick={() => setFilter("received")}>Received</button>
      <button class:on={filter === "sent"} onclick={() => setFilter("sent")}>Sent</button>
    </div>
    <span class="faint small num count" class:gone={!showCount} bind:this={countEl}>{total.toLocaleString()} transactions</span>
    <span class="spacer"></span>
    <!-- fixed slot so the spinner never changes the toolbar's width -->
    <span class="spin-slot">{#if loading}<span class="spinner"></span>{/if}</span>
    <Pager bind:page {pageCount} span={compact ? 1 : 2} />
    <select class="psize" title="Transactions per page" value={app.txPageSize} onchange={(e) => setPageSize(+e.currentTarget.value)}>
      {#each TX_PAGE_SIZES as n}<option value={n}>{n} rows</option>{/each}
    </select>
  </div>

  {#if error}
    <div class="notice error row">
      <span>Could not load transactions: {error.replace(/ Try again in \d+s\./, "")}{retryIn ? ` · Retrying in ${retryIn}s…` : ""}</span>
      <span class="spacer"></span>
      <button class="btn small" onclick={load}><Icon name="refresh" size={13} /> Retry</button>
    </div>
  {/if}

  <div class="panel tablebox">
    <table class="list">
      <thead>
        <tr>
          <th class="c-tx">Transaction</th>
          <th class="c-id">Tx ID</th>
          <th class="c-memo">Memo</th>
          <th class="right c-amt">Amount</th>
          <th class="right c-date">Date</th>
        </tr>
      </thead>
      <tbody>
        {#each txs as t (t.id)}
          {@const r = describe(t)}
          {@const payments = (t.asset?.payments ?? []) as { recipientId: string }[]}
          <tr>
            <td>
              <div class="row" style="gap:11px">
                <div class="ticon {r.dir}"><Icon name={r.icon} size={15} /></div>
                <div style="min-width:0">
                  <div class="row" style="gap:6px">
                    <span style="font-weight:500">{r.label}</span>
                    {#if (t.confirmations ?? 1) < 1}<span class="badge warn">Pending</span>{/if}
                  </div>
                  <div class="faint small ellipsis">
                    {#if r.votes}
                      {#each r.votes.filter((v) => v.length > 1) as v, i}{i > 0 ? " " : ""}<span class="vote" class:green={v[0] === "+"} class:red={v[0] !== "+"}>{v[0] === "+" ? "+" : "-"}<DelegateName network={wallet.network} publicKey={v.slice(1)} link /></span>{/each}
                    {:else if r.counterparty}
                      <span class="cp"><span class="pre">{r.dir === "in" ? "from" : "to"}</span><PartyName network={wallet.network} address={r.counterparty} fill /></span>
                    {:else if payments.length}
                      <span class="cp"><span class="pre">to</span><PartyName network={wallet.network} address={shownRecipient(payments)} fill />{#if payments.length > 1}<span class="more">+ {payments.length - 1}</span>{/if}</span>
                    {:else}
                      <span class="cp"><span class="pre">by</span><PartyName network={wallet.network} address={t.sender} fill /></span>
                    {/if}
                  </div>
                </div>
              </div>
            </td>
            <td class="c-id">
              <button
                class="xlink mono txid"
                title="{t.id} · open in explorer"
                onclick={() => openExternal(app.explorerTx(wallet.network, t.id))}
              >{shortAddress(t.id, 6)}<Icon name="external" size={11} /></button>
            </td>
            <td class="c-memo memo muted" title={t.vendorField ?? ""}><div class="clamp2">{t.vendorField ?? ""}</div></td>
            <td class="right num c-amt">
              {#if r.amount !== 0n}
                <div class:green={r.amount > 0n} class:red={r.amount < 0n} style="font-weight:500">
                  {r.amount > 0n ? "+" : "−"}{formatArk(r.amount < 0n ? -r.amount : r.amount)}<Sym network={wallet.network} />
                </div>
              {/if}
              <div class="faint small" title={t.sender === wallet.address ? "Fee you paid" : "Fee paid by the sender"}>
                fee {formatArk(t.fee, 8, 0)}<Sym network={wallet.network} />{sameAddress(t.sender, wallet.address) ? "" : " (sender)"}
              </div>
            </td>
            <td class="right c-date">
              {#if t.timestamp}
                {@const when = new Date(t.timestamp.unix * 1000)}
                <div class="small" title={formatDate(t.timestamp.unix)}>{timeAgo(t.timestamp.unix)}</div>
                <div class="faint small">
                  {Date.now() / 1000 - t.timestamp.unix < 86400 * 30
                    ? when.toLocaleDateString()
                    : when.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}
                </div>
              {/if}
            </td>
          </tr>
        {:else}
          {#if !loading && !error}
            <tr><td colspan="5" class="muted" style="text-align:center;padding:40px">No transactions yet</td></tr>
          {/if}
        {/each}
      </tbody>
    </table>
  </div>
</div>

<style>
  /* counterparty line: "from"/"to"/"by", then the name or address, then "+ N" for multipayments.
     A raw address fills the rest of the cell (cut in the middle), so addresses end at the cell's right edge. */
  .cp {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
  }
  .pre,
  .more {
    flex-shrink: 0;
  }
  .count.gone {
    display: none;
  }
  .spin-slot {
    width: 16px;
    height: 16px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .psize {
    width: auto;
    height: 24px;
    padding: 0 20px 0 7px;
    font-size: 11.5px;
    background-position:
      calc(100% - 12px) 50%,
      calc(100% - 8px) 50%;
    background-size:
      4px 4px,
      4px 4px;
    border-radius: 6px;
  }
  .txid {
    white-space: nowrap;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 12px;
    color: var(--accent);
  }
  .memo {
    font-size: 12.5px;
  }
  /* memos wrap onto a second line, and only then truncate (a row is already two lines tall) */
  .clamp2 {
    white-space: normal;
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    overflow: hidden;
    line-height: 1.35;
  }
  /* Column plan: Memo is exactly wide enough for "Thanks for your votes" on one line (127px of text + 24px
     padding = 152px; longer memos wrap onto a second line), Tx ID 144 + Amount 216 (fits a Mainsail gas fee
     plus "(sender)") + Date 104 are fixed, and Transaction takes whatever is left. Memo shows while
     Transaction can keep >= 200px (200 + 152 + 464 = 816, so it still shows in a 1120px window). Date and Tx ID drop out when keeping them
     would push Transaction below 228px. */
  .c-memo {
    width: 152px;
  }
  .c-id {
    width: 144px;
  }
  .c-amt {
    width: 216px;
  }
  .c-date {
    width: 104px;
  }
  @container (max-width: 816px) {
    .c-memo {
      display: none;
    }
  }
  @container (max-width: 692px) {
    .c-date {
      display: none;
    }
  }
  @container (max-width: 588px) {
    .c-id {
      display: none;
    }
  }
  .ticon {
    width: 32px;
    height: 32px;
    border-radius: 9px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    background: rgba(255, 255, 255, 0.05);
    color: var(--muted);
  }
  .ticon.in {
    background: var(--green-soft);
    color: var(--green);
  }
  .ticon.out {
    background: var(--accent-soft);
    color: var(--accent);
  }
</style>
