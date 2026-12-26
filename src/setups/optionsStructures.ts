/**
 * Multi-leg options structure builder for the retail playbook's options items (wheel, credit spreads, iron
 * condor / fly, straddle / strangle, jade lizard, broken-wing butterfly, ratio / backspread, collar, protective
 * put, PMCC, LEAPS, calendar / diagonal, synthetic, box …). Legs are priced with Black-Scholes at a user-entered
 * IV (flat smile, r = user rate) and analysed at the first expiry: max profit / loss, breakevens, probability of
 * profit (lognormal at that IV) and net greeks. Educational / planning tool — not live quotes.
 */
import { blackScholes, Leg, normCdf, payoff, PayoffPoint } from '../analysis/options';

export interface StructureInput {
  /** Underlying price. */
  S: number;
  /** Implied vol as a fraction (0.5 = 50%). */
  iv: number;
  /** Days to the (near) expiry. */
  days: number;
  /** Strike spacing used to place the legs. */
  width: number;
  /** Units per leg (contracts × multiplier). */
  qty: number;
  /** Risk-free rate (fraction). Default 0. */
  r?: number;
  /** Days to the far expiry (calendar, diagonal, PMCC, LEAPS). Default days + 30 (LEAPS 365). */
  farDays?: number;
  /** IV after an event (earnings crush) for the T+n curve. Default = iv. */
  ivAfter?: number;
  now?: number;
}

type Spec = Array<{ kind: 'call' | 'put' | 'underlying'; q: number; k?: number; far?: boolean }>;

export interface StructureDef {
  id: string;
  name: string;
  /** What it is for, in one line. */
  desc: string;
  /** Legs as strike offsets in `width` units from the at-the-money strike; q signed (+ long). */
  spec: Spec;
  /** Default far-expiry days when the structure uses a far leg. */
  far?: number;
}

export const STRUCTURES: StructureDef[] = [
  { id: 'wheel-csp', name: 'Wheel — cash-secured put', desc: 'Sell an OTM put backed by cash; if assigned, sell covered calls (stage 2).', spec: [{ kind: 'put', q: -1, k: -1 }] },
  { id: 'covered-call', name: 'Wheel — covered call', desc: 'Own the underlying and sell an OTM call against it.', spec: [{ kind: 'underlying', q: 1 }, { kind: 'call', q: -1, k: 1 }] },
  { id: 'bull-put', name: 'Bull put credit spread', desc: 'Sell a put, buy a lower put: defined-risk bullish credit.', spec: [{ kind: 'put', q: -1, k: -1 }, { kind: 'put', q: 1, k: -2 }] },
  { id: 'bear-call', name: 'Bear call credit spread', desc: 'Sell a call, buy a higher call: defined-risk bearish credit.', spec: [{ kind: 'call', q: -1, k: 1 }, { kind: 'call', q: 1, k: 2 }] },
  { id: 'bull-call', name: 'Bull call debit spread', desc: 'Buy a call, sell a higher call.', spec: [{ kind: 'call', q: 1, k: 0 }, { kind: 'call', q: -1, k: 2 }] },
  { id: 'bear-put', name: 'Bear put debit spread', desc: 'Buy a put, sell a lower put.', spec: [{ kind: 'put', q: 1, k: 0 }, { kind: 'put', q: -1, k: -2 }] },
  { id: 'long-call', name: 'Long call', desc: 'Directional bullish, risk = premium.', spec: [{ kind: 'call', q: 1, k: 0 }] },
  { id: 'long-put', name: 'Long put', desc: 'Directional bearish, risk = premium.', spec: [{ kind: 'put', q: 1, k: 0 }] },
  { id: 'iron-condor', name: 'Iron condor', desc: 'Bull put spread + bear call spread: range-bound credit.', spec: [{ kind: 'put', q: 1, k: -2 }, { kind: 'put', q: -1, k: -1 }, { kind: 'call', q: -1, k: 1 }, { kind: 'call', q: 1, k: 2 }] },
  { id: 'iron-fly', name: 'Iron butterfly', desc: 'Short ATM straddle with long wings.', spec: [{ kind: 'put', q: 1, k: -2 }, { kind: 'put', q: -1, k: 0 }, { kind: 'call', q: -1, k: 0 }, { kind: 'call', q: 1, k: 2 }] },
  { id: 'long-straddle', name: 'Long straddle', desc: 'Buy ATM call + put: pays on a big move either way (news).', spec: [{ kind: 'call', q: 1, k: 0 }, { kind: 'put', q: 1, k: 0 }] },
  { id: 'short-straddle', name: 'Short straddle', desc: 'Sell ATM call + put: unlimited risk.', spec: [{ kind: 'call', q: -1, k: 0 }, { kind: 'put', q: -1, k: 0 }] },
  { id: 'long-strangle', name: 'Long strangle', desc: 'Buy OTM call + put.', spec: [{ kind: 'call', q: 1, k: 1 }, { kind: 'put', q: 1, k: -1 }] },
  { id: 'short-strangle', name: 'Short strangle', desc: 'Sell OTM call + put (e.g. on indices): unlimited risk.', spec: [{ kind: 'call', q: -1, k: 1 }, { kind: 'put', q: -1, k: -1 }] },
  { id: 'jade-lizard', name: 'Jade lizard', desc: 'Short put + bear call spread; no upside risk when credit ≥ call width.', spec: [{ kind: 'put', q: -1, k: -1 }, { kind: 'call', q: -1, k: 1 }, { kind: 'call', q: 1, k: 2 }] },
  { id: 'big-lizard', name: 'Big lizard', desc: 'Short straddle + long OTM call.', spec: [{ kind: 'put', q: -1, k: 0 }, { kind: 'call', q: -1, k: 0 }, { kind: 'call', q: 1, k: 2 }] },
  { id: 'bwb', name: 'Broken-wing butterfly (calls)', desc: 'Long 1 / short 2 / long 1 with a wider upper wing.', spec: [{ kind: 'call', q: 1, k: 0 }, { kind: 'call', q: -2, k: 1 }, { kind: 'call', q: 1, k: 3 }] },
  { id: 'call-ratio', name: 'Call ratio spread (1×2)', desc: 'Buy 1 call, sell 2 higher calls: unlimited upside risk.', spec: [{ kind: 'call', q: 1, k: 0 }, { kind: 'call', q: -2, k: 1 }] },
  { id: 'call-backspread', name: 'Call backspread (1×2)', desc: 'Sell 1 call, buy 2 higher calls: long volatility.', spec: [{ kind: 'call', q: -1, k: 0 }, { kind: 'call', q: 2, k: 1 }] },
  { id: 'collar', name: 'Collar', desc: 'Long underlying + long put + short call.', spec: [{ kind: 'underlying', q: 1 }, { kind: 'put', q: 1, k: -1 }, { kind: 'call', q: -1, k: 1 }] },
  { id: 'protective-put', name: 'Protective / married put', desc: 'Long underlying + long put.', spec: [{ kind: 'underlying', q: 1 }, { kind: 'put', q: 1, k: -1 }] },
  { id: 'pmcc', name: "Poor man's covered call (PMCC)", desc: 'Long deep-ITM far call + short near OTM call.', spec: [{ kind: 'call', q: 1, k: -3, far: true }, { kind: 'call', q: -1, k: 1 }], far: 180 },
  { id: 'leaps', name: 'LEAPS stock replacement', desc: 'Long deep-ITM long-dated call instead of the stock.', spec: [{ kind: 'call', q: 1, k: -3, far: true }], far: 365 },
  { id: 'calendar', name: 'Calendar (call)', desc: 'Sell near ATM call, buy far ATM call.', spec: [{ kind: 'call', q: -1, k: 0 }, { kind: 'call', q: 1, k: 0, far: true }] },
  { id: 'diagonal', name: 'Diagonal (call)', desc: 'Sell near OTM call, buy far ATM call.', spec: [{ kind: 'call', q: -1, k: 1 }, { kind: 'call', q: 1, k: 0, far: true }] },
  { id: 'synthetic-long', name: 'Synthetic long', desc: 'Long call + short put at the same strike.', spec: [{ kind: 'call', q: 1, k: 0 }, { kind: 'put', q: -1, k: 0 }] },
  { id: 'synthetic-short', name: 'Synthetic short', desc: 'Short call + long put at the same strike.', spec: [{ kind: 'call', q: -1, k: 0 }, { kind: 'put', q: 1, k: 0 }] },
  { id: 'box', name: 'Box spread', desc: 'Bull call + bear put spread: locked payoff (financing / arbitrage).', spec: [{ kind: 'call', q: 1, k: -1 }, { kind: 'call', q: -1, k: 1 }, { kind: 'put', q: 1, k: 1 }, { kind: 'put', q: -1, k: -1 }] },
];

export function structureById(id: string): StructureDef | undefined {
  return STRUCTURES.find((s) => s.id === id);
}

const DAY = 86_400_000;
const YEAR = 365 * DAY;

/** Builds priced legs for a structure. */
export function buildStructure(def: StructureDef, i: StructureInput): Leg[] {
  const now = i.now ?? Date.now();
  const atm = Math.round(i.S / i.width) * i.width;
  const near = now + Math.max(0.01, i.days) * DAY;
  const far = now + Math.max(i.days + 1, i.farDays ?? def.far ?? i.days + 30) * DAY;
  const r = i.r ?? 0;
  return def.spec.map((l) => {
    if (l.kind === 'underlying') return { kind: 'underlying', qty: l.q * i.qty, entry: i.S };
    const K = Number((atm + (l.k ?? 0) * i.width).toFixed(10));
    const exp = l.far ? far : near;
    const price = blackScholes({ type: l.kind, S: i.S, K, T: (exp - now) / YEAR, sigma: i.iv, r }).price;
    return { kind: l.kind, qty: l.q * i.qty, strike: K, entry: price, expiry: exp, iv: i.ivAfter ?? i.iv };
  });
}

export interface StructureAnalysis {
  legs: Leg[];
  /** Premium received (+) or paid (−), $. */
  netPremium: number;
  maxProfit: number;
  /** Positive number; Infinity when unbounded. */
  maxLoss: number;
  breakevens: number[];
  /** Probability the P&L at the first expiry is > 0 (lognormal at IV). */
  pop: number;
  greeks: { delta: number; gamma: number; vega: number; theta: number };
  curve: PayoffPoint[];
  firstExpiry: number;
}

/** Max profit / loss, breakevens, POP and greeks of a set of legs (evaluated at the first option expiry). */
export function analyzeLegs(legs: Leg[], S: number, iv: number, opts: { now?: number; r?: number; days?: number } = {}): StructureAnalysis {
  const now = opts.now ?? Date.now();
  const strikes = legs.filter((l) => l.strike !== undefined).map((l) => l.strike!);
  const hi = Math.max(S, ...strikes) * 3;
  const n = 1500;
  const pts = new Set<number>();
  for (let k = 0; k <= n; k++) pts.add((hi * k) / n);
  for (const k of strikes) pts.add(k);
  pts.add(S);
  const grid = [...pts].sort((a, b) => a - b);
  const curve = payoff(legs, grid, { now, days: opts.days ?? 1 });
  const exps = legs.filter((l) => l.expiry !== undefined).map((l) => l.expiry!);
  const firstExp = exps.length ? Math.min(...exps) : now;
  const T = Math.max(1e-6, (firstExp - now) / YEAR);

  let maxP = -Infinity;
  let minP = Infinity;
  for (const p of curve) {
    maxP = Math.max(maxP, p.atExpiry);
    minP = Math.min(minP, p.atExpiry);
  }
  // Unbounded when the payoff keeps moving at the top of the grid (net long/short calls or underlying).
  const a = curve[curve.length - 2];
  const b = curve[curve.length - 1];
  const slope = (b.atExpiry - a.atExpiry) / (b.price - a.price);
  if (slope > 1e-6) maxP = Infinity;
  // Only a net short upside loses without limit (calls and the underlying count in the same units here).
  const upside = legs.reduce((s, l) => s + (l.kind === 'put' ? 0 : l.qty), 0);
  if (slope < -1e-6 && upside < -1e-9) minP = -Infinity;

  const bes: number[] = [];
  for (let k = 1; k < curve.length; k++) {
    const p0 = curve[k - 1];
    const p1 = curve[k];
    if ((p0.atExpiry < 0 && p1.atExpiry >= 0) || (p0.atExpiry >= 0 && p1.atExpiry < 0)) {
      if (p0.atExpiry === 0) continue;
      const x = p0.price + ((0 - p0.atExpiry) * (p1.price - p0.price)) / (p1.atExpiry - p0.atExpiry);
      if (x > 0 && !bes.some((v) => Math.abs(v - x) < 1e-9)) bes.push(x);
    }
  }
  // POP: lognormal mass where the expiry P&L is positive.
  const r = opts.r ?? 0;
  const mu = Math.log(S) + (r - 0.5 * iv * iv) * T;
  const sd = iv * Math.sqrt(T);
  const cdf = (x: number) => (x <= 0 ? 0 : sd > 0 ? normCdf((Math.log(x) - mu) / sd) : x >= S ? 1 : 0);
  let pop = 0;
  for (let k = 1; k < curve.length; k++) {
    const mid = (curve[k - 1].atExpiry + curve[k].atExpiry) / 2;
    if (mid > 0) pop += cdf(curve[k].price) - cdf(curve[k - 1].price);
  }
  if (curve[curve.length - 1].atExpiry > 0) pop += 1 - cdf(curve[curve.length - 1].price);

  const g = { delta: 0, gamma: 0, vega: 0, theta: 0 };
  for (const l of legs) {
    if (l.kind === 'underlying') {
      g.delta += l.qty;
      continue;
    }
    const x = blackScholes({ type: l.kind, S, K: l.strike ?? S, T: Math.max(0, ((l.expiry ?? now) - now) / YEAR), sigma: iv, r });
    g.delta += l.qty * x.delta;
    g.gamma += l.qty * x.gamma;
    g.vega += l.qty * x.vega;
    g.theta += l.qty * x.theta;
  }
  const netPremium = -legs.filter((l) => l.kind !== 'underlying').reduce((s, l) => s + l.qty * l.entry, 0);
  return { legs, netPremium, maxProfit: maxP, maxLoss: minP === -Infinity ? Infinity : Math.max(0, -minP), breakevens: bes.sort((x, y) => x - y), pop: Math.min(1, Math.max(0, pop)), greeks: g, curve, firstExpiry: firstExp };
}

/** Build + analyse in one call. */
export function analyzeStructure(id: string, i: StructureInput): StructureAnalysis {
  const def = structureById(id);
  if (!def) throw new Error(`unknown structure ${id}`);
  const now = i.now ?? Date.now();
  return analyzeLegs(buildStructure(def, { ...i, now }), i.S, i.iv, { now, r: i.r });
}
