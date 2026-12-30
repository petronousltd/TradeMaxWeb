/**
 * Which chart timeframe each tool of the "Indicators & Strategies" tab is meant for — the data behind the animated
 * badges (src/ui/timeframeBadges.ts). Pure.
 *
 * Every entry says where its range comes from, and the badge's tooltip repeats it:
 *   built    the tool itself states or enforces it (its notes, or the timeframes its scanner accepts);
 *   default  the timeframe its scanner / Report entry starts on, with the neighbouring ones;
 *   guide    a general suggestion from what the tool measures — it runs on other timeframes too.
 * None of this is a tested "most profitable" timeframe.
 */

const S = 1_000;
const M = 60_000;
const H = 60 * M;
const D = 24 * H;
const W = 7 * D;

export type TfSource = 'built' | 'default' | 'guide';
export interface TfSpec {
  /** Smallest and largest suggested candle, ms. Both 0 = any timeframe. */
  lo: number;
  hi: number;
  /** The one to start with, ms (0 = no preference). */
  best: number;
  src: TfSource;
  why: string;
}

/** 300000 → "5m". */
export function tfShort(ms: number): string {
  if (ms >= W) return `${ms / W}W`;
  if (ms >= D) return `${ms / D}D`;
  if (ms >= H) return `${ms / H}h`;
  if (ms >= M) return `${ms / M}m`;
  return `${ms / S}s`;
}

const r = (lo: number, hi: number, best: number, src: TfSource, why: string): TfSpec => ({ lo, hi, best, src, why });
export const ANY_TF: TfSpec = r(0, 0, 0, 'guide', 'It reads whatever candles the chart shows. Smaller candles give more signals and more noise.');

const tape = (why: string) => r(S, 5 * M, M, 'guide', why);
const TAPE = tape('It reads single trades, which only separate clearly on small candles.');
const BOOK = tape('It reads the live order book, which changes within seconds.');
const BAR_FLOW = r(M, 15 * M, 5 * M, 'guide', 'It compares buying and selling inside each candle, so it needs candles with enough trades but not a whole session.');
const PROFILE = r(M, 30 * M, 5 * M, 'guide', 'It builds a session volume profile, which needs many candles per session.');
const SESSION = r(M, H, 5 * M, 'guide', 'It works from the trading sessions of the day, so it needs an intraday chart.');
const STRUCT = r(5 * M, 4 * H, 15 * M, 'guide', 'It reads swing highs and lows. Below 5m most swings are noise.');
const MICRO = r(S, 5 * M, M, 'guide', 'It measures how the trades arrive, which fades out on larger candles.');
const SWING_PATTERN = r(15 * M, D, H, 'default', 'The Report starts it on 1h. Chart patterns need swings that take many candles.');
const DAILY = r(H, D, D, 'guide', 'It is based on daily volatility.');

/** By button / checkbox id. */
const BY_ID: Record<string, TfSpec> = {
  // Quick layers
  heatmap: BOOK, nodes: PROFILE, cvd: BAR_FLOW, vwap: SESSION, prevVA: PROFILE, prints: TAPE, liqs: TAPE, detMarks: BOOK, markLabels: TAPE,
  liqEst: r(M, H, 5 * M, 'guide', 'It estimates where leveraged positions of the last days would be liquidated.'),
  patterns: STRUCT, stratZone: ANY_TF, newsLines: r(M, H, 5 * M, 'guide', 'News moves show best on an intraday chart.'), profileToggle: PROFILE,
  // The 29 tools: scan default, inside what each tool accepts
  cdxMageBtn: r(M, 15 * M, 5 * M, 'default', 'It works from session ranges and needs a chart of 1h or lower.'),
  ofSniperHvnBtn: r(M, 15 * M, 5 * M, 'built', 'It needs a chart of 15m or lower to build yesterday’s volume levels.'),
  atsSniperBtn: r(M, 5 * M, 5 * M, 'built', 'It needs a chart of 5m or lower to see the battle after a big print.'),
  'ct-heavy-absorption': r(M, 15 * M, 5 * M, 'default', 'It looks for one-sided volume inside a candle.'),
  'ct-orochi': r(M, 15 * M, 5 * M, 'default', 'It needs an intraday chart to build the previous days’ profiles.'),
  'ct-crt-blueprint': r(M, 15 * M, 5 * M, 'default', 'The chart must be below the higher-timeframe candle picked in its settings.'),
  'ct-crt-core': r(5 * M, 30 * M, 15 * M, 'default', 'It builds its 30m, 1h and 4h candles from the chart, which must be at or below them.'),
  'ct-crt-confluence': r(5 * M, 30 * M, 15 * M, 'default', 'It reads a 1h reference candle for the Candle Range Theory model, so the chart must be below it; its scan starts on 15m.'),
  'ct-crt-gold': r(5 * M, H, 15 * M, 'default', 'Candle Range Theory sweeps the previous candle, tuned for gold; it runs on any timeframe and its scan starts on 15m.'),
  'ct-vol-regime': r(D, W, D, 'default', 'The S&P 500 momentum / mean-reversion plan is daily — SMA 50 / 200, a 52-week high, RSI and ATR — so its scan starts on the daily candle. It runs on any timeframe, but the price-proxy regime is calibrated for daily bars.'),
  'ct-ifvg-ultimate': r(M, 15 * M, 5 * M, 'default', 'Sweeps and gaps are entries, so it is used on the lower chart.'),
  'ct-dol-scoring': r(M, 15 * M, 5 * M, 'default', 'It scores untouched swings of the day as targets.'),
  'ct-tradeaxis-dol': r(5 * M, H, 15 * M, 'default', 'It ranks higher-timeframe highs and lows as targets for an intraday chart.'),
  'ct-quant-orb': r(M, 5 * M, 5 * M, 'default', 'The candle must fit inside its opening range.'),
  'ct-adx-orb': r(M, 15 * M, 5 * M, 'default', 'Whole candles must fit inside its 15-minute opening range.'),
  'ct-intraday-orb': r(M, 15 * M, 5 * M, 'default', 'Whole candles must fit inside its 15-minute opening range.'),
  'ct-vwap-orb': r(M, 5 * M, 5 * M, 'default', 'Whole candles must fit inside its 10-minute opening range.'),
  'ct-ema-orb': r(M, 15 * M, 5 * M, 'default', 'Whole candles must fit inside its 15-minute opening range.'),
  'ct-orb-2r': r(M, 15 * M, 5 * M, 'default', 'Whole candles must fit inside its 15-minute opening range.'),
  'ct-inflection-ladder': r(M, 5 * M, M, 'built', 'Its inflection marks are made for the 1-minute chart; the daily lines work up to 1h.'),
  'ct-or-profile': r(M, 15 * M, 5 * M, 'built', 'Whole candles must fit inside its 15-minute opening range.'),
  'ct-flow-proxy': r(3 * M, 15 * M, 5 * M, 'default', 'It reads the 1-minute candles inside each bar, so it needs several of them.'),
  'ct-liquidity-zones': r(5 * M, 4 * H, H, 'built', 'The published example is a 1h chart. Below 5m most swings are noise.'),
  'ct-ob-retest': r(15 * M, H, 15 * M, 'built', 'Its author chose the defaults on 15m charts and names 15m to 1h.'),
  'ct-smart-money-trap': r(5 * M, D, H, 'built', 'The published example is a 1h chart. Its swings need 25 bars on each side.'),
  'ct-smart-breakout': r(H, D, 4 * H, 'built', 'Its author validated it on 4h and reports that lower timeframes lose the edge.'),
  'ct-squeeze-gate': r(15 * M, D, 15 * M, 'built', 'Coils and trend pauses form on any timeframe; the published example is a 15m chart.'),
  'ct-wyckoff-accumulation': r(15 * M, D, 4 * H, 'built', 'A range takes many candles to build. The published example is a 4h chart.'),
  'ct-unicorn-model': r(M, 24 * H, 5 * M, 'built', 'Each chart timeframe has its own higher one, and the published examples use 5 minutes with 1 hour.'),
  'ct-amd-model': r(M, H, 5 * M, 'built', 'It splits a day into its phases, and the published pictures use 5-minute charts.'),
  'ct-profile-map': r(5 * M, 4 * H, 30 * M, 'built', 'Its maps cover 50 candles each, and the published examples use 30-minute and 1-hour charts.'),
  'ct-absorption-zones': r(5 * M, D, H, 'guide', 'Its author names intraday and swing charts; the published example is 1h.'),
  'ct-ifvg-score': r(M, H, 15 * M, 'guide', 'It adds 1h and 4h gaps and trend to the chart\'s own; the published example is 15m.'),
  'ct-trend-compass': r(15 * M, D, 4 * H, 'guide', 'Its signals and trend line were fitted to a 4h chart.'),
  'ct-auction-poc': r(15 * M, D, H, 'built', 'Its author tuned it for 1h charts.'),
  'ct-auction-model': r(M, 5 * M, M, 'built', 'It enters on 1-minute candles and reads 5-minute candles for the direction.'),
  'ct-ote-stddev': r(M, 15 * M, 5 * M, 'default', 'Several candles must fit inside its one-hour range.'),
  'ct-coin-flip': r(5 * M, H, 15 * M, 'default', 'Its 1 % stop is far away on small candles and too close on daily ones.'),
  'ct-night-long': r(5 * M, 30 * M, 15 * M, 'default', 'It buys the first candle from 18:00 New York; candles must also end at 09:30.'),
  'ct-ema-cross-swing': r(5 * M, H, 15 * M, 'default', 'It closes at 16:00 New York, so it needs an intraday chart for a trade to develop.'),
  'ct-always-long': r(5 * M, D, H, 'default', 'It uses swing lows only and works on every chart; use the one of the strategy you compare it with.'),
  'ct-weak-close': r(15 * M, D, D, 'default', 'Its weekday rule is made for daily candles; intraday charts work too.'),
  'ct-overnight-long': r(5 * M, 30 * M, 30 * M, 'built', 'It needs candles that end at 16:00 New York; slower ones show more nights.'),
  'ct-vwap-deviation': r(M, 15 * M, 5 * M, 'default', 'It uses the New York session VWAP and needs a chart of 1h or lower.'),
  'ct-recoil': r(M, 5 * M, 5 * M, 'default', 'The original rules were made for 1m; its scan starts on 5m. It needs 1h or lower.'),
  'ct-smc-sniper': r(M, 15 * M, 5 * M, 'default', 'Sweep and entry models are used on the lower chart; it needs 1h or lower.'),
  'ct-ib-quarter': r(M, 30 * M, 5 * M, 'built', 'It needs a chart of 30m or lower to measure the initial balance.'),
  'ct-ote-sweep': r(M, 5 * M, M, 'default', 'Its limit entries are timed on small candles; it needs 1h or lower.'),
  ...Object.fromEntries(
    (
      [
        ['qf-scanner', 'EMA crosses with a strength score'],
        ['neural-kernel', 'Closes outside smoothed bands'],
        ['prime-indicator', 'Trend pullbacks filtered by RSI and volume'],
        ['pro-scalper', 'Supertrend flips with take-profits'],
        ['structure-os', 'Swing breaks'],
        ['structure-edge', 'Changes of character with a score'],
        ['volume-drift', 'Crosses of a volume-pressure level'],
        ['confluence-suite', 'Zero-lag crosses with the trend line'],
        ['precision-pulse', 'Trend, momentum and volume in agreement'],
        ['directional-dots', 'EMAs and momentum lining up'],
        ['smc-suite', 'Structure breaks, sweeps and gaps'],
        ['five-forces', 'RSI extremes and volatility'],
        ['five-forces-score', 'Several forces agreeing'],
        ['supply-demand-zones', 'Supply and demand zones'],
      ] as const
    ).map(([id, what]) => [`ct-${id}`, r(5 * M, H, 15 * M, 'default', `${what}. It runs on any timeframe; its scan starts on 15m.`)]),
  ),
  // Levels, sessions, scalps
  keyLevelsBtn: r(5 * M, H, 15 * M, 'default', 'It trades rejections and retests of day and week levels.'),
  vwapProfileBtn: r(M, 15 * M, 5 * M, 'default', 'It needs 1h or lower for the session profile.'),
  driftVwapBtn: r(M, 15 * M, 5 * M, 'built', 'Its notes ask for a 1m, 3m, 5m or 15m chart (made for NQ on 5m).'),
  amtGradeBtn: r(M, 5 * M, 5 * M, 'built', 'Made for 1m–5m index futures with a real footprint.'),
  pbdRangesBtn: r(5 * M, 4 * H, 15 * M, 'built', 'Made for the 15m chart, with 4h for the bigger picture.'),
  hurstRotationBtn: r(5 * M, 4 * H, 15 * M, 'built', 'Made for the 15m chart; it accepts 5m to 4h.'),
  reopenScalpBtn: r(15 * S, M, M, 'built', 'It scalps the reopen and needs a chart of 1m or lower.'),
  stepNr4Btn: r(15 * M, D, H, 'built', 'Made for ES and NQ on 1h.'),
  ofFibBtn: r(M, 15 * M, M, 'built', 'It accepts 1m to 15m charts and starts on 1m.'),
  ofModelsBtn: r(M, 15 * M, 5 * M, 'guide', 'Its auction models need the delta of small candles.'),
  crmBtn: r(M, 15 * M, 5 * M, 'guide', 'It reads order flow inside each candle.'),
  boeBtn: r(M, 5 * M, M, 'built', 'It reads 4h and 15m by itself and enters on a 1m chart.'),
  nyOrbChartBtn: r(M, 5 * M, M, 'built', 'The 9 AM range break is entered on 1m; it accepts up to 5m.'),
  orb930ChartBtn: r(M, 5 * M, M, 'built', 'The 9:30 range break is entered on 1m; it accepts up to 5m.'),
  sliChartBtn: r(M, 5 * M, M, 'built', 'Its notes ask for a 1–5 minute chart.'),
  hdChartBtn: r(M, 5 * M, M, 'built', 'Made for the 1-minute chart.'),
  engulfBtn: r(15 * M, 4 * H, H, 'default', 'Engulfing candles say more on larger candles; the Report starts it on 1h.'),
  ebsBtn: r(M, 30 * M, 30 * M, 'built', 'Its intraday model uses 30m candles; it loads the 4h and daily models by itself.'),
  sniperBtn: r(5 * M, H, 15 * M, 'default', 'It enters halfway into a demand or supply zone.'),
  spikeSniperBtn: r(M, 5 * M, M, 'default', 'Spikes on synthetic indices happen within a minute.'),
  // ICT / SMC
  crtChartBtn: r(M, 15 * M, 5 * M, 'default', 'It loads the higher-timeframe candle by itself; the chart times the entry.'),
  crtLocBtn: r(M, 15 * M, 5 * M, 'built', 'Its notes ask for a 5m chart.'),
  crtIrlBtn: r(5 * M, H, 15 * M, 'built', 'The chart must be below its 4h candle.'),
  erlIrlBtn: r(5 * M, H, 15 * M, 'guide', 'It grades signals against 1h to weekly liquidity.'),
  iccBtn: r(M, 15 * M, 5 * M, 'default', 'Indication, correction, continuation is timed on the lower chart.'),
  cdxChartBtn: r(5 * M, H, 15 * M, 'default', 'Its scan and Report start on 15m.'),
  msnrChartBtn: r(5 * M, H, 15 * M, 'default', 'The Report starts it on 15m; it loads its direction timeframe by itself.'),
  ceChartBtn: r(5 * M, H, 15 * M, 'default', 'The Report starts it on 15m.'),
  ceLeBtn: r(5 * M, H, 15 * M, 'default', 'The Report starts it on 15m.'),
  dayCycleBtn: r(5 * M, H, 15 * M, 'built', 'It needs 1h or lower to see the phases of the day.'),
  amdFractalBtn: r(M, 15 * M, 15 * M, 'built', 'Its standard pair is four 15m candles inside 1h.'),
  dolModelBtn: r(15 * S, 3 * M, M, 'built', 'Made for 15s–3m NQ and ES charts.'),
  poiCisdBtn: r(M, 30 * M, 15 * M, 'built', 'The chart must be below its 1h POI step.'),
  sweepsIfvgBtn: r(M, 15 * M, 5 * M, 'default', 'The Report starts it on 5m.'),
  ote5ChartBtn: r(M, 15 * M, 5 * M, 'built', 'Made for 1m–15m charts; the key level comes from a higher one.'),
  szsModelBtn: r(5 * M, 15 * M, 5 * M, 'built', 'Made for 5m and 15m charts.'),
  clcModelBtn: r(M, 15 * M, 5 * M, 'built', 'Made for 1m–15m charts.'),
  alxStratBtn: r(15 * M, 4 * H, H, 'default', 'Its scan starts on 1h.'),
  alxSmcBtn: r(5 * M, H, 15 * M, 'default', 'The chart must be below its structure timeframe; its scan starts on 15m.'),
  // Reversal
  drtChartBtn: r(H, D, 4 * H, 'default', 'Its scan starts on 4h.'),
  drtHhLlChartBtn: r(H, D, 4 * H, 'default', 'It belongs to DRT, whose scan starts on 4h.'),
  drtPredChartBtn: r(H, D, 4 * H, 'default', 'It belongs to DRT, whose scan starts on 4h.'),
  drsiBtn: r(5 * M, 4 * H, 15 * M, 'default', 'Its scan starts on 15m.'),
  otPristineBtn: SWING_PATTERN,
  otElliottBtn: r(H, D, 4 * H, 'guide', 'Wave counts and option spreads play out over days.'),
  bpSevenBtn: SWING_PATTERN, bpHarmBtn: SWING_PATTERN,
  bpG24Btn: r(H, D, 4 * H, 'guide', 'It projects arcs and time lines over many candles.'),
  bpBsBtn: r(5 * M, 4 * H, 15 * M, 'default', 'The Report starts it on 15m.'),
  // Quant, options levels, research
  goldImBtn: r(M, H, 15 * M, 'built', 'It works on any intraday chart of 1h or lower.'),
  ivWallsBtn: r(M, H, 15 * M, 'guide', 'The walls are the day’s expected range, so they are traded on an intraday chart.'),
  mmLevelsBtn: r(M, H, 15 * M, 'guide', 'Ceiling and floor hold for the session, so they are traded on an intraday chart.'),
  rsGfvBtn: r(D, D, D, 'guide', 'It compares currencies on daily volatility.'),
  rsHarBtn: DAILY,
  rs151Btn: r(H, D, D, 'guide', 'Most of its rules hold for days.'),
  rocSignalsBtn: r(0, 0, 0, 'built', 'Pick any timeframe in its own window, from 1s to 1M.'),
  proPlatformsBtn: r(0, 0, 0, 'guide', 'A collection of indicators. It reads whatever candles the chart shows.'),
  communityBtn: r(0, 0, 0, 'guide', 'A collection of indicators. It reads whatever candles the chart shows.'),
};

const STAT_ARB = r(5 * M, H, 5 * M, 'default', 'It starts on 5m; gaps between related markets need time to close.');
const STAT_SOLO = r(M, H, 5 * M, 'guide', 'It measures how far price is stretched within the day.');

/** By visible name (lower-case), for items without an id. */
const BY_NAME: Record<string, TfSpec> = {
  'stat arb': STAT_ARB, 'stat arb*': STAT_ARB, 'stat solo': STAT_SOLO, 'stat solo*': STAT_SOLO,
  // Order flow
  'tape bubbles': r(S, M, M, 'built', 'Every print is drawn, so it needs a seconds or 1-minute chart.'),
  'cvd div': BAR_FLOW, 'δ analysis': BAR_FLOW, 'abs candle': BAR_FLOW, pressure: BAR_FLOW, 'vol setups': BAR_FLOW, 'flow control': BAR_FLOW,
  'cvd vwap': BAR_FLOW, 'δ reversal': BAR_FLOW, 'vol spikes': BAR_FLOW, 'wick poc': BAR_FLOW, 'vol ladders': BAR_FLOW, auctions: BAR_FLOW,
  'big prints': TAPE, 'δ surge': BAR_FLOW, hvn: PROFILE, 'imb zones': BAR_FLOW, 'dir poc': BAR_FLOW, pulse: BAR_FLOW,
  'naked swings': STRUCT, 'hvn profile': PROFILE, 'tm pulse v2': PROFILE,
  flowcast: r(M, H, 15 * M, 'guide', 'It forecasts the next candles; its own scorecard shows how it does on your chart.'),
  'flowcast 12 classic': r(M, H, 15 * M, 'guide', 'It forecasts the next candles; its own scorecard shows how it does on your chart.'),
  'tm xray': BAR_FLOW, 'tm print pro': r(M, 15 * M, 5 * M, 'guide', 'A footprint needs enough trades per candle to read.'),
  'tm vp suite': r(5 * M, 30 * M, 15 * M, 'built', 'Its own note says it is best on 15-minute charts.'),
  // Liquidity
  'bookmap view': r(S, M, M, 'built', 'Best on 1s–1m, where the order book can be followed.'),
  'book pressure (microprice)': BOOK, 'liquidity vacuum (book)': BOOK, 'liquidation-cascade risk': BOOK,
  'resting liquidity': BOOK, 'liquidity map': r(M, H, 5 * M, 'guide', 'It maps where stops and orders of the last days may rest.'),
  'icebergs & stops': BOOK, 'stops tracker': TAPE, 'stop tracker pro': r(M, 15 * M, 5 * M, 'guide', 'Stop runs happen within a few small candles.'),
  'next liquidity & fair price': r(M, H, 5 * M, 'guide', 'It compares price with the day’s fair value.'),
  // Profile & VWAP
  profile: PROFILE, 'session vp': PROFILE, 'swing profile': STRUCT, 'vwap trend': SESSION, 'multi vwap': SESSION,
  'htf candles': r(M, H, 5 * M, 'guide', 'It draws larger candles over yours, so stay below the one you pick.'),
  // Structure
  structure: STRUCT, 'tm structure pro': r(5 * M, 4 * H, 15 * M, 'default', 'The Report starts it on 15m.'), 'equal h/l': STRUCT,
  'range detector': STRUCT, 'reversal radar': STRUCT, 'trend cloud': r(5 * M, D, H, 'guide', 'Trend tools are steadier on larger candles.'),
  'darvas box': r(H, D, D, 'guide', 'Darvas boxes were made for daily charts.'), 'range fib': SESSION, 'failed auct.': STRUCT, 'untested lvls': SESSION,
  'open range': r(M, 15 * M, 5 * M, 'guide', 'The candle must fit inside the opening range.'), 'init. balance': r(M, 30 * M, 5 * M, 'guide', 'The initial balance is the first hour, so it needs several candles inside it.'),
  'key levels': SESSION, 'reaction zones': STRUCT, 'session gaps': SESSION, 'pattern trader': STRUCT,
  'top-down mtf (1d → 5m)': r(5 * M, 15 * M, 5 * M, 'built', 'It reads 1D down to 5m by itself; the chart is for the entry.'),
  // Quant
  'tm quantum flow panel': r(M, 15 * M, 5 * M, 'built', 'Its measurements were made on 5m candles.'),
  'tm kumo ai forecast': r(5 * M, H, 15 * M, 'guide', 'It judges the market from the candles on the chart.'),
  correlation: r(5 * M, D, H, 'guide', 'Correlation needs many candles; larger ones are steadier.'), 'vol table': DAILY,
  'vpin toxicity': MICRO, 'kyle λ price impact': MICRO, 'flow entropy (algo footprint)': MICRO, 'metaorder persistence': MICRO, 'runs clustering': MICRO,
  'benford anomaly (bots / wash)': MICRO, 'round-lot share (human vs algo)': MICRO, 'trade-burst clock': MICRO, 'flow efficiency / absorption': MICRO, 'flow → price information': MICRO,
  'q-expansion (big-move forecast)': BAR_FLOW, 'q-prob direction (experimental)': BAR_FLOW,
  'pressure flip': r(M, 15 * M, 5 * M, 'default', 'The Report starts it on 5m.'),
};

/** Tools of the tab for which a chart timeframe means nothing: windows, calculators, settings, data tables. */
const NONE = new Set([
  'templates', 'more', 'indicators', 'upload', 'my indicators', 'save template', 'settings', 'performance', 'draw fib', 'on chart h / l', 'on chart', 'clear chart', 'strategies', 'optimizer', 'levels', 'wall alerts',
  'position size', 'trade calc', 'atr risk', 'trade mgr', 'prop calc', 'flip calculator', 'kumo trade plan', 'fx venue liquidity', 'cross-exchange lead-lag', 'factor scan', 'liquidity scan (all assets)',
]);

/** Plain, lower-case name of a menu item. */
export const toolName = (s: string): string =>
  s
    .replace(/[⚙▾▴]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .toLowerCase();

/** The timeframe of a menu item; null = it needs no badge; undefined = not in the guide (a new tool: add it). */
export function timeframeFor(id: string, label: string): TfSpec | null | undefined {
  const own = Object.prototype.hasOwnProperty;
  if (id && own.call(BY_ID, id)) return BY_ID[id];
  const n = toolName(label);
  if (/scan(ner)?Btn$|settings(Btn)?$|alert/i.test(id) || /\b(scan|scanner|scan\*|alerts|settings|panel settings)$/.test(n) || /\bscan\b/.test(n)) return null;
  if (own.call(BY_NAME, n)) return BY_NAME[n];
  return NONE.has(n) ? null : undefined;
}

/** Setup strategies list: from each strategy's own trading style. */
export function timeframeForStyles(styles: readonly string[]): TfSpec {
  const R: Record<string, [number, number]> = { scalp: [M, 5 * M], day: [5 * M, H], swing: [4 * H, D], position: [D, W] };
  const hit = styles.filter((s) => R[s]);
  if (!hit.length) return ANY_TF;
  return r(Math.min(...hit.map((s) => R[s][0])), Math.max(...hit.map((s) => R[s][1])), 0, 'guide', `Its trading style is ${hit.join(' / ')}.`);
}

/** Indicators library: calculated from the chart's own candles; ones tied to a clock or a session need an intraday chart. */
export function timeframeForIndicator(id: string, name: string, doc = ''): TfSpec {
  const made = /\bbuilt for (\d+) ?m\b/i.exec(doc);
  if (made) return r(+made[1] * M, +made[1] * M, +made[1] * M, 'built', `Its notes say it is built for ${made[1]}m.`);
  if (/^double rsi\b/i.test(name)) return BY_ID.drsiBtn;
  if (/vwap|session|kill ?zone|opening|intraday|initial balance/i.test(`${id} ${name}`) || /\b\d{1,2}:\d\d\b|session VWAP|previous UTC day/i.test(doc)) return SESSION;
  return ANY_TF;
}

/** Badge text: "5m–15m", "1m" or "Any TF". */
export const tfText = (s: TfSpec): string => (!s.hi ? 'Any TF' : s.lo === s.hi ? tfShort(s.lo) : `${tfShort(s.lo)}–${tfShort(s.hi)}`);

export type TfFit = 'any' | 'fit' | 'off' | '';
/** Does the chart's candle suit the tool? '' = the chart uses non-time bars. */
export function tfFit(s: TfSpec, chartMs: number): TfFit {
  if (!s.hi) return 'any';
  if (!(chartMs > 0)) return '';
  return chartMs >= s.lo && chartMs <= s.hi ? 'fit' : 'off';
}

const SRC: Record<TfSource, string> = {
  built: 'From the tool’s own rules.',
  default: 'From the timeframe the tool starts on.',
  guide: 'A general suggestion, not a tested best.',
};
export function tfTooltip(s: TfSpec, chartMs = 0): string {
  const f = tfFit(s, chartMs);
  return [
    s.hi ? `Use on ${tfText(s)}${s.best && s.lo !== s.hi ? `, start with ${tfShort(s.best)}` : ''}.` : 'Use on any timeframe.',
    s.why,
    s.hi || s.src !== 'guide' ? SRC[s.src] : '',
    f === 'fit' ? `Your ${tfShort(chartMs)} chart fits.` : f === 'off' ? `Your chart is on ${tfShort(chartMs)}.` : '',
  ].filter(Boolean).join('\n');
}

/** For tests. */
export const TF_GUIDE = { byId: BY_ID as Readonly<Record<string, TfSpec>>, byName: BY_NAME as Readonly<Record<string, TfSpec>> };
