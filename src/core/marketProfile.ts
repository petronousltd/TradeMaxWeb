import { PriceGrid, FootprintBar } from './types';
import { valueArea, VolumeProfile } from './volumeProfile';

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** Most TPO rows per session profile (see marketProfile). */
export const MAX_TPO_ROWS = 600;

export interface MarketProfile {
  /** row → letters of the periods that traded there, in time order. */
  tpos: Map<number, string>;
  poc: number;
  vah: number;
  val: number;
  /** Initial balance (first `ibPeriods` periods) in rows. */
  ibHigh: number;
  ibLow: number;
  /** Rows inside the session range touched by exactly one period. */
  singlePrints: number[];
  periods: number;
}

/**
 * Time-price-opportunity (TPO) profile built from footprint bars.
 * Each `periodMs` bracket gets a letter; every row between that bracket's low and high gets the letter.
 * Value area uses TPO counts with the same POC-expansion rule as the volume profile.
 */
export function marketProfile(
  bars: FootprintBar[],
  grid: PriceGrid,
  periodMs = 30 * 60_000,
  ibPeriods = 2,
  vaPct = 0.7,
): MarketProfile | undefined {
  if (bars.length === 0) return undefined;

  // Collapse bars into brackets.
  const brackets: Array<{ low: number; high: number }> = [];
  let currentKey: number | undefined;
  for (const b of bars) {
    const key = Math.floor(b.start / periodMs);
    if (key !== currentKey) {
      brackets.push({ low: grid.row(b.low), high: grid.row(b.high) });
      currentKey = key;
    } else {
      const br = brackets[brackets.length - 1];
      br.low = Math.min(br.low, grid.row(b.low));
      br.high = Math.max(br.high, grid.row(b.high));
    }
  }

  // At most MAX_TPO_ROWS rows over the session: with a tiny tick against a wide range (MT5 indices at 0.001) one
  // letter per row meant tens of thousands of rows per bracket and froze the app. Rows are then every `stride`-th
  // grid row from the session low (stride = 1 for normal profiles — unchanged).
  let sLo = Infinity;
  let sHi = -Infinity;
  for (const br of brackets) {
    if (br.low < sLo) sLo = br.low;
    if (br.high > sHi) sHi = br.high;
  }
  const stride = Math.max(1, Math.ceil((sHi - sLo + 1) / MAX_TPO_ROWS));
  const align = (r: number) => sLo + Math.floor((r - sLo) / stride) * stride;
  const tpos = new Map<number, string>();
  const counts = new VolumeProfile(); // reuse VA math with TPO counts as "volume"
  brackets.forEach((br, i) => {
    const letter = LETTERS[i % LETTERS.length];
    for (let r = align(br.low); r <= br.high; r += stride) {
      tpos.set(r, (tpos.get(r) ?? '') + letter);
      counts.addLevel(r, 0, 1);
    }
  });

  const va = valueArea(counts, vaPct)!;
  const ib = brackets.slice(0, ibPeriods);
  const singlePrints = [...tpos.entries()].filter(([, s]) => s.length === 1).map(([r]) => r).sort((a, b) => a - b);

  return {
    tpos,
    poc: va.poc,
    vah: va.vah,
    val: va.val,
    ibHigh: Math.max(...ib.map((b) => b.high)),
    ibLow: Math.min(...ib.map((b) => b.low)),
    singlePrints,
    periods: brackets.length,
  };
}
