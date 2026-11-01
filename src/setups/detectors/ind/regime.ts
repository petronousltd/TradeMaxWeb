/**
 * LIST B §12 — market-regime flips (ADX / efficiency ratio / choppiness classifier) and confluence scoring
 * (enter when ≥ N independent factors align). The reusable helpers live in ./filters.
 */
import { ema, ichimoku, supertrend } from '../../../indicators/library';
import { Detector, Dir } from '../../types';
import { confluenceScore, Factor, regimeName, regimeSeries } from './filters';
import { isNum, obv } from './math';
import { Series } from './series';
import { Cand, Family, f1, make, mgmt, nParam, num, sg, side, swingStop } from './frame';

const RC: Family = 'Regime & confluence';
const L = (d: Dir) => d === 'long';
const DIRS: Dir[] = ['long', 'short'];

const regimeFlip = make({
  id: 'regime-flip',
  name: 'Market regime flip (trend vs range)',
  family: RC,
  summary: 'Classifies each bar as trend-up / trend-down / range / transition from ADX(14), efficiency ratio(20) and choppiness(14) (2-of-3 votes); reports a flip into a trend once it holds for 2 closed bars. Use it to switch between trend and mean-reversion playbooks.',
  style: ['day', 'swing', 'position'],
  minBars: 60,
  kind: 'trend',
  params: [nParam('confirm', 'Confirmation bars', 2, 1, 10)],
  prep: (s) => regimeSeries(s),
  at: (r, s, i, p) => {
    const k = num(p, 'confirm');
    if (i < k + 1) return null;
    for (const dir of DIRS) {
      const g = sg(dir);
      let held = true;
      for (let j = i - k + 1; j <= i; j++) if (r.code[j] !== g) held = false;
      const before = r.code[i - k];
      const prevName = regimeName(isNum(before) ? before : 2);
      const base = {
        dir,
        stop: swingStop(s, i, dir, 10),
        reasons: [`Regime now ${regimeName(g)} (ADX ${f1(r.adx[i])}, ER ${r.er[i].toFixed(2)}, CHOP ${f1(r.chop[i])})`],
        invalidation: 'Regime drops back to range / transition.',
        management: mgmt(`${L(dir) ? 'under' : 'over'} the 20 EMA`, `Playbook switch: favour ${L(dir) ? 'long' : 'short'} trend setups (pullbacks, breakouts), stop fading moves; stand aside when the regime returns to range.`),
        meta: { regime: regimeName(g), from: prevName, adx: Number(r.adx[i].toFixed(1)), er: Number(r.er[i].toFixed(3)), chop: Number(r.chop[i].toFixed(1)) },
      };
      if (held && before !== g) return { ...base, state: 'triggered', reasons: [...base.reasons, `Flipped from ${prevName}, held ${k} bar(s)`], how: `${side(dir)} at market or switch to ${L(dir) ? 'long' : 'short'}-only trend setups.` } as Cand;
      if (r.code[i] === g && r.code[i - 1] !== g && k > 1) return { ...base, state: 'forming', entryType: 'stop', entry: L(dir) ? s.h[i] : s.l[i], anchor: i, waitingFor: [`Regime to hold ${regimeName(g)} for ${k} closed bars`], how: 'Wait for confirmation before switching playbooks.', expires: k } as Cand;
    }
    return null;
  },
});

/** Confluence factors for dir at bar i (shared by the detector and exported for UIs). */
export function confluenceFactors(s: Series, i: number, dir: Dir): Factor[] {
  const g = sg(dir);
  const e20 = s.ema(20);
  const e50 = s.ema(50);
  const e200 = s.ema(200);
  const r = s.rsi(14);
  const m = s.macd();
  const dm = s.dmi(14);
  const st = s.get('st:3:10', () => supertrend(s.d, 3, 10));
  const ich = s.get('ichi:9:26:52', () => ichimoku(s.d, 9, 26, 52));
  const ob = s.hasVolume ? s.get('obv', () => obv(s.d)) : null;
  const obE = ob ? s.get('obvEma20', () => ema(ob, 20)) : null;
  const off = 25;
  const a = s.atr(14)[i];
  const cloudTop = Math.max(ich.spanA[i - off], ich.spanB[i - off]);
  const cloudBot = Math.min(ich.spanA[i - off], ich.spanB[i - off]);
  const rsiOk = L(dir) ? r[i] >= 50 && r[i] <= 70 : r[i] <= 50 && r[i] >= 30;
  return [
    { label: `EMA20 ${L(dir) ? 'above' : 'below'} EMA50`, ok: g * (e20[i] - e50[i]) >= 0.05 * a },
    { label: `Close ${L(dir) ? 'above' : 'below'} EMA200`, ok: isNum(e200[i]) ? g * (s.c[i] - e200[i]) >= 0.1 * a : null },
    { label: `RSI(14) ${f1(r[i])} in the ${L(dir) ? '50–70' : '30–50'} momentum zone`, ok: rsiOk },
    { label: `MACD histogram ${L(dir) ? 'positive and rising' : 'negative and falling'}`, ok: g * m.hist[i] >= 0.01 * a && g * (m.hist[i] - m.hist[i - 1]) > 0 },
    { label: `ADX ${f1(dm.adx[i])} ≥ 20 with ${L(dir) ? '+DI' : '−DI'} leading`, ok: dm.adx[i] >= 20 && g * (dm.plus[i] - dm.minus[i]) > 0 },
    { label: `OBV ${L(dir) ? 'above' : 'below'} its 20 EMA`, ok: ob && obE ? g * (ob[i] - obE[i]) > 0 : null },
    { label: `Supertrend ${L(dir) ? 'up' : 'down'}`, ok: st.dir[i] === g },
    { label: `Close ${L(dir) ? 'above' : 'below'} the Ichimoku cloud`, ok: isNum(cloudTop) ? (L(dir) ? s.c[i] > cloudTop : s.c[i] < cloudBot) : null },
  ];
}

const confluence = make({
  id: 'confluence-score',
  name: 'Confluence scoring (≥ N factors align)',
  family: RC,
  summary: 'Counts 8 independent factors (EMA20/50, EMA200, RSI zone, MACD histogram, ADX/DI, OBV, Supertrend, Ichimoku cloud); triggers when the aligned count first reaches the threshold (default 6), forming at threshold − 1.',
  style: ['day', 'swing'],
  minBars: 220,
  kind: 'trend',
  params: [nParam('min', 'Factors required', 6, 3, 8)],
  prep: () => null,
  at: (_c, s, i, p) => {
    const need = num(p, 'min');
    for (const dir of DIRS) {
      const now = confluenceScore(confluenceFactors(s, i, dir));
      const prev = confluenceScore(confluenceFactors(s, i - 1, dir));
      const base = {
        dir,
        stop: swingStop(s, i, dir, 10),
        reasons: now.met,
        invalidation: `Aligned factors drop below ${need - 1}.`,
        management: mgmt(`${L(dir) ? 'under' : 'over'} the 20 EMA`, `Exit when fewer than ${need - 2} factors remain aligned.`),
        meta: { aligned: now.aligned, of: now.total },
      };
      if (now.aligned >= need && prev.aligned < need) return { ...base, state: 'triggered', how: `${side(dir)} at market: ${now.aligned}/${now.total} factors aligned.` } as Cand;
      if (now.aligned === need - 1 && now.aligned > prev.aligned - 1) return { ...base, state: 'forming', entryType: 'stop', entry: L(dir) ? s.h[i] : s.l[i], waitingFor: now.missing, how: `One more factor needed (${now.aligned}/${now.total}).` } as Cand;
    }
    return null;
  },
});

export const REGIME_DETECTORS: Detector[] = [regimeFlip, confluence];
