/**
 * Candle Pressure Flip — reversal engine (TradeMax implementation of the idea behind trade_w_samet's
 * "Candle Pressure Flip Engine" TradingView script).
 *
 * A flip needs, on one closed bar:
 *   1. Exhaustion — over the last `lookback` bars price moved ≥ minMoveAtr × ATR against the flip, with at least
 *      `minDirBars` bars closing in that direction.
 *   2. Rejection — a wick of ≥ minWickPct % of the range on the flip side (lower wick for bullish, upper for bearish),
 *      a close in the outer `closePct` % of the range, a body of ≥ minBodyPct % and a candle in the flip direction.
 *   3. Volume burst (optional) — volume ≥ volMult × SMA(volume, volLen).
 *   4. Momentum flip (optional) — RSI turning in the flip direction vs `rsiTurn` bars ago and not already extended
 *      (≤ buyRsiMax for bullish, ≥ sellRsiMin for bearish).
 *   5. A 0–100 score (exhaustion 25, direction 10, wick 20, close 15, body 10, volume 10, momentum 10) ≥ minScore.
 * The mode shifts the thresholds (Aggressive: move ×0.85, wick −8, score −8; Conservative: ×1.25, +8, +8).
 *
 * Trade plan: entry at the close, stop by ATR × atrMult (default 4), the signal wick (+ buffer) or the wider of both
 * (hybrid); one target at entry ± risk × RR. A trade is resolved from the NEXT bar on; if the stop and the target are
 * touched on the same bar the stop counts first (configurable). One trade at a time and a cooldown are optional.
 *
 * Auto best: a background grid (3 moves × 3 wicks × 3 scores × 3 RRs = 81, or 27 at the base RR) runs its own virtual
 * trades; once a combination has ≥ optMinTrades closed trades, the best one so far (most wins, or best win rate)
 * drives the live signals. Every decision uses only bars and results known at that bar — no look-ahead — but the
 * selection still favours what happened to work recently, so treat it as adaptive, not as proof of an edge.
 *
 * Spine: EMA(close, spineLen) with five echo bands each side spaced spineSpacing × ATR, widened with pressure intensity.
 */

export interface PfBar {
  /** Bar open time, ms. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export type PfMode = 'aggressive' | 'balanced' | 'conservative';

export interface PfParams {
  mode: PfMode;
  oneTrade: boolean;
  cooldown: number;
  lookback: number;
  minMoveAtr: number;
  minDirBars: number;
  minBodyPct: number;
  minWickPct: number;
  closePct: number;
  minScore: number;
  useVolume: boolean;
  volLen: number;
  volMult: number;
  useRsi: boolean;
  rsiLen: number;
  rsiTurn: number;
  buyRsiMax: number;
  sellRsiMin: number;
  rr: number;
  slMode: 'atr' | 'wick' | 'hybrid';
  atrLen: number;
  atrMult: number;
  bufTicks: number;
  tick: number;
  sameBar: 'sl' | 'tp';
  optimizer: boolean;
  autoBest: boolean;
  grid: 'light' | 'full';
  rank: 'wins' | 'winrate';
  optMinTrades: number;
  spineLen: number;
  spineSpacing: number;
  adaptiveSpread: boolean;
}

export const DEFAULT_PF: PfParams = {
  mode: 'balanced',
  oneTrade: true,
  cooldown: 8,
  lookback: 8,
  minMoveAtr: 1.2,
  minDirBars: 4,
  minBodyPct: 30,
  minWickPct: 35,
  closePct: 65,
  minScore: 62,
  useVolume: true,
  volLen: 20,
  volMult: 1.1,
  useRsi: true,
  rsiLen: 14,
  rsiTurn: 2,
  buyRsiMax: 58,
  sellRsiMin: 42,
  rr: 2,
  slMode: 'atr',
  atrLen: 14,
  atrMult: 4,
  bufTicks: 2,
  tick: 0.01,
  sameBar: 'sl',
  optimizer: true,
  autoBest: true,
  grid: 'full',
  rank: 'wins',
  optMinTrades: 10,
  spineLen: 8,
  spineSpacing: 0.045,
  adaptiveSpread: true,
};

export interface PfSignal {
  /** Bar index of the signal (closed bar). */
  i: number;
  t: number;
  dir: 1 | -1;
  score: number;
  entry: number;
  sl: number;
  tp: number;
  rr: number;
  /** The auto-best combination drove this signal. */
  auto: boolean;
}

export interface PfTrade extends PfSignal {
  result: 'win' | 'loss' | 'open';
  exitI?: number;
  exitT?: number;
}

export interface PfCombo {
  moveAtr: number;
  wickPct: number;
  score: number;
  rr: number;
  wins: number;
  losses: number;
}

export interface PfResult {
  trades: PfTrade[];
  stats: { trades: number; wins: number; losses: number; netR: number; winRate: number };
  /** Best combination at the last bar (undefined until one qualifies). */
  best?: PfCombo;
  autoReady: boolean;
  combos: PfCombo[];
  /** EMA spine and echo unit (price) per bar; NaN before warm-up. */
  spine: number[];
  echo: number[];
  /** Buy / sell score of the last bar with the live thresholds. */
  lastBuyScore: number;
  lastSellScore: number;
}

const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));

/** Wilder RMA (Pine ta.rma); NaN until `len` values are seen. */
function rma(src: number[], len: number): number[] {
  const out = new Array<number>(src.length).fill(NaN);
  let sum = 0;
  let prev = NaN;
  for (let i = 0; i < src.length; i++) {
    if (i < len) {
      sum += src[i];
      if (i === len - 1) out[i] = prev = sum / len;
    } else out[i] = prev = (prev * (len - 1) + src[i]) / len;
  }
  return out;
}

function atrOf(b: readonly PfBar[], len: number): number[] {
  const tr = b.map((x, i) => (i === 0 ? x.h - x.l : Math.max(x.h - x.l, Math.abs(x.h - b[i - 1].c), Math.abs(x.l - b[i - 1].c))));
  return rma(tr, len);
}

function rsiOf(c: number[], len: number): number[] {
  const up: number[] = [];
  const dn: number[] = [];
  for (let i = 1; i < c.length; i++) {
    up.push(Math.max(0, c[i] - c[i - 1]));
    dn.push(Math.max(0, c[i - 1] - c[i]));
  }
  const ru = rma(up, len);
  const rd = rma(dn, len);
  return [NaN, ...ru.map((u, i) => (rd[i] === 0 ? 100 : u === 0 ? 0 : 100 - 100 / (1 + u / rd[i])))];
}

function smaOf(src: number[], len: number): number[] {
  const out = new Array<number>(src.length).fill(NaN);
  let sum = 0;
  for (let i = 0; i < src.length; i++) {
    sum += src[i];
    if (i >= len) sum -= src[i - len];
    if (i >= len - 1) out[i] = sum / len;
  }
  return out;
}

function emaOf(src: number[], len: number): number[] {
  const out = new Array<number>(src.length).fill(NaN);
  const k = 2 / (len + 1);
  let prev = NaN;
  for (let i = 0; i < src.length; i++) {
    prev = Number.isNaN(prev) ? src[i] : src[i] * k + prev * (1 - k);
    if (i >= len - 1) out[i] = prev;
  }
  return out;
}

const modeMove = (m: PfMode) => (m === 'aggressive' ? 0.85 : m === 'conservative' ? 1.25 : 1);
const modeAdj = (m: PfMode) => (m === 'aggressive' ? -8 : m === 'conservative' ? 8 : 0);

interface Virtual {
  combo: PfCombo;
  active: boolean;
  dir: 1 | -1;
  sl: number;
  tp: number;
  start: number;
  lastSig: number;
}

export function runPressureFlip(bars: readonly PfBar[], params: Partial<PfParams> = {}): PfResult {
  const p: PfParams = { ...DEFAULT_PF, ...params };
  const n = bars.length;
  const c = bars.map((b) => b.c);
  const atr = atrOf(bars, p.atrLen);
  const rsi = rsiOf(c, p.rsiLen);
  const avgVol = smaOf(bars.map((b) => b.v), p.volLen);
  const reqMove = p.minMoveAtr * modeMove(p.mode);
  const reqWick = clamp(p.minWickPct + modeAdj(p.mode), 5, 95);
  const reqScore = clamp(p.minScore + modeAdj(p.mode), 5, 100);
  const buf = p.bufTicks * p.tick;

  // Background grid.
  const virt: Virtual[] = [];
  if (p.optimizer) {
    const rrs = p.grid === 'full' ? [1.5, 2, 2.5] : [p.rr];
    for (const m of [0.9, 1.2, 1.5])
      for (const w of [28, 35, 42])
        for (const s of [55, 62, 70])
          for (const r of rrs) virt.push({ combo: { moveAtr: m, wickPct: w, score: s, rr: r, wins: 0, losses: 0 }, active: false, dir: 1, sl: NaN, tp: NaN, start: -1, lastSig: -Infinity });
  }

  const trades: PfTrade[] = [];
  let open: PfTrade | undefined;
  let lastSig = -Infinity;
  let lastBuy = 0;
  let lastSell = 0;
  let best: PfCombo | undefined;
  const spine = emaOf(c, p.spineLen);
  const echo = new Array<number>(n).fill(NaN);

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const A = atr[i];
    const ready = i > p.lookback + p.rsiTurn + 2 && A > 0;
    const range = b.h - b.l;
    const bodyPct = range > 0 ? (Math.abs(b.c - b.o) / range) * 100 : 0;
    const lowerWickPct = range > 0 ? ((Math.min(b.o, b.c) - b.l) / range) * 100 : 0;
    const upperWickPct = range > 0 ? ((b.h - Math.max(b.o, b.c)) / range) * 100 : 0;
    const closePos = range > 0 ? ((b.c - b.l) / range) * 100 : 50;
    let upBars = 0;
    let dnBars = 0;
    if (ready)
      for (let j = 0; j < p.lookback; j++) {
        if (c[i - j] > c[i - j - 1]) upBars++;
        else if (c[i - j] < c[i - j - 1]) dnBars++;
      }
    const moveAtr = ready ? Math.abs(c[i] - c[i - p.lookback]) / A : 0;
    const volMult = avgVol[i] > 0 ? b.v / avgVol[i] : 1;
    const volumeOk = !p.useVolume || volMult >= p.volMult;
    const rsiPrev = rsi[i - p.rsiTurn];
    const buyMom = !p.useRsi || (rsi[i] > rsiPrev && rsi[i] <= p.buyRsiMax);
    const sellMom = !p.useRsi || (rsi[i] < rsiPrev && rsi[i] >= p.sellRsiMin);

    const scoreOf = (dir: 1 | -1, mv: number, wk: number): number => {
      const exhaustion = clamp((moveAtr / Math.max(mv, 0.1)) * 25, 0, 25);
      const direction = clamp(((dir === 1 ? dnBars : upBars) / Math.max(p.lookback, 1)) * 10, 0, 10);
      const wick = clamp(((dir === 1 ? lowerWickPct : upperWickPct) / Math.max(wk, 1)) * 20, 0, 20);
      const close = clamp(((dir === 1 ? closePos : 100 - closePos) / Math.max(p.closePct, 1)) * 15, 0, 15);
      const body = clamp((bodyPct / Math.max(p.minBodyPct, 1)) * 10, 0, 10);
      return exhaustion + direction + wick + close + body + (volumeOk ? 10 : 0) + ((dir === 1 ? buyMom : sellMom) ? 10 : 0);
    };
    /** Signal direction for a threshold set (0 = none), before the cooldown / one-trade gates. */
    const signalFor = (mv: number, wk: number, sc: number): { dir: 0 | 1 | -1; score: number } => {
      if (!ready) return { dir: 0, score: 0 };
      const bearEx = c[i] < c[i - p.lookback] && moveAtr >= mv && dnBars >= p.minDirBars;
      const bullEx = c[i] > c[i - p.lookback] && moveAtr >= mv && upBars >= p.minDirBars;
      const buyRej = lowerWickPct >= wk && closePos >= p.closePct && b.c > b.o && bodyPct >= p.minBodyPct;
      const sellRej = upperWickPct >= wk && closePos <= 100 - p.closePct && b.c < b.o && bodyPct >= p.minBodyPct;
      const bs = scoreOf(1, mv, wk);
      const ss = scoreOf(-1, mv, wk);
      if (bearEx && buyRej && volumeOk && buyMom && bs >= sc && bs >= ss) return { dir: 1, score: bs };
      if (bullEx && sellRej && volumeOk && sellMom && ss >= sc && ss > bs) return { dir: -1, score: ss };
      return { dir: 0, score: 0 };
    };
    const planFor = (dir: 1 | -1, rr: number) => {
      const entry = b.c;
      const wickSl = dir === 1 ? b.l - buf : b.h + buf;
      const atrSl = entry - dir * A * p.atrMult;
      const sl = p.slMode === 'wick' ? wickSl : p.slMode === 'atr' ? atrSl : dir === 1 ? Math.min(wickSl, atrSl) : Math.max(wickSl, atrSl);
      const risk = Math.abs(entry - sl);
      return risk > p.tick ? { entry, sl, tp: entry + dir * risk * rr } : undefined;
    };
    const hit = (dir: 1 | -1, sl: number, tp: number): 'tp' | 'sl' | undefined => {
      const hTp = dir === 1 ? b.h >= tp : b.l <= tp;
      const hSl = dir === 1 ? b.l <= sl : b.h >= sl;
      if (hTp && hSl) return p.sameBar === 'tp' ? 'tp' : 'sl';
      return hTp ? 'tp' : hSl ? 'sl' : undefined;
    };

    // 1. Background optimizer: resolve, then new virtual signals.
    if (ready)
      for (const v of virt) {
        if (v.active && i > v.start) {
          const r = hit(v.dir, v.sl, v.tp);
          if (r) {
            v.active = false;
            if (r === 'tp') v.combo.wins++;
            else v.combo.losses++;
          }
        }
        if (!v.active && i - v.lastSig >= p.cooldown) {
          const s = signalFor(v.combo.moveAtr, v.combo.wickPct, v.combo.score);
          if (s.dir) {
            const plan = planFor(s.dir, v.combo.rr);
            if (plan) Object.assign(v, { active: true, dir: s.dir, sl: plan.sl, tp: plan.tp, start: i, lastSig: i });
          }
        }
      }

    // 2. Best combination so far.
    best = undefined;
    let bp = -1;
    let bs2 = -1;
    for (const v of virt) {
      const t = v.combo.wins + v.combo.losses;
      if (t < p.optMinTrades) continue;
      const wr = (v.combo.wins / t) * 100;
      const pri = p.rank === 'wins' ? v.combo.wins : wr;
      const sec = p.rank === 'wins' ? wr : v.combo.wins;
      if (pri > bp || (pri === bp && sec > bs2)) {
        best = v.combo;
        bp = pri;
        bs2 = sec;
      }
    }
    const auto = p.optimizer && p.autoBest && !!best;
    const mv = auto ? best!.moveAtr : reqMove;
    const wk = auto ? best!.wickPct : reqWick;
    const sc = auto ? best!.score : reqScore;
    const rr = auto ? best!.rr : p.rr;

    // 3. Live signal (the gates see the trade state before this bar resolves it, as in the original).
    lastBuy = ready ? scoreOf(1, mv, wk) : 0;
    lastSell = ready ? scoreOf(-1, mv, wk) : 0;
    if ((!p.oneTrade || !open) && i - lastSig >= p.cooldown) {
      const s = signalFor(mv, wk, sc);
      if (s.dir) {
        const plan = planFor(s.dir, rr);
        if (plan) {
          const tr: PfTrade = { i, t: b.t, dir: s.dir, score: Math.round(s.score * 100) / 100, entry: plan.entry, sl: plan.sl, tp: plan.tp, rr, auto, result: 'open' };
          trades.push(tr);
          open = tr;
          lastSig = i;
        }
      }
    }

    // 4. Resolve open trades from the bar after their signal.
    for (const tr of trades) {
      if (tr.result !== 'open' || i <= tr.i) continue;
      const r = hit(tr.dir, tr.sl, tr.tp);
      if (r) {
        tr.result = r === 'tp' ? 'win' : 'loss';
        tr.exitI = i;
        tr.exitT = b.t;
        if (open === tr) open = trades.find((x) => x.result === 'open');
      }
    }

    // 5. Spine echo unit.
    if (A > 0) {
      const intensity = clamp(Math.abs(lastBuy - lastSell) / 100, 0.2, 1);
      echo[i] = A * p.spineSpacing * (p.adaptiveSpread ? 0.7 + intensity * 0.7 : 1);
    }
  }

  const wins = trades.filter((t) => t.result === 'win').length;
  const losses = trades.filter((t) => t.result === 'loss').length;
  const netR = trades.reduce((s, t) => s + (t.result === 'win' ? t.rr : t.result === 'loss' ? -1 : 0), 0);
  return {
    trades,
    stats: { trades: wins + losses, wins, losses, netR: Math.round(netR * 100) / 100, winRate: wins + losses ? wins / (wins + losses) : 0 },
    best,
    autoReady: p.optimizer && p.autoBest && !!best,
    combos: virt.map((v) => v.combo),
    spine,
    echo,
    lastBuyScore: lastBuy,
    lastSellScore: lastSell,
  };
}
