/**
 * TradMax strategies, set 2 (see src/indicators/tradmaxStrategies.ts for set 1 and the shared rules). Each `evalBar`
 * is the single source of the strategy's signals and of its rules checker. Nothing here trades.
 */
import { atrOf, emaOf, minuteOfDay, priorHigh, priorLow, type TmBar, type TmCheck, type TmDraw, type TmEval, type TmField, type TmSignal, type TmStrategy, type TmTrade } from './tradmaxCore';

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
const TZ_FIELD: TmField = {
  k: 'tz',
  label: 'Timezone',
  type: 'select',
  opts: [
    ['UTC', 'UTC'],
    ['Europe/London', 'London'],
    ['America/New_York', 'New York'],
  ],
};
const f = (v: number) => (!Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Number(v.toPrecision(5)).toString());
const x2 = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : '—');
const hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const ck = (n: number, ok: boolean | undefined, text: string): TmCheck => ({
  mark: ok === true ? '✓' : ok === false ? '✗' : '…',
  text: `${'①②③④⑤⑥⑦⑧'[n - 1]} ${text}`,
});
const stageOf = (c: TmCheck[]) => {
  let n = 0;
  for (const x of c) {
    if (x.mark !== '✓') break;
    n++;
  }
  return n;
};
const stepOf = (bars: readonly TmBar[], tf: number) => tf || (bars.length > 1 ? bars[1].t - bars[0].t : 15 * M);

/** Bars grouped by calendar day in a timezone: per bar its day index and minute of day. */
function dayIndex(bars: readonly TmBar[], tz: string) {
  const md = bars.map((b) => minuteOfDay(b.t, tz));
  const day: number[] = new Array(bars.length);
  let n = -1;
  let key = '';
  for (let i = 0; i < bars.length; i++) {
    if (md[i].day !== key) {
      key = md[i].day;
      n++;
    }
    day[i] = n;
  }
  return { min: md.map((x) => x.min), day };
}

// ═════════════════ DAY — Opening Drive Pullback ═════════════════
export interface OdpP {
  tz: string;
  open: number;
  driveMin: number;
  driveAtr: number;
  dirness: number;
  zoneLo: number;
  zoneHi: number;
  lastEntry: number;
  end: number;
  atrLen: number;
  rr: number;
  dirs: Dirs;
}
interface Drive {
  i0: number;
  i1: number;
  d: 1 | -1;
  hi: number;
  lo: number;
  ok: boolean;
  why: string;
  touchI?: number;
  failI?: number;
  entryI?: number;
  ext?: number;
  endI: number;
}
export const ODP: TmStrategy<OdpP> = {
  id: 'tm-odp',
  name: 'Opening Drive Pullback',
  style: 'Day trading',
  idea: 'When a session opens with a one-way drive (large and closing near its extreme), the institutions that drove it usually have more to do. They let it breathe once: the first 38–79 % pullback into the drive is where they add. Buy (sell) the first candle that turns back in the drive direction, stop beyond the pullback, flat before the close.',
  rules: [
    'Opening drive: the first minutes after the open',
    'Strong drive: size ≥ ATR multiple and one-directional',
    'First pullback into the 38–79 % zone of the drive (without closing beyond 79 %)',
    'Trigger: a candle closing back in the drive direction beyond the previous candle',
    'Enter at the close · stop beyond the pullback · target in R · flat at the end',
  ],
  defaultTf: 5 * M,
  tfs: [5 * M, 15 * M],
  defaults: {
    tz: 'UTC',
    open: 420,
    driveMin: 30,
    driveAtr: 2,
    dirness: 0.7,
    zoneLo: 0.382,
    zoneHi: 0.618,
    lastEntry: 1080,
    end: 1200,
    atrLen: 50,
    rr: 3,
    dirs: 'both',
  },
  fields: [
    TZ_FIELD,
    {
      k: 'open',
      label: '1 · Session open (minutes; 810 = 13:30 UTC = NY 09:30 in winter)',
      type: 'num',
      min: 0,
      max: 1439,
      step: 5,
    },
    {
      k: 'driveMin',
      label: '1 · Drive window (minutes)',
      type: 'num',
      min: 5,
      max: 120,
      step: 5,
    },
    {
      k: 'driveAtr',
      label: '2 · Drive size at least (× ATR)',
      type: 'num',
      min: 0.5,
      max: 10,
      step: 0.25,
    },
    {
      k: 'dirness',
      label: '2 · Drive net move ÷ range at least',
      type: 'num',
      min: 0.2,
      max: 1,
      step: 0.05,
    },
    {
      k: 'zoneLo',
      label: '3 · Pullback at least (fraction of the drive)',
      type: 'num',
      min: 0.1,
      max: 0.9,
      step: 0.01,
    },
    {
      k: 'zoneHi',
      label: '3 · Pullback closes no deeper than',
      type: 'num',
      min: 0.3,
      max: 1,
      step: 0.01,
    },
    {
      k: 'lastEntry',
      label: 'Last entry (minutes; 1080 = 18:00)',
      type: 'num',
      min: 0,
      max: 1439,
      step: 5,
    },
    {
      k: 'end',
      label: 'Flat at (minutes; 1200 = 20:00)',
      type: 'num',
      min: 0,
      max: 1439,
      step: 5,
    },
    {
      k: 'atrLen',
      label: 'ATR length',
      type: 'num',
      min: 5,
      max: 300,
      step: 1,
    },
    {
      k: 'rr',
      label: '5 · Target (R)',
      type: 'num',
      min: 0.5,
      max: 10,
      step: 0.25,
    },
    DIRS_FIELD,
  ],
  warm: (p) => p.atrLen + 2,
  prepare: (bars, p, tf) => {
    const step = stepOf(bars, tf);
    const atr = atrOf(bars, p.atrLen);
    const { min, day } = dayIndex(bars, p.tz);
    const drives: Drive[] = [];
    const of: number[] = new Array(bars.length).fill(-1);
    for (let i = 1; i < bars.length; i++) {
      const inDrive = min[i] >= p.open && min[i] < p.open + p.driveMin;
      const last = drives[drives.length - 1];
      if (inDrive && (!last || day[last.i0] !== day[i]))
        drives.push({
          i0: i,
          i1: i,
          d: 1,
          hi: bars[i].h,
          lo: bars[i].l,
          ok: false,
          why: '',
          endI: i,
        });
      else if (inDrive && last && day[last.i0] === day[i]) {
        last.i1 = i;
        last.hi = Math.max(last.hi, bars[i].h);
        last.lo = Math.min(last.lo, bars[i].l);
      }
      const cur = drives[drives.length - 1];
      if (cur && day[cur.i0] === day[i] && min[i] >= p.open && min[i] < p.end) {
        cur.endI = i;
        of[i] = drives.length - 1;
      }
    }
    for (const dv of drives) {
      const full = bars[dv.i1].t + step - bars[dv.i0].t >= p.driveMin * M - 1;
      const rng = dv.hi - dv.lo;
      const net = bars[dv.i1].c - bars[dv.i0].o;
      dv.d = net >= 0 ? 1 : -1;
      const a = atr[dv.i0 - 1];
      const big = rng >= p.driveAtr * a;
      const dirOk = rng > 0 && Math.abs(net) / rng >= p.dirness;
      dv.ok = full && big && dirOk;
      dv.why = !full ? 'incomplete drive window' : !big ? `drive ${x2(rng / a)}× ATR < ${p.driveAtr}` : !dirOk ? `drive not one-way (${x2(Math.abs(net) / rng)} < ${p.dirness})` : '';
      if (!dv.ok) continue;
      const top = dv.d === 1 ? dv.hi : dv.lo;
      for (let k = dv.i1 + 1; k <= dv.endI && min[k] < p.lastEntry; k++) {
        const b = bars[k];
        const depth = dv.d === 1 ? (top - b.l) / rng : (b.h - top) / rng;
        const cdepth = dv.d === 1 ? (top - b.c) / rng : (b.c - top) / rng;
        dv.ext = dv.ext === undefined ? (dv.d === 1 ? b.l : b.h) : dv.d === 1 ? Math.min(dv.ext, b.l) : Math.max(dv.ext, b.h);
        if (cdepth > p.zoneHi) {
          dv.failI = k;
          break;
        }
        if (dv.touchI === undefined) {
          if (depth >= p.zoneLo) dv.touchI = k;
          continue;
        }
        if (dv.d === 1 ? b.c > b.o && b.c > bars[k - 1].h : b.c < b.o && b.c < bars[k - 1].l) {
          dv.entryI = k;
          break;
        }
      }
    }
    const evalBar = (i: number): TmEval => {
      const n = of[i];
      const dv = n >= 0 ? drives[n] : undefined;
      const c: TmCheck[] = [];
      if (!dv || i < dv.i0) {
        c.push(ck(1, undefined, `Waiting for the open (${hm(p.open)} ${p.tz})`));
        return { dir: 0, stage: 0, checks: c };
      }
      if (i <= dv.i1 && bars[i].t + step - bars[dv.i0].t < p.driveMin * M) {
        c.push(ck(1, undefined, `Drive forming: ${f(dv.lo)}–${f(dv.hi)}`));
        return { dir: 0, stage: 0, checks: c };
      }
      const rng = dv.hi - dv.lo;
      c.push(ck(1, true, `Drive ${f(dv.lo)}–${f(dv.hi)} ${dv.d === 1 ? 'UP' : 'DOWN'}`));
      c.push(ck(2, dv.ok, dv.ok ? `Strong one-way drive (${x2(rng / atr[dv.i0 - 1])}× ATR)` : `${dv.why} → no trade today`));
      if (!dv.ok) return { dir: dv.d, stage: 1, checks: c };
      const failed = dv.failI !== undefined && dv.failI <= i;
      const touched = dv.touchI !== undefined && dv.touchI <= i;
      const z1 = dv.d === 1 ? dv.hi - p.zoneLo * rng : dv.lo + p.zoneLo * rng;
      const z2 = dv.d === 1 ? dv.hi - p.zoneHi * rng : dv.lo + p.zoneHi * rng;
      c.push(
        ck(
          3,
          failed ? false : touched ? true : undefined,
          failed ? `Pullback too deep (closed beyond ${f(z2)}) → no trade` : touched ? `Pulled back into ${f(Math.min(z1, z2))}–${f(Math.max(z1, z2))}` : `Waiting for a pullback to ${f(z1)}`,
        ),
      );
      const fired = dv.entryI === i;
      c.push(
        ck(
          4,
          failed ? undefined : fired || (dv.entryI !== undefined && dv.entryI < i) ? true : undefined,
          fired
            ? 'Trigger candle closed back in the drive direction'
            : dv.entryI !== undefined && dv.entryI < i
              ? 'Triggered earlier today'
              : `Waiting for a ${dv.d === 1 ? 'green close above' : 'red close below'} the previous candle`,
        ),
      );
      let signal: TmSignal | undefined;
      if (fired && allow(p.dirs, dv.d)) {
        const stop = dv.ext! - dv.d * 0.05 * rng;
        signal = {
          dir: dv.d,
          stop,
          target: bars[i].c + dv.d * p.rr * Math.abs(bars[i].c - stop),
          maxHold: 10_000,
          flatT: bars[i].t + (p.end - min[i]) * M - step,
          tag: 'Drive pullback',
        };
      }
      c.push(
        ck(
          5,
          signal ? true : undefined,
          signal ? `${dv.d === 1 ? 'BUY' : 'SELL'} ${f(bars[i].c)} · stop ${f(signal.stop)} · target ${f(signal.target!)} · flat ${hm(p.end)}` : `Entry at the close · ${p.rr}R · flat ${hm(p.end)}`,
        ),
      );
      return { dir: dv.d, stage: stageOf(c), checks: c, signal };
    };
    const draw = (t: TmTrade): TmDraw[] => {
      const dv = drives[of[t.i]];
      return dv
        ? [
            {
              k: 'box',
              i0: dv.i0,
              i1: dv.i1,
              p0: dv.hi,
              p1: dv.lo,
              tone: dv.d === 1 ? 'buy' : 'sell',
              label: 'Drive',
            },
          ]
        : [];
    };
    return { evalBar, draw };
  },
};

// ═════════════════ RANGE — Asian Box Fade ═════════════════
export interface AbfP {
  tz: string;
  aStart: number;
  aEnd: number;
  lastEntry: number;
  end: number;
  sweepMax: number;
  sizeLo: number;
  sizeHi: number;
  stopBuf: number;
  target: 'mid' | 'far';
  dirs: Dirs;
}
interface Box {
  i0: number;
  i1: number;
  hi: number;
  lo: number;
  ratio: number;
  endI: number;
  sig: Map<number, { d: 1 | -1; ext: number }>;
}
export const ABF: TmStrategy<AbfP> = {
  id: 'tm-abf',
  name: 'Asian Box Fade',
  style: 'Range trading',
  idea: 'The Asian session builds a quiet box; London’s first job is to run the stops just outside it. A sweep that travels only a little beyond the box and closes straight back inside is a stop-run, not a breakout: fade it back to the middle of the box. The box must be of normal size — a huge Asian range is news, a tiny one is no range at all.',
  rules: [
    'Asian box: the session’s high and low',
    'Normal-size box (vs the last 10 days)',
    'Sweep: London trades beyond the box by a little',
    'Rejected: the candle closes back inside the box',
    'Enter at the close · stop beyond the sweep · target the box middle',
  ],
  defaultTf: 15 * M,
  tfs: [5 * M, 15 * M],
  defaults: {
    tz: 'UTC',
    aStart: 0,
    aEnd: 420,
    lastEntry: 660,
    end: 960,
    sweepMax: 0.25,
    sizeLo: 0.5,
    sizeHi: 99,
    stopBuf: 0.1,
    target: 'far',
    dirs: 'both',
  },
  fields: [
    TZ_FIELD,
    {
      k: 'aStart',
      label: '1 · Asian box from (minutes; 0 = 00:00)',
      type: 'num',
      min: 0,
      max: 1439,
      step: 5,
    },
    {
      k: 'aEnd',
      label: '1 · Asian box until (minutes; 360 = 06:00)',
      type: 'num',
      min: 0,
      max: 1439,
      step: 5,
    },
    {
      k: 'sizeLo',
      label: '2 · Box at least (× 10-day average)',
      type: 'num',
      min: 0,
      max: 2,
      step: 0.05,
    },
    {
      k: 'sizeHi',
      label: '2 · Box at most (× 10-day average)',
      type: 'num',
      min: 0.5,
      max: 5,
      step: 0.05,
    },
    {
      k: 'sweepMax',
      label: '3 · Sweep at most (× the box)',
      type: 'num',
      min: 0.05,
      max: 2,
      step: 0.05,
    },
    {
      k: 'lastEntry',
      label: 'Last entry (minutes; 660 = 11:00)',
      type: 'num',
      min: 0,
      max: 1439,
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
      k: 'stopBuf',
      label: '5 · Stop beyond the sweep (× the box)',
      type: 'num',
      min: 0,
      max: 1,
      step: 0.05,
    },
    {
      k: 'target',
      label: '5 · Target',
      type: 'select',
      opts: [
        ['mid', 'Box middle'],
        ['far', 'Box far side'],
      ],
    },
    DIRS_FIELD,
  ],
  warm: () => 2,
  prepare: (bars, p, tf) => {
    const { min, day } = dayIndex(bars, p.tz);
    const boxes: Box[] = [];
    const of: number[] = new Array(bars.length).fill(-1);
    for (let i = 0; i < bars.length; i++) {
      const inA = min[i] >= p.aStart && min[i] < p.aEnd;
      const last = boxes[boxes.length - 1];
      if (inA && (!last || day[last.i0] !== day[i]))
        boxes.push({
          i0: i,
          i1: i,
          hi: bars[i].h,
          lo: bars[i].l,
          ratio: NaN,
          endI: i,
          sig: new Map(),
        });
      else if (inA && last && day[last.i0] === day[i]) {
        last.i1 = i;
        last.hi = Math.max(last.hi, bars[i].h);
        last.lo = Math.min(last.lo, bars[i].l);
      }
      const cur = boxes[boxes.length - 1];
      if (cur && day[cur.i0] === day[i] && min[i] >= p.aStart && min[i] < p.end) {
        cur.endI = i;
        of[i] = boxes.length - 1;
      }
    }
    boxes.forEach((bx, n) => {
      const prev = boxes.slice(Math.max(0, n - 10), n).map((x) => x.hi - x.lo);
      bx.ratio = prev.length >= 5 ? (bx.hi - bx.lo) / (prev.reduce((a, b) => a + b, 0) / prev.length) : NaN;
      const rng = bx.hi - bx.lo;
      let upExt = -Infinity;
      let dnExt = Infinity;
      let up = false;
      let dn = false;
      for (let k = bx.i1 + 1; k <= bx.endI && min[k] < p.lastEntry; k++) {
        const b = bars[k];
        if (b.h > bx.hi) upExt = Math.max(upExt, b.h);
        if (b.l < bx.lo) dnExt = Math.min(dnExt, b.l);
        if (!up && b.h > bx.hi && b.c < bx.hi && upExt - bx.hi <= p.sweepMax * rng) {
          up = true;
          bx.sig.set(k, { d: -1, ext: upExt });
        }
        if (!dn && b.l < bx.lo && b.c > bx.lo && bx.lo - dnExt <= p.sweepMax * rng) {
          dn = true;
          if (!bx.sig.has(k)) bx.sig.set(k, { d: 1, ext: dnExt });
        }
      }
    });
    const evalBar = (i: number): TmEval => {
      const n = of[i];
      const bx = n >= 0 ? boxes[n] : undefined;
      const c: TmCheck[] = [];
      if (!bx || i <= bx.i1) {
        c.push(ck(1, undefined, bx ? `Asian box forming: ${f(bx.lo)}–${f(bx.hi)}` : `Waiting for the Asian session (${hm(p.aStart)}–${hm(p.aEnd)} ${p.tz})`));
        return { dir: 0, stage: 0, checks: c };
      }
      c.push(ck(1, true, `Asian box ${f(bx.lo)}–${f(bx.hi)}`));
      const sizeOk = Number.isFinite(bx.ratio) && bx.ratio >= p.sizeLo && bx.ratio <= p.sizeHi;
      c.push(
        ck(
          2,
          Number.isFinite(bx.ratio) ? sizeOk : undefined,
          Number.isFinite(bx.ratio) ? `Box ${x2(bx.ratio)}× the 10-day average${sizeOk ? '' : ` (outside ${p.sizeLo}–${p.sizeHi}) → no trade`}` : 'Box size: needs 5 earlier days',
        ),
      );
      const s = bx.sig.get(i);
      const b = bars[i];
      const beyond = b.h > bx.hi || b.l < bx.lo;
      c.push(
        ck(
          3,
          !sizeOk ? undefined : s || beyond ? true : undefined,
          s
            ? `Swept the ${s.d === -1 ? 'high' : 'low'} by ${x2(Math.abs(s.ext - (s.d === -1 ? bx.hi : bx.lo)) / (bx.hi - bx.lo))}× the box`
            : beyond
              ? 'Trading beyond the box'
              : 'Waiting for a sweep beyond the box',
        ),
      );
      c.push(ck(4, !sizeOk || !(s || beyond) ? undefined : !!s, s ? 'Rejected: closed back inside the box' : beyond ? 'Not rejected (closed outside, or swept too far)' : 'Close back inside'));
      let signal: TmSignal | undefined;
      const rng = bx.hi - bx.lo;
      if (s && sizeOk && allow(p.dirs, s.d))
        signal = {
          dir: s.d,
          stop: s.ext - s.d * p.stopBuf * rng,
          target: p.target === 'mid' ? (bx.hi + bx.lo) / 2 : s.d === 1 ? bx.hi : bx.lo,
          maxHold: 10_000,
          flatT: bars[i].t + (p.end - min[i]) * M - stepOf(bars, tf),
          tag: 'Asian fade',
        };
      c.push(
        ck(
          5,
          signal ? true : undefined,
          signal
            ? `${signal.dir === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} · target ${f(signal.target!)}`
            : `Entry at the close · target the box ${p.target === 'mid' ? 'middle' : 'far side'}`,
        ),
      );
      return { dir: s?.d ?? 0, stage: stageOf(c), checks: c, signal };
    };
    const draw = (t: TmTrade): TmDraw[] => {
      const bx = boxes[of[t.i]];
      return bx
        ? [
            {
              k: 'box',
              i0: bx.i0,
              i1: bx.i1,
              p0: bx.hi,
              p1: bx.lo,
              tone: 'info',
              label: 'Asia',
            },
          ]
        : [];
    };
    return { evalBar, draw };
  },
};

// ═════════════════ SWING — Narrow-Range Trend Break ═════════════════
export interface NrbP {
  nr: number;
  emaLen: number;
  slopeN: number;
  rr: number;
  be: number;
  maxHold: number;
  dirs: Dirs;
}
export const NRB: TmStrategy<NrbP> = {
  id: 'tm-nrb',
  name: 'Narrow-Range Trend Break',
  style: 'Swing trading',
  idea: 'The narrowest candle of the last several is the market holding its breath. Inside a trend, the breath usually ends in the trend direction. Take the close beyond the narrow candle with the trend; the narrow candle’s other side is the stop, so the risk is as small as the market allows.',
  rules: [
    'Trend: close beyond the EMA, the EMA sloping the same way',
    'The previous candle is the narrowest of the last N',
    'This candle closes beyond it in the trend direction',
    'Enter at the close · stop at its other side · target in R',
  ],
  defaultTf: 4 * H,
  tfs: [H, 4 * H, D],
  defaults: {
    nr: 4,
    emaLen: 100,
    slopeN: 10,
    rr: 3,
    be: 0,
    maxHold: 60,
    dirs: 'both',
  },
  fields: [
    {
      k: 'emaLen',
      label: '1 · Trend EMA',
      type: 'num',
      min: 10,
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
      k: 'nr',
      label: '2 · Narrowest of the last (candles)',
      type: 'num',
      min: 3,
      max: 20,
      step: 1,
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
      k: 'be',
      label: '4 · Break-even after (R; 0 = off)',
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
  warm: (p) => p.emaLen + p.slopeN + p.nr + 1,
  prepare: (bars, p) => {
    const ema = emaOf(
      bars.map((b) => b.c),
      p.emaLen,
    );
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const d: 1 | -1 | 0 = b.c > ema[i] && ema[i] > ema[i - p.slopeN] ? 1 : b.c < ema[i] && ema[i] < ema[i - p.slopeN] ? -1 : 0;
      const c: TmCheck[] = [ck(1, d ? true : undefined, d ? `${d === 1 ? 'Up' : 'Down'}trend (EMA ${p.emaLen} ${d === 1 ? 'rising' : 'falling'})` : 'No trend')];
      if (!d) return { dir: 0, stage: 0, checks: c };
      const nb = bars[i - 1];
      const r = nb.h - nb.l;
      let narrow = r > 0;
      for (let k = i - p.nr; k < i - 1 && narrow; k++) narrow = bars[k].h - bars[k].l > r;
      c.push(ck(2, narrow ? true : undefined, narrow ? `Previous candle is the narrowest of ${p.nr} (${f(nb.l)}–${f(nb.h)})` : `Waiting for an NR${p.nr} candle`));
      const brk = narrow && (d === 1 ? b.c > nb.h : b.c < nb.l);
      c.push(ck(3, !narrow ? undefined : brk, brk ? `Closed ${d === 1 ? 'above' : 'below'} it` : `Did not close ${d === 1 ? 'above' : 'below'} ${f(d === 1 ? nb.h : nb.l)}`));
      let signal: TmSignal | undefined;
      if (brk && allow(p.dirs, d)) {
        const stop = d === 1 ? Math.min(nb.l, b.l) : Math.max(nb.h, b.h);
        signal = {
          dir: d,
          stop,
          target: b.c + d * p.rr * Math.abs(b.c - stop),
          maxHold: p.maxHold,
          be: p.be || undefined,
          tag: `NR${p.nr} break`,
        };
      }
      c.push(ck(4, signal ? true : undefined, signal ? `${d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} · target ${f(signal.target!)}` : `Entry at the close · ${p.rr}R`));
      return { dir: d, stage: stageOf(c), checks: c, signal };
    };
    const draw = (t: TmTrade): TmDraw[] => [
      {
        k: 'box',
        i0: t.i - 1,
        i1: t.i - 1,
        p0: bars[t.i - 1].h,
        p1: bars[t.i - 1].l,
        tone: 'key',
        label: `NR${p.nr}`,
      },
    ];
    return {
      evalBar,
      draw,
      plots: [{ name: `EMA ${p.emaLen}`, values: ema, color: '#ffffff' }],
    };
  },
};

// ═════════════════ POSITION — Triple-Horizon Momentum ═════════════════
export interface ThmP {
  l1: number;
  l2: number;
  l3: number;
  exitVote: number;
  atrLen: number;
  stopAtr: number;
  maxHold: number;
  dirs: Dirs;
}
export const THM: TmStrategy<ThmP> = {
  id: 'tm-thm',
  name: 'Triple-Horizon Momentum',
  style: 'Position trading',
  idea: 'Time-series momentum — markets that have risen tend to keep rising — is one of the most persistent effects ever measured, but a single lookback whipsaws. Here three horizons vote (about 1, 3 and 6 months of daily bars). Enter only when all three agree, stay while the vote holds, leave when it turns.',
  rules: ['Short horizon return', 'Medium horizon return', 'Long horizon return', 'All three agree (a fresh vote)', 'Enter at the close · stop in ATR · exit when the vote turns'],
  defaultTf: D,
  tfs: [4 * H, D],
  defaults: {
    l1: 10,
    l2: 60,
    l3: 120,
    exitVote: 1,
    atrLen: 20,
    stopAtr: 5,
    maxHold: 2000,
    dirs: 'both',
  },
  fields: [
    {
      k: 'l1',
      label: '1 · Short horizon (bars)',
      type: 'num',
      min: 5,
      max: 100,
      step: 1,
    },
    {
      k: 'l2',
      label: '2 · Medium horizon (bars)',
      type: 'num',
      min: 20,
      max: 250,
      step: 1,
    },
    {
      k: 'l3',
      label: '3 · Long horizon (bars)',
      type: 'num',
      min: 40,
      max: 500,
      step: 1,
    },
    {
      k: 'exitVote',
      label: '5 · Exit when the vote (the trade’s way) is at most',
      type: 'num',
      min: -3,
      max: 2,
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
      label: '5 · Stop (× ATR)',
      type: 'num',
      min: 1,
      max: 15,
      step: 0.5,
    },
    {
      k: 'maxHold',
      label: 'Close after (bars)',
      type: 'num',
      min: 10,
      max: 10000,
      step: 10,
    },
    DIRS_FIELD,
  ],
  warm: (p) => Math.max(p.l1, p.l2, p.l3) + 2,
  prepare: (bars, p) => {
    const atr = atrOf(bars, p.atrLen);
    const L = Math.max(p.l1, p.l2, p.l3);
    const vote = bars.map((b, i) => (i < L ? NaN : Math.sign(b.c - bars[i - p.l1].c) + Math.sign(b.c - bars[i - p.l2].c) + Math.sign(b.c - bars[i - p.l3].c)));
    // Exit lines: for a long, a line far above the close when the vote turns (so the close is "through" it); mirrored.
    const exLong = vote.map((v, i) => (v <= p.exitVote ? bars[i].c * 10 : NaN));
    const exShort = vote.map((v) => (-v <= p.exitVote ? 0 : NaN));
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const ls = [p.l1, p.l2, p.l3];
      const c: TmCheck[] = ls.map((l, k) => {
        const x = Math.sign(b.c - bars[i - l].c);
        return ck(k + 1, true, `${l}-bar return ${x > 0 ? 'UP' : x < 0 ? 'DOWN' : 'flat'} (${((b.c / bars[i - l].c - 1) * 100).toFixed(1)} %)`);
      });
      const v = vote[i];
      const d: 1 | -1 | 0 = v === 3 ? 1 : v === -3 ? -1 : 0;
      const fresh = d !== 0 && Math.abs(vote[i - 1]) !== 3;
      c.push(ck(4, d ? true : undefined, d ? `All three ${d === 1 ? 'UP' : 'DOWN'}${fresh ? ' — fresh vote' : ' (agreed earlier)'}` : `Vote ${v > 0 ? '+' : ''}${v}: waiting for ±3`));
      let signal: TmSignal | undefined;
      if (d && fresh && allow(p.dirs, d))
        signal = {
          dir: d,
          stop: b.c - d * p.stopAtr * atr[i],
          maxHold: p.maxHold,
          exitLine: d === 1 ? exLong : exShort,
          tag: 'Momentum vote',
        };
      c.push(
        ck(
          5,
          signal ? true : undefined,
          signal ? `${d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(signal.stop)} · exit when the vote is ≤ ${p.exitVote}` : `Stop ${p.stopAtr} ATR · exit when the vote turns`,
        ),
      );
      return {
        dir: d || (v > 0 ? 1 : v < 0 ? -1 : 0),
        stage: stageOf(c),
        checks: c,
        signal,
      };
    };
    return { evalBar };
  },
};

// ═════════════════ SWING — Stop-Run Reversal ═════════════════
export interface SrrP {
  look: number;
  emaLen: number;
  atrLen: number;
  stretch: number;
  wick: number;
  stopAtr: number;
  minRR: number;
  maxHold: number;
  dirs: Dirs;
}
export const SRR: TmStrategy<SrrP> = {
  id: 'tm-srr',
  name: 'Stop-Run Reversal',
  style: 'Swing trading',
  idea: 'An over-stretched move that pokes to a new multi-bar extreme triggers every breakout stop above it. When that candle cannot hold the level — it closes back inside the old extreme with a long wick — the breakout traders are trapped and the stretch snaps back to the average.',
  rules: [
    'Stretched: price far from its average (in ATR)',
    'Stop run: a new N-bar extreme',
    'Trapped: closes back inside with a long wick',
    'Room: the average is far enough for the minimum R:R',
    'Enter at the close · stop beyond the wick · target the average',
  ],
  defaultTf: 4 * H,
  tfs: [H, 4 * H, D],
  defaults: {
    look: 50,
    emaLen: 20,
    atrLen: 14,
    stretch: 2,
    wick: 0.35,
    stopAtr: 0.6,
    minRR: 2,
    maxHold: 40,
    dirs: 'both',
  },
  fields: [
    {
      k: 'emaLen',
      label: '1 · Average (EMA)',
      type: 'num',
      min: 5,
      max: 200,
      step: 1,
    },
    {
      k: 'stretch',
      label: '1 · Stretched at least (× ATR from the EMA)',
      type: 'num',
      min: 0.5,
      max: 8,
      step: 0.25,
    },
    {
      k: 'look',
      label: '2 · New extreme of (bars)',
      type: 'num',
      min: 5,
      max: 200,
      step: 1,
    },
    {
      k: 'wick',
      label: '3 · Wick at least (× range)',
      type: 'num',
      min: 0.1,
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
      label: '4 · Min R:R to the average',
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
  warm: (p) => Math.max(p.look, p.emaLen, p.atrLen) + 2,
  prepare: (bars, p) => {
    const ema = emaOf(
      bars.map((b) => b.c),
      p.emaLen,
    );
    const atr = atrOf(bars, p.atrLen);
    const evalBar = (i: number): TmEval => {
      const b = bars[i];
      const up = (b.h - ema[i]) / atr[i];
      const dn = (ema[i] - b.l) / atr[i];
      const d: 1 | -1 | 0 = up >= p.stretch ? -1 : dn >= p.stretch ? 1 : 0; // the fade direction
      const c: TmCheck[] = [
        ck(1, d ? true : undefined, d ? `Stretched ${x2(d === -1 ? up : dn)} ATR ${d === -1 ? 'above' : 'below'} the EMA` : `Not stretched (${x2(Math.max(up, dn))} < ${p.stretch} ATR)`),
      ];
      if (!d) return { dir: 0, stage: 0, checks: c };
      const ph = priorHigh(bars, i, p.look);
      const pl = priorLow(bars, i, p.look);
      const run = d === -1 ? b.h > ph : b.l < pl;
      c.push(ck(2, run ? true : undefined, run ? `New ${p.look}-bar ${d === -1 ? 'high' : 'low'} (old ${f(d === -1 ? ph : pl)})` : `Waiting for a new ${p.look}-bar ${d === -1 ? 'high' : 'low'}`));
      const rng = b.h - b.l;
      const wk = d === -1 ? b.h - Math.max(b.o, b.c) : Math.min(b.o, b.c) - b.l;
      const trapped = run && (d === -1 ? b.c < ph : b.c > pl) && rng > 0 && wk / rng >= p.wick;
      c.push(
        ck(
          3,
          !run ? undefined : trapped,
          trapped ? `Trapped: closed back ${d === -1 ? 'below' : 'above'} ${f(d === -1 ? ph : pl)}, wick ${Math.round((wk / rng) * 100)} %` : 'Held the new extreme (no trap)',
        ),
      );
      const stop = d === -1 ? b.h + p.stopAtr * atr[i] : b.l - p.stopAtr * atr[i];
      const room = (ema[i] - b.c) * d >= p.minRR * Math.abs(b.c - stop);
      c.push(ck(4, !trapped ? undefined : room, trapped ? `EMA ${f(ema[i])} is ${x2(((ema[i] - b.c) * d) / Math.abs(b.c - stop))}R away (need ${p.minRR})` : `Room to the EMA ≥ ${p.minRR}R`));
      let signal: TmSignal | undefined;
      if (trapped && room && allow(p.dirs, d))
        signal = {
          dir: d,
          stop,
          target: ema[i],
          maxHold: p.maxHold,
          tag: 'Stop-run reversal',
        };
      c.push(ck(5, signal ? true : undefined, signal ? `${d === 1 ? 'BUY' : 'SELL'} ${f(b.c)} · stop ${f(stop)} · target the EMA ${f(ema[i])}` : 'Entry at the close · target the EMA'));
      return { dir: d, stage: stageOf(c), checks: c, signal };
    };
    return {
      evalBar,
      plots: [{ name: `EMA ${p.emaLen}`, values: ema, color: '#ffb74d' }],
    };
  },
};

// ═════════════════ DAY — Intraday Momentum Carry ═════════════════
export interface ImcP {
  tz: string;
  mStart: number;
  mEnd: number;
  exit: number;
  minMove: number;
  closeNear: number;
  stopFrac: number;
  dirs: Dirs;
}
export const IMC: TmStrategy<ImcP> = {
  id: 'tm-imc',
  name: 'Intraday Momentum Carry',
  style: 'Day trading',
  idea: 'The morning’s move predicts the afternoon’s: when London pushes hard in one direction and ends the morning near its extreme, New York tends to carry it on as late participants and hedgers trade the same way. Enter at the end of the morning, hold into the US afternoon, never overnight.',
  rules: [
    'Morning window complete',
    'Big morning move (vs the 10-day average daily range)',
    'Morning ends near its extreme',
    'Enter at the close · stop a part of the morning range · flat in the afternoon',
  ],
  defaultTf: 15 * M,
  tfs: [15 * M, 30 * M, H],
  defaults: {
    tz: 'UTC',
    mStart: 420,
    mEnd: 780,
    exit: 1200,
    minMove: 0.2,
    closeNear: 0.5,
    stopFrac: 1,
    dirs: 'both',
  },
  fields: [
    TZ_FIELD,
    {
      k: 'mStart',
      label: '1 · Morning from (minutes; 420 = 07:00)',
      type: 'num',
      min: 0,
      max: 1439,
      step: 15,
    },
    {
      k: 'mEnd',
      label: '1 · Morning until (minutes; 780 = 13:00)',
      type: 'num',
      min: 0,
      max: 1439,
      step: 15,
    },
    {
      k: 'minMove',
      label: '2 · Move at least (× 10-day average daily range)',
      type: 'num',
      min: 0.05,
      max: 2,
      step: 0.05,
    },
    {
      k: 'closeNear',
      label: '3 · Net move ÷ morning range at least',
      type: 'num',
      min: 0.2,
      max: 1,
      step: 0.05,
    },
    {
      k: 'stopFrac',
      label: '4 · Stop (× the morning range)',
      type: 'num',
      min: 0.1,
      max: 1.5,
      step: 0.05,
    },
    {
      k: 'exit',
      label: '4 · Flat at (minutes; 1200 = 20:00)',
      type: 'num',
      min: 0,
      max: 1439,
      step: 15,
    },
    DIRS_FIELD,
  ],
  warm: () => 2,
  prepare: (bars, p, tf) => {
    const stepMin = stepOf(bars, tf) / M;
    const { min, day } = dayIndex(bars, p.tz);
    const nDays = (day[day.length - 1] ?? -1) + 1;
    const dHi = new Array<number>(nDays).fill(-Infinity);
    const dLo = new Array<number>(nDays).fill(Infinity);
    const m0 = new Array<number>(nDays).fill(-1);
    const mLast = new Array<number>(nDays).fill(-1);
    for (let i = 0; i < bars.length; i++) {
      const dn = day[i];
      dHi[dn] = Math.max(dHi[dn], bars[i].h);
      dLo[dn] = Math.min(dLo[dn], bars[i].l);
      if (min[i] >= p.mStart && min[i] < p.mEnd) {
        if (m0[dn] < 0) m0[dn] = i;
        mLast[dn] = i;
      }
    }
    const avgRange = (dn: number) => {
      const r: number[] = [];
      for (let k = Math.max(0, dn - 10); k < dn; k++) if (Number.isFinite(dHi[k] - dLo[k])) r.push(dHi[k] - dLo[k]);
      return r.length >= 5 ? r.reduce((a, b) => a + b, 0) / r.length : NaN;
    };
    const evalBar = (i: number): TmEval => {
      const dn = day[i];
      const c: TmCheck[] = [];
      const s = m0[dn];
      if (s < 0 || i < s) {
        c.push(ck(1, undefined, `Waiting for the morning (${hm(p.mStart)}–${hm(p.mEnd)} ${p.tz})`));
        return { dir: 0, stage: 0, checks: c };
      }
      // Morning so far (bars s..min(i, last morning bar)) — only closed bars up to i.
      const upto = Math.min(i, mLast[dn]);
      let hi = -Infinity;
      let lo = Infinity;
      for (let k = s; k <= upto; k++) {
        hi = Math.max(hi, bars[k].h);
        lo = Math.min(lo, bars[k].l);
      }
      const isEnd = i <= mLast[dn] && min[i] + stepMin >= p.mEnd;
      const done = isEnd || min[i] >= p.mEnd;
      const net = bars[upto].c - bars[s].o;
      const d: 1 | -1 = net >= 0 ? 1 : -1;
      c.push(ck(1, done ? true : undefined, done ? `Morning ${f(lo)}–${f(hi)}, net ${net >= 0 ? '+' : ''}${f(net)}` : `Morning in progress: ${f(lo)}–${f(hi)}`));
      const avg = avgRange(dn);
      const big = Number.isFinite(avg) && Math.abs(net) >= p.minMove * avg;
      c.push(ck(2, !done ? undefined : Number.isFinite(avg) ? big : undefined, Number.isFinite(avg) ? `Move ${x2(Math.abs(net) / avg)}× the average day (need ${p.minMove})` : 'Needs 5 earlier days'));
      const near = hi > lo && Math.abs(net) / (hi - lo) >= p.closeNear;
      c.push(ck(3, !(done && big) ? undefined : near, `Net ÷ range ${x2(Math.abs(net) / Math.max(hi - lo, 1e-12))} (need ${p.closeNear})`));
      let signal: TmSignal | undefined;
      if (isEnd && big && near && allow(p.dirs, d) && p.exit > p.mEnd)
        signal = {
          dir: d,
          stop: bars[i].c - d * p.stopFrac * (hi - lo),
          maxHold: 10_000,
          flatT: bars[i].t + (p.exit - min[i]) * M - stepMin * M,
          tag: 'Momentum carry',
        };
      c.push(
        ck(
          4,
          signal ? true : undefined,
          signal ? `${d === 1 ? 'BUY' : 'SELL'} ${f(bars[i].c)} · stop ${f(signal.stop)} · flat ${hm(p.exit)}` : done ? 'No carry today' : `Entry at ${hm(p.mEnd)} · flat ${hm(p.exit)}`,
        ),
      );
      return { dir: done ? d : 0, stage: stageOf(c), checks: c, signal };
    };
    return { evalBar };
  },
};

// ═════════════════ NEWS — Shock Fade ═════════════════
export interface SfdP {
  atrLen: number;
  shock: number;
  body: number;
  wait: number;
  fade: number;
  stopBuf: number;
  maxHold: number;
  dirs: Dirs;
}
export const SFD: TmStrategy<SfdP> = {
  id: 'tm-sfd',
  name: 'Shock Fade',
  style: 'News trading',
  idea: 'The mirror of Shock Second Leg. When a release spikes price and the market gives most of it straight back, the first reaction was wrong (or was only stops). Once a close has retraced the fade fraction of the spike, sell (buy) for the full round trip to where the spike began.',
  rules: [
    'News shock: a candle ≥ shock × ATR with a large body',
    'Rejected: a close gives back at least the fade fraction',
    'In time: within the wait window',
    'Enter at the close · stop beyond the spike · target its origin',
  ],
  defaultTf: 5 * M,
  tfs: [M, 5 * M, 15 * M, H, 4 * H],
  defaults: {
    atrLen: 50,
    shock: 3,
    body: 0.6,
    wait: 3,
    fade: 0.786,
    stopBuf: 0.3,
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
      k: 'fade',
      label: '2 · Given back at least (× the shock)',
      type: 'num',
      min: 0.3,
      max: 1,
      step: 0.01,
    },
    {
      k: 'wait',
      label: '3 · Within (candles)',
      type: 'num',
      min: 1,
      max: 100,
      step: 1,
    },
    {
      k: 'stopBuf',
      label: '4 · Stop beyond the spike (× its range)',
      type: 'num',
      min: 0,
      max: 1,
      step: 0.05,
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
    type Sh = {
      s: number;
      d: 1 | -1;
      hi: number;
      lo: number;
      o: number;
      fadeI?: number;
      ext: number;
    };
    const shocks: Sh[] = [];
    const latest: number[] = new Array(bars.length).fill(-1);
    let cur = -1;
    for (let i = 1; i < bars.length; i++) {
      const b = bars[i];
      const r = b.h - b.l;
      if (i > p.atrLen && r >= p.shock * atr[i - 1] && Math.abs(b.c - b.o) >= p.body * r) {
        shocks.push({
          s: i,
          d: b.c > b.o ? 1 : -1,
          hi: b.h,
          lo: b.l,
          o: b.o,
          ext: b.c > b.o ? b.h : b.l,
        });
        cur = shocks.length - 1;
      } else if (cur >= 0) {
        const s = shocks[cur];
        if (s.fadeI === undefined && i - s.s <= p.wait) {
          s.ext = s.d === 1 ? Math.max(s.ext, b.h) : Math.min(s.ext, b.l);
          const back = s.d === 1 ? (s.hi - b.c) / (s.hi - s.lo) : (b.c - s.lo) / (s.hi - s.lo);
          if (back >= p.fade) s.fadeI = i;
        }
      }
      latest[i] = cur;
    }
    // The stop uses the extreme reached up to the fade bar (all closed by then).
    const extAt = new Map<number, number>();
    for (const s of shocks) {
      if (s.fadeI === undefined) continue;
      let e = s.d === 1 ? s.hi : s.lo;
      for (let k = s.s; k <= s.fadeI; k++) e = s.d === 1 ? Math.max(e, bars[k].h) : Math.min(e, bars[k].l);
      extAt.set(s.s, e);
    }
    const evalBar = (i: number): TmEval => {
      const n = latest[i];
      const s = n >= 0 ? shocks[n] : undefined;
      const c: TmCheck[] = [];
      if (!s || (i - s.s > p.wait && (s.fadeI === undefined || s.fadeI < i - p.wait))) {
        c.push(ck(1, undefined, `Waiting for a news shock (≥ ${p.shock}× ATR)`));
        return { dir: 0, stage: 0, checks: c };
      }
      const rng = s.hi - s.lo;
      c.push(ck(1, true, `Shock ${s.d === 1 ? 'UP' : 'DOWN'} ${i - s.s} candles ago (${x2(rng / atr[s.s - 1])}× ATR)`));
      const faded = s.fadeI !== undefined && s.fadeI <= i;
      const lvl = s.d === 1 ? s.hi - p.fade * rng : s.lo + p.fade * rng;
      c.push(ck(2, faded ? true : undefined, faded ? `Gave back ≥ ${Math.round(p.fade * 100)} % (closed beyond ${f(lvl)})` : `Waiting for a close beyond ${f(lvl)}`));
      c.push(
        ck(3, faded ? true : i - s.s >= p.wait ? false : undefined, faded ? `Within ${s.fadeI! - s.s} candles` : i - s.s >= p.wait ? 'Too late: it held its gains' : `${i - s.s}/${p.wait} candles`),
      );
      const fd = -s.d as 1 | -1;
      let signal: TmSignal | undefined;
      if (s.fadeI === i && allow(p.dirs, fd))
        signal = {
          dir: fd,
          stop: extAt.get(s.s)! + s.d * p.stopBuf * rng,
          target: s.o,
          maxHold: p.maxHold,
          tag: 'Shock fade',
        };
      c.push(
        ck(
          4,
          signal ? true : undefined,
          signal ? `${fd === 1 ? 'BUY' : 'SELL'} ${f(bars[i].c)} · stop ${f(signal.stop)} · target the origin ${f(s.o)}` : 'Entry at the close · target the spike’s origin',
        ),
      );
      return { dir: faded ? fd : s.d, stage: stageOf(c), checks: c, signal };
    };
    const draw = (t: TmTrade): TmDraw[] => {
      const s = shocks[latest[t.i]];
      return s
        ? [
            {
              k: 'box',
              i0: s.s,
              i1: s.s,
              p0: s.hi,
              p1: s.lo,
              tone: s.d === 1 ? 'buy' : 'sell',
              label: 'Shock',
            },
            {
              k: 'line',
              i0: s.s,
              i1: t.exitI ?? t.i,
              p: s.o,
              tone: 'key',
              label: 'Origin',
              dash: true,
            },
          ]
        : [];
    };
    return { evalBar, draw };
  },
};

// ═════════════════ SCALPING — Momentum Ignition Scalp ═════════════════
export interface MisP {
  n: number;
  closePct: number;
  quietN: number;
  quietMax: number;
  atrLen: number;
  rr: number;
  maxHold: number;
  dirs: Dirs;
}
export const MIS: TmStrategy<MisP> = {
  id: 'tm-mis',
  name: 'Momentum Ignition Scalp',
  style: 'Scalping',
  idea: 'After a quiet stretch, a burst of consecutive candles in one direction, each closing near its extreme, is a large participant working an order — and orders that size rarely finish in three candles. Join the burst at its close, stop beyond where the burst began, take a quick R.',
  rules: ['Quiet tape: the candles before were small', 'Ignition: N candles in a row the same direction', 'Each closes near its extreme', 'Enter at the close · stop beyond the burst · target in R'],
  defaultTf: 5 * M,
  tfs: [M, 5 * M, 15 * M, H, 4 * H],
  defaults: {
    n: 4,
    closePct: 0.9,
    quietN: 20,
    quietMax: 1.2,
    atrLen: 100,
    rr: 2,
    maxHold: 12,
    dirs: 'both',
  },
  fields: [
    {
      k: 'quietN',
      label: '1 · Quiet candles before',
      type: 'num',
      min: 5,
      max: 200,
      step: 1,
    },
    {
      k: 'quietMax',
      label: '1 · Quiet: average range at most (× ATR)',
      type: 'num',
      min: 0.2,
      max: 2,
      step: 0.05,
    },
    {
      k: 'n',
      label: '2 · Burst candles in a row',
      type: 'num',
      min: 2,
      max: 8,
      step: 1,
    },
    {
      k: 'closePct',
      label: '3 · Each closes in the top (fraction of its range)',
      type: 'num',
      min: 0.5,
      max: 1,
      step: 0.05,
    },
    {
      k: 'atrLen',
      label: 'ATR length',
      type: 'num',
      min: 10,
      max: 500,
      step: 1,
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
  warm: (p) => p.atrLen + p.quietN + p.n + 1,
  prepare: (bars, p) => {
    const atr = atrOf(bars, p.atrLen);
    const evalBar = (i: number): TmEval => {
      const s0 = i - p.n + 1;
      let avg = 0;
      for (let k = s0 - p.quietN; k < s0; k++) avg += bars[k].h - bars[k].l;
      avg /= p.quietN * atr[s0 - 1];
      const quiet = avg <= p.quietMax;
      const c: TmCheck[] = [ck(1, quiet ? true : undefined, `Quiet: ${p.quietN} candles at ${x2(avg)}× ATR (≤ ${p.quietMax})`)];
      const d: 1 | -1 | 0 = bars[i].c > bars[i].o ? 1 : bars[i].c < bars[i].o ? -1 : 0;
      let same = d !== 0;
      let strong = d !== 0;
      for (let k = s0; k <= i; k++) {
        const b = bars[k];
        same &&= (b.c - b.o) * d > 0;
        const r = b.h - b.l;
        strong &&= r > 0 && (d === 1 ? (b.c - b.l) / r : (b.h - b.c) / r) >= p.closePct;
      }
      c.push(ck(2, !quiet ? undefined : same ? true : undefined, same ? `${p.n} ${d === 1 ? 'green' : 'red'} candles in a row` : `Waiting for ${p.n} same-colour candles`));
      c.push(ck(3, !(quiet && same) ? undefined : strong, strong ? 'Each closed near its extreme' : 'Not all closed near their extreme'));
      let signal: TmSignal | undefined;
      if (quiet && same && strong && d && allow(p.dirs, d)) {
        const stop = d === 1 ? bars[s0].l : bars[s0].h;
        signal = {
          dir: d,
          stop,
          target: bars[i].c + d * p.rr * Math.abs(bars[i].c - stop),
          maxHold: p.maxHold,
          tag: 'Ignition',
        };
      }
      c.push(ck(4, signal ? true : undefined, signal ? `${d === 1 ? 'BUY' : 'SELL'} ${f(bars[i].c)} · stop ${f(signal.stop)} · target ${f(signal.target!)}` : `Entry at the close · ${p.rr}R`));
      return { dir: d, stage: stageOf(c), checks: c, signal };
    };
    const draw = (t: TmTrade): TmDraw[] => {
      let hi = -Infinity;
      let lo = Infinity;
      for (let k = t.i - p.n + 1; k <= t.i; k++) {
        hi = Math.max(hi, bars[k].h);
        lo = Math.min(lo, bars[k].l);
      }
      return [
        {
          k: 'box',
          i0: t.i - p.n + 1,
          i1: t.i,
          p0: hi,
          p1: lo,
          tone: t.dir === 1 ? 'buy' : 'sell',
          label: 'Ignition',
        },
      ];
    };
    return { evalBar, draw };
  },
};

export const TM_STRATEGIES_2 = [ODP, ABF, NRB, THM, SRR, IMC, SFD, MIS];
