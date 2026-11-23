/**
 * ERL/IRL version of MSNR: the setups MSNR draws trade boxes for / replays in its performance panel (runMsnr + the
 * A+ plan msnrSignalPlan, unchanged, with the saved MSNR settings): every non-break signal on a box type (precision:
 * fresh first touch with a body ≥ 50 % of the range), the minimum A+ score, and the QML's MSS-candle entry.
 * Entry at the signal candle's close, the plan's stop, TP2. CE W 50 % on 1H / 4H and the A+ direction timeframe use
 * candles resampled from the chart (the mount fetches them; the adapter never fetches).
 */
import { tfBucketStart, tfDivides } from '../../../core/timeframes';
import type { EiBar, EiSignal } from '../../../indicators/erlIrl';
import { MsnrBar, msnrDirectionAt, MsnrLevel, msnrMssSignal, msnrOutcome, msnrPlan, MsnrResult, MsnrSignal, runMsnr } from '../../../indicators/msnr';
import { loadMsnrSettings, MsnrDirSrc, msnrOnly, msnrParamsOf } from '../../msnrMount';
import { EiAdapter, idxBefore } from '../types';

/** Closed candles of tf resampled from the chart bars (the newest, still forming one dropped), as the mount's fallback. */
function resample(bars: readonly EiBar[], barMs: number, tf: number): MsnrBar[] | undefined {
  if (!(tf > barMs && tfDivides(barMs, tf)) || !bars.length) return undefined;
  const out: MsnrBar[] = [];
  for (const b of bars) {
    const t = tfBucketStart(b.t, tf);
    const last = out[out.length - 1];
    if (last && last.t === t) {
      last.h = Math.max(last.h, b.h);
      last.l = Math.min(last.l, b.l);
      last.c = b.c;
    } else out.push({ t, o: b.o, h: b.h, l: b.l, c: b.c });
  }
  return out.slice(0, -1);
}

export const msnrAdapter: EiAdapter = {
  id: 'msnr',
  name: 'MSNR',
  group: 'Structure & SMC',
  note: 'Each MSNR trade-box setup (your box types, precision rule, minimum A+ score, QML MSS entry): entry at the signal candle close, the A+ plan stop, TP2.',
  minBars: 30,
  signals: ({ bars, barMs }) => {
    if (bars.length < 30) return [];
    const S = loadMsnrSettings();
    const mb: MsnrBar[] = bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));
    const ceTf = S.ceTf > barMs ? S.ceTf : 0;
    const hb = ceTf && S.show.CE ? resample(bars, barMs, ceTf) : undefined;
    const dirTf = S.dirTf > barMs ? S.dirTf : 0;
    const db = dirTf ? resample(bars, barMs, dirTf) : undefined;
    // The whole loaded history (MSNR's own lookback counts back from the newest bar, so a shorter history would keep
    // setups that a longer one drops: the comparison would depend on how many bars are loaded).
    const res = runMsnr(mb, { ...msnrParamsOf(S, ceTf ? { CE: false } : {}), lookback: mb.length });
    type DL = { L: MsnrLevel; bars: readonly MsnrBar[]; tf: number; res: MsnrResult };
    const all: DL[] = res.levels.map((L) => ({ L, bars: mb, tf: barMs, res }));
    if (ceTf && hb?.length) {
      const r = runMsnr(hb, { ...msnrParamsOf(S), types: msnrOnly(['CE']), lookback: hb.length });
      for (const L of r.levels) all.push({ L, bars: hb, tf: ceTf, res: r });
    }
    let dir: MsnrDirSrc = { res, bars: mb, tf: barMs };
    if (dirTf && db?.length) dir = { res: runMsnr(db, { ...msnrParamsOf(S), types: msnrOnly(['QML', 'RBS', 'SBR']), lookback: db.length }), bars: db, tf: dirTf };
    const shown = all.filter((d) => S.show[d.L.type]);
    // Trendlines: only lines that earned a 3rd touch, or the newest line each side (as the mount shows them).
    const tls = shown.filter((d) => d.L.type === 'TL');
    const newestTl = new Set([-1, 1].map((side) => tls.filter((d) => d.L.side === side).pop()?.L));
    const showSigs = (L: MsnrLevel) => L.type !== 'TL' || newestTl.has(L) || L.signals.some((s) => s.kind === 'touch3');

    const out: EiSignal[] = [];
    const take = (d: DL, s: MsnrSignal, mss: boolean) => {
      // msnrSignalPlan of the mount: direction read at the candle's close; an MSS entry's stop beyond the QM head.
      const pl = msnrPlan(d.res, d.bars, d.L, s, msnrDirectionAt(dir.res, dir.bars, dir.tf, d.bars[s.i].t + d.tf), 0.15, mss ? d.L.qm?.head : undefined);
      if (S.boxMinScore > 0 && pl.score < S.boxMinScore) return;
      const src = d.bars[s.i];
      if (!src) return;
      // Known when that candle closes (a CE level on 1H / 4H: the chart bar that closes the HTF candle).
      const i = d.tf === barMs ? s.i : idxBefore(bars, src.t + d.tf);
      if (i < 0 || !bars[i]) return;
      const entry = bars[i].c;
      if (!((entry - pl.stop) * s.dir > 0) || !((pl.tp2 - entry) * s.dir > 0)) return;
      const o = msnrOutcome(pl, d.bars, s.i, 20);
      out.push({
        key: `msnr|${s.dir}|${bars[i].t}|${d.L.type}${mss ? '-mss' : `-${s.kind}`}|${d.L.price}`,
        dir: s.dir,
        i,
        entry,
        stop: pl.stop,
        target: pl.tp2,
        limit: false,
        label: `${d.L.type}${mss ? ' MSS' : ''} ${pl.score}/6`,
        ...(o.r !== undefined ? { engineR: o.r } : {}),
      });
    };
    for (const d of shown) {
      if (!S.boxTypes[d.L.type] || !showSigs(d.L)) continue;
      for (const s of d.L.signals) {
        if (s.kind === 'break') continue;
        if (S.boxPrecision) {
          const b = d.bars[s.i];
          const range = b.h - b.l;
          if (!s.fresh || !(range > 0) || Math.abs(b.c - b.o) < 0.5 * range) continue;
        }
        take(d, s, false);
      }
      if (S.boxMss && d.L.type === 'QML') {
        const s = msnrMssSignal(d.L, d.bars);
        if (s) take(d, s, true);
      }
    }
    return out.sort((a, b) => a.i - b.i);
  },
};
