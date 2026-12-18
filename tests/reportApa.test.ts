// APA and LE / FMD in the Report: the window's engine (runApa) with its saved settings, R per setup as the window's
// dashboard and the APA scan count it (setups with an outcome → outcome.r), the HTF gate from closed HTF candles.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REPORT_STRATEGIES } from '../src/report/strategies';
import { inputsOf, isSection } from '../src/report/strategyInputs';
import { runApa } from '../src/indicators/apa';
import { CeBar, runConfEntry } from '../src/indicators/confEntry';
import { resampleCrt } from '../src/indicators/crt';
import { apaBiasTf, apaParamsOf, CE_UI_DEFAULTS, ceParamsOf } from '../src/ui/confEntryMount';
import { APA_STORE_KEY } from '../src/report/strategiesApa';

const M = 60_000;
const TF = 15 * M;
const T0 = Date.UTC(2026, 6, 1);
const mem = new Map<string, string>();
beforeAll(() => {
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
  };
});
afterAll(() => {
  delete (globalThis as { localStorage?: unknown }).localStorage;
});

function walk(n: number, seed: number, start: number, tf: number, step: number, t0 = T0): CeBar[] {
  let s = seed >>> 0;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const out: CeBar[] = [];
  let p = start;
  for (let i = 0; i < n; i++) {
    const o = p;
    let h = p;
    let l = p;
    const drift = Math.sin(i / 150) * 0.3; // trending stretches, so structure (and setups) form
    for (let k = 0; k < 16; k++) {
      p += (rnd() < 0.5 + drift * 0.1 ? 1 : -1) * step;
      h = Math.max(h, p);
      l = Math.min(l, p);
    }
    out.push({ t: t0 + i * tf, o, h, l, c: p });
  }
  return out;
}
const st = (id: string) => REPORT_STRATEGIES.find((x) => x.id === id)!;

/** The APA scan's HTF bias (confEntryScanMount): the last HTF candle closed by t. */
function scanBias(hb: CeBar[], htfTf: number) {
  const ht = runConfEntry(hb, ceParamsOf(CE_UI_DEFAULTS)).trend;
  return (t: number) => {
    for (let j = hb.length - 1; j >= 0; j--) if (hb[j].t + htfTf <= t) return ht[j];
    return 0;
  };
}
/** The window's / scan's closed setups (dashboard "Last 20" and scan stats): outcome R, fill / exit times. */
function engineTrades(bars: CeBar[], leOnly: boolean, hb: CeBar[]) {
  const htfTf = apaBiasTf(CE_UI_DEFAULTS, TF);
  const res = runApa(bars, ceParamsOf(CE_UI_DEFAULTS), apaParamsOf({ ...CE_UI_DEFAULTS, leOnly }), { htfBiasAt: hb.length >= 30 ? scanBias(hb, htfTf) : undefined });
  return res.setups.filter((o) => o.outcome).map((o) => `${bars[o.entryI!].t}|${o.dir}|${o.fill}|${o.outcome!.r.toFixed(10)}|${bars[o.outcome!.exitI].t}`).sort();
}
const reportKeys = (ts: ReturnType<ReturnType<typeof st>['run']>) => ts.filter((x) => !x.open).map((x) => `${x.tFill}|${x.dir}|${x.entry}|${x.r.toFixed(10)}|${x.tExit}`).sort();

describe('Report: APA / LE / FMD', () => {
  const bars = walk(4000, 7, 2000, TF, 0.6);
  const htfTf = apaBiasTf(CE_UI_DEFAULTS, TF);
  // Closed resampled HTF candles (what the Report uses without real HTF history).
  const end = bars[bars.length - 1].t + TF;
  const resampled = resampleCrt(bars, htfTf).filter((c) => c.t + htfTf <= end);

  it('APA: trade for trade and R for R the engine’s own closed setups (all modules, HTF gate)', () => {
    const rep = st('apa').run(bars, 'X', 'V', TF);
    const eng = engineTrades(bars, false, resampled);
    expect(eng.length).toBeGreaterThan(5);
    expect(reportKeys(rep)).toEqual(eng);
    // More than one module trades on this series.
    expect(new Set(rep.filter((x) => !x.open).map((x) => x.how.split(' · ')[0])).size).toBeGreaterThan(1);
  });

  it('LE / FMD: only liquidity engineering, matching the "LE / FMD on chart" mode', () => {
    const rep = st('le-fmd').run(bars, 'X', 'V', TF);
    const eng = engineTrades(bars, true, resampled);
    expect(eng.length).toBeGreaterThan(0);
    expect(reportKeys(rep)).toEqual(eng);
    expect(rep.every((x) => x.how.startsWith('LE'))).toBe(true);
  });

  it('uses real higher-timeframe candles from ctx.ext when given (as the window fetches them)', () => {
    const H1 = walk(600, 99, 2000, htfTf, 3, T0 - 200 * htfTf);
    const rep = st('apa').run(bars, 'X', 'V', TF, { ext: { [htfTf]: H1 } });
    expect(reportKeys(rep)).toEqual(engineTrades(bars, false, H1.filter((c) => c.t + htfTf <= end)));
    expect(st('apa').needs?.(TF, 'X')).toEqual({ htf: [{ tf: htfTf, count: 400 }] });
  });

  it('reads the window’s saved settings (module ticks, coordination)', () => {
    mem.set(APA_STORE_KEY, JSON.stringify({ modLe: false, coordination: false }));
    try {
      const rep = st('apa').run(bars, 'X', 'V', TF);
      expect(rep.some((x) => x.how.startsWith('LE'))).toBe(false);
      expect(st('apa').needs?.(TF, 'X')).toEqual({});
      const S = { ...CE_UI_DEFAULTS, modLe: false, coordination: false };
      const res = runApa(bars, ceParamsOf(S), apaParamsOf(S));
      expect(rep.filter((x) => !x.open).map((x) => x.r)).toEqual(res.setups.filter((o) => o.outcome).map((o) => o.outcome!.r));
    } finally {
      mem.delete(APA_STORE_KEY);
    }
  });

  it('inputs edit the APA window’s own store', () => {
    for (const id of ['apa', 'le-fmd']) {
      const inp = inputsOf(id)!;
      expect(inp).toBeDefined();
      for (const g of inp.groups) {
        expect(isSection(g)).toBe(false);
        if (isSection(g)) continue;
        expect(g.key).toBe('trademax.confEntry.v1');
        expect(g.path).toBe('');
        for (const f of g.fields) expect(g.defaults()[f.k], f.k).toBeDefined();
      }
    }
    expect(APA_STORE_KEY).toBe('trademax.confEntry.v1');
  });
});
