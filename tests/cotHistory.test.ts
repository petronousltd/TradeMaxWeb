import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { cotHistoryUrl, filterCotText, parseCot, summarizeCot, unzipFirst } from '../src/positioning/cot';

/** A one-file zip (deflate) built by hand, like cftc.gov's yearly files. */
function zipOf(name: string, text: string): Uint8Array {
  const raw = Buffer.from(text);
  const comp = deflateRawSync(raw);
  const nm = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(comp.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(nm.length, 26);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(comp.length, 20);
  cd.writeUInt32LE(raw.length, 24);
  cd.writeUInt16LE(nm.length, 28);
  cd.writeUInt32LE(0, 42);
  const cdOff = local.length + nm.length + comp.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length + nm.length, 12);
  eocd.writeUInt32LE(cdOff, 16);
  return new Uint8Array(Buffer.concat([local, nm, comp, cd, nm, eocd]));
}

const LEGACY = [
  '"Market and Exchange Names","As of Date in Form YYMMDD","As of Date in Form YYYY-MM-DD","Open Interest (All)","Noncommercial Positions-Long (All)","Noncommercial Positions-Short (All)","Commercial Positions-Long (All)","Commercial Positions-Short (All)","Nonreportable Positions-Long (All)","Nonreportable Positions-Short (All)"',
  '"GOLD - COMMODITY EXCHANGE INC.",261201,2026-12-01,500000,250000,50000,100000,300000,30000,30000',
  '"SILVER - COMMODITY EXCHANGE INC.",261201,2026-12-01,100000,50000,10000,20000,60000,5000,5000',
  '"GOLD - COMMODITY EXCHANGE INC.",261208,2026-12-08,510000,260000,40000,100000,320000,31000,31000',
].join('\n');

describe('COT history files', () => {
  it('reads the legacy text columns (spelled-out names)', () => {
    const rows = parseCot(LEGACY);
    expect(rows[0].net.nonCommercial).toBe(200000);
    expect(rows[0].net.commercial).toBe(-200000);
    expect(rows[0].net.nonRept).toBe(0);
    expect(rows[0].date).toBe('2026-12-01');
    const s = summarizeCot(rows, 'GOLD - COMMODITY EXCHANGE INC.')!;
    expect(s.date).toBe('2026-12-08');
  });
  it('unzips a deflated yearly file and keeps only the asked market', async () => {
    const txt = await unzipFirst(zipOf('annual.txt', LEGACY));
    expect(txt).toBe(LEGACY);
    const only = filterCotText(txt, 'gold - commodity');
    expect(only.split('\n')).toHaveLength(3);
    expect(parseCot(only).every((r) => r.market.startsWith('GOLD'))).toBe(true);
  });
  it('builds the yearly file URLs', () => {
    expect(cotHistoryUrl('tff', 2026)).toBe('https://www.cftc.gov/files/dea/history/fut_fin_txt_2026.zip');
    expect(cotHistoryUrl('legacy', 2025)).toBe('https://www.cftc.gov/files/dea/history/deacot2025.zip');
  });
});
