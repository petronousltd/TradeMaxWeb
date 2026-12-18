import { describe, expect, it } from 'vitest';
import { runCdx } from '../src/indicators/cdx';
import { msnrOutcome, msnrPlan, msnrDirectionAt, runMsnr, type MsnrBar } from '../src/indicators/msnr';
import { CDX_UI_DEFAULTS, cdxParamsOf, type CdxSettings } from '../src/ui/cdxMount';
import { MSNR_UI_DEFAULTS, msnrParamsOf, msnrSignalPlan, type MsnrSettings } from '../src/ui/msnrMount';
import { cdxTrades, htfCandles, msnrTrades } from '../src/report/strategiesCdxMsnr';
import { REPORT_STRATEGIES } from '../src/report/strategies';
import { inputsOf, isSection, type StoreGroup } from '../src/report/strategyInputs';

const M = 60_000;
const TF = 15 * M;
const T0 = Date.UTC(2026, 6, 1);

function walk(n: number, seed = 7) {
  let a = seed;
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out: Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> = [];
  let p = 100;
  let drift = 0;
  for (let i = 0; i < n; i++) {
    if (i % 150 === 0) drift = (rnd() - 0.5) * 0.08;
    const vol = 0.15 + 0.25 * Math.abs(Math.sin(i / 90));
    const o = p;
    const c = o + drift + (rnd() - 0.5) * vol * 2;
    out.push({ t: T0 + i * TF, o, h: Math.max(o, c) + rnd() * vol, l: Math.min(o, c) - rnd() * vol, c, v: 100 });
    p = c;
  }
  return out;
}

describe('Report: CDX', () => {
  const bars = walk(3000);
  const S: CdxSettings = { ...CDX_UI_DEFAULTS };

  it('is listed and its inputs edit the CDX window’s store', () => {
    const st = REPORT_STRATEGIES.find((s) => s.id === 'cdx')!;
    expect(st.name).toMatch(/^CDX/);
    expect(st.group).toBe('Liquidity & SMC');
    const groups = inputsOf('cdx')!.groups.filter((g): g is StoreGroup => !isSection(g));
    expect(groups.length).toBeGreaterThan(0);
    for (const g of groups) {
      expect(g.key).toBe('trademax.cdx.v2');
      expect(g.path).toBe('');
      for (const f of g.fields) expect(f.k in CDX_UI_DEFAULTS).toBe(true);
    }
  });

  it('closed trades = the engine’s closed trades, scored as the window scores them (win = +Target R)', () => {
    const res = runCdx(bars, cdxParamsOf(S), { tfMs: TF });
    const rep = cdxTrades(bars, 'X', 'V', TF, undefined, S);
    const closed = rep.filter((t) => !t.open);
    const eng = res.trades.filter((t) => t.res !== undefined && t.risk > 0 && (t.entry - t.stop) * t.dir > 0);
    expect(eng.length).toBeGreaterThan(20);
    expect(closed.length).toBe(eng.length);
    let wins = 0;
    let ambiguous = 0;
    for (const t of eng) {
      const x = closed.find((y) => y.tFill === bars[t.i].t && y.entry === t.entry && y.dir === t.dir)!;
      expect(x).toBeDefined();
      if (t.res === 0) {
        expect(x.r).toBe(-1); // void: the window's "-1.00R"
        continue;
      }
      if (x.how.endsWith('target')) {
        // A target exit here is always a win in the window, at exactly Target R (no gaps on these bars' opens).
        expect(t.res).toBe(1);
        expect(x.r).toBeCloseTo(S.targetR, 9);
        wins++;
      } else if (t.res === 1) {
        // A window win that is not a target exit here: only when the stop and Target R were reached in one bar.
        const tgt = t.entry + t.dir * S.targetR * t.risk;
        const k = bars.findIndex((b) => b.t === x.tExit);
        const b = bars[k];
        expect(x.how.endsWith('stop')).toBe(true);
        expect(t.dir === 1 ? b.h >= tgt : b.l <= tgt).toBe(true);
        ambiguous++;
      } else {
        // A window loss: the R at its exit, below Target R.
        expect(x.r).toBeLessThan(S.targetR);
      }
    }
    expect(wins).toBeGreaterThan(0);
    expect(ambiguous).toBeLessThan(eng.length / 4);
  });

  it('structure alignment: the venue’s candles (ctx.ext) and the resampled chart give the same trades when they agree', () => {
    const SA: CdxSettings = { ...S, structAlign: true, structTF: 60 * M };
    const hb = htfCandles(bars, TF, 60 * M);
    const a = cdxTrades(bars, 'X', 'V', TF, undefined, SA);
    const b = cdxTrades(bars, 'X', 'V', TF, { ext: { [60 * M]: hb.map((x) => ({ ...x, v: 0 })) as never } }, SA);
    expect(a.map((x) => `${x.tFill}|${x.r}`)).toEqual(b.map((x) => `${x.tFill}|${x.r}`));
    expect(a.length).not.toBe(cdxTrades(bars, 'X', 'V', TF, undefined, S).length);
  });
});

describe('Report: MSNR', () => {
  const bars = walk(3000, 11);

  it('is listed and its inputs edit the MSNR window’s store', () => {
    const st = REPORT_STRATEGIES.find((s) => s.id === 'msnr')!;
    expect(st.name).toMatch(/^MSNR/);
    expect(st.group).toBe('Liquidity & SMC');
    const groups = inputsOf('msnr')!.groups.filter((g): g is StoreGroup => !isSection(g));
    expect(groups.length).toBeGreaterThan(0);
    for (const g of groups) {
      expect(g.key).toBe('trademax.msnr.v1');
      expect(g.path).toBe('');
      for (const f of g.fields) expect(f.k in MSNR_UI_DEFAULTS).toBe(true);
    }
    expect(st.needs?.(TF, 'X').htf?.map((h) => h.tf)).toEqual([60 * M]); // CE and direction on 1H (the defaults)
  });

  it('R = the window’s own plan (msnrSignalPlan) and outcome (msnrOutcome), setup for setup', () => {
    // Chart-timeframe only (CE and direction from the chart), boxes with the window's precision rule, no score floor.
    const S: MsnrSettings = { ...MSNR_UI_DEFAULTS, ceTf: 0, dirTf: 0, boxMss: false, boxMinScore: 0, lookback: 100_000 };
    const mb: MsnrBar[] = bars.map(({ t, o, h, l, c }) => ({ t, o, h, l, c }));
    const res = runMsnr(mb, msnrParamsOf(S));
    const want: string[] = [];
    for (const L of res.levels) {
      if (!S.boxTypes[L.type] || !S.show[L.type]) continue;
      for (const s of L.signals) {
        if (s.kind === 'break') continue;
        const b = mb[s.i];
        if (S.boxPrecision && (!s.fresh || !(b.h - b.l > 0) || Math.abs(b.c - b.o) < 0.5 * (b.h - b.l))) continue;
        const pl = msnrSignalPlan(res, mb, TF, L, s);
        const o = msnrOutcome(pl, mb, s.i, 20);
        if (o.r !== undefined) want.push(`${mb[s.i].t}|${pl.entry}|${o.r.toFixed(10)}`);
      }
    }
    const got = msnrTrades(bars, 'X', 'V', TF, undefined, S).filter((t) => !t.open).map((t) => `${t.tFill}|${t.entry}|${t.r.toFixed(10)}`);
    expect(want.length).toBeGreaterThan(10);
    expect(got.sort()).toEqual(want.sort());
  });

  it('the QML MSS entry has its stop beyond the head; the 1H direction reads only closed 1H candles', () => {
    const S: MsnrSettings = { ...MSNR_UI_DEFAULTS, ceTf: 0, dirTf: 60 * M, boxMss: true, boxMinScore: 0, lookback: 100_000 };
    const mb: MsnrBar[] = bars.map(({ t, o, h, l, c }) => ({ t, o, h, l, c }));
    const res = runMsnr(mb, msnrParamsOf(S));
    const db = htfCandles(mb, TF, 60 * M);
    const dres = runMsnr(db, { ...msnrParamsOf(S), types: { A: false, V: false, QML: true, RBS: true, SBR: true, OCL: false, TL: false, CE: false }, lookback: db.length });
    const rep = msnrTrades(bars, 'X', 'V', TF, undefined, S).filter((t) => !t.open && t.how.startsWith('QML MSS'));
    expect(rep.length).toBeGreaterThan(0);
    for (const t of rep) {
      // The QML level(s) whose MSS candle is this entry: one of them gives exactly this plan and outcome.
      const ok = res.levels
        .filter((x) => x.type === 'QML' && mb[x.iAct].t === t.tFill && x.side === t.dir)
        .some((L) => {
          const s = { i: L.iAct, dir: L.side, kind: 'reject' as const, price: mb[L.iAct].c, fresh: true };
          const pl = msnrPlan(res, mb, L, s, msnrDirectionAt(dres, db, 60 * M, mb[s.i].t + TF), 0.15, L.qm!.head);
          return Math.abs(t.sl - pl.stop) < 1e-9 && Math.abs(t.r - msnrOutcome(pl, mb, s.i, 20).r!) < 1e-9 && (L.qm!.head - t.sl) * t.dir > 0;
        });
      expect(ok).toBe(true);
    }
  });
});
