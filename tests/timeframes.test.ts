import { describe, expect, it } from 'vitest';
import {
  barAfter,
  barBefore,
  DAY,
  HOUR,
  MIN,
  parseTimeframe,
  TF_MONTH,
  TF_WEEK,
  tfBarLength,
  tfBarsBetween,
  tfBucketStart,
  tfCeilStart,
  tfDivides,
  TIMEFRAMES,
  tfLabel,
  tfNextStart,
  tfPrevStart,
} from '../src/core/timeframes';
import { fillBarGaps, FootprintAggregator, newBar } from '../src/core/footprint';
import { PriceGrid, Trade } from '../src/core/types';
import { Candle, nativeFor, resample } from '../src/feeds/history';
import { planReplay } from '../src/feeds/tradeHistory';
import { clustersExactFor } from '../src/feeds/bridgeProtocol';
import { mt5HistoryPlan } from '../src/feeds/mt5Data';
import { calendarLabel, tfLabel as chartTfLabel } from '../src/ui/chart';
import { countdownText } from '../src/ui/chartDisplayMount';

describe('chart display of 1W / 1M bars', () => {
  it('counts down to the calendar close', () => {
    const m = U('2025-02-01T00:00:00');
    expect(countdownText(m, TF_MONTH, U('2025-02-27T00:00:00'))).toBe('2d 00:00'); // Feb 2025 ends on the 28th
    expect(countdownText(U('2026-11-16T00:00:00'), TF_WEEK, U('2026-11-22T22:30:00'))).toBe('1:30:00');
  });
  it('labels the time axis by UTC date', () => {
    expect(calendarLabel(U('2025-03-01T00:00:00'), TF_MONTH)).toBe("Mar '25");
    expect(calendarLabel(U('2026-11-16T00:00:00'), TF_WEEK)).toBe("16 Nov '26");
  });
});

const U = (s: string) => Date.parse(`${s}Z`);
const trade = (ts: number, price: number, size = 1): Trade => ({ ts, price, size, side: 'buy' }) as Trade;

describe('weekly buckets (Monday 00:00 UTC)', () => {
  it('starts every week on Monday', () => {
    // 2026-11-22 is a Sunday → its week began Monday 2026-11-16.
    expect(tfBucketStart(U('2026-11-22T23:59:59.999'), TF_WEEK)).toBe(U('2026-11-16T00:00:00'));
    expect(tfBucketStart(U('2026-11-16T00:00:00'), TF_WEEK)).toBe(U('2026-11-16T00:00:00'));
    expect(tfBucketStart(U('2026-11-15T23:59:59.999'), TF_WEEK)).toBe(U('2026-11-09T00:00:00'));
    // Around the epoch (a Thursday) and before it.
    expect(tfBucketStart(0, TF_WEEK)).toBe(U('1969-12-29T00:00:00'));
    expect(new Date(tfBucketStart(U('2024-02-29T12:00:00'), TF_WEEK)).getUTCDay()).toBe(1);
  });
  it('steps a week at a time', () => {
    const w = U('2026-11-16T00:00:00');
    expect(tfNextStart(w, TF_WEEK)).toBe(U('2026-11-23T00:00:00'));
    expect(tfPrevStart(w, TF_WEEK)).toBe(U('2026-11-09T00:00:00'));
    expect(barAfter(w, TF_WEEK)).toBe(U('2026-11-23T00:00:00'));
    expect(tfBarLength(w + 3 * DAY, TF_WEEK)).toBe(7 * DAY);
    expect(tfBarsBetween(w, U('2026-12-07T05:00:00'), TF_WEEK)).toBe(3);
  });
});

describe('monthly buckets (calendar months, UTC)', () => {
  it('starts on the 1st and has the calendar length', () => {
    expect(tfBucketStart(U('2026-11-22T10:00:00'), TF_MONTH)).toBe(U('2026-11-01T00:00:00'));
    expect(tfBucketStart(U('2026-12-31T23:59:59.999'), TF_MONTH)).toBe(U('2026-12-01T00:00:00'));
    expect(tfNextStart(U('2026-12-15T00:00:00'), TF_MONTH)).toBe(U('2027-01-01T00:00:00'));
    expect(tfPrevStart(U('2026-01-01T00:00:00'), TF_MONTH)).toBe(U('2025-12-01T00:00:00'));
    expect(tfBarLength(U('2024-02-10T00:00:00'), TF_MONTH)).toBe(29 * DAY); // leap year
    expect(tfBarLength(U('2025-02-10T00:00:00'), TF_MONTH)).toBe(28 * DAY);
    expect(tfBarLength(U('2025-01-10T00:00:00'), TF_MONTH)).toBe(31 * DAY);
    expect(tfBarLength(U('2025-04-10T00:00:00'), TF_MONTH)).toBe(30 * DAY);
    expect(barBefore(U('2025-03-01T00:00:00'), TF_MONTH)).toBe(U('2025-02-01T00:00:00'));
    expect(tfBarsBetween(U('2025-11-20T00:00:00'), U('2026-02-01T00:00:00'), TF_MONTH)).toBe(3);
    expect(tfCeilStart(U('2025-11-20T00:00:00'), TF_MONTH)).toBe(U('2025-12-01T00:00:00'));
    expect(tfCeilStart(U('2025-12-01T00:00:00'), TF_MONTH)).toBe(U('2025-12-01T00:00:00'));
  });
  it('leaves fixed timeframes on the old epoch grid', () => {
    const t = U('2026-11-22T10:37:12');
    for (const tf of [MIN, 5 * MIN, HOUR, 4 * HOUR, DAY, 3 * DAY]) {
      expect(tfBucketStart(t, tf)).toBe(Math.floor(t / tf) * tf);
      expect(tfNextStart(t, tf)).toBe(Math.floor(t / tf) * tf + tf);
    }
    // Unaligned starts (a venue's UTC+8 daily candles) keep their phase when stepping.
    expect(barAfter(1234, DAY)).toBe(1234 + DAY);
    expect(barBefore(1234, DAY)).toBe(1234 - DAY);
  });
  it('knows which timeframes merge into weeks / months', () => {
    expect(tfDivides(DAY, TF_WEEK)).toBe(true);
    expect(tfDivides(HOUR, TF_MONTH)).toBe(true);
    expect(tfDivides(3 * DAY, TF_MONTH)).toBe(false);
    expect(tfDivides(TF_WEEK, TF_MONTH)).toBe(false);
    expect(tfDivides(5 * MIN, 15 * MIN)).toBe(true);
    expect(clustersExactFor(DAY, TF_MONTH)).toBe(true);
    expect(clustersExactFor(7 * MIN, TF_WEEK)).toBe(false);
  });
});

describe('timeframe parser and labels', () => {
  it('parses weeks and months (M = month, m = minute)', () => {
    expect(parseTimeframe('1W')).toBe(TF_WEEK);
    expect(parseTimeframe('1w')).toBe(TF_WEEK);
    expect(parseTimeframe('week')).toBe(TF_WEEK);
    expect(parseTimeframe('1 wk')).toBe(TF_WEEK);
    expect(parseTimeframe('7d')).toBe(TF_WEEK);
    expect(parseTimeframe('1M')).toBe(TF_MONTH);
    expect(parseTimeframe('1mo')).toBe(TF_MONTH);
    expect(parseTimeframe('1 month')).toBe(TF_MONTH);
    expect(parseTimeframe('M')).toBe(TF_MONTH);
    expect(parseTimeframe('1m')).toBe(MIN);
    expect(parseTimeframe('5')).toBe(5 * MIN);
    expect(parseTimeframe('45s')).toBe(45_000);
    expect(parseTimeframe('4h')).toBe(4 * HOUR);
    expect(parseTimeframe('4H')).toBe(4 * HOUR);
    expect(parseTimeframe('1d')).toBe(DAY);
    expect(parseTimeframe('3D')).toBe(3 * DAY);
    expect(parseTimeframe('2 hours')).toBe(2 * HOUR);
  });
  it('rejects what it cannot build', () => {
    for (const s of ['', 'abc', '2W', '3M', '0m', '0.5s', '1y', '-1m']) expect(parseTimeframe(s)).toBeUndefined();
  });
  it('labels every listed timeframe back to its own text, and round-trips through the parser', () => {
    for (const [ms, label] of TIMEFRAMES) {
      expect(tfLabel(ms)).toBe(label);
      expect(chartTfLabel(ms)).toBe(label);
      expect(parseTimeframe(label)).toBe(ms);
    }
    expect(TIMEFRAMES.map(([, l]) => l)).toEqual(['1s', '5s', '10s', '15s', '30s', '1m', '2m', '3m', '5m', '10m', '15m', '30m', '45m', '1h', '2h', '3h', '4h', '6h', '8h', '12h', '1D', '3D', '1W', '1M']);
    expect(tfLabel(90 * MIN)).toBe('1.5h');
  });
});

describe('FootprintAggregator on 1W / 1M', () => {
  const grid = new PriceGrid(1);
  it('buckets trades into Monday weeks', () => {
    const fp = new FootprintAggregator(grid, TF_WEEK, 100);
    fp.add(trade(U('2026-11-15T23:00:00'), 100)); // Sunday → week of Mon 11-09
    const u = fp.add(trade(U('2026-11-16T00:00:01'), 105)); // Monday → new week
    fp.add(trade(U('2026-11-22T23:59:00'), 110)); // Sunday, same week
    expect(u.isNewBar).toBe(true);
    expect(u.closed?.start).toBe(U('2026-11-09T00:00:00'));
    expect(fp.bars.map((b) => b.start)).toEqual([U('2026-11-09T00:00:00'), U('2026-11-16T00:00:00')]);
    expect(fp.bars[1]).toMatchObject({ open: 105, close: 110, high: 110, low: 105, trades: 2 });
  });
  it('buckets trades into calendar months, including Feb in a leap year', () => {
    const fp = new FootprintAggregator(grid, TF_MONTH, 100);
    for (const s of ['2024-01-31T23:59:59', '2024-02-01T00:00:00', '2024-02-29T23:00:00', '2024-03-01T00:00:00']) fp.add(trade(U(s), 100));
    expect(fp.bars.map((b) => new Date(b.start).toISOString().slice(0, 10))).toEqual(['2024-01-01', '2024-02-01', '2024-03-01']);
    expect(fp.bars[1].trades).toBe(2);
  });
  it('fills quiet months with flat bars on calendar boundaries and rolls the clock into the next month', () => {
    const fp = new FootprintAggregator(grid, TF_MONTH, 100);
    fp.fillGapMs = 100 * DAY;
    fp.add(trade(U('2025-01-10T00:00:00'), 50));
    fp.add(trade(U('2025-04-02T00:00:00'), 60)); // Feb + Mar quiet
    expect(fp.bars.map((b) => new Date(b.start).toISOString().slice(0, 10))).toEqual(['2025-01-01', '2025-02-01', '2025-03-01', '2025-04-01']);
    expect(fp.bars[1]).toMatchObject({ open: 50, close: 50, volume: 0 });
    const r = fp.rollTo(U('2025-05-01T00:00:05'));
    expect(r.rolled).toBe(true);
    expect(r.closed?.start).toBe(U('2025-04-01T00:00:00'));
    expect(fp.last!.start).toBe(U('2025-05-01T00:00:00'));
    expect(fp.rollTo(U('2025-05-20T00:00:00')).rolled).toBe(false); // still May
  });
  it('fillBarGaps steps by calendar weeks', () => {
    const a = { ...newBar(U('2026-10-05T00:00:00'), 10), trades: 1, volume: 1 };
    const b = { ...newBar(U('2026-10-26T00:00:00'), 12), trades: 1, volume: 1 };
    const out = fillBarGaps([a, b], TF_WEEK, 30 * DAY);
    expect(out.map((x) => new Date(x.start).toISOString().slice(0, 10))).toEqual(['2026-10-05', '2026-10-12', '2026-10-19', '2026-10-26']);
  });
  it('keeps the old fixed-bucket behaviour for 1D', () => {
    const fp = new FootprintAggregator(grid, DAY, 100);
    fp.add(trade(U('2026-11-22T23:00:00'), 1));
    fp.add(trade(U('2026-11-23T01:00:00'), 2));
    expect(fp.bars.map((b) => b.start)).toEqual([U('2026-11-22T00:00:00'), U('2026-11-23T00:00:00')]);
  });
});

describe('candle history for 1W / 1M', () => {
  const day = (iso: string, o: number, h: number, l: number, c: number): Candle => ({ t: U(`${iso}T00:00:00`), o, h, l, c, v: 1 });
  it('resamples daily candles into Monday weeks', () => {
    const ks = [day('2026-11-14', 1, 2, 1, 2), day('2026-11-15', 2, 3, 2, 3), day('2026-11-16', 3, 9, 3, 4), day('2026-11-22', 4, 5, 0.5, 5), day('2026-11-23', 5, 6, 5, 6)];
    const w = resample(ks, TF_WEEK, DAY);
    expect(w.map((k) => new Date(k.t).toISOString().slice(0, 10))).toEqual(['2026-11-09', '2026-11-16', '2026-11-23']);
    expect(w[1]).toMatchObject({ o: 3, h: 9, l: 0.5, c: 5, v: 2 });
  });
  it('places broker-time daily candles (UTC+2) and Sunday-start weekly candles by their midpoint', () => {
    // MT5 server at UTC+2: the Monday 2026-11-16 D1 candle opens Sunday 22:00 UTC.
    const broker = [{ t: U('2026-11-15T22:00:00'), o: 1, h: 2, l: 1, c: 2, v: 1 }];
    expect(resample(broker, TF_WEEK, DAY)[0].t).toBe(U('2026-11-16T00:00:00'));
    const sundayWeek = [{ t: U('2026-11-15T00:00:00'), o: 1, h: 2, l: 1, c: 2, v: 1 }];
    expect(resample(sundayWeek, TF_WEEK, TF_WEEK)[0].t).toBe(U('2026-11-16T00:00:00'));
    // The 1 Dec D1 candle in UTC+2 opens 30 Nov 22:00 UTC: still December.
    expect(resample([{ t: U('2026-11-30T22:00:00'), o: 1, h: 1, l: 1, c: 1, v: 1 }], TF_MONTH, DAY)[0].t).toBe(U('2026-12-01T00:00:00'));
  });
  it('resamples daily candles into calendar months', () => {
    const ks = [day('2025-01-31', 1, 2, 1, 2), day('2025-02-01', 2, 3, 2, 3), day('2025-02-28', 3, 4, 1, 4), day('2025-03-01', 4, 5, 4, 5)];
    const m = resample(ks, TF_MONTH, DAY);
    expect(m.map((k) => new Date(k.t).toISOString().slice(0, 10))).toEqual(['2025-01-01', '2025-02-01', '2025-03-01']);
    expect(m[1]).toMatchObject({ o: 2, h: 4, l: 1, c: 4 });
  });
  it('picks the venue native 1W / 1M interval, else daily', () => {
    expect(nativeFor({ intervals: [MIN, HOUR, DAY, TF_WEEK, TF_MONTH] }, TF_WEEK)).toBe(TF_WEEK);
    expect(nativeFor({ intervals: [MIN, HOUR, DAY, TF_WEEK, TF_MONTH] }, TF_MONTH)).toBe(TF_MONTH);
    expect(nativeFor({ intervals: [MIN, HOUR, DAY, 3 * DAY] }, TF_MONTH)).toBe(DAY); // never 3D for months
    expect(nativeFor({ intervals: [MIN, HOUR, 4 * HOUR] }, TF_WEEK)).toBe(4 * HOUR);
    expect(nativeFor({ intervals: [MIN, DAY, TF_WEEK] }, 14 * DAY)).toBe(DAY); // a 2-week custom bar is not built from weeks
    expect(nativeFor({ intervals: [MIN, 5 * MIN, HOUR] }, 15 * MIN)).toBe(5 * MIN);
  });
  it('MT5 plan: W1 for weekly, D1 for monthly', () => {
    expect(mt5HistoryPlan(TF_WEEK).tfMs).toBe(TF_WEEK);
    expect(mt5HistoryPlan(TF_MONTH).tfMs).toBe(DAY);
    expect(mt5HistoryPlan(4 * HOUR).tfMs).toBe(4 * HOUR);
  });
  it('replay plan starts exact bars at the next calendar boundary', () => {
    const trades = [trade(U('2026-11-20T10:00:00'), 1), trade(U('2026-11-24T10:00:00'), 1)];
    const plan = planReplay([], trades, TF_WEEK);
    expect(plan.exactFrom).toBe(U('2026-11-23T00:00:00'));
    expect(plan.trades).toHaveLength(1);
  });
});
