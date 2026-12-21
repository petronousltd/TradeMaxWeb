/**
 * The Stat Arb* / Stat Solo* extra models on one pair / one market, as a StarView (the ★ card). Pure: shared by the two
 * windows (statArbMount, statSoloMount) and the ★ Stat Scanner (statScan), so a scanner row and its window agree.
 */
import type { StarView } from '../ui/starCard';
import type { RallyEvent, SaPoint, SaTrade, SBar } from './statArb';
import type { SoloBar, SoloParams, SoloResult } from './statSolo';
import { autoSwitch, bandBreakout, copulaPairs, corrBreak, idxAt, leadLag, metaLabel, ouBands, ratioExtremes, returnsBp, rollingRegime, sessionProfile, type Deal, type MetaSample, type Regime } from './statStar';

const H = 3_600_000;
const ang = (ts: number) => (new Date(ts).getUTCHours() / 24) * 2 * Math.PI;

export interface StarPairInput {
  names: string[];
  y: readonly SBar[];
  xs: ReadonlyArray<readonly SBar[]>;
  pts: readonly SaPoint[];
  trades: readonly SaTrade[];
  ral: readonly RallyEvent[];
  /** The target leg's round-trip cost in bp (the pair round trip is 2×). */
  costBp: number;
  multY: number;
  mode: 'rally' | 'revert';
  tf: number;
}

/** Stat Arb*: regime auto-switch, lead–lag, calculated bands, ML filter, correlation break, copula, ratio extremes, session drift. */
export function starPairView(d: StarPairInput): StarView {
  const pts = d.pts.slice(-3000);
  if (pts.length < 400 || !d.xs[0]) return { names: d.names.slice(0, 2), notes: ['Needs at least 400 bars of the pair: raise Bars or pick a shorter timeframe.'] };
  const t = pts.map((q) => q.t);
  const A = pts.map((q) => d.y[q.i].c);
  const B = pts.map((q) => d.xs[0][q.i].c);
  let cum = 0;
  const lvl = pts.map((q) => (cum += q.gap));
  const pairCost = 2 * d.costBp;
  const rg = rollingRegime(lvl);
  const at = <T,>(arr: readonly T[], dflt: T) => (ts: number): T => {
    const k = idxAt(t, ts);
    return k < 0 ? dflt : arr[k];
  };
  const regAt = at<Regime>(rg.regime, 'unclear');
  const zAt = at(rg.z, 0);
  const notional = (x: SaTrade) => Math.abs(x.qtyY) * x.entryY * d.multY;
  const done = d.trades.filter((x) => notional(x) > 0);
  const fades: Deal[] = done.map((x) => ({ t: x.t, side: x.side, bp: (x.net / notional(x)) * 1e4 }));
  const ev = d.ral.filter((e) => e.kind !== 'trap' && e.pnlBp !== undefined);
  const brks: Deal[] = ev.map((e) => ({ t: e.t, side: e.side, bp: e.pnlBp as number }));
  const last = pts[pts.length - 1];
  let samples: MetaSample[];
  let liveX: number[] | undefined;
  let what: string;
  if (d.mode === 'rally') {
    what = 'rally signal';
    const fx = (e: RallyEvent) => [Math.abs(e.move) / Math.max(1e-9, e.thr), Math.abs(e.lead) / Math.max(1e-9, e.thrLead), zAt(e.t), Math.sin(ang(e.t)), Math.cos(ang(e.t))];
    samples = ev.map((e) => ({ t: e.t, bp: e.pnlBp as number, x: fx(e) }));
    const le = d.ral.find((e) => e.kind !== 'trap' && e.t === last.t);
    liveX = le ? fx(le) : undefined;
  } else {
    what = 'pair signal';
    const fx = (q: SaPoint) => [Math.abs(q.z), q.r2, q.share, zAt(q.t), Math.sin(ang(q.t)), Math.cos(ang(q.t))];
    samples = done.flatMap((x) => {
      const k = idxAt(t, x.t);
      return k < 0 ? [] : [{ t: x.t, bp: (x.net / notional(x)) * 1e4, x: fx(pts[k]) }];
    });
    liveX = last.signal ? fx(last) : undefined;
  }
  return {
    names: [d.names[0], d.names[1]],
    regime: { now: rg.regime[rg.regime.length - 1], z: rg.z[rg.z.length - 1], sw: autoSwitch(regAt, fades, brks), fade: 'pair reversion', brk: 'rally catcher' },
    lead: leadLag(A, B, t, 8, d.costBp),
    bands: { b: ouBands(lvl, lvl, t, { cost: pairCost }), unit: 'spread' },
    meta: { m: metaLabel(samples, liveX), what, live: !!liveX },
    corr: corrBreak(A, B, t, lvl),
    copula: copulaPairs(A, B, t, { cost: pairCost }),
    ratio: ratioExtremes(A, B, t, { cost: pairCost }),
    session: d.tf < H ? sessionProfile(t, pts.map((q) => q.gap)) : undefined,
    notes: [
      ...(d.xs.length > 1 ? [`Models use ${d.names[0]} vs ${d.names[1]} (first hedge leg).`] : ['Basket (3 legs): pick e.g. Gold ~ Silver + DXY in the pair list.']),
      `Costs: ${pairCost.toFixed(1)} bp per pair round trip.`,
    ],
  };
}

/** Stat Solo*: regime auto-switch, calculated bands, ML filter, session drift. */
export function starSoloView(name: string, bars: readonly SoloBar[], r: SoloResult, p: SoloParams, tf: number): StarView {
  const n = bars.length;
  if (n < 400) return { names: [name], notes: ['Needs at least 400 closed bars.'] };
  const t = bars.map((b) => b.t);
  const c = bars.map((b) => b.c);
  const lp = c.map((v) => 1e4 * Math.log(v));
  const rg = rollingRegime(lp);
  const regAt = (ts: number): Regime => {
    const k = idxAt(t, ts);
    return k < 0 ? 'unclear' : rg.regime[k];
  };
  const fades: Deal[] = r.trades.filter((x) => x.kind === 'fade').map((x) => ({ t: x.t, side: x.side, bp: x.netBps }));
  const brks = bandBreakout(c, r.z, t, { entry: p.entryZ, exit: 0.5, maxHold: p.maxHold, cost: p.costBps, from: p.N });
  const fx = (i: number, trap: boolean) => [Math.abs(r.z[i] ?? 0), rg.z[i] ?? 0, Math.sin(ang(t[i])), Math.cos(ang(t[i])), trap ? 1 : 0, ((r.atr[i] ?? 0) / c[i]) * 1e4];
  const samples: MetaSample[] = r.trades.map((x) => ({ t: x.t, bp: x.netBps, x: fx(x.i, x.kind === 'trap') }));
  const liveX = r.signal ? fx(n - 1, r.signal.kind === 'trap') : undefined;
  return {
    names: [name],
    regime: { now: rg.regime[n - 1], z: rg.z[n - 1], sw: autoSwitch(regAt, fades, brks), fade: 'stretch fade', brk: 'band breakout' },
    bands: { b: ouBands(r.resid.map((v, i) => (v / c[i]) * 1e4), lp, t, { demean: false, cost: p.costBps, maxHold: p.maxHold }), unit: 'residual from fair price' },
    meta: { m: metaLabel(samples, liveX), what: 'Stat Solo signal', live: !!liveX },
    session: tf < H ? sessionProfile(t, returnsBp(c, t)) : undefined,
    notes: ['Lead–lag, correlation break, copula and ratio extremes need a second market: they are in Stat Arb*.', `Costs: ${p.costBps} bp per round trip.`],
  };
}
