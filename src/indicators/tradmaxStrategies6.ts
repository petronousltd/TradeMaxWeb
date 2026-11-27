/**
 * TradMax strategies, set 6: two more trend-family designs (volatility compression release, swing structure). Same
 * contract as sets 1–5: each `evalBar` drives the signals and the rules checker from closed candles only.
 */
import { atrOf, emaOf, smaOf, stdevOf, priorHigh, priorLow, type TmCheck, type TmDraw, type TmEval, type TmField, type TmSignal, type TmStrategy, type TmTrade } from './tradmaxCore';

const H = 3_600_000;
const D = 24 * H;
type Dirs = 'both' | 'long' | 'short';
const allow = (dirs: Dirs, d: 1 | -1) => dirs === 'both' || (dirs === 'long' ? d === 1 : d === -1);
const DIRS_FIELD: TmField = {
  k: 'dirs',
  label: 'Sides',
  type: 'select',
  opts: [
    ['both', 'Long and short'],
    ['long', 'Long only'],
    ['short', 'Short only'],
  ],
};
const f = (v: number) => (!Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Number(v.toPrecision(5)).toString());
const ck = (n: number, ok: boolean | undefined, text: string): TmCheck => ({ mark: ok === true ? '✓' : ok === false ? '✗' : '…', text: `${'①②③④⑤⑥⑦⑧'[n - 1]} ${text}` });
const stageOf = (c: TmCheck[]) => {
  let n = 0;
  for (const x of c) {
    if (x.mark !== '✓') break;
    n++;
  }
  return n;
};

// ═════════════════ SWING — Squeeze Release ═════════════════
export interface SqzP {
  len: number;
  bbK: number;
  kcK: number;
  minSq: number;
  trendLen: number;
  atrLen: number;
  stopAtr: number;
  trailAtr: number;
  maxHold: number;
  dirs: Dirs;
}
export const SQZ: TmStrategy<SqzP> = {
  id: 'tm-sqz',
  name: 'Squeeze Release',
  style: 'Swing trading',
  idea: 'When the statistical band of price (Bollinger) shrinks inside its volatility envelope (Keltner), the market is coiling: realised volatility is far below its own normal range. The release — the bands expanding back out — is the energy coming out. Take it only in the trend’s direction and only when momentum is building that way, then trail the move.',
  rules: [
    'Squeeze: the Bollinger band sat inside the Keltner channel for N candles',
    'Release: the band expands back outside the channel',
    'Momentum: price beyond its mean and accelerating the same way',
    'Trend agrees: the long EMA points the same way',
    'Enter at the close · stop in ATR · trail',
  ],
  defaultTf: D,
  tfs: [H, 4 * H, D],
  defaults: { len: 20, bbK: 2, kcK: 1.2, minSq: 3, trendLen: 200, atrLen: 20, stopAtr: 2, trailAtr: 2, maxHold: 300, dirs: 'both' },
  fields: [
    { k: 'len', label: '1 · Band / channel length', type: 'num', min: 5, max: 200, step: 1 },
    { k: 'bbK', label: '1 · Bollinger width (× σ)', type: 'num', min: 0.5, max: 4, step: 0.1 },
    { k: 'kcK', label: '1 · Keltner width (× ATR)', type: 'num', min: 0.5, max: 4, step: 0.1 },
    { k: 'minSq', label: '1 · Squeeze at least (candles)', type: 'num', min: 1, max: 100, step: 1 },
    { k: 'trendLen', label: '4 · Trend EMA', type: 'num', min: 10, max: 500, step: 1 },
    { k: 'atrLen', label: 'ATR length', type: 'num', min: 5, max: 200, step: 1 },
    { k: 'stopAtr', label: '5 · Stop (× ATR)', type: 'num', min: 0.5, max: 10, step: 0.25 },
    { k: 'trailAtr', label: '5 · Trail (× ATR)', type: 'num', min: 0.5, max: 15, step: 0.25 },
    { k: 'maxHold', label: 'Close after (bars)', type: 'num', min: 5, max: 5000, step: 5 },
    DIRS_FIELD,
  ],
  warm: (p) => Math.max(p.len, p.trendLen, p.atrLen) + p.minSq + 6,
  prepare: (bars, p) => {
    const c0 = bars.map((b) => b.c);
    const mid = smaOf(c0, p.len);
    const sd = stdevOf(c0, p.len);
    const kmid = emaOf(c0, p.len);
    const katr = atrOf(bars, p.len);
    const atr = atrOf(bars, p.atrLen);
    const trend = emaOf(c0, p.trendLen);
    const inSq = bars.map((_, i) => Number.isFinite(sd[i]) && mid[i] + p.bbK * sd[i] < kmid[i] + p.kcK * katr[i] && mid[i] - p.bbK * sd[i] > kmid[i] - p.kcK * katr[i]);
    // Momentum (TTM-style): the close against the average of the channel middle (last `len` bars incl. this one) and the mean.
    const mom = bars.map((b, i) => (i >= p.len ? b.c - ((priorHigh(bars, i + 1, p.len) + priorLow(bars, i + 1, p.len)) / 2 + mid[i]) / 2 : NaN));
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      let run = 0;
      for (let k = i - 1; k >= 0 && inSq[k]; k--) run++;
      const sq = run >= p.minSq;
      const c: TmCheck[] = [ck(1, sq ? true : undefined, inSq[i] ? `In a squeeze (${run + 1} candles)` : `Squeeze before: ${run} candles (need ${p.minSq})`)];
      const rel = sq && !inSq[i];
      c.push(ck(2, !sq ? undefined : rel ? true : undefined, rel ? 'Released: the bands expanded out' : 'Still squeezed'));
      const d: 1 | -1 | 0 = mom[i] > 0 && mom[i] > mom[i - 1] ? 1 : mom[i] < 0 && mom[i] < mom[i - 1] ? -1 : 0;
      c.push(ck(3, !rel ? undefined : d ? true : false, d ? `Momentum building ${d === 1 ? 'UP' : 'DOWN'}` : 'No building momentum'));
      const tr = d !== 0 && (b.c - trend[i]) * d > 0 && (trend[i] - trend[i - 5]) * d > 0;
      c.push(ck(4, !(rel && d) ? undefined : tr, tr ? `With the ${p.trendLen} EMA` : `Against the ${p.trendLen} EMA → skip`));
      let signal: TmSignal | undefined;
      if (rel && d && tr && allow(p.dirs, d)) signal = { dir: d, stop: b.c - d * p.stopAtr * atr[i], maxHold: p.maxHold, trail: { mult: p.trailAtr, atr }, tag: 'Squeeze release' };
      c.push(ck(5, signal ? true : undefined, signal ? `${d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} · trail ${p.trailAtr} ATR` : 'Entry at the close'));
      return { dir: d, stage: stageOf(c), checks: c, signal };
    };
    return {
      evalBar,
      plots: [
        { name: `Trend EMA ${p.trendLen}`, values: trend, color: '#ffffff' },
        { name: 'Band middle', values: mid, color: '#ffb74d', dash: true },
      ],
    };
  },
};

// ═════════════════ TREND — Market Structure Swing ═════════════════
export interface MssP {
  k: number;
  atrLen: number;
  stopBuf: number;
  trailAtr: number;
  maxHold: number;
  dirs: Dirs;
}
interface Piv {
  i: number;
  p: number;
  conf: number;
}
export const MSS: TmStrategy<MssP> = {
  id: 'tm-mss',
  name: 'Market Structure Swing',
  style: 'Trend trading',
  idea: 'The oldest definition of a trend: higher highs and higher lows (lower lows and lower highs down). Swing points are confirmed only after k candles each side, so the structure is never repainted. When the structure is a clean uptrend, the close above the last swing high is the trend continuing — buy it with the stop under the last swing low, and trail.',
  rules: [
    'Higher highs: the last confirmed swing high above the one before (downtrend: lower)',
    'Higher lows: the last confirmed swing low above the one before (downtrend: lower)',
    'Break: a fresh close beyond the last swing high (low)',
    'Enter at the close · stop beyond the last swing low (high) · trail',
  ],
  defaultTf: 4 * H,
  tfs: [H, 4 * H, D],
  defaults: { k: 3, atrLen: 20, stopBuf: 0.5, trailAtr: 5, maxHold: 300, dirs: 'both' },
  fields: [
    { k: 'k', label: '1–2 · Swing point: candles each side', type: 'num', min: 1, max: 20, step: 1 },
    { k: 'atrLen', label: 'ATR length', type: 'num', min: 5, max: 200, step: 1 },
    { k: 'stopBuf', label: '4 · Stop beyond the swing (× ATR)', type: 'num', min: 0, max: 3, step: 0.05 },
    { k: 'trailAtr', label: '4 · Trail (× ATR)', type: 'num', min: 0.5, max: 15, step: 0.25 },
    { k: 'maxHold', label: 'Close after (bars)', type: 'num', min: 5, max: 5000, step: 5 },
    DIRS_FIELD,
  ],
  warm: (p) => Math.max(p.atrLen, 6 * p.k) + 2,
  prepare: (bars, p) => {
    const atr = atrOf(bars, p.atrLen);
    const highs: Piv[] = [];
    const lows: Piv[] = [];
    for (let j = p.k; j + p.k < bars.length; j++) {
      let ph = true;
      let pl = true;
      for (let q = j - p.k; q <= j + p.k && (ph || pl); q++) {
        if (q === j) continue;
        if (bars[q].h >= bars[j].h) ph = false;
        if (bars[q].l <= bars[j].l) pl = false;
      }
      if (ph) highs.push({ i: j, p: bars[j].h, conf: j + p.k });
      if (pl) lows.push({ i: j, p: bars[j].l, conf: j + p.k });
    }
    const lastTwo = (list: Piv[], i: number) => {
      let n = list.length - 1;
      while (n >= 0 && list[n].conf > i) n--;
      return n >= 1 ? [list[n - 1], list[n]] : undefined;
    };
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const H2 = lastTwo(highs, i);
      const L2 = lastTwo(lows, i);
      const c: TmCheck[] = [];
      if (!H2 || !L2) {
        c.push(ck(1, undefined, 'Waiting for two confirmed swing highs and lows'));
        return { dir: 0, stage: 0, checks: c };
      }
      const hh = H2[1].p > H2[0].p;
      const lh = H2[1].p < H2[0].p;
      const hl = L2[1].p > L2[0].p;
      const ll = L2[1].p < L2[0].p;
      const d: 1 | -1 | 0 = hh && hl ? 1 : lh && ll ? -1 : 0;
      c.push(ck(1, d !== 0 ? true : undefined, `Swing highs ${f(H2[0].p)} → ${f(H2[1].p)} (${hh ? 'higher' : lh ? 'lower' : 'equal'})`));
      c.push(
        ck(2, d !== 0 ? true : undefined, `Swing lows ${f(L2[0].p)} → ${f(L2[1].p)} (${hl ? 'higher' : ll ? 'lower' : 'equal'})${d ? ` → ${d === 1 ? 'UP' : 'DOWN'}trend` : ' → no clean structure'}`),
      );
      if (!d) return { dir: 0, stage: 0, checks: c };
      const lvl = d === 1 ? H2[1].p : L2[1].p;
      const brk = (b.c - lvl) * d > 0 && (bars[i - 1].c - lvl) * d <= 0;
      c.push(ck(3, brk ? true : undefined, brk ? `Broke the last swing ${d === 1 ? 'high' : 'low'} ${f(lvl)}` : `Waiting for a close beyond ${f(lvl)}`));
      let signal: TmSignal | undefined;
      if (brk && allow(p.dirs, d)) signal = { dir: d, stop: (d === 1 ? L2[1].p : H2[1].p) - d * p.stopBuf * atr[i], maxHold: p.maxHold, trail: { mult: p.trailAtr, atr }, tag: 'Structure break' };
      c.push(ck(4, signal ? true : undefined, signal ? `${d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} · trail ${p.trailAtr} ATR` : 'Entry at the close'));
      return { dir: d, stage: stageOf(c), checks: c, signal };
    };
    const draw = (t: TmTrade): TmDraw[] => {
      const H2 = lastTwo(highs, t.i);
      const L2 = lastTwo(lows, t.i);
      if (!H2 || !L2) return [];
      const opp = t.dir === 1 ? L2 : H2;
      return [
        { k: 'line', i0: (t.dir === 1 ? H2 : L2)[0].i, i1: t.i, p: t.dir === 1 ? H2[1].p : L2[1].p, tone: 'key', label: t.dir === 1 ? 'Last swing high' : 'Last swing low' },
        { k: 'line', i0: opp[1].i, i1: t.i, p: opp[1].p, tone: 'info', label: t.dir === 1 ? 'Last swing low' : 'Last swing high', dash: true },
      ];
    };
    return { evalBar, draw };
  },
};

export const TM_STRATEGIES_6 = [SQZ, MSS];
void D;
