/**
 * Journal PDF report: KPI cards, equity curve with drawdown, the calendar (one month per page, up to 12), breakdowns
 * by symbol / setup / weekday / session, and the full trade table over as many pages as needed. Landscape A4.
 */
import type { FieldDef } from './fields';
import { fmtValue } from './fields';
import { breakdown, daily, equity, JEntry, kpis, monthGrid, net, sessionOf, WEEKDAYS, weekdayOf } from './journalStats';
import { PdfDoc } from './pdf';

const C = { ink: '#111827', mute: '#6b7280', line: '#e5e7eb', up: '#059669', dn: '#dc2626', brand: '#1f2937', gold: '#b7791f', card: '#f9fafb' };

export interface ReportOpts {
  title?: string;
  rangeLabel?: string;
  currency?: string;
  startBalance?: number;
  /** Notes per local day (calendar dots). */
  dayNotes?: ReadonlySet<string>;
  now?: Date;
}

export function buildJournalPdf(entries: readonly JEntry[], fields: readonly FieldDef[], o: ReportOpts = {}): Uint8Array {
  const es = [...entries].sort((a, b) => a.ts - b.ts);
  const doc = new PdfDoc();
  const W = doc.W, H = doc.H, M = 32;
  const cur = o.currency ?? '';
  const money = (v: number) => `${v < 0 ? '−' : ''}${cur}${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const col = (v: number) => (v > 0 ? C.up : v < 0 ? C.dn : C.mute);
  let page = 0;
  const header = (sub: string) => {
    doc.newPage();
    page++;
    doc.rect(0, 0, W, 46, { fill: C.brand });
    doc.text(M, 29, o.title ?? 'Trading Journal', { size: 16, bold: true, color: '#ffffff' });
    doc.text(W - M, 22, sub, { size: 10, color: '#d1d5db', align: 'right' });
    doc.text(W - M, 35, o.rangeLabel ?? '', { size: 9, color: '#9ca3af', align: 'right' });
    doc.text(W - M, H - 14, `Page ${page}  ·  Generated ${(o.now ?? new Date()).toLocaleString('en-US')}  ·  TradeMax`, { size: 7.5, color: C.mute, align: 'right' });
  };

  // ── Page 1: summary ──
  const k = kpis(es, o.startBalance ?? 0);
  header('Performance summary');
  const cards: Array<[string, string, string?]> = [
    ['Net P&L', money(k.netPnl), col(k.netPnl)],
    ['Win rate', `${(k.winRate * 100).toFixed(1)}%`],
    ['Profit factor', Number.isFinite(k.profitFactor) ? k.profitFactor.toFixed(2) : '∞'],
    ['Trades', String(k.trades)],
    ['Expectancy', money(k.expectancy), col(k.expectancy)],
    ['Avg win / loss', `${money(k.avgWin)} / ${money(k.avgLoss)}`],
    ['Max drawdown', money(-k.maxDrawdown), k.maxDrawdown > 0 ? C.dn : undefined],
    ['Total R', `${k.totalR >= 0 ? '+' : ''}${k.totalR.toFixed(2)}R`, col(k.totalR)],
    ['Best day', k.bestDay ? `${money(k.bestDay.pnl)}` : '–', k.bestDay ? col(k.bestDay.pnl) : undefined],
    ['Worst day', k.worstDay ? `${money(k.worstDay.pnl)}` : '–', k.worstDay ? col(k.worstDay.pnl) : undefined],
    ['Green / red days', `${k.greenDays} / ${k.redDays}`],
    ['Streak (max W / L)', `${k.maxWinStreak} / ${k.maxLossStreak}`],
  ];
  const cw = (W - 2 * M - 5 * 8) / 6, ch = 46;
  cards.forEach(([label, value, color], i) => {
    const x = M + (i % 6) * (cw + 8), y = 60 + Math.floor(i / 6) * (ch + 8);
    doc.rect(x, y, cw, ch, { fill: C.card, stroke: C.line });
    doc.text(x + 8, y + 15, label.toUpperCase(), { size: 7, color: C.mute, bold: true });
    doc.text(x + 8, y + 35, value, { size: 13, bold: true, color: color ?? C.ink, maxWidth: cw - 14 });
  });
  // Equity curve.
  const ex = M, ey = 180, ew = W - 2 * M, eh = 200;
  doc.text(ex, ey - 6, 'Equity curve (net, after fees)', { size: 10, bold: true });
  doc.rect(ex, ey, ew, eh, { stroke: C.line });
  const pts = equity(es, 0);
  if (pts.length) {
    const vals = [0, ...pts.map((p) => p.eq)];
    const lo = Math.min(...vals, ...pts.map((p) => p.eq + 0)), hi = Math.max(...vals);
    const span = hi - lo || 1;
    const X = (i: number) => ex + 6 + (i / Math.max(1, pts.length)) * (ew - 12);
    const Y = (v: number) => ey + eh - 8 - ((v - lo) / span) * (eh - 16);
    doc.line(ex, Y(0), ex + ew, Y(0), { color: C.line, dash: [3, 3] });
    // Drawdown area under the running peak.
    let peak = 0;
    const ddTop: Array<[number, number]> = [[X(0), Y(0)]];
    const ddBot: Array<[number, number]> = [[X(0), Y(0)]];
    pts.forEach((p, i) => {
      peak = Math.max(peak, p.eq);
      ddTop.push([X(i + 1), Y(peak)]);
      ddBot.push([X(i + 1), Y(p.eq)]);
    });
    doc.polyline([...ddTop, ...ddBot.reverse()], { color: '#fecaca', fill: '#fee2e2', width: 0.1 });
    doc.polyline([[X(0), Y(0)], ...pts.map((p, i) => [X(i + 1), Y(p.eq)] as [number, number])], { color: k.netPnl >= 0 ? C.up : C.dn, width: 1.6 });
    doc.text(ex + ew - 6, Y(hi) - 3, money(hi), { size: 7.5, color: C.mute, align: 'right' });
    doc.text(ex + ew - 6, Y(lo) + 9, money(lo), { size: 7.5, color: C.mute, align: 'right' });
  } else doc.text(ex + ew / 2, ey + eh / 2, 'No trades in this range', { size: 11, color: C.mute, align: 'center' });
  // Daily P&L bars.
  const days = daily(es);
  const by = M, bh = 120, bTop = ey + eh + 34;
  doc.text(by, bTop - 6, 'Daily net P&L', { size: 10, bold: true });
  doc.rect(by, bTop, ew, bh, { stroke: C.line });
  if (days.length) {
    const mx = Math.max(...days.map((d) => Math.abs(d.pnl)), 1);
    const bw = Math.max(1, Math.min(14, (ew - 12) / days.length - 1));
    const mid = bTop + bh / 2;
    doc.line(by, mid, by + ew, mid, { color: C.line });
    days.forEach((d, i) => {
      const x = by + 6 + (i * (ew - 12)) / days.length;
      const h = (Math.abs(d.pnl) / mx) * (bh / 2 - 6);
      doc.rect(x, d.pnl >= 0 ? mid - h : mid, bw, Math.max(0.5, h), { fill: d.pnl >= 0 ? C.up : C.dn });
    });
  }

  // ── Calendar pages (most recent 12 months with trades) ──
  const months = [...new Set(days.map((d) => d.day.slice(0, 7)))].slice(-12);
  for (const mk of months) {
    const [y, m] = mk.split('-').map(Number);
    const g = monthGrid(y, m - 1, days);
    const name = new Date(y, m - 1, 1).toLocaleString('en-US', { month: 'long', year: 'numeric' });
    header(`Calendar · ${name}`);
    doc.text(M, 70, name, { size: 15, bold: true });
    doc.text(W - M, 70, `${money(g.pnl)}  ·  ${g.trades} trades  ·  ${g.green} green / ${g.red} red days`, { size: 10, bold: true, color: col(g.pnl), align: 'right' });
    const gx = M, gy = 82, cols = 8, gw = (W - 2 * M) / cols, rowH = Math.min(70, (H - gy - 40) / (g.weeks.length + 0.4));
    [...WEEKDAYS, 'Week'].forEach((d, i) => doc.text(gx + i * gw + gw / 2, gy + 11, d, { size: 8, bold: true, color: C.mute, align: 'center' }));
    g.weeks.forEach((wk, wi) => {
      const yy = gy + 16 + wi * rowH;
      wk.days.forEach((c, di) => {
        const x = gx + di * gw;
        const s = c.inMonth ? c.stat : undefined;
        doc.rect(x + 1, yy + 1, gw - 2, rowH - 2, { fill: !c.inMonth ? '#f3f4f6' : s ? (s.pnl > 0 ? '#ecfdf5' : s.pnl < 0 ? '#fef2f2' : C.card) : '#ffffff', stroke: C.line });
        doc.text(x + 6, yy + 12, String(c.dom), { size: 8, color: c.inMonth ? C.mute : '#d1d5db' });
        if (c.inMonth && o.dayNotes?.has(c.day)) doc.rect(x + gw - 10, yy + 6, 4, 4, { fill: C.gold });
        if (s) {
          doc.text(x + gw / 2, yy + rowH / 2 + 4, money(s.pnl), { size: 10, bold: true, color: col(s.pnl), align: 'center', maxWidth: gw - 8 });
          doc.text(x + gw / 2, yy + rowH / 2 + 16, `${s.trades} trade${s.trades === 1 ? '' : 's'} · ${s.wins}W ${s.losses}L`, { size: 7, color: C.mute, align: 'center' });
        }
      });
      const x = gx + 7 * gw;
      doc.rect(x + 1, yy + 1, gw - 2, rowH - 2, { fill: C.card, stroke: C.line });
      doc.text(x + gw / 2, yy + rowH / 2 + 4, wk.trades ? money(wk.pnl) : '–', { size: 10, bold: true, color: col(wk.pnl), align: 'center', maxWidth: gw - 8 });
      if (wk.trades) doc.text(x + gw / 2, yy + rowH / 2 + 16, `${wk.trades} trades`, { size: 7, color: C.mute, align: 'center' });
    });
  }

  // ── Breakdowns ──
  header('Breakdowns');
  const setup = fields.find((f) => f.id === 'setup');
  const tables: Array<[string, ReturnType<typeof breakdown>]> = [
    ['By symbol', breakdown(es, (e) => e.symbol).slice(0, 14)],
    [setup ? 'By setup' : 'By tag', setup ? breakdown(es, (e) => (e.custom?.setup as string | undefined) ?? undefined).slice(0, 14) : breakdown(es, (e) => e.tags).slice(0, 14)],
    ['By weekday', breakdown(es, (e) => weekdayOf(e.ts))],
    ['By session', breakdown(es, (e) => sessionOf(e.ts))],
  ];
  const tw = (W - 2 * M - 16) / 2;
  tables.forEach(([title, rows], ti) => {
    const x = M + (ti % 2) * (tw + 16);
    let y = 66 + Math.floor(ti / 2) * 250;
    doc.text(x, y, title, { size: 11, bold: true });
    y += 8;
    const hs = ['', 'Trades', 'Win %', 'Net P&L', 'Avg', 'PF'];
    const xs = [x + 4, x + tw * 0.42, x + tw * 0.55, x + tw * 0.74, x + tw * 0.89, x + tw - 4];
    doc.rect(x, y, tw, 16, { fill: '#f3f4f6' });
    hs.forEach((h, i) => doc.text(xs[i], y + 11, h, { size: 7.5, bold: true, color: C.mute, align: i ? 'right' : 'left' }));
    y += 16;
    for (const r of rows) {
      doc.text(xs[0], y + 11, r.key, { size: 8.5, maxWidth: tw * 0.36 });
      doc.text(xs[1], y + 11, String(r.trades), { size: 8.5, align: 'right' });
      doc.text(xs[2], y + 11, `${(r.winRate * 100).toFixed(0)}%`, { size: 8.5, align: 'right' });
      doc.text(xs[3], y + 11, money(r.pnl), { size: 8.5, bold: true, color: col(r.pnl), align: 'right' });
      doc.text(xs[4], y + 11, money(r.avg), { size: 8.5, color: col(r.avg), align: 'right' });
      doc.text(xs[5], y + 11, Number.isFinite(r.profitFactor) ? r.profitFactor.toFixed(2) : '∞', { size: 8.5, align: 'right' });
      doc.line(x, y + 15, x + tw, y + 15, { color: C.line, width: 0.4 });
      y += 15;
    }
    if (!rows.length) doc.text(x + 4, y + 12, 'No data', { size: 8.5, color: C.mute });
  });

  // ── Trade log ──
  const tableFields = fields.filter((f) => f.inTable).slice(0, 3);
  const heads = ['Date', 'Time', 'Symbol', 'Side', 'Qty', 'Entry', 'Exit', 'Net P&L', 'R', ...tableFields.map((f) => f.label), 'Notes'];
  const widths = [52, 34, 62, 32, 36, 58, 58, 66, 34, ...tableFields.map(() => 70), 0];
  widths[widths.length - 1] = W - 2 * M - widths.slice(0, -1).reduce((a, b) => a + b, 0);
  const rightCols = new Set([4, 5, 6, 7, 8]);
  let y = 0;
  const tableHead = () => {
    header('Trade log');
    y = 62;
    doc.rect(M, y, W - 2 * M, 16, { fill: '#f3f4f6' });
    let x = M;
    heads.forEach((h, i) => {
      doc.text(rightCols.has(i) ? x + widths[i] - 4 : x + 4, y + 11, h, { size: 7.5, bold: true, color: C.mute, align: rightCols.has(i) ? 'right' : 'left', maxWidth: widths[i] - 6 });
      x += widths[i];
    });
    y += 16;
  };
  tableHead();
  if (!es.length) doc.text(M + 4, y + 14, 'No trades in this range', { size: 9, color: C.mute });
  for (const e of es) {
    if (y > H - 40) tableHead();
    const d = new Date(e.ts);
    const v = net(e);
    const cells = [
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
      `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
      e.symbol,
      e.side === 'long' ? 'Long' : 'Short',
      String(e.qty),
      String(e.entry),
      String(e.exit),
      money(v),
      `${e.r >= 0 ? '+' : ''}${e.r.toFixed(2)}`,
      ...tableFields.map((f) => fmtValue(f, e.custom?.[f.id]).replace(/[★☆]/g, (c) => (c === '★' ? '*' : ''))),
      e.notes.replace(/\s+/g, ' '),
    ];
    let x = M;
    cells.forEach((c, i) => {
      doc.text(rightCols.has(i) ? x + widths[i] - 4 : x + 4, y + 11, c, { size: 8, align: rightCols.has(i) ? 'right' : 'left', maxWidth: widths[i] - 6, bold: i === 7, color: i === 7 || i === 8 ? col(i === 7 ? v : e.r) : i === 3 ? (e.side === 'long' ? C.up : C.dn) : C.ink });
      x += widths[i];
    });
    doc.line(M, y + 15, W - M, y + 15, { color: C.line, width: 0.4 });
    y += 15;
  }
  return doc.toBytes({ title: o.title ?? 'Trading Journal' });
}
