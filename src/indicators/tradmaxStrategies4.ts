/**
 * TradMax strategies, set 4: built on the effect the real-data research found strongest — persistent longer-term trend
 * (see src/indicators/tradmaxResearch.ts). Same contract as sets 1–3. Nothing here trades.
 */
import { atrOf, emaOf, priorHigh, priorLow, type TmCheck, type TmEval, type TmField, type TmSignal, type TmStrategy } from './tradmaxCore';
import { kalmanTrend } from './tradmaxStrategies3';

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
const x2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : '—');
const ck = (n: number, ok: boolean | undefined, text: string): TmCheck => ({ mark: ok === true ? '✓' : ok === false ? '✗' : '…', text: `${'①②③④⑤⑥⑦⑧'[n - 1]} ${text}` });
const stageOf = (c: TmCheck[]) => {
  let n = 0;
  for (const x of c) {
    if (x.mark !== '✓') break;
    n++;
  }
  return n;
};
const sgn = (v: number): 1 | -1 | 0 => (v > 0 ? 1 : v < 0 ? -1 : 0);
/** The three-horizon momentum vote (−3…+3) per bar; NaN before the longest horizon. */
const voteOf = (c: readonly number[], ls: number[]) => {
  const L = Math.max(...ls);
  return c.map((x, i) => (i < L ? NaN : ls.reduce((a, l) => a + Math.sign(x - c[i - l]), 0)));
};

// ═════════════════ ALGORITHMIC — Trend Ensemble ═════════════════
export interface TenP {
  ch: number;
  l1: number;
  l2: number;
  l3: number;
  track: number;
  exitAt: number;
  atrLen: number;
  stopAtr: number;
  dirs: Dirs;
}
export const TEN: TmStrategy<TenP> = {
  id: 'tm-ten',
  name: 'Trend Ensemble',
  style: 'Algorithmic',
  idea: 'Three independent trend detectors, each measuring trend a different way: where price sits in its channel (structure), the three-horizon momentum vote (returns), and the Kalman filter’s slope (state estimation). Each alone is noisy; when all three agree the trend is real far more often. Enter on a fresh full agreement, stay while the agreement holds, leave when the ensemble breaks.',
  rules: [
    'Structure: price above (below) the middle of the channel',
    'Momentum: the three-horizon vote points the same way',
    'State: the Kalman slope points the same way',
    'All three agree (a fresh agreement)',
    'Enter at the close · stop in ATR · exit when the agreement breaks',
  ],
  defaultTf: D,
  tfs: [H, 4 * H, D],
  defaults: { ch: 20, l1: 20, l2: 60, l3: 120, track: 0.005, exitAt: 1, atrLen: 20, stopAtr: 3, dirs: 'both' },
  fields: [
    { k: 'ch', label: '1 · Channel (bars)', type: 'num', min: 10, max: 400, step: 1 },
    { k: 'l1', label: '2 · Short horizon (bars)', type: 'num', min: 5, max: 100, step: 1 },
    { k: 'l2', label: '2 · Medium horizon (bars)', type: 'num', min: 20, max: 250, step: 1 },
    { k: 'l3', label: '2 · Long horizon (bars)', type: 'num', min: 40, max: 500, step: 1 },
    { k: 'track', label: '3 · Kalman tracking index λ', type: 'num', min: 0.001, max: 1, step: 0.001 },
    { k: 'exitAt', label: '5 · Exit when the score (the trade’s way) is at most', type: 'num', min: -3, max: 2, step: 1 },
    { k: 'atrLen', label: 'ATR length', type: 'num', min: 5, max: 200, step: 1 },
    { k: 'stopAtr', label: '5 · Stop (× ATR)', type: 'num', min: 1, max: 15, step: 0.5 },
    DIRS_FIELD,
  ],
  warm: (p) => Math.max(p.ch, p.l1, p.l2, p.l3, 50) + 2,
  prepare: (bars, p) => {
    const c0 = bars.map((b) => b.c);
    const vote = voteOf(c0, [p.l1, p.l2, p.l3]);
    const { slope } = kalmanTrend(c0, p.track);
    const atr = atrOf(bars, p.atrLen);
    const mid = bars.map((_, i) => (i >= p.ch ? (priorHigh(bars, i, p.ch) + priorLow(bars, i, p.ch)) / 2 : NaN));
    const L = Math.max(p.ch, p.l1, p.l2, p.l3);
    const parts = (i: number) => [sgn(c0[i] - mid[i]), sgn(vote[i]), sgn(slope[i])];
    const score = bars.map((_, i) => (i >= L ? parts(i).reduce<number>((a, b) => a + b, 0) : NaN));
    const exLong = score.map((s, i) => (s <= p.exitAt ? bars[i].c * 10 : NaN));
    const exShort = score.map((s) => (-s <= p.exitAt ? 0 : NaN));
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const [a1, a2, a3] = parts(i);
      const lead = sgn(a1 + a2 + a3);
      const word = (x: number) => (x > 0 ? 'UP' : x < 0 ? 'DOWN' : 'flat');
      const c: TmCheck[] = [
        ck(1, lead !== 0 && a1 === lead ? true : undefined, `Structure ${word(a1)}: price ${a1 > 0 ? 'above' : 'below'} the ${p.ch}-bar channel middle ${f(mid[i])}`),
        ck(2, lead !== 0 && a2 === lead ? true : undefined, `Momentum ${word(a2)}: vote ${vote[i] > 0 ? '+' : ''}${vote[i]}`),
        ck(3, lead !== 0 && a3 === lead ? true : undefined, `Kalman slope ${word(a3)}`),
      ];
      const full = Math.abs(score[i]) === 3;
      const fresh = full && Math.abs(score[i - 1]) !== 3;
      c.push(ck(4, full ? true : undefined, full ? `All three ${word(lead)}${fresh ? ' — fresh agreement' : ' (agreed earlier)'}` : `Score ${score[i] > 0 ? '+' : ''}${score[i]}: waiting for ±3`));
      let signal: TmSignal | undefined;
      if (fresh && lead && allow(p.dirs, lead)) signal = { dir: lead, stop: b.c - lead * p.stopAtr * atr[i], maxHold: 5000, exitLine: lead === 1 ? exLong : exShort, tag: 'Ensemble' };
      c.push(
        ck(
          5,
          signal ? true : undefined,
          signal ? `${lead === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} · exit when the score is ≤ ${p.exitAt}` : 'Entry at the close · exit when the agreement breaks',
        ),
      );
      return { dir: lead, stage: stageOf(c), checks: c, signal };
    };
    return { evalBar, plots: [{ name: `Channel middle ${p.ch}`, values: mid, color: '#90a4ae', dash: true }] };
  },
};

// ═════════════════ SWING — Range-Expansion Momentum ═════════════════
export interface RemP {
  emaLen: number;
  slopeN: number;
  atrLen: number;
  expand: number;
  closeTop: number;
  brk: number;
  stopBuf: number;
  trailAtr: number;
  hold: number;
  dirs: Dirs;
}
export const REM: TmStrategy<RemP> = {
  id: 'tm-rem',
  name: 'Range-Expansion Momentum',
  style: 'Swing trading',
  idea: 'Large players cannot hide when they are in a hurry: a candle much larger than normal, closing at its extreme and breaking a multi-candle high in the direction of the trend, is urgency. Urgent buying rarely ends in one candle. Join at the close, stop beyond the expansion candle, trail it and give it a fixed number of candles to work.',
  rules: [
    'Trend: close beyond the EMA, the EMA sloping the same way',
    'Expansion: the candle’s range ≥ k × ATR',
    'Strength: closes in the top (bottom) part of its range',
    'Breakout: the close beyond the N-bar high (low)',
    'Enter at the close · stop beyond the candle · trail · time exit',
  ],
  defaultTf: 4 * H,
  tfs: [H, 4 * H, D],
  defaults: { emaLen: 100, slopeN: 10, atrLen: 20, expand: 1.6, closeTop: 0.6, brk: 20, stopBuf: 0.1, trailAtr: 3, hold: 40, dirs: 'both' },
  fields: [
    { k: 'emaLen', label: '1 · Trend EMA', type: 'num', min: 10, max: 400, step: 1 },
    { k: 'slopeN', label: '1 · Slope over (bars)', type: 'num', min: 1, max: 100, step: 1 },
    { k: 'expand', label: '2 · Range at least (× ATR)', type: 'num', min: 0.5, max: 5, step: 0.1 },
    { k: 'closeTop', label: '3 · Closes in the top (fraction of the range)', type: 'num', min: 0.5, max: 1, step: 0.05 },
    { k: 'brk', label: '4 · Breakout of the last (bars)', type: 'num', min: 2, max: 200, step: 1 },
    { k: 'atrLen', label: 'ATR length', type: 'num', min: 5, max: 200, step: 1 },
    { k: 'stopBuf', label: '5 · Stop beyond the candle (× ATR)', type: 'num', min: 0, max: 3, step: 0.05 },
    { k: 'trailAtr', label: '5 · Trail (× ATR; 0 = off)', type: 'num', min: 0, max: 15, step: 0.25 },
    { k: 'hold', label: '5 · Close after (bars)', type: 'num', min: 1, max: 500, step: 1 },
    DIRS_FIELD,
  ],
  warm: (p) => Math.max(p.emaLen + p.slopeN, p.atrLen, p.brk) + 2,
  prepare: (bars, p) => {
    const ema = emaOf(
      bars.map((b) => b.c),
      p.emaLen,
    );
    const atr = atrOf(bars, p.atrLen);
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const d: 1 | -1 | 0 = b.c > ema[i] && ema[i] > ema[i - p.slopeN] ? 1 : b.c < ema[i] && ema[i] < ema[i - p.slopeN] ? -1 : 0;
      const c: TmCheck[] = [ck(1, d ? true : undefined, d ? `${d === 1 ? 'Up' : 'Down'}trend (EMA ${p.emaLen})` : 'No trend')];
      if (!d) return { dir: 0, stage: 0, checks: c };
      const rng = b.h - b.l;
      const big = rng >= p.expand * atr[i - 1];
      c.push(ck(2, big ? true : undefined, `Range ${x2(rng / atr[i - 1])}× ATR (need ${p.expand})`));
      const pos = rng > 0 ? (d === 1 ? (b.c - b.l) / rng : (b.h - b.c) / rng) : 0;
      const strong = big && pos >= p.closeTop;
      c.push(ck(3, !big ? undefined : strong, `Closed at ${Math.round(pos * 100)} % of the candle toward the trend (need ${Math.round(p.closeTop * 100)} %)`));
      const lvl = d === 1 ? priorHigh(bars, i, p.brk) : priorLow(bars, i, p.brk);
      const brk = strong && (b.c - lvl) * d > 0;
      c.push(ck(4, !strong ? undefined : brk, brk ? `Closed beyond the ${p.brk}-bar ${d === 1 ? 'high' : 'low'} ${f(lvl)}` : `Inside the ${p.brk}-bar range (${f(lvl)})`));
      let signal: TmSignal | undefined;
      if (brk && allow(p.dirs, d))
        signal = { dir: d, stop: (d === 1 ? b.l : b.h) - d * p.stopBuf * atr[i], maxHold: p.hold, trail: p.trailAtr > 0 ? { mult: p.trailAtr, atr } : undefined, tag: 'Expansion' };
      c.push(ck(5, signal ? true : undefined, signal ? `${d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} · out after ${p.hold} candles` : 'Entry at the close'));
      return { dir: d, stage: stageOf(c), checks: c, signal };
    };
    return { evalBar, plots: [{ name: `EMA ${p.emaLen}`, values: ema, color: '#ffffff' }] };
  },
};

// ═════════════════ SWING — Momentum Pullback ═════════════════
export interface MpsP {
  l1: number;
  l2: number;
  l3: number;
  dip: number;
  atrLen: number;
  stopAtr: number;
  hold: number;
  dirs: Dirs;
}
export const MPS: TmStrategy<MpsP> = {
  id: 'tm-mps',
  name: 'Momentum Pullback',
  style: 'Swing trading',
  idea: 'Inside a strong multi-horizon trend, short-term weakness is the cheapest entry: a close at the lowest level of the last few candles while every momentum horizon is still up is a dip, not a top. Buy it, and take the profit on the first strong close (beyond the previous candle) — the snap-back is fast, so the holding time is short.',
  rules: [
    'Strong trend: all three momentum horizons agree',
    'Dip: the lowest (highest) close of the last N candles',
    'Enter at the close · stop in ATR',
    'Exit on the first close beyond the previous candle (or time)',
  ],
  defaultTf: D,
  tfs: [H, 4 * H, D],
  defaults: { l1: 10, l2: 60, l3: 120, dip: 3, atrLen: 20, stopAtr: 5, hold: 10, dirs: 'both' },
  fields: [
    { k: 'l1', label: '1 · Short horizon (bars)', type: 'num', min: 5, max: 100, step: 1 },
    { k: 'l2', label: '1 · Medium horizon (bars)', type: 'num', min: 20, max: 250, step: 1 },
    { k: 'l3', label: '1 · Long horizon (bars)', type: 'num', min: 40, max: 500, step: 1 },
    { k: 'dip', label: '2 · Lowest close of the last (candles)', type: 'num', min: 2, max: 20, step: 1 },
    { k: 'atrLen', label: 'ATR length', type: 'num', min: 5, max: 200, step: 1 },
    { k: 'stopAtr', label: '3 · Stop (× ATR)', type: 'num', min: 0.5, max: 10, step: 0.25 },
    { k: 'hold', label: '4 · Close after (bars)', type: 'num', min: 1, max: 200, step: 1 },
    DIRS_FIELD,
  ],
  warm: (p) => Math.max(p.l1, p.l2, p.l3) + p.dip + 2,
  prepare: (bars, p) => {
    const c0 = bars.map((b) => b.c);
    const vote = voteOf(c0, [p.l1, p.l2, p.l3]);
    const atr = atrOf(bars, p.atrLen);
    const upLine = bars.map((_, i) => (i ? bars[i - 1].h : NaN));
    const dnLine = bars.map((_, i) => (i ? bars[i - 1].l : NaN));
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const d: 1 | -1 | 0 = vote[i] === 3 ? 1 : vote[i] === -3 ? -1 : 0;
      const c: TmCheck[] = [ck(1, d ? true : undefined, d ? `All three horizons ${d === 1 ? 'UP' : 'DOWN'}` : `Vote ${vote[i] > 0 ? '+' : ''}${vote[i]}: no strong trend`)];
      if (!d) return { dir: 0, stage: 0, checks: c };
      let ext = true;
      for (let k = i - p.dip + 1; k < i && ext; k++) ext = d === 1 ? b.c < c0[k] : b.c > c0[k];
      c.push(ck(2, ext ? true : undefined, ext ? `Dip: the ${d === 1 ? 'lowest' : 'highest'} close of ${p.dip} candles` : `Waiting for a ${p.dip}-candle ${d === 1 ? 'low' : 'high'} close`));
      let signal: TmSignal | undefined;
      if (ext && allow(p.dirs, d)) signal = { dir: d, stop: b.c - d * p.stopAtr * atr[i], maxHold: p.hold, takeLine: d === 1 ? upLine : dnLine, tag: 'Momentum dip' };
      c.push(ck(3, signal ? true : undefined, signal ? `${d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)}` : 'Entry at the close'));
      c.push(ck(4, signal ? true : undefined, `Exit on the first close ${d === 1 ? 'above the previous high' : 'below the previous low'} · or after ${p.hold} candles`));
      return { dir: d, stage: stageOf(c), checks: c, signal };
    };
    return { evalBar };
  },
};

export const TM_STRATEGIES_4 = [TEN, REM, MPS];
