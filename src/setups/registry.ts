import { Detector } from './types';
import { INDICATOR_DETECTORS } from './detectors/indicatorSystems';
import { STRUCTURE_DETECTORS } from './detectors/structureSessions';
import { ABSORPTION_HVN_DETECTORS } from './detectors/absorptionHvn';
import { PRESSURE_FLIP_DETECTORS } from './detectors/pressureFlip';

/** Every setup detector, in display order. */
export const DETECTORS: Detector[] = [...INDICATOR_DETECTORS, ...STRUCTURE_DETECTORS, ...ABSORPTION_HVN_DETECTORS, ...PRESSURE_FLIP_DETECTORS];

export function detectorById(id: string): Detector | undefined {
  return DETECTORS.find((d) => d.id === id);
}
