// Wyckoff Range Trading — TradeMax custom indicator (.js)
// Upload: Indicators & Strategies → Indicators ▾ → "Custom / Upload" (the indicator dialog's Upload button).
// Custom code runs in an isolated sandbox worker (no page, storage, network or desktop bridge); this file only does arithmetic.
//
// Richard D. Wyckoff's trading-range method (course published 1931):
//   - Markets alternate between TRENDS and TRADING RANGES (accumulation / distribution). A range is where price
//     moves sideways between support ("ice") and resistance ("creek") while large operators build or unload.
//   - Spring (accumulation): price dips below the range low (support) and closes back inside → shakeout → buy.
//   - Upthrust (distribution): price pokes above the range high and closes back inside → trap → sell.
//   - Sign of Strength (SOS): a wide, high-volume close ABOVE the range = markup begins (jump across the creek).
//   - Sign of Weakness (SOW): a wide, high-volume close BELOW the range = markdown begins (break of the ice).
//
// What this draws (every value uses only bars up to that bar — no look-ahead):
//   - Range high / range low (shaded) and the midline, while the market is sideways:
//       range = highest high / lowest low of the previous `len` bars, accepted only when price crossed the midline
//       at least `minCross` times and the range height is between `minAtr` and `maxAtr` × ATR.
//   - Green dot below the bar = Spring, red dot above = Upthrust,
//     teal dot = SOS (close above the range on volume ≥ volMult × average), orange dot = SOW.
//   - "signal" output: +1 Spring, −1 Upthrust, +2 SOS, −2 SOW (use it for alerts / the strategy builder).
return {
  id: 'wyckoff_range',
  name: 'Wyckoff Range Trading (1931)',
  short: 'WYCKOFF',
  category: 'Custom',
  placement: 'overlay',
  description:
    'Wyckoff trading range (support / resistance of a sideways market) with Spring, Upthrust, Sign of Strength and Sign of Weakness. Signal: +1 Spring, −1 Upthrust, +2 SOS, −2 SOW.',
  inputs: [
    { key: 'len', label: 'Range lookback (bars)', type: 'int', default: 40, min: 10, max: 400 },
    { key: 'minCross', label: 'Min midline crosses (sideways)', type: 'int', default: 4, min: 1, max: 50 },
    { key: 'minAtr', label: 'Min range height (× ATR)', type: 'float', default: 2, min: 0, max: 50 },
    { key: 'maxAtr', label: 'Max range height (× ATR)', type: 'float', default: 10, min: 1, max: 100 },
    { key: 'atrLen', label: 'ATR length', type: 'int', default: 14, min: 1, max: 200 },
    { key: 'volLen', label: 'Volume average length', type: 'int', default: 20, min: 2, max: 400 },
    { key: 'volMult', label: 'SOS / SOW volume (× average)', type: 'float', default: 1.5, min: 0, max: 10 },
    { key: 'bodyAtr', label: 'SOS / SOW min body (× ATR)', type: 'float', default: 0.7, min: 0, max: 10 },
  ],
  outputs: [
    { key: 'rangeHigh', title: 'Range high (resistance / creek)', type: 'band', color: '#EF5350', width: 2 },
    { key: 'rangeLow', title: 'Range low (support / ice)', type: 'band', color: '#26A69A', width: 2 },
    { key: 'mid', title: 'Range midline', type: 'line', color: '#9E9E9E', width: 1 },
    { key: 'spring', title: 'Spring (buy)', type: 'dots', color: '#00E676', width: 5 },
    { key: 'upthrust', title: 'Upthrust (sell)', type: 'dots', color: '#FF1744', width: 5 },
    { key: 'sos', title: 'Sign of Strength', type: 'dots', color: '#00BCD4', width: 5 },
    { key: 'sow', title: 'Sign of Weakness', type: 'dots', color: '#FF9800', width: 5 },
    { key: 'signal', title: 'Signal (+1 Spring, −1 UT, +2 SOS, −2 SOW)', type: 'line', color: '#787B86', width: 1 },
  ],
  compute(bars, inputs, ta) {
    const n = bars.close.length;
    const { open, high, low, close, volume } = bars;
    const len = Math.max(2, Math.round(inputs.len));
    const atr = ta.atr(bars, inputs.atrLen);
    const volAvg = ta.shift(ta.sma(volume, inputs.volLen), 1);
    // The range is built from the PREVIOUS `len` bars, so the current bar can break it.
    const hi = ta.shift(ta.highest(high, len), 1);
    const lo = ta.shift(ta.lowest(low, len), 1);
    const out = {
      rangeHigh: new Array(n).fill(NaN),
      rangeLow: new Array(n).fill(NaN),
      mid: new Array(n).fill(NaN),
      spring: new Array(n).fill(NaN),
      upthrust: new Array(n).fill(NaN),
      sos: new Array(n).fill(NaN),
      sow: new Array(n).fill(NaN),
      signal: new Array(n).fill(0),
    };
    for (let i = len + 1; i < n; i++) {
      const H = hi[i], L = lo[i], a = atr[i - 1];
      if (!Number.isFinite(H) || !Number.isFinite(L) || !Number.isFinite(a) || a <= 0) continue;
      const height = H - L;
      if (height < inputs.minAtr * a || height > inputs.maxAtr * a) continue;
      // Sideways test: closes of the range bars crossed the midline often enough.
      const m = (H + L) / 2;
      let crosses = 0;
      for (let j = i - len + 1; j < i; j++) if ((close[j] - m) * (close[j - 1] - m) < 0) crosses++;
      if (crosses < inputs.minCross) continue;
      out.rangeHigh[i] = H;
      out.rangeLow[i] = L;
      out.mid[i] = m;
      const body = Math.abs(close[i] - open[i]);
      const loud = Number.isFinite(volAvg[i]) && volume[i] >= inputs.volMult * volAvg[i];
      const off = 0.25 * a;
      if (close[i] > H && loud && body >= inputs.bodyAtr * a && close[i] > open[i]) {
        out.sos[i] = low[i] - off;
        out.signal[i] = 2;
      } else if (close[i] < L && loud && body >= inputs.bodyAtr * a && close[i] < open[i]) {
        out.sow[i] = high[i] + off;
        out.signal[i] = -2;
      } else if (low[i] < L && close[i] > L) {
        out.spring[i] = low[i] - off;
        out.signal[i] = 1;
      } else if (high[i] > H && close[i] < H) {
        out.upthrust[i] = high[i] + off;
        out.signal[i] = -1;
      }
    }
    return out;
  },
};
