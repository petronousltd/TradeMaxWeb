/**
 * Confirmation Entry on the chart (Pack 12) — Indicators & Strategies → CONF ENTRY: "Conf. entry on chart", settings,
 * scan. Draws src/indicators/confEntry.ts on the chart's closed candles:
 *  - the auto Fib of the current leg (0 / 0.5 / 1, optional 0.618 / 0.705 / 0.79) with price tags, the 0.5 in green,
 *    the premium (bearish) or discount (bullish) zone shaded;
 *  - BOS lines and swing labels (HH / HL / LH / LL, optional);
 *  - valid order blocks (grey box, "OB ✓FVG ✓BOS ✓ENG", dashed 50 %), failed candidates with ✗ the failed rule (optional);
 *  - a TradingView-style position box for each trade: red stop area, green target area, "Stop: 0.00090 (0.067%)",
 *    "Target …", "Risk/reward ratio 3.88", the risk amount, and the result;
 *  - a dashboard: trend, Fib, where price is in it, the newest OB and its state, the last 20 trades.
 * Alerts (text or JSON) when a candle closes: structure flips, valid OB, OB touched (= entry), TP2 / SL, invalid.
 * Nothing is traded.
 *
 * Usage (main.ts): mountConfEntry({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { CE_DEFAULTS, CeBar, ceFibLevel, ceLegPos, CeParams, CeResult, runConfEntry } from '../indicators/confEntry';
import type { ChartTransform, ChartView } from './chart';
import { LP } from './labelBoard';

const KEY = 'trademax.confEntry.v1';

export interface ConfEntrySettings extends CeParams {
  enabled: boolean;
  showFib: boolean;
  showExtraFib: boolean;
  shadeZone: boolean;
  showStructure: boolean;
  showSwings: boolean;
  showFailed: boolean;
  showTrades: boolean;
  showDashboard: boolean;
  /** How many of the newest valid OBs / trades to draw. */
  maxObs: number;
  riskAmount: number;
  alerts: boolean;
  alertJson: boolean;
}

export const CE_UI_DEFAULTS: ConfEntrySettings = {
  ...CE_DEFAULTS,
  enabled: false,
  showFib: true,
  showExtraFib: false,
  shadeZone: true,
  showStructure: true,
  showSwings: false,
  showFailed: false,
  showTrades: true,
  showDashboard: true,
  maxObs: 6,
  riskAmount: 750,
  alerts: true,
  alertJson: false,
};

/** Saved settings (also read by the scan). */
export function loadConfEntrySettings(): ConfEntrySettings {
  try {
    return { ...CE_UI_DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<ConfEntrySettings>) };
  } catch {
    return { ...CE_UI_DEFAULTS };
  }
}
export const ceParamsOf = (s: ConfEntrySettings): CeParams => ({ ...s });

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Number(v.toPrecision(6)).toString());
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const v = parseInt(m[1], 16);
  return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${a})`;
};
const tfName = (ms: number) => (ms >= 86_400_000 ? `${ms / 86_400_000}D` : ms >= 3_600_000 ? `${ms / 3_600_000}H` : `${ms / 60_000}m`);
const OB_GREY = '#b0b0b0';

type Field =
  | { k: keyof ConfEntrySettings; label: string; t: 'bool' }
  | { k: keyof ConfEntrySettings; label: string; t: 'num'; min?: number; max?: number; step?: number }
  | { k: keyof ConfEntrySettings; label: string; t: 'sel'; opts: Array<[string | number, string]> };

const FORM: Array<[string, Field[]]> = [
  ['Structure', [
    { k: 'pivot', label: 'Swing length (bars each side; 5 on 15m, 3 on 1H in the videos)', t: 'num', min: 2, max: 20, step: 1 },
    { k: 'bosByClose', label: 'BOS by a close (off = a wick)', t: 'bool' },
    { k: 'showStructure', label: 'Show BOS lines', t: 'bool' },
    { k: 'showSwings', label: 'Show HH / HL / LH / LL', t: 'bool' },
  ]],
  ['Fibonacci', [
    { k: 'showFib', label: 'Auto Fib of the current leg (0 / 0.5 / 1)', t: 'bool' },
    { k: 'showExtraFib', label: 'Also 0.618 / 0.705 / 0.79', t: 'bool' },
    { k: 'shadeZone', label: 'Shade premium (sell) / discount (buy)', t: 'bool' },
  ]],
  ['Order block', [
    { k: 'obBody', label: 'OB from the candle body (off = wick to wick)', t: 'bool' },
    { k: 'fvgLook', label: 'FVG within the first … candles', t: 'num', min: 1, max: 10, step: 1 },
    { k: 'minFvgAtr', label: 'Minimum FVG (× ATR)', t: 'num', min: 0, step: 0.05 },
    { k: 'bosWindow', label: 'BOS within … candles', t: 'num', min: 2, max: 100, step: 1 },
    { k: 'engulf', label: 'Engulf', t: 'sel', opts: [['strict', 'Strict: closes beyond the OB low / high'], ['loose', 'Loose: closes beyond the OB open']] },
    { k: 'inZone', label: 'In premium / discount', t: 'sel', opts: [['edge', 'The whole OB'], ['mid', 'The OB 50 %']] },
    { k: 'showFailed', label: 'Show failed candidates (✗ the rule)', t: 'bool' },
    { k: 'maxObs', label: 'OBs / trades on the chart', t: 'num', min: 1, max: 50, step: 1 },
  ]],
  ['Entry & targets', [
    { k: 'entry', label: 'Entry', t: 'sel', opts: [['edge', 'Limit at the OB edge (first touch)'], ['mid', 'OB 50 % (mean threshold)']] },
    { k: 'bufAtr', label: 'Stop buffer beyond the OB (× ATR)', t: 'num', min: 0, step: 0.05 },
    { k: 'tpMode', label: 'Target', t: 'sel', opts: [['fib0', 'Fib 0 (the leg low / high)'], ['r', 'A fixed R']] },
    { k: 'fixedR', label: 'Fixed R', t: 'num', min: 0.5, step: 0.5 },
    { k: 'minRR', label: 'Skip trades with RR below', t: 'num', min: 0, step: 0.5 },
    { k: 'expiry', label: 'A valid OB waits … candles for its touch', t: 'num', min: 5, max: 1000, step: 5 },
    { k: 'maxHold', label: 'Time exit after … candles', t: 'num', min: 5, max: 1000, step: 5 },
    { k: 'riskAmount', label: 'Risk amount per trade (for the box labels)', t: 'num', min: 0, step: 50 },
  ]],
  ['Display & alerts', [
    { k: 'showTrades', label: 'Position boxes (stop red · target green · result)', t: 'bool' },
    { k: 'showDashboard', label: 'Dashboard', t: 'bool' },
    { k: 'alerts', label: 'Alerts to the Signals & Trades log', t: 'bool' },
    { k: 'alertJson', label: 'Alerts as JSON', t: 'bool' },
  ]],
];

export function mountConfEntry(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = loadConfEntrySettings();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const toBars = (bs: readonly FootprintBar[]): CeBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));

  type Cache = { key: string; bars: CeBar[]; res: CeResult };
  let cache: Cache | undefined;
  const state = (): Cache | undefined => {
    const closed = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1);
    if (closed.length < 40) return undefined;
    const last = closed[closed.length - 1];
    const key = `${JSON.stringify(S)}|${closed.length}|${closed[0].start}|${last.start}|${last.close}`;
    if (cache?.key !== key) {
      const bars = toBars(closed.slice(-1500));
      const prev = cache;
      cache = { key, bars, res: runConfEntry(bars, ceParamsOf(S)) };
      if (prev && prev.bars.length && last.start > prev.bars[prev.bars.length - 1].t) fireAlerts(cache);
    }
    return cache;
  };

  // ── Alerts: once per closed live candle ──
  let alertedT = 0;
  const fireAlerts = (cs: Cache) => {
    const li = cs.bars.length - 1;
    const lastT = cs.bars[li]?.t ?? 0;
    if (!S.alerts || !S.enabled || lastT <= alertedT || app.replaying || app.status.state !== 'live') return;
    alertedT = lastT;
    const sym = app.feed?.symbol ?? '';
    const tf = tfName(app.cfg.timeframeMs || 60_000);
    const say = (text: string, j: Record<string, unknown>) =>
      app.pushEvent({ ts: Date.now(), level: 'signal', text: S.alertJson ? JSON.stringify({ ...j, ticker: sym, tf }) : `CONF ENTRY · ${text} · ${sym}` });
    const t = cs.res.trend;
    if (li > 0 && t[li] !== t[li - 1] && t[li]) say(`structure ${t[li] === -1 ? 'BEARISH' : 'BULLISH'}`, { event: t[li] === -1 ? 'STRUCTURE_BEARISH' : 'STRUCTURE_BULLISH' });
    for (const ob of cs.res.obs) {
      if (!ob.valid) continue;
      const side = ob.dir === -1 ? 'SELL' : 'BUY';
      const plan = { dir: side, entry: ob.entry, sl: ob.stop, tp1: ob.tp1, tp2: ob.tp2, rr: Number(ob.rr.toFixed(2)) };
      if (ob.vI === li) say(`VALID ${side} OB ${fmtP(ob.bot)}–${fmtP(ob.top)} ✓FVG ✓BOS ✓ENG · entry ${fmtP(ob.entry)} · SL ${fmtP(ob.stop)} · TP ${fmtP(ob.tp2)} · RR ${ob.rr.toFixed(2)}${ob.state === 'lowrr' ? ` (skipped: ${ob.reason})` : ''}`, { event: 'VALID_OB_FORMED', ...plan, checks: ob.checks });
      if (ob.entryI === li) say(`OB TOUCHED → ${side} @ ${fmtP(ob.fill)} · SL ${fmtP(ob.stop)} · TP ${fmtP(ob.tp2)} · RR ${ob.rr.toFixed(2)}`, { event: 'OB_TOUCHED', ...plan, entry: ob.fill });
      if (ob.state === 'invalid' && ob.stateI === li) say(`OB invalidated (${ob.reason})`, { event: 'OB_INVALIDATED', dir: side });
      const o = ob.outcome;
      if (o && o.exitI === li) say(`${side} closed: ${o.how === 'tp2' ? 'TP2' : o.how === 'sl' ? 'SL' : o.how === 'be' ? 'break-even after TP1' : 'time exit'} · ${o.r >= 0 ? '+' : ''}${o.r.toFixed(2)}R`, { event: o.how === 'tp2' ? 'TP2' : o.how === 'sl' ? 'SL' : o.how === 'be' ? 'TP1' : 'TIME', dir: side, r: Number(o.r.toFixed(2)) });
    }
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    const cs = state();
    if (cs) draw(g, tr, cs);
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, cs: Cache) => {
    const tf = app.cfg.timeframeMs || 60_000;
    const { bars, res } = cs;
    const li = bars.length - 1;
    const top = tr.priceTop ?? 0;
    const xR = tr.plotRight;
    const xT = (i: number) => tr.tsToX(i < bars.length ? bars[Math.max(0, i)].t : bars[li].t + (i - li) * tf);
    const xC = (i: number) => xT(i) + tf * 0 + (xT(i + 1) - xT(i)) / 2;
    const yOf = (p: number) => tr.pToY(p);
    const fmt = (p: number) => (tr.fmtPrice ? tr.fmtPrice(p) : fmtP(p));
    const firstT = (app.fp?.bars ?? [])[Math.max(0, tr.first)]?.start ?? 0;
    const visI = Math.max(0, bars.findIndex((b) => b.t >= firstT));
    g.save();
    g.beginPath();
    g.rect(0, top, xR, tr.priceBottom - top);
    g.clip();
    g.textBaseline = 'middle';
    const line = (x0: number, y0: number, x1: number, y1: number, col: string, w: number, dash: number[]) => {
      g.strokeStyle = col;
      g.lineWidth = w;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(x0, Math.round(y0) + 0.5);
      g.lineTo(x1, Math.round(y1) + 0.5);
      g.stroke();
      g.setLineDash([]);
      g.lineWidth = 1;
    };
    const tag = (txt: string, x: number, y: number, col: string, bg = '#0d1117') => {
      g.font = '600 10px system-ui, sans-serif';
      const w = g.measureText(txt).width + 8;
      const yy = Math.max(top + 8, Math.min(tr.priceBottom - 8, y));
      g.fillStyle = rgba(bg, 0.88);
      g.fillRect(x, yy - 7, w, 14);
      g.strokeStyle = col;
      g.strokeRect(x + 0.5, yy - 6.5, w - 1, 13);
      g.fillStyle = col;
      g.textAlign = 'left';
      g.fillText(txt, x + 4, yy + 0.5);
    };
    const text = (s: string, x: number, y: number, col: string, align: CanvasTextAlign = 'left') => {
      if (tr.labels) {
        tr.labels.text({ x, y, text: s, color: col, align: align === 'center' ? 'center' : align === 'right' ? 'right' : 'left', baseline: 'middle', priority: LP.marker });
        return;
      }
      g.font = '600 9px system-ui, sans-serif';
      g.fillStyle = col;
      g.textAlign = align;
      g.fillText(s, x, y);
    };

    // Fib of the current leg + the premium / discount zone.
    const leg = res.legAt(li);
    if (S.showFib && leg) {
      const x0 = xT(Math.min(leg.hiI, leg.loI));
      const lv = (f: number) => ceFibLevel(leg.hi, leg.lo, f);
      if (S.shadeZone) {
        const [a, b] = leg.dir === -1 ? [lv(0.5), lv(1)] : [lv(0), lv(0.5)];
        g.fillStyle = leg.dir === -1 ? 'rgba(239,68,68,0.08)' : 'rgba(34,197,94,0.08)';
        g.fillRect(x0, yOf(b), xR - x0, yOf(a) - yOf(b));
        text(leg.dir === -1 ? 'PREMIUM (sell zone)' : 'DISCOUNT (buy zone)', x0 + 4, (yOf(a) + yOf(b)) / 2, leg.dir === -1 ? '#ef9a9a' : '#a5d6a7');
      }
      const levels: Array<[number, string, number[]]> = [[1, '#9e9e9e', []], [0.5, '#22c55e', []], [0, '#9e9e9e', []]];
      if (S.showExtraFib) levels.push([0.618, '#9e9e9e', [4, 3]], [0.705, '#9e9e9e', [4, 3]], [0.79, '#9e9e9e', [4, 3]]);
      for (const [f, col, dash] of levels) {
        const y = yOf(lv(f));
        line(x0, y, xR, y, col, f === 0.5 ? 1.4 : 1, dash);
        text(`${f} (${fmt(lv(f))})`, x0 + 4, y - 7, col);
      }
      line(xC(leg.hiI), yOf(leg.hi), xC(leg.loI), yOf(leg.lo), 'rgba(158,158,158,0.5)', 1, [2, 3]);
    }

    // Structure: BOS lines, swing labels.
    if (S.showStructure)
      for (const bo of res.bos) {
        if (bo.i < visI) continue;
        const y = yOf(bo.price);
        const col = bo.dir === -1 ? '#ef5350' : '#26a69a';
        line(xC(bo.fromI), y, xC(bo.i), y, col, 1, [5, 3]);
        text('BOS', (xC(bo.fromI) + xC(bo.i)) / 2, y + (bo.dir === -1 ? 8 : -8), col, 'center');
      }
    if (S.showSwings) {
      let pH: number | undefined, pL: number | undefined;
      for (const s of res.swings) {
        const lab = s.kind === 'H' ? (pH === undefined ? 'H' : s.price > pH ? 'HH' : 'LH') : pL === undefined ? 'L' : s.price > pL ? 'HL' : 'LL';
        if (s.kind === 'H') pH = s.price;
        else pL = s.price;
        if (s.i >= visI) text(lab, xC(s.i), yOf(s.price) + (s.kind === 'H' ? -8 : 8), '#8a8f9c', 'center');
      }
    }

    // Order blocks (the newest maxObs valid ones; failed candidates on request) and their trades.
    const valid = res.obs.filter((o) => o.valid).slice(-S.maxObs);
    if (S.showFailed)
      for (const o of res.obs.filter((x) => !x.valid).slice(-S.maxObs)) {
        if (o.vI < visI) continue;
        const x0 = xT(o.i), x1 = xT(o.vI + 1);
        g.strokeStyle = 'rgba(138,143,156,0.6)';
        g.setLineDash([2, 3]);
        g.strokeRect(x0 + 0.5, Math.min(yOf(o.top), yOf(o.bot)) + 0.5, Math.max(4, x1 - x0), Math.abs(yOf(o.bot) - yOf(o.top)));
        g.setLineDash([]);
        text(`✗ ${o.reason}`, x0, o.dir === -1 ? yOf(o.top) - 8 : yOf(o.bot) + 8, '#8a8f9c');
      }
    for (const o of valid) {
      const end = o.state === 'waiting' ? li : (o.outcome?.exitI ?? o.stateI ?? li);
      if (end < visI) continue;
      const x0 = xT(o.i), x1 = o.state === 'waiting' ? xR : xT(Math.min(end, li) + 1);
      const yT = yOf(o.top), yB = yOf(o.bot);
      const dead = o.state === 'invalid' || o.state === 'expired';
      g.fillStyle = rgba(OB_GREY, dead ? 0.08 : 0.25);
      g.fillRect(x0, Math.min(yT, yB), Math.max(4, x1 - x0), Math.abs(yB - yT));
      g.strokeStyle = rgba(OB_GREY, dead ? 0.3 : 0.7);
      g.strokeRect(x0 + 0.5, Math.min(yT, yB) + 0.5, Math.max(4, x1 - x0), Math.abs(yB - yT));
      line(x0, yOf(o.mid), x1, yOf(o.mid), rgba(OB_GREY, 0.7), 1, [4, 3]);
      const st = o.state === 'waiting' ? 'waiting for the touch' : o.state === 'entered' ? 'touched' : o.state === 'lowrr' ? `skipped (${o.reason})` : (o.reason ?? o.state);
      text(`${o.dir === -1 ? 'SELL' : 'BUY'} OB ✓FVG ✓BOS ✓ENG · ${st}`, x0 + 3, o.dir === -1 ? yT - 8 : yB + 8, dead ? '#8a8f9c' : '#e6e6e6');
      if (!S.showTrades || (o.state !== 'entered' && o.state !== 'waiting')) continue;
      // Position box: from the entry (or the validation, dashed, while waiting) to the exit / right edge.
      const e = o.entryI ?? o.vI + 1;
      const px0 = xT(e), px1 = o.outcome ? xT(o.outcome.exitI + 1) : xR;
      const w = Math.max(6, Math.min(xR, px1) - px0);
      const entry = o.fill ?? o.entry;
      const yE = yOf(entry), yS = yOf(o.stop), yG = yOf(o.tp2);
      const alpha = o.state === 'waiting' ? 0.5 : 1;
      g.fillStyle = `rgba(239,68,68,${0.18 * alpha})`;
      g.fillRect(px0, Math.min(yE, yS), w, Math.abs(yS - yE));
      g.fillStyle = `rgba(38,166,154,${0.18 * alpha})`;
      g.fillRect(px0, Math.min(yE, yG), w, Math.abs(yG - yE));
      if (o.tp1 !== undefined) line(px0, yOf(o.tp1), px0 + w, yOf(o.tp1), 'rgba(38,166,154,0.7)', 1, [4, 3]);
      line(px0, yE, px0 + w, yE, 'rgba(242,183,5,0.9)', 1.2, o.state === 'waiting' ? [3, 3] : []);
      const stopD = Math.abs(entry - o.stop), tgtD = Math.abs(o.tp2 - entry);
      const pct = (d: number) => `${((d / entry) * 100).toFixed(3)}%`;
      const rr = tgtD / Math.max(1e-12, stopD);
      tag(`Stop: ${fmt(stopD)} (${pct(stopD)})${S.riskAmount ? ` · Amount ${S.riskAmount}` : ''}`, px0 + 2, o.dir === -1 ? Math.min(yS, yE) - 9 : Math.max(yS, yE) + 9, '#ffffff', '#c62828');
      tag(`Target: ${fmt(tgtD)} (${pct(tgtD)})${S.riskAmount ? ` · Amount ${Math.round(S.riskAmount * rr)}` : ''}`, px0 + 2, o.dir === -1 ? Math.max(yG, yE) + 9 : Math.min(yG, yE) - 9, '#ffffff', '#00897b');
      const out = o.outcome;
      const resTxt =
        o.state === 'waiting'
          ? `${o.dir === -1 ? 'SELL' : 'BUY'} limit ${fmt(o.entry)} · waiting · Risk/reward ratio ${rr.toFixed(2)}`
          : out
            ? `Closed ${out.r >= 0 ? '+' : ''}${out.r.toFixed(2)}R (${out.how === 'tp2' ? 'target' : out.how === 'sl' ? 'stop' : out.how === 'be' ? 'TP1 + break-even' : 'time'}) · Risk/reward ratio ${rr.toFixed(2)}`
            : `Open · Risk/reward ratio ${rr.toFixed(2)}`;
      tag(resTxt, px0 + 2, yE + (o.dir === -1 ? 9 : -9), out ? (out.r > 0 ? '#26a69a' : out.r < 0 ? '#ef5350' : '#9e9e9e') : '#f2b705');
    }
    g.restore();

    // Dashboard (top centre).
    if (S.showDashboard) {
      const price = bars[li].c;
      const tnow = res.trend[li];
      const pos = leg ? ceLegPos(leg, price) : undefined;
      const newest = valid[valid.length - 1];
      const done = res.obs.filter((o) => o.outcome).slice(-20);
      const wins = done.filter((o) => o.outcome!.r > 0).length;
      const avg = done.length ? done.reduce((s, o) => s + o.outcome!.r, 0) / done.length : 0;
      const status = !newest
        ? ''
        : newest.state === 'waiting'
          ? 'WAITING'
          : newest.state === 'entered'
            ? newest.outcome
              ? newest.outcome.how === 'sl'
                ? 'SL'
                : newest.outcome.how === 'tp2'
                  ? 'TP2'
                  : newest.outcome.how === 'be'
                    ? 'TP1 → BE'
                    : 'TIME EXIT'
              : 'IN TRADE'
            : newest.state.toUpperCase();
      const parts = [
        `Trend: ${tnow === -1 ? 'BEARISH' : tnow === 1 ? 'BULLISH' : '—'}`,
        leg ? `Fib ${fmt(leg.dir === -1 ? leg.hi : leg.lo)} → ${fmt(leg.dir === -1 ? leg.lo : leg.hi)}` : 'Fib —',
        pos !== undefined ? `Price at ${Math.round(pos * 100)}% (${pos >= 0.5 ? 'PREMIUM' : 'DISCOUNT'})` : '',
        newest ? `OB: VALID ✓✓✓ ${fmt(newest.bot)}–${fmt(newest.top)} · ${status}` : 'OB: none yet',
        done.length ? `Last ${done.length}: Win ${Math.round((wins / done.length) * 100)}% · Avg ${avg >= 0 ? '+' : ''}${avg.toFixed(2)}R` : 'No trades yet',
      ].filter(Boolean);
      g.save();
      g.font = '600 11px system-ui, sans-serif';
      const txt = parts.join('  |  ');
      const w = g.measureText(txt).width + 16;
      const x0 = Math.max(8, (xR - w) / 2), y0 = top + 26;
      tr.labels?.reserve({ x: x0, y: y0, w, h: 18 });
      g.fillStyle = rgba('#0d1117', 0.88);
      g.fillRect(x0, y0, w, 18);
      g.strokeStyle = rgba('#f2b705', 0.5);
      g.strokeRect(x0 + 0.5, y0 + 0.5, w - 1, 17);
      g.fillStyle = '#e6e6e6';
      g.textAlign = 'left';
      g.textBaseline = 'middle';
      g.fillText(txt, x0 + 8, y0 + 9.5);
      g.restore();
    }
  };

  // ── Settings window ──
  const bodies = new Set<HTMLElement>();
  const fieldHtml = (f: Field): string => {
    const v = S[f.k];
    const id = `data-ce="${f.k}"`;
    if (f.t === 'bool') return `<label class="ce-row ce-chk"><input type="checkbox" ${id}${v ? ' checked' : ''}> ${esc(f.label)}</label>`;
    if (f.t === 'num') return `<label class="ce-row"><span>${esc(f.label)}</span><input type="number" ${id} value="${v}"${f.min !== undefined ? ` min="${f.min}"` : ''}${f.max !== undefined ? ` max="${f.max}"` : ''} step="${f.step ?? 1}"></label>`;
    return `<label class="ce-row"><span>${esc(f.label)}</span><select ${id}>${f.opts.map(([val, lab]) => `<option value="${esc(String(val))}"${String(val) === String(v) ? ' selected' : ''}>${esc(lab)}</option>`).join('')}</select></label>`;
  };
  const render = () => {
    const html =
      `<div class="ce-win"><div class="ce-top"><button data-ce-act="toggle" class="${S.enabled ? 'ce-on' : ''}">${S.enabled ? '● Conf. entry on chart' : '○ Conf. entry off'}</button><button data-ce-act="tf3" title="The 3-minute XAU/USD 1H video: swing length 3, stop buffer 0.2 ATR">3-minute variant</button><button data-ce-act="reset">Reset</button></div>` +
      '<div class="ce-note">Confirmation entry: trend from swings → Fib of the last leg (sell only in the premium 0.5–1, buy only in the discount 0–0.5) → a VALID order block in that zone (an FVG, a break of structure and an engulfing candle) → enter when price comes back to the OB. Stop beyond the OB, target Fib 0. Closed candles only; nothing is traded.</div>' +
      FORM.map(([grp, fs]) => `<details class="ce-grp"${grp === 'Structure' || grp === 'Order block' ? ' open' : ''}><summary>${esc(grp)}</summary>${fs.map(fieldHtml).join('')}</details>`).join('') +
      '</div>';
    for (const b of bodies) {
      const open = Array.from(b.querySelectorAll('details')).map((d) => d.open);
      b.innerHTML = html;
      if (open.length) b.querySelectorAll('details').forEach((d, k) => (d.open = open[k] ?? d.open));
    }
  };
  let onBtn: HTMLButtonElement | null = null;
  const changed = () => {
    save();
    cache = undefined;
    app.dirty = true;
    onBtn?.classList.toggle('ce-on', S.enabled);
    render();
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLElement;
    const act = el.closest<HTMLElement>('[data-ce-act]')?.dataset.ceAct;
    if (e.type === 'click' && act) {
      if (act === 'toggle') S.enabled = !S.enabled;
      else if (act === 'reset') Object.assign(S, { ...CE_UI_DEFAULTS, enabled: S.enabled });
      else if (act === 'tf3') Object.assign(S, { pivot: 3, bufAtr: 0.2 });
      changed();
      return;
    }
    if (e.type !== 'change') return;
    const k = el.dataset.ce as keyof ConfEntrySettings | undefined;
    if (!k) return;
    const f = FORM.flatMap(([, fs]) => fs).find((x) => x.k === k);
    if (!f) return;
    const inp = el as HTMLInputElement;
    const rec = S as unknown as Record<string, unknown>;
    if (f.t === 'bool') rec[k] = inp.checked;
    else if (f.t === 'num') {
      const n = Number(inp.value);
      if (Number.isFinite(n)) rec[k] = n;
    } else rec[k] = typeof S[k] === 'number' ? Number(inp.value) : inp.value;
    changed();
  };
  if (!document.getElementById('ce-style')) {
    const st = document.createElement('style');
    st.id = 'ce-style';
    st.textContent = `.ce-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:300px}
.ce-top{display:flex;gap:6px;flex-wrap:wrap}.ce-top button{cursor:pointer;padding:3px 10px}.ce-on{background:#f2b705;color:#000;border:0;border-radius:4px;font-weight:600}
.ce-note{color:var(--muted,#a8957d);font-size:11px;line-height:1.35}
.ce-grp{border:1px solid var(--border,#2a2e39);border-radius:4px;padding:2px 8px}.ce-grp summary{cursor:pointer;font-weight:600;padding:4px 0;color:#f2b705}
.ce-row{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:3px 0}.ce-row input[type=number]{width:80px}.ce-chk{justify-content:flex-start}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'conf-entry',
        title: '🎯 Confirmation Entry — settings',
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

  // ── Ribbon: Indicators & Strategies → CONF ENTRY (the scan adds its button here) ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="ceChartBtn" title="Confirmation Entry on the chart: structure, auto Fib premium / discount, valid order blocks (FVG + BOS + engulf), entry on the return with a position box"><span>🎯</span>Conf. entry on chart</button>' +
      '<button class="rbig" id="ceSettingsBtn" title="Confirmation Entry settings"><span>⚙️</span>Conf. entry settings</button></div>' +
      '<div class="rcap">CONF ENTRY</div>';
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('#ceChartBtn');
    onBtn?.classList.toggle('ce-on', S.enabled);
    onBtn?.addEventListener('click', () => {
      S.enabled = !S.enabled;
      changed();
    });
    group.querySelector('#ceSettingsBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'conf-entry' } })));
  }
}
