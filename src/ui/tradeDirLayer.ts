/**
 * Draws a strategy's trades on the other side (Opposite / Mirror) and gives their results to the performance panel.
 * A window hands over its own trades (`DirSource`); the flipped ones are walked on the chart's closed bars
 * (src/indicators/tradeDir.ts) and cached until a bar closes or the trades change.
 */
import { type DirBar, type DirTrade, flipTrades, type FlippedTrade, type TradeDirection } from '../indicators/tradeDir';
import type { ChartTransform } from './chart';

interface RawBar {
  start: number;
  open: number;
  high: number;
  low: number;
  close: number;
}
export interface DirSource {
  /** The chart's bars, the forming one last. */
  bars: readonly RawBar[] | undefined;
  /** What the trades' bar numbers count: the engine's own bars or their times (engines may use only the latest part). */
  t: ReadonlyArray<number | { t: number } | { start: number }>;
  /** The strategy's trades with the levels they were opened with; only read while a flipped direction is picked. */
  trades: () => ReadonlyArray<DirTrade | undefined>;
}

/** One trade for a DirSource; undefined when it was never filled or has no stop. */
export function dirTrade(dir: 1 | -1, i: number | undefined, entry: number | undefined, stop: number | undefined, target?: number, exitI?: number, timed = false): DirTrade | undefined {
  if (i === undefined || entry === undefined || stop === undefined) return undefined;
  return { dir, i, entry, stop, target, exitI, timed };
}

/** How many flipped boxes are drawn at once: the latest ones in view. */
export const FLIP_BOXES = 20;

const timeOf = (x: number | { t: number } | { start: number } | undefined): number => (x === undefined ? NaN : typeof x === 'number' ? x : 't' in x ? x.t : x.start);
/** Index of the bar that starts at (or last before) time t; −1 when t is before the first bar. */
export function barIndexAt(bars: readonly RawBar[], n: number, t: number): number {
  let lo = 0;
  let hi = n - 1;
  if (!n || !(t >= bars[0].start)) return -1;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (bars[m].start <= t) lo = m;
    else hi = m - 1;
  }
  return lo;
}

export interface FlipSet {
  opposite: FlippedTrade[];
  mirror: FlippedTrade[];
}
let conv: { key: string; bars: DirBar[] } | undefined;
const cache = new Map<string, { key: string; set: FlipSet }>();

/** Both flipped versions of the strategy's trades on the closed bars (cached). Bar numbers are the chart's. */
export function flipSet(id: string, src: DirSource): FlipSet {
  const all = src.bars ?? [];
  const n = all.length - 1;
  if (n < 2) return { opposite: [], mirror: [] };
  const barKey = `${n}|${all[0].start}|${all[n - 1].start}|${all[n - 1].close}`;
  const trades = src.trades().filter((x): x is DirTrade => !!x);
  let h = 0;
  for (const x of trades) h = (h * 31 + x.i * 13.7 + x.entry * 3.1 + x.stop * 1.7 + (x.target ?? 0) * 0.7 + (x.exitI ?? -1) * 0.37 + x.dir) % 1e12;
  const key = `${barKey}|${trades.length}|${h}|${timeOf(src.t[0])}`;
  const hit = cache.get(id);
  if (hit?.key === key) return hit.set;
  if (conv?.key !== barKey) conv = { key: barKey, bars: all.slice(0, n).map((b) => ({ o: b.open, h: b.high, l: b.low, c: b.close })) };
  // On the forming bar (or outside the loaded history) = not there yet: the walk uses closed bars only.
  const at = (i: number | undefined): number | undefined => {
    const t = i === undefined ? NaN : timeOf(src.t[i]);
    return t >= all[0].start && t < all[n].start ? barIndexAt(all, n, t) : undefined;
  };
  const mapped = trades.flatMap((x) => {
    const i = at(x.i);
    return i === undefined ? [] : [{ ...x, i, exitI: at(x.exitI) }];
  });
  const set = { opposite: flipTrades(conv.bars, mapped, 'opposite'), mirror: flipTrades(conv.bars, mapped, 'mirror') };
  cache.set(id, { key, set });
  return set;
}

const TAG: Record<Exclude<TradeDirection, 'with'>, string> = { opposite: 'OPP', mirror: 'MIR' };
/** The tools' own line colours: grey entry, red stop, teal target. */
const FC = { entry: '#9aa3b5', stop: '#ef5350', target: '#26a69a' } as const;

/**
 * The latest flipped trades in view, drawn in the tools' own vocabulary — ENTRY / STOP / TARGET lines with price
 * labels, an exit cross carrying the R result, and a ⇄ direction tag at the entry — for the recomputed opposite /
 * mirror setup, not a plain box. The open trade also carries its levels on the price axis.
 */
export function drawFlipped(g: CanvasRenderingContext2D, tr: ChartTransform, d: 'opposite' | 'mirror', flips: readonly FlippedTrade[], bars: readonly RawBar[]): void {
  const bw = tr.barW ?? 8;
  const top = tr.priceTop ?? 0;
  const p = (v: number) => tr.fmtPrice?.(v) ?? String(Number(v.toPrecision(7)));
  const view: Array<{ f: FlippedTrade; x0: number; xExit: number; lineR: number }> = [];
  for (let k = flips.length - 1; k >= 0 && view.length < FLIP_BOXES; k--) {
    const f = flips[k];
    const x0 = tr.tsToX(bars[f.i].start);
    const xExit = tr.tsToX(bars[f.end].start) + bw / 2;
    const lineR = Math.min(tr.plotRight - 2, xExit + (f.how === 'open' ? 6 * bw : bw));
    if (lineR < 0 || x0 > tr.plotRight) continue;
    view.push({ f, x0, xExit, lineR });
  }
  g.save();
  g.beginPath();
  g.rect(0, top, tr.plotRight, tr.priceBottom - top);
  g.clip();
  g.textBaseline = 'middle';
  // Native helpers, inlined so this layer stays free of the chartTool ↔ perfPanel import cycle.
  const line = (xa: number, xb: number, price: number, col: string, w: number, dash: number[]): void => {
    if (!Number.isFinite(price) || xb < 0 || xa > tr.plotRight) return;
    const y = Math.round(tr.pToY(price)) + 0.5;
    g.strokeStyle = col;
    g.lineWidth = w;
    g.setLineDash(dash);
    g.beginPath();
    g.moveTo(Math.max(-10, xa), y);
    g.lineTo(Math.min(tr.plotRight + 10, xb), y);
    g.stroke();
    g.setLineDash([]);
  };
  const label = (text: string, x: number, price: number, col: string): void => {
    g.font = '600 10px system-ui, sans-serif';
    g.textAlign = 'left';
    g.fillStyle = col;
    g.fillText(text, x, tr.pToY(price));
  };
  const rTxt = (f: FlippedTrade) => `${f.r >= 0 ? '+' : ''}${f.r.toFixed(1)}R`;
  const used: Array<{ x: number; y0: number; y1: number }> = [];
  for (const { f, x0, xExit, lineR } of view) {
    const won = f.r > 0;
    const cEnd = won ? FC.target : FC.stop;
    // Entry / stop / target lines, the tools' own style.
    line(x0, lineR, f.entry, FC.entry, 1.4, [2, 3]);
    line(x0, lineR, f.stop, FC.stop, 1.4, [6, 4]);
    line(x0, lineR, f.target, FC.target, 1, [6, 4]);
    // Exit cross + R result for a closed trade.
    if (f.how !== 'open') {
      const cx = Math.min(xExit, tr.plotRight), cy = tr.pToY(f.exit);
      g.strokeStyle = cEnd;
      g.lineWidth = 2;
      g.setLineDash([]);
      g.beginPath();
      g.moveTo(cx - 4, cy - 4);
      g.lineTo(cx + 4, cy + 4);
      g.moveTo(cx + 4, cy - 4);
      g.lineTo(cx - 4, cy + 4);
      g.stroke();
      label(rTxt(f), cx + 7, f.exit, cEnd);
    }
    // Price labels at the right end, newest first; a set that would cover a newer one is left out.
    const yt = tr.pToY(f.target), ys = tr.pToY(f.stop);
    const y0 = Math.min(yt, ys), y1 = Math.max(yt, ys), lx = lineR + 3;
    if (!used.some((u) => Math.abs(u.x - lx) < 64 && y0 < u.y1 + 6 && y1 > u.y0 - 6)) {
      used.push({ x: lx, y0, y1 });
      label(`ENTRY ${p(f.entry)}`, lx, f.entry, FC.entry);
      label(`STOP ${p(f.stop)}`, lx, f.stop, FC.stop);
      label(`TARGET ${p(f.target)}`, lx, f.target, FC.target);
    }
    // ⇄ direction tag at the entry bar.
    const tt = `⇄ ${TAG[d]} ${f.dir === 1 ? '▲' : '▼'}`;
    g.font = '600 10px system-ui, sans-serif';
    g.textAlign = 'center';
    const tw = g.measureText(tt).width + 8, tx = x0 + bw / 2, ty = tr.pToY(f.dir === 1 ? bars[f.i].low : bars[f.i].high) + f.dir * 14;
    g.fillStyle = f.dir === 1 ? FC.target : FC.stop;
    g.fillRect(tx - tw / 2, ty - 7, tw, 14);
    g.fillStyle = '#fff';
    g.fillText(tt, tx, ty + 0.5);
    // Open trade: carry its levels on the price axis as well.
    if (f.how === 'open') {
      tr.labels?.price({ price: f.entry, text: `⇄ ${f.dir === 1 ? 'LONG' : 'SHORT'} ${p(f.entry)}`, color: '#e8ecf4', priority: 95 });
      tr.labels?.price({ price: f.stop, text: `SL ${p(f.stop)}`, color: FC.stop, priority: 94 });
      tr.labels?.price({ price: f.target, text: `TP ${p(f.target)}`, color: FC.target, priority: 94 });
    }
  }
  g.restore();
}
