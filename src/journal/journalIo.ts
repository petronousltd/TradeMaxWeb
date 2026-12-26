/**
 * Journal import / export (pure): CSV (with smart column detection for broker exports), JSON backup, and the sheets
 * of the Excel workbook. The PDF report is in report.ts.
 */
import { coerce, FieldDef, fmtValue } from './fields';
import { autoCalc, breakdown, daily, dayKey, JEntry, kpis, net, sessionOf, weekdayOf } from './journalStats';
import type { XSheet } from './xlsx';

// ── CSV ──

/** RFC-4180 CSV parser (quotes, escaped quotes, CRLF / LF, ; or , or tab auto-detected). */
function detectSep(src: string): string {
  const firstLine = src.split(/\r?\n/, 1)[0] ?? '';
  return [',', ';', '\t'].map((s) => [s, firstLine.split(s).length] as const).sort((a, b) => b[1] - a[1])[0][0];
}

export function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, '');
  const sep = detectSep(src);
  const rows: string[][] = [];
  let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else q = false;
      } else cell += c;
    } else if (c === '"') q = true;
    else if (c === sep) {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((x) => x.trim() !== ''));
}

const csvCell = (v: unknown): string => {
  let s = v === null || v === undefined ? '' : Array.isArray(v) ? v.join('|') : String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`; // no spreadsheet formulas from text
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Core columns + one per custom field. */
export function toCsv(entries: readonly JEntry[], fields: readonly FieldDef[]): string {
  const head = ['Date', 'Time', 'Exit time', 'Symbol', 'Side', 'Qty', 'Entry', 'Exit', 'Stop', 'Target', 'Gross P&L', 'Fees', 'Net P&L', 'R', 'Account', 'Grade', 'Tags', 'Mistakes', ...fields.map((f) => f.label), 'Notes', 'Source', 'Id'];
  const lines = [head.map(csvCell).join(',')];
  for (const e of [...entries].sort((a, b) => a.ts - b.ts)) {
    const d = new Date(e.ts);
    lines.push(
      [
        dayKey(e.ts),
        d.toTimeString().slice(0, 5),
        e.exitTs ? new Date(e.exitTs).toISOString() : '',
        e.symbol,
        e.side,
        e.qty,
        e.entry,
        e.exit,
        e.stop ?? '',
        e.target ?? '',
        e.pnl,
        e.fees ?? 0,
        net(e),
        e.r,
        e.account ?? '',
        e.grade,
        e.tags,
        e.mistakes,
        ...fields.map((f) => fmtValue(f, e.custom?.[f.id])),
        e.notes,
        e.source ?? '',
        e.id,
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return lines.join('\r\n') + '\r\n';
}

/** Header aliases (lower-case, non-alphanumerics removed) for broker / platform exports. */
const ALIASES: Record<string, string[]> = {
  date: ['date', 'opendate', 'tradedate', 'entrydate', 'datetime', 'opentime', 'entrytime', 'time', 'timestamp', 'open', 'openedat'],
  time: ['time', 'entrytimeonly'],
  exitTime: ['exittime', 'closetime', 'closedate', 'exitdate', 'closedat'],
  symbol: ['symbol', 'instrument', 'ticker', 'market', 'pair', 'asset', 'contract', 'item'],
  side: ['side', 'direction', 'type', 'action', 'buysell', 'position', 'longshort'],
  qty: ['qty', 'quantity', 'size', 'volume', 'lots', 'contracts', 'units', 'amount'],
  entry: ['entry', 'entryprice', 'openprice', 'priceopen', 'buyprice', 'avgentry', 'avgentryprice', 'price'],
  exit: ['exit', 'exitprice', 'closeprice', 'priceclose', 'sellprice', 'avgexit', 'avgexitprice'],
  stop: ['stop', 'stoploss', 'sl'],
  target: ['target', 'takeprofit', 'tp'],
  pnl: ['pnl', 'grosspnl', 'grosspl', 'netpl', 'profit', 'profitloss', 'pl', 'realizedpnl', 'realisedpnl', 'netprofit', 'netpnl', 'result', 'gain'],
  fees: ['fees', 'commission', 'commissions', 'fee', 'swap', 'costs'],
  r: ['r', 'rmultiple', 'rr'],
  account: ['account', 'accountname', 'accountid'],
  notes: ['notes', 'note', 'comment', 'comments', 'description'],
  tags: ['tags', 'tag', 'labels'],
  grade: ['grade'],
  mistakes: ['mistakes', 'mistake'],
};
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export interface ImportResult {
  entries: JEntry[];
  skipped: number;
  /** Detected column for each core field (header text). */
  mapping: Record<string, string>;
}

/**
 * Parses a number like "1,234.50", "(12.5)", "$-3", "−4", "1.234,56", "4512,25". Dot-thousands without a comma
 * decimal ("1.234") is only read as European when the CSV separator is ';' — otherwise "1.085" is a price.
 */
export function num(s: string | undefined, sep?: string): number {
  if (s === undefined) return NaN;
  let t = s.trim().replace(/[\s$€£¥]/g, '').replace('−', '-');
  if (t === '' || t === '-') return NaN; // an empty cell is "missing", not 0
  let neg = false;
  if (/^\(.*\)$/.test(t)) {
    neg = true;
    t = t.slice(1, -1);
  }
  const euro = sep === ';';
  if (/^-?\d{1,3}(\.\d{3})+,\d+$/.test(t) || (euro && /^-?\d{1,3}(\.\d{3})+$/.test(t))) t = t.replace(/\./g, '').replace(',', '.'); // 1.234,56
  // Lone comma decimal: always with ';', otherwise only when the group can't be US thousands (not 3 digits).
  else if (euro ? /^-?\d+,\d+$/.test(t) : /^-?\d+,(\d{1,2}|\d{4,})$/.test(t)) t = t.replace(',', '.'); // 4512,25
  else t = t.replace(/,/g, '');
  const n = Number(t);
  return neg ? -n : n;
}

/** Parses a date (ISO, "YYYY-MM-DD HH:MM", "DD/MM/YYYY", "MM/DD/YYYY", epoch s / ms). */
export function parseDate(s: string | undefined, time?: string): number {
  if (!s) return NaN;
  const t = s.trim();
  if (/^\d{10}$/.test(t)) return Number(t) * 1000;
  if (/^\d{13}$/.test(t)) return Number(t);
  const ap = /\d\s*([ap])\.?m\.?\s*$/i.exec(/:/.test(t) ? t : (time ?? ''));
  const pm = ap ? /p/i.test(ap[1]) : undefined;
  const h24 = (h: number) => (!h ? 0 : pm === undefined ? h : (h % 12) + (pm ? 12 : 0));
  const m = t.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    let a = Number(m[1]), b = Number(m[2]);
    const y = Number(m[3].length === 2 ? `20${m[3]}` : m[3]);
    // Day first unless that is impossible (e.g. 03/25/2026 → March 25).
    if (b > 12 && a <= 12) [a, b] = [b, a];
    const [hh, mm, ss] = m[4] ? [Number(m[4]), Number(m[5]), Number(m[6] ?? 0)] : time ? time.split(':').map((x) => parseInt(x, 10)).concat(0) : [0, 0, 0];
    return new Date(y, b - 1, a, h24(hh), mm || 0, ss || 0).getTime();
  }
  // Year first with dots / slashes (MetaTrader: 2026.03.25 14:30:05), or with a 12-hour clock.
  const v = t.match(/^(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (v && (pm !== undefined || !/^\d{4}-/.test(t))) {
    const [hh, mm, ss] = v[4] ? [Number(v[4]), Number(v[5]), Number(v[6] ?? 0)] : time ? time.split(':').map((x) => parseInt(x, 10)).concat(0) : [0, 0, 0];
    return new Date(Number(v[1]), Number(v[2]) - 1, Number(v[3]), h24(hh), mm || 0, ss || 0).getTime();
  }
  const iso = Date.parse(time && /^\d{4}-\d{2}-\d{2}$/.test(t) ? `${t}T${time.length === 5 ? `${time}:00` : time}` : t.replace(' ', 'T'));
  return iso;
}

export function importCsv(text: string, fields: readonly FieldDef[], defaults: { pointValue?: number } = {}): ImportResult {
  const rows = parseCsv(text);
  const sep = detectSep(text.replace(/^﻿/, ''));
  if (rows.length < 2) return { entries: [], skipped: 0, mapping: {} };
  const head = rows[0].map(norm);
  const mapping: Record<string, string> = {};
  const col: Record<string, number> = {};
  const taken = new Set<number>();
  for (const key of ['date', 'exitTime', 'time', 'symbol', 'side', 'qty', 'exit', 'entry', 'stop', 'target', 'pnl', 'fees', 'r', 'account', 'notes', 'tags', 'grade', 'mistakes']) {
    const idx = head.findIndex((h, i) => !taken.has(i) && ALIASES[key].includes(h));
    if (idx >= 0) {
      col[key] = idx;
      taken.add(idx);
      mapping[key] = rows[0][idx];
    }
  }
  // Custom fields by label or id.
  const fcol = new Map<string, number>();
  for (const f of fields) {
    const idx = head.findIndex((h, i) => !taken.has(i) && (h === norm(f.label) || h === norm(f.id)));
    if (idx >= 0) {
      fcol.set(f.id, idx);
      taken.add(idx);
    }
  }
  const entries: JEntry[] = [];
  let skipped = 0;
  for (const r of rows.slice(1)) {
    const g = (k: string) => (col[k] !== undefined ? r[col[k]] : undefined);
    const ts = parseDate(g('date'), g('time'));
    const sideRaw = (g('side') ?? '').trim().toLowerCase();
    const side: 'long' | 'short' | undefined = /^(buy|long|b|bot|bought|l)/.test(sideRaw) ? 'long' : /^(sell|short|s|sld|sold)/.test(sideRaw) ? 'short' : undefined;
    const symbol = (g('symbol') ?? '').trim();
    const qty = Math.abs(num(g('qty'), sep));
    const entry = num(g('entry'), sep), exit = num(g('exit'), sep);
    let pnl = num(g('pnl'), sep);
    if (!Number.isFinite(ts) || !symbol) {
      skipped++;
      continue;
    }
    const s = side ?? (Number.isFinite(pnl) && Number.isFinite(entry) && Number.isFinite(exit) && exit !== entry ? (Math.sign(pnl) === Math.sign(exit - entry) ? 'long' : 'short') : 'long');
    const stop = num(g('stop'), sep);
    const calc = Number.isFinite(entry) && Number.isFinite(exit) ? autoCalc({ side: s, qty: Number.isFinite(qty) && qty > 0 ? qty : 1, entry, exit, stop: Number.isFinite(stop) ? stop : undefined, pointValue: defaults.pointValue }) : { pnl: 0, r: 0 };
    if (!Number.isFinite(pnl)) pnl = calc.pnl;
    // A "net" column already has the costs taken off; the journal takes the fees off itself.
    else if (/^net/.test(head[col.pnl] ?? '') && Number.isFinite(num(g('fees'), sep))) pnl += Math.abs(num(g('fees'), sep));
    const rr = num(g('r'), sep);
    const custom: Record<string, ReturnType<typeof coerce>> = {};
    for (const f of fields) if (fcol.has(f.id)) custom[f.id] = coerce(f, r[fcol.get(f.id)!]);
    const exitTs = parseDate(g('exitTime'));
    entries.push({
      id: `imp-${ts.toString(36)}-${entries.length.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      ts,
      exitTs: Number.isFinite(exitTs) ? exitTs : undefined,
      symbol,
      side: s,
      qty: Number.isFinite(qty) && qty > 0 ? qty : 1,
      entry: Number.isFinite(entry) ? entry : 0,
      exit: Number.isFinite(exit) ? exit : 0,
      stop: Number.isFinite(stop) ? stop : undefined,
      target: Number.isFinite(num(g('target'), sep)) ? num(g('target'), sep) : undefined,
      pnl,
      fees: Number.isFinite(num(g('fees'), sep)) ? Math.abs(num(g('fees'), sep)) : 0,
      r: Number.isFinite(rr) ? rr : calc.r,
      account: g('account')?.trim() || undefined,
      tags: (g('tags') ?? '').split(/[|;,]/).map((x) => x.trim()).filter(Boolean),
      grade: (/^[ABC]$/i.test((g('grade') ?? '').trim()) ? (g('grade') ?? '').trim().toUpperCase() : 'B') as JEntry['grade'],
      notes: g('notes') ?? '',
      mistakes: (g('mistakes') ?? '').split(/[|;,]/).map((x) => x.trim()).filter(Boolean),
      custom,
      source: 'import',
    });
  }
  return { entries, skipped, mapping };
}

// ── JSON backup ──

export interface Backup {
  app: 'TradeMax journal';
  version: 1;
  exportedAt: string;
  fields: FieldDef[];
  entries: JEntry[];
  reviews: unknown[];
}
export function toBackup(entries: readonly JEntry[], fields: readonly FieldDef[], reviews: readonly unknown[]): string {
  const b: Backup = { app: 'TradeMax journal', version: 1, exportedAt: new Date().toISOString(), fields: [...fields], entries: [...entries], reviews: [...reviews] };
  return JSON.stringify(b, null, 1);
}
export function parseBackup(text: string): Backup | undefined {
  try {
    const b = JSON.parse(text) as Partial<Backup>;
    if (b?.app !== 'TradeMax journal' || !Array.isArray(b.entries)) return undefined;
    const entries = b.entries.filter((e): e is JEntry => !!e && typeof e === 'object' && typeof (e as JEntry).id === 'string' && Number.isFinite((e as JEntry).ts) && typeof (e as JEntry).symbol === 'string');
    return { app: 'TradeMax journal', version: 1, exportedAt: String(b.exportedAt ?? ''), fields: Array.isArray(b.fields) ? b.fields : [], entries, reviews: Array.isArray(b.reviews) ? b.reviews : [] };
  } catch {
    return undefined;
  }
}

// ── Excel workbook sheets ──

export function workbookSheets(entries: readonly JEntry[], fields: readonly FieldDef[], opts: { startBalance?: number; currency?: string } = {}): XSheet[] {
  const es = [...entries].sort((a, b) => a.ts - b.ts);
  const k = kpis(es, opts.startBalance ?? 0);
  const days = daily(es);
  const trades: XSheet = {
    name: 'Trades',
    columns: [
      { header: 'Open', type: 'date', width: 17 },
      { header: 'Close', type: 'date', width: 17 },
      { header: 'Symbol', width: 12 },
      { header: 'Side', width: 7 },
      { header: 'Qty', type: 'number', width: 8 },
      { header: 'Entry', type: 'number', width: 11 },
      { header: 'Exit', type: 'number', width: 11 },
      { header: 'Stop', type: 'number', width: 11 },
      { header: 'Target', type: 'number', width: 11 },
      { header: 'Gross P&L', type: 'money', width: 12 },
      { header: 'Fees', type: 'money', width: 9 },
      { header: 'Net P&L', type: 'money', width: 12 },
      { header: 'R', type: 'number', width: 7 },
      { header: 'Session', width: 10 },
      { header: 'Account', width: 12 },
      { header: 'Grade', width: 7 },
      { header: 'Tags', width: 18 },
      { header: 'Mistakes', width: 18 },
      ...fields.map((f) => ({ header: f.label, type: (f.type === 'number' || f.type === 'rating' ? 'number' : 'text') as 'number' | 'text', width: f.type === 'longtext' ? 36 : 14 })),
      { header: 'Notes', width: 40 },
    ],
    rows: es.map((e) => [
      new Date(e.ts),
      e.exitTs ? new Date(e.exitTs) : null,
      e.symbol,
      e.side,
      e.qty,
      e.entry,
      e.exit,
      e.stop ?? null,
      e.target ?? null,
      e.pnl,
      e.fees ?? 0,
      net(e),
      e.r,
      sessionOf(e.ts),
      e.account ?? '',
      e.grade,
      e.tags.join(', '),
      e.mistakes.join(', '),
      ...fields.map((f) => {
        const v = e.custom?.[f.id];
        return f.type === 'number' || f.type === 'rating' ? (typeof v === 'number' ? v : null) : fmtValue(f, v);
      }),
      e.notes,
    ]),
  };
  const dailySheet: XSheet = {
    name: 'Daily',
    columns: [
      { header: 'Date', width: 12 },
      { header: 'Weekday', width: 9 },
      { header: 'Trades', type: 'int' },
      { header: 'Wins', type: 'int' },
      { header: 'Losses', type: 'int' },
      { header: 'Net P&L', type: 'money', width: 12 },
      { header: 'R', type: 'number' },
      { header: 'Cumulative', type: 'money', width: 13 },
    ],
    rows: days.map((d) => [d.day, weekdayOf(new Date(`${d.day}T12:00`).getTime()), d.trades, d.wins, d.losses, d.pnl, d.r, d.cum]),
  };
  const months = new Map<string, { pnl: number; trades: number; wins: number; losses: number; days: number }>();
  for (const d of days) {
    const m = months.get(d.day.slice(0, 7)) ?? { pnl: 0, trades: 0, wins: 0, losses: 0, days: 0 };
    m.pnl += d.pnl;
    m.trades += d.trades;
    m.wins += d.wins;
    m.losses += d.losses;
    m.days++;
    months.set(d.day.slice(0, 7), m);
  }
  const monthly: XSheet = {
    name: 'Monthly',
    columns: [{ header: 'Month', width: 10 }, { header: 'Trading days', type: 'int' }, { header: 'Trades', type: 'int' }, { header: 'Win rate', type: 'percent' }, { header: 'Net P&L', type: 'money', width: 13 }],
    rows: [...months.entries()].map(([m, v]) => [m, v.days, v.trades, v.wins + v.losses ? v.wins / (v.wins + v.losses) : 0, Math.round(v.pnl * 100) / 100]),
  };
  const summary: XSheet = {
    name: 'Summary',
    columns: [{ header: 'Metric', width: 26 }, { header: 'Value', type: 'number', width: 16 }],
    rows: [
      ['Trades', k.trades],
      ['Wins', k.wins],
      ['Losses', k.losses],
      ['Win rate %', Math.round(k.winRate * 1000) / 10],
      [`Net P&L${opts.currency ? ` (${opts.currency})` : ''}`, k.netPnl],
      ['Gross profit', k.grossWin],
      ['Gross loss', -k.grossLoss],
      ['Fees', k.fees],
      ['Profit factor', Number.isFinite(k.profitFactor) ? Math.round(k.profitFactor * 100) / 100 : null],
      ['Average win', k.avgWin],
      ['Average loss', k.avgLoss],
      ['Expectancy per trade', k.expectancy],
      ['Expectancy (R)', k.expectancyR],
      ['Total R', k.totalR],
      ['Largest win', k.largestWin],
      ['Largest loss', k.largestLoss],
      ['Max drawdown', -k.maxDrawdown],
      ['Max win streak', k.maxWinStreak],
      ['Max loss streak', k.maxLossStreak],
      ['Trading days', k.tradingDays],
      ['Green days', k.greenDays],
      ['Red days', k.redDays],
    ],
  };
  const groupSheet = (name: string, keyOf: (e: JEntry) => string | string[] | undefined): XSheet => ({
    name,
    columns: [{ header: name.replace(/^By /, ''), width: 18 }, { header: 'Trades', type: 'int' }, { header: 'Win rate', type: 'percent' }, { header: 'Net P&L', type: 'money', width: 13 }, { header: 'Avg', type: 'money' }, { header: 'R', type: 'number' }, { header: 'Profit factor', type: 'number' }],
    rows: breakdown(es, keyOf).map((g) => [g.key, g.trades, g.winRate, g.pnl, g.avg, g.r, Number.isFinite(g.profitFactor) ? Math.round(g.profitFactor * 100) / 100 : null]),
  });
  const setup = fields.find((f) => f.id === 'setup');
  return [
    summary,
    trades,
    dailySheet,
    monthly,
    groupSheet('By symbol', (e) => e.symbol),
    ...(setup ? [groupSheet('By setup', (e) => (e.custom?.setup as string | undefined) ?? undefined)] : []),
    groupSheet('By weekday', (e) => weekdayOf(e.ts)),
    groupSheet('By session', (e) => sessionOf(e.ts)),
  ];
}
