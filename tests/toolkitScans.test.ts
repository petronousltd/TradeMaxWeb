import { describe, expect, it } from 'vitest';
import type { Bar } from '../src/indicators/barTools';
import { closeKind, eventsHit, freshBars, scanTrades, type ToolEvent } from '../src/indicators/toolkitRows';
import { scanStageAlerts } from '../src/indicators/poiCisdScan';
import { tradesScanHit } from '../src/indicators/tradeScan';
import { eventOfText, planFromText, strategyOfText } from '../src/notify/rules';
import { higherOf, TOOL_SCANS, toolScanName, type ToolMarket } from '../src/ui/toolkitScansMount';

const M = 60_000, H = 60 * M, D = 24 * H;
const END = Date.UTC(2026, 10, 20, 20, 0);

/** Seeded walk with a daily rhythm, closed candles ending at END. */
function walk(n: number, tf: number, seed: number, p0 = 100): Bar[] {
  let s = seed, p = p0;
  const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  return Array.from({ length: n }, (_, k) => {
    const t = END - (n - k) * tf;
    const vol = p0 * 0.0012 * (1 + 1.5 * Math.max(0, Math.sin(((t % D) / D) * Math.PI * 2 - 2)));
    const o = p, c = Math.max(p0 / 4, o + (rnd() - 0.5) * 2 * vol + Math.sin(k / 60) * vol * 0.3);
    p = c;
    const v = 100 + rnd() * 900 * (rnd() > 0.97 ? 8 : 1);
    return { t, o, h: Math.max(o, c) + rnd() * vol * 0.6, l: Math.min(o, c) - rnd() * vol * 0.6, c, v } as Bar;
  });
}
function market(tf: number, n: number, seed: number, fit: boolean, p0?: number): ToolMarket {
  const bars = walk(n, tf, seed, p0);
  const delta = bars.map((x) => (x.v ?? 0) * Math.sign(x.c - x.o) * 0.4);
  const k = Math.max(1, Math.round(tf / M));
  return {
    bars, delta, day: () => '', note: '', tf, fit,
    higher: (h: number) => walk(200, h, seed + 7, bars[0].o),
    inside: { sub: k > 1 ? walk(n * k, M, seed, p0) : bars, from: 0, to: Infinity, other: false },
  } as unknown as ToolMarket;
}

describe('scanners of the 29 tools', () => {
  it('29 different ids and names', () => {
    expect(TOOL_SCANS).toHaveLength(29);
    expect(new Set(TOOL_SCANS.map((d) => d.id)).size).toBe(29);
    expect(new Set(TOOL_SCANS.map((d) => d.name)).size).toBe(29);
    for (const d of TOOL_SCANS) expect(d.tfOk(d.tf), d.id).toBe(true);
  });

  it.each(TOOL_SCANS.map((d) => [d.name, d] as const))('%s: valid rows on several markets, and an alert the app can read', (_n, d) => {
    let ran = 0;
    for (const seed of [3, 11, 29]) {
      let hit;
      try {
        hit = d.run(market(d.tf, d.bars, seed, !!d.fit, seed === 29 ? 1.08 : 2400));
      } catch (e) {
        // Only a plain "missing data" message is acceptable, never a crash.
        expect(e, d.id).not.toBeInstanceOf(TypeError);
        expect(String((e as Error).message), d.id).toMatch(/volume|candles|feed|need|market|data/i);
        continue;
      }
      ran++;
      expect(typeof hit.stage).toBe('string');
      expect(hit.stage).not.toMatch(/NaN|undefined|Infinity/);
      expect(hit.lines.join(' ')).not.toMatch(/NaN|undefined|Infinity/);
      expect(Number.isFinite(hit.price)).toBe(true);
      if (d.marks) expect(hit.dir ?? 0, 'marks tools give no side').toBe(0);
      if (hit.rank === 0) expect(hit.key).toBe('');
      const side = hit.dir ? (hit.dir === 1 ? 'LONG ' : 'SHORT ') : '';
      expect(strategyOfText(`${toolScanName(d)} · XAUUSD 5m · ${side}${hit.stage} · ${hit.lines.join(' · ')}`)).toBe(d.name);
    }
    expect(ran, 'at least one market gave a row').toBeGreaterThan(0);
  });

  it('stages reach the right notification event and the plan reads back', () => {
    for (const d of TOOL_SCANS) {
      const at = `${toolScanName(d)} · XAUUSD 5m ·`;
      expect(eventOfText(d.name, `${at} signal · up`), d.name).toBe('setup');
      expect(eventOfText(d.name, `${at} LONG setup · limit waiting · entry 1`), d.name).toBe('setup');
      expect(eventOfText(d.name, `${at} LONG in trade · entry 1`), d.name).toBe('entry');
      expect(eventOfText(d.name, `${at} LONG TP hit +2.00R`), d.name).toBe('exit');
    }
  });

  it('a second target in the note does not replace the plan', () => {
    const b = walk(60, M, 5);
    const t = { i: 58, dir: 1 as const, entry: 100, stop: 99 };
    const hit = tradesScanHit(scanTrades(b, [t], () => 103, () => 'first target 101'), { lastT: b[59].t, tfMs: M, price: 100 });
    const plan = planFromText(`QuantORB scan · X 1m · LONG in trade · ${hit.lines.join(' · ')}`);
    expect(plan).toMatchObject({ entry: 100, stop: 99, target: 103 });
  });
});

describe('rows of marks-only tools', () => {
  const b = walk(100, 5 * M, 9);
  const ev = (i: number, text: string, up?: boolean): ToolEvent => ({ i, text, up });
  const base = { lines: ['a'], record: '' };
  it('new events alert once, old ones and targets do not', () => {
    const seen = new Map<string, string>();
    const pass = (e: ToolEvent[], extra = {}) => scanStageAlerts(seen, [{ symbol: 's', hit: eventsHit(b, 5 * M, e, { ...base, ...extra }) }]).length;
    expect(pass([ev(10, 'old')])).toBe(0);
    expect(pass([ev(10, 'old'), ev(98, 'break', true)])).toBe(1);
    expect(pass([ev(10, 'old'), ev(98, 'break', true)])).toBe(0);
    const idle = eventsHit(b, 5 * M, [ev(10, 'old')], { ...base, idle: { stage: 'target', key: 'k', up: false } });
    expect(idle).toMatchObject({ rank: 3, tags: ['idle', 'down'] });
    expect(idle.dir).toBeUndefined();
    expect(eventsHit(b, 5 * M, [], base)).toMatchObject({ rank: 0, key: '' });
  });
  it('merges events of one candle', () => {
    expect(eventsHit(b, 5 * M, [ev(99, 'x', true), ev(99, 'y', false), ev(99, 'x', true)], base)).toMatchObject({ stage: 'signal · x + y', tags: ['up', 'down', 'new'], rank: 4 });
  });
  it('freshness and exits', () => {
    expect([freshBars(M), freshBars(5 * M), freshBars(H)]).toEqual([15, 3, 3]);
    expect([closeKind(1), closeKind(-1), closeKind(0)]).toEqual(['win', 'loss', 'even']);
  });
});

it('weeks are built from days and only closed ones are given', () => {
  const W = 7 * D;
  const days = Array.from({ length: 30 }, (_, k) => ({ t: Date.UTC(2026, 9, 5) + k * D, o: 1, h: 2 + k, l: 1, c: 1, v: 1 })) as Bar[];
  const now = Date.UTC(2026, 9, 28);
  const w = higherOf({ [D]: days }, now)(W);
  expect(w.length).toBeGreaterThan(0);
  for (const k of w) {
    expect(new Date(k.t).getUTCDay()).toBe(1);
    expect(k.t + W).toBeLessThanOrEqual(now);
  }
  expect(higherOf(undefined)(H)).toEqual([]);
});
