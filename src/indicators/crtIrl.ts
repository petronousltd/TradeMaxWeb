/**
 * CRT + IRL / ERL: Candle Range Theory taken only with liquidity context (internal range liquidity = higher-timeframe
 * fair value gaps, external range liquidity = higher-timeframe swing highs / lows). Pure and DOM-free; drawn by
 * src/ui/crtIrlMount.ts. Reuses CRT Pro's CRT detection (./crt.ts `crtOf`, closed HTF candles only).
 *
 * Higher timeframe (HTF, e.g. 4H), every rule decided on HTF candle closes:
 *  - ERL: fractal swings (htfPivot candles each side, used htfPivot candles late). A swing is "taken" by the first
 *    later candle trading beyond it.
 *  - IRL: fair value gaps ≥ fvgMinAtr × ATR (bull: low[j] > high[j−2]). "Tapped" by the first later candle trading
 *    into it, "filled" (mitigated) when a candle trades through its far side, "invalid" on a close through it.
 *    Fresh = not tapped; unmitigated = not filled.
 *  - Bias: +1 after a close above the last confirmed swing high, −1 after a close below the last swing low.
 *  - CRT: C1 = the previous candle, C2 sweeps one side of it and closes back inside (CRT Pro rules).
 * Context (a bullish CRT; bearish mirrored):
 *  - Model 1 "CRT at IRL": a bullish FVG formed before C1, not closed through, that C1 or C2 traded into, with C2
 *    closing above its bottom; and (requireBias) the bias was bullish at C1's close.
 *    Targets: TP1 = the CRT high, TP2 = the nearest untaken swing high beyond it (ERL).
 *  - Model 2 "CRT after an ERL sweep": C2's sweep also took an untaken confirmed swing low (ERL). Rejection = C2 closed
 *    in its upper half. Draw = the nearest unmitigated bearish FVG above C2's close (IRL):
 *      FVG bottom ≥ CRT high → TP1 = CRT high, TP2 = the FVG bottom;
 *      FVG bottom < CRT high (the IRL sits inside the CRT) → conflict: one conservative target, the first of C2's high
 *        and the FVG bottom that price reaches;
 *      no FVG → TP1 = CRT high, TP2 = the next untaken swing high.
 *    (The draw is the nearest unmitigated opposing FVG formed before C2 that C2 did not fill.)
 *  - Grade A+: Model 2 with rejection and no conflict, or Model 1 with the bias aligned; A: other context; "—": none
 *    (a CRT with no context; not traded).
 * Entry on the chart's candles (LTF) after C2's close, within mssBars: a market-structure shift (a close beyond the last
 * LTF swing formed since C2 opened, ltfPivot each side) and an LTF FVG in the trade direction formed from 5 bars before
 * the shift to 3 bars after → limit at its near edge. Stop: beyond the HTF sweep (± slBufAtr × HTF ATR), or "tight"
 * beyond the LTF FVG's first candle (± 0.1 × LTF ATR); stopMode 'auto' uses the sweep stop when it gives ≥ minRR to the
 * final target, else the tight stop when that does, else skips. The limit is cancelled if TP1 trades first or after
 * entryBars. Management: `partial` off at TP1 with the stop to break-even, the rest at TP2 (all at TP1 without a TP2).
 * A bar touching the stop and a target counts the stop; targets count from the bar after the fill.
 * Non-repainting: every event uses only candles closed at its time.
 */
import { tfNextStart } from '../core/timeframes';
import { CRT_DEFAULTS, crtOf, CrtBar, resampleCrt } from './crt';

export interface CrtIrlParams {
  /** HTF swing length (candles each side). */
  htfPivot: number;
  /** Minimum HTF FVG, × HTF ATR 14. */
  fvgMinAtr: number;
  /** Model 1 needs the HTF structure bias in the trade direction. */
  requireBias: boolean;
  /** LTF swing length for the market-structure shift. */
  ltfPivot: number;
  /** LTF bars after C2's close to find the shift and FVG. */
  mssBars: number;
  /** LTF bars the limit stays live. */
  entryBars: number;
  stopMode: 'sweep' | 'tight' | 'auto';
  slBufAtr: number;
  minRR: number;
  /** Share closed at TP1 (stop to break-even). */
  partial: number;
  /** LTF bars a filled trade may stay open. */
  maxHold: number;
}

export const CRT_IRL_DEFAULTS: CrtIrlParams = {
  htfPivot: 2,
  fvgMinAtr: 0.2,
  requireBias: true,
  ltfPivot: 2,
  mssBars: 96,
  entryBars: 48,
  stopMode: 'auto',
  slBufAtr: 0.05,
  minRR: 2,
  partial: 0.5,
  maxHold: 500,
};

export interface CiSwing {
  j: number;
  t: number;
  price: number;
  kind: 'high' | 'low';
  /** Confirmation candle (j + htfPivot). */
  jConf: number;
  jTaken?: number;
}

export interface CiFvg {
  /** Forming candle (the third). */
  j: number;
  /** Time of the first candle (drawn from here). */
  t: number;
  dir: 1 | -1;
  top: number;
  bot: number;
  jTapped?: number;
  /** First later candle trading through its far side (fully mitigated). */
  jFilled?: number;
  jInvalid?: number;
}

export type CiModel = 'irl' | 'erl' | 'none';
export type CiGrade = 'A+' | 'A' | '—';

export type CiTradeStatus = 'pending' | 'open' | 'closed' | 'expired' | 'missed' | 'skipped';
export interface CiTrade {
  status: CiTradeStatus;
  skip?: string;
  /** LTF indices. */
  iMss?: number;
  mssLevel?: number;
  iArm?: number;
  fvgTop?: number;
  fvgBot?: number;
  entry?: number;
  sl?: number;
  stopKind?: 'sweep' | 'tight';
  rr?: number;
  iFill?: number;
  iExit?: number;
  how?: 'tp2' | 'tp1' | 'be' | 'sl' | 'timeout';
  r?: number;
}

export interface CiSetup {
  model: CiModel;
  dir: 1 | -1;
  /** C1 / C2 open times, C2 close time. */
  t1: number;
  t2: number;
  tConf: number;
  j2: number;
  crh: number;
  crl: number;
  c2h: number;
  c2l: number;
  sweep: number;
  /** Stop beyond the sweep. */
  sl: number;
  atIrl?: CiFvg;
  tookErl?: CiSwing;
  /** Model 2's draw (the opposing IRL). */
  drawIrl?: CiFvg;
  biasAligned: boolean;
  rejection: boolean;
  conflict: boolean;
  grade: CiGrade;
  tp1: number;
  tp2?: number;
  why: string[];
  trade?: CiTrade;
}

export interface CrtIrlResult {
  tf: number;
  htf: CrtBar[];
  /** Close time of each HTF candle. */
  htfClose: number[];
  swings: CiSwing[];
  fvgs: CiFvg[];
  /** Bias after the last closed HTF candle. */
  bias: 0 | 1 | -1;
  setups: CiSetup[];
  stats: {
    crts: number;
    context: number;
    aPlus: number;
    trades: number;
    wins: number;
    losses: number;
    winRate: number;
    totalR: number;
    avgR: number;
  };
}

/** Price for the explanations (no float noise). */
const fx = (x: number) => +x.toPrecision(8);

function atrOf(b: readonly CrtBar[], n = 14): number[] {
  const out: number[] = [];
  let a = 0;
  for (let i = 0; i < b.length; i++) {
    const tr = i ? Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c)) : b[i].h - b[i].l;
    a = i < n ? (a * i + tr) / (i + 1) : (a * (n - 1) + tr) / n;
    out.push(a);
  }
  return out;
}

const pivHi = (b: readonly CrtBar[], i: number, k: number) => {
  if (i - k < 0 || i + k >= b.length) return false;
  for (let j = i - k; j <= i + k; j++) if (j !== i && (j < i ? b[j].h >= b[i].h : b[j].h > b[i].h)) return false;
  return true;
};
const pivLo = (b: readonly CrtBar[], i: number, k: number) => {
  if (i - k < 0 || i + k >= b.length) return false;
  for (let j = i - k; j <= i + k; j++) if (j !== i && (j < i ? b[j].l <= b[i].l : b[j].l < b[i].l)) return false;
  return true;
};

/** HTF candles of the chart bars, without the one still forming. */
export function closedHtf(bars: readonly CrtBar[], tf: number): { htf: CrtBar[]; closeT: number[] } {
  const htf = resampleCrt(bars, tf);
  if (bars.length > 1 && htf.length) {
    // Median positive gap of the last 200 bars: a gap before the last bar must not make the forming candle look closed.
    const g: number[] = [];
    for (let i = Math.max(1, bars.length - 200); i < bars.length; i++) if (bars[i].t > bars[i - 1].t) g.push(bars[i].t - bars[i - 1].t);
    g.sort((x, y) => x - y);
    const barMs = g.length ? g[g.length >> 1] : 0;
    const last = htf[htf.length - 1];
    if (tfNextStart(last.t, tf) > bars[bars.length - 1].t + barMs) htf.pop();
  }
  return { htf, closeT: htf.map((c) => tfNextStart(c.t, tf)) };
}

export function runCrtIrl(bars: readonly CrtBar[], tf: number, params: Partial<CrtIrlParams> = {}): CrtIrlResult {
  const p: CrtIrlParams = { ...CRT_IRL_DEFAULTS, ...params };
  const { htf: H, closeT } = closedHtf(bars, tf);
  const N = H.length;
  const AH = atrOf(H);
  const swings: CiSwing[] = [];
  const fvgs: CiFvg[] = [];
  const setups: CiSetup[] = [];
  const k = Math.max(1, Math.floor(p.htfPivot));
  let bias: 0 | 1 | -1 = 0;
  const lastSwing = (kind: 'high' | 'low', before: number) => {
    for (let x = swings.length - 1; x >= 0; x--) if (swings[x].kind === kind && swings[x].jConf <= before) return swings[x];
    return undefined;
  };

  for (let j = 0; j < N; j++) {
    const c = H[j];
    const a = AH[j] > 0 ? AH[j] : c.h - c.l;

    // 1. CRT at C2 = j, with the context as of before j.
    if (j >= 1) {
      const c1 = H[j - 1];
      const crt = crtOf(c1, c, tf, AH[j - 1], { ...CRT_DEFAULTS, quality: false, slBufAtr: p.slBufAtr });
      if (crt) {
        const d = crt.dir;
        const why: string[] = [];
        // Model 2: C2's sweep took an untaken confirmed swing on the swept side (the deepest one).
        let tookErl: CiSwing | undefined;
        for (const s of swings) {
          if (s.jConf > j - 1 || s.jTaken !== undefined) continue;
          if (d === -1 && s.kind === 'high' && c.h > s.price && (!tookErl || s.price > tookErl.price)) tookErl = s;
          if (d === 1 && s.kind === 'low' && c.l < s.price && (!tookErl || s.price < tookErl.price)) tookErl = s;
        }
        // Model 1: C1 / C2 traded into a same-direction FVG formed before C1, not closed through, C2 closing above it.
        let atIrl: CiFvg | undefined;
        for (let x = fvgs.length - 1; x >= 0; x--) {
          const f = fvgs[x];
          if (f.dir !== d || f.j > j - 2 || (f.jInvalid !== undefined && f.jInvalid < j)) continue;
          const into = d === 1 ? Math.min(c1.l, c.l) <= f.top : Math.max(c1.h, c.h) >= f.bot;
          const holds = d === 1 ? c.c > f.bot : c.c < f.top;
          if (into && holds) {
            atIrl = f;
            break;
          }
        }
        const biasAligned = bias === d;
        const rejection = d === 1 ? c.c >= (c.h + c.l) / 2 : c.c <= (c.h + c.l) / 2;
        const far = d === 1 ? c1.h : c1.l; // the other end of the CRT
        const nextErl = (beyond: number) => {
          let best: CiSwing | undefined;
          for (const s of swings) {
            if (s.jConf > j || s.jTaken !== undefined || s.kind !== (d === 1 ? 'high' : 'low')) continue;
            if ((s.price - beyond) * d <= 0) continue;
            if (!best || (s.price - best.price) * d < 0) best = s;
          }
          return best;
        };
        let model: CiModel = 'none';
        let tp1 = far;
        let tp2: number | undefined;
        let conflict = false;
        let drawIrl: CiFvg | undefined;
        if (tookErl) {
          model = 'erl';
          why.push(`C2 swept the ${d === 1 ? 'swing low' : 'swing high'} (ERL) ${fx(tookErl.price)} and closed back ${d === 1 ? 'above' : 'below'} the previous candle's ${d === 1 ? 'low' : 'high'}`);
          if (rejection) why.push(`Rejection: C2 closed in its ${d === 1 ? 'upper' : 'lower'} half`);
          // Draw: the nearest unmitigated (not filled through) opposing FVG beyond C2's close.
          for (const f of fvgs) {
            if (f.dir !== -d || f.jFilled !== undefined || f.jInvalid !== undefined || f.j > j - 1) continue;
            const edge = d === 1 ? f.bot : f.top;
            if ((edge - c.c) * d <= 0) continue;
            if (d === 1 ? c.h >= f.top : c.l <= f.bot) continue; // C2 filled it
            if (!drawIrl || ((d === 1 ? f.bot : f.top) - (d === 1 ? drawIrl.bot : drawIrl.top)) * d < 0) drawIrl = f;
          }
          if (drawIrl) {
            const edge = d === 1 ? drawIrl.bot : drawIrl.top;
            if ((edge - far) * d >= 0) {
              tp1 = far;
              tp2 = edge;
              why.push(
                (edge - far) * d > 0
                  ? `Unmitigated ${d === 1 ? 'bearish' : 'bullish'} IRL ${fx(drawIrl.bot)}–${fx(drawIrl.top)} beyond the CRT ${d === 1 ? 'high' : 'low'}: TP1 CRT ${d === 1 ? 'high' : 'low'}, TP2 the IRL`
                  : `Unmitigated ${d === 1 ? 'bearish' : 'bullish'} IRL ${fx(drawIrl.bot)}–${fx(drawIrl.top)} starts at the CRT ${d === 1 ? 'high' : 'low'}: one target there`,
              );
            } else {
              conflict = true;
              const c2Far = d === 1 ? c.h : c.l;
              tp1 = d === 1 ? Math.min(c2Far, edge) : Math.max(c2Far, edge);
              if ((tp1 - c.c) * d <= 0) tp1 = edge;
              why.push(`Conflict: the IRL ${fx(drawIrl.bot)}–${fx(drawIrl.top)} sits inside the CRT, so price may turn there before the CRT ${d === 1 ? 'high' : 'low'}: one conservative target`);
            }
          } else {
            const e = nextErl(far);
            if (e) tp2 = e.price;
            why.push('No unmitigated opposing IRL: TP1 the CRT end' + (e ? ', TP2 the next ERL' : ''));
          }
        } else if (atIrl) {
          model = 'irl';
          why.push(`Price retraced into the ${d === 1 ? 'bullish' : 'bearish'} IRL ${fx(atIrl.bot)}–${fx(atIrl.top)} and the CRT formed there`);
          if (biasAligned) why.push(`Structure ${d === 1 ? 'bullish' : 'bearish'} (last break ${d === 1 ? 'up' : 'down'})`);
          const e = nextErl(far);
          if (e) tp2 = e.price;
          why.push(`TP1 the CRT ${d === 1 ? 'high' : 'low'}${e ? `, TP2 the ERL ${fx(e.price)}` : ''}`);
        }
        if (model === 'irl' && p.requireBias && !biasAligned) {
          why.push('Against the structure bias: no context');
          model = 'none';
        }
        if (model === 'none' && !why.length) why.push('CRT with no liquidity context (not at IRL, no ERL sweep)');
        const grade: CiGrade = model === 'erl' ? (rejection && !conflict ? 'A+' : 'A') : model === 'irl' ? (biasAligned ? 'A+' : 'A') : '—';
        setups.push({
          model,
          dir: d,
          t1: c1.t,
          t2: c.t,
          tConf: closeT[j],
          j2: j,
          crh: c1.h,
          crl: c1.l,
          c2h: c.h,
          c2l: c.l,
          sweep: crt.sweep,
          sl: crt.sweep - d * p.slBufAtr * a,
          ...(atIrl ? { atIrl } : {}),
          ...(tookErl ? { tookErl } : {}),
          ...(drawIrl ? { drawIrl } : {}),
          biasAligned,
          rejection,
          conflict,
          grade,
          tp1,
          ...(tp2 !== undefined && (tp2 - tp1) * d > 0 ? { tp2 } : {}),
          why,
        });
      }
    }

    // 2. Liquidity taken / FVGs tapped or invalidated by candle j.
    for (const s of swings) {
      if (s.jTaken !== undefined || s.jConf > j - 1) continue;
      if (s.kind === 'high' ? c.h > s.price : c.l < s.price) s.jTaken = j;
    }
    for (const f of fvgs) {
      if (f.j >= j) continue;
      if (f.jTapped === undefined && (f.dir === 1 ? c.l <= f.top : c.h >= f.bot)) f.jTapped = j;
      if (f.jFilled === undefined && (f.dir === 1 ? c.l <= f.bot : c.h >= f.top)) f.jFilled = j;
      if (f.jInvalid === undefined && (f.dir === 1 ? c.c < f.bot : c.c > f.top)) f.jInvalid = j;
    }
    // 3. Structure bias.
    const sh = lastSwing('high', j - 1);
    const sl = lastSwing('low', j - 1);
    if (sh && c.c > sh.price) bias = 1;
    if (sl && c.c < sl.price) bias = -1;
    // 4. New swing confirmed at j, new FVG formed at j.
    if (j - k >= 0) {
      if (pivHi(H, j - k, k)) swings.push({ j: j - k, t: H[j - k].t, price: H[j - k].h, kind: 'high', jConf: j });
      if (pivLo(H, j - k, k)) swings.push({ j: j - k, t: H[j - k].t, price: H[j - k].l, kind: 'low', jConf: j });
    }
    if (j >= 2) {
      const g = p.fvgMinAtr * a;
      if (c.l - H[j - 2].h > 0 && c.l - H[j - 2].h >= g) fvgs.push({ j, t: H[j - 2].t, dir: 1, top: c.l, bot: H[j - 2].h });
      if (H[j - 2].l - c.h > 0 && H[j - 2].l - c.h >= g) fvgs.push({ j, t: H[j - 2].t, dir: -1, top: H[j - 2].l, bot: c.h });
    }
  }

  // LTF entries.
  for (const s of setups) if (s.grade !== '—') s.trade = ltfTrade(bars, s, p);

  const closed = setups.filter((s) => s.trade?.status === 'closed' && s.trade.r !== undefined);
  const wins = closed.filter((s) => (s.trade!.r ?? 0) > 0).length;
  const losses = closed.filter((s) => (s.trade!.r ?? 0) < 0).length;
  const totalR = closed.reduce((x, s) => x + (s.trade!.r ?? 0), 0);
  return {
    tf,
    htf: H,
    htfClose: closeT,
    swings,
    fvgs,
    bias,
    setups,
    stats: {
      crts: setups.length,
      context: setups.filter((s) => s.grade !== '—').length,
      aPlus: setups.filter((s) => s.grade === 'A+').length,
      trades: closed.length,
      wins,
      losses,
      winRate: wins + losses ? (wins / (wins + losses)) * 100 : 0,
      totalR,
      avgR: closed.length ? totalR / closed.length : 0,
    },
  };
}

/** The LTF market-structure-shift + FVG entry for a setup, and its outcome. */
export function ltfTrade(bars: readonly CrtBar[], s: CiSetup, p: CrtIrlParams): CiTrade {
  const n = bars.length;
  const d = s.dir;
  let i0 = 0;
  while (i0 < n && bars[i0].t < s.tConf) i0++;
  if (i0 >= n) return { status: 'pending' };
  let iC2 = 0;
  while (iC2 < n && bars[iC2].t < s.t2) iC2++;
  const k = Math.max(1, Math.floor(p.ltfPivot));
  const A = atrOf(bars.slice(Math.max(0, iC2 - 30)));
  const atrAt = (i: number) => {
    const x = A[i - Math.max(0, iC2 - 30)];
    return x > 0 ? x : bars[i].h - bars[i].l;
  };
  const target = s.tp2 ?? s.tp1;
  // 1. Market-structure shift: a close beyond the last LTF swing (against the trade) formed since C2 opened.
  let iMss = -1;
  let mssLevel = NaN;
  for (let i = i0; i < n && i < i0 + p.mssBars; i++) {
    const b = bars[i];
    if ((d === 1 ? b.c < s.sl : b.c > s.sl)) return { status: 'skipped', skip: 'stop level broken before a shift' };
    if ((d === 1 ? b.h >= s.tp1 : b.l <= s.tp1)) return { status: 'skipped', skip: 'ran to TP1 without an entry' };
    let lvl = NaN;
    for (let q = i - 1 - k; q >= iC2; q--) {
      if (d === 1 ? pivHi(bars, q, k) : pivLo(bars, q, k)) {
        lvl = d === 1 ? bars[q].h : bars[q].l;
        break;
      }
    }
    if (Number.isFinite(lvl) && (b.c - lvl) * d > 0) {
      iMss = i;
      mssLevel = lvl;
      break;
    }
  }
  if (iMss < 0) return { status: i0 + p.mssBars <= n ? 'skipped' : 'pending', skip: 'no market-structure shift' };
  // 2. An LTF FVG in the trade direction, formed from 5 bars before the shift to 3 after (armed when it exists).
  let iArm = -1;
  let fTop = NaN;
  let fBot = NaN;
  let fOrigin = -1;
  for (let i = iMss; i < n && i <= iMss + 3 && iArm < 0; i++) {
    for (let q = i; q >= Math.max(iMss - 5, 2); q--) {
      const bull = bars[q].l > bars[q - 2].h;
      const bear = bars[q].h < bars[q - 2].l;
      if (d === 1 && bull) {
        fTop = bars[q].l;
        fBot = bars[q - 2].h;
        fOrigin = q - 2;
      } else if (d === -1 && bear) {
        fTop = bars[q - 2].l;
        fBot = bars[q].h;
        fOrigin = q - 2;
      } else continue;
      iArm = i;
      break;
    }
  }
  if (iArm < 0) return { status: iMss + 3 < n ? 'skipped' : 'pending', skip: 'no LTF fair value gap at the shift', iMss, mssLevel };
  const entry = d === 1 ? fTop : fBot;
  const rrOf = (stop: number) => ((target - entry) * d) / ((entry - stop) * d);
  const sweepStop = s.sl;
  const tightStop = (d === 1 ? bars[fOrigin].l : bars[fOrigin].h) - d * 0.1 * atrAt(fOrigin);
  let sl: number | undefined;
  let stopKind: 'sweep' | 'tight' = 'sweep';
  const ok = (stop: number) => (entry - stop) * d > 0 && rrOf(stop) >= p.minRR;
  if (p.stopMode === 'sweep') sl = ok(sweepStop) ? sweepStop : undefined;
  else if (p.stopMode === 'tight') {
    sl = ok(tightStop) ? tightStop : undefined;
    stopKind = 'tight';
  } else if (ok(sweepStop)) sl = sweepStop;
  else if (ok(tightStop)) {
    sl = tightStop;
    stopKind = 'tight';
  }
  const base: CiTrade = { status: 'pending', iMss, mssLevel, iArm, fvgTop: fTop, fvgBot: fBot, entry };
  if (sl === undefined) {
    // The reward : risk of the stop(s) the mode allows.
    const tried = p.stopMode === 'sweep' ? [sweepStop] : p.stopMode === 'tight' ? [tightStop] : [sweepStop, tightStop];
    const best = Math.max(...tried.map((x) => ((entry - x) * d > 0 ? rrOf(x) : -Infinity)));
    return { ...base, status: 'skipped', skip: `reward : risk ${Number.isFinite(best) ? best.toFixed(2) : '–'} < ${p.minRR}` };
  }
  const rr = rrOf(sl);
  const t: CiTrade = { ...base, sl, stopKind, rr };
  // 3. Fill.
  let iFill = -1;
  for (let i = iArm + 1; i < n && i <= iArm + p.entryBars; i++) {
    const b = bars[i];
    if (d === 1 ? b.l <= entry : b.h >= entry) {
      iFill = i;
      break;
    }
    if (d === 1 ? b.h >= s.tp1 : b.l <= s.tp1) return { ...t, status: 'missed' };
  }
  if (iFill < 0) return { ...t, status: iArm + p.entryBars < n ? 'expired' : 'pending' };
  t.iFill = iFill;
  // 4. Management.
  const risk = (entry - sl) * d;
  const r1 = ((s.tp1 - entry) * d) / risk;
  const r2 = s.tp2 !== undefined ? ((s.tp2 - entry) * d) / risk : r1;
  const part = s.tp2 !== undefined ? Math.max(0, Math.min(1, p.partial)) : 1;
  let stop = sl;
  let took = false;
  const fb = bars[iFill];
  if (d === 1 ? fb.l <= sl : fb.h >= sl) return { ...t, status: 'closed', iExit: iFill, how: 'sl', r: -1 };
  for (let i = iFill + 1; i < n; i++) {
    const b = bars[i];
    if (d === 1 ? b.l <= stop : b.h >= stop) {
      return { ...t, status: 'closed', iExit: i, how: took ? 'be' : 'sl', r: took ? part * r1 : -1 };
    }
    if (!took && (d === 1 ? b.h >= s.tp1 : b.l <= s.tp1)) {
      if (part >= 1) return { ...t, status: 'closed', iExit: i, how: 'tp1', r: r1 };
      took = true;
      stop = entry;
    }
    if (took && s.tp2 !== undefined && (d === 1 ? b.h >= s.tp2 : b.l <= s.tp2)) {
      return { ...t, status: 'closed', iExit: i, how: 'tp2', r: part * r1 + (1 - part) * r2 };
    }
    if (i - iFill >= p.maxHold) {
      const rNow = ((b.c - entry) * d) / risk;
      return { ...t, status: 'closed', iExit: i, how: 'timeout', r: took ? part * r1 + (1 - part) * rNow : rNow };
    }
  }
  return { ...t, status: 'open' };
}

export type CrtIrlAlert = 'CI_SETUP' | 'CI_ENTRY' | 'CI_FILLED' | 'CI_TP' | 'CI_SL';

/** Webhook / MT5 JSON payload (signals only). */
export function crtIrlAlertJson(ev: CrtIrlAlert, s: CiSetup, symbol: string, tf: string, htf: string, ts: number): string {
  return JSON.stringify({
    event: ev,
    symbol,
    tf,
    htf,
    time: new Date(ts).toISOString(),
    side: s.dir === 1 ? 'buy' : 'sell',
    model: s.model,
    grade: s.grade,
    crh: s.crh,
    crl: s.crl,
    tp1: s.tp1,
    ...(s.tp2 !== undefined ? { tp2: s.tp2 } : {}),
    ...(s.trade?.entry !== undefined ? { entry: s.trade.entry, sl: s.trade.sl, rr: s.trade.rr } : {}),
    ...(s.trade?.r !== undefined ? { r: s.trade.r } : {}),
  });
}
