/**
 * Extra data a scanned market needs, one market at a time: real volume from another market (as chartVolume and
 * insideCandles do for the chart, src/ui/sourceCandles.ts), the smaller candles inside each bar, and the paired market
 * for SMT. A "custom" volume source is one fixed market, so a scan of many reads "auto" instead.
 */
import { type FootprintBar, PriceGrid } from '../core/types';
import { createFeed } from '../feeds/registry';
import type { Bar } from '../indicators/barTools';
import { fetchBarsT } from './scanFeeds';
import { dayKindFor, flatVolume, type MarketRef, realVolumeMarket, smtPair, type VolumeSource } from './sourceCandles';

export interface ScanMarket {
  kind: string;
  symbol: string;
  tf: number;
  /** Closed bars. */
  fp: FootprintBar[];
  signal: AbortSignal;
}
export interface MarketNeeds {
  /** `must`: the tool finds nothing without real volume, so such a market shows an error instead of an empty row. */
  volume?: { src: VolumeSource; must: boolean };
  /** Candles inside each bar. `goldFirst`: gold always reads the perpetual. `whole`: use whole bars when there are none. */
  inside?: { src: VolumeSource; slice: number; max: number; goldFirst: boolean; whole: boolean };
  smt?: boolean;
}
export interface MarketData {
  bars: Bar[];
  /** Buy minus sell volume per bar. */
  delta: number[];
  day: 'utc' | 'cme';
  /** Something the row should say about its data. */
  note: string;
  inside?: { sub: Bar[]; from: number; to: number; other: boolean };
  /** The paired market's highs and lows per bar. */
  smt?: { h: number[]; l: number[] };
}

export const NO_VOLUME = 'this feed has no volume for it';
const toBar = (b: FootprintBar): Bar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume });
/** A feed that could not be reached is left alone for a while, so a scan does not wait for it market after market. */
const downUntil = new Map<string, number>();

async function closedOf(m: MarketRef, tf: number, count: number, signal: AbortSignal): Promise<FootprintBar[]> {
  const feed = createFeed(m.kind, m.symbol);
  if (!feed) throw new Error('not available');
  const now = Date.now();
  const list = (await fetchBarsT(feed, tf, new PriceGrid(1e9), count, signal)).filter((b) => b.start + tf <= now);
  if (!list.length) throw new Error('no candles for this timeframe');
  return list;
}
async function volumeOf(m: MarketRef, tf: number, count: number, signal: AbortSignal): Promise<FootprintBar[]> {
  if (!m.alt || (downUntil.get(m.kind) ?? 0) <= Date.now())
    try {
      return await closedOf(m, tf, count, signal);
    } catch (e) {
      if (signal.aborted || !m.alt) throw e;
      downUntil.set(m.kind, Date.now() + 300_000);
    }
  return closedOf(m.alt, tf, count, signal);
}

export async function marketData(m: ScanMarket, need: MarketNeeds): Promise<MarketData> {
  let fp = m.fp;
  const flat = flatVolume(fp);
  const real = realVolumeMarket(m.symbol);
  const other = (src: VolumeSource, goldFirst = false) => (src !== 'chart' && (flat || (goldFirst && /XAU|GOLD/i.test(m.symbol))) && real && !(real.kind === m.kind && real.symbol === m.symbol.toUpperCase()) ? real : undefined);
  let note = '';
  if (need.volume) {
    const o = other(need.volume.src);
    if (o) {
      const list = await volumeOf(o, m.tf, fp.length + 2, m.signal);
      const by = new Map(list.map((b) => [b.start, b]));
      const from = list[0].start, to = list[list.length - 1].start;
      fp = fp.filter((b) => b.start >= from && b.start <= to).map((b) => ({ ...b, volume: by.get(b.start)?.volume ?? 0, delta: by.get(b.start)?.delta ?? 0 }));
      if (fp.length < 30) throw new Error('too few bars with volume');
      note = 'volume from another market';
    } else if (flat) {
      if (need.volume.must) throw new Error(NO_VOLUME);
      note = 'no volume in this feed';
    }
  }
  let inside: MarketData['inside'];
  if (need.inside) {
    const { src, slice, max, goldFirst, whole } = need.inside;
    const o = other(src, goldFirst);
    if (flat && !o) throw new Error(NO_VOLUME);
    inside = { sub: fp.map(toBar), from: 0, to: Infinity, other: false };
    if (o || m.tf > slice) {
      const count = Math.min(max, Math.ceil((Date.now() - fp[0].start) / slice) + 2);
      const list = await (o ? volumeOf(o, slice, count, m.signal) : closedOf(m, slice, count, m.signal)).catch((e) => {
        if (m.signal.aborted || !whole || o) throw e;
        return undefined;
      });
      if (list) {
        inside = { sub: list.map(toBar), from: list[0].start, to: list[list.length - 1].start + slice, other: !!o };
        if (o) note = 'volume from another market';
      } else note = 'whole bars: no smaller candles';
    }
  }
  let smt: MarketData['smt'];
  const pair = need.smt ? smtPair(m.kind, m.symbol) : undefined;
  if (pair) {
    const list = await closedOf(pair, m.tf, fp.length + 2, m.signal).catch(() => undefined);
    if (m.signal.aborted) throw new Error('stopped');
    if (list) {
      const by = new Map(list.map((b) => [b.start, b]));
      smt = { h: [], l: [] };
      for (const b of fp) {
        const x = by.get(b.start);
        smt.h.push(x?.high ?? smt.h[smt.h.length - 1] ?? NaN);
        smt.l.push(x?.low ?? smt.l[smt.l.length - 1] ?? NaN);
      }
    }
  }
  return { bars: fp.map(toBar), delta: fp.map((b) => b.delta), day: dayKindFor(m.kind, m.symbol), note, inside, smt };
}
