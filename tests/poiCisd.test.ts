import { describe, expect, it } from 'vitest';
import type { CrtBar } from '../src/indicators/crt';
import { aggregate, htfLegs, POI_CISD_DEFAULTS, poiCisdAlertJson, poiCisdChecklist, poiCisdStage, runPoiCisd } from '../src/indicators/poiCisd';
import { pcScanShows, poiCisdScanBars, poiCisdWithHistory, scanStageAlerts } from '../src/indicators/poiCisdScan';
import { zoneX0 } from '../src/notify/scanChart';
import { crtIrlScanBars } from '../src/indicators/crtIrlScan';
import { poiCisdPerfTrades } from '../src/ui/poiCisdMount';

// Scaled-down timeframes: 1-minute bars, 2-minute mitigation candles, 8-minute structure candles.
const MIN = 60_000;
const LTF = MIN;
const MTF = 2 * MIN;
const HTF = 8 * MIN;
const T0 = Date.UTC(2026, 10, 16, 0, 0);
type C = [number, number, number, number];

/** Each structure candle as 8 one-minute bars (open → low → high → close, or open → high → low → close; then flat). */
function expandHtf(cs: C[]): CrtBar[] {
  const out: CrtBar[] = [];
  cs.forEach(([o, h, l, c]) => {
    const p = c >= o ? [o, l, h, c] : [o, h, l, c];
    for (let k = 0; k < 3; k++) out.push({ t: T0 + out.length * LTF, o: p[k], h: Math.max(p[k], p[k + 1]), l: Math.min(p[k], p[k + 1]), c: p[k + 1] });
    for (let k = 0; k < 5; k++) out.push({ t: T0 + out.length * LTF, o: c, h: c, l: c, c });
  });
  return out;
}
const more = (bars: CrtBar[], rows: C[]): CrtBar[] => [...bars, ...rows.map(([o, h, l, c], k) => ({ t: T0 + (bars.length + k) * LTF, o, h, l, c }))];

// Structure: a swing low 104 (confirmed two candles later), an up-close origin candle (Extreme OB 109.3–111), an up-close
// candle inside the leg (107.6–109.2) that the break candle closes below (Reclaim block), then the BOS close 102.5 < 104.
const HTF_CS: C[] = [
  [110, 111, 109, 110.5],
  [110.5, 112, 110, 111.5],
  [111.5, 112.5, 108, 108.5],
  [108.5, 109, 106, 106.5],
  [106.5, 109.5, 104, 109.4],
  [109.4, 111, 109.3, 110.6], // origin + Extreme OB
  [110.6, 110.8, 107.5, 108],
  [108, 109.2, 107.6, 109], // Reclaim block
  [109, 109.1, 102, 102.5], // BOS down (closes below 104 and below the reclaim candle's low)
];
// After the BOS (bar 72 on): lower to 101.0 (DOL), pull back into the Reclaim block (bars 80–81 = mitigation, high 108.3),
// two lower-high candles confirm it, bar 87 sweeps 108.3 (108.6 = point of total liquidity, delivered by the up-close
// run from bar 85, open 107.0), bar 89 closes below 107.0 = CISD; the sell limit 107.0 fills on bar 90, TP 101.0 on 92.
const AFTER: C[] = [
  [102.5, 102.6, 101.6, 101.8],
  [101.8, 101.9, 101.0, 101.2],
  [101.2, 102.2, 101.1, 102.0],
  [102.0, 103.0, 101.9, 102.9],
  [102.9, 104.0, 102.8, 103.9],
  [103.9, 105.0, 103.8, 104.9],
  [104.9, 106.0, 104.8, 105.9],
  [105.9, 107.0, 105.8, 106.9],
  [106.9, 107.4, 106.7, 107.2], // 80
  [107.2, 108.3, 107.1, 108.0], // 81: into the Reclaim block, closes inside
  [108.0, 108.1, 107.5, 107.6],
  [107.6, 107.8, 107.2, 107.3],
  [107.3, 107.5, 106.9, 107.0],
  [107.0, 107.4, 106.8, 107.2], // 85: up-close (the run starts here)
  [107.2, 107.9, 107.1, 107.8],
  [107.8, 108.6, 107.7, 108.4], // 87: sweep of 108.3
  [108.4, 108.5, 107.6, 107.7],
  [107.7, 107.8, 106.8, 106.9], // 89: CISD (close < 107.0)
  [106.9, 107.1, 106.5, 106.6], // 90: fills the sell limit 107.0
  [106.6, 106.7, 104.0, 104.2],
  [104.2, 104.3, 100.8, 101.0], // 92: reaches the DOL 101.0
];
const BARS = more(expandHtf(HTF_CS), AFTER);
const P = { htfPivot: 2, mtfPivot: 2 };

describe('POI → CISD: structure', () => {
  it('the break of structure defines the leg, its draw on liquidity and the two POIs', () => {
    const legs = htfLegs(aggregate(BARS, HTF), HTF, { ...POI_CISD_DEFAULTS, ...P });
    expect(legs).toHaveLength(1);
    expect(legs[0]).toMatchObject({ dir: -1, bosLevel: 104, dol: 102, origin: { price: 111 }, iBos: 71 });
    // The FVG between the origin candle's low (109.3) and the reclaim candle's high (109.2) is a POI too (nearest first).
    expect(legs[0].pois.map((z) => [z.kind, z.bot, z.top])).toEqual([
      ['reclaim', 107.6, 109.2],
      ['fvg', 109.2, 109.3],
      ['extreme', 109.3, 111],
    ]);
  });

  it('the forming structure / mitigation candle is never used', () => {
    expect(aggregate(BARS.slice(0, 75), HTF)).toHaveLength(9);
    expect(aggregate(BARS.slice(0, 75), MTF)).toHaveLength(37);
  });
});

describe('POI → CISD: the full top-down sequence', () => {
  it('mitigation of the Reclaim block, sweep of the mitigation high, CISD, sell limit, TP at the draw on liquidity', () => {
    const r = runPoiCisd(BARS, HTF, MTF, P);
    const L = r.current!;
    expect(L.dol).toBe(101.0); // extended while waiting for the mitigation
    expect(L.mit?.kind).toBe('reclaim');
    expect(L.mh?.price).toBe(108.3);
    expect(L.sweep).toMatchObject({ i: 87, price: 108.6 });
    expect(L.potl).toMatchObject({ i: 87, price: 108.6 });
    expect(L.cisd).toMatchObject({ i: 89, level: 107.0, iRun: 85 });
    expect(L.trade).toMatchObject({ status: 'closed', from: 'cisd', entry: 107.0, tp: 101.0, iFill: 90, iExit: 92, how: 'tp' });
    expect(L.trade!.sl).toBeGreaterThan(108.6);
    expect(L.trade!.sl).toBeLessThan(108.8);
    expect(L.trade!.r).toBeCloseTo(L.trade!.rr);
    expect(L.state).toBe('traded');
    expect(r.stats).toMatchObject({ legs: 1, mitigated: 1, cisd: 1, trades: 1, wins: 1 });
    expect(poiCisdPerfTrades(r.legs)).toEqual([{ dir: -1, r: L.trade!.rr }]);
  });

  it('a close through the Reclaim block fails it; the Extreme OB then takes the mitigation', () => {
    const rows = AFTER.map((x) => [...x] as C);
    rows[9] = [107.2, 109.5, 107.1, 109.4]; // bar 81 closes above 109.2 (into the Extreme OB, below its top)
    const L = runPoiCisd(more(expandHtf(HTF_CS), rows.slice(0, 12)), HTF, MTF, P).current!;
    expect(L.pois.find((z) => z.kind === 'reclaim')?.failT).toBeDefined();
    expect(L.mit?.kind).toBe('extreme');
    expect(L.mh?.price).toBe(109.5);
  });

  it('closing through every POI invalidates the leg', () => {
    const rows = AFTER.map((x) => [...x] as C);
    rows[9] = [107.2, 111.6, 107.1, 111.5];
    const L = runPoiCisd(more(expandHtf(HTF_CS), rows.slice(0, 12)), HTF, MTF, P).current!;
    expect(L.state).toBe('invalid');
    expect(L.note).toBe('every POI closed through');
    expect(L.trade).toBeUndefined();
  });

  it('a reward : risk below the minimum is no trade', () => {
    const L = runPoiCisd(BARS, HTF, MTF, { ...P, minRR: 5 }).current!;
    expect(L.trade?.status).toBe('skipped');
    expect(L.trade?.skip).toMatch(/^reward : risk 3\.\d\d < 5$/);
  });

  it('non-repainting: each stage found on a shorter history is identical in the full run', () => {
    const full = runPoiCisd(BARS, HTF, MTF, P).current!;
    for (const k of [80, 84, 88, 90, 92]) {
      const L = runPoiCisd(BARS.slice(0, k), HTF, MTF, P).current!;
      if (L.mit) expect(L.mit).toEqual(full.mit);
      if (L.mh && L.mh.tConf !== Infinity) expect(L.mh).toEqual(full.mh);
      if (L.sweep) expect(L.sweep).toEqual(full.sweep);
      if (L.cisd) expect(L.cisd).toEqual(full.cisd);
    }
  });
});

describe('POI → CISD: stages, checklist and the scanner rows', () => {
  it('the scan row follows the leg stage by stage', () => {
    const at = (k: number) => poiCisdScanBars(BARS.slice(0, k), HTF, MTF, P);
    expect(at(76)).toMatchObject({ rank: 2, dir: -1, stage: 'Bearish leg · Waiting for the POI' });
    expect(at(84)).toMatchObject({ rank: 3, stage: 'Bearish leg · POI mitigated' });
    expect(at(87)).toMatchObject({ rank: 4, stage: 'Bearish leg · Waiting for the sweep' });
    expect(at(88)).toMatchObject({ rank: 5, stage: 'Bearish leg · Swept · waiting for CISD' });
    const lim = at(90);
    expect(lim).toMatchObject({ rank: 6, stage: 'Bearish leg · Limit waiting' });
    expect(lim.lines[1]).toMatch(/^Entry 107\.0 · SL 108\.\d · TP 101\.0 · 3\.\dR$/);
    expect(lim.distPct).toBeCloseTo((0.1 / 106.9) * 100);
    expect(at(92)).toMatchObject({ rank: 7, stage: 'Bearish leg · In trade' });
    expect(at(93)).toMatchObject({ rank: 1, stage: 'Bearish leg · TP hit' });
    expect(poiCisdStage(undefined)).toEqual({ stage: 'No structure break', rank: 0 });
  });

  it('the scan row carries the point of total liquidity while it is live (swept → CISD → limit → trade)', () => {
    const at = (k: number) => poiCisdScanBars(BARS.slice(0, k), HTF, MTF, P);
    expect(at(87).tags).not.toContain('potl'); // not swept yet
    const sw = at(88);
    expect(sw.tags).toContain('potl');
    expect(sw.potl).toBe(108.6);
    expect(sw.lines).toContain('Point of total liquidity 108.6 · waiting for the CISD');
    expect(sw.distPct).toBeGreaterThan(0);
    expect(at(90).tags).toContain('potl'); // limit waiting
    expect(at(90).potl).toBe(108.6);
    expect(at(92).tags).toContain('potl'); // in trade
    const done = at(93); // TP hit: no longer live
    expect(done.tags).not.toContain('potl');
    expect(done.lines).toContain('Point of total liquidity 108.6');
  });

  it('scan filters: Extreme OB still valid while the leg runs, DOL taken once price reaches it after the mitigation', () => {
    const at = (k: number) => poiCisdScanBars(BARS.slice(0, k), HTF, MTF, P);
    const wait = at(76); // waiting for the POI
    expect(wait.tags).toEqual(['extreme']);
    expect(wait.extreme?.distPct).toBeGreaterThan(0);
    expect(wait.lines.some((l) => /^Extreme OB \dH .* valid · [\d.]+ % away$/.test(l))).toBe(true);
    expect(wait.dolTakenT).toBeUndefined();
    expect(pcScanShows(wait, 'extreme')).toBe(true);
    expect(pcScanShows(wait, 'potl')).toBe(false);
    expect(pcScanShows(wait, 'dol')).toBe(false);
    expect(pcScanShows(wait, 'some')).toBe(true);
    expect(pcScanShows(wait, 'any')).toBe(true);
    const done = at(93); // TP hit at the draw on liquidity
    expect(done.tags).toEqual(['dol']);
    expect(done.dolTakenT).toBeDefined();
    expect(done.lines).toContain('DOL 101.0 taken · leg complete');
    expect(pcScanShows(done, 'extreme')).toBe(false);
    expect(pcScanShows(done, 'dol')).toBe(true);
  });

  it('scan filters: CISD formed while the setup is on, swept and waiting for the CISD before it', () => {
    const at = (k: number) => poiCisdScanBars(BARS.slice(0, k), HTF, MTF, P);
    const swept = at(88);
    expect(swept.tags).toContain('wait-cisd');
    expect(swept.tags).not.toContain('cisd');
    expect(pcScanShows(swept, 'wait-cisd')).toBe(true);
    expect(pcScanShows(swept, 'cisd')).toBe(false);
    const lim = at(90); // CISD formed → limit waiting
    expect(lim.tags).toContain('cisd');
    expect(lim.tags).not.toContain('wait-cisd');
    expect(lim.lines[lim.lines.length - 1]).toMatch(/^CISD below \d+\.\d$/);
    expect(pcScanShows(lim, 'cisd')).toBe(true);
    expect(pcScanShows(at(92), 'cisd')).toBe(true); // in trade
    // "CISD formed · not in trade yet": the early setup only (limit waiting), not the trade that followed.
    expect(pcScanShows(lim, 'cisd-early')).toBe(true);
    expect(pcScanShows(at(92), 'cisd-early')).toBe(false);
    expect(pcScanShows(swept, 'cisd-early')).toBe(false);
    // The alert's chart image gets the setup's levels and POI zones.
    expect(lim.marks?.map((m) => m.label)).toEqual(expect.arrayContaining(['DOL', 'CISD', 'Entry', 'SL', 'TP']));
    expect(lim.zones?.length).toBeGreaterThan(0);
    const done = at(93); // TP hit: the leg is over
    expect(done.tags).not.toContain('cisd');
    expect(done.lines[done.lines.length - 1]).toMatch(/ · leg over$/);
  });

  it('stage-change alerts: first sighting only recorded; live stages alert; early stages do not', () => {
    const seen = new Map<string, string>();
    const row = (k: number) => [{ symbol: 'XAUUSD', hit: poiCisdScanBars(BARS.slice(0, k), HTF, MTF, P) }];
    expect(scanStageAlerts(seen, row(84))).toEqual([]);
    expect(scanStageAlerts(seen, row(87))).toHaveLength(1); // waiting for the sweep (rank 4)
    expect(scanStageAlerts(seen, row(87))).toEqual([]); // unchanged
    expect(scanStageAlerts(seen, row(90))[0].hit.stage).toBe('Bearish leg · Limit waiting');
    expect(scanStageAlerts(seen, row(93))).toEqual([]); // TP hit is rank 1: no alert by default
  });

  it('the checklist ticks each step', () => {
    const L = runPoiCisd(BARS.slice(0, 88), HTF, MTF, P).current!;
    const rows = poiCisdChecklist(L, (x) => x.toFixed(1), () => 't', '8m', '2m');
    expect(rows.map(([, ok]) => ok)).toEqual([true, true, true, true, true, true, false]);
    expect(rows[3][0]).toBe('2m: Reclaim block mitigated t');
    expect(rows[6][0]).toBe('Change in state of delivery');
    const j = JSON.parse(poiCisdAlertJson('PC_SWEEP', L, 'XAUUSD', '1m', T0));
    expect(j).toMatchObject({ event: 'PC_SWEEP', side: 'sell', dol: 101, mitigated: 'reclaim' });
  });
});

describe('CRT·IRL scan row', () => {
  const H = 3_600_000;
  const M15 = 15 * MIN;
  const expand = (cs: C[]): CrtBar[] => {
    const out: CrtBar[] = [];
    cs.forEach(([o, h, l, c], j) => {
      const p = c >= o ? [o, l, h, c] : [o, h, l, c];
      for (let k = 0; k < 3; k++) out.push({ t: T0 + j * H + k * M15, o: p[k], h: Math.max(p[k], p[k + 1]), l: Math.min(p[k], p[k + 1]), c: p[k + 1] });
      out.push({ t: T0 + j * H + 3 * M15, o: c, h: c, l: c, c });
    });
    return out;
  };
  // A bullish CRT inside a bullish IRL with bullish structure (Model 1), then one flat hour.
  const IRL_BULL: C[] = [
    [104, 105, 103.5, 104.5],
    [104.5, 106, 104, 105.8],
    [105.8, 108, 105.5, 106],
    [106, 106.5, 104, 104.5],
    [104.5, 105, 102, 102.5],
    [101, 101.5, 100.5, 101],
    [101, 102, 100.8, 101.8],
    [101.8, 103, 101.5, 102.5],
    [102.5, 102.7, 100.5, 100.8],
    [100.8, 101, 99, 99.3],
    [99.3, 99.5, 97, 97.5],
    [97.5, 99, 97.3, 98.8],
    [98.8, 100, 98.5, 99.8],
    [99.8, 103.5, 99.6, 103.3],
    [103.3, 105, 103, 104.8],
    [104.8, 105.5, 104, 104.3],
    [104.3, 104.5, 102.6, 103],
    [103, 103.8, 101.8, 103.3],
    [103.3, 103.3, 103.3, 103.3],
  ];

  it('a CRT with context waiting for the lower-timeframe shift ranks as live', () => {
    const h = crtIrlScanBars(expand(IRL_BULL), H, { htfPivot: 2 });
    expect(h).toMatchObject({ rank: 5, dir: 1, stage: 'CRT·IRL A+ · waiting for the LTF shift' });
    expect(h.lines).toEqual(['CRT 102.6–104.5 · sweep 101.8', 'TP1 104.5 · TP2 108.0']);
    expect(h.record).toMatch(/with context · 1 A\+$/);
  });

  it('no context → rank 0', () => {
    const h = crtIrlScanBars(
      expand([
        [100, 101, 99, 100.5],
        [100.5, 101.2, 99.8, 100.2],
        [100.2, 100.9, 99.5, 100.4],
        [100.4, 100.4, 100.4, 100.4],
      ]),
      H,
      { htfPivot: 2 },
    );
    expect(h).toMatchObject({ rank: 0, stage: 'No CRT with context', key: 'none' });
  });
});

describe('POI → CISD: audit regressions', () => {
  const at = (bars: CrtBar[], p: Partial<typeof POI_CISD_DEFAULTS> = {}) => runPoiCisd(bars, HTF, MTF, { ...P, ...p }).current!;
  const kinds = (cs: C[], p: Partial<typeof POI_CISD_DEFAULTS> = {}) =>
    htfLegs(aggregate(expandHtf(cs), HTF), HTF, { ...POI_CISD_DEFAULTS, ...P, ...p })[0].pois.map((z) => z.kind);

  it('1. the DOL extending with price before the mitigation is not "taken"; it is taken after the mitigation', () => {
    const L = at(BARS.slice(0, 77)); // waiting for the POI, the DOL extended to 101.0 by bar 73
    expect(L).toMatchObject({ state: 'wait-mitigation', dol: 101 });
    expect(L.dolHit).toBeUndefined();
    expect(poiCisdScanBars(BARS.slice(0, 77), HTF, MTF, P).tags).not.toContain('dol');
    expect(at(BARS).dolHit).toMatchObject({ i: 92 });
  });

  it('2. skipped and expired setups are neither "CISD formed" nor "limit waiting"', () => {
    const skipped = poiCisdScanBars(BARS.slice(0, 91), HTF, MTF, { ...P, minRR: 5 });
    expect(skipped.tags ?? []).not.toContain('cisd');
    expect(skipped.tags ?? []).not.toContain('cisd-early');
    const rows = AFTER.slice(0, 18).map((x) => [...x] as C);
    for (let q = 0; q < 6; q++) rows.push([106.6, 106.7, 106.2, 106.4]); // never back to 107.0, never down to 101.0
    const bars = more(expandHtf(HTF_CS), rows);
    expect(at(bars, { entryBars: 3 }).trade?.status).toBe('expired');
    const expired = poiCisdScanBars(bars, HTF, MTF, { ...P, entryBars: 3 });
    expect(expired.tags ?? []).not.toContain('cisd');
    expect(expired.tags ?? []).not.toContain('cisd-early');
    const lim = poiCisdScanBars(BARS.slice(0, 90), HTF, MTF, P); // pending limit
    expect(lim.tags).toEqual(expect.arrayContaining(['cisd', 'cisd-early']));
  });

  it('3. a POI price left and traded back into before the BOS closed is dropped', () => {
    const cs = HTF_CS.map((x) => [...x] as C);
    cs[6] = [109.2, 109.25, 107.5, 108]; // leaves the Extreme OB (109.3–111)
    cs[7] = [108, 109.8, 107.6, 109]; // trades back into it before the BOS
    expect(kinds(cs)).toEqual(['reclaim']);
    expect(kinds(HTF_CS)).toContain('extreme'); // the departing candle's own wick is not a mitigation
  });

  it('4. the DOL reached after the mitigation and before the CISD (CISD bar included) ends the leg', () => {
    const rows = AFTER.slice(0, 16).map((x) => [...x] as C); // up to the sweep (bar 87)
    rows.push([108.4, 108.5, 100.5, 100.6]); // 88: closes below the CISD level and trades through the DOL 101.0
    const L = at(more(expandHtf(HTF_CS), rows));
    expect(L).toMatchObject({ state: 'invalid', note: 'draw on liquidity reached before the CISD' });
    expect(L.trade).toBeUndefined();
    expect(L.cisd).toBeUndefined();
    expect(L.dolHit).toMatchObject({ i: 88 });
  });

  it('5. no opposite-close candle near the origin → no Extreme OB (the origin candle is not used instead)', () => {
    const cs = HTF_CS.map((x) => [...x] as C);
    cs[4] = [109.5, 109.6, 104, 106.5]; // the swing-low candle closes down
    cs[5] = [110.6, 111, 109.3, 109.4]; // the origin candle closes down
    expect(kinds(cs)).not.toContain('extreme');
    expect(kinds(cs)).toContain('reclaim');
  });

  it('6a. premium / discount: a sell POI below 50 % of the dealing range is left out unless the filter is off', () => {
    const cs = HTF_CS.map((x) => [...x] as C);
    cs[7] = [105, 106, 104.8, 105.8]; // reclaim block 104.8–106, below the 106.5 equilibrium (111 → 102)
    expect(kinds(cs)).toEqual(['extreme']);
    expect(kinds(cs, { premium: false })).toEqual(['reclaim', 'extreme']);
  });

  it('6b. the CISD run must end between the bar before the sweep and the high (no candle two bars back)', () => {
    const rows = AFTER.map((x) => [...x] as C);
    rows[14] = [107.9, 108.0, 107.1, 107.5]; // 86: down-close
    rows[15] = [108.0, 108.6, 107.7, 107.9]; // 87: down-close sweep of 108.3; only bar 85 (sweep − 2) closes up
    const L = at(more(expandHtf(HTF_CS), rows));
    expect(L.sweep).toMatchObject({ i: 87 });
    expect(L.cisd).toBeUndefined();
  });

  it('6c. an entry FVG price traded back into before the CISD close is not used', () => {
    const rows = AFTER.slice(0, 16).map((x) => [...x] as C); // up to the sweep (bar 87, low 107.7)
    rows.push([108.4, 108.5, 107.3, 107.4]); // 88
    rows.push([107.4, 107.5, 107.1, 107.2]); // 89: FVG 107.5–107.7
    rows.push([107.2, 107.6, 107.1, 107.5]); // 90: trades back into it
    rows.push([107.5, 107.55, 106.7, 106.8]); // 91: CISD (close < 107.0)
    const L = at(more(expandHtf(HTF_CS), rows));
    expect(L.cisd).toMatchObject({ i: 91, level: 107 });
    expect(L.trade).toMatchObject({ from: 'cisd', entry: 107 });
  });

  it('6d. bullish is the mirror image of bearish (with the new POIs and rules)', () => {
    const mirror = BARS.map((b) => ({ t: b.t, o: 200 - b.o, h: 200 - b.l, l: 200 - b.h, c: 200 - b.c }));
    const bear = at(BARS);
    const bull = at(mirror);
    expect(bull.dir).toBe(1);
    expect(bull.pois.map((z) => [z.kind, +(200 - z.top).toFixed(6), +(200 - z.bot).toFixed(6)])).toEqual(bear.pois.map((z) => [z.kind, z.bot, z.top]));
    expect(bull.cisd).toMatchObject({ i: bear.cisd!.i, iRun: bear.cisd!.iRun });
    expect(bull.trade).toMatchObject({ status: bear.trade!.status, how: bear.trade!.how });
  });

  it('7. scanner: older mitigation-timeframe history builds the structure; alert zones carry their start, failed ones dropped', () => {
    const hist = aggregate(BARS.slice(0, 72), MTF).map(({ t, o, h, l, c }) => ({ t, o, h, l, c }));
    expect(poiCisdScanBars(BARS.slice(72), HTF, MTF, P).stage).toBe('No structure break');
    const h = poiCisdScanBars(BARS.slice(72), HTF, MTF, P, { mtf: hist });
    expect(h.stage).toBe('Bearish leg · TP hit');
    const w = poiCisdWithHistory(BARS.slice(72), HTF, MTF, { mtf: hist });
    expect(w.ltfStart).toBe(36);
    const rows = AFTER.map((x) => [...x] as C);
    rows[9] = [107.2, 109.5, 107.1, 109.4]; // fails the Reclaim block and the FVG
    const z = poiCisdScanBars(more(expandHtf(HTF_CS), rows.slice(0, 12)), HTF, MTF, P).zones!;
    expect(z.map((x) => x.label)).toEqual(['Extreme OB']);
    expect(z[0].t).toBe(T0 + 5 * 8 * MIN);
    const cb = [0, 1, 2].map((k) => ({ t: T0 + k * MIN, o: 1, h: 1, l: 1, c: 1 }));
    expect(zoneX0(cb, MIN, T0 + MIN + 30_000, 10, 100)).toBe(110);
    expect(zoneX0(cb, MIN, T0 - MIN, 10, 100)).toBe(10);
    expect(zoneX0(cb, MIN, T0 + 5 * MIN, 10, 100)).toBeUndefined();
  });
});
