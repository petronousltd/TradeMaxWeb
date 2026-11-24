import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, docx, ReportDoc, reportHtml, xlsx, zip } from '../src/report/export';

const T0 = Date.UTC(2026, 9, 24);
const doc: ReportDoc = {
  title: 'TradeMax backtest report',
  subtitle: 'POI · CISD · Deriv & <Vest>',
  generated: '24 Oct → 24 Nov 2026',
  verdict: '245 trades, 19.6 % won.',
  kpis: [
    ['Net profit', '+$4,101.20', 'end $14,101.20'],
    ['Win rate', '19.6 %', '95 % range 15–25 %'],
  ],
  equity: [
    [T0, 10_000],
    [T0 + 86_400_000, 10_400],
    [T0 + 2 * 86_400_000, 10_200],
  ],
  startBalance: 10_000,
  from: T0,
  to: T0 + 3 * 86_400_000,
  monthly: [['Oct 26', 4]],
  insights: ['Shorts carried the result & longs lost.'],
  steps: ['Risk 0.5 % a trade.'],
  ai: '## Verdict\n- **Edge**: small',
  tables: [{ title: 'By feed', head: ['Feed', 'Trades', 'R'], rows: [['Deriv', 219, 24.75], ['Vest', 26, -4.24]] }],
  trades: { title: 'Trades', head: ['Market', 'R'], rows: [['R_25', 7.63]] },
  note: 'Not financial advice.',
};

describe('report exports', () => {
  it('crc32 and zip headers', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    const z = zip([{ name: 'a.txt', data: 'hi' }]);
    expect(String.fromCharCode(z[0], z[1])).toBe('PK');
    expect(new DataView(z.buffer).getUint32(z.length - 22, true)).toBe(0x06054b50);
  });

  it('xlsx, docx and html are written (the files are checked by a zip/XML parser outside the test)', () => {
    const x = xlsx([
      { name: 'Summary', rows: [['Measure', 'Value'], ['Trades', 245], ['Note', 'a & b <c>']] },
      { name: 'By/feed?', rows: [['Feed', 'R'], ['Deriv', 24.75]] },
    ]);
    const d = docx(doc);
    const h = reportHtml(doc);
    expect(h).toContain('&#60;Vest&#62;');
    expect(h).toContain('<svg');
    const dir = process.env.REPORT_EXPORT_DIR;
    if (dir) {
      writeFileSync(join(dir, 'sample.xlsx'), x);
      writeFileSync(join(dir, 'sample.docx'), d);
      writeFileSync(join(dir, 'sample.html'), h);
    }
    expect(x.length).toBeGreaterThan(1000);
    expect(d.length).toBeGreaterThan(1000);
  });
});
