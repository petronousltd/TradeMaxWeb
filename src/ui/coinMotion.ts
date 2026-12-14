/**
 * Pure motion helpers for the Coin tab (src/ui/coinMount.ts): change tracking for row animations, count-up easing,
 * FLIP deltas, the safety gauge geometry, the deep-scan progress ring and the token-check checklist. No DOM here.
 *
 * Animations in coinMount survive its innerHTML repaints by rendering a negative animation-delay (`phaseDelay`):
 * an element re-created 200 ms into a 600 ms animation starts at 200 ms instead of replaying from the start.
 */
import type { Security } from '../coin/parsers';

/** Ease-out cubic. */
export const easeOut = (t: number) => 1 - (1 - Math.max(0, Math.min(1, t))) ** 3;

/** Value of a count-up from `from` to `to`, `elapsed` ms into a `dur` ms tween (rounded when both ends are integers). */
export function countValue(from: number, to: number, elapsed: number, dur: number): number {
  if (!(dur > 0) || elapsed >= dur) return to;
  const v = from + (to - from) * easeOut(elapsed / dur);
  return Number.isInteger(from) && Number.isInteger(to) ? Math.round(v) : v;
}

/** CSS animation-delay that resumes an animation `elapsed` ms in; '' once it is over (no animation needed). */
export function phaseDelay(elapsed: number, dur: number): string {
  if (!(elapsed >= 0) || elapsed >= dur) return '';
  return `${-Math.round(elapsed)}ms`;
}

/** FLIP: vertical offsets (old − new) of items that moved; new items and unmoved ones are left out. */
export function flipDeltas(before: ReadonlyMap<string, number>, after: ReadonlyMap<string, number>, minPx = 1): Map<string, number> {
  const out = new Map<string, number>();
  for (const [k, y] of after) {
    const y0 = before.get(k);
    if (y0 === undefined) continue;
    const d = y0 - y;
    if (Math.abs(d) >= minPx) out.set(k, d);
  }
  return out;
}

/** Safety gauge (half dial): arc dash offset on a pathLength-100 arc and needle angle (−90° = 0, +90° = 100). */
export function gaugeGeometry(score: number | undefined): { offset: number; angle: number } {
  if (score === undefined || !Number.isFinite(score)) return { offset: 100, angle: -90 };
  const s = Math.max(0, Math.min(100, score));
  return { offset: 100 - s, angle: -90 + (180 * s) / 100 };
}

/** Deep-scan progress ring: dash offset for `done` of `total` on a circle of circumference `c`. */
export function ringOffset(done: number, total: number, c: number): number {
  if (!(total > 0)) return c;
  return c * (1 - Math.max(0, Math.min(1, done / total)));
}

// ── Change tracking for table rows ─────────────────────────────────────────

export type ScoreName = 'safety' | 'mom' | 'hold' | 'social';
export interface RowSnap {
  price: number;
  verdict: string;
  scores: Record<ScoreName, number>;
}
interface Mem {
  seen: number;
  price: number;
  priceAt: number;
  priceDir: 1 | -1;
  verdict: string;
  verdictAt: number;
  scores: Record<ScoreName, number>;
  from: Record<ScoreName, number>;
  at: Record<ScoreName, number>;
}
export interface RowMotion {
  /** ms since the row first appeared (Infinity when it was already there before tracking began). */
  newAge: number;
  /** Price direction of the last change and ms since it. */
  priceDir: 1 | -1;
  priceAge: number;
  /** ms since the safety verdict last changed. */
  verdictAge: number;
  from: Record<ScoreName, number>;
  scoreAge: Record<ScoreName, number>;
}
const NAMES: ScoreName[] = ['safety', 'mom', 'hold', 'social'];

/**
 * Remembers what each row showed last time, so a repaint knows what changed: new rows (enter + bars from 0 +
 * sparkline draw-in), price ticks (flash), verdict changes (pop) and score changes (bar + number tween from the old
 * value). `prune` forgets rows that left the result set, so they animate in again when they come back.
 */
export class MotionMemory {
  private m = new Map<string, Mem>();
  note(key: string, s: RowSnap, now: number): RowMotion {
    let e = this.m.get(key);
    if (!e) {
      const zero = { safety: 0, mom: 0, hold: 0, social: 0 };
      const at = { safety: now, mom: now, hold: now, social: now };
      e = { seen: now, price: s.price, priceAt: -Infinity, priceDir: 1, verdict: s.verdict, verdictAt: -Infinity, scores: { ...s.scores }, from: zero, at };
      this.m.set(key, e);
    } else {
      if (s.price !== e.price && Number.isFinite(s.price) && Number.isFinite(e.price) && e.price > 0) {
        e.priceDir = s.price > e.price ? 1 : -1;
        e.priceAt = now;
      }
      e.price = s.price;
      if (s.verdict !== e.verdict) {
        e.verdict = s.verdict;
        e.verdictAt = now;
      }
      for (const n of NAMES) {
        if (s.scores[n] !== e.scores[n]) {
          e.from[n] = e.scores[n];
          e.at[n] = now;
          e.scores[n] = s.scores[n];
        }
      }
    }
    const age = (t: number) => now - t;
    return {
      newAge: age(e.seen),
      priceDir: e.priceDir,
      priceAge: age(e.priceAt),
      verdictAge: age(e.verdictAt),
      from: { ...e.from },
      scoreAge: { safety: age(e.at.safety), mom: age(e.at.mom), hold: age(e.at.hold), social: age(e.at.social) },
    };
  }
  prune(keep: ReadonlySet<string>): void {
    for (const k of this.m.keys()) if (!keep.has(k)) this.m.delete(k);
  }
  get size(): number {
    return this.m.size;
  }
}

// ── Token check: providers and checklist ───────────────────────────────────

export interface ChainFlags {
  evm?: number;
  goplus?: string;
  honeypotIs?: boolean;
}
/** Security providers the deep scan calls for a chain (keyless ones), with the host whose answer ticks them off. */
export function expectedProviders(c: ChainFlags, address = ''): Array<{ name: string; host: string }> {
  const out: Array<{ name: string; host: string }> = [];
  if (c.goplus) out.push({ name: 'GoPlus', host: 'api.gopluslabs.io' });
  if (c.goplus === 'solana') out.push({ name: 'RugCheck', host: 'api.rugcheck.xyz' });
  if (c.honeypotIs && /^0x[0-9a-fA-F]{40}$/.test(address)) out.push({ name: 'honeypot.is', host: 'api.honeypot.is' });
  if (c.evm) out.push({ name: 'Sourcify', host: 'sourcify.dev' });
  return out;
}

export type CheckState = 'pending' | 'pass' | 'warn' | 'fail' | 'na';
export interface CheckItem {
  id: string;
  label: string;
  state: CheckState;
  note: string;
}
export interface CheckInput {
  chain: ChainFlags & { solana?: boolean };
  /** undefined = the deep scan has not finished. */
  sec?: Security;
  code?: { counts: { high: number; medium: number } };
  verified?: boolean;
  answered?: number;
  covered?: number;
}

/** The security tests of the token check, each pass / warn / fail / not reported, or pending while the scan runs. */
export function securityChecklist(x: CheckInput): CheckItem[] {
  const sol = x.chain.solana || x.chain.goplus === 'solana';
  const evm = !!x.chain.evm;
  const items: CheckItem[] = [];
  const s = x.sec;
  const add = (id: string, label: string, f: () => [CheckState, string]) => {
    const [state, note] = s ? f() : (['pending', ''] as [CheckState, string]);
    items.push({ id, label, state, note });
  };
  add('prov', 'Security providers answered', () => {
    const a = x.answered ?? 0;
    const c = x.covered ?? 0;
    return c ? [a ? (a < c ? 'warn' : 'pass') : 'fail', `${a} of ${c}`] : ['na', 'none cover this chain'];
  });
  add('honeypot', 'Not a honeypot', () => (s!.isHoneypot === undefined ? ['na', 'not reported'] : s!.isHoneypot ? ['fail', 'flagged as honeypot'] : ['pass', 'not flagged']));
  if (x.chain.honeypotIs) add('sim', 'Buy + sell simulation', () => (s!.simulationOk === undefined ? ['na', 'not run'] : s!.simulationOk ? ['pass', 'passed'] : ['fail', 'failed']));
  add('tax', 'Taxes', () => {
    const t = [s!.buyTax, s!.sellTax, s!.transferTax].filter((v): v is number => v !== undefined);
    if (!t.length) return ['na', 'not reported'];
    const m = Math.max(...t);
    return [m > 20 ? 'fail' : m > 5 ? 'warn' : 'pass', `max ${m.toFixed(m < 10 ? 1 : 0)}%`];
  });
  add('owner', 'Owner powers', () => {
    const live = !s!.ownerRenounced;
    const bad: string[] = [];
    if (s!.ownerChangeBalance) bad.push('can change balances');
    if (s!.mintable && (live || sol)) bad.push('mintable');
    if (s!.blacklist && live) bad.push('blacklist');
    if (s!.hiddenOwner) bad.push('hidden owner');
    if (s!.canTakeBackOwnership) bad.push('can reclaim ownership');
    if (s!.freezeAuthority) bad.push('freeze authority');
    const known = [s!.ownerChangeBalance, s!.mintable, s!.blacklist, s!.hiddenOwner, s!.canTakeBackOwnership, s!.freezeAuthority, s!.ownerRenounced].some((v) => v !== undefined);
    if (bad.length) return ['fail', bad.join(', ')];
    return known ? ['pass', s!.ownerRenounced ? 'renounced' : 'no risky power found'] : ['na', 'not reported'];
  });
  if (evm) {
    add('source', 'Verified source', () => {
      const v = x.verified || s!.openSource;
      return v === undefined ? ['na', 'not reported'] : v ? ['pass', x.verified ? 'Sourcify' : 'explorer'] : ['fail', 'not verified'];
    });
    add('code', 'Code pattern scan', () => {
      const c = x.code?.counts;
      if (!c) return ['na', 'no source to scan'];
      return c.high ? ['fail', `${c.high} high`] : c.medium ? ['warn', `${c.medium} medium`] : ['pass', 'no risky pattern'];
    });
  }
  add('lp', 'LP locked / burned', () => {
    const v = s!.lpLockedPct;
    return v === undefined ? ['na', 'not reported'] : [v >= 90 ? 'pass' : v >= 50 ? 'warn' : 'fail', `${v.toFixed(0)}%`];
  });
  add('holders', 'Top-10 holder share', () => {
    const v = s!.top10Pct;
    return v === undefined ? ['na', 'not reported'] : [v > 50 ? 'fail' : v > 30 ? 'warn' : 'pass', `${v.toFixed(0)}%`];
  });
  return items;
}

/** Ids of checklist items whose state changed since `prev` (in list order), for the staggered tick animation. */
export function changedChecks(prev: ReadonlyMap<string, CheckState>, items: readonly CheckItem[]): string[] {
  return items.filter((i) => prev.get(i.id) !== i.state && i.state !== 'pending').map((i) => i.id);
}
