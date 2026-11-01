import { Detector } from '../types';
import { ADVANCED_PA } from './struct/advanced';
import { CHART_PATTERNS } from './struct/chartPatterns';
import { DERIV_CRYPTO_DETECTORS, DIGIT_STATS_INFO } from './struct/deriv';
import { FIB_DETECTORS } from './struct/fibHarmonic';
import { PRICE_ACTION } from './struct/priceAction';
import { SESSION_DETECTORS } from './struct/sessions';
import { SMC_DETECTORS } from './struct/smc';
import { SOCIAL_DETECTORS, SOCIAL_INFO } from './struct/social';
import { VOLUME_DETECTORS } from './struct/volume';

/** Price-action, chart-pattern, SMC/ICT, Wyckoff, supply/demand, volume/order-flow, Fibonacci/harmonic, session, futures, Deriv and crypto setup detectors. */
export const STRUCTURE_DETECTORS: Detector[] = [
  ...PRICE_ACTION,
  ...CHART_PATTERNS,
  ...ADVANCED_PA,
  ...SMC_DETECTORS,
  ...VOLUME_DETECTORS,
  ...FIB_DETECTORS,
  ...SESSION_DETECTORS,
  ...DERIV_CRYPTO_DETECTORS,
  ...SOCIAL_DETECTORS,
];

/** Information-only tools that never emit signals (e.g. Deriv last-digit statistics; see struct/deriv.ts lastDigitStats). */
export const STRUCTURE_INFO = [DIGIT_STATS_INFO, ...SOCIAL_INFO];
