<script lang="ts">
  // The address book: other people's addresses, with a name. Saved with the wallet collection
  // (public data only). Contacts appear as suggestions in Send and by name in transaction lists.
  import Icon from "./Icon.svelte";
  import CopyButton from "./CopyButton.svelte";
  import { app } from "../lib/state.svelte";
  import { openExternal } from "../lib/backend";
  import { invalidAddressText, normalizeAddress } from "../lib/chain";
  import { NETWORKS, type Contact, type NetworkId } from "../lib/types";

  const ids = Object.keys(NETWORKS) as NetworkId[];
  const multi = ids.length > 1;

  let query = $state("");
  const shown = $derived.by(() => {
    const q = query.trim().toLowerCase();
    return q ? app.contacts.filter((c) => c.name.toLowerCase().includes(q) || c.address.toLowerCase().includes(q) || (c.note ?? "").toLowerCase().includes(q)) : app.contacts;
  });

  /** the contact being edited ("" id: a new one) */
  let form = $state<{ id: string; name: string; network: NetworkId; address: string; note: string } | null>(null);
  let error = $state("");
  const liveDefault = ids[0];

  function add() {
    error = "";
    form = { id: "", name: "", network: liveDefault, address: "", note: "" };
  }
  function edit(c: Contact) {
    error = "";
    form = { id: c.id, name: c.name, network: c.network, address: c.address, note: c.note ?? "" };
  }
  async function save() {
    if (!form) return;
    error = "";
    const addr = await normalizeAddress(form.network, form.address);
    if (!addr) return void (error = invalidAddressText(form.network));
    error = app.saveContact({ id: form.id || undefined, name: form.name, network: form.network, address: addr, note: form.note });
    if (!error) form = null;
  }
  let removing = $state<string | null>(null);
</script>

<div class="contacts stack">
  <div class="row">
    <h1>Contacts</h1>
    <span class="spacer"></span>
    {#if app.contacts.length > 4}
      <div class="search"><Icon name="search" size={14} /><input bind:value={query} placeholder="Search" spellcheck="false" /></div>
    {/if}
    <button class="btn primary" onclick={add}><Icon name="plus" size={14} /> Add contact</button>
  </div>

  {#if form && !form.id}
    {@render editor()}
  {/if}

  {#if !app.contacts.length && !form}
    <section class="card empty stack">
      <Icon name="users" size={28} />
      <h2>No contacts yet</h2>
      <p class="muted">Save the addresses you send to with a name. They show up as suggestions when you send, and by name in your transactions.</p>
    </section>
  {:else if app.contacts.length}
    <section class="card list">
      {#each shown as c (c.id)}
        {#if form?.id === c.id}
          <div class="item">{@render editor()}</div>
        {:else}
          <div class="item row">
            <div class="avatar">{c.name.slice(0, 1).toUpperCase()}</div>
            <div class="who">
              <div class="row" style="gap:8px">
                <b class="ellipsis">{c.name}</b>
                {#if multi}<span class="badge" class:accent={c.network !== "mainnet"}>{NETWORKS[c.network].name}</span>{/if}
              </div>
              <div class="mono small muted ellipsis">{c.address}</div>
              {#if c.note}<div class="small faint ellipsis">{c.note}</div>{/if}
            </div>
            <div class="acts row">
              <CopyButton text={c.address} />
              <button class="btn ghost icon" title="Open in explorer" onclick={() => openExternal(app.explorerAddress(c.network, c.address))}><Icon name="external" size={14} /></button>
              <button class="btn ghost icon" title="Edit" onclick={() => edit(c)}><Icon name="edit" size={14} /></button>
              {#if removing === c.id}
                <button class="btn small danger" onclick={() => app.removeContact(c.id)}>Delete</button>
                <button class="btn small" onclick={() => (removing = null)}>Keep</button>
              {:else}
                <button class="btn ghost icon" title="Delete" onclick={() => (removing = c.id)}><Icon name="trash" size={14} /></button>
              {/if}
            </div>
          </div>
        {/if}
      {:else}
        <div class="item muted small">No contact matches "{query}".</div>
      {/each}
    </section>
  {/if}
</div>

{#snippet editor()}
  {#if form}
    <section class="card stack" class:inline={!!form.id}>
      <b>{form.id ? "Edit contact" : "New contact"}</b>
      <div class="row top">
        <label class="field" style="flex:1">Name<input bind:value={form.name} placeholder="e.g. Alice" /></label>
        {#if multi}
          <label class="field">
            Network
            <select bind:value={form.network}>
              {#each ids as id}<option value={id}>{NETWORKS[id].name}</option>{/each}
            </select>
          </label>
        {/if}
      </div>
      <label class="field">Address<input bind:value={form.address} placeholder="{NETWORKS[form.network].addressPrefix}… address" class="mono" spellcheck="false" /></label>
      <label class="field">Note <input bind:value={form.note} placeholder="Optional" /></label>
      {#if error}<div class="notice error small">{error}</div>{/if}
      <div class="row">
        <button class="btn" onclick={() => (form = null)}>Cancel</button>
        <span class="spacer"></span>
        <button class="btn primary" onclick={save}>Save</button>
      </div>
    </section>
  {/if}
{/snippet}

<style>
  .contacts {
    gap: 16px;
  }
  h1 {
    margin: 0;
  }
  .search {
    display: flex;
    align-items: center;
    gap: 6px;
    color: var(--muted);
  }
  .search input {
    width: 200px;
  }
  .empty {
    align-items: center;
    text-align: center;
    padding: 36px 20px;
    color: var(--muted);
  }
  .empty h2,
  .empty p {
    margin: 0;
  }
  .list {
    padding: 4px 0;
  }
  .item {
    padding: 10px 16px;
    border-bottom: 1px solid var(--border);
  }
  .item:last-child {
    border-bottom: none;
  }
  .avatar {
    flex-shrink: 0;
    width: 34px;
    height: 34px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    font-weight: 600;
    background: var(--accent-soft, rgba(115, 191, 255, 0.14));
    color: var(--accent, #73bfff);
  }
  .who {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .acts {
    flex-shrink: 0;
    gap: 2px;
  }
  .top {
    align-items: flex-start;
  }
  .inline {
    box-shadow: none;
    border: 1px solid var(--border-strong);
  }
</style>
