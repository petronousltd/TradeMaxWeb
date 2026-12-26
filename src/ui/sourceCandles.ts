/**
 * Candles of a volume source for a chart tool: the chart's own market in smaller candles, or another market whose feed
 * has real volume (spot gold, silver and FX-broker crypto quotes have none: Binance's perpetual is used instead).
 * Loads the whole stretch once, then only what is new; never blocks drawing.
 */
import type { OrderflowApp } from '../app';
import { type FootprintBar, PriceGrid } from '../core/types';
import { tfNextStart, TF_WEEK } from '../core/timeframes';
import { type Bar, htfCandles } from '../indicators/barTools';
import { fetchHistoryBars, hasHistory } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import { optionsCurrency } from './ivWallsMount';

export interface MarketRef {
  kind: string;
  symbol: string;
  /** Read instead when this market cannot be reached (some networks block Binance). */
  alt?: MarketRef;
}
/** "feed:SYMBOL", e.g. binance:XAUUSDT. */
export const parseMarketRef = (s: string): MarketRef | undefined => {
  const m = /^([a-z0-9-]{2,24}):([A-Za-z0-9._/#-]{2,40})$/.exec(s.trim());
  return m ? { kind: m[1], symbol: m[2] } : undefined;
};

/** A market with real volume for a symbol quoted without it. */
export function realVolumeMarket(symbol: string): MarketRef | undefined {
  const s = symbol.toUpperCase();
  const base = /XAU|GOLD/.test(s) ? 'XAU' : /XAG|SILVER/.test(s) ? 'XAG' : /(BTC|ETH)USD/.exec(s)?.[1];
  const alt = base === 'XAU' ? 'xyz:GOLD' : base === 'XAG' ? 'xyz:SILVER' : base;
  return base ? { kind: 'binance', symbol: `${base}USDT`, alt: { kind: 'hyperliquid', symbol: alt! } } : undefined;
}

/** The market usually compared with this one for SMT, on the same feed. */
export const smtMarket = (app: OrderflowApp): MarketRef | undefined => smtPair(app.feed?.feedKind, app.feed?.symbol ?? '');
export function smtPair(kind: string | undefined, s: string): MarketRef | undefined {
  const pairs: Array<[string, string]> = [['XAU', 'XAG'], ['GOLD', 'SILVER'], ['BTC', 'ETH'], ['NQ', 'ES'], ['EUR', 'GBP'], ['QQQ', 'SPY'], ['US100', 'US500']];
  const swap = pairs.flatMap(([a, z]): Array<[string, string]> => [[a, z], [z, a]]).find(([a]) => s.toUpperCase().includes(a));
  return swap && kind ? { kind, symbol: s.replace(new RegExp(swap[0], 'i'), swap[1]) } : undefined;
}

/** The feed gives no volume: none at all, or the same number on every bar. */
export function flatVolume(bars: ReadonlyArray<{ volume: number }>): boolean {
  const last = bars.slice(-201, -1);
  return last.length > 20 && last.every((b) => b.volume === last[0].volume);
}

export const sameMarket = (app: OrderflowApp, m: MarketRef): boolean => m.kind === app.feed?.feedKind && m.symbol.toUpperCase() === (app.feed?.symbol ?? '').toUpperCase();

export interface SourceState {
  key: string;
  bars: FootprintBar[];
  from: number;
  /** Every candle that closed by this time is in; 0 = nothing loaded yet. */
  to: number;
  /** Candles asked for in the last full load. */
  asked: number;
  error?: string;
  /** The market really read, when it is the stand-in. */
  via?: MarketRef;
}

/** One loader per tool. `max` = most candles kept. */
export function sourceCandles(app: OrderflowApp, max: number) {
  type Slot = SourceState & { busy: boolean; lastTry: number; ac: AbortController };
  const coarse = new PriceGrid(1e9); // one price row a candle: only its volume is used
  let cur: Slot | undefined;
  /** `other` undefined = the chart's own market. `due` = close time of the newest chart bar that needs its candles. */
  return (key: string, other: MarketRef | undefined, barMs: number, from: number, due: number): SourceState => {
    if (cur?.key !== key) {
      cur?.ac.abort();
      cur = { key, bars: [], from: Infinity, to: 0, asked: 0, busy: false, lastTry: 0, ac: new AbortController() };
    }
    const m = cur;
    const now = Date.now();
    const full = Math.min(max, Math.ceil((now - from) / barMs) + 2);
    // Older bars arrived on the chart (background history): load the longer stretch once.
    const whole = !m.to || full > m.asked * 1.1 + 60;
    if (m.busy || now - m.lastTry < (m.error ? 30_000 : 3_000) || (!whole && (m.to >= due || now < due + 1_500))) return m;
    m.busy = true;
    m.lastTry = now;
    const count = whole ? full : Math.min(full, Math.ceil((now - m.to) / barMs) + 3);
    void (async () => {
      try {
        const read = async (from?: MarketRef) => {
          const feed = from ? createFeed(from.kind, from.symbol) : app.feed;
          if (!feed || !hasHistory(feed)) throw new Error('no candle history');
          const list = await fetchHistoryBars(feed, barMs, coarse, count, m.ac.signal, 20_000);
          if (!list.length) throw new Error('no candles for this timeframe');
          return list;
        };
        // The stand-in is chosen on the first load only: two markets are never mixed in one series.
        const got = await read(m.via ?? other).catch(async (e) => {
          if (m.to || !other?.alt || m.ac.signal.aborted) throw e;
          const list = await read(other.alt).catch(() => {
            throw e;
          });
          m.via = other.alt;
          return list;
        });
        // A candle that closed under 1.5 s before the request may still be missing or change.
        const to = Math.floor((now - 1_500) / barMs) * barMs;
        const fresh = got.filter((b) => b.start + barMs <= to);
        if (whole) m.asked = full;
        m.bars = whole || !fresh.length ? (whole ? fresh : m.bars) : [...m.bars.filter((b) => b.start < fresh[0].start), ...fresh].slice(-max);
        m.from = m.bars[0]?.start ?? Infinity;
        m.to = to;
        m.error = undefined;
      } catch (e) {
        if (!m.ac.signal.aborted) m.error = e instanceof Error ? e.message : String(e);
      } finally {
        m.busy = false;
        app.dirty = true;
      }
    })();
    return m;
  };
}

const viaNote = (st: SourceState): string => (st.via ? `Binance cannot be reached: volume from Hyperliquid (${st.via.symbol}), fewer bars, buy / sell split estimated` : '');

export type VolumeSource = 'auto' | 'chart' | 'custom';
export const VOLUME_SOURCES: Array<[VolumeSource, string]> = [['auto', 'Auto'], ['chart', 'Chart'], ['custom', 'Custom']];
/** Another market to read volume from; undefined = the chart's own. `goldFirst`: gold always reads the perpetual. */
function otherMarket(app: OrderflowApp, src: VolumeSource, custom: string, goldFirst = false): MarketRef | undefined {
  const sym = app.feed?.symbol ?? '';
  const o = src === 'custom' ? parseMarketRef(custom) : src === 'auto' && ((goldFirst && /XAU|GOLD/i.test(sym)) || flatVolume(app.fp?.bars ?? [])) ? realVolumeMarket(sym) : undefined;
  return o && !sameMarket(app, o) ? o : undefined;
}
export const marketKey = (app: OrderflowApp): string => `${app.feed?.feedKind ?? ''}|${app.feed?.symbol ?? ''}|${app.cfg.timeframeMs}`;
/** A new trading day starts at 00:00 UTC on 24/7 markets, else at 18:00 New York. */
export function dayKindOf(app: OrderflowApp): 'utc' | 'cme' {
  return dayKind((document.getElementById('feed') as HTMLSelectElement | null)?.selectedOptions[0], app.feed?.symbol ?? '');
}
const dayKind = (opt: HTMLOptionElement | undefined, symbol: string): 'utc' | 'cme' => (/crypto/i.test((opt?.parentElement as HTMLOptGroupElement | null)?.label ?? '') || optionsCurrency(symbol) ? 'utc' : 'cme');
/** The same for any feed and symbol. */
export const dayKindFor = (kind: string, symbol: string): 'utc' | 'cme' =>
  dayKind(typeof document === 'undefined' ? undefined : [...((document.getElementById('feed') as HTMLSelectElement | null)?.options ?? [])].find((o) => o.value === kind), symbol);

export interface VolumeBars {
  /** Changes whenever the bars do. */
  key: string;
  /** Closed chart bars, with the volume and delta of the source; empty while it loads. */
  bars: FootprintBar[];
  other?: MarketRef;
  /** What to tell the user, if anything. */
  note: string;
}
/** The chart's closed bars with real volume: a bar is held back until its candle at the source is in. */
export function chartVolume(app: OrderflowApp, max = 20_000) {
  const load = sourceCandles(app, max);
  let memo: VolumeBars | undefined;
  return (src: VolumeSource, custom: string): VolumeBars | undefined => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    let n = all.length - 1;
    if (n < 1) return undefined;
    const tf = app.cfg.timeframeMs || 60_000;
    const other = otherMarket(app, src, custom);
    const st = other && load(`${marketKey(app)}|${other.kind}:${other.symbol}`, other, tf, all[0].start, all[n - 1].start + tf);
    let first = 0;
    let note = '';
    if (st) {
      if (!st.to) note = st.error ? `${other.symbol}: ${st.error}` : `Loading ${other.symbol} volume…`;
      else note = st.error ? `${(st.via ?? other).symbol}: ${st.error}. Waiting for new candles` : viaNote(st);
      while (n > 0 && all[n - 1].start + tf > st.to) n--;
      while (first < n && all[first].start < st.from) first++;
    } else if (flatVolume(all)) note = 'This feed has no volume: pick a volume source in the settings';
    const last = all[n - 1];
    const key = `${marketKey(app)}|${st ? `${st.key}|${st.asked}|${st.to}` : ''}|${first}|${n}|${all[0].start}|${last?.start}|${last?.close}`;
    if (memo?.key !== key) {
      const vol = st && new Map(st.bars.map((b) => [b.start, b]));
      const bars = all.slice(first, Math.max(first, n));
      memo = { key, note, other: st?.via ?? other, bars: vol ? bars.map((b) => ({ ...b, volume: vol.get(b.start)?.volume ?? 0, delta: vol.get(b.start)?.delta ?? 0 })) : bars };
    }
    memo.note = note;
    return memo;
  };
}

export interface InsideCandles {
  key: string;
  /** Closed chart bars whose inside candles are in. */
  bars: FootprintBar[];
  /** The smaller candles; the chart's own bars when they are small enough already or nothing else is available. */
  sub: FootprintBar[];
  from: number;
  to: number;
  other?: MarketRef;
  whole: boolean;
  note: string;
}
/** The candles of `sliceMs` inside each chart bar. undefined while the first load runs (`note` through `onWait`). */
export function insideCandles(app: OrderflowApp, max: number, onWait: (note: string) => void) {
  const load = sourceCandles(app, max);
  let memo: InsideCandles | undefined;
  return (src: VolumeSource, custom: string, sliceMs: number, goldFirst: boolean, fallback: boolean): InsideCandles | undefined => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    let n = all.length - 1;
    if (n < 2) return undefined;
    const tf = app.cfg.timeframeMs || 60_000;
    const other = otherMarket(app, src, custom, goldFirst);
    let st: SourceState | undefined;
    let note = '';
    if (tf > sliceMs || (tf === sliceMs && other)) {
      st = load(`${marketKey(app)}|${sliceMs}|${other ? `${other.kind}:${other.symbol}` : ''}`, other, sliceMs, all[0].start, all[n - 1].start + tf);
      if (!st.to) {
        note = st.error ? `Volume source: ${st.error}${fallback ? '. Using whole bars' : ''}` : 'Loading the volume inside each bar…';
        if (!st.error || !fallback) {
          onWait(note);
          return undefined;
        }
        st = undefined;
      } else {
        // Wait for the newest bar's candles rather than judge it without them.
        while (n > 1 && all[n - 1].start + tf > st.to) n--;
        note = st.error ? `Volume source: ${st.error}. Waiting for new candles` : viaNote(st);
      }
    }
    const last = all[n - 1];
    const key = `${st ? `${st.key}|${st.asked}|${st.to}` : marketKey(app)}|${n}|${all[0].start}|${last.start}|${last.close}`;
    if (memo?.key !== key) {
      const bars = all.slice(0, n);
      memo = { key, bars, sub: st?.bars ?? bars, from: st?.from ?? 0, to: st?.to ?? Infinity, other: st && (st.via ?? other), whole: !st, note };
    }
    memo.note = note;
    return memo;
  };
}

/** Closed candles of other timeframes from the chart's own feed: '…' while they load, 'n/a' when the feed has none. */
export function higherCandles(app: OrderflowApp, max: number) {
  const slots = new Map<number, { load: ReturnType<typeof sourceCandles>; src?: FootprintBar[]; end?: number; bars: Bar[] }>();
  let weeks: { src: Bar[]; bars: Bar[] } | undefined;
  /** `end`: only candles that had closed by then (a replay must not see later ones). */
  const read = (tf: number, end: number): Bar[] | '…' | 'n/a' => {
    if (tf === TF_WEEK) {
      // Weeks are made of the feed's days, so they start on Monday whatever the feed calls a week.
      const d = read(86_400_000, end);
      if (typeof d === 'string') return d;
      if (weeks?.src !== d) weeks = { src: d, bars: htfCandles(d, 86_400_000, TF_WEEK).candles.filter((k) => !k.cut && tfNextStart(d[k.from].t, TF_WEEK) <= end).map((k) => ({ t: d[k.from].t, o: k.o, h: k.h, l: k.l, c: k.c, v: k.v })) };
      return weeks.bars;
    }
    let s = slots.get(tf);
    if (!s) slots.set(tf, (s = { load: sourceCandles(app, max), bars: [] }));
    const now = Date.now();
    const st = s.load(`${app.feed?.feedKind ?? ''}|${app.feed?.symbol ?? ''}|${tf}`, undefined, tf, now - max * tf, Math.floor(now / tf) * tf);
    if (!st.to) return st.error ? 'n/a' : '…';
    if (s.src !== st.bars || s.end !== end) {
      s.bars = st.bars.filter((b) => b.start + tf <= end).map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume }));
      s.src = st.bars;
      s.end = end;
    }
    return s.bars;
  };
  return read;
}
