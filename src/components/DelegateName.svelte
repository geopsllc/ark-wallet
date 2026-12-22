<script lang="ts">
  // The delegate / validator a vote names. One of your wallets shows its name at once and opens in
  // the app, like other transactions; any other name is remembered across launches, so it shows
  // at once too and is refreshed from the network in the background.
  import Icon from "./Icon.svelte";
  import { app } from "../lib/state.svelte";
  import { chain, sameAddress } from "../lib/chain";
  import { walletColor } from "../lib/colors";
  import { openExternal } from "../lib/backend";
  import { shortAddress } from "../lib/format";
  import { NETWORKS, type NetworkId } from "../lib/types";

  /** `publicKey`: the vote key, a public key on Core, an address on Mainsail */
  let { network, publicKey, link = false }: { network: NetworkId; publicKey: string; link?: boolean } = $props();

  type Known = { name: string; address: string };
  const STORE = "delegateNames.v1";
  const g = globalThis as any;
  const names: Map<string, Known> =
    g.__delegateNames ??
    (g.__delegateNames = (() => {
      try {
        return new Map<string, Known>(Object.entries(JSON.parse(localStorage.getItem(STORE) ?? "{}")));
      } catch {
        return new Map<string, Known>();
      }
    })());
  function remember(key: string, k: Known) {
    const old = names.get(key);
    if (old && old.name === k.name && old.address === k.address) return;
    names.set(key, k);
    try {
      localStorage.setItem(STORE, JSON.stringify(Object.fromEntries(names)));
    } catch {}
  }

  const key = $derived(`${network}|${publicKey.toLowerCase()}`);
  let known = $state<Known | null>(null);

  const own = $derived(
    app.wallets.find(
      (w) =>
        w.network === network &&
        (sameAddress(w.address, publicKey) ||
          (!!known?.address && sameAddress(w.address, known.address)) ||
          w.publicKey === publicKey ||
          app.data[w.address]?.publicKey === publicKey),
    ),
  );

  $effect(() => {
    const k = key;
    // (not read back through `known`: this effect would then run again for its own change, forever)
    const saved = names.get(k) ?? null;
    known = saved;
    if (own && saved) return;
    // a Core delegate can never change its name or address: nothing to ask again
    if (NETWORKS[network].family !== "mainsail" && saved?.name && saved.address) return;
    chain(network)
      .delegate(app.apiUrl(network), publicKey)
      .then((d) => {
        if (!d.username && !d.address) return;
        const v = { name: d.username, address: d.address };
        remember(k, v);
        if (k === key) known = v;
      })
      .catch(() => {});
  });

  const name = $derived(known?.name ?? "");
  const address = $derived(known?.address || (own ? own.address : ""));
</script>

{#if own}
  <button
    class="xlink"
    title="{own.address} · open {own.name}"
    onclick={(e) => {
      e.stopPropagation();
      app.view = { name: "wallet", id: own.id };
    }}><span class="own accent" style="--own:{walletColor(own)}">{own.name}</span>{#if link}<Icon name="chevron" size={11} />{/if}</button
  >
{:else if link && address}
  <button
    class="xlink accent"
    title="{address} · open in explorer"
    onclick={(e) => {
      e.stopPropagation();
      openExternal(app.explorerAddress(network, address));
    }}>{name || shortAddress(address, 6)}<Icon name="external" size={11} /></button
  >
{:else}
  <span class:accent={!!name}>{name || shortAddress(publicKey, 6)}</span>
{/if}

<style>
  .own {
    font-weight: 600;
    color: var(--own);
  }
</style>
