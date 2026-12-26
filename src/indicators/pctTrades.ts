/** Long trades without a stop (src/ui/pctTradesMount.ts): results in %, since there is no risk to measure them in R. */
export interface PctTrade {
  i: number;
  entry: number;
  exitI?: number;
  exit?: number;
  /** Result in %. */
  pct?: number;
  /** What closed it, in words. */
  why?: string;
}
export function closePct(t: PctTrade, exitI: number, exit: number, why: string): void {
  Object.assign(t, { exitI, exit, pct: (exit / t.entry - 1) * 100, why });
}
export interface PctStats {
  closed: number;
  wins: number;
  winRate: number;
  /** % per trade, their sum and the worst one. */
  avg: number;
  total: number;
  worst: number;
}
export function pctStats(list: readonly PctTrade[]): PctStats {
  const r = list.flatMap((t) => (t.pct === undefined ? [] : [t.pct]));
  const total = r.reduce((a, x) => a + x, 0), wins = r.filter((x) => x > 0).length, n = r.length;
  return { closed: n, wins, winRate: n ? (100 * wins) / n : NaN, avg: n ? total / n : NaN, total, worst: r.reduce((a, x) => Math.min(a, x), n ? Infinity : NaN) };
}
export const signedPct = (v: number): string => `${v >= 0 ? '+' : ''}${v.toFixed(2)} %`;
