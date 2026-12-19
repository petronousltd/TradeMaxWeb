import type { FootprintBar } from '../core/types';
import { PriceGrid } from '../core/types';
import { PaperBroker } from '../exec/paper';
import { CreamerConfig, CreamerEngine, CreamerMark } from './creamer';
import { RiskConfig, RiskManager } from './risk';

/**
 * TM Creamer on the chart's history: the same engine as the live strategy, run on the chart's closed bars, so its
 * past setups (zone reached, absorption, dominance shift, entry, exit) can be drawn, not only the ones that happen
 * while the chart is open.
 *
 * Bars only (no tick tape): after a bar closes, a pending entry fills at the next bar's open; stops and targets are
 * checked along open → low → high → close (an up bar) or open → high → low → close (a down bar). When one bar reaches
 * both the stop and the target the path decides. Absorption, dominance and the second test need real prints: candles
 * from history backfill (`approx`, estimated per-price split and delta) give structure and value only and never confirm.
 */
export interface CreamerReplay {
  marks: CreamerMark[];
  trades: Array<{ side: 'long' | 'short'; entryTs: number; entry: number; stop: number; target?: number; exitTs: number; exit: number; r: number; how: string }>;
  /** Bars replayed, and how many were built from real prints (not estimated backfill candles). */
  bars: number;
  withFootprint: number;
}

export function replayCreamer(bars: readonly FootprintBar[], cfg: CreamerConfig, riskCfg: RiskConfig, rowSize: number): CreamerReplay {
  const broker = new PaperBroker(0);
  const risk = new RiskManager(riskCfg);
  const engine = new CreamerEngine({ ...cfg, newsBlackouts: cfg.newsBlackouts.slice() }, new PriceGrid(rowSize), risk, broker);
  const trades: CreamerReplay['trades'] = [];
  let open: { side: 'long' | 'short'; entryTs: number; entry: number; stop: number; target?: number } | undefined;
  broker.onFill((f) => {
    if (f.kind === 'entry') {
      const p = broker.position!;
      open = { side: f.side, entryTs: f.ts, entry: f.price, stop: p.stop, target: p.target };
      return;
    }
    if (open && !broker.position) {
      trades.push({ ...open, exitTs: f.ts, exit: f.price, r: f.r ?? 0, how: f.reason ? `${f.kind}: ${f.reason}` : f.kind });
      open = undefined;
    }
  });
  let withFootprint = 0;
  for (const b of bars) {
    if (!b.approx && b.levels && b.levels.size > 0) withFootprint++;
    // The bar's prints, in path order: a pending entry fills at the open, then stop / target along the path.
    const path = b.close >= b.open ? [b.open, b.low, b.high, b.close] : [b.open, b.high, b.low, b.close];
    path.forEach((price, k) => broker.onTrade({ ts: b.start + k, price, size: 1, side: 'buy' }));
    engine.onBarClose(b);
  }
  return { marks: engine.marks.slice(), trades, bars: bars.length, withFootprint };
}
