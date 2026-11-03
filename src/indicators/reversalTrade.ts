/**
 * Reversal Entry + Exit (5m) — trade management on top of Reversal Confirm (gap + retest), using the structure that
 * tested least badly in scripts/reversalStudy.ts (72 study markets per timeframe, costs + 25 % slippage, newest 30 %
 * unseen):
 *   entry  a limit halfway between the signal close and the retested level, valid 6 candles (better price than
 *          chasing the next open; cancelled if the stop trades before the limit is touched; a fill and a
 *          stop in the same candle is booked as a −1 R loss);
 *   stop   beyond the reversal extreme (+0.1 ATR) — the original stop beyond the retest candle lost ~1 R per 5m trade
 *          to spread and slippage;
 *   exit   from +1 R the stop trails 1.5 ATR behind the best price (chandelier), no fixed target; or a fixed 1R / 2R
 *          target (inputs); closed after 100 candles.
 *   cost   optional spread input: skips setups whose round-trip cost would be more than `maxCostPct` % of the risk.
 * Honest record (5m, newest 30 %): 54 % winners, +0.13 R per trade before costs, ≈ −0.07 R after costs; the
 * least-losing variant, not a profitable system on its own. Every value at bar i uses only bars ≤ i.
 */
import { IndicatorDef, Inputs, Ohlcv, registerIndicators, SeriesOut } from './library';
import { REVERSAL_DEFAULTS, reversalConfirm } from './reversalPack';

const NaNs = (n: number) => new Array<number>(n).fill(NaN);

export interface ReversalTradeParams {
  /** 'trail' = trailing from +1R (tested best), or a fixed R target. */
  exit: 'trail' | 1 | 2;
  /** Trailing distance, ATR. */
  trailAtr: number;
  /** Entry limit: fraction of the way from the signal close back to the retested level (0 = market at next open). */
  entryFrac: number;
  /** Candles the entry limit stays working. */
  entryBars: number;
  /** Typical round-trip spread in price units (0 = not checked). */
  spread: number;
  /** Skip when spread × 1.25 exceeds this share of the risk, %. */
  maxCostPct: number;
}

export const REVERSAL_TRADE_DEFAULTS: ReversalTradeParams = { exit: 'trail', trailAtr: 1.5, entryFrac: 0.5, entryBars: 6, spread: 0, maxCostPct: 15 };

function atrOf(d: Ohlcv): number[] {
  const o = NaNs(d.close.length);
  let a = NaN;
  for (let i = 0; i < d.close.length; i++) {
    const tr = i ? Math.max(d.high[i] - d.low[i], Math.abs(d.high[i] - d.close[i - 1]), Math.abs(d.low[i] - d.close[i - 1])) : d.high[i] - d.low[i];
    a = Number.isFinite(a) ? a + (tr - a) / 14 : tr;
    o[i] = a;
  }
  return o;
}

/**
 * Outputs: limit (working entry order), entry (open trade's entry price), stop (current — trails), target (fixed-R
 * mode), buyIn / sellIn (fill dots), exitWin / exitLoss (exit dots), resultR (at the exit candle), state
 * (+1 / −1 in a long / short, ±0.5 while the limit is working).
 */
export function reversalTrade(d: Ohlcv, p: ReversalTradeParams = REVERSAL_TRADE_DEFAULTS): SeriesOut {
  const n = d.close.length;
  const out: SeriesOut = { limit: NaNs(n), entry: NaNs(n), stop: NaNs(n), target: NaNs(n), buyIn: NaNs(n), sellIn: NaNs(n), exitWin: NaNs(n), exitLoss: NaNs(n), resultR: NaNs(n), state: new Array<number>(n).fill(0) };
  const sig = reversalConfirm(d, { ...REVERSAL_DEFAULTS, stopAt: 'extreme' });
  const A = atrOf(d);
  let order: { dir: 1 | -1; px: number; stop: number; until: number } | undefined;
  let pos: { dir: 1 | -1; e: number; stop: number; risk: number; best: number; target: number; until: number } | undefined;

  for (let i = 0; i < n; i++) {
    // 1. Manage the open trade on this candle (stop first when both are touched: conservative).
    if (pos) {
      const hitStop = pos.dir < 0 ? d.high[i] >= pos.stop : d.low[i] <= pos.stop;
      const hitTarget = Number.isFinite(pos.target) && (pos.dir < 0 ? d.low[i] <= pos.target : d.high[i] >= pos.target);
      let exitPx: number | undefined;
      if (hitStop) exitPx = pos.stop;
      else if (hitTarget) exitPx = pos.target;
      else if (i >= pos.until) exitPx = d.close[i];
      if (exitPx !== undefined) {
        const r = (pos.dir * (exitPx - pos.e)) / pos.risk;
        out.resultR[i] = r;
        if (r > 0) out.exitWin[i] = exitPx;
        else out.exitLoss[i] = exitPx;
        out.entry[i] = pos.e;
        out.stop[i] = pos.stop;
        pos = undefined;
      } else {
        pos.best = pos.dir < 0 ? Math.min(pos.best, d.low[i]) : Math.max(pos.best, d.high[i]);
        if (p.exit === 'trail' && pos.dir * (pos.best - pos.e) >= pos.risk) {
          const ch = pos.best - pos.dir * p.trailAtr * A[i];
          const be = pos.e;
          pos.stop = pos.dir < 0 ? Math.min(pos.stop, be, ch) : Math.max(pos.stop, be, ch);
        }
        out.entry[i] = pos.e;
        out.stop[i] = pos.stop;
        out.target[i] = pos.target;
        out.state[i] = pos.dir;
      }
    }
    // 2. Working entry limit: filled (and possibly stopped out in the same candle), cancelled by the stop, or expired.
    if (order && !pos) {
      const stopHit = order.dir < 0 ? d.high[i] >= order.stop : d.low[i] <= order.stop;
      const touched = order.dir < 0 ? d.high[i] >= order.px : d.low[i] <= order.px;
      if (touched) {
        // The limit sits between price and the stop, so it fills before the stop can trade (conservative: never
        // assume the stop came first and the loss was dodged).
        const e = order.dir < 0 ? Math.max(order.px, d.open[i]) : Math.min(order.px, d.open[i]);
        const risk = order.dir * (e - order.stop);
        if (risk > 0) {
          pos = { dir: order.dir, e, stop: order.stop, risk, best: e, target: p.exit === 'trail' ? NaN : e + order.dir * p.exit * risk, until: i + 100 };
          if (order.dir > 0) out.buyIn[i] = e;
          else out.sellIn[i] = e;
          out.entry[i] = e;
          out.stop[i] = pos.stop;
          if (stopHit) {
            // Filled and stopped in the fill candle: book the −1 R loss (no target credit inside the fill candle).
            out.resultR[i] = -1;
            out.exitLoss[i] = pos.stop;
            pos = undefined;
          } else {
            out.target[i] = pos.target;
            out.state[i] = pos.dir;
          }
        }
        order = undefined;
      } else if (stopHit || i >= order.until) order = undefined;
      else {
        out.limit[i] = order.px;
        out.state[i] = order.dir / 2;
      }
    }
    // 3. A new Reversal Confirm signal on this close → place the entry limit (one trade at a time).
    if (!pos && !order && sig.signal[i] && i + 1 < n) {
      const dir = (sig.signal[i] > 0 ? 1 : -1) as 1 | -1;
      const level = sig.level[i];
      const stop = sig.stop[i + 1];
      if (!Number.isFinite(level) || !Number.isFinite(stop)) continue;
      const px = p.entryFrac > 0 ? d.close[i] + (level - d.close[i]) * p.entryFrac : d.close[i];
      const risk = dir * (px - stop);
      if (!(risk > 0)) continue;
      if (p.spread > 0 && (p.spread * 1.25) / risk > p.maxCostPct / 100) continue; // costs would eat the trade
      if (p.entryFrac > 0) {
        order = { dir, px, stop, until: i + p.entryBars };
        out.limit[i] = px;
        out.state[i] = dir / 2;
      } else order = { dir, px: d.open[i + 1], stop, until: i + 1 };
    }
  }
  return out;
}

const N = (p: Inputs, k: string) => Number(p[k]);

export const REVERSAL_TRADE: IndicatorDef = {
  id: 'reversal_trade',
  name: 'Reversal Entry + Exit (5m)',
  short: 'REV E+X',
  category: 'ICT / SMC',
  placement: 'overlay',
  doc: 'Trade plan on top of Reversal Confirm (gap + retest), built for 5m with the structure that tested best: a limit entry halfway back to the retested level (blue dashed while working, 6 candles), stop beyond the reversal extreme, and a trailing exit (from +1R the stop follows 1.5 ATR behind the best price) — or a fixed 1R / 2R target. Green / red triangle = filled long / short; ✓ / ✗ = exit in profit / loss, with the R result. Enter your typical spread to skip setups where costs would eat more than 15% of the risk. Honest record on 72 study markets (5m, newest 30% unseen, 162 trades): 54% closed in profit, +0.13R per trade before costs but about −0.07R after typical spread + slippage — the least-losing way to trade these signals, not a profitable system by itself; it only pays where your costs are small next to the stop. Combine with the Liquidity Map and Top-down MTF context.',
  inputs: [
    { id: 'exit', label: 'Exit', type: 'select', default: 'Trail from +1R (tested best)', options: ['Trail from +1R (tested best)', '1R target', '2R target'] },
    { id: 'trailAtr', label: 'Trail distance (ATR)', type: 'float', default: 1.5, min: 0.5, max: 5, step: 0.25 },
    { id: 'entryFrac', label: 'Entry limit (0 = market, 0.5 = halfway to level)', type: 'float', default: 0.5, min: 0, max: 1, step: 0.1 },
    { id: 'entryBars', label: 'Limit valid (candles)', type: 'int', default: 6, min: 1, max: 30, step: 1 },
    { id: 'spread', label: 'Typical spread (price units, 0 = ignore)', type: 'float', default: 0, min: 0, max: 1e6, step: 0.00001 },
    { id: 'maxCostPct', label: 'Max cost (% of risk)', type: 'float', default: 15, min: 1, max: 100, step: 1 },
  ],
  outputs: [
    { id: 'limit', title: 'Entry limit (working)', kind: 'step', color: '#54AAEE', width: 1 },
    { id: 'entry', title: 'Entry', kind: 'step', color: '#B0BEC5', width: 1 },
    { id: 'stop', title: 'Stop (trailing)', kind: 'step', color: '#EF5350', width: 1 },
    { id: 'target', title: 'Target (fixed-R mode)', kind: 'step', color: '#26A69A', width: 1 },
    { id: 'buyIn', title: 'Long filled', kind: 'dots', color: '#00E676', width: 6 },
    { id: 'sellIn', title: 'Short filled', kind: 'dots', color: '#FF1744', width: 6 },
    { id: 'exitWin', title: 'Exit in profit', kind: 'dots', color: '#FFD54F', width: 5 },
    { id: 'exitLoss', title: 'Exit at a loss', kind: 'dots', color: '#9E9E9E', width: 5 },
    { id: 'resultR', title: 'Result (R) at exit', kind: 'line', color: '#787B86', hidden: true },
    { id: 'state', title: 'State (+1 long, −1 short, ±0.5 limit working)', kind: 'line', color: '#787B86', hidden: true },
  ],
  compute: (d, p) =>
    reversalTrade(d, {
      exit: String(p.exit).startsWith('1R') ? 1 : String(p.exit).startsWith('2R') ? 2 : 'trail',
      trailAtr: N(p, 'trailAtr'),
      entryFrac: N(p, 'entryFrac'),
      entryBars: Math.round(N(p, 'entryBars')),
      spread: N(p, 'spread'),
      maxCostPct: N(p, 'maxCostPct'),
    }),
};

registerIndicators([REVERSAL_TRADE]);
