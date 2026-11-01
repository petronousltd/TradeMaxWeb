import { Detector } from '../types';
import { BREAKOUT_DETECTORS } from './ind/breakout';
import { CLASSIC_DETECTORS } from './ind/classic';
import { MORE_DETECTORS } from './ind/more';
import { NAMED_DETECTORS } from './ind/named';
import { REGIME_DETECTORS } from './ind/regime';
import { SOCIAL_DETECTORS } from './ind/social';
import { QUANT_EDGE_DETECTORS } from './ind/quantEdge';

/**
 * Technical-indicator, named-system, breakout and mean-reversion setup detectors.
 *  - LIST A §1 technical indicators ............ ./ind/classic.ts
 *  - LIST A §8 breakout & momentum, §9 range .. ./ind/breakout.ts
 *  - LIST B §1 more indicator systems ......... ./ind/more.ts
 *  - LIST B §2 named retail systems ........... ./ind/named.ts
 *  - LIST B §12 regime & confluence ........... ./ind/regime.ts (helpers in ./ind/filters.ts)
 *  - LIST C social-media strategies ........... ./ind/social.ts (repaint check in ./ind/repaint.ts)
 *  - Quant Edge statistical / order-flow pack .. ./ind/quantEdge.ts
 * Every detector evaluates the last CLOSED bar only (no look-ahead, ctx.forming is never read).
 */
export const INDICATOR_DETECTORS: Detector[] = [...CLASSIC_DETECTORS, ...BREAKOUT_DETECTORS, ...MORE_DETECTORS, ...NAMED_DETECTORS, ...REGIME_DETECTORS, ...SOCIAL_DETECTORS, ...QUANT_EDGE_DETECTORS];

// Reusable filters (ADX filter, regime classifier, multi-timeframe bias, confluence scoring).
export { adxFilter, adxFilterAt, classifyRegime, classifyRegimeAt, confluenceScore, htfAligned, htfBias, regimeSeries, REGIME_DEFAULTS } from './ind/filters';
export type { AdxFilterResult, ConfluenceResult, Factor, HtfBias, Regime, RegimeInfo, RegimeOptions } from './ind/filters';
export { confluenceFactors } from './ind/regime';
export { ALERTS_OFF_BY_DEFAULT, halfTrend, hash32, isGold, utBot, waveTrend } from './ind/social';
export { repaintCheck } from './ind/repaint';
export type { RepaintIssue, RepaintOptions, RepaintReport } from './ind/repaint';
