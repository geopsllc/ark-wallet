<script lang="ts">
  // The delegate / validator a wallet votes for, by name. When it is resigned or ranked outside the
  // forging set (51 on ARK mainnet; on Mainsail the node's roundValidators), it produces no blocks and the vote earns
  // nothing: the label turns amber with a warning sign and says why.
  import Icon from "./Icon.svelte";
  import { app } from "../lib/state.svelte";
  import { chain, sameAddress } from "../lib/chain";
  import { NETWORKS, type Delegate, type NetworkId } from "../lib/types";

  /** `vote`: the delegate's public key (Core) or the validator's address (Mainsail) */
  let { network, vote, compact = false }: { network: NetworkId; vote: string; compact?: boolean } = $props();

  const top = $derived(app.producers(network));
  let who = $state<Delegate | null>(null);
  let forging = $state<Delegate[] | null>(null);

  // the forging set, read at most once a minute per API (shared by every label on screen)
  const TTL = 60_000;
  const sets = (globalThis as any).__forgingSets ?? ((globalThis as any).__forgingSets = new Map<string, { at: number; p: Promise<Delegate[]> }>());
  function forgingSet(n: NetworkId): Promise<Delegate[]> {
    const base = app.apiUrl(n);
    const hit = sets.get(base);
    if (hit && Date.now() - hit.at < TTL) return hit.p;
    const p = chain(n)
      .delegates(base, 1, "", app.producers(n))
      .then((r) => r.data);
    p.catch(() => sets.delete(base));
    sets.set(base, { at: Date.now(), p });
    return p;
  }

  $effect(() => {
    void app.height[network]; // re-check as blocks arrive (the set itself is cached a minute)
    const n = network;
    const v = vote;
    chain(n)
      .delegate(app.apiUrl(n), v)
      .then((d) => {
        if (v === vote) who = d;
      })
      .catch(() => {});
    forgingSet(n)
      .then((s) => {
        if (n === network) forging = s;
      })
      .catch(() => {});
  });

  const inSet = $derived(!forging || !forging.length || forging.some((d) => d.publicKey === vote || sameAddress(d.address, vote) || (!!who && d.username === who.username)));
  const problem = $derived(
    who?.isResigned ? "resigned" : forging && forging.length && !inSet ? (who?.rank ? `rank ${who.rank}, not forging` : "not forging") : "",
  );
  const name = $derived(who?.username || `${vote.slice(0, 8)}…${vote.slice(-6)}`);
  const title = $derived(
    problem
      ? `${name} is ${who?.isResigned ? "resigned" : `outside the top ${top}`}, so it forges no blocks and your vote earns nothing. Consider voting for another ${network === "mainnet" ? "delegate" : "validator"}.`
      : `Voting for ${name}${who?.rank ? ` (rank ${who.rank})` : ""}`,
  );
</script>

<span class="wrap" {title}>
  <span class="vl" class:warn={!!problem}>
    {#if problem}<Icon name="alert" size={13} />{/if}
    {name}
  </span>
  {#if problem && !compact}<span class="out">{problem}</span>{/if}
</span>

<style>
  .wrap {
    display: inline-flex;
    flex-direction: column;
    align-items: flex-end;
  }
  .vl {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--accent);
    white-space: nowrap;
  }
  .vl.warn {
    color: var(--warn);
  }
  .out {
    font-size: 11.5px;
    font-weight: 400;
    color: var(--warn);
    white-space: nowrap;
  }
</style>
