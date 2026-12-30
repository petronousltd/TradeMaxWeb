/**
 * What data each tool of the "Indicators & Strategies" menus reads — for the data-quality marks (dataQuality.ts).
 * Taken from each engine's inputs. Pure. tests/dataQuality.test.ts fails when a tool of the tab is missing here.
 */
import { toolName } from './timeframeGuide';

export type Need =
  /** Every trade with its buyer / seller side: footprint, delta, prints. */
  | 'trades'
  /** Order-book depth. */
  | 'book'
  /** Traded volume per candle is the main input. */
  | 'volume'
  /** The same, and it can read another market's volume when the feed has none. */
  | 'volume+'
  /** Works from prices; volume or order flow is a filter or an extra. */
  | 'mixed'
  | 'mixed+'
  /** Forced liquidations of the crypto exchanges. */
  | 'liquidations'
  | 'price';

const list = (need: Need, keys: string): Array<[string, Need]> => keys.split('|').map((k) => [k.trim(), need]);

/** By button / checkbox id, or `ofs:<id>` for the order-flow suite rows. */
export const NEED_BY_ID: Readonly<Record<string, Need>> = Object.fromEntries([
  ...list('trades', 'nodes|cvd|prevVA|prints|markLabels|profileToggle|ofs:pressure|ofModelsBtn|ofFibBtn|amtGradeBtn|clcModelBtn'),
  ...list('book', 'heatmap|detMarks'),
  ...list('liquidations', 'liqs|liqEst'),
  ...list('volume', 'vwap|vwapProfileBtn|driftVwapBtn'),
  ...list('volume+', 'ofSniperHvnBtn|atsSniperBtn|ct-heavy-absorption|ct-orochi|ct-or-profile|ct-flow-proxy|ct-auction-model|ct-auction-poc|ct-absorption-zones|ct-profile-map|ct-wyckoff-accumulation|ct-smart-breakout|ct-smart-money-trap|ct-volume-drift|ct-vwap-deviation'),
  ...list('mixed+', 'ct-vwap-orb|ct-tradeaxis-dol|ct-dol-scoring|ct-prime-indicator|ct-precision-pulse|ct-confluence-suite|ct-smc-suite|ct-five-forces|ct-five-forces-score'),
  ...list('mixed', 'ct-qf-scanner|ct-pro-scalper|ct-ifvg-score|ct-trend-compass|ct-squeeze-gate|ct-crt-gold|ct-vol-regime|keyLevelsBtn|spikeSniperBtn'),
  ...list(
    'price',
    'patterns|stratZone|cdxMageBtn|ct-amd-model|ct-unicorn-model|ct-liquidity-zones|ct-ob-retest|ct-crt-blueprint|ct-crt-core|ct-crt-confluence|ct-ifvg-ultimate|ct-quant-orb|ct-adx-orb|ct-intraday-orb|ct-overnight-long|ct-weak-close|ct-night-long|ct-ema-cross-swing|ct-always-long|ct-ema-orb|ct-orb-2r|ct-inflection-ladder|ct-ote-stddev|ct-coin-flip|ct-recoil|ct-smc-sniper|ct-ib-quarter|ct-ote-sweep|ct-neural-kernel|ct-structure-os|ct-structure-edge|ct-directional-dots|ct-supply-demand-zones|' +
      'pbdRangesBtn|hurstRotationBtn|reopenScalpBtn|stepNr4Btn|crmBtn|boeBtn|nyOrbChartBtn|orb930ChartBtn|sliChartBtn|hdChartBtn|engulfBtn|ebsBtn|sniperBtn|' +
      'crtChartBtn|crtLocBtn|crtIrlBtn|erlIrlBtn|iccBtn|cdxChartBtn|msnrChartBtn|ceChartBtn|ceLeBtn|dayCycleBtn|amdFractalBtn|dolModelBtn|poiCisdBtn|sweepsIfvgBtn|ote5ChartBtn|szsModelBtn|alxStratBtn|alxSmcBtn|' +
      'drtChartBtn|drtHhLlChartBtn|drtPredChartBtn|drsiBtn|otPristineBtn|otElliottBtn|bpSevenBtn|bpHarmBtn|bpG24Btn|bpBsBtn|goldImBtn|rsGfvBtn|rsHarBtn|rs151Btn|rocSignalsBtn',
  ),
]);

/** By visible name, lower-case. */
export const NEED_BY_NAME: Readonly<Record<string, Need>> = Object.fromEntries([
  ...list(
    'trades',
    'tape bubbles|cvd div|δ analysis|abs candle|flow control|cvd vwap|δ reversal|wick poc|vol ladders|auctions|big prints|δ surge|hvn|imb zones|dir poc|pulse|hvn profile|tm pulse v2|tm xray|tm print pro|tm vp suite|' +
      'icebergs & stops|stops tracker|profile|session vp|swing profile|htf candles|failed auct.|tm quantum flow panel|vpin toxicity|kyle λ price impact|flow entropy (algo footprint)|metaorder persistence|runs clustering|' +
      'benford anomaly (bots / wash)|round-lot share (human vs algo)|trade-burst clock|flow efficiency / absorption|flow → price information|q-expansion (big-move forecast)|q-prob direction (experimental)',
  ),
  ...list('book', 'pressure|bookmap view|book pressure (microprice)|liquidity vacuum (book)|resting liquidity'),
  ...list('liquidations', 'liquidation-cascade risk'),
  ...list('volume', 'vol setups|vol spikes|vwap trend|multi vwap'),
  ...list('mixed', 'flowcast|flowcast 12 classic|liquidity map|stop tracker pro|next liquidity & fair price|reversal radar|range detector|pattern trader|pressure flip|tm kumo ai forecast|stat arb|stat arb*|stat solo|stat solo*'),
  ...list(
    'price',
    'naked swings|structure|tm structure pro|equal h/l|trend cloud|darvas box|range fib|untested lvls|open range|init. balance|key levels|reaction zones|session gaps|top-down mtf (1d → 5m)|correlation|vol table',
  ),
]);

const own = Object.prototype.hasOwnProperty;
/** What a tool reads; undefined = not rated. */
export function needOf(id: string, label: string): Need | undefined {
  if (id && own.call(NEED_BY_ID, id)) return NEED_BY_ID[id];
  const n = toolName(label);
  return own.call(NEED_BY_NAME, n) ? NEED_BY_NAME[n] : undefined;
}
