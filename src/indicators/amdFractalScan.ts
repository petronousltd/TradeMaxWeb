/**
 * AMD Fractal scan glue (pure): runs ./amdFractal.ts on one asset's closed bars and reduces it to the one row the
 * scanner lists — the most actionable state of the current higher-timeframe candle: in trade → limit at the open
 * waiting → manipulation waiting for the close back through the open → distribution / accumulation → the last
 * finished trade. Used by src/ui/indicatorScanMount.ts.
 */
import { AF_PHASE_NAMES, AfCandle, AfParams, AMD_FRACTAL_DEFAULTS, runAmdFractal } from './amdFractal';
import type { AfBar } from './amdFractal';
import { fmtFor, ScanHit } from './crtIrlScan';

const fR = (r: number | undefined) => (r === undefined ? '' : `${r >= 0 ? '+' : ''}${r.toFixed(2)}R`);

export function amdFractalScanBars(bars: readonly AfBar[], ltf: number, htf: number, params: Partial<AfParams> = {}): ScanHit {
  const price = bars[bars.length - 1]?.c ?? NaN;
  const f = fmtFor(bars);
  const r = runAmdFractal(bars, ltf, htf, params);
  const st = r.stats;
  const base = {
    price,
    record: `${st.candles} candles · ${st.bullPct.toFixed(0)} % bull / ${st.bearPct.toFixed(0)} % bear PO3`,
    recordSub: st.trades ? `${st.trades} trades · ${st.winRate.toFixed(0)} % win · ${fR(st.totalR)}` : 'no trades',
  };
  const t = (i: number | undefined) => (i !== undefined ? bars[Math.min(i, bars.length - 1)]?.t : undefined);
  const lv = (c: AfCandle) => {
    const T = c.trade!;
    return [`Entry ${f(T.entry)} · SL ${f(T.sl)}${T.tp !== undefined ? ` · TP ${f(T.tp)}` : ' · exit at close'}`, `${T.rr !== undefined ? `${T.rr.toFixed(1)}R · ` : ''}open ${f(c.o)} · sweep ${f(T.sweep)}`];
  };
  const cur = r.candles.at(-1);
  const curOpen = cur && !cur.complete ? cur : undefined;
  const openT = r.candles.filter((c) => c.trade?.status === 'open').pop();
  if (openT) return { ...base, stage: `PO3 ${openT.trade!.dir === 1 ? 'long' : 'short'} · in trade`, rank: 7, dir: openT.trade!.dir, at: t(openT.trade!.iFill), lines: lv(openT), key: `open|${openT.t}` };
  const pend = r.candles.filter((c) => c.trade?.status === 'pending').pop();
  if (pend)
    return {
      ...base,
      stage: 'PO3 · limit at the open waiting',
      rank: 6,
      dir: pend.trade!.dir,
      at: t(pend.trade!.iSig),
      lines: lv(pend),
      key: `pend|${pend.t}`,
      distPct: Number.isFinite(price) ? (Math.abs(price - pend.trade!.entry) / price) * 100 : undefined,
    };
  if (curOpen && Number.isFinite(curOpen.atr)) {
    const seg = curOpen.segs.length;
    const head = `open ${f(curOpen.o)} · H ${f(curOpen.h)} · L ${f(curOpen.l)}`;
    const p = { ...AMD_FRACTAL_DEFAULTS, ...params };
    const side: 1 | -1 = (curOpen.phase === 'MD' ? 1 : -1) * (p.reverse ? -1 : 1) as 1 | -1;
    const sideOn = p.entries && (side === 1 ? p.longs : p.shorts);
    if ((curOpen.phase === 'MD' || curOpen.phase === 'MU') && !curOpen.skip && !curOpen.trade && sideOn)
      return {
        ...base,
        stage: `${AF_PHASE_NAMES[curOpen.phase]} · segment #${seg} · waiting for a close back ${curOpen.phase === 'MD' ? 'above' : 'below'} the open${p.reverse ? ' (reversed)' : ''}`,
        rank: 5,
        dir: side,
        at: t(curOpen.iMan),
        lines: [head, `sweep ${f(curOpen.phase === 'MD' ? curOpen.l : curOpen.h)}`],
        key: `man|${curOpen.t}|${curOpen.phase}`,
        distPct: Number.isFinite(price) ? (Math.abs(price - curOpen.o) / price) * 100 : undefined,
      };
    return {
      ...base,
      stage: `${AF_PHASE_NAMES[curOpen.phase]} · segment #${seg}${curOpen.skip ? ` · no trade: ${curOpen.skip}` : ''}`,
      rank: curOpen.phase === 'A' ? 2 : 3,
      dir: curOpen.phase === 'DU' ? 1 : curOpen.phase === 'DD' ? -1 : undefined,
      at: curOpen.t,
      lines: [head],
      key: `ph|${curOpen.t}|${curOpen.phase}`,
    };
  }
  const done = r.candles.filter((c) => c.trade?.status === 'closed').pop();
  if (done) {
    const T = done.trade!;
    return { ...base, stage: `Last: PO3 ${T.dir === 1 ? 'long' : 'short'} ${(T.how ?? '').toUpperCase()} ${fR(T.r)}`, rank: 1, dir: T.dir, at: t(T.iExit), lines: lv(done), key: `done|${done.t}` };
  }
  return { ...base, stage: 'No PO3 trade yet', rank: 0, lines: [], key: 'none' };
}
