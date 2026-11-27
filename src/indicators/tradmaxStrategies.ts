/**
 * The TradMax strategies: original rule sets, one or more per trading style, built from TradeMax's own building
 * blocks (volatility, efficiency, sessions, bands, channels). Each strategy's `evalBar` is the single source of its
 * signals and of its rules checker (src/indicators/tradmaxCore.ts). Used by the TradMax tab (src/ui/tradmaxMount.ts)
 * and the Report. Nothing here trades.
 */
import { ABF, IMC, MIS, NRB, ODP, SFD, SRR, THM } from './tradmaxStrategies2';
import { BBL, EOB, HRE, KTF, SCT, VZR } from './tradmaxStrategies3';
import { MPS, REM, TEN } from './tradmaxStrategies4';
import { ATP, BRT, VCB } from './tradmaxStrategies5';
import { MSS, SQZ } from './tradmaxStrategies6';
import {
  atrOf,
  emaOf,
  erOf,
  kamaOf,
  minuteOfDay,
  priorLow,
  priorHigh,
  simulate,
  smaOf,
  stdevOf,
  type TmBar,
  type TmCheck,
  type TmDraw,
  type TmEval,
  type TmField,
  type TmPrepared,
  type TmSignal,
  type TmStrategy,
  type TmTrade,
  guarded,
  type TmGuardP,
} from './tradmaxCore';

const M = 60_000;
const H = 60 * M;
const D = 24 * H;
type Dirs = 'both' | 'long' | 'short';
const allow = (dirs: Dirs, d: 1 | -1) => dirs === 'both' || (dirs === 'long' ? d === 1 : d === -1);
const DIRS_FIELD: TmField = {
  k: 'dirs',
  label: 'Sides',
  type: 'select',
  opts: [
    ['both', 'Long and short'],
    ['long', 'Long only'],
    ['short', 'Short only'],
  ],
};
const f = (v: number) => (!Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Number(v.toPrecision(5)).toString());
const x2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : '—');
/** A checker line: ok → ✓, false → ✗ (why), undefined → … (waiting). */
const ck = (n: number, ok: boolean | undefined, text: string): TmCheck => ({
  mark: ok === true ? '✓' : ok === false ? '✗' : '…',
  text: `${'①②③④⑤⑥⑦⑧'[n - 1]} ${text}`,
});
/** Counts leading ✓ (the stage). */
const stageOf = (c: TmCheck[]) => {
  let n = 0;
  for (const x of c) {
    if (x.mark !== '✓') break;
    n++;
  }
  return n;
};
const closes = (bars: readonly TmBar[]) => bars.map((b) => b.c);

// ═════════════════ 1 · SCALPING — Volatility Vacuum Snap ═════════════════
export interface VvsP {
  atrLen: number;
  coilN: number;
  coilMax: number;
  breakMult: number;
  slopeLen: number;
  stopAt: 'mid' | 'far';
  rr: number;
  maxHold: number;
  dirs: Dirs;
}
export const VVS: TmStrategy<VvsP> = {
  id: 'tm-vvs',
  name: 'Volatility Vacuum Snap',
  style: 'Scalping',
  idea: 'Volatility clusters: after a run of candles far smaller than normal (a "vacuum") the next expansion candle tends to travel. The snap candle shows which side the stops were sitting on; the slow drift filter keeps only snaps that go with the background flow. Small, fast targets.',
  rules: [
    'Vacuum: the last N candles average ≤ coil × ATR',
    'Snap: a candle closes outside the coil box with a range ≥ snap × ATR',
    'Drift: the slow EMA slopes the snap’s way',
    'Enter at the close · stop at the coil middle · target in R',
  ],
  defaultTf: 5 * M,
  tfs: [M, 3 * M, 5 * M, 15 * M, H, 4 * H],
  defaults: {
    atrLen: 50,
    coilN: 8,
    coilMax: 0.5,
    breakMult: 1.4,
    slopeLen: 200,
    stopAt: 'far',
    rr: 3,
    maxHold: 24,
    dirs: 'both',
  },
  fields: [
    {
      k: 'atrLen',
      label: 'ATR length',
      type: 'num',
      min: 5,
      max: 300,
      step: 1,
    },
    {
      k: 'coilN',
      label: '1 · Vacuum candles',
      type: 'num',
      min: 3,
      max: 50,
      step: 1,
    },
    {
      k: 'coilMax',
      label: '1 · Vacuum: average range at most (× ATR)',
      type: 'num',
      min: 0.1,
      max: 1.5,
      step: 0.05,
    },
    {
      k: 'breakMult',
      label: '2 · Snap candle range at least (× ATR)',
      type: 'num',
      min: 0.5,
      max: 5,
      step: 0.1,
    },
    {
      k: 'slopeLen',
      label: '3 · Drift EMA length (0 = off)',
      type: 'num',
      min: 0,
      max: 500,
      step: 1,
    },
    {
      k: 'stopAt',
      label: '4 · Stop',
      type: 'select',
      opts: [
        ['mid', 'Coil middle'],
        ['far', 'Coil far side'],
      ],
    },
    {
      k: 'rr',
      label: '4 · Target (R)',
      type: 'num',
      min: 0.5,
      max: 10,
      step: 0.25,
    },
    {
      k: 'maxHold',
      label: 'Close after (bars)',
      type: 'num',
      min: 1,
      max: 1000,
      step: 1,
    },
    DIRS_FIELD,
  ],
  warm: (p) => Math.max(p.atrLen, p.slopeLen + 5, p.coilN) + 1,
  prepare: (bars, p) => {
    const atr = atrOf(bars, p.atrLen);
    const ema = p.slopeLen > 0 ? emaOf(closes(bars), p.slopeLen) : [];
    const box = (i: number) => ({
      hi: priorHigh(bars, i, p.coilN),
      lo: priorLow(bars, i, p.coilN),
    });
    const evalBar = (i: number): TmEval => {
      const a = atr[i - 1];
      let avg = 0;
      for (let k = i - p.coilN; k < i; k++) avg += bars[k].h - bars[k].l;
      avg /= p.coilN * a;
      const { hi, lo } = box(i);
      const b = bars[i];
      const coil = avg <= p.coilMax;
      const d: 1 | -1 | 0 = b.c > hi ? 1 : b.c < lo ? -1 : 0;
      const big = b.h - b.l >= p.breakMult * a;
      const snap = coil && d !== 0 && big;
      const slope = p.slopeLen > 0 ? ema[i] - ema[i - 5] : 0;
      const drift = p.slopeLen === 0 || (d !== 0 && slope * d > 0);
      const c: TmCheck[] = [ck(1, coil ? true : undefined, `Vacuum: last ${p.coilN} candles at ${x2(avg)}× ATR (≤ ${p.coilMax})`)];
      c.push(
        ck(
          2,
          !coil ? undefined : snap ? true : undefined,
          snap
            ? `Snap ${d === 1 ? 'UP' : 'DOWN'}: closed ${d === 1 ? 'above' : 'below'} the box with ${x2((b.h - b.l) / a)}× ATR`
            : `Snap: waiting for a close outside ${f(lo)}–${f(hi)} with ≥ ${p.breakMult}× ATR`,
        ),
      );
      c.push(
        ck(
          3,
          !snap ? undefined : drift,
          p.slopeLen === 0
            ? 'Drift filter off'
            : snap
              ? drift
                ? `Drift agrees (EMA ${p.slopeLen} sloping ${d === 1 ? 'up' : 'down'})`
                : `Drift disagrees (EMA ${p.slopeLen} sloping the other way) → skip`
              : `Drift: EMA ${p.slopeLen} sloping ${slope > 0 ? 'up' : 'down'}`,
        ),
      );
      let signal: TmSignal | undefined;
      if (snap && drift && allow(p.dirs, d)) {
        const stop = p.stopAt === 'mid' ? (hi + lo) / 2 : d === 1 ? lo : hi;
        const risk = Math.abs(b.c - stop);
        signal = {
          dir: d,
          stop,
          target: b.c + d * p.rr * risk,
          maxHold: p.maxHold,
          tag: 'Vacuum snap',
        };
      }
      c.push(
        ck(
          4,
          signal ? true : undefined,
          signal
            ? `${d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} · target ${f(signal.target!)} (${p.rr}R)`
            : `Entry at the close · stop at the coil ${p.stopAt === 'mid' ? 'middle' : 'far side'} · ${p.rr}R`,
        ),
      );
      return {
        dir: d || (slope > 0 ? 1 : slope < 0 ? -1 : 0),
        stage: stageOf(c),
        checks: c,
        signal,
      };
    };
    const draw = (t: TmTrade): TmDraw[] => {
      const { hi, lo } = box(t.i);
      return [
        {
          k: 'box',
          i0: t.i - p.coilN,
          i1: t.i - 1,
          p0: hi,
          p1: lo,
          tone: 'info',
          label: 'Vacuum',
        },
      ];
    };
    return {
      evalBar,
      draw,
      plots: p.slopeLen > 0 ? [{ name: `EMA ${p.slopeLen}`, values: ema, color: '#90a4ae' }] : [],
    };
  },
};

// ═════════════════ 2 · DAY TRADING — Initial Balance Break-or-Trap ═════════════════
export interface IbxP {
  tz: string;
  start: number;
  ibMin: number;
  end: number;
  hold: number;
  trap: number;
  ext: number;
  fadeTo: 'mid' | 'far';
  sizeLo: number;
  sizeHi: number;
  mode: 'both' | 'follow' | 'trap';
  dirs: Dirs;
}
interface IbDay {
  ib0: number;
  ib1: number;
  endI: number;
  hi: number;
  lo: number;
  ratio: number;
  breakI?: number;
  bd?: 1 | -1;
  followI?: number;
  trapI?: number;
  ext?: number;
}
export const IBX: TmStrategy<IbxP> = {
  id: 'tm-ibx',
  name: 'Initial Balance Break-or-Trap',
  style: 'Day trading',
  idea: 'The first hour of a session (the initial balance) is where the day’s first auction is set. A break that keeps closing outside it is real demand → follow it for one IB extension; a break that closes straight back inside is a trap (stops run, no follow-through) → fade it to the IB middle. Both read the same event and let the market say which one it is. Flat at the session end.',
  rules: [
    'Initial balance: the first IB minutes after the session open',
    'Normal-size IB (vs the last 10 days)',
    'First close outside the IB',
    'It HOLDS (closes outside) → follow · or it FAILS (closes back inside) → trap',
    'Enter at the close · stop / target from the IB · flat at session end',
  ],
  defaultTf: 15 * M,
  tfs: [5 * M, 15 * M, 30 * M],
  defaults: {
    tz: 'UTC',
    start: 780,
    ibMin: 60,
    end: 960,
    hold: 2,
    trap: 3,
    ext: 1,
    fadeTo: 'far',
    sizeLo: 0.4,
    sizeHi: 1.8,
    mode: 'trap',
    dirs: 'both',
  },
  fields: [
    {
      k: 'tz',
      label: 'Timezone',
      type: 'select',
      opts: [
        ['UTC', 'UTC'],
        ['Europe/London', 'London'],
        ['America/New_York', 'New York'],
      ],
    },
    {
      k: 'start',
      label: '1 · Session open (minutes; 420 = 07:00)',
      type: 'num',
      min: 0,
      max: 1439,
      step: 5,
    },
    {
      k: 'ibMin',
      label: '1 · IB length (minutes)',
      type: 'num',
      min: 15,
      max: 240,
      step: 5,
    },
    {
      k: 'end',
      label: 'Flat at (minutes; 960 = 16:00)',
      type: 'num',
      min: 0,
      max: 1439,
      step: 5,
    },
    {
      k: 'sizeLo',
      label: '2 · IB at least (× 10-day average)',
      type: 'num',
      min: 0,
      max: 2,
      step: 0.05,
    },
    {
      k: 'sizeHi',
      label: '2 · IB at most (× 10-day average)',
      type: 'num',
      min: 0.5,
      max: 5,
      step: 0.05,
    },
    {
      k: 'hold',
      label: '4 · Follow: closes outside in a row',
      type: 'num',
      min: 1,
      max: 10,
      step: 1,
    },
    {
      k: 'trap',
      label: '4 · Trap: back inside within (candles)',
      type: 'num',
      min: 1,
      max: 10,
      step: 1,
    },
    {
      k: 'ext',
      label: '5 · Follow target (× IB beyond the edge)',
      type: 'num',
      min: 0.25,
      max: 5,
      step: 0.25,
    },
    {
      k: 'fadeTo',
      label: '5 · Trap target',
      type: 'select',
      opts: [
        ['mid', 'IB middle'],
        ['far', 'IB far edge'],
      ],
    },
    {
      k: 'mode',
      label: 'Setups',
      type: 'select',
      opts: [
        ['both', 'Follow and trap'],
        ['follow', 'Follow only'],
        ['trap', 'Trap only'],
      ],
    },
    DIRS_FIELD,
  ],
  warm: () => 2,
  prepare: (bars, p, tf) => {
    const step = tf || (bars.length > 1 ? bars[1].t - bars[0].t : 15 * M);
    const days: IbDay[] = [];
    const dayOf: number[] = new Array(bars.length).fill(-1);
    const md = bars.map((b) => minuteOfDay(b.t, p.tz));
    let cur: IbDay | undefined;
    let curKey = '';
    for (let i = 0; i < bars.length; i++) {
      const { day, min } = md[i];
      const inIb = min >= p.start && min < p.start + p.ibMin;
      const inSess = min >= p.start && min < p.end;
      if (inIb && (day !== curKey || !cur)) {
        cur = {
          ib0: i,
          ib1: i,
          endI: i,
          hi: bars[i].h,
          lo: bars[i].l,
          ratio: NaN,
        };
        curKey = day;
        days.push(cur);
      } else if (cur && day === curKey && inIb) {
        cur.ib1 = i;
        cur.hi = Math.max(cur.hi, bars[i].h);
        cur.lo = Math.min(cur.lo, bars[i].l);
      }
      if (cur && day === curKey && inSess) {
        cur.endI = i;
        dayOf[i] = days.length - 1;
      }
    }
    // A partial IB (a missing candle or the IB still forming at the end) counts only when it covers the whole IB time.
    const full = (d: IbDay) => bars[d.ib1].t + step - bars[d.ib0].t >= p.ibMin * M - 1;
    days.forEach((d, n) => {
      const prev = days
        .slice(Math.max(0, n - 10), n)
        .filter(full)
        .map((x) => x.hi - x.lo);
      d.ratio = prev.length >= 5 ? (d.hi - d.lo) / (prev.reduce((a, b) => a + b, 0) / prev.length) : NaN;
      for (let k = d.ib1 + 1; k <= d.endI; k++) {
        const c = bars[k].c;
        if (d.breakI === undefined) {
          if (c > d.hi || c < d.lo) {
            d.breakI = k;
            d.bd = c > d.hi ? 1 : -1;
            d.ext = d.bd === 1 ? bars[k].h : bars[k].l;
          }
          continue;
        }
        const bd = d.bd!;
        const outside = bd === 1 ? c > d.hi : c < d.lo;
        if (d.trapI === undefined && d.followI === undefined && k - d.breakI <= p.trap && !outside) d.trapI = k;
        if (d.followI === undefined && d.trapI === undefined && k - d.breakI + 1 === p.hold && outside) {
          let all = true;
          for (let q = d.breakI; q <= k; q++) all &&= bd === 1 ? bars[q].c > d.hi : bars[q].c < d.lo;
          if (all) d.followI = k;
        }
        if (d.trapI === undefined) d.ext = bd === 1 ? Math.max(d.ext!, bars[k].h) : Math.min(d.ext!, bars[k].l);
        if (k - d.breakI > Math.max(p.hold, p.trap)) break;
      }
      if (p.hold === 1 && d.breakI !== undefined) d.followI = d.breakI;
    });
    const evalBar = (i: number): TmEval => {
      const n = dayOf[i];
      const d = n >= 0 ? days[n] : undefined;
      const c: TmCheck[] = [];
      if (!d || i < d.ib0) {
        c.push(ck(1, undefined, `Initial balance: waiting for the session open (${String(Math.floor(p.start / 60)).padStart(2, '0')}:${String(p.start % 60).padStart(2, '0')} ${p.tz})`));
        return { dir: 0, stage: 0, checks: c };
      }
      if (i <= d.ib1 && bars[i].t + step - bars[d.ib0].t < p.ibMin * M) {
        c.push(ck(1, undefined, `Initial balance forming: ${f(d.lo)}–${f(d.hi)}`));
        return { dir: 0, stage: 0, checks: c };
      }
      c.push(ck(1, full(d), full(d) ? `IB ${f(d.lo)}–${f(d.hi)}` : 'IB incomplete (missing candles) → no trade today'));
      const sizeOk = Number.isFinite(d.ratio) && d.ratio >= p.sizeLo && d.ratio <= p.sizeHi;
      c.push(
        ck(
          2,
          Number.isFinite(d.ratio) ? sizeOk : undefined,
          Number.isFinite(d.ratio) ? `IB is ${x2(d.ratio)}× the 10-day average${sizeOk ? '' : ` (outside ${p.sizeLo}–${p.sizeHi}) → no trade today`}` : 'IB size: needs 5 earlier days',
        ),
      );
      const broke = d.breakI !== undefined && d.breakI <= i;
      c.push(ck(3, broke ? true : undefined, broke ? `Broke ${d.bd === 1 ? 'ABOVE' : 'BELOW'} the IB (${Math.max(0, i - d.breakI!)} candles ago)` : 'Waiting for the first close outside the IB'));
      let signal: TmSignal | undefined;
      let dir: 1 | -1 | 0 = broke ? d.bd! : 0;
      const ok = full(d) && sizeOk;
      const rng = d.hi - d.lo;
      if (broke) {
        const bd = d.bd!;
        if (d.followI === i && p.mode !== 'trap') {
          c.push(ck(4, true, `HOLDS: ${p.hold} closes outside → FOLLOW ${bd === 1 ? 'long' : 'short'}`));
          if (ok && allow(p.dirs, bd))
            signal = {
              dir: bd,
              stop: (d.hi + d.lo) / 2,
              target: (bd === 1 ? d.hi : d.lo) + bd * p.ext * rng,
              maxHold: 10_000,
              flatT: bars[i].t + (p.end - md[i].min) * M - step,
              tag: 'IB follow',
            };
        } else if (d.trapI === i && p.mode !== 'follow') {
          dir = -bd as 1 | -1;
          c.push(ck(4, true, `FAILS: closed back inside → TRAP, fade ${bd === 1 ? 'short' : 'long'}`));
          if (ok && allow(p.dirs, dir))
            signal = {
              dir,
              stop: d.ext! + bd * 0.1 * rng,
              target: p.fadeTo === 'mid' ? (d.hi + d.lo) / 2 : bd === 1 ? d.lo : d.hi,
              maxHold: 10_000,
              flatT: bars[i].t + (p.end - md[i].min) * M - step,
              tag: 'IB trap',
            };
        } else if ((d.followI !== undefined && d.followI < i) || (d.trapI !== undefined && d.trapI < i)) c.push(ck(4, true, `${d.followI !== undefined ? 'Follow' : 'Trap'} signal given today`));
        else if (i - d.breakI! < Math.max(p.hold, p.trap)) c.push(ck(4, undefined, `Watching: ${p.hold} closes outside → follow · back inside within ${p.trap} → trap`));
        else c.push(ck(4, false, 'Neither: the break neither held nor failed cleanly'));
      } else c.push(ck(4, undefined, 'Follow or trap after the break'));
      c.push(
        ck(
          5,
          signal ? true : undefined,
          signal
            ? `${signal.dir === 1 ? 'BUY' : 'SELL'} ${f(bars[i].c)} · stop ${f(signal.stop)} · target ${f(signal.target!)} · flat at session end`
            : `Entry at the close · flat at ${String(Math.floor(p.end / 60)).padStart(2, '0')}:${String(p.end % 60).padStart(2, '0')}`,
        ),
      );
      return { dir, stage: stageOf(c), checks: c, signal };
    };
    const draw = (t: TmTrade): TmDraw[] => {
      const d = days[dayOf[t.i]];
      if (!d) return [];
      return [
        {
          k: 'box',
          i0: d.ib0,
          i1: d.ib1,
          p0: d.hi,
          p1: d.lo,
          tone: 'info',
          label: 'IB',
        },
        {
          k: 'line',
          i0: d.ib1,
          i1: Math.min(d.endI, t.exitI ?? d.endI),
          p: (d.hi + d.lo) / 2,
          tone: 'key',
          label: 'IB mid',
          dash: true,
        },
      ];
    };
    return { evalBar, draw };
  },
};

// ═════════════════ 3 · SWING — Trend Pullback Thrust ═════════════════
export interface TppP {
  fast: number;
  slow: number;
  slopeN: number;
  pushN: number;
  atrLen: number;
  stopAtr: number;
  rr: number;
  be: number;
  maxHold: number;
  dirs: Dirs;
}
export const TPP: TmStrategy<TppP> = {
  id: 'tm-tpp',
  name: 'Trend Pullback Thrust',
  style: 'Swing trading',
  idea: 'In a rising market, a run of consecutive lower closes that dips into the fast average but never threatens the slow one is profit-taking, not a reversal. The first candle that closes above the previous high is the thrust that ends it. Enter there with the stop under the pullback, move it to break-even at 1R, take 2R.',
  rules: [
    'Trend: close above the slow EMA, slow EMA rising (shorts mirrored)',
    'Pullback: N closes in a row against the trend',
    'It reached the fast EMA but held above the slow EMA',
    'Thrust: a close beyond the previous candle’s high (low for shorts)',
    'Enter at the close · stop under the pullback · break-even at 1R · target in R',
  ],
  defaultTf: 4 * H,
  tfs: [H, 4 * H, D],
  defaults: {
    fast: 20,
    slow: 50,
    slopeN: 20,
    pushN: 2,
    atrLen: 14,
    stopAtr: 1,
    rr: 2,
    be: 0,
    maxHold: 60,
    dirs: 'both',
  },
  fields: [
    {
      k: 'fast',
      label: '3 · Fast EMA',
      type: 'num',
      min: 5,
      max: 100,
      step: 1,
    },
    {
      k: 'slow',
      label: '1 · Slow EMA',
      type: 'num',
      min: 20,
      max: 400,
      step: 1,
    },
    {
      k: 'slopeN',
      label: '1 · Slope over (bars)',
      type: 'num',
      min: 1,
      max: 100,
      step: 1,
    },
    {
      k: 'pushN',
      label: '2 · Counter closes in a row',
      type: 'num',
      min: 2,
      max: 8,
      step: 1,
    },
    {
      k: 'atrLen',
      label: 'ATR length',
      type: 'num',
      min: 5,
      max: 100,
      step: 1,
    },
    {
      k: 'stopAtr',
      label: '5 · Stop below the pullback (× ATR)',
      type: 'num',
      min: 0,
      max: 3,
      step: 0.05,
    },
    {
      k: 'rr',
      label: '5 · Target (R)',
      type: 'num',
      min: 0.5,
      max: 10,
      step: 0.25,
    },
    {
      k: 'be',
      label: '5 · Break-even after (R; 0 = off)',
      type: 'num',
      min: 0,
      max: 5,
      step: 0.25,
    },
    {
      k: 'maxHold',
      label: 'Close after (bars)',
      type: 'num',
      min: 1,
      max: 1000,
      step: 1,
    },
    DIRS_FIELD,
  ],
  warm: (p) => p.slow + p.slopeN + p.pushN + 1,
  prepare: (bars, p) => {
    const c0 = closes(bars);
    const fast = emaOf(c0, p.fast);
    const slow = emaOf(c0, p.slow);
    const atr = atrOf(bars, p.atrLen);
    const run = (i: number, d: 1 | -1) => {
      let n = 0;
      for (let k = i - 1; k > 0 && (bars[k].c - bars[k - 1].c) * d < 0; k--) n++;
      return n;
    };
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const d: 1 | -1 | 0 = b.c > slow[i] && slow[i] > slow[i - p.slopeN] ? 1 : b.c < slow[i] && slow[i] < slow[i - p.slopeN] ? -1 : 0;
      const c: TmCheck[] = [
        ck(
          1,
          d !== 0 ? true : undefined,
          d
            ? `${d === 1 ? 'UP' : 'DOWN'}trend: close ${d === 1 ? 'above' : 'below'} the ${p.slow} EMA, which is ${d === 1 ? 'rising' : 'falling'}`
            : `No trend: price and the ${p.slow} EMA slope disagree`,
        ),
      ];
      if (!d) return { dir: 0, stage: 0, checks: c };
      const n = run(i, d);
      c.push(ck(2, n >= p.pushN ? true : undefined, `Pullback: ${n} ${d === 1 ? 'lower' : 'higher'} closes in a row (need ${p.pushN})`));
      let ext = d === 1 ? Infinity : -Infinity;
      let touched = false;
      for (let k = i - n; k < i; k++) {
        ext = d === 1 ? Math.min(ext, bars[k].l) : Math.max(ext, bars[k].h);
        touched ||= d === 1 ? bars[k].l <= fast[k] : bars[k].h >= fast[k];
      }
      const held = d === 1 ? ext > slow[i] : ext < slow[i];
      const zone = n >= p.pushN && touched && held;
      c.push(
        ck(
          3,
          n < p.pushN ? undefined : zone,
          n < p.pushN
            ? `Depth: reach the ${p.fast} EMA, hold the ${p.slow} EMA`
            : !touched
              ? `Too shallow: never reached the ${p.fast} EMA`
              : !held
                ? `Too deep: broke the ${p.slow} EMA`
                : `Reached the ${p.fast} EMA, held the ${p.slow} EMA`,
        ),
      );
      const thrust = zone && (d === 1 ? b.c > bars[i - 1].h : b.c < bars[i - 1].l);
      c.push(
        ck(
          4,
          !zone ? undefined : thrust ? true : undefined,
          thrust
            ? `Thrust: closed ${d === 1 ? 'above' : 'below'} the previous ${d === 1 ? 'high' : 'low'} ${f(d === 1 ? bars[i - 1].h : bars[i - 1].l)}`
            : `Thrust: waiting for a close ${d === 1 ? 'above' : 'below'} the previous ${d === 1 ? 'high' : 'low'}`,
        ),
      );
      let signal: TmSignal | undefined;
      if (thrust && allow(p.dirs, d)) {
        const stop = ext - d * p.stopAtr * atr[i];
        signal = {
          dir: d,
          stop,
          target: b.c + d * p.rr * Math.abs(b.c - stop),
          maxHold: p.maxHold,
          be: p.be || undefined,
          tag: 'Pullback thrust',
        };
      }
      c.push(
        ck(
          5,
          signal ? true : undefined,
          signal
            ? `${d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} · target ${f(signal.target!)} (${p.rr}R) · BE at ${p.be}R`
            : `Entry at the close · stop beyond the pullback · ${p.rr}R`,
        ),
      );
      return { dir: d, stage: stageOf(c), checks: c, signal };
    };
    const draw = (t: TmTrade): TmDraw[] => {
      const n = run(t.i, t.dir);
      let ext = t.dir === 1 ? Infinity : -Infinity;
      for (let k = t.i - n; k < t.i; k++) ext = t.dir === 1 ? Math.min(ext, bars[k].l) : Math.max(ext, bars[k].h);
      return [
        {
          k: 'line',
          i0: t.i - n,
          i1: t.i,
          p: ext,
          tone: 'key',
          label: `Pullback ×${n}`,
        },
      ];
    };
    return {
      evalBar,
      draw,
      plots: [
        { name: `EMA ${p.fast}`, values: fast, color: '#4fc3f7' },
        { name: `EMA ${p.slow}`, values: slow, color: '#ffffff' },
      ],
    };
  },
};

// ═════════════════ 4 · POSITION — Calm Breakout Rider ═════════════════
export interface DrrP {
  entryN: number;
  exitN: number;
  emaLen: number;
  slopeN: number;
  atrLen: number;
  stopAtr: number;
  volFast: number;
  volSlow: number;
  volMax: number;
  maxHold: number;
  dirs: Dirs;
}
export const DRR: TmStrategy<DrrP> = {
  id: 'tm-drr',
  name: 'Calm Breakout Rider',
  style: 'Position trading',
  idea: 'Long-horizon trends are the most persistent effect in markets, but breakouts born in panic (volatility far above normal) fail more often. This rider only takes a multi-week closing breakout in the direction of the 200-day regime while volatility is calm, then lets it run until a shorter opposite channel breaks.',
  rules: [
    'Regime: close above the long EMA and the EMA rising (shorts mirrored)',
    'Calm: short ATR / long ATR ≤ the limit',
    'Breakout: the highest close of the entry window',
    'Stop in ATR · exit on a close through the exit channel',
  ],
  defaultTf: D,
  tfs: [4 * H, D],
  defaults: {
    entryN: 20,
    exitN: 20,
    emaLen: 200,
    slopeN: 20,
    atrLen: 20,
    stopAtr: 3,
    volFast: 20,
    volSlow: 100,
    volMax: 1.3,
    maxHold: 600,
    dirs: 'both',
  },
  fields: [
    {
      k: 'emaLen',
      label: '1 · Regime EMA',
      type: 'num',
      min: 20,
      max: 400,
      step: 1,
    },
    {
      k: 'slopeN',
      label: '1 · Slope over (bars)',
      type: 'num',
      min: 1,
      max: 100,
      step: 1,
    },
    {
      k: 'volFast',
      label: '2 · Short ATR',
      type: 'num',
      min: 5,
      max: 100,
      step: 1,
    },
    {
      k: 'volSlow',
      label: '2 · Long ATR',
      type: 'num',
      min: 20,
      max: 400,
      step: 1,
    },
    {
      k: 'volMax',
      label: '2 · Calm: short / long ATR at most',
      type: 'num',
      min: 0.5,
      max: 3,
      step: 0.05,
    },
    {
      k: 'entryN',
      label: '3 · Breakout window (bars)',
      type: 'num',
      min: 5,
      max: 300,
      step: 1,
    },
    {
      k: 'exitN',
      label: '4 · Exit channel (bars)',
      type: 'num',
      min: 2,
      max: 200,
      step: 1,
    },
    {
      k: 'atrLen',
      label: '4 · Stop ATR length',
      type: 'num',
      min: 5,
      max: 100,
      step: 1,
    },
    {
      k: 'stopAtr',
      label: '4 · Stop (× ATR)',
      type: 'num',
      min: 0.5,
      max: 10,
      step: 0.25,
    },
    {
      k: 'maxHold',
      label: 'Close after (bars)',
      type: 'num',
      min: 10,
      max: 5000,
      step: 10,
    },
    DIRS_FIELD,
  ],
  warm: (p) => Math.max(p.emaLen + p.slopeN, p.volSlow, p.entryN, p.exitN) + 1,
  prepare: (bars, p) => {
    const c0 = closes(bars);
    const ema = emaOf(c0, p.emaLen);
    const atr = atrOf(bars, p.atrLen);
    const vf = atrOf(bars, p.volFast);
    const vs = atrOf(bars, p.volSlow);
    const exLong = bars.map((_, i) => (i >= p.exitN ? priorLow(bars, i, p.exitN) : NaN));
    const exShort = bars.map((_, i) => (i >= p.exitN ? priorHigh(bars, i, p.exitN) : NaN));
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const d: 1 | -1 | 0 = b.c > ema[i] && ema[i] > ema[i - p.slopeN] ? 1 : b.c < ema[i] && ema[i] < ema[i - p.slopeN] ? -1 : 0;
      const c: TmCheck[] = [
        ck(
          1,
          d ? true : undefined,
          d ? `${d === 1 ? 'Bull' : 'Bear'} regime: ${d === 1 ? 'above' : 'below'} the ${d === 1 ? 'rising' : 'falling'} ${p.emaLen} EMA` : `No regime: price and the ${p.emaLen} EMA disagree`,
        ),
      ];
      if (!d) return { dir: 0, stage: 0, checks: c };
      const vr = vf[i] / vs[i];
      const calm = vr <= p.volMax;
      c.push(ck(2, calm, `Volatility ${x2(vr)}× normal${calm ? ' (calm)' : ` (> ${p.volMax}: panic regime → skip)`}`));
      let hc = -Infinity;
      let lc = Infinity;
      for (let k = i - p.entryN; k < i; k++) {
        hc = Math.max(hc, bars[k].c);
        lc = Math.min(lc, bars[k].c);
      }
      const brk = d === 1 ? b.c > hc : b.c < lc;
      c.push(
        ck(
          3,
          !calm ? undefined : brk ? true : undefined,
          brk
            ? `${p.entryN}-bar closing breakout ${d === 1 ? 'above' : 'below'} ${f(d === 1 ? hc : lc)}`
            : `Waiting for a close ${d === 1 ? 'above' : 'below'} ${f(d === 1 ? hc : lc)} (${p.entryN}-bar ${d === 1 ? 'high' : 'low'})`,
        ),
      );
      let signal: TmSignal | undefined;
      if (calm && brk && allow(p.dirs, d))
        signal = {
          dir: d,
          stop: b.c - d * p.stopAtr * atr[i],
          maxHold: p.maxHold,
          exitLine: d === 1 ? exLong : exShort,
          tag: 'Calm breakout',
        };
      c.push(
        ck(
          4,
          signal ? true : undefined,
          signal
            ? `${d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} (${p.stopAtr} ATR) · exit on a ${p.exitN}-bar channel break`
            : `Stop ${p.stopAtr} ATR · exit on a close through the ${p.exitN}-bar channel`,
        ),
      );
      return { dir: d, stage: stageOf(c), checks: c, signal };
    };
    return {
      evalBar,
      plots: [
        { name: `EMA ${p.emaLen}`, values: ema, color: '#ffffff' },
        {
          name: `${p.exitN}-bar low`,
          values: exLong,
          color: '#ef5350',
          dash: true,
        },
        {
          name: `${p.exitN}-bar high`,
          values: exShort,
          color: '#26a69a',
          dash: true,
        },
      ],
    };
  },
};

// ═════════════════ 5 · TREND — Efficiency Pulse ═════════════════
export interface ErpP {
  erLen: number;
  erMin: number;
  fast: number;
  slow: number;
  atrLen: number;
  touch: number;
  stopAtr: number;
  trailAtr: number;
  maxHold: number;
  dirs: Dirs;
}
export const ERP: TmStrategy<ErpP> = {
  id: 'tm-erp',
  name: 'Efficiency Pulse',
  style: 'Trend trading',
  idea: 'Most trend systems enter on any slope. This one first measures how efficient the move is (net distance ÷ path travelled): only a clean, efficient trend qualifies. It then waits for the adaptive average (KAMA, which slows down in noise) to be tagged and rejected — the trend “pulse” — and rides with a chandelier trail, no fixed target.',
  rules: [
    'Clean trend: efficiency ratio ≥ the minimum (recently)',
    'KAMA sloping the trend way',
    'Pulse back: the candle dips to the KAMA',
    'Rejection: closes back on the trend side, in the trend colour',
    'Enter at the close · stop in ATR · chandelier trail',
  ],
  defaultTf: H,
  tfs: [15 * M, H, 4 * H],
  defaults: {
    erLen: 20,
    erMin: 0.25,
    fast: 2,
    slow: 30,
    atrLen: 14,
    touch: 0.6,
    stopAtr: 2.5,
    trailAtr: 5,
    maxHold: 300,
    dirs: 'both',
  },
  fields: [
    {
      k: 'erLen',
      label: '1 · Efficiency length',
      type: 'num',
      min: 5,
      max: 200,
      step: 1,
    },
    {
      k: 'erMin',
      label: '1 · Efficiency at least',
      type: 'num',
      min: 0.05,
      max: 0.9,
      step: 0.05,
    },
    {
      k: 'fast',
      label: '2 · KAMA fast',
      type: 'num',
      min: 1,
      max: 20,
      step: 1,
    },
    {
      k: 'slow',
      label: '2 · KAMA slow',
      type: 'num',
      min: 5,
      max: 200,
      step: 1,
    },
    {
      k: 'touch',
      label: '3 · Dip to within (× ATR of the KAMA)',
      type: 'num',
      min: 0,
      max: 2,
      step: 0.05,
    },
    {
      k: 'atrLen',
      label: 'ATR length',
      type: 'num',
      min: 5,
      max: 100,
      step: 1,
    },
    {
      k: 'stopAtr',
      label: '5 · Stop (× ATR)',
      type: 'num',
      min: 0.25,
      max: 10,
      step: 0.25,
    },
    {
      k: 'trailAtr',
      label: '5 · Trail (× ATR from the best price)',
      type: 'num',
      min: 0.5,
      max: 10,
      step: 0.25,
    },
    {
      k: 'maxHold',
      label: 'Close after (bars)',
      type: 'num',
      min: 10,
      max: 5000,
      step: 10,
    },
    DIRS_FIELD,
  ],
  warm: (p) => p.erLen + 10,
  prepare: (bars, p) => {
    const c0 = closes(bars);
    const er = erOf(c0, p.erLen);
    const kama = kamaOf(c0, p.erLen, p.fast, p.slow);
    const atr = atrOf(bars, p.atrLen);
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      let erMax = 0;
      for (let k = i - 5; k < i; k++) if (Number.isFinite(er[k])) erMax = Math.max(erMax, er[k]);
      const clean = erMax >= p.erMin;
      const sl = kama[i] - kama[i - 3];
      const d: 1 | -1 | 0 = sl > 0 ? 1 : sl < 0 ? -1 : 0;
      const c: TmCheck[] = [ck(1, clean ? true : undefined, `Efficiency ${x2(erMax)} (need ≥ ${p.erMin})${clean ? ' — a clean trend' : ' — choppy, waiting'}`)];
      c.push(ck(2, !clean ? undefined : d ? true : undefined, d ? `KAMA ${d === 1 ? 'rising' : 'falling'} (${f(kama[i])})` : 'KAMA flat'));
      const dip = d !== 0 && (d === 1 ? b.l <= kama[i] + p.touch * atr[i] : b.h >= kama[i] - p.touch * atr[i]);
      const ok12 = clean && d !== 0;
      c.push(ck(3, !ok12 ? undefined : dip ? true : undefined, dip ? `Dipped to the KAMA (${d === 1 ? 'low' : 'high'} ${f(d === 1 ? b.l : b.h)})` : `Waiting for a dip to the KAMA ${f(kama[i])}`));
      const rej = dip && (d === 1 ? b.c > kama[i] && b.c > b.o : b.c < kama[i] && b.c < b.o);
      c.push(
        ck(
          4,
          !(ok12 && dip) ? undefined : rej,
          rej ? `Rejected: closed ${d === 1 ? 'above' : 'below'} the KAMA as a ${d === 1 ? 'green' : 'red'} candle` : 'No rejection: closed through the KAMA or the wrong colour',
        ),
      );
      let signal: TmSignal | undefined;
      if (ok12 && rej && allow(p.dirs, d))
        signal = {
          dir: d,
          stop: b.c - d * p.stopAtr * atr[i],
          maxHold: p.maxHold,
          trail: { mult: p.trailAtr, atr },
          tag: 'Efficiency pulse',
        };
      c.push(
        ck(
          5,
          signal ? true : undefined,
          signal ? `${d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} · trail ${p.trailAtr} ATR` : `Entry at the close · stop ${p.stopAtr} ATR · trail ${p.trailAtr} ATR`,
        ),
      );
      return { dir: d, stage: stageOf(c), checks: c, signal };
    };
    return {
      evalBar,
      plots: [{ name: 'KAMA', values: kama, color: '#ffb74d' }],
    };
  },
};

// ═════════════════ 6 · RANGE — Balance Band Reversion ═════════════════
export interface BbrP {
  len: number;
  k: number;
  erLen: number;
  erMax: number;
  slopeMax: number;
  wick: number;
  atrLen: number;
  stopAtr: number;
  minRR: number;
  maxHold: number;
  dirs: Dirs;
}
export const BBR: TmStrategy<BbrP> = {
  id: 'tm-bbr',
  name: 'Balance Band Reversion',
  style: 'Range trading',
  idea: 'Bands fade well only when the market is truly balanced. Balance is measured, not assumed: a low efficiency ratio (price travels a lot, goes nowhere) and a flat mean. In balance, a candle that pierces the outer band and is rejected with a long wick is an auction that found no one on the other side — target the mean.',
  rules: [
    'Balance: efficiency ≤ the maximum and a flat mean',
    'Pierce: the candle trades outside the band',
    'Reject: closes back inside with a long wick',
    'Room: the mean is far enough for the minimum R:R',
    'Enter at the close · stop beyond the wick · target the mean',
  ],
  defaultTf: 15 * M,
  tfs: [5 * M, 15 * M, H, 4 * H],
  defaults: {
    len: 50,
    k: 2.6,
    erLen: 30,
    erMax: 0.15,
    slopeMax: 0.15,
    wick: 0.5,
    atrLen: 14,
    stopAtr: 0.75,
    minRR: 1,
    maxHold: 40,
    dirs: 'both',
  },
  fields: [
    { k: 'len', label: 'Mean length', type: 'num', min: 10, max: 300, step: 1 },
    {
      k: 'k',
      label: '2 · Band width (× σ)',
      type: 'num',
      min: 1,
      max: 4,
      step: 0.1,
    },
    {
      k: 'erLen',
      label: '1 · Efficiency length',
      type: 'num',
      min: 5,
      max: 200,
      step: 1,
    },
    {
      k: 'erMax',
      label: '1 · Efficiency at most',
      type: 'num',
      min: 0.05,
      max: 0.8,
      step: 0.05,
    },
    {
      k: 'slopeMax',
      label: '1 · Mean slope at most (ATR / 10 bars)',
      type: 'num',
      min: 0,
      max: 2,
      step: 0.05,
    },
    {
      k: 'wick',
      label: '3 · Rejection wick at least (× range)',
      type: 'num',
      min: 0,
      max: 0.9,
      step: 0.05,
    },
    {
      k: 'atrLen',
      label: 'ATR length',
      type: 'num',
      min: 5,
      max: 100,
      step: 1,
    },
    {
      k: 'stopAtr',
      label: '5 · Stop beyond the wick (× ATR)',
      type: 'num',
      min: 0,
      max: 3,
      step: 0.05,
    },
    {
      k: 'minRR',
      label: '4 · Min R:R to the mean',
      type: 'num',
      min: 0,
      max: 5,
      step: 0.1,
    },
    {
      k: 'maxHold',
      label: 'Close after (bars)',
      type: 'num',
      min: 1,
      max: 1000,
      step: 1,
    },
    DIRS_FIELD,
  ],
  warm: (p) => Math.max(p.len, p.erLen) + 11,
  prepare: (bars, p) => {
    const c0 = closes(bars);
    const mean = smaOf(c0, p.len);
    const sd = stdevOf(c0, p.len);
    const er = erOf(c0, p.erLen);
    const atr = atrOf(bars, p.atrLen);
    const up = mean.map((m, i) => m + p.k * sd[i]);
    const dn = mean.map((m, i) => m - p.k * sd[i]);
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const slope = Math.abs(mean[i] - mean[i - 10]) / atr[i];
      const bal = er[i] <= p.erMax && slope <= p.slopeMax;
      const c: TmCheck[] = [ck(1, bal ? true : undefined, `Efficiency ${x2(er[i])} (≤ ${p.erMax}) · mean slope ${x2(slope)} ATR (≤ ${p.slopeMax})${bal ? ' — balanced' : ' — trending, waiting'}`)];
      const d: 1 | -1 | 0 = b.l < dn[i] ? 1 : b.h > up[i] ? -1 : 0;
      c.push(ck(2, !bal ? undefined : d ? true : undefined, d ? `Pierced the ${d === 1 ? 'lower' : 'upper'} band ${f(d === 1 ? dn[i] : up[i])}` : `Waiting for a pierce of ${f(dn[i])} / ${f(up[i])}`));
      const rng = b.h - b.l;
      const wk = d === 1 ? Math.min(b.o, b.c) - b.l : d === -1 ? b.h - Math.max(b.o, b.c) : 0;
      const inside = d === 1 ? b.c > dn[i] : d === -1 ? b.c < up[i] : false;
      const rej = d !== 0 && inside && rng > 0 && wk / rng >= p.wick;
      c.push(
        ck(
          3,
          !(bal && d) ? undefined : rej,
          rej
            ? `Rejected: closed back inside, wick ${Math.round((wk / rng) * 100)} % of the candle`
            : `No rejection (${inside ? `wick ${Math.round((wk / Math.max(rng, 1e-12)) * 100)} % < ${Math.round(p.wick * 100)} %` : 'closed outside the band'})`,
        ),
      );
      const stop = d === 1 ? b.l - p.stopAtr * atr[i] : b.h + p.stopAtr * atr[i];
      const room = d !== 0 && (mean[i] - b.c) * d >= p.minRR * Math.abs(b.c - stop);
      c.push(ck(4, !(bal && rej) ? undefined : room, rej ? `Mean ${f(mean[i])} is ${x2(((mean[i] - b.c) * d) / Math.abs(b.c - stop))}R away (need ${p.minRR})` : `Room to the mean ≥ ${p.minRR}R`));
      let signal: TmSignal | undefined;
      if (bal && rej && room && allow(p.dirs, d))
        signal = {
          dir: d,
          stop,
          target: mean[i],
          maxHold: p.maxHold,
          tag: 'Band fade',
        };
      c.push(
        ck(
          5,
          signal ? true : undefined,
          signal ? `${d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(stop)} · target the mean ${f(mean[i])}` : 'Entry at the close · stop beyond the wick · target the mean',
        ),
      );
      return { dir: d, stage: stageOf(c), checks: c, signal };
    };
    return {
      evalBar,
      plots: [
        { name: 'Mean', values: mean, color: '#ffb74d' },
        { name: 'Upper band', values: up, color: '#ef5350', dash: true },
        { name: 'Lower band', values: dn, color: '#26a69a', dash: true },
      ],
    };
  },
};

// ═════════════════ 7 · NEWS — Shock Second Leg ═════════════════
export interface ScsP {
  atrLen: number;
  shock: number;
  body: number;
  wait: number;
  hold: number;
  tgt: number;
  maxHold: number;
  dirs: Dirs;
}
interface Shock {
  s: number;
  d: 1 | -1;
  hi: number;
  lo: number;
  /** Bar where the shock was cancelled (retraced too far / superseded), or the second-leg entry bar. */
  cancelI?: number;
  entryI?: number;
}
export const SCS: TmStrategy<ScsP> = {
  id: 'tm-scs',
  name: 'Shock Second Leg',
  style: 'News trading',
  idea: 'Trading the release itself is a coin flip with huge spreads. The edge is after it: when a news shock candle is absorbed (price refuses to give back more than half of it) the information has been accepted, and a close beyond the shock’s extreme starts the second leg as late participants pile in. The shock is detected from price, so it works on any release, scheduled or not — the TradMax tab also shows the next high-impact events from the calendar.',
  rules: [
    'News shock: a candle ≥ shock × ATR with a large body',
    'Absorbed: no close gives back more than the hold fraction',
    'Second leg: a close beyond the shock’s extreme in time',
    'Enter at the close · stop at the hold level · target the shock’s size',
  ],
  defaultTf: 5 * M,
  tfs: [M, 5 * M, 15 * M, H, 4 * H],
  defaults: {
    atrLen: 50,
    shock: 3,
    body: 0.6,
    wait: 6,
    hold: 0.62,
    tgt: 1,
    maxHold: 48,
    dirs: 'both',
  },
  fields: [
    {
      k: 'atrLen',
      label: 'ATR length',
      type: 'num',
      min: 10,
      max: 300,
      step: 1,
    },
    {
      k: 'shock',
      label: '1 · Shock candle at least (× ATR)',
      type: 'num',
      min: 1.5,
      max: 10,
      step: 0.25,
    },
    {
      k: 'body',
      label: '1 · Body at least (× range)',
      type: 'num',
      min: 0.2,
      max: 1,
      step: 0.05,
    },
    {
      k: 'hold',
      label: '2 · Give back at most (× the shock)',
      type: 'num',
      min: 0.2,
      max: 0.9,
      step: 0.05,
    },
    {
      k: 'wait',
      label: '3 · Second leg within (candles)',
      type: 'num',
      min: 1,
      max: 100,
      step: 1,
    },
    {
      k: 'tgt',
      label: '4 · Target (× the shock range)',
      type: 'num',
      min: 0.25,
      max: 5,
      step: 0.25,
    },
    {
      k: 'maxHold',
      label: 'Close after (bars)',
      type: 'num',
      min: 1,
      max: 1000,
      step: 1,
    },
    DIRS_FIELD,
  ],
  warm: (p) => p.atrLen + 2,
  prepare: (bars, p) => {
    const atr = atrOf(bars, p.atrLen);
    const shocks: Shock[] = [];
    const latest: number[] = new Array(bars.length).fill(-1);
    let cur = -1;
    for (let i = 1; i < bars.length; i++) {
      const b = bars[i];
      const r = b.h - b.l;
      if (i > p.atrLen && r >= p.shock * atr[i - 1] && Math.abs(b.c - b.o) >= p.body * r) {
        if (cur >= 0 && shocks[cur].cancelI === undefined && shocks[cur].entryI === undefined) shocks[cur].cancelI = i;
        shocks.push({ s: i, d: b.c > b.o ? 1 : -1, hi: b.h, lo: b.l });
        cur = shocks.length - 1;
      } else if (cur >= 0) {
        const s = shocks[cur];
        if (s.cancelI === undefined && s.entryI === undefined && i - s.s <= p.wait) {
          const rng = s.hi - s.lo;
          const back = s.d === 1 ? (s.hi - b.c) / rng : (b.c - s.lo) / rng;
          if (back > p.hold) s.cancelI = i;
          else if (s.d === 1 ? b.c > s.hi : b.c < s.lo) s.entryI = i;
        }
      }
      latest[i] = cur;
    }
    const evalBar = (i: number): TmEval => {
      const n = latest[i];
      const s = n >= 0 ? shocks[n] : undefined;
      const c: TmCheck[] = [];
      if (!s || (i - s.s > p.wait && (s.entryI === undefined || s.entryI < i - p.wait))) {
        c.push(ck(1, undefined, `Waiting for a news shock (a candle ≥ ${p.shock}× ATR, body ≥ ${Math.round(p.body * 100)} %)`));
        return { dir: 0, stage: 0, checks: c };
      }
      const rng = s.hi - s.lo;
      c.push(ck(1, true, `Shock ${s.d === 1 ? 'UP' : 'DOWN'} ${i - s.s} candles ago: ${x2(rng / atr[s.s - 1])}× ATR`));
      if (i === s.s) {
        c.push(ck(2, undefined, `Absorb: no close back beyond ${f(s.d === 1 ? s.hi - p.hold * rng : s.lo + p.hold * rng)}`));
        c.push(ck(3, undefined, `Second leg: a close beyond ${f(s.d === 1 ? s.hi : s.lo)} within ${p.wait} candles`));
        c.push(ck(4, undefined, 'Entry at the close · stop at the hold level'));
        return { dir: s.d, stage: 1, checks: c };
      }
      const cancelled = s.cancelI !== undefined && s.cancelI <= i;
      c.push(
        ck(
          2,
          cancelled ? false : true,
          cancelled ? `Rejected: gave back more than ${Math.round(p.hold * 100)} % → no trade` : `Absorbed: held above ${f(s.d === 1 ? s.hi - p.hold * rng : s.lo + p.hold * rng)}`,
        ),
      );
      const entered = s.entryI !== undefined && s.entryI <= i;
      c.push(
        ck(
          3,
          cancelled ? undefined : entered ? true : i - s.s >= p.wait ? false : undefined,
          entered
            ? `Second leg: closed beyond ${f(s.d === 1 ? s.hi : s.lo)}`
            : i - s.s >= p.wait
              ? 'Too late: no second leg in time'
              : `Waiting for a close beyond ${f(s.d === 1 ? s.hi : s.lo)} (${i - s.s}/${p.wait})`,
        ),
      );
      let signal: TmSignal | undefined;
      if (s.entryI === i && allow(p.dirs, s.d))
        signal = {
          dir: s.d,
          stop: s.d === 1 ? s.hi - p.hold * rng : s.lo + p.hold * rng,
          target: bars[i].c + s.d * p.tgt * rng,
          maxHold: p.maxHold,
          tag: 'Shock 2nd leg',
        };
      c.push(
        ck(
          4,
          signal ? true : undefined,
          signal ? `${s.d === 1 ? 'BUY' : 'SELL'} ${f(bars[i].c)} · stop ${f(signal.stop)} · target ${f(signal.target!)}` : `Entry at the close · stop at the hold level · target ${p.tgt}× the shock`,
        ),
      );
      return { dir: s.d, stage: stageOf(c), checks: c, signal };
    };
    const draw = (t: TmTrade): TmDraw[] => {
      const s = shocks[latest[t.i]];
      if (!s) return [];
      return [
        {
          k: 'box',
          i0: s.s,
          i1: s.s,
          p0: s.hi,
          p1: s.lo,
          tone: s.d === 1 ? 'buy' : 'sell',
          label: 'Shock',
        },
      ];
    };
    return { evalBar, draw };
  },
};

// ═════════════════ 8 · ALGORITHMIC — Regime Router ═════════════════
export interface RseP {
  erLen: number;
  trendEr: number;
  rangeEr: number;
  gate: boolean;
  gateN: number;
  gateMin: number;
  dirs: Dirs;
}
export const RSE: TmStrategy<RseP> = {
  id: 'tm-rse',
  name: 'Regime Router',
  style: 'Algorithmic',
  idea: 'No single engine works in every market state. The router measures the regime every candle (efficiency ratio) and hands the decision to the specialist for it — Efficiency Pulse in trends, Balance Band Reversion in balance, nothing in between. Then it audits itself: each specialist runs a shadow book on this market, and a specialist is only allowed to trade while its own recent closed trades are net positive. Fully mechanical, no discretion.',
  rules: [
    'Regime: TREND, RANGE or no-trade (efficiency ratio)',
    'Route: the specialist for the regime gives a signal',
    'Self-audit: that specialist’s recent shadow trades here are net positive',
    'Enter with the specialist’s stop / target / trail',
  ],
  defaultTf: H,
  tfs: [15 * M, H, 4 * H],
  defaults: {
    erLen: 30,
    trendEr: 0.4,
    rangeEr: 0.15,
    gate: true,
    gateN: 40,
    gateMin: 8,
    dirs: 'both',
  },
  fields: [
    {
      k: 'erLen',
      label: '1 · Regime efficiency length',
      type: 'num',
      min: 5,
      max: 200,
      step: 1,
    },
    {
      k: 'trendEr',
      label: '1 · TREND at efficiency ≥',
      type: 'num',
      min: 0.1,
      max: 0.9,
      step: 0.05,
    },
    {
      k: 'rangeEr',
      label: '1 · RANGE at efficiency ≤',
      type: 'num',
      min: 0.05,
      max: 0.6,
      step: 0.05,
    },
    { k: 'gate', label: '3 · Self-audit gate', type: 'bool' },
    {
      k: 'gateN',
      label: '3 · Audit the last (shadow trades)',
      type: 'num',
      min: 3,
      max: 200,
      step: 1,
    },
    {
      k: 'gateMin',
      label: '3 · …needing at least (trades)',
      type: 'num',
      min: 1,
      max: 100,
      step: 1,
    },
    DIRS_FIELD,
  ],
  warm: (p) => Math.max(p.erLen, ERP.warm(ERP.defaults), BBR.warm(BBR.defaults)) + 1,
  prepare: (bars, p, tf) => {
    const er = erOf(closes(bars), p.erLen);
    const subs: Array<{ name: string; prep: TmPrepared; shadow: TmTrade[] }> = [ERP, BBR].map((s) => {
      const prep = (s as TmStrategy<object>).prepare(bars, s.defaults, tf);
      return {
        name: s.name,
        prep,
        shadow: simulate(bars, prep, (s as TmStrategy<object>).warm(s.defaults)),
      };
    });
    const audit = (n: number, i: number) => {
      const done = subs[n].shadow.filter((t) => t.exitI !== undefined && t.exitI < i).slice(-p.gateN);
      const avg = done.length ? done.reduce((a, t) => a + (t.r ?? 0), 0) / done.length : NaN;
      return { n: done.length, avg };
    };
    const evalBar = (i: number): TmEval => {
      const e = er[i];
      const regime = e >= p.trendEr ? 0 : e <= p.rangeEr ? 1 : -1;
      const c: TmCheck[] = [ck(1, regime >= 0 ? true : undefined, `Efficiency ${x2(e)} → ${regime === 0 ? 'TREND' : regime === 1 ? 'RANGE' : `no-trade zone (${p.rangeEr}–${p.trendEr})`}`)];
      if (regime < 0) return { dir: 0, stage: 1 - 1, checks: c };
      const sub = subs[regime];
      const ev = sub.prep.evalBar(i);
      c.push(
        ck(
          2,
          ev.signal ? true : undefined,
          ev.signal ? `${sub.name}: ${ev.signal.dir === 1 ? 'LONG' : 'SHORT'} signal` : `${sub.name}: step ${ev.stage} — ${ev.checks.find((x) => x.mark !== '✓')?.text.slice(2) ?? 'waiting'}`,
        ),
      );
      const a = audit(regime, i);
      const gateOk = !p.gate || (a.n >= p.gateMin && a.avg > 0);
      c.push(
        ck(
          3,
          !p.gate ? true : !ev.signal ? (gateOk ? true : undefined) : gateOk,
          !p.gate
            ? 'Self-audit off'
            : `${sub.name} shadow book: ${a.n} recent trades, ${Number.isFinite(a.avg) ? `${a.avg >= 0 ? '+' : ''}${x2(a.avg)}R avg` : 'none yet'}${a.n < p.gateMin ? ` (need ${p.gateMin})` : a.avg > 0 ? ' — allowed' : ' — benched'}`,
        ),
      );
      let signal: TmSignal | undefined;
      if (ev.signal && gateOk && allow(p.dirs, ev.signal.dir))
        signal = {
          ...ev.signal,
          tag: `${regime === 0 ? 'Trend' : 'Range'} route`,
        };
      c.push(
        ck(
          4,
          signal ? true : undefined,
          signal
            ? `${signal.dir === 1 ? 'BUY' : 'SELL'} ${f(bars[i].c)} · stop ${f(signal.stop)}${signal.target !== undefined ? ` · target ${f(signal.target)}` : ' · trailing'}`
            : 'Entry with the specialist’s exits',
        ),
      );
      return { dir: ev.dir, stage: stageOf(c), checks: c, signal };
    };
    return {
      evalBar,
      plots: [...(subs[0].prep.plots ?? []), ...(subs[1].prep.plots ?? []).filter((x) => x.name === 'Mean')],
    };
  },
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
/** Guard defaults per strategy (chosen on the in-sample research data; see src/indicators/tradmaxResearch.ts). */
export const TM_GUARD_DEF: Record<string, Partial<TmGuardP>> = {
  'tm-vvs': { gTrend: 'with', gLen: 200, gRisk: 0, gTrail: 3, gVol: 0 },
  'tm-mis': { gVol: 0, gTrail: 0, gTrend: 'with', gRisk: 0, gLen: 200 },
  'tm-eob': { gTrend: 'with', gLen: 200, gRisk: 0, gTrail: 0, gVol: 0 },
  'tm-ibx': { gTrend: 'off', gRisk: 0.25, gBe: 1, gTrail: 0, gVol: 1.3 },
  'tm-imc': { gTrend: 'with', gLen: 200, gRisk: 0, gVol: 1.3, gTrail: 0 },
  'tm-bbl': { gTrend: 'with', gLen: 200, gRisk: 0.25, gVol: 1.3, gBe: 1, gTrail: 0 },
  'tm-tpp': { gTrend: 'with', gLen: 200, gRisk: 0, gTrail: 0, gVol: 0 },
  'tm-nrb': { gTrend: 'with', gLen: 200, gRisk: 0.25 },
  'tm-srr': { gTrend: 'off', gRisk: 0.25, gTrail: 3, gVol: 0 },
  'tm-sct': { gVol: 0, gBe: 1, gTrail: 0, gTrend: 'off', gRisk: 0 },
  'tm-rem': { gTrend: 'with', gLen: 200, gRisk: 0 },
  'tm-brt': { gTrend: 'with', gLen: 200, gRisk: 0.25 },
  'tm-vcb': { gTrend: 'off', gRisk: 0.25, gVol: 1.3, gTrail: 0 },
  'tm-mps': { gTrend: 'with', gLen: 100, gRisk: 0, gVol: 0, gTrail: 0 },
  'tm-drr': { gTrend: 'with', gLen: 100, gRisk: 0, gTrail: 3 },
  'tm-thm': { gTrend: 'with', gLen: 200, gRisk: 0, gTrail: 5 },
  'tm-erp': { gTrend: 'with', gLen: 200, gRisk: 0.25, gVol: 0, gTrail: 0 },
  'tm-ktf': { gTrend: 'off', gRisk: 0.25, gBe: 1 },
  'tm-atp': { gTrend: 'off', gRisk: 0.25 },
  'tm-abf': { gTrend: 'off', gRisk: 0.25, gTrail: 3, gVol: 0 },
  'tm-vzr': { gTrend: 'with', gRisk: 0, gVol: 0, gTrail: 0, gLen: 200 },
  'tm-scs': { gTrend: 'with', gLen: 200, gRisk: 0.25, gVol: 1.3, gTrail: 3 },
  'tm-sfd': { gTrend: 'off', gRisk: 0.25, gTrail: 0, gVol: 0 },
  'tm-rse': { gTrend: 'with', gLen: 200, gRisk: 0.25, gVol: 0, gTrail: 0 },
  'tm-hre': { gTrend: 'with', gLen: 200, gRisk: 0, gBe: 1, gTrail: 3, gVol: 0 },
  'tm-mss': { gTrend: 'with', gLen: 200, gRisk: 0 },
  'tm-ten': { gTrend: 'with', gLen: 200, gRisk: 0 },
  'tm-odp': { gTrend: 'with', gRisk: 0, gVol: 0, gTrail: 0, gLen: 200 },
  'tm-sqz': { gTrend: 'with', gRisk: 0, gVol: 1.3, gTrail: 0, gLen: 200 },
  'tm-bbr': { gTrend: 'off', gRisk: 0, gVol: 1.3, gTrail: 0 },
};

export const TM_STRATEGIES: TmStrategy<any>[] = [
  VVS,
  MIS,
  EOB,
  IBX,
  ODP,
  IMC,
  BBL,
  TPP,
  NRB,
  SRR,
  SCT,
  REM,
  BRT,
  VCB,
  SQZ,
  MPS,
  DRR,
  THM,
  ERP,
  KTF,
  ATP,
  MSS,
  BBR,
  ABF,
  VZR,
  SCS,
  SFD,
  RSE,
  HRE,
  TEN,
].map((s) => guarded(s as TmStrategy<object>, TM_GUARD_DEF[s.id]));
export const tmById = (id: string) => TM_STRATEGIES.find((s) => s.id === id);
