/**
 * Turns a drawing object into screen primitives (segments, polygons, ellipses, curves, text) for the current
 * projection. The SAME primitives are used for rendering and hit-testing, so what you see is what you can click.
 * Pure: no DOM, no canvas — tests use a linear projector.
 */
import type { TP } from '../analysis/drawings';
import {
  BarLike,
  cycleTimes,
  fibChannel,
  fibExtension,
  fibRetracement,
  fibSpeedFan,
  fibTimeZones,
  legRatio,
  measure,
  pitchfork,
  positionStats,
  drtFibPlan,
  drtPredFibPlan,
  htfStructure,
  rangeProfile,
  regressionChannel,
  sineAt,
} from './geometry';
import { Dash, DObj } from './model';
import { maxOf } from '../core/arrayStats';
import { calcAmounts, calcCfgOf, calcLines, calcLock, calcLockLine, sizeCalc } from '../exec/sizeCalc';
import { propAccountNow, propPosition, propPositionLines, propStake } from '../exec/propPosition';
import { stakeLines } from '../exec/stakeCalc';
import { symbolLimits } from '../feeds/symbols';
import { orderTicket, ticketLines } from '../exec/orderTicket';

/** Subset of ChartTransform the drawing layer needs. */
export interface Proj {
  plotRight: number;
  priceBottom: number;
  tsToX(t: number): number;
  xToTs(x: number): number;
  pToY(p: number): number;
  yToP(y: number): number;
}

export interface PrimCtx {
  bars: BarLike[];
  barMs: number;
  /** Anchored VWAP points from an anchor time (provided by the UI). */
  vwapFrom?: (anchorT: number) => TP[];
  /** The chart's symbol (the long / short tool's size calculator picks forex lots or Deriv synthetics from it). */
  symbol?: string;
}

interface PBase {
  c?: string;
  w?: number;
  dash?: Dash;
  alpha?: number;
  /** false → drawn but never hit (labels). */
  hit?: boolean;
}
export type Prim =
  | (PBase & { k: 'seg'; x0: number; y0: number; x1: number; y1: number; head?: boolean })
  | (PBase & { k: 'poly'; pts: number[]; closed?: boolean; fill?: string; fillAlpha?: number; noStroke?: boolean })
  | (PBase & { k: 'ell'; cx: number; cy: number; rx: number; ry: number; rot: number; a0: number; a1: number; fill?: string; fillAlpha?: number })
  | (PBase & { k: 'quad'; x0: number; y0: number; cx: number; cy: number; x1: number; y1: number })
  | (PBase & { k: 'text'; x: number; y: number; text: string; size?: number; align?: 'left' | 'center' | 'right'; base?: 'top' | 'middle' | 'bottom'; bg?: string });

export function fmtP(x: number): string {
  const a = Math.abs(x);
  return x.toFixed(a >= 1000 ? 2 : a >= 1 ? 2 : a >= 0.01 ? 4 : 6);
}
export function fmtNum(x: number): string {
  const a = Math.abs(x);
  if (a >= 1e9) return `${(x / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${(x / 1e6).toFixed(2)}M`;
  if (a >= 1e4) return `${(x / 1e3).toFixed(1)}K`;
  return x.toFixed(a >= 100 ? 0 : a >= 1 ? 2 : 4);
}
export function fmtDur(ms: number): string {
  const s = Math.abs(ms) / 1000;
  const sign = ms < 0 ? '-' : '';
  if (s < 60) return `${sign}${s.toFixed(0)}s`;
  if (s < 3600) return `${sign}${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
  if (s < 86400) return `${sign}${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`;
  return `${sign}${Math.floor(s / 86400)}d ${Math.round((s % 86400) / 3600)}h`;
}

/** Extends segment (x0,y0)→(x1,y1); "right" means the end with the larger x (the later time). */
function extendSeg(x0: number, y0: number, x1: number, y1: number, left: boolean, right: boolean, far: number): [number, number, number, number] {
  const dx = x1 - x0, dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len === 0 || (!left && !right)) return [x0, y0, x1, y1];
  const ux = dx / len, uy = dy / len;
  const forwardIsRight = dx > 0 || (dx === 0 && dy >= 0);
  const extFwd = forwardIsRight ? right : left;
  const extBack = forwardIsRight ? left : right;
  return [extBack ? x0 - ux * far : x0, extBack ? y0 - uy * far : y0, extFwd ? x1 + ux * far : x1, extFwd ? y1 + uy * far : y1];
}

const lbl = (x: number, y: number, text: string, c: string, extra: Partial<Extract<Prim, { k: 'text' }>> = {}): Prim => ({ k: 'text', x, y, text, c, hit: false, size: 10, ...extra });

/** Builds the primitives of `d`. `pts` overrides d.pts (creation preview). */
/** A "Prop long / short" object is a long / short position sized by the Prop calc engine. */
function asPosition(d: DObj): DObj {
  if (d.kind !== 'proplong' && d.kind !== 'propshort') return d;
  return { ...d, kind: d.kind === 'proplong' ? 'long' : 'short', pos: { ...(d.pos ?? { account: 10_000, riskPct: 1 }), prop: true } };
}

export function primitives(d0: DObj, pr: Proj, ctx: PrimCtx): Prim[] {
  const d = asPosition(d0);
  const s = d.style;
  const C = s.color;
  const out: Prim[] = [];
  const P = d.pts.map((q) => ({ x: pr.tsToX(q.t), y: pr.pToY(q.p) }));
  const pt = (i: number) => P[Math.min(i, P.length - 1)];
  const tp = (i: number) => d.pts[Math.min(i, d.pts.length - 1)];
  const far = 4 * (pr.plotRight + pr.priceBottom + 100);
  const W = pr.plotRight;
  const fill = s.fill;
  const fa = s.fillAlpha ?? 0.1;
  const seg = (a: { x: number; y: number }, b: { x: number; y: number }, extL = false, extR = false, extra: PBase = {}) => {
    const [x0, y0, x1, y1] = extendSeg(a.x, a.y, b.x, b.y, extL, extR, far);
    out.push({ k: 'seg', x0, y0, x1, y1, ...extra });
  };
  const xy = (q: TP) => ({ x: pr.tsToX(q.t), y: pr.pToY(q.p) });
  const priceTag = (p: number, x: number, color = C) => out.push(lbl(x, pr.pToY(p) - 2, fmtP(p), color, { align: 'right', base: 'bottom' }));
  const flat = (arr: Array<{ x: number; y: number }>) => arr.flatMap((q) => [q.x, q.y]);

  switch (d.kind) {
    case 'trendline':
    case 'ray':
    case 'extended': {
      seg(pt(0), pt(1), s.extendLeft, s.extendRight);
      if (s.showPrice) {
        priceTag(tp(0).p, pt(0).x - 4);
        priceTag(tp(1).p, pt(1).x - 4);
      }
      break;
    }
    case 'hline': {
      const y = pt(0).y;
      out.push({ k: 'seg', x0: -far, y0: y, x1: far, y1: y });
      if (s.showPrice) out.push(lbl(W - 4, y - 2, fmtP(tp(0).p), C, { align: 'right', base: 'bottom' }));
      if (d.text) out.push(lbl(8, y - 2, d.text, s.textColor ?? C, { base: 'bottom' }));
      break;
    }
    case 'hray': {
      const { x, y } = pt(0);
      out.push({ k: 'seg', x0: x, y0: y, x1: far, y1: y });
      if (s.showPrice) out.push(lbl(x + 4, y - 2, fmtP(tp(0).p), C, { base: 'bottom' }));
      break;
    }
    case 'vline': {
      const x = pt(0).x;
      out.push({ k: 'seg', x0: x, y0: -far, x1: x, y1: far });
      break;
    }
    case 'cross': {
      const { x, y } = pt(0);
      out.push({ k: 'seg', x0: x, y0: -far, x1: x, y1: far });
      out.push({ k: 'seg', x0: -far, y0: y, x1: far, y1: y });
      if (s.showPrice) out.push(lbl(W - 4, y - 2, fmtP(tp(0).p), C, { align: 'right', base: 'bottom' }));
      break;
    }
    case 'channel':
    case 'flattop':
    case 'disjoint': {
      const a = tp(0), b = tp(1), c = tp(2);
      let a2: TP, b2: TP;
      if (d.kind === 'channel') {
        const off = c.p - (b.t === a.t ? a.p : a.p + ((b.p - a.p) * (c.t - a.t)) / (b.t - a.t));
        a2 = { t: a.t, p: a.p + off };
        b2 = { t: b.t, p: b.p + off };
      } else if (d.kind === 'flattop') {
        a2 = { t: a.t, p: c.p };
        b2 = { t: b.t, p: c.p };
      } else {
        a2 = { t: a.t, p: c.p };
        b2 = { t: b.t, p: c.p - (b.p - a.p) };
      }
      const A = xy(a), B = xy(b), A2 = xy(a2), B2 = xy(b2);
      if (fill) out.push({ k: 'poly', pts: flat([A, B, B2, A2]), closed: true, fill, fillAlpha: fa, noStroke: true, hit: false });
      seg(A, B, s.extendLeft, s.extendRight);
      seg(A2, B2, s.extendLeft, s.extendRight);
      if (d.kind === 'channel') seg({ x: (A.x + A2.x) / 2, y: (A.y + A2.y) / 2 }, { x: (B.x + B2.x) / 2, y: (B.y + B2.y) / 2 }, s.extendLeft, s.extendRight, { dash: 'dash', alpha: 0.6, hit: false });
      break;
    }
    case 'regression': {
      const rc = regressionChannel(ctx.bars, tp(0).t, tp(1).t, ctx.barMs);
      if (!rc) {
        seg(pt(0), pt(1), false, false, { dash: 'dash' });
        break;
      }
      const A = xy(rc.a), B = xy(rc.b);
      const Au = xy({ t: rc.a.t, p: rc.a.p + rc.offset }), Bu = xy({ t: rc.b.t, p: rc.b.p + rc.offset });
      const Al = xy({ t: rc.a.t, p: rc.a.p - rc.offset }), Bl = xy({ t: rc.b.t, p: rc.b.p - rc.offset });
      if (fill) out.push({ k: 'poly', pts: flat([Au, Bu, Bl, Al]), closed: true, fill, fillAlpha: fa, noStroke: true, hit: false });
      seg(A, B, s.extendLeft, s.extendRight, { dash: 'dash' });
      seg(Au, Bu, s.extendLeft, s.extendRight);
      seg(Al, Bl, s.extendLeft, s.extendRight);
      out.push(lbl(Bu.x + 4, Bu.y, `σ ${fmtP(rc.sd)}`, C));
      break;
    }
    case 'pitchfork':
    case 'schiff':
    case 'modschiff': {
      const pf = pitchfork(tp(0), tp(1), tp(2), d.kind === 'pitchfork' ? 'andrews' : d.kind);
      const ext = s.extendRight !== false;
      seg(xy(pf.median[0]), xy(pf.median[1]), false, ext);
      seg(xy(pf.upper[0]), xy(pf.upper[1]), false, ext);
      seg(xy(pf.lower[0]), xy(pf.lower[1]), false, ext);
      seg(pt(1), pt(2), false, false, { dash: 'dash', alpha: 0.7 });
      if (d.kind !== 'pitchfork') seg(pt(0), xy(pf.origin), false, false, { dash: 'dot', alpha: 0.6, hit: false });
      break;
    }
    case 'fib':
    case 'ote': {
      const a = tp(0), b = tp(1);
      const xL = Math.min(pt(0).x, pt(1).x), xR = Math.max(pt(0).x, pt(1).x);
      const x0 = s.extendLeft ? -far : xL, x1 = s.extendRight ? far : xR;
      seg(pt(0), pt(1), false, false, { dash: 'dash', alpha: 0.6 });
      if (d.kind === 'ote') {
        // The OTE zone (62–79 %) shaded; 70.5 % is the entry.
        const [p62, p79] = fibRetracement(a, b, [0.62, 0.79]).map((l) => pr.pToY(l.price));
        out.push({ k: 'poly', pts: [x0, p62, x1, p62, x1, p79, x0, p79], closed: true, fill: fill ?? C, fillAlpha: fa, noStroke: true });
      }
      for (const lv of fibRetracement(a, b, d.levels ?? [])) {
        const y = pr.pToY(lv.price);
        out.push({ k: 'seg', x0, y0: y, x1, y1: y });
        out.push(lbl(xL + 2, y - 2, `${lv.ratio}${s.showPrice !== false ? ` (${fmtP(lv.price)})` : ''}`, C, { base: 'bottom' }));
      }
      break;
    }
    case 'offib': {
      // OF Fib Entry: the order-flow zone (Fib 0 → 1) shaded buyer green / seller red, the levels from the first
      // click to the right, labels on the left as in the video, and the 1.618 stop entry in solid blue.
      const a = tp(0), b = tp(1);
      const dir = b.p >= a.p ? 1 : -1;
      const xL = Math.min(pt(0).x, pt(1).x), xR = Math.max(pt(0).x, pt(1).x);
      const x0 = s.extendLeft ? -far : xL, x1 = s.extendRight !== false ? far : Math.max(xR, xL + 240);
      const at = (r: number) => a.p + (b.p - a.p) * r;
      const y0 = pr.pToY(at(0)), y1 = pr.pToY(at(1));
      out.push({ k: 'poly', pts: [x0, y0, x1, y0, x1, y1, x0, y1], closed: true, fill: dir === 1 ? '#66bb6a' : '#ef5350', fillAlpha: fa > 0 ? fa : 0.25, noStroke: true, hit: false });
      seg(pt(0), pt(1), false, false, { dash: 'dash', alpha: 0.6 });
      const side = dir === 1 ? 'Buy' : 'Sell';
      for (const r of d.levels ?? [0, 0.382, 0.618, 1, 1.272, 1.618]) {
        const price = at(r);
        const y = pr.pToY(price);
        const entry = Math.abs(r - 1.618) < 1e-9;
        const tag = entry ? ` · ${side} stop` : r === 0 ? ' · stop loss' : r === 1 ? ' · tap' : '';
        out.push({ k: 'seg', x0, y0: y, x1, y1: y, ...(entry ? { c: '#5b8def', w: 2 } : r === 0 || r === 1 ? { c: C } : { c: C, dash: 'dash' as const, alpha: 0.8 }) });
        out.push(lbl(xL + 2, y - 2, `${+r.toFixed(3)}${s.showPrice !== false ? ` (${fmtP(price)})` : ''}${tag}`, entry ? '#5b8def' : C, { base: 'bottom' }));
      }
      break;
    }
    case 'drtfib': {
      // Dealing range: premium half (above the 50) shaded red, discount half green; DRH / 75 / 50 / 25 / DRL in the
      // lesson's colours. Which end is the DRH is decided by price, whichever way the drawing was made.
      const a = tp(0), b = tp(1);
      const hi = Math.max(a.p, b.p), lo = Math.min(a.p, b.p);
      const xL = Math.min(pt(0).x, pt(1).x), xR = Math.max(pt(0).x, pt(1).x);
      const x0 = s.extendLeft ? -far : xL, x1 = s.extendRight ? far : xR;
      const yH = pr.pToY(hi), yM = pr.pToY((hi + lo) / 2), yL = pr.pToY(lo);
      const shade = fa > 0 ? fa : 0.07;
      out.push({ k: 'poly', pts: [x0, yH, x1, yH, x1, yM, x0, yM], closed: true, fill: '#ef5350', fillAlpha: shade, noStroke: true, hit: false });
      out.push({ k: 'poly', pts: [x0, yM, x1, yM, x1, yL, x0, yL], closed: true, fill: '#26a69a', fillAlpha: shade, noStroke: true, hit: false });
      seg(pt(0), pt(1), false, false, { dash: 'dash', alpha: 0.5 });
      for (const f of d.levels ?? [1, 0.75, 0.5, 0.25, 0]) {
        const price = lo + f * (hi - lo);
        const y = pr.pToY(price);
        const edge = f === 0 || f === 1;
        const col = edge ? C : f === 0.5 ? '#ff4d4d' : '#ff9f43';
        const name = f === 1 ? 'DRH' : f === 0 ? 'DRL' : `${Math.round(f * 100)}DRT`;
        out.push({ k: 'seg', x0, y0: y, x1, y1: y, c: col, ...(edge ? { w: 1.5 } : { dash: 'dash' as const }) });
        out.push(lbl(xL + 2, y - 2, `${name}${s.showPrice !== false ? ` (${fmtP(price)})` : ''}`, col, { base: 'bottom' }));
      }
      // Trade plan (model from the settings, direction from how the leg was drawn): shaded entry zone, ENTRY / SL / TP
      // from the leg's end to the right edge, and the 4h + 1D structure check (zone faded when they disagree).
      const plan = drtFibPlan(a, b, s.drtModel ?? 'continuation');
      const h4 = htfStructure(ctx.bars, ctx.barMs, 4 * 3_600_000);
      const d1 = htfStructure(ctx.bars, ctx.barMs, 86_400_000);
      const agree = [h4, d1].filter((v) => v !== undefined).every((v) => v === plan.dir);
      const px0 = Math.max(pt(0).x, pt(1).x);
      const px1 = Math.max(W, px0 + 80);
      const side = plan.dir === 1 ? 'BUY' : 'SELL';
      const tcol = plan.dir === 1 ? '#26a69a' : '#ef5350';
      const yz0 = pr.pToY(plan.zoneHi), yz1 = pr.pToY(plan.zoneLo);
      out.push({ k: 'poly', pts: [px0, yz0, px1, yz0, px1, yz1, px0, yz1], closed: true, fill: tcol, fillAlpha: agree ? 0.22 : 0.08, noStroke: true, hit: false });
      const pl = (p: number, col: string, text: string, w: number, dash?: Dash) => {
        const y = pr.pToY(p);
        out.push({ k: 'seg', x0: px0, y0: y, x1: px1, y1: y, c: col, w, ...(dash ? { dash } : {}), hit: false });
        out.push({ ...lbl(Math.min(px1, W) - 3, y - 2, text, col, { base: 'bottom', align: 'right', bg: 'rgba(14,10,9,0.75)' }), alpha: agree ? 1 : 0.6 });
      };
      pl(plan.stop, '#ef5350', `SL ${fmtP(plan.stop)}`, 1, 'dash');
      pl(plan.target, '#26a69a', `TP ${fmtP(plan.target)}`, 1, 'dash');
      pl(plan.entry, tcol, `ENTRY ${side} ${fmtP(plan.entry)} · R:R ${plan.rr.toFixed(1)}`, 2);
      const arrow = (v: 1 | -1 | 0 | undefined) => (v === 1 ? '↑' : v === -1 ? '↓' : '–');
      const mark = (v: 1 | -1 | 0 | undefined) => (v === undefined ? '' : v === plan.dir ? ' ✓' : ' ✗');
      const tfPart = [h4 !== undefined ? `4h ${arrow(h4)}${mark(h4)}` : '', d1 !== undefined ? `1D ${arrow(d1)}${mark(d1)}` : ''].filter(Boolean).join(' · ');
      const verdict = agree ? (tfPart ? ' — aligned' : '') : ' — against the higher timeframe: skip / wait';
      const model = (s.drtModel ?? 'continuation') === 'continuation' ? 'Continuation' : 'Reversal';
      // Two short lines, right-aligned at the plot edge so they never run off the chart.
      const bx = Math.min(px1, W) - 3;
      const by = Math.min(yz0, yz1) - 16;
      out.push(lbl(bx, by - 13, `DRT ${model} ${side}`, agree ? tcol : '#a8957d', { base: 'bottom', align: 'right', bg: 'rgba(14,10,9,0.8)' }));
      out.push(lbl(bx, by, `${tfPart || 'HTF n/a'}${verdict}`, agree ? tcol : '#a8957d', { base: 'bottom', align: 'right', bg: 'rgba(14,10,9,0.8)' }));
      break;
    }
    case 'drtpredfib': {
      // DRT Predictor (Pack 9): the four zones shaded (extreme premium / premium / discount / extreme discount), DRH /
      // 87.5 … 12.5 / DRL, the consolidation at the leg's origin with its deviations (★ = on a DRT level), and the
      // program from the leg's end to the right edge: zone, ENTRY (zone edge), SL beyond the extreme, TP 50 / 25-75 / end.
      const a = tp(0), b = tp(1);
      const plan = drtPredFibPlan(a, b, ctx.bars, ctx.barMs, s.drtTarget ?? '50');
      const lv = plan.levels;
      const xL = Math.min(pt(0).x, pt(1).x), xR = Math.max(pt(0).x, pt(1).x);
      const x0 = s.extendLeft ? -far : xL, x1 = s.extendRight ? far : xR;
      const band = (pTop: number, pBot: number, col: string, alpha: number, name: string) => {
        const y0 = pr.pToY(pTop), y1 = pr.pToY(pBot);
        out.push({ k: 'poly', pts: [x0, y0, x1, y0, x1, y1, x0, y1], closed: true, fill: col, fillAlpha: alpha, noStroke: true, hit: false });
        out.push({ ...lbl(xR - 3, (y0 + y1) / 2, name, col, { base: 'middle', align: 'right' }), alpha: 0.75 });
      };
      const sh = fa > 0 ? fa : 0.07;
      band(lv.hi, lv.l75, '#ef5350', sh * 2.2, 'Extreme premium');
      band(lv.l75, lv.l50, '#ef5350', sh, 'Premium');
      band(lv.l50, lv.l25, '#26a69a', sh, 'Discount');
      band(lv.l25, lv.lo, '#26a69a', sh * 2.2, 'Extreme discount');
      seg(pt(0), pt(1), false, false, { dash: 'dash', alpha: 0.5 });
      for (const f of d.levels ?? [1, 0.75, 0.5, 0.25, 0]) {
        const price = lv.lo + f * (lv.hi - lv.lo);
        const y = pr.pToY(price);
        const edge = f === 0 || f === 1;
        const quarter = f === 0.25 || f === 0.5 || f === 0.75;
        const col = edge ? C : f === 0.5 ? '#f23645' : quarter ? '#ff9800' : '#8a7a68';
        const name = f === 1 ? 'DRH' : f === 0 ? 'DRL' : `${+(f * 100).toFixed(1)}DRT`;
        out.push({ k: 'seg', x0, y0: y, x1, y1: y, c: col, ...(edge ? { w: 1.5 } : quarter ? { dash: 'dash' as const } : { dash: 'dot' as const, alpha: 0.7 }) });
        out.push(lbl(xL + 2, y - 2, `${name}${s.showPrice !== false ? ` (${fmtP(price)})` : ''}`, col, { base: 'bottom' }));
      }
      // Consolidation at the origin + deviations, to the right edge.
      const cn = plan.cons;
      if (cn) {
        const cx0 = pr.tsToX(cn.t0), cx1 = pr.tsToX(cn.t1);
        const cy0 = pr.pToY(cn.hi), cy1 = pr.pToY(cn.lo);
        out.push({ k: 'poly', pts: [cx0, cy0, cx1, cy0, cx1, cy1, cx0, cy1], closed: true, fill: '#2962ff', fillAlpha: 0.4, c: '#2962ff', dash: 'dash', hit: false });
        out.push(lbl(cx0 + 2, cy0 - 3, 'Consolidation', '#2962ff', { base: 'bottom' }));
        for (const dv of cn.devs) {
          const y = pr.pToY(dv.p);
          out.push({ k: 'seg', x0: cx1, y0: y, x1: Math.max(W, cx1 + 60), y1: y, c: '#2962ff', w: dv.conf ? 2 : 1, hit: false });
          out.push(lbl(cx1 + 3, y - 2, `${plan.dir === -1 ? '−' : '+'}${dv.n} dev (${fmtP(dv.p)})${dv.conf ? ` ★ ${dv.conf}` : ''}`, '#2962ff', { base: 'bottom' }));
        }
      }
      // The program.
      const px0 = xR;
      const px1 = Math.max(W, px0 + 80);
      const side = plan.dir === 1 ? 'BUY' : 'SELL';
      const tcol = plan.dir === 1 ? '#26a69a' : '#ef5350';
      const yz0 = pr.pToY(plan.zoneHi), yz1 = pr.pToY(plan.zoneLo);
      out.push({ k: 'poly', pts: [px0, yz0, px1, yz0, px1, yz1, px0, yz1], closed: true, fill: tcol, fillAlpha: 0.2, noStroke: true, hit: false });
      const pl = (p: number, col: string, text: string, w: number, dash?: Dash) => {
        const y = pr.pToY(p);
        out.push({ k: 'seg', x0: px0, y0: y, x1: px1, y1: y, c: col, w, ...(dash ? { dash } : {}), hit: false });
        out.push(lbl(Math.min(px1, W) - 3, y - 2, text, col, { base: 'bottom', align: 'right', bg: 'rgba(14,10,9,0.75)' }));
      };
      pl(plan.stop, '#ef5350', `SL ${fmtP(plan.stop)}`, 1, 'dash');
      const tName = plan.dir === -1 ? ['TP 50DRT', 'TP 25DRT', 'TP DRL'] : ['TP 50DRT', 'TP 75DRT', 'TP DRH'];
      plan.targets.forEach((p, k) => pl(p, '#26a69a', `${tName[k]} ${fmtP(p)}${p === plan.target ? ' ◀ target' : ''}`, p === plan.target ? 1.5 : 1, p === plan.target ? undefined : 'dot'));
      pl(plan.entry, tcol, `${side} zone from ${fmtP(plan.entry)} · R:R ${plan.rr.toFixed(1)}`, 2);
      const bx = Math.min(px1, W) - 3;
      const by = Math.min(yz0, yz1) - 16;
      const now = plan.now ? `Price ${fmtP(plan.now.price)}: ${plan.now.zone}${Number.isFinite(plan.now.pct) ? ` (${Math.round(plan.now.pct)} %)` : ''}` : '';
      out.push(lbl(bx, by - 13, `Predictor ${side} program — ${plan.dir === -1 ? 'sell the extreme premium' : 'buy the extreme discount'}`, tcol, { base: 'bottom', align: 'right', bg: 'rgba(14,10,9,0.8)' }));
      out.push(lbl(bx, by, `Wait for an OB mean-threshold touch + confirmation close${now ? ` · ${now}` : ''}`, '#a8957d', { base: 'bottom', align: 'right', bg: 'rgba(14,10,9,0.8)' }));
      break;
    }
    case 'fibext': {
      const a = tp(0), b = tp(1), c = tp(2);
      out.push({ k: 'poly', pts: flat([pt(0), pt(1), pt(2)]), dash: 'dash', alpha: 0.6 });
      const xL = pt(2).x, xR = Math.max(pt(2).x, pt(1).x) + Math.abs(pt(1).x - pt(0).x) + 30;
      for (const lv of fibExtension(a, b, c, d.levels ?? [])) {
        const y = pr.pToY(lv.price);
        out.push({ k: 'seg', x0: s.extendLeft ? -far : xL, y0: y, x1: s.extendRight ? far : xR, y1: y });
        out.push(lbl(xL + 2, y - 2, `${lv.ratio}${s.showPrice !== false ? ` (${fmtP(lv.price)})` : ''}`, C, { base: 'bottom' }));
      }
      break;
    }
    case 'fibchannel': {
      for (const l of fibChannel(tp(0), tp(1), tp(2), d.levels ?? [])) {
        const A = xy(l.a), B = xy(l.b);
        seg(A, B, s.extendLeft, s.extendRight, l.ratio === 0 || l.ratio === 1 ? {} : { alpha: 0.75 });
        out.push(lbl(A.x - 4, A.y, String(l.ratio), C, { align: 'right', base: 'middle' }));
      }
      break;
    }
    case 'fibtime': {
      for (const z of fibTimeZones(tp(0), tp(1))) {
        const x = pr.tsToX(z.t);
        if (x > W + 50) break;
        out.push({ k: 'seg', x0: x, y0: -far, x1: x, y1: far, alpha: z.n <= 1 ? 1 : 0.7 });
        out.push(lbl(x + 3, pr.priceBottom - 4, String(z.n), C, { base: 'bottom' }));
      }
      break;
    }
    case 'fibcircles':
    case 'fibarcs': {
      const A = pt(0), B = pt(1);
      const R = Math.hypot(B.x - A.x, B.y - A.y);
      // Arcs open away from b: the half-plane on b's side (above when b is higher on screen).
      const up = B.y <= A.y;
      for (const r of d.levels ?? []) {
        const rr = R * r;
        if (d.kind === 'fibcircles') out.push({ k: 'ell', cx: A.x, cy: A.y, rx: rr, ry: rr, rot: 0, a0: 0, a1: Math.PI * 2, alpha: r === 1 ? 1 : 0.75 });
        else out.push({ k: 'ell', cx: A.x, cy: A.y, rx: rr, ry: rr, rot: 0, a0: up ? Math.PI : 0, a1: up ? Math.PI * 2 : Math.PI, alpha: r === 1 ? 1 : 0.75 });
        out.push(lbl(A.x + rr + 2, A.y + (up ? -2 : 10), String(r), C));
      }
      seg(A, B, false, false, { dash: 'dash', alpha: 0.6 });
      break;
    }
    case 'fibfan': {
      for (const l of fibSpeedFan(tp(0), tp(1), d.levels ?? [])) {
        const B = xy(l.b);
        seg(pt(0), B, false, s.extendRight, { alpha: l.ratio === 0 || l.ratio === 1 ? 1 : 0.75 });
        out.push(lbl(pt(1).x + 3, B.y, String(l.ratio), C, { base: 'middle' }));
      }
      const A = pt(0), B = pt(1);
      out.push({ k: 'poly', pts: [A.x, A.y, B.x, A.y, B.x, B.y, A.x, B.y], closed: true, dash: 'dot', alpha: 0.4, hit: false });
      break;
    }
    case 'xabcd':
    case 'abcd':
    case 'hs':
    case 'tripattern':
    case 'elliott5':
    case 'elliott3': {
      const labels: Record<string, string[]> = {
        xabcd: ['X', 'A', 'B', 'C', 'D'],
        abcd: ['A', 'B', 'C', 'D'],
        hs: ['', 'LS', '', 'H', '', 'RS', ''],
        tripattern: ['A', 'B', 'C', 'D'],
        elliott5: ['0', '1', '2', '3', '4', '5'],
        elliott3: ['0', 'A', 'B', 'C'],
      };
      const L = labels[d.kind];
      const n = d.pts.length;
      const Q = d.pts.map((_, i) => pt(i));
      if (d.kind === 'xabcd' && fill && n >= 3) {
        out.push({ k: 'poly', pts: flat([Q[0], Q[1], Q[2]]), closed: true, fill, fillAlpha: fa, noStroke: true, hit: false });
        if (n >= 5) out.push({ k: 'poly', pts: flat([Q[2], Q[3], Q[4]]), closed: true, fill, fillAlpha: fa, noStroke: true, hit: false });
      }
      if (d.kind === 'tripattern') {
        // Two converging boundaries A–C and B–D, extended to the right.
        if (n >= 3) seg(Q[0], Q[2], false, true);
        if (n >= 4) seg(Q[1], Q[3], false, true);
        out.push({ k: 'poly', pts: flat(Q), dash: 'dash', alpha: 0.6 });
      } else out.push({ k: 'poly', pts: flat(Q), w: d.kind.startsWith('elliott') ? Math.max(1, s.width) : undefined });
      Q.forEach((q, i) => {
        if (!L[i]) return;
        const above = i === 0 ? d.pts[0].p >= d.pts[Math.min(1, n - 1)].p : d.pts[i].p >= d.pts[i - 1].p;
        out.push(lbl(q.x, q.y + (above ? -6 : 6), d.kind.startsWith('elliott') ? `(${L[i]})` : L[i], s.textColor ?? C, { align: 'center', base: above ? 'bottom' : 'top', size: 11 }));
      });
      const ratio = (i: number, j: number, k: number, x: number, y: number) => out.push(lbl(x, y, legRatio(d.pts[i], d.pts[j], d.pts[k]).toFixed(3), C, { align: 'center', size: 9 }));
      if (d.kind === 'xabcd' && n >= 5) {
        const pairs: Array<[number, number, number]> = [[0, 1, 2], [1, 2, 3], [2, 3, 4]];
        for (const [i, j, k] of pairs) {
          seg(Q[i], Q[k], false, false, { dash: 'dot', alpha: 0.6, hit: false });
          ratio(i, j, k, (Q[i].x + Q[k].x) / 2, (Q[i].y + Q[k].y) / 2);
        }
        // XD / XA
        seg(Q[0], Q[4], false, false, { dash: 'dot', alpha: 0.6, hit: false });
        const xa = Math.abs(d.pts[1].p - d.pts[0].p);
        out.push(lbl((Q[0].x + Q[4].x) / 2, (Q[0].y + Q[4].y) / 2, xa > 0 ? (Math.abs(d.pts[1].p - d.pts[4].p) / xa).toFixed(3) : '–', C, { align: 'center', size: 9 }));
      }
      if (d.kind === 'abcd' && n >= 4) {
        seg(Q[0], Q[2], false, false, { dash: 'dot', alpha: 0.6, hit: false });
        ratio(0, 1, 2, (Q[0].x + Q[2].x) / 2, (Q[0].y + Q[2].y) / 2);
        seg(Q[1], Q[3], false, false, { dash: 'dot', alpha: 0.6, hit: false });
        ratio(1, 2, 3, (Q[1].x + Q[3].x) / 2, (Q[1].y + Q[3].y) / 2);
      }
      if (d.kind === 'hs' && n >= 5) seg(Q[2], Q[4], true, true, { dash: 'dash', alpha: 0.8 });
      break;
    }
    case 'cycles': {
      const a = tp(0), b = tp(1);
      const ts = cycleTimes(a, b, pr.xToTs(-10), pr.xToTs(W + 10));
      for (const t of ts) {
        const x = pr.tsToX(t);
        out.push({ k: 'seg', x0: x, y0: -far, x1: x, y1: far, alpha: 0.8 });
      }
      seg(pt(0), pt(1), false, false, { dash: 'dash', alpha: 0.6 });
      break;
    }
    case 'sine': {
      const a = tp(0), b = tp(1);
      const pts: number[] = [];
      for (let x = -4; x <= W + 4; x += 3) pts.push(x, pr.pToY(sineAt(a, b, pr.xToTs(x))));
      out.push({ k: 'poly', pts });
      break;
    }
    case 'long':
    case 'short': {
      const entry = tp(0), tgt = tp(1), stop = tp(2);
      const xl = pt(0).x, xr = pr.tsToX(tgt.t);
      const ye = pt(0).y, yt = pr.pToY(tgt.p), ys = pr.pToY(stop.p);
      const pos = d.pos ?? { account: 10_000, riskPct: 1 };
      const st = positionStats(d.kind, entry.p, stop.p, tgt.p, pos.account, pos.riskPct, pos.qty);
      const a = s.fillAlpha ?? 0.2;
      out.push({ k: 'poly', pts: [xl, ye, xr, ye, xr, yt, xl, yt], closed: true, fill: '#26a69a', fillAlpha: a, c: '#26a69a', alpha: 0.6 });
      out.push({ k: 'poly', pts: [xl, ye, xr, ye, xr, ys, xl, ys], closed: true, fill: '#ef5350', fillAlpha: a, c: '#ef5350', alpha: 0.6 });
      out.push({ k: 'seg', x0: xl, y0: ye, x1: xr, y1: ye, c: '#b0bec5', w: 1 });
      const xm = (xl + xr) / 2;
      const tUp = yt < ye;
      out.push(lbl(xm, yt + (tUp ? -4 : 4), `Target ${fmtP(tgt.p)} (${st.pctTarget.toFixed(2)}%) ${st.pnlTarget >= 0 ? '+' : ''}${fmtNum(st.pnlTarget)}`, '#fff', { align: 'center', base: tUp ? 'bottom' : 'top', bg: '#1b5e20' }));
      out.push(lbl(xm, ys + (tUp ? 4 : -4), `Stop ${fmtP(stop.p)} (${st.pctStop.toFixed(2)}%) ${fmtNum(st.pnlStop)}`, '#fff', { align: 'center', base: tUp ? 'top' : 'bottom', bg: '#7f1d1d' }));
      out.push(
        lbl(xm, ye + (tUp ? 4 : -4), pos.prop ? `Prop ${d.kind === 'long' ? 'long' : 'short'} ${fmtP(entry.p)} · R:R ${st.valid ? st.rr.toFixed(2) : 'invalid'}` : `${d.kind === 'long' ? 'Long' : 'Short'} ${fmtP(entry.p)} · Qty ${fmtNum(st.qty)} · R:R ${st.valid ? st.rr.toFixed(2) : 'invalid'} · risk ${fmtNum(st.riskAmount)}`, '#fff', {
          align: 'center',
          base: tUp ? 'top' : 'bottom',
          bg: '#37474f',
        }),
      );
      // Prop position: sized by the Prop calc engine (drawdown ÷ N on the Prop calc account) — the plan under the stop.
      if (pos.prop) {
        const acct = propAccountNow();
        const pp = propPosition(d.kind, entry.p, stop.p, tgt.p, ctx.symbol ?? '', acct, pos.spread ?? 0);
        const PL = propPositionLines(pp, acct);
        // Stake & leverage: the $ to stake and the leverage to set for the $ risk / $ target in this box.
        const lim = symbolLimits(ctx.symbol ?? '');
        const sk = PL.status !== 'invalid' ? propStake(pos, d.kind, entry.p, stop.p, tgt.p, pp, acct, lim) : undefined;
        const yb = ys + (tUp ? 22 : -22);
        const base = tUp ? 'top' : 'bottom';
        const step = tUp ? 16 : -16;
        const sc = PL.status === 'trade' ? '#0d47a1' : PL.status === 'defensive' ? '#8d6e00' : PL.status === 'target' ? '#1b5e20' : '#7f1d1d';
        const stakeRows: Array<[string, string]> =
          sk && pos.stake !== false ? [...stakeLines(sk, d.kind, fmtP, pp.spec.unitName, pp.spec.lotted).map((t, k): [string, string] => [t, k === 0 ? (sk.valid ? '#004d40' : '#7f1d1d') : '#00332c']), ...sk.warnings.map((w): [string, string] => [`⚠ ${w}`, '#8d6e00'])] : [];
        // The size and the account; the next-trade plan (WIN / LOSS branches, wins to the target) stays in the box's
        // settings and the Prop calc, off the chart — only its warnings are kept here.
        const rows: Array<[string, string]> = [...stakeRows, [PL.size, sc], ...(PL.account ? ([[PL.account, '#263238']] as Array<[string, string]>) : []), ...PL.branches.filter((b) => b.startsWith('⚠')).map((b): [string, string] => [b, '#8d6e00'])];
        let liqAt = sk?.valid && pos.stake !== false ? sk.liq : undefined;
        // Exchange order ticket (opt-in): leverage, order value, margin, fee, liquidation, P&L after fees, account health.
        if (pos.ticket === true && PL.status !== 'invalid') {
          const side = d.kind === 'long' ? 'long' : 'short';
          const auto = (pos.tMode ?? 'auto') === 'auto' && !!sk?.valid;
          const lev = auto ? sk!.lev : pos.tLev && pos.tLev >= 1 ? pos.tLev : 10;
          const mode = auto ? 'usd' : pos.tMode === 'auto' ? 'risk' : (pos.tMode ?? 'risk');
          const last = ctx.bars.length ? ctx.bars[ctx.bars.length - 1].close : undefined;
          const tk = orderTicket({ side, entry: entry.p, stop: stop.p, target: tgt.p, price: last, accountValue: acct.balance, leverage: lev, mode, riskQty: pp.lots * pp.spec.units, amountUsd: auto ? sk!.notional : (pos.tUsd ?? 1000), pct: pos.tPct ?? 25, feePct: pos.tFee ?? 0.035, mmPct: pos.tMm ?? lim.mmPct ?? 0.5 });
          const tl = ticketLines(tk, { side, leverage: lev, mode, pct: pos.tPct ?? 25, feePct: pos.tFee ?? 0.035 }, fmtP);
          tl.forEach((txt, k) => rows.push([txt, k === 1 && tk.liqBeforeStop ? '#7f1d1d' : k === 2 ? (tk.pnlTarget >= 0 ? '#1b5e20' : '#7f1d1d') : '#0b3954']));
          for (const w of tk.warnings.filter((w2) => !/before your stop/.test(w2))) rows.push([`⚠ ${w}`, '#8d6e00']);
          liqAt = tk.liq;
        }
        // Liquidation line across the box (dashed), like an exchange's liq. price marker.
        if (liqAt !== undefined) {
          const yl = pr.pToY(liqAt);
          out.push({ k: 'seg', x0: xl, y0: yl, x1: xr, y1: yl, c: '#ff9800', w: 1, dash: 'dash', alpha: 0.9 });
          out.push(lbl(xr + 4, yl, `Liq ${fmtP(liqAt)}`, '#ff9800', { base: 'middle', size: 10 }));
        }
        rows.forEach(([txt, bg], k) => out.push(lbl(xl, yb + k * step, txt, '#ffffff', { base, bg, size: 10 })));
        break;
      }
      // Small-move size calculator: risk mode and goal mode side by side, under the stop label.
      if (pos.calc !== false && st.valid) {
        const cfg = calcCfgOf(pos, ctx.symbol ?? '', entry.p);
        const { riskAmt, goal } = calcAmounts(pos);
        const r = sizeCalc(d.kind, entry.p, stop.p, tgt.p, pos.account, riskAmt, goal, cfg);
        const L = calcLines(r, cfg, riskAmt, goal);
        const yb = ys + (tUp ? 22 : -22);
        const base = tUp ? 'top' : 'bottom';
        const step = tUp ? 16 : -16;
        out.push(lbl(xl, yb, `🧮 ${L.head}`, '#e0e0e0', { base, bg: '#263238', size: 10 }));
        // Amount lock (stop-loss $ + take-profit $): one line with the size, the exact amounts, margin and leverage %.
        const lk = pos.slAmt && pos.slAmt > 0 && pos.tpAmt && pos.tpAmt > 0 ? calcLock(d.kind, entry.p, stop.p, tgt.p, 'stop', pos.slAmt, pos.tpAmt, pos.account, cfg) : undefined;
        if (lk) out.push(lbl(xl, yb + step, calcLockLine(lk, cfg, pos.slAmt!, pos.tpAmt!), '#ffffff', { base, bg: lk.warn.length ? '#8d6e00' : '#0d47a1', size: 10 }));
        else {
          out.push(lbl(xl, yb + step, L.risk, '#ffffff', { base, bg: r.risk.warn.length ? '#8d6e00' : '#1e3a5f', size: 10 }));
          out.push(lbl(xl, yb + 2 * step, L.goal, '#ffffff', { base, bg: r.goal.warn.length ? '#8d6e00' : '#4a148c', size: 10 }));
        }
      }
      break;
    }
    case 'pricerange':
    case 'daterange':
    case 'dprange': {
      const A = pt(0), B = pt(1);
      const m = measure(tp(0), tp(1), ctx.bars, ctx.barMs);
      if (fill) out.push({ k: 'poly', pts: [A.x, A.y, B.x, A.y, B.x, B.y, A.x, B.y], closed: true, fill, fillAlpha: fa, noStroke: true });
      const xm = (A.x + B.x) / 2, ym = (A.y + B.y) / 2;
      const parts: string[] = [];
      if (d.kind !== 'daterange') {
        out.push({ k: 'seg', x0: xm, y0: A.y, x1: xm, y1: B.y, head: true });
        out.push({ k: 'seg', x0: Math.min(A.x, B.x), y0: A.y, x1: Math.max(A.x, B.x), y1: A.y, alpha: 0.6 });
        out.push({ k: 'seg', x0: Math.min(A.x, B.x), y0: B.y, x1: Math.max(A.x, B.x), y1: B.y, alpha: 0.6 });
        parts.push(`${m.dp >= 0 ? '+' : ''}${fmtP(m.dp)} (${m.pct >= 0 ? '+' : ''}${m.pct.toFixed(2)}%)`);
      }
      if (d.kind !== 'pricerange') {
        out.push({ k: 'seg', x0: A.x, y0: ym, x1: B.x, y1: ym, head: true });
        out.push({ k: 'seg', x0: A.x, y0: Math.min(A.y, B.y), x1: A.x, y1: Math.max(A.y, B.y), alpha: 0.6 });
        out.push({ k: 'seg', x0: B.x, y0: Math.min(A.y, B.y), x1: B.x, y1: Math.max(A.y, B.y), alpha: 0.6 });
        parts.push(`${m.bars} bars, ${fmtDur(m.ms)}`, `Vol ${fmtNum(m.volume)}`);
      }
      const yl = B.y < A.y ? Math.min(A.y, B.y) - 6 : Math.max(A.y, B.y) + 6;
      out.push(lbl(xm, yl, parts.join(' · '), '#fff', { align: 'center', base: B.y < A.y ? 'bottom' : 'top', bg: '#263238', size: 11 }));
      break;
    }
    case 'frvp': {
      // Fixed range volume profile: rows grow right from the range start (up to 40 % of the range width),
      // value area brighter, POC line across the range.
      const A = pt(0), B = pt(1);
      const xL = Math.min(A.x, B.x), xR = Math.max(A.x, B.x);
      const prof = rangeProfile(ctx.bars, tp(0).t, tp(1).t);
      out.push({ k: 'poly', pts: [xL, A.y, xL, B.y], alpha: 0.5 }, { k: 'poly', pts: [xR, A.y, xR, B.y], alpha: 0.5 });
      if (!prof) {
        out.push(lbl(xL, Math.min(A.y, B.y) - 6, 'No bars in range', '#fff', { base: 'bottom', bg: '#263238' }));
        break;
      }
      const maxV = maxOf(prof.vols, 1e-9);
      const wMax = Math.max(20, (xR - xL) * 0.4);
      const col = fill ?? C;
      prof.vols.forEach((v, r) => {
        const p0 = prof.lo + r * prof.step, p1 = p0 + prof.step;
        const y0 = pr.pToY(p1) + 0.5, y1 = pr.pToY(p0) - 0.5;
        const w = (v / maxV) * wMax;
        const inVa = p0 >= prof.vaLo - 1e-9 && p1 <= prof.vaHi + 1e-9;
        if (w > 0.5) out.push({ k: 'poly', pts: [xL, y0, xL + w, y0, xL + w, y1, xL, y1], closed: true, fill: col, fillAlpha: inVa ? fa : fa * 0.45, noStroke: true });
      });
      const yp = pr.pToY(prof.poc);
      out.push({ k: 'seg', x0: xL, y0: yp, x1: xR, y1: yp, c: '#ff5252', w: 1.5 });
      out.push({ k: 'seg', x0: xL, y0: pr.pToY(prof.vaHi), x1: xR, y1: pr.pToY(prof.vaHi), alpha: 0.5, dash: 'dash' });
      out.push({ k: 'seg', x0: xL, y0: pr.pToY(prof.vaLo), x1: xR, y1: pr.pToY(prof.vaLo), alpha: 0.5, dash: 'dash' });
      out.push(lbl(xR + 4, yp, `POC ${fmtP(prof.poc)}`, '#ff5252', { base: 'middle' }));
      out.push(lbl(xL, pr.pToY(prof.lo) + 6, `VA ${fmtP(prof.vaLo)}–${fmtP(prof.vaHi)} · Vol ${fmtNum(prof.total)} · ${prof.bars} bars`, '#fff', { base: 'top', bg: '#263238', size: 11 }));
      break;
    }
    case 'avwap': {
      const pts = ctx.vwapFrom?.(tp(0).t) ?? [];
      if (pts.length) {
        out.push({ k: 'poly', pts: pts.flatMap((q) => [pr.tsToX(q.t), pr.pToY(q.p)]) });
        const last = pts[pts.length - 1];
        out.push(lbl(pr.tsToX(last.t) + 4, pr.pToY(last.p), `AVWAP ${fmtP(last.p)}`, C, { base: 'middle' }));
      }
      out.push({ k: 'seg', x0: pt(0).x, y0: pt(0).y - 8, x1: pt(0).x, y1: pt(0).y + 8 });
      break;
    }
    case 'rect': {
      const A = pt(0), B = pt(1);
      const x0 = s.extendLeft ? -far : Math.min(A.x, B.x), x1 = s.extendRight ? far : Math.max(A.x, B.x);
      out.push({ k: 'poly', pts: [x0, A.y, x1, A.y, x1, B.y, x0, B.y], closed: true, fill, fillAlpha: fa });
      if (d.text) out.push(lbl((A.x + B.x) / 2, (A.y + B.y) / 2, d.text, s.textColor ?? C, { align: 'center', base: 'middle', size: s.fontSize ?? 12 }));
      if (s.showPrice) {
        priceTag(tp(0).p, Math.max(A.x, B.x) - 2);
        priceTag(tp(1).p, Math.max(A.x, B.x) - 2);
      }
      break;
    }
    case 'rotrect': {
      const A = pt(0), B = pt(1), Cc = pt(2);
      const dx = B.x - A.x, dy = B.y - A.y;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len, ny = dx / len;
      const w = (Cc.x - A.x) * nx + (Cc.y - A.y) * ny;
      out.push({ k: 'poly', pts: [A.x, A.y, B.x, B.y, B.x + nx * w, B.y + ny * w, A.x + nx * w, A.y + ny * w], closed: true, fill, fillAlpha: fa });
      break;
    }
    case 'circle': {
      const A = pt(0), B = pt(1);
      const r = Math.hypot(B.x - A.x, B.y - A.y);
      out.push({ k: 'ell', cx: A.x, cy: A.y, rx: r, ry: r, rot: 0, a0: 0, a1: Math.PI * 2, fill, fillAlpha: fa });
      break;
    }
    case 'ellipse': {
      const A = pt(0), B = pt(1);
      out.push({ k: 'ell', cx: (A.x + B.x) / 2, cy: (A.y + B.y) / 2, rx: Math.abs(B.x - A.x) / 2, ry: Math.abs(B.y - A.y) / 2, rot: 0, a0: 0, a1: Math.PI * 2, fill, fillAlpha: fa });
      break;
    }
    case 'triangle':
      out.push({ k: 'poly', pts: flat([pt(0), pt(1), pt(2)]), closed: true, fill, fillAlpha: fa });
      break;
    case 'polyline':
    case 'brush':
    case 'highlighter':
      out.push({ k: 'poly', pts: flat(P), ...(d.kind === 'highlighter' ? { alpha: 0.35 } : {}) });
      break;
    case 'path': {
      out.push({ k: 'poly', pts: flat(P) });
      if (P.length >= 2) {
        const a = P[P.length - 2], b = P[P.length - 1];
        out.push({ k: 'seg', x0: a.x, y0: a.y, x1: b.x, y1: b.y, head: true });
      }
      break;
    }
    case 'arc': {
      const A = pt(0), B = pt(1), M = pt(2);
      // Control point chosen so the curve passes through M at its middle.
      out.push({ k: 'quad', x0: A.x, y0: A.y, cx: 2 * M.x - (A.x + B.x) / 2, cy: 2 * M.y - (A.y + B.y) / 2, x1: B.x, y1: B.y });
      break;
    }
    case 'arrow':
      out.push({ k: 'seg', x0: pt(0).x, y0: pt(0).y, x1: pt(1).x, y1: pt(1).y, head: true, w: Math.max(2, s.width) });
      break;
    case 'arrowup':
    case 'arrowdown': {
      const { x, y } = pt(0);
      const dir = d.kind === 'arrowup' ? 1 : -1; // up arrow sits below the point, pointing up at it
      const tip = y + dir * 4;
      const base = tip + dir * 18;
      out.push({ k: 'poly', pts: [x, tip, x + 9, tip + dir * 10, x + 4, tip + dir * 10, x + 4, base, x - 4, base, x - 4, tip + dir * 10, x - 9, tip + dir * 10], closed: true, fill: C, fillAlpha: 1 });
      if (d.text) out.push(lbl(x, base + dir * 3, d.text, s.textColor ?? C, { align: 'center', base: dir > 0 ? 'top' : 'bottom', size: 11 }));
      break;
    }
    case 'text': {
      const { x, y } = pt(0);
      out.push({ k: 'text', x, y, text: d.text || ' ', c: s.textColor ?? C, size: s.fontSize ?? 13, base: 'bottom', hit: true });
      break;
    }
    case 'note': {
      const A = pt(0), B = pt(1);
      out.push({ k: 'seg', x0: A.x, y0: A.y, x1: B.x, y1: B.y });
      out.push({ k: 'ell', cx: A.x, cy: A.y, rx: 3, ry: 3, rot: 0, a0: 0, a1: Math.PI * 2, fill: C, fillAlpha: 1 });
      out.push({ k: 'text', x: B.x, y: B.y, text: d.text || ' ', c: s.textColor ?? '#fff', size: s.fontSize ?? 13, base: 'middle', align: 'center', bg: s.fill ?? '#37474f', hit: true });
      break;
    }
    case 'pricelabel': {
      const { x, y } = pt(0);
      out.push({ k: 'seg', x0: x, y0: y, x1: x + 10, y1: y - 12 });
      out.push({ k: 'text', x: x + 10, y: y - 12, text: d.text || fmtP(tp(0).p), c: '#fff', size: 11, base: 'middle', bg: C, hit: true });
      break;
    }
    case 'flag': {
      const { x, y } = pt(0);
      out.push({ k: 'seg', x0: x, y0: y, x1: x, y1: y - 26, w: 2 });
      out.push({ k: 'poly', pts: [x, y - 26, x + 16, y - 21, x, y - 15], closed: true, fill: C, fillAlpha: 1 });
      if (d.text) out.push(lbl(x + 18, y - 21, d.text, s.textColor ?? C, { base: 'middle', size: 11 }));
      break;
    }
    // ── TradingView-style additions ──
    case 'trendangle': {
      const A = pt(0), B = pt(1);
      seg(A, B, s.extendLeft, s.extendRight);
      const th = Math.atan2(B.y - A.y, B.x - A.x); // canvas angle (y down)
      const deg = (-th * 180) / Math.PI;
      const r = Math.max(28, Math.min(70, Math.hypot(B.x - A.x, B.y - A.y) * 0.45));
      out.push({ k: 'seg', x0: A.x, y0: A.y, x1: A.x + r * 1.3, y1: A.y, dash: 'dot', alpha: 0.7, hit: false });
      out.push({ k: 'ell', cx: A.x, cy: A.y, rx: r, ry: r, rot: 0, a0: Math.min(0, th), a1: Math.max(0, th), alpha: 0.8, hit: false });
      out.push(lbl(A.x + r + 6, A.y + (deg >= 0 ? -6 : 6), `${deg.toFixed(1)}°`, s.textColor ?? C, { base: deg >= 0 ? 'bottom' : 'top', size: 11 }));
      break;
    }
    case 'infoline': {
      const A = pt(0), B = pt(1);
      seg(A, B, s.extendLeft, s.extendRight);
      const a = tp(0), b = tp(1);
      const dp = b.p - a.p;
      const pctTxt = a.p !== 0 ? `${((dp / a.p) * 100).toFixed(2)}%` : '–';
      const bars = ctx.barMs > 0 ? Math.round((b.t - a.t) / ctx.barMs) : 0;
      const deg = (-Math.atan2(B.y - A.y, B.x - A.x) * 180) / Math.PI;
      const txt = `${dp >= 0 ? '+' : ''}${fmtP(dp)} (${pctTxt}) · ${bars} bars, ${fmtDur(b.t - a.t)} · ${deg.toFixed(1)}°`;
      out.push({ k: 'text', x: B.x + 8, y: B.y, text: txt, c: '#fff', size: 11, base: 'middle', bg: C, hit: false });
      break;
    }
    case 'pitchfan': {
      const A = pt(0), B = pt(1), Cc = pt(2);
      const M = { x: (B.x + Cc.x) / 2, y: (B.y + Cc.y) / 2 };
      const ext = s.extendRight !== false;
      seg(A, B, false, ext);
      seg(A, M, false, ext, { w: Math.max(1, s.width) + 0.5 });
      seg(A, Cc, false, ext);
      if (d.pts.length >= 3) seg(B, Cc, false, false, { dash: 'dash', alpha: 0.6 });
      break;
    }
    case 'fibwedge': {
      const A = pt(0), B = pt(1), Cc = pt(2);
      const r = Math.hypot(B.x - A.x, B.y - A.y);
      seg(A, B);
      if (d.pts.length >= 3) seg(A, Cc);
      let a0 = Math.atan2(B.y - A.y, B.x - A.x);
      let a1 = d.pts.length >= 3 ? Math.atan2(Cc.y - A.y, Cc.x - A.x) : a0;
      // Sweep the smaller side between the two rays.
      const sweep = (((a1 - a0) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
      if (sweep > Math.PI) [a0, a1] = [a1, a0];
      if (a1 < a0) a1 += 2 * Math.PI;
      for (const lv of d.levels ?? []) {
        if (!(r * lv > 0)) continue;
        out.push({ k: 'ell', cx: A.x, cy: A.y, rx: r * lv, ry: r * lv, rot: 0, a0, a1, alpha: lv === 1 ? 1 : 0.75 });
        out.push(lbl(A.x + Math.cos(a0) * r * lv, A.y + Math.sin(a0) * r * lv - 3, String(lv), C, { size: 9, base: 'bottom' }));
      }
      break;
    }
    case 'fibspiral': {
      const A = pt(0), B = pt(1);
      const r0 = Math.hypot(B.x - A.x, B.y - A.y);
      seg(A, B, false, false, { dash: 'dash', alpha: 0.6 });
      if (r0 > 0) {
        const phi = (1 + Math.sqrt(5)) / 2;
        const th0 = Math.atan2(B.y - A.y, B.x - A.x);
        const pts: number[] = [];
        for (let k = -6 * Math.PI; k <= 4 * Math.PI; k += 0.08) {
          const r = r0 * Math.pow(phi, k / (Math.PI / 2));
          if (r > far) break;
          if (r < 0.5) continue;
          pts.push(A.x + r * Math.cos(th0 + k), A.y + r * Math.sin(th0 + k));
        }
        if (pts.length >= 4) out.push({ k: 'poly', pts });
      }
      break;
    }
    case 'fibtimetrend': {
      const A = pt(0), B = pt(1);
      seg(A, B, false, false, { dash: 'dash', alpha: 0.6 });
      if (d.pts.length >= 3) {
        const Cc = pt(2);
        seg(B, Cc, false, false, { dash: 'dash', alpha: 0.6 });
        const dt = tp(1).t - tp(0).t;
        for (const lv of d.levels ?? []) {
          const x = pr.tsToX(tp(2).t + lv * dt);
          out.push({ k: 'seg', x0: x, y0: -far, x1: x, y1: far, alpha: lv === 0 || lv === 1 ? 1 : 0.7 });
          out.push(lbl(x + 3, 12, String(lv), C, { size: 9, base: 'top' }));
        }
      }
      break;
    }
    case 'cypher':
    case 'threedrives':
    case 'elliotttri':
    case 'elliottdbl':
    case 'elliotttpl': {
      const L: Record<string, string[]> = {
        cypher: ['X', 'A', 'B', 'C', 'D'],
        threedrives: ['', '1', 'A', '2', 'B', '3'],
        elliotttri: ['0', 'A', 'B', 'C', 'D', 'E'],
        elliottdbl: ['0', 'W', 'X', 'Y'],
        elliotttpl: ['0', 'W', 'X', 'Y', 'X', 'Z'],
      };
      const names = L[d.kind];
      const n = d.pts.length;
      const Q = d.pts.map((_, i) => pt(i));
      const wave = d.kind.startsWith('elliott');
      if (d.kind === 'cypher' && fill && n >= 3) {
        out.push({ k: 'poly', pts: flat([Q[0], Q[1], Q[2]]), closed: true, fill, fillAlpha: fa, noStroke: true, hit: false });
        if (n >= 5) out.push({ k: 'poly', pts: flat([Q[2], Q[3], Q[4]]), closed: true, fill, fillAlpha: fa, noStroke: true, hit: false });
      }
      out.push({ k: 'poly', pts: flat(Q), w: wave ? Math.max(1, s.width) : undefined });
      Q.forEach((q, i) => {
        if (!names[i]) return;
        const above = i === 0 ? d.pts[0].p >= d.pts[Math.min(1, n - 1)].p : d.pts[i].p >= d.pts[i - 1].p;
        out.push(lbl(q.x, q.y + (above ? -6 : 6), wave ? `(${names[i]})` : names[i], s.textColor ?? C, { align: 'center', base: above ? 'bottom' : 'top', size: 11 }));
      });
      const legTxt = (num: number, den: number) => (den > 0 ? (num / den).toFixed(3) : '–');
      const mid = (i: number, k: number) => ({ x: (Q[i].x + Q[k].x) / 2, y: (Q[i].y + Q[k].y) / 2 });
      if (d.kind === 'cypher' && n >= 5) {
        const P = d.pts;
        // AB / XA, XC / XA (C as an extension of XA), CD / XC — the ratios the Cypher is defined by.
        const xa = Math.abs(P[1].p - P[0].p);
        const xc = Math.abs(P[3].p - P[0].p);
        seg(Q[0], Q[2], false, false, { dash: 'dot', alpha: 0.6, hit: false });
        const m1 = mid(0, 2);
        out.push(lbl(m1.x, m1.y, `AB/XA ${legTxt(Math.abs(P[2].p - P[1].p), xa)}`, C, { align: 'center', size: 9 }));
        seg(Q[0], Q[3], false, false, { dash: 'dot', alpha: 0.6, hit: false });
        const m2 = mid(0, 3);
        out.push(lbl(m2.x, m2.y, `XC/XA ${legTxt(xc, xa)}`, C, { align: 'center', size: 9 }));
        seg(Q[3], Q[4], false, false, { dash: 'dot', alpha: 0.6, hit: false });
        const m3 = mid(3, 4);
        out.push(lbl(m3.x + 4, m3.y, `CD/XC ${legTxt(Math.abs(P[4].p - P[3].p), xc)}`, C, { size: 9 }));
      }
      if (d.kind === 'threedrives' && n >= 6) {
        const P = d.pts;
        // Each correction against its drive, and each drive against the previous one.
        out.push(lbl(Q[2].x, Q[2].y + (P[2].p >= P[1].p ? -18 : 18), legTxt(Math.abs(P[2].p - P[1].p), Math.abs(P[1].p - P[0].p)), C, { align: 'center', size: 9 }));
        out.push(lbl(Q[4].x, Q[4].y + (P[4].p >= P[3].p ? -18 : 18), legTxt(Math.abs(P[4].p - P[3].p), Math.abs(P[3].p - P[2].p)), C, { align: 'center', size: 9 }));
        seg(Q[1], Q[3], false, false, { dash: 'dot', alpha: 0.6, hit: false });
        seg(Q[3], Q[5], false, false, { dash: 'dot', alpha: 0.6, hit: false });
      }
      if (d.kind === 'elliotttri' && n >= 6) {
        // Triangle boundaries A–C–E and B–D.
        seg(Q[1], Q[3], false, true, { dash: 'dash', alpha: 0.7 });
        seg(Q[2], Q[4], false, true, { dash: 'dash', alpha: 0.7 });
      }
      break;
    }
    case 'forecast': {
      const A = pt(0), B = pt(1);
      out.push({ k: 'seg', x0: A.x, y0: A.y, x1: B.x, y1: B.y, head: true, w: Math.max(1.5, s.width) });
      out.push({ k: 'ell', cx: A.x, cy: A.y, rx: 3, ry: 3, rot: 0, a0: 0, a1: Math.PI * 2, fill: C, fillAlpha: 1 });
      const a = tp(0), b = tp(1);
      const dp = b.p - a.p;
      const bars = ctx.barMs > 0 ? Math.round((b.t - a.t) / ctx.barMs) : 0;
      // Outcome once the candles show it: target touched by the forecast time, or time ran out.
      let status = '';
      const after = ctx.bars.filter((x) => x.start > a.t);
      const lastT = ctx.bars.length ? ctx.bars[ctx.bars.length - 1].start : -Infinity;
      const reached = after.some((x) => x.start <= b.t && (dp >= 0 ? x.high >= b.p : x.low <= b.p));
      if (reached) status = ' · ✓ reached';
      else if (lastT >= b.t) status = ' · ✗ missed';
      const txt = `${dp >= 0 ? '+' : ''}${fmtP(dp)} (${a.p !== 0 ? ((dp / a.p) * 100).toFixed(2) : '–'}%) in ${bars} bars${status}`;
      out.push({ k: 'text', x: B.x + 8, y: B.y, text: txt, c: '#fff', size: 11, base: 'middle', bg: reached ? '#26a69a' : status ? '#ef5350' : C, hit: false });
      break;
    }
    case 'barspattern': {
      const A = pt(0), B = pt(1);
      const t0 = Math.min(tp(0).t, tp(1).t);
      const t1 = Math.max(tp(0).t, tp(1).t);
      // Source range box (what is copied).
      out.push({ k: 'poly', pts: [A.x, A.y, B.x, A.y, B.x, B.y, A.x, B.y], closed: true, dash: 'dash', alpha: 0.6 });
      if (d.pts.length < 3) break;
      const src = ctx.bars.filter((x) => x.start >= t0 && x.start <= t1).slice(0, 400);
      if (!src.length) break;
      const dest = tp(2);
      const dt = dest.t - src[0].start;
      const dp = dest.p - src[0].open;
      const bw = Math.max(1, (pr.tsToX(src[0].start + ctx.barMs) - pr.tsToX(src[0].start)) * 0.6);
      for (const x of src) {
        const cx = pr.tsToX(x.start + dt + ctx.barMs / 2);
        const up = x.close >= x.open;
        const col = up ? '#26a69a' : '#ef5350';
        out.push({ k: 'seg', x0: cx, y0: pr.pToY(x.high + dp), x1: cx, y1: pr.pToY(x.low + dp), c: col, alpha: 0.55, hit: false });
        const yo = pr.pToY(x.open + dp);
        const yc = pr.pToY(x.close + dp);
        out.push({ k: 'poly', pts: [cx - bw / 2, yo, cx + bw / 2, yo, cx + bw / 2, yc, cx - bw / 2, yc], closed: true, c: col, fill: col, fillAlpha: 0.25, alpha: 0.7, hit: false });
      }
      const D = pt(2);
      out.push({ k: 'ell', cx: D.x, cy: D.y, rx: 3, ry: 3, rot: 0, a0: 0, a1: Math.PI * 2, fill: C, fillAlpha: 1 });
      break;
    }
    case 'curve': {
      const A = pt(0), B = pt(1), Cc = pt(2);
      if (d.pts.length < 3) seg(A, B);
      else out.push({ k: 'quad', x0: A.x, y0: A.y, cx: B.x, cy: B.y, x1: Cc.x, y1: Cc.y });
      break;
    }
    case 'doublecurve': {
      const A = pt(0), B = pt(1), Cc = pt(2);
      if (d.pts.length < 3) seg(A, B);
      else {
        out.push({ k: 'quad', x0: A.x, y0: A.y, cx: (A.x + B.x) / 2, cy: A.y, x1: B.x, y1: B.y });
        out.push({ k: 'quad', x0: B.x, y0: B.y, cx: (B.x + Cc.x) / 2, cy: Cc.y, x1: Cc.x, y1: Cc.y });
      }
      break;
    }
    case 'signpost': {
      const { x, y } = pt(0);
      out.push({ k: 'seg', x0: x, y0: y, x1: x, y1: y - 40, w: 2 });
      out.push({ k: 'ell', cx: x, cy: y, rx: 3, ry: 3, rot: 0, a0: 0, a1: Math.PI * 2, fill: C, fillAlpha: 1 });
      out.push({ k: 'text', x, y: y - 42, text: d.text || ' ', c: s.textColor ?? '#fff', size: s.fontSize ?? 12, base: 'bottom', align: 'center', bg: C, hit: true });
      break;
    }
    case 'comment': {
      const { x, y } = pt(0);
      out.push({ k: 'poly', pts: [x, y, x + 6, y - 14, x + 16, y - 14], closed: true, fill: s.fill ?? C, fillAlpha: 1, hit: false });
      out.push({ k: 'text', x: x + 4, y: y - 24, text: d.text || ' ', c: s.textColor ?? '#fff', size: s.fontSize ?? 12, base: 'middle', bg: s.fill ?? C, hit: true });
      break;
    }
    case 'pricenote': {
      const A = pt(0), B = pt(1);
      out.push({ k: 'seg', x0: A.x, y0: A.y, x1: B.x, y1: B.y });
      out.push({ k: 'ell', cx: A.x, cy: A.y, rx: 3, ry: 3, rot: 0, a0: 0, a1: Math.PI * 2, fill: C, fillAlpha: 1 });
      out.push({ k: 'text', x: B.x, y: B.y, text: d.text || fmtP(tp(0).p), c: '#fff', size: 11, base: 'middle', align: 'center', bg: C, hit: true });
      break;
    }
  }
  return out;
}

// ── Hit-testing ──────────────────────────────────────────────────────────────

function distSeg(px: number, py: number, x0: number, y0: number, x1: number, y1: number): number {
  const dx = x1 - x0, dy = y1 - y0;
  const l2 = dx * dx + dy * dy;
  const u = l2 > 0 ? Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / l2)) : 0;
  return Math.hypot(px - (x0 + u * dx), py - (y0 + u * dy));
}

function inPoly(px: number, py: number, pts: number[]): boolean {
  let inside = false;
  const n = pts.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = pts[2 * i], yi = pts[2 * i + 1], xj = pts[2 * j], yj = pts[2 * j + 1];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Approximate text box (system-ui ≈ 0.6 em per char). */
export function textBox(p: Extract<Prim, { k: 'text' }>): { x0: number; y0: number; x1: number; y1: number } {
  const size = p.size ?? 10;
  const lines = p.text.split('\n');
  const w = Math.max(...lines.map((l) => l.length)) * size * 0.6 + (p.bg ? 8 : 0);
  const h = lines.length * size * 1.25 + (p.bg ? 4 : 0);
  const x0 = p.align === 'center' ? p.x - w / 2 : p.align === 'right' ? p.x - w : p.x;
  const y0 = p.base === 'top' ? p.y : p.base === 'middle' ? p.y - h / 2 : p.y - h;
  return { x0, y0, x1: x0 + w, y1: y0 + h };
}

/** True when screen point (x, y) touches primitive p within `tol` px (filled shapes: inside counts). */
export function hitPrim(p: Prim, x: number, y: number, tol: number, width = 1): boolean {
  if (p.hit === false) return false;
  const t = Math.max(tol, (p.w ?? width) / 2);
  switch (p.k) {
    case 'seg':
      return distSeg(x, y, p.x0, p.y0, p.x1, p.y1) <= t;
    case 'poly': {
      const n = p.pts.length / 2;
      if (n === 1) return Math.hypot(x - p.pts[0], y - p.pts[1]) <= t;
      for (let i = 0; i < n - 1; i++) if (distSeg(x, y, p.pts[2 * i], p.pts[2 * i + 1], p.pts[2 * i + 2], p.pts[2 * i + 3]) <= t) return true;
      if (p.closed && n > 2 && distSeg(x, y, p.pts[2 * n - 2], p.pts[2 * n - 1], p.pts[0], p.pts[1]) <= t) return true;
      return !!(p.closed && p.fill && inPoly(x, y, p.pts));
    }
    case 'ell': {
      const dx = x - p.cx, dy = y - p.cy;
      if (p.rx <= 0 || p.ry <= 0) return Math.hypot(dx, dy) <= t;
      const ang = Math.atan2(dy / p.ry, dx / p.rx);
      const r = Math.hypot(dx / p.rx, dy / p.ry);
      const full = p.a1 - p.a0 >= Math.PI * 2 - 1e-9;
      let a = ang;
      while (a < p.a0) a += Math.PI * 2;
      const inArc = full || a <= p.a1;
      if (inArc && Math.abs(r - 1) * Math.min(p.rx, p.ry) <= t) return true;
      return !!(full && p.fill && r <= 1);
    }
    case 'quad': {
      let px = p.x0, py = p.y0;
      for (let i = 1; i <= 24; i++) {
        const u = i / 24, v = 1 - u;
        const qx = v * v * p.x0 + 2 * v * u * p.cx + u * u * p.x1;
        const qy = v * v * p.y0 + 2 * v * u * p.cy + u * u * p.y1;
        if (distSeg(x, y, px, py, qx, qy) <= t) return true;
        px = qx;
        py = qy;
      }
      return false;
    }
    case 'text': {
      const b = textBox(p);
      return x >= b.x0 - 2 && x <= b.x1 + 2 && y >= b.y0 - 2 && y <= b.y1 + 2;
    }
  }
}

/** Whether screen point (x, y) hits drawing d. Hidden drawings never hit. */
export function hitObject(d: DObj, x: number, y: number, pr: Proj, ctx: PrimCtx, tol = 6): boolean {
  if (d.hidden) return false;
  return primitives(d, pr, ctx).some((p) => hitPrim(p, x, y, tol, d.style.width));
}

/** Top-most (last drawn) hit. */
export function hitTopmost(list: DObj[], x: number, y: number, pr: Proj, ctx: PrimCtx, tol = 6): DObj | undefined {
  for (let i = list.length - 1; i >= 0; i--) if (hitObject(list[i], x, y, pr, ctx, tol)) return list[i];
  return undefined;
}

// ── Handles ──────────────────────────────────────────────────────────────────

/** Screen positions of the editable control points (index = handle id). */
export function handlePoints(d0: DObj, pr: Proj): Array<{ x: number; y: number }> {
  const d = asPosition(d0);
  const P = d.pts.map((q) => ({ x: pr.tsToX(q.t), y: pr.pToY(q.p) }));
  const clampX = (x: number) => Math.max(12, Math.min(pr.plotRight - 12, x));
  switch (d.kind) {
    case 'brush':
    case 'highlighter':
      return [];
    case 'hline':
      return [{ x: clampX(P[0].x), y: P[0].y }];
    case 'vline':
      return [{ x: P[0].x, y: Math.max(12, Math.min(pr.priceBottom - 12, P[0].y)) }];
    case 'long':
    case 'short': {
      const xr = pr.tsToX(d.pts[1].t);
      return [P[0], { x: xr, y: P[1].y }, { x: xr, y: pr.pToY(d.pts[2].p) }];
    }
    default:
      return P;
  }
}

export function hitHandle(d: DObj, x: number, y: number, pr: Proj, tol = 7): number {
  const H = handlePoints(d, pr);
  for (let i = H.length - 1; i >= 0; i--) if (Math.abs(H[i].x - x) <= tol && Math.abs(H[i].y - y) <= tol) return i;
  return -1;
}

/** Returns a copy with handle `i` moved to q (handles of position tools keep their shared edges aligned). */
export function applyHandle(d: DObj, i: number, q: TP): DObj {
  const pts = d.pts.map((p) => ({ ...p }));
  if (d.kind === 'long' || d.kind === 'short' || d.kind === 'proplong' || d.kind === 'propshort') {
    if (i === 0) pts[0] = { ...q };
    else if (i === 1) pts[1] = { ...q };
    else pts[2] = { t: pts[2].t, p: q.p };
    if (i === 2) pts[1] = { t: q.t, p: pts[1].p };
    return { ...d, pts };
  }
  if (i >= 0 && i < pts.length) pts[i] = { ...q };
  return { ...d, pts };
}

/** Copy translated by (dt, dp). */
export function moveObj(d: DObj, dt: number, dp: number): DObj {
  return { ...d, pts: d.pts.map((p) => ({ t: p.t + dt, p: p.p + dp })) };
}

/** Initial points for one-click tools that need more than one anchor (position tools). */
export function expandSingleClick(kind: DObj['kind'], q: TP, pr: { msPerPx: number; pricePerPx: number }): TP[] {
  if (kind === 'long' || kind === 'short' || kind === 'proplong' || kind === 'propshort') {
    const dir = kind === 'long' || kind === 'proplong' ? 1 : -1;
    const risk = 40 * pr.pricePerPx;
    const right = q.t + 160 * pr.msPerPx;
    return [{ ...q }, { t: right, p: q.p + dir * 2 * risk }, { t: q.t, p: q.p - dir * risk }];
  }
  return [{ ...q }];
}
