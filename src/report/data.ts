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

type DerivCandles = { error?: { code?: string; message: string }; req_id?: number; candles?: Array<{ epoch: number; open: number; high: number; low: number; close: number }> };
type DerivPending = { msg: Record<string, unknown>; res: (d: DerivCandles) => void; rej: (e: Error) => void };

/**
 * One shared Deriv connection for every history request (req_id-multiplexed) instead of a socket per window: bursts of
 * handshakes are what Deriv refuses. It reconnects by itself (1 s, 2 s, 4 s … 15 s) and re-sends what was in flight.
 */
class DerivLink {
  private ws?: WebSocket;
  private opening?: Promise<WebSocket>;
  private next = 1;
  private pending = new Map<number, DerivPending>();
  private fails = 0;

  constructor(private readonly url: string) {}

  private connect(): Promise<WebSocket> {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve(this.ws);
    if (this.opening) return this.opening;
    this.opening = new Promise<WebSocket>((res, rej) => {
      const w = new WebSocket(this.url);
      const t = setTimeout(() => {
        try {
          w.close();
        } catch {
          /* closing */
        }
        rej(new Error('Deriv connection timed out'));
      }, 15_000);
      w.onopen = () => {
        clearTimeout(t);
        this.ws = w;
        this.fails = 0;
        res(w);
      };
      w.onerror = () => {
        clearTimeout(t);
        rej(new Error('Deriv connection failed'));
      };
      w.onmessage = (m) => {
        let d: DerivCandles;
        try {
          d = JSON.parse(String(m.data)) as DerivCandles;
        } catch {
          return;
        }
        const p = d.req_id !== undefined ? this.pending.get(d.req_id) : undefined;
        if (!p || d.req_id === undefined) return;
        this.pending.delete(d.req_id);
        p.res(d);
      };
      w.onclose = () => {
        if (this.ws === w) this.ws = undefined;
        // Requests in flight on a dropped socket fail here; the caller's retry re-sends them on a new connection.
        for (const [id, p] of this.pending) {
          this.pending.delete(id);
          p.rej(new Error('Deriv connection dropped'));
        }
      };
    }).finally(() => (this.opening = undefined));
    return this.opening;
  }

  async request(msg: Record<string, unknown>, signal: AbortSignal, timeoutMs = 25_000): Promise<DerivCandles> {
    const w = await this.connect().catch((e: Error) => {
      this.fails++;
      throw e;
    });
    const id = this.next++;
    return new Promise<DerivCandles>((res, rej) => {
      const done = () => {
        clearTimeout(t);
        signal.removeEventListener('abort', onAbort);
        this.pending.delete(id);
      };
      const onAbort = () => {
        done();
        rej(new DOMException('aborted', 'AbortError'));
      };
      const t = setTimeout(() => {
        done();
        rej(new Error('Deriv timeout'));
      }, timeoutMs);
      signal.addEventListener('abort', onAbort);
      this.pending.set(id, {
        msg,
        res: (d) => {
          done();
          res(d);
        },
        rej: (e) => {
          done();
          rej(e);
        },
      });
      try {
        w.send(JSON.stringify({ ...msg, req_id: id }));
      } catch (e) {
        done();
        rej(e instanceof Error ? e : new Error('Deriv send failed'));
      }
    });
  }
}
const derivLink = new DerivLink(DERIV_PUBLIC_WS);
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((res, rej) => {
    if (signal.aborted) return rej(new DOMException('aborted', 'AbortError'));
    const t = setTimeout(() => {
      signal.removeEventListener('abort', ab);
      res();
    }, ms);
    const ab = () => {
      clearTimeout(t);
      rej(new DOMException('aborted', 'AbortError'));
    };
    signal.addEventListener('abort', ab, { once: true });
  });
/** Deriv answers worth retrying: connection trouble, timeouts and rate limits (not "invalid symbol"). */
export const derivRetryable = (e: unknown): boolean => {
  const m = String((e as Error)?.message ?? e);
  return /connection|dropped|timed? ?out|timeout|rate ?limit|too many|send failed|temporar/i.test(m);
};

async function derivWindow(symbol: string, gran: number, start: number, end: number, signal: AbortSignal): Promise<RangeBar[]> {
  const msg = { ticks_history: symbol, style: 'candles', granularity: gran, start: Math.floor(start / 1000), end: Math.floor(end / 1000), count: 5000 };
  for (let attempt = 0; ; attempt++) {
    try {
      const d = await derivLink.request(msg, signal);
      if (d.error) throw new Error(d.error.code === 'RateLimit' ? `rate limit: ${d.error.message}` : d.error.message);
      return (d.candles ?? []).map((k) => ({ t: k.epoch * 1000, o: +k.open, h: +k.high, l: +k.low, c: +k.close, v: gran }));
    } catch (e) {
      if (signal.aborted || (e as Error)?.name === 'AbortError' || !derivRetryable(e) || attempt >= 5) throw e;
      await sleep(Math.min(15_000, 1000 * 2 ** attempt), signal);
    }
  }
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
