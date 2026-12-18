<script lang="ts">
  import Address from "./Address.svelte";
  import Pager from "./Pager.svelte";
  import Sym from "./Sym.svelte";
  import ConfirmTx from "./ConfirmTx.svelte";
  import Icon from "./Icon.svelte";
  import { app } from "../lib/state.svelte";
  import { chain, sameAddress } from "../lib/chain";
  import { openExternal } from "../lib/backend";
  import { formatArk, shortAddress } from "../lib/format";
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
  /** `quiet`: a background re-read of the vote totals, with no spinner and no error banner */
  async function load(quiet = false) {
    if (!quiet) {
      loading = true;
      error = "";
    }
    loadedAt = Date.now();
    try {
      const r = await chain(wallet.network).delegates(app.apiUrl(wallet.network), page, search, active);
      list = r.data;
      pageCount = r.pageCount;
      error = ""; // a successful re-read clears an earlier failure
      // the card for the validator you vote for shows its totals too
      const key = votedKey;
      if (quiet && key) chain(wallet.network).delegate(app.apiUrl(wallet.network), key).then((d) => { if (key === votedKey) current = d; }).catch(() => {});
    } catch (e: any) {
      if (!quiet) error = String(e?.message ?? e);
    } finally {
      if (!quiet) loading = false;
    }
  }

  // the vote totals follow the chain: re-read them as blocks arrive (at most every 30 s) ...
  $effect(() => {
    void app.height[wallet.network];
    if (loadedAt && Date.now() - loadedAt >= 30_000) load(true);
  });
  // ... and at once when this wallet's own vote changes (a vote just went through)
  let seenVote: string | null | undefined = undefined;
  $effect(() => {
    const k = votedKey;
    if (seenVote !== undefined && k !== seenVote) load(true);
    seenVote = k;
  });

  $effect(() => {
    void page;
    void wallet.network;
    load();
  });

  function onSearch() {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      if (page !== 1) page = 1;
      else load();
    }, 300);
  }

  const balanceText = $derived(`${formatArk(data?.balance ?? "0")} ${net.token}`);

  function vote(d: Delegate) {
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
            ["Voting weight", balanceText],
          ]
        : [
            ["Vote for", `${d.username || shortAddress(d.address, 8)} (rank ${d.rank})`],
            ["Voting weight", balanceText],
          ],
      fields: { votes },
      total: 0n,
    };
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
              {:else if current.rank && current.rank <= active}<span class="badge green">Active · #{current.rank}</span>
              {:else}<span class="badge warn">Standby · #{current.rank}</span>{/if}
            </div>
            <div class="faint small mono">{current.address}</div>
          {:else}
            <div class="mono small">{votedKey}</div>
          {/if}
        </div>
        {#if current}
          <button class="btn ghost small" onclick={() => openExternal(app.explorerAddress(wallet.network, current!.address))}>
            <Icon name="external" size={13} />
          </button>
        {/if}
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
        <div>
          <div style="font-weight:600">Not voting</div>
          <div class="muted small">Pick a {who} below. Voting is free of risk: your {net.token} never leaves your wallet.</div>
        </div>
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

  {#if error}<div class="notice error">{error}</div>{/if}

  <div class="panel tablewrap tablebox">
    <table class="list">
      <thead>
        <tr><th class="c-rank">Rank</th><th>{Who}</th><th class="right c-votes">Votes</th><th class="right c-appr">Approval</th><th class="right c-act"></th></tr>
      </thead>
      <tbody>
        {#each list as d (d.publicKey)}
          {@const own = app.wallets.find((w) => w.network === wallet.network && sameAddress(w.address, d.address))}
          {@const mine = isMine(d.publicKey)}
          <tr class:mine>
            <td class="num c-rank" class:faint={!d.rank || d.rank > active}>{d.rank || "–"}</td>
            <td>
              <div class="row">
                <span style="font-weight:500">{d.username || shortAddress(d.address, 8)}</span>
                {#if d.isResigned}<span class="badge red">Resigned</span>{/if}
                {#if mine}<span class="badge accent">Your vote</span>{/if}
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
          {#if !loading}<tr><td colspan="5" class="muted" style="text-align:center;padding:30px">No {who}s found</td></tr>{/if}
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
  .c-votes {
    width: 150px;
  }
  .c-appr {
    width: 112px;
  }
  .c-act {
    width: 112px;
  }
  /* Delegate (name + address) keeps >= ~200px: Rank 70 + Votes 150 + Approval 112 + action 112 are fixed,
     so Approval drops below 644px and Votes below 532px */
  @container (max-width: 644px) {
    .c-appr {
      display: none;
    }
  }
  @container (max-width: 532px) {
    .c-votes {
      display: none;
    }
  }
  .current {
    padding: 16px 18px;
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
