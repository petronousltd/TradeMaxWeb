// Big Print Bars — TradeMax custom indicator (.js)
// Upload: Indicators & Strategies → Indicators ▾ → My indicators → ⤒ Upload .js / .json
// Custom code runs in an isolated sandbox worker (no page, storage, network or desktop bridge); this file only does arithmetic.
//
// Custom indicators receive BARS (open, high, low, close, volume, delta per bar), not single trades. So this marks
// "big print BARS": bars where an abnormal burst of volume traded, i.e. where large players most likely printed.
// For true single-trade big prints and sweeps from the live tape, use the built-in overlay:
//   Indicators & Strategies → Order flow ▾ → Big prints / sweeps.
//
// A bar is a big print when its volume is at least `mult` × the average of the previous `len` bars AND at least
// `z` standard deviations above it (both tests must pass). It is "huge" at `hugeMult` × the average.
// Side = order-flow delta (ask − bid volume) when the feed provides it; otherwise the candle's direction.
// Dots sit at the bar's close: green = aggressive buying, red = aggressive selling; big dot = huge print.
// "signal" output: +1 big buy, −1 big sell, +2 huge buy, −2 huge sell (for alerts / the strategy builder).
// Every value uses only bars up to that bar (the average excludes the current bar) — no look-ahead.
return {
  id: 'big_print_bars',
  name: 'Big Print Bars',
  short: 'BIGPRINT',
  category: 'Custom',
  placement: 'overlay',
  description:
    'Bars with abnormal volume (≥ mult × average and ≥ z standard deviations), coloured by delta (aggressive buyers / sellers). Signal: +1 big buy, −1 big sell, +2 huge buy, −2 huge sell.',
  inputs: [
    { key: 'len', label: 'Volume average length (bars)', type: 'int', default: 50, min: 5, max: 500 },
    { key: 'mult', label: 'Big print: volume ≥ × average', type: 'float', default: 2.5, min: 1, max: 50 },
    { key: 'z', label: 'Big print: min z-score', type: 'float', default: 2, min: 0, max: 20 },
    { key: 'hugeMult', label: 'Huge print: volume ≥ × average', type: 'float', default: 5, min: 1, max: 100 },
    { key: 'minDeltaPct', label: 'Min |delta| as % of volume (0 = off)', type: 'float', default: 0, min: 0, max: 100 },
  ],
  outputs: [
    { key: 'buy', title: 'Big buy print', type: 'dots', color: '#26A69A', width: 4 },
    { key: 'sell', title: 'Big sell print', type: 'dots', color: '#EF5350', width: 4 },
    { key: 'hugeBuy', title: 'Huge buy print', type: 'dots', color: '#00E676', width: 8 },
    { key: 'hugeSell', title: 'Huge sell print', type: 'dots', color: '#FF1744', width: 8 },
    { key: 'signal', title: 'Signal (+1 / −1 big, +2 / −2 huge)', type: 'line', color: '#787B86', width: 1 },
  ],
  compute(bars, inputs, ta) {
    const n = bars.close.length;
    const { open, close, volume, delta } = bars;
    const len = Math.max(2, Math.round(inputs.len));
    // Baseline from the PREVIOUS bars only, so the spike itself doesn't raise its own threshold.
    const avg = ta.shift(ta.sma(volume, len), 1);
    const sd = ta.shift(ta.stdev(volume, len), 1);
    const hasDelta = delta.some((d) => d !== 0);
    const out = {
      buy: new Array(n).fill(NaN),
      sell: new Array(n).fill(NaN),
      hugeBuy: new Array(n).fill(NaN),
      hugeSell: new Array(n).fill(NaN),
      signal: new Array(n).fill(0),
    };
    for (let i = 0; i < n; i++) {
      const a = avg[i], s = sd[i], v = volume[i];
      if (!Number.isFinite(a) || a <= 0 || !Number.isFinite(s)) continue;
      const zScore = s > 0 ? (v - a) / s : v > a ? Infinity : 0;
      if (v < inputs.mult * a || zScore < inputs.z) continue;
      // Side: delta first (who hit / lifted), candle direction as the fallback.
      let side = hasDelta ? Math.sign(delta[i]) : Math.sign(close[i] - open[i]);
      if (hasDelta && inputs.minDeltaPct > 0 && Math.abs(delta[i]) < (inputs.minDeltaPct / 100) * v) side = 0;
      if (side === 0) continue;
      const huge = v >= inputs.hugeMult * a;
      if (side > 0) {
        if (huge) out.hugeBuy[i] = close[i];
        else out.buy[i] = close[i];
      } else if (huge) out.hugeSell[i] = close[i];
      else out.sell[i] = close[i];
      out.signal[i] = side * (huge ? 2 : 1);
    }
    return out;
  },
};
