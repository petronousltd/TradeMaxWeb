// Delta Strip — TradeMax custom indicator (.js)
// Upload: Indicators & Strategies → Indicators ▾ → My indicators → ⤒ Upload .js / .json
// Custom code runs in an isolated sandbox worker (no page, storage, network or desktop bridge); this file only does arithmetic.
//
// A portable version of the built-in Flow pack "Delta strip" (Indicators & Strategies → Order flow ▾ → Delta strip):
//   • Delta histogram — each bar's delta (aggressive buy − sell volume): green above zero, red below.
//   • Session CVD (white) — cumulative delta, restarted at each session open (`sessionHour`, UTC).
//     The pane has one scale, so by default CVD is rescaled to the size of the delta bars (`scaleCvd`); turn it off to
//     plot raw CVD values.
//   • avg+ / avg− — the average buying delta and the average selling delta of the previous `lookback` bars.
//   • Extremes (yellow dots) — delta ≥ `extremeK` × avg+ (buy extreme) or ≤ `extremeK` × avg− (sell extreme),
//     at least `minDelta` in size, once ≥ 5 bars of history exist. These are the bars boxed in the built-in strip.
//   • Divergence (purple dots on the zero line) — the candle closes against its delta (up close with net selling,
//     or down close with net buying) and |delta| is at least `divMinShare` of the bar's volume.
// Custom indicators receive bars, not ticks, so the built-in's intrabar max / min delta and exhaustion flags are not
// available here. Without a delta feed (delta = 0 on every bar) everything stays at zero.
// Every value uses only bars up to that bar (averages use the previous bars only) — no look-ahead.
return {
  id: 'delta_strip',
  name: 'Delta Strip (delta, CVD, extremes)',
  short: 'ΔSTRIP',
  category: 'Custom',
  placement: 'pane',
  description:
    'Bar delta histogram with session CVD, average buy / sell delta, delta extremes (≥ k × average) and close-vs-delta divergence.',
  inputs: [
    { key: 'lookback', label: 'Average lookback (bars)', type: 'int', default: 50, min: 5, max: 1000 },
    { key: 'extremeK', label: 'Extreme = k × average', type: 'float', default: 2, min: 1, max: 20 },
    { key: 'minDelta', label: 'Min |delta| for extremes', type: 'float', default: 0, min: 0, max: 1e9 },
    { key: 'divMinShare', label: 'Divergence: min |delta| / volume', type: 'float', default: 0.1, min: 0, max: 1 },
    { key: 'sessionHour', label: 'Session starts at (UTC hour)', type: 'int', default: 0, min: 0, max: 23 },
    { key: 'scaleCvd', label: 'Scale CVD to the delta bars', type: 'bool', default: true },
  ],
  outputs: [
    { key: 'delta', title: 'Delta', type: 'histogram', color: '#26A69A', color2: '#EF5350' },
    { key: 'cvd', title: 'Session CVD', type: 'line', color: '#FFFFFF', width: 2 },
    { key: 'avgBuy', title: 'avg+ (buy delta)', type: 'line', color: '#26A69A', width: 1 },
    { key: 'avgSell', title: 'avg− (sell delta)', type: 'line', color: '#EF5350', width: 1 },
    { key: 'extremeBuy', title: 'Buy extreme', type: 'dots', color: '#FFD54F', width: 5 },
    { key: 'extremeSell', title: 'Sell extreme', type: 'dots', color: '#FFD54F', width: 5 },
    { key: 'divergence', title: 'Divergence', type: 'dots', color: '#B388FF', width: 4 },
  ],
  compute(bars, inputs) {
    const n = bars.close.length;
    const { open, close, volume, delta, time } = bars;
    const look = Math.max(1, Math.round(inputs.lookback));
    const H = 3_600_000;
    const sessionOf = (t) => Math.floor((t - inputs.sessionHour * H) / (24 * H));
    const out = {
      delta: new Array(n).fill(NaN),
      cvd: new Array(n).fill(NaN),
      avgBuy: new Array(n).fill(NaN),
      avgSell: new Array(n).fill(NaN),
      extremeBuy: new Array(n).fill(NaN),
      extremeSell: new Array(n).fill(NaN),
      divergence: new Array(n).fill(NaN),
    };
    const rawCvd = new Array(n).fill(0);
    let cum = 0;
    for (let i = 0; i < n; i++) {
      const d = delta[i] || 0;
      if (i > 0 && time && sessionOf(time[i]) !== sessionOf(time[i - 1])) cum = 0;
      cum += d;
      rawCvd[i] = cum;
      out.delta[i] = d;

      // Averages of the PREVIOUS bars' buying and selling delta.
      let sb = 0, nb = 0, ss = 0, ns = 0;
      for (let j = Math.max(0, i - look); j < i; j++) {
        const x = delta[j] || 0;
        if (x > 0) (sb += x), nb++;
        else if (x < 0) (ss += x), ns++;
      }
      const avgBuy = nb ? sb / nb : 0;
      const avgSell = ns ? ss / ns : 0;
      out.avgBuy[i] = avgBuy;
      out.avgSell[i] = avgSell;
      if (nb + ns >= 5) {
        if (avgBuy > 0 && d >= inputs.extremeK * avgBuy && d >= inputs.minDelta) out.extremeBuy[i] = d;
        else if (avgSell < 0 && d <= inputs.extremeK * avgSell && -d >= inputs.minDelta) out.extremeSell[i] = d;
      }

      // Effort without result: the close goes against the delta.
      const v = volume[i] || 0;
      const dir = Math.sign(close[i] - open[i]);
      if (d !== 0 && dir !== 0 && dir !== Math.sign(d) && v > 0 && Math.abs(d) / v >= inputs.divMinShare) out.divergence[i] = 0;

      // CVD on the delta scale: ratio of the largest |delta| to the largest |CVD| over the same window.
      if (inputs.scaleCvd) {
        let md = 0, mc = 0;
        for (let j = Math.max(0, i - look); j <= i; j++) {
          md = Math.max(md, Math.abs(delta[j] || 0));
          mc = Math.max(mc, Math.abs(rawCvd[j]));
        }
        out.cvd[i] = mc > 0 ? (cum * md) / mc : 0;
      } else out.cvd[i] = cum;
    }
    return out;
  },
};
