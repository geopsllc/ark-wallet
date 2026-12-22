<script lang="ts" module>
  import type { Delegate as Producer } from "../lib/types";
  /** the first page as last read, per API: drawn at once when the tab opens again */
  const lastList = new Map<string, { data: Producer[]; pageCount: number; at: number }>();
</script>

<script lang="ts">
  import Address from "./Address.svelte";
  import Pager from "./Pager.svelte";
  import Sym from "./Sym.svelte";
  import ConfirmTx from "./ConfirmTx.svelte";
  import Icon from "./Icon.svelte";
  import { app } from "../lib/state.svelte";
  import { chain, sameAddress } from "../lib/chain";
  import { openExternal } from "../lib/backend";
  import { arkToNumber, formatArk, shortAddress } from "../lib/format";
  import { autoRetryIn } from "../lib/retry";
  import { untrack } from "svelte";
  import { bestVote, notPaying, payoutNotes, perDay, rewardText, sharingList, sharingOf, type Sharing } from "../lib/rewards";
  import { NETWORKS, type Delegate, type TxDraft, type WalletEntry } from "../lib/types";

  let { wallet }: { wallet: WalletEntry } = $props();

  const net = $derived(NETWORKS[wallet.network]);
  const data = $derived(app.data[wallet.address]);
  const votedKey = $derived(data?.vote ?? null);
  const evm = $derived(net.family === "mainsail");
  /** active forging / validating set: 51 delegates on Core; on Mainsail what the node's roundValidators says (53 since block 25,810,084, 51 before); one page shows all of them */
  const active = $derived(app.producers(wallet.network));
  const who = $derived(net.producer);
  const Who = $derived(who[0].toUpperCase() + who.slice(1));
  const isMine = (key: string) => (evm ? sameAddress(key, votedKey) : key === votedKey);

  let current = $state<Delegate | null>(null);
  let list = $state<Delegate[]>([]);
  let page = $state(1);
  let pageCount = $state(1);
  let search = $state("");
  let loading = $state(false);
  let error = $state("");
  let draft = $state<TxDraft | null>(null);
  let searchTimer: ReturnType<typeof setTimeout> | undefined;

  $effect(() => {
    const key = votedKey;
    current = null;
    if (key) chain(wallet.network).delegate(app.apiUrl(wallet.network), key).then((d) => (current = d)).catch(() => {});
  });

  let loadedAt = 0;
  let seq = 0;
  let tries = 0;
  let retryIn = $state(0);
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** `quiet`: a background re-read of the vote totals, with no spinner and no error banner */
  async function load(quiet = false) {
    const my = ++seq; // only the latest request may update the table
    clearTimeout(retryTimer);
    retryIn = 0;
    if (!quiet) loading = true;
    loadedAt = Date.now();
    const base = app.apiUrl(wallet.network);
    const first = page === 1 && !search.trim();
    try {
      const r = await chain(wallet.network).delegates(base, page, search, active);
      if (my !== seq) return;
      list = r.data;
      pageCount = r.pageCount;
      if (first) {
        producers = r.data;
        lastList.set(base, { data: r.data, pageCount: r.pageCount, at: Date.now() });
      }
      error = ""; // a successful re-read clears an earlier failure
      tries = 0;
      // the card for the validator you vote for shows its totals too
      const key = votedKey;
      const mine = key ? r.data.find((d) => isMine(d.publicKey)) : undefined;
      if (mine) current = mine;
      else if (key && (quiet || !current)) chain(wallet.network).delegate(base, key).then((d) => { if (key === votedKey) current = d; }).catch(() => {});
    } catch (e: any) {
      if (my !== seq || (quiet && !error)) return; // a failed background re-read says nothing
      error = String(e?.message ?? e);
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
  $effect(() => () => {
    seq++;
    clearTimeout(retryTimer);
  });

  // the vote totals follow the chain: re-read them as blocks arrive (at most every 30 s) ...
  $effect(() => {
    void app.height[wallet.network];
    untrack(() => {
      if (loadedAt && !loading && !retryIn && Date.now() - loadedAt >= 30_000) load(true);
    });
  });
  // ... when Refresh is clicked ...
  let clicks = -1;
  $effect(() => {
    const n = app.refreshes[wallet.address] ?? 0;
    if (clicks !== -1 && n !== clicks) untrack(() => load());
    clicks = n;
  });
  // ... and at once when this wallet's own vote changes (a vote just went through)
  let seenVote: string | null | undefined = undefined;
  $effect(() => {
    const k = votedKey;
    if (seenVote !== undefined && k !== seenVote) untrack(() => load(true));
    seenVote = k;
  });

  $effect(() => {
    void page;
    void wallet.network;
    void active; // one page holds every seat: Mainsail's number arrives after the start
    untrack(() => {
      const saved = page === 1 && !search.trim() ? lastList.get(app.apiUrl(wallet.network)) : undefined;
      if (saved && !loadedAt) {
        list = producers = saved.data;
        pageCount = saved.pageCount;
        loadedAt = saved.at;
        if (Date.now() - saved.at < 30_000) return; // just read: the next block re-reads it
      }
      load();
    });
  });

  // ---------- rewards: what your vote pays, and the vote that would pay the most (lib/rewards.ts) ----------
  /** the validators with a seat, with their votes now: page 1 of the list without a search */
  let producers = $state<Delegate[]>([]);
  let shares = $state<Sharing[] | null>(null);
  $effect(() => {
    void app.height[wallet.network]; // asked as blocks arrive, read at most every 10 minutes
    const n = wallet.network;
    sharingList(n).then((s) => {
      if (n === wallet.network) shares = s;
    });
  });
  const weight = $derived(arkToNumber(data?.balance ?? "0"));
  /** a validator's vote for itself keeps its seat and is usually left out of the split: no projection, no suggestion */
  const selfVote = $derived(!!votedKey && !!current && sameAddress(current.address, wallet.address));
  const share = $derived(current ? sharingOf(shares, current.address) : undefined);
  const nowDay = $derived(shares?.length && current && !selfVote ? perDay(share, current, weight, true, active) : null);
  const best = $derived(shares && !selfVote ? bestVote(shares, producers, weight, active, (d) => isMine(d.publicKey)) : null);
  /** under 1% more isn't worth a switch: vote totals move that much by themselves */
  const settled = $derived(!!best && !!votedKey && (isMine(best.d.publicKey) || (nowDay !== null && best.day < nowDay * 1.01)));
  /** the Rewards column: once shares were measured, for a wallet with a balance */
  const showPay = $derived(!!shares?.length && weight > 0);
  const HOW = "its measured share x what it forges a day x your part of its votes (yours included). Shares are measured from real payouts every 6 hours; other voters' changes and fees are not followed.";
  function shareTitle(s: Sharing, d: Delegate, mine: boolean) {
    if (notPaying(s)) return `${s.username} has made no payout for over 48 hours`;
    const day = perDay(s, d, weight, mine, active);
    const limits = [s.minArk ? `minimum about ${Math.round(s.minArk).toLocaleString("en-US")} ${net.token}` : "", s.capArk ? `counts at most about ${Math.round(s.capArk).toLocaleString("en-US")} ${net.token}` : ""].filter(Boolean).join(", ");
    return `Pays its voters ${s.share}% of what it forges${limits ? ` (${limits})` : ""}.${weight > 0 ? ` For your balance: about ${rewardText(day)} ${net.token} a day.` : ""}`;
  }

  function onSearch() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      if (page !== 1) page = 1;
      else load();
    }, 300);
  }

  const balanceText = $derived(`${formatArk(data?.balance ?? "0")} ${net.token}`);

  function vote(d: Delegate) {
    const s = sharingOf(shares, d.address);
    const weightText = s && weight > 0 ? `${balanceText} · about ${rewardText(perDay(s, d, weight, false, active))} ${net.token} a day` : balanceText;
    const switching = votedKey && !isMine(d.publicKey);
    // Mainsail switches with a single vote() call
    const votes = switching && !evm ? [`-${votedKey}`, `+${d.publicKey}`] : [`+${d.publicKey}`];
    draft = {
      kind: "vote",
      title: switching ? "Switch vote" : "Vote",
      summary: switching
        ? [
            ["Unvote", current ? `${current.username}` : shortAddress(votedKey!, 8)],
            ["Vote for", `${d.username || shortAddress(d.address, 8)} (rank ${d.rank})`],
            ["Voting weight", weightText],
          ]
        : [
            ["Vote for", `${d.username || shortAddress(d.address, 8)} (rank ${d.rank})`],
            ["Voting weight", weightText],
          ],
      fields: { votes },
      total: 0n,
    };
    const notes = s ? payoutNotes(s) : [];
    if (notes.length) draft.summary.push(["Payouts", notes.join(" ")]);
  }

  function unvote() {
    if (!votedKey) return;
    draft = {
      kind: "vote",
      title: "Unvote",
      summary: [["Unvote", current ? current.username : shortAddress(votedKey, 8)]],
      fields: { votes: evm ? ["-"] : [`-${votedKey}`] },
      total: 0n,
    };
  }

  function pct(d: Delegate) {
    return d.approval !== undefined ? `${d.approval.toFixed(2)}%` : "";
  }
</script>

{#snippet suggestion()}
  {#if best && !settled}
    {@const b = best}
    {@const notes = payoutNotes(b.s)}
    <span class="small earn" title="{b.d.username} would pay this wallet the most: about {rewardText(b.day)} {net.token} a day{nowDay !== null ? `, ${rewardText(b.day - nowDay)} more than now` : ""}. Projection: {HOW}">
      Best: <b class="who">{b.d.username}</b> <span class="amount">≈ <b class="num">{rewardText(b.day)}<Sym network={wallet.network} /></b>/day</span>
      {#if nowDay !== null}<span class="num up diff">(+{rewardText(b.day - nowDay)})</span>{/if}
    </span>
    {#if notes.length}
      <span class="caution" title={notes.join(" ")}><Icon name="alert" size={14} /></span>
    {/if}
    <button class="btn small" onclick={() => vote(b.d)}>{#if votedKey}<Icon name="swap" size={13} /> Switch{:else}Vote{/if}</button>
  {:else if shares && !shares.length}
    <span class="small faint" title="The explorer measures shares from payouts every 6 hours and has found none yet">No sharing measured yet</span>
  {/if}
{/snippet}

<div class="stack fitlist">
  <div class="current card">
    {#if votedKey}
      <div class="row">
        <div class="vicon"><Icon name="vote" size={20} /></div>
        <div style="flex:1;min-width:0">
          <div class="muted small">Currently voting for</div>
          {#if current}
            <div class="row" style="gap:10px">
              <span class="dname">{current.username || shortAddress(current.address, 8)}</span>
              {#if current.isResigned}<span class="badge red">Resigned</span>
              {:else if current.rank && current.rank <= active}<span class="badge green"><span class="word">Active ·</span> #{current.rank}</span>
              {:else}<span class="badge warn">Standby · #{current.rank}</span>{/if}
              {#if nowDay !== null}
                {#if share}<span class="badge {notPaying(share) ? 'red' : 'green'}" title={shareTitle(share, current, true)}>{#if notPaying(share)}Not paying{:else}<span class="word">Shares</span> {share.share}%{/if}</span>
                  {@const myNotes = payoutNotes(share)}
                  {#if myNotes.length}<span class="caution" title={myNotes.join(" ")}><Icon name="alert" size={14} /></span>{/if}
                {/if}
                <span class="small earn" title={share ? `Projected rewards for your vote: ${HOW}` : `No public sharing of 50% or more was measured for ${current.username}`}>
                  {#if share}<span>≈ <b class="num">{rewardText(nowDay)}<Sym network={wallet.network} /></b>/day</span>{:else}<span class="faint">no measured rewards</span>{/if}
                </span>
              {/if}
              {#if best && settled}
                <span class="badge accent" title="Of the validators that share, yours pays you the most (or within 1% of it). Projection: {HOW}"><Icon name="check" size={12} /> Best Rewards</span>
              {/if}
            </div>
            <div class="faint small">
              <button class="xlink mono" title="Open in explorer" onclick={() => openExternal(app.explorerAddress(wallet.network, current!.address))}>
                <span>{current.address}</span> <Icon name="external" size={11} />
              </button>
            </div>
          {:else}
            <div class="mono small">{votedKey}</div>
          {/if}
        </div>
        {@render suggestion()}
        <button class="btn danger" onclick={unvote}>Unvote</button>
      </div>
      {#if current && (current.isResigned || !current.rank || current.rank > active)}
        <div class="notice warn" style="margin-top:12px">
          This {who} is {current.isResigned ? "resigned" : `not in the active ${active}`} and is not {evm ? "producing blocks" : "forging"}. Consider switching your vote.
        </div>
      {/if}
    {:else}
      <div class="row">
        <div class="vicon off"><Icon name="vote" size={20} /></div>
        <div style="flex:1;min-width:0">
          <div style="font-weight:600">Not voting</div>
          <div class="muted small">Pick a {who} below. Voting is free of risk: your {net.token} never leaves your wallet.</div>
        </div>
        {@render suggestion()}
      </div>
    {/if}
  </div>

  <div class="row" style="flex-wrap:wrap; row-gap:8px">
    <div class="search">
      <Icon name="search" size={14} />
      <input bind:value={search} oninput={onSearch} placeholder="Search {who}s" spellcheck="false" autocomplete="off" maxlength="20" />
    </div>
    <span class="spacer"></span>
    {#if loading}<span class="spinner"></span>{/if}
    <Pager bind:page {pageCount} />
  </div>

  {#if error}
    <div class="notice error row">
      <span>Could not load {who}s: {error.replace(/ Try again in \d+s\./, "")}{retryIn ? ` · Retrying in ${retryIn}s…` : ""}</span>
      <span class="spacer"></span>
      <button class="btn small" onclick={() => load()}><Icon name="refresh" size={13} /> Retry</button>
    </div>
  {/if}

  <div class="panel tablewrap tablebox">
    <table class="list">
      <thead>
        <tr><th class="c-rank">Rank</th><th>{Who}</th>{#if showPay}<th class="right c-pay" title="Projected rewards for this wallet's whole balance: {HOW}">Pays / day</th>{/if}<th class="right c-votes">Votes</th><th class="right c-appr">Approval</th><th class="right c-act"></th></tr>
      </thead>
      <tbody>
        {#each list as d (d.publicKey)}
          {@const own = app.wallets.find((w) => w.network === wallet.network && sameAddress(w.address, d.address))}
          {@const mine = isMine(d.publicKey)}
          {@const rowShare = sharingOf(shares, d.address)}
          <tr class:mine>
            <td class="num c-rank" class:faint={!d.rank || d.rank > active}>{d.rank || "–"}</td>
            <td>
              <div class="row">
                <span style="font-weight:500">{d.username || shortAddress(d.address, 8)}</span>
                {#if d.isResigned}<span class="badge red">Resigned</span>{/if}
                {#if mine}<span class="badge accent">Your vote</span>{/if}
                {#if rowShare}<span class="badge {notPaying(rowShare) ? 'red' : 'green'}" title={shareTitle(rowShare, d, mine)}>{#if notPaying(rowShare)}Not paying{:else}<span class="wide">Shares</span> {rowShare.share}%{/if}</span>
                  {@const rowNotes = payoutNotes(rowShare)}
                  {#if rowNotes.length}<span class="caution" title={rowNotes.join(" ")}><Icon name="alert" size={14} /></span>{/if}
                {/if}
              </div>
              <div class="small muted">
                <!-- same behaviour as addresses in the transaction list: your own wallet opens its panel, others the explorer -->
                <button
                  class="xlink"
                  title={own ? `${d.address} · open ${own.name}` : `${d.address} · open in explorer`}
                  onclick={() => (own ? (app.view = { name: "wallet", id: own.id }) : openExternal(app.explorerAddress(wallet.network, d.address)))}
                >
                  <Address address={d.address} tail={6} />
                  <Icon name={own ? "chevron" : "external"} size={11} />
                </button>
              </div>
            </td>
            {#if showPay}
              <td class="right num c-pay" title={rowShare ? shareTitle(rowShare, d, mine) : "No public sharing of 50% or more was measured"}>
                {#if rowShare && !(mine && selfVote)}
                  <span class:top={best?.d.publicKey === d.publicKey}>{rewardText(perDay(rowShare, d, weight, mine, active))}<Sym network={wallet.network} /></span>
                {:else}<span class="faint">–</span>{/if}
              </td>
            {/if}
            <td class="right num c-votes">{formatArk(d.votes, 0, 0)}<Sym network={wallet.network} /></td>
            <td class="right num muted c-appr">{pct(d)}</td>
            <td class="right c-act">
              {#if mine}
                <button class="btn small danger" onclick={unvote}>Unvote</button>
              {:else if votedKey}
                <button class="btn small" disabled={d.isResigned} onclick={() => vote(d)}><Icon name="swap" size={13} /> Switch</button>
              {:else}
                <button class="btn small primary" disabled={d.isResigned} onclick={() => vote(d)}>Vote</button>
              {/if}
            </td>
          </tr>
        {:else}
          {#if !loading && !error}<tr><td colspan={showPay ? 6 : 5} class="muted" style="text-align:center;padding:30px">No {who}s found</td></tr>{/if}
        {/each}
      </tbody>
    </table>
  </div>
</div>

{#if draft}
  <ConfirmTx {wallet} {draft} onclose={() => (draft = null)} />
{/if}

<style>
  .c-rank {
    width: 70px;
  }
  .c-pay {
    width: 124px;
  }
  .top {
    color: var(--green);
    font-weight: 600;
  }
  .c-votes {
    width: 150px;
  }
  .c-appr {
    width: 112px;
  }
  .c-act {
    width: 112px;
  }
  /* Delegate (name + address) keeps >= ~200px: Rank 70 + Rewards 124 + Votes 150 + Approval 112 +
     action 112 are fixed, so Approval drops below 768px and Votes below 656px */
  @container (max-width: 768px) {
    .c-appr {
      display: none;
    }
  }
  @container (max-width: 760px) {
    .wide {
      display: none;
    }
  }
  /* the card holds the suggestion beside your vote: the extras go first as it narrows (they are in the tooltips) */
  @container (max-width: 940px) {
    .word,
    .diff {
      display: none;
    }
  }
  @container (max-width: 740px) {
    .amount {
      display: none;
    }
    .who {
      max-width: 90px;
      overflow: hidden;
      text-overflow: ellipsis;
    }
  }
  @container (max-width: 656px) {
    .c-votes {
      display: none;
    }
  }
  .current {
    padding: 16px 18px;
    container-type: inline-size;
  }
  .vicon {
    width: 40px;
    height: 40px;
    border-radius: 10px;
    background: var(--accent-soft);
    color: var(--accent);
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    margin-right: 6px;
  }
  .vicon.off {
    background: rgba(255, 255, 255, 0.05);
    color: var(--faint);
  }
  .dname {
    font-size: 16px;
    font-weight: 600;
  }
  .earn {
    display: inline-flex;
    align-items: baseline;
    gap: 4px;
    white-space: nowrap;
  }
  .earn :global(svg) {
    align-self: center;
    color: var(--green);
  }
  .caution {
    display: inline-flex;
    flex-shrink: 0;
    color: var(--warn);
  }
  .up {
    color: var(--green);
  }
  .search {
    position: relative;
    display: flex;
    align-items: center;
    width: 280px;
  }
  .search :global(svg) {
    position: absolute;
    left: 10px;
    color: var(--faint);
  }
  .search input {
    padding-left: 32px;
  }
  .tablewrap {
    overflow: hidden;
  }
  tr.mine td {
    background: rgba(115, 191, 255, 0.05);
  }
</style>
