/**
 * How one market behaves around liquidity, from its own candles (scripts/liquidityMoves.ts runs the same measurement
 * over every study market):
 *  - toward: at each bar close, is the nearer untaken pool reached first — vs the distance-only (random walk) chance;
 *  - after a sweep (wick through a pool, close back) / break (close beyond): is the next pool hit the next one on the
 *    same side (continuation) or the nearest on the other side (reversal) — vs the distance-only chance for that pair;
 *  - away: share of sweeps / breaks after which price is back on the side it came from, 5 / 10 / 20 / 50 bars later.
 * Every comparison carries a z-score against chance (sum of the per-case chance variances), so a market is only called
 * different from chance when the sample supports it.
 *
 * suggestNextAction() turns the current pools, the latest sweep / break and this behaviour into a plain plan; the
 * trade itself follows the rule in liquidityPlan.ts chosen by scripts/liquidityPlanStudy.ts (sweep-confirmed entry).
 */
import { candleExpansion, ExpBar } from './expansion';
import { DrawFeatures, DrawModel, drawProbability, firstTouch, LiquidityEngine, Pool, Sweep } from './liquidityMap';
import { DEFAULT_PLAN_OPTS, PlanRule, PlanTrade, simulatePlans, Verdict } from './liquidityPlan';
import planStudy from './liquidityPlanStudy.json';
import { analyzeTf, resampleBars } from './mtf';

export const AWAY_BARS = [5, 10, 20, 50];

/** Counts against chance: hits out of n, with the sum of per-case chance probabilities and variances. */
export interface VsChance {
  n: number;
  hits: number;
  chanceSum: number;
  varSum: number;
}

export interface AfterTaken extends VsChance {
  away: number[];
  awayN: number[];
}

export interface Behaviour {
  bars: number;
  toward: VsChance;
  sweep: AfterTaken;
  break: AfterTaken;
}

const vs = (): VsChance => ({ n: 0, hits: 0, chanceSum: 0, varSum: 0 });
const after = (): AfterTaken => ({ ...vs(), away: AWAY_BARS.map(() => 0), awayN: AWAY_BARS.map(() => 0) });
const add = (v: VsChance, hit: boolean, p: number) => {
  v.n++;
  if (hit) v.hits++;
  v.chanceSum += p;
  v.varSum += p * (1 - p);
};

/** Measures one market. `step` samples every n-th bar for the "toward" part (neighbouring bars share pools). */
export function measureBehaviour(bars: readonly ExpBar[], opts: { horizon?: number; step?: number; warmup?: number } = {}): Behaviour {
  const horizon = opts.horizon ?? 200;
  const step = opts.step ?? 3;
  const warmup = opts.warmup ?? 100;
  const out: Behaviour = { bars: bars.length, toward: vs(), sweep: after(), break: after() };
  const e = new LiquidityEngine();
  for (let i = 0; i < bars.length; i++) {
    e.push(bars[i]);
    if (i < warmup || !(e.atr > 0)) continue;
    for (const s of e.lastSweeps) {
      if (s.t !== bars[i].t) continue;
      const a = out[s.how];
      const dir = s.pool.side === 'buy' ? 1 : -1;
      AWAY_BARS.forEach((h, k) => {
        if (i + h >= bars.length) return;
        a.awayN[k]++;
        if (dir * (bars[i + h].c - s.pool.price) < 0) a.away[k]++;
      });
      const { above, below } = e.nearest(bars[i].c);
      const same = dir > 0 ? above : below;
      const opp = dir > 0 ? below : above;
      if (!same || !opp) continue;
      const y = firstTouch(bars, i, dir > 0 ? same.price : opp.price, dir > 0 ? opp.price : same.price, horizon);
      if (y === undefined) continue;
      const dSame = Math.abs(same.price - bars[i].c);
      const dOpp = Math.abs(bars[i].c - opp.price);
      add(a, dir > 0 ? y === 1 : y === 0, dOpp / (dSame + dOpp));
    }
    if (i % step) continue;
    const f = e.drawFeatures();
    if (!f) continue;
    const y = firstTouch(bars, i, f.above.price, f.below.price, horizon);
    if (y === undefined) continue;
    const pUp = f.dd / (f.du + f.dd);
    const nearerUp = f.du < f.dd;
    add(out.toward, nearerUp ? y === 1 : y === 0, Math.max(pUp, 1 - pUp));
  }
  return out;
}

/** Observed rate, chance rate, difference in points and z-score (NaN without data). */
export function rate(v: VsChance): { obs: number; chance: number; diff: number; z: number } {
  if (!v.n) return { obs: NaN, chance: NaN, diff: NaN, z: NaN };
  const obs = v.hits / v.n;
  const chance = v.chanceSum / v.n;
  const z = v.varSum > 0 ? (v.hits - v.chanceSum) / Math.sqrt(v.varSum) : NaN;
  return { obs, chance, diff: (obs - chance) * 100, z };
}

/** 'continues' / 'reverses' when this market's sample is ≥ 30 cases and ≥ 2 standard errors from chance. */
export function verdict(v: VsChance): 'continues' | 'reverses' | 'chance' | 'too few' {
  if (v.n < 30) return 'too few';
  const r = rate(v);
  if (r.z >= 2) return 'continues';
  if (r.z <= -2) return 'reverses';
  return 'chance';
}

// ───────────────────────────── Next action ─────────────────────────────

export interface NextAction {
  /** 'wait' = nothing to do yet; 'watch' = price is at a pool, decision pending; 'plan' = a trade idea with levels. */
  kind: 'wait' | 'watch' | 'plan';
  headline: string;
  steps: string[];
  dir?: 1 | -1;
  entry?: number;
  stop?: number;
  target?: number;
  /** 'armed' = waiting for the opposing sweep (watch); 'open' = entered on that sweep (plan). */
  stage?: 'armed' | 'open';
  /** The opposing pool whose sweep triggers the entry (armed) / was swept (open). */
  opp?: number;
  /** Reward : risk of an open plan. */
  rr?: number;
  /** Armed: candles left before it expires, and the time of the event that armed it (also set on the open plan). */
  left?: number;
  armedAt?: number;
}

/** Rule the PLAN uses (scripts/liquidityPlanStudy.ts: best out-of-sample result after costs of the three tested). */
export const PLAN_RULE: PlanRule = (planStudy as { rule: PlanRule }).rule;

type StudySlice = { trades: number; win: number; meanR: number; t: number; markets: number };
/** Plain sentence with the rule's tested result for this asset class (or overall). */
export function planTestedNote(cat?: string): string {
  const s = planStudy as unknown as { slices: Record<string, StudySlice> };
  const x = (cat && s.slices[cat]) || s.slices.all;
  if (!x) return '';
  const label = cat && s.slices[cat] ? `${cat} markets` : 'all study markets';
  const edge = x.t >= 2 ? 'positive beyond chance on this sample' : x.t <= -2 ? 'losing on this sample — skip it here' : 'not distinguishable from zero';
  return `Tested out of sample on ${label}: ${x.trades} trades, ${(x.win * 100).toFixed(0)} % winners, ${x.meanR >= 0 ? '+' : ''}${x.meanR.toFixed(2)} R per trade after costs (t ${x.t.toFixed(1)}) — ${edge}.`;
}

/**
 * The plan the shipped rule has running now on these closed candles (armed or open), from this market's verdicts.
 * Only events in the last few hundred candles count; one plan at a time.
 */
export function livePlan(bars: readonly ExpBar[], behaviour: Behaviour, rule: PlanRule = PLAN_RULE): PlanTrade | undefined {
  return planHistory(bars, behaviour, rule).live;
}

const isLive = (t: PlanTrade) => t.state === 'armed' || t.state === 'open' || t.state === 'pending';

/** A plan that has ended, with the times it armed and ended. */
export type EndedPlan = PlanTrade & { endT: number; endedAgo: number };

/**
 * The running plan (as livePlan) and the most recent plan that ended within the last `maxAgo` closed candles — so the
 * chart and card can say when and why an armed setup or a plan went away (expired, cancelled, won, lost).
 */
export function planHistory(bars: readonly ExpBar[], behaviour: Behaviour, rule: PlanRule = PLAN_RULE, maxAgo = 48): { live?: PlanTrade; ended?: EndedPlan } {
  if (bars.length < 150) return {};
  const v = { sweep: verdict(behaviour.sweep), break: verdict(behaviour.break) } as Record<'sweep' | 'break', Verdict>;
  if (![v.sweep, v.break].some((x) => x === 'continues' || x === 'reverses')) return {};
  const w = bars.slice(-1500);
  const from = Math.max(DEFAULT_PLAN_OPTS.warmup, w.length - (DEFAULT_PLAN_OPTS.armBars + DEFAULT_PLAN_OPTS.maxHold + 5));
  const plans = simulatePlans(w, (how) => v[how], rule, {}, from);
  const last = plans[plans.length - 1];
  const live = last && isLive(last) ? { ...last, ageBars: w.length - 1 - last.eventIdx } : undefined;
  let ended: EndedPlan | undefined;
  for (let k = plans.length - 1; k >= 0; k--) {
    const p = plans[k];
    if (isLive(p) || p.endIdx === undefined) continue;
    const ago = w.length - 1 - p.endIdx;
    if (ago <= maxAgo) ended = { ...p, endT: w[p.endIdx].t, endedAgo: ago };
    break;
  }
  return { live, ended };
}

export interface ActionContext {
  engine: LiquidityEngine;
  price: number;
  behaviour?: Behaviour;
  /** P(the upper pool is reached first) from the draw model / distance. */
  pUp?: number;
  features?: DrawFeatures;
  /** Candle expansion forecast for the next bar (NaN while learning). */
  pBig?: number;
  /** Higher-timeframe trend: +1 up, −1 down, 0 range / unknown. */
  htf?: number;
  fmt: (p: number) => string;
  /** The live plan from livePlan() (armed / open), when this market has a verdict. */
  plan?: PlanTrade;
  /** Asset class (for the tested-result note). */
  cat?: string;
}

const name = (p: Pool) => `${p.side === 'buy' ? 'BSL' : 'SSL'}${p.kind === 'swing' ? '' : ` ${p.kind.toUpperCase()}`}${p.touches > 1 ? ` ×${p.touches}` : ''}`;

/**
 * A plain next step from the current liquidity picture and this market's measured behaviour. It only proposes a
 * trade when the market's own history shows continuation or reversal beyond chance after the event that just
 * happened; otherwise it says what to watch and keeps the levels (targets, where not to put stops).
 */
export function suggestNextAction(c: ActionContext): NextAction {
  const e = c.engine;
  const atr = e.atr;
  const { above, below } = e.nearest(c.price);
  const steps: string[] = [];
  const nBars = e.bars.length;
  const last: Sweep | undefined = e.sweeps[e.sweeps.length - 1];
  const fresh = last && nBars >= 4 && last.t >= e.bars[nBars - 4].t ? last : undefined;
  const exp = c.pBig !== undefined && Number.isFinite(c.pBig) ? (c.pBig >= 0.6 ? 'big' : c.pBig <= 0.4 ? 'quiet' : 'normal') : undefined;
  const expNote =
    exp === 'big'
      ? 'Next bar forecast BIG: pools tend to be reached faster — give stops room (≥ 1 ATR).'
      : exp === 'quiet'
        ? 'Next bar forecast QUIET: a pool is less likely to be reached soon — no rush.'
        : undefined;
  const stopNote = (p?: Pool) =>
    p ? `Keep stops away from ${name(p)} ${c.fmt(p.price)}: that is where stop runs happen — put them beyond it by ≥ 0.3 ATR (${c.fmt(p.side === 'buy' ? p.price + 0.3 * atr : p.price - 0.3 * atr)}).` : undefined;

  // 0. A plan from this market's verdict is running: armed (waiting for the opposing sweep) or open (entered on it).
  const pl = c.plan;
  if (pl && pl.opp && (pl.state === 'armed' || pl.state === 'open')) {
    const side = pl.dir > 0 ? 'LONG' : 'SHORT';
    const opp = pl.opp;
    const oppTxt = `${name(opp)} ${c.fmt(opp.price)}`;
    const st = c.behaviour ? rate(c.behaviour[pl.how]) : undefined;
    const why = `${pl.how === 'sweep' ? 'Sweep' : 'Break'} of ${name(pl.pool)} ${c.fmt(pl.pool.price)}${pl.ageBars !== undefined ? ` ${pl.ageBars} candle${pl.ageBars === 1 ? '' : 's'} ago` : ''}: this market then ${pl.dir === (pl.pool.side === 'buy' ? 1 : -1) ? 'continued' : 'reversed'} more often than chance${st && Number.isFinite(st.z) ? ` (z ${st.z.toFixed(1)})` : ''}.`;
    const tested = planTestedNote(c.cat);
    if (pl.state === 'armed') {
      const left = DEFAULT_PLAN_OPTS.armBars - (pl.ageBars ?? 0);
      steps.push(why);
      steps.push(
        `Armed ${side}: don't enter yet. Wait for a sweep of ${oppTxt} — a candle that wicks ${pl.dir < 0 ? 'above' : 'below'} it and closes back ${pl.dir < 0 ? 'below' : 'above'}. Enter on that close, stop just beyond the sweep wick, target ${c.fmt(pl.target)}.`,
      );
      steps.push(`Cancel if a candle closes ${pl.dir < 0 ? 'above' : 'below'} ${c.fmt(opp.price)} (the pool breaks), if price reaches ${c.fmt(pl.target)} first, or after ${Math.max(0, left)} more candles.`);
      if (tested) steps.push(tested);
      if (c.htf && c.htf !== pl.dir) steps.push('Against the higher-timeframe trend — size down or skip.');
      steps.push('Paper trade it first; past behaviour can change.');
      return { kind: 'watch', stage: 'armed', headline: `Armed ${side} — ${pl.dir < 0 ? 'sell' : 'buy'} after a sweep of ${oppTxt}`, steps, dir: pl.dir, target: pl.target, opp: opp.price, left: Math.max(0, left), armedAt: pl.eventT };
    }
    const rr = Math.abs(pl.target - pl.entry!) / Math.abs(pl.entry! - pl.stop!);
    steps.push(why);
    steps.push(`${side} entered on the sweep of ${oppTxt}: entry ${c.fmt(pl.entry!)}, stop ${c.fmt(pl.stop!)} (beyond the sweep wick), target ${c.fmt(pl.target)} — reward : risk ${rr.toFixed(1)}.`);
    if (tested) steps.push(tested);
    if (expNote) steps.push(expNote);
    steps.push('Paper trade it first; past behaviour can change.');
    return { kind: 'plan', stage: 'open', headline: `${side} on the sweep of ${oppTxt}`, steps, dir: pl.dir, entry: pl.entry, stop: pl.stop, target: pl.target, opp: opp.price, rr, armedAt: pl.eventT };
  }

  // 1. Liquidity was just taken: what did THIS market do next, historically?
  if (fresh && c.behaviour) {
    const dirThrough = fresh.pool.side === 'buy' ? 1 : -1;
    const stats = c.behaviour[fresh.how];
    const v = verdict(stats);
    const r = rate(stats);
    const what = `${fresh.how === 'sweep' ? 'Sweep (stop run)' : 'Break'} of ${name(fresh.pool)} ${c.fmt(fresh.pool.price)}`;
    const record = Number.isFinite(r.obs)
      ? `on this market it went on to the next ${fresh.pool.side === 'buy' ? 'higher' : 'lower'} pool ${(r.obs * 100).toFixed(0)} % of the time vs ${(r.chance * 100).toFixed(0)} % by distance alone (${stats.n} cases)`
      : 'no history yet on this market';
    if (v === 'continues' || v === 'reverses') {
      // A tendency but no live plan (no opposing pool to wait for, or the plan was cancelled): no clean entry. The old
      // pullback entry with a 0.5-ATR stop lost −0.93 R per trade after costs out of sample (liquidityPlanStudy).
      const dir = (v === 'continues' ? dirThrough : -dirThrough) as 1 | -1;
      steps.push(`${what}: ${record} (z ${r.z.toFixed(1)}).`);
      steps.push(`No clean ${dir > 0 ? 'long' : 'short'} entry now: the plan waits for a sweep of the nearest ${dir > 0 ? 'sell-side pool below' : 'buy-side pool above'} and there is none to wait for (or it was cancelled). Don't chase.`);
      const sn = stopNote(dir > 0 ? below : above);
      if (sn) steps.push(sn);
      return { kind: 'wait', headline: `${v === 'continues' ? 'Continuation' : 'Reversal'} tendency, no clean entry`, steps, dir };
    }
    steps.push(`${what}: ${record}${v === 'too few' ? ' — too few cases to judge.' : ' — no different from chance, so the event alone is not a reason to trade.'}`);
    steps.push(`Wait for your own setup; the next pools are ${above ? `${name(above)} ${c.fmt(above.price)}` : '—'} above and ${below ? `${name(below)} ${c.fmt(below.price)}` : '—'} below.`);
    if (expNote) steps.push(expNote);
    return { kind: 'wait', headline: `${fresh.how === 'sweep' ? 'Stop run' : 'Break'} with no proven follow-through here`, steps };
  }

  // 2. Price at a pool now: decide on the close.
  const at = [above, below]
    .filter((p): p is Pool => !!p && Math.abs(p.price - c.price) <= 0.35 * atr)
    .sort((a, b) => Math.abs(a.price - c.price) - Math.abs(b.price - c.price))[0];
  if (at && c.behaviour) {
    const sw = rate(c.behaviour.sweep);
    const br = rate(c.behaviour.break);
    steps.push(`Price is at ${name(at)} ${c.fmt(at.price)} (${(Math.abs(at.price - c.price) / atr).toFixed(2)} ATR).`);
    steps.push(`If a candle wicks through and closes back (sweep): this market then went on beyond ${Number.isFinite(sw.obs) ? `${(sw.obs * 100).toFixed(0)} % vs ${(sw.chance * 100).toFixed(0)} % chance` : '—'} (${verdict(c.behaviour.sweep)}).`);
    steps.push(`If a candle closes beyond (break): it went on ${Number.isFinite(br.obs) ? `${(br.obs * 100).toFixed(0)} % vs ${(br.chance * 100).toFixed(0)} % chance` : '—'} (${verdict(c.behaviour.break)}).`);
    steps.push('Decide on the candle close, not intrabar.');
    const sn = stopNote(at);
    if (sn) steps.push(sn);
    return { kind: 'watch', headline: 'At liquidity — wait for the close: sweep or break?', steps };
  }

  // 3. Between pools: where price is likely to go, levels to respect.
  if (above && below && c.pUp !== undefined) {
    const up = c.pUp >= 0.5;
    const p = up ? c.pUp : 1 - c.pUp;
    const tgt = up ? above : below;
    steps.push(`Between pools: ${name(above)} ${c.fmt(above.price)} (${((above.price - c.price) / atr).toFixed(1)} ATR above) and ${name(below)} ${c.fmt(below.price)} (${((c.price - below.price) / atr).toFixed(1)} ATR below).`);
    steps.push(
      `Likely next draw: ${up ? 'up to' : 'down to'} ${name(tgt)} first, ${(p * 100).toFixed(0)} %${c.behaviour && verdict(c.behaviour.toward) === 'chance' ? ' (on this market the nearer pool is reached first at about the distance-only rate — distance, not a directional edge)' : ''}.`,
    );
    steps.push(`Use ${name(tgt)} as a target for trades you already have in that direction; don't open one only because of it.`);
    const sn = stopNote(up ? below : above);
    if (sn) steps.push(sn);
    if (c.htf) steps.push(`Higher timeframe ${c.htf > 0 ? 'up' : 'down'}: favour setups ${c.htf > 0 ? 'long' : 'short'}${c.htf > 0 === up ? ' — the draw agrees' : ' — the draw disagrees, be patient'}.`);
    if (expNote) steps.push(expNote);
    return { kind: 'wait', headline: `Wait — next draw ${up ? '↑' : '↓'} ${name(tgt)} (${(p * 100).toFixed(0)} %)`, steps, target: tgt.price };
  }
  steps.push('Not enough untaken pools on both sides yet (needs more history or a fresh swing).');
  return { kind: 'wait', headline: 'Building the liquidity picture', steps };
}

export interface MarketAnalysis {
  engine: LiquidityEngine;
  behaviour: Behaviour;
  action: NextAction;
  price: number;
  pUp?: number;
  /** Higher-timeframe trend (+1 / −1 / 0) from 12× the bar timeframe. */
  htf: number;
}

/**
 * Everything the Liquidity Map panel shows for one market, from its closed candles: current pools, this market's
 * behaviour, and the next action (used by the panel and by the all-assets scanner, so both say the same thing).
 */
export function analyzeMarket(bars: readonly ExpBar[], tfMs: number, model?: DrawModel, fmt: (p: number) => string = (p) => String(p), cat?: string): MarketAnalysis | undefined {
  if (bars.length < 150) return undefined;
  const engine = new LiquidityEngine();
  for (const b of bars.slice(-3000)) engine.push(b);
  if (!(engine.atr > 0)) return undefined;
  const behaviour = measureBehaviour(bars);
  const h = analyzeTf('HTF', resampleBars(bars, tfMs * 12).slice(-200));
  const htf = h ? (h.trend === 'up' ? 1 : h.trend === 'down' ? -1 : 0) : 0;
  const price = bars[bars.length - 1].c;
  const f = engine.drawFeatures();
  const pUp = f ? drawProbability(f, model) : undefined;
  const plan = livePlan(bars, behaviour);
  const action = suggestNextAction({ engine, price, behaviour, pUp, features: f, pBig: latestExpansion(bars), htf, fmt, plan, cat });
  return { engine, behaviour, action, price, pUp, htf };
}

/** Expansion forecast for the latest bar (NaN while learning). */
export function latestExpansion(bars: readonly ExpBar[]): number {
  if (bars.length < 150) return NaN;
  const r = candleExpansion(bars);
  return r.pBig[r.pBig.length - 1];
}
