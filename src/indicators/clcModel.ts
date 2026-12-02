/**
 * CLC Model engine — Context · Location · Confirmation (an auction-market-theory order-flow model from a trader's
 * video). Pure, DOM-free. Chart layer: src/ui/clcModelMount.ts; scanner: src/indicators/clcScan.ts.
 *
 *  - Context: the session's developing volume profile (POC / VAH / VAL, 70 % value area) plus a TPO count per row.
 *    The market is "in balance" when most of the recent closes sit inside the value area. Finished sessions keep
 *    their POC (the next liquidity / target) and their TPO low-volume nodes (thin rows between two fat ones).
 *  - Location: no trades inside the value area ("the battleground") — only when price leaves balance through VAH
 *    or VAL.
 *  - Confirmation: the close goes through the extreme delta row at that edge (the most aggressive buying near VAH /
 *    selling near VAL, ≥ deltaMult × the average row delta), on above-average volume, with a candle and candle delta
 *    on the same side (bearish delta under a bullish candle = absorption → no trade), closing in the outer part of
 *    its range ("prints result below"), optionally with the session CVD agreeing.
 *  - Entry at the close of the confirming candle. Stop beyond the candle's high-volume row (its own footprint POC)
 *    when the chart has footprint data, otherwise beyond the candle's extreme. Target: the nearest earlier-session POC
 *    beyond the entry (exit a little before it), kept when it is between minR and maxR; closer → skipped ("not worth
 *    it"), none / further → rr × risk. Stop first when one candle touches both; flat at the session's end.
 *
 * Every bar is evaluated with the profile of the bars before it (no look-ahead). Without footprint data the candle
 * delta is estimated from the candle (volume × body / range) — then the delta checks only restate the candle colour.
 * Not automated: the level-2 heat map, big-trade bubbles, news, partials and scaling in.
 */
import type { LevelVolume } from '../core/types';
import { vpSessionIds, type VpSessionSpec } from './vwapProfile';

export interface ClcBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** Volume (0 / missing everywhere → a time-based profile: one unit per bar). */
  v?: number;
  /** ask − bid volume of the bar (missing → estimated from the candle). */
  delta?: number;
  /** Footprint rows (row = price / rowSize). */
  levels?: ReadonlyMap<number, LevelVolume>;
}

export type ClcStopMode = 'node' | 'extreme';
export type ClcTarget = 'poc' | 'rr';

export interface ClcParams {
  /** Bars of the session before the first trade (the profile must exist). */
  minSessionBars: number;
  /** Balance: at least balancePct of the last balanceLook closes inside the value area. */
  balanceLook: number;
  balancePct: number;
  vaPct: number;
  /** Profile row height = ATR × binAtr (rounded to 1 / 2 / 5 × 10^k). */
  binAtr: number;
  /** Require the extreme delta row at the edge (and the close through it). */
  needDelta: boolean;
  deltaMult: number;
  /** The edge zone reaches this share of the value area height inside it. */
  edgePct: number;
  /** Breakout volume ≥ volMult × the average of the last volLen bars (0 = off). */
  volMult: number;
  volLen: number;
  /** Close in the outer share of the candle's range (1 = off). */
  closeLoc: number;
  /** Candle delta on the trade's side (absorption filter). */
  needCandleDelta: boolean;
  /** Session CVD now vs cvdLook bars ago must agree (0 = off). */
  cvdLook: number;
  stopMode: ClcStopMode;
  stopBufAtr: number;
  minStopAtr: number;
  /** Skip stops wider than × ATR (0 = off). */
  maxRiskAtr: number;
  target: ClcTarget;
  rr: number;
  minR: number;
  maxR: number;
  /** Exit this × ATR before the POC (the bigger target box). */
  tgtBufAtr: number;
  /** Earlier sessions whose POC can be the target. */
  pocSessions: number;
  beAt1R: boolean;
  maxPerSession: number;
}

export const CLC_DEFAULTS: ClcParams = {
  minSessionBars: 12,
  balanceLook: 12,
  balancePct: 0.6,
  vaPct: 0.7,
  binAtr: 0.25,
  needDelta: true,
  deltaMult: 2,
  edgePct: 0.3,
  volMult: 1.2,
  volLen: 20,
  closeLoc: 0.5,
  needCandleDelta: true,
  cvdLook: 0,
  stopMode: 'node',
  stopBufAtr: 0.1,
  minStopAtr: 0.25,
  maxRiskAtr: 3,
  target: 'poc',
  rr: 2,
  minR: 1,
  maxR: 3,
  tgtBufAtr: 0.1,
  pocSessions: 5,
  beAt1R: false,
  maxPerSession: 2,
};

export interface ClcCheck {
  name: string;
  ok: boolean;
  txt: string;
}
export type ClcStatus = 'open' | 'win' | 'loss' | 'be' | 'flat' | 'skip';
export interface ClcSetup {
  dir: 1 | -1;
  session: string;
  /** The confirming (breakout) candle = the entry candle. */
  iBreak: number;
  iExit?: number;
  status: ClcStatus;
  why?: string;
  entry: number;
  stop0: number;
  stop: number;
  target: number;
  rr: number;
  r: number;
  targetWhy: string;
  stopWhy: string;
  /** The value area and the delta row at the break. */
  vah: number;
  val: number;
  poc: number;
  edge: number;
  deltaLevel?: number;
  deltaRow?: number;
  checks: ClcCheck[];
}
export interface ClcNode {
  price: number;
  /** Session start / end bar. */
  i0: number;
  i1: number;
}
export interface ClcSession {
  id: string;
  i0: number;
  i1: number;
  poc: number;
  vah: number;
  val: number;
  lvns: number[];
}
export interface ClcNow {
  session?: string;
  i0: number;
  bars: number;
  poc?: number;
  vah?: number;
  val?: number;
  /** The extreme delta rows at the edges (price of the side to close through) and their delta. */
  bullLevel?: number;
  bullDelta?: number;
  bearLevel?: number;
  bearDelta?: number;
  inside: number;
  look: number;
  balanced: boolean;
  /** Close-through prices that would trigger (max(VAH, bull level) / min(VAL, bear level)). */
  longTrigger?: number;
  shortTrigger?: number;
  atr: number;
}
export interface ClcResult {
  setups: ClcSetup[];
  trades: ClcSetup[];
  sessions: ClcSession[];
  now: ClcNow;
  stage: string;
  binSize: number;
  estimatedDelta: boolean;
  timeProfile: boolean;
}

interface Row {
  v: number;
  d: number;
  tpo: number;
}

/** 1 / 2 / 5 × 10^k at or below x. */
export function niceStep(x: number): number {
  if (!(x > 0) || !Number.isFinite(x)) return 1;
  const k = Math.pow(10, Math.floor(Math.log10(x)));
  const m = x / k;
  return (m >= 5 ? 5 : m >= 2 ? 2 : 1) * k;
}

/** Profile row height from the median range of the first (up to 300) bars — fixed while new bars arrive. */
export function clcBinSize(bars: readonly ClcBar[], binAtr: number): number {
  const rs = bars
    .slice(0, 300)
    .map((b) => b.h - b.l)
    .filter((x) => x > 0)
    .sort((a, b) => a - b);
  const med = rs.length ? rs[rs.length >> 1] : Math.abs(bars[0]?.c ?? 1) * 1e-3 || 1e-3;
  return niceStep(med * Math.max(0.01, binAtr));
}

/** POC / VAH / VAL of a row map (CBOT: grow from the POC towards the heavier neighbour until pct). */
export function clcValueArea(rows: ReadonlyMap<number, Row>, bs: number, pct: number): { poc: number; vah: number; val: number; pocRow: number; lo: number; hi: number } | undefined {
  if (!rows.size) return undefined;
  let lo = Infinity;
  let hi = -Infinity;
  let total = 0;
  let pocRow = 0;
  let pocV = -1;
  for (const [k, r] of rows) {
    if (k < lo) lo = k;
    if (k > hi) hi = k;
    total += r.v;
  }
  // POC: the heaviest row; ties → the one nearest the middle.
  const mid = (lo + hi) / 2;
  for (const [k, r] of rows) if (r.v > pocV + 1e-12 || (Math.abs(r.v - pocV) <= 1e-12 && Math.abs(k - mid) < Math.abs(pocRow - mid))) {
    pocV = r.v;
    pocRow = k;
  }
  const vOf = (k: number) => rows.get(k)?.v ?? 0;
  let a = pocRow;
  let b = pocRow;
  let acc = pocV;
  const need = total * Math.min(1, Math.max(0.01, pct));
  while (acc < need && (a > lo || b < hi)) {
    const up = b < hi ? vOf(b + 1) : -1;
    const dn = a > lo ? vOf(a - 1) : -1;
    if (up >= dn) acc += vOf(++b);
    else acc += vOf(--a);
  }
  const px = (x: number) => Number((x * bs).toPrecision(12));
  return { poc: px(pocRow + 0.5), vah: px(b + 1), val: px(a), pocRow, lo, hi };
}

/** TPO low-volume nodes: thin rows (≤ 35 % of the fattest) with ≥ 2× fatter rows on both sides, inside the session. */
export function tpoLvns(rows: ReadonlyMap<number, Row>, bs: number, max = 3): number[] {
  if (rows.size < 7) return [];
  const ks = [...rows.keys()].sort((a, b) => a - b);
  const lo = ks[0];
  const hi = ks[ks.length - 1];
  const n = hi - lo + 1;
  const t = new Float64Array(n);
  for (const [k, r] of rows) t[k - lo] = r.tpo;
  // 3-row smoothing.
  const s = new Float64Array(n);
  for (let i = 0; i < n; i++) s[i] = (t[Math.max(0, i - 1)] + t[i] + t[Math.min(n - 1, i + 1)]) / 3;
  const top = Math.max(...s);
  const out: Array<{ k: number; depth: number }> = [];
  const edge = Math.max(1, Math.floor(n * 0.1));
  for (let i = edge; i < n - edge; i++) {
    if (!(s[i] <= s[i - 1] && s[i] <= s[i + 1])) continue;
    if (s[i] > 0.35 * top) continue;
    let up = 0;
    let dn = 0;
    for (let j = i + 1; j < n; j++) up = Math.max(up, s[j]);
    for (let j = i - 1; j >= 0; j--) dn = Math.max(dn, s[j]);
    if (up < 2 * s[i] || dn < 2 * s[i] || up < 0.3 * top || dn < 0.3 * top) continue;
    out.push({ k: i + lo, depth: Math.min(up, dn) - s[i] });
  }
  out.sort((a, b) => b.depth - a.depth);
  const picked: number[] = [];
  for (const o of out) {
    if (picked.some((k) => Math.abs(k - o.k) < 3)) continue;
    picked.push(o.k);
    if (picked.length >= max) break;
  }
  return picked.map((k) => Number(((k + 0.5) * bs).toPrecision(12)));
}

const est = (b: ClcBar, v: number) => (b.h > b.l ? (v * (b.c - b.o)) / (b.h - b.l) : 0);

export interface ClcOpts {
  spec: VpSessionSpec;
  /** Footprint row size (bars with `levels`). */
  rowSize?: number;
  /** Fixed profile row height (default clcBinSize). */
  binSize?: number;
}

export function runClcModel(bars: readonly ClcBar[], params: Partial<ClcParams>, o: ClcOpts): ClcResult {
  const P: ClcParams = { ...CLC_DEFAULTS, ...params };
  const n = bars.length;
  const bs = o.binSize && o.binSize > 0 ? o.binSize : clcBinSize(bars, P.binAtr);
  const timeProfile = !bars.some((b) => (b.v ?? 0) > 0);
  const estimatedDelta = bars.some((b) => b.delta === undefined || !Number.isFinite(b.delta));
  const vol = (b: ClcBar) => (timeProfile ? 1 : Math.max(0, b.v ?? 0));
  const dOf = (b: ClcBar) => (b.delta !== undefined && Number.isFinite(b.delta) ? b.delta : est(b, vol(b)));
  const ids = vpSessionIds(
    bars.map((b) => b.t),
    o.spec,
  );
  const atrA = new Float64Array(n);
  {
    let s = 0;
    const q: number[] = [];
    for (let i = 0; i < n; i++) {
      const b = bars[i];
      const pc = i ? bars[i - 1].c : b.c;
      const tr = Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
      q.push(tr);
      s += tr;
      if (q.length > 14) s -= q.shift()!;
      atrA[i] = s / q.length;
    }
  }
  const setups: ClcSetup[] = [];
  const sessions: ClcSession[] = [];
  let rows = new Map<number, Row>();
  let curId: string | undefined;
  let curI0 = 0;
  let cvd = 0;
  const cvdA = new Float64Array(n);
  let inSession = 0;
  let tradesThis = 0;
  let open: ClcSetup | undefined;
  const closes: number[] = [];

  const addBar = (b: ClcBar) => {
    const v = vol(b);
    const d = dOf(b);
    const r0 = Math.floor(Math.min(b.l, b.h) / bs);
    const r1 = Math.floor(Math.max(b.l, b.h) / bs);
    for (let k = r0; k <= r1; k++) {
      const r = rows.get(k) ?? { v: 0, d: 0, tpo: 0 };
      r.tpo += 1;
      rows.set(k, r);
    }
    if (!timeProfile && b.levels && b.levels.size && o.rowSize && o.rowSize > 0) {
      for (const [row, lv] of b.levels) {
        const k = Math.floor((row * o.rowSize) / bs + 1e-9);
        const r = rows.get(k) ?? { v: 0, d: 0, tpo: 0 };
        r.v += lv.bid + lv.ask;
        r.d += lv.ask - lv.bid;
        rows.set(k, r);
      }
      return;
    }
    const cnt = r1 - r0 + 1;
    for (let k = r0; k <= r1; k++) {
      const r = rows.get(k)!;
      r.v += v / cnt;
      r.d += d / cnt;
    }
  };
  const finish = (i1: number) => {
    if (curId === undefined) return;
    const va = clcValueArea(rows, bs, P.vaPct);
    if (va) sessions.push({ id: curId, i0: curI0, i1, poc: va.poc, vah: va.vah, val: va.val, lvns: tpoLvns(rows, bs) });
    curId = undefined;
  };
  /** Extreme delta rows at the two edges of the value area. */
  const deltaRows = (va: { vah: number; val: number }) => {
    let sum = 0;
    let cnt = 0;
    for (const r of rows.values())
      if (r.v > 0) {
        sum += Math.abs(r.d);
        cnt++;
      }
    const mean = cnt ? sum / cnt : 0;
    const w = P.edgePct * (va.vah - va.val);
    let bull: { k: number; d: number } | undefined;
    let bear: { k: number; d: number } | undefined;
    for (const [k, r] of rows) {
      const lo = k * bs;
      const hi = (k + 1) * bs;
      if (hi >= va.vah - w - 1e-12 && r.d > 0 && (!bull || r.d > bull.d)) bull = { k, d: r.d };
      if (lo <= va.val + w + 1e-12 && r.d < 0 && (!bear || r.d < bear.d)) bear = { k, d: r.d };
    }
    const ok = (x?: { d: number }) => !!x && mean > 0 && Math.abs(x.d) >= P.deltaMult * mean;
    return {
      bull: ok(bull) ? { price: Number(((bull!.k + 1) * bs).toPrecision(12)), d: bull!.d } : undefined,
      bear: ok(bear) ? { price: Number((bear!.k * bs).toPrecision(12)), d: bear!.d } : undefined,
    };
  };
  const exitAt = (s: ClcSetup, i: number, px: number, status: ClcStatus) => {
    const risk = Math.abs(s.entry - s.stop0);
    s.iExit = i;
    s.status = status;
    s.r = (risk > 0 ? (s.dir * (px - s.entry)) / risk : 0) || 0;
    if (status === 'be') s.r = 0;
    if (status === 'win') s.r = s.rr;
    if (status === 'loss') s.r = -1;
    open = undefined;
  };

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const id = ids[i];
    // Session change: a trade still open goes flat at the last session close.
    if (id !== curId) {
      if (open && i > 0) exitAt(open, i - 1, bars[i - 1].c, 'flat');
      finish(i - 1);
      if (id !== undefined) {
        curId = id;
        curI0 = i;
        rows = new Map();
        cvd = 0;
        inSession = 0;
        tradesThis = 0;
        closes.length = 0;
      }
    }
    if (id === undefined) continue;
    const atr = atrA[i];

    // ── Manage the open trade on this bar ──
    if (open && open.iBreak < i) {
      const s = open;
      const hitStop = s.dir === 1 ? b.l <= s.stop : b.h >= s.stop;
      const hitTgt = s.dir === 1 ? b.h >= s.target : b.l <= s.target;
      if (hitStop) exitAt(s, i, s.stop, s.stop === s.entry ? 'be' : 'loss');
      else if (hitTgt) exitAt(s, i, s.target, 'win');
      else if (P.beAt1R && s.rr > 1 && (s.dir === 1 ? b.h >= s.entry + (s.entry - s.stop0) : b.l <= s.entry - (s.stop0 - s.entry))) s.stop = s.entry;
    }

    // ── Evaluate this closed bar with the profile of the bars before it ──
    const va = inSession >= P.minSessionBars ? clcValueArea(rows, bs, P.vaPct) : undefined;
    if (va && i > curI0 && atr > 0) {
      const look = Math.min(P.balanceLook, closes.length);
      let inside = 0;
      for (let k = closes.length - look; k < closes.length; k++) if (closes[k] >= va.val && closes[k] <= va.vah) inside++;
      const balanced = look > 0 && inside >= P.balancePct * look;
      const dl = deltaRows(va);
      const longT = P.needDelta ? (dl.bull ? Math.max(va.vah, dl.bull.price) : va.vah) : va.vah;
      const shortT = P.needDelta ? (dl.bear ? Math.min(va.val, dl.bear.price) : va.val) : va.val;
      const pc = bars[i - 1].c;
      for (const dir of [1, -1] as const) {
        const trig = dir === 1 ? longT : shortT;
        const crossed = dir === 1 ? b.c > trig && pc <= trig : b.c < trig && pc >= trig;
        if (!crossed || open || tradesThis >= P.maxPerSession) continue;
        const lvl = dir === 1 ? dl.bull : dl.bear;
        const checks: ClcCheck[] = [];
        checks.push({ name: 'context', ok: balanced, txt: `balance before the break (${inside}/${look} closes inside the value area)` });
        checks.push({ name: 'delta', ok: !P.needDelta || !!lvl, txt: lvl ? `closed through the ${dir === 1 ? 'buying' : 'selling'} delta row (${lvl.d >= 0 ? '+' : ''}${Math.round(lvl.d)})` : `no extreme ${dir === 1 ? 'buying' : 'selling'} delta at the ${dir === 1 ? 'VAH' : 'VAL'} edge` });
        if (P.volMult > 0 && !timeProfile) {
          let s = 0;
          let c = 0;
          for (let k = Math.max(0, i - P.volLen); k < i; k++) {
            s += vol(bars[k]);
            c++;
          }
          const avg = c ? s / c : 0;
          checks.push({ name: 'volume', ok: avg > 0 && vol(b) >= P.volMult * avg, txt: `volume ${avg > 0 ? (vol(b) / avg).toFixed(1) : '–'}× the ${P.volLen}-bar average (≥ ${P.volMult})` });
        }
        const candleOk = dir === 1 ? b.c > b.o : b.c < b.o;
        checks.push({ name: 'candle', ok: candleOk, txt: `${dir === 1 ? 'bullish' : 'bearish'} candle` });
        if (P.needCandleDelta) {
          const d = dOf(b);
          checks.push({ name: 'absorption', ok: dir * d > 0, txt: dir * d > 0 ? `candle delta ${d >= 0 ? '+' : ''}${Math.round(d)} with the move` : `candle delta ${d >= 0 ? '+' : ''}${Math.round(d)} against the candle = absorption` });
        }
        if (P.closeLoc < 1 && b.h > b.l) {
          const loc = dir === 1 ? (b.h - b.c) / (b.h - b.l) : (b.c - b.l) / (b.h - b.l);
          checks.push({ name: 'result', ok: loc <= P.closeLoc + 1e-9, txt: `closed in the ${dir === 1 ? 'top' : 'bottom'} ${(Math.max(0, loc) * 100).toFixed(0)} % of the candle (≤ ${(P.closeLoc * 100).toFixed(0)} %)` });
        }
        if (P.cvdLook > 0 && i - P.cvdLook >= curI0) {
          const ago = cvdA[i - P.cvdLook];
          const nowCvd = cvd + dOf(b);
          checks.push({ name: 'cvd', ok: dir * (nowCvd - ago) > 0, txt: `session CVD ${nowCvd - ago >= 0 ? 'rising' : 'falling'} over ${P.cvdLook} bars` });
        }
        // Stop: beyond the candle's own high-volume row (footprint), else beyond its extreme.
        const entry = b.c;
        let stop: number;
        let stopWhy: string;
        let node: number | undefined;
        if (P.stopMode === 'node' && b.levels && b.levels.size && o.rowSize) {
          let best = -1;
          for (const [row, lv] of b.levels)
            if (lv.bid + lv.ask > best) {
              best = lv.bid + lv.ask;
              node = row * o.rowSize;
            }
        }
        if (node !== undefined) {
          stop = node + dir * -(o.rowSize! / 2 + P.stopBufAtr * atr);
          stopWhy = `beyond the candle's high-volume row ${Number(node.toPrecision(10))}`;
        } else {
          stop = (dir === 1 ? b.l : b.h) - dir * P.stopBufAtr * atr;
          stopWhy = `beyond the candle's ${dir === 1 ? 'low' : 'high'}`;
        }
        if (dir * (entry - stop) < P.minStopAtr * atr) {
          stop = entry - dir * P.minStopAtr * atr;
          stopWhy += ` (min ${P.minStopAtr} ATR)`;
        }
        const risk = dir * (entry - stop);
        checks.push({ name: 'risk', ok: !(P.maxRiskAtr > 0) || risk <= P.maxRiskAtr * atr, txt: `stop ${(risk / atr).toFixed(2)} ATR (≤ ${P.maxRiskAtr})` });
        // Target: the next earlier-session POC beyond the entry.
        let target = entry + dir * P.rr * risk;
        let targetWhy = `1:${P.rr}`;
        let tgtOk = true;
        if (P.target === 'poc') {
          const pocs = sessions
            .slice(-Math.max(1, P.pocSessions))
            .map((s) => s.poc)
            .filter((p) => dir * (p - entry) > P.tgtBufAtr * atr);
          const next = pocs.sort((a, c) => dir * (a - c))[0];
          if (next !== undefined) {
            const t = next - dir * P.tgtBufAtr * atr;
            const R = (dir * (t - entry)) / risk;
            if (R < P.minR) {
              tgtOk = false;
              targetWhy = `next POC ${Number(next.toPrecision(10))} only ${R.toFixed(2)}R away`;
              target = t;
            } else if (R <= P.maxR) {
              target = t;
              targetWhy = `next POC ${Number(next.toPrecision(10))}`;
            } else targetWhy = `1:${P.rr} (next POC ${R.toFixed(1)}R away)`;
          } else targetWhy = `1:${P.rr} (no earlier POC beyond)`;
        }
        checks.push({ name: 'target', ok: tgtOk, txt: `target ${targetWhy}` });
        const fail = checks.find((c) => !c.ok);
        const rr = (dir * (target - entry)) / risk;
        const s: ClcSetup = {
          dir,
          session: curId!,
          iBreak: i,
          status: fail ? 'skip' : 'open',
          why: fail?.txt,
          entry,
          stop0: stop,
          stop,
          target,
          rr,
          r: 0,
          targetWhy,
          stopWhy,
          vah: va.vah,
          val: va.val,
          poc: va.poc,
          edge: dir === 1 ? va.vah : va.val,
          deltaLevel: lvl?.price,
          deltaRow: lvl?.d,
          checks,
        };
        setups.push(s);
        if (!fail) {
          open = s;
          tradesThis++;
        }
      }
    }


    addBar(b);
    cvd += dOf(b);
    cvdA[i] = cvd;
    closes.push(b.c);
    inSession++;
  }
  // The latest state includes the last bar (what the next bar is judged against).
  let now: ClcNow = { session: curId, i0: curId === undefined ? n : curI0, bars: curId === undefined ? 0 : inSession, inside: 0, look: 0, balanced: false, atr: atrA[n - 1] ?? 0 };
  if (curId !== undefined && inSession >= P.minSessionBars) {
    const va = clcValueArea(rows, bs, P.vaPct);
    if (va) {
      const dl = deltaRows(va);
      const look = Math.min(P.balanceLook, closes.length);
      let inside = 0;
      for (let k = closes.length - look; k < closes.length; k++) if (closes[k] >= va.val && closes[k] <= va.vah) inside++;
      now = {
        session: curId,
        i0: curI0,
        bars: inSession,
        poc: va.poc,
        vah: va.vah,
        val: va.val,
        bullLevel: dl.bull?.price,
        bullDelta: dl.bull?.d,
        bearLevel: dl.bear?.price,
        bearDelta: dl.bear?.d,
        inside,
        look,
        balanced: look > 0 && inside >= P.balancePct * look,
        longTrigger: P.needDelta && !dl.bull ? undefined : dl.bull ? Math.max(va.vah, dl.bull.price) : va.vah,
        shortTrigger: P.needDelta && !dl.bear ? undefined : dl.bear ? Math.min(va.val, dl.bear.price) : va.val,
        atr: atrA[n - 1] ?? 0,
      };
    }
  }

  const trades = setups.filter((s) => s.status !== 'skip');
  const lastPx = bars[n - 1]?.c ?? NaN;
  let stage: string;
  if (open) stage = `In trade · ${open.dir === 1 ? 'long' : 'short'} from ${Number(open.entry.toPrecision(10))}`;
  else if (now.session === undefined) stage = 'Outside the session';
  else if (now.vah === undefined || now.val === undefined) stage = `Building the session profile (${now.bars}/${P.minSessionBars} bars)`;
  else if (lastPx > now.vah || lastPx < now.val) stage = `Outside value (${lastPx > now.vah ? 'above VAH' : 'below VAL'}) · no confirmed break`;
  else if (!now.balanced) stage = 'Inside value · not balanced yet';
  else {
    const parts: string[] = [];
    if (now.longTrigger !== undefined) parts.push(`long on a close above ${Number(now.longTrigger.toPrecision(10))}`);
    if (now.shortTrigger !== undefined) parts.push(`short on a close below ${Number(now.shortTrigger.toPrecision(10))}`);
    stage = parts.length ? `Balance · ${parts.join(' · ')}` : 'Balance · no extreme delta at either edge';
  }
  return { setups, trades, sessions, now, stage, binSize: bs, estimatedDelta, timeProfile };
}
