<script lang="ts">
  import Icon from "./Icon.svelte";
  import { app } from "../lib/state.svelte";
  import { chain, sameAddress } from "../lib/chain";
  import { walletColor } from "../lib/colors";
  import { shortAddress } from "../lib/format";
  import { knownName } from "../lib/names";
  import { openExternal } from "../lib/backend";
  import Address from "./Address.svelte";
  import type { NetworkId } from "../lib/types";

  /** Shows the best known name for an address: one of your wallets, else its delegate username, else a short address. */
  /** `fill`: a raw address takes all the width it is given, cut in the middle, instead of a fixed 7…7. */
  let { network, address, chars = 7, fill = false }: { network: NetworkId; address: string; chars?: number; fill?: boolean } = $props();

  const own = $derived(app.wallets.find((w) => w.network === network && sameAddress(w.address, address)));
  const contact = $derived(own ? undefined : app.contact(network, address));
  // the saved name draws on the first paint; the network answer replaces it when it comes
  let fetched = $state<{ address: string; name: string | null } | null>(null);
  const delegate = $derived(fetched && fetched.address === address ? fetched.name : knownName(app.apiUrl(network), address));

  $effect(() => {
    const addr = address;
    if (own) return;
    chain(network).addressName(app.apiUrl(network), addr).then((n) => {
      if (addr === address) fetched = { address: addr, name: n };
    });
  });
</script>

<button
  class="xlink"
  class:grow={fill && !own && !contact && !delegate}
  title={own ? `${address} · open ${own.name}` : `${address} · open in explorer`}
  onclick={(e) => {
    e.stopPropagation();
    // your own wallets open their panel in the app; anything else goes to the explorer
    if (own) app.view = { name: "wallet", id: own.id };
    else openExternal(app.explorerAddress(network, address));
  }}
>
  {#if own}
    <span class="own" style="color:{walletColor(own)}">{own.name}</span>
  {:else if contact}
    <span class="contact">{contact.name}</span>
  {:else if delegate}
    <span class="accent">{delegate}</span>
  {:else if fill}
    <Address {address} center within=".cp" />
  {:else}
    <span class="mono">{shortAddress(address, chars)}</span>
  {/if}
  <Icon name={own ? "chevron" : "external"} size={11} />
</button>

<style>
  /* a filling address takes the rest of the line; its icon then sits at the right edge */
  .grow {
    flex: 1 1 0;
  }
  .own,
  .contact {
    font-weight: 600;
  }
</style>
