<script lang="ts">
  import Sym from "./Sym.svelte";
  import Icon from "./Icon.svelte";
  import WalletName from "./WalletName.svelte";
  import { walletColor } from "../lib/colors";
  import { app } from "../lib/state.svelte";
  import { updates } from "../lib/updates.svelte";
  import { openExternal } from "../lib/backend";
  import { formatArk, formatFiat } from "../lib/format";
  import { NETWORKS } from "../lib/types";

  let { onadd }: { onadd: () => void } = $props();

  const MIN = 200;
  const MAX = 420;
  const DEFAULT = 248;
  let dragging = $state(false);
  const width = $derived(Math.min(MAX, Math.max(MIN, app.settings.sidebarWidth ?? DEFAULT)));

  function startDrag(e: PointerEvent) {
    e.preventDefault();
    dragging = true;
    const startX = e.clientX;
    const startW = width;
    const move = (ev: PointerEvent) => {
      app.settings.sidebarWidth = Math.round(Math.min(MAX, Math.max(MIN, startW + ev.clientX - startX)));
    };
    const up = () => {
      dragging = false;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      app.persist();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  function resetWidth() {
    app.settings.sidebarWidth = DEFAULT;
    app.persist();
  }

</script>

<aside style="width:{width}px" class:dragging>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="resizer" onpointerdown={startDrag} ondblclick={resetWidth} title="Drag to resize · double-click to reset"></div>
  <div class="brand">
    <svg width="34" height="28" viewBox="4.5 6.5 23 19" aria-hidden="true">
      <path fill="#F70000" d="M15.947 13.347L5 24.89 15.996 7 27 25 15.947 13.347zm1.588 4.585h-3.422l1.76-1.936 1.662 1.953v-.017zm-6.6 3.177v-.024l1.941-1.987v-.009l5.92-.025 1.998 2.045h-9.858z" />
    </svg>
    <span>ARK Wallet</span>
  </div>

  <div class="total">
    <div class="faint small">Portfolio</div>
    <div class="tv num">{app.portfolioFiat !== null ? formatFiat(app.portfolioFiat, app.settings.currency) : "—"}</div>
    <div class="pa num">{formatArk(app.portfolioArk, 2, 2)}<Sym /></div>
  </div>

  <nav>
    <button class="nav" class:active={app.view.name === "dashboard"} onclick={() => (app.view = { name: "dashboard" })}>
      <Icon name="home" size={16} /> Dashboard
    </button>
    <button class="nav" class:active={app.view.name === "contacts"} onclick={() => (app.view = { name: "contacts" })}>
      <Icon name="users" size={16} /> Contacts
    </button>
  </nav>

  <div class="section row">
    <span>Wallets</span>
    <span class="spacer"></span>
    <button class="btn ghost icon add" title="Add wallet" onclick={onadd}><Icon name="plus" size={15} /></button>
  </div>

  <div class="wallets">
    {#each app.wallets as w (w.id)}
      {@const d = app.data[w.address]}
      {@const fv = d ? app.fiatValue(w.network, d.balance) : null}
      <button
        class="wallet"
        style="--wc:{walletColor(w)}"
        class:active={app.view.name === "wallet" && app.view.id === w.id}
        onclick={() => (app.view = { name: "wallet", id: w.id })}
      >
        <div class="row" style="gap:8px">
          <span class="wname"><WalletName wallet={w} size="sm" /></span>
          {#if w.network !== "mainnet"}<span class="badge warn" title={NETWORKS[w.network].name}>{NETWORKS[w.network].badge}</span>{/if}
          <span class="spacer"></span>
          {#if app.loading[w.address] && !d}<span class="spinner" style="width:10px;height:10px"></span>{/if}
          {#if app.errors[w.address]}<span class="red" title={app.errors[w.address]}>!</span>{/if}
          <span class="chev"><Icon name="chevron" size={14} /></span>
        </div>
        <div class="wline" title={w.address}>
          <span class="wbal num">{d ? formatArk(d.balance, 2, 2) : "…"}<Sym network={w.network} /></span>
          <span class="wfiat num">
            {#if fv !== null}<span class="usd">{formatFiat(fv, app.settings.currency)}</span>{:else if !NETWORKS[w.network].hasFiatValue}<span class="faint">no value</span>{/if}
          </span>
        </div>
      </button>
    {:else}
      <div class="empty faint small">No wallets yet</div>
    {/each}
  </div>

  {#if updates.available}
    <button class="update" title="Open the release page of version {updates.available.version}" onclick={() => openExternal(updates.available!.url)}>
      <Icon name="up" size={14} /> Update available · {updates.available.version}
    </button>
  {/if}
  <button class="nav settings" class:active={app.view.name === "settings"} onclick={() => (app.view = { name: "settings" })}>
    <Icon name="settings" size={16} /> Settings
  </button>
</aside>

<style>
  .update {
    display: flex;
    align-items: center;
    gap: 7px;
    margin: 0 2px;
    padding: 7px 10px;
    border-radius: 8px;
    border: 1px solid var(--accent);
    background: var(--accent-soft);
    color: var(--accent);
    font: inherit;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
  }
  .update:hover {
    border-color: var(--edge);
    box-shadow: var(--lift);
  }
  aside {
    position: relative;
    flex-shrink: 0;
    background: var(--sidebar);
    border-right: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    padding: 14px 10px 10px;
    gap: 6px;
    min-height: 0;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 9px;
    font-weight: 700;
    font-size: 15px;
    padding: 4px 8px 10px;
    letter-spacing: -0.01em;
  }
  .total {
    margin: 0 4px 8px;
    padding: 12px 12px;
    border-radius: 12px;
    background: linear-gradient(160deg, rgba(115, 191, 255, 0.13), rgba(115, 191, 255, 0.03));
    border: 1px solid rgba(115, 191, 255, 0.16);
  }
  .pa {
    font-size: 15px;
    font-weight: 600;
    color: var(--text);
    margin-top: 1px;
  }
  .tv {
    color: var(--green);
    font-size: 21px;
    font-weight: 650;
    letter-spacing: -0.01em;
  }
  .nav {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    background: none;
    border: none;
    padding: 8px 10px;
    border-radius: 8px;
    color: var(--muted);
    font-weight: 500;
    text-align: left;
  }
  .nav:hover:not(.active) {
    background: var(--raised);
    color: var(--accent);
  }
  .nav.active {
    background: var(--accent-soft);
    color: var(--accent);
  }
  .section {
    padding: 10px 10px 2px;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    color: var(--faint);
    font-weight: 600;
  }
  .add {
    width: 24px;
    height: 24px;
  }
  .wallets {
    flex: 1;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 7px;
    min-height: 0;
    padding: 2px 2px 6px;
  }
  .wallet {
    background: linear-gradient(100deg, color-mix(in srgb, var(--wc) 9%, var(--card)), var(--card) 55%);
    border: 1px solid var(--border-strong);
    border-left: 3px solid var(--wc);
    border-radius: 10px;
    padding: 6px 8px 6px 11px;
    text-align: left;
    display: flex;
    flex-direction: column;
    gap: 1px;
    flex-shrink: 0;
    transition:
      border-color 0.12s,
      background 0.12s,
      transform 0.06s;
  }
  .wallet:hover {
    background: var(--raised);
    border-color: rgba(115, 191, 255, 0.6);
    border-left-color: var(--wc);
  }
  .wallet.active {
    background: linear-gradient(100deg, color-mix(in srgb, var(--wc) 15%, var(--card-hover)), var(--card-hover) 60%);
    border-color: var(--accent);
    border-left-color: var(--wc);
    box-shadow: 0 0 0 1px rgba(115, 191, 255, 0.25);
  }
  .chev {
    display: inline-flex;
    color: var(--faint);
    transition:
      color 0.12s,
      transform 0.12s;
  }
  .wallet:hover .chev,
  .wallet.active .chev {
    color: var(--accent);
    transform: translateX(2px);
  }
  /* balance left, fiat right; the fiat drops under the balance when the sidebar is narrow */
  .wline {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    column-gap: 8px;
  }
  .wfiat {
    font-size: 12.5px;
    font-weight: 500;
    margin-left: auto;
  }
  .wname {
    display: flex;
    min-width: 0;
    flex-shrink: 1;
  }
  .resizer {
    position: absolute;
    top: 0;
    right: -4px;
    width: 8px;
    height: 100%;
    cursor: col-resize;
    z-index: 5;
  }
  .resizer::after {
    content: "";
    position: absolute;
    top: 0;
    bottom: 0;
    left: 3px;
    width: 2px;
    background: transparent;
    transition: background 0.15s;
  }
  .resizer:hover::after,
  aside.dragging .resizer::after {
    background: var(--accent);
  }
  aside.dragging {
    user-select: none;
  }
  .wbal {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
  }
  .empty {
    padding: 8px 10px;
  }
  .settings {
    margin-top: 4px;
    border-top: 1px solid var(--border);
    border-radius: 0 0 8px 8px;
    padding-top: 12px;
  }
</style>
