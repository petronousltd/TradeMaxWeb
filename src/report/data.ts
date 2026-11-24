/**
 * Candles for a date range, for the Report tab's backtests (src/ui/reportMount.ts). Deriv is read in date windows from
 * its public candle API (≈2,000 candles a request, any date). Other feeds load their recent history and then page
 * older pages while the venue has them; some venues stop early (Vest gives only its latest ~500 candles), so the
 * caller gets the first bar actually loaded and reports the coverage. Results are cached in memory per
 * feed · market · timeframe so changing the strategy, account or period does not download again.
 */
import { PriceGrid } from '../core/types';
import type { FootprintBar } from '../core/types';
import { DERIV_PUBLIC_WS } from '../feeds/deriv';
import { fetchHistoryBars, fetchHistoryBarsBefore, resample } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import type { CrtBar } from '../indicators/crt';

/** Candle with volume (Deriv has none: one unit per second of the candle, as the chart does). */
export type RangeBar = CrtBar & { v: number };
export interface RangeBars {
  bars: RangeBar[];
  /** First and last bar loaded (undefined when none). */
  first?: number;
  last?: number;
}

const cache = new Map<string, RangeBars & { from: number }>();
export const clearRangeCache = (): void => cache.clear();

const toBar = (b: FootprintBar): RangeBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume });
const DERIV_SECS = [60, 120, 180, 300, 600, 900, 1800, 3600, 7200, 14400, 28800, 86400];

function derivWindow(symbol: string, gran: number, start: number, end: number, signal: AbortSignal): Promise<RangeBar[]> {
  return new Promise((res, rej) => {
    if (signal.aborted) return rej(new DOMException('aborted', 'AbortError'));
    const w = new WebSocket(DERIV_PUBLIC_WS);
    const done = (f: () => void) => {
      clearTimeout(to);
      signal.removeEventListener('abort', onAbort);
      try {
        w.close();
      } catch {
        /* already closed */
      }
      f();
    };
    const onAbort = () => done(() => rej(new DOMException('aborted', 'AbortError')));
    const to = setTimeout(() => done(() => rej(new Error('Deriv timeout'))), 25_000);
    signal.addEventListener('abort', onAbort);
    w.onerror = () => done(() => rej(new Error('Deriv connection failed')));
    w.onopen = () => w.send(JSON.stringify({ ticks_history: symbol, style: 'candles', granularity: gran, start: Math.floor(start / 1000), end: Math.floor(end / 1000), count: 5000 }));
    w.onmessage = (m) => {
      const d = JSON.parse(String(m.data)) as { error?: { message: string }; candles?: Array<{ epoch: number; open: number; high: number; low: number; close: number }> };
      done(() => (d.error ? rej(new Error(d.error.message)) : res((d.candles ?? []).map((k) => ({ t: k.epoch * 1000, o: +k.open, h: +k.high, l: +k.low, c: +k.close, v: gran })))));
    };
  });
}

async function derivRange(symbol: string, tf: number, from: number, to: number, signal: AbortSignal): Promise<RangeBar[]> {
  const gran = [...DERIV_SECS].reverse().find((s) => (tf / 1000) % s === 0) ?? 60;
  const span = 1900 * gran * 1000;
  const m = new Map<number, RangeBar>();
  for (let a = from; a < to; a += span) for (const k of await derivWindow(symbol, gran, a, Math.min(to, a + span), signal)) m.set(k.t, k);
  const raw = [...m.values()].sort((x, y) => x.t - y.t);
  if (gran * 1000 === tf) return raw;
  return resample(raw, tf, gran * 1000).map(({ t, o, h, l, c, v }) => ({ t, o, h, l, c, v }));
}

async function pagedRange(kind: string, symbol: string, tf: number, from: number, signal: AbortSignal): Promise<RangeBar[]> {
  const feed = createFeed(kind, symbol);
  if (!feed) throw new Error('this feed cannot load history');
  const grid = new PriceGrid(1);
  const want = Math.ceil((Date.now() - from) / tf) + 5;
  let bars = await fetchHistoryBars(feed, tf, grid, Math.min(want, 5000), signal, 20_000);
  for (let k = 0; k < 40 && bars.length && bars[0].start > from && !signal.aborted; k++) {
    const older = await fetchHistoryBarsBefore(feed, tf, grid, bars[0].start, Math.min(5000, Math.ceil((bars[0].start - from) / tf) + 5), signal, 30_000);
    if (!older.length) break;
    bars = [...older, ...bars];
  }
  return bars.map(toBar);
}

/** Closed candles of `tf` covering [from, to) where the venue has them (bars still forming are dropped). */
export async function loadRange(kind: string, symbol: string, tf: number, from: number, to: number, signal: AbortSignal): Promise<RangeBars> {
  const key = `${kind}|${symbol}|${tf}`;
  const hit = cache.get(key);
  const now = Date.now();
  if (hit && hit.from <= from && (hit.last ?? 0) + 2 * tf >= Math.min(to, now - tf)) return slice(hit, from, to);
  const raw = kind === 'deriv' ? await derivRange(symbol, tf, from, Math.min(to, now), signal) : await pagedRange(kind, symbol, tf, from, signal);
  const seen = new Set<number>();
  const bars = raw.filter((b) => b.t + tf <= now && Number.isFinite(b.c) && !seen.has(b.t) && (seen.add(b.t), true)).sort((a, b) => a.t - b.t);
  const r = { bars, first: bars[0]?.t, last: bars.at(-1)?.t, from };
  cache.set(key, r);
  return slice(r, from, to);
}

function slice(r: RangeBars, from: number, to: number): RangeBars {
  const bars = r.bars.filter((b) => b.t >= from && b.t < to);
  return { bars, first: bars[0]?.t, last: bars.at(-1)?.t };
}
