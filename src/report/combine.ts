/**
 * Primary + secondary strategies for the Report tab (pure). The PRIMARY strategy makes the trades; the SECONDARY
 * strategies (one, two or more) act on them:
 *  - 'portfolio': no combination — every trade of every selected strategy in one account;
 *  - 'filter':    entry confluence — a primary trade is kept only if the secondaries agree (all of them, any one, or at
 *                 least two) with an entry on the same market, same side, in the window BEFORE (or at) the primary's
 *                 entry — never after it, which would confirm trades with a signal not yet known (look-ahead);
 *  - 'exit':      exit logic — an open primary trade is closed early when any secondary enters the opposite way on the
 *                 same market: at that secondary entry's price and time (R recomputed from the primary's entry and stop);
 *  - 'both':      confluence on entry and secondary exits.
 * Combined trades are tagged COMBO_ID. Used by src/ui/reportMount.ts.
 */
import type { BtTrade } from './metrics';
import type { BiasState } from './strategies';

export type CombineMode = 'portfolio' | 'filter' | 'exit' | 'both';
export type AgreeRule = 'all' | 'any' | 'two';
export const COMBO_ID = 'combo';
export const COMBINE_MODES: Array<[CombineMode, string]> = [
  ['portfolio', 'Portfolio: all strategies'],
  ['filter', 'Primary · entries confirmed by secondaries'],
  ['exit', 'Primary · exit on an opposite secondary signal'],
  ['both', 'Primary · confirmed entries + secondary exits'],
];
export const AGREE_RULES: Array<[AgreeRule, string]> = [
  ['all', 'all secondaries agree'],
  ['any', 'any secondary agrees'],
  ['two', 'at least 2 agree'],
];

export interface ComboRule {
  primary: string;
  secondaries: string[];
  mode: CombineMode;
  agree: AgreeRule;
  windowMs: number;
  /** Bias-only secondaries: strategy → market (venue|symbol) → state per bar. */
  states?: Record<string, Record<string, BiasState>>;
}

/** The state in force at time t (the last change at or before t). */
export function stateAt(s: BiasState | undefined, t: number): number {
  if (!s || !s.t.length || s.t[0] > t) return 0;
  let lo = 0;
  let hi = s.t.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (s.t[mid] <= t) lo = mid;
    else hi = mid - 1;
  }
  return s.d[lo];
}

const mkt = (t: BtTrade) => `${t.venue}|${t.symbol}`;

export function combineTrades(trades: readonly BtTrade[], rule: ComboRule): BtTrade[] {
  const secs = rule.secondaries.filter((s) => s !== rule.primary);
  const st = rule.states ?? {};
  if (rule.mode === 'portfolio' || !secs.length) return [];
  // Secondary entries per market + side + strategy, sorted (window look-ups), and per market for opposite exits.
  const byKey = new Map<string, number[]>();
  const byMkt = new Map<string, BtTrade[]>();
  for (const t of trades) {
    if (!t.strategy || !secs.includes(t.strategy)) continue;
    const k = `${mkt(t)}|${t.dir}|${t.strategy}`;
    const a = byKey.get(k);
    if (a) a.push(t.tFill);
    else byKey.set(k, [t.tFill]);
    const b = byMkt.get(mkt(t));
    if (b) b.push(t);
    else byMkt.set(mkt(t), [t]);
  }
  for (const a of byKey.values()) a.sort((x, y) => x - y);
  for (const a of byMkt.values()) a.sort((x, y) => x.tFill - y.tFill);
  const near = (arr: number[] | undefined, t: number) => {
    if (!arr) return false;
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid] < t - rule.windowMs) lo = mid + 1;
      else hi = mid;
    }
    // Only secondaries already known at the entry (t − window … t): a later one would be look-ahead.
    return lo < arr.length && arr[lo] <= t;
  };
  const need = rule.agree === 'all' ? secs.length : rule.agree === 'two' ? Math.min(2, secs.length) : 1;
  const out: BtTrade[] = [];
  for (const p of trades) {
    if (p.strategy !== rule.primary) continue;
    if (rule.mode === 'filter' || rule.mode === 'both') {
      const agreeing = secs.filter((s) => (st[s] ? stateAt(st[s][mkt(p)], p.tFill) === p.dir : near(byKey.get(`${mkt(p)}|${p.dir}|${s}`), p.tFill))).length;
      if (agreeing < need) continue;
    }
    let x: BtTrade = { ...p, strategy: COMBO_ID };
    if (rule.mode === 'exit' || rule.mode === 'both') {
      // The first opposite secondary entry — or bias flip against the trade — while it is open closes it at that price.
      let ex: { t: number; px: number; who: string } | undefined;
      const opp = byMkt.get(mkt(p))?.find((s) => s.dir !== p.dir && s.tFill > p.tFill && s.tFill < p.tExit);
      if (opp) ex = { t: opp.tFill, px: opp.entry, who: opp.strategy ?? 'secondary' };
      for (const s of secs) {
        const S = st[s]?.[mkt(p)];
        if (!S) continue;
        for (let i = 0; i < S.t.length; i++)
          if (S.t[i] > p.tFill && S.t[i] < p.tExit && S.d[i] === -p.dir) {
            if (!ex || S.t[i] < ex.t) ex = { t: S.t[i], px: S.c[i], who: s };
            break;
          }
      }
      if (ex) {
        const risk = Math.abs(p.entry - p.sl);
        x = { ...x, tExit: ex.t, r: risk > 0 ? ((ex.px - p.entry) * p.dir) / risk : p.r, how: `exit · ${ex.who}` };
      }
    }
    out.push(x);
  }
  return out.sort((a, b) => a.tFill - b.tFill);
}
