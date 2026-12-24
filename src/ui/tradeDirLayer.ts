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

const TAG: Record<Exclude<TradeDirection, 'with'>, string> = { opposite: 'OPP', mirror: 'MIRROR' };

/** The latest flipped trades in view: red risk box, teal reward box, result at the end; the open one with its levels. */
export function drawFlipped(g: CanvasRenderingContext2D, tr: ChartTransform, d: 'opposite' | 'mirror', flips: readonly FlippedTrade[], bars: readonly RawBar[]): void {
  const bw = tr.barW ?? 8;
  const top = tr.priceTop ?? 0;
  const view: Array<{ f: FlippedTrade; x0: number; x1: number }> = [];
  for (let k = flips.length - 1; k >= 0 && view.length < FLIP_BOXES; k--) {
    const f = flips[k];
    const x0 = tr.tsToX(bars[f.i].start);
    const x1 = Math.max(x0 + 6, tr.tsToX(bars[f.end].start) + (f.how === 'open' ? 6 * bw : bw));
    if (x1 < 0 || x0 > tr.plotRight) continue;
    view.push({ f, x0, x1: Math.min(x1, tr.plotRight) });
  }
  g.save();
  g.beginPath();
  g.rect(0, top, tr.plotRight, tr.priceBottom - top);
  g.clip();
  g.font = '600 10px Inter, system-ui, sans-serif';
  g.textBaseline = 'middle';
  g.textAlign = 'left';
  g.setLineDash([]);
  g.lineWidth = 1;
  const used: Array<{ x: number; y: number; w: number }> = [];
  for (const { f, x0, x1 } of view) {
    const ye = tr.pToY(f.entry);
    const ys = tr.pToY(f.stop);
    const yt = tr.pToY(f.target);
    const w = x1 - x0;
    g.fillStyle = 'rgba(242,54,69,.16)';
    g.fillRect(x0, Math.min(ye, ys), w, Math.abs(ys - ye));
    g.fillStyle = 'rgba(0,188,164,.16)';
    g.fillRect(x0, Math.min(ye, yt), w, Math.abs(yt - ye));
    g.strokeStyle = '#d1d4dc';
    g.beginPath();
    g.moveTo(x0, Math.round(ye) + 0.5);
    g.lineTo(x1, Math.round(ye) + 0.5);
    g.stroke();
    const side = f.dir === 1 ? 'LONG' : 'SHORT';
    const txt = `⇄ ${TAG[d]} ${side} ${f.how === 'open' ? 'open' : `${f.r > 0 ? '✓' : '✗'} ${f.r >= 0 ? '+' : '−'}${Math.abs(f.r).toFixed(2)}R`}`;
    const tw = g.measureText(txt).width + 8;
    const ly = f.dir === 1 ? Math.min(ye, yt) - 9 : Math.max(ye, yt) + 9;
    // Newest first: a label that would cover a newer one is left out.
    if (!used.some((u) => Math.abs(u.y - ly) < 15 && x0 < u.x + u.w && x0 + tw > u.x)) {
      used.push({ x: x0, y: ly, w: tw });
      g.fillStyle = f.how === 'open' ? 'rgba(40,46,60,.92)' : f.r > 0 ? '#1b7a70' : '#a83a38';
      g.fillRect(x0, ly - 7, tw, 14);
      g.fillStyle = '#fff';
      g.fillText(txt, x0 + 4, ly);
    }
    if (f.how === 'open') {
      const p = (v: number) => tr.fmtPrice?.(v) ?? String(Number(v.toPrecision(7)));
      tr.labels?.price({ price: f.entry, text: `⇄ ${side} ${p(f.entry)}`, color: '#e8ecf4', priority: 95 });
      tr.labels?.price({ price: f.stop, text: `SL ${p(f.stop)}`, color: '#ef5350', priority: 94 });
      tr.labels?.price({ price: f.target, text: `TP ${p(f.target)}`, color: '#26a69a', priority: 94 });
    }
  }
  g.restore();
}
