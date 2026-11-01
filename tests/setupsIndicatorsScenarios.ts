/** Shape-specific scenarios for tests/setupsIndicators.test.ts (gaps, flags, bases, pivots, cycles…). */
import { SBar } from '../src/setups/types';
import { bars, H, path, ripple } from './setupsIndicatorsFixtures';

/** Divergence: flat → sharp decline → bounce → slower lower low → rally. */
export const divergenceLow2 = (): SBar[] => bars(path(100, [[200, 0], [30, -0.6], [8, 0.5], [12, -0.42], [40, 0.45]]));

/** Range regime: 150 bars oscillating ±2 around 100 (period ≈ 10 bars) after a flat start. */
export const rangeRegime = (): SBar[] => bars(path(100, [[150, 0], [150, 0]]).map((x, i) => (i >= 150 ? x + 2 * Math.sin((i - 150) / 1.6) : x)));

/** Uptrend, then a gap-up bar at 230 (+10% open, strong close, 6× volume), then continuation. */
export function gapUp(): SBar[] {
  const b = bars(path(100, [[230, 0.03]]));
  const o = b[229].c * 1.1;
  b.push({ t: 230 * H, o, c: o + 1.2, h: o + 1.4, l: o - 0.3, v: 6000 });
  let p = o + 1.2;
  for (let k = 231; k < 245; k++) {
    const op = p;
    p += k === 231 ? 0.9 : 0.15;
    b.push({ t: k * H, o: op, c: p, h: Math.max(op, p) + 0.2, l: Math.min(op, p) - 0.2, v: 2500 });
  }
  return b;
}

/** Gap bar closes weak at 230; the first close above its high is bar 232. */
export function gapUpWeak(): SBar[] {
  const b = bars(path(100, [[230, 0.03]]));
  const o = b[229].c * 1.1;
  b.push({ t: 230 * H, o, c: o - 0.4, h: o + 0.8, l: o - 0.6, v: 6000 });
  b.push({ t: 231 * H, o: o - 0.4, c: o + 0.3, h: o + 0.5, l: o - 0.5, v: 3000 });
  b.push({ t: 232 * H, o: o + 0.3, c: o + 1.3, h: o + 1.4, l: o + 0.2, v: 3000 });
  for (let k = 233; k < 240; k++) b.push({ t: k * H, o: o + 1.3, c: o + 1.4, h: o + 1.6, l: o + 1.2, v: 2000 });
  return b;
}

/** Flat, then an elephant bar at 220 (range ≈ 5× average, closes at its high through the 10-bar high). */
export function elephantBar(): SBar[] {
  const b = bars(path(100, [[220, 0]]));
  b.push({ t: 220 * H, o: 100, c: 103.4, h: 103.5, l: 99.9, v: 4000 });
  for (let k = 221; k < 230; k++) b.push({ t: k * H, o: 103.4, c: 103.5, h: 103.8, l: 103.2, v: 1500 });
  return b;
}

/** Bull flag: flat, 5-bar pole (+1/bar) 210–214, 3-bar flag on light volume 215–217, break at 218. */
export const bullFlag = (): SBar[] => bars(path(100, [[210, 0], [5, 1], [3, -0.35], [1, 1.0], [10, 0.2]], 0.3), { vol: (i) => (i >= 210 && i < 215 ? 4000 : i >= 215 && i < 218 ? 600 : 1000) });

/** Qullamaggie: flat, +40% run (200–249), 15-bar tight base (250–264), breakout at 265 on volume. */
export const qulla = (): SBar[] => bars(path(50, [[200, 0], [50, 0.4], [15, 0], [1, 1.6], [10, 0.3]], 0.15), { vol: (i) => (i === 265 ? 4000 : 1000) });

/** Turtle soup: a range from 200, then bar 241 stabs to a new 20-bar low and closes back above the old low. */
export function turtleSoup(): SBar[] {
  const b = bars(path(100, [[241, 0]]).map((x, i) => (i >= 200 ? x + 1.2 * Math.sin((i - 200) / 3.2) : x)));
  let lo = Infinity;
  for (let j = 221; j < 241; j++) lo = Math.min(lo, b[j].l);
  b.push({ t: 241 * H, o: b[240].c, c: lo + 0.4, h: Math.max(b[240].c, lo + 0.6), l: lo - 0.8, v: 1500 });
  for (let k = 242; k < 250; k++) b.push({ t: k * H, o: lo + 0.4, c: lo + 0.6, h: lo + 0.9, l: lo + 0.2, v: 1000 });
  return b;
}

/** 80-20: bar 220 opens at its high and closes at its low (wide), bar 221 dips below and closes back above. */
export function eightyTwenty(): SBar[] {
  const b = bars(path(100, [[220, 0]]));
  b.push({ t: 220 * H, o: 100.9, c: 99.05, h: 101, l: 99, v: 2000 });
  b.push({ t: 221 * H, o: 99.0, c: 99.6, h: 99.8, l: 98.6, v: 1500 });
  for (let k = 222; k < 228; k++) b.push({ t: k * H, o: 99.6, c: 99.7, h: 99.9, l: 99.4, v: 1000 });
  return b;
}

/** IBS: steady uptrend then a down bar at 260 closing in the bottom 10% of its range. */
export function ibsDip(): SBar[] {
  const b = bars(path(80, [[260, 0.1]]));
  const p = b[259].c;
  b.push({ t: 260 * H, o: p, c: p - 0.9, h: p + 0.1, l: p - 1.0, v: 1000 });
  return b;
}

/** Larry Williams: drift up, NR4 bar at 219, bar 220 runs +1.2 from its open and closes near the high. */
export function lwBreak(): SBar[] {
  const b = bars(path(100, [[200, 0], [19, 0.02]]));
  const p = b[218].c;
  b.push({ t: 219 * H, o: p, c: p + 0.02, h: p + 0.06, l: p - 0.04, v: 900 });
  b.push({ t: 220 * H, o: p + 0.02, c: p + 1.2, h: p + 1.25, l: p, v: 2000 });
  return b;
}

/**
 * Classic pivots, hourly bars (UTC days of 24 bars). Day 1 warms up, day 2 has H = 102, L = 98, C ≈ 100.
 * Day 3 drifts to S1 and bar 54 tags it with a long lower wick and closes back above → long bounce at 54.
 */
export function pivotBounce(): { bars: SBar[]; S1: number } {
  const b: SBar[] = [];
  for (let i = 0; i < 48; i++) {
    const x = 100 + 0.2 * Math.sin(i / 2) + ripple(i) * 0.5;
    const o = i ? b[i - 1].c : x;
    b.push({ t: i * H, o, c: x, h: Math.max(o, x) + 0.15, l: Math.min(o, x) - 0.15, v: 1000 });
  }
  b[30] = { ...b[30], h: 102 };
  b[40] = { ...b[40], l: 98 };
  const C2 = b[47].c;
  const P = (102 + 98 + C2) / 3;
  const S1 = 2 * P - 102;
  let p = C2;
  for (let k = 0; k < 12; k++) {
    const o = p;
    if (k < 6) p = C2 + ((S1 + 0.4 - C2) * (k + 1)) / 6;
    else if (k === 6) p = S1 + 0.5;
    else p += 0.1;
    const op = k === 6 ? S1 + 0.3 : o;
    b.push({ t: (48 + k) * H, o: op, c: p, h: Math.max(op, p) + 0.05, l: k === 6 ? S1 - 0.05 : Math.min(op, p) - 0.05, v: 1000 });
  }
  return { bars: b, S1 };
}

/** AO twin troughs below zero: decline, deep trough, partial recovery, shallower second dip, recovery. */
export const twinTroughs = (): SBar[] => bars(path(100, [[200, 0], [25, -0.5], [12, 0.35], [10, -0.2], [30, 0.4]]));

/** Trendline: two descending swing highs, then a volume breakout through the line. */
export const trendlineBreak = (): SBar[] => bars(path(100, [[195, 0], [10, 0.3], [10, -0.5], [10, 0.3], [10, -0.4], [6, 0.1], [8, 0.45]], 0.1), { vol: (i) => (i >= 244 ? 4000 : 1000) });

/** Daily bars: slow base then a parabolic run so SMA111 overtakes 2 × SMA350 (Pi Cycle Top). */
export function piCycle(): SBar[] {
  const c: number[] = [];
  for (let i = 0; i < 760; i++) c.push(i < 400 ? 100 + 0.02 * i + ripple(i) : 108 * Math.exp((i - 400) * 0.012) + ripple(i));
  return bars(c, { step: 86_400_000, wick: () => 0.6 });
}
