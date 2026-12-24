/**
 * Community pack — indicators: the distinct engines of the agenticks.ca community builds that TradeMax did not have yet,
 * rebuilt from their published rules (not copied code). Each one draws its lines and BUY / SELL markers, and, where the
 * build plots a trade, the entry / stop / targets while that trade is open. Settings come from the inputs (the indicator
 * dialog), signals and records from the Community scanner (communityScan.ts).
 *
 * Fixes over the descriptions where a rule would repaint: everything is computed on closed bars, pivots are used only
 * once confirmed, and the higher-timeframe filters are approximated with longer averages on the chart's own bars.
 *
 * Builds that TradeMax already has (Quantum Flow, CRT Blueprint, DOL scoring, CDX, iFVG sweep → displacement → inversion,
 * Orderflow Sniper HVN (ofSniperHvn.ts), Orochi profile + VWAP (orochi.ts), ICT concepts / price action toolkit, OTE, 9:30 opening range, Vix Fix) are
 * not duplicated here.
 *
 * Loaded for its side effect from main.ts: import './indicators/communityPack';
 */
import { alma, atr, dmi, ema, highest, hma, type IndicatorDef, type InputDef, lowest, type OutputDef, registerIndicators, rsi, sessionVwap, sma, stdev } from './library';
import { B, bool, clock, dayKeys, dayRange, edges, flt, hhmm, int, intraday, lastPivots, N, NaNs, ok, relVol, runTrades, S, sel, type Sig, TZ_OPTS, volOk, withDirection } from './communityCore';

export const CAT = 'Community' as const;
const GREEN = '#26A69A';
const RED = '#EF5350';
const GOLD = '#F5B301';
const BLUE = '#2962FF';
const GREY = '#787B86';
const WHITE = '#E0E0E0';
const line = (id: string, title: string, color: string, width = 1, extra: Partial<OutputDef> = {}): OutputDef => ({ id, title, kind: 'line', color, width, ...extra });
const step = (id: string, title: string, color: string, width = 1, extra: Partial<OutputDef> = {}): OutputDef => ({ id, title, kind: 'step', color, width, ...extra });
const dots = (id: string, title: string, color: string, width = 3): OutputDef => ({ id, title, kind: 'dots', color, width });

/** BUY / SELL markers and, while a trade is open, entry / stop / target (and TP1..TP3 when `ladder`). */
export const tradeOutputs = (ladder = false): OutputDef[] => [
  dots('buy', 'BUY', GREEN, 4),
  dots('sell', 'SELL', RED, 4),
  step('entry', 'Entry', WHITE, 1),
  step('sl', 'Stop', RED, 1),
  step('tp', 'Target', GREEN, 1),
  ...(ladder ? [step('tp1', 'TP1', '#80CBC4', 1), step('tp2', 'TP2', '#4DB6AC', 1), step('tp3', 'TP3', '#26A69A', 1)] : []),
];
/** Stop and target inputs shared by the signal indicators. */
export const riskInputs = (stopAtr = 1.5, targetR = 2): InputDef[] => [flt('stopAtr', 'Stop (× ATR 14)', stopAtr, 0.1, 20, 0.1), flt('targetR', 'Target (R)', targetR, 0, 20, 0.25), bool('reverse', 'Opposite signal reverses', true)];
const atrStop = (dir: 1 | -1, px: number, a: number, m: number) => (ok(a) ? px - dir * m * a : undefined);

export const def = (id: string, name: string, short: string, doc: string, inputs: InputDef[], outputs: OutputDef[], compute: IndicatorDef['compute'], extra: Partial<IndicatorDef> = {}): IndicatorDef => ({ id, name, short, category: CAT, placement: 'overlay', doc, inputs, outputs, compute, ...extra });

const DEFS: IndicatorDef[] = [
  // 1 ── 6-layer EMA trend system (DTC EMA Trend System)
  def(
    'cp_ema6',
    '6-Layer EMA Trend System',
    'EMA6',
    'EMAs 30/35/40/45/50/60. Bull trend = every EMA above the next slower one and the close above EMA 30; bear = the mirror. BUY / SELL on the bar the trend flips, muted while ATR(14) is below `ATR filter` × its 50-bar average (quiet market). Stop: ATR, swing (lowest low / highest high of 10 bars), EMA 60 or a fixed %; TP1-3 at 1/2/3 R, the trade exits at Target R.',
    [flt('atrFilter', 'ATR filter (× its 50-bar average, 0 = off)', 0.8, 0, 3, 0.05), sel('stopMode', 'Stop', 'ATR', ['ATR', 'Swing', 'EMA 60', 'Fixed %']), flt('stopAtr', 'Stop ATR ×', 1.5, 0.1, 20, 0.1), flt('stopPct', 'Stop % (Fixed %)', 0.5, 0.01, 20, 0.01), flt('targetR', 'Target (R)', 3, 0, 20, 0.25), bool('reverse', 'Opposite signal reverses', true)],
    [line('e30', 'EMA 30', '#4DD0E1', 1), line('e45', 'EMA 45', '#26A69A', 1), line('e60', 'EMA 60', '#00796B', 2), ...tradeOutputs(true)],
    (d, p) => {
      const n = d.close.length;
      const L = [30, 35, 40, 45, 50, 60].map((k) => ema(d.close, k));
      const a = atr(d, 14);
      const aAvg = sma(a, 50);
      const lo10 = lowest(d.low, 10);
      const hi10 = highest(d.high, 10);
      const state = new Array<number>(n).fill(0);
      for (let i = 0; i < n; i++) {
        let up = d.close[i] > L[0][i];
        let dn = d.close[i] < L[0][i];
        for (let k = 0; k < 5; k++) {
          up &&= L[k][i] > L[k + 1][i];
          dn &&= L[k][i] < L[k + 1][i];
        }
        state[i] = up ? 1 : dn ? -1 : 0;
      }
      const sigs: Sig[] = [];
      for (let i = 1; i < n; i++) {
        const s = state[i];
        if (!s || s === state[i - 1]) continue;
        if (N(p, 'atrFilter') > 0 && !(a[i] >= N(p, 'atrFilter') * aAvg[i])) continue;
        const dir = s as 1 | -1;
        const mode = S(p, 'stopMode');
        const stop = mode === 'Swing' ? (dir > 0 ? lo10[i] : hi10[i]) : mode === 'EMA 60' ? L[5][i] : mode === 'Fixed %' ? d.close[i] * (1 - (dir * N(p, 'stopPct')) / 100) : atrStop(dir, d.close[i], a[i], N(p, 'stopAtr'));
        sigs.push({ i, dir, stop });
      }
      const t = runTrades(d, sigs, { targetR: N(p, 'targetR'), ladder: [1, 2, 3], reverse: B(p, 'reverse') });
      return { e30: L[0], e45: L[3], e60: L[5], ...t };
    },
  ),
  // 2 ── 8-EMA ribbon (SUPER INDIBOT)
  def(
    'cp_ribbon8',
    'EMA Ribbon Trend (8 EMAs)',
    'Ribbon8',
    'EMAs 5/11/15/18/21/24/28/34. Bull = the ribbon in full order (each EMA above the next slower one); bear = full reverse order. BUY / SELL when the ribbon flips into full order. Stop ATR, target in R.',
    [...riskInputs(1.5, 2)],
    [line('e5', 'EMA 5', '#4DD0E1', 1), line('e21', 'EMA 21', '#80CBC4', 1), line('e34', 'EMA 34', GOLD, 2), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const L = [5, 11, 15, 18, 21, 24, 28, 34].map((k) => ema(d.close, k));
      const a = atr(d, 14);
      const st = (i: number) => {
        let up = true;
        let dn = true;
        for (let k = 0; k < 7; k++) {
          up &&= L[k][i] > L[k + 1][i];
          dn &&= L[k][i] < L[k + 1][i];
        }
        return up ? 1 : dn ? -1 : 0;
      };
      const sigs: Sig[] = [];
      let last = 0;
      for (let i = 34; i < n; i++) {
        const s = st(i);
        if (s && s !== last) sigs.push({ i, dir: s as 1 | -1, stop: atrStop(s as 1 | -1, d.close[i], a[i], N(p, 'stopAtr')) });
        if (s) last = s;
      }
      return { e5: L[0], e21: L[4], e34: L[7], ...runTrades(d, sigs, { targetR: N(p, 'targetR'), reverse: B(p, 'reverse') }) };
    },
  ),
  // 3 ── Percent ladder off the prior session (Nyx inflection / Four Level Nyx)
  def(
    'cp_ladder',
    'Prior-Session Percent Ladder',
    'Ladder',
    'Anchor (green) = the prior session close (local day of the chosen zone). Lines at +L1 / +L2 / +L3 % (red, white, yellow) and, when mirrored, the same below. BUY when a bar tags a lower line and closes back above it as an up bar (reversal off the line); SELL mirrors at an upper line. Stop beyond the bar by ATR × Stop, target the next line toward the anchor (or Target R when none).',
    [sel('tz', 'Session clock', 'New York', TZ_OPTS), int('dayStart', 'Session starts (hhmm)', 1800, 0, 2359), flt('l1', 'Line 1 %', 0.25, 0.01, 20, 0.01), flt('l2', 'Line 2 %', 0.5, 0.01, 20, 0.01), flt('l3', 'Line 3 %', 1, 0.01, 20, 0.01), bool('mirror', 'Mirror below', true), flt('stopAtr', 'Stop beyond the bar (× ATR)', 0.25, 0, 10, 0.05), flt('targetR', 'Target (R) when no line', 2, 0, 20, 0.25)],
    [step('anchor', 'Anchor', GREEN, 2), step('u1', '+L1', RED), step('u2', '+L2', WHITE), step('u3', '+L3', GOLD), step('d1', '−L1', RED), step('d2', '−L2', WHITE), step('d3', '−L3', GOLD), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const c = clock(d.time, S(p, 'tz'));
      const o = { anchor: NaNs(n), u1: NaNs(n), u2: NaNs(n), u3: NaNs(n), d1: NaNs(n), d2: NaNs(n), d3: NaNs(n) };
      if (!intraday(c)) return { ...o, ...runTrades(d, [], { targetR: 0 }) };
      const startMin = hhmm(N(p, 'dayStart'));
      // Session id: the day the session starts in (a 18:00 start belongs to the next trading day).
      const sid = c.day.map((dd, i) => (c.min[i] >= startMin && startMin > 0 ? dd + 1 : dd));
      const a = atr(d, 14);
      const pcts = [N(p, 'l1'), N(p, 'l2'), N(p, 'l3')];
      let anchor = NaN;
      const sigs: Sig[] = [];
      for (let i = 0; i < n; i++) {
        if (i && sid[i] !== sid[i - 1]) anchor = d.close[i - 1];
        if (!ok(anchor)) continue;
        o.anchor[i] = anchor;
        const up = pcts.map((x) => anchor * (1 + x / 100));
        const dn = pcts.map((x) => anchor * (1 - x / 100));
        [o.u1[i], o.u2[i], o.u3[i]] = up;
        if (B(p, 'mirror')) [o.d1[i], o.d2[i], o.d3[i]] = dn;
        const pad = N(p, 'stopAtr') * (ok(a[i]) ? a[i] : 0);
        for (let k = 2; k >= 0; k--) {
          if (d.high[i] >= up[k] && d.close[i] < up[k] && d.close[i] < d.open[i]) {
            sigs.push({ i, dir: -1, stop: d.high[i] + pad, target: k ? up[k - 1] : anchor });
            break;
          }
          if (B(p, 'mirror') && d.low[i] <= dn[k] && d.close[i] > dn[k] && d.close[i] > d.open[i]) {
            sigs.push({ i, dir: 1, stop: d.low[i] - pad, target: k ? dn[k - 1] : anchor });
            break;
          }
        }
      }
      return { ...o, ...runTrades(d, sigs, { targetR: N(p, 'targetR'), exitAt: (i) => i + 1 < n && sid[i + 1] !== sid[i] }) };
    },
  ),
  // 4 ── Nadaraya-Watson kernel bands (Neural Kernel Bands)
  def(
    'cp_kernel',
    'Kernel Regression Bands',
    'Kernel',
    'Causal Nadaraya-Watson estimate: the centreline at bar i is the kernel-weighted average of the last `Window` closes (Gaussian, Epanechnikov or Tricube; weight by distance k ÷ bandwidth h). The bandwidth adapts to volatility: h × ATR(14) ÷ its 100-bar average, clamped to ½–2×. Bands = centre ± Mult × EMA-smoothed residual σ. The state turns bullish only on a close above the upper band, bearish on a close below the lower band; BUY / SELL on the flip bar. Uses only past bars (the endpoint estimate), so it does not repaint.',
    [sel('kernel', 'Kernel', 'Gaussian', ['Gaussian', 'Epanechnikov', 'Tricube']), flt('h', 'Bandwidth', 8, 1, 100, 0.5), int('win', 'Window', 50, 10, 300), int('sigLen', 'Residual σ length', 30, 5, 300), flt('mult', 'Band ×', 2, 0.5, 6, 0.1), bool('adaptive', 'ATR-adaptive bandwidth', true), ...riskInputs(1.5, 2)],
    [line('mid', 'Centre', BLUE, 2), line('upper', 'Upper', RED, 1), line('lower', 'Lower', GREEN, 1), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const W = N(p, 'win');
      const kind = S(p, 'kernel');
      const a = atr(d, 14);
      const aAvg = sma(a, 100);
      const mid = NaNs(n);
      for (let i = W; i < n; i++) {
        let h = N(p, 'h');
        if (B(p, 'adaptive') && ok(a[i]) && ok(aAvg[i]) && aAvg[i] > 0) h *= Math.min(2, Math.max(0.5, a[i] / aAvg[i]));
        let sw = 0;
        let sx = 0;
        for (let k = 0; k < W; k++) {
          const u = k / h;
          const w = kind === 'Epanechnikov' ? Math.max(0, 1 - (u / 3) ** 2) : kind === 'Tricube' ? (Math.abs(u / 3) < 1 ? (1 - Math.abs(u / 3) ** 3) ** 3 : 0) : Math.exp(-(u * u) / 2);
          sw += w;
          sx += w * d.close[i - k];
        }
        if (sw > 0) mid[i] = sx / sw;
      }
      const res2 = d.close.map((c, i) => (ok(mid[i]) ? (c - mid[i]) ** 2 : NaN));
      const sig = ema(res2, N(p, 'sigLen')).map((v) => (ok(v) ? Math.sqrt(v) : NaN));
      const upper = mid.map((m, i) => m + N(p, 'mult') * sig[i]);
      const lower = mid.map((m, i) => m - N(p, 'mult') * sig[i]);
      const sigs: Sig[] = [];
      let st = 0;
      for (let i = 1; i < n; i++) {
        if (!ok(upper[i])) continue;
        const ns = d.close[i] > upper[i] ? 1 : d.close[i] < lower[i] ? -1 : st;
        if (ns && ns !== st) sigs.push({ i, dir: ns as 1 | -1, stop: atrStop(ns as 1 | -1, d.close[i], a[i], N(p, 'stopAtr')) });
        st = ns;
      }
      return { mid, upper, lower, ...runTrades(d, sigs, { targetR: N(p, 'targetR'), reverse: B(p, 'reverse') }) };
    },
  ),
  // 5 ── Multi-factor (Prime Indicator)
  def(
    'cp_prime',
    'Prime Multi-Factor Signals',
    'Prime',
    'BUY when all agree: trend (close > EMA 20 > EMA 50 > EMA 200), momentum (RSI 14 between RSI min and 75), relative volume ≥ RVOL min (skipped on markets without volume) and candle quality (body ≥ Body % of the range, close in the top third). SELL mirrors. Fires on the first bar the conditions hold. Stop = ATR × Stop, TP1-3 at 1/2/3 R; the trade exits at Target R or on the opposite signal (EXIT).',
    [flt('rsiMin', 'RSI min (long) / 100 − min (short)', 52, 50, 70, 1), flt('rvol', 'RVOL min', 1.2, 0, 5, 0.05), flt('body', 'Body % of range', 50, 0, 100, 5), ...riskInputs(1.5, 2)],
    [line('e20', 'EMA 20', '#4DD0E1'), line('e50', 'EMA 50', GOLD), line('e200', 'EMA 200', GREY, 2), ...tradeOutputs(true)],
    (d, p) => {
      const n = d.close.length;
      const e20 = ema(d.close, 20);
      const e50 = ema(d.close, 50);
      const e200 = ema(d.close, 200);
      const r = rsi(d.close, 14);
      const rv = relVol(d.volume, 20);
      const a = atr(d, 14);
      const lo = N(p, 'rsiMin');
      const cond = (dir: 1 | -1) =>
        d.close.map((c, i) => {
          const rg = d.high[i] - d.low[i];
          if (!(rg > 0) || !ok(e200[i]) || !ok(r[i])) return false;
          const body = Math.abs(c - d.open[i]) / rg >= N(p, 'body') / 100;
          const pos = (c - d.low[i]) / rg;
          return dir > 0
            ? c > e20[i] && e20[i] > e50[i] && e50[i] > e200[i] && r[i] >= lo && r[i] <= 75 && c > d.open[i] && body && pos >= 2 / 3 && volOk(rv, i, N(p, 'rvol'))
            : c < e20[i] && e20[i] < e50[i] && e50[i] < e200[i] && r[i] <= 100 - lo && r[i] >= 25 && c < d.open[i] && body && pos <= 1 / 3 && volOk(rv, i, N(p, 'rvol'));
        });
      const L = edges(cond(1));
      const Sh = edges(cond(-1));
      const sigs: Sig[] = [];
      for (let i = 0; i < n; i++) {
        if (L[i]) sigs.push({ i, dir: 1, stop: atrStop(1, d.close[i], a[i], N(p, 'stopAtr')) });
        else if (Sh[i]) sigs.push({ i, dir: -1, stop: atrStop(-1, d.close[i], a[i], N(p, 'stopAtr')) });
      }
      return { e20, e50, e200, ...runTrades(d, sigs, { targetR: N(p, 'targetR'), ladder: [1, 2, 3], reverse: B(p, 'reverse') }) };
    },
  ),
  // 6 ── Synthetic Renko trend (Simple Renko Trend)
  def(
    'cp_renko',
    'Renko Trend (synthetic, non-repainting)',
    'Renko',
    'Builds Renko bricks from closes. Brick size: ATR (the ATR at the bar a brick forms, so old bricks never resize), Traditional (fixed price) or Percentage of price. A new brick needs a close one brick beyond the last brick; a reversal needs two bricks. Teal = bricks rising, red = falling. BUY / SELL on the brick flip, only on the side of the filter EMA (longs above, shorts below).',
    [sel('mode', 'Brick size', 'ATR', ['ATR', 'Traditional', 'Percentage']), int('atrLen', 'ATR length', 14, 2, 200), flt('atrMult', 'ATR ×', 1, 0.1, 10, 0.1), flt('box', 'Traditional box (price)', 10, 0.00001, 1e6, 0.5), flt('pct', 'Percentage %', 0.25, 0.01, 20, 0.01), int('filter', 'Filter EMA (0 = off)', 50, 0, 500), ...riskInputs(1.5, 2)],
    [step('brick', 'Renko level', GOLD, 2), line('ma', 'Filter EMA', GREY, 1), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const a = atr(d, N(p, 'atrLen'));
      const ma = N(p, 'filter') > 0 ? ema(d.close, N(p, 'filter')) : NaNs(n);
      const brick = NaNs(n);
      const size = (i: number) => (S(p, 'mode') === 'Traditional' ? N(p, 'box') : S(p, 'mode') === 'Percentage' ? (d.close[i] * N(p, 'pct')) / 100 : N(p, 'atrMult') * a[i]);
      let level = NaN;
      let dir = 0;
      let bs = NaN;
      const sigs: Sig[] = [];
      const atr14 = atr(d, 14);
      for (let i = 0; i < n; i++) {
        const s0 = size(i);
        if (!ok(level)) {
          if (ok(s0) && s0 > 0) {
            level = d.close[i];
            bs = s0;
          }
          continue;
        }
        const c = d.close[i];
        let flipped = 0;
        if (dir >= 0 && c >= level + bs) {
          while (c >= level + bs) level += bs;
          dir = 1;
        } else if (dir <= 0 && c <= level - bs) {
          while (c <= level - bs) level -= bs;
          dir = -1;
        } else if (dir === 1 && c <= level - 2 * bs) {
          level -= bs;
          while (c <= level - bs) level -= bs;
          dir = -1;
          flipped = -1;
        } else if (dir === -1 && c >= level + 2 * bs) {
          level += bs;
          while (c >= level + bs) level += bs;
          dir = 1;
          flipped = 1;
        }
        if (ok(s0) && s0 > 0) bs = s0;
        brick[i] = level;
        if (flipped && (!ok(ma[i]) || (flipped > 0 ? c > ma[i] : c < ma[i]))) sigs.push({ i, dir: flipped as 1 | -1, stop: atrStop(flipped as 1 | -1, c, atr14[i], N(p, 'stopAtr')) });
      }
      return { brick, ma, ...runTrades(d, sigs, { targetR: N(p, 'targetR'), reverse: B(p, 'reverse') }) };
    },
  ),
  // 7 ── Volume-pressure trailing band (swift algo X)
  def(
    'cp_pressure',
    'Volume Pressure Trail',
    'PressTrail',
    'Directional pressure per bar = volume × (close − open) ÷ (high − low). Its fast − slow EMA spread, divided by its own 50-bar σ (z, clamped ±3), shifts the reference price: ref = hl2 + z × Conviction × ATR. A SuperTrend-style ratchet runs on ref with ATR × Mult. BUY when the trail flips up and the close is above the sensitivity EMA (and the trend EMA, when on); SELL mirrors. Stop at the swing extreme of the last 10 bars, target in R. Without volume the pressure falls back to the candle body.',
    [int('fast', 'Pressure fast EMA', 8, 2, 100), int('slow', 'Pressure slow EMA', 21, 3, 300), flt('conv', 'Conviction (× ATR per z)', 0.25, 0, 2, 0.05), int('atrLen', 'ATR length', 10, 2, 100), flt('mult', 'Trail ATR ×', 2.5, 0.5, 10, 0.1), int('sens', 'Sensitivity EMA', 20, 2, 300), int('trend', 'Trend EMA (0 = off)', 200, 0, 500), flt('targetR', 'Target (R)', 2, 0, 20, 0.25), bool('reverse', 'Opposite signal reverses', true)],
    [step('trail', 'Trail', GOLD, 2), line('sensE', 'Sensitivity EMA', GREY), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const hasVol = d.volume.some((v) => v > 0);
      const pr = d.close.map((c, i) => {
        const rg = d.high[i] - d.low[i];
        return rg > 0 ? ((hasVol ? d.volume[i] : 1) * (c - d.open[i])) / rg : 0;
      });
      const slowP = ema(pr, N(p, 'slow'));
      const spread = ema(pr, N(p, 'fast')).map((x, i) => x - slowP[i]);
      const sd = stdev(spread, 50);
      const a = atr(d, N(p, 'atrLen'));
      const sensE = ema(d.close, N(p, 'sens'));
      const tr = N(p, 'trend') > 0 ? ema(d.close, N(p, 'trend')) : NaNs(n);
      const lo10 = lowest(d.low, 10);
      const hi10 = highest(d.high, 10);
      const trail = NaNs(n);
      let up = NaN;
      let dn = NaN;
      let dir = 1;
      const sigs: Sig[] = [];
      for (let i = 1; i < n; i++) {
        if (!ok(a[i]) || !ok(sd[i]) || !(sd[i] > 0)) continue;
        const z = Math.max(-3, Math.min(3, spread[i] / sd[i]));
        const ref = (d.high[i] + d.low[i]) / 2 + z * N(p, 'conv') * a[i];
        const u = ref - N(p, 'mult') * a[i];
        const l = ref + N(p, 'mult') * a[i];
        up = ok(up) && d.close[i - 1] > up ? Math.max(u, up) : u;
        dn = ok(dn) && d.close[i - 1] < dn ? Math.min(l, dn) : l;
        const nd = dir === 1 && d.close[i] < up ? -1 : dir === -1 && d.close[i] > dn ? 1 : dir;
        if (nd !== dir) {
          const okT = !ok(tr[i]) || (nd > 0 ? d.close[i] > tr[i] : d.close[i] < tr[i]);
          const okS = nd > 0 ? d.close[i] > sensE[i] : d.close[i] < sensE[i];
          if (okT && okS) sigs.push({ i, dir: nd as 1 | -1, stop: nd > 0 ? lo10[i] : hi10[i] });
        }
        dir = nd;
        trail[i] = dir === 1 ? up : dn;
      }
      return { trail, sensE, ...runTrades(d, sigs, { targetR: N(p, 'targetR'), reverse: B(p, 'reverse') }) };
    },
  ),
  // 8 ── VWAP deviation % + 30m opening range
  def(
    'cp_vwapdev',
    'VWAP Deviation + Opening Range',
    'VWAPdev',
    'Session VWAP and the high / low of the first OR minutes of the session. BUY when a bar closes Deviation % or more below VWAP, SELL when it closes that far above; each side then waits until price has come back halfway toward VWAP before it can fire again. Target = VWAP, stop beyond the bar by ATR × Stop.',
    [sel('tz', 'Session clock', 'New York', TZ_OPTS), int('open', 'Session open (hhmm)', 930, 0, 2359), int('orMin', 'Opening range (minutes)', 30, 1, 240), flt('dev', 'Deviation %', 3, 0.05, 20, 0.05), flt('stopAtr', 'Stop beyond the bar (× ATR)', 0.5, 0, 10, 0.05)],
    [line('vwap', 'VWAP', BLUE, 2), step('orh', 'OR high', GOLD), step('orl', 'OR low', GOLD), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const c = clock(d.time, S(p, 'tz'));
      const hlc3 = d.close.map((x, i) => (d.high[i] + d.low[i] + x) / 3);
      const { vwap } = sessionVwap(hlc3, d.volume, dayKeys(c));
      const o = hhmm(N(p, 'open'));
      const { hi: orh, lo: orl } = intraday(c) ? dayRange(d, c, o, N(p, 'orMin')) : { hi: NaNs(n), lo: NaNs(n) };
      const a = atr(d, 14);
      const dev = N(p, 'dev') / 100;
      let armedL = true;
      let armedS = true;
      const sigs: Sig[] = [];
      for (let i = 0; i < n; i++) {
        const v = vwap[i];
        if (!ok(v)) continue;
        if (!armedL && d.close[i] >= v * (1 - dev / 2)) armedL = true;
        if (!armedS && d.close[i] <= v * (1 + dev / 2)) armedS = true;
        const pad = N(p, 'stopAtr') * (ok(a[i]) ? a[i] : 0);
        if (armedL && d.close[i] <= v * (1 - dev)) {
          sigs.push({ i, dir: 1, stop: d.low[i] - pad, target: v });
          armedL = false;
        } else if (armedS && d.close[i] >= v * (1 + dev)) {
          sigs.push({ i, dir: -1, stop: d.high[i] + pad, target: v });
          armedS = false;
        }
      }
      return { vwap, orh, orl, ...runTrades(d, sigs, { targetR: 0 }) };
    },
  ),
  // 9 ── Market wave: smooth trend + Voltix bands + squeeze
  def(
    'cp_wave',
    'Market Wave (Smooth Trend + Voltix Bands)',
    'Wave',
    'Smooth Trend = ALMA(close, Length). Its slope sets the trend; Voltix bands = EMA 20 ± Band × ATR(14) scaled by σ(20) ÷ its 100-bar average (wider when volatility expands). Squeeze = band width in the lowest 20 % of its 100-bar range. Power BUY = the smooth trend turns up outside a squeeze with RSI ≥ 50 and relative volume ≥ 1 (skipped without volume); Power SELL mirrors. Stop ATR, target in R.',
    [int('len', 'Smooth trend length', 21, 3, 300), flt('band', 'Band × ATR', 2, 0.5, 6, 0.1), ...riskInputs(1.5, 2)],
    [line('trend', 'Smooth trend', GOLD, 2), line('vu', 'Voltix upper', '#7E57C2'), line('vl', 'Voltix lower', '#7E57C2'), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const trend = alma(d.close, N(p, 'len'), 0.85, 6);
      const basis = ema(d.close, 20);
      const a = atr(d, 14);
      const sd = stdev(d.close, 20);
      const sdAvg = sma(sd, 100);
      const k = sd.map((s, i) => (ok(s) && ok(sdAvg[i]) && sdAvg[i] > 0 ? Math.min(2, Math.max(0.5, s / sdAvg[i])) : 1));
      const vu = basis.map((b, i) => b + N(p, 'band') * a[i] * k[i]);
      const vl = basis.map((b, i) => b - N(p, 'band') * a[i] * k[i]);
      const w = vu.map((u, i) => u - vl[i]);
      const wHi = highest(w, 100);
      const wLo = lowest(w, 100);
      const r = rsi(d.close, 14);
      const rv = relVol(d.volume, 20);
      const sigs: Sig[] = [];
      for (let i = 2; i < n; i++) {
        const s1 = Math.sign(trend[i] - trend[i - 1]);
        const s0 = Math.sign(trend[i - 1] - trend[i - 2]);
        if (!s1 || s1 === s0 || !ok(wHi[i])) continue;
        const squeeze = wHi[i] > wLo[i] && (w[i] - wLo[i]) / (wHi[i] - wLo[i]) < 0.2;
        if (squeeze || !volOk(rv, i, 1)) continue;
        if (s1 > 0 && r[i] >= 50) sigs.push({ i, dir: 1, stop: atrStop(1, d.close[i], a[i], N(p, 'stopAtr')) });
        if (s1 < 0 && r[i] <= 50) sigs.push({ i, dir: -1, stop: atrStop(-1, d.close[i], a[i], N(p, 'stopAtr')) });
      }
      return { trend, vu, vl, ...runTrades(d, sigs, { targetR: N(p, 'targetR'), reverse: B(p, 'reverse') }) };
    },
  ),
  // 10 ── HMA composite (Gainzaglo)
  def(
    'cp_hmacomp',
    'HMA Composite Signals',
    'HMAcomp',
    'Composite of four filters that must agree: trend (Hull MA rising, close above it), momentum (RSI 14 ≥ 55), relative volume ≥ RVOL min (skipped without volume) and noise (the bar moved at least Noise × ATR). Mirror for SELL. Fires on the first bar all four agree. Stop ATR, target in R.',
    [int('hma', 'Hull MA length', 55, 5, 400), flt('rvol', 'RVOL min', 1.3, 0, 5, 0.05), flt('noise', 'Noise (× ATR)', 0.5, 0, 3, 0.05), ...riskInputs(1.5, 2)],
    [line('h', 'Hull MA', GOLD, 2), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const h = hma(d.close, N(p, 'hma'));
      const r = rsi(d.close, 14);
      const rv = relVol(d.volume, 20);
      const a = atr(d, 14);
      const c = (dir: 1 | -1) =>
        d.close.map((x, i) => i > 0 && ok(h[i - 1]) && ok(a[i]) && dir * (h[i] - h[i - 1]) > 0 && dir * (x - h[i]) > 0 && (dir > 0 ? r[i] >= 55 : r[i] <= 45) && volOk(rv, i, N(p, 'rvol')) && dir * (x - d.close[i - 1]) >= N(p, 'noise') * a[i]);
      const L = edges(c(1));
      const Sh = edges(c(-1));
      const sigs: Sig[] = [];
      for (let i = 0; i < n; i++) if (L[i] || Sh[i]) sigs.push({ i, dir: L[i] ? 1 : -1, stop: atrStop(L[i] ? 1 : -1, d.close[i], a[i], N(p, 'stopAtr')) });
      return { h, ...runTrades(d, sigs, { targetR: N(p, 'targetR'), reverse: B(p, 'reverse') }) };
    },
  ),
  // 11 ── Five forces confluence
  def(
    'cp_fiveforces',
    'Five Forces Confluence',
    '5Forces',
    'Five votes per bar (+1 bull, −1 bear): structure (last confirmed swing high and low both higher = +1, both lower = −1), support / resistance (close in the bottom 20 % of the 20-bar Donchian range = +1, top 20 % = −1), momentum (RSI > 50 and MACD histogram > 0 = +1, mirror −1), volume (relative volume ≥ 1.2 votes with the candle colour) and compression → expansion → trend (Bollinger width rising and ADX ≥ 20 votes with DI+ vs DI−). BUY when the net score first reaches Min votes, SELL at −Min votes. Stop ATR, target in R.',
    [int('min', 'Min net votes', 3, 1, 5), int('pivot', 'Swing pivot length', 5, 2, 30), ...riskInputs(1.5, 2)],
    [{ id: 'score', title: 'Score', kind: 'line', color: GREY, hidden: true }, ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const pv = lastPivots(d, N(p, 'pivot'));
      const dh = highest(d.high, 20);
      const dl = lowest(d.low, 20);
      const r = rsi(d.close, 14);
      const e26 = ema(d.close, 26);
      const m = ema(d.close, 12).map((x, i) => x - e26[i]);
      const sigM = ema(m, 9);
      const hist = m.map((x, i) => x - sigM[i]);
      const rv = relVol(d.volume, 20);
      const bbw = stdev(d.close, 20);
      const dm = dmi(d, 14, 14);
      const a = atr(d, 14);
      const score = NaNs(n);
      for (let i = 1; i < n; i++) {
        let s = 0;
        if (ok(pv.phPrev[i]) && ok(pv.plPrev[i])) s += pv.ph[i] > pv.phPrev[i] && pv.pl[i] > pv.plPrev[i] ? 1 : pv.ph[i] < pv.phPrev[i] && pv.pl[i] < pv.plPrev[i] ? -1 : 0;
        if (dh[i] > dl[i]) {
          const q = (d.close[i] - dl[i]) / (dh[i] - dl[i]);
          s += q <= 0.2 ? 1 : q >= 0.8 ? -1 : 0;
        }
        s += r[i] > 50 && hist[i] > 0 ? 1 : r[i] < 50 && hist[i] < 0 ? -1 : 0;
        if (ok(rv[i]) && rv[i] >= 1.2) s += Math.sign(d.close[i] - d.open[i]);
        if (bbw[i] > bbw[i - 1] && dm.adx[i] >= 20) s += Math.sign(dm.plus[i] - dm.minus[i]);
        score[i] = s;
      }
      const sigs: Sig[] = [];
      const k = N(p, 'min');
      for (let i = 1; i < n; i++) {
        if (score[i] >= k && !(score[i - 1] >= k)) sigs.push({ i, dir: 1, stop: atrStop(1, d.close[i], a[i], N(p, 'stopAtr')) });
        else if (score[i] <= -k && !(score[i - 1] <= -k)) sigs.push({ i, dir: -1, stop: atrStop(-1, d.close[i], a[i], N(p, 'stopAtr')) });
      }
      return { score, ...runTrades(d, sigs, { targetR: N(p, 'targetR'), reverse: B(p, 'reverse') }) };
    },
  ),
  // 12 ── Initial balance 25 / 50 / 75 (ClouTy IB)
  def(
    'cp_ib',
    'Initial Balance 25 / 50 / 75',
    'IB',
    'Initial Balance = the high / low of the first IB minutes of the session (default 9:30–10:30 New York), with its 25 / 50 / 75 % lines. Trend filter = EMA (default 200, a stand-in for the higher-timeframe EMA). Long trigger: a close back up through IB25 with the close above the EMA; short trigger: a close back down through IB75 below the EMA. A 3-candle FVG in the trigger direction within the last 5 bars is required when FVG confluence is on. Stop = the IB low (long) / high (short), target = the opposite IB edge; flat at the session close.',
    [sel('tz', 'Session clock', 'New York', TZ_OPTS), int('open', 'Session open (hhmm)', 930, 0, 2359), int('ibMin', 'IB length (minutes)', 60, 5, 480), int('close', 'Flat at (hhmm)', 1600, 0, 2359), int('emaLen', 'Trend EMA (0 = off)', 200, 0, 500), bool('fvg', 'Require FVG confluence', false)],
    [step('ibh', 'IB high', GOLD, 2), step('ib75', 'IB 75', GREY), step('ib50', 'IB 50', WHITE), step('ib25', 'IB 25', GREY), step('ibl', 'IB low', GOLD, 2), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const c = clock(d.time, S(p, 'tz'));
      const o = hhmm(N(p, 'open'));
      const z = intraday(c) ? dayRange(d, c, o, N(p, 'ibMin')) : { hi: NaNs(n), lo: NaNs(n) };
      const lvl = (f: number) => z.hi.map((h, i) => z.lo[i] + f * (h - z.lo[i]));
      const ib25 = lvl(0.25);
      const ib50 = lvl(0.5);
      const ib75 = lvl(0.75);
      const e = N(p, 'emaLen') > 0 ? ema(d.close, N(p, 'emaLen')) : NaNs(n);
      const flat = hhmm(N(p, 'close'));
      const fvgAt = (i: number, dir: 1 | -1) => {
        for (let j = Math.max(2, i - 4); j <= i; j++) if (dir > 0 ? d.low[j] > d.high[j - 2] : d.high[j] < d.low[j - 2]) return true;
        return false;
      };
      const sigs: Sig[] = [];
      for (let i = 1; i < n; i++) {
        if (!ok(ib25[i]) || !ok(ib25[i - 1]) || c.day[i] !== c.day[i - 1] || c.min[i] >= flat) continue;
        if (d.close[i - 1] <= ib25[i - 1] && d.close[i] > ib25[i] && (!ok(e[i]) || d.close[i] > e[i]) && (!B(p, 'fvg') || fvgAt(i, 1))) sigs.push({ i, dir: 1, stop: z.lo[i], target: z.hi[i] });
        else if (d.close[i - 1] >= ib75[i - 1] && d.close[i] < ib75[i] && (!ok(e[i]) || d.close[i] < e[i]) && (!B(p, 'fvg') || fvgAt(i, -1))) sigs.push({ i, dir: -1, stop: z.hi[i], target: z.lo[i] });
      }
      return { ibh: z.hi, ib75, ib50, ib25, ibl: z.lo, ...runTrades(d, sigs, { targetR: 0, exitAt: (i) => c.min[i] + c.barMin >= flat || (i + 1 < n && c.day[i + 1] !== c.day[i]) }) };
    },
  ),
  // 13 ── Supply & demand zones (Fresh / Tested / Broken)
  def(
    'cp_sdzones',
    'Supply & Demand Zones (Fresh / Tested / Broken)',
    'S&D',
    'Zones from confirmed swing pivots: demand = pivot low to the pivot bar’s body top, supply = body bottom to pivot high. Each zone is Fresh until price first trades into it (Tested) and Broken once a bar closes through it. Plots the nearest live demand below and supply above. BUY on the first touch of a fresh demand zone that closes back above it as an up bar; SELL mirrors at fresh supply. Stop just beyond the zone, target in R.',
    [int('pivot', 'Pivot length', 5, 2, 30), int('keep', 'Zones kept per side', 5, 1, 20), flt('pad', 'Stop beyond the zone (× ATR)', 0.2, 0, 5, 0.05), flt('targetR', 'Target (R)', 2, 0.25, 20, 0.25)],
    [step('dTop', 'Demand top', GREEN), step('dBot', 'Demand bottom', GREEN), step('sTop', 'Supply top', RED), step('sBot', 'Supply bottom', RED), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const L = N(p, 'pivot');
      const a = atr(d, 14);
      type Z = { top: number; bot: number; st: 'fresh' | 'tested' | 'broken' };
      const dem: Z[] = [];
      const sup: Z[] = [];
      const o = { dTop: NaNs(n), dBot: NaNs(n), sTop: NaNs(n), sBot: NaNs(n) };
      const sigs: Sig[] = [];
      for (let i = 2 * L; i < n; i++) {
        const j = i - L;
        let isH = true;
        let isL = true;
        for (let k = j - L; k <= j + L; k++) {
          if (k === j) continue;
          if (d.high[k] >= d.high[j]) isH = false;
          if (d.low[k] <= d.low[j]) isL = false;
        }
        if (isL) dem.push({ bot: d.low[j], top: Math.max(d.open[j], d.close[j]), st: 'fresh' });
        if (isH) sup.push({ top: d.high[j], bot: Math.min(d.open[j], d.close[j]), st: 'fresh' });
        while (dem.length > N(p, 'keep')) dem.shift();
        while (sup.length > N(p, 'keep')) sup.shift();
        const pad = N(p, 'pad') * (ok(a[i]) ? a[i] : 0);
        for (const z of dem) {
          if (z.st === 'broken') continue;
          if (d.close[i] < z.bot) z.st = 'broken';
          else if (d.low[i] <= z.top) {
            if (z.st === 'fresh' && d.close[i] > z.top && d.close[i] > d.open[i]) sigs.push({ i, dir: 1, stop: z.bot - pad });
            z.st = 'tested';
          }
        }
        for (const z of sup) {
          if (z.st === 'broken') continue;
          if (d.close[i] > z.top) z.st = 'broken';
          else if (d.high[i] >= z.bot) {
            if (z.st === 'fresh' && d.close[i] < z.bot && d.close[i] < d.open[i]) sigs.push({ i, dir: -1, stop: z.top + pad });
            z.st = 'tested';
          }
        }
        const nd = dem.filter((z) => z.st !== 'broken' && z.top <= d.close[i]).sort((x, y) => y.top - x.top)[0];
        const ns = sup.filter((z) => z.st !== 'broken' && z.bot >= d.close[i]).sort((x, y) => x.bot - y.bot)[0];
        if (nd) [o.dTop[i], o.dBot[i]] = [nd.top, nd.bot];
        if (ns) [o.sTop[i], o.sBot[i]] = [ns.top, ns.bot];
      }
      return { ...o, ...runTrades(d, sigs, { targetR: N(p, 'targetR') }) };
    },
  ),
  // 14 ── ORB + confluence signals (breakout / retest / failed-breakout fade)
  def(
    'cp_orbconf',
    'Opening Range + Confluence Signals',
    'ORB+',
    'Opening range (default 9:30–9:45 New York) and session VWAP. Up to three signal types a session: 1) breakout — the first close beyond the range with volume ≥ Spike × its 20-bar average (skipped without volume) and price on the same side of VWAP; 2) retest — after a breakout, a bar that trades back to the range edge and closes away from it with RSI on the breakout side of 50; 3) failed-breakout fade — after a breakout, a close back through the opposite side of the range. Stop: the opposite range edge (breakout / retest) or the session extreme (fade); target in R; flat at the session close.',
    [sel('tz', 'Session clock', 'New York', TZ_OPTS), int('open', 'Range start (hhmm)', 930, 0, 2359), int('orMin', 'Range length (minutes)', 15, 1, 240), int('close', 'Flat at (hhmm)', 1600, 0, 2359), flt('spike', 'Volume spike ×', 1.5, 0, 10, 0.1), flt('targetR', 'Target (R)', 2, 0.25, 20, 0.25)],
    [step('orh', 'OR high', GOLD, 2), step('orl', 'OR low', GOLD, 2), line('vwap', 'VWAP', BLUE), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const c = clock(d.time, S(p, 'tz'));
      if (!intraday(c)) return { orh: NaNs(n), orl: NaNs(n), vwap: NaNs(n), ...runTrades(d, [], { targetR: 0 }) };
      const o = hhmm(N(p, 'open'));
      const flat = hhmm(N(p, 'close'));
      const { hi, lo } = dayRange(d, c, o, N(p, 'orMin'));
      const hlc3 = d.close.map((x, i) => (d.high[i] + d.low[i] + x) / 3);
      const { vwap } = sessionVwap(hlc3, d.volume, dayKeys(c, o, flat));
      const r = rsi(d.close, 14);
      const vAvg = sma(d.volume, 20);
      const hasVol = d.volume.some((v) => v > 0);
      const sigs: Sig[] = [];
      let day = NaN;
      let brk = 0;
      let used = { b: false, r: false, f: false };
      let sHi = -Infinity;
      let sLo = Infinity;
      for (let i = 1; i < n; i++) {
        if (c.day[i] !== day) {
          day = c.day[i];
          brk = 0;
          used = { b: false, r: false, f: false };
          sHi = -Infinity;
          sLo = Infinity;
        }
        if (c.min[i] >= o) {
          sHi = Math.max(sHi, d.high[i]);
          sLo = Math.min(sLo, d.low[i]);
        }
        if (!ok(hi[i]) || c.min[i] >= flat) continue;
        const spikeOk = !hasVol || d.volume[i] >= N(p, 'spike') * vAvg[i];
        if (!brk && !used.b) {
          const dir = d.close[i] > hi[i] ? 1 : d.close[i] < lo[i] ? -1 : 0;
          if (dir) {
            brk = dir;
            used.b = true;
            if (spikeOk && ok(vwap[i]) && dir * (d.close[i] - vwap[i]) > 0) sigs.push({ i, dir: dir as 1 | -1, stop: dir > 0 ? lo[i] : hi[i] });
            continue;
          }
        }
        if (brk && !used.f && (brk > 0 ? d.close[i] < lo[i] : d.close[i] > hi[i])) {
          used.f = true;
          sigs.push({ i, dir: (-brk) as 1 | -1, stop: brk > 0 ? sHi : sLo });
          continue;
        }
        if (brk && !used.r) {
          const edge = brk > 0 ? hi[i] : lo[i];
          if ((brk > 0 ? d.low[i] <= edge && d.close[i] > edge && r[i] > 50 : d.high[i] >= edge && d.close[i] < edge && r[i] < 50)) {
            used.r = true;
            sigs.push({ i, dir: brk as 1 | -1, stop: brk > 0 ? lo[i] : hi[i] });
          }
        }
      }
      return { orh: hi, orl: lo, vwap, ...runTrades(d, sigs, { targetR: N(p, 'targetR'), exitAt: (i) => c.min[i] + c.barMin >= flat || (i + 1 < n && c.day[i + 1] !== c.day[i]) }) };
    },
  ),
  // 15 ── Sigma momentum bands
  def(
    'cp_sigma',
    'Sigma Momentum Bands',
    'Sigma',
    'Bollinger-style bands (SMA Length ± Sigma × σ). BUY when price tagged the lower band within the last 3 bars and RSI(14) turns up from below the oversold level; SELL when it tagged the upper band and RSI turns down from above the overbought level. Stop ATR, target in R.',
    [int('len', 'Length', 20, 5, 300), flt('mult', 'Sigma', 2, 0.5, 5, 0.1), flt('os', 'Oversold', 35, 5, 50, 1), flt('ob', 'Overbought', 65, 50, 95, 1), ...riskInputs(1.5, 2)],
    [line('basis', 'Basis', GREY), line('upper', 'Upper', RED), line('lower', 'Lower', GREEN), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const basis = sma(d.close, N(p, 'len'));
      const sd = stdev(d.close, N(p, 'len'));
      const upper = basis.map((b, i) => b + N(p, 'mult') * sd[i]);
      const lower = basis.map((b, i) => b - N(p, 'mult') * sd[i]);
      const r = rsi(d.close, 14);
      const a = atr(d, 14);
      const sigs: Sig[] = [];
      for (let i = 3; i < n; i++) {
        const tagL = [0, 1, 2].some((k) => d.low[i - k] <= lower[i - k]);
        const tagU = [0, 1, 2].some((k) => d.high[i - k] >= upper[i - k]);
        if (tagL && r[i - 1] < N(p, 'os') && r[i] > r[i - 1]) sigs.push({ i, dir: 1, stop: atrStop(1, d.close[i], a[i], N(p, 'stopAtr')) });
        else if (tagU && r[i - 1] > N(p, 'ob') && r[i] < r[i - 1]) sigs.push({ i, dir: -1, stop: atrStop(-1, d.close[i], a[i], N(p, 'stopAtr')) });
      }
      return { basis, upper, lower, ...runTrades(d, sigs, { targetR: N(p, 'targetR'), reverse: B(p, 'reverse') }) };
    },
  ),
  // 16 ── VWAP deviation reversion (1σ / 2σ)
  def(
    'cp_vwaprev',
    'VWAP Deviation Reversion (1σ / 2σ)',
    'VWAPrev',
    'Session VWAP with 1σ and 2σ bands from the running volume-weighted variance. A BUY arms when a bar closes below the 2σ band and fires when price then closes back above the 1σ band; SELL mirrors above. Stop just beyond the extreme reached while armed, target = VWAP.',
    [sel('tz', 'Session clock', 'New York', TZ_OPTS), int('from', 'Session start (hhmm, 0 = whole day)', 0, 0, 2359), int('to', 'Session end (hhmm)', 2359, 0, 2359), flt('pad', 'Stop beyond the extreme (× ATR)', 0.25, 0, 5, 0.05)],
    [line('vwap', 'VWAP', BLUE, 2), line('u1', '+1σ', GREY), line('l1', '−1σ', GREY), line('u2', '+2σ', RED), line('l2', '−2σ', GREEN), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const c = clock(d.time, S(p, 'tz'));
      const f = N(p, 'from');
      const keys = f > 0 ? dayKeys(c, hhmm(f), hhmm(N(p, 'to'))) : dayKeys(c);
      const hlc3 = d.close.map((x, i) => (d.high[i] + d.low[i] + x) / 3);
      const { vwap, sd } = sessionVwap(hlc3, d.volume, keys);
      const u1 = vwap.map((v, i) => v + sd[i]);
      const l1 = vwap.map((v, i) => v - sd[i]);
      const u2 = vwap.map((v, i) => v + 2 * sd[i]);
      const l2 = vwap.map((v, i) => v - 2 * sd[i]);
      const a = atr(d, 14);
      const sigs: Sig[] = [];
      let arm = 0;
      let ext = NaN;
      for (let i = 1; i < n; i++) {
        if (keys[i] !== keys[i - 1]) arm = 0;
        if (!ok(vwap[i]) || !(sd[i] > 0)) continue;
        if (d.close[i] < l2[i]) {
          if (arm !== 1) ext = d.low[i];
          arm = 1;
        } else if (d.close[i] > u2[i]) {
          if (arm !== -1) ext = d.high[i];
          arm = -1;
        }
        if (arm === 1) ext = Math.min(ext, d.low[i]);
        if (arm === -1) ext = Math.max(ext, d.high[i]);
        const pad = N(p, 'pad') * (ok(a[i]) ? a[i] : 0);
        if (arm === 1 && d.close[i] > l1[i] && d.close[i - 1] <= l1[i - 1]) {
          sigs.push({ i, dir: 1, stop: ext - pad, target: vwap[i] });
          arm = 0;
        } else if (arm === -1 && d.close[i] < u1[i] && d.close[i - 1] >= u1[i - 1]) {
          sigs.push({ i, dir: -1, stop: ext + pad, target: vwap[i] });
          arm = 0;
        }
      }
      return { vwap, u1, l1, u2, l2, ...runTrades(d, sigs, { targetR: 0 }) };
    },
  ),
  // 17 ── StdDev EMA ribbon (pullback / continuation)
  def(
    'cp_sdribbon',
    'StdDev EMA Ribbon (Pullback / Continuation)',
    'SDribbon',
    'EMA 20 and EMA 50, each wrapped in a ± Cloud × σ(20) band. Trend = EMA 20 above / below EMA 50. Pullback BUY: in an uptrend, price tagged the fast EMA’s lower band within the last 3 bars and now closes back above the fast EMA. Continuation BUY: in an uptrend, the first close above the fast EMA’s upper band. SELLs mirror. Stop ATR, target in R.',
    [flt('cloud', 'Cloud × σ', 1, 0.1, 4, 0.1), bool('pull', 'Pullback signals', true), bool('cont', 'Continuation signals', true), ...riskInputs(1.5, 2)],
    [line('e20', 'EMA 20', '#4DD0E1', 2), line('e20u', 'EMA 20 +σ', '#4DD0E1'), line('e20l', 'EMA 20 −σ', '#4DD0E1'), line('e50', 'EMA 50', GOLD, 2), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const e20 = ema(d.close, 20);
      const e50 = ema(d.close, 50);
      const sd = stdev(d.close, 20);
      const e20u = e20.map((e, i) => e + N(p, 'cloud') * sd[i]);
      const e20l = e20.map((e, i) => e - N(p, 'cloud') * sd[i]);
      const a = atr(d, 14);
      const sigs: Sig[] = [];
      for (let i = 3; i < n; i++) {
        const up = e20[i] > e50[i];
        const dn = e20[i] < e50[i];
        const st = (dir: 1 | -1) => atrStop(dir, d.close[i], a[i], N(p, 'stopAtr'));
        if (B(p, 'pull')) {
          if (up && [1, 2, 3].some((k) => d.low[i - k] <= e20l[i - k]) && d.close[i] > e20[i] && d.close[i - 1] <= e20[i - 1]) sigs.push({ i, dir: 1, stop: st(1) });
          else if (dn && [1, 2, 3].some((k) => d.high[i - k] >= e20u[i - k]) && d.close[i] < e20[i] && d.close[i - 1] >= e20[i - 1]) sigs.push({ i, dir: -1, stop: st(-1) });
        }
        if (B(p, 'cont')) {
          if (up && d.close[i] > e20u[i] && d.close[i - 1] <= e20u[i - 1]) sigs.push({ i, dir: 1, stop: st(1) });
          else if (dn && d.close[i] < e20l[i] && d.close[i - 1] >= e20l[i - 1]) sigs.push({ i, dir: -1, stop: st(-1) });
        }
      }
      return { e20, e20u, e20l, e50, ...runTrades(d, sigs, { targetR: N(p, 'targetR'), reverse: B(p, 'reverse') }) };
    },
  ),
  // 18 ── Auction market theory reversal (POC / HVN / LVN over a rolling window)
  def(
    'cp_amt',
    'Auction Market Reversal (POC / HVN / LVN)',
    'AMT',
    'Volume profile of the last Window bars (Rows price rows, each bar’s volume spread over its range). POC = the busiest row; HVN = rows ≥ 1.5 × the average row, LVN = rows ≤ 0.5 ×. Trend = close vs EMA 50. SELL when, in an uptrend, a bar tags an HVN above the POC and closes back below it; BUY when, in a downtrend, a bar tags an LVN below the POC and closes back above it (the build’s opposing-side reversal). Stop beyond the bar, target = the POC. Needs volume.',
    [int('win', 'Window (bars)', 50, 10, 500), int('rows', 'Rows', 30, 10, 100), flt('pad', 'Stop beyond the bar (× ATR)', 0.25, 0, 5, 0.05)],
    [step('poc', 'POC', BLUE, 2), step('hvn', 'Nearest HVN', GREEN), step('lvn', 'Nearest LVN', RED), line('trendE', 'EMA 50', GREY), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const W = N(p, 'win');
      const R = N(p, 'rows');
      const trendE = ema(d.close, 50);
      const a = atr(d, 14);
      const poc = NaNs(n);
      const hvn = NaNs(n);
      const lvn = NaNs(n);
      const sigs: Sig[] = [];
      if (!d.volume.some((v) => v > 0)) return { poc, hvn, lvn, trendE, ...runTrades(d, [], { targetR: 0 }) };
      for (let i = W; i < n; i++) {
        let hi = -Infinity;
        let lo = Infinity;
        for (let k = i - W; k < i; k++) {
          hi = Math.max(hi, d.high[k]);
          lo = Math.min(lo, d.low[k]);
        }
        if (!(hi > lo)) continue;
        const rowH = (hi - lo) / R;
        const vol = new Array<number>(R).fill(0);
        for (let k = i - W; k < i; k++) {
          const a0 = Math.max(0, Math.floor((d.low[k] - lo) / rowH));
          const a1 = Math.min(R - 1, Math.floor((d.high[k] - lo) / rowH));
          const share = (d.volume[k] || 0) / (a1 - a0 + 1);
          for (let r = a0; r <= a1; r++) vol[r] += share;
        }
        const avg = vol.reduce((x, y) => x + y, 0) / R;
        let pr = 0;
        for (let r = 1; r < R; r++) if (vol[r] > vol[pr]) pr = r;
        const mid = (r: number) => lo + (r + 0.5) * rowH;
        poc[i] = mid(pr);
        const c = d.close[i];
        const hv = vol.map((v, r) => (v >= 1.5 * avg ? mid(r) : NaN)).filter(ok);
        const lv = vol.map((v, r) => (v <= 0.5 * avg ? mid(r) : NaN)).filter(ok);
        const nearH = hv.sort((x, y) => Math.abs(x - c) - Math.abs(y - c))[0];
        const nearL = lv.sort((x, y) => Math.abs(x - c) - Math.abs(y - c))[0];
        if (nearH !== undefined) hvn[i] = nearH;
        if (nearL !== undefined) lvn[i] = nearL;
        const pad = N(p, 'pad') * (ok(a[i]) ? a[i] : 0);
        if (c > trendE[i] && nearH !== undefined && nearH > poc[i] && d.high[i] >= nearH && c < nearH) sigs.push({ i, dir: -1, stop: d.high[i] + pad, target: poc[i] });
        else if (c < trendE[i] && nearL !== undefined && nearL < poc[i] && d.low[i] <= nearL && c > nearL) sigs.push({ i, dir: 1, stop: d.low[i] - pad, target: poc[i] });
      }
      return { poc, hvn, lvn, trendE, ...runTrades(d, sigs, { targetR: 0 }) };
    },
  ),
];

/** Every one with its Trade direction input (With / Opposite / Mirror). */
const PACK: IndicatorDef[] = DEFS.map(withDirection);
registerIndicators(PACK);
export const COMMUNITY_INDICATORS = PACK;
