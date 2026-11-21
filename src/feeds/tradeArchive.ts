/**
 * Backtest history from the free daily trade archives (Binance Data Vision aggTrades, Bybit public trading files):
 * every trade with its aggressor side → EXACT footprint bars (bid / ask per price, delta, intrabar max / min delta).
 * The desktop app downloads, caches and aggregates them in the main process (electron/tradeArchive.cjs); this returns
 * the same shape as setups/backtest loadHistory so any backtest can use it.
 */
import type { BarSpec } from '../core/footprint';
import type { FootprintBar } from '../core/types';
import { fpToSBar } from '../setups/engine';
import type { SBar } from '../setups/types';

export interface ArchiveDay {
  date: string;
  trades?: number;
  cached?: boolean;
  error?: string;
}

export interface ArchiveProgress {
  date: string;
  step: 'download' | 'read';
  k: number;
  n: number;
  cached?: boolean;
}

interface WireBar {
  start: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  delta: number;
  maxDelta: number;
  minDelta: number;
  trades: number;
  levels: Array<[number, number, number]>;
}

interface ArchiveApi {
  load(req: { venue: string; symbol: string; tfMs: number; rowSize: number; days: number; bars?: BarSpec }): Promise<{ bars?: WireBar[]; days?: ArchiveDay[]; trades?: number; barSize?: number; error?: string }>;
  onProgress(cb: (p: ArchiveProgress) => void): () => void;
}

/** Venues with a free daily trade archive (Binance USD-M perps, Bybit linear perps). */
export const ARCHIVE_VENUES = ['binance', 'bybit'] as const;

const api = (): ArchiveApi | undefined => (typeof window !== 'undefined' ? (window as unknown as { trademaxDesktop?: { archive?: ArchiveApi } }).trademaxDesktop?.archive : undefined);

export const hasTradeArchive = (venue: string): boolean => !!api() && (ARCHIVE_VENUES as readonly string[]).includes(venue);

/** Wire bar → FootprintBar (exact: not approximate). */
export function wireToFootprint(b: WireBar): FootprintBar {
  const levels = new Map<number, { bid: number; ask: number }>();
  for (const [row, bid, ask] of b.levels) levels.set(row, { bid, ask });
  return { start: b.start, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, delta: b.delta, maxDelta: b.maxDelta, minDelta: b.minDelta, trades: b.trades, levels };
}

/** `days` full UTC days (ending yesterday) of exact footprint bars of `tfMs` (or non-time `bars`), rows of `rowSize`. */
export async function loadArchiveHistory(
  venue: string,
  symbol: string,
  tfMs: number,
  days: number,
  rowSize: number,
  onProgress?: (p: ArchiveProgress) => void,
  bars?: BarSpec,
  signal?: AbortSignal,
): Promise<{ bars: SBar[]; fp: FootprintBar[]; tick: number; days: ArchiveDay[]; trades: number; barSize?: number }> {
  const a = api();
  if (!a) throw new Error('Trade archives need the TradeMax desktop app.');
  if (signal?.aborted) throw new Error('stopped');
  const off = onProgress ? a.onProgress(onProgress) : undefined;
  try {
    // Stop: give up waiting at once (the main process finishes its download in the background; the result is ignored).
    const r = await (signal
      ? Promise.race([
          a.load({ venue, symbol, tfMs, rowSize, days, bars }),
          new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true })),
        ])
      : a.load({ venue, symbol, tfMs, rowSize, days, bars }));
    if (r.error) throw new Error(r.error);
    const fp = (r.bars ?? []).map(wireToFootprint);
    if (!fp.length) throw new Error(`No archive trades: ${(r.days ?? []).map((d) => `${d.date} ${d.error ?? ''}`).join(', ')}`);
    return { bars: fp.map(fpToSBar), fp, tick: rowSize, days: r.days ?? [], trades: r.trades ?? 0, barSize: r.barSize };
  } finally {
    off?.();
  }
}
