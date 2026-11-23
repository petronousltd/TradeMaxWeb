/**
 * Every indicator that has an ERL/IRL version; the ERL/IRL dropdown lists them by group, in this order.
 * Not included (and why): VP Scanner (its entries need raw trade prints that bars cannot rebuild) and the Setups library
 * (its detectors only evaluate the latest bar; replaying all of them bar by bar takes ~20 s per chart).
 * CRT·IRL is itself the ERL/IRL model for CRTs, so it has no separate version.
 */
import { alchemistAdapter } from './adapters/alchemist';
import { amdCycleAdapter } from './adapters/amdCycle';
import { apaAdapter } from './adapters/apa';
import { bsTradingAdapter } from './adapters/bsTrading';
import { cdxAdapter } from './adapters/cdx';
import { confEntryAdapter } from './adapters/confEntry';
import { crtProAdapter } from './adapters/crtPro';
import { doubleRsiAdapter } from './adapters/doubleRsi';
import { drtAdapter, drtContAdapter } from './adapters/drt';
import { drtPredictorAdapter } from './adapters/drtPredictor';
import { engulfingBarAdapter } from './adapters/engulfingBar';
import { gunner24Adapter } from './adapters/gunner24';
import { iccAdapter } from './adapters/icc';
import { keyLevelsAdapter } from './adapters/keyLevels';
import { liquidityPlanAdapter } from './adapters/liquidityPlan';
import { msnrAdapter } from './adapters/msnr';
import { nyOrbFvgAdapter } from './adapters/nyOrbFvg';
import { poiCisdAdapter } from './adapters/poiCisd';
import { pressureFlipAdapter } from './adapters/pressureFlip';
import { reversalConfirmAdapter } from './adapters/reversalConfirm';
import { reversalTradeAdapter } from './adapters/reversalTrade';
import { sevenPatternsAdapter } from './adapters/sevenPatterns';
import { sniperDemandAdapter } from './adapters/sniperDemand';
import { stopHuntAdapter } from './adapters/stopHunt';
import { sweepsIfvgAdapter } from './adapters/sweepsIfvg';
import { tmConfluenceAdapter } from './adapters/tmConfluence';
import { tradeSaberAdapter } from './adapters/tradeSaber';
import type { EiAdapter } from './types';

const ALL: EiAdapter[] = [
  crtProAdapter,
  sweepsIfvgAdapter,
  stopHuntAdapter,
  drtAdapter,
  drtContAdapter,
  drtPredictorAdapter,
  liquidityPlanAdapter,
  amdCycleAdapter,
  msnrAdapter,
  alchemistAdapter,
  sniperDemandAdapter,
  iccAdapter,
  confEntryAdapter,
  apaAdapter,
  poiCisdAdapter,
  keyLevelsAdapter,
  engulfingBarAdapter,
  sevenPatternsAdapter,
  bsTradingAdapter,
  reversalConfirmAdapter,
  reversalTradeAdapter,
  gunner24Adapter,
  pressureFlipAdapter,
  tmConfluenceAdapter,
  cdxAdapter,
  doubleRsiAdapter,
  nyOrbFvgAdapter,
  tradeSaberAdapter,
];

const GROUPS: EiAdapter['group'][] = ['Liquidity & CRT', 'Structure & SMC', 'Patterns', 'Order flow', 'Momentum & other'];
export const EI_ADAPTERS: EiAdapter[] = GROUPS.flatMap((g) => ALL.filter((a) => a.group === g));
