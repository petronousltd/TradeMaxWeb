/**
 * Scanner rows for the chart tools of src/ui/toolkitScansMount.ts, from their engines' own output:
 *  - `scanTrades`: a tool's trade list → ScanTrades for `tradesScanHit` (in trade › limit waiting › just closed).
 *  - `eventsHit`: a tool that only marks things → its newest event. These rows carry no LONG / SHORT, since the tool
 *    gives no entry; which way the event points is in `tags` ('up' / 'down') for the "Show" filter.
 *  - `fivePanelEvents`, `orochiEvents`: when a reading of those two tools changes.
 * Closed bars only. Pure and DOM-free.
 */
import type { Bar, Exit } from './barTools';
import type { ScanHit } from './crtIrlScan';
import type { FpParams, FpResult } from './fiveForces';
import type { OrochiResult } from './orochi';
import { pctStats, type PctTrade, signedPct } from './pctTrades';
import { keyNum, scanPx } from './scanPlanLine';
import type { ScanTrade } from './tradeScan';

/** Bars an event or a signal counts as new: 3, or 15 minutes on faster charts. */
export const freshBars = (tfMs: number): number => Math.max(3, Math.ceil(900_000 / tfMs));

type EngineTrade = Exit & { i: number; dir: 1 | -1; entry: number; stop: number };
export function scanTrades<T extends EngineTrade>(b: readonly Bar[], list: readonly T[], target: (t: T) => number | undefined, note?: (t: T) => string): ScanTrade[] {
  return list.map((t) => ({
    t: b[t.i].t,
    dir: t.dir,
    entry: t.entry,
    stop: t.stop,
    target: target(t),
    filled: true,
    how: t.exitI === undefined ? undefined : t.timed || t.win === undefined ? closeKind(t.r ?? 0) : t.win ? 'target' : 'stop',
    exitT: t.exitI === undefined ? undefined : b[t.exitI].t,
    r: t.r,
    note: note?.(t),
  }));
}
/** A trade that ended by a rule and not at its stop or target. */
export const closeKind = (r: number): 'win' | 'loss' | 'even' => (r > 0 ? 'win' : r < 0 ? 'loss' : 'even');

export interface ToolEvent {
  i: number;
  /** Which way it points; undefined = neither. */
  up?: boolean;
  text: string;
  /** Prices to mark on the alert picture. */
  marks?: Array<{ price: number; label: string }>;
  zone?: { top: number; bot: number; label: string };
}
export interface EventRow {
  /** Levels cell. */
  lines: string[];
  record: string;
  /** Shown while no event is new, e.g. the tool's current target; it does not alert. */
  idle?: { stage: string; key: string; up?: boolean; marks?: ToolEvent['marks'] };
}
/** The newest events as a row. New (see `freshBars`) = live; older ones stay listed without alerting. */
export function eventsHit(b: readonly Bar[], tfMs: number, events: readonly ToolEvent[], row: EventRow): ScanHit {
  const li = b.length - 1;
  const at = events.reduce((m, e) => Math.max(m, e.i), -1);
  const last = events.filter((e) => e.i === at).slice(-3);
  const price = b[li].c;
  const base = { lines: row.lines, record: row.record, recordSub: '', price };
  const fresh = at >= 0 && li - at < freshBars(tfMs);
  const toMarks = (m: ToolEvent['marks'], t?: number) => m?.filter((x) => Number.isFinite(x.price)).map((x) => ({ ...x, color: '#e8ecf4', t }));
  if (!fresh && row.idle) return { ...base, stage: row.idle.stage, rank: 3, key: row.idle.key, tags: ['idle', ...(row.idle.up === undefined ? [] : [row.idle.up ? 'up' : 'down'])], marks: toMarks(row.idle.marks) };
  if (at < 0) return { ...base, stage: 'nothing yet', rank: 0, key: '' };
  const t = b[at].t;
  const text = [...new Set(last.map((e) => e.text))].join(' + ');
  const tags = [...new Set(last.flatMap((e) => (e.up === undefined ? [] : [e.up ? 'up' : 'down'])))];
  if (fresh) tags.push('new');
  return {
    ...base,
    stage: `signal · ${text}`,
    rank: fresh ? 4 : 1,
    at: t,
    key: `${t}|${text}`,
    tags,
    marks: toMarks(last.flatMap((e) => e.marks ?? []), t),
    zones: last.flatMap((e) => (e.zone ? [{ ...e.zone, color: e.up ? '#26a69a' : '#ef5350', t }] : [])),
  };
}

/** Bars on which the RSI entered its hot or cold area, or the ATR became compressed or expanding. */
export function fivePanelEvents(r: FpResult, p: Pick<FpParams, 'hot' | 'cold' | 'ratio'>): ToolEvent[] {
  const out: ToolEvent[] = [];
  const heat = (k: number) => (k < p.ratio ? 'volatility compressed' : k > 1 / p.ratio ? 'volatility expanding' : '');
  const mood = (v: number) => (v >= p.hot ? 'RSI overbought' : v <= p.cold ? 'RSI oversold' : '');
  for (let i = 1; i < r.rsi.length; i++) {
    const m = mood(r.rsi[i]), h = heat(r.heat[i]);
    if (m && m !== mood(r.rsi[i - 1]) && Number.isFinite(r.rsi[i - 1])) out.push({ i, up: r.rsi[i] >= p.hot, text: m });
    if (h && h !== heat(r.heat[i - 1]) && Number.isFinite(r.heat[i - 1])) out.push({ i, text: h });
  }
  return out;
}

/** The first bar of the current day that trades at each of the previous day's levels, and naked POCs reached that day. */
export function orochiEvents(b: readonly Bar[], r: OrochiResult): ToolEvent[] {
  const day = r.days[r.days.length - 1], prev = r.days[r.days.length - 2]?.levels;
  if (!day) return [];
  const out: ToolEvent[] = [];
  for (const [name, p] of prev ? ([['previous POC', prev.poc], ['previous VAH', prev.vah], ['previous VAL', prev.val]] as const) : []) {
    for (let i = day.from; i < b.length; i++)
      if (b[i].l <= p && b[i].h >= p) {
        out.push({ i, text: `at the ${name} ${scanPx(p)}`, marks: [{ price: p, label: name }] });
        break;
      }
  }
  // The newest naked POC is the previous day's own POC, already listed above.
  for (const q of r.naked) if (q.hit !== undefined && q.hit >= day.from && q.p !== prev?.poc) out.push({ i: q.hit, text: `naked POC ${scanPx(q.p)} reached`, marks: [{ price: q.p, label: 'naked POC' }] });
  return out;
}

/** Strategies without a stop: the row carries prices and % instead of a plan with R. */
export function pctHit(b: readonly Bar[], list: readonly PctTrade[], tfMs: number, words: { waits: string; sells: string }): ScanHit {
  const li = b.length - 1, st = pctStats(list), t = list[list.length - 1];
  const base = { price: b[li].c, record: st.closed ? `${st.winRate.toFixed(0)}% win · ${st.closed} trades` : 'no closed trades', recordSub: st.closed ? `avg ${signedPct(st.avg)} · worst ${signedPct(st.worst)}` : '' };
  const fresh = (i: number) => li - i < freshBars(tfMs);
  if (!t || (t.exitI !== undefined && !fresh(t.exitI))) return { ...base, stage: words.waits, rank: 0, lines: t ? [`last trade ${signedPct(t.pct!)}`] : [], key: '' };
  const at = b[t.i].t, open = t.exitI === undefined;
  return {
    ...base,
    stage: open ? 'in trade' : `${t.pct! > 0 ? 'won' : t.pct! < 0 ? 'lost' : 'closed at break-even'} ${signedPct(t.pct!)}`,
    rank: open ? 7 : 4,
    dir: 1,
    at,
    lines: [`entry ${scanPx(t.entry)} · no stop`, open ? `${signedPct((b[li].c / t.entry - 1) * 100)} now · ${words.sells}` : `sold at ${scanPx(t.exit!)}`],
    key: `${at}|1|${keyNum(t.entry)}|${open ? 'open' : 'closed'}`,
    tags: open && fresh(t.i) ? ['new'] : undefined,
    marks: [{ price: t.entry, label: 'Entry', color: '#e8ecf4', t: at }],
  };
}

export const targetKey = (from: number, p: number): string => `target|${from}|${keyNum(p)}`;
