// The Report runs each strategy exactly as its chart tool does (the user's question: "the strategy logics and rules
// in the Report are different from the Indicators & Strategies tab"): the chart's news blackout (ICC), pip (Sniper),
// engine (Sweeps → MSNR), real higher-timeframe history (BOE), saved DRT profile and window timeframe, and CRT Pro.
import { describe, expect, it } from 'vitest';
import { REPORT_STRATEGIES } from '../src/report/strategies';
import { runBoe } from '../src/indicators/boe';
import { runSniper, SNIPER_DEFAULTS } from '../src/indicators/sniperDemand';
import { runSweepsIfvgMsnr } from '../src/indicators/sweepsIfvgMsnr';
import type { CalendarEvent } from '../src/analysis/calendar';

const M = 60_000;
const T0 = Date.UTC(2026, 6, 1);
type Bar = { t: number; o: number; h: number; l: number; c: number };
function walk(n: number, seed: number, start: number, tf: number, step: number): Bar[] {
  let s = seed >>> 0;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const out: Bar[] = [];
  let p = start;
  for (let i = 0; i < n; i++) {
    const o = p;
    let h = p;
    let l = p;
    for (let k = 0; k < 16; k++) {
      p += (rnd() < 0.5 ? -1 : 1) * step;
      h = Math.max(h, p);
      l = Math.min(l, p);
    }
    out.push({ t: T0 + i * tf, o, h, l, c: p });
  }
  return out;
}
const st = (id: string) => REPORT_STRATEGIES.find((x) => x.id === id)!;
const OPEN = new Set(['open', 'pending', 'indication', 'correction']);

describe('Report ↔ chart parity', () => {
  it('ICC: the chart’s news blackout applies (high-impact USD ± 10 min blocks the entry)', () => {
    // A series on which ICC trades (its structure / session rules make many random series quiet).
    let bars: Bar[] = [];
    let base: ReturnType<ReturnType<typeof st>['run']> = [];
    for (let seed = 1; seed < 60 && !base.length; seed++) {
      bars = walk(6000, seed, 1.1, 5 * M, 0.0004);
      base = st('icc').run(bars, 'frxEURUSD', 'V', 5 * M, { news: [] }).filter((x) => !x.open);
    }
    expect(base.length).toBeGreaterThan(0);
    const t = base[0].tFill;
    const news: CalendarEvent[] = [{ ts: t, title: 'NFP', currency: 'USD', impact: 'High', forecast: '', previous: '' }];
    const withNews = st('icc').run(bars, 'frxEURUSD', 'V', 5 * M, { news });
    expect(withNews.some((x) => x.tFill === t && x.entry === base[0].entry)).toBe(false);
    // A non-USD event changes nothing (the chart filters high-impact USD).
    const eur = st('icc').run(bars, 'frxEURUSD', 'V', 5 * M, { news: [{ ...news[0], currency: 'EUR' }] });
    expect(eur.map((x) => `${x.tFill}|${x.entry}`)).toEqual(base.map((x) => `${x.tFill}|${x.entry}`));
    expect(st('icc').needs?.(5 * M, 'frxEURUSD').news).toBe(true);
  });

  it('Sniper: the pip comes from the symbol, as on the chart (AUDUSD 0.0001, not 0.00001 from the price)', () => {
    const bars = walk(3000, 11, 0.65, 15 * M, 0.0002);
    const rep = st('sniper').run(bars, 'frxAUDUSD', 'V', 15 * M).filter((x) => !x.open);
    const chart = runSniper(bars, { ...SNIPER_DEFAULTS, pip: 0.0001 }).setups.filter((s) => !OPEN.has(s.status) && s.iFill !== undefined && s.iExit !== undefined && Number.isFinite(s.r));
    expect(rep.length).toBeGreaterThan(0);
    expect(rep.map((x) => x.entry).sort((a, b) => a - b)).toEqual(chart.map((s) => s.entry).sort((a, b) => a - b));
  });

  it('Sweeps → IFVG: the chart’s engine (MSNR version), trade for trade', () => {
    const bars = walk(3000, 13, 1.3, 5 * M, 0.0002);
    const rep = st('sweeps-ifvg').run(bars, 'frxGBPUSD', 'V', 5 * M).filter((x) => !x.open);
    const sig = runSweepsIfvgMsnr(bars, {}).signals.filter((s) => !OPEN.has(s.status) && s.iFill !== undefined && s.iExit !== undefined && Number.isFinite(s.r));
    expect(rep.map((x) => x.entry).sort((a, b) => a - b)).toEqual(sig.map((s) => s.entry).sort((a, b) => a - b));
  });

  it('BOE: the Report passes the real 4H / 15m history like the chart; it asks for the chart’s counts', () => {
    expect(st('boe').needs?.(M, 'frxGBPUSD').htf).toEqual([
      { tf: 4 * 60 * M, count: 200 },
      { tf: 15 * M, count: 600 },
    ]);
    const bars = walk(60 * 24 * 12, 17, 1.3, M, 0.00004);
    const H4 = walk(200, 18, 1.3, 4 * 60 * M, 0.0006).map((b, i) => ({ ...b, t: T0 - (200 - i) * 4 * 60 * M }));
    const rep = st('boe').run(bars, 'frxGBPUSD', 'V', M, { ext: { [4 * 60 * M]: H4 } });
    const chart = runBoe(bars, { pip: 0.0001 }, { extBias: H4 })
      .trades.filter((t) => t.status === 'closed')
      .map((t) => ({ t: bars[t.iFill!].t, e: t.entry, r: t.r }))
      .sort((a, b) => a.t - b.t);
    expect(rep.map((x) => `${x.tFill}|${x.entry}|${x.r}`)).toEqual(chart.map((x) => `${x.t}|${x.e}|${x.r}`));
  });

  it('DRT: only the profile the DRT window uses runs; the DRT tools default to their window timeframes', () => {
    // Default saved profile: continuation.
    expect(st('drt-cont').tfProblem(4 * 60 * M)).toBe('');
    expect(st('drt').tfProblem(4 * 60 * M)).toMatch(/continuation profile/);
    expect(st('drt').defaultTf).toBe(4 * 60 * M);
    expect(st('drt-predictor').defaultTf).toBe(4 * 60 * M);
    expect(st('drt-hhll').defaultTf).toBe(60 * M);
  });

  it('CRT Pro is in the Report, on its enabled timeframes, asking for their real candles', () => {
    const c = st('crt-pro');
    expect(c.name).toMatch(/CRT on chart/);
    expect(c.needs?.(5 * M, 'X').htf?.map((h) => h.tf)).toEqual([30 * M, 60 * M, 4 * 60 * M]);
    const bars = walk(4000, 21, 1.1, 5 * M, 0.0002);
    const tr = c.run(bars, 'frxEURUSD', 'V', 5 * M);
    expect(tr.length).toBeGreaterThan(0);
    for (const t of tr) expect(Number.isFinite(t.r)).toBe(true);
  });

  it('names follow the chart buttons', () => {
    const names = new Map(REPORT_STRATEGIES.map((s) => [s.id, s.name]));
    expect(names.get('poi-cisd')).toBe('POI·CISD');
    expect(names.get('crt-irl')).toMatch(/^CRT·IRL/);
    expect(names.get('sniper')).toMatch(/^Sniper 50%/);
    expect(names.get('sweeps-ifvg')).toMatch(/^Sweeps\+IFVG/);
    expect(names.get('engulf')).toMatch(/^EB Play/);
    expect(names.get('ny-orb')).toMatch(/^9:00 scalp/);
    expect(names.get('crt-loc')).toMatch(/^CRT·Loc/);
    expect(names.get('boe')).toMatch(/^BOE/);
  });
});
