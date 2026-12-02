import { describe, expect, it } from 'vitest';
import { DOL_DEFAULTS, dolPeerSymbol, fvgStateAt, runDolModel, type DmBar, type DolParams } from '../src/indicators/dolModel';
import { DOL_CLAIM, loadDolModelUi } from '../src/ui/dolModelMount';

const M = 60_000;
/** New York time in January 2026 (EST = UTC−5). */
const ny = (day: number, h: number, m = 0) => Date.UTC(2026, 0, day, h + 5, m);
const flat = (t: number, p = 100): DmBar => ({ t, o: p, h: p + 0.05, l: p - 0.05, c: p });
/** Only the pieces a test switches on; HTF FVGs / swings / equal levels off unless asked for. */
const P = (o: Partial<DolParams> = {}): Partial<DolParams> => ({ htfTfs: [], useSwings: false, useEq: false, useNwog: false, lrlMinSwings: 0, entryMaxTf: 1, smt: 'off', ...o });

/**
 * Monday 12 Jan 2026 (flat at 100 with one 96–104 spike for the ADR), then Tuesday 13 Jan:
 * 8:30 data candle 99.5–101.5, 8:45 takes the lows (Data L, Asia / London lows), 9:30 manipulation leg down to 98
 * with a bearish FVG (inverted at 9:35), a bullish FVG on the distribution leg (99.0–99.4, 9:34 → 9:36),
 * a retrace into it (9:37, 9:38), the internal high taken (9:39) and the Data H reached (9:40).
 */
function scenario(): DmBar[] {
  const bars: DmBar[] = [];
  for (let t = ny(12, 0); t < ny(13, 0); t += M) bars.push(t === ny(12, 12) ? { t, o: 100, h: 104, l: 96, c: 100 } : flat(t));
  for (let t = ny(13, 0); t < ny(13, 8, 30); t += M) bars.push(flat(t));
  bars.push({ t: ny(13, 8, 30), o: 100, h: 101.5, l: 99.5, c: 100 });
  for (let t = ny(13, 8, 31); t < ny(13, 9, 30); t += M) bars.push(t === ny(13, 8, 45) ? { t, o: 100, h: 100.05, l: 99.45, c: 100 } : flat(t));
  const leg: Array<[number, number, number, number]> = [
    [100, 100.05, 99.6, 99.65], // 9:30
    [99.65, 99.7, 99.2, 99.25], // 9:31
    [99.25, 99.3, 98.8, 98.85], // 9:32  bearish FVG 99.3–99.6 (with 9:30)
    [98.85, 98.95, 98.0, 98.8], // 9:33  manipulation low, long lower wick
    [98.8, 99.0, 98.5, 98.9], // 9:34
    [98.9, 99.5, 98.85, 99.45], // 9:35  close above the leg's FVG → IFVG
    [99.45, 100.2, 99.4, 100.1], // 9:36  bullish FVG 99.0–99.4 (with 9:34)
    [100.1, 100.15, 99.3, 99.5], // 9:37  retrace into the FVG top
    [99.5, 99.6, 99.05, 99.5], // 9:38  deeper, still above the gap
    [99.5, 100.3, 99.45, 100.25], // 9:39  internal high (100.2) taken → breakeven
    [100.25, 101.6, 100.2, 101.5], // 9:40  Data H 101.5 reached
  ];
  leg.forEach(([o, h, l, c], k) => bars.push({ t: ny(13, 9, 30 + k), o, h, l, c }));
  for (let t = ny(13, 9, 41); t < ny(13, 10, 30); t += M) bars.push(flat(t, 101.5));
  return bars;
}
const mirror = (b: DmBar[]): DmBar[] => b.map((x) => ({ t: x.t, o: 200 - x.o, h: 200 - x.l, l: 200 - x.h, c: 200 - x.c }));
const near = (a: number, b: number) => expect(a).toBeCloseTo(b, 6);

describe('days, key opens, sessions and the data candle', () => {
  const r = runDolModel(scenario(), P());
  const tue = r.days.find((d) => d.day === '2026-01-13')!;
  it('splits New York days and finds the key opens', () => {
    expect(r.days.map((d) => d.day)).toEqual(['2026-01-12', '2026-01-13']);
    expect(tue.opens.map((o) => o.name)).toEqual(['Midnight', '06:00', '08:30', '09:30']);
    expect(tue.opens.every((o) => o.price === 100)).toBe(true);
  });
  it('takes the 8:30 candle as the data high / low, the Asia and London ranges', () => {
    expect([tue.data?.h, tue.data?.l]).toEqual([101.5, 99.5]);
    expect([tue.asia?.h, tue.asia?.l]).toEqual([100.05, 99.95]);
    expect([tue.london?.h, tue.london?.l]).toEqual([100.05, 99.95]);
  });
  it('uses the 30-minute data candle when asked', () => {
    const r30 = runDolModel(scenario(), P({ dataMinutes: 30 }));
    const d = r30.days[1].data!;
    expect([d.h, d.l]).toEqual([101.5, 99.45]);
  });
});

describe('finding the DOL', () => {
  it('picks the untouched Data H; lows traded through before 9:30 are cancelled', () => {
    const tue = runDolModel(scenario(), P()).days[1];
    expect(tue.pick?.confident).toBe(true);
    expect(tue.pick?.best?.label).toBe('Data H');
    expect(tue.pick?.best?.price).toBe(101.5);
    expect(tue.pick?.list.map((c) => c.label)).toEqual(['Data H']);
  });
  it('no confident DOL → no trade', () => {
    const r = runDolModel(scenario(), P({ minScore: 4 }));
    expect(r.days[1].pick?.confident).toBe(false);
    expect(r.days[1].stage).toMatch(/^No trade · Best Data H scores 3 < 4/);
    expect(r.trades).toHaveLength(0);
  });
  it('no day of history → no ADR → no trade', () => {
    expect(runDolModel(scenario(), P()).days[0].stage).toMatch(/Needs a full day/);
  });
  it('a DOL beyond the ADR reach is not a candidate', () => {
    const r = runDolModel(scenario(), P({ dolMaxAdr: 0.1 }));
    expect(r.days[1].pick?.list).toHaveLength(0);
    expect(r.trades).toHaveLength(0);
  });
  it('equal highs (relatively equal, within tolerance) become an EQH candidate', () => {
    const bars = scenario();
    // Two 15m swing highs at 101.8 and 101.82 on Tuesday morning (03:00 and 04:00), above the data candle, untouched.
    for (const [h, m] of [
      [3, 0],
      [4, 0],
    ]) {
      const i = bars.findIndex((b) => b.t === ny(13, h, m));
      bars[i] = { ...bars[i], h: h === 3 ? 101.8 : 101.82 };
    }
    const r = runDolModel(bars, P({ useEq: true, eqTolPct: 0.05 }));
    const eqh = r.days[1].pick?.list.find((c) => c.label === 'EQH');
    expect(eqh?.price).toBe(101.82);
    expect(eqh?.side).toBe(1);
  });
});

describe('NWOG', () => {
  it('Friday 17:00 close → Sunday 18:00 open gap, a DOL until price is back at Friday’s close', () => {
    const bars: DmBar[] = [];
    // Fri 9 Jan 2026 until 16:59 at 100, Sunday 11 Jan from 18:00 at 102, Monday drifts to 101 and fills on Tue.
    for (let t = ny(9, 12); t < ny(9, 17); t += M) bars.push(flat(t, 100));
    for (let t = ny(11, 18); t < ny(13, 9); t += M) bars.push(flat(t, t < ny(12, 9) ? 102 : 101.5));
    bars.push({ t: ny(13, 9), o: 101.5, h: 101.55, l: 99.9, c: 100 });
    const r = runDolModel(bars, P({ useNwog: true }));
    expect(r.nwogs).toHaveLength(1);
    const g = r.nwogs[0];
    expect([g.lo, g.hi, g.fridayClose, g.open]).toEqual([100, 102, 100, 102]);
    expect(bars[g.iKnown].t).toBe(ny(11, 18));
    expect(bars[g.iFilled].t).toBe(ny(13, 9));
  });
});

describe('HTF FVG respect / disrespect', () => {
  /** 15m candles built from 1m bars: a bullish 15m FVG, then a candle wicking into it and closing back above. */
  const build = (closeThrough: boolean, aLow = 99.8) => {
    const bars: DmBar[] = [];
    const candle = (start: number, o: number, h: number, l: number, c: number) => {
      for (let k = 0; k < 15; k++) {
        const t = start + k * M;
        // Open at o on the first minute, the high and low inside, close at c on the last minute.
        const p = k === 0 ? o : k === 14 ? c : (o + c) / 2;
        bars.push({ t, o: k === 0 ? o : p, h: k === 5 ? h : Math.max(p, k === 0 ? o : p), l: k === 9 ? l : Math.min(p, k === 0 ? o : p), c: p });
      }
    };
    let t = ny(13, 0);
    candle(t, 100, 100.5, aLow, 100.2); // A
    candle((t += 15 * M), 100.2, 102, 100.1, 101.9); // B (displacement)
    candle((t += 15 * M), 101.9, 102.5, 101, 102.3); // C: low 101 > A high 100.5 → FVG 100.5–101
    candle((t += 15 * M), 102.3, 102.6, 102.1, 102.4);
    candle((t += 15 * M), 102.4, 102.5, 100.7, closeThrough ? 100.3 : 101.6); // into the gap
    candle((t += 15 * M), 101.6, 101.8, 101.4, 101.7);
    return bars;
  };
  it('wick in, body closes back out → respected', () => {
    const r = runDolModel(build(false), P({ htfTfs: [15], fvgMinAtr: 0 }));
    const f = r.fvgs.find((x) => x.tf === 15 && x.dir === 1 && x.bot === 100.5 && x.top === 101)!;
    expect(f).toBeDefined();
    expect(fvgStateAt(f, f.iKnown)).toBe('fresh');
    expect(fvgStateAt(f, r.days[0].i1)).toBe('respected');
  });
  it('body closes through → disrespected (IFVG)', () => {
    const r = runDolModel(build(true), P({ htfTfs: [15], fvgMinAtr: 0 }));
    const f = r.fvgs.find((x) => x.tf === 15 && x.dir === 1 && x.bot === 100.5 && x.top === 101)!;
    expect(fvgStateAt(f, f.iKnown)).toBe('fresh');
    expect(fvgStateAt(f, r.days[0].i1)).toBe('ifvg');
  });
  it('liquidity behind a respected HTF FVG is high-resistance (HRL) and not targeted', () => {
    // A prior day (for the ADR) whose Asia low (99.95) stays untouched below the respected gap (100.5–101).
    const prior: DmBar[] = [];
    for (let t = ny(12, 0); t < ny(13, 0); t += M) prior.push(t === ny(12, 12) ? { t, o: 100, h: 104, l: 96, c: 100 } : flat(t));
    const bars = [...prior, ...build(false, 99.98)];
    const r = runDolModel(bars, P({ htfTfs: [15], fvgMinAtr: 0, hrlMinTf: 15, useData: false }));
    const asiaL = r.now?.list.find((c) => c.label === 'Asia L')!;
    expect(asiaL.price).toBe(99.95);
    expect(asiaL.hrl).toBe(true);
    expect(r.now?.best?.label).not.toBe('Asia L');
    // With the HRL rule off it is an ordinary candidate.
    const off = runDolModel(bars, P({ htfTfs: [15], fvgMinAtr: 0, blockHrl: false, useData: false }));
    expect(off.now?.list.find((c) => c.label === 'Asia L')?.hrl).toBe(false);
  });
});

describe('the entry model (long, and the same rules mirrored for a short)', () => {
  it('manipulation → IFVG → first FVG → entry in (time) discount → breakeven → DOL', () => {
    const bars = scenario();
    const r = runDolModel(bars, P());
    expect(r.trades).toHaveLength(1);
    const t = r.trades[0];
    expect(t.dir).toBe(1);
    expect(bars[t.iManip].t).toBe(ny(13, 9, 33));
    expect(bars[t.iInv].t).toBe(ny(13, 9, 35));
    expect(bars[t.iArm].t).toBe(ny(13, 9, 36));
    expect(bars[t.i].t).toBe(ny(13, 9, 37));
    expect(t.manip).toMatch(/open/);
    near(t.fvgTop, 99.4);
    near(t.fvgBot, 99.0);
    near(t.entry, 99.4); // on the touch of the gap, no candle close
    expect(t.discount).toBe('time'); // 99.4 is above the 0.5 (99.1) but below the midnight / 6:00 / 8:30 opens
    expect(t.stop0).toBeLessThan(99.0);
    expect(t.stop0).toBeGreaterThan(98.9);
    near(t.target, 101.5);
    expect(t.rr).toBeGreaterThanOrEqual(2);
    expect(t.beMoved).toBe(true);
    expect(t.outcome).toBe('win');
    expect(bars[t.iExit].t).toBe(ny(13, 9, 40));
    near(t.rangeLo, 98);
    near(t.rangeHi, 100.2);
    expect(r.days[1].stage).toMatch(/reached ✓/);
  });
  it('without time discount it waits for price discount: entry at the 0.5 inside the gap', () => {
    const r = runDolModel(scenario(), P({ timeDiscount: false }));
    expect(r.trades).toHaveLength(1);
    near(r.trades[0].entry, 99.1);
    expect(r.trades[0].discount).toBe('price');
  });
  it('stop below the manipulation instead of the gap', () => {
    const t = runDolModel(scenario(), P({ stopMode: 'manip', minRR: 1 })).trades[0];
    expect(t.stop0).toBeLessThan(98);
    expect(t.rr).toBeLessThan(runDolModel(scenario(), P()).trades[0].rr);
    // At the default 1:2 floor the wider stop makes this setup too small.
    expect(runDolModel(scenario(), P({ stopMode: 'manip' })).trades).toHaveLength(0);
  });
  it('the R:R floor skips the setup', () => {
    const r = runDolModel(scenario(), P({ minRR: 20 }));
    expect(r.trades).toHaveLength(0);
    expect(r.days[1].notes.join(' ')).toMatch(/skipped: R:R/);
  });
  it('the manipulation must tap a key level, and print a wick', () => {
    const bars = scenario();
    // Lift the key opens above nothing: with no level in the leg's way the IFVG is ignored.
    expect(runDolModel(bars, P({ wickMin: 0.9 })).trades).toHaveLength(0);
    const noOpens = bars.map((b) => (b.t >= ny(13, 0) && b.t < ny(13, 9, 30) ? { ...b, o: b.o - 3, h: b.h - 3, l: b.l - 3, c: b.c - 3 } : b));
    const r = runDolModel(noOpens, P({ useData: false, useSessions: false, minScore: 0 }));
    expect(r.trades).toHaveLength(0);
  });
  it('a stop and breakeven: price back to the entry after the internal high → 0R', () => {
    const bars = scenario();
    const i = bars.findIndex((b) => b.t === ny(13, 9, 40));
    bars[i] = { t: bars[i].t, o: 100.25, h: 100.3, l: 99.3, c: 99.35 };
    for (let k = i + 1; k < bars.length; k++) bars[k] = flat(bars[k].t, 99.35);
    const t = runDolModel(bars, P()).trades[0];
    expect(t.outcome).toBe('be');
    near(t.r, 0);
  });
  it('the short is the long mirrored', () => {
    const L = runDolModel(scenario(), P()).trades[0];
    const r = runDolModel(mirror(scenario()), P());
    expect(r.days[1].pick?.best?.side).toBe(-1);
    expect(r.trades).toHaveLength(1);
    const S = r.trades[0];
    expect(S.dir).toBe(-1);
    expect(S.i).toBe(L.i);
    near(S.entry, 200 - L.entry);
    near(S.stop0, 200 - L.stop0);
    near(S.target, 200 - L.target);
    near(S.rr, L.rr);
    expect(S.outcome).toBe('win');
  });
  it('at most maxTrades per session', () => {
    const r = runDolModel(scenario(), P({ maxTrades: 0 }));
    expect(r.trades).toHaveLength(0);
  });
  it('a trade still open on the last loaded bar stays open (not flattened)', () => {
    const bars = scenario();
    const cut = bars.findIndex((b) => b.t === ny(13, 9, 38)) + 1;
    const t = runDolModel(bars.slice(0, cut), P()).trades[0];
    expect(t.outcome).toBe('open');
  });
});

describe('SMT with the correlated market', () => {
  it('peer holds its low while this market takes its reference low → SMT; both take it → no SMT', () => {
    const bars = scenario();
    // Peer: same path, but its manipulation stays above its earlier lows (9:03–9:30 at 99.95).
    const held = bars.map((b) => (b.t >= ny(13, 9, 31) && b.t <= ny(13, 9, 34) ? { ...b, l: 99.97, h: Math.max(b.h, 100), o: 100, c: 100 } : b));
    const a = runDolModel(bars, P({ smt: 'bonus' }), { peer: held });
    expect(a.smt).toBe('ok');
    expect(a.trades[0].smt).toBe(true);
    const b = runDolModel(bars, P({ smt: 'bonus' }), { peer: bars });
    expect(b.trades[0].smt).toBe(false);
    expect(runDolModel(bars, P({ smt: 'require' }), { peer: bars }).trades).toHaveLength(0);
    expect(runDolModel(bars, P({ smt: 'require' }), { peer: held }).trades).toHaveLength(1);
  });
  it('no peer → SMT unavailable, the model still runs (bonus) or stands aside (required)', () => {
    const r = runDolModel(scenario(), P({ smt: 'bonus' }));
    expect(r.smt).toBe('no-peer');
    expect(r.trades[0].smt).toBeUndefined();
    expect(runDolModel(scenario(), P({ smt: 'require' })).trades).toHaveLength(0);
  });
  it('knows the usual pairs', () => {
    expect(dolPeerSymbol('NQ')).toBe('ES');
    expect(dolPeerSymbol('MNQZ6')).toBe('MESZ6');
    expect(dolPeerSymbol('CME_MINI:NQ1!')).toBe('CME_MINI:ES1!');
    expect(dolPeerSymbol('ES')).toBe('NQ');
    expect(dolPeerSymbol('BTCUSDT')).toBe('ETHUSDT');
    expect(dolPeerSymbol('ETHUSDT')).toBe('BTCUSDT');
    expect(dolPeerSymbol('EURUSD')).toBeUndefined();
  });
});

describe('no look-ahead / no repaint', () => {
  it('every DOL pick and entry on a cut history is the same on the full history', () => {
    let x = 17;
    const rnd = () => (x = (x * 48271) % 2147483647) / 2147483647;
    let px = 20000;
    const bars: DmBar[] = [];
    for (let t = ny(5, 0); t < ny(17, 0); t += M) {
      const o = px;
      let h = o;
      let l = o;
      for (let k = 0; k < 4; k++) {
        px += (rnd() - 0.5) * 6;
        h = Math.max(h, px);
        l = Math.min(l, px);
      }
      bars.push({ t, o, h, l, c: px });
    }
    const p: Partial<DolParams> = { ...DOL_DEFAULTS, minScore: 0, margin: 0, needManip: false, wickMin: 0, minRR: 0.5, entryMaxTf: 3 };
    const full = runDolModel(bars, p);
    expect(full.trades.length).toBeGreaterThan(3);
    const key = (t: { i: number; dir: number; entry: number; stop0: number; target: number }) => `${t.i}|${t.dir}|${t.entry}|${t.stop0}|${t.target}`;
    const pickKey = (d: { day: string; iS?: number; pick?: { confident: boolean; best?: { label: string; price: number } } }) => `${d.day}|${d.iS}|${d.pick?.confident}|${d.pick?.best?.label}|${d.pick?.best?.price}`;
    for (const cut of [4000, 9000, 13500]) {
      const part = runDolModel(bars.slice(0, cut), p);
      expect(part.trades.map(key)).toEqual(full.trades.filter((t) => t.i < cut).map(key));
      expect(part.days.filter((d) => d.iS !== undefined).map(pickKey)).toEqual(full.days.filter((d) => d.iS !== undefined && d.iS < cut).map(pickKey));
    }
  });
});

describe('DOL Model indicator settings', () => {
  const withStorage = (raw: string | null, fn: () => void) => {
    const g = globalThis as unknown as { localStorage?: unknown };
    const prev = g.localStorage;
    g.localStorage = { getItem: () => raw, setItem: () => {} };
    try {
      fn();
    } finally {
      g.localStorage = prev;
    }
  };
  it('starts off, NY AM 9:30–11:00, two trades, SMT as a bonus', () => {
    withStorage(null, () => {
      const s = loadDolModelUi();
      expect(s.on).toBe(false);
      expect([s.p.amStart, s.p.amEnd, s.p.maxTrades, s.p.smt]).toEqual([570, 660, 2, 'bonus']);
    });
  });
  it('keeps saved values, fills new ones and repairs bad choices', () => {
    withStorage(JSON.stringify({ on: true, peer: 'MES', p: { minScore: 5, stopMode: 'x', smt: 'y' } }), () => {
      const s = loadDolModelUi();
      expect(s.on).toBe(true);
      expect(s.peer).toBe('MES');
      expect(s.p.minScore).toBe(5);
      expect(s.p.stopMode).toBe('fvg');
      expect(s.p.smt).toBe('bonus');
      expect(s.p.margin).toBe(DOL_DEFAULTS.margin);
    });
  });
  it('shows the claim next to the measured results', () => {
    expect(DOL_CLAIM).toBe('60–70 % win · R:R 3–8');
  });
});
