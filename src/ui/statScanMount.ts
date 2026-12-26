/**
 * 🔎 Stat Scanner — Indicators tab, next to Stat Arb (Pairs) and Stat Solo (Single asset): the two engines on many
 * markets at once (src/indicators/statScan.ts), with your saved Stat Arb / Stat Solo settings.
 *
 *  Pairs: every Stat Arb pair plus extra ones (NQ~Dow, Silver~Platinum, EUR~JPY, EUR~DXY, SOL~ETH, BNB/XRP/DOGE~BTC,
 *         LINK~ETH, AVAX~SOL) on free sources — ENTRY, BREAKOUT, EARLY, TRAP, STRETCH, WEAK fit; z, gap, R², records.
 *  Single asset: a preset list (Weltrade, Binance, Vest), the top markets of the feeds you tick, or your own list —
 *         FADE, TRAP, SWEEP, ABSORB, POOL, STRETCH; regime, premium / discount, fair price, plan, record.
 *  Sorted by score (strongest signal first). Auto refresh, alerts on new signals, ⚖️ / 📈 opens the pair in Stat Arb
 *  or the asset on the chart with Stat Solo. Closed bars only; nothing is traded.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { PriceGrid } from '../core/types';
import { autoRowSize, createFeed, normalizeSymbol } from '../feeds/registry';
import { TIMEFRAMES } from '../core/timeframes';
import { autoScanDue, autoSelectHtml, autoText, ensureScanFeedsStyle, feedsPickerHtml, fetchBarsT, marketUniverse, maxSelectHtml, scanFeedChoices, scanFeedsOf, selectChartFeed, STALL_MS, toggleFeed } from './scanFeeds';
import { parseWatchlist } from '../indicators/iccScan';
import type { SBar } from '../indicators/statArb';
import type { SoloBar } from '../indicators/statSolo';
import { newSignals, scanFilterOf, scanPair, scanPairs, scanShows, scanSolo, SCAN_FILTERS, SOLO_PRESETS, type PairScan, type ScanFilter, type ScanSig, type SoloScan, type StarSummary } from '../indicators/statScan';
import { simCue } from './simSound';

const KEY = 'trademax.statScan.v1';
const M = 60_000;
const H = 3_600_000;
const TFS = TIMEFRAMES.filter(([v]) => v >= M && v <= 4 * H);
type Mode = 'pairs' | 'solo';
interface Settings {
  mode: Mode;
  tf: number;
  bars: number;
  filter: ScanFilter;
  auto: number;
  alerts: boolean;
  sound: boolean;
  /** Single asset: a preset list, the feeds' top markets, or your own list. */
  soloSrc: 'preset' | 'market' | 'list';
  preset: string;
  feeds?: string[];
  max: number;
  list: string;
}
const DEFAULTS: Settings = { mode: 'pairs', tf: 5 * M, bars: 1500, filter: 'signals', auto: 0, alerts: true, sound: true, soloSrc: 'preset', preset: 'wt', max: 40, list: '' };

interface PairRow {
  id: string;
  label: string;
  names: string[];
  source?: string;
  kind?: string;
  syms?: string[];
  hit?: PairScan;
  err?: string;
}
interface SoloRow {
  kind: string;
  sym: string;
  name?: string;
  hit?: SoloScan;
  err?: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const tfLabel = (ms: number) => TIMEFRAMES.find(([v]) => v === ms)?.[1] ?? (ms % H === 0 ? `${ms / H}H` : `${ms / M}m`);
const fmtTime = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const dp = (x: number) => (!Number.isFinite(x) ? 2 : x >= 1000 ? 2 : x >= 10 ? 3 : x >= 1 ? 4 : 6);
const pxf = (v: number | undefined, ref: number) => (v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(dp(ref)));
const pct = (v: number) => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : '—');

function savedMode(key: string): 'rally' | 'revert' {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? '{}') as { mode?: string }).mode === 'revert' ? 'revert' : 'rally';
  } catch {
    return 'rally';
  }
}
function savedP(key: string): Record<string, unknown> {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? '{}') as { p?: Record<string, unknown> }).p ?? {};
  } catch {
    return {};
  }
}
function savedRally(key: string): Record<string, unknown> {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? '{}') as { rally?: Record<string, unknown> }).rally ?? {};
  } catch {
    return {};
  }
}

/** `star`: the ★ copy — Stat Arb* / Stat Solo* settings and their extra models (own window, buttons and settings). */
export function mountStatScan(ctx: { app: OrderflowApp }, opt: { star?: boolean } = {}): void {
  const { app } = ctx;
  const star = opt.star === true;
  const SKEY = star ? KEY + '.star' : KEY;
  const MK = star ? 'stat-scan-star' : 'stat-scan';
  const ARB_KEY = star ? 'trademax.statArb.v1.star' : 'trademax.statArb.v1';
  const SOLO_KEY = star ? 'trademax.statSolo.v1.star' : 'trademax.statSolo.v1';
  const S: Settings = (() => {
    try {
      const v = { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(SKEY) ?? '{}') as Partial<Settings>) };
      v.filter = scanFilterOf(v.filter);
      if (!TFS.some(([t]) => t === v.tf)) v.tf = DEFAULTS.tf;
      return v;
    } catch {
      return { ...DEFAULTS };
    }
  })();
  const save = () => {
    try {
      localStorage.setItem(SKEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  ensureScanFeedsStyle();
  const bodies = new Set<HTMLElement>();
  let pairRows: PairRow[] = [];
  let soloRows: SoloRow[] = [];
  let running: AbortController | undefined;
  let progress = '';
  let progressAt = 0;
  let lastScan: Record<Mode, number> = { pairs: 0, solo: 0 };
  const seen: Record<Mode, Map<string, string>> = { pairs: new Map(), solo: new Map() };
  const startedAt = Date.now();
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'weltrade';
  const feedName = (k: string) => scanFeedChoices().find(([v]) => v === k)?.[1] ?? k;

  const toS = (b: FootprintBar): SBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, delta: b.delta });
  const toSolo = (b: FootprintBar): SoloBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, delta: b.delta });
  /** Closed bars of one market (the newest, still-forming candle is dropped). */
  const closedBars = async (kind: string, sym: string, signal: AbortSignal): Promise<FootprintBar[]> => {
    const feed = createFeed(kind, sym);
    if (!feed) throw new Error('feed not available');
    const grid = new PriceGrid(autoRowSize(kind, normalizeSymbol(kind, sym)));
    const fp = await fetchBarsT(feed, S.tf, grid, S.bars, signal);
    const now = Date.now();
    return fp.filter((b) => b.start + S.tf <= now);
  };

  // ── rendering ──
  const chip = (s: ScanSig) => `<span class="sts-chip sts-s${s.strength} ${s.side > 0 ? 'sts-buy' : s.side < 0 ? 'sts-sell' : ''}" title="${esc(s.text)}${s.barsAgo ? ` · ${s.barsAgo} bar${s.barsAgo === 1 ? '' : 's'} ago` : ''}">${s.code}${s.side > 0 ? ' ▲' : s.side < 0 ? ' ▼' : ''}</span>`;
  const starLine = (st: StarSummary | undefined) =>
    st ? `<div class="sts-star">★ <span class="${st.regime === 'revert' ? 'ebs-buy' : st.regime === 'trend' ? 'sts-hot' : ''}">${st.regime}</span> → ${esc(st.use)}${st.mlP !== undefined ? ` · ML <b class="${st.mlP >= 0.5 ? 'ebs-buy' : 'ebs-sell'}">${Math.round(st.mlP * 100)}% → ${st.mlP >= 0.5 ? 'take' : 'skip'}</b>` : ''}${st.corrBreaking ? ' · <span class="ebs-sell">corr breaking</span>' : ''}${st.note && !st.note.startsWith('regime ') ? ` · ${esc(st.note)}` : ''}</div>` : '';
  const sigCell = (sigs: readonly ScanSig[] | undefined, err?: string, st?: StarSummary) => {
    if (err) return `<span class="ebs-muted">${esc(err)}</span>`;
    if (!sigs) return '<span class="ebs-muted">…</span>';
    if (!sigs.length) return `<span class="ebs-muted">no signal</span>${starLine(st)}`;
    return `${sigs.map(chip).join(' ')}<div class="ebs-muted">${esc(sigs[0].text)}</div>${starLine(st)}`;
  };
  const head = () => `<div class="ebs-bar"><div class="sts-tabs"><button data-sts="mode" data-v="pairs" class="${S.mode === 'pairs' ? 'on' : ''}">⚖️ Pairs</button><button data-sts="mode" data-v="solo" class="${S.mode === 'solo' ? 'on' : ''}">◎ Single asset</button></div>
      <label>TF <select data-sts="tf">${TFS.map(([v, l]) => `<option value="${v}"${v === S.tf ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
      <label>Bars <select data-sts="bars">${[800, 1500, 3000].map((v) => `<option value="${v}"${v === S.bars ? ' selected' : ''}>${v}</option>`).join('')}</select></label>
      <label>Show <select data-sts="filter">${SCAN_FILTERS.map(([v, l]) => `<option value="${v}"${v === S.filter ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
      ${running ? '<button data-sts="stop">■ Stop</button>' : '<button data-sts="scan" class="ebs-go">Scan</button>'}</div>
    <div class="ebs-bar"><label>Auto refresh ${autoSelectHtml('sts', S.auto)}</label>
      <label><input type="checkbox" data-sts="alerts"${S.alerts ? ' checked' : ''}> Alerts</label><label><input type="checkbox" data-sts="sound"${S.sound ? ' checked' : ''}> Sound</label>
      ${lastScan[S.mode] ? `<span class="ebs-muted">last scan ${fmtTime(lastScan[S.mode])}</span>` : ''}</div>`;
  const starLegend = () =>
    star
      ? `<div class="ebs-note sts-star">★ extra models (${S.mode === 'pairs' ? 'Stat Arb*' : 'Stat Solo*'} settings): <b>BANDS</b> calculated entry bands · ${S.mode === 'pairs' ? '<b>COPULA</b> copula mispricing · <b>RATIO</b> ratio at a 5 % / 95 % extreme · <b>LEAD</b> the leader moved big, the follower is next · <b>CORRBRK</b> correlation breaking (warning) · ' : ''}regime auto-switch and ML filter raise or lower the rank (fades in a trend regime and ML &lt; 50 % sink). A ★ model shows only when its own unseen record has an edge (strong) or too few trades to tell (watch).</div>`
      : '';
  const legend = () =>
    starLegend() +
    (S.mode === 'pairs'
      ? '<div class="ebs-note"><b>ENTRY</b> gap beyond its threshold (pair reversion) · <b>BREAKOUT</b> leader confirmed, target follows · <b>EARLY</b> target moving before the leader confirms · <b>TRAP</b> a rally that failed fast · <b>STRETCH</b> gap z ≥ 2, no entry yet · <b>WEAK</b> R² &lt; 0.2, the legs are not moving together. ▲ buy / ▼ sell the first (target) leg. Uses your Stat Arb settings; free sources only (futures pairs need the chart feed: open them in Stat Arb).</div>'
      : '<div class="ebs-note"><b>FADE</b> stretched from fair price in a non-trending regime · <b>TRAP</b> stop run that reversed · <b>SWEEP</b> a stop pool just taken · <b>ABSORB</b> heavy volume, small range: buyers / sellers defending · <b>POOL</b> untouched stops within 1 ATR · <b>STRETCH</b> |z| near the entry level. Uses your Stat Solo settings. Fades in a trending regime are ranked lower.</div>');

  const pairsHtml = () => {
    const shown = [...pairRows].sort((a, b) => (b.hit?.score ?? -99) - (a.hit?.score ?? -99)).filter((r) => (r.hit ? scanShows(r.hit.sigs, S.filter) : S.filter === 'all' || (!r.err && !!running)));
    return `<table class="ebs-table"><thead><tr><th>Pair</th><th>Signals (${esc(tfLabel(S.tf))})</th><th>z · gap · R²</th><th>Record</th><th></th></tr></thead><tbody>
      ${
        shown.length
          ? shown
              .map((r) => {
                const h = r.hit;
                return `<tr><td><b>${esc(r.label)}</b><div class="ebs-muted">${esc(r.source ?? '')}</div></td><td>${sigCell(h?.sigs, r.err, h?.star)}</td>
                <td>${h ? `z <b class="${Math.abs(h.z) >= 2 ? 'sts-hot' : ''}">${h.z.toFixed(2)}</b> · ${h.gap.toFixed(1)} bp<div class="ebs-muted">thr ${h.thr.toFixed(1)} bp · R² ${h.r2.toFixed(2)} · β ${h.beta.map((b) => b.toFixed(2)).join(' / ')}</div>` : '—'}</td>
                <td>${h ? `revert ${h.revert.n} · ${pct(h.revert.win)} won<div class="ebs-muted">rally ${h.rally.n} · ${pct(h.rally.win)} won · ${h.rally.netBp >= 0 ? '+' : ''}${h.rally.netBp.toFixed(0)} bp · ${h.rally.traps} traps</div>` : '—'}</td>
                <td>${h ? `<button data-sts="openPair" data-id="${esc(r.id)}" title="Open in Stat Arb">⚖️</button>` : ''}</td></tr>`;
              })
              .join('')
          : `<tr><td colspan="5" class="ebs-muted">${pairRows.length ? (running ? 'Scanning…' : 'No pair matches — pick another “Show” filter.') : 'Press Scan.'}</td></tr>`
      }</tbody></table>`;
  };
  const soloHtml = () => {
    const shown = [...soloRows].sort((a, b) => (b.hit?.score ?? -99) - (a.hit?.score ?? -99)).filter((r) => (r.hit ? scanShows(r.hit.sigs, S.filter) : S.filter === 'all' || (!r.err && !!running)));
    const multi = new Set(soloRows.map((r) => r.kind)).size > 1;
    return `<div class="ebs-bar"><label>Assets <select data-sts="soloSrc"><option value="preset"${S.soloSrc === 'preset' ? ' selected' : ''}>Preset list</option><option value="market"${S.soloSrc === 'market' ? ' selected' : ''}>Feeds' top markets</option><option value="list"${S.soloSrc === 'list' ? ' selected' : ''}>My list</option></select></label>
        ${S.soloSrc === 'preset' ? `<select data-sts="preset">${SOLO_PRESETS.map((p) => `<option value="${p.id}"${p.id === S.preset ? ' selected' : ''}>${esc(p.label)}</option>`).join('')}</select>` : ''}
        ${S.soloSrc !== 'preset' ? feedsPickerHtml('sts', S.feeds, kindNow()) : ''}${S.soloSrc === 'market' ? maxSelectHtml('sts', S.max) : ''}</div>
      ${S.soloSrc === 'list' ? `<textarea data-sts="list" rows="2" placeholder="Symbols of the ${esc(feedName(scanFeedsOf(S.feeds, kindNow())[0]))} feed, e.g. XAUUSD_r, EURUSD_r">${esc(S.list)}</textarea>` : ''}
      <table class="ebs-table"><thead><tr><th>Asset</th><th>Signals (${esc(tfLabel(S.tf))})</th><th>Price · fair · z</th><th>Plan</th><th>Record</th><th></th></tr></thead><tbody>
      ${
        shown.length
          ? shown
              .map((r) => {
                const h = r.hit;
                const pl = h?.plan;
                return `<tr><td><b>${esc(r.sym)}</b>${r.name ? `<div class="ebs-muted">${esc(r.name)}</div>` : ''}${multi ? `<div class="ebs-muted">${esc(feedName(r.kind))}</div>` : ''}</td><td>${sigCell(h?.sigs, r.err, h?.star)}</td>
                <td>${h ? `${pxf(h.price, h.price)} · fair ${pxf(h.fair, h.price)}<div class="ebs-muted">z <b class="${Math.abs(h.z) >= 1.5 ? 'sts-hot' : ''}">${h.z.toFixed(2)}</b> · <span class="${h.premium === 'premium' ? 'ebs-sell' : h.premium === 'discount' ? 'ebs-buy' : ''}">${h.premium}</span> · ${h.regime}${Number.isFinite(h.halfLife) ? ` · half-life ${h.halfLife.toFixed(0)}` : ''}</div>` : '—'}</td>
                <td>${pl ? `Entry ${pxf(pl.entry, pl.entry)} · SL ${pxf(pl.stop, pl.entry)}<div>TP ${pxf(pl.target1, pl.entry)}${pl.target2 !== undefined ? ` / ${pxf(pl.target2, pl.entry)}` : ''}</div>` : '<span class="ebs-muted">—</span>'}</td>
                <td>${h && h.record.n ? `${h.record.n} trades · ${pct(h.record.hit)} hit<div class="ebs-muted">${h.record.avgBps >= 0 ? '+' : ''}${h.record.avgBps.toFixed(1)} bp avg · PF ${Number.isFinite(h.record.pf) ? h.record.pf.toFixed(2) : '∞'}</div>` : '<span class="ebs-muted">—</span>'}</td>
                <td>${h ? `<button data-sts="view" data-kind="${esc(r.kind)}" data-sym="${esc(r.sym)}" title="Open on the chart with Stat Solo">📈</button>` : ''}</td></tr>`;
              })
              .join('')
          : `<tr><td colspan="6" class="ebs-muted">${soloRows.length ? (running ? 'Scanning…' : 'No asset matches — pick another “Show” filter.') : S.soloSrc === 'list' && !parseWatchlist(S.list).length ? 'Type your symbols above, then press Scan.' : 'Press Scan.'}</td></tr>`
      }</tbody></table>`;
  };
  const render = () => {
    if (!bodies.size) return;
    const rows: Array<PairRow | SoloRow> = S.mode === 'pairs' ? pairRows : soloRows;
    const sig = rows.filter((r) => r.hit && scanShows(r.hit.sigs, 'signals')).length;
    const act = rows.filter((r) => r.hit && scanShows(r.hit.sigs, 'act')).length;
    const html = `<div class="ebs-win">${head()}
      <div class="ebs-muted">${esc(progress)}${rows.some((r) => r.hit) && !running ? ` · ${act} act now · ${sig} with signals` : ''}</div>
      ${legend()}${S.mode === 'pairs' ? pairsHtml() : soloHtml()}
      <div class="ebs-note">Signals come from past closed bars and walk-forward records; they are not promises. Not financial advice.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };

  // ── scanning ──
  const alert = (mode: Mode, items: Array<{ key: string; sig: ScanSig }>, label: (key: string) => string) => {
    if (!S.alerts || app.replaying || !items.length) return;
    for (const { key, sig } of items) {
      app.pushEvent({ ts: Date.now(), level: 'signal', text: `Stat Scanner${star ? '★' : ''} · ${mode === 'pairs' ? 'Pairs' : 'Single asset'} · ${label(key)} ${tfLabel(S.tf)} · ${sig.code}${sig.side > 0 ? ' BUY' : sig.side < 0 ? ' SELL' : ''} · ${sig.text}` });
    }
    if (S.sound) simCue('warn', { sound: true, voice: true, vol: 0.7 }, `${items.length} new stat signal${items.length === 1 ? '' : 's'}`);
  };

  const scanPairsNow = async (ac: AbortController, auto: boolean) => {
    const pairs = scanPairs();
    const prev = new Map(pairRows.map((r) => [r.id, r]));
    pairRows = pairs.map((p) => (auto ? (prev.get(p.id) ?? { id: p.id, label: p.label, names: p.names }) : { id: p.id, label: p.label, names: p.names }));
    const sp = savedP(ARB_KEY);
    const rp = savedRally(ARB_KEY);
    const mode = savedMode(ARB_KEY);
    let done = 0;
    let next = 0;
    const worker = async () => {
      while (!ac.signal.aborted && next < pairs.length) {
        const idx = next++;
        const pair = pairs[idx];
        const row: PairRow = { id: pair.id, label: pair.label, names: pair.names };
        let lastErr = 'no data';
        for (const src of pair.sources) {
          if (ac.signal.aborted) return;
          try {
            const legs: SBar[][] = [];
            for (const s of src.syms) legs.push((await closedBars(src.kind, s, ac.signal)).map(toS));
            if (!legs[0]?.length || legs.filter((l) => l.length > 0).length < 2) throw new Error('a leg has no history');
            const hit = scanPair(
              legs.filter((l) => l.length > 0),
              { ...sp, costBps: src.costBps ?? Number(sp.costBps ?? 0) },
              rp,
              2,
              star ? { names: pair.names, mode, tf: S.tf } : undefined,
            );
            if (!hit) throw new Error('not enough shared bars');
            Object.assign(row, { hit, source: src.label, kind: src.kind, syms: src.syms });
            break;
          } catch (e) {
            lastErr = `${src.label}: ${String((e as Error)?.message ?? e).slice(0, 50)}`;
          }
        }
        if (!row.hit) row.err = lastErr;
        if (ac.signal.aborted) return;
        pairRows[idx] = row;
        done++;
        progressAt = Date.now();
        progress = `Pairs ${done}/${pairs.length}`;
        render();
      }
    };
    await Promise.all([worker(), worker()]);
    if (ac.signal.aborted) return;
    const items = newSignals(seen.pairs, pairRows.filter((r) => r.hit).map((r) => ({ key: r.id, sigs: r.hit!.sigs })));
    alert('pairs', items, (k) => pairRows.find((r) => r.id === k)?.label ?? k);
    const failed = pairRows.filter((r) => r.err).length;
    progress = `${pairRows.length} pairs · ${tfLabel(S.tf)}${failed ? ` · ${failed} without data` : ''}${S.auto ? ` · ${autoText(S.auto)}` : ''}`;
  };

  const scanSoloNow = async (ac: AbortController, auto: boolean) => {
    let markets: Array<{ kind: string; sym: string; name?: string }> = [];
    if (S.soloSrc === 'preset') {
      const p = SOLO_PRESETS.find((x) => x.id === S.preset) ?? SOLO_PRESETS[0];
      markets = p.syms.map((sym) => ({ kind: p.kind, sym }));
    } else {
      const uni = await marketUniverse({ feeds: scanFeedsOf(S.feeds, kindNow()), max: S.max, source: S.soloSrc === 'list' ? 'list' : 'market', list: S.list });
      if (ac.signal.aborted) {
        if (running === ac) running = undefined;
        if (!running && /^(Loading|Refreshing)/.test(progress)) progress = 'Stopped.';
        render();
        return;
      }
      markets = uni.markets.map(({ kind, info }) => ({ kind, sym: info.symbol, name: info.name }));
    }
    const k = (r: { kind: string; sym: string }) => `${r.kind}|${r.sym}`;
    const prev = new Map(soloRows.map((r) => [k(r), r]));
    soloRows = markets.map((m) => (auto ? (prev.get(k(m)) ?? { ...m }) : { ...m }));
    const sp = savedP(SOLO_KEY);
    let done = 0;
    let next = 0;
    const worker = async () => {
      while (!ac.signal.aborted && next < markets.length) {
        const idx = next++;
        const m = markets[idx];
        const row: SoloRow = { ...m };
        try {
          const bars = (await closedBars(m.kind, m.sym, ac.signal)).map(toSolo);
          const hit = scanSolo(bars, sp, 3, star ? { name: m.sym, tf: S.tf } : undefined);
          if (!hit) throw new Error(`not enough history (${bars.length} bars)`);
          row.hit = hit;
        } catch (e) {
          if (ac.signal.aborted) return;
          row.err = String((e as Error)?.message ?? e).slice(0, 60);
        }
        if (ac.signal.aborted) return;
        soloRows[idx] = row;
        done++;
        progressAt = Date.now();
        progress = `Assets ${done}/${markets.length}`;
        render();
        await new Promise((r) => setTimeout(r, 80));
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (ac.signal.aborted) return;
    const items = newSignals(seen.solo, soloRows.filter((r) => r.hit).map((r) => ({ key: k(r), sigs: r.hit!.sigs })));
    alert('solo', items, (key) => key.split('|')[1] ?? key);
    const failed = soloRows.filter((r) => r.err).length;
    progress = `${soloRows.length} assets · ${tfLabel(S.tf)}${failed ? ` · ${failed} without data` : ''}${S.auto ? ` · ${autoText(S.auto)}` : ''}`;
  };

  const scan = async (auto = false) => {
    running?.abort();
    const ac = new AbortController();
    running = ac;
    progressAt = Date.now();
    const mode = S.mode;
    progress = auto ? 'Refreshing…' : 'Loading…';
    render();
    try {
      if (mode === 'pairs') await scanPairsNow(ac, auto);
      else await scanSoloNow(ac, auto);
      if (!ac.signal.aborted) lastScan = { ...lastScan, [mode]: Date.now() };
      else progress = 'Stopped.';
    } catch (e) {
      progress = `Failed: ${String((e as Error)?.message ?? e).slice(0, 60)}`;
    }
    if (running === ac) running = undefined;
    render();
  };

  setInterval(() => {
    if (running && Date.now() - progressAt > STALL_MS) {
      running.abort();
      running = undefined;
      progress = 'Restarting: the last pass stopped making progress.';
    }
    if (running || app.replaying) return;
    if (autoScanDue(S.auto, lastScan[S.mode], startedAt, Date.now())) void scan(true);
  }, 5_000);

  // ── open a result ──
  const view = (kind: string, symbol: string) => {
    selectChartFeed(kind);
    const tfSel = document.getElementById('tf') as HTMLSelectElement | null;
    if (tfSel) {
      if (!Array.from(tfSel.options).some((o) => Number(o.value) === S.tf)) {
        const o = document.createElement('option');
        o.value = String(S.tf);
        o.textContent = tfLabel(S.tf);
        tfSel.appendChild(o);
      }
      tfSel.value = String(S.tf);
    }
    const s = document.getElementById('symbol') as HTMLInputElement | null;
    if (s) {
      s.value = symbol;
      s.dispatchEvent(new Event('change', { bubbles: true }));
      if (app.feed) document.getElementById('stop')?.click();
      document.getElementById('start')?.click();
    }
    document.dispatchEvent(new CustomEvent(star ? 'trademax:stat-solo-star-open' : 'trademax:stat-solo-open'));
  };
  const openPair = (id: string) => {
    const r = pairRows.find((x) => x.id === id);
    if (!r) return;
    document.dispatchEvent(new CustomEvent(star ? 'trademax:stat-arb-star-pair' : 'trademax:stat-arb-pair', { detail: { id, kind: r.kind, syms: r.syms, tf: S.tf } }));
  };

  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const el = t.closest<HTMLElement>('[data-sts]');
    const act = el?.dataset.sts;
    if (act === 'list') {
      if (e.type === 'input' || e.type === 'change') {
        S.list = (t as HTMLTextAreaElement).value;
        save();
      }
      return;
    }
    if (e.type === 'input') return;
    if (e.type === 'change') {
      const val = (t as HTMLSelectElement).value;
      // A change to what is scanned stops the running pass (it would write old rows into the new list).
      if ((act === 'tf' || act === 'bars' || act === 'soloSrc' || act === 'preset' || act === 'max' || act === 'feed') && running) {
        running.abort();
        running = undefined;
        progress = 'Changed — press Scan.';
      }
      if (act === 'tf') {
        S.tf = Number(val);
        pairRows = [];
        soloRows = [];
        progress = 'Timeframe changed — press Scan.';
      } else if (act === 'bars') S.bars = Number(val) || DEFAULTS.bars;
      else if (act === 'filter') S.filter = scanFilterOf(val);
      else if (act === 'auto') S.auto = Number(val);
      else if (act === 'alerts') S.alerts = (t as HTMLInputElement).checked;
      else if (act === 'sound') S.sound = (t as HTMLInputElement).checked;
      else if (act === 'soloSrc') {
        S.soloSrc = val === 'market' || val === 'list' ? val : 'preset';
        soloRows = [];
      } else if (act === 'preset') {
        S.preset = val;
        soloRows = [];
      } else if (act === 'max') S.max = Number(val);
      else if (act === 'feed') {
        const c = t as HTMLInputElement;
        S.feeds = toggleFeed(S.feeds, c.value, c.checked);
        soloRows = [];
      } else return;
      save();
      render();
      return;
    }
    if (e.type !== 'click' || !el) return;
    if (act === 'mode') {
      S.mode = el.dataset.v === 'solo' ? 'solo' : 'pairs';
      running?.abort();
      running = undefined;
      progress = '';
      save();
      render();
    } else if (act === 'scan') void scan();
    else if (act === 'stop') {
      running?.abort();
      running = undefined;
      render();
    } else if (act === 'view') view(el.dataset.kind || kindNow(), el.dataset.sym ?? '');
    else if (act === 'openPair') openPair(el.dataset.id ?? '');
  };

  if (!document.getElementById('sts-style')) {
    const st = document.createElement('style');
    st.id = 'sts-style';
    st.textContent = `.ebs-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.ebs-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.ebs-bar label{display:flex;gap:4px;align-items:center}
.ebs-win textarea{width:100%;box-sizing:border-box;font:inherit;resize:vertical}
.ebs-go{background:#2ea8ff;color:#fff;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.ebs-note{color:var(--muted,#a8957d);font-size:11px;line-height:1.35}
.ebs-table{width:100%;border-collapse:collapse}.ebs-table th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.ebs-table td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}.ebs-table td:last-child{width:1%}.ebs-table button{cursor:pointer;padding:2px 6px}
.ebs-buy{color:#26a69a}.ebs-sell{color:#ef5350}.ebs-muted{color:var(--muted,#a8957d);font-size:11px}
.sts-tabs{display:flex;gap:2px}.sts-tabs button{padding:3px 10px;border-radius:6px;cursor:pointer}.sts-tabs button.on{border-color:#f5b301;color:#f5b301;font-weight:700}
.sts-chip{display:inline-block;padding:1px 6px;border-radius:999px;font-size:10.5px;font-weight:700;border:1px solid rgba(255,255,255,.2);margin:1px 0}
.sts-s3{background:rgba(245,179,1,.18)}.sts-s2{background:rgba(255,255,255,.07)}.sts-s1{opacity:.75}
.sts-buy{color:#26a69a;border-color:rgba(38,166,154,.6)}.sts-sell{color:#ef5350;border-color:rgba(239,83,80,.6)}
.sts-hot{color:#f5b301}.sts-star{font-size:11px;color:#e8c46a;margin-top:2px}
@media (max-width:640px){.ebs-table{display:block;overflow-x:auto}}`;
    document.head.append(st);
  }

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: MK,
        title: star ? '🔎 Stat Scanner★ — Pairs (Stat Arb*) · Single asset (Stat Solo*)' : '🔎 Stat Scanner — Pairs (Stat Arb) · Single asset (Stat Solo)',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('click', onWin);
          body.addEventListener('change', onWin);
          body.addEventListener('input', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onWin);
            body.removeEventListener('change', onWin);
            body.removeEventListener('input', onWin);
          };
        },
      },
    }),
  );
  const open = (mode: Mode) => {
    if (S.mode !== mode) {
      S.mode = mode;
      running?.abort();
      running = undefined;
      progress = '';
      save();
    }
    document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: MK } }));
    render();
    const rows = mode === 'pairs' ? pairRows : soloRows;
    if (!rows.length && !running) void scan();
  };
  document.addEventListener(star ? 'trademax:stat-scan-star-open' : 'trademax:stat-scan-open', (e) => open((e as CustomEvent<{ mode?: Mode }>).detail?.mode === 'solo' ? 'solo' : 'pairs'));

  // ── Ribbon: a 🔎 Scan button in the Stat Arb "Pairs" and Stat Solo "Single asset" groups (Indicators tab) ──
  const sfx = star ? '*' : '';
  const ensure = () => {
    const pairsBtn = document.querySelector<HTMLElement>(`[data-sa-btn="indicators${star ? '*' : ''}"]`);
    if (pairsBtn && !document.querySelector(`[data-sts-btn="pairs${sfx}"]`)) {
      const b = document.createElement('button');
      b.className = 'rbig';
      b.dataset.stsBtn = `pairs${sfx}`;
      b.title = star ? 'Stat Scanner★ · Pairs: every pair with Stat Arb* settings plus the extra models (bands, copula, ratio, lead–lag, regime switch, ML filter)' : 'Stat Scanner · Pairs: every Stat Arb pair (and more) at once — ENTRY, BREAKOUT, EARLY, TRAP, STRETCH — sorted by strength';
      b.innerHTML = `<span>🔎</span>Scan${sfx}`;
      b.addEventListener('click', () => open('pairs'));
      pairsBtn.after(b);
    }
    const soloBtn = document.querySelector<HTMLElement>(star ? '[data-ss-btn="star"]' : '[data-ss-btn=""]');
    if (soloBtn && !document.querySelector(`[data-sts-btn="solo${sfx}"]`)) {
      const b = document.createElement('button');
      b.className = 'rbig';
      b.dataset.stsBtn = `solo${sfx}`;
      b.title = star ? 'Stat Scanner★ · Single asset: Stat Solo* settings plus the extra models (calculated bands, regime switch, ML filter) on many markets' : 'Stat Scanner · Single asset: Stat Solo on many markets — FADE, TRAP, SWEEP, ABSORB, POOL, STRETCH — sorted by strength';
      b.innerHTML = `<span>🔎</span>Scan${sfx}`;
      b.addEventListener('click', () => open('solo'));
      soloBtn.after(b);
    }
  };
  ensure();
  // The Stat Arb / Stat Solo groups mount after this (lazy): keep looking until both buttons are placed.
  let tries = 0;
  const iv = setInterval(() => {
    ensure();
    if ((document.querySelector(`[data-sts-btn="pairs${sfx}"]`) && document.querySelector(`[data-sts-btn="solo${sfx}"]`)) || ++tries > 60) clearInterval(iv);
  }, 1000);
}
