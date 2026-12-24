/**
 * ALCHEMY ribbon group (Indicators & Strategies):
 *  - Alchemy strategies — the Trading Alchemy Strategies Manual's bar-based families with its order semantics and the
 *    shared exit layer (src/indicators/tradingAlchemy.ts): lines, trades and results on the chart + a settings window.
 *  - Alchemist SMC — the "Smart Money Abay FX — Alchemist" e-book's pipeline (src/indicators/alchemist.ts): HTF MSNR
 *    POIs, LTF sweep → shift → entry, SL in swept, target the opposite liquidity.
 * Signals only; nothing places orders.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { AlcEntry, AlcParams, AlcResult, ALC_DEFAULTS, ALC_ENTRY_NAMES, runAlchemist } from '../indicators/alchemist';
import { MSNR_COLORS, MSNR_NAMES, MsnrType } from '../indicators/msnr';
import { AlFamily, AlParams, AlResult, AL_BOOK_DEFAULTS, AL_DEFAULTS, AL_FAMILIES, runAlchemy } from '../indicators/tradingAlchemy';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { onSettingsChanged } from './settingsBus';
import { perfStats } from '../indicators/perfStats';
import { dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { panelPos } from './panelDrag';
import { TIMEFRAMES } from '../core/timeframes';

const KEY = 'trademax.alchemy.v1';

export interface AxUi {
  al: boolean;
  fam: AlFamily;
  p: AlParams;
  alc: boolean;
  q: AlcParams;
  alerts: boolean;
}
const DEF: AxUi = { al: false, fam: 'trendCatcher', p: { ...AL_DEFAULTS }, alc: false, q: { ...ALC_DEFAULTS }, alerts: true };

type Field = [keyof AlParams, string, 'num' | 'bool' | { opts: string[] }];
const MA_OPTS = { opts: ['sma', 'ema', 'wma', 'tri', 'midk', 'hull'] };
const OSC_OPTS = { opts: ['slowD', 'slowK', 'fastK', 'fastD', 'rsi', 'cci'] };
/** The window's per-family fields (also the Report's ⚙ Inputs). */
export const FAM_FIELDS: Record<AlFamily, Field[]> = {
  trendCatcher: [['tcFactor', 'Trend factor (× ATR)', 'num'], ['tcLen', 'Trend length', 'num'], ['tcEntry', 'Entry type (−2 close on flip, −1 stop, 0 limit at last stop, 1 pullback limit, 2 pullback market)', 'num'], ['tcMaxBars', 'Max bars since reversal', 'num'], ['tcEntryAddAtr', 'Entry add (× ATR)', 'num']],
  maCross: [['maType', 'MA type', MA_OPTS], ['maLen', 'Length', 'num'], ['confirmBars', 'Confirm bars', 'num']],
  maSingle: [['maType', 'MA type', MA_OPTS], ['maLen', 'Length', 'num'], ['minSlope', 'Minimum slope', 'num'], ['slopeChangeOnly', 'Trend-change signal only', 'bool']],
  ma2Cross: [['fastType', 'Fast type', MA_OPTS], ['fastLen', 'Fast length', 'num'], ['slowType', 'Slow type', MA_OPTS], ['slowLen', 'Slow length', 'num']],
  maPullback: [['threeLine', '3 lines', 'bool'], ['fastType', 'Fast type', MA_OPTS], ['fastLen', 'Fast length', 'num'], ['slowType', 'Slow 1 type', MA_OPTS], ['slowLen', 'Slow 1 length', 'num'], ['slow2Type', 'Slow 2 type', MA_OPTS], ['slow2Len', 'Slow 2 length', 'num'], ['pullAddAtr', 'Entry add (× ATR)', 'num']],
  openBar: [['sessStart', 'Session start UTC HHMM (−1 = midnight)', 'num'], ['obAddAtr', 'Entry add (× ATR)', 'num'], ['obMaxTrades', 'Max trades per day', 'num'], ['obReEnterSame', 'Re-enter same direction', 'bool']],
  floorPivots: [['pivCamarilla', 'Camarilla', 'bool'], ['pivBreakout', 'Breakout entries R1 / S1', 'bool'], ['pivReversal', 'Reversal entries R2 / S2', 'bool'], ['pivMidPct', 'Midpoint stop % P→R1', 'num'], ['pivMaxTrades', 'Max trades per day', 'num'], ['sessStart', 'Session start UTC HHMM (−1 = midnight)', 'num']],
  donchian: [['dcLen', 'Length', 'num'], ['dcMaxReEntries', 'Max same-direction entries', 'num']],
  ovbOvs: [['osc', 'Oscillator', OSC_OPTS], ['stochLen', 'Stoch length', 'num'], ['smooth1', 'Smoothing 1', 'num'], ['smooth2', 'Smoothing 2', 'num'], ['rsiLen', 'RSI length', 'num'], ['cciLen', 'CCI length', 'num'], ['overSold', 'OverSold', 'num'], ['overBought', 'OverBought', 'num']],
  bbands: [['bbLen', 'Length', 'num'], ['bbDevs', 'Deviations', 'num'], ['bbMinBars', 'Minimum bars outside', 'num'], ['bbOscFilter', 'Oscillator filter', 'bool'], ['osc', 'Oscillator', OSC_OPTS], ['overSold', 'OverSold', 'num'], ['overBought', 'OverBought', 'num'], ['bbMacdFilter', 'MACD filter (0 off, 1, −1)', 'num']],
  heikinAshi: [['haMinBars', 'Min consecutive bars', 'num'], ['haOpposite', 'Opposite entry', 'bool']],
  divergence: [['divOsc', 'Oscillator', { opts: ['rsi', 'stoch', 'macd', 'cci'] }], ['divLen', 'RSI length', 'num'], ['divStren', 'Pivot strength', 'num'], ['divLookback', 'Max bars between pivots', 'num'], ['divHidden', 'Also hidden divergence', 'bool']],
  strongTrend: [['stLen', 'Band length', 'num'], ['stFactor', 'Band factor (× ATR)', 'num'], ['stStrict', 'Strict (close)', 'bool'], ['stBreakout', 'Breakout entry (else pullback)', 'bool'], ['stZonePct', 'Pullback zone %', 'num']],
  dsHook: [['stochLen', 'Stoch length', 'num'], ['smooth1', 'Smoothing 1', 'num'], ['smooth2', 'Smoothing 2', 'num'], ['minHook', 'Min hook', 'num'], ['hookOs', 'OverSold (−1 off)', 'num'], ['hookOb', 'OverBought (−1 off)', 'num']],
  candleTrend: [],
  reversalPat: [['pivStren', 'New low / high over N bars', 'num'], ['closeRange', 'Closing range fraction', 'num']],
  stochEntry: [['stochLine', 'Line', { opts: ['fastK', 'slowK', 'fastD', 'slowD'] }], ['stochLen', 'Stoch length', 'num'], ['smooth1', 'Smoothing 1', 'num'], ['smooth2', 'Smoothing 2', 'num'], ['overSold', 'OverSold', 'num'], ['overBought', 'OverBought', 'num']],
  dpo: [['dpoLen', 'DPO length', 'num'], ['dpoAvg', 'Average length', 'num']],
  tsi: [['tsiLong', 'Length', 'num'], ['tsiShort', 'Smoothing', 'num']],
  rci: [['rciLen', 'Length', 'num'], ['rciAvg', 'Average length', 'num']],
};
export const EXIT_FIELDS: Field[] = [
  ['reverse', 'Reverse on opposite entry', 'bool'],
  ['famStop', 'Use the strategy’s structural stop', 'bool'],
  ['stopAtr', 'Initial stop (× ATR, 0 off)', 'num'],
  ['beAtr', 'Breakeven after profit (× ATR, 0 off)', 'num'],
  ['beAddAtr', 'Breakeven add (× ATR)', 'num'],
  ['trailAtr', 'Distance trail (× ATR, 0 off)', 'num'],
  ['trailAfterAtr', 'Trail after profit (× ATR)', 'num'],
  ['t1Atr', 'Target 1 (× ATR, 0 off)', 'num'],
  ['t1Exit', 'Target 1 exit %', 'num'],
  ['t2Atr', 'Target 2 (× ATR, 0 off)', 'num'],
  ['beAfterT1', 'Breakeven after target 1', 'bool'],
  ['dynLen', 'Dynamic target length (0 off)', 'num'],
  ['dynPct', 'Dynamic target % of range', 'num'],
  ['eodTime', 'End-of-day exit UTC HHMM (−1 off)', 'num'],
  ['maxHold', 'Max bars in trade (0 off)', 'num'],
];

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const fx = (v: number | undefined, d = 2) => (v !== undefined && Number.isFinite(v) ? v.toFixed(d) : '–');
const fR = (v: number | undefined) => (v !== undefined && Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}R` : '–');

/** The saved Alchemy settings (family + its params, Alchemist params); also read by the Alchemy alert scanners. */
export function loadAlchemyUi(): AxUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<AxUi>;
    return { ...DEF, ...raw, p: { ...AL_DEFAULTS, ...(raw.p ?? {}) }, q: { ...ALC_DEFAULTS, ...(raw.q ?? {}) } };
  } catch {
    return { ...DEF, p: { ...AL_DEFAULTS }, q: { ...ALC_DEFAULTS } };
  }
}

export function mountAlchemy(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const load = loadAlchemyUi;
  const S: AxUi = load();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };

  // ── Data + caches ──
  const closed = () => ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1).slice(-3000);
  /** Signature of the closed bars without copying them (the copy is only made when the cache misses). */
  const rawSig = (): { n: number; s: string } => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    const nClosed = all.length - 1;
    const n = Math.max(0, Math.min(3000, nClosed));
    if (!n) return { n: 0, s: '' };
    const first = all[nClosed - n], last = all[nClosed - 1];
    return { n, s: `${app.feed?.symbol ?? ''}|${n}|${first.start}|${last.start}|${last.close}` };
  };
  let alC: { key: string; t: number[]; r: AlResult } | undefined;
  let acC: { key: string; t: number[]; r: AlcResult } | undefined;
  let alertedAl = 0, alertedAc = 0;
  const alRes = () => {
    const rs = rawSig();
    if (rs.n < 40) return undefined;
    const key = `${S.fam}|${JSON.stringify(S.p)}|${rs.s}`;
    if (alC?.key === key) return alC;
    const fp = closed();
    const t = fp.map((b) => b.start);
    const r = runAlchemy(S.fam, { time: t, open: fp.map((b) => b.open), high: fp.map((b) => b.high), low: fp.map((b) => b.low), close: fp.map((b) => b.close) }, S.p);
    const prevLast = alC?.t[alC.t.length - 1] ?? 0;
    alC = { key, t, r };
    // Alert on a new signal on the newest closed bar.
    const li = t.length - 1;
    if (S.alerts && prevLast && t[li] > prevLast && t[li] > alertedAl && !app.replaying && app.status.state === 'live') {
      alertedAl = t[li];
      const famName = AL_FAMILIES.find((f) => f.id === S.fam)?.name ?? S.fam;
      for (const s of r.signals.filter((x) => x.i === li && x.type !== 'exit'))
        app.pushEvent({ ts: Date.now(), level: 'signal', text: `Alchemy · ${famName} · ${s.dir === 1 ? 'BUY' : 'SELL'} ${s.type === 'market' ? 'at the next open' : s.type === 'close' ? 'at this close' : `${s.type} ${fx(s.price, 5)}`} · ${app.feed?.symbol ?? ''} · ${s.tag}` });
    }
    queueMicrotask(renderAl);
    return alC;
  };
  const acRes = () => {
    const rs = rawSig();
    if (rs.n < 60) return undefined;
    const key = `${JSON.stringify(S.q)}|${rs.s}`;
    if (acC?.key === key) return acC;
    const fp = closed();
    const t = fp.map((b) => b.start);
    const r = runAlchemist(fp.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close })), S.q);
    const prevLast = acC?.t[acC.t.length - 1] ?? 0;
    acC = { key, t, r };
    const li = t.length - 1;
    if (S.alerts && prevLast && t[li] > prevLast && t[li] > alertedAc && !app.replaying && app.status.state === 'live') {
      alertedAc = t[li];
      for (const s of r.setups.filter((x) => x.iShift === li))
        app.pushEvent({ ts: Date.now(), level: 'signal', text: `Alchemist · ${s.dir === 1 ? 'BUY' : 'SELL'} · ${app.feed?.symbol ?? ''} · POI ${MSNR_NAMES[s.poi.type]} → sweep → shift · ${ALC_ENTRY_NAMES[s.entryMode]} ${fx(s.entry, 5)} · SL ${fx(s.stop, 5)} · TP ${s.targetKind} ${fx(s.target, 5)} (1:${fx(s.rr, 1)})` });
    }
    queueMicrotask(renderAc);
    return acC;
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (tr.priceBased || (!S.al && !S.alc)) return;
    const top = tr.priceTop ?? 0;
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, tr.priceBottom - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';
    let cardY = top + 10;
    if (S.al) {
      const c = alRes();
      if (c) cardY = drawAl(g, tr, c.t, c.r, cardY);
    }
    if (S.alc) {
      const c = acRes();
      if (c) drawAc(g, tr, c.t, c.r, cardY);
    }
    g.restore();
  };
  const polyline = (g: CanvasRenderingContext2D, tr: ChartTransform, t: number[], v: number[], color: string, dash = false) => {
    g.strokeStyle = color;
    g.lineWidth = 1.3;
    g.setLineDash(dash ? [4, 3] : []);
    g.beginPath();
    let pen = false;
    for (let i = 0; i < t.length; i++) {
      const x = tr.tsToX(t[i]);
      if (!Number.isFinite(v[i]) || x < -20 || x > tr.plotRight + 20) {
        pen = false;
        continue;
      }
      const y = tr.pToY(v[i]);
      if (pen) g.lineTo(x, y);
      else g.moveTo(x, y);
      pen = true;
    }
    g.stroke();
    g.setLineDash([]);
  };
  const card = (g: CanvasRenderingContext2D, key: string, x0: number, y0: number, lines: string[], accent: string) => {
    const w = Math.max(...lines.map((l) => g.measureText(l).width)) + 14;
    const h = lines.length * 14 + 8;
    const { x, y } = panelPos(key, x0, y0, w, h);
    g.fillStyle = 'rgba(10,12,19,.84)';
    g.strokeStyle = accent;
    g.beginPath();
    g.roundRect?.(x, y, w, h, 6);
    g.fill();
    g.stroke();
    lines.forEach((l, i) => {
      g.fillStyle = i === 0 ? '#eef1f6' : '#cfd6e4';
      g.fillText(l, x + 7, y + 15 + i * 14);
    });
    return y0 + h + 6; // stacking follows the default spot, not the dragged one
  };
  const tri = (g: CanvasRenderingContext2D, x: number, y: number, dir: 1 | -1, col: string) => {
    g.fillStyle = col;
    g.beginPath();
    g.moveTo(x, y + 4 * dir);
    g.lineTo(x - 5, y + 12 * dir);
    g.lineTo(x + 5, y + 12 * dir);
    g.closePath();
    g.fill();
  };
  const drawAl = (g: CanvasRenderingContext2D, tr: ChartTransform, t: number[], r: AlResult, cardY: number) => {
    for (const ln of r.lines) polyline(g, tr, t, ln.values, ln.color, ln.dash);
    if (!dirFlipped('alchemyStrategies')) polyline(g, tr, t, r.stopLine, 'rgba(239,83,80,.55)', true);
    for (const tdx of r.trades) {
      if (dirFlipped('alchemyStrategies')) break;
      const xa = tr.tsToX(t[tdx.i]), xb = tr.tsToX(t[tdx.exitI]);
      if (xb < -20 || xa > tr.plotRight + 20) continue;
      const ya = tr.pToY(tdx.entry), yb = tr.pToY(tdx.exitPx);
      g.strokeStyle = tdx.r >= 0 ? 'rgba(38,166,154,.75)' : 'rgba(239,83,80,.75)';
      g.setLineDash([3, 3]);
      g.beginPath();
      g.moveTo(xa, ya);
      g.lineTo(xb, yb);
      g.stroke();
      g.setLineDash([]);
      tri(g, xa, ya, tdx.dir, tdx.dir === 1 ? '#26a69a' : '#ef5350');
      if (!tdx.open) {
        g.fillStyle = tdx.r >= 0 ? '#26a69a' : '#ef5350';
        g.fillText(fR(tdx.r), xb + 4, yb - 4);
      }
    }
    const f = AL_FAMILIES.find((x) => x.id === S.fam)!;
    const pend = r.pending.filter((o) => o.type !== 'exit').map((o) => `${o.dir === 1 ? 'buy' : 'sell'} ${o.type}${o.price !== undefined ? ` ${fx(o.price, 5)}` : ''}`);
    return card(
      g,
      'alchemyMount:alchemy',
      10,
      cardY,
      [`Alchemy · ${f.name}${f.grade === 'B' ? ' (approx.)' : ''}`, pend.length ? `Working: ${pend.slice(0, 2).join(' · ')}` : 'No working order'],
      'rgba(242,169,59,.5)',
    );
  };
  const drawAc = (g: CanvasRenderingContext2D, tr: ChartTransform, t: number[], r: AlcResult, cardY: number) => {
    const li = t.length - 1;
    const kNow = r.htfOf[li] - 1;
    // Active HTF POIs (nearest 10 to price).
    const px = (app.fp?.bars ?? []).slice(-1)[0]?.close ?? 0;
    const act = r.levels.filter((l) => l.iAct <= kNow && (l.iBroken === undefined || l.iBroken > kNow)).sort((a, z) => Math.abs(a.price - px) - Math.abs(z.price - px)).slice(0, 10);
    for (const l of act) {
      const y = tr.pToY(l.price);
      const x0 = Math.max(0, tr.tsToX(r.htf[Math.max(0, l.i0)]?.t ?? t[0]));
      g.strokeStyle = MSNR_COLORS[l.type];
      g.globalAlpha = 0.75;
      g.beginPath();
      g.moveTo(x0, y);
      g.lineTo(tr.plotRight, y);
      g.stroke();
      g.globalAlpha = 1;
      g.fillStyle = MSNR_COLORS[l.type];
      g.fillText(`HTF ${MSNR_NAMES[l.type]}`, tr.plotRight - 70, y - 3);
    }
    // Equilibrium (dealing range 0.5).
    const eq = r.drHi.map((h, i) => (h + r.drLo[i]) / 2);
    polyline(g, tr, t, eq, 'rgba(200,200,220,.35)', true);
    for (const s of r.setups) {
      const xs = tr.tsToX(t[s.iShift]);
      const xe = tr.tsToX(t[s.iExit ?? li]) + (s.iExit === undefined ? 30 : 0);
      if (xe < -20 || tr.tsToX(t[s.iSweep]) > tr.plotRight + 20) continue;
      const col = s.dir === 1 ? '#26a69a' : '#ef5350';
      // Sweep marker + shift line.
      const xw = tr.tsToX(t[s.iSweep]);
      g.strokeStyle = '#f2a93b';
      g.beginPath();
      g.arc(xw, tr.pToY(s.sweepPrice), 4, 0, Math.PI * 2);
      g.stroke();
      g.fillStyle = '#f2a93b';
      g.fillText('swept', xw + 5, tr.pToY(s.sweepPrice) + (s.dir === 1 ? 12 : -4));
      g.strokeStyle = '#4fc3f7';
      g.setLineDash([2, 2]);
      g.beginPath();
      g.moveTo(xw, tr.pToY(s.shiftLevel));
      g.lineTo(xs, tr.pToY(s.shiftLevel));
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = '#4fc3f7';
      g.fillText('shift', xs + 3, tr.pToY(s.shiftLevel) - 3);
      if (dirFlipped('alchemistSmc')) continue;
      // Entry / stop / target box.
      const ye = tr.pToY(s.entry), ys = tr.pToY(s.stop), yt = tr.pToY(s.target);
      g.fillStyle = 'rgba(239,83,80,.12)';
      g.fillRect(xs, Math.min(ye, ys), Math.max(2, xe - xs), Math.abs(ys - ye));
      g.fillStyle = 'rgba(38,166,154,.12)';
      g.fillRect(xs, Math.min(ye, yt), Math.max(2, xe - xs), Math.abs(yt - ye));
      g.strokeStyle = col;
      g.beginPath();
      g.moveTo(xs, ye);
      g.lineTo(xe, ye);
      g.stroke();
      if (s.iFill !== undefined) tri(g, tr.tsToX(t[s.iFill]), ye, s.dir, col);
      const res = s.outcome === 'win' || s.outcome === 'loss' || s.outcome === 'timeout' ? ` · ${fR(s.r)}` : s.outcome === 'cancelled' ? ' · cancelled' : s.outcome === 'pending' ? ' · working' : ' · open';
      g.fillStyle = col;
      g.fillText(`${s.dir === 1 ? 'BUY' : 'SELL'} ${MSNR_NAMES[s.poi.type]} · 1:${fx(s.rr, 1)} ${s.targetKind}${res}`, xs + 3, s.dir === 1 ? Math.max(ye, ys) + 12 : Math.min(ye, ys) - 4);
    }
    const last = r.setups[r.setups.length - 1];
    const bias = r.bias[li];
    const mid = (r.drHi[li] + r.drLo[li]) / 2;
    const zone = Number.isFinite(mid) ? (((app.fp?.bars ?? []).slice(-1)[0]?.close ?? mid) < mid ? 'discount' : 'premium') : '–';
    card(
      g,
      'alchemyMount:smc',
      10,
      cardY,
      [
        `Alchemist SMC · HTF ${Math.round(S.q.htfMs / 3_600_000)}h bias ${bias > 0 ? 'bullish' : bias < 0 ? 'bearish' : 'flat'} · price in ${zone}`,
        last && (last.outcome === 'pending' || last.outcome === 'open')
          ? `Now: ${last.dir === 1 ? 'BUY' : 'SELL'} ${last.outcome === 'pending' ? 'limit' : 'open'} ${fx(last.entry, 5)} · SL ${fx(last.stop, 5)} · TP ${fx(last.target, 5)}`
          : 'Now: waiting for POI → sweep → shift',
      ],
      'rgba(94,234,212,.5)',
    );
  };

  // ── Windows ──
  const bAl = new Set<HTMLElement>(), bAc = new Set<HTMLElement>();
  const fieldHtml = (k: string, label: string, kind: Field[2], val: unknown, note?: string) => {
    const tip = note ? ` title="${esc(note)}"` : '';
    const tag = note ? ' <i class="alx-book">book</i>' : '';
    if (kind === 'bool') return `<label class="alx-row"${tip}><span>${esc(label)}${tag}</span><input type="checkbox" data-al="${k}" ${val ? 'checked' : ''}></label>`;
    if (kind === 'num') return `<label class="alx-row"${tip}><span>${esc(label)}${tag}</span><input type="number" step="any" data-al="${k}" value="${val}"></label>`;
    return `<label class="alx-row"><span>${esc(label)}</span><select data-al="${k}">${kind.opts.map((o) => `<option value="${o}" ${o === val ? 'selected' : ''}>${o}</option>`).join('')}</select></label>`;
  };
  const renderAl = () => {
    if (!bAl.size) return;
    const f = AL_FAMILIES.find((x) => x.id === S.fam)!;
    const c = S.al ? alRes() : undefined;
    const st = c?.r.stats;
    const recent = (c?.r.trades ?? []).slice(-10).reverse();
    const html = `<div class="alx-win">
<label class="alx-row"><span><input type="checkbox" data-al="__on" ${S.al ? 'checked' : ''}> Show on the chart</span><span><input type="checkbox" data-al="__alerts" ${S.alerts ? 'checked' : ''}> Alerts</span></label>
<label class="alx-row"><span>Strategy</span><select data-al="__fam">${AL_FAMILIES.map((x) => `<option value="${x.id}" ${x.id === S.fam ? 'selected' : ''}>${esc(x.name)}${x.grade === 'B' ? ' (approx.)' : ''}</option>`).join('')}</select></label>
${perfPanelSettingsHtml('alchemyStrategies')}
<div class="alx-note">${esc(f.note)}${f.grade === 'B' ? ' <b>Approximation:</b> the manual names this Trading Alchemy indicator but gives no formula.' : ''}</div>
${FAM_FIELDS[S.fam].map(([k, l, kind]) => fieldHtml(k, l, kind, S.p[k], AL_BOOK_DEFAULTS[k])).join('')}
<details><summary class="alx-h">Exit layer (Alchemy exits)</summary>${EXIT_FIELDS.map(([k, l, kind]) => fieldHtml(k, l, kind, S.p[k], AL_BOOK_DEFAULTS[k])).join('')}
<div class="alx-note">The manual’s exits are in ticks / points with no defaults; here they are multiples of ATR(14) at entry so they fit any symbol.</div></details>
${
  st
    ? `<div class="alx-h">Results on ${c!.t.length} closed bars</div>
<div class="alx-grid"><span>Trades</span><b>${st.trades}</b><span>Win rate</span><b>${fx(st.winRate, 1)} %</b><span>Average</span><b>${fR(st.avgR)}</b><span>Total</span><b>${fR(st.totalR)}</b><span>Profit factor</span><b>${fx(st.pf, 2)}</b><span>Max drawdown</span><b>${fx(st.maxDDR, 1)}R</b></div>
<table class="alx-t"><tr><th>Side</th><th>Entry</th><th>Signal</th><th>Exit</th><th>R</th></tr>${recent
        .map((x) => `<tr><td>${x.dir === 1 ? 'Long' : 'Short'}</td><td>${fx(x.entry, 5)}</td><td>${esc(x.tag)}</td><td>${x.open ? 'open' : esc(x.exits.map((e) => e.reason).join(' + '))}</td><td class="${x.r >= 0 ? 'alx-up' : 'alx-dn'}">${fR(x.r)}</td></tr>`)
        .join('')}</table>`
    : `<div class="alx-note">${S.al ? 'Connect a chart with at least 40 closed bars.' : 'Tick “Show on the chart” to run it on the current chart.'}</div>`
}
<div class="alx-note">Trading Alchemy Strategies Manual: signals on a bar's close, market = next open, stop / limit orders for the next bar, Reverse = 1. R = result ÷ initial risk (the stop, else 1 ATR). Gross, no costs. Not in this build (need data bars don't have): TICK divergence, dual-data, hand-drawn trendlines, Renko, the Fibonacci retrace strategies (the manual gives no rules), manual exits.</div></div>`;
    for (const b of bAl) b.innerHTML = html;
  };
  const POI_TYPES: MsnrType[] = ['V', 'A', 'QML', 'RBS', 'SBR', 'OCL', 'CE'];
  const renderAc = () => {
    if (!bAc.size) return;
    const c = S.alc ? acRes() : undefined;
    const st = c?.r.stats;
    const q = S.q;
    const recent = (c?.r.setups ?? []).slice(-10).reverse();
    const num = (k: keyof AlcParams, label: string) => `<label class="alx-row"><span>${esc(label)}</span><input type="number" step="any" data-ac="${k}" value="${q[k] as number}"></label>`;
    const chk = (k: keyof AlcParams, label: string) => `<label class="alx-row"><span>${esc(label)}</span><input type="checkbox" data-ac="${k}" ${q[k] ? 'checked' : ''}></label>`;
    const html = `<div class="alx-win">
<label class="alx-row"><span><input type="checkbox" data-ac="__on" ${S.alc ? 'checked' : ''}> Show on the chart</span><span><input type="checkbox" data-ac="__alerts" ${S.alerts ? 'checked' : ''}> Alerts</span></label>
${perfPanelSettingsHtml('alchemistSmc')}
<div class="alx-note">MSNR → SMC → LIT → ICT (p1, p50–51): HTF bias + premium / discount → HTF MSNR POI → LTF liquidity sweep → shift → entry with confirmation → SL in swept → target the opposite liquidity.</div>
<label class="alx-row"><span>HTF</span><select data-ac="htfMs">${TIMEFRAMES.map(([v, l]) => `<option value="${v}" ${v === q.htfMs ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
${chk('bias', 'HTF candle bias')}
${chk('premiumDiscount', 'Premium / discount (buys in discount only)')}
${num('drLen', 'Dealing range (HTF bars)')}
<div class="alx-row"><span>POIs</span><span>${POI_TYPES.map((t) => `<label class="alx-chip"><input type="checkbox" data-ac-poi="${t}" ${q.poiTypes.includes(t) ? 'checked' : ''}>${esc(MSNR_NAMES[t])}</label>`).join('')}</span></div>
<label class="alx-row"><span>Entry</span><select data-ac="entry">${(Object.keys(ALC_ENTRY_NAMES) as AlcEntry[]).map((k) => `<option value="${k}" ${k === q.entry ? 'selected' : ''}>${esc(ALC_ENTRY_NAMES[k])}</option>`).join('')}</select></label>
<label class="alx-row"><span>Target</span><select data-ac="target"><option value="liquidity" ${q.target === 'liquidity' ? 'selected' : ''}>Opposite liquidity (BSL / SSL / ERL)</option><option value="rr" ${q.target === 'rr' ? 'selected' : ''}>Fixed R:R</option></select></label>
${num('minRR', 'Minimum R:R (liquidity target)')}
${num('rr', 'Fixed R:R')}
${chk('killzone', 'ICT kill zones only (London 02–05, NY 07–10 New York time)')}
<details><summary class="alx-h">Tolerances (chosen; the book gives none)</summary>
${num('swing', 'LTF swing strength')}${num('htfPivot', 'HTF MSNR pivot')}${num('poiTol', 'POI touch tolerance (× ATR)')}${num('poiWindow', 'Bars after the POI for sweep + shift')}${num('sweepBars', 'Bars to reclaim the swept level')}${num('shiftWindow', 'Bars from sweep to shift')}${num('fillWindow', 'Limit valid (bars)')}${num('stopBuf', 'Stop buffer beyond the sweep (× ATR)')}${num('maxHold', 'Max bars in trade')}</details>
${
  st
    ? `<div class="alx-h">Results on ${c!.t.length} closed bars</div>
<div class="alx-grid"><span>Setups</span><b>${st.setups}</b><span>Filled</span><b>${st.filled}</b><span>Win rate</span><b>${fx(st.winRate, 1)} %</b><span>Average</span><b>${fR(st.avgR)}</b><span>Total</span><b>${fR(st.totalR)}</b><span>HTF POIs</span><b>${c!.r.levels.length}</b></div>
${c!.r.htf.length < 120 ? `<div class="alx-note"><b>Only ${c!.r.htf.length} HTF candles</b> in this chart's history, so there are few POIs and rare setups. Use a smaller HTF (e.g. 1h on a 5m / 15m chart) or load more history.</div>` : ''}
<table class="alx-t"><tr><th>Side</th><th>POI</th><th>Entry</th><th>SL</th><th>TP</th><th>Result</th></tr>${recent
        .map((s) => `<tr><td>${s.dir === 1 ? 'Buy' : 'Sell'}</td><td>${esc(MSNR_NAMES[s.poi.type])}</td><td>${fx(s.entry, 5)}</td><td>${fx(s.stop, 5)}</td><td>${s.targetKind} ${fx(s.target, 5)}</td><td class="${(s.r ?? 0) >= 0 ? 'alx-up' : 'alx-dn'}">${s.outcome === 'win' || s.outcome === 'loss' || s.outcome === 'timeout' ? fR(s.r) : s.outcome}</td></tr>`)
        .join('')}</table>`
    : `<div class="alx-note">${S.alc ? 'Connect a chart with at least 60 closed bars (an intraday timeframe below the HTF).' : 'Tick “Show on the chart” to run it on the current chart.'}</div>`
}
<div class="alx-note">The e-book gives no timeframes, tolerances, swing size, R:R or kill-zone hours; those are chosen here. Its only stop rule is "SL in swept"; entering at a raw POI without the sweep + shift is what it calls HIGH RISK. Not in the book, so not built: inducement, BPR / IFVG / BISI / breaker (listed only).</div></div>`;
    for (const b of bAc) b.innerHTML = html;
  };
  const onAl = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.al;
    if (!k) return;
    if (k === '__on') S.al = el.checked;
    else if (k === '__alerts') S.alerts = el.checked;
    else if (k === '__fam') S.fam = el.value as AlFamily;
    else {
      const cur = (S.p as unknown as Record<string, unknown>)[k];
      const v = el.type === 'checkbox' ? el.checked : typeof cur === 'number' ? Number(el.value) : el.value;
      if (typeof v === 'number' && !Number.isFinite(v)) return;
      (S.p as unknown as Record<string, unknown>)[k] = v;
    }
    save();
    alC = undefined;
    btnAl?.classList.toggle('alx-on', S.al);
    app.dirty = true;
    renderAl();
  };
  const onAc = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const poi = el.dataset.acPoi as MsnrType | undefined;
    if (poi) S.q.poiTypes = el.checked ? [...new Set([...S.q.poiTypes, poi])] : S.q.poiTypes.filter((t) => t !== poi);
    const k = el.dataset.ac;
    if (k === '__on') S.alc = el.checked;
    else if (k === '__alerts') S.alerts = el.checked;
    else if (k) {
      const cur = (S.q as unknown as Record<string, unknown>)[k];
      const v = el.type === 'checkbox' ? el.checked : typeof cur === 'number' ? Number(el.value) : el.value;
      if (typeof v === 'number' && !Number.isFinite(v)) return;
      (S.q as unknown as Record<string, unknown>)[k] = v;
    }
    save();
    acC = undefined;
    btnAc?.classList.toggle('alx-on', S.alc);
    app.dirty = true;
    renderAc();
  };

  if (!document.getElementById('alx-style')) {
    const stl = document.createElement('style');
    stl.id = 'alx-style';
    stl.textContent = `.alx-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:360px;max-width:560px}
.alx-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.alx-row input[type=number]{width:90px}
.alx-h{font-weight:700;margin-top:6px;cursor:pointer}
.alx-note{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.alx-book{font-style:normal;font-size:9px;color:#f2a93b;border:1px solid #f2a93b66;border-radius:3px;padding:0 3px}
.alx-chip{display:inline-flex;gap:3px;align-items:center;margin:0 6px 2px 0}
.alx-grid{display:grid;grid-template-columns:auto auto auto auto;gap:2px 10px}
.alx-grid span{color:var(--muted,#8a93a6)}
.alx-t{border-collapse:collapse;width:100%;font-size:11px}
.alx-t th,.alx-t td{padding:2px 5px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06)}
.alx-t th:first-child,.alx-t td:first-child{text-align:left}
.alx-up{color:#26a69a}.alx-dn{color:#ef5350}
.alx-on{background:#26a69a !important;color:#000 !important;border-radius:4px}`;
    document.head.append(stl);
  }
  const register = (key: string, title: string, set: Set<HTMLElement>, render: () => void, h: (e: Event) => void) =>
    document.dispatchEvent(
      new CustomEvent('trademax:mini-register', {
        detail: {
          key,
          title,
          build: (body: HTMLElement) => {
            set.add(body);
            render();
            body.addEventListener('change', h);
            return () => {
              set.delete(body);
              body.removeEventListener('change', h);
            };
          },
        },
      }),
    );
  register('alchemy-strategies', 'Trading Alchemy strategies', bAl, renderAl, onAl);
  register('alchemist-smc', 'Alchemist SMC (MSNR → SMC → LIT → ICT)', bAc, renderAc, onAc);
  const open = (key: string) => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key } }));

  // ── Ribbon: Indicators & Strategies → ALCHEMY ──
  let btnAl: HTMLButtonElement | null = null, btnAc: HTMLButtonElement | null = null;
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="alxStratBtn" title="Trading Alchemy manual strategies with their exit rules"><span>⚗</span>Alchemy strategies</button>' +
      '<button class="rbig" id="alxSmcBtn" title="Alchemist: MSNR POI, liquidity sweep, shift, entry to opposite liquidity"><span>🜍</span>Alchemist SMC</button>' +
      '<button class="rbig" id="alxSetBtn" title="Alchemy settings and results"><span>⚙️</span>Settings</button></div>' +
      '<div class="rcap">ALCHEMY</div>';
    pane.append(group);
    btnAl = group.querySelector('#alxStratBtn');
    btnAc = group.querySelector('#alxSmcBtn');
    // Right-click = that model's settings window (saved; shared with the chart and its alert scanner).
    btnAl?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open('alchemy-strategies');
    });
    btnAc?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open('alchemist-smc');
    });
    // Click = on (and open its window); click again = off.
    btnAl?.addEventListener('click', () => {
      S.al = !S.al;
      save();
      alC = undefined;
      app.dirty = true;
      btnAl?.classList.toggle('alx-on', S.al);
      renderAl();
      if (S.al) open('alchemy-strategies');
    });
    btnAc?.addEventListener('click', () => {
      S.alc = !S.alc;
      save();
      acC = undefined;
      app.dirty = true;
      btnAc?.classList.toggle('alx-on', S.alc);
      renderAc();
      if (S.alc) open('alchemist-smc');
    });
    group.querySelector('#alxSetBtn')?.addEventListener('click', () => {
      if (S.alc) open('alchemist-smc');
      if (S.al || !S.alc) open('alchemy-strategies');
    });
    btnAl?.classList.toggle('alx-on', S.al);
    btnAc?.classList.toggle('alx-on', S.alc);
  }
  // Performance panels (shared; × hides one, its title folds it).
  registerPerfPanel('alchemyStrategies', { label: 'Alchemy strategies', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  registerPerfPanel('alchemistSmc', { label: 'Alchemist SMC', defPos: 'Bottom Left', redraw: () => (app.dirty = true) });
  const prevP = chart.overlay;
  chart.overlay = (g, tr) => {
    prevP?.(g, tr);
    if (tr.priceBased) return;
    const al = S.al ? alRes() : undefined;
    if (al) {
      const f = AL_FAMILIES.find((x) => x.id === S.fam)!;
      drawPerfPanel(g, tr, 'alchemyStrategies', `ALCHEMY · ${f.name.toUpperCase()}`, perfStats(al.r.trades.filter((x) => !x.open).map((x) => ({ dir: x.dir, r: x.r }))), {
        dir: { bars: app.fp?.bars, t: al.t, trades: () => al.r.trades.map((x) => dirTrade(x.dir, x.i, x.entry, x.stop0, undefined, x.open ? undefined : x.exitI)) },
        visible: () => S.al,
        extra: [['FILLS', 'gross · next bar']],
      });
    }
    const ac = S.alc ? acRes() : undefined;
    if (ac) {
      const closed = ac.r.setups.filter((x) => (x.outcome === 'win' || x.outcome === 'loss' || x.outcome === 'timeout') && x.r !== undefined);
      drawPerfPanel(g, tr, 'alchemistSmc', 'ALCHEMIST SMC', perfStats(closed.map((x) => ({ dir: x.dir, r: x.r }))), {
        dir: { bars: app.fp?.bars, t: ac.t, trades: () => ac.r.setups.map((x) => dirTrade(x.dir, x.iFill, x.entry, x.stop, x.target, x.iExit, x.outcome === 'timeout')) },
        visible: () => S.alc,
        extra: [['SETUPS · FILLED', `${ac.r.stats.setups} · ${ac.r.stats.filled}`]],
      });
    }
  };
  registerChartLayer('alchemyStrategies', {
    label: 'Alchemy strategies',
    isOn: () => S.al,
    off: () => {
      S.al = false;
      save();
      btnAl?.classList.remove('alx-on');
      app.dirty = true;
      renderAl();
    },
  });
  registerChartLayer('alchemistSmc', {
    label: 'Alchemist SMC',
    isOn: () => S.alc,
    off: () => {
      S.alc = false;
      save();
      btnAc?.classList.remove('alx-on');
      app.dirty = true;
      renderAc();
    },
  });
  // The Report's ⚙ Inputs rewrote the saved settings (Alchemy strategies + Alchemist SMC): reload them and redraw both.
  onSettingsChanged(KEY, () => {
    Object.assign(S, load());
    alC = undefined;
    acC = undefined;
    btnAl?.classList.toggle('alx-on', S.al);
    btnAc?.classList.toggle('alx-on', S.alc);
    app.dirty = true;
    renderAl();
    renderAc();
  });
}
