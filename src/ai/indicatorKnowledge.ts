/**
 * What each TradeMax indicator means — the reference Kumo AI reads before interpreting a chart (pure).
 *
 * For every indicator family: what it measures, how to read its marks, what a reading implies for the next trade,
 * what confirms it, and when it fails or must be ignored. src/ui/kumoPlanMount.ts attaches the entry of every
 * indicator active on the chart to the Kumo AI prompt (src/ai/tradePlan.ts planPrompt), so the model reasons from the
 * indicator's real logic instead of guessing from its name. Matched by the layer label or the strategy name.
 */
export interface IndicatorKnowledge {
  /** Display name of the family. */
  name: string;
  measures: string;
  read: string;
  implies: string;
  confirms: string;
  fails: string;
}
interface Entry extends IndicatorKnowledge {
  match: RegExp;
}

const KB: Entry[] = [
  {
    match: /vwap \+ (vp|session)|tm vp suite|session vp|profile pack|comp\. vol|hvn|volume profile|swing profile/i,
    name: 'Volume profile (VP Suite / session profile / HVN)',
    measures: 'Volume traded at each price: POC = most-traded price (fair value), value area = 70 % of the volume (VAH top, VAL bottom), HVN / LVN = high / low volume nodes.',
    read: 'Inside value = balance (rotate VAL ↔ VAH, fade the edges). Acceptance outside value (closes and time beyond VAH / VAL) = imbalance, trend toward the next node. LVNs are thin: price moves through them fast; HVNs / POC attract and hold price.',
    implies: 'Prior-day VAH / VAL / POC are the first support / resistance of today. Opening above prior value and holding = bullish; a failed break back into value targets the opposite edge (80 % rule).',
    confirms: 'Rejection candle or reclaim at VAH / VAL / POC, rising delta into the level, developing POC migrating in the trade direction.',
    fails: 'Two closes back inside value after a breakout; profiles built from estimated (candle-based) volume on tick-only feeds are approximate.',
  },
  {
    match: /^vwap|multi vwap|vwap trend|drift vwap|cvd vwap/i,
    name: 'VWAP and σ bands (incl. Drift VWAP)',
    measures: 'Volume-weighted average price of the session and its standard-deviation bands: the average price paid today and how stretched price is from it.',
    read: 'Above a rising VWAP = buyers in control; below a falling VWAP = sellers. ±1σ = normal trend pullback area, ±2σ = stretched (mean-reversion risk), beyond ±2.5σ = exhaustion. Drift VWAP adds the slope (drift) as the trend filter.',
    implies: 'In a trend, the best entries are pullbacks to VWAP or the 1σ band on the trend side; do not chase beyond ~1.5–2σ. In a range, fade ±2σ back to VWAP.',
    confirms: 'VWAP slope in the trade direction, a reclaim / rejection candle at VWAP or the band, the bands widening with the move.',
    fails: 'VWAP flat and price crossing it repeatedly (no edge); early in the session the bands are unreliable.',
  },
  {
    match: /liquidity map|liquidity|sweeps|session liquidity|equal h\/l|stops tracker|dol model/i,
    name: 'Liquidity (pools, sweeps, DOL)',
    measures: 'Where resting stop orders sit: above swing highs / equal highs (buy stops) and below swing lows / equal lows (sell stops), session highs / lows (Asia, London, NY). DOL = the draw on liquidity, the pool price is most likely heading to.',
    read: 'A sweep = price trades through a pool and closes back inside: the stops were taken and the move often reverses. Untouched pools act as magnets (targets).',
    implies: 'After a sell-side sweep with a close back inside, look for longs toward the opposite pool (buy-side liquidity); targets are the next untouched pools.',
    confirms: 'Sweep + market structure shift (CHoCH) + an FVG / IFVG formed in the new direction; displacement candles.',
    fails: 'Acceptance beyond the pool (closes holding outside) = real breakout, not a sweep; sweeps against a strong higher-timeframe trend fail more often.',
  },
  {
    match: /ifvg|fvg|imbalance/i,
    name: 'Fair value gaps (FVG / IFVG)',
    measures: 'Three-candle imbalances: a gap between candle 1 and candle 3 wicks left by a fast (displacement) move. IFVG = an FVG that price closed through, which then flips role.',
    read: 'Bullish FVG below price = area where buyers may defend on a retrace (often the 50 % of the gap); an IFVG flips: a broken bearish FVG becomes support.',
    implies: 'Entries on the first return into a fresh FVG in the direction of the displacement; the gap’s far edge is the invalidation.',
    confirms: 'The FVG sits in discount (longs) / premium (shorts), formed after a liquidity sweep, aligned with higher-timeframe bias.',
    fails: 'A body close through the whole gap; small gaps (< ~0.3 ATR) and gaps far from a liquidity event are noise.',
  },
  {
    match: /crt|candle range theory/i,
    name: 'CRT (Candle Range Theory)',
    measures: 'A higher-timeframe candle’s range (CRH / CRL). Candle 2 sweeps one end and closes back inside; the expected delivery is to the opposite end.',
    read: 'Bullish CRT: sweep of CRL with a close back inside → target CRH. Bearish mirrored. Entry from a lower-timeframe Fibo / FVG / order block after the sweep.',
    implies: 'Directional bias for the session toward the opposite end of the range; stops beyond the sweep wick.',
    confirms: 'Lower-timeframe CHoCH after the sweep, the sweep happening at a key level or in a killzone, HTF bias agreeing.',
    fails: 'Candle 2 closes outside the range (expansion, not a sweep); the opposite end already taken.',
  },
  {
    match: /msnr|key levels|top-down mtf|levels\/flow|trade calculator/i,
    name: 'Key levels (MSNR / Key Levels / MTF levels)',
    measures: 'Horizontal support / resistance from higher timeframes: swing levels, previous highs / lows, flip levels (old resistance becomes support).',
    read: 'Fresh (untested) levels react strongest; each retest weakens a level. A level that breaks and is retested from the other side is a flip (RBS / SBR).',
    implies: 'Buy at fresh support / flipped resistance in an uptrend, sell at fresh resistance / flipped support in a downtrend; the next level is the target.',
    confirms: 'Rejection wick and body away from the level, confluence with value-area / VWAP levels.',
    fails: 'Clean body closes through the level, level tested many times already.',
  },
  {
    match: /icc/i,
    name: 'ICC (Indication → Correction → Continuation)',
    measures: 'A structure model: an indication (break of structure), a correction (pullback into the broken level or zone), then the continuation entry.',
    read: 'Wait for the break, then the pullback; enter on the continuation signal in the break direction. No break = no setup.',
    implies: 'Trend-following pullback entries with the stop beyond the correction low / high.',
    confirms: 'Correction holding the broken level, continuation candle closing beyond the correction range.',
    fails: 'The correction closes back through the broken structure (failed break).',
  },
  {
    match: /poi|cisd|order block|ob\b|alchemist|smc|structure pro|apa|ote|5-step/i,
    name: 'Smart-money structure (POI / CISD / order blocks / OTE)',
    measures: 'Market structure (BOS / CHoCH), points of interest (order blocks, FVGs), CISD (change in state of delivery: the first close beyond the opening of the delivery candles), OTE = the 62–79 % retracement of the leg.',
    read: 'Bias from structure (HH / HL = bullish). Entries at a POI in discount for longs / premium for shorts, after a CISD or CHoCH on the lower timeframe; OTE gives the precise retrace entry.',
    implies: 'High R:R entries at the POI with stops beyond it, targeting the opposing liquidity.',
    confirms: 'Liquidity swept into the POI, displacement away from it, FVG left behind, HTF alignment.',
    fails: 'POI already mitigated, structure shift against the trade, entries in the wrong half of the range (premium longs / discount shorts).',
  },
  {
    match: /quantum flow|order-?flow|of models|print pro|xray|pulse|big trades|delta|cvd|absorption|vpin|footprint/i,
    name: 'Order flow (delta, CVD, big trades, absorption)',
    measures: 'Aggressive buying vs selling: delta = market buys − market sells per bar; CVD = cumulative delta; big trades = large aggressive orders; absorption = heavy aggression without price progress.',
    read: 'Price up + CVD up = healthy; price up + CVD down = divergence (weak rally, absorption by sellers). Big buys at support that hold = defended level.',
    implies: 'Confirms or vetoes a level trade: take the A+ zone only if flow turns in the trade direction there.',
    confirms: 'Delta flip and absorption at the zone, stacked imbalances in the trade direction.',
    fails: 'On tick-only feeds (Deriv, OANDA, Weltrade) volume and delta are estimates: weight them low.',
  },
  {
    match: /hurst/i,
    name: 'Hurst Rotation',
    measures: 'Hurst exponent (> 0.5 = persistent, trending series) and lag autocorrelation (negative = short-term rotation inside the trend).',
    read: 'Persistent trend + a rotation (pullback) = setup; entry on the 5-bar breakout in the trend direction; ATR stop and target.',
    implies: 'Trend continuation after a pullback is statistically favoured while Hurst stays high.',
    confirms: 'Breakout close beyond the 5-bar high / low with Hurst still above the threshold.',
    fails: 'Hurst dropping toward 0.5 (random walk); the measured edge on backtests is small.',
  },
  {
    match: /step nr4|nr4|nr7|narrow range/i,
    name: 'Step NR4 (volatility compression breakout)',
    measures: 'Four candles each with a range no larger than the one before: volatility contracting step by step.',
    read: 'Buy stop a tick above the tightest candle, sell stop a tick below; the first to trigger cancels the other; one trade a day; ATR trailing stop.',
    implies: 'Compression precedes expansion; direction is unknown until the break. Combine with the bias: favour the break in the bias direction.',
    confirms: 'Break in the direction of VWAP / value-area bias with expanding range.',
    fails: 'Fake breaks back inside the compression; the measured edge on ES / NQ 1h is small (≈ +0.04R per trade).',
  },
  {
    match: /p·b·d|pbd/i,
    name: 'P·b·D Ranges',
    measures: 'Balanced ranges confirmed by three touches; P-shape / b-shape / D-shape profile logic.',
    read: 'Breakouts with a pullback and a confirmation close; false breaks back inside the range target the other side.',
    implies: 'Trade the confirmed breakout or the failed one; range-edge fades tested poorly.',
    confirms: 'Pullback holds outside the range, confirmation close.',
    fails: 'Range trades at the edges lost in testing; avoid them.',
  },
  {
    match: /amt grade|auction/i,
    name: 'AMT Grade (auction market theory)',
    measures: 'Grades each touch of a value edge by auction quality: failed auctions (price probes beyond and is rejected), delta at the edge, location.',
    read: 'A failed auction at VAH / VAL with opposing delta = high-grade fade back into value.',
    implies: 'Responsive trades inside balance; initiative trades only on accepted breaks.',
    confirms: 'Failed auction + delta divergence + a return inside value.',
    fails: 'Acceptance outside value (time and closes beyond the edge).',
  },
  {
    match: /amd/i,
    name: 'AMD (accumulation · manipulation · distribution)',
    measures: 'Session phases: Asia accumulates a range, London / NY open manipulates (sweeps one side), then the real move distributes the other way.',
    read: 'After the manipulation sweep of the accumulation range, trade toward the opposite side.',
    implies: 'Daily bias opposite to the manipulation leg.',
    confirms: 'Sweep in a killzone, CHoCH after it, FVG in the distribution direction.',
    fails: 'No clear accumulation range; manipulation that keeps expanding.',
  },
  {
    match: /double rsi|rsi/i,
    name: 'RSI / Double RSI',
    measures: 'Momentum oscillator (0–100) — speed and size of recent moves; Double RSI pairs a fast and a slow RSI.',
    read: '> 70 overbought / < 30 oversold in ranges; in trends RSI holds 40–80 (bull) or 20–60 (bear). Divergence = momentum fading.',
    implies: 'Use as a timing filter at levels, not as a standalone signal.',
    confirms: 'Bullish divergence at support / bearish at resistance; fast RSI crossing back over the slow one.',
    fails: 'Strong trends keep RSI pinned; overbought is not a sell signal in a trend.',
  },
  {
    match: /cdx|drt/i,
    name: 'CDX / DRT (channel trend and reversal timing)',
    measures: 'CDX: a channel-based trend state with flips; DRT: a reversal-timing model at extremes (HH / LL predictor).',
    read: 'Trade with the CDX trend; DRT marks exhaustion points for counter-moves or exits.',
    implies: 'Trend direction filter plus timing of pullback ends.',
    confirms: 'CDX flip agreeing with structure and VWAP side.',
    fails: 'Chop: repeated flips (use the chop guard).',
  },
  {
    match: /sniper|spike/i,
    name: 'Sniper 50% / Spike Sniper',
    measures: 'Sniper 50%: entries at the 50 % of a demand / supply impulse; Spike Sniper: spikes on synthetic indices (Boom / Crash) and their timing.',
    read: 'Wait for the 50 % retrace of the impulse candle / zone; Spike Sniper times the spike frequency.',
    implies: 'Precise limit entries at the half of the zone, stop beyond the zone.',
    confirms: 'Zone created by displacement, first touch.',
    fails: 'Zone already tested; spike statistics are random on synthetic indices.',
  },
  {
    match: /engulf|eb play/i,
    name: 'Engulfing Bar Play',
    measures: 'A candle whose body engulfs the previous one at a level: a sharp change of control.',
    read: 'Bullish engulfing at support = buyers took over; enter on the break of the engulfing high or the retrace into its body.',
    implies: 'Short-term reversal or continuation trigger at a level.',
    confirms: 'Occurs at a key level / zone, with volume or delta expansion.',
    fails: 'Engulfing in the middle of nowhere; quickly fully retraced.',
  },
  {
    match: /opening range|9[.:]30|9am|9:00|ny 9/i,
    name: 'Opening range / NY open models',
    measures: 'The high and low of the first minutes of the New York cash session and FVGs formed right after it.',
    read: 'Break and retest of the opening range sets the day’s direction; the 9:00–10:00 FVG gives the scalp entry.',
    implies: 'Session bias from the side that holds after the open.',
    confirms: 'Retest of the broken range edge holding, VWAP on the same side.',
    fails: 'Breaks that return inside the range within a few candles.',
  },
  {
    match: /heikin|ha doji/i,
    name: 'Heikin-Ashi doji scalper',
    measures: 'Heikin-Ashi averaged candles; a doji after a run shows indecision.',
    read: 'Doji after a trend leg + the next HA candle turning = scalp reversal entry.',
    implies: 'Short scalps only, exit on closes against the 3-bar HA average.',
    confirms: 'Doji at a level.',
    fails: 'Strong trends print several dojis without reversing.',
  },
  {
    match: /news/i,
    name: 'News zones',
    measures: 'Economic releases for the chart’s currencies with the caution window and the measured reaction / trap rate of past releases.',
    read: 'Avoid new entries inside the caution window of high-impact releases; first moves often trap.',
    implies: 'Fundamental risk overrides technical setups around releases.',
    confirms: 'Release passed and price accepted beyond a level.',
    fails: 'Synthetic indices do not react to news.',
  },
  {
    match: /options walls|gamma|iv walls|atm iv/i,
    name: 'Options walls / gamma',
    measures: 'Open interest walls and the gamma flip from the options chain (dealer hedging).',
    read: 'Positive gamma above the flip = mean reversion, pinned near big walls; negative gamma below = moves extend.',
    implies: 'Targets at the walls; expect faster moves below the gamma flip.',
    confirms: 'Price reacting at the wall.',
    fails: 'Naive GEX sign convention; only for markets with listed options (BTC / ETH here).',
  },
  {
    match: /kumo ai forecast|kumo/i,
    name: 'TM Kumo AI forecast',
    measures: 'An NVIDIA model’s forecast (direction, target, invalidation, horizon) scored against what price did.',
    read: 'Use as a second opinion; check its track record on this market before trusting it.',
    implies: 'Agreement with the plan’s bias raises conviction slightly.',
    confirms: 'Positive scored track record on this symbol.',
    fails: 'Few scored forecasts; disagreement with the levels.',
  },
  {
    match: /darvas/i,
    name: 'Darvas box',
    measures: 'Consolidation boxes between a confirmed high and low.',
    read: 'Breakout above the box top in an uptrend = buy; stop inside the box.',
    implies: 'Momentum continuation.',
    confirms: 'Volume expansion on the break.',
    fails: 'Close back inside the box.',
  },
];

/** The knowledge entry for an indicator's layer label or strategy name (undefined if not known). */
export function knowledgeFor(name: string): IndicatorKnowledge | undefined {
  const e = KB.find((k) => k.match.test(name));
  if (!e) return undefined;
  const { match: _m, ...rest } = e;
  return rest;
}

/** Number of documented indicator families (for the UI). */
export const KNOWLEDGE_COUNT = KB.length;
