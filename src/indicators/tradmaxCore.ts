/**
 * TradMax core: the indicators, the trade simulator and the strategy interface shared by the TradMax strategies
 * (src/indicators/tradmaxStrategies.ts), the TradMax tab (src/ui/tradmaxMount.ts) and the Report.
 *
 * Every strategy evaluates its rules bar by bar from closed candles only (`evalBar(i)` sees bars 0..i). The same
 * evaluation drives the signals, the rules checker and the scanner, so what the checker shows is exactly what trades.
 * Entries fill at the signal bar's close; stops / targets / trails are managed from the next bar on real prices, stop
 * first when both sit inside one candle, a gap through the stop fills at the open. One position at a time.
 */
export interface TmBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type TmStyle = 'Scalping' | 'Day trading' | 'Swing trading' | 'Position trading' | 'Trend trading' | 'Range trading' | 'News trading' | 'Algorithmic';

export interface TmSignal {
  dir: 1 | -1;
  stop: number;
  /** Fixed target (none = exits by trail / exit line / time only). */
  target?: number;
  /** Close after this many bars. */
  maxHold: number;
  /** Move the stop to the entry once the trade has run this many R in favour (0 / undefined = off). */
  be?: number;
  /** Chandelier trail: stop = best extreme since entry ∓ mult × atr[j] (only ever tightens). */
  trail?: { mult: number; atr: readonly number[] };
  /** Exit at the close when the close crosses this line against the trade (e.g. a channel or an average). */
  exitLine?: readonly number[];
  /** Take profit at the close when the close crosses this line in favour (e.g. the previous candle's high). */
  takeLine?: readonly number[];
  /** Exit at the close of this bar at the latest (session end). */
  flatI?: number;
  /** Exit at the close of the first bar that opens at or after this time (session end, known at entry). */
  flatT?: number;
  /** Short label of the setup (shown on the chart and in the scanner). */
  tag: string;
}

export interface TmTrade {
  dir: 1 | -1;
  /** Signal / fill bar. */
  i: number;
  entry: number;
  /** The initial stop (risk = |entry − stop|) and the target if any. */
  stop: number;
  target?: number;
  tag: string;
  exitI?: number;
  exit?: number;
  r?: number;
  how?: 'target' | 'stop' | 'trail' | 'be' | 'line' | 'time' | 'session';
}

export interface TmCheck {
  /** ✓ met · … waiting · ✗ failed (why). */
  mark: '✓' | '…' | '✗';
  text: string;
}

export interface TmEval {
  /** The side the rules point at on this bar (0 = none yet). */
  dir: 1 | -1 | 0;
  /** How many of the strategy's steps are met (for the scanner's sort and Show filter). */
  stage: number;
  checks: TmCheck[];
  signal?: TmSignal;
}

export type TmField =
  | {
      k: string;
      label: string;
      type: 'num';
      min: number;
      max: number;
      step: number;
    }
  | {
      k: string;
      label: string;
      type: 'select';
      opts: Array<[string | number, string]>;
    }
  | { k: string; label: string; type: 'bool' };

/** A chart drawing of a strategy's setup (bar-index anchored on the strategy's bars). */
export type TmDraw =
  | {
      k: 'box';
      i0: number;
      i1: number;
      p0: number;
      p1: number;
      tone: 'info' | 'key' | 'buy' | 'sell';
      label?: string;
    }
  | {
      k: 'line';
      i0: number;
      i1: number;
      p: number;
      tone: 'info' | 'key' | 'buy' | 'sell';
      label?: string;
      dash?: boolean;
    };

export interface TmPrepared {
  evalBar: (i: number) => TmEval;
  /** Lines plotted under the strategy (e.g. an average or bands), by name. */
  plots?: Array<{
    name: string;
    values: readonly number[];
    color: string;
    dash?: boolean;
  }>;
  /** Drawings of the setup behind a trade. */
  draw?: (t: TmTrade) => TmDraw[];
}

export interface TmStrategy<P extends object = Record<string, number | string | boolean>> {
  id: string;
  name: string;
  style: TmStyle;
  /** What the edge is, in one paragraph (shown in the tab). */
  idea: string;
  /** The rules in order (the checker's steps). */
  rules: string[];
  defaultTf: number;
  /** Timeframes it is built for (ms). */
  tfs: number[];
  defaults: P;
  fields: TmField[];
  /** Bars needed before the first signal. */
  warm: (p: P) => number;
  prepare: (bars: readonly TmBar[], p: P, tf: number) => TmPrepared;
}

export interface TmResult {
  trades: TmTrade[];
  prep: TmPrepared;
}

// ── Indicators (all causal: value i uses bars 0..i) ──

export function emaOf(src: readonly number[], len: number): number[] {
  const a = 2 / (len + 1);
  const out: number[] = new Array(src.length);
  let e = NaN;
  for (let i = 0; i < src.length; i++) {
    e = i === 0 || !Number.isFinite(e) ? src[i] : a * src[i] + (1 - a) * e;
    out[i] = e;
  }
  return out;
}
export function smaOf(src: readonly number[], len: number): number[] {
  const out: number[] = new Array(src.length).fill(NaN);
  let s = 0;
  for (let i = 0; i < src.length; i++) {
    s += src[i];
    if (i >= len) s -= src[i - len];
    if (i >= len - 1) out[i] = s / len;
  }
  return out;
}
export function stdevOf(src: readonly number[], len: number): number[] {
  const out: number[] = new Array(src.length).fill(NaN);
  for (let i = len - 1; i < src.length; i++) {
    let m = 0;
    for (let k = i - len + 1; k <= i; k++) m += src[k];
    m /= len;
    let v = 0;
    for (let k = i - len + 1; k <= i; k++) v += (src[k] - m) ** 2;
    out[i] = Math.sqrt(v / len);
  }
  return out;
}
/** Wilder ATR. */
export function atrOf(bars: readonly TmBar[], len: number): number[] {
  const out: number[] = new Array(bars.length);
  let a = NaN;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const tr = i ? Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c)) : b.h - b.l;
    a = i === 0 ? tr : i < len ? (a * i + tr) / (i + 1) : (a * (len - 1) + tr) / len;
    out[i] = a;
  }
  return out;
}
/** Kaufman efficiency ratio: |net move| / path length over `len` bars (1 = a straight line, 0 = noise). */
export function erOf(close: readonly number[], len: number): number[] {
  const out: number[] = new Array(close.length).fill(NaN);
  for (let i = len; i < close.length; i++) {
    let path = 0;
    for (let k = i - len + 1; k <= i; k++) path += Math.abs(close[k] - close[k - 1]);
    out[i] = path > 0 ? Math.abs(close[i] - close[i - len]) / path : 0;
  }
  return out;
}
/** Kaufman adaptive moving average. */
export function kamaOf(close: readonly number[], erLen: number, fast: number, slow: number): number[] {
  const er = erOf(close, erLen);
  const f = 2 / (fast + 1);
  const s = 2 / (slow + 1);
  const out: number[] = new Array(close.length);
  let k = close[0];
  for (let i = 0; i < close.length; i++) {
    if (i > 0) {
      const sc = (Number.isFinite(er[i]) ? er[i] : 0) * (f - s) + s;
      k = k + sc * sc * (close[i] - k);
    }
    out[i] = k;
  }
  return out;
}
/** Highest high / lowest low of the `len` bars before i (i excluded). */
export function priorHigh(bars: readonly TmBar[], i: number, len: number): number {
  let h = -Infinity;
  for (let k = Math.max(0, i - len); k < i; k++) h = Math.max(h, bars[k].h);
  return h;
}
export function priorLow(bars: readonly TmBar[], i: number, len: number): number {
  let l = Infinity;
  for (let k = Math.max(0, i - len); k < i; k++) l = Math.min(l, bars[k].l);
  return l;
}
/** Minutes after midnight of `t` in a timezone ('UTC' or an IANA name). */
const fmts = new Map<string, Intl.DateTimeFormat>();
export function minuteOfDay(t: number, tz: string): { day: string; min: number } {
  if (tz === 'UTC') {
    const d = new Date(t);
    return {
      day: d.toISOString().slice(0, 10),
      min: d.getUTCHours() * 60 + d.getUTCMinutes(),
    };
  }
  let f = fmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    fmts.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(t).map((x) => [x.type, x.value]));
  return {
    day: `${p.year}-${p.month}-${p.day}`,
    min: Number(p.hour) * 60 + Number(p.minute),
  };
}

// ── The simulator ──

export function simulate(bars: readonly TmBar[], prep: TmPrepared, from = 0): TmTrade[] {
  const trades: TmTrade[] = [];
  let open: (TmTrade & { sig: TmSignal; cur: number; best: number; risk: number }) | undefined;
  for (let i = from; i < bars.length; i++) {
    const b = bars[i];
    if (open && i > open.i) {
      const t = open;
      const d = t.dir;
      const done = (px: number, how: NonNullable<TmTrade['how']>) =>
        Object.assign(t, {
          exitI: i,
          exit: px,
          r: ((px - t.entry) * d) / t.risk,
          how,
        });
      const stopHit = d === 1 ? b.l <= t.cur : b.h >= t.cur;
      const tgtHit = t.target !== undefined && (d === 1 ? b.h >= t.target : b.l <= t.target);
      const stopHow = t.cur === t.stop ? 'stop' : t.sig.be && !t.sig.trail ? 'be' : 'trail';
      if (stopHit) done(d === 1 ? Math.min(b.o, t.cur) : Math.max(b.o, t.cur), stopHow);
      else if (tgtHit) done(d === 1 ? Math.max(b.o, t.target!) : Math.min(b.o, t.target!), 'target');
      else if (t.sig.exitLine && Number.isFinite(t.sig.exitLine[i]) && (b.c - t.sig.exitLine[i]) * d < 0) done(b.c, 'line');
      else if (t.sig.takeLine && Number.isFinite(t.sig.takeLine[i]) && (b.c - t.sig.takeLine[i]) * d > 0) done(b.c, 'target');
      else if ((t.sig.flatI !== undefined && i >= t.sig.flatI) || (t.sig.flatT !== undefined && b.t >= t.sig.flatT)) done(b.c, 'session');
      else if (i - t.i >= t.sig.maxHold) done(b.c, 'time');
      if (t.exitI !== undefined) {
        open = undefined;
        continue; // no new entry on the exit bar
      }
      // Tighten the stop for the next bar (from this bar's closed values only).
      t.best = d === 1 ? Math.max(t.best, b.h) : Math.min(t.best, b.l);
      if (t.sig.be && ((t.best - t.entry) * d) / t.risk >= t.sig.be) t.cur = d === 1 ? Math.max(t.cur, t.entry) : Math.min(t.cur, t.entry);
      if (t.sig.trail) {
        const ts = t.best - d * t.sig.trail.mult * t.sig.trail.atr[i];
        if (Number.isFinite(ts)) t.cur = d === 1 ? Math.max(t.cur, ts) : Math.min(t.cur, ts);
      }
      continue;
    }
    if (open) continue;
    const s = prep.evalBar(i).signal;
    if (!s) continue;
    const entry = b.c;
    const risk = Math.abs(entry - s.stop);
    if (!(risk > 0) || (s.stop - entry) * s.dir >= 0 || (s.target !== undefined && (s.target - entry) * s.dir <= 0)) continue;
    open = {
      dir: s.dir,
      i,
      entry,
      stop: s.stop,
      target: s.target,
      tag: s.tag,
      sig: s,
      cur: s.stop,
      best: s.dir === 1 ? b.h : b.l,
      risk,
    };
    trades.push(open);
  }
  return trades.map(({ dir, i, entry, stop, target, tag, exitI, exit, r, how }) => ({
    dir,
    i,
    entry,
    stop,
    target,
    tag,
    exitI,
    exit,
    r,
    how,
  }));
}

export function runTm<P extends object>(s: TmStrategy<P>, bars: readonly TmBar[], p: P, tf: number): TmResult {
  const prep = s.prepare(bars, p, tf);
  return { trades: simulate(bars, prep, Math.max(1, s.warm(p))), prep };
}

/** The rules checker for the latest closed bar, with the open / last trade appended. */
export function tmChecklist<P extends object>(s: TmStrategy<P>, bars: readonly TmBar[], p: P, res: TmResult): { head: string; stage: number; dir: 1 | -1 | 0; checks: TmCheck[] } {
  const i = bars.length - 1;
  const w = s.warm(p);
  if (i < w)
    return {
      head: `${s.name.toUpperCase()} · needs ${w} candles`,
      stage: 0,
      dir: 0,
      checks: [{ mark: '…', text: `${bars.length} of ${w} candles loaded` }],
    };
  const last = res.trades[res.trades.length - 1];
  const fmt = (v: number) => (Math.abs(v) >= 1000 ? v.toFixed(2) : Number(v.toPrecision(6)).toString());
  if (last && last.exitI === undefined) {
    const checks: TmCheck[] = [
      {
        mark: '✓',
        text: `In trade: ${last.dir === 1 ? 'LONG' : 'SHORT'} ${last.tag} at ${fmt(last.entry)} · stop ${fmt(last.stop)}${last.target !== undefined ? ` · target ${fmt(last.target)}` : ' · trailing exit'}`,
      },
    ];
    return {
      head: `${s.name.toUpperCase()} · ${last.dir === 1 ? 'LONG' : 'SHORT'} open`,
      stage: s.rules.length + 1,
      dir: last.dir,
      checks,
    };
  }
  const ev = res.prep.evalBar(i);
  const checks = [...ev.checks];
  if (last?.exitI !== undefined && i - last.exitI <= 30)
    checks.push({
      mark: (last.r ?? 0) > 0 ? '✓' : '✗',
      text: `Last trade: ${last.dir === 1 ? 'LONG' : 'SHORT'} ${last.tag} → ${last.how} ${(last.r ?? 0) >= 0 ? '+' : ''}${(last.r ?? 0).toFixed(2)}R`,
    });
  return {
    head: `${s.name.toUpperCase()} · ${ev.dir === 1 ? 'LONGS' : ev.dir === -1 ? 'SHORTS' : 'no side'} · step ${ev.stage}/${s.rules.length}`,
    stage: ev.stage,
    dir: ev.dir,
    checks,
  };
}

// ── The TradMax guard: the two filters the real-data research found most useful, added to every strategy ──

export interface TmGuardP {
  /** Trade only in the direction of the long trend ('with') or ignore it ('off'). */
  gTrend: 'off' | 'with';
  /** Long-trend EMA length (bars). */
  gLen: number;
  /** Skip trades whose stop is closer than this % of the price (spread and fees would eat them). */
  gRisk: number;
  /** Skip signals while volatility (ATR 20 ÷ ATR 100) is above this (panic / news regimes); 0 = off. */
  gVol: number;
  /** Move the stop to the entry after this many R in favour (0 = the strategy's own rule). */
  gBe: number;
  /** Trail the stop this many ATR(20) behind the best price (0 = the strategy's own rule). */
  gTrail: number;
}
export const GUARD_OFF: TmGuardP = { gTrend: 'off', gLen: 200, gRisk: 0, gVol: 0, gBe: 0, gTrail: 0 };
export const GUARD_FIELDS: TmField[] = [
  {
    k: 'gTrend',
    label: 'Guard · trade only with the long trend',
    type: 'select',
    opts: [
      ['off', 'Off'],
      ['with', 'With the trend (EMA)'],
    ],
  },
  { k: 'gLen', label: 'Guard · long-trend EMA (bars)', type: 'num', min: 20, max: 1000, step: 10 },
  { k: 'gRisk', label: 'Guard · skip stops tighter than (% of price)', type: 'num', min: 0, max: 5, step: 0.01 },
  { k: 'gVol', label: 'Guard · skip when volatility is above (× normal; 0 = off)', type: 'num', min: 0, max: 5, step: 0.05 },
  { k: 'gBe', label: 'Guard exit · break-even after (R; 0 = the strategy’s own)', type: 'num', min: 0, max: 10, step: 0.25 },
  { k: 'gTrail', label: 'Guard exit · trail (× ATR; 0 = the strategy’s own)', type: 'num', min: 0, max: 20, step: 0.25 },
];
const CIRCLED = '①②③④⑤⑥⑦⑧⑨';

/**
 * A strategy with the guard as its last rule: a signal is kept only when it goes with the long trend (if on) and its
 * stop is at least gRisk % of the price away. The guard's line in the checker says why a signal was dropped.
 */
export function guarded<P extends object>(s: TmStrategy<P>, def: Partial<TmGuardP> = {}): TmStrategy<P & TmGuardP> {
  const n = s.rules.length + 1;
  return {
    ...s,
    rules: [...s.rules, 'Guard: with the long trend (if on) · stop wide enough for the costs'],
    defaults: { ...s.defaults, ...GUARD_OFF, ...def },
    fields: [...s.fields, ...GUARD_FIELDS],
    warm: (p) => Math.max(s.warm(p), p.gTrend === 'with' ? p.gLen + 11 : 0, p.gVol > 0 ? 101 : 0),
    prepare: (bars, p, tf) => {
      const prep = s.prepare(bars, p, tf);
      const ema =
        p.gTrend === 'with'
          ? emaOf(
              bars.map((b) => b.c),
              p.gLen,
            )
          : [];
      const a20 = p.gVol > 0 || p.gTrail > 0 ? atrOf(bars, 20) : [];
      const a100 = p.gVol > 0 ? atrOf(bars, 100) : [];
      const trendAt = (i: number): 1 | -1 | 0 => {
        if (p.gTrend !== 'with') return 0;
        const c = bars[i].c;
        return c > ema[i] && ema[i] > ema[i - 10] ? 1 : c < ema[i] && ema[i] < ema[i - 10] ? -1 : 0;
      };
      const evalBar = (i: number): TmEval => {
        const ev = prep.evalBar(i);
        const tr = trendAt(i);
        const head = `${CIRCLED[n - 1]} Guard`;
        if (!ev.signal) {
          const txt =
            p.gTrend === 'with'
              ? `${head}: long trend ${tr === 1 ? 'UP → longs only' : tr === -1 ? 'DOWN → shorts only' : 'unclear → no trades'}`
              : `${head}: trend filter off${p.gRisk > 0 ? ` · stops ≥ ${p.gRisk} %` : ''}`;
          return { ...ev, checks: [...ev.checks, { mark: '…', text: txt }] };
        }
        const sg = ev.signal;
        const riskPct = (Math.abs(bars[i].c - sg.stop) / bars[i].c) * 100;
        const trendOk = p.gTrend !== 'with' || tr === sg.dir;
        const riskOk = riskPct >= p.gRisk;
        const vr = p.gVol > 0 ? a20[i] / a100[i] : 0;
        const volOk = p.gVol <= 0 || vr <= p.gVol;
        if (trendOk && riskOk && volOk) {
          const signal: TmSignal = {
            ...sg,
            ...(p.gBe > 0 ? { be: sg.be ? Math.min(sg.be, p.gBe) : p.gBe } : {}),
            ...(p.gTrail > 0 && !sg.trail ? { trail: { mult: p.gTrail, atr: a20 } } : {}),
          };
          const exits = [p.gBe > 0 ? `BE at ${p.gBe}R` : '', p.gTrail > 0 && !sg.trail ? `trail ${p.gTrail} ATR` : ''].filter(Boolean).join(' · ');
          return {
            ...ev,
            signal,
            stage: ev.stage + 1,
            checks: [
              ...ev.checks,
              {
                mark: '✓',
                text: `${head} passed${p.gTrend === 'with' ? ' (with the long trend)' : ''} · stop ${riskPct.toFixed(2)} % away${p.gVol > 0 ? ` · volatility ${vr.toFixed(2)}×` : ''}${exits ? ` · ${exits}` : ''}`,
              },
            ],
          };
        }
        const why = !trendOk
          ? `against the long trend (${tr === 0 ? 'unclear' : tr === 1 ? 'UP' : 'DOWN'})`
          : !riskOk
            ? `stop only ${riskPct.toFixed(3)} % away (< ${p.gRisk} %: costs would eat it)`
            : `volatility ${vr.toFixed(2)}× normal (> ${p.gVol}: panic regime)`;
        return { ...ev, signal: undefined, checks: [...ev.checks, { mark: '✗', text: `${head}: signal skipped — ${why}` }] };
      };
      return { ...prep, evalBar, plots: [...(prep.plots ?? []), ...(p.gTrend === 'with' ? [{ name: `Long trend EMA ${p.gLen}`, values: ema, color: '#78909c', dash: true }] : [])] };
    },
  };
}
