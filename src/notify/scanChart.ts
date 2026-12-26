/**
 * Chart image for a scanner alert about a market the chart does not show (Telegram / WhatsApp / email): that market's
 * own recent candles with the strategy's levels (POI·CISD: draw on liquidity, Extreme / Reclaim POI zones, CISD,
 * point of total liquidity; any scanner: entry / SL / TP) and the 1D / 4H / 1H swing highs and lows — the same
 * levels the chart's Top-down MTF read draws (src/indicators/mtf.ts analyzeTf). Levels beyond the candles' price range
 * become edge tags. Drawn only when an alert is actually sent, in the tab or in the web server's 24/7 alert engine.
 * Returns base64 PNG (no data: prefix) or undefined.
 */
import type { FootprintBar } from '../core/types';
import { PriceGrid } from '../core/types';
import { createFeed } from '../feeds/registry';
import type { ExpBar } from '../indicators/expansion';
import { analyzeTf } from '../indicators/mtf';
import { sig6 } from '../indicators/scanPlanLine';
import { fetchBarsT } from '../ui/scanFeeds';
import { previousDayClose } from '../ui/chartDisplayMount';
import { tfText } from './message';
import { planFromText } from './rules';

export interface ChartMark {
  price: number;
  label: string;
  color: string;
  dash?: boolean;
  /** Start time of the line (drawn from that candle on); none = the whole width. */
  t?: number;
}
export interface ChartZone {
  top: number;
  bot: number;
  label: string;
  color: string;
  /** Start time of the zone (drawn from that candle on); none = the whole width. */
  t?: number;
}
export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}
export interface ScanChartSpec {
  title: string;
  symbol: string;
  feedLabel?: string;
  tfMs: number;
  bars: readonly Candle[];
  marks?: readonly ChartMark[];
  zones?: readonly ChartZone[];
  /** 1D / 4H / 1H swing highs and lows. */
  swings?: ReadonlyArray<{ tf: string; high?: number; low?: number }>;
  dir?: 1 | -1;
  now?: Date;
}

const BG = '#0a0c13';
const UP = '#26a69a';
const DN = '#ef5350';
const MUTED = '#8a93a6';
const SWING_COLORS: Record<string, string> = { '1D': '#b388ff', '4H': '#ffb74d', '1H': '#4fc3f7' };
const MAX_BARS = 140;

const fmtP = (v: number) => (Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : sig6(v));

/** All price lines to draw: strategy marks, then the swing levels (dashed), without exact duplicates. */
export function chartMarks(spec: Pick<ScanChartSpec, 'marks' | 'swings'>): ChartMark[] {
  const out: ChartMark[] = [];
  const seen = new Set<string>();
  const add = (m: ChartMark) => {
    if (!Number.isFinite(m.price)) return;
    const k = `${m.label}|${m.price}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(m);
  };
  for (const m of spec.marks ?? []) add(m);
  for (const s of spec.swings ?? []) {
    const color = SWING_COLORS[s.tf] ?? MUTED;
    if (s.high !== undefined) add({ price: s.high, label: `${s.tf} swing H`, color, dash: true });
    if (s.low !== undefined) add({ price: s.low, label: `${s.tf} swing L`, color, dash: true });
  }
  return out;
}

/** Price range shown: the candles, stretched to include the levels near them (others become edge tags). */
export function priceRange(bars: readonly Candle[], marks: readonly ChartMark[], zones: readonly ChartZone[] = []): { lo: number; hi: number } {
  let lo = Infinity;
  let hi = -Infinity;
  for (const b of bars) {
    lo = Math.min(lo, b.l);
    hi = Math.max(hi, b.h);
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { lo: 0, hi: 1 };
  const span = Math.max(hi - lo, Math.abs(hi) * 1e-4);
  const near = (p: number) => p >= lo - span * 0.35 && p <= hi + span * 0.35;
  for (const m of marks) if (near(m.price)) (lo = Math.min(lo, m.price)), (hi = Math.max(hi, m.price));
  // A zone near the candles is shown whole (it is the setup's area of interest).
  for (const z of zones) {
    const t = Math.max(z.top, z.bot);
    const b = Math.min(z.top, z.bot);
    if (near(t) || near(b) || (b <= lo && t >= hi)) {
      hi = Math.max(hi, t);
      lo = Math.min(lo, b);
    }
  }
  const pad = (hi - lo) * 0.06 || span * 0.06;
  return { lo: lo - pad, hi: hi + pad };
}

/**
 * Left edge of a zone starting at time `t` on candles drawn from `left`, `step` px apart: the candle containing `t`
 * (or the left edge when it starts before the first candle); undefined when it starts after the last candle.
 */
export function zoneX0(bars: readonly Candle[], tfMs: number, t: number | undefined, left: number, step: number): number | undefined {
  if (t === undefined || !bars.length || t < bars[0].t) return left;
  const k = bars.findIndex((b) => b.t + tfMs > t);
  return k < 0 ? undefined : left + step * k;
}

export function renderScanChart(spec: ScanChartSpec, W = 1280, H = 720): string | undefined {
  if (typeof document === 'undefined' || spec.bars.length < 2) return undefined;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const g = cv.getContext('2d');
  if (!g) return undefined;
  const bars = spec.bars.slice(-MAX_BARS);
  const marks = chartMarks(spec);
  const zones = spec.zones ?? [];
  const { lo, hi } = priceRange(bars, marks, zones);
  const TOP = 40;
  const FOOT = 28;
  const AXIS_R = 92;
  const AXIS_B = 22;
  const L = 10;
  const R = W - AXIS_R;
  const B = H - FOOT - AXIS_B;
  const y = (p: number) => TOP + ((hi - p) / (hi - lo)) * (B - TOP);
  const inside = (p: number) => p >= lo && p <= hi;
  const step = (R - L) / bars.length;
  const x = (i: number) => L + step * (i + 0.5);

  g.fillStyle = BG;
  g.fillRect(0, 0, W, H);
  g.font = '12px system-ui, Segoe UI, sans-serif';
  g.textBaseline = 'middle';

  // Grid + price axis
  g.strokeStyle = 'rgba(255,255,255,0.05)';
  g.fillStyle = MUTED;
  g.lineWidth = 1;
  for (let k = 0; k <= 6; k++) {
    const p = lo + ((hi - lo) * k) / 6;
    const yy = Math.round(y(p)) + 0.5;
    g.beginPath();
    g.moveTo(L, yy);
    g.lineTo(R, yy);
    g.stroke();
    g.fillText(fmtP(p), R + 8, yy);
  }

  // Zones (POIs)
  const zoneTags: Array<{ text: string; color: string; above: boolean }> = [];
  for (const z of zones) {
    const t = Math.max(z.top, z.bot);
    const b = Math.min(z.top, z.bot);
    if (b > hi || t < lo) {
      zoneTags.push({ text: `${b > hi ? '▲' : '▼'} ${z.label} ${fmtP(b)}–${fmtP(t)} (off chart)`, color: z.color, above: b > hi });
      continue;
    }
    const x0 = zoneX0(bars, spec.tfMs, z.t, L, step);
    if (x0 === undefined) continue;
    const y1 = y(Math.min(t, hi));
    const y2 = y(Math.max(b, lo));
    g.fillStyle = z.color;
    g.globalAlpha = 0.16;
    g.fillRect(x0, y1, R - x0, Math.max(2, y2 - y1));
    g.globalAlpha = 1;
    g.fillStyle = z.color;
    g.fillText(z.label, x0 + 6, y1 + 9);
  }

  // Candles
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const up = b.c >= b.o;
    g.strokeStyle = g.fillStyle = up ? UP : DN;
    const cx = Math.round(x(i)) + 0.5;
    g.beginPath();
    g.moveTo(cx, y(b.h));
    g.lineTo(cx, y(b.l));
    g.stroke();
    const bw = Math.max(1, step * 0.7);
    const top = y(Math.max(b.o, b.c));
    g.fillRect(cx - bw / 2, top, bw, Math.max(1, y(Math.min(b.o, b.c)) - top));
  }

  // Levels: lines with a price pill on the axis; off-range ones as edge tags.
  const tags: Array<{ text: string; color: string; above: boolean }> = [...zoneTags];
  // Labels of lines at (almost) the same price are stacked instead of drawn over each other.
  const labelYs: number[] = [];
  const labelY = (yy: number) => {
    let ly = yy - 9;
    while (labelYs.some((u) => Math.abs(u - ly) < 13)) ly -= 13;
    labelYs.push(ly);
    return ly;
  };
  for (const m of [...marks].sort((a, b) => a.price - b.price)) {
    if (!inside(m.price)) {
      tags.push({ text: `${m.price > hi ? '▲' : '▼'} ${m.label} ${fmtP(m.price)} (off chart)`, color: m.color, above: m.price > hi });
      continue;
    }
    const yy = Math.round(y(m.price)) + 0.5;
    const mx0 = zoneX0(bars, spec.tfMs, m.t, L, step) ?? L;
    g.strokeStyle = m.color;
    g.setLineDash(m.dash ? [6, 5] : []);
    g.lineWidth = m.dash ? 1 : 1.5;
    g.beginPath();
    g.moveTo(mx0, yy);
    g.lineTo(R, yy);
    g.stroke();
    g.setLineDash([]);
    g.lineWidth = 1;
    g.fillStyle = m.color;
    g.fillRect(R + 2, yy - 9, AXIS_R - 4, 18);
    g.fillStyle = BG;
    g.fillText(fmtP(m.price), R + 6, yy);
    g.fillStyle = m.color;
    g.textAlign = 'right';
    g.fillText(m.label, R - 6, labelY(yy));
    g.textAlign = 'left';
  }
  const above = tags.filter((t) => t.above);
  const below = tags.filter((t) => !t.above);
  above.forEach((t, k) => ((g.fillStyle = t.color), g.fillText(t.text, L + 6, TOP + 10 + k * 15)));
  below.forEach((t, k) => ((g.fillStyle = t.color), g.fillText(t.text, L + 6, B - 10 - k * 15)));

  // Last price
  const last = bars[bars.length - 1].c;
  if (inside(last)) {
    const yy = Math.round(y(last)) + 0.5;
    g.fillStyle = last >= bars[bars.length - 1].o ? UP : DN;
    g.fillRect(R + 2, yy - 9, AXIS_R - 4, 18);
    g.fillStyle = '#fff';
    g.fillText(fmtP(last), R + 6, yy);
  }

  // Time axis
  g.fillStyle = MUTED;
  g.textAlign = 'center';
  const every = Math.max(1, Math.round(bars.length / 7));
  for (let i = 0; i < bars.length; i += every) {
    const d = new Date(bars[i].t);
    const p = (n: number) => String(n).padStart(2, '0');
    g.fillText(spec.tfMs >= 86_400_000 ? `${d.getUTCMonth() + 1}/${d.getUTCDate()}` : `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`, x(i), B + AXIS_B / 2);
  }
  g.textAlign = 'left';

  // Title band
  g.fillStyle = '#11151f';
  g.fillRect(0, 0, W, TOP - 8);
  g.font = '600 15px system-ui, Segoe UI, sans-serif';
  g.fillStyle = spec.dir === 1 ? UP : spec.dir === -1 ? DN : '#e8ecf4';
  g.fillText(spec.title, 12, (TOP - 8) / 2);

  // Footer (as the chart's own snapshot)
  const fy = H - FOOT;
  g.fillStyle = '#11151f';
  g.fillRect(0, fy, W, FOOT);
  g.fillStyle = '#4dd0b5';
  g.fillRect(0, fy, W, 1);
  g.font = '13px system-ui, Segoe UI, sans-serif';
  g.fillStyle = '#e8ecf4';
  g.fillText(['TradeMax', spec.symbol, tfText(spec.tfMs), spec.feedLabel].filter(Boolean).join('  ·  '), 10, fy + FOOT / 2);
  const d = spec.now ?? new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  g.textAlign = 'right';
  g.fillStyle = '#9aa3b5';
  g.fillText(`${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`, W - 10, fy + FOOT / 2);
  try {
    return cv.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
  } catch {
    return undefined;
  }
}

/** The plan in an alert line (entry / SL / TP) as chart marks. */
export function planMarks(text: string): ChartMark[] {
  const p = planFromText(text);
  if (!p) return [];
  const out: ChartMark[] = [];
  if (p.entry !== undefined) out.push({ price: p.entry, label: 'Entry', color: '#e8ecf4' });
  if (p.stop !== undefined) out.push({ price: p.stop, label: 'SL', color: DN });
  if (p.target !== undefined) out.push({ price: p.target, label: 'TP', color: UP });
  return out;
}

const SWING_TFS: Array<[string, number, number]> = [
  ['1D', 86_400_000, 200],
  ['4H', 14_400_000, 300],
  ['1H', 3_600_000, 300],
];
const toExp = (b: FootprintBar): ExpBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume });

/** 1D / 4H / 1H swing highs and lows of a market (closed candles), as the chart's Top-down MTF read finds them. */
export async function swingLevels(kind: string, symbol: string): Promise<Array<{ tf: string; high?: number; low?: number }>> {
  const feed = createFeed(kind, symbol);
  if (!feed) return [];
  const grid = new PriceGrid(1);
  const now = Date.now();
  const out: Array<{ tf: string; high?: number; low?: number }> = [];
  for (const [tf, ms, n] of SWING_TFS) {
    try {
      const bars = (await fetchBarsT(feed, ms, grid, n)).filter((b) => b.start + ms <= now).map(toExp);
      const r = analyzeTf(tf, bars);
      if (r) out.push({ tf, high: r.swingHigh, low: r.swingLow });
    } catch {
      /* this timeframe has no history on this feed */
    }
  }
  return out;
}

/** Everything a scanner alert needs for its picture; drawn when the alert is sent. */
export async function scanAlertImage(o: {
  kind: string;
  symbol: string;
  feedLabel?: string;
  tfMs: number;
  bars: readonly FootprintBar[];
  title: string;
  text: string;
  dir?: 1 | -1;
  marks?: readonly ChartMark[];
  zones?: readonly ChartZone[];
}): Promise<string | undefined> {
  const swings = await swingLevels(o.kind, o.symbol).catch(() => []);
  // Chart → Display → "Previous day close": the same line on the picture (the chart's own calculation and session).
  const extra: ChartMark[] = [];
  try {
    const d = JSON.parse(localStorage.getItem('trademax.chartDisplay.v1') ?? '{}') as { pdc?: boolean; tz?: string };
    if (d.pdc) {
      const pdc = previousDayClose(o.bars, d.tz || 'America/New_York');
      if (pdc !== undefined) extra.push({ price: pdc, label: 'PDC', color: 'rgba(255,213,79,0.9)', dash: true });
    }
  } catch {
    /* no display settings */
  }
  return renderScanChart({
    title: o.title,
    symbol: o.symbol,
    feedLabel: o.feedLabel,
    tfMs: o.tfMs,
    dir: o.dir,
    bars: o.bars.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close })),
    marks: [...(o.marks ?? []), ...planMarks(o.text), ...extra],
    zones: o.zones,
    swings,
  });
}

/**
 * The `image` of a scanner alert's market: draws it from the alert text when the alert is sent (undefined without
 * candles). `hit` may carry `dir`, `marks` and `zones` (POI·CISD); every scanner's entry / SL / TP come from the text.
 */
export function marketImage(o: {
  kind: string;
  symbol: string;
  feedLabel?: string;
  tfMs: number;
  bars?: readonly FootprintBar[];
  hit?: { dir?: 1 | -1; marks?: readonly ChartMark[]; zones?: readonly ChartZone[] };
}): ((text: string) => Promise<string | undefined>) | undefined {
  const bars = o.bars;
  if (!bars?.length) return undefined;
  return (text) =>
    scanAlertImage({ kind: o.kind, symbol: o.symbol, feedLabel: o.feedLabel, tfMs: o.tfMs, bars, title: text.length > 120 ? `${text.slice(0, 117)}…` : text, text, dir: o.hit?.dir, marks: o.hit?.marks, zones: o.hit?.zones });
}
