/**
 * DRT on the chart's H / L labels (Indicators & Strategies → DRT → "📍 On chart H / L").
 * When on, the DRT chart tools stop finding their own swing range and plot on the same two points the chart labels
 * H and L (the highest high and lowest low of the bars on screen), taken in time order as the leg (H first = a drop,
 * L first = a rally) — exactly the DRT fib / DRT Predictor fib drawn by hand from H to L:
 *  - DRT on chart → the DRT fib plan (dealing range, entry zone, SL / TP, its continuation / reversal model, 4h + 1D check),
 *  - DRT HH/LL     → the DRT fib plan, continuation model (HH/LL trades with the structure),
 *  - DRT Predictor → the DRT Predictor fib (zones, consolidation + deviations, SELL / BUY program, its target).
 * The anchors follow the view: scroll or zoom and they move with the H / L labels. Nothing is saved as a drawing.
 */
import type { OrderflowApp } from '../app';
import type { BarLike, DrtPredTarget } from '../drawing/geometry';
import { DObj, makeObj } from '../drawing/model';
import { primitives } from '../drawing/primitives';
import type { ChartTransform } from './chart';
import { renderPrims } from './drawingTools';

const KEY = 'trademax.drtAnchor.v1';
export const DRT_ANCHOR_EVENT = 'trademax:drt-anchor';

let on = (() => {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
})();

/** True when the DRT chart tools plot on the chart's H / L labels. */
export function drtAnchorOn(): boolean {
  return on;
}

export function setDrtAnchor(v: boolean): void {
  on = v;
  try {
    localStorage.setItem(KEY, v ? '1' : '0');
  } catch {
    /* storage unavailable */
  }
  if (typeof document !== 'undefined') document.dispatchEvent(new CustomEvent(DRT_ANCHOR_EVENT, { detail: { on: v } }));
}

export interface HiLoLeg {
  /** Leg start (the earlier of H and L) and end. */
  a: { t: number; p: number };
  b: { t: number; p: number };
  hi: number;
  lo: number;
}

/**
 * The chart's H / L labels as a leg: highest high and lowest low of the displayed bars between `first` and `last`
 * (the same scan as the H / L labels), ordered by time. Undefined without a visible range.
 */
export function chartHiLo(tr: Pick<ChartTransform, 'first' | 'last' | 'series'>): HiLoLeg | undefined {
  const s = tr.series;
  if (!s?.length) return undefined;
  let hi = -Infinity, lo = Infinity, hiI = -1, loI = -1;
  for (let i = Math.max(0, tr.first); i <= Math.min(s.length - 1, tr.last); i++) {
    if (s[i].high > hi) [hi, hiI] = [s[i].high, i];
    if (s[i].low < lo) [lo, loI] = [s[i].low, i];
  }
  if (hiI < 0 || loI < 0 || !(hi > lo)) return undefined;
  const H = { t: s[hiI].start, p: hi };
  const L = { t: s[loI].start, p: lo };
  return hiI <= loI ? { a: H, b: L, hi, lo } : { a: L, b: H, hi, lo };
}

export type DrtAnchorTool = { kind: 'drtfib'; model: 'continuation' | 'reversal' } | { kind: 'drtpredfib'; target: DrtPredTarget };

/** The drawing a DRT tool plots on the H / L leg (pure: used by the chart layer and the tests). */
export function drtAnchorObj(leg: HiLoLeg, tool: DrtAnchorTool): DObj {
  const d = makeObj(tool.kind, [leg.a, leg.b]);
  if (tool.kind === 'drtfib') d.style.drtModel = tool.model;
  else d.style.drtTarget = tool.target;
  return d;
}

// Several tools can ask for the same plan in one frame (DRT on chart + HH/LL, both continuation): draw it once.
const drawn = new WeakMap<object, Set<string>>();

/** Plots `tool` on the chart's H / L leg. Returns true when it drew (the caller then skips its own swing range). */
export function drawDrtOnHiLo(g: CanvasRenderingContext2D, tr: ChartTransform, app: OrderflowApp, tool: DrtAnchorTool): boolean {
  if (tr.priceBased) return false;
  const leg = chartHiLo(tr);
  if (!leg) return false;
  const key = tool.kind === 'drtfib' ? `fib|${tool.model}` : `pred|${tool.target}`;
  let seen = drawn.get(tr);
  if (!seen) drawn.set(tr, (seen = new Set()));
  if (seen.has(key)) return true;
  seen.add(key);
  const d = drtAnchorObj(leg, tool);
  const ctx = { bars: (app.fp?.bars ?? []) as unknown as BarLike[], barMs: app.cfg.timeframeMs || 60_000 };
  g.save();
  g.beginPath();
  g.rect(0, tr.priceTop ?? 0, tr.plotRight, tr.priceBottom - (tr.priceTop ?? 0));
  g.clip();
  renderPrims(g, primitives(d, tr, ctx), d, false);
  g.restore();
  return true;
}

/** Ribbon: the "📍 On chart H / L" toggle at the end of the DRT group (after the DRT tools' own buttons). */
export function mountDrtAnchorButton(app: OrderflowApp): void {
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const drtGroup = pane && Array.from(pane.querySelectorAll<HTMLElement>('.rgroup')).find((g) => g.querySelector('.rcap')?.textContent?.trim() === 'DRT');
  const row = drtGroup?.querySelector<HTMLElement>('.rrow');
  if (!row || row.querySelector('#drtAnchorBtn')) return;
  row.insertAdjacentHTML('beforeend', '<button class="rbig" id="drtAnchorBtn"><span>📍</span>On chart H / L</button>');
  const btn = row.querySelector<HTMLButtonElement>('#drtAnchorBtn')!;
  const paint = () => {
    btn.classList.toggle('drt-on', on);
    btn.title = `DRT on the chart's H / L labels: ${on ? 'ON' : 'off'} — DRT on chart, DRT HH/LL and DRT Predictor plot on the highest high and lowest low on screen (in time order) instead of their own swing range; scroll or zoom to move them`;
  };
  btn.addEventListener('click', () => {
    setDrtAnchor(!on);
    paint();
    app.dirty = true;
  });
  paint();
}
