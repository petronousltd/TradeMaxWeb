/**
 * Chart level capture — what the indicators on the chart draw, read back as price levels for Kumo Plan.
 *
 * During one frame of the overlay chain (every indicator layer), `startCapture` records:
 *   - the right-column price labels the layers queue on the shared label board (tr.labels.price: "pVAH", "VWAP",
 *     "ORH", "Bullish OB"… with their exact price);
 *   - inline labels (tr.labels.text) and canvas text (fillText): a number in the text that sits at that text's own
 *     height on the price scale is a level ("POINT OF CONTROL · 3,135.3"); other short texts are markers
 *     ("CISD", "Sweep", "BOS") or names for a line next to them;
 *   - long horizontal line segments (≥ 25 % of the plot width): a level at that height, named by the text beside it.
 * `levelsFromCapture` turns that into named, weighted levels (value area / POC / VWAP 2; liquidity, order blocks,
 * key levels, highs / lows 1.5; the rest 1) plus the markers. Nothing is changed on the chart.
 */
import type { ChartTransform } from './chart';

export interface CapturedText {
  x: number;
  y: number;
  text: string;
}
export interface CapturedLine {
  y: number;
  x0: number;
  x1: number;
}
export interface Capture {
  prices: Array<{ price: number; text: string }>;
  texts: CapturedText[];
  lines: CapturedLine[];
}
export interface ChartLevel {
  price: number;
  label: string;
  w: number;
  from: 'label' | 'text' | 'line' | 'extra';
}
export interface ChartMarker {
  text: string;
  x: number;
  price: number;
}

type Patched = Record<string, unknown>;
type LabelReqP = { price: number; text: string };
type LabelReqT = { x: number; y: number; text: string; baseline?: string };

/** Records the text drawn on `g` (the price-axis pills: "pVAH 3050.0") until `stop()`, which restores fillText. */
export function startTextCapture(g: CanvasRenderingContext2D): { stop(): CapturedText[] } {
  const out: CapturedText[] = [];
  const gp = g as unknown as Patched;
  const own = Object.hasOwn(gp, 'fillText');
  const fillText = g.fillText;
  gp.fillText = function (this: CanvasRenderingContext2D, text: string, x: number, y: number, maxWidth?: number) {
    const b = this.textBaseline;
    out.push({ x, y: b === 'top' || b === 'hanging' ? y + 6 : b === 'middle' ? y : y - 4, text: String(text) });
    return maxWidth === undefined ? fillText.call(this, text, x, y) : fillText.call(this, text, x, y, maxWidth);
  };
  return {
    stop() {
      if (own) gp.fillText = fillText;
      else delete gp.fillText;
      return out;
    },
  };
}

/** Records what is drawn on `g` / queued on `tr.labels` until `stop()`, which restores the originals. */
export function startCapture(g: CanvasRenderingContext2D, tr: ChartTransform): { stop(): Capture } {
  const cap: Capture = { prices: [], texts: [], lines: [] };
  const minW = 0.25 * tr.plotRight;
  const gp = g as unknown as Patched;
  const own = { moveTo: Object.hasOwn(gp, 'moveTo'), lineTo: Object.hasOwn(gp, 'lineTo'), fillText: Object.hasOwn(gp, 'fillText') };
  const moveTo = g.moveTo;
  const lineTo = g.lineTo;
  const fillText = g.fillText;
  let px = NaN;
  let py = NaN;
  gp.moveTo = function (this: CanvasRenderingContext2D, x: number, y: number) {
    px = x;
    py = y;
    return moveTo.call(this, x, y);
  };
  gp.lineTo = function (this: CanvasRenderingContext2D, x: number, y: number) {
    if (Math.abs(y - py) < 0.75 && Math.abs(x - px) >= minW) cap.lines.push({ y: (y + py) / 2, x0: Math.min(x, px), x1: Math.max(x, px) });
    px = x;
    py = y;
    return lineTo.call(this, x, y);
  };
  gp.fillText = function (this: CanvasRenderingContext2D, text: string, x: number, y: number, maxWidth?: number) {
    const b = this.textBaseline;
    cap.texts.push({ x, y: b === 'top' || b === 'hanging' ? y + 6 : b === 'middle' ? y : y - 4, text: String(text) });
    return maxWidth === undefined ? fillText.call(this, text, x, y) : fillText.call(this, text, x, y, maxWidth);
  };
  const lb = tr.labels as unknown as (Patched & { price?: (r: LabelReqP) => void; text?: (r: LabelReqT) => void }) | undefined;
  const lbPrice = lb?.price;
  const lbText = lb?.text;
  const lbOwn = { price: !!lb && Object.hasOwn(lb, 'price'), text: !!lb && Object.hasOwn(lb, 'text') };
  if (lb && lbPrice)
    lb.price = function (this: unknown, r: LabelReqP) {
      if (r && Number.isFinite(r.price) && r.text) cap.prices.push({ price: r.price, text: String(r.text) });
      return lbPrice.call(this, r);
    };
  if (lb && lbText)
    lb.text = function (this: unknown, r: LabelReqT) {
      if (r && r.text) cap.texts.push({ x: r.x, y: r.baseline === 'top' ? r.y + 6 : r.baseline === 'middle' ? r.y : r.y - 4, text: String(r.text) });
      return lbText.call(this, r);
    };
  return {
    stop() {
      // Patches over prototype methods are deleted; methods that were own properties are put back.
      if (own.moveTo) gp.moveTo = moveTo;
      else delete gp.moveTo;
      if (own.lineTo) gp.lineTo = lineTo;
      else delete gp.lineTo;
      if (own.fillText) gp.fillText = fillText;
      else delete gp.fillText;
      if (lb && lbPrice) {
        if (lbOwn.price) lb.price = lbPrice;
        else delete lb.price;
      }
      if (lb && lbText) {
        if (lbOwn.text) lb.text = lbText;
        else delete lb.text;
      }
      return cap;
    },
  };
}

/** Weight of an indicator level by what its name says it is. */
export function weightOf(name: string): number {
  const n = name.toLowerCase();
  if (/\bpoc\b|point of control|\bp?va[hl]\b|value area|vwap/.test(n)) return 2;
  // Session / day highs and lows are often labelled "New York H", "Asia L", "H", "L".
  if (/(^|s)[hl]$/.test(n)) return 1.5;
  if (/order ?block|\bob\b|\bi?fvg\b|imbalance|supply|demand|key level|msnr|support|resistance|liquidity|sweep|\bbsl\b|\bssl\b|\beq[hl]\b|\bp[dwm][hl]\b|\bhigh\b|\blow\b|\borh\b|\borl\b|\bcrt\b|\bpoi\b|breaker|mitigation|wall|gamma|flip|\bpivot\b|\bhvn\b|\blvn\b|\bdol\b/.test(n)) return 1.5;
  return 1;
}

const NUM = /[-+]?\d[\d,]*(?:\.\d+)?/g;
/** Numbers in a text with where each starts (not times, percentages, R multiples, σ counts or 70K). */
export function numbersIn(text: string): Array<{ v: number; at: number; len: number }> {
  const out: Array<{ v: number; at: number; len: number }> = [];
  for (const m of text.matchAll(NUM)) {
    const at = m.index ?? 0;
    const raw = m[0].replace(/,+$/, '');
    const before = text[at - 1] ?? '';
    const after = text[at + raw.length] ?? '';
    if (/[\w.:]/.test(before)) continue;
    if (/[%Rσx:KkMmBbhs]/.test(after)) continue;
    if (raw.includes(',') && !/^[-+]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(raw)) continue;
    const v = Number(raw.replace(/,/g, ''));
    if (Number.isFinite(v)) out.push({ v, at, len: raw.length });
  }
  return out;
}

export function cleanName(s: string): string {
  let t = s
    // Strength stars and counts ("★★★★☆ 6 swings 17 rejects") and prices inside a name are not part of it.
    .replace(/[★☆✦✧⭐]+/g, ' ')
    .replace(/\b\d+\s*(swings?|rejects?|touch(es)?|tests?|hits?|bars?)\b/gi, ' ')
    .replace(/[-+]?\d{1,3}(,\d{3})+(\.\d+)?|[-+]?\d+\.\d+/g, ' ')
    .replace(/[·•|:=@()[\]…]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—,]+|[\s\-–—,]+$/g, '')
    .trim();
  if (/^s$/i.test(t)) t = 'support';
  else if (/^r$/i.test(t)) t = 'resistance';
  return t.length > 28 ? `${t.slice(0, 27)}…` : t;
}
/** Words of stats panels and legends, not chart markers. */
const NOT_MARKER = /^(pf|win|wins|loss|losses|trades?|tier|exp|net|avg|dd|max|min|r|b|c|a|now|on|off|settings?|performance|scan|msnr|vp|vol|delta)$/i;

/**
 * Levels and markers from one frame's capture. `m` maps price ↔ y (the frame's transform); `extra` are horizontal
 * lines modules hand to the chart directly (chart.extraLines: GEX walls, manual levels).
 */
export function levelsFromCapture(
  cap: Capture,
  m: Pick<ChartTransform, 'pToY' | 'yToP' | 'priceBottom' | 'plotRight'> & { priceTop?: number; pricePerPx?: number },
  extra: ReadonlyArray<{ price: number; label: string }> = [],
): { levels: ChartLevel[]; markers: ChartMarker[] } {
  const top = m.priceTop ?? 0;
  const bottom = m.priceBottom;
  const pHi = Math.max(m.yToP(top), m.yToP(bottom));
  const pLo = Math.min(m.yToP(top), m.yToP(bottom));
  const q = Math.max(1e-9, Math.abs(m.pricePerPx ?? (pHi - pLo) / Math.max(1, bottom - top)) * 2);
  const levels: ChartLevel[] = [];
  const add = (price: number, label: string, from: ChartLevel['from']) => {
    const name = cleanName(label) || 'indicator level';
    if (!Number.isFinite(price) || /^[\d\s.,+\-–]*$/.test(name)) return;
    levels.push({ price, label: name, w: weightOf(name), from });
  };
  for (const p of cap.prices) add(p.price, p.text, 'label');
  for (const e of extra) add(e.price, e.label, 'extra');
  const nameless: CapturedText[] = [];
  for (const t of cap.texts) {
    if (t.y < top - 4 || t.y > bottom + 4) continue;
    let best: { v: number; at: number; len: number } | undefined;
    for (const n of numbersIn(t.text)) {
      if (n.v < pLo || n.v > pHi) continue;
      const dy = Math.abs(m.pToY(n.v) - t.y);
      if (dy <= 28 && (!best || dy < Math.abs(m.pToY(best.v) - t.y))) best = n;
    }
    if (best) add(best.v, t.text.slice(0, best.at) + t.text.slice(best.at + best.len), 'text');
    // Markers and line names are words (CISD, Sweep, Bullish OB): a text with numbers is a readout, not a marker.
    else if (/[A-Za-z]{2}/.test(t.text) && !NOT_MARKER.test(t.text.trim()) && !/\d/.test(t.text) && t.text.length <= 32) nameless.push(t);
  }
  const usedForLine = new Set<CapturedText>();
  for (const ln of cap.lines) {
    if (ln.y < top || ln.y > bottom) continue;
    const near = nameless
      .filter((t) => Math.abs(t.y - ln.y) <= 10 && t.x >= ln.x0 - 120 && t.x <= ln.x1 + 120)
      .sort((a, b) => Math.abs(a.y - ln.y) - Math.abs(b.y - ln.y))[0];
    if (near) usedForLine.add(near);
    add(Math.round(m.yToP(ln.y) / q) * q, near?.text ?? 'indicator line', 'line');
  }
  // One entry per name and price (a named label wins over the same line read from pixels).
  levels.sort((a, b) => a.price - b.price);
  const out: ChartLevel[] = [];
  for (const l of levels) {
    const dup = out.find((o) => o.label.toLowerCase() === l.label.toLowerCase() && Math.abs(o.price - l.price) <= q);
    if (!dup) out.push(l);
    else if (dup.from === 'line' && l.from !== 'line') Object.assign(dup, l);
  }
  // Unnamed lines that only repeat a named level add nothing.
  // (lines are drawn on rounded pixels: within 4 px of a named level they are that level).
  const near = 4 * Math.abs(m.pricePerPx ?? q / 2);
  const kept: ChartLevel[] = [];
  for (const l of out) {
    if (l.label !== 'indicator line') kept.push(l);
    else if (!out.some((o) => o.label !== 'indicator line' && Math.abs(o.price - l.price) <= Math.max(2 * q, near)) && !kept.some((o) => o.label === 'indicator line' && Math.abs(o.price - l.price) <= Math.max(2 * q, near))) kept.push(l);
  }
  const markers: ChartMarker[] = [];
  const seen = new Set<string>();
  for (const t of nameless.filter((x) => !usedForLine.has(x)).sort((a, b) => b.x - a.x)) {
    const k = t.text.trim().toLowerCase();
    if (!k || seen.has(k) || t.x > m.plotRight || t.x < 0) continue;
    seen.add(k);
    markers.push({ text: t.text.trim(), x: t.x, price: m.yToP(t.y) });
    if (markers.length >= 15) break;
  }
  return { levels: kept, markers };
}
