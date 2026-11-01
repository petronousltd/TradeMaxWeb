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
 * suggestNextAction() turns the current pools, the latest sweep / break and this behaviour into a plain plan.
 */
import { candleExpansion, ExpBar } from './expansion';
import { DrawFeatures, DrawModel, drawProbability, firstTouch, LiquidityEngine, Pool, Sweep } from './liquidityMap';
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
    const before = e.sweeps.length;
    e.push(bars[i]);
    if (i < warmup || !(e.atr > 0)) continue;
    for (const s of e.sweeps.slice(before)) {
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
      const dir = (v === 'continues' ? dirThrough : -dirThrough) as 1 | -1;
      const tgt = dir > 0 ? above : below;
      const stop = dir > 0 ? Math.min(fresh.pool.price, c.price) - 0.5 * atr : Math.max(fresh.pool.price, c.price) + 0.5 * atr;
      steps.push(
        `${what}: ${record} — ${Math.abs(r.z) >= 3 ? `a strong tendency here (z ${r.z.toFixed(1)})` : `a moderate tendency (z ${r.z.toFixed(1)}): with several checks per market, one this size can still be luck`}.`,
      );
      steps.push(`Idea: ${dir > 0 ? 'long' : 'short'} on a pullback toward ${c.fmt(fresh.pool.price)} with order-flow confirmation (absorption / delta flip), stop ${c.fmt(stop)}, target ${tgt ? `${name(tgt)} ${c.fmt(tgt.price)}` : 'the next pool'}.`);
      if (c.htf && c.htf !== dir) steps.push('Against the higher-timeframe trend — size down or skip.');
      if (expNote) steps.push(expNote);
      steps.push('Paper trade it first; past behaviour can change.');
      return { kind: 'plan', headline: `${v === 'continues' ? 'Continuation' : 'Reversal'} tendency after this ${fresh.how}`, steps, dir, entry: fresh.pool.price, stop, target: tgt?.price };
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
export function analyzeMarket(bars: readonly ExpBar[], tfMs: number, model?: DrawModel, fmt: (p: number) => string = (p) => String(p)): MarketAnalysis | undefined {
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
  const action = suggestNextAction({ engine, price, behaviour, pUp, features: f, pBig: latestExpansion(bars), htf, fmt });
  return { engine, behaviour, action, price, pUp, htf };
}

/** Expansion forecast for the latest bar (NaN while learning). */
export function latestExpansion(bars: readonly ExpBar[]): number {
  if (bars.length < 150) return NaN;
  const r = candleExpansion(bars);
  return r.pBig[r.pBig.length - 1];
}
