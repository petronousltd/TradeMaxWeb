/**
 * Supply Demand Zones: port of the user's Pine v6 script. A confirmed swing leaves a zone from its wick end to its body;
 * it is fresh, then tested by a wick, then broken by a close through it. Marks only, no trades. Closed bars only. Pure
 * and DOM-free.
 */
import { type Bar, pivotAt, type Signal } from './barTools';
import { atr } from './library';

export interface SdParams {
  pivot: number;
  max: number;
  /** Smallest zone in ATRs, 0 = off. */
  min: number;
}
export const SD_DEFAULTS: SdParams = { pivot: 10, max: 6, min: 0 };
/** dir 1 = demand, −1 = supply; `i` = the swing bar. */
export interface SdZone extends Signal {
  top: number;
  bot: number;
  tested?: number;
  broken?: number;
}

export function runSupplyDemand(b: readonly Bar[], p: SdParams): { zones: SdZone[]; tests: SdZone[]; breaks: SdZone[] } {
  const h = b.map((x) => x.h), l = b.map((x) => x.l);
  const a = atr({ open: b.map((x) => x.o), high: h, low: l, close: b.map((x) => x.c), volume: [], delta: [], time: [] }, 14);
  const kept: Record<1 | -1, SdZone[]> = { 1: [], [-1]: [] };
  const tests: SdZone[] = [], breaks: SdZone[] = [];
  for (let i = 0; i < b.length; i++) {
    const x = b[i];
    for (const dir of [1, -1] as const) {
      const list = kept[dir];
      if (Number.isFinite(pivotAt(dir === 1 ? l : h, i, p.pivot, dir === 1 ? -1 : 1))) {
        const m = b[i - p.pivot];
        const z: SdZone = { i: i - p.pivot, dir, top: dir === 1 ? Math.min(m.o, m.c) : m.h, bot: dir === 1 ? m.l : Math.max(m.o, m.c) };
        if (z.top > z.bot && !(p.min > 0 && z.top - z.bot < a[i] * p.min)) list.push(z);
        if (list.length > p.max) list.shift();
      }
      for (const z of list) {
        if (z.broken !== undefined) continue;
        const tip = dir === 1 ? x.l : x.h;
        if (z.tested === undefined && tip >= z.bot && tip <= z.top) {
          z.tested = i;
          tests.push(z);
        }
        if (dir === 1 ? x.c < z.bot : x.c > z.top) {
          z.broken = i;
          breaks.push(z);
        }
      }
    }
  }
  return { zones: [...kept[1], ...kept[-1]], tests, breaks };
}
