<script lang="ts">
  // An address field with a list of known addresses (your other wallets, your contacts). Replaces the
  // native <datalist>, whose popup in the app's web view shows no highlight under the pointer.
  // Pointer or arrow keys highlight a row, a click or Return picks it, Escape closes the list.
  import Icon from "./Icon.svelte";

  export type Known = { address: string; name: string; kind: "wallet" | "contact"; color?: string };

  let {
    value = $bindable(""),
    options,
    placeholder = "",
  }: { value?: string; options: Known[]; placeholder?: string } = $props();

  let input: HTMLInputElement | undefined = $state();
  let open = $state(false);
  let hi = $state(-1);
  let pos = $state({ left: 0, top: 0, width: 0, up: false });

  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  /** an exact address shows the whole list (with that row marked); typing filters it */
  const shown = $derived.by(() => {
    const q = value.trim().toLowerCase();
    if (!q || options.some((o) => same(o.address, q))) return options;
    return options.filter((o) => o.name.toLowerCase().includes(q) || o.address.toLowerCase().includes(q));
  });
  const ROW = 46;

  function place() {
    if (!input) return;
    const r = input.getBoundingClientRect();
    const h = Math.min(shown.length, 6) * ROW + 8;
    const up = r.bottom + h + 8 > window.innerHeight && r.top - h - 8 > 0;
    pos = { left: r.left, top: up ? r.top - h - 4 : r.bottom + 4, width: r.width, up };
  }
  function show() {
    if (!options.length) return;
    place();
    open = true;
    const cur = shown.findIndex((o) => same(o.address, value));
    hi = cur;
  }
  function pick(o: Known) {
    value = o.address;
    open = false;
    hi = -1;
  }
  function key(e: KeyboardEvent) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) return show();
      if (!shown.length) return;
      const d = e.key === "ArrowDown" ? 1 : -1;
      hi = hi < 0 ? (d > 0 ? 0 : shown.length - 1) : (hi + d + shown.length) % shown.length;
      document.getElementById(`ri-${uid}-${hi}`)?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" && open && hi >= 0 && shown[hi]) {
      e.preventDefault(); // pick the row; do not press the form's button
      pick(shown[hi]);
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      e.stopPropagation();
      open = false;
    } else if (e.key === "Tab") {
      open = false;
    }
  }
  const uid = Math.random().toString(36).slice(2, 8);

  // keep the list under (or over) the field while the page scrolls or the window resizes
  $effect(() => {
    if (!open) return;
    const on = () => place();
    window.addEventListener("resize", on);
    window.addEventListener("scroll", on, true);
    return () => {
      window.removeEventListener("resize", on);
      window.removeEventListener("scroll", on, true);
    };
  });
  // typing narrows the list: reopen it and keep the highlight in range
  $effect(() => {
    void shown.length;
    if (open) place();
    if (hi >= shown.length) hi = shown.length - 1;
  });
</script>

<div class="ri">
  <input
    bind:this={input}
    bind:value
    {placeholder}
    class="mono"
    spellcheck="false"
    autocomplete="off"
    role="combobox"
    aria-expanded={open}
    aria-autocomplete="list"
    aria-controls="ri-{uid}"
    onfocus={show}
    onclick={() => !open && show()}
    oninput={() => {
      if (!open) show();
      // typing a name narrows the list: highlight the first match (or the exact address) so Return picks it
      const exact = shown.findIndex((o) => same(o.address, value));
      hi = exact >= 0 ? exact : value.trim() && shown.length ? 0 : -1;
    }}
    onblur={() => (open = false)}
    onkeydown={key}
  />
  {#if options.length}
    <button
      class="toggle"
      tabindex="-1"
      title="Your wallets and contacts"
      aria-label="Show your wallets and contacts"
      onmousedown={(e) => {
        e.preventDefault();
        if (open) open = false;
        else {
          input?.focus();
          show();
        }
      }}><Icon name="users" size={14} /></button
    >
  {/if}
</div>

{#if open && shown.length}
  <div
    id="ri-{uid}"
    class="list"
    role="listbox"
    tabindex="-1"
    style="left:{pos.left}px; top:{pos.top}px; width:{pos.width}px"
    onmouseleave={() => (hi = -1)}
  >
    {#each shown as o, i (o.kind + o.address)}
      <div
        id="ri-{uid}-{i}"
        class="opt"
        class:hi={i === hi}
        role="option"
        tabindex="-1"
        aria-selected={i === hi}
        onmouseenter={() => (hi = i)}
        onmousedown={(e) => {
          e.preventDefault(); // keep focus in the field
          pick(o);
        }}
      >
        <span class="kind" style={o.color ? `color:${o.color}` : ""}><Icon name={o.kind === "wallet" ? "wallet" : "users"} size={14} /></span>
        <span class="who">
          <span class="nm">{o.name}<span class="tag">{o.kind === "wallet" ? "Your wallet" : "Contact"}</span></span>
          <span class="ad mono">{o.address}</span>
        </span>
        {#if same(o.address, value)}<span class="cur"><Icon name="check" size={14} /></span>{/if}
      </div>
    {/each}
  </div>
{/if}

<style>
  .ri {
    position: relative;
    display: flex;
    min-width: 0;
    flex: 1;
  }
  .ri input {
    flex: 1;
    min-width: 0;
    padding-right: 34px;
  }
  .toggle {
    position: absolute;
    right: 4px;
    top: 50%;
    transform: translateY(-50%);
    width: 26px;
    height: 26px;
    display: grid;
    place-items: center;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
  }
  .toggle:hover {
    background: rgba(255, 255, 255, 0.07);
    color: var(--accent);
  }
  .list {
    position: fixed;
    z-index: 1000;
    max-height: 284px;
    overflow-y: auto;
    padding: 4px;
    border-radius: 10px;
    border: 1px solid var(--border-strong);
    background: var(--card-hover, #29292e);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
  }
  .opt {
    display: flex;
    align-items: center;
    gap: 10px;
    height: 46px;
    padding: 0 10px;
    border-radius: 7px;
    border-left: 3px solid transparent;
    cursor: pointer;
  }
  .opt.hi {
    background: var(--accent-soft, rgba(115, 191, 255, 0.14));
    border-left-color: var(--accent, #73bfff);
  }
  .kind {
    flex-shrink: 0;
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    border-radius: 50%;
    background: rgba(255, 255, 255, 0.06);
    color: var(--accent, #73bfff);
  }
  .who {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .nm {
    font-weight: 600;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .opt.hi .nm {
    color: var(--accent, #73bfff);
  }
  .tag {
    font-weight: 400;
    font-size: 11px;
    color: var(--faint, #777);
  }
  .ad {
    font-size: 12px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--muted);
  }
  .cur {
    flex-shrink: 0;
    color: var(--green, #4ade80);
  }
</style>
