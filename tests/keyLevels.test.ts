import { describe, expect, it } from 'vitest';
import { keyLevelsAlertJson, KlBar, klRelStrength, klSwings, klStrength, runKeyLevels } from '../src/indicators/keyLevels';
import { keyRefLabel, keyZoneLabel } from '../src/ui/keyLevelsMount';

const M = 60_000;
/** Bars from a close path: open = previous close, high / low = body ± 0.5 (true range 3 on 2-point steps). */
const path = (closes: number[], start = 100): KlBar[] => {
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
/** Two tops at 110.5 (bars 4 and 14), then a fall to 100. */
const TWO_TOPS = [...ramp(102, 110), ...ramp(108, 102), ...ramp(104, 110), ...ramp(108, 100)];
const P = { pivot: 2, htfMult: 0, atrLen: 3, maxAge: 1500 };

describe('Key Levels: zones', () => {
  it('two swing highs at the same price make one resistance zone with 2 swings; the second top is a held reject', () => {
    const r = runKeyLevels(path(TWO_TOPS), P);
    const z = r.live.find((x) => x.highs >= 2);
    expect(z).toBeDefined();
    expect(z!).toMatchObject({ touches: 2, highs: 2, lows: 0, role: 'resistance' });
    expect(z!.bottom).toBeLessThan(110.5);
    expect(z!.top).toBeGreaterThan(110.5);
    const rej = r.events.filter((e) => e.zone === z!.id && e.kind === 'reject');
    expect(rej).toHaveLength(1);
    expect(rej[0]).toMatchObject({ dir: -1, outcome: 'held' });
    expect(z!.held).toBe(1);
    expect(r.shown).toContain(z!.id);
  });

  it('a single swing is not shown with minTouches 2, and is with minTouches 1', () => {
    const one = [...ramp(102, 110), ...ramp(108, 96)];
    expect(runKeyLevels(path(one), P).live.filter((z) => z.highs > 0)).toHaveLength(0);
    expect(runKeyLevels(path(one), { ...P, minTouches: 1 }).live.some((z) => z.highs === 1)).toBe(true);
  });

  it('a close through resistance breaks it; a pullback that holds above is a retest and flips it to support', () => {
    const bars = path([...TWO_TOPS, ...ramp(102, 114)]);
    const last = bars[bars.length - 1];
    // Pull back into the old top (low 111) and close above it, then rally.
    bars.push({ t: bars.length * M, o: last.c, h: last.c + 0.5, l: 111, c: 113, v: 100 });
    for (const c of [115, 117, 119]) {
      const o = bars[bars.length - 1].c;
      bars.push({ t: bars.length * M, o, h: c + 0.5, l: o - 0.5, c, v: 100 });
    }
    const r = runKeyLevels(bars, P);
    const z = r.zones.find((x) => x.highs >= 2 && x.dead === undefined)!;
    const evs = r.events.filter((e) => e.zone === z.id);
    const brk = evs.find((e) => e.kind === 'break')!;
    expect(brk.dir).toBe(1);
    expect(bars[brk.i].c).toBeGreaterThan(z.top);
    expect(bars[brk.i - 1].c).toBeLessThanOrEqual(z.top);
    expect(evs.find((e) => e.kind === 'retest')).toMatchObject({ dir: 1, outcome: 'held' });
    expect(z).toMatchObject({ role: 'support', flips: 1, breaks: 1 });
  });

  it('higher-timeframe swings mark the zone HTF without counting the same extreme twice', () => {
    const closes = [...TWO_TOPS, ...ramp(102, 106), ...ramp(104, 96)];
    const r = runKeyLevels(path(closes), { ...P, htfMult: 2, htfPivot: 1 });
    const z = r.zones.find((x) => x.highs >= 2)!;
    expect(z.touches).toBe(2);
    expect(z.htf).toBeGreaterThanOrEqual(1);
    const plain = runKeyLevels(path(closes), P).zones.find((x) => x.highs >= 2)!;
    expect(z.score).toBeGreaterThan(plain.score);
  });

  it('HTF swings are only confirmed on completed higher-timeframe bars', () => {
    const bars = path(TWO_TOPS);
    const htf = klSwings(bars, { pivot: 2, htfMult: 4, htfPivot: 1 }).filter((x) => x.htf);
    expect(htf.length).toBeGreaterThan(0);
    for (const s of htf) {
      expect(s.conf).toBeLessThan(bars.length - 1);
      expect(s.at).toBeLessThanOrEqual(s.conf);
    }
  });

  it('confluence with a reference level is listed and raises the score', () => {
    const bars = path(TWO_TOPS);
    const a = runKeyLevels(bars, P).live.find((x) => x.highs >= 2)!;
    const b = runKeyLevels(bars, P, [
      { label: 'PDH', price: 110.6 },
      { label: 'PDL', price: 50 },
    ]).live.find((x) => x.highs >= 2)!;
    expect(b.refs).toEqual(['PDH']);
    expect(b.score).toBe(a.score + 8);
  });

  it('zones untouched for maxAge bars are dropped', () => {
    const flat = Array.from({ length: 30 }, () => 80);
    const r = runKeyLevels(path([...TWO_TOPS, ...ramp(98, 80), ...flat]), { ...P, maxAge: 10 });
    const z = r.zones.find((x) => x.highs >= 2)!;
    expect(z.dead).toBeDefined();
    expect(r.live.find((x) => x.id === z.id)).toBeUndefined();
  });
});

describe('Key Levels: non-repainting', () => {
  it('every event seen on a shorter history is identical in the full run', () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const closes: number[] = [];
    let x = 1000;
    for (let i = 0; i < 900; i++) {
      x += (rnd() - 0.5) * 8 + Math.sin(i / 40) * 1.5;
      closes.push(Math.round(x * 4) / 4);
    }
    const bars = path(closes, 1000).map((b) => ({ ...b, v: 50 + Math.round(rnd() * 100) }));
    const p = { pivot: 3, htfMult: 4, htfPivot: 2 };
    const full = runKeyLevels(bars, p);
    expect(full.events.length).toBeGreaterThan(20);
    const sig = (e: { i: number; kind: string; dir: number; price: number }) => `${e.i}|${e.kind}|${e.dir}|${e.price.toFixed(6)}`;
    const all = new Set(full.events.map(sig));
    for (const k of [200, 431, 650, 899]) {
      const part = runKeyLevels(bars.slice(0, k), p);
      for (const e of part.events) expect(all.has(sig(e))).toBe(true);
      const partSet = new Set(part.events.map(sig));
      for (const e of full.events.filter((ev) => ev.i < k)) expect(partSet.has(sig(e))).toBe(true);
    }
  });
});

describe('Key Levels: display helpers and alerts', () => {
  it('strength stars follow the score, capped by the share of the strongest zone', () => {
    expect([0, 20, 35, 55, 80, 200].map(klStrength)).toEqual([1, 2, 3, 4, 5, 5]);
    expect([300, 250, 200, 140, 80, 40].map((s) => klRelStrength(s, 300))).toEqual([5, 4, 4, 3, 2, 1]);
  });

  it('a failed reject costs score, a held one adds to it', () => {
    // One top at 110.5; the reject on the way back (bar 13) is followed by a close straight through the zone.
    const r = runKeyLevels(path([...ramp(102, 110), ...ramp(108, 102), ...ramp(104, 110), 109, 112, 114]), P);
    const z = r.zones.find((x) => x.highs === 1 && x.bottom < 110.5 && x.top > 110.5)!;
    expect(r.events.filter((e) => e.zone === z.id).map((e) => [e.kind, e.outcome])).toEqual([
      ['reject', 'failed'],
      ['break', undefined],
    ]);
    expect(z).toMatchObject({ touches: 1, failed: 1, held: 0 });
    expect(z.score).toBe(10 - 4);
    // Two tops with a held reject: 2 swings + 1 held reject.
    expect(runKeyLevels(path(TWO_TOPS), P).zones.find((x) => x.highs >= 2)!.score).toBe(20 + 6);
  });

  it('labels, short reference names and the alert payload', () => {
    const r = runKeyLevels(path(TWO_TOPS), P, [{ label: 'PDH', price: 110.5 }]);
    const z = r.live.find((x) => x.highs >= 2)!;
    expect(keyZoneLabel(z)).toMatch(/^R ★+☆* · 2 swings · 1 reject · PDH$/);
    expect(keyRefLabel('Week open')).toBe('WO');
    expect(keyRefLabel('PDH')).toBe('PDH');
    const ev = r.events.find((e) => e.zone === z.id && e.kind === 'reject')!;
    const j = JSON.parse(keyLevelsAlertJson(ev, z, 0.25, 'NQ', '1m', 1_700_000_000_000));
    expect(j).toMatchObject({ event: 'KL_REJECT', symbol: 'NQ', tf: '1m', dir: 'down', touches: 2, htf: false, refs: ['PDH'] });
    expect(j.time).toBe('2023-11-14T22:13:20.000Z');
    expect(typeof j.zoneTop).toBe('number');
  });

  it('handles tiny inputs', () => {
    expect(runKeyLevels([]).live).toEqual([]);
    expect(runKeyLevels(path([101, 102])).events).toEqual([]);
  });
});
