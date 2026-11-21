/**
 * Trade-journal analytics (pure, DOM-free): the numbers behind the Journal dashboard, its calendar, the PDF report
 * and the Excel export. Works on the existing journal entries (src/workflow/journal.ts) plus the optional extras the
 * dashboard stores on them (fees, stop, target, account, custom fields, screenshots).
 *  - Net P&L = pnl − fees (pnl is the gross amount won / lost).
 *  - Day keys are LOCAL calendar dates (YYYY-MM-DD) of the entry time, so the calendar matches the user's clock.
 */
import type { JournalEntry } from '../workflow/journal';

export type CustomValue = string | number | boolean | string[] | null;

/** A journal entry with the dashboard's optional extras (all optional: entries from fills have none of them). */
export interface JEntry extends JournalEntry {
  fees?: number;
  stop?: number;
  target?: number;
  account?: string;
  /** Values of user-defined fields, by field id. */
  custom?: Record<string, CustomValue>;
  /** Screenshots as data URLs (JPEG, resized). */
  images?: string[];
  source?: 'manual' | 'paper' | 'strategy' | 'import' | string;
  /** Point value used for the automatic P&L (money per 1.0 price move per unit). */
  pointValue?: number;
}

export const net = (e: JEntry): number => (Number.isFinite(e.pnl) ? e.pnl : 0) - (Number.isFinite(e.fees ?? 0) ? (e.fees ?? 0) : 0);

/** Local calendar date YYYY-MM-DD. */
export function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
export function monthKey(ts: number): string {
  return dayKey(ts).slice(0, 7);
}

/** Automatic P&L and R from prices (fees not included): (exit − entry) × dir × qty × pointValue; R uses the stop. */
export function autoCalc(e: { side: 'long' | 'short'; qty: number; entry: number; exit: number; stop?: number; pointValue?: number }): { pnl: number; r: number } {
  const dir = e.side === 'long' ? 1 : -1;
  const pv = e.pointValue && e.pointValue > 0 ? e.pointValue : 1;
  const pts = (e.exit - e.entry) * dir;
  const pnl = round2(pts * e.qty * pv);
  const risk = e.stop !== undefined && Number.isFinite(e.stop) ? Math.abs(e.entry - e.stop) : 0;
  const r = risk > 0 ? round4(pts / risk) : 0;
  return { pnl: Number.isFinite(pnl) ? pnl : 0, r: Number.isFinite(r) ? r : 0 };
}

export interface Kpis {
  trades: number;
  wins: number;
  losses: number;
  breakeven: number;
  winRate: number;
  grossWin: number;
  grossLoss: number;
  netPnl: number;
  fees: number;
  profitFactor: number;
  avgWin: number;
  avgLoss: number;
  /** avgWin / |avgLoss|. */
  payoff: number;
  expectancy: number;
  expectancyR: number;
  totalR: number;
  largestWin: number;
  largestLoss: number;
  maxDrawdown: number;
  /** Max drawdown as % of the peak equity above the starting balance (NaN without a balance). */
  maxDrawdownPct: number;
  maxWinStreak: number;
  maxLossStreak: number;
  /** +n = n wins in a row now, −n = n losses. */
  currentStreak: number;
  tradingDays: number;
  greenDays: number;
  redDays: number;
  bestDay?: { day: string; pnl: number };
  worstDay?: { day: string; pnl: number };
  avgHoldMs: number;
}

export function kpis(entries: readonly JEntry[], startBalance = 0): Kpis {
  const es = [...entries].sort((a, b) => a.ts - b.ts);
  let wins = 0, losses = 0, be = 0, gw = 0, gl = 0, fees = 0, totR = 0, lw = 0, ll = 0;
  let eq = startBalance, peak = startBalance, dd = 0, ddPct = 0;
  let curW = 0, curL = 0, maxW = 0, maxL = 0;
  let hold = 0, holdN = 0;
  for (const e of es) {
    const p = net(e);
    fees += e.fees ?? 0;
    totR += Number.isFinite(e.r) ? e.r : 0;
    if (p > 0) {
      wins++;
      gw += p;
      lw = Math.max(lw, p);
      curW++;
      curL = 0;
    } else if (p < 0) {
      losses++;
      gl += -p;
      ll = Math.min(ll, p);
      curL++;
      curW = 0;
    } else be++;
    maxW = Math.max(maxW, curW);
    maxL = Math.max(maxL, curL);
    eq += p;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
    if (startBalance > 0 && peak > 0) ddPct = Math.max(ddPct, (peak - eq) / peak);
    if (e.exitTs && e.exitTs >= e.ts) {
      hold += e.exitTs - e.ts;
      holdN++;
    }
  }
  const n = es.length;
  const days = daily(es);
  let best: Kpis['bestDay'], worst: Kpis['worstDay'];
  for (const d of days) {
    if (!best || d.pnl > best.pnl) best = { day: d.day, pnl: d.pnl };
    if (!worst || d.pnl < worst.pnl) worst = { day: d.day, pnl: d.pnl };
  }
  const avgWin = wins ? gw / wins : 0, avgLoss = losses ? -gl / losses : 0;
  return {
    trades: n,
    wins,
    losses,
    breakeven: be,
    winRate: wins + losses ? wins / (wins + losses) : 0,
    grossWin: round2(gw),
    grossLoss: round2(gl),
    netPnl: round2(gw - gl),
    fees: round2(fees),
    profitFactor: gl > 0 ? gw / gl : gw > 0 ? Infinity : 0,
    avgWin: round2(avgWin),
    avgLoss: round2(avgLoss),
    payoff: avgLoss < 0 ? avgWin / -avgLoss : avgWin > 0 ? Infinity : 0,
    expectancy: n ? round2((gw - gl) / n) : 0,
    expectancyR: n ? round4(totR / n) : 0,
    totalR: round4(totR),
    largestWin: round2(lw),
    largestLoss: round2(ll),
    maxDrawdown: round2(dd),
    maxDrawdownPct: startBalance > 0 ? ddPct * 100 : NaN,
    maxWinStreak: maxW,
    maxLossStreak: maxL,
    currentStreak: curW ? curW : -curL,
    tradingDays: days.length,
    greenDays: days.filter((d) => d.pnl > 0).length,
    redDays: days.filter((d) => d.pnl < 0).length,
    bestDay: best,
    worstDay: worst,
    avgHoldMs: holdN ? hold / holdN : 0,
  };
}

export interface DayStat {
  day: string;
  pnl: number;
  trades: number;
  wins: number;
  losses: number;
  r: number;
  /** Cumulative net P&L at the end of the day. */
  cum: number;
}

/** Per-day totals (local dates), oldest first, with the running cumulative P&L. */
export function daily(entries: readonly JEntry[]): DayStat[] {
  const m = new Map<string, DayStat>();
  for (const e of entries) {
    const k = dayKey(e.ts);
    const d = m.get(k) ?? { day: k, pnl: 0, trades: 0, wins: 0, losses: 0, r: 0, cum: 0 };
    const p = net(e);
    d.pnl += p;
    d.trades++;
    if (p > 0) d.wins++;
    else if (p < 0) d.losses++;
    d.r += Number.isFinite(e.r) ? e.r : 0;
    m.set(k, d);
  }
  const out = [...m.values()].sort((a, b) => a.day.localeCompare(b.day));
  let c = 0;
  for (const d of out) {
    d.pnl = round2(d.pnl);
    d.r = round4(d.r);
    c += d.pnl;
    d.cum = round2(c);
  }
  return out;
}

/** Equity curve point per trade (oldest first) with the drawdown from the running peak. */
export function equity(entries: readonly JEntry[], startBalance = 0): Array<{ ts: number; eq: number; dd: number }> {
  let eq = startBalance, peak = startBalance;
  return [...entries]
    .sort((a, b) => a.ts - b.ts)
    .map((e) => {
      eq += net(e);
      peak = Math.max(peak, eq);
      return { ts: e.exitTs ?? e.ts, eq: round2(eq), dd: round2(eq - peak) };
    });
}

export interface CalDay {
  day: string;
  /** Day of month, or 0 for padding cells. */
  dom: number;
  inMonth: boolean;
  stat?: DayStat;
}
export interface CalWeek {
  days: CalDay[];
  pnl: number;
  trades: number;
}
/** Month grid (weeks start Monday) for year / month (0-based), with weekly totals. */
export function monthGrid(year: number, month: number, days: readonly DayStat[]): { weeks: CalWeek[]; pnl: number; trades: number; green: number; red: number } {
  const by = new Map(days.map((d) => [d.day, d]));
  const first = new Date(year, month, 1);
  const lead = (first.getDay() + 6) % 7; // Monday = 0
  const dim = new Date(year, month + 1, 0).getDate();
  const cells: CalDay[] = [];
  for (let i = 0; i < lead; i++) {
    const d = new Date(year, month, 1 - (lead - i));
    cells.push({ day: dayKey(d.getTime()), dom: d.getDate(), inMonth: false, stat: by.get(dayKey(d.getTime())) });
  }
  for (let i = 1; i <= dim; i++) {
    const k = dayKey(new Date(year, month, i).getTime());
    cells.push({ day: k, dom: i, inMonth: true, stat: by.get(k) });
  }
  for (let extra = 1; cells.length % 7; extra++) {
    const d = new Date(year, month, dim + extra);
    cells.push({ day: dayKey(d.getTime()), dom: d.getDate(), inMonth: false, stat: by.get(dayKey(d.getTime())) });
  }
  const weeks: CalWeek[] = [];
  for (let i = 0; i < cells.length; i += 7) {
    const ds = cells.slice(i, i + 7);
    const inM = ds.filter((c) => c.inMonth && c.stat);
    weeks.push({ days: ds, pnl: round2(inM.reduce((s, c) => s + c.stat!.pnl, 0)), trades: inM.reduce((s, c) => s + c.stat!.trades, 0) });
  }
  const inMonth = cells.filter((c) => c.inMonth && c.stat).map((c) => c.stat!);
  return {
    weeks,
    pnl: round2(inMonth.reduce((s, d) => s + d.pnl, 0)),
    trades: inMonth.reduce((s, d) => s + d.trades, 0),
    green: inMonth.filter((d) => d.pnl > 0).length,
    red: inMonth.filter((d) => d.pnl < 0).length,
  };
}

export interface Group {
  key: string;
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  pnl: number;
  avg: number;
  r: number;
  profitFactor: number;
}
/** Groups by any key (multi-valued keys count the trade in each group; empty → "(none)"). */
export function breakdown(entries: readonly JEntry[], keyOf: (e: JEntry) => string | string[] | undefined): Group[] {
  const m = new Map<string, JEntry[]>();
  for (const e of entries) {
    const k = keyOf(e);
    const ks = Array.isArray(k) ? (k.length ? [...new Set(k)] : ['(none)']) : [k === undefined || k === '' ? '(none)' : k];
    for (const x of ks) {
      const g = m.get(x);
      if (g) g.push(e);
      else m.set(x, [e]);
    }
  }
  return [...m.entries()]
    .map(([key, es]) => {
      let w = 0, l = 0, p = 0, gw = 0, gl = 0, r = 0;
      for (const e of es) {
        const v = net(e);
        p += v;
        r += Number.isFinite(e.r) ? e.r : 0;
        if (v > 0) {
          w++;
          gw += v;
        } else if (v < 0) {
          l++;
          gl -= v;
        }
      }
      return { key, trades: es.length, wins: w, losses: l, winRate: w + l ? w / (w + l) : 0, pnl: round2(p), avg: round2(p / es.length), r: round4(r), profitFactor: gl > 0 ? gw / gl : gw > 0 ? Infinity : 0 };
    })
    .sort((a, b) => b.pnl - a.pnl);
}

export const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const weekdayOf = (ts: number) => WEEKDAYS[(new Date(ts).getDay() + 6) % 7];
export const hourOf = (ts: number) => `${String(new Date(ts).getHours()).padStart(2, '0')}:00`;

/** Session of the entry time in New York time: Asia / London / New York (same split as the ICC tool). */
const nyFmt = typeof Intl !== 'undefined' ? new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }) : undefined;
export function sessionOf(ts: number): 'Asia' | 'London' | 'New York' {
  let hm: number;
  if (nyFmt) {
    const p = nyFmt.formatToParts(new Date(ts));
    hm = (Number(p.find((x) => x.type === 'hour')?.value ?? 0) % 24) * 100 + Number(p.find((x) => x.type === 'minute')?.value ?? 0);
  } else {
    const d = new Date(ts - 5 * 3_600_000);
    hm = d.getUTCHours() * 100 + d.getUTCMinutes();
  }
  return hm >= 300 && hm < 930 ? 'London' : hm >= 930 && hm < 1700 ? 'New York' : 'Asia';
}

/** R-multiple histogram buckets (≤ −3 … ≥ +5, 1R wide). */
export function rHistogram(entries: readonly JEntry[]): Array<{ label: string; count: number }> {
  const edges = [-3, -2, -1, 0, 1, 2, 3, 4, 5];
  const out = [{ label: '≤ −3R', count: 0 }];
  for (let i = 0; i < edges.length - 1; i++) out.push({ label: `${edges[i]}…${edges[i + 1]}R`, count: 0 });
  out.push({ label: '≥ +5R', count: 0 });
  for (const e of entries) {
    const r = Number.isFinite(e.r) ? e.r : 0;
    if (r < -3) out[0].count++;
    else if (r >= 5) out[out.length - 1].count++;
    else out[1 + Math.floor(r) + 3].count++;
  }
  return out;
}

export interface JFilter {
  from?: number;
  to?: number;
  symbol?: string;
  account?: string;
  side?: 'long' | 'short';
  tag?: string;
  result?: 'win' | 'loss' | 'be';
  text?: string;
  /** Custom field id → required value (select / checkbox / multi contains). */
  custom?: Record<string, string>;
}
export function applyFilter(entries: readonly JEntry[], f: JFilter): JEntry[] {
  const q = f.text?.trim().toLowerCase();
  return entries.filter((e) => {
    if (f.from !== undefined && e.ts < f.from) return false;
    if (f.to !== undefined && e.ts > f.to) return false;
    if (f.symbol && e.symbol !== f.symbol) return false;
    if (f.account && (e.account ?? '') !== f.account) return false;
    if (f.side && e.side !== f.side) return false;
    if (f.tag && !e.tags.includes(f.tag)) return false;
    if (f.result) {
      const p = net(e);
      if (f.result === 'win' ? !(p > 0) : f.result === 'loss' ? !(p < 0) : p !== 0) return false;
    }
    if (f.custom)
      for (const [id, want] of Object.entries(f.custom)) {
        if (!want) continue;
        const v = e.custom?.[id];
        const ok = Array.isArray(v) ? v.includes(want) : String(v ?? '') === want;
        if (!ok) return false;
      }
    if (q) {
      const hay = [e.symbol, e.notes, e.tags.join(' '), e.mistakes.join(' '), e.account ?? '', ...Object.values(e.custom ?? {}).map((v) => (Array.isArray(v) ? v.join(' ') : String(v ?? '')))].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

/** Date range presets (local time). */
export function rangeOf(preset: 'today' | 'week' | 'month' | 'quarter' | 'ytd' | 'all', now = Date.now()): { from?: number; to?: number } {
  const d = new Date(now);
  const start = (y: number, m: number, day: number) => new Date(y, m, day).getTime();
  switch (preset) {
    case 'today':
      return { from: start(d.getFullYear(), d.getMonth(), d.getDate()) };
    case 'week': {
      const dow = (d.getDay() + 6) % 7;
      return { from: start(d.getFullYear(), d.getMonth(), d.getDate() - dow) };
    }
    case 'month':
      return { from: start(d.getFullYear(), d.getMonth(), 1) };
    case 'quarter':
      return { from: start(d.getFullYear(), Math.floor(d.getMonth() / 3) * 3, 1) };
    case 'ytd':
      return { from: start(d.getFullYear(), 0, 1) };
    default:
      return {};
  }
}

export const round2 = (x: number) => Math.round(x * 100) / 100;
export const round4 = (x: number) => Math.round(x * 10_000) / 10_000;
