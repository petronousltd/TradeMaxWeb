/**
 * Coin → Journal ribbon group: "Journal" (Trades / Round trips / Stats / Settings) and "Stats" windows over the
 * auto-tracking coin trade journal (src/coin/coinJournal.ts). The listener starts at mount, whether or not a window is
 * open, so every 'trademax:coin-trade-done' fill (paper or real) is recorded.
 * Read-only towards the chain: nothing here trades, signs or connects a wallet.
 */
import { cachedScan, dexTokens, dexTokenPairs } from '../coin/api';
import { chainOf } from '../coin/chains';
import {
  BUFFER_KEY,
  CoinJournal,
  EMOTIONS,
  equityCurve,
  exitGroup,
  fillsCsv,
  filterFills,
  filterTrips,
  groupBy,
  JOURNAL_KEY,
  listen,
  MISTAKES,
  openPnl,
  scoreBucket,
  snapshotContext,
  stats,
  taxSummary,
  tripsCsv,
  type CoinFill,
  type Filter,
  type Group,
  type MainEntry,
  type Mode,
  type RoundTrip,
  type Settings,
} from '../coin/coinJournal';
import { pageUrl } from '../coin/explorers';
import { CHANNEL } from '../journal/context';

const esc = (s: unknown) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' })[c] as string);
const usd = (v: number | undefined, sign = false) => {
  if (v === undefined || !Number.isFinite(v)) return '–';
  const a = Math.abs(v);
  const t = a >= 1e6 ? `${(a / 1e6).toFixed(2)}M` : a >= 1e3 ? `${(a / 1e3).toFixed(1)}k` : a.toFixed(2);
  return `${v < 0 ? '−' : sign && v > 0 ? '+' : ''}$${t}`;
};
const price = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '–' : v >= 1 ? `$${v.toFixed(4)}` : `$${v.toPrecision(4)}`);
const pct = (v: number | undefined, sign = true) => (v === undefined || !Number.isFinite(v) ? '–' : `${sign && v > 0 ? '+' : ''}${v.toFixed(1)}%`);
const qtyF = (v: number) => (v >= 1e9 ? `${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}k` : v.toPrecision(4));
const dur = (ms: number) => {
  const m = ms / 60_000;
  return m < 60 ? `${Math.round(m)}m` : m < 1440 ? `${(m / 60).toFixed(1)}h` : `${(m / 1440).toFixed(1)}d`;
};
const when = (t?: number) => (t ? new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–');
const cls = (v: number) => (v > 0 ? 'cj-pos' : v < 0 ? 'cj-neg' : '');

// ── Journal instance ──────────────────────────────────────────────────────

let journal: CoinJournal | undefined;
let bc: BroadcastChannel | undefined;

async function addToMain(e: MainEntry): Promise<void> {
  const { TradeJournal, createJournalStore } = await import('../workflow/journal');
  const j = await TradeJournal.open(createJournalStore());
  if (j.get(e.id)) return; // already there (another tab / an earlier run)
  await j.add(e);
  bc ??= typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(CHANNEL) : undefined;
  bc?.postMessage({ type: 'changed', what: 'entries' }); // open journal windows reload
}

async function regimeNow(): Promise<{ read: 'risk-on' | 'neutral' | 'risk-off' | 'unknown'; score: number } | undefined> {
  const m = await import('../coin/marketContext');
  const [majors, sectors] = await Promise.all([m.fetchMajors().catch(() => []), m.fetchSectors().catch(() => [])]);
  if (!majors.length && !sectors.length) return undefined;
  const r = m.regime({ majors, sectors });
  return { read: r.read, score: r.score };
}

function getJournal(): CoinJournal {
  journal ??= new CoinJournal({
    snapshot: (f, s: Settings) => snapshotContext(f, { pairs: dexTokenPairs, scan: cachedScan, regime: s.regime ? regimeNow : undefined }),
    addToMain,
  });
  return journal;
}

// ── CSS ───────────────────────────────────────────────────────────────────

const CSS = `
.cj-root{display:flex;flex-direction:column;gap:6px;height:100%;min-height:0;font:12px/1.35 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--text,#e6e6e6);padding:6px;box-sizing:border-box;overflow:auto}
.cj-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:6px;border-radius:10px;background:linear-gradient(135deg,rgba(255,255,255,.06),rgba(255,255,255,.02));border:1px solid rgba(255,255,255,.08);backdrop-filter:blur(10px)}
.cj-bar select,.cj-bar input,.cj-edit input,.cj-edit select,.cj-edit textarea{background:rgba(0,0,0,.25);color:inherit;border:1px solid rgba(255,255,255,.12);border-radius:7px;padding:3px 6px;font:inherit}
.cj-tabs{display:flex;gap:2px;padding:2px;border-radius:9px;background:rgba(0,0,0,.25)}
.cj-tab,.cj-seg{background:transparent;border:0;color:inherit;opacity:.7;border-radius:7px;padding:4px 10px;cursor:pointer;font:inherit}
.cj-tab.on,.cj-seg.on{opacity:1;background:linear-gradient(135deg,rgba(38,166,154,.55),rgba(0,137,123,.45));font-weight:600}
.cj-seg.on.real{background:linear-gradient(135deg,rgba(239,154,0,.6),rgba(230,81,0,.45))}
.cj-mini{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12);color:inherit;border-radius:6px;padding:3px 9px;cursor:pointer;font:inherit}
.cj-mini:hover{background:rgba(255,255,255,.13)}
.cj-sp{flex:1}
.cj-card{border-radius:10px;background:rgba(255,255,255,.035);border:1px solid rgba(255,255,255,.07);padding:6px}
.cj-t{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
.cj-t th{position:sticky;top:0;text-align:left;font-weight:600;opacity:.75;padding:3px 5px;background:rgba(20,22,26,.92);cursor:help;white-space:nowrap}
.cj-t td{padding:3px 5px;border-top:1px solid rgba(255,255,255,.05);white-space:nowrap}
.cj-t tr.sel td{background:rgba(38,166,154,.16)}
.cj-t tr[data-trip]{cursor:pointer}.cj-t tr[data-trip]:hover td{background:rgba(255,255,255,.04)}
.cj-pos{color:#4cd6a0}.cj-neg{color:#ff6b6b}.cj-dim{opacity:.6}
.cj-chip{display:inline-block;padding:0 6px;border-radius:9px;font-size:11px;background:rgba(255,255,255,.08)}
.cj-v-safe{background:rgba(76,214,160,.2)}.cj-v-caution{background:rgba(255,193,7,.22)}.cj-v-danger,.cj-v-honeypot{background:rgba(255,107,107,.25)}
.cj-kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(118px,1fr));gap:6px}
.cj-kpi{border-radius:9px;padding:6px 8px;background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.07);cursor:help}
.cj-kpi b{display:block;font-size:15px;margin-top:2px}
.cj-kpi span{opacity:.65;font-size:11px}
.cj-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:6px}
.cj-h{font-weight:600;margin:0 0 4px;opacity:.85}
.cj-canvas{width:100%;height:170px;display:block}
.cj-edit{display:grid;grid-template-columns:auto 1fr;gap:5px 8px;align-items:center}
.cj-edit textarea{min-height:60px;resize:vertical}
.cj-note{opacity:.6;font-size:11px}
.cj-a{color:#6fc3ff;text-decoration:none;cursor:pointer}.cj-a:hover{text-decoration:underline}
.cj-empty{padding:18px;text-align:center;opacity:.6}
.cj-set label{display:flex;gap:6px;align-items:center;margin:4px 0}
`;

// ── Window ────────────────────────────────────────────────────────────────

type Tab = 'trades' | 'trips' | 'stats' | 'settings';
interface View {
  tab: Tab;
  f: Filter;
  sel?: string;
}
const builds = new Set<() => void>();

function download(name: string, text: string): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}
const dayStart = (v: string) => (v ? new Date(`${v}T00:00:00`).getTime() : undefined);
const dayEnd = (v: string) => (v ? new Date(`${v}T23:59:59.999`).getTime() : undefined);
const dayVal = (t?: number) => (t ? new Date(t - new Date(t).getTimezoneOffset() * 60_000).toISOString().slice(0, 10) : '');

function verdictChip(t: RoundTrip): string {
  const v = t.ctx?.verdict;
  if (!v) return '<span class="cj-dim" title="No entry context was captured (snapshot off, or the token data could not be loaded)">–</span>';
  return `<span class="cj-chip cj-v-${esc(v)}" title="Safety verdict at entry${t.ctx?.scanned ? ' (deep scan cached)' : ' — pair data only, no deep scan was cached: an estimate'}">${esc(v)}${t.ctx?.scanned ? '' : '*'}</span>`;
}

function txLinks(chainId: string, hashes: readonly string[]): string {
  return hashes
    .map((h) => {
      const u = pageUrl(chainId, 'tx', h);
      return u ? `<a class="cj-a" href="${esc(u)}" target="_blank" rel="noopener noreferrer" title="Open the transaction on the block explorer: ${esc(h)}">${esc(h.slice(0, 6))}…</a>` : `<span class="cj-dim" title="${esc(h)}">${esc(h.slice(0, 6))}…</span>`;
    })
    .join(' ');
}

function build(body: HTMLElement, initial: Tab): () => void {
  const j = getJournal();
  const v: View = { tab: initial, f: { mode: 'paper', result: 'all' } };
  // Default to Real when there are real fills and no paper ones.
  if (j.fills().some((f) => f.mode === 'real') && !j.fills().some((f) => f.mode === 'paper')) v.f.mode = 'real';
  const root = document.createElement('div');
  root.className = 'cj-root';
  body.append(root);
  let canvas: HTMLCanvasElement | undefined;

  const bar = () => {
    const chains = [...new Set(j.fills().map((f) => f.chainId))].sort();
    const tab = (k: Tab, l: string, tip: string) => `<button class="cj-tab${v.tab === k ? ' on' : ''}" data-tab="${k}" title="${tip}">${l}</button>`;
    const seg = (m: Mode, l: string, tip: string) => `<button class="cj-seg${v.f.mode === m ? ` on ${m}` : ''}" data-mode="${m}" title="${tip}">${l}</button>`;
    return `<div class="cj-bar">
<div class="cj-tabs">${tab('trades', 'Trades', 'Every recorded fill (buys and sells)')}${tab('trips', 'Round trips', 'Fills grouped per position, flat to flat (FIFO)')}${tab('stats', 'Stats', 'Win rate, P/L, equity curve and what led to winners')}${tab('settings', 'Settings', 'Main-journal link, entry snapshot, export')}</div>
<div class="cj-tabs" title="Paper and real trades are always kept apart">${seg('paper', 'Paper', 'Simulated paper-wallet fills')}${seg('real', 'Real', 'Confirmed on-chain transactions')}</div>
<select data-f="chain" title="Chain filter"><option value="">All chains</option>${chains.map((c) => `<option value="${esc(c)}"${v.f.chain === c ? ' selected' : ''}>${esc(chainOf(c).label)}</option>`).join('')}</select>
<input type="date" data-f="from" value="${dayVal(v.f.from)}" title="From (close date for trips, fill date for trades)">
<input type="date" data-f="to" value="${dayVal(v.f.to)}" title="To (inclusive)">
<select data-f="result" title="Result filter (round trips and stats)">${(['all', 'win', 'loss', 'open'] as const).map((r) => `<option value="${r}"${v.f.result === r ? ' selected' : ''}>${{ all: 'All results', win: 'Winners', loss: 'Losers', open: 'Open' }[r]}</option>`).join('')}</select>
<span class="cj-sp"></span>
<button class="cj-mini" data-act="csv" title="Download the filtered round trips as CSV">⬇ CSV</button>
<button class="cj-mini" data-act="tax" title="Copy a tab-separated disposal list with yearly totals (estimate, not tax advice)">📋 Copy for tax</button>
</div>`;
  };

  const tradesView = () => {
    const fills = filterFills(j.fills(), v.f).slice().reverse();
    if (!fills.length) return `<div class="cj-card cj-empty">No ${v.f.mode} fills yet. Every ${v.f.mode === 'paper' ? 'paper-wallet fill' : 'confirmed real trade'} is recorded here automatically.</div>`;
    const rows = fills.slice(0, 400).map(
      (f: CoinFill) => `<tr><td>${when(f.ts)}</td><td class="${f.side === 'buy' ? 'cj-pos' : 'cj-neg'}">${f.side}</td><td><a class="cj-a" data-open="${esc(f.chainId)}|${esc(f.address)}" title="Open ${esc(f.symbol)} in the Coin drawer">${esc(f.symbol)}</a></td><td>${esc(chainOf(f.chainId).label)}</td>
<td>${price(f.priceUsd)}</td><td>${qtyF(f.qty)}</td><td>${usd(f.usd)}</td><td>${usd(f.feesUsd)}</td><td>${f.taxPct ? pct(f.taxPct, false) : '–'}</td><td>${f.slippagePct !== undefined ? pct(f.slippagePct, false) : '–'}</td>
<td class="${cls(f.realizedPnlUsd ?? 0)}">${f.realizedPnlUsd !== undefined ? usd(f.realizedPnlUsd, true) : '–'}</td><td title="${esc(f.reason ?? '')}">${esc((f.reason ?? '').slice(0, 28))}</td><td>${f.txHash ? txLinks(f.chainId, [f.txHash]) : f.mode === 'paper' ? '<span class="cj-dim" title="Paper fill: no transaction">paper</span>' : '–'}</td></tr>`,
    );
    return `<div class="cj-card"><table class="cj-t"><thead><tr>
<th title="Fill time (local)">Time</th><th>Side</th><th>Token</th><th>Chain</th><th title="Effective fill price per token, USD">Price</th><th title="Token quantity">Qty</th><th title="Notional of the fill, USD">USD</th><th title="Fees reported with the fill (paper: DEX fee estimate, already in the fill price; real: gas)">Fees</th><th title="Token buy / sell tax at the time">Tax</th><th title="Price impact / slippage estimate">Slip</th><th title="Realized P/L the trading helper reported for this sell">P/L</th><th title="Why the trade happened (manual or the rule that fired)">Reason</th><th title="Transaction on the block explorer">Tx</th>
</tr></thead><tbody>${rows.join('')}</tbody></table>${fills.length > 400 ? `<div class="cj-note">Showing the latest 400 of ${fills.length}. Export CSV for all.</div>` : ''}</div>`;
  };

  const editPanel = (t: RoundTrip) => {
    const n = t.note;
    const opt = (list: readonly string[], cur?: string) => `<option value="">—</option>${list.map((x) => `<option${cur === x ? ' selected' : ''}>${esc(x)}</option>`).join('')}${cur && !list.includes(cur) ? `<option selected>${esc(cur)}</option>` : ''}`;
    const c = t.ctx;
    return `<div class="cj-card"><div class="cj-h">${esc(t.symbol)} · ${esc(chainOf(t.chainId).label)} · ${t.status === 'open' ? 'open' : `closed ${when(t.closedAt)}`}</div>
<div class="cj-note" title="Context snapshotted at the first buy. * = no deep scan was cached, verdict from pair data only (estimate).">Entry: ${c ? `${esc(c.verdict)}${c.scanned ? '' : '*'} · safety ${c.safety ?? '–'} · momentum ${c.momentum ?? '–'} · hold ${c.hold ?? '–'} · pump ${c.pump ?? '–'}${c.pumpBand ? ` (${esc(c.pumpBand)})` : ''} · liq ${usd(c.liquidityUsd)} · FDV ${usd(c.fdv)} · age ${c.ageDays !== undefined ? `${c.ageDays}d` : '–'} · regime ${esc(c.regime ?? '–')}` : 'no context captured'}</div>
<div class="cj-note">Exit reason: ${esc(t.reasons.join(' → ') || t.exitReason || '–')}${t.txHashes.length ? ` · Tx: ${txLinks(t.chainId, t.txHashes)}` : ''}</div>
<div class="cj-edit" data-edit="${esc(t.id)}" style="margin-top:6px">
<span>Notes</span><textarea data-e="notes" placeholder="What was the plan? What happened?">${esc(n?.notes ?? '')}</textarea>
<span>Tags</span><input data-e="tags" value="${esc((n?.tags ?? []).join(', '))}" placeholder="comma separated, e.g. breakout, new launch">
<span title="How you felt when you took or managed the trade">Emotion</span><select data-e="emotion">${opt(EMOTIONS, n?.emotion)}</select>
<span title="The main mistake, if any">Mistake</span><select data-e="mistake">${opt(MISTAKES, n?.mistake)}</select>
<span title="Stop price at entry: gives the R multiple (P/L ÷ planned risk)">Stop $</span><input data-e="stop" type="number" step="any" min="0" value="${t.stopPrice ?? ''}" placeholder="e.g. ${t.avgEntry ? (t.avgEntry * 0.8).toPrecision(4) : ''}">
</div><div class="cj-note">Saved when a field loses focus.</div>
<div style="margin-top:6px"><button class="cj-mini" data-del="${esc(t.id)}" title="Delete this trip's fills from the journal (e.g. a test trade). Asks first.">🗑 Delete fills</button></div></div>`;
  };

  const tripsView = () => {
    const ts = filterTrips(j.trips(), v.f).slice().reverse();
    if (!ts.length) return `<div class="cj-card cj-empty">No ${v.f.mode} round trips match the filters.</div>`;
    const sel = ts.find((t) => t.id === v.sel);
    const rows = ts.slice(0, 400).map((t) => {
      // Open trips are marked to the live price (realized so far + unrealized on tokens still held).
      const live = t.status === 'open' ? openPnl(t, livePx.get(pxKey(t.chainId, t.address))) : undefined;
      const marked = !!live && live.mark !== undefined;
      const plUsd = marked ? live!.totalUsd : t.pnlUsd;
      const plPct = marked ? live!.totalPct : t.pnlPct;
      const show = t.qtySold > 0 || marked;
      const plTip = marked ? `Live: realized ${usd(t.pnlUsd, true)} + unrealized ${usd(live!.unrealizedUsd, true)} on ${qtyF(t.qtyOpen)} held @ ${price(live!.mark)} (value ${usd(live!.valueUsd)})` : '';
      const dot = marked ? ' <span title="Marked to the live price" style="color:#3ee0a8">●</span>' : '';
      return `<tr data-trip="${esc(t.id)}"${t.id === v.sel ? ' class="sel"' : ''}><td>${when(t.openedAt)}</td><td><a class="cj-a" data-open="${esc(t.chainId)}|${esc(t.address)}" title="Open ${esc(t.symbol)} in the Coin drawer">${esc(t.symbol)}</a></td><td>${esc(chainOf(t.chainId).label)}</td>
<td>${price(t.avgEntry)}</td><td>${price(t.avgExit)}</td><td title="${qtyF(t.qtyBought)} tokens">${usd(t.cost)}</td><td>${dur(t.holdMs)}</td>
<td class="${cls(plUsd)}" title="${esc(plTip)}">${show ? usd(plUsd, true) : '–'}${dot}</td><td class="${cls(plUsd)}">${show ? pct(plPct) : '–'}</td><td>${usd(t.feesUsd)}${t.taxPct ? ` / ${pct(t.taxPct, false)}` : ''}</td>
<td>${t.r !== undefined ? `${t.r >= 0 ? '+' : ''}${t.r.toFixed(2)}R` : '–'}</td><td title="${esc(t.reasons.join(' → '))}">${t.status === 'open' ? `<span class="cj-chip" title="${qtyF(t.qtyOpen)} tokens still held">open</span>` : esc(exitGroup(t.exitReason))}</td><td>${verdictChip(t)}</td>
<td title="Momentum / hold / pump score at entry (0–100)">${t.ctx ? `${t.ctx.momentum ?? '–'} / ${t.ctx.hold ?? '–'} / ${t.ctx.pump ?? '–'}` : '–'}</td><td>${t.unmatched ? '<span class="cj-chip" title="A sell exceeded the tokens the journal saw bought: cost basis incomplete, left out of the stats">partial</span>' : ''}${t.note?.notes || t.note?.tags.length ? ' 📝' : ''}</td></tr>`;
    });
    return `<div class="cj-card"><table class="cj-t"><thead><tr>
<th title="First buy (local)">Opened</th><th>Token</th><th>Chain</th><th title="Quantity-weighted average buy price">Entry</th><th title="Quantity-weighted average sell price">Exit</th><th title="USD spent on buys">Size</th><th title="First buy to last sell (open: until now)">Hold</th>
<th title="Realized P/L, USD. Uses the trading helper's realized P/L when every sell reports it, else proceeds − FIFO cost (real: − gas fees). Open trips: realized part so far.">P/L $</th><th title="P/L ÷ cost of the quantity sold">P/L %</th><th title="Fees (USD) / highest token tax seen">Fees / tax</th><th title="R multiple: P/L ÷ ((entry − stop) × qty); only when a stop is known — set it in the editor">R</th>
<th title="Exit reason group (hover for the full text)">Exit</th><th title="Safety verdict at entry (* = pair data only)">Safety</th><th title="Momentum / hold / pump at entry">M / H / P</th><th></th>
</tr></thead><tbody>${rows.join('')}</tbody></table></div>${sel ? editPanel(sel) : '<div class="cj-note">Click a trip to add notes, tags, emotion / mistake or a stop.</div>'}`;
  };

  const groupTable = (title: string, tip: string, gs: Group[]) =>
    `<div class="cj-card"><div class="cj-h" title="${esc(tip)}">${esc(title)}</div>${
      gs.length
        ? `<table class="cj-t"><thead><tr><th></th><th title="Closed trips">N</th><th title="Share of trips with P/L > 0">Win %</th><th title="Mean P/L per trip">Expect.</th><th title="Gross wins ÷ gross losses">PF</th><th title="Total realized P/L">Total</th></tr></thead><tbody>${gs
            .map((g) => `<tr><td>${esc(g.key)}</td><td>${g.count}</td><td>${(g.winRate * 100).toFixed(0)}%</td><td class="${cls(g.expectancy)}">${usd(g.expectancy, true)}</td><td>${Number.isFinite(g.profitFactor) ? g.profitFactor.toFixed(2) : '∞'}</td><td class="${cls(g.total)}">${usd(g.total, true)}</td></tr>`)
            .join('')}</tbody></table>`
        : '<div class="cj-note">No closed trips.</div>'
    }</div>`;

  const statsView = () => {
    const ts = filterTrips(j.trips(), { ...v.f, result: v.f.result === 'open' ? 'all' : v.f.result });
    const s = stats(ts);
    const kpi = (l: string, val: string, tip: string, c = '') => `<div class="cj-kpi" title="${esc(tip)}"><span>${l}</span><b class="${c}">${val}</b></div>`;
    const kpis = `<div class="cj-kpis">
${kpi('Closed trips', String(s.count), 'Closed round trips with a complete cost basis (partial ones are left out)')}
${kpi('Win rate', `${(s.winRate * 100).toFixed(0)}%`, `${s.wins} winners, ${s.losses} losers; break-even counts as neither`)}
${kpi('Total P/L', usd(s.total, true), 'Sum of realized P/L', cls(s.total))}
${kpi('Avg win', usd(s.avgWin, true), 'Mean P/L of winning trips', 'cj-pos')}
${kpi('Avg loss', usd(s.avgLoss, true), 'Mean P/L of losing trips', 'cj-neg')}
${kpi('Profit factor', Number.isFinite(s.profitFactor) ? s.profitFactor.toFixed(2) : '∞', 'Gross wins ÷ |gross losses|; above 1 = the wins paid for the losses')}
${kpi('Expectancy', usd(s.expectancy, true), 'Mean P/L per trip = win rate × avg win + loss rate × avg loss', cls(s.expectancy))}
${kpi('Avg R', s.avgR !== undefined ? `${s.avgR.toFixed(2)}R` : '–', `Mean R multiple over ${s.rCount} trip(s) with a known stop`)}
${kpi('Best / worst', `${usd(s.best, true)} / ${usd(s.worst, true)}`, 'Largest win and largest loss')}
${kpi('Avg hold', s.count ? dur(s.avgHoldMs) : '–', 'Mean time from first buy to last sell')}
${kpi('Fees', usd(s.feesUsd), 'Fees reported with the fills (paper: estimates already in the fill price)')}
</div>`;
    const c = (t: RoundTrip) => t.ctx;
    const grids = [
      groupTable('By chain', 'Results per blockchain', groupBy(ts, (t) => chainOf(t.chainId).label)),
      groupTable('By exit reason', 'Manual / take profit / stop loss / trailing / time stop / rug guard / other', groupBy(ts, (t) => exitGroup(t.exitReason))),
      groupTable('By entry safety verdict', 'Safety verdict when the position was opened (* = pair data only, no deep scan cached)', groupBy(ts, (t) => (c(t) ? `${c(t)!.verdict}${c(t)!.scanned ? '' : '*'}` : undefined))),
      groupTable('By momentum score at entry', 'Momentum score bucket (0–100) at the first buy', groupBy(ts, (t) => scoreBucket(c(t)?.momentum))),
      groupTable('By hold score at entry', 'Hold score bucket (0–100) at the first buy', groupBy(ts, (t) => scoreBucket(c(t)?.hold))),
      groupTable('By pump score at entry', 'Heuristic pump score bucket (0–100) at the first buy — a ranking aid, not a probability', groupBy(ts, (t) => scoreBucket(c(t)?.pump))),
      groupTable('By safety score at entry', 'Safety score bucket (0–100) at the first buy', groupBy(ts, (t) => scoreBucket(c(t)?.safety))),
      groupTable('By market regime', 'Risk-on / neutral / risk-off read at entry (Coin → market context)', groupBy(ts, (t) => c(t)?.regime)),
      groupTable('By emotion', 'Emotion tag you set on the trip', groupBy(ts, (t) => t.note?.emotion)),
      groupTable('By mistake', 'Mistake tag you set on the trip', groupBy(ts, (t) => t.note?.mistake)),
    ];
    return `${kpis}<div class="cj-card" style="margin-top:6px"><div class="cj-h" title="Cumulative realized P/L by close time">Equity curve (${v.f.mode})</div><canvas class="cj-canvas"></canvas></div>
<div class="cj-grid" style="margin-top:6px">${grids.join('')}</div><div class="cj-note">Small samples mislead: a bucket with a few trips says little. Past results, not a forecast. Not financial advice.</div>`;
  };

  const settingsView = () => {
    const st = j.settings;
    const cb = (k: keyof Settings, l: string, tip: string) => `<label title="${esc(tip)}"><input type="checkbox" data-s="${k}"${st[k] ? ' checked' : ''}> ${l}</label>`;
    const pending = j.pendingMain(true).length;
    return `<div class="cj-card cj-set"><div class="cj-h">Main Trading journal</div>
${cb('mainReal', 'Also add closed real trips to the main journal', 'Each closed real round trip becomes an entry in Journal (Home → Journal), tagged Coin + real + chain')}
${cb('mainPaper', 'Also add closed paper trips to the main journal', 'Same for paper trips, tagged Coin + paper')}
<div class="cj-note">Trips closed after an option is turned on are added automatically. ${pending ? `${pending} earlier closed trip(s) are not in the main journal yet.` : ''}</div>
${pending ? `<button class="cj-mini" data-act="backfill" title="Add the earlier closed trips (for the enabled modes) to the main journal now">Add ${pending} earlier trip(s) now</button>` : ''}
</div>
<div class="cj-card cj-set"><div class="cj-h">Entry snapshot</div>
${cb('snapshot', 'Snapshot token scores at entry', 'At the first buy: DexScreener pair (liquidity, FDV, age), cached deep scan (safety verdict), momentum / hold / pump scores')}
${cb('regime', 'Include the market regime', 'CoinGecko majors + meme sectors (cached public API calls)')}
</div>
<div class="cj-card cj-set"><div class="cj-h">Export</div>
<button class="cj-mini" data-act="csv" title="Filtered round trips as CSV">⬇ Round trips CSV</button> <button class="cj-mini" data-act="csvFills" title="Filtered fills as CSV">⬇ Fills CSV</button> <button class="cj-mini" data-act="tax" title="Tab-separated disposal list + yearly totals">📋 Copy for tax</button>
<div class="cj-note">Storage: ${esc(JOURNAL_KEY)} (synced to your own server workspace in the web app); new fills are buffered locally (${esc(BUFFER_KEY)}) and synced at most every 10 minutes so the 24/7 engine is not reloaded on every fill. ${j.fills().length} fills stored.</div>
<button class="cj-mini" data-act="commit" title="Write buffered fills to the synced journal now">Sync now</button> <button class="cj-mini" data-act="clearPaper" title="Delete every paper fill (asks first; real fills are kept)">🗑 Clear paper journal</button>
</div>`;
  };

  const drawEquity = () => {
    if (!canvas) return;
    const pts = equityCurve(filterTrips(j.trips(), { ...v.f, result: v.f.result === 'open' ? 'all' : v.f.result }));
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth || 600;
    const h = canvas.clientHeight || 170;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const g = canvas.getContext('2d');
    if (!g) return;
    g.scale(dpr, dpr);
    g.clearRect(0, 0, w, h);
    g.font = '11px system-ui,sans-serif';
    if (pts.length < 1) {
      g.fillStyle = 'rgba(255,255,255,.5)';
      g.fillText('No closed trips yet.', 10, h / 2);
      return;
    }
    const series = [0, ...pts.map((p) => p.eq)];
    const lo = Math.min(0, ...series);
    const hi = Math.max(0, ...series);
    const pad = 22;
    const x = (i: number) => pad + (i / Math.max(1, series.length - 1)) * (w - pad * 2);
    const y = (val: number) => h - pad - ((val - lo) / (hi - lo || 1)) * (h - pad * 2);
    g.strokeStyle = 'rgba(255,255,255,.18)';
    g.setLineDash([4, 4]);
    g.beginPath();
    g.moveTo(pad, y(0));
    g.lineTo(w - pad, y(0));
    g.stroke();
    g.setLineDash([]);
    const last = series[series.length - 1];
    const grad = g.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, last >= 0 ? 'rgba(76,214,160,.35)' : 'rgba(255,107,107,.35)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.beginPath();
    series.forEach((val, i) => (i ? g.lineTo(x(i), y(val)) : g.moveTo(x(i), y(val))));
    g.strokeStyle = last >= 0 ? '#4cd6a0' : '#ff6b6b';
    g.lineWidth = 1.8;
    g.stroke();
    g.lineTo(x(series.length - 1), y(lo));
    g.lineTo(x(0), y(lo));
    g.closePath();
    g.fillStyle = grad;
    g.fill();
    g.fillStyle = 'rgba(255,255,255,.65)';
    g.fillText(usd(hi, true), 2, pad - 6);
    g.fillText(usd(lo, true), 2, h - 6);
    g.fillText(`${usd(last, true)} after ${pts.length} trip(s)`, w - pad - 150, pad - 6);
  };

  const render = () => {
    const scroll = root.scrollTop;
    const view = v.tab === 'trades' ? tradesView() : v.tab === 'trips' ? tripsView() : v.tab === 'stats' ? statsView() : settingsView();
    root.innerHTML = bar() + view;
    canvas = root.querySelector<HTMLCanvasElement>('.cj-canvas') ?? undefined;
    if (canvas) drawEquity();
    root.scrollTop = scroll;
  };

  const flash = (btn: HTMLElement | null, text: string) => {
    if (!btn) return;
    const old = btn.textContent;
    btn.textContent = text;
    setTimeout(() => (btn.textContent = old), 1500);
  };

  const onClick = (e: Event) => {
    const el = e.target as HTMLElement;
    const tab = el.closest<HTMLElement>('[data-tab]')?.dataset.tab as Tab | undefined;
    if (tab) {
      v.tab = tab;
      return render();
    }
    const mode = el.closest<HTMLElement>('[data-mode]')?.dataset.mode as Mode | undefined;
    if (mode) {
      v.f.mode = mode;
      v.sel = undefined;
      return render();
    }
    const openTok = el.closest<HTMLElement>('[data-open]')?.dataset.open;
    if (openTok) {
      e.stopPropagation();
      const [chainId, address] = openTok.split('|');
      document.dispatchEvent(new CustomEvent('trademax:coin-open', { detail: { chainId, address } }));
      return;
    }
    if (el.closest('a[href]')) return;
    const del = el.closest<HTMLElement>('[data-del]')?.dataset.del;
    if (del) {
      const t = j.trips().find((x) => x.id === del);
      if (t && confirm(`Delete the ${t.fillIds.length} fill(s) of this ${t.symbol} trip from the coin journal? This cannot be undone.`)) {
        j.deleteFills(t.fillIds);
        v.sel = undefined;
      }
      return;
    }
    const trip = el.closest<HTMLElement>('[data-trip]')?.dataset.trip;
    if (trip) {
      v.sel = v.sel === trip ? undefined : trip;
      return render();
    }
    const act = el.closest<HTMLElement>('[data-act]');
    switch (act?.dataset.act) {
      case 'csv':
        download(`coin-trips-${v.f.mode}-${dayVal(Date.now())}.csv`, tripsCsv(filterTrips(j.trips(), v.f)));
        break;
      case 'csvFills':
        download(`coin-fills-${v.f.mode}-${dayVal(Date.now())}.csv`, fillsCsv(filterFills(j.fills(), v.f)));
        break;
      case 'tax':
        void copy(taxSummary(filterTrips(j.trips(), { ...v.f, result: 'all' }), v.f.mode)).then((ok) => flash(act, ok ? 'Copied ✓' : 'Copy failed'));
        break;
      case 'backfill':
        void j.syncMain(true).then((n) => {
          render();
          flash(root.querySelector('[data-act="commit"]'), `${n} added ✓`);
        });
        break;
      case 'commit':
        j.commit();
        flash(act, 'Synced ✓');
        break;
      case 'clearPaper': {
        const ids = j.fills().filter((f) => f.mode === 'paper').map((f) => f.id);
        if (ids.length && confirm(`Delete all ${ids.length} paper fills from the coin journal? Real fills are kept. This cannot be undone.`)) j.deleteFills(ids);
        break;
      }
    }
  };

  const onChange = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const f = el.dataset.f;
    if (f) {
      if (f === 'chain') v.f.chain = el.value || undefined;
      if (f === 'from') v.f.from = dayStart(el.value);
      if (f === 'to') v.f.to = dayEnd(el.value);
      if (f === 'result') v.f.result = el.value as Filter['result'];
      return render();
    }
    const sk = el.dataset.s as keyof Settings | undefined;
    if (sk) {
      j.setSettings({ [sk]: el.checked });
      return;
    }
    const ek = el.dataset.e;
    const id = el.closest<HTMLElement>('[data-edit]')?.dataset.edit;
    if (ek && id) {
      if (ek === 'notes') j.editTrip(id, { notes: el.value });
      if (ek === 'tags') j.editTrip(id, { tags: el.value.split(',').map((x) => x.trim()).filter(Boolean) });
      if (ek === 'emotion') j.editTrip(id, { emotion: el.value || undefined });
      if (ek === 'mistake') j.editTrip(id, { mistake: el.value || undefined });
      if (ek === 'stop') {
        const n = Number(el.value);
        j.editTrip(id, { stopPrice: el.value && n > 0 ? n : undefined });
      }
    }
  };

  // Live mark-to-market: latest price per open-trip token, so the P/L reflects profit in real time.
  const livePx = new Map<string, number>(); // 'chainId|address(lower)' → price USD
  const pxKey = (chainId: string, address: string) => `${chainId}|${address.toLowerCase()}`;
  let pollBusy = false;
  const pollPrices = async () => {
    if (pollBusy) return;
    const open = j.trips().filter((t) => t.status === 'open' && t.qtyOpen > 0);
    const refs = [...new Map(open.map((t) => [pxKey(t.chainId, t.address), { chainId: t.chainId, address: t.address }])).values()];
    if (!refs.length) return;
    pollBusy = true;
    try {
      const pairs = await dexTokens(refs);
      for (const p of pairs) if (Number.isFinite(p.priceUsd) && p.priceUsd > 0) livePx.set(pxKey(p.chainId, p.address), p.priceUsd);
      refresh();
    } catch {
      /* keep the last known prices */
    } finally {
      pollBusy = false;
    }
  };

  // Re-render on journal changes, but never under the user's cursor (an edit field with focus).
  const refresh = () => {
    const a = document.activeElement;
    if (a && root.contains(a) && a.closest('.cj-edit, .cj-bar')) return;
    render();
  };
  const off = j.onChange(refresh);
  const onResize = () => drawEquity();
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : undefined;
  ro?.observe(root);
  builds.add(refresh);
  root.addEventListener('click', onClick);
  root.addEventListener('change', onChange);
  const tick = setInterval(() => {
    if (v.tab === 'trips') refresh(); // open trips' hold time
  }, 60_000);
  // Poll live prices for open positions so the journal shows profit in real time.
  const pxTick = setInterval(() => {
    if (v.tab === 'trips' || v.tab === 'stats') void pollPrices();
  }, 20_000);
  void pollPrices();
  render();
  return () => {
    off();
    ro?.disconnect();
    builds.delete(refresh);
    clearInterval(tick);
    clearInterval(pxTick);
    root.removeEventListener('click', onClick);
    root.removeEventListener('change', onChange);
    root.remove();
  };
}

// ── Mount ─────────────────────────────────────────────────────────────────

let mounted = false;
/** Starts the auto-tracking coin journal and registers its windows and the Coin → Journal ribbon group. */
export function mountCoinJournal(): void {
  if (mounted) return; // idempotent: a second mount would duplicate window / state / pagehide listeners
  mounted = true;
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  const j = getJournal();
  listen(j, document);
  // The journal key is mirrored: another tab / device (via the server) changed it.
  window.addEventListener('trademax:state', (e) => {
    if ((e as CustomEvent<{ keys?: string[] }>).detail?.keys?.includes(JOURNAL_KEY)) j.reload();
  });
  window.addEventListener('storage', (e) => {
    if (e.key === JOURNAL_KEY) j.reload();
  });
  window.addEventListener('pagehide', () => j.commit());
  // Trips closed while the main journal was unavailable.
  void j.syncMain();

  const reg = (key: string, title: string, b: (body: HTMLElement) => () => void) => document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key, title, build: b } }));
  reg('coin-journal', '📒 Coin journal — every coin trade, recorded automatically', (b) => build(b, 'trips'));
  reg('coin-journal-stats', '📊 Coin journal stats — what actually made money', (b) => build(b, 'stats'));
  const open = (key: string) => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key } }));

  const pane = document.querySelector<HTMLElement>('[data-rpane="coin"]');
  if (!pane) return;
  const ensure = () => {
    if (pane.querySelector('[data-cjournal]')) return;
    const grp = document.createElement('div');
    grp.className = 'rgroup';
    grp.dataset.cjournal = '1';
    grp.innerHTML = `<div class="rrow">
<button class="rbig" data-cj="coin-journal" title="Coin journal: every paper and real coin trade recorded automatically — round trips, notes, tags, CSV, copy for tax"><span>📒</span>Journal</button>
<button class="rbig" data-cj="coin-journal-stats" title="Win rate, profit factor, expectancy, equity curve, and results by chain, exit reason, safety verdict and score at entry (not financial advice)"><span>📊</span>Stats</button>
</div><div class="rcap">Journal</div>`;
    grp.addEventListener('click', (e) => {
      const k = (e.target as HTMLElement).closest<HTMLElement>('[data-cj]')?.dataset.cj;
      if (k) open(k);
    });
    pane.append(grp);
  };
  ensure();
  // coinMount sets the pane's innerHTML when it mounts: put the group back.
  new MutationObserver(ensure).observe(pane, { childList: true });
}

/** Test / debug access. */
export const _coinJournal = (): CoinJournal => getJournal();
