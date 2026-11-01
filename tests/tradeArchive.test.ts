import { createRequire } from 'node:module';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { wireToFootprint } from '../src/feeds/tradeArchive';

const require = createRequire(import.meta.url);
const { parseLine, FootprintAgg, zipEntryStream, archiveDates, archiveUrl } = require('../electron/tradeArchive.cjs');

/** Minimal single-entry deflate zip (local header + data + central directory + EOCD). */
function makeZip(name: string, content: string): Buffer {
  const data = zlib.deflateRawSync(Buffer.from(content));
  const n = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(n.length, 26);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(data.length, 20);
  cd.writeUInt32LE(content.length, 24);
  cd.writeUInt16LE(n.length, 28);
  cd.writeUInt32LE(0, 42);
  const cdOffset = 30 + n.length + data.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(46 + n.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([local, n, data, cd, n, eocd]);
}

describe('free trade archives (electron/tradeArchive.cjs)', () => {
  it('parses Binance aggTrades and Bybit trading lines (real formats), skipping headers', () => {
    expect(parseLine('binance', 'agg_trade_id,price,quantity,first_trade_id,last_trade_id,transact_time,is_buyer_maker')).toBeUndefined();
    expect(parseLine('binance', '255278834,0.3296,583.0,716063961,716063964,1793232000006,true')).toEqual([1793232000006, 0.3296, 583, -1]); // buyer maker → taker SOLD
    expect(parseLine('binance', '255278835,0.32961,18592.0,716063965,716063987,1793232000120,false')).toEqual([1793232000120, 0.32961, 18592, 1]);
    expect(parseLine('bybit', 'timestamp,symbol,side,size,price,tickDirection,trdMatchID,grossValue,homeNotional,foreignNotional,RPI')).toBeUndefined();
    expect(parseLine('bybit', '1793232002.0752,TRXUSDT,Sell,273,0.32950,ZeroMinusTick,79e9,8.99e+09,273,89.95,0')).toEqual([1793232002075, 0.3295, 273, -1]);
    expect(parseLine('bybit', '1793232002.5,TRXUSDT,Buy,10,0.33,PlusTick,x,1,10,3.3,0')?.[3]).toBe(1);
  });

  it('aggregates trades into exact footprint bars (open / close, delta path, bid / ask per row)', () => {
    const a = new FootprintAgg(60_000, 0.5);
    a.add(0, 100, 2, 1); // buy 2 @100
    a.add(10, 100.5, 5, -1); // sell 5 @100.5 → delta -3 (min)
    a.add(20, 99.5, 1, 1); // buy 1 @99.5  → delta -2
    a.add(60_000, 101, 4, 1); // next bar
    const [b0, b1] = a.result();
    expect(b0).toMatchObject({ start: 0, open: 100, high: 100.5, low: 99.5, close: 99.5, volume: 8, delta: -2, maxDelta: 2, minDelta: -3, trades: 3 });
    expect(b0.levels.sort((x: number[], y: number[]) => x[0] - y[0])).toEqual([[199, 0, 1], [200, 0, 2], [201, 5, 0]]);
    expect(b1).toMatchObject({ start: 60_000, open: 101, close: 101, volume: 4, delta: 4 });
    const fp = wireToFootprint(b0);
    expect(fp.levels.get(201)).toEqual({ bid: 5, ask: 0 });
    expect(fp.approx).toBeUndefined();
  });

  it('reads the zip entry through the central directory', async () => {
    const csv = 'a,b\n1,2\n3,4\n';
    const s = zipEntryStream(makeZip('X-aggTrades-2026-10-29.csv', csv));
    const chunks: Buffer[] = [];
    for await (const c of s) chunks.push(Buffer.from(c));
    expect(Buffer.concat(chunks).toString()).toBe(csv);
  });

  it('dates end yesterday (T+1) and URLs follow each archive layout', () => {
    expect(archiveDates(3, Date.UTC(2026, 9, 31, 15))).toEqual(['2026-10-28', '2026-10-29', '2026-10-30']);
    expect(archiveUrl('binance', 'BTCUSDT', '2026-10-29')).toBe('https://data.binance.vision/data/futures/um/daily/aggTrades/BTCUSDT/BTCUSDT-aggTrades-2026-10-29.zip');
    expect(archiveUrl('bybit', 'BTCUSDT', '2026-10-29')).toBe('https://public.bybit.com/trading/BTCUSDT/BTCUSDT2026-10-29.csv.gz');
  });
});
