<script lang="ts">
  import Sym from "./Sym.svelte";
  import ConfirmTx from "./ConfirmTx.svelte";
  import Icon from "./Icon.svelte";
  import RecipientInput, { type Known } from "./RecipientInput.svelte";
  import { walletColor } from "../lib/colors";
  import { app } from "../lib/state.svelte";
  import { ark, type NodeFeeConfig } from "../lib/ark";
  import { invalidAddressText, normalizeAddress } from "../lib/chain";
  import { gasFee, ms } from "../lib/mainsail";
  import { feeOptions } from "../lib/fees";
  import { formatArk, formatFiat, parseArk, shortAddress, utf8Length } from "../lib/format";
  import { NETWORKS, type TxDraft, type WalletEntry } from "../lib/types";
  import { sameAddress } from "../lib/chain";

  let { wallet }: { wallet: WalletEntry } = $props();

  const net = $derived(NETWORKS[wallet.network]);
  const evm = $derived(net.family === "mainsail");
  const maxRows = $derived(evm ? 256 : 64);
  const data = $derived(app.data[wallet.address]);
  const balance = $derived(BigInt(data?.balance ?? "0"));

  let mode = $state<"single" | "multi">("single");
  let recipient = $state("");
  let amount = $state("");
  let rows = $state([
    { recipient: "", amount: "" },
    { recipient: "", amount: "" },
  ]);
  let memo = $state("");
  let error = $state("");
  let draft = $state<TxDraft | null>(null);
  let cfg = $state<NodeFeeConfig | null>(null);

  let gas = $state<{ minPrice: bigint; avgPrice: bigint } | null>(null);
  $effect(() => {
    if (evm) ms.gas(app.apiUrl(wallet.network)).then((g) => (gas = g)).catch(() => {});
    else ark.fees(app.apiUrl(wallet.network)).then((c) => (cfg = c)).catch(() => {});
  });
  // Mainsail: a plain transfer costs 21000 gas, plus 16 per memo byte (calldata); the exact
  // amount for anything else is estimated by the node on review
  const memoGas = $derived(new TextEncoder().encode(memo.trim()).reduce((s, b) => s + (b ? 16 : 4), 0));
  const transferGas = $derived(21000 + memoGas);

  const memoBytes = $derived(utf8Length(memo.trim()));
  const memoTooLong = $derived(memoBytes > 255);

  /** suggestions: your other wallets, then your contacts */
  const contacts = $derived<Known[]>([
    ...app.wallets.filter((w) => w.network === wallet.network && w.id !== wallet.id).map((w) => ({ address: w.address, name: w.name, kind: "wallet" as const, color: walletColor(w) })),
    ...app.contacts.filter((c) => c.network === wallet.network).map((c) => ({ address: c.address, name: c.name, kind: "contact" as const })),
  ]);
  /** who the single recipient is, when known */
  const known = (a: string) => {
    const t = a.trim();
    if (!t) return null;
    const w = app.wallets.find((x) => x.network === wallet.network && sameAddress(x.address, t));
    if (w) return `Your wallet "${w.name}"`;
    const c = app.contact(wallet.network, t);
    return c ? `Contact: ${c.name}` : null;
  };
  let saveName = $state("");
  let saving = $state(false);
  async function saveContact() {
    const addr = await normalizeAddress(wallet.network, recipient);
    if (!addr) return app.toast("error", invalidAddressText(wallet.network));
    const err = app.saveContact({ name: saveName, network: wallet.network, address: addr });
    if (err) return app.toast("error", err);
    app.toast("ok", `Saved "${saveName.trim()}" to contacts`);
    saving = false;
    saveName = "";
  }

  const est = $derived(
    cfg
      ? feeOptions(cfg, {
          kind: mode === "single" ? "transfer" : "multipayment",
          vendorField: memo,
          payments: rows.length,
          hasSecondSignature: !!data?.secondPublicKey,
        })
      : null,
  );
  const defaultFee = $derived.by<bigint | null>(() => {
    if (evm) return gas ? gasFee(transferGas, app.settings.feeChoice === "min" ? gas.minPrice : gas.avgPrice) : null;
    return est ? (app.settings.feeChoice === "min" ? est.min : est.avg) : null;
  });

  const sum = $derived.by(() => {
    if (mode === "single") return parseArk(amount) ?? 0n;
    return rows.reduce((s, r) => s + (parseArk(r.amount) ?? 0n), 0n);
  });

  function sendMax() {
    if (defaultFee === null) return;
    const max = balance - defaultFee;
    amount = max > 0n ? formatArk(max, 8, 0).replace(/,/g, "") : "0";
  }

  function fiat(v: bigint) {
    const f = app.fiatValue(wallet.network, v);
    return f === null ? "" : formatFiat(f, app.settings.currency);
  }

  function nameFor(addr: string) {
    const w = app.wallets.find((x) => x.network === wallet.network && sameAddress(x.address, addr.trim()));
    if (w) return `${w.name} (${shortAddress(addr, 5)})`;
    const c = app.contact(wallet.network, addr.trim());
    return c ? `${c.name} (${shortAddress(addr, 5)})` : addr.trim();
  }

  async function review() {
    error = "";
    if (memoTooLong) return (error = "Memo is longer than 255 bytes");
    const vendorField = memo.trim() || undefined;
    if (mode === "single") {
      const r = await normalizeAddress(wallet.network, recipient);
      if (!r) return (error = invalidAddressText(wallet.network));
      const a = parseArk(amount);
      if (!a || a <= 0n) return (error = "Enter an amount greater than zero");
      draft = {
        kind: "transfer",
        title: `Send ${net.token}`,
        summary: [
          ["To", nameFor(r)],
          ["Amount", `${formatArk(a, 8)} ${net.token}${fiat(a) ? "  ≈ " + fiat(a) : ""}`],
          ...(vendorField ? ([["Memo", vendorField]] as [string, string][]) : []),
        ],
        fields: { amount: a.toString(), recipientId: r, vendorField },
        total: a,
      };
    } else {
      if (rows.length < 2) return (error = "A multipayment needs at least 2 recipients");
      const payments: { amount: string; recipientId: string }[] = [];
      for (const [i, row] of rows.entries()) {
        const r = await normalizeAddress(wallet.network, row.recipient);
        if (!r) return (error = `Row ${i + 1}: invalid ${net.name} address`);
        const a = parseArk(row.amount);
        if (!a || a <= 0n) return (error = `Row ${i + 1}: enter an amount greater than zero`);
        payments.push({ recipientId: r, amount: a.toString() });
      }
      draft = {
        kind: "multipayment",
        title: `Multipayment to ${payments.length} recipients`,
        summary: [
          ...payments.map((p, i) => [`#${i + 1} ${nameFor(p.recipientId)}`, `${formatArk(p.amount, 8)} ${net.token}`] as [string, string]),
          ["Amount", `${formatArk(sum, 8)} ${net.token}${fiat(sum) ? "  ≈ " + fiat(sum) : ""}`],
          ...(vendorField ? ([["Memo", vendorField]] as [string, string][]) : []),
        ],
        fields: { payments, vendorField },
        total: sum,
      };
    }
  }

  function reset() {
    recipient = "";
    amount = "";
    memo = "";
    rows = [
      { recipient: "", amount: "" },
      { recipient: "", amount: "" },
    ];
  }
</script>

<div class="send stack">
  <div class="row">
    <div class="seg">
      <button class:on={mode === "single"} onclick={() => (mode = "single")}>Transfer</button>
      <button class:on={mode === "multi"} onclick={() => (mode = "multi")}>Multipayment</button>
    </div>
    <span class="spacer"></span>
    <span class="muted small">Available: <span class="num">{formatArk(balance)}<Sym network={wallet.network} /></span></span>
  </div>


  {#if mode === "single"}
    <label class="field">
      Recipient
      <RecipientInput bind:value={recipient} options={contacts} placeholder="{net.addressPrefix}… address" />
      {#if known(recipient)}
        <span class="small accent">{known(recipient)}</span>
      {:else if /^(A[1-9A-HJ-NP-Za-km-z]{33}|0x[0-9a-fA-F]{40})$/.test(recipient.trim())}
        {#if saving}
          <span class="row small" style="gap:6px">
            <input bind:value={saveName} placeholder="Contact name" style="max-width:220px" />
            <button class="btn small" onclick={saveContact} disabled={!saveName.trim()}>Save</button>
            <button class="btn small ghost" onclick={() => (saving = false)}>Cancel</button>
          </span>
        {:else}
          <button class="linkish small" style="align-self:flex-start" onclick={(e) => { e.preventDefault(); saving = true; }}><Icon name="plus" size={12} /> Save to contacts</button>
        {/if}
      {/if}
    </label>
    <label class="field">
      Amount ({net.token})
      <div class="row">
        <input bind:value={amount} placeholder="0.00" inputmode="decimal" class="num" />
        <button class="btn" onclick={sendMax} disabled={defaultFee === null}>Max</button>
      </div>
      {#if fiat(sum)}<span class="small">≈ <span class="usd">{fiat(sum)}</span></span>{/if}
    </label>
  {:else}
    <div class="multi">
      {#each rows as row, i (i)}
        <div class="mrow">
          <span class="idx faint num">{i + 1}</span>
          <RecipientInput bind:value={row.recipient} options={contacts} placeholder="{net.addressPrefix}… address" />
          <input bind:value={row.amount} placeholder="Amount" inputmode="decimal" class="num amt" />
          <button class="btn ghost icon" disabled={rows.length <= 2} onclick={() => rows.splice(i, 1)} title="Remove">
            <Icon name="x" size={14} />
          </button>
        </div>
      {/each}
      <div class="row">
        <button class="btn small" disabled={rows.length >= maxRows} onclick={() => rows.push({ recipient: "", amount: "" })}>
          <Icon name="plus" size={13} /> Add recipient
        </button>
        <span class="faint small">{rows.length} / {maxRows}</span>
        <span class="spacer"></span>
        <span class="muted small">Total: <span class="num">{formatArk(sum)}<Sym network={wallet.network} /></span> {#if fiat(sum)}≈ <span class="usd">{fiat(sum)}</span>{/if}</span>
      </div>
    </div>
  {/if}

  <label class="field">
    <span class="row">{evm ? "Memo" : "Memo (vendor field)"} <span class="spacer"></span>
      <span class="num" class:red={memoTooLong} class:faint={!memoTooLong}>{memoBytes} / 255 bytes</span>
    </span>
    <input bind:value={memo} placeholder="Optional public message" class:invalid={memoTooLong} />
  </label>

  {#if evm && gas}
    <div class="estimate small">
      <Icon name="layers" size={13} />
      {#if mode === "single"}
        <span>Gas <b class="num">{transferGas.toLocaleString()}</b></span>
        <span class="dot">·</span>
        <span>Minimum fee <b class="num">{formatArk(gasFee(transferGas, gas.minPrice), 8, 0)}<Sym network={wallet.network} /></b></span>
        <span class="dot">·</span>
        <span>Average <b class="num">{formatArk(gasFee(transferGas, gas.avgPrice), 8, 0)}<Sym network={wallet.network} /></b></span>
        {#if memoBytes > 0}<span class="faint">(memo adds {memoGas} gas)</span>{/if}
      {:else}
        <span>The network works out the gas for a multipayment when you review it.</span>
      {/if}
    </div>
  {:else if est}
    <div class="estimate small">
      <Icon name="layers" size={13} />
      <span>Size <b class="num">{est.size}</b> bytes</span>
      <span class="dot">·</span>
      <span>Minimum fee <b class="num">{formatArk(est.min, 8, 0)}<Sym network={wallet.network} /></b></span>
      <span class="dot">·</span>
      <span>Average <b class="num">{formatArk(est.avg, 8, 0)}<Sym network={wallet.network} /></b></span>
      {#if memoBytes > 0}<span class="faint">(memo adds {memoBytes} bytes)</span>{/if}
    </div>
  {/if}

  {#if error}<div class="notice error">{error}</div>{/if}

  <div class="row">
    <span class="spacer"></span>
    <button class="btn primary" onclick={review} disabled={!data}>
      Review <Icon name="chevron" size={14} />
    </button>
  </div>
</div>

{#if draft}
  <ConfirmTx {wallet} {draft} onclose={() => (draft = null)} ondone={reset} />
{/if}

<style>
  .send {
    max-width: 640px;
  }
  .multi {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .mrow {
    display: flex;
    gap: 6px;
    align-items: center;
  }
  .mrow .idx {
    width: 18px;
    text-align: right;
    font-size: 12px;
  }
  .mrow .amt {
    width: 150px;
    flex-shrink: 0;
  }
  .estimate {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    color: var(--muted);
    background: var(--input);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 8px 11px;
  }
  .estimate b {
    color: var(--text);
    font-weight: 600;
  }
  .dot {
    color: var(--faint);
  }
</style>
