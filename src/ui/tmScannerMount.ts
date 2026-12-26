/**
 * TradeMax scanners (Indicators & Strategies → Order-flow suite):
 *
 *  - 🎯 TM Confluence scanner — TM XRay (location) + TM Pulse V2 (context) + TM Print Pro (trigger) on every asset of
 *    the selected feed (src/indicators/tmConfluence.ts, the same rule the study tested). Candle history works for every
 *    venue that publishes volume; with candle history the per-price volume and delta are estimates (shown as such).
 *  - 🫧 TM VP Suite scanner — the TM VP Suite pattern callouts + entry filter (src/indicators/vpScanner.ts) on the
 *    assets of a feed that publishes REAL trade history (crypto exchanges): big aggressive orders need real prints.
 *
 * Each row shows SETUP (a valid trade on the last closed candle), ACTIVE (a setup from the last candles still open:
 * neither stop nor target hit), or WATCH (price at a zone / level, no trigger yet), with entry, stop, target, R:R,
 * the reasons, this asset's own record with the rule, and the out-of-sample test grade. Nothing is traded.
 * Each scanner has Feeds / All markets / Auto refresh / Alerts (src/ui/scanRuntime.ts) and alerts each trade once
 * (SETUP / ACTIVE) as "TM Confluence scan · …", "TM VP Suite scan · …" or "TM Structure scan · …" (Notifications →
 * Strategies → TM scanners). WATCH is not alerted. Signals only.
 *
 * Usage (main.ts): mountTmScanners({ app });
 */
import type { OrderflowApp } from '../app';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { FootprintBar, PriceGrid } from '../core/types';
import { candleToBar } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import type { SymbolInfo } from '../feeds/symbols';
import { tmAlert } from '../indicators/scanAlertsC';
import { alertItemOf, createScanRuntime, planRR, type ScanAlertItem } from './scanRuntime';
import { fetchBarsT, marketKey, selectChartFeed } from './scanFeeds';
import { ConfluenceParams, confluenceContext, confluenceSetup, simulateConfluence } from '../indicators/tmConfluence';
import study from '../indicators/tmConfluenceStudy.json';
import { categoryOf } from '../setups/quantStudy';
import { structureScan, structureTestedNote } from './tmStructureScan';
import { vpScanAsset, vpScannerAvailable, vpTestedNote } from './tmVpScan';
import { TIMEFRAMES } from '../core/timeframes';
import { loadShow, saveShow, showSelectHtml, showsRow, tmScanShows, validShow } from './scanShowSets';

const KEY = 'trademax.tmscan.v1';
const TFS = TIMEFRAMES; // every timeframe, 1s … 1M (core/timeframes)

type Stat = { n: number; win: number | null; avgR: number | null; t: number | null };
type ClassEntry = { version: string; params: ConfluenceParams; test: Stat; grade: string };
type TfEntry = ClassEntry & { test: Stat & { grossR: number | null }; byClass?: Record<string, Stat> };
const STUDY = study as unknown as {
  rule: { version: string; params: ConfluenceParams };
  test: Stat & { grossR: number | null };
  grade: string;
  markets: number;
  classes: Record<string, ClassEntry>;
  timeframes?: Record<string, TfEntry>;
};

export type ScanState = 'setup' | 'active' | 'watch' | 'none';
export interface ScanIdea {
  state: ScanState;
  dir?: 1 | -1;
  entry?: number;
  stop?: number;
  target?: number;
  /** Bars since the setup candle (0 = the last closed candle). */
  age?: number;
  reasons: string[];
  /** Grade of the rule out of sample for this asset's class. */
  grade: string;
  tested: string;
  /** This asset's own record with the rule on the scanned history (in sample, before costs). */
  own?: { n: number; win: number; avgR: number };
  estimated?: boolean;
  price?: number;
  /** Start time of the setup (or watch) candle. */
  t?: number;
  /** TM XRay zone behind the setup / watch (confluence scanner). */
  zone?: { lo: number; hi: number };
  /** Value-area level behind the entry / watch (VP Suite scanner). */
  level?: { name: string; price: number };
  /** TP1–TP3 (TM Structure scanner). */
  tps?: [number, number, number];
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Number(v.toPrecision(6)).toString());
export const pct = (x: number | null | undefined) => (x === null || x === undefined ? '—' : `${Math.round(x * 100)} %`);
export const rr = (x: number | null | undefined) => (x === null || x === undefined ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(2)} R`);
const GRADE_COL: Record<string, string> = { 'A+': '#26a69a', A: '#8bc34a', B: '#f2b705', unproven: '#a8957d' };
const RANK: Record<ScanState, number> = { setup: 0, active: 1, watch: 2, none: 3 };

/**
 * Confluence rule for the scanned timeframe: the version chosen on that timeframe's TRAIN data and graded on its TEST
 * (costs weigh far more on short candles, so each timeframe has its own). Falls back to the class / global version.
 */
export function confluenceRuleFor(cat: string | undefined, tf?: string): { params: ConfluenceParams; grade: string; tested: string } {
  const f = tf ? STUDY.timeframes?.[tf] : undefined;
  if (f) {
    const cl = cat ? f.byClass?.[cat] : undefined;
    const clTxt = cl && cl.n ? ` · ${cat} alone: ${cl.n} trades, win ${pct(cl.win)}, ${rr(cl.avgR)}` : '';
    return { params: f.params, grade: f.grade, tested: `${tf} candles: ${f.test.n} out-of-sample trades, win ${pct(f.test.win)}, ${rr(f.test.avgR)} per trade after costs (t ${f.test.t ?? '—'}; before costs ${rr(f.test.grossR)})${clTxt} — ${f.version}` };
  }
  const c = cat ? STUDY.classes?.[cat] : undefined;
  if (c && (c.grade === 'A+' || c.grade === 'A')) {
    return { params: c.params, grade: c.grade, tested: `${cat}: ${c.test.n} out-of-sample trades, win ${pct(c.test.win)}, ${rr(c.test.avgR)} per trade after costs (t ${c.test.t ?? '—'}) — ${c.version}` };
  }
  const t = STUDY.test;
  const cls = c ? ` · ${cat} on its own: ${c.test.n} trades, ${rr(c.test.avgR)}` : '';
  return { params: STUDY.rule.params, grade: STUDY.grade, tested: `All ${STUDY.markets} markets: ${t.n} out-of-sample trades, win ${pct(t.win)}, ${rr(t.avgR)} per trade after costs (t ${t.t ?? '—'})${cls} — ${STUDY.rule.version}` };
}

function medianAtr(bars: readonly FootprintBar[]): number {
  const tr: number[] = [];
  for (let i = 1; i < bars.length; i++) tr.push(Math.max(bars[i].high - bars[i].low, Math.abs(bars[i].high - bars[i - 1].close), Math.abs(bars[i].low - bars[i - 1].close)));
  tr.sort((a, b) => a - b);
  return tr[tr.length >> 1] ?? 0;
}

/** Rebuilds candle-history bars on a price grid scaled to the asset (≈ 16 rows per typical candle), keeping the buy/sell split. */
export function regrid(bars: readonly FootprintBar[]): { bars: FootprintBar[]; grid: PriceGrid } {
  const grid = new PriceGrid(Math.max(medianAtr(bars) / 16, 1e-9));
  const out = bars.map((b) =>
    candleToBar({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, buy: b.volume > 0 ? (b.volume + b.delta) / 2 : undefined, trades: b.trades }, grid),
  );
  return { bars: out, grid };
}

/** TM Confluence analysis of one asset's closed candles (pure: no I/O). */
export function confluenceScan(bars: readonly FootprintBar[], grid: PriceGrid, cat: string | undefined, tf?: string, lookback = 12): ScanIdea {
  const rule = confluenceRuleFor(cat, tf);
  const n = bars.length;
  const base: ScanIdea = { state: 'none', reasons: [], grade: rule.grade, tested: rule.tested, price: bars[n - 1]?.close, estimated: bars.some((b) => b.approx) };
  if (n < 260) return { ...base, reasons: ['not enough history'] };
  // This asset's own record with the rule (one trade at a time; zones refreshed every 2 candles, as in the study).
  let wins = 0;
  let sumR = 0;
  let trades = 0;
  let busy = -1;
  let ctx = confluenceContext(bars, grid, 219);
  for (let i = 220; i < n - 1; i++) {
    if ((i - 220) % 2 === 0) ctx = confluenceContext(bars, grid, i - 1);
    if (i <= busy) continue;
    const s = confluenceSetup(bars, i, ctx, rule.params);
    if (!s) continue;
    const tr = simulateConfluence(bars, s, rule.params.maxHold);
    if (!tr) continue;
    busy = tr.exitIdx;
    trades++;
    sumR += tr.r;
    if (tr.r > 0) wins++;
  }
  const own = trades ? { n: trades, win: wins / trades, avgR: sumR / trades } : undefined;
  // Newest first: a setup on the last closed candle, else the latest setup still open.
  for (let i = n - 1; i >= Math.max(220, n - lookback); i--) {
    const s = confluenceSetup(bars, i, confluenceContext(bars, grid, i - 1), rule.params);
    if (!s) continue;
    if (simulateConfluence(bars, s, rule.params.maxHold)) continue; // already finished (stop, target or time)
    return { ...base, own, state: i === n - 1 ? 'setup' : 'active', dir: s.dir, entry: s.entry, stop: s.stop, target: s.target, age: n - 1 - i, t: bars[i].start, zone: { lo: s.zone.lo, hi: s.zone.hi }, reasons: s.reasons, estimated: s.estimated };
  }
  // WATCH: price at an active TM XRay zone now, waiting for the trigger candle.
  const now = confluenceContext(bars, grid, n - 1);
  const last = bars[n - 1];
  const z = now.zones.find((q) => last.close >= q.lo - 0.3 * now.atr && last.close <= q.hi + 0.3 * now.atr);
  if (z) {
    const inHvn = now.clusters.some((c) => c.lo < z.hi && z.lo < c.hi);
    return { ...base, own, state: 'watch', t: last.start, zone: { lo: z.lo, hi: z.hi }, reasons: [`at TM XRay zone ${fmtP(z.lo)}–${fmtP(z.hi)} (${z.side})${inHvn ? ', inside a TM Pulse V2 high-volume node' : ''} — wait for the trigger candle`] };
  }
  return { ...base, own };
}

interface Row {
  kind: string;
  info: SymbolInfo;
  fp?: readonly FootprintBar[];
  idea?: ScanIdea;
  err?: string;
}

type Kind = 'conf' | 'vp' | 'sp';
/** Alert prefix of each scanner (Notifications → Strategies → TM scanners). */
const ALERT_NAME: Record<Kind, string> = { conf: 'TM Confluence scan', vp: 'TM VP Suite scan', sp: 'TM Structure scan' };
const SCANNER_NAME: Record<Kind, string> ={ conf: '🎯 TM Confluence', vp: '🫧 TM VP Suite', sp: '🧭 TM Structure Pro' };

const CSS = `
.tm-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0;color:#eadfce}
.tm-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.tm-bar select,.tm-bar button{background:#241914;color:#eadfce;border:1px solid #3a2a20;border-radius:4px;padding:3px 6px;font:inherit}
.tm-go{background:#f2b705!important;color:#1a1000!important;border-color:#f2b705!important;font-weight:700}
.tm-sum{color:#a8957d}
.tm-table{width:100%;border-collapse:collapse}
.tm-table th{text-align:left;color:#a8957d;font-weight:600;border-bottom:1px solid #3a2a20;padding:3px 4px;position:sticky;top:0;background:#15100e}
.tm-table td{border-bottom:1px solid #2a1f19;padding:4px;vertical-align:top}
.tm-muted{color:#a8957d;font-size:11px}
.tm-note{margin:4px 0 0;line-height:1.4}
.tm-grade{display:inline-block;padding:0 5px;border-radius:3px;font-weight:700;font-size:11px;border:1px solid currentColor}
.tm-chk{display:inline-flex;gap:4px;align-items:center;color:#a8957d}
.tm-plan-chip{position:absolute;left:50%;top:6px;transform:translateX(-50%);z-index:6;background:#15100e;border:1px solid #f2b705;border-radius:6px;padding:3px 8px;font-size:12px;color:#eadfce;display:flex;gap:6px;align-items:center;white-space:nowrap}
.tm-plan-chip button{background:none;border:none;color:#a8957d;cursor:pointer;font-size:14px;padding:0 2px}
.tm-plan-chip[hidden]{display:none}
`;

/** Plan opened from a scanner row: drawn on the chart while that market is shown. */
interface ChartPlan {
  which: Kind;
  kind: string;
  symbol: string;
  tfMs: number;
  idea: ScanIdea;
}

/** Indicators each scanner reads (their ribbon toggle labels). */
const SCANNER_INDICATORS: Record<Kind, string[]> = { conf: ['TM XRay', 'TM Pulse V2', 'TM Print Pro'], vp: ['TM VP Suite'], sp: [] };

/** Switches TM Structure Pro on (its ribbon button under Flow & structure) when it is off. */
function enableStructurePro(): void {
  const b = Array.from(document.querySelectorAll<HTMLButtonElement>('button.rbig')).find((x) => /TM Structure Pro/.test(x.textContent ?? ''));
  if (b && !b.classList.contains('active')) b.click();
}

/** Switches the given Order-flow suite indicators on (leaves ones already on alone). */
export function enableIndicators(names: readonly string[]): void {
  for (const item of Array.from(document.querySelectorAll<HTMLElement>('.ofsItem'))) {
    const tog = item.querySelector<HTMLButtonElement>('.ofsTog');
    if (tog && names.includes(tog.textContent?.trim() ?? '') && !item.classList.contains('on')) tog.click();
  }
}

const normSym = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

export function mountTmScanners(ctx: { app: OrderflowApp; chart?: ChartView }): { openConfluence(): void; openVp(): void; openStructure(): void } {
  const { app, chart } = ctx;
  let plan: ChartPlan | undefined;
  const planShown = () => !!plan && !!app.feed && normSym(app.feed.symbol) === normSym(plan.symbol);

  // ── The plan on the chart: zone / level, entry, stop, target, risk and reward boxes, the setup candle, a legend. ──
  const chip = document.createElement('div');
  chip.className = 'tm-plan-chip';
  chip.hidden = true;
  const clearPlan = () => {
    plan = undefined;
    chip.hidden = true;
    app.dirty = true;
  };
  chip.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('[data-tmplan="x"]')) clearPlan();
  });
  // The scanner's plan (memory only, set from a scan row): "Clear chart" removes it like the chip's ×.
  if (chart) registerChartLayer('tm-scan-plan', { label: 'TM scanner plan', isOn: () => planShown(), off: clearPlan });
  document.getElementById('chart')?.parentElement?.append(chip);
  const syncChip = () => {
    const on = planShown();
    if (chip.hidden === on) chip.hidden = !on;
    if (!on || !plan) return;
    const i = plan.idea;
    const side = i.dir ? (i.dir > 0 ? 'LONG' : 'SHORT') : '';
    const rrTxt = i.entry !== undefined && i.stop !== undefined && i.target !== undefined ? ` · R:R ${(Math.abs(i.target - i.entry) / Math.abs(i.entry - i.stop)).toFixed(1)}` : '';
    const html = `<b>${SCANNER_NAME[plan.which]}</b> ${i.state.toUpperCase()} ${side}${rrTxt} <span class="tm-grade" style="color:${GRADE_COL[i.grade] ?? '#a8957d'}">${i.grade === 'unproven' ? 'UNPROVEN' : esc(i.grade)}</span> <button data-tmplan="x" title="Remove the plan from the chart">×</button>`;
    if (chip.innerHTML !== html) chip.innerHTML = html;
  };
  if (chart) {
    const prev = chart.overlay;
    chart.overlay = (g, tr) => {
      prev?.(g, tr);
      syncChip();
      if (!plan || !planShown()) return;
      const i = plan.idea;
      const top = tr.priceTop ?? 0;
      const bottom = tr.priceBottom;
      const right = tr.plotRight;
      const y = (p: number) => Math.round(tr.pToY(p)) + 0.5;
      const x0 = i.t !== undefined ? Math.max(0, Math.min(right - 40, tr.tsToX(i.t))) : right * 0.6;
      const dp = Math.min(8, Math.max(2, Math.ceil(-Math.log10(app.grid?.rowSize ?? 0.01) - 1e-9)));
      g.save();
      g.beginPath();
      g.rect(0, top, right, bottom - top);
      g.clip();
      // Zone / level behind the idea.
      if (i.zone) {
        const ya = y(i.zone.hi);
        const yb = y(i.zone.lo);
        const h = Math.max(2, Math.abs(yb - ya));
        g.fillStyle = 'rgba(242,183,5,0.10)';
        g.fillRect(x0, Math.min(ya, yb), right - x0, h);
        g.strokeStyle = 'rgba(242,183,5,0.6)';
        g.setLineDash([3, 3]);
        g.strokeRect(x0 + 0.5, Math.min(ya, yb), right - x0 - 1, h);
        g.setLineDash([]);
        tr.labels?.price({ price: (i.zone.lo + i.zone.hi) / 2, text: 'TM XRay zone', color: '#f2b705', priority: 70 });
      }
      if (i.level) {
        const yl = y(i.level.price);
        g.strokeStyle = '#b388ff';
        g.setLineDash([5, 4]);
        g.beginPath();
        g.moveTo(x0, yl);
        g.lineTo(right, yl);
        g.stroke();
        g.setLineDash([]);
        tr.labels?.price({ price: i.level.price, text: i.level.name, color: '#b388ff', priority: 70 });
      }
      if (plan.which !== 'sp' && i.entry !== undefined && i.stop !== undefined && i.target !== undefined) {
        const ye = y(i.entry);
        const ys = y(i.stop);
        const yt = y(i.target);
        // Risk (red) and reward (green) boxes from the setup candle to the right edge.
        g.fillStyle = 'rgba(239,83,80,0.16)';
        g.fillRect(x0, Math.min(ye, ys), right - x0, Math.abs(ys - ye));
        g.fillStyle = 'rgba(38,166,154,0.16)';
        g.fillRect(x0, Math.min(ye, yt), right - x0, Math.abs(yt - ye));
        const line = (yy: number, col: string, w: number, dash: number[]) => {
          g.strokeStyle = col;
          g.lineWidth = w;
          g.setLineDash(dash);
          g.beginPath();
          g.moveTo(x0, yy);
          g.lineTo(right, yy);
          g.stroke();
          g.setLineDash([]);
        };
        line(ye, '#f2b705', 2, []);
        line(ys, '#ef5350', 1.5, [6, 4]);
        line(yt, '#26a69a', 1.5, [6, 4]);
        g.lineWidth = 1;
        tr.labels?.price({ price: i.entry, text: `Entry ${i.entry.toFixed(dp)}`, color: '#f2b705', priority: 98 });
        tr.labels?.price({ price: i.stop, text: `Stop ${i.stop.toFixed(dp)}`, color: '#ef5350', priority: 97 });
        tr.labels?.price({ price: i.target, text: `Target ${i.target.toFixed(dp)}`, color: '#26a69a', priority: 97 });
        // The setup candle: an arrow under (long) / over (short) it.
        if (i.t !== undefined && i.dir) {
          const cx = tr.tsToX(i.t) + (tr.barW ?? 0) / 2;
          if (cx >= 0 && cx <= right) {
            const ay = i.dir > 0 ? Math.max(ye, ys) + 14 : Math.min(ye, ys) - 14;
            g.fillStyle = i.dir > 0 ? '#26a69a' : '#ef5350';
            g.beginPath();
            g.moveTo(cx, ay + (i.dir > 0 ? -8 : 8));
            g.lineTo(cx - 6, ay + (i.dir > 0 ? 2 : -2));
            g.lineTo(cx + 6, ay + (i.dir > 0 ? 2 : -2));
            g.closePath();
            g.fill();
          }
        }
        g.font = '600 11px system-ui, sans-serif';
        g.fillStyle = '#eadfce';
        g.textBaseline = 'bottom';
        const head = `${SCANNER_NAME[plan.which].replace(/^\S+ /, '')} ${i.dir && i.dir > 0 ? 'LONG' : 'SHORT'} — ${i.grade === 'unproven' ? 'UNPROVEN' : i.grade}, paper first`;
        g.fillText(head, Math.max(4, Math.min(x0 + 6, right - g.measureText(head).width - 6)), Math.max(top + 14, Math.min(ye, ys, yt) - 4));
      }
      g.restore();
    };
  }
  if (!document.getElementById('tm-scan-css')) {
    const st = document.createElement('style');
    st.id = 'tm-scan-css';
    st.textContent = CSS;
    document.head.append(st);
  }
  const feedSel = () => document.getElementById('feed') as HTMLSelectElement | null;
  const symEl = () => document.getElementById('symbol') as HTMLInputElement | null;
  const tfSel = () => document.getElementById('tf') as HTMLSelectElement | null;
  const kindNow = () => app.feed?.feedKind ?? feedSel()?.value ?? 'deriv';

  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem(KEY) ?? '{}') as { tf?: number; max?: number; bars?: number };
    } catch {
      return {};
    }
  })();

  const make = (which: Kind) => {
    let tfMs = TFS.some(([v]) => v === saved.tf) ? saved.tf! : 900_000;
    let nBars = saved.bars ?? 1000;
    let showAll = false;
    // "Show" display filter (how far down the rules; remembered per scanner).
    const shows = tmScanShows(which);
    const showKey = `tm-${which}`;
    let show = validShow(shows, loadShow(showKey));
    let rows: Row[] = [];
    let kind = '';
    let running: AbortController | undefined;
    let progress = '';
    const bodies = new Set<HTMLElement>();
    const key = which === 'conf' ? 'tm-confluence-scan' : which === 'sp' ? 'tm-structure-scan' : 'tm-vp-scan';
    const title = which === 'conf' ? '🎯 TM Confluence scanner — TM XRay + TM Pulse V2 + TM Print Pro' : which === 'sp' ? '🧭 TM Structure scanner — TM Structure Pro signals on every asset' : '🫧 TM VP Suite scanner — pattern callouts on real trades';
    const alertName = ALERT_NAME[which];
    const rt = createScanRuntime({
      app,
      key,
      title,
      storeKey: `trademax.tmscan.${which}.run.v1`,
      alertName,
      legacyMax: saved.max ?? 40,
      chartKind: kindNow,
      scan: (auto) => void scan(auto),
      stop: () => {
        running?.abort();
        running = undefined;
      },
      running: () => !!running,
      progress: () => progress,
      changed: () => render(),
    });
    const save = () => {
      try {
        localStorage.setItem(KEY, JSON.stringify({ tf: tfMs, max: rt.S.max, bars: nBars }));
      } catch {
        /* storage unavailable */
      }
    };

    const stateCell = (r: Row) => {
      if (r.err) return `<span class="tm-muted">${esc(r.err)}</span>`;
      const i = r.idea;
      if (!i) return '<span class="tm-muted">…</span>';
      const col = i.state === 'setup' ? '#26a69a' : i.state === 'active' ? '#f2b705' : i.state === 'watch' ? '#ffb74d' : '#a8957d';
      const side = i.dir ? (i.dir > 0 ? ' LONG' : ' SHORT') : '';
      const label = i.state === 'none' ? 'NOTHING' : i.state.toUpperCase();
      return `<b style="color:${col}">${label}${side}</b>${i.age ? `<div class="tm-muted">${i.age} candle${i.age === 1 ? '' : 's'} ago</div>` : ''}`;
    };
    const detailCell = (r: Row) => {
      const i = r.idea;
      if (!i) return '';
      const lv =
        i.tps && i.entry !== undefined && i.stop !== undefined
          ? `<div>entry <b>${fmtP(i.entry)}</b> · SL ${fmtP(i.stop)} · TP1 ${fmtP(i.tps[0])} · TP2 ${fmtP(i.tps[1])} · TP3 ${fmtP(i.tps[2])}</div>`
          : i.entry !== undefined && i.stop !== undefined && i.target !== undefined
          ? `<div>entry <b>${fmtP(i.entry)}</b> · stop ${fmtP(i.stop)} · target ${fmtP(i.target)}${planRR(i.dir, i.entry, i.stop, i.target) !== undefined ? ` · R:R ${planRR(i.dir, i.entry, i.stop, i.target)!.toFixed(1)}` : ''}</div>`
          : '';
      const why = i.reasons.length ? `<div class="tm-muted">${i.reasons.map(esc).join(' · ')}</div>` : '';
      const own = i.own ? `<div class="tm-muted">This asset with the rule (scanned history, in sample, before costs): ${i.own.n} trades · win ${pct(i.own.win)} · ${rr(i.own.avgR)}</div>` : '';
      const est = i.estimated && which === 'conf' ? '<div class="tm-muted">Candle-history volume: per-price volume and delta are estimates.</div>' : '';
      return `${lv}${why}${own}${est}`;
    };
    const gradeCell = (r: Row) => {
      const i = r.idea;
      if (!i) return '';
      const col = GRADE_COL[i.grade] ?? '#a8957d';
      return `<span class="tm-grade" style="color:${col}" title="${esc(i.tested)}">${esc(i.grade === 'unproven' ? 'UNPROVEN' : i.grade)}</span>`;
    };

    const render = () => {
      const sorted = [...rows].sort((x, y) => RANK[x.idea?.state ?? 'none'] - RANK[y.idea?.state ?? 'none'] || (y.idea?.own?.avgR ?? -9) - (x.idea?.own?.avgR ?? -9));
      const shown = show !== 'all' ? sorted.filter((r) => r.idea && showsRow(shows, show, r.idea)) : showAll ? sorted : sorted.filter((r) => r.idea && r.idea.state !== 'none');
      const c = { setup: 0, active: 0, watch: 0 };
      for (const r of rows) if (r.idea && r.idea.state !== 'none') c[r.idea.state]++;
      const multi = new Set(rows.map((r) => r.kind)).size > 1;
      const unavailable = which === 'vp' ? rt.kinds().filter((k) => vpScannerAvailable(k)) : [];
      const avail =
        which === 'vp' && unavailable.length
          ? unavailable.length === rt.kinds().length
            ? vpScannerAvailable(unavailable[0])
            : `No real trade history on ${unavailable.map(rt.feedName).join(', ')}: those markets are skipped (TM VP Suite needs real trades).`
          : undefined;
      const tfL = TFS.find(([v]) => v === tfMs)?.[1];
      const tested = which === 'conf' ? confluenceRuleFor(undefined, tfL).tested : which === 'sp' ? structureTestedNote(tfL) : vpTestedNote();
      for (const body of bodies) {
        body.innerHTML = `<div class="tm-win">
          <div class="tm-bar">
            ${rt.barHtml()}
            <select data-tm="tf">${TFS.map(([v, l]) => `<option value="${v}"${v === tfMs ? ' selected' : ''}>${l}</option>`).join('')}</select>
            ${which !== 'vp' ? `<select data-tm="bars" title="Candles of history per asset">${[600, 1000, 2000].map((n) => `<option value="${n}"${n === nBars ? ' selected' : ''}>${n} candles</option>`).join('')}</select>` : ''}
            ${running ? '<button data-tm="stop">■ Stop</button>' : '<button data-tm="scan" class="tm-go">Scan</button>'}
            ${showSelectHtml('tm', shows, show)}
            <label class="tm-chk"><input type="checkbox" data-tm="all"${showAll ? ' checked' : ''}> Show assets with nothing</label>
          </div>
          ${avail ? `<div class="tm-muted" style="color:#ffb74d">${esc(avail)}</div>` : ''}
          <div class="tm-sum">${esc(progress)}${rows.length && !running ? ` · ${c.setup} SETUP · ${c.active} ACTIVE · ${c.watch} WATCH${rt.autoNote()}` : ''}</div>
          <table class="tm-table"><thead><tr><th>Asset</th><th>Price</th><th>Now</th><th>Trade</th><th>Grade</th><th></th></tr></thead><tbody>
          ${
            shown.length
              ? shown
                  .map(
                    (r) =>
                      `<tr><td><b>${esc(r.info.symbol)}</b>${r.info.name ? `<div class="tm-muted">${esc(r.info.name)}</div>` : ''}${multi ? `<div class="tm-muted">${esc(rt.feedName(r.kind))}</div>` : ''}</td><td>${fmtP(r.idea?.price)}</td><td>${stateCell(r)}</td><td>${detailCell(r)}</td><td>${gradeCell(r)}</td><td><button data-tm="view" data-kind="${esc(r.kind)}" data-sym="${esc(r.info.symbol)}" title="Open chart">📈</button></td></tr>`,
                  )
                  .join('')
              : `<tr><td colspan="6" class="tm-muted">${rows.length ? (running ? 'Scanning…' : show !== 'all' ? 'No asset matches — pick another “Show” filter.' : 'No SETUP, ACTIVE or WATCH right now — tick “Show assets with nothing” to see every asset.') : 'Press Scan.'}</td></tr>`
          }
          </tbody></table>
          <p class="tm-muted tm-note"><b>Tested out of sample:</b> ${esc(tested)}. The grade is that test: <b>A+</b> = positive after costs with t ≥ 2 on ≥ 30 unseen trades and both halves positive; <b>A</b> = positive, t ≥ 1; <b>B</b> = positive but weak; <b>UNPROVEN</b> = not positive after costs. A high win rate alone is not an edge — check R:R and the grade. Paper trade first; not financial advice.</p>
        </div>`;
      }
    };

    const scanOne = async (r: Row, tf: number, ac: AbortController) => {
      if (which === 'vp' && vpScannerAvailable(r.kind)) throw new Error('no real trade history on this feed — TM VP Suite needs real trades');
      const feed = createFeed(r.kind, r.info.symbol);
      if (!feed) throw new Error('not available');
      const cat = categoryOf(r.kind, r.info.symbol);
      if (which === 'vp') {
        r.idea = await vpScanAsset(feed, tf, ac.signal, cat);
        return;
      }
      const now = Date.now();
      const raw = (await fetchBarsT(feed, tf, new PriceGrid(1), nBars, ac.signal)).filter((b) => b.start + tf <= now);
      if (which === 'sp') {
        if (raw.length < 200) throw new Error('not enough history');
        r.idea = structureScan(
          raw.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close })),
          TFS.find(([v]) => v === tf)?.[1],
        );
        r.fp = raw;
        return;
      }
      if (raw.length < 260) throw new Error('not enough history');
      if (raw.filter((b) => b.volume > 0).length < 0.9 * raw.length) throw new Error('no volume on this feed (TM XRay / TM Pulse V2 need volume)');
      const { bars, grid } = regrid(raw);
      r.idea = confluenceScan(bars, grid, cat, TFS.find(([v]) => v === tf)?.[1]);
      r.fp = raw;
    };

    const scan = async (auto = false) => {
      running?.abort();
      const ac = new AbortController();
      running = ac;
      rt.started();
      kind = rt.kinds().join(', ');
      const prev = new Map(rows.map((r) => [marketKey(r.kind, r.info.symbol), r]));
      if (!auto) rows = [];
      progress = auto ? 'Refreshing…' : 'Loading symbols…';
      render();
      try {
        const kinds = rt.kinds();
        if (which === 'vp' && kinds.every((k) => vpScannerAvailable(k))) throw new Error(vpScannerAvailable(kinds[0]) ?? 'no real trade history');
        const uni = await rt.universe();
        if (ac.signal.aborted) {
          if (running === ac) running = undefined;
          if (!running && /^(Loading|Refreshing)/.test(progress)) progress = 'Stopped.';
          render();
          return;
        }
        rows = uni.markets.map(({ kind: k, info }) => (auto ? (prev.get(marketKey(k, info.symbol)) ?? { kind: k, info }) : { kind: k, info }));
        const tf = tfMs;
        let done = 0;
        let next = 0;
        const worker = async () => {
          while (!ac.signal.aborted && next < rows.length) {
            const idx = next++;
            const r: Row = { kind: rows[idx].kind, info: rows[idx].info };
            try {
              await scanOne(r, tf, ac);
            } catch (e) {
              if (ac.signal.aborted) return;
              r.err = String((e as Error)?.message ?? e).slice(0, 80);
            }
            if (ac.signal.aborted) return;
            rows[idx] = r;
            rt.tick();
            done++;
            progress = `${done}/${rows.length}`;
            render();
            await new Promise((res) => setTimeout(res, which === 'vp' ? 400 : 150)); // gentle on public rate limits
          }
        };
        await Promise.all(which === 'vp' ? [worker(), worker()] : [worker(), worker(), worker()]);
        const tfName = TFS.find(([v]) => v === tf)?.[1] ?? `${tf / 60_000}m`;
        if (!ac.signal.aborted) {
          const items: ScanAlertItem[] = rows
            .filter((r) => r.idea)
            .map((r) => alertItemOf(alertName, marketKey(r.kind, r.info.symbol), r.info.symbol, tf, tfName, tmAlert(r.idea), r.fp, r.idea ? `grade ${r.idea.grade === 'unproven' ? 'UNPROVEN' : r.idea.grade}` : undefined));
          rt.finished(items);
        }
        // Stopped by a newer pass or a settings change: the text and the rows are theirs now.
        if (ac.signal.aborted && running !== ac && (running || !rows.length)) return;
        const bad = uni.failed.length ? ` · no symbol list: ${uni.failed.map((f) => rt.feedName(f.kind)).join(', ')}` : '';
        const nf = rt.kinds().length;
        progress = ac.signal.aborted ? `Stopped ${done}/${rows.length}` : `${rows.length} assets${nf > 1 ? ` on ${nf} feeds` : ''} · ${tfName}${bad}`;
      } catch (e) {
        progress = `${String((e as Error)?.message ?? e).slice(0, 160)}`;
      }
      if (running === ac) running = undefined;
      render();
    };

    const view = (k: string, symbol: string) => {
      // The scanner's indicators on, and its plan drawn while this market is on the chart.
      enableIndicators(SCANNER_INDICATORS[which]);
      if (which === 'sp') enableStructurePro();
      const row = rows.find((r) => r.kind === k && r.info.symbol === symbol);
      plan = row?.idea && row.idea.state !== 'none' ? { which, kind: k, symbol, tfMs, idea: row.idea } : undefined;
      app.dirty = true;
      selectChartFeed(k);
      const tf = tfSel();
      if (tf) {
        if (!Array.from(tf.options).some((o) => Number(o.value) === tfMs)) {
          const o = document.createElement('option');
          o.value = String(tfMs);
          o.textContent = TFS.find(([v]) => v === tfMs)?.[1] ?? String(tfMs);
          tf.appendChild(o);
        }
        tf.value = String(tfMs);
      }
      const s = symEl();
      if (!s) return;
      s.value = symbol;
      s.dispatchEvent(new Event('change', { bubbles: true }));
      if (app.feed) document.getElementById('stop')?.click();
      document.getElementById('start')?.click();
    };

    const onWin = (e: Event) => {
      const t = e.target as HTMLElement;
      if (rt.handle(e)) {
        save();
        render();
        return;
      }
      const act = t.closest<HTMLElement>('[data-tm]')?.dataset.tm;
      if (!act) return;
      if (e.type === 'change') {
        if (act === 'tf') tfMs = Number((t as HTMLSelectElement).value);
        else if (act === 'bars') nBars = Number((t as HTMLSelectElement).value);
        else if (act === 'all') showAll = (t as HTMLInputElement).checked;
        else if (act === 'show') {
          show = validShow(shows, (t as HTMLSelectElement).value);
          saveShow(showKey, show);
          render();
          return;
        } else return;
        save();
        render();
        return;
      }
      if (act === 'scan') void scan(false);
      else if (act === 'stop') {
        running?.abort();
        running = undefined;
        render();
      } else if (act === 'view') {
        const b = t.closest<HTMLElement>('[data-sym]')!;
        view(b.dataset.kind || kindNow(), b.dataset.sym!);
      }
    };

    // Follow the chart's feed while idle, when no feed is ticked.
    let shownKind = kindNow();
    setInterval(() => {
      const k = kindNow();
      if (!running && k !== shownKind && !rt.S.feeds?.length) {
        shownKind = k;
        if (k !== kind) {
          kind = '';
          rows = [];
          progress = '';
        }
        render();
      }
    }, 1000);

    document.dispatchEvent(
      new CustomEvent('trademax:mini-register', {
        detail: {
          key,
          title,
          build: (body: HTMLElement) => {
            bodies.add(body);
            body.addEventListener('click', onWin);
            body.addEventListener('change', onWin);
            render();
            return () => {
              bodies.delete(body);
              body.removeEventListener('click', onWin);
              body.removeEventListener('change', onWin);
            };
          },
        },
      }),
    );
    return () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key } }));
  };

  const openConfluence = make('conf');
  const openVp = make('vp');
  const openStructure = make('sp');

  // TM Structure scanner: next to TM Structure Pro under Flow & structure.
  {
    const pane0 = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
    const fsg = Array.from(pane0?.querySelectorAll<HTMLElement>('.rgroup') ?? []).find((g) => g.querySelector('.rcap')?.textContent?.trim() === 'Flow & structure');
    const row = fsg?.querySelector<HTMLElement>('.rrow') ?? fsg;
    if (row) {
      const b = document.createElement('button');
      b.className = 'rbig';
      b.title = 'TM Structure Pro BUY / SELL setups, open signals and near-trigger markets on every asset of the selected feed';
      b.innerHTML = '<span>🔎</span>TM Structure scanner';
      b.addEventListener('click', openStructure);
      const sp = row.querySelector('.mps-item');
      if (sp) sp.after(b);
      else row.prepend(b);
    }
  }

  // Buttons in Indicators & Strategies → Order-flow suite (Institutional as a fallback).
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const groups = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup') ?? []);
  const group = groups.find((g) => /order-flow suite/i.test(g.querySelector('.rcap')?.textContent ?? '')) ?? groups.find((g) => g.querySelector('.rcap')?.textContent?.trim() === 'Institutional');
  const col = group?.querySelector<HTMLElement>('.rcol2') ?? group;
  if (col) {
    for (const [label, tip, fn] of [
      ['🎯 TM Confluence scanner', 'TM XRay + TM Pulse V2 + TM Print Pro setups on every asset of the selected feed', openConfluence],
      ['🫧 TM VP Suite scanner', 'TM VP Suite pattern-callout entries on every asset with real trade history', openVp],
    ] as const) {
      const btn = document.createElement('button');
      btn.textContent = label;
      btn.title = tip;
      btn.addEventListener('click', fn);
      col.append(btn);
    }
  }
  return { openConfluence, openVp, openStructure };
}
