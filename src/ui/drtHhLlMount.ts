/**
 * DRT HH / LL on the chart and as a scanner (Indicators & Strategies → DRT group, next to "DRT on chart" / "DRT scan").
 * A copy of the DRT layer (drtMount.ts, unchanged) for the structure model in src/indicators/drtHhLl.ts:
 *  - Chart layer ("DRT HH/LL"): the swing labels (HH / HL / LH / LL), the newest dealing range drawn from the HL → HH
 *    (long) or LH → LL (short) with DRH / 75 / 50 / 25DRT / DRL, the entry / SL / TP and the state, plus the HTF trend
 *    (4h / 1D HH-LL structure) and whether it agrees.
 *  - Scanner ("HH/LL scan"): the same on every asset of the chart's market at the chosen timeframe — IN TRADE, SETUP
 *    (waiting for the pullback entry), RECENT — with the HTF agreement. 📈 opens the chart with the layer on.
 * Nothing is traded.
 *
 * Usage (main.ts, right after mountDrt): mountDrtHhLl({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { FootprintBar, PriceGrid } from '../core/types';
import { fetchHistoryBars } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import { fetchSymbols, SymbolInfo } from '../feeds/symbols';
import { DrtBar, DrtStatus, drtStatus } from '../indicators/drt';
import { DEFAULT_HHLL, hhllEntryLine, HhLlRange, HhLlResult, hhllHtfBlocked, hhllHtfMults, HhLlTrade, runDrtHhLl } from '../indicators/drtHhLl';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { perfStats } from '../indicators/perfStats';
import { dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { drawDrtOnHiLo, drtAnchorOn } from './drtAnchor';
import { TIMEFRAMES } from '../core/timeframes';
import { onSettingsChanged } from './settingsBus';
import { DRT_HHLL_SCAN_SHOW, loadShow, saveShow, showSelectHtml, showsRow, validShow } from './scanShowSets';

const KEY = 'trademax.drtHhLl.v1';
const TFS = TIMEFRAMES; // every timeframe, 1s … 1M (core/timeframes)
type HtfSel = 'off' | '4h' | '1d' | 'both';
const HTF_LABEL: Record<HtfSel, string> = { off: 'No HTF filter', '4h': 'HTF 4h agrees', '1d': 'HTF 1D agrees', both: 'HTF 4h + 1D agree' };

export interface DrtHhLlSettings {
  enabled: boolean;
  /** Pullback depth from the range's end: 25 = shallow, 50 = the 50DRT, 75 = deep. */
  level: '25' | '50' | '75';
  /** Close the trade when the opposite structure prints (a new LL against a long, a new HH against a short). */
  exitOnFlip: boolean;
  target: 'end' | 'ext';
  htf: HtfSel;
  tf: number;
  max: number;
  showAll: boolean;
}
export const DRT_HHLL_DEFAULTS: DrtHhLlSettings = { enabled: false, level: '50', exitOnFlip: false, target: 'end', htf: 'both', tf: 3_600_000, max: 80, showAll: false };

const toDrt = (bs: readonly FootprintBar[]): DrtBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));

/** The HTF names (4h / 1D) actually used at a chart timeframe (only those at least 2× the chart's bar). */
function htfNamesFor(tfMs: number, sel: HtfSel): string[] {
  const want: Array<[string, number]> = sel === 'both' ? [['4h', 14_400_000], ['1D', 86_400_000]] : sel === '4h' ? [['4h', 14_400_000]] : sel === '1d' ? [['1D', 86_400_000]] : [];
  return want.filter(([, ms]) => tfMs > 0 && ms >= 2 * tfMs).map(([n]) => n);
}

/** Engine run for the settings at a chart timeframe (pure; used by the chart layer and the scanner). */
export function drtHhLlRun(bars: readonly DrtBar[], s: Pick<DrtHhLlSettings, 'level' | 'target' | 'htf' | 'exitOnFlip'>, tfMs: number): HhLlResult & { htfNames: string[] } {
  const res = runDrtHhLl(bars, { ...DEFAULT_HHLL, level: s.level, target: s.target, exitOnFlip: !!s.exitOnFlip, htf: hhllHtfMults(tfMs, s.htf) });
  return { ...res, htfNames: htfNamesFor(tfMs, s.htf) };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(1) : Math.abs(v) >= 10 ? v.toFixed(2) : Number(v.toPrecision(6)).toString());
const rrOf = (r: HhLlRange) => (Number.isFinite(r.entry) && r.entry !== r.stop ? Math.abs(r.target - r.entry) / Math.abs(r.entry - r.stop) : NaN);
const trendTxt = (v: number) => (v === 1 ? 'up (HH+HL)' : v === -1 ? 'down (LH+LL)' : 'mixed');
/** Entry depth choices, named by the chart lines they sit on. */
const DEPTHS: Array<['25' | '50' | '75', string]> = [
  ['50', 'Entry at the 50DRT (equilibrium)'],
  ['25', 'Shallow entry: 75DRT for buys · 25DRT for sells'],
  ['75', 'Deep entry: 25DRT for buys · 75DRT for sells'],
];
/** How a closed trade ended. */
const endTxt = (t: HhLlTrade | undefined, dir: number) => (t?.exitWhy === 'structure' ? `closed on the new ${dir === 1 ? 'LL' : 'HH'}` : t?.how === 'target' ? 'hit TP' : t?.how === 'stop' ? 'hit SL' : 'closed');
const RANK: Record<DrtStatus['kind'], number> = { trade: 0, setup: 1, recent: 2, none: 3 };
/** HTF agreement text for a range: e.g. "4h up (HH+HL) ✓ · 1D mixed ✗". */
const htfAgree = (r: HhLlRange, names: string[]) =>
  r.htfAt && names.length ? r.htfAt.map((v, i) => `${names[i] ?? 'HTF'} ${trendTxt(v)} ${v === r.dir ? '✓' : '✗'}`).join(' · ') : '';

export function mountDrtHhLl(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: DrtHhLlSettings = (() => {
    try {
      return { ...DRT_HHLL_DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<DrtHhLlSettings>) };
    } catch {
      return { ...DRT_HHLL_DEFAULTS };
    }
  })();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };

  // ── Chart layer ──
  let cache: { key: string; st: DrtStatus; res: ReturnType<typeof drtHhLlRun>; bars: DrtBar[] } | undefined;
  const chartTf = () => app.cfg.timeframeMs || 60_000;
  const chartState = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    const closed = all.slice(0, -1); // the forming bar is left out: nothing repaints
    if (closed.length < 60) return undefined;
    const last = closed[closed.length - 1];
    const tf = chartTf();
    const key = `${S.level}|${S.exitOnFlip}|${S.target}|${S.htf}|${tf}|${closed.length}|${closed[0].start}|${last.start}|${last.close}`;
    if (cache?.key !== key) {
      const bars = toDrt(closed);
      const res = drtHhLlRun(bars, S, tf);
      let st = drtStatus(res, bars.length, res.expiry, 30);
      if (st.kind === 'none' && res.ranges.length) st = { kind: 'none', range: res.ranges[res.ranges.length - 1] };
      cache = { key, st, res, bars };
    }
    return cache;
  };

  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    // 📍 On chart H / L: HH/LL trades with the structure — the continuation DRT fib plan on the chart's H / L labels.
    if (drtAnchorOn() && drawDrtOnHiLo(g, tr, app, { kind: 'drtfib', model: 'continuation' })) return;
    const cs = chartState();
    if (!cs) return;
    const { st, res, bars } = cs;
    const tf = chartTf();
    const top = tr.priceTop ?? 0;
    const yOf = (p: number) => Math.round(tr.pToY(p)) + 0.5;
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, tr.priceBottom - top);
    g.clip();
    // Swing labels: HH / HL in green, LH / LL in red.
    g.font = 'bold 10px system-ui, sans-serif';
    g.textAlign = 'center';
    for (const s of res.swings.slice(-30)) {
      if (!s.label || !bars[s.i]) continue;
      const x = tr.tsToX(bars[s.i].t + tf / 2);
      if (x < 0 || x > tr.plotRight) continue;
      const up = s.label === 'HH' || s.label === 'HL';
      g.fillStyle = up ? '#26a69a' : '#ef5350';
      g.textBaseline = s.kind === 'high' ? 'bottom' : 'top';
      g.fillText(s.label, x, yOf(s.p) + (s.kind === 'high' ? -3 : 3));
    }
    const r = st.range as HhLlRange | undefined;
    if (r && Number.isFinite(r.lo) && Number.isFinite(r.hi)) {
      const dim = st.kind === 'none' || st.kind === 'recent';
      const o = Math.max(0, Math.min(bars.length - 1, r.originI ?? r.sweepI));
      const x0 = Math.max(0, tr.tsToX(bars[o].t));
      const endI = st.trade && st.trade.how !== 'open' ? st.trade.exitI : undefined;
      const x1 = endI !== undefined && bars[endI] ? Math.min(tr.plotRight, tr.tsToX(bars[endI].t + tf)) : tr.plotRight;
      if (x1 > 0 && x0 < tr.plotRight) {
        g.globalAlpha = dim ? 0.45 : 1;
        const yH = yOf(r.hi);
        const yM = yOf((r.hi + r.lo) / 2);
        const yL = yOf(r.lo);
        g.fillStyle = 'rgba(239,83,80,0.06)';
        g.fillRect(x0, yH, x1 - x0, yM - yH);
        g.fillStyle = 'rgba(38,166,154,0.06)';
        g.fillRect(x0, yM, x1 - x0, yL - yM);
        g.font = '10px system-ui, sans-serif';
        g.textBaseline = 'middle';
        g.textAlign = 'right';
        const lvl = (f: number, color: string, name: string, w: number, dash: number[] = []) => {
          const p = r.lo + f * (r.hi - r.lo);
          const y = yOf(p);
          g.strokeStyle = color;
          g.lineWidth = w;
          g.setLineDash(dash);
          g.beginPath();
          g.moveTo(x0, y);
          g.lineTo(x1, y);
          g.stroke();
          g.setLineDash([]);
          g.fillStyle = color;
          g.fillText(`${name} ${fmtP(p)}`, x1 - 4, y - 7);
        };
        lvl(1, '#4f8cff', r.dir === 1 ? 'DRH (HH)' : 'DRH (LH)', 1.5);
        lvl(0.75, '#ff9f43', '75DRT', 1, [5, 4]);
        lvl(0.5, '#ff4d4d', '50DRT', 1, [5, 4]);
        lvl(0.25, '#ff9f43', '25DRT', 1, [5, 4]);
        lvl(0, '#4f8cff', r.dir === 1 ? 'DRL (HL)' : 'DRL (LL)', 1.5);
        if (Number.isFinite(r.entry) && !dirFlipped('drt-hhll')) {
          const xs = bars[r.defI] ? Math.max(x0, tr.tsToX(bars[r.defI].t)) : x0;
          const seg = (p: number, color: string, text: string, w: number, dash: number[] = []) => {
            const y = yOf(p);
            g.strokeStyle = color;
            g.lineWidth = w;
            g.setLineDash(dash);
            g.beginPath();
            g.moveTo(xs, y);
            g.lineTo(x1, y);
            g.stroke();
            g.setLineDash([]);
            g.textAlign = 'left';
            g.fillStyle = color;
            g.fillText(text, xs + 4, y + 8);
          };
          const entry = st.trade?.entry ?? r.entry;
          seg(r.stop, '#ef5350', `SL ${fmtP(r.stop)}`, 1, [2, 3]);
          seg(r.target, '#26a69a', `TP ${fmtP(r.target)}`, 1, [2, 3]);
          seg(entry, r.dir === 1 ? '#26a69a' : '#ef5350', `ENTRY ${r.dir === 1 ? 'BUY' : 'SELL'} ${fmtP(entry)} (${hhllEntryLine(r.dir, S.level)})`, 2);
        }
        // State chip.
        const side = r.dir === 1 ? 'LONG' : 'SHORT';
        const what = st.kind === 'trade' ? `IN TRADE ${side}` : st.kind === 'setup' ? (hhllHtfBlocked(r) ? `SETUP ${side} — HTF not aligned, no entry` : `SETUP ${side} — waiting for the ${hhllEntryLine(r.dir, S.level)} pullback`) : st.kind === 'recent' ? `${side} ${endTxt(st.trade as HhLlTrade | undefined, r.dir)} ${st.barsAgo} bars ago` : 'last range';
        const agree = htfAgree(r, res.htfNames);
        const chip = `DRT HH/LL · new ${r.hhll} · ${what}${agree ? ` · ${agree}` : ''}`;
        g.globalAlpha = 1;
        g.font = '11px system-ui, sans-serif';
        g.textAlign = 'left';
        const w = g.measureText(chip).width + 10;
        const below = yL + 6 + 16 <= tr.priceBottom - 2;
        const cy = below ? yL + 6 : Math.max(top + 24, yH - 22);
        const cx = Math.max(x0 + 2, 8);
        g.fillStyle = 'rgba(14,10,9,0.85)';
        g.fillRect(cx, cy, w, 16);
        g.fillStyle = st.kind === 'none' ? '#a8957d' : r.dir === 1 ? '#26a69a' : '#ef5350';
        g.textBaseline = 'middle';
        g.fillText(chip, cx + 5, cy + 8);
      }
    }
    g.restore();
  };

  // ── Scanner ──
  interface Row {
    info: SymbolInfo;
    level?: DrtHhLlSettings['level'];
    st?: DrtStatus;
    htfNames?: string[];
    htfNow?: number[];
    price?: number;
    err?: string;
  }
  let rows: Row[] = [];
  let kind = '';
  let running: AbortController | undefined;
  let progress = '';
  const bodies = new Set<HTMLElement>();
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'deriv';
  const tfLabel = (ms: number) => TFS.find(([v]) => v === ms)?.[1] ?? `${ms / 60_000}m`;
  // "Show" display filter (rules passed so far; remembered).
  let show = validShow(DRT_HHLL_SCAN_SHOW, loadShow('drt-hhll'));

  const cell = (r: Row): string => {
    if (r.err) return `<span class="dhl-muted">${esc(r.err)}</span>`;
    const s = r.st;
    if (!s) return '<span class="dhl-muted">…</span>';
    const now = r.htfNames?.length ? `<div class="dhl-muted">HTF now: ${r.htfNames.map((n, i) => `${n} ${trendTxt(r.htfNow?.[i] ?? 0)}`).join(' · ')}</div>` : '';
    if (s.kind === 'none' || !s.range) return `<span class="dhl-muted">—</span>${now}`;
    const g = s.range as HhLlRange;
    const side = g.dir === 1 ? 'BUY' : 'SELL';
    const cls = g.dir === 1 ? 'dhl-buy' : 'dhl-sell';
    const rr = rrOf(g);
    const lv = `entry ${fmtP(s.trade?.entry ?? g.entry)} (${hhllEntryLine(g.dir, r.level ?? S.level)}) · SL ${fmtP(g.stop)} · TP ${fmtP(g.target)}${Number.isFinite(rr) ? ` · ${rr.toFixed(1)}R` : ''}`;
    const agree = htfAgree(g, r.htfNames ?? []);
    const how = `new ${g.hhll}${agree ? ` · ${agree}` : ''}`;
    if (s.kind === 'trade') return `<b class="${cls}">${side} in trade</b> · ${s.barsAgo} bars<div>${lv}</div><div class="dhl-muted">${esc(how)}</div>`;
    if (s.kind === 'setup' && hhllHtfBlocked(g)) return `<span class="dhl-muted"><b>${side} setup — HTF not aligned, no entry</b> · ${s.barsAgo} bars ago</span><div class="dhl-muted">${lv}</div><div class="dhl-muted">${esc(how)}</div>`;
    if (s.kind === 'setup') return `<b class="dhl-setup">${side} setup</b> · ${s.barsAgo} bars ago<div>${lv}</div><div class="dhl-muted">${esc(how)}</div>`;
    const tr = s.trade as HhLlTrade | undefined;
    const res = tr?.exitWhy === 'structure' ? `closed on the new ${g.dir === 1 ? 'LL' : 'HH'}` : tr?.how === 'target' ? '<span class="dhl-buy">TP hit</span>' : tr?.how === 'stop' ? '<span class="dhl-sell">SL hit</span>' : 'closed';
    return `${side} · ${s.barsAgo} bars ago · ${res} (${(s.trade?.r ?? 0).toFixed(2)}R)${now}`;
  };

  const render = () => {
    // In trade → aligned setups → HTF-blocked setups → recent; newest first within each.
    const rank = (r: Row) => RANK[r.st?.kind ?? 'none'] + (r.st?.kind === 'setup' && r.st.range && hhllHtfBlocked(r.st.range as HhLlRange) ? 0.5 : 0);
    const sorted = [...rows].sort((a, b) => rank(a) - rank(b) || (a.st?.barsAgo ?? 1e9) - (b.st?.barsAgo ?? 1e9));
    const shown = show !== 'all' ? sorted.filter((r) => r.st && showsRow(DRT_HHLL_SCAN_SHOW, show, r.st)) : S.showAll ? sorted : sorted.filter((r) => r.st && r.st.kind !== 'none');
    const counts = { trade: 0, setup: 0, recent: 0 };
    for (const r of rows) if (r.st && r.st.kind !== 'none') counts[r.st.kind]++;
    for (const body of bodies) {
      body.innerHTML = `<div class="dhl-win">
        <div class="dhl-bar">
          <b>${esc(kind || kindNow())}</b>
          <select data-dhl="tf">${TFS.map(([v, l]) => `<option value="${v}"${v === S.tf ? ' selected' : ''}>${l}</option>`).join('')}</select>
          <select data-dhl="level">${DEPTHS.map(([l, txt]) => `<option value="${l}"${l === S.level ? ' selected' : ''}>${txt}</option>`).join('')}</select>
          <label class="dhl-chk" title="Close the trade at the close of the bar where the opposite structure is confirmed (a new LL against a long, a new HH against a short)"><input type="checkbox" data-dhl="flip"${S.exitOnFlip ? ' checked' : ''}> Exit on opposite LL / HH</label>
          <select data-dhl="target"><option value="end"${S.target === 'end' ? ' selected' : ''}>TP at the HH / LL</option><option value="ext"${S.target === 'ext' ? ' selected' : ''}>TP ½ range beyond</option></select>
          <select data-dhl="htf">${(Object.keys(HTF_LABEL) as HtfSel[]).map((h) => `<option value="${h}"${h === S.htf ? ' selected' : ''}>${HTF_LABEL[h]}</option>`).join('')}</select>
          <select data-dhl="max">${[30, 80, 150, 400].map((n) => `<option value="${n}"${n === S.max ? ' selected' : ''}>${n === 400 ? 'All' : `Top ${n}`}</option>`).join('')}</select>
          ${running ? '<button data-dhl="stop">■ Stop</button>' : '<button data-dhl="scan" class="dhl-go">Scan</button>'}
          ${showSelectHtml('dhl', DRT_HHLL_SCAN_SHOW, show)}
          <label class="dhl-chk"><input type="checkbox" data-dhl="all"${S.showAll ? ' checked' : ''}> All</label>
        </div>
        <div class="dhl-sum">${esc(progress)}${rows.length && !running ? ` · ${counts.trade} in trade · ${counts.setup} setups · ${counts.recent} recent` : ''}</div>
        ${perfPanelSettingsHtml('drt-hhll')}
        <div class="dhl-note">Range from the HL to a new HH (buy the discount) or from the LH to a new LL (sell the premium); HTF trend = HH+HL up / LH+LL down on completed 4h / 1D candles built from the scanned bars. Backtest (84 markets, newest 30 % unseen, after costs): 4h with the HTF filter ≈ +0.04R per trade (not significant), 1h −0.05R, 15m −0.30R, 5m −0.31R; exit on the opposite LL / HH did not improve it. Unproven — paper trade it first.</div>
        <table class="dhl-table"><thead><tr><th>Asset</th><th>Price</th><th>DRT HH/LL ${esc(tfLabel(S.tf))}</th><th></th></tr></thead><tbody>
        ${
          shown.length
            ? shown
                .map((r) => `<tr><td><b>${esc(r.info.symbol)}</b>${r.info.name ? `<div class="dhl-muted">${esc(r.info.name)}</div>` : ''}</td><td>${fmtP(r.price)}</td><td>${cell(r)}</td><td><button data-dhl="view" data-sym="${esc(r.info.symbol)}" title="Open the chart with DRT HH/LL drawn">📈</button></td></tr>`)
                .join('')
            : `<tr><td colspan="4" class="dhl-muted">${rows.length ? (show !== 'all' ? 'No asset matches — pick another “Show” filter.' : 'No DRT HH/LL setups.') : 'Press Scan.'}</td></tr>`
        }
        </tbody></table>
      </div>`;
    }
  };

  const scan = async () => {
    running?.abort();
    const ac = new AbortController();
    running = ac;
    kind = kindNow();
    rows = [];
    progress = 'Loading…';
    render();
    try {
      const list = await fetchSymbols(kind);
      rows = list.symbols.slice(0, S.max).map((info) => ({ info }));
      let done = 0;
      let next = 0;
      const grid = new PriceGrid(1);
      const settings = { ...S };
      const worker = async () => {
        while (!ac.signal.aborted && next < rows.length) {
          const r = rows[next++];
          try {
            const feed = createFeed(kind, r.info.symbol);
            if (!feed) throw new Error('not available');
            const fp = await fetchHistoryBars(feed, settings.tf, grid, 700, ac.signal);
            const closed = fp.slice(0, -1);
            if (closed.length < 120) throw new Error('not enough history');
            const bars = toDrt(closed);
            const res = drtHhLlRun(bars, settings, settings.tf);
            r.st = drtStatus(res, bars.length, res.expiry, 10);
            r.htfNames = res.htfNames;
            r.level = settings.level;
            r.htfNow = res.htfNow;
            r.price = fp[fp.length - 1]?.close;
          } catch (e) {
            if (ac.signal.aborted) return;
            r.err = String((e as Error)?.message ?? e).slice(0, 60);
          }
          done++;
          progress = `${done}/${rows.length}`;
          render();
          await new Promise((res) => setTimeout(res, 120)); // gentle on public rate limits
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      progress = ac.signal.aborted ? `Stopped ${done}/${rows.length}` : `${rows.length} assets · ${DEPTHS.find(([l]) => l === settings.level)?.[1] ?? ''}${settings.exitOnFlip ? ' · exit on opposite LL / HH' : ''} · ${HTF_LABEL[settings.htf]}`;
    } catch (e) {
      progress = `Failed: ${String((e as Error)?.message ?? e).slice(0, 60)}`;
    }
    if (running === ac) running = undefined;
    render();
  };

  const view = (symbol: string) => {
    if (!S.enabled) setEnabled(true);
    const fs = document.getElementById('feed') as HTMLSelectElement | null;
    if (fs && fs.value !== kind) {
      fs.value = kind;
      fs.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const tf = document.getElementById('tf') as HTMLSelectElement | null;
    if (tf) {
      if (!Array.from(tf.options).some((o) => Number(o.value) === S.tf)) {
        const o = document.createElement('option');
        o.value = String(S.tf);
        o.textContent = tfLabel(S.tf);
        tf.appendChild(o);
      }
      tf.value = String(S.tf);
    }
    const s = document.getElementById('symbol') as HTMLInputElement | null;
    if (!s) return;
    s.value = symbol;
    s.dispatchEvent(new Event('change', { bubbles: true }));
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };

  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-dhl]')?.dataset.dhl;
    if (e.type === 'change') {
      const v = (t as HTMLSelectElement).value;
      if (act === 'tf') S.tf = Number(v);
      else if (act === 'max') S.max = Number(v);
      else if (act === 'level') S.level = v === '25' ? '25' : v === '75' ? '75' : '50';
      else if (act === 'target') S.target = v === 'ext' ? 'ext' : 'end';
      else if (act === 'htf') S.htf = (['off', '4h', '1d', 'both'] as const).find((x) => x === v) ?? 'both';
      else if (act === 'all') S.showAll = (t as HTMLInputElement).checked;
      else if (act === 'flip') S.exitOnFlip = (t as HTMLInputElement).checked;
      else if (act === 'show') {
        show = validShow(DRT_HHLL_SCAN_SHOW, v);
        saveShow('drt-hhll', show);
        render();
        return;
      } else return;
      if (act !== 'max' && act !== 'all' && act !== 'tf') rows = [];
      save();
      app.dirty = true;
      render();
      return;
    }
    if (act === 'scan') void scan();
    else if (act === 'stop') {
      running?.abort();
      running = undefined;
      render();
    } else if (act === 'view') view(t.closest<HTMLElement>('[data-sym]')!.dataset.sym!);
  };
  // The Report tab's ⚙ Inputs rewrote the settings: reload them (no save back), drop stale results, redraw.
  onSettingsChanged(KEY, () => {
    try {
      Object.assign(S, DRT_HHLL_DEFAULTS, JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<DrtHhLlSettings>);
    } catch {
      /* keep the current settings */
    }
    cache = undefined;
    rows = [];
    app.dirty = true;
    render();
  });

  if (!document.getElementById('dhl-style')) {
    const st = document.createElement('style');
    st.id = 'dhl-style';
    st.textContent = `
.dhl-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.dhl-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.dhl-go{background:var(--accent2,#d32f2f);color:#fff;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.dhl-chk{display:flex;gap:4px;align-items:center}
.dhl-sum,.dhl-note{color:var(--muted,#a8957d)}
.dhl-note{font-size:11px}
.dhl-table{width:100%;border-collapse:collapse}
.dhl-table th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.dhl-table td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}
.dhl-table td:last-child{width:1%}
.dhl-table button{cursor:pointer;padding:2px 6px}
.dhl-buy{color:#26a69a}.dhl-sell{color:#ef5350}.dhl-setup{color:#54aaee}.dhl-muted{color:var(--muted,#a8957d);font-size:11px}
.dhl-on{outline:1px solid var(--accent,#f2b705)}`;
    document.head.append(st);
  }

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'drt-hhll-scan',
        title: '📐 DRT HH/LL scan',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('click', onWin);
          body.addEventListener('change', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onWin);
            body.removeEventListener('change', onWin);
          };
        },
      },
    }),
  );

  // Follow the chart's market while idle.
  let shownKind = kindNow();
  setInterval(() => {
    const k = kindNow();
    if (!running && k !== shownKind) {
      shownKind = k;
      if (k !== kind) {
        kind = '';
        rows = [];
        progress = '';
      }
      render();
    }
  }, 1000);

  // Ribbon: into the existing "DRT" group (next to DRT on chart / DRT scan); its own group if that is missing.
  let onBtn: HTMLButtonElement | null = null;
  const setEnabled = (on: boolean) => {
    S.enabled = on;
    onBtn?.classList.toggle('dhl-on', on);
    if (onBtn) onBtn.title = `DRT HH/LL on chart: ${on ? 'ON' : 'off'} — HH / HL / LH / LL labels, range from the HL→HH or LH→LL, pullback entry / SL / TP, HTF 4h / 1D trend`;
    save();
    app.dirty = true;
  };
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const btns =
      '<button class="rbig" id="drtHhLlChartBtn"><span>📏</span>DRT HH/LL</button>' +
      '<button class="rbig" id="drtHhLlScanBtn" title="DRT HH/LL setups on every asset of the market (with the HTF trend)"><span>🔭</span>HH/LL scan</button>';
    const drtGroup = Array.from(pane.querySelectorAll<HTMLElement>('.rgroup')).find((g) => g.querySelector('.rcap')?.textContent?.trim() === 'DRT');
    const row = drtGroup?.querySelector<HTMLElement>('.rrow');
    let host: HTMLElement;
    if (row) {
      row.insertAdjacentHTML('beforeend', btns);
      host = row;
    } else {
      const group = document.createElement('div');
      group.className = 'rgroup';
      group.innerHTML = `<div class="rrow">${btns}</div><div class="rcap">DRT HH/LL</div>`;
      pane.append(group);
      host = group;
    }
    onBtn = host.querySelector<HTMLButtonElement>('#drtHhLlChartBtn');
    onBtn?.addEventListener('click', () => setEnabled(!S.enabled));
    host.querySelector('#drtHhLlScanBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'drt-hhll-scan' } })));
  }
  setEnabled(S.enabled);
  // Performance panel over every HH/LL trade on this chart (shared; × hides it, the title folds it).
  registerPerfPanel('drt-hhll', { label: 'DRT HH/LL', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  const prevP = chart.overlay;
  chart.overlay = (g, tr) => {
    prevP?.(g, tr);
    const c = S.enabled && !tr.priceBased ? chartState() : undefined;
    if (!c) return;
    drawPerfPanel(g, tr, 'drt-hhll', 'DRT HH/LL', perfStats(c.res.trades.filter((t) => t.how !== 'open').map((t) => ({ dir: t.dir, r: t.r }))), { dir: { bars: app.fp?.bars, t: c.bars, trades: () => c.res.trades.map((x) => dirTrade(x.dir, x.i, x.entry, x.stop, x.target, x.how === 'open' ? undefined : x.exitI, x.how === 'time')) }, visible: () => S.enabled });
  };
  registerChartLayer('drt-hhll', { label: 'DRT HH/LL', isOn: () => S.enabled, off: () => setEnabled(false) });
}
