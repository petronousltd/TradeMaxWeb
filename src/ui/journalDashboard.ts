/**
 * Trading Journal dashboard (Home / Trade → Journal, Ctrl+J): a full-screen journal over the existing trade journal
 * store (IndexedDB "trademax-journal", src/workflow/journal.ts — paper and strategy round trips land there
 * automatically) with:
 *  - Overview: KPI cards, equity curve with drawdown, daily P&L, recent trades, best setups.
 *  - Calendar: month grid with weekly totals and a year heat-map; a day opens its trades and the day's journal note.
 *  - Trades: sortable table (core + chosen custom columns), bulk delete.
 *  - Analytics: breakdowns by setup / symbol / weekday / hour / session / side / grade / tags / mistakes / any
 *    custom field, and the R-multiple distribution.
 *  - Entry form built from user-defined fields (src/journal/fields.ts), live P&L / R, screenshots (paste / drop).
 *  - Export: PDF report, Excel workbook, CSV, JSON backup. Import: CSV (broker exports) and JSON backups.
 * Everything rendered from user / file data is escaped.
 */
import type { OrderflowApp } from '../app';
import { canvasSnapshot, CHANNEL, collectContext, JournalContext, prefillFrom, publishContext, readContext, requestSnapshot } from '../journal/context';
import { coerce, DEFAULT_FIELDS, FIELD_TYPES, FieldDef, FIELDS_KEY, fmtValue, groupKey, sanitizeFields } from '../journal/fields';
import { importCsv, parseBackup, toBackup, toCsv, workbookSheets } from '../journal/journalIo';
import { applyFilter, autoCalc, breakdown, daily, dayKey, equity, hourOf, JEntry, JFilter, kpis, monthGrid, net, rangeOf, rHistogram, sessionOf, WEEKDAYS, weekdayOf } from '../journal/journalStats';
import { buildJournalPdf } from '../journal/report';
import { buildXlsx } from '../journal/xlsx';
import { COMMON_MISTAKES, createJournalStore, Grade, SessionReview, TradeJournal } from '../workflow/journal';
import './journalDashboard.css';

type Preset = 'today' | 'week' | 'month' | 'quarter' | 'ytd' | 'all' | 'custom';
type Tab = 'overview' | 'calendar' | 'trades' | 'analytics';
interface Prefs {
  preset: Preset;
  from: string;
  to: string;
  tab: Tab;
  calY: number;
  calM: number;
  calView: 'month' | 'year';
  f: { symbol: string; account: string; side: '' | 'long' | 'short'; result: '' | 'win' | 'loss' | 'be'; text: string; custom: Record<string, string> };
  sortKey: string;
  sortDir: 1 | -1;
  currency: string;
  startBalance: number;
  pointValues: Record<string, number>;
  /** Fees last used per symbol (pre-filled on the next trade). */
  feesBySymbol: Record<string, number>;
  /** Attach a chart snapshot to new trades automatically. */
  autoSnap: boolean;
  /** Fill new trades from the open position / Long-Short drawing / chart. */
  autoFill: boolean;
  lastSetup: string;
}
const PREFS_KEY = 'trademax.journal.ui.v1';
const now0 = new Date();
const DEF_PREFS: Prefs = {
  preset: 'month',
  from: '',
  to: '',
  tab: 'overview',
  calY: now0.getFullYear(),
  calM: now0.getMonth(),
  calView: 'month',
  f: { symbol: '', account: '', side: '', result: '', text: '', custom: {} },
  sortKey: 'ts',
  sortDir: -1,
  currency: '$',
  startBalance: 0,
  pointValues: {},
  feesBySymbol: {},
  autoSnap: true,
  autoFill: true,
  lastSetup: '',
};

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const GRADES: Grade[] = ['A', 'B', 'C'];
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Point value guess for a symbol (money per 1.0 price move per lot / unit) — the user can override it. */
export function guessPointValue(symbol: string): number {
  const s = symbol.toUpperCase().replace(/^FRX|[^A-Z0-9]/g, '');
  if (/XAU/.test(s)) return 100;
  if (/XAG/.test(s)) return 5000;
  if (/^MNQ|^NQ/.test(s)) return /^MNQ/.test(s) ? 2 : 20;
  if (/^MES|^ES/.test(s)) return /^MES/.test(s) ? 5 : 50;
  if (/^MGC/.test(s)) return 10;
  if (/^GC/.test(s)) return 100;
  if (/^[A-Z]{6}$/.test(s) && !/USDT$|BTC|ETH/.test(s)) return 100_000;
  return 1;
}

interface DrawingsLike {
  objs: ReadonlyArray<{ kind: string; pts: ReadonlyArray<{ t: number; p: number }>; pos?: { qty?: number } }>;
  symbol?: string;
}

/**
 * Mounts the journal. In the main window pass `app` (+ `drawings`) for auto-fill; a detached journal window passes
 * `standalone: true` and reads the context the main window publishes.
 */
export function mountJournalDashboard(ctx: { app?: OrderflowApp; drawings?: DrawingsLike; standalone?: boolean }): { open: () => void } {
  const { app, drawings, standalone = false } = ctx;
  const readPrefs = (): Prefs => {
    try {
      const raw = JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') as Partial<Prefs>;
      return { ...DEF_PREFS, ...raw, f: { ...DEF_PREFS.f, ...(raw.f ?? {}), custom: { ...(raw.f?.custom ?? {}) } }, pointValues: { ...(raw.pointValues ?? {}) }, feesBySymbol: { ...(raw.feesBySymbol ?? {}) } };
    } catch {
      return { ...DEF_PREFS, f: { ...DEF_PREFS.f, custom: {} }, pointValues: {}, feesBySymbol: {} };
    }
  };
  const P: Prefs = readPrefs();
  // ── Live context (auto-fill) and cross-window sync ──
  const chartCanvas = () => document.getElementById('chart') as HTMLCanvasElement | null;
  const ctxNow = (): JournalContext | undefined => (app ? collectContext(app as unknown as Parameters<typeof collectContext>[0], drawings) : readContext());
  const snapshot = async (): Promise<string | undefined> => (app ? canvasSnapshot(chartCanvas()) : requestSnapshot());
  if (app && !standalone) publishContext(() => collectContext(app as unknown as Parameters<typeof collectContext>[0], drawings), () => canvasSnapshot(chartCanvas()));
  const bc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(CHANNEL) : undefined;
  /** Tell the other journal window(s) to reload. */
  const changed = (what: 'entries' | 'fields' | 'prefs' = 'entries') => bc?.postMessage({ type: 'changed', what });
  const savePrefs = () => {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(P));
    } catch {
      /* storage unavailable */
    }
  };
  let fields: FieldDef[] = (() => {
    try {
      return sanitizeFields(JSON.parse(localStorage.getItem(FIELDS_KEY) ?? 'null'));
    } catch {
      return sanitizeFields(null);
    }
  })();
  const saveFields = () => {
    try {
      localStorage.setItem(FIELDS_KEY, JSON.stringify(fields));
    } catch {
      /* storage unavailable */
    }
    changed('fields');
  };

  let J: TradeJournal | undefined;
  let loading: Promise<void> | undefined;
  const load = () =>
    (loading = TradeJournal.open(createJournalStore(), { dayKey, onError: (e) => toast(`Journal storage error: ${String((e as Error)?.message ?? e).slice(0, 80)}`) }).then((j) => {
      J = j;
    }));
  const all = (): JEntry[] => (J ? (J.list() as JEntry[]) : []);
  const reviews = (): SessionReview[] => J?.reviews() ?? [];

  // ── DOM ──
  const root = document.createElement('div');
  root.className = 'jd';
  root.hidden = true;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', 'Trading journal');
  document.body.append(root);
  let selected = new Set<string>();
  let showRows = 200;

  const money = (v: number, sign = false) => {
    if (!Number.isFinite(v)) return '–';
    const s = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return `${v < 0 ? '−' : sign && v > 0 ? '+' : ''}${esc(P.currency)}${s}`;
  };
  const cls = (v: number) => (v > 0 ? 'jd-up' : v < 0 ? 'jd-dn' : 'jd-mute');
  const fmtR = (r: number) => (Number.isFinite(r) ? `${r > 0 ? '+' : ''}${r.toFixed(2)}R` : '–');
  const fmtDate = (ts: number) => new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const fmtTime = (ts: number) => new Date(ts).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
  const localInput = (ts?: number) => {
    if (!ts || !Number.isFinite(ts)) return '';
    const d = new Date(ts);
    return `${dayKey(ts)}T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  const dur = (ms: number) => {
    const m = Math.round(ms / 60_000);
    return m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
  };

  const range = (): { from?: number; to?: number } => {
    if (P.preset !== 'custom') return rangeOf(P.preset);
    const from = P.from ? new Date(`${P.from}T00:00`).getTime() : undefined;
    const to = P.to ? new Date(`${P.to}T23:59:59.999`).getTime() : undefined;
    return { from, to };
  };
  const filter = (): JFilter => ({ ...range(), symbol: P.f.symbol || undefined, account: P.f.account || undefined, side: P.f.side || undefined, result: P.f.result || undefined, text: P.f.text || undefined, custom: P.f.custom });
  const view = () => applyFilter(all(), filter());
  const rangeLabel = () => {
    const r = range();
    if (P.preset === 'all') return 'All time';
    return `${r.from ? fmtDate(r.from) : 'Start'} – ${r.to ? fmtDate(r.to) : 'Today'}`;
  };

  // ── Shell ──
  const shell = () => {
    const es = all();
    const symbols = [...new Set(es.map((e) => e.symbol).filter(Boolean))].sort();
    const accounts = [...new Set(es.map((e) => e.account ?? '').filter(Boolean))].sort();
    const selFields = fields.filter((f) => f.type === 'select' && f.groupable).slice(0, 3);
    const chip = (id: Preset, label: string) => `<button class="jd-chip ${P.preset === id ? 'on' : ''}" data-preset="${id}">${label}</button>`;
    const opt = (v: string, label: string, cur: string) => `<option value="${esc(v)}" ${v === cur ? 'selected' : ''}>${esc(label)}</option>`;
    root.innerHTML = `
<div class="jd-top">
  <div class="jd-brand">📒 Trading <b>Journal</b></div>
  <div class="jd-chips">${chip('today', 'Today')}${chip('week', 'Week')}${chip('month', 'Month')}${chip('quarter', 'Quarter')}${chip('ytd', 'YTD')}${chip('all', 'All')}${chip('custom', 'Custom')}</div>
  ${P.preset === 'custom' ? `<input type="date" data-k="from" value="${esc(P.from)}"><span class="jd-mute">→</span><input type="date" data-k="to" value="${esc(P.to)}">` : ''}
  <div class="jd-spacer"></div>
  <button class="jd-btn primary" data-act="new" title="New trade (N)">＋ New trade</button>
  <button class="jd-btn" data-act="import" title="Import CSV or a JSON backup">⇪ Import</button>
  <button class="jd-btn" data-act="export" title="PDF report, Excel, CSV, JSON backup">⇩ Export ▾</button>
  <button class="jd-btn icon" data-act="fields" title="Customise the fields you record">⚙ Fields</button>
  <button class="jd-btn icon" data-act="settings" title="Currency, starting balance, auto-fill">⋯</button>
  ${standalone ? '' : '<button class="jd-btn icon" data-act="popout" title="Open the journal in its own window">⧉ Pop out</button>'}
  <button class="jd-btn icon" data-act="close" title="${standalone ? 'Close this window' : 'Close (Esc)'}">✕</button>
</div>
<div class="jd-filters">
  <input class="jd-search" type="search" placeholder="Search notes, tags, symbols…" data-k="text" value="${esc(P.f.text)}">
  <select data-k="symbol">${opt('', 'All symbols', P.f.symbol)}${symbols.map((s) => opt(s, s, P.f.symbol)).join('')}</select>
  ${accounts.length ? `<select data-k="account">${opt('', 'All accounts', P.f.account)}${accounts.map((s) => opt(s, s, P.f.account)).join('')}</select>` : ''}
  <select data-k="side">${opt('', 'Long & short', P.f.side)}${opt('long', 'Long', P.f.side)}${opt('short', 'Short', P.f.side)}</select>
  <select data-k="result">${opt('', 'All results', P.f.result)}${opt('win', 'Winners', P.f.result)}${opt('loss', 'Losers', P.f.result)}${opt('be', 'Break-even', P.f.result)}</select>
  ${selFields.map((f) => `<select data-cf="${esc(f.id)}">${opt('', `${f.label}: all`, P.f.custom[f.id] ?? '')}${(f.options ?? []).map((o) => opt(o, o, P.f.custom[f.id] ?? '')).join('')}</select>`).join('')}
  <span class="jd-mute" style="margin-left:auto">${esc(rangeLabel())}</span>
</div>
<div class="jd-tabs">${(['overview', 'calendar', 'trades', 'analytics'] as Tab[]).map((t) => `<button class="jd-tab ${P.tab === t ? 'on' : ''}" data-tab="${t}">${t[0].toUpperCase() + t.slice(1)}</button>`).join('')}</div>
<div class="jd-body" id="jdBody"></div>`;
    body();
  };
  const bodyEl = () => root.querySelector<HTMLElement>('#jdBody')!;
  const body = () => {
    const el = bodyEl();
    if (!el) return;
    if (!J) {
      el.innerHTML = '<div class="jd-empty"><b>Loading your journal…</b></div>';
      return;
    }
    el.innerHTML = P.tab === 'overview' ? overview() : P.tab === 'calendar' ? calendar() : P.tab === 'trades' ? tradesTab() : analytics();
  };

  // ── Charts (SVG) ──
  const equitySvg = (es: JEntry[]) => {
    const pts = equity(es, 0);
    if (!pts.length) return '';
    const W = 1000, H = 220, pad = 8;
    const vals = [0, ...pts.map((p) => p.eq)];
    const lo = Math.min(...vals), hi = Math.max(...vals), span = hi - lo || 1;
    const X = (i: number) => pad + (i / pts.length) * (W - 2 * pad);
    const Y = (v: number) => H - pad - ((v - lo) / span) * (H - 2 * pad);
    let peak = 0;
    const eqPts = [`${X(0)},${Y(0)}`, ...pts.map((p, i) => `${X(i + 1)},${Y(p.eq)}`)];
    const peakPts = [`${X(0)},${Y(0)}`, ...pts.map((p, i) => ((peak = Math.max(peak, p.eq)), `${X(i + 1)},${Y(peak)}`))];
    const dd = [...peakPts, ...[...eqPts].reverse()].join(' ');
    const up = pts[pts.length - 1].eq >= 0;
    const c = up ? '#22c55e' : '#ef4444';
    return `<svg class="jd-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Equity curve">
<defs><linearGradient id="jdg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${c}" stop-opacity=".28"/><stop offset="1" stop-color="${c}" stop-opacity="0"/></linearGradient></defs>
<line x1="0" x2="${W}" y1="${Y(0)}" y2="${Y(0)}" stroke="rgba(255,255,255,.15)" stroke-dasharray="4 4" vector-effect="non-scaling-stroke"/>
<polygon points="${dd}" fill="rgba(239,68,68,.16)"/>
<polygon points="${eqPts.join(' ')} ${X(pts.length)},${Y(lo)} ${X(0)},${Y(lo)}" fill="url(#jdg)"/>
<polyline points="${eqPts.join(' ')}" fill="none" stroke="${c}" stroke-width="2.2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/></svg>
<div class="jd-mute" style="display:flex;justify-content:space-between;font-size:11px"><span>High ${money(hi)}</span><span>Low ${money(lo)}</span></div>`;
  };
  const barsSvg = (vals: Array<{ v: number; label: string }>) => {
    if (!vals.length) return '';
    const W = 1000, H = 180, mid = H / 2;
    const mx = Math.max(...vals.map((x) => Math.abs(x.v)), 1);
    const bw = (W - 10) / vals.length;
    return `<svg class="jd-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
<line x1="0" x2="${W}" y1="${mid}" y2="${mid}" stroke="rgba(255,255,255,.12)" vector-effect="non-scaling-stroke"/>
${vals
  .map((x, i) => {
    const h = (Math.abs(x.v) / mx) * (mid - 6);
    return `<rect x="${5 + i * bw + bw * 0.12}" y="${x.v >= 0 ? mid - h : mid}" width="${Math.max(1, bw * 0.76)}" height="${Math.max(0.8, h)}" rx="2" fill="${x.v >= 0 ? '#22c55e' : '#ef4444'}"><title>${esc(x.label)}: ${money(x.v)}</title></rect>`;
  })
  .join('')}</svg>`;
  };
  const groupTable = (rows: ReturnType<typeof breakdown>) => {
    if (!rows.length) return '<div class="jd-empty">No data.</div>';
    const mx = Math.max(...rows.map((r) => Math.abs(r.pnl)), 1);
    return `<table class="jd-table"><thead><tr><th></th><th class="num">Trades</th><th class="num">Win %</th><th class="num">Net</th><th></th></tr></thead><tbody>${rows
      .map(
        (r) =>
          `<tr><td title="${esc(r.key)}">${esc(r.key)}</td><td class="num">${r.trades}</td><td class="num">${(r.winRate * 100).toFixed(0)}%</td><td class="num ${cls(r.pnl)}"><b>${money(r.pnl, true)}</b></td><td style="width:90px"><div class="jd-bar"><i style="width:${((Math.abs(r.pnl) / mx) * 100).toFixed(1)}%;background:${r.pnl >= 0 ? '#22c55e' : '#ef4444'}"></i></div></td></tr>`,
      )
      .join('')}</tbody></table>`;
  };
  const emptyState = () =>
    `<div class="jd-empty" style="padding:80px 10px"><b>Your journal is empty</b>Record your first trade, or import a CSV from your broker. Paper and strategy trades are recorded here automatically.<div style="margin-top:16px;display:flex;gap:8px;justify-content:center"><button class="jd-btn primary" data-act="new">＋ New trade</button><button class="jd-btn" data-act="import">⇪ Import CSV</button></div></div>`;

  // ── Overview ──
  const overview = () => {
    const es = view();
    if (!all().length) return emptyState();
    const k = kpis(es, P.startBalance);
    const card = (l: string, v: string, c = '', s = '') => `<div class="jd-card jd-kpi"><div class="l">${l}</div><div class="v ${c}">${v}</div>${s ? `<div class="s">${s}</div>` : ''}</div>`;
    const days = daily(es);
    const recent = [...es].sort((a, b) => b.ts - a.ts).slice(0, 8);
    const setupF = fields.find((f) => f.id === 'setup');
    const best = setupF ? breakdown(es, (e) => groupKey(setupF, e.custom?.setup)).slice(0, 6) : breakdown(es, (e) => e.symbol).slice(0, 6);
    const dayLabel = (d?: { day: string }) => (d ? fmtDate(new Date(`${d.day}T12:00`).getTime()) : '');
    return `<div class="jd-grid jd-kpis">
${card('Net P&L', money(k.netPnl, true), cls(k.netPnl), `${plural(k.trades, 'trade')} · fees ${money(k.fees)}`)}
${card('Win rate', `${(k.winRate * 100).toFixed(1)}%`, '', `${k.wins} W · ${k.losses} L · ${k.breakeven} BE`)}
${card('Profit factor', Number.isFinite(k.profitFactor) ? k.profitFactor.toFixed(2) : '∞', k.profitFactor >= 1 ? 'jd-up' : k.trades ? 'jd-dn' : '', `gross ${money(k.grossWin)} / ${money(-k.grossLoss)}`)}
${card('Expectancy', money(k.expectancy, true), cls(k.expectancy), `${fmtR(k.expectancyR)} per trade`)}
${card('Avg win / loss', money(k.avgWin), 'jd-up', `loss ${money(k.avgLoss)} · payoff ${Number.isFinite(k.payoff) ? k.payoff.toFixed(2) : '∞'}`)}
${card('Max drawdown', money(-k.maxDrawdown), k.maxDrawdown > 0 ? 'jd-dn' : '', Number.isFinite(k.maxDrawdownPct) ? `${k.maxDrawdownPct.toFixed(1)}% of peak` : 'set a starting balance for %')}
${card('Total R', fmtR(k.totalR), cls(k.totalR), `largest win ${money(k.largestWin)}`)}
${card('Green / red days', `${k.greenDays} <span class="jd-mute">/</span> <span class="jd-dn">${k.redDays}</span>`, 'jd-up', `${k.tradingDays} trading days`)}
${card('Best day', k.bestDay ? money(k.bestDay.pnl, true) : '–', k.bestDay ? cls(k.bestDay.pnl) : '', dayLabel(k.bestDay))}
${card('Worst day', k.worstDay ? money(k.worstDay.pnl, true) : '–', k.worstDay ? cls(k.worstDay.pnl) : '', dayLabel(k.worstDay))}
${card('Streak', k.currentStreak ? `${Math.abs(k.currentStreak)} ${k.currentStreak > 0 ? 'wins' : 'losses'}` : '–', k.currentStreak > 0 ? 'jd-up' : k.currentStreak < 0 ? 'jd-dn' : '', `max ${k.maxWinStreak} W · ${k.maxLossStreak} L`)}
${card('Avg hold', k.avgHoldMs ? dur(k.avgHoldMs) : '–', '', `largest loss ${money(k.largestLoss)}`)}
</div>
<div class="jd-grid jd-two" style="margin-top:12px">
  <div class="jd-card"><h3>Equity curve <span class="jd-mute" style="text-transform:none;letter-spacing:0">red = drawdown</span></h3>${es.length ? equitySvg(es) : '<div class="jd-empty">No trades in this range.</div>'}</div>
  <div class="jd-card"><h3>${setupF ? 'Setups' : 'Symbols'} <button class="jd-btn" data-tab="analytics" style="padding:2px 8px">All ›</button></h3>${groupTable(best)}</div>
</div>
<div class="jd-grid jd-two" style="margin-top:12px">
  <div class="jd-card"><h3>Daily net P&L</h3>${days.length ? barsSvg(days.map((d) => ({ v: d.pnl, label: d.day }))) : '<div class="jd-empty">No trading days in this range.</div>'}</div>
  <div class="jd-card"><h3>Recent trades <button class="jd-btn" data-tab="trades" style="padding:2px 8px">All ›</button></h3>${
    recent.length
      ? `<table class="jd-table"><tbody>${recent.map((e) => `<tr class="row" data-edit="${esc(e.id)}"><td>${esc(fmtDate(e.ts))}</td><td><b>${esc(e.symbol)}</b></td><td><span class="jd-pill ${e.side === 'long' ? 'long' : 'short'}">${e.side === 'long' ? 'Long' : 'Short'}</span></td><td class="num ${cls(net(e))}"><b>${money(net(e), true)}</b></td></tr>`).join('')}</tbody></table>`
      : '<div class="jd-empty">No trades in this range.</div>'
  }</div>
</div>`;
  };

  // ── Calendar ──
  const calendar = () => {
    // The calendar uses every filter except the date range (it has its own month / year).
    const es = applyFilter(all(), { ...filter(), from: undefined, to: undefined });
    const days = daily(es);
    const notes = new Map(reviews().map((r) => [r.date, r]));
    const today = dayKey(Date.now());
    const shade = (v: number, mx: number) => {
      const a = Math.min(0.55, 0.12 + (Math.abs(v) / (mx || 1)) * 0.43);
      return v > 0 ? `background:rgba(34,197,94,${a.toFixed(2)})` : v < 0 ? `background:rgba(239,68,68,${a.toFixed(2)})` : '';
    };
    if (P.calView === 'year') {
      const mx = Math.max(...days.filter((d) => d.day.startsWith(String(P.calY))).map((d) => Math.abs(d.pnl)), 1);
      let yearPnl = 0;
      const months = Array.from({ length: 12 }, (_, m) => {
        const g = monthGrid(P.calY, m, days);
        yearPnl += g.pnl;
        return `<div class="jd-card jd-mini" data-month="${m}"><h3>${new Date(P.calY, m, 1).toLocaleString('en-US', { month: 'long' })}<span class="${cls(g.pnl)}">${g.trades ? money(g.pnl, true) : ''}</span></h3>
<div class="mg">${g.weeks
          .flatMap((w) => w.days)
          .map((c) => `<i title="${esc(c.day)}${c.stat ? `: ${money(c.stat.pnl)}` : ''}" style="${c.inMonth && c.stat ? shade(c.stat.pnl, mx) : c.inMonth ? '' : 'opacity:0'}"></i>`)
          .join('')}</div>
<div class="jd-mute" style="font-size:11px;margin-top:6px">${g.trades} trades · ${g.green} green · ${g.red} red</div></div>`;
      });
      return `<div class="jd-calhead"><button class="jd-btn icon" data-cal="-1" title="Previous year">‹</button><div class="t">${P.calY}</div><button class="jd-btn icon" data-cal="1" title="Next year">›</button><button class="jd-btn" data-cal="today">This year</button>
<div class="jd-seg"><button data-calview="month">Month</button><button class="on" data-calview="year">Year</button></div>
<div class="jd-calsum"><span class="${cls(yearPnl)}">${money(yearPnl, true)}</span></div></div><div class="jd-year">${months.join('')}</div>`;
    }
    const g = monthGrid(P.calY, P.calM, days);
    const mx = Math.max(
      ...g.weeks
        .flatMap((w) => w.days)
        .filter((c) => c.inMonth && c.stat)
        .map((c) => Math.abs(c.stat!.pnl)),
      1,
    );
    const cells = g.weeks
      .map(
        (w, wi) =>
          w.days
            .map((c) => {
              const s = c.stat;
              const nt = notes.get(c.day);
              return `<div class="jd-day ${c.inMonth ? '' : 'out'} ${c.day === today ? 'today' : ''}" data-day="${c.day}" style="${s && c.inMonth ? shade(s.pnl, mx) : ''}" title="${esc(c.day)}">
<span class="dom">${c.dom}</span>${nt ? `<span class="note" title="Day journal"></span>${nt.grade ? `<span class="grade">${esc(nt.grade)}</span>` : ''}` : ''}
${s ? `<span class="pnl ${cls(s.pnl)}">${money(s.pnl, true)}</span><span class="meta">${s.trades} trade${s.trades === 1 ? '' : 's'} · ${s.wins}W ${s.losses}L${s.r ? ` · ${fmtR(s.r)}` : ''}</span>` : ''}</div>`;
            })
            .join('') + `<div class="jd-week"><span class="l">Week ${wi + 1}</span><span class="pnl ${cls(w.pnl)}">${w.trades ? money(w.pnl, true) : '–'}</span><span class="jd-mute" style="font-size:11px">${w.trades ? `${w.trades} trades` : ''}</span></div>`,
      )
      .join('');
    const name = new Date(P.calY, P.calM, 1).toLocaleString('en-US', { month: 'long', year: 'numeric' });
    return `<div class="jd-calhead"><button class="jd-btn icon" data-cal="-1" title="Previous month">‹</button><div class="t">${esc(name)}</div><button class="jd-btn icon" data-cal="1" title="Next month">›</button><button class="jd-btn" data-cal="today">Today</button>
<div class="jd-seg"><button class="on" data-calview="month">Month</button><button data-calview="year">Year</button></div>
<div class="jd-calsum"><span class="${cls(g.pnl)}">${money(g.pnl, true)}</span><span class="jd-mute">${g.trades} trades</span><span class="jd-up">${g.green} green</span><span class="jd-dn">${g.red} red</span></div></div>
<div class="jd-cal">${[...WEEKDAYS, 'Week'].map((d) => `<div class="wd">${d}</div>`).join('')}${cells}</div>
<div class="jd-mute" style="margin-top:10px;font-size:12px">Click a day to see its trades and write that day's journal entry. ● = day journal written.</div>`;
  };

  // ── Trades table ──
  type Col = { key: string; label: string; num?: boolean; val: (e: JEntry) => string | number; html?: (e: JEntry) => string };
  const columns = (): Col[] => [
    { key: 'ts', label: 'Date', val: (e) => e.ts, html: (e) => `${esc(fmtDate(e.ts))} <span class="jd-mute">${esc(fmtTime(e.ts))}</span>` },
    { key: 'symbol', label: 'Symbol', val: (e) => e.symbol, html: (e) => `<b>${esc(e.symbol)}</b>` },
    { key: 'side', label: 'Side', val: (e) => e.side, html: (e) => `<span class="jd-pill ${e.side === 'long' ? 'long' : 'short'}">${e.side === 'long' ? 'Long' : 'Short'}</span>` },
    { key: 'qty', label: 'Qty', num: true, val: (e) => e.qty },
    { key: 'entry', label: 'Entry', num: true, val: (e) => e.entry },
    { key: 'exit', label: 'Exit', num: true, val: (e) => e.exit },
    { key: 'net', label: 'Net P&L', num: true, val: (e) => net(e), html: (e) => `<b class="${cls(net(e))}">${money(net(e), true)}</b>` },
    { key: 'r', label: 'R', num: true, val: (e) => e.r, html: (e) => `<span class="${cls(e.r)}">${fmtR(e.r)}</span>` },
    ...fields.filter((f) => f.inTable).map((f) => ({ key: `cf:${f.id}`, label: f.label, val: (e: JEntry) => fmtValue(f, e.custom?.[f.id]), html: (e: JEntry) => esc(fmtValue(f, e.custom?.[f.id])) })),
    { key: 'grade', label: 'Grade', val: (e) => e.grade },
    { key: 'tags', label: 'Tags', val: (e) => e.tags.join(' '), html: (e) => e.tags.map((t) => `<span class="jd-tag">${esc(t)}</span>`).join('') },
    { key: 'notes', label: 'Notes', val: (e) => e.notes, html: (e) => `<span class="jd-mute">${esc(e.notes.slice(0, 80))}</span>${e.images?.length ? ` <span title="${e.images.length} screenshot(s)">🖼</span>` : ''}` },
  ];
  const tradesTab = () => {
    const es = view();
    if (!all().length) return emptyState();
    const cols = columns();
    const col = cols.find((c) => c.key === P.sortKey) ?? cols[0];
    const rows = [...es].sort((a, b) => {
      const x = col.val(a), y = col.val(b);
      return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))) * P.sortDir;
    });
    const k = kpis(es);
    return `<div style="display:flex;gap:10px;align-items:center;margin-bottom:10px;flex-wrap:wrap">
<b>${plural(es.length, 'trade')}</b><span class="${cls(k.netPnl)}"><b>${money(k.netPnl, true)}</b></span><span class="jd-mute">win ${(k.winRate * 100).toFixed(1)}% · PF ${Number.isFinite(k.profitFactor) ? k.profitFactor.toFixed(2) : '∞'}</span>
<div class="jd-spacer"></div>${selected.size ? `<span class="jd-mute">${selected.size} selected</span><button class="jd-btn danger" data-act="bulkdel">Delete selected</button>` : ''}</div>
<div class="jd-card" style="padding:0;overflow:auto;max-height:calc(100vh - 260px)"><table class="jd-table"><thead><tr><th style="width:28px"><input type="checkbox" data-selall ${selected.size && selected.size === es.length ? 'checked' : ''} aria-label="Select all"></th>${cols
      .map((c) => `<th class="${c.num ? 'num' : ''}" data-sort="${esc(c.key)}">${esc(c.label)}${P.sortKey === c.key ? (P.sortDir > 0 ? ' ▲' : ' ▼') : ''}</th>`)
      .join('')}</tr></thead><tbody>${rows
      .slice(0, showRows)
      .map((e) => `<tr class="row" data-edit="${esc(e.id)}"><td><input type="checkbox" data-sel="${esc(e.id)}" ${selected.has(e.id) ? 'checked' : ''} aria-label="Select"></td>${cols.map((c) => `<td class="${c.num ? 'num' : ''}">${c.html ? c.html(e) : esc(c.val(e))}</td>`).join('')}</tr>`)
      .join('')}</tbody></table>${rows.length > showRows ? `<div style="padding:10px;text-align:center"><button class="jd-btn" data-act="more">Show more (${rows.length - showRows})</button></div>` : ''}${!rows.length ? '<div class="jd-empty">No trades match these filters.</div>' : ''}</div>`;
  };

  // ── Analytics ──
  const analytics = () => {
    const es = view();
    if (!all().length) return emptyState();
    const groups: Array<[string, ReturnType<typeof breakdown>]> = [];
    for (const f of fields.filter((x) => x.groupable)) groups.push([f.label, breakdown(es, (e) => groupKey(f, e.custom?.[f.id]))]);
    groups.push(['Symbol', breakdown(es, (e) => e.symbol)]);
    groups.push(['Session', breakdown(es, (e) => sessionOf(e.ts))]);
    groups.push(['Weekday', breakdown(es, (e) => weekdayOf(e.ts)).sort((a, b) => WEEKDAYS.indexOf(a.key) - WEEKDAYS.indexOf(b.key))]);
    groups.push(['Hour of day', breakdown(es, (e) => hourOf(e.ts)).sort((a, b) => a.key.localeCompare(b.key))]);
    groups.push(['Side', breakdown(es, (e) => (e.side === 'long' ? 'Long' : 'Short'))]);
    groups.push(['Grade', breakdown(es, (e) => e.grade)]);
    if (es.some((e) => e.tags.length)) groups.push(['Tags', breakdown(es, (e) => e.tags)]);
    if (es.some((e) => e.account)) groups.push(['Account', breakdown(es, (e) => e.account)]);
    const mistakes = breakdown(
      es.filter((e) => e.mistakes.length),
      (e) => e.mistakes,
    );
    const hist = rHistogram(es);
    const hmx = Math.max(...hist.map((h) => h.count), 1);
    return `<div class="jd-grid jd-three">
<div class="jd-card"><h3>R-multiple distribution</h3><div style="display:flex;align-items:flex-end;gap:4px;height:150px">${hist
      .map(
        (h, i) =>
          `<div title="${esc(h.label)}: ${h.count}" style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%"><span class="jd-mute" style="font-size:10px">${h.count || ''}</span><div style="width:100%;height:${((h.count / hmx) * 120).toFixed(1)}px;min-height:${h.count ? 2 : 0}px;border-radius:4px 4px 0 0;background:${i <= 3 ? '#ef4444' : '#22c55e'}"></div></div>`,
      )
      .join('')}</div><div class="jd-mute" style="display:flex;justify-content:space-between;font-size:10px;margin-top:4px"><span>≤ −3R</span><span>0</span><span>≥ +5R</span></div></div>
<div class="jd-card"><h3>Cost of mistakes</h3>${mistakes.length ? groupTable(mistakes) : '<div class="jd-empty">No mistakes tagged in this range.</div>'}</div>
${groups.map(([t, rows]) => `<div class="jd-card"><h3>${esc(t)}</h3>${groupTable(rows)}</div>`).join('')}
</div>`;
  };

  // ── Overlays (drawers / modals) ──
  let overlay: HTMLElement[] = [];
  const closeOverlays = () => {
    for (const el of overlay) el.remove();
    overlay = [];
  };
  const openLayer = (kind: 'drawer' | 'modal'): HTMLElement => {
    closeOverlays();
    const scrim = document.createElement('div');
    scrim.className = 'jd-scrim';
    const el = document.createElement('div');
    el.className = kind === 'drawer' ? 'jd-drawer' : 'jd-modal';
    el.setAttribute('role', 'dialog');
    overlay = [scrim, el];
    document.body.append(scrim, el);
    scrim.addEventListener('click', () => closeOverlays());
    return el;
  };

  // ── Entry drawer ──
  const openEditor = (e?: JEntry, presetDay?: string) => {
    const isNew = !e || !e.id;
    const base = Date.now();
    const ts0 = presetDay ? new Date(`${presetDay}T${new Date(base).toTimeString().slice(0, 5)}`).getTime() : base;
    const lastSym = [...all()].sort((a, b) => b.ts - a.ts)[0]?.symbol ?? app?.feed?.symbol?.replace(/^frx/i, '') ?? '';
    const d: JEntry = e
      ? { ...e, tags: [...e.tags], mistakes: [...e.mistakes], custom: { ...(e.custom ?? {}) }, images: [...(e.images ?? [])] }
      : { id: '', ts: ts0, exitTs: ts0, symbol: lastSym, side: 'long', qty: 1, entry: NaN, exit: NaN, pnl: 0, r: 0, tags: [], grade: 'B', notes: '', mistakes: [], custom: {}, images: [], fees: 0, source: 'manual' };
    // ── Auto-fill a brand-new trade from what is happening in the app (not for edits / duplicates / a chosen day) ──
    const blank: JEntry = { ...d, custom: { ...d.custom }, images: [...(d.images ?? [])] };
    let filledFrom = '';
    const applyPrefill = () => {
      const pf = prefillFrom(ctxNow());
      if (pf.symbol) d.symbol = pf.symbol;
      if (pf.side) d.side = pf.side;
      if (pf.qty && pf.qty > 0) d.qty = pf.qty;
      if (pf.entry !== undefined) d.entry = pf.entry;
      if (pf.exit !== undefined) d.exit = pf.exit;
      if (pf.stop !== undefined) d.stop = pf.stop;
      if (pf.target !== undefined) d.target = pf.target;
      if (pf.ts) d.ts = pf.ts;
      if (pf.exitTs) d.exitTs = pf.exitTs;
      if (pf.account && !d.account) d.account = pf.account;
      // The chart's point value applies to the chart's symbol only; a remembered per-symbol value wins.
      if (pf.pointValue && P.pointValues[d.symbol.toUpperCase()] === undefined && pf.symbol === d.symbol) d.pointValue = pf.pointValue;
      const tfField = fields.find((f) => f.id === 'timeframe' && f.type === 'select');
      if (tfField && pf.timeframe && (tfField.options ?? []).includes(pf.timeframe)) d.custom!.timeframe = pf.timeframe;
      const setupField = fields.find((f) => f.id === 'setup' && f.type === 'select');
      if (setupField && P.lastSetup && (setupField.options ?? []).includes(P.lastSetup) && d.custom!.setup === undefined) d.custom!.setup = P.lastSetup;
      const fee = P.feesBySymbol[d.symbol.toUpperCase()];
      if (fee !== undefined && !(d.fees && d.fees > 0)) d.fees = fee;
      filledFrom =
        pf.source === 'position' ? 'your open position' : pf.source === 'drawing' ? 'your newest Long / Short drawing' : pf.source === 'chart' ? `the chart (${d.symbol} @ ${pf.entry})` : pf.symbol ? 'the chart symbol' : '';
    };
    if (isNew && !e && !presetDay && P.autoFill) applyPrefill();
    // Automatic P&L for manual trades; trades from fills keep their recorded P&L unless the user ticks "auto".
    let autoPnl = isNew || (d.source === 'manual' && d.pointValue !== undefined);
    // Chart snapshot for a new trade (removable).
    if (isNew && !e && P.autoSnap && (d.images?.length ?? 0) < 6)
      void snapshot().then((img) => {
        if (img && overlay.includes(dr) && (d.images?.length ?? 0) < 6 && !d.images!.includes(img)) {
          d.images!.unshift(img);
          render();
        }
      });
    const dr = openLayer('drawer');
    const pv = () => d.pointValue ?? P.pointValues[d.symbol.toUpperCase()] ?? guessPointValue(d.symbol);
    const recalc = () => {
      if (!Number.isFinite(d.entry) || !Number.isFinite(d.exit)) return;
      const c = autoCalc({ side: d.side, qty: d.qty, entry: d.entry, exit: d.exit, stop: d.stop, pointValue: pv() });
      if (autoPnl) d.pnl = c.pnl;
      if (d.stop !== undefined) d.r = c.r;
    };
    const num = (x: number | undefined) => (x !== undefined && Number.isFinite(x) ? String(x) : '');
    const previewHtml = () => {
      const n = net(d);
      return `<span>Net <span class="${cls(n)}">${money(n, true)}</span></span><span>Gross <span class="${cls(d.pnl)}">${money(d.pnl, true)}</span></span><span>R <span class="${cls(d.r)}">${fmtR(d.r)}</span></span>${d.exitTs && d.exitTs > d.ts ? `<span class="jd-mute">held ${dur(d.exitTs - d.ts)}</span>` : ''}`;
    };
    const fieldHtml = (f: FieldDef) => {
      const v = d.custom?.[f.id];
      const name = `cf:${f.id}`;
      switch (f.type) {
        case 'longtext':
          return `<label class="jd-f full"><span>${esc(f.label)}</span><textarea rows="3" data-f="${esc(name)}">${esc(v ?? '')}</textarea></label>`;
        case 'number':
          return `<label class="jd-f"><span>${esc(f.label)}</span><input type="number" step="any" data-f="${esc(name)}" value="${typeof v === 'number' ? v : ''}"></label>`;
        case 'select':
          return `<label class="jd-f"><span>${esc(f.label)}</span><select data-f="${esc(name)}"><option value="">—</option>${(f.options ?? []).map((o) => `<option ${o === v ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select></label>`;
        case 'multi':
          return `<div class="jd-f full"><span>${esc(f.label)}</span><div class="jd-checks">${(f.options ?? []).map((o) => `<label><input type="checkbox" data-multi="${esc(f.id)}" value="${esc(o)}" ${Array.isArray(v) && v.includes(o) ? 'checked' : ''}>${esc(o)}</label>`).join('')}</div></div>`;
        case 'checkbox':
          return `<div class="jd-f"><span>${esc(f.label)}</span><div class="jd-seg"><button type="button" class="${v === true ? 'on g' : ''}" data-bool="${esc(f.id)}" data-v="1">Yes</button><button type="button" class="${v === false ? 'on' : ''}" data-bool="${esc(f.id)}" data-v="0">No</button></div></div>`;
        case 'rating':
          return `<div class="jd-f"><span>${esc(f.label)}</span><div class="jd-stars">${[1, 2, 3, 4, 5].map((n) => `<button type="button" class="${typeof v === 'number' && n <= v ? 'on' : ''}" data-rate="${esc(f.id)}" data-v="${n}" aria-label="${n} stars">★</button>`).join('')}</div></div>`;
        case 'date':
          return `<label class="jd-f"><span>${esc(f.label)}</span><input type="date" data-f="${esc(name)}" value="${esc(v ?? '')}"></label>`;
        case 'url':
          return `<label class="jd-f"><span>${esc(f.label)}</span><input type="url" placeholder="https://" data-f="${esc(name)}" value="${esc(v ?? '')}"></label>`;
        default:
          return `<label class="jd-f"><span>${esc(f.label)}</span><input type="text" data-f="${esc(name)}" value="${esc(v ?? '')}"></label>`;
      }
    };
    const symbols = [...new Set(all().map((x) => x.symbol))].slice(0, 200);
    const accounts = [...new Set(all().map((x) => x.account ?? '').filter(Boolean))];
    const render = () => {
      recalc();
      dr.innerHTML = `<header>${isNew ? 'New trade' : 'Edit trade'}<span class="jd-mute" style="font-weight:400;font-size:12px">${d.source && d.source !== 'manual' ? `· from ${esc(d.source)}` : ''}</span><div class="jd-spacer"></div><button class="jd-btn icon" data-x="close" title="Close (Esc)">✕</button></header>
<div class="content">
 <div class="jd-preview">${previewHtml()}</div>
 ${filledFrom ? `<div class="jd-autofill">✨ Filled from ${esc(filledFrom)} — check the numbers before saving.<button type="button" class="jd-btn" data-x="clearfill">Start blank</button></div>` : ''}
 <div class="jd-sec" style="margin-top:14px"><div class="h">Trade</div><div class="jd-form">
  <label class="jd-f"><span>Symbol</span><input list="jdSyms" data-f="symbol" value="${esc(d.symbol)}" placeholder="e.g. XAUUSD"><datalist id="jdSyms">${symbols.map((s) => `<option value="${esc(s)}">`).join('')}</datalist></label>
  <div class="jd-f"><span>Side</span><div class="jd-seg"><button type="button" class="${d.side === 'long' ? 'on long' : ''}" data-side="long">▲ Long</button><button type="button" class="${d.side === 'short' ? 'on short' : ''}" data-side="short">▼ Short</button></div></div>
  <label class="jd-f"><span>Opened</span><input type="datetime-local" data-f="ts" value="${localInput(d.ts)}"></label>
  <label class="jd-f"><span>Closed</span><input type="datetime-local" data-f="exitTs" value="${localInput(d.exitTs)}"></label>
  <label class="jd-f"><span>Quantity (lots / contracts / units)</span><input type="number" step="any" min="0" data-f="qty" value="${num(d.qty)}"></label>
  <label class="jd-f"><span title="Money per 1.0 price move per unit — remembered per symbol">Point value ⓘ</span><input type="number" step="any" min="0" data-f="pointValue" value="${num(pv())}"></label>
  <label class="jd-f"><span>Entry price</span><input type="number" step="any" data-f="entry" value="${num(d.entry)}"></label>
  <label class="jd-f"><span>Exit price</span><input type="number" step="any" data-f="exit" value="${num(d.exit)}"></label>
  <label class="jd-f"><span>Stop loss</span><input type="number" step="any" data-f="stop" value="${num(d.stop)}"></label>
  <label class="jd-f"><span>Take profit</span><input type="number" step="any" data-f="target" value="${num(d.target)}"></label>
  <div class="jd-f"><span>P&L (amount won / lost) <label style="font-weight:400"><input type="checkbox" data-auto ${autoPnl ? 'checked' : ''}> auto</label></span><input type="number" step="any" data-f="pnl" value="${num(d.pnl)}" ${autoPnl ? 'disabled' : ''}></div>
  <label class="jd-f"><span>Fees & commissions</span><input type="number" step="any" min="0" data-f="fees" value="${num(d.fees ?? 0)}"></label>
  <label class="jd-f"><span>R multiple ${d.stop !== undefined ? '(from the stop)' : ''}</span><input type="number" step="any" data-f="r" value="${num(d.r)}" ${d.stop !== undefined ? 'disabled' : ''}></label>
  <label class="jd-f"><span>Account</span><input list="jdAccs" data-f="account" value="${esc(d.account ?? '')}" placeholder="optional"><datalist id="jdAccs">${accounts.map((s) => `<option value="${esc(s)}">`).join('')}</datalist></label>
 </div></div>
 ${fields.length ? `<div class="jd-sec"><div class="h">Details <button class="jd-btn" data-x="fields" style="padding:1px 8px;margin-left:6px;text-transform:none;letter-spacing:0">Edit fields</button></div><div class="jd-form">${fields.map(fieldHtml).join('')}</div></div>` : ''}
 <div class="jd-sec"><div class="h">Review</div><div class="jd-form">
  <div class="jd-f"><span>Execution grade</span><div class="jd-seg">${GRADES.map((g) => `<button type="button" class="${d.grade === g ? 'on' : ''}" data-grade="${g}">${g}</button>`).join('')}</div></div>
  <label class="jd-f"><span>Tags (comma separated)</span><input data-f="tags" value="${esc(d.tags.join(', '))}" placeholder="e.g. A+, news, scaled in"></label>
  <div class="jd-f full"><span>Mistakes</span><div class="jd-checks">${[...new Set([...COMMON_MISTAKES, ...d.mistakes])].map((m) => `<label><input type="checkbox" data-mistake value="${esc(m)}" ${d.mistakes.includes(m) ? 'checked' : ''}>${esc(m)}</label>`).join('')}</div></div>
  <label class="jd-f full"><span>Notes</span><textarea rows="4" data-f="notes" placeholder="Why did you enter? What did you see? What would you do differently?">${esc(d.notes)}</textarea></label>
 </div></div>
 <div class="jd-sec"><div class="h">Screenshots</div>
  <div class="jd-shots">${(d.images ?? [])
    .filter((src) => /^data:image\/(png|jpe?g|webp|gif);base64,/.test(src))
    .map((src, i) => `<div class="jd-shot"><img src="${esc(src)}" alt="Screenshot ${i + 1}" data-zoom="${i}"><button type="button" data-delimg="${i}" title="Remove">✕</button></div>`)
    .join('')}</div>
  ${(d.images?.length ?? 0) < 6 ? `<div style="display:flex;gap:8px;margin-top:8px"><div class="jd-drop" data-x="pick" style="flex:1">Paste (Ctrl+V), drop an image here, or click to choose · up to 6</div><button type="button" class="jd-btn" data-x="snap" title="Attach a snapshot of the chart as it is now">📷 Chart snapshot</button></div><input type="file" accept="image/*" multiple hidden data-file>` : ''}
 </div>
</div>
<footer><button class="jd-btn primary" data-x="save" title="Ctrl+Enter">Save</button>${isNew ? '<button class="jd-btn" data-x="saveNew">Save & add another</button>' : '<button class="jd-btn" data-x="dup">Duplicate</button>'}<div class="jd-spacer"></div>${isNew ? '' : '<button class="jd-btn danger" data-x="del">Delete</button>'}<button class="jd-btn" data-x="close">Cancel</button></footer>`;
    };
    const readNum = (v: string) => (v.trim() === '' ? NaN : Number(v));
    dr.addEventListener('input', (ev) => {
      const el = ev.target as HTMLInputElement;
      const k = el.dataset.f;
      if (!k) return;
      if (k.startsWith('cf:')) {
        const f = fields.find((x) => `cf:${x.id}` === k);
        if (f) d.custom![f.id] = coerce(f, el.value);
        return;
      }
      switch (k) {
        case 'symbol':
          d.symbol = el.value.trim();
          break;
        case 'ts':
        case 'exitTs': {
          const t = new Date(el.value).getTime();
          if (Number.isFinite(t)) d[k] = t;
          break;
        }
        case 'qty': {
          const v = readNum(el.value);
          d.qty = Number.isFinite(v) && v > 0 ? v : 0;
          break;
        }
        case 'entry':
        case 'exit':
        case 'pnl':
        case 'r':
          d[k] = readNum(el.value);
          break;
        case 'fees': {
          const v = readNum(el.value);
          d.fees = Number.isFinite(v) && v > 0 ? v : 0;
          break;
        }
        case 'stop':
        case 'target': {
          const v = readNum(el.value);
          d[k] = Number.isFinite(v) ? v : undefined;
          break;
        }
        case 'pointValue': {
          const v = readNum(el.value);
          d.pointValue = Number.isFinite(v) && v > 0 ? v : undefined;
          break;
        }
        case 'account':
          d.account = el.value.trim() || undefined;
          break;
        case 'tags':
          d.tags = el.value
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          break;
        case 'notes':
          d.notes = el.value;
          break;
      }
      // Live preview without re-rendering the form (keeps the caret where it is).
      if (['qty', 'entry', 'exit', 'stop', 'pointValue', 'pnl', 'fees', 'r', 'ts', 'exitTs', 'symbol'].includes(k)) {
        recalc();
        const prev = dr.querySelector('.jd-preview');
        if (prev) prev.innerHTML = previewHtml();
        const pnlIn = dr.querySelector<HTMLInputElement>('[data-f="pnl"]');
        if (pnlIn && autoPnl && k !== 'pnl') pnlIn.value = num(d.pnl);
        const rIn = dr.querySelector<HTMLInputElement>('[data-f="r"]');
        if (rIn && k !== 'r') {
          rIn.disabled = d.stop !== undefined;
          if (d.stop !== undefined) rIn.value = num(d.r);
        }
        if (k === 'symbol') {
          const pvIn = dr.querySelector<HTMLInputElement>('[data-f="pointValue"]');
          if (pvIn && d.pointValue === undefined) pvIn.value = num(pv());
        }
      }
    });
    dr.addEventListener('change', (ev) => {
      const el = ev.target as HTMLInputElement;
      if (el.dataset.auto !== undefined) {
        autoPnl = el.checked;
        render();
      } else if (el.dataset.multi) {
        const id = el.dataset.multi;
        const cur = new Set(Array.isArray(d.custom![id]) ? (d.custom![id] as string[]) : []);
        if (el.checked) cur.add(el.value);
        else cur.delete(el.value);
        d.custom![id] = [...cur];
      } else if (el.dataset.mistake !== undefined) {
        d.mistakes = el.checked ? [...new Set([...d.mistakes, el.value])] : d.mistakes.filter((m) => m !== el.value);
      } else if (el.dataset.file !== undefined && el.files) void addImages([...el.files]);
      else if (el.dataset.f?.startsWith('cf:') && el.tagName === 'SELECT') {
        const f = fields.find((x) => `cf:${x.id}` === el.dataset.f);
        if (f) d.custom![f.id] = coerce(f, el.value);
      }
    });
    dr.addEventListener('click', (ev) => {
      const t = (ev.target as HTMLElement).closest<HTMLElement>('button, [data-x], img[data-zoom]');
      if (!t) return;
      if (t.dataset.side) {
        d.side = t.dataset.side as 'long' | 'short';
        render();
      } else if (t.dataset.grade) {
        d.grade = t.dataset.grade as Grade;
        render();
      } else if (t.dataset.bool) {
        d.custom![t.dataset.bool] = t.dataset.v === '1';
        render();
      } else if (t.dataset.rate) {
        const v = Number(t.dataset.v);
        d.custom![t.dataset.rate] = d.custom![t.dataset.rate] === v ? null : v;
        render();
      } else if (t.dataset.delimg) {
        d.images!.splice(Number(t.dataset.delimg), 1);
        render();
      } else if (t.dataset.zoom !== undefined) {
        const src = d.images![Number(t.dataset.zoom)];
        if (!src) return;
        const img = document.createElement('img');
        img.className = 'jd-img-full';
        img.src = src;
        img.alt = 'Screenshot';
        img.addEventListener('click', () => img.remove());
        document.body.append(img);
      } else if (t.dataset.x === 'clearfill') {
        // Back to an empty form (keeps any screenshot the user added).
        const imgs = d.images;
        Object.assign(d, { ...blank, custom: { ...blank.custom }, images: imgs, stop: undefined, target: undefined, account: undefined, pointValue: undefined });
        filledFrom = '';
        render();
      } else if (t.dataset.x === 'snap') {
        void snapshot().then((img) => {
          if (!img) return toast(app ? 'No chart to capture.' : 'Open TradeMax’s main window to capture its chart.');
          if ((d.images?.length ?? 0) < 6) d.images!.push(img);
          render();
        });
      } else if (t.dataset.x === 'pick') dr.querySelector<HTMLInputElement>('[data-file]')?.click();
      else if (t.dataset.x === 'close') closeOverlays();
      else if (t.dataset.x === 'fields') openFields();
      else if (t.dataset.x === 'save') void save(false);
      else if (t.dataset.x === 'saveNew') void save(true);
      else if (t.dataset.x === 'dup') openEditor({ ...d, id: '', images: [...(d.images ?? [])], source: 'manual' });
      else if (t.dataset.x === 'del') void del();
    });
    dr.addEventListener('keydown', (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
        ev.preventDefault();
        void save(false);
      }
    });
    dr.addEventListener('paste', (ev) => {
      const files = [...(ev.clipboardData?.items ?? [])]
        .filter((i) => i.type.startsWith('image/'))
        .map((i) => i.getAsFile())
        .filter((f): f is File => !!f);
      if (files.length) {
        ev.preventDefault();
        void addImages(files);
      }
    });
    dr.addEventListener('dragover', (ev) => {
      ev.preventDefault();
      dr.querySelector('.jd-drop')?.classList.add('hot');
    });
    dr.addEventListener('drop', (ev) => {
      ev.preventDefault();
      const files = [...(ev.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith('image/'));
      if (files.length) void addImages(files);
    });
    const addImages = async (files: File[]) => {
      for (const f of files) {
        if ((d.images?.length ?? 0) >= 6) break;
        try {
          d.images!.push(await shrinkImage(f));
        } catch {
          toast('Could not read that image.');
        }
      }
      render();
    };
    const save = async (again: boolean) => {
      recalc();
      if (!d.symbol) return toast('Enter a symbol.');
      if (!Number.isFinite(d.ts)) return toast('Enter the open time.');
      if (!Number.isFinite(d.pnl)) return toast('Enter the P&L, or the entry and exit prices.');
      if (d.exitTs !== undefined && d.exitTs < d.ts) return toast('The close time is before the open time.');
      if (d.symbol && (autoPnl || d.pointValue !== undefined)) P.pointValues[d.symbol.toUpperCase()] = pv();
      if (d.symbol && d.fees !== undefined && Number.isFinite(d.fees)) P.feesBySymbol[d.symbol.toUpperCase()] = d.fees;
      if (typeof d.custom?.setup === 'string' && d.custom.setup) P.lastSetup = d.custom.setup;
      savePrefs();
      const clean: JEntry = { ...d, entry: Number.isFinite(d.entry) ? d.entry : 0, exit: Number.isFinite(d.exit) ? d.exit : 0, qty: d.qty > 0 ? d.qty : 1, r: Number.isFinite(d.r) ? d.r : 0, fees: d.fees && d.fees > 0 ? d.fees : 0, pointValue: autoPnl ? pv() : d.pointValue };
      if (!J) await loading;
      if (!J) return toast('The journal store is not available.');
      if (isNew) {
        const { id: _drop, ...rest } = clean;
        void _drop;
        await J.add(rest);
      } else await J.update(clean.id, clean);
      changed();
      toast(isNew ? 'Trade recorded.' : 'Trade updated.');
      closeOverlays();
      shell();
      if (again) openEditor(undefined, dayKey(clean.ts));
    };
    const del = async () => {
      if (!d.id || !J) return;
      if (!confirm(`Delete this ${d.symbol} trade (${net(d).toFixed(2)})? This cannot be undone.`)) return;
      await J.remove(d.id);
      changed();
      toast('Trade deleted.');
      closeOverlays();
      shell();
    };
    render();
    setTimeout(() => dr.querySelector<HTMLInputElement>(isNew ? '[data-f="entry"]' : '[data-f="notes"]')?.focus(), 30);
  };

  /** Resize an image to ≤ 1600 px and encode as JPEG (keeps the journal small). */
  const shrinkImage = (f: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const url = URL.createObjectURL(f);
      const img = new Image();
      img.onload = () => {
        const s = Math.min(1, 1600 / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.width * s));
        c.height = Math.max(1, Math.round(img.height * s));
        c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL('image/jpeg', 0.82));
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('bad image'));
      };
      img.src = url;
    });

  // ── Day drawer (calendar) ──
  const openDay = (day: string) => {
    const es = all()
      .filter((e) => dayKey(e.ts) === day)
      .sort((a, b) => a.ts - b.ts);
    const rv = J?.review(day);
    const k = kpis(es);
    const dr = openLayer('drawer');
    const title = new Date(`${day}T12:00`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
    let grade: Grade = rv?.grade ?? 'B';
    let plan: boolean | undefined = rv?.followedPlan;
    dr.innerHTML = `<header>${esc(title)}<div class="jd-spacer"></div><button class="jd-btn icon" data-x="close">✕</button></header>
<div class="content">
 <div class="jd-preview"><span>Net <span class="${cls(k.netPnl)}">${money(k.netPnl, true)}</span></span><span class="jd-mute">${plural(k.trades, 'trade')} · ${k.wins}W ${k.losses}L</span><span>${fmtR(k.totalR)}</span></div>
 <div class="jd-sec" style="margin-top:14px"><div class="h">Trades</div>${
   es.length
     ? `<table class="jd-table"><tbody>${es.map((e) => `<tr class="row" data-edit="${esc(e.id)}"><td>${esc(fmtTime(e.ts))}</td><td><b>${esc(e.symbol)}</b></td><td><span class="jd-pill ${e.side === 'long' ? 'long' : 'short'}">${e.side === 'long' ? 'Long' : 'Short'}</span></td><td class="num ${cls(net(e))}"><b>${money(net(e), true)}</b></td><td class="num">${fmtR(e.r)}</td></tr>`).join('')}</tbody></table>`
     : '<div class="jd-mute">No trades on this day.</div>'
 }<button class="jd-btn" data-x="add" style="margin-top:10px">＋ Add a trade on this day</button></div>
 <div class="jd-sec"><div class="h">Day journal</div><div class="jd-form">
  <div class="jd-f"><span>How well did you execute today?</span><div class="jd-seg">${GRADES.map((g) => `<button type="button" class="${grade === g && rv ? 'on' : ''}" data-dgrade="${g}">${g}</button>`).join('')}</div></div>
  <div class="jd-f"><span>Followed my plan</span><div class="jd-seg"><button type="button" class="${plan === true ? 'on g' : ''}" data-plan="1">Yes</button><button type="button" class="${plan === false ? 'on' : ''}" data-plan="0">No</button></div></div>
  <label class="jd-f full"><span>Notes — market context, mindset, lessons</span><textarea rows="8" data-dnotes placeholder="Pre-market plan, what happened, how you felt, what to repeat or avoid tomorrow…">${esc(rv?.notes ?? '')}</textarea></label>
 </div></div>
</div>
<footer><button class="jd-btn primary" data-x="saveday">Save day journal</button><div class="jd-spacer"></div><button class="jd-btn" data-x="close">Close</button></footer>`;
    dr.addEventListener('click', (ev) => {
      const t = (ev.target as HTMLElement).closest<HTMLElement>('button, tr[data-edit]');
      if (!t) return;
      if (t.dataset.edit) {
        const e = all().find((x) => x.id === t.dataset.edit);
        if (e) openEditor(e);
      } else if (t.dataset.dgrade) {
        grade = t.dataset.dgrade as Grade;
        dr.querySelectorAll<HTMLElement>('[data-dgrade]').forEach((b) => b.classList.toggle('on', b.dataset.dgrade === grade));
      } else if (t.dataset.plan) {
        plan = t.dataset.plan === '1';
        dr.querySelectorAll<HTMLElement>('[data-plan]').forEach((b) => {
          b.classList.toggle('on', b.dataset.plan === t.dataset.plan);
          b.classList.toggle('g', b.dataset.plan === '1' && plan === true);
        });
      } else if (t.dataset.x === 'add') openEditor(undefined, day);
      else if (t.dataset.x === 'close') closeOverlays();
      else if (t.dataset.x === 'saveday') {
        const notes = dr.querySelector<HTMLTextAreaElement>('[data-dnotes]')?.value ?? '';
        void J?.reviewSession(day, grade, notes, plan).then(() => {
          changed();
          toast('Day journal saved.');
          closeOverlays();
          body();
        });
      }
    });
  };

  // ── Fields manager ──
  const openFields = () => {
    let draft: FieldDef[] = fields.map((f) => ({ ...f, options: f.options ? [...f.options] : undefined }));
    const md = openLayer('modal');
    const render = () => {
      md.innerHTML = `<header>Customise your journal fields<div class="jd-spacer"></div><button class="jd-btn icon" data-x="close">✕</button></header>
<div class="content"><div class="jd-mute" style="margin-bottom:8px">Add the details you want to record on every trade. Dropdowns, multi-selects, Yes/No and ratings become filters and analytics breakdowns automatically. The core fields (symbol, side, prices, P&L, R, fees, grade, tags, mistakes, notes, screenshots) are always there.</div>
${draft
  .map(
    (f, i) => `<div class="jd-fieldrow">
<input value="${esc(f.label)}" data-fl="${i}" placeholder="Field name" aria-label="Field name">
<select data-ft="${i}" aria-label="Field type">${FIELD_TYPES.map((t) => `<option value="${t.id}" ${t.id === f.type ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}</select>
${f.type === 'select' || f.type === 'multi' ? `<input value="${esc((f.options ?? []).join(', '))}" data-fo="${i}" placeholder="Choices, comma separated" aria-label="Choices">` : '<span class="jd-mute" style="font-size:11px">—</span>'}
<label class="jd-mute" style="font-size:11px;white-space:nowrap"><input type="checkbox" data-fc="${i}" ${f.inTable ? 'checked' : ''}> column</label>
<span style="white-space:nowrap"><button class="jd-btn icon" data-up="${i}" title="Move up">↑</button><button class="jd-btn icon" data-down="${i}" title="Move down">↓</button><button class="jd-btn icon danger" data-rm="${i}" title="Remove">✕</button></span></div>`,
  )
  .join('')}
<button class="jd-btn" data-x="add" style="margin-top:10px">＋ Add field</button></div>
<footer><button class="jd-btn primary" data-x="save">Save fields</button><button class="jd-btn" data-x="reset">Reset to defaults</button><div class="jd-spacer"></div><button class="jd-btn" data-x="close">Cancel</button></footer>`;
    };
    md.addEventListener('input', (ev) => {
      const el = ev.target as HTMLInputElement;
      if (el.dataset.fl) draft[Number(el.dataset.fl)].label = el.value;
      if (el.dataset.fo)
        draft[Number(el.dataset.fo)].options = el.value
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
    });
    md.addEventListener('change', (ev) => {
      const el = ev.target as HTMLInputElement;
      if (el.dataset.ft) {
        const f = draft[Number(el.dataset.ft)];
        f.type = el.value as FieldDef['type'];
        f.groupable = ['select', 'multi', 'checkbox', 'rating'].includes(f.type);
        if ((f.type === 'select' || f.type === 'multi') && !f.options) f.options = [];
        render();
      }
      if (el.dataset.fc) draft[Number(el.dataset.fc)].inTable = el.checked;
    });
    md.addEventListener('click', (ev) => {
      const t = (ev.target as HTMLElement).closest<HTMLElement>('button');
      if (!t) return;
      const i = Number(t.dataset.up ?? t.dataset.down ?? t.dataset.rm);
      if (t.dataset.up !== undefined && i > 0) [draft[i - 1], draft[i]] = [draft[i], draft[i - 1]];
      else if (t.dataset.down !== undefined && i < draft.length - 1) [draft[i + 1], draft[i]] = [draft[i], draft[i + 1]];
      else if (t.dataset.rm !== undefined) {
        if (!confirm(`Remove the field "${draft[i].label}"? Values already recorded stay in your trades and backups.`)) return;
        draft.splice(i, 1);
      } else if (t.dataset.x === 'add') draft.push({ id: '', label: `New field ${draft.length + 1}`, type: 'text', inTable: false });
      else if (t.dataset.x === 'reset') {
        if (!confirm('Reset the field list to the defaults?')) return;
        draft = DEFAULT_FIELDS.map((f) => ({ ...f, options: f.options ? [...f.options] : undefined }));
      } else if (t.dataset.x === 'close') return closeOverlays();
      else if (t.dataset.x === 'save') {
        fields = sanitizeFields(draft);
        saveFields();
        closeOverlays();
        toast('Fields saved.');
        shell();
        return;
      } else return;
      render();
    });
    render();
  };

  // ── Import ──
  const openImport = () => {
    const md = openLayer('modal');
    let pending: { entries: JEntry[]; fields?: FieldDef[]; reviews?: SessionReview[]; note: string } | undefined;
    const render = () => {
      md.innerHTML = `<header>Import trades<div class="jd-spacer"></div><button class="jd-btn icon" data-x="close">✕</button></header>
<div class="content">
<div class="jd-drop" data-x="pick">Choose a CSV export from your broker / platform, or a TradeMax journal backup (.json)</div>
<input type="file" accept=".csv,.txt,.json,text/csv,application/json" hidden data-file>
<div class="jd-mute" style="margin-top:10px;font-size:12px">Columns are detected automatically: date / time, symbol, side, quantity, entry, exit, stop, target, profit, commission, notes, tags, account, and any column named like one of your fields. Trades already in the journal are skipped.</div>
${pending ? `<div class="jd-preview" style="margin-top:12px">${esc(pending.note)}</div>` : ''}
</div>
<footer><button class="jd-btn primary" data-x="go" ${pending?.entries.length || pending?.reviews?.length ? '' : 'disabled'}>Import ${pending?.entries.length ?? ''} trades</button><div class="jd-spacer"></div><button class="jd-btn" data-x="close">Cancel</button></footer>`;
    };
    md.addEventListener('click', (ev) => {
      const t = (ev.target as HTMLElement).closest<HTMLElement>('[data-x]');
      if (!t) return;
      if (t.dataset.x === 'pick') md.querySelector<HTMLInputElement>('[data-file]')?.click();
      else if (t.dataset.x === 'close') closeOverlays();
      else if (t.dataset.x === 'go' && pending) void doImport(pending);
    });
    md.addEventListener('change', async (ev) => {
      const el = ev.target as HTMLInputElement;
      const f = el.files?.[0];
      if (!f) return;
      if (f.size > 50 * 1024 * 1024) return toast('That file is larger than 50 MB.');
      if (!J) await loading;
      const text = await f.text();
      const existing = all();
      const ids = new Set(existing.map((e) => e.id));
      const sig = (e: JEntry) => `${e.ts}|${e.symbol}|${e.entry}|${e.exit}|${e.qty}|${e.pnl}`;
      const sigs = new Set(existing.map(sig));
      const fresh = (es: JEntry[]) => es.filter((e) => !ids.has(e.id) && !sigs.has(sig(e)));
      if (/\.json$/i.test(f.name) || text.trimStart().startsWith('{')) {
        const b = parseBackup(text);
        if (!b) return toast('That is not a TradeMax journal backup.');
        const es = fresh(b.entries);
        pending = { entries: es, fields: b.fields.length ? sanitizeFields(b.fields) : undefined, reviews: b.reviews as SessionReview[], note: `Backup from ${b.exportedAt.slice(0, 10) || 'unknown date'}: ${b.entries.length} trades (${es.length} new), ${b.reviews.length} day notes, ${b.fields.length} fields.` };
      } else {
        const r = importCsv(text, fields, {});
        const es = fresh(r.entries);
        const mapped = Object.entries(r.mapping)
          .map(([k, v]) => `${k} ← “${v}”`)
          .join(', ');
        pending = { entries: es, note: `${r.entries.length} trades read (${es.length} new${r.skipped ? `, ${r.skipped} rows skipped` : ''}). Columns: ${mapped || 'none recognised'}.` };
      }
      render();
    });
    const doImport = async (p: NonNullable<typeof pending>) => {
      if (!J) await loading;
      if (!J) return;
      for (const e of p.entries) await J.add(e);
      let notes = 0;
      if (p.reviews)
        for (const r of p.reviews)
          if (r && typeof r.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.date) && !J.review(r.date)) {
            await J.reviewSession(r.date, GRADES.includes(r.grade) ? r.grade : 'B', typeof r.notes === 'string' ? r.notes : '', typeof r.followedPlan === 'boolean' ? r.followedPlan : undefined);
            notes++;
          }
      if (p.fields && confirm('Also replace your journal fields with the ones in this backup?')) {
        fields = p.fields;
        saveFields();
      }
      changed();
      toast(`Imported ${p.entries.length} trades${notes ? ` and ${notes} day notes` : ''}.`);
      closeOverlays();
      shell();
    };
    render();
  };

  // ── Export ──
  const download = (name: string, data: BlobPart, type: string) => {
    const url = URL.createObjectURL(new Blob([data], { type }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  const stamp = () => dayKey(Date.now());
  let menuEl: HTMLElement | undefined;
  const closeMenu = () => {
    menuEl?.remove();
    menuEl = undefined;
  };
  const openExportMenu = (anchor: HTMLElement) => {
    closeMenu();
    const r = anchor.getBoundingClientRect();
    const m = document.createElement('div');
    m.className = 'jd-menu';
    m.style.top = `${r.bottom + 6}px`;
    m.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
    const n = view().length;
    m.innerHTML = `<button data-ex="pdf">📄 PDF report<small>Summary, equity, calendar, breakdowns, trade log · ${n} trades</small></button>
<button data-ex="xlsx">📊 Excel workbook (.xlsx)<small>Summary, trades, daily, monthly and breakdown sheets</small></button>
<button data-ex="csv">🧾 CSV<small>Every trade with your custom fields</small></button>
<button data-ex="json">💾 Full backup (.json)<small>All trades, day notes and fields — restore with Import</small></button>`;
    document.body.append(m);
    menuEl = m;
    m.addEventListener('click', (ev) => {
      const b = (ev.target as HTMLElement).closest<HTMLElement>('[data-ex]');
      if (!b) return;
      closeMenu();
      void doExport(b.dataset.ex!);
    });
  };
  const doExport = async (kind: string) => {
    if (!J) await loading;
    const es = view();
    const label = rangeLabel();
    try {
      if (kind === 'pdf') {
        const notes = new Set(reviews().map((r) => r.date));
        download(`trading-journal-${stamp()}.pdf`, buildJournalPdf(es, fields, { rangeLabel: label, currency: P.currency, startBalance: P.startBalance, dayNotes: notes }) as BlobPart, 'application/pdf');
      } else if (kind === 'xlsx') download(`trading-journal-${stamp()}.xlsx`, buildXlsx(workbookSheets(es, fields, { startBalance: P.startBalance, currency: P.currency })) as BlobPart, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      else if (kind === 'csv') download(`trading-journal-${stamp()}.csv`, '﻿' + toCsv(es, fields), 'text/csv;charset=utf-8');
      else download(`trademax-journal-backup-${stamp()}.json`, toBackup(all(), fields, reviews()), 'application/json');
      toast(kind === 'json' ? 'Backup saved.' : `Exported ${es.length} trades (${label}).`);
    } catch (e) {
      toast(`Export failed: ${String((e as Error)?.message ?? e).slice(0, 80)}`);
    }
  };

  // ── Settings (currency, starting balance) ──
  const openSettings = () => {
    const md = openLayer('modal');
    md.style.width = 'min(440px, 96vw)';
    md.innerHTML = `<header>Journal settings<div class="jd-spacer"></div><button class="jd-btn icon" data-x="close">✕</button></header>
<div class="content"><div class="jd-form">
<label class="jd-f"><span>Currency symbol</span><input data-s="currency" value="${esc(P.currency)}" maxlength="4"></label>
<label class="jd-f"><span>Starting balance (for drawdown %)</span><input type="number" step="any" min="0" data-s="startBalance" value="${P.startBalance || ''}"></label>
<label class="jd-f full" style="flex-direction:row;align-items:center;gap:8px"><input type="checkbox" data-s="autoFill" ${P.autoFill ? 'checked' : ''} style="width:auto"><span style="font-size:13px;color:var(--jd-ink)">Auto-fill new trades from the open position, the newest Long / Short drawing, or the chart (symbol, side, size, prices, timeframe, account, point value, fees, last setup)</span></label>
<label class="jd-f full" style="flex-direction:row;align-items:center;gap:8px"><input type="checkbox" data-s="autoSnap" ${P.autoSnap ? 'checked' : ''} style="width:auto"><span style="font-size:13px;color:var(--jd-ink)">Attach a chart snapshot to new trades</span></label>
</div><div class="jd-mute" style="margin-top:10px;font-size:12px">Point values and fees are remembered per symbol from the trade form.</div></div>
<footer><button class="jd-btn primary" data-x="save">Save</button><div class="jd-spacer"></div><button class="jd-btn" data-x="close">Cancel</button></footer>`;
    md.addEventListener('click', (ev) => {
      const t = (ev.target as HTMLElement).closest<HTMLElement>('[data-x]');
      if (!t) return;
      if (t.dataset.x === 'save') {
        P.currency = (md.querySelector<HTMLInputElement>('[data-s="currency"]')?.value ?? '$').slice(0, 4);
        const sb = Number(md.querySelector<HTMLInputElement>('[data-s="startBalance"]')?.value);
        P.startBalance = Number.isFinite(sb) && sb > 0 ? sb : 0;
        P.autoFill = !!md.querySelector<HTMLInputElement>('[data-s="autoFill"]')?.checked;
        P.autoSnap = !!md.querySelector<HTMLInputElement>('[data-s="autoSnap"]')?.checked;
        savePrefs();
        changed('prefs');
        shell();
      }
      closeOverlays();
    });
  };

  // ── Toast ──
  let toastTimer = 0;
  const toast = (text: string) => {
    document.querySelector('.jd-toast')?.remove();
    const t = document.createElement('div');
    t.className = 'jd-toast';
    t.setAttribute('role', 'status');
    t.textContent = text;
    document.body.append(t);
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => t.remove(), 2600);
  };

  // ── Dashboard events ──
  root.addEventListener('click', (ev) => {
    const t = ev.target as HTMLElement;
    if (t.matches('input[type="checkbox"][data-sel]')) {
      ev.stopPropagation();
      const id = (t as HTMLInputElement).dataset.sel!;
      if ((t as HTMLInputElement).checked) selected.add(id);
      else selected.delete(id);
      body();
      return;
    }
    if (t.matches('input[data-selall]')) {
      selected = (t as HTMLInputElement).checked ? new Set(view().map((e) => e.id)) : new Set();
      body();
      return;
    }
    const b = t.closest<HTMLElement>('[data-preset],[data-tab],[data-act],[data-cal],[data-calview],[data-day],[data-month],[data-sort],tr[data-edit]');
    if (!b) return;
    if (b.dataset.preset) {
      P.preset = b.dataset.preset as Preset;
      if (P.preset === 'custom' && !P.from) {
        P.from = dayKey(rangeOf('month').from ?? Date.now());
        P.to = dayKey(Date.now());
      }
      savePrefs();
      shell();
    } else if (b.dataset.tab) {
      P.tab = b.dataset.tab as Tab;
      savePrefs();
      shell();
    } else if (b.dataset.cal) {
      if (b.dataset.cal === 'today') {
        P.calY = new Date().getFullYear();
        P.calM = new Date().getMonth();
      } else if (P.calView === 'year') P.calY += Number(b.dataset.cal);
      else {
        const d = new Date(P.calY, P.calM + Number(b.dataset.cal), 1);
        P.calY = d.getFullYear();
        P.calM = d.getMonth();
      }
      savePrefs();
      body();
    } else if (b.dataset.calview) {
      P.calView = b.dataset.calview as 'month' | 'year';
      savePrefs();
      body();
    } else if (b.dataset.month) {
      P.calM = Number(b.dataset.month);
      P.calView = 'month';
      savePrefs();
      body();
    } else if (b.dataset.day) openDay(b.dataset.day);
    else if (b.dataset.sort) {
      P.sortDir = P.sortKey === b.dataset.sort ? ((-P.sortDir) as 1 | -1) : b.dataset.sort === 'ts' || b.dataset.sort === 'net' ? -1 : 1;
      P.sortKey = b.dataset.sort;
      savePrefs();
      body();
    } else if (b.dataset.edit) {
      const e = all().find((x) => x.id === b.dataset.edit);
      if (e) openEditor(e);
    } else if (b.dataset.act) {
      switch (b.dataset.act) {
        case 'new':
          openEditor();
          break;
        case 'import':
          openImport();
          break;
        case 'export':
          openExportMenu(b);
          break;
        case 'fields':
          openFields();
          break;
        case 'settings':
          openSettings();
          break;
        case 'popout':
          popOut();
          break;
        case 'close':
          if (standalone) window.close();
          else close();
          break;
        case 'more':
          showRows += 500;
          body();
          break;
        case 'bulkdel':
          if (J && selected.size && confirm(`Delete ${selected.size} selected trades? This cannot be undone.`))
            void (async () => {
              const n = selected.size;
              for (const id of selected) await J!.remove(id);
              changed();
              toast(`Deleted ${n} trades.`);
              selected = new Set();
              shell();
            })();
          break;
      }
    }
  });
  let typing = 0;
  root.addEventListener('input', (ev) => {
    const el = ev.target as HTMLInputElement;
    if (el.dataset.k === 'text') {
      P.f.text = el.value;
      clearTimeout(typing);
      typing = window.setTimeout(() => {
        savePrefs();
        body();
      }, 180);
    }
  });
  root.addEventListener('change', (ev) => {
    const el = ev.target as HTMLInputElement;
    const k = el.dataset.k;
    if (k === 'from' || k === 'to') P[k] = el.value;
    else if (k === 'symbol' || k === 'account') P.f[k] = el.value;
    else if (k === 'side') P.f.side = el.value as Prefs['f']['side'];
    else if (k === 'result') P.f.result = el.value as Prefs['f']['result'];
    else if (el.dataset.cf) P.f.custom[el.dataset.cf] = el.value;
    else return;
    selected = new Set();
    savePrefs();
    shell();
  });
  document.addEventListener('click', (ev) => {
    if (menuEl && !menuEl.contains(ev.target as Node) && !(ev.target as HTMLElement).closest('[data-act="export"]')) closeMenu();
  });
  document.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && !ev.shiftKey && !ev.altKey && (ev.key === 'j' || ev.key === 'J')) {
      ev.preventDefault();
      if (root.hidden) open();
      else close();
      return;
    }
    if (root.hidden) return;
    if (ev.key === 'Escape') {
      const full = document.querySelector('.jd-img-full');
      if (full) full.remove();
      else if (menuEl) closeMenu();
      else if (overlay.length) closeOverlays();
      else close();
      ev.stopPropagation();
      return;
    }
    const tgt = ev.target as HTMLElement;
    const inField = tgt instanceof HTMLInputElement || tgt instanceof HTMLTextAreaElement || tgt instanceof HTMLSelectElement || tgt.isContentEditable;
    if (!inField && !overlay.length && (ev.key === 'n' || ev.key === 'N') && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      ev.preventDefault();
      openEditor();
    }
  });

  const open = () => {
    root.hidden = false;
    selected = new Set();
    showRows = 200;
    shell();
    // Always re-read the store so trades recorded elsewhere (paper / strategy fills) are current.
    void load().then(() => {
      if (!root.hidden) shell();
    });
  };
  const close = () => {
    closeOverlays();
    closeMenu();
    root.hidden = true;
  };
  /** Opens the journal in its own window (desktop app) or a browser tab, and closes this overlay. */
  const popOut = () => {
    const desk = (window as unknown as { trademaxDesktop?: { openToolWindow?: (t: string) => Promise<{ ok?: boolean; error?: string }> } }).trademaxDesktop;
    if (desk?.openToolWindow) {
      void desk.openToolWindow('journal').then((r) => {
        if (r?.error) toast(r.error);
        else close();
      });
      return;
    }
    const w = window.open('./journal.html', 'tm-journal', 'width=1280,height=860');
    if (w) close();
    else toast('Pop-ups are blocked for this page.');
  };

  // Another journal window changed something → reload what is shown here.
  if (bc)
    bc.addEventListener('message', (ev: MessageEvent) => {
      const m = ev.data as { type?: string; what?: string };
      if (m?.type !== 'changed') return;
      if (m.what === 'fields') {
        try {
          fields = sanitizeFields(JSON.parse(localStorage.getItem(FIELDS_KEY) ?? 'null'));
        } catch {
          /* keep the current list */
        }
      }
      if (m.what === 'prefs') Object.assign(P, { ...readPrefs(), tab: P.tab, preset: P.preset, f: P.f, calY: P.calY, calM: P.calM, calView: P.calView });
      if (!root.hidden)
        void load().then(() => {
          if (!root.hidden && !overlay.length) shell();
        });
    });

  if (standalone) {
    // A detached journal window: always open; refresh when it regains focus (trades recorded in the main window).
    open();
    window.addEventListener('focus', () => {
      if (!overlay.length)
        void load().then(() => {
          if (!overlay.length) shell();
        });
    });
    bc?.postMessage({ type: 'ctx-req' });
    return { open };
  }

  // ── Ribbon buttons: Home and Trade ──
  const addButton = (paneSel: string) => {
    const pane = document.querySelector<HTMLElement>(paneSel);
    if (!pane || pane.querySelector('.jd-open')) return;
    const g = document.createElement('div');
    g.className = 'rgroup';
    g.dataset.rfitPin = '1';
    g.innerHTML = `<div class="rrow"><button class="rbig jd-open" title="Trading journal: record trades, calendar, analytics, PDF / Excel export (Ctrl+J)"><span>📒</span>Journal</button></div><div class="rcap">Journal</div>`;
    pane.append(g);
    g.querySelector('button')!.addEventListener('click', open);
  };
  addButton('[data-rpane="home"]');
  addButton('[data-rpane="tradeR"]');

  return { open };
}
