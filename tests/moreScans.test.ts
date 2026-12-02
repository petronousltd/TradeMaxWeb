import { describe, expect, it } from 'vitest';
import type { CrtBar } from '../src/indicators/crt';
import type { ScanHit } from '../src/indicators/crtIrlScan';
import { dayCycleScanBars } from '../src/indicators/dayCycleScan';
import { keyLevelsScanBars } from '../src/indicators/keyLevelsScan';
import { scanStageAlerts } from '../src/indicators/poiCisdScan';
import { planLine, walkPlan } from '../src/indicators/scanPlanLine';
import { vpScanRowSize, vwapProfileScanBars } from '../src/indicators/vwapProfileScan';
import { eventOfText, planFromText, strategyOfText } from '../src/notify/rules';

const M = 60_000;
const M15 = 15 * M;
type VBar = CrtBar & { v: number };

/** The generic scanner's alert line (src/ui/indicatorScanMount.ts). */
const alertLine = (name: string, sym: string, tf: string, h: ScanHit) => `${name} · ${sym} ${tf} · ${h.dir === 1 ? 'LONG ' : h.dir === -1 ? 'SHORT ' : ''}${h.stage}${h.lines.length ? ` · ${h.lines.join(' · ')}` : ''}`;

// ── Key Levels: two tops at 110.5, a fall, then a rally back that rejects the zone ──
const path = (closes: number[], start = 100): VBar[] => {
  let prev = start;
  return closes.map((c, i) => {
    const o = prev;
    prev = c;
    return { t: i * M, o, h: Math.max(o, c) + 0.5, l: Math.min(o, c) - 0.5, c, v: 100 };
  });
};
const ramp = (a: number, b: number, step = 2) => {
  const out: number[] = [];
  const s = a < b ? step : -step;
  for (let x = a; s > 0 ? x <= b : x >= b; x += s) out.push(x);
  return out;
};
const TWO_TOPS = [...ramp(102, 110), ...ramp(108, 102), ...ramp(104, 110), ...ramp(108, 100)];
const KP = { pivot: 2, htfMult: 0, atrLen: 3, maxAge: 1500 };

describe('Key Levels scan', () => {
  // Rally back into the twice-tested top: the last candle wicks into it and closes back below (a reject).
  const base = path([...TWO_TOPS, ...ramp(102, 108)]);
  const last = base[base.length - 1];
  const bars: VBar[] = [...base, { t: base.length * M, o: last.c, h: 110.8, l: last.c - 0.5, c: 107.5, v: 100 }];

  it('the newest reaction at a drawn zone is a live short setup with a full plan', () => {
    const h = keyLevelsScanBars(bars, KP);
    expect(h.dir).toBe(-1);
    expect(h.rank).toBeGreaterThanOrEqual(4);
    expect(h.stage).toMatch(/rejection at resistance/);
    expect(h.lines[0]).toMatch(/^entry .* · SL .* · TP .*/);
    expect(h.marks?.[0].t).toBe(h.at);
    const text = alertLine('Key Levels scan', 'XAUUSD', '15m', h);
    expect(strategyOfText(text)).toBe('Key Levels');
    expect(eventOfText('Key Levels', text)).toBe('setup');
    const p = planFromText(text);
    expect(p).toMatchObject({ side: 'short', entry: 107.5 });
    expect(p!.stop).toBeGreaterThan(110.5);
  });

  it('the key is stable across scans, changes with the stage, and alerts once', () => {
    const a = keyLevelsScanBars(bars, KP);
    expect(keyLevelsScanBars(bars, KP).key).toBe(a.key);
    // Next candle falls through the target: same setup, stage TP hit, new key.
    const tp = Number(planFromText(alertLine('Key Levels scan', 'X', '1m', a))!.target);
    const after: VBar[] = [...bars, { t: bars.length * M, o: 107.5, h: 107.6, l: tp - 1, c: tp - 0.5, v: 100 }];
    const b = keyLevelsScanBars(after, KP);
    expect(b.stage).toMatch(/^TP hit/);
    expect(b.key).not.toBe(a.key);
    expect(b.key.split('|').slice(0, 4)).toEqual(a.key.split('|').slice(0, 4));
    expect(eventOfText('Key Levels', alertLine('Key Levels scan', 'X', '1m', b))).toBe('exit');
    const seen = new Map<string, string>([['f|X', 'none']]);
    expect(scanStageAlerts(seen, [{ symbol: 'f|X', hit: a }])).toHaveLength(1);
    expect(scanStageAlerts(seen, [{ symbol: 'f|X', hit: a }])).toHaveLength(0);
    expect(scanStageAlerts(seen, [{ symbol: 'f|X', hit: b }])).toHaveLength(1);
  });
});

// ── AMD Cycle: a textbook bullish NY day (tests/dayCycle.test.ts) ──
const DAY0 = Date.UTC(2026, 10, 17, 23, 0);
function build(closes: number[], open0: number, over: Record<number, Partial<CrtBar>> = {}): CrtBar[] {
  let prev = open0;
  return closes.map((c, i) => {
    const o = prev;
    prev = c;
    return { t: DAY0 + i * M15, o, h: Math.max(o, c) + 0.2, l: Math.min(o, c) - 0.2, c, ...over[i] };
  });
}
const A = Array.from({ length: 24 }, (_, k) => (k % 2 ? 100.5 : 101.5));
const MX = Array.from({ length: 28 }, (_, k) => (k % 2 ? 100.7 : 100.8));
const DSP = [103, 103.5, 104];
const day = build([...A, ...MX, ...DSP], 101, { 26: { h: 100.9, l: 99.5 } });

describe('AMD Cycle scan', () => {
  it('bias set before the displacement → setup with the limit at the midnight open', () => {
    const h = dayCycleScanBars(day.slice(0, 24 + 28), {}, 'day');
    expect(h.dir).toBe(1);
    expect(h.stage).toMatch(/^setup · bias set/);
    expect(h.rank).toBe(5);
    const text = alertLine('AMD Cycle scan', 'NQ', '15m', h);
    expect(strategyOfText(text)).toBe('AMD Cycle');
    expect(eventOfText('AMD Cycle', text)).toBe('setup');
    expect(planFromText(text)).toMatchObject({ side: 'long', stop: 99.5 });
  });

  it('displacement → triggered (new key), stable across scans, alerted once each', () => {
    const a = dayCycleScanBars(day.slice(0, 24 + 28), {}, 'day');
    const d1 = day.slice(0, 24 + 28 + 1);
    const b = dayCycleScanBars(d1, {}, 'day');
    expect(b.stage).toBe('triggered · displacement');
    expect(b.rank).toBe(6);
    expect(dayCycleScanBars(d1, {}, 'day').key).toBe(b.key);
    expect(b.key).not.toBe(a.key);
    expect(eventOfText('AMD Cycle', alertLine('AMD Cycle scan', 'NQ', '15m', b))).toBe('entry');
    expect(b.marks?.[0].t).toBe(b.at);
    const seen = new Map<string, string>([['f|NQ', '']]);
    expect(scanStageAlerts(seen, [{ symbol: 'f|NQ', hit: a }])).toHaveLength(1);
    expect(scanStageAlerts(seen, [{ symbol: 'f|NQ', hit: b }])).toHaveLength(1);
    expect(scanStageAlerts(seen, [{ symbol: 'f|NQ', hit: b }])).toHaveLength(0);
    // The expansion reaches the 1× range target: same setup, exit stage, one more alert.
    const c = dayCycleScanBars(day, {}, 'day');
    expect(c.stage).toBe('TP hit');
    expect(c.rank).toBe(4);
    expect(eventOfText('AMD Cycle', alertLine('AMD Cycle scan', 'NQ', '15m', c))).toBe('exit');
    expect(scanStageAlerts(seen, [{ symbol: 'f|NQ', hit: c }])).toHaveLength(1);
  });
});

// ── VWAP + VP ──
describe('VWAP + VP scan', () => {
  // Five 24h sessions of 5m candles oscillating around 100 with volume.
  const bars: VBar[] = Array.from({ length: 5 * 288 }, (_, i) => {
    const c = 100 + 2 * Math.sin(i / 9) + 0.5 * Math.sin(i / 2.3);
    const o = 100 + 2 * Math.sin((i - 1) / 9) + 0.5 * Math.sin((i - 1) / 2.3);
    return { t: Date.UTC(2026, 10, 10) + i * 5 * M, o, h: Math.max(o, c) + 0.15, l: Math.min(o, c) - 0.15, c, v: 100 + (i % 7) * 10 };
  });
  const spec = { tz: 'UTC', start: '00:00', minutes: 1440 };

  it('row size follows the ATR (1 / 2 / 5 steps)', () => {
    const rs = vpScanRowSize(bars);
    expect([0.01, 0.02, 0.05, 0.1]).toContain(Number(rs.toPrecision(3)));
  });

  it('gives a row with a record and a stable key; a live row carries a parsable plan with the right strategy and stage', () => {
    const h = vwapProfileScanBars(bars, spec);
    expect(vwapProfileScanBars(bars, spec).key).toBe(vwapProfileScanBars(bars, spec).key);
    expect(h.record).toBeTruthy();
    for (let n = bars.length - 40; n <= bars.length; n += 4) {
      const x = vwapProfileScanBars(bars.slice(0, n), spec);
      if (x.rank < 4) continue;
      const text = alertLine('VWAP + VP scan', 'BTCUSDT', '5m', x);
      expect(strategyOfText(text)).toBe('VWAP + VP');
      expect(['setup', 'entry', 'exit']).toContain(eventOfText('VWAP + VP', text));
      expect(planFromText(text)?.side).toBe(x.dir === 1 ? 'long' : 'short');
    }
  });
});

describe('scan plan helpers', () => {
  it('plan line and walk', () => {
    const p = { dir: 1 as const, entry: 100, stop: 99, target: 102 };
    expect(planLine(p)).toBe('entry 100.000 · SL 99.000 · TP 102.000 · R:R 2.0');
    const bs: CrtBar[] = [
      { t: 0, o: 100, h: 100, l: 100, c: 100 },
      { t: 1, o: 100, h: 101, l: 99.5, c: 100.5 },
      { t: 2, o: 100.5, h: 102.5, l: 100, c: 102 },
    ];
    expect(walkPlan(bs, 0, p)).toEqual({ outcome: 'tp', i: 2 });
    expect(walkPlan(bs.slice(0, 2), 0, p)).toEqual({ outcome: 'open' });
  });
});
