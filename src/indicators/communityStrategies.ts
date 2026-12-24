/**
 * Community pack — strategies: the agenticks.ca community strategies and backtests, each as a chart study that draws its
 * BUY / SELL markers and the live trade (entry, stop, target), with every rule's parameters in Settings. The Community
 * scanner (communityScan.ts) reads the same outputs for the live state and the record of past trades.
 *
 * Built from the published rules, on closed bars only. Where a rule leans on another timeframe (a 4h / daily filter) it
 * is approximated with a longer average on the chart's own bars, so nothing looks into a bar that has not closed.
 *
 * Loaded for its side effect from main.ts, after communityPack.
 */
import { atr, dmi, ema, highest, type IndicatorDef, lowest, type Ohlcv, registerIndicators, rsi, sessionVwap, sma, stdev, stoch } from './library';
import { CAT, def, tradeOutputs } from './communityPack';
import { B, bool, clock, dayKeys, dayRange, flipNow, flt, hhmm, int, intraday, lastPivots, N, NaNs, ok, relVol, runTrades, S, sel, type Sig, TZ_OPTS, withDirection } from './communityCore';
import type { OutputDef } from './library';


const GOLD = '#F5B301';
const BLUE = '#2962FF';
const GREY = '#787B86';
const line = (id: string, title: string, color: string, width = 1, extra: Partial<OutputDef> = {}): OutputDef => ({ id, title, kind: 'line', color, width, ...extra });
const step = (id: string, title: string, color: string, width = 1): OutputDef => ({ id, title, kind: 'step', color, width });
const tz = () => sel('tz', 'Session clock', 'New York', TZ_OPTS);
const flatAt = (c: ReturnType<typeof clock>, n: number, flat: number) => (i: number) => c.min[i] + c.barMin >= flat || (i + 1 < n && c.day[i + 1] !== c.day[i]);
void CAT;

const DEFS: IndicatorDef[] = [
  // ── Opening range breakout (the ORB family: 15m NQ/ES, 30m ADX, 10m 2R, London + NY…)
  def(
    'cs_orb',
    'Opening Range Breakout (configurable)',
    'ORB',
    'Range = the first Range minutes from Range start (New York clock by default). Entry on the first close beyond the range inside the entry window. Optional filters: price on the breakout side of session VWAP, ADX(14) ≥ ADX min, price on the breakout side of the EMA. Stop at the opposite side of the range (or its midpoint), target in R of that risk. Up to Max trades a day, long-only if set; flat at Flat at. A second range (e.g. London 3:00) can run the same rules.',
    [tz(), int('start', 'Range start (hhmm)', 930, 0, 2359), int('len', 'Range length (minutes)', 15, 1, 240), int('winEnd', 'Last entry (hhmm)', 1130, 0, 2359), int('flat', 'Flat at (hhmm)', 1545, 0, 2359), sel('stopAt', 'Stop', 'Opposite side', ['Opposite side', 'Range midpoint']), flt('targetR', 'Target (R)', 1, 0.1, 10, 0.1), int('maxTrades', 'Max trades a day', 1, 1, 5), bool('longOnly', 'Long only', false), bool('vwapF', 'VWAP filter', false), flt('adxMin', 'ADX min (0 = off)', 0, 0, 60, 1), int('emaF', 'EMA filter (0 = off)', 0, 0, 500), int('start2', 'Second range start (hhmm, 0 = off)', 0, 0, 2359)],
    [step('orh', 'Range high', GOLD, 2), step('orl', 'Range low', GOLD, 2), line('vwap', 'VWAP', BLUE, 1, { hidden: true }), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const c = clock(d.time, S(p, 'tz'));
      if (!intraday(c)) return { orh: NaNs(n), orl: NaNs(n), vwap: NaNs(n), ...runTrades(d, [], { targetR: 0 }) };
      const flat = hhmm(N(p, 'flat'));
      const winEnd = hhmm(N(p, 'winEnd'));
      const hlc3 = d.close.map((x, i) => (d.high[i] + d.low[i] + x) / 3);
      const { vwap } = sessionVwap(hlc3, d.volume, dayKeys(c));
      const adx = N(p, 'adxMin') > 0 ? dmi(d, 14, 14).adx : NaNs(n);
      const e = N(p, 'emaF') > 0 ? ema(d.close, N(p, 'emaF')) : NaNs(n);
      const ranges = [hhmm(N(p, 'start'))];
      if (N(p, 'start2') > 0) ranges.push(hhmm(N(p, 'start2')));
      const sigs: Sig[] = [];
      let orhOut = NaNs(n);
      let orlOut = NaNs(n);
      for (const [k, start] of ranges.entries()) {
        const { hi, lo } = dayRange(d, c, start, N(p, 'len'));
        if (k === 0) [orhOut, orlOut] = [hi, lo];
        const end = k === 0 ? winEnd : start + Math.max(60, winEnd - ranges[0]);
        let day = NaN;
        let count = 0;
        let side = 0;
        for (let i = 1; i < n; i++) {
          if (c.day[i] !== day) {
            day = c.day[i];
            count = 0;
            side = 0;
          }
          if (!ok(hi[i]) || c.min[i] > end || c.min[i] >= flat || count >= N(p, 'maxTrades')) continue;
          const dir = d.close[i] > hi[i] ? 1 : d.close[i] < lo[i] ? -1 : 0;
          if (!dir || dir === side) continue;
          // A new signal needs the close back inside the range first (no re-entry on the same push).
          const prevIn = d.close[i - 1] <= hi[i - 1] && d.close[i - 1] >= lo[i - 1];
          if (ok(hi[i - 1]) && !prevIn) continue;
          side = dir;
          if (dir < 0 && B(p, 'longOnly')) continue;
          if (B(p, 'vwapF') && !(ok(vwap[i]) && dir * (d.close[i] - vwap[i]) > 0)) continue;
          if (N(p, 'adxMin') > 0 && !(adx[i] >= N(p, 'adxMin'))) continue;
          if (ok(e[i]) && !(dir * (d.close[i] - e[i]) > 0)) continue;
          const stop = S(p, 'stopAt') === 'Range midpoint' ? (hi[i] + lo[i]) / 2 : dir > 0 ? lo[i] : hi[i];
          sigs.push({ i, dir: dir as 1 | -1, stop });
          count++;
        }
      }
      sigs.sort((a, b) => a.i - b.i);
      return { orh: orhOut, orl: orlOut, vwap, ...runTrades(d, sigs, { targetR: N(p, 'targetR'), exitAt: flatAt(c, n, flat) }) };
    },
  ),
  // ── VWAP open trend (first 15-minute bar vs VWAP)
  def(
    'cs_vwapopen',
    'VWAP Open Trend',
    'VWAPopen',
    'At the close of the first bar of the session that ends at or after Decide at (default 9:45 New York), go long if the close is above the session VWAP, short if below. Fixed stop and target in points (1:1 by default) or in ATR; flat at Flat at.',
    [tz(), int('open', 'Session open (hhmm)', 930, 0, 2359), int('decide', 'Decide at (hhmm)', 945, 0, 2359), int('flat', 'Flat at (hhmm)', 1600, 0, 2359), sel('unit', 'Stop / target unit', 'ATR', ['ATR', 'Points']), flt('stop', 'Stop', 1, 0.01, 1e5, 0.25), flt('target', 'Target', 1, 0.01, 1e5, 0.25)],
    [line('vwap', 'VWAP', BLUE, 2), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const c = clock(d.time, S(p, 'tz'));
      const o = hhmm(N(p, 'open'));
      const flat = hhmm(N(p, 'flat'));
      const hlc3 = d.close.map((x, i) => (d.high[i] + d.low[i] + x) / 3);
      const { vwap } = sessionVwap(hlc3, d.volume, dayKeys(c, o, flat));
      if (!intraday(c)) return { vwap, ...runTrades(d, [], { targetR: 0 }) };
      const a = atr(d, 14);
      const dec = hhmm(N(p, 'decide'));
      const sigs: Sig[] = [];
      let day = NaN;
      for (let i = 0; i < n; i++) {
        if (c.day[i] === day || c.min[i] < o || c.min[i] + c.barMin < dec || c.min[i] >= flat || !ok(vwap[i])) continue;
        day = c.day[i];
        const dir: 1 | -1 = d.close[i] >= vwap[i] ? 1 : -1;
        const u = S(p, 'unit') === 'ATR' ? a[i] : 1;
        if (!ok(u)) continue;
        sigs.push({ i, dir, stop: d.close[i] - dir * N(p, 'stop') * u, target: d.close[i] + dir * N(p, 'target') * u });
      }
      return { vwap, ...runTrades(d, sigs, { targetR: 0, exitAt: flatAt(c, n, flat) }) };
    },
  ),
  // ── EMA crossover (40/60, 20/50…)
  def(
    'cs_emacross',
    'EMA Crossover (ATR or swing stop)',
    'EMAx',
    'BUY when the fast EMA crosses above the slow EMA, SELL when it crosses below. Stop: ATR × Stop from the entry or the swing extreme of the last Swing bars; target in R. The opposite cross reverses the position when set (an always-in system with Target 0).',
    [int('fast', 'Fast EMA', 40, 2, 400), int('slow', 'Slow EMA', 60, 3, 800), sel('stopMode', 'Stop', 'ATR', ['ATR', 'Swing']), flt('stopAtr', 'Stop ATR ×', 2, 0.1, 20, 0.1), int('swing', 'Swing bars', 10, 2, 100), flt('targetR', 'Target (R, 0 = until the opposite cross)', 2, 0, 20, 0.25), bool('reverse', 'Opposite cross reverses', true), bool('longOnly', 'Long only', false)],
    [line('f', 'Fast EMA', '#4DD0E1', 2), line('s', 'Slow EMA', GOLD, 2), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const f = ema(d.close, N(p, 'fast'));
      const s = ema(d.close, N(p, 'slow'));
      const a = atr(d, 14);
      const lo = lowest(d.low, N(p, 'swing'));
      const hi = highest(d.high, N(p, 'swing'));
      const sigs: Sig[] = [];
      for (let i = 1; i < n; i++) {
        const up = f[i - 1] <= s[i - 1] && f[i] > s[i];
        const dn = f[i - 1] >= s[i - 1] && f[i] < s[i];
        if (!up && !dn) continue;
        const dir: 1 | -1 = up ? 1 : -1;
        const stop = S(p, 'stopMode') === 'Swing' ? (dir > 0 ? lo[i] : hi[i]) : ok(a[i]) ? d.close[i] - dir * N(p, 'stopAtr') * a[i] : undefined;
        sigs.push({ i, dir, stop });
      }
      // Long only: a down cross only closes the long (no short is opened).
      const longOnly = B(p, 'longOnly');
      const t = runTrades(d, longOnly ? sigs.filter((x) => x.dir > 0) : sigs, {
        targetR: N(p, 'targetR'),
        reverse: B(p, 'reverse') && !longOnly,
        exitAt: (i, dir) => (dir > 0 ? f[i] < s[i] : f[i] > s[i]),
      });
      return { f, s, ...t };
    },
  ),
  // ── Overnight hold (close → next open; the 6 PM ET long)
  def(
    'cs_overnight',
    'Overnight Hold (close → open)',
    'Overnight',
    'Buy at the close of the bar that ends at Buy at and sell at the open of the first bar at or after Sell at, every weekday chosen (default: buy 16:00, sell 9:30 New York — the overnight session; set Buy at 18:00 for the 6 PM long). Optional trend filter: only when the close is above its SMA. No stop: the record shows the raw overnight drift.',
    [tz(), int('buy', 'Buy at (hhmm)', 1600, 0, 2359), int('sell', 'Sell at (hhmm)', 930, 0, 2359), int('smaF', 'Trend SMA filter (0 = off)', 0, 0, 500), bool('fri', 'Hold over the weekend (Friday)', false)],
    [...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const c = clock(d.time, S(p, 'tz'));
      if (!intraday(c)) return runTrades(d, [], { targetR: 0 });
      const bAt = hhmm(N(p, 'buy'));
      const sAt = hhmm(N(p, 'sell'));
      const f = N(p, 'smaF') > 0 ? sma(d.close, N(p, 'smaF')) : NaNs(n);
      const sigs: Sig[] = [];
      for (let i = 0; i < n - 1; i++) {
        // The bar that ends at Buy at (its close is the Buy at price).
        if (!(c.min[i] < bAt && c.min[i] + c.barMin >= bAt)) continue;
        if (c.wd[i] === 0 || c.wd[i] === 6 || (c.wd[i] === 5 && !B(p, 'fri'))) continue;
        if (ok(f[i]) && !(d.close[i] > f[i])) continue;
        sigs.push({ i, dir: 1 });
      }
      // Exit at the open of the first bar that starts at or after Sell at: the same day when Sell at is later, else a later day.
      return runTradesTimed(d, sigs, (i, from) => c.min[i] >= sAt && (sAt > bAt ? c.day[i] === c.day[from] : c.day[i] > c.day[from]));
    },
  ),
  // ── IBS mean reversion (daily)
  def(
    'cs_ibs',
    'IBS Mean Reversion',
    'IBS',
    'Internal bar strength IBS = (close − low) ÷ (high − low). BUY at the close when IBS < Entry IBS (and the close is above the trend SMA, when on); exit at the close when IBS > Exit IBS or the close is above the previous bar’s high, or after Max hold bars. Built for daily bars; works on any timeframe.',
    [flt('entry', 'Entry IBS below', 0.2, 0.01, 0.5, 0.01), flt('exit', 'Exit IBS above', 0.8, 0.5, 0.99, 0.01), int('smaF', 'Trend SMA (0 = off)', 200, 0, 500), int('maxHold', 'Max hold (bars)', 10, 1, 100), bool('shorts', 'Also short (IBS > 1 − Entry, below the SMA)', false)],
    [{ id: 'ibs', title: 'IBS', kind: 'line', color: GREY, hidden: true }, line('smaL', 'Trend SMA', GREY), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const ibs = d.close.map((x, i) => (d.high[i] > d.low[i] ? (x - d.low[i]) / (d.high[i] - d.low[i]) : 0.5));
      const smaL = N(p, 'smaF') > 0 ? sma(d.close, N(p, 'smaF')) : NaNs(n);
      const sigs: Sig[] = [];
      for (let i = 1; i < n; i++) {
        if (ibs[i] < N(p, 'entry') && (!ok(smaL[i]) || d.close[i] > smaL[i])) sigs.push({ i, dir: 1 });
        else if (B(p, 'shorts') && ibs[i] > 1 - N(p, 'entry') && (!ok(smaL[i]) || d.close[i] < smaL[i])) sigs.push({ i, dir: -1 });
      }
      const t = runTrades(d, sigs, {
        targetR: 0,
        maxHold: N(p, 'maxHold'),
        exitAt: (i, dir) => (dir > 0 ? ibs[i] > N(p, 'exit') || d.close[i] > d.high[i - 1] : ibs[i] < 1 - N(p, 'exit') || d.close[i] < d.low[i - 1]),
      });
      return { ibs, smaL, ...t };
    },
  ),
  // ── Vix Fix + Stoch RSI
  def(
    'cs_vixstoch',
    'Williams Vix Fix + Stoch RSI',
    'VixStoch',
    'Williams Vix Fix WVF = (highest close of 22 − low) ÷ highest close × 100. A fear spike is WVF above its 20-bar mean + 2σ or above 85 % of its 50-bar high. BUY when a spike happened within the last 3 bars and Stoch RSI %K crosses above %D below the Oversold line. Exit when %K crosses below %D above the Overbought line, at the ATR stop, or at Target R.',
    [int('pd', 'WVF lookback', 22, 5, 100), flt('os', 'Oversold', 20, 1, 50, 1), flt('ob', 'Overbought', 80, 50, 99, 1), flt('stopAtr', 'Stop (× ATR)', 2, 0.1, 20, 0.1), flt('targetR', 'Target (R, 0 = by the exit rule)', 0, 0, 20, 0.25)],
    [...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const hc = highest(d.close, N(p, 'pd'));
      const wvf = d.low.map((l, i) => (ok(hc[i]) && hc[i] > 0 ? ((hc[i] - l) / hc[i]) * 100 : NaN));
      const mid = sma(wvf, 20);
      const sd = stdev(wvf, 20);
      const rh = highest(wvf, 50);
      const spike = wvf.map((w, i) => w >= mid[i] + 2 * sd[i] || w >= 0.85 * rh[i]);
      const r = rsi(d.close, 14);
      const k = sma(stoch(r, r, r, 14), 3);
      const dd = sma(k, 3);
      const a = atr(d, 14);
      const sigs: Sig[] = [];
      for (let i = 3; i < n; i++) {
        const recent = spike[i] || spike[i - 1] || spike[i - 2];
        if (recent && k[i - 1] <= dd[i - 1] && k[i] > dd[i] && k[i] < N(p, 'os') + 10 && Math.min(k[i - 1], k[i]) <= N(p, 'os') + 5) sigs.push({ i, dir: 1, stop: ok(a[i]) ? d.close[i] - N(p, 'stopAtr') * a[i] : undefined });
      }
      return runTrades(d, sigs, { targetR: N(p, 'targetR'), exitAt: (i) => k[i - 1] >= dd[i - 1] && k[i] < dd[i] && k[i - 1] >= N(p, 'ob') });
    },
  ),
  // ── Bollinger squeeze breakout
  def(
    'cs_bbsqueeze',
    'Bollinger Squeeze Breakout',
    'BBsqueeze',
    'Squeeze = Bollinger bands (20, 2σ) inside the Keltner channel (EMA 20 ± KC × ATR 20). After at least Min bars of squeeze, BUY on the first close above the upper Bollinger band (SELL below the lower) once the squeeze releases. Stop = ATR × Stop, target in R (2R by default).',
    [flt('kc', 'Keltner × ATR', 1.5, 0.5, 4, 0.1), int('minSq', 'Min squeeze bars', 6, 1, 100), int('within', 'Release window (bars)', 10, 1, 100), flt('stopAtr', 'Stop (× ATR)', 1.5, 0.1, 20, 0.1), flt('targetR', 'Target (R)', 2, 0.25, 20, 0.25)],
    [line('bu', 'BB upper', '#7E57C2'), line('bl', 'BB lower', '#7E57C2'), line('ku', 'KC upper', GREY), line('kl', 'KC lower', GREY), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const m = sma(d.close, 20);
      const sd = stdev(d.close, 20);
      const bu = m.map((x, i) => x + 2 * sd[i]);
      const bl = m.map((x, i) => x - 2 * sd[i]);
      const e = ema(d.close, 20);
      const a20 = atr(d, 20);
      const ku = e.map((x, i) => x + N(p, 'kc') * a20[i]);
      const kl = e.map((x, i) => x - N(p, 'kc') * a20[i]);
      const a = atr(d, 14);
      const sigs: Sig[] = [];
      let run = 0;
      let armedUntil = -1;
      for (let i = 1; i < n; i++) {
        const sq = bu[i] < ku[i] && bl[i] > kl[i];
        if (sq) run++;
        else {
          if (run >= N(p, 'minSq')) armedUntil = i + N(p, 'within');
          run = 0;
        }
        if (i > armedUntil || sq) continue;
        const dir = d.close[i] > bu[i] ? 1 : d.close[i] < bl[i] ? -1 : 0;
        if (!dir) continue;
        sigs.push({ i, dir: dir as 1 | -1, stop: ok(a[i]) ? d.close[i] - dir * N(p, 'stopAtr') * a[i] : undefined });
        armedUntil = -1;
      }
      return { bu, bl, ku, kl, ...runTrades(d, sigs, { targetR: N(p, 'targetR') }) };
    },
  ),
  // ── AM range sweep reversal (7:00–9:25 range)
  def(
    'cs_amsweep',
    'AM Range Sweep Reversal',
    'AMsweep',
    'Pre-market range = high / low of the bars from Range start to Range end (default 7:00–9:25 New York). After the open, a sweep is a bar that trades beyond the range and closes back inside it: sweep of the high → SELL, of the low → BUY. Stop just beyond the sweep extreme, target = the opposite side of the range (or Target R when that is closer than 1R). One trade a session; flat at Flat at.',
    [tz(), int('from', 'Range start (hhmm)', 700, 0, 2359), int('to', 'Range end (hhmm)', 925, 0, 2359), int('last', 'Last entry (hhmm)', 1130, 0, 2359), int('flat', 'Flat at (hhmm)', 1600, 0, 2359), flt('pad', 'Stop beyond the extreme (× ATR)', 0.1, 0, 5, 0.05), flt('minR', 'Min target (R)', 1, 0.25, 10, 0.25)],
    [step('ah', 'AM high', GOLD, 2), step('al', 'AM low', GOLD, 2), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const c = clock(d.time, S(p, 'tz'));
      if (!intraday(c)) return { ah: NaNs(n), al: NaNs(n), ...runTrades(d, [], { targetR: 0 }) };
      const f = hhmm(N(p, 'from'));
      const { hi, lo } = dayRange(d, c, f, Math.max(1, hhmm(N(p, 'to')) - f));
      const a = atr(d, 14);
      const last = hhmm(N(p, 'last'));
      const flat = hhmm(N(p, 'flat'));
      const sigs: Sig[] = [];
      let day = NaN;
      for (let i = 0; i < n; i++) {
        if (!ok(hi[i]) || c.day[i] === day || c.min[i] > last || c.min[i] < hhmm(N(p, 'to'))) continue;
        const pad = N(p, 'pad') * (ok(a[i]) ? a[i] : 0);
        const minR = N(p, 'minR');
        if (d.high[i] > hi[i] && d.close[i] < hi[i] && d.close[i] > lo[i]) {
          const stop = d.high[i] + pad;
          const risk = stop - d.close[i];
          sigs.push({ i, dir: -1, stop, target: Math.min(lo[i], d.close[i] - minR * risk) });
          day = c.day[i];
        } else if (d.low[i] < lo[i] && d.close[i] > lo[i] && d.close[i] < hi[i]) {
          const stop = d.low[i] - pad;
          const risk = d.close[i] - stop;
          sigs.push({ i, dir: 1, stop, target: Math.max(hi[i], d.close[i] + minR * risk) });
          day = c.day[i];
        }
      }
      return { ah: hi, al: lo, ...runTrades(d, sigs, { targetR: 0, exitAt: flatAt(c, n, flat) }) };
    },
  ),
  // ── VWAP reclaim / loss
  def(
    'cs_vwapreclaim',
    'VWAP Reclaim / Loss',
    'VWAPrec',
    'BUY when a bar closes back above the session VWAP after at least Below bars closed under it (a reclaim), with relative volume ≥ RVOL min (skipped without volume); SELL on the mirror (a loss of VWAP). Stop = the lowest low (highest high) of the bars under (over) VWAP, target in R. The trend EMA filter, when on, keeps only reclaims above it and losses below it.',
    [tz(), int('below', 'Bars on the other side first', 3, 1, 50), flt('rvol', 'RVOL min', 1, 0, 5, 0.05), int('emaF', 'Trend EMA (0 = off)', 0, 0, 500), flt('targetR', 'Target (R)', 2, 0.25, 20, 0.25)],
    [line('vwap', 'VWAP', BLUE, 2), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const c = clock(d.time, S(p, 'tz'));
      const hlc3 = d.close.map((x, i) => (d.high[i] + d.low[i] + x) / 3);
      const keys = dayKeys(c);
      const { vwap } = sessionVwap(hlc3, d.volume, keys);
      const rv = relVol(d.volume, 20);
      const e = N(p, 'emaF') > 0 ? ema(d.close, N(p, 'emaF')) : NaNs(n);
      const sigs: Sig[] = [];
      let side = 0;
      let run = 0;
      for (let i = 0; i < n; i++) {
        if (i && keys[i] !== keys[i - 1]) {
          side = 0;
          run = 0;
        }
        if (!ok(vwap[i])) continue;
        const s = d.close[i] > vwap[i] ? 1 : -1;
        if (s === side) {
          run++;
          continue;
        }
        const volPass = !ok(rv[i]) || rv[i] >= N(p, 'rvol');
        if (side && run >= N(p, 'below') && volPass && (!ok(e[i]) || s * (d.close[i] - e[i]) > 0)) sigs.push({ i, dir: s as 1 | -1 });
        side = s;
        run = 1;
      }
      // Stop = the extreme of the run on the side just left.
      return { vwap, ...runTrades(d, sigsWithRunStops(d, sigs, vwap), { targetR: N(p, 'targetR') }) };
    },
  ),
  // ── 10 AM break and retest (PO3)
  def(
    'cs_10am',
    '10 AM Range Break & Retest',
    '10AM',
    'Range = the 9:30–10:00 New York high / low (accumulation). After 10:00 a close beyond the range is the break (manipulation over, distribution starts); entry on the first retest — a bar that trades back to the broken edge and closes away from it on the break side. Stop = the other side of the range or the retest extreme + pad, whichever is closer; target in R. Flat at Flat at.',
    [tz(), int('start', 'Range start (hhmm)', 930, 0, 2359), int('len', 'Range length (minutes)', 30, 5, 240), int('last', 'Last entry (hhmm)', 1200, 0, 2359), int('flat', 'Flat at (hhmm)', 1600, 0, 2359), sel('stopAt', 'Stop', 'Retest extreme', ['Retest extreme', 'Other side of the range']), flt('pad', 'Pad (× ATR)', 0.1, 0, 5, 0.05), flt('targetR', 'Target (R)', 2, 0.25, 20, 0.25)],
    [step('rh', 'Range high', GOLD, 2), step('rl', 'Range low', GOLD, 2), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const c = clock(d.time, S(p, 'tz'));
      if (!intraday(c)) return { rh: NaNs(n), rl: NaNs(n), ...runTrades(d, [], { targetR: 0 }) };
      const { hi, lo } = dayRange(d, c, hhmm(N(p, 'start')), N(p, 'len'));
      const a = atr(d, 14);
      const last = hhmm(N(p, 'last'));
      const flat = hhmm(N(p, 'flat'));
      const sigs: Sig[] = [];
      let day = NaN;
      let brk = 0;
      let done = false;
      for (let i = 0; i < n; i++) {
        if (c.day[i] !== day) {
          day = c.day[i];
          brk = 0;
          done = false;
        }
        if (!ok(hi[i]) || done || c.min[i] > last) continue;
        if (!brk) {
          brk = d.close[i] > hi[i] ? 1 : d.close[i] < lo[i] ? -1 : 0;
          continue;
        }
        const edge = brk > 0 ? hi[i] : lo[i];
        const pad = N(p, 'pad') * (ok(a[i]) ? a[i] : 0);
        if (brk > 0 ? d.low[i] <= edge && d.close[i] > edge : d.high[i] >= edge && d.close[i] < edge) {
          const stop = S(p, 'stopAt') === 'Other side of the range' ? (brk > 0 ? lo[i] : hi[i]) : brk > 0 ? d.low[i] - pad : d.high[i] + pad;
          sigs.push({ i, dir: brk as 1 | -1, stop });
          done = true;
        }
      }
      return { rh: hi, rl: lo, ...runTrades(d, sigs, { targetR: N(p, 'targetR'), exitAt: flatAt(c, n, flat) }) };
    },
  ),
  // ── RSI 30 / 70 reversal
  def(
    'cs_rsi3070',
    'RSI 30 / 70 Reversal',
    'RSI30/70',
    'BUY when RSI(Length) crosses back above Oversold, SELL when it crosses back below Overbought. Exit at the ATR stop, at Target R, or when RSI reaches the opposite level (the classic version), whichever comes first. Trend SMA filter optional.',
    [int('len', 'RSI length', 14, 2, 100), flt('os', 'Oversold', 30, 5, 50, 1), flt('ob', 'Overbought', 70, 50, 95, 1), int('smaF', 'Trend SMA (0 = off)', 0, 0, 500), flt('stopAtr', 'Stop (× ATR)', 2, 0.1, 20, 0.1), flt('targetR', 'Target (R, 0 = RSI exit only)', 0, 0, 20, 0.25)],
    [...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const r = rsi(d.close, N(p, 'len'));
      const f = N(p, 'smaF') > 0 ? sma(d.close, N(p, 'smaF')) : NaNs(n);
      const a = atr(d, 14);
      const sigs: Sig[] = [];
      for (let i = 1; i < n; i++) {
        const st = (dir: 1 | -1) => (ok(a[i]) ? d.close[i] - dir * N(p, 'stopAtr') * a[i] : undefined);
        if (r[i - 1] <= N(p, 'os') && r[i] > N(p, 'os') && (!ok(f[i]) || d.close[i] > f[i])) sigs.push({ i, dir: 1, stop: st(1) });
        else if (r[i - 1] >= N(p, 'ob') && r[i] < N(p, 'ob') && (!ok(f[i]) || d.close[i] < f[i])) sigs.push({ i, dir: -1, stop: st(-1) });
      }
      return runTrades(d, sigs, { targetR: N(p, 'targetR'), exitAt: (i, dir) => (dir > 0 ? r[i] >= N(p, 'ob') : r[i] <= N(p, 'os')) });
    },
  ),
  // ── Swing Fibonacci pullback (0.382–0.618)
  def(
    'cs_fibpull',
    'Swing Fib Pullback (0.382–0.618)',
    'FibPull',
    'Impulse = the last confirmed swing low → swing high (uptrend, both swings higher than the ones before) or high → low. When price retraces into the 0.382–0.618 zone and a bar closes back in the trend direction (an up bar in an uptrend), enter. Stop beyond the 0.786 level, target = the swing extreme (TP1) and the 1.272 extension (exit at Target).',
    [int('pivot', 'Swing pivot length', 5, 2, 30), sel('target', 'Target', 'Extension 1.272', ['Swing extreme', 'Extension 1.272', 'Extension 1.618'])],
    [step('f382', 'Fib 0.382', GREY), step('f618', 'Fib 0.618', GOLD), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const L = N(p, 'pivot');
      const pv = lastPivots(d, L);
      const f382 = NaNs(n);
      const f618 = NaNs(n);
      const sigs: Sig[] = [];
      let usedKey = '';
      // Which came last: the high or the low (tracked by the bar each pivot changed).
      let lastH = -1;
      let lastL = -1;
      for (let i = 1; i < n; i++) {
        if (pv.ph[i] !== pv.ph[i - 1]) lastH = i;
        if (pv.pl[i] !== pv.pl[i - 1]) lastL = i;
        const H = pv.ph[i];
        const Lo = pv.pl[i];
        if (!ok(H) || !ok(Lo) || !ok(pv.phPrev[i]) || !ok(pv.plPrev[i]) || !(H > Lo)) continue;
        const upTrend = H > pv.phPrev[i] && Lo > pv.plPrev[i] && lastH > lastL;
        const dnTrend = H < pv.phPrev[i] && Lo < pv.plPrev[i] && lastL > lastH;
        if (!upTrend && !dnTrend) continue;
        const rg = H - Lo;
        const ext = S(p, 'target') === 'Extension 1.618' ? 1.618 : S(p, 'target') === 'Extension 1.272' ? 1.272 : 1;
        if (upTrend) {
          const a = H - 0.382 * rg;
          const b = H - 0.618 * rg;
          f382[i] = a;
          f618[i] = b;
          const key = `u${H}|${Lo}`;
          if (key !== usedKey && d.low[i] <= a && d.close[i] >= b && d.close[i] > d.open[i] && d.close[i] < H) {
            sigs.push({ i, dir: 1, stop: H - 0.786 * rg, target: Lo + ext * rg });
            usedKey = key;
          }
        } else {
          const a = Lo + 0.382 * rg;
          const b = Lo + 0.618 * rg;
          f382[i] = a;
          f618[i] = b;
          const key = `d${H}|${Lo}`;
          if (key !== usedKey && d.high[i] >= a && d.close[i] <= b && d.close[i] < d.open[i] && d.close[i] > Lo) {
            sigs.push({ i, dir: -1, stop: Lo + 0.786 * rg, target: H - ext * rg });
            usedKey = key;
          }
        }
      }
      return { f382, f618, ...runTrades(d, sigs, { targetR: 0 }) };
    },
  ),
  // ── 9 / 20 EMA pullback with a higher-timeframe filter ("bone zone")
  def(
    'cs_bonezone',
    '9 / 20 EMA Pullback Zone',
    '9/20 zone',
    'Zone = between EMA 9 and EMA 20. Trend = EMA 9 above EMA 20 and the close above the HTF SMA (default SMA 200, a stand-in for the higher-timeframe filter). BUY when, in an uptrend, a bar dips into the zone and closes back above EMA 9 as an up bar; SELL mirrors. Stop beyond EMA 20 by ATR × Pad or the bar’s extreme, whichever is further; target in R.',
    [int('fast', 'Fast EMA', 9, 2, 100), int('slow', 'Slow EMA', 20, 3, 200), int('htf', 'HTF SMA (0 = off)', 200, 0, 500), flt('pad', 'Stop pad (× ATR)', 0.25, 0, 5, 0.05), flt('targetR', 'Target (R)', 2, 0.25, 20, 0.25)],
    [line('f', 'EMA 9', '#4DD0E1', 2), line('s', 'EMA 20', GOLD, 2), line('h', 'HTF SMA', GREY), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const f = ema(d.close, N(p, 'fast'));
      const s = ema(d.close, N(p, 'slow'));
      const h = N(p, 'htf') > 0 ? sma(d.close, N(p, 'htf')) : NaNs(n);
      const a = atr(d, 14);
      const sigs: Sig[] = [];
      for (let i = 1; i < n; i++) {
        const pad = N(p, 'pad') * (ok(a[i]) ? a[i] : 0);
        if (f[i] > s[i] && (!ok(h[i]) || d.close[i] > h[i]) && d.low[i] <= f[i] && d.close[i] > f[i] && d.close[i] > d.open[i]) sigs.push({ i, dir: 1, stop: Math.min(s[i] - pad, d.low[i] - pad) });
        else if (f[i] < s[i] && (!ok(h[i]) || d.close[i] < h[i]) && d.high[i] >= f[i] && d.close[i] < f[i] && d.close[i] < d.open[i]) sigs.push({ i, dir: -1, stop: Math.max(s[i] + pad, d.high[i] + pad) });
      }
      return { f, s, h, ...runTrades(d, sigs, { targetR: N(p, 'targetR') }) };
    },
  ),
  // ── N-bar breakout (12-bar, 1:1)
  def(
    'cs_nbar',
    'N-Bar Breakout',
    'N-bar',
    'BUY on a close above the highest high of the previous N bars, SELL on a close below the lowest low. Stop = the opposite side of that N-bar range or ATR × Stop (the closer one), target in R (1:1 by default).',
    [int('len', 'N bars', 12, 2, 200), flt('stopAtr', 'Max stop (× ATR)', 2, 0.1, 20, 0.1), flt('targetR', 'Target (R)', 1, 0.25, 20, 0.25), bool('longOnly', 'Long only', false)],
    [step('hh', 'N-bar high', GOLD), step('ll', 'N-bar low', GOLD), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const L = N(p, 'len');
      const hh = NaNs(n);
      const ll = NaNs(n);
      const H = highest(d.high, L);
      const Lo = lowest(d.low, L);
      for (let i = 1; i < n; i++) [hh[i], ll[i]] = [H[i - 1], Lo[i - 1]];
      const a = atr(d, 14);
      const sigs: Sig[] = [];
      for (let i = 1; i < n; i++) {
        if (!ok(hh[i])) continue;
        const cap = ok(a[i]) ? N(p, 'stopAtr') * a[i] : Infinity;
        if (d.close[i] > hh[i] && !(d.close[i - 1] > hh[i - 1])) sigs.push({ i, dir: 1, stop: Math.max(ll[i], d.close[i] - cap) });
        else if (!B(p, 'longOnly') && d.close[i] < ll[i] && !(d.close[i - 1] < ll[i - 1])) sigs.push({ i, dir: -1, stop: Math.min(hh[i], d.close[i] + cap) });
      }
      return { hh, ll, ...runTrades(d, sigs, { targetR: N(p, 'targetR') }) };
    },
  ),
  // ── Weekly bracket (1 % stop / 3 % target)
  def(
    'cs_weekly',
    'Weekly Bracket (% stop / % target)',
    'Weekly',
    'At the first bar of each week (or of each local day, when set), enter in the direction of the trend SMA (long above, short below; long-only by default) with a fixed bracket: stop Stop % away, target Target % away. Anything still open is closed at the close of the last bar of the week (day).',
    [tz(), sel('period', 'Period', 'Week', ['Week', 'Day']), flt('stopPct', 'Stop %', 1, 0.05, 50, 0.05), flt('targetPct', 'Target %', 3, 0.05, 100, 0.05), int('smaF', 'Trend SMA', 50, 2, 500), bool('longOnly', 'Long only', true)],
    [...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const c = clock(d.time, S(p, 'tz'));
      const per = c.day.map((dd, i) => (S(p, 'period') === 'Day' ? dd : Math.floor((dd - c.wd[i] + 1) / 7)));
      const f = sma(d.close, N(p, 'smaF'));
      const sigs: Sig[] = [];
      for (let i = 1; i < n; i++) {
        if (per[i] === per[i - 1] || !ok(f[i - 1])) continue;
        const dir: 1 | -1 = d.close[i - 1] >= f[i - 1] ? 1 : -1;
        if (dir < 0 && B(p, 'longOnly')) continue;
        const en = d.open[i];
        sigs.push({ i, dir, atOpen: true, stop: en * (1 - (dir * N(p, 'stopPct')) / 100), target: en * (1 + (dir * N(p, 'targetPct')) / 100) });
      }
      return runTrades(d, sigs, { targetR: 0, exitAt: (i) => i + 1 < n && per[i + 1] !== per[i] });
    },
  ),
  // ── EMA 50 + RSI 55 breakout
  def(
    'cs_ema50rsi',
    'EMA 50 + RSI 55 Breakout',
    'EMA50/RSI',
    'BUY when the close is above EMA 50, RSI(14) crosses above 55 and the close breaks the highest high of the last Lookback bars; SELL mirrors (below EMA 50, RSI under 45, a new low). Stop = ATR × Stop, target in R; an exit also fires when the close crosses back through EMA 50.',
    [int('ema', 'EMA', 50, 5, 400), flt('rsiL', 'RSI long above', 55, 50, 80, 1), int('look', 'Breakout lookback', 10, 2, 100), flt('stopAtr', 'Stop (× ATR)', 1.5, 0.1, 20, 0.1), flt('targetR', 'Target (R)', 2, 0.25, 20, 0.25)],
    [line('e', 'EMA 50', GOLD, 2), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const e = ema(d.close, N(p, 'ema'));
      const r = rsi(d.close, 14);
      const H = highest(d.high, N(p, 'look'));
      const L = lowest(d.low, N(p, 'look'));
      const a = atr(d, 14);
      const lv = N(p, 'rsiL');
      const sigs: Sig[] = [];
      for (let i = 2; i < n; i++) {
        const st = (dir: 1 | -1) => (ok(a[i]) ? d.close[i] - dir * N(p, 'stopAtr') * a[i] : undefined);
        if (d.close[i] > e[i] && r[i] > lv && [0, 1, 2].some((k) => r[i - k - 1] <= lv) && d.close[i] > H[i - 1]) sigs.push({ i, dir: 1, stop: st(1) });
        else if (d.close[i] < e[i] && r[i] < 100 - lv && [0, 1, 2].some((k) => r[i - k - 1] >= 100 - lv) && d.close[i] < L[i - 1]) sigs.push({ i, dir: -1, stop: st(-1) });
      }
      return { e, ...runTrades(d, sigs, { targetR: N(p, 'targetR'), exitAt: (i, dir) => dir * (d.close[i] - e[i]) < 0 }) };
    },
  ),
  // ── Triple FVG continuation
  def(
    'cs_triplefvg',
    'Triple FVG Continuation',
    '3×FVG',
    'Three fair value gaps in the same direction within Window bars (bullish FVG: low[i] > high[i−2]) mark a strong displacement. Enter on the first pullback into the most recent gap that closes back out of it in the trend direction. Stop beyond the far side of the first gap of the three, target in R.',
    [int('win', 'Window (bars)', 10, 3, 50), int('valid', 'Pullback valid for (bars)', 20, 1, 200), flt('minGap', 'Min gap (× ATR)', 0.05, 0, 3, 0.01), flt('targetR', 'Target (R)', 2, 0.25, 20, 0.25)],
    [step('gTop', 'Gap top', '#80CBC4'), step('gBot', 'Gap bottom', '#80CBC4'), ...tradeOutputs()],
    (d, p) => {
      const n = d.close.length;
      const a = atr(d, 14);
      type G = { i: number; dir: 1 | -1; top: number; bot: number };
      const gaps: G[] = [];
      const gTop = NaNs(n);
      const gBot = NaNs(n);
      const sigs: Sig[] = [];
      let setup: { dir: 1 | -1; top: number; bot: number; stop: number; until: number } | undefined;
      for (let i = 2; i < n; i++) {
        const mg = N(p, 'minGap') * (ok(a[i]) ? a[i] : 0);
        if (d.low[i] - d.high[i - 2] > mg) gaps.push({ i, dir: 1, top: d.low[i], bot: d.high[i - 2] });
        else if (d.low[i - 2] - d.high[i] > mg) gaps.push({ i, dir: -1, top: d.low[i - 2], bot: d.high[i] });
        const recent = gaps.filter((g) => g.i > i - N(p, 'win'));
        const last3 = recent.slice(-3);
        if (last3.length === 3 && last3.every((g) => g.dir === last3[0].dir) && last3[2].i === i) {
          const dir = last3[0].dir;
          setup = { dir, top: last3[2].top, bot: last3[2].bot, stop: dir > 0 ? last3[0].bot : last3[0].top, until: i + N(p, 'valid') };
          continue;
        }
        if (setup) {
          if (i > setup.until) setup = undefined;
          else {
            gTop[i] = setup.top;
            gBot[i] = setup.bot;
            const { dir, top, bot, stop } = setup;
            if (dir > 0 ? d.close[i] < stop : d.close[i] > stop) setup = undefined;
            else if (dir > 0 ? d.low[i] <= top && d.close[i] > top : d.high[i] >= bot && d.close[i] < bot) {
              sigs.push({ i, dir, stop });
              setup = undefined;
            }
          }
        }
      }
      return { gTop, gBot, ...runTrades(d, sigs, { targetR: N(p, 'targetR') }) };
    },
  ),
];

/** Re-keys each VWAP reclaim / loss stop to the extreme of the run on the side just left. */
function sigsWithRunStops(d: Ohlcv, sigs: Sig[], vwap: number[]): Sig[] {
  return sigs.map((s) => {
    let j = s.i - 1;
    let ext = s.dir > 0 ? Infinity : -Infinity;
    while (j >= 0 && ok(vwap[j]) && (s.dir > 0 ? d.close[j] <= vwap[j] : d.close[j] > vwap[j])) {
      ext = s.dir > 0 ? Math.min(ext, d.low[j]) : Math.max(ext, d.high[j]);
      j--;
    }
    return { ...s, stop: Number.isFinite(ext) ? ext : undefined };
  });
}

/** Trades with a time-based exit at the bar's OPEN (the overnight hold sells at the open). */
function runTradesTimed(d: Ohlcv, sigs: Sig[], exitBar: (i: number, from: number) => boolean) {
  const n = d.close.length;
  const out = runTrades(d, [], { targetR: 0 });
  const side = flipNow() ? -1 : 1; // no stop or target to swap: Opposite and Mirror both sell it
  let pos: { i: number; en: number } | undefined;
  const byBar = new Map(sigs.map((s) => [s.i, s]));
  for (let i = 0; i < n; i++) {
    if (pos && i > pos.i && exitBar(i, pos.i)) {
      const px = d.open[i];
      out._pct[i] = side * ((px - pos.en) / pos.en) * 100;
      pos = undefined;
    }
    if (!pos && byBar.has(i)) {
      pos = { i, en: d.close[i] };
      if (side > 0) out.buy[i] = d.low[i];
      else out.sell[i] = d.high[i];
    }
    if (pos) {
      out._pos[i] = side;
      out.entry[i] = pos.en;
    }
  }
  return out;
}

/** Every one with its Trade direction input (With / Opposite / Mirror). */
const PACK: IndicatorDef[] = DEFS.map(withDirection);
registerIndicators(PACK);
export const COMMUNITY_STRATEGIES = PACK;
