import { describe, expect, it } from 'vitest';
import { coerce, DEFAULT_FIELDS, fmtValue, sanitizeFields } from '../src/journal/fields';
import { importCsv, num, parseBackup, parseCsv, parseDate, toBackup, toCsv, workbookSheets } from '../src/journal/journalIo';
import { applyFilter, autoCalc, breakdown, daily, dayKey, equity, JEntry, kpis, monthGrid, rHistogram } from '../src/journal/journalStats';
import { PdfDoc, winAnsi } from '../src/journal/pdf';
import { buildJournalPdf } from '../src/journal/report';
import { buildXlsx, colName, crc32, excelDate } from '../src/journal/xlsx';

let n = 0;
const T = (y: number, m: number, d: number, h = 10) => new Date(y, m - 1, d, h).getTime();
function E(ts: number, pnl: number, extra: Partial<JEntry> = {}): JEntry {
  return { id: `e${n++}`, ts, exitTs: ts + 3_600_000, symbol: 'XAUUSD', side: 'long', qty: 1, entry: 100, exit: 100 + pnl, pnl, r: pnl / 10, tags: [], grade: 'B', notes: '', mistakes: [], ...extra };
}

describe('journal statistics', () => {
  const es = [E(T(2026, 3, 2), 100), E(T(2026, 3, 2, 14), -40), E(T(2026, 3, 3), -60, { fees: 5 }), E(T(2026, 3, 5), 200), E(T(2026, 3, 9), 0)];

  it('KPIs: net after fees, win rate, profit factor, drawdown, streaks', () => {
    const k = kpis(es);
    expect(k.trades).toBe(5);
    expect(k.wins).toBe(2);
    expect(k.losses).toBe(2);
    expect(k.breakeven).toBe(1);
    expect(k.winRate).toBeCloseTo(0.5, 9);
    expect(k.netPnl).toBe(195); // 100 − 40 − 65 + 200
    expect(k.fees).toBe(5);
    expect(k.profitFactor).toBeCloseTo(300 / 105, 9);
    expect(k.maxDrawdown).toBe(105); // 100 → −5
    expect(k.maxLossStreak).toBe(2);
    expect(k.bestDay).toEqual({ day: '2026-03-05', pnl: 200 });
    expect(k.worstDay).toEqual({ day: '2026-03-03', pnl: -65 });
    expect(k.greenDays).toBe(2);
    expect(k.redDays).toBe(1);
    expect(k.avgHoldMs).toBe(3_600_000);
  });

  it('daily totals with the running cumulative, and the equity drawdown', () => {
    const d = daily(es);
    expect(d.map((x) => [x.day, x.pnl, x.trades, x.cum])).toEqual([
      ['2026-03-02', 60, 2, 60],
      ['2026-03-03', -65, 1, -5],
      ['2026-03-05', 200, 1, 195],
      ['2026-03-09', 0, 1, 195],
    ]);
    const eq = equity(es);
    expect(eq.map((p) => p.dd)).toEqual([0, -40, -105, 0, 0]);
  });

  it('month grid starts on Monday, pads with neighbour days, totals weeks and the month', () => {
    const g = monthGrid(2026, 2, daily(es)); // March 2026 starts on a Sunday
    expect(g.weeks[0].days[0].day).toBe('2026-02-23');
    expect(g.weeks[0].days[6]).toMatchObject({ day: '2026-03-01', dom: 1, inMonth: true });
    expect(g.weeks.every((w) => w.days.length === 7)).toBe(true);
    expect(g.weeks[g.weeks.length - 1].days[6].day).toBe('2026-04-05');
    expect(g.weeks[1].pnl).toBe(195); // Mar 2–8
    expect(g.weeks[1].trades).toBe(4);
    expect(g).toMatchObject({ pnl: 195, trades: 5, green: 2, red: 1 });
  });

  it('auto P&L / R from prices and the point value (shorts mirrored)', () => {
    expect(autoCalc({ side: 'long', qty: 2, entry: 100, exit: 103, stop: 98, pointValue: 10 })).toEqual({ pnl: 60, r: 1.5 });
    expect(autoCalc({ side: 'short', qty: 1, entry: 100, exit: 103, stop: 102 })).toEqual({ pnl: -3, r: -1.5 });
    expect(autoCalc({ side: 'long', qty: 1, entry: 100, exit: 101 }).r).toBe(0); // no stop → no R
  });

  it('breakdowns, filters and the R histogram', () => {
    const tagged = [E(T(2026, 3, 2), 50, { tags: ['A', 'B'], custom: { setup: 'Breakout' } }), E(T(2026, 3, 3), -20, { tags: ['A'], custom: { setup: 'Pullback' } }), E(T(2026, 3, 4), 10)];
    const byTag = breakdown(tagged, (e) => e.tags);
    expect(byTag.find((g) => g.key === 'A')).toMatchObject({ trades: 2, pnl: 30, wins: 1, losses: 1 });
    expect(byTag.find((g) => g.key === '(none)')?.trades).toBe(1);
    expect(applyFilter(tagged, { custom: { setup: 'Breakout' } }).length).toBe(1);
    expect(applyFilter(tagged, { result: 'loss' }).length).toBe(1);
    expect(applyFilter(tagged, { text: 'pullback' }).length).toBe(1);
    expect(applyFilter(tagged, { from: T(2026, 3, 3, 0) }).length).toBe(2);
    const h = rHistogram([E(0, 0, { r: -4 }), E(0, 0, { r: -0.5 }), E(0, 0, { r: 2.2 }), E(0, 0, { r: 7 })]);
    expect(h[0].count).toBe(1);
    expect(h.find((b) => b.label === '-1…0R')?.count).toBe(1);
    expect(h.find((b) => b.label === '2…3R')?.count).toBe(1);
    expect(h[h.length - 1].count).toBe(1);
    expect(dayKey(T(2026, 12, 31, 23))).toBe('2026-12-31');
  });
});

describe('custom fields', () => {
  it('sanitises: drops invalid, makes ids unique, keeps options for dropdowns only', () => {
    const f = sanitizeFields([{ label: 'Setup', type: 'select', options: ['A', 'A', ' B '] }, { label: 'Setup', type: 'text', options: ['x'] }, { label: '', type: 'text' }, { label: 'Bad', type: 'nope' }]);
    expect(f.map((x) => x.id)).toEqual(['setup', 'setup2']);
    expect(f[0].options).toEqual(['A', 'B']);
    expect(f[1].options).toBeUndefined();
    expect(sanitizeFields(null).length).toBe(DEFAULT_FIELDS.length);
  });
  it('coerces and formats values by type', () => {
    const rating = { id: 'r', label: 'R', type: 'rating' as const };
    expect(coerce(rating, '4')).toBe(4);
    expect(coerce(rating, '9')).toBeNull();
    expect(coerce({ id: 'c', label: 'C', type: 'checkbox' }, 'yes')).toBe(true);
    expect(coerce({ id: 'm', label: 'M', type: 'multi' }, 'a | b;c')).toEqual(['a', 'b', 'c']);
    expect(coerce({ id: 'n', label: 'N', type: 'number' }, '1,250.5')).toBe(1250.5);
    expect(fmtValue(rating, 3)).toBe('★★★☆☆');
  });
});

describe('import / export', () => {
  it('parses CSV with quotes, embedded commas / newlines and ; separators', () => {
    expect(parseCsv('a,b\n"x, y","he said ""hi""\nbye"\n')).toEqual([
      ['a', 'b'],
      ['x, y', 'he said "hi"\nbye'],
    ]);
    expect(parseCsv('a;b\r\n1;2\r\n')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    expect(num('(1,234.50)')).toBe(-1234.5);
    expect(num('1.234,56')).toBe(1234.56);
    expect(num('$−3')).toBe(-3);
  });

  it('does not read FX prices as European thousands; comma decimals parse', () => {
    expect(num('1.085')).toBe(1.085);
    expect(num('151.234')).toBe(151.234);
    expect(num('4512,25')).toBe(4512.25);
    expect(num('1,234')).toBe(1234);
    expect(num('1.234', ';')).toBe(1234);
    expect(num('4512,25', ';')).toBe(4512.25);
    const r = importCsv('Date;Symbol;Side;Entry;Exit;Profit\n2026-03-02 09:30;ES;buy;4512,25;4515,50;1.234,50\n', DEFAULT_FIELDS);
    expect(r.entries[0]).toMatchObject({ entry: 4512.25, exit: 4515.5, pnl: 1234.5 });
    const fx = importCsv('Date,Symbol,Side,Entry,Exit\n2026-03-02 09:30,EURUSD,buy,1.085,1.087\n', DEFAULT_FIELDS);
    expect(fx.entries[0]).toMatchObject({ entry: 1.085, exit: 1.087 });
  });

  it('re-imports its own CSV export without losing P&L, rating, grade or mistakes', () => {
    const e = E(T(2026, 3, 2), 250, { fees: 5, grade: 'A', mistakes: ['chased', 'early exit'], tags: ['x'], custom: { rating: 3, setup: 'Breakout' } });
    const r = importCsv(toCsv([e], DEFAULT_FIELDS), DEFAULT_FIELDS);
    expect(r.mapping.pnl).toBe('Gross P&L');
    expect(r.entries[0]).toMatchObject({ pnl: 250, fees: 5, grade: 'A', mistakes: ['chased', 'early exit'], tags: ['x'] });
    expect(r.entries[0].custom?.rating).toBe(3);
    expect(coerce({ id: 'r', label: 'R', type: 'rating' }, '★★★★☆')).toBe(4);
  });

  it('parses common date formats', () => {
    expect(parseDate('2026-03-05 14:30')).toBe(new Date(2026, 2, 5, 14, 30).getTime());
    expect(parseDate('25/03/2026')).toBe(new Date(2026, 2, 25).getTime());
    expect(parseDate('03/25/2026', '09:15')).toBe(new Date(2026, 2, 25, 9, 15).getTime());
    expect(parseDate('1767225600')).toBe(1_767_225_600_000);
  });

  it('imports a broker-style CSV, detecting columns, sides, fees and custom fields', () => {
    const csv = 'Open Time,Instrument,Type,Lots,Open Price,Close Price,S/L,Profit,Commission,Setup,Comment\n2026-03-02 09:30,XAUUSD,buy,0.5,2300,2310,2295,500,-7,Breakout,"good, patient"\n2026-03-03 10:00,EURUSD,Sell,1,1.1000,1.0950,,,0,Pullback,\nbad row,,,,,,,,,,\n';
    const r = importCsv(csv, DEFAULT_FIELDS, { pointValue: 100000 });
    expect(r.skipped).toBe(1);
    expect(r.mapping).toMatchObject({ date: 'Open Time', symbol: 'Instrument', side: 'Type', qty: 'Lots', entry: 'Open Price', exit: 'Close Price', pnl: 'Profit', fees: 'Commission', notes: 'Comment' });
    const [a, b] = r.entries;
    expect(a).toMatchObject({ symbol: 'XAUUSD', side: 'long', qty: 0.5, entry: 2300, exit: 2310, stop: 2295, pnl: 500, fees: 7, notes: 'good, patient', source: 'import' });
    expect(a.r).toBe(2);
    expect(a.custom?.setup).toBe('Breakout');
    expect(b.side).toBe('short');
    expect(b.pnl).toBe(500); // auto: 0.005 × 1 × 100 000
  });

  it('CSV export neutralises formulas and round-trips a JSON backup', () => {
    const e = E(T(2026, 3, 2), 100, { notes: '=HYPERLINK("x")', custom: { setup: 'Breakout' } });
    const csv = toCsv([e], DEFAULT_FIELDS);
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv.split('\r\n')[0]).toContain('Setup');
    const back = parseBackup(toBackup([e], DEFAULT_FIELDS, [{ date: '2026-03-02', notes: 'ok' }]));
    expect(back?.entries[0]).toEqual(e);
    expect(back?.reviews.length).toBe(1);
    expect(parseBackup('{"nope":1}')).toBeUndefined();
  });
});

describe('Excel and PDF writers', () => {
  it('CRC-32 and column names', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    expect([colName(0), colName(25), colName(26), colName(701), colName(702)]).toEqual(['A', 'Z', 'AA', 'ZZ', 'AAA']);
    expect(excelDate(new Date(2026, 0, 1))).toBeCloseTo(46023, 9); // Excel serial of 2026-01-01 00:00 (local)
    expect(excelDate(new Date(2026, 0, 1, 12))).toBeCloseTo(46023.5, 9);
  });

  it('builds a valid xlsx ZIP: every entry present with a matching CRC', () => {
    const es = [E(T(2026, 3, 2), 100, { custom: { setup: 'Breakout', rating: 4 } }), E(T(2026, 3, 3), -50)];
    const bytes = buildXlsx(workbookSheets(es, DEFAULT_FIELDS));
    const dv = new DataView(bytes.buffer);
    const names: string[] = [];
    let o = 0;
    while (dv.getUint32(o, true) === 0x04034b50) {
      const crc = dv.getUint32(o + 14, true), size = dv.getUint32(o + 18, true), nl = dv.getUint16(o + 26, true);
      const name = new TextDecoder().decode(bytes.subarray(o + 30, o + 30 + nl));
      const data = bytes.subarray(o + 30 + nl, o + 30 + nl + size);
      expect(crc32(data)).toBe(crc);
      names.push(name);
      if (name === 'xl/worksheets/sheet2.xml') {
        const xml = new TextDecoder().decode(data);
        expect(xml).toContain('<t xml:space="preserve">XAUUSD</t>');
        expect(xml).toContain('<autoFilter ref="A1:');
      }
      o += 30 + nl + size;
    }
    expect(names).toEqual(expect.arrayContaining(['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/styles.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml']));
    // End of central directory points at the right number of entries.
    const eocd = bytes.length - 22;
    expect(dv.getUint32(eocd, true)).toBe(0x06054b50);
    expect(dv.getUint16(eocd + 10, true)).toBe(names.length);
  });

  it('PDF: valid header, xref offsets point at their objects, text escaped', () => {
    const d = new PdfDoc();
    d.text(10, 20, 'P&L (net) – €5 \\ ok', { bold: true });
    d.rect(10, 30, 50, 20, { fill: '#ff0000' });
    d.newPage();
    d.text(10, 20, 'page 2');
    const bytes = d.toBytes({ title: 'T' });
    const s = String.fromCharCode(...bytes);
    expect(s.startsWith('%PDF-1.4')).toBe(true);
    expect(s.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(s).toContain('/Count 2');
    expect(s).toContain('(P&L \\(net\\) \\226 \\2005 \\\\ ok)');
    const xref = Number(s.match(/startxref\n(\d+)/)![1]);
    expect(s.slice(xref, xref + 4)).toBe('xref');
    const offs = s.slice(xref).match(/(\d{10}) 00000 n/g)!.map((x) => Number(x.slice(0, 10)));
    offs.forEach((off, i) => expect(s.slice(off).startsWith(`${i + 1} 0 obj`)).toBe(true));
    expect(winAnsi('é€✓')).toEqual([0xe9, 0x80, 63]);
  });

  it('builds the journal report over several pages', () => {
    const es: JEntry[] = [];
    for (let i = 0; i < 80; i++) es.push(E(T(2026, 1 + Math.floor(i / 30), 1 + (i % 28)), i % 3 ? 25 : -40, { custom: { setup: i % 2 ? 'Breakout' : 'Pullback' } }));
    const bytes = buildJournalPdf(es, DEFAULT_FIELDS, { rangeLabel: 'All time', currency: '$' });
    const s = String.fromCharCode(...bytes.subarray(0, Math.min(bytes.length, 400_000)));
    const pages = Number(s.match(/\/Count (\d+)/)![1]);
    // Summary + 3 calendar months + breakdowns + ≥ 2 trade-log pages.
    expect(pages).toBeGreaterThanOrEqual(7);
    expect(s).toContain('Trade log');
  });
});
