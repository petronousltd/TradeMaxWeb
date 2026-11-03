/**
 * Pattern Callouts — automatic detection of the order-flow patterns the Orderflow VP Suite references annotate by
 * hand (pure; drawn by src/ui/vpSuiteMount.ts, measured by scripts/vpCalloutStudy.ts). Runs on CLOSED bars only and
 * looks only backwards: a callout found at bar `at` never moves or disappears later (no repainting). Every callout
 * keeps its evidence (bubbles, deltas, level, bars).
 *
 * Levels (`computeLevels`, UTC days): prior day's value area high / low / POC and the developing POC of today.
 * Distances scale with the market: tol = max(levelTicks × tick, levelAtr × ATR(14)), buffer = max(2 ticks, bufAtr × ATR).
 * Bearish side (bullish = mirror):
 *  - ABSORPTION: a bar trades into an upper level (VAH / POC / prior POC) with big buy bubbles at the level or a big
 *    positive delta (≥ the 80th percentile of the last 100 bars), yet closes at or below level + buffer, and no close
 *    above level + buffer follows for `confirmBars` bars.
 *  - TRAPPED BUYERS: a big buy bubble at the VAH and no new high above it for `confirmBars` bars; or a big buy bubble
 *    above the POC and a close below its VWAP − buffer within `confirmBars` bars.
 *  - EXHAUSTION: a swing high (pivot `pivotL` / `pivotR`) where the deltas of the last `fadeBars` bars fade — each
 *    later delta below the first, falling steadily or flipped negative — while every bar holds within ½ ATR of it.
 *  - SELLERS TAKE CONTROL: within `followBars` bars after an Absorption or Trapped Buyers, a bar with a big sell
 *    bubble closes below that bar's low.
 *  - ENTRY (short): Sellers Take Control after an Absorption / Trapped Buyers AND an Exhaustion within `lookback`
 *    bars. Entry = the confirmation close; stop = the highest high since the setup (or the exhaustion high) + buffer;
 *    target = the nearest level below that is ≥ 1 R away (POC / prior POC / VAL), else 2 R. Skipped when the stop is
 *    more than `maxRiskAtr` ATR away.
 */
import type { FootprintBar } from '../core/types';
import { DevPoc, profileOf, sessionKey, valueArea } from './vpSuite';
import type { AggOrder } from './vpSuite';

export interface CBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  delta: number;
}

/** Big aggressive order (bubble) on bar index `bar`. */
export interface CBubble {
  id: number;
  bar: number;
  side: 'buy' | 'sell';
  size: number;
  vwap: number;
  high: number;
  low: number;
}

/** Levels known at the close of a bar (NaN = not known yet). */
export interface CLevels {
  /** Prior UTC day's value area and POC. */
  pvah: number;
  pval: number;
  ppoc: number;
  /** Developing POC of the current day, including this bar. */
  poc: number;
}

export type LevelName = 'VAH' | 'VAL' | 'POC' | 'pPOC';

export interface CalloutParams {
  tick: number;
  levelTicks: number;
  levelAtr: number;
  bufAtr: number;
  confirmBars: number;
  followBars: number;
  fadeBars: number;
  pivotL: number;
  pivotR: number;
  lookback: number;
  maxRiskAtr: number;
  /** ENTRY needs an Exhaustion too (the full confluence); false = take control after its setup is enough. */
  requireExhaustion?: boolean;
}

export const DEFAULT_CALLOUTS: Omit<CalloutParams, 'tick'> = {
  levelTicks: 4,
  levelAtr: 0.15,
  bufAtr: 0.05,
  confirmBars: 3,
  followBars: 6,
  fadeBars: 5,
  pivotL: 3,
  pivotR: 2,
  lookback: 12,
  maxRiskAtr: 3,
};

export type CalloutKind = 'absorption' | 'trapped' | 'exhaustion' | 'control' | 'entry';

export interface Callout {
  kind: CalloutKind;
  /** +1 bullish (buyers absorbed sellers / trapped sellers / exhaustion at a low / buyers take control / long). */
  dir: 1 | -1;
  /** Bar the pattern is about. */
  bar: number;
  /** Bar whose close confirmed it (≥ bar): the callout exists from this bar on. */
  at: number;
  price: number;
  title: string;
  body: string;
  level?: { name: LevelName; price: number };
  evidence: {
    bubbles?: CBubble[];
    deltas?: Array<{ bar: number; delta: number }>;
    bars?: number[];
    /** For control / entry: the callouts it builds on. */
    refs?: Callout[];
  };
  entry?: { price: number; stop: number; target: number; targetName: string; rr: number; risk: number };
}

/** Wilder ATR(14) per bar. */
export function atrOf(bars: readonly CBar[], n = 14): number[] {
  const out: number[] = [];
  let a = NaN;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const p = bars[i - 1];
    const tr = p ? Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c)) : b.h - b.l;
    a = Number.isFinite(a) ? a + (tr - a) / n : tr;
    out.push(a);
  }
  return out;
}

/** Prior-day value area / POC and today's developing POC for every bar (causal). */
export function computeLevels(bars: readonly FootprintBar[], rowSize: number): CLevels[] {
  const out: CLevels[] = [];
  const dev = new DevPoc(rowSize);
  let day = NaN;
  let dayStart = 0;
  let prior = { pvah: NaN, pval: NaN, ppoc: NaN };
  for (let i = 0; i < bars.length; i++) {
    const k = sessionKey(bars[i].start, 'daily');
    if (k !== day) {
      if (Number.isFinite(day)) {
        const p = profileOf(bars, dayStart, i - 1, rowSize, 400);
        const va = p ? valueArea(p) : undefined;
        // A day with a gap in the bars is still a day; one without volume leaves the old levels.
        if (va) prior = { pvah: va.vah, pval: va.val, ppoc: va.poc };
      }
      day = k;
      dayStart = i;
      dev.reset();
    }
    dev.add(bars[i]);
    out.push({ ...prior, poc: dev.poc });
  }
  return out;
}

/**
 * Bubbles: orders at or above the size threshold in force when their bar opened. `thresholdAt(barIndex)` gives that
 * threshold (from orders that closed before the bar — see OrderSizes).
 */
export function bubblesByBar(bars: readonly CBar[], orders: readonly AggOrder[], thresholdAt: (i: number) => number): CBubble[][] {
  const idx = new Map(bars.map((b, i) => [b.t, i]));
  const out: CBubble[][] = bars.map(() => []);
  for (const o of orders) {
    const i = idx.get(o.bar);
    if (i === undefined) continue;
    const th = thresholdAt(i);
    if (Number.isFinite(th) && o.size >= th) out[i].push({ id: o.id, bar: i, side: o.side, size: o.size, vwap: o.vwap, high: o.high, low: o.low });
  }
  return out;
}

interface Setup {
  kind: 'absorption' | 'trapped';
  dir: 1 | -1;
  bar: number;
  /** Price the opposite side must not close beyond (absorption) — level + buffer. */
  guard: number;
  /** Bar whose low (bearish) / high (bullish) the control bar must close beyond. */
  ref: number;
  /** Trapped at the VAH / VAL (dies on a new extreme beyond `guard`) rather than beyond the POC. */
  edge?: boolean;
  callout?: Callout;
  pending?: Callout;
  used: boolean;
  dead: boolean;
  deadline: number;
}

const fmtNum = (x: number) => {
  const a = Math.abs(x);
  return a >= 1e6 ? `${(x / 1e6).toFixed(1)}M` : a >= 1e3 ? `${(x / 1e3).toFixed(a >= 1e4 ? 0 : 1)}K` : `${+x.toPrecision(3)}`;
};

/** All callouts on the bars, in order of confirmation (`at`). */
export function detectCallouts(bars: readonly CBar[], bubbles: readonly (readonly CBubble[])[], levels: readonly CLevels[], p: CalloutParams, fmt: (x: number) => string = (x) => String(+x.toPrecision(8))): Callout[] {
  const n = bars.length;
  const atr = atrOf(bars);
  const out: Callout[] = [];
  const setups: Setup[] = [];
  const recentAbs: Array<{ dir: 1 | -1; bar: number; level: number }> = [];
  const tolOf = (i: number) => Math.max(p.levelTicks * p.tick, p.levelAtr * atr[i]);
  const bufOf = (i: number) => Math.max(2 * p.tick, p.bufAtr * atr[i]);
  const absD: number[] = [];
  const bigDeltaAt: number[] = [];
  for (let i = 0; i < n; i++) {
    const w = absD.slice(-100).sort((a, b) => a - b);
    bigDeltaAt.push(w.length >= 20 ? w[Math.min(w.length - 1, Math.ceil(0.8 * w.length) - 1)] : Infinity);
    absD.push(Math.abs(bars[i].delta));
  }
  const levelsOf = (i: number, dir: 1 | -1): Array<{ name: LevelName; price: number }> => {
    const L = levels[i];
    const raw: Array<{ name: LevelName; price: number }> =
      dir < 0
        ? [
            { name: 'VAH', price: L.pvah },
            { name: 'POC', price: L.poc },
            { name: 'pPOC', price: L.ppoc },
          ]
        : [
            { name: 'VAL', price: L.pval },
            { name: 'POC', price: L.poc },
            { name: 'pPOC', price: L.ppoc },
          ];
    return raw.filter((x) => Number.isFinite(x.price));
  };

  for (let j = 0; j < n; j++) {
    const b = bars[j];
    if (!(atr[j] > 0) || j < 20) continue;
    const tol = tolOf(j);
    const buf = bufOf(j);
    const found: Callout[] = [];

    // ── Setups confirmed or killed by this close ──
    for (const s of setups) {
      if (s.dead || s.callout) continue;
      if (s.kind === 'absorption' && (s.dir < 0 ? b.c > s.guard : b.c < s.guard)) {
        s.dead = true;
        continue;
      }
      if (s.kind === 'trapped' && !s.edge) continue;
      // VAH / VAL trap: dies on a new extreme beyond the bubble.
      if (s.edge && j > s.bar && (s.dir < 0 ? b.h > s.guard : b.l < s.guard)) {
        s.dead = true;
        continue;
      }
      if (j >= s.deadline && s.pending) {
        s.callout = { ...s.pending, at: j };
        found.push(s.callout);
      }
    }

    // ── Trapped (POC form): big order above / below the POC, then a close back through its VWAP ──
    for (const s of setups) {
      if (s.kind !== 'trapped' || s.edge || s.dead || s.callout) continue;
      if (j > s.bar && j <= s.deadline && s.pending) {
        const bub = s.pending.evidence.bubbles![0];
        if (s.dir < 0 ? b.c < bub.vwap - buf : b.c > bub.vwap + buf) {
          s.callout = { ...s.pending, at: j, evidence: { ...s.pending.evidence, bars: [s.bar, j] } };
          found.push(s.callout);
        } else if (j === s.deadline) s.dead = true;
      }
    }

    // ── Take control: big opposite order closing beyond the setup bar ──
    const controls: Callout[] = [];
    for (const s of setups) {
      if (s.used || s.dead || j <= s.bar || j - s.bar > p.followBars) continue;
      // One take-control per side per bar: a second setup it completes joins the first one's evidence.
      const same = controls.find((x) => x.dir === s.dir);
      if (s.kind === 'trapped' && !s.callout) continue;
      const want = s.dir < 0 ? 'sell' : 'buy';
      const big = bubbles[j].filter((x) => x.side === want).sort((x, y) => y.size - x.size)[0];
      const refBar = bars[s.ref];
      if (!big || !(s.dir < 0 ? b.c < refBar.l : b.c > refBar.h)) continue;
      s.used = true;
      if (!s.callout && s.pending) {
        s.callout = { ...s.pending, at: j };
        found.push(s.callout);
      }
      if (same) {
        same.evidence.refs!.push(s.callout!);
        continue;
      }
      const c: Callout = {
        kind: 'control',
        dir: s.dir,
        bar: j,
        at: j,
        price: big.vwap,
        title: s.dir < 0 ? 'SELLERS TAKE CONTROL' : 'BUYERS TAKE CONTROL',
        body:
          s.dir < 0
            ? `Big sell order (${fmtNum(big.size)}) hit right after the ${s.kind === 'absorption' ? 'absorption' : 'trapped buyers'}. Price closes below ${fmt(refBar.l)}.`
            : `Big buy order (${fmtNum(big.size)}) stepped in after the ${s.kind === 'absorption' ? 'absorption' : 'trapped sellers'}. Price closes above ${fmt(refBar.h)}.`,
        level: s.callout?.level,
        evidence: { bubbles: [big], bars: [s.ref, j], refs: s.callout ? [s.callout] : [] },
      };
      controls.push(c);
      found.push(c);
    }

    // ── New absorption / trapped candidates on this bar ──
    for (const dir of [-1, 1] as const) {
      const lv = levelsOf(j, dir);
      // Absorption: one per side per bar, at the first level the bar trades into.
      for (const L of lv) {
        if (!(b.h >= L.price - tol && b.l <= L.price + tol)) continue;
        if (recentAbs.some((r) => r.dir === dir && j - r.bar <= p.confirmBars && Math.abs(r.level - L.price) <= tol)) break;
        const aggr = dir < 0 ? 'buy' : 'sell';
        const atLevel = bubbles[j].filter((x) => x.side === aggr && Math.abs(x.vwap - L.price) <= tol);
        const bigDelta = dir < 0 ? b.delta > 0 && b.delta >= bigDeltaAt[j] : b.delta < 0 && -b.delta >= bigDeltaAt[j];
        const held = dir < 0 ? b.c <= L.price + buf : b.c >= L.price - buf;
        if (!(atLevel.length || bigDelta) || !held) continue;
        recentAbs.push({ dir, bar: j, level: L.price });
        // Buyers absorbed at an upper level is bearish (dir −1); sellers absorbed at a lower level bullish.
        const pending: Callout = {
          kind: 'absorption',
          dir,
          bar: j,
          at: j,
          price: L.price,
          title: 'ABSORPTION',
          body:
            dir < 0
              ? `Aggressive buyers hit the ${L.name} (${fmt(L.price)})${bigDelta ? `, delta +${fmtNum(b.delta)}` : ''}, but passive sellers soaked it all up. Price can't close above.`
              : `Aggressive sellers hit the ${L.name} (${fmt(L.price)})${bigDelta ? `, delta ${fmtNum(b.delta)}` : ''}, but passive buyers soaked it all up. Price can't close below.`,
          level: L,
          evidence: { bubbles: atLevel, deltas: [{ bar: j, delta: b.delta }], bars: [j] },
        };
        setups.push({ kind: 'absorption', dir, bar: j, guard: dir < 0 ? L.price + buf : L.price - buf, ref: j, pending, used: false, dead: false, deadline: j + p.confirmBars });
        break;
      }
      // Trapped: the biggest qualifying order of the trapped side on this bar.
      const L = levels[j];
      const trappedSide = dir < 0 ? 'buy' : 'sell';
      const edge = dir < 0 ? L.pvah : L.pval;
      const cands = bubbles[j].filter((x) => x.side === trappedSide).sort((x, y) => y.size - x.size);
      for (const bub of cands) {
        const atEdge = Number.isFinite(edge) && Math.abs(bub.vwap - edge) <= tol;
        const beyondPoc = Number.isFinite(L.poc) && (dir < 0 ? bub.vwap > L.poc + tol : bub.vwap < L.poc - tol);
        if (!atEdge && !beyondPoc) continue;
        const pending: Callout = {
          kind: 'trapped',
          dir,
          bar: j,
          at: j,
          price: bub.vwap,
          title: dir < 0 ? 'TRAPPED BUYERS' : 'TRAPPED SELLERS',
          body: atEdge
            ? dir < 0
              ? `Big buy order (${fmtNum(bub.size)}) right at the VAH (${fmt(edge)}). Price never goes higher.`
              : `Big sell order (${fmtNum(bub.size)}) right at the VAL (${fmt(edge)}). Price never goes lower.`
            : dir < 0
              ? `Big buy order (${fmtNum(bub.size)}) above the POC, then price drops back through it. They're stuck and have to get out.`
              : `Big sell order (${fmtNum(bub.size)}) below the POC, then price reverses up through it. They're stuck and have to get out.`,
          level: atEdge ? { name: dir < 0 ? 'VAH' : 'VAL', price: edge } : { name: 'POC', price: L.poc },
          evidence: { bubbles: [bub], bars: [j] },
        };
        setups.push({
          kind: 'trapped',
          dir,
          bar: j,
          guard: atEdge ? (dir < 0 ? bub.high + buf : bub.low - buf) : NaN,
          edge: atEdge,
          ref: j,
          pending,
          used: false,
          dead: false,
          deadline: j + p.confirmBars,
        });
        break;
      }
    }

    // ── Exhaustion at a confirmed swing pivot ──
    const pv = j - p.pivotR;
    if (pv - p.pivotL >= 0) {
      for (const dir of [-1, 1] as const) {
        const ext = (k: number) => (dir < 0 ? bars[k].h : -bars[k].l);
        let pivot = true;
        for (let k = pv - p.pivotL; k < pv && pivot; k++) if (ext(k) > ext(pv)) pivot = false;
        for (let k = pv + 1; k <= j && pivot; k++) if (ext(k) >= ext(pv)) pivot = false;
        if (!pivot) continue;
        // The fade is measured from the strongest push into the extreme (largest delta toward it, at or before the
        // pivot, within the last `fadeBars` bars) to this close: at least 3 bars.
        let from = -1;
        for (let k = Math.max(0, j - p.fadeBars + 1); k <= pv; k++) if (from < 0 || bars[k].delta * -dir > bars[from].delta * -dir) from = k;
        if (from < 0 || j - from < 2) continue;
        const win = bars.slice(from, j + 1);
        const d = win.map((x) => x.delta * -dir);
        const first = d[0];
        const rest = d.slice(1);
        const steady = d.every((x, k) => k === 0 || x <= d[k - 1]);
        const fades = first > 0 && rest.length > 0 && rest.every((x) => x < first) && (steady || rest.every((x) => x <= 0));
        const holds = win.every((x) => (dir < 0 ? x.h >= bars[pv].h - 0.5 * atr[j] : x.l <= bars[pv].l + 0.5 * atr[j]));
        if (!fades || !holds) continue;
        const deltas = win.map((x, k) => ({ bar: from + k, delta: x.delta }));
        const list = deltas.map((x) => (x.delta > 0 ? '+' : '') + fmtNum(x.delta)).join(', ');
        found.push({
          kind: 'exhaustion',
          dir,
          bar: pv,
          at: j,
          price: dir < 0 ? bars[pv].h : bars[pv].l,
          title: 'EXHAUSTION',
          body: dir < 0 ? `Delta fades at the high: ${list}. Buyers are running out of gas.` : `Delta fades at the low: ${list}. Sellers are running out of gas.`,
          evidence: { deltas, bars: [pv] },
        });
      }
    }

    // ── Entry: take control + its setup + an exhaustion within the lookback ──
    for (const c of controls) {
      const setup = c.evidence.refs?.[0];
      if (!setup) continue;
      const exh = [...out, ...found].filter((x) => x.kind === 'exhaustion' && x.dir === c.dir && x.at <= j && j - x.at <= p.lookback).pop();
      if (!exh && p.requireExhaustion !== false) continue;
      const from = Math.min(setup.bar, exh?.bar ?? setup.bar);
      let ext = c.dir < 0 ? -Infinity : Infinity;
      for (let k = from; k <= j; k++) ext = c.dir < 0 ? Math.max(ext, bars[k].h) : Math.min(ext, bars[k].l);
      const entry = b.c;
      const stop = c.dir < 0 ? ext + buf : ext - buf;
      const risk = Math.abs(stop - entry);
      if (!(risk > 0) || risk > p.maxRiskAtr * atr[j]) continue;
      const L = levels[j];
      const tgts = (c.dir < 0
        ? [
            { name: 'POC', price: L.poc },
            { name: 'pPOC', price: L.ppoc },
            { name: 'VAL', price: L.pval },
          ]
        : [
            { name: 'POC', price: L.poc },
            { name: 'pPOC', price: L.ppoc },
            { name: 'VAH', price: L.pvah },
          ]
      )
        .filter((x) => Number.isFinite(x.price) && (c.dir < 0 ? entry - x.price : x.price - entry) >= risk)
        .sort((x, y) => Math.abs(x.price - entry) - Math.abs(y.price - entry));
      const tgt = tgts[0] ?? { name: '2R', price: entry + c.dir * 2 * risk };
      const rr = Math.abs(tgt.price - entry) / risk;
      found.push({
        kind: 'entry',
        dir: c.dir,
        bar: j,
        at: j,
        price: entry,
        title: c.dir < 0 ? 'ENTRY — SHORT' : 'ENTRY — LONG',
        body:
          c.dir < 0
            ? `Short once sellers take control under the ${setup.level?.name ?? 'level'}: ${setup.title.toLowerCase()}${exh ? ' + exhaustion' : ''} + sellers in control. Stop ${fmt(stop)}, target ${tgt.name} ${fmt(tgt.price)} (R:R ${rr.toFixed(1)}).`
            : `Long once buyers take control over the ${setup.level?.name ?? 'level'}: ${setup.title.toLowerCase()}${exh ? ' + exhaustion' : ''} + buyers in control. Stop ${fmt(stop)}, target ${tgt.name} ${fmt(tgt.price)} (R:R ${rr.toFixed(1)}).`,
        level: setup.level,
        evidence: { refs: exh ? [setup, exh, c] : [setup, c], bars: exh ? [setup.bar, exh.bar, j] : [setup.bar, j] },
        entry: { price: entry, stop, target: tgt.price, targetName: tgt.name, rr, risk },
      });
    }

    out.push(...found);
    // Forget setups that can no longer matter.
    for (let k = setups.length - 1; k >= 0; k--) if (j - setups[k].bar > Math.max(p.followBars, p.confirmBars) + 1) setups.splice(k, 1);
    while (recentAbs.length && j - recentAbs[0].bar > p.confirmBars) recentAbs.shift();
  }
  return out;
}

export interface TradeResult {
  /** Result in R after costs. */
  r: number;
  exit: 'target' | 'stop' | 'time';
  bars: number;
}

/**
 * Plays an entry forward from the bar after it: stop or target first (a bar touching both counts as the stop);
 * otherwise out at the close after `maxBars`. `costFrac` = round-trip cost as a fraction of price (fees + slippage).
 */
export function simulateEntry(bars: readonly CBar[], c: Callout, maxBars = 48, costFrac = 0.0008): TradeResult | undefined {
  const e = c.entry;
  if (!e) return undefined;
  const cost = (e.price * costFrac) / e.risk;
  for (let k = c.at + 1; k < bars.length && k <= c.at + maxBars; k++) {
    const b = bars[k];
    const hitStop = c.dir < 0 ? b.h >= e.stop : b.l <= e.stop;
    const hitTgt = c.dir < 0 ? b.l <= e.target : b.h >= e.target;
    if (hitStop) return { r: -1 - cost, exit: 'stop', bars: k - c.at };
    if (hitTgt) return { r: e.rr - cost, exit: 'target', bars: k - c.at };
    if (k === c.at + maxBars) return { r: ((b.c - e.price) * c.dir) / e.risk - cost, exit: 'time', bars: maxBars };
  }
  return undefined;
}

/** Did price move `k` ATR in the callout's direction before `k` ATR against it within `maxBars`? */
export function followThrough(bars: readonly CBar[], at: number, dir: 1 | -1, atr: number, k = 1, maxBars = 48): boolean | undefined {
  const up = bars[at].c + dir * k * atr;
  const dn = bars[at].c - dir * k * atr;
  for (let i = at + 1; i < bars.length && i <= at + maxBars; i++) {
    const b = bars[i];
    const win = dir > 0 ? b.h >= up : b.l <= up;
    const lose = dir > 0 ? b.l <= dn : b.h >= dn;
    if (lose) return false;
    if (win) return true;
  }
  return undefined;
}
