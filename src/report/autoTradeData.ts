/**
 * Downloads and engine runs for the auto-trade engine (src/report/autoTrade.ts): the same candles (loadRange) and the
 * same strategy engines (REPORT_STRATEGIES) the Report and its Optimizer use, over the engine's own snapshot of the
 * feeds / markets / timeframe. Polls ask for fresh candles (the bar that just closed), never the Report's cache.
 */
import { strategyCtx } from './runCtx';
import { fetchSymbols, SymbolInfo } from '../feeds/symbols';
import type { AtCollected, AtSettings } from './autoTrade';
import { loadRange } from './data';
import type { BtTrade } from './metrics';
import { REPORT_STRATEGIES } from './strategies';

const DAY = 86_400_000;

export interface CollectorDeps {
  /** Feed kind → the venue name trades carry (the Report's feed label). */
  venueOf(kind: string): string;
  /** The chart's market, for Markets = "the chart's". */
  chart(): { kind: string; symbol: string } | undefined;
}

async function marketsOf(s: AtSettings, kind: string, d: CollectorDeps): Promise<SymbolInfo[]> {
  if (s.markets === 'chart') {
    const c = d.chart();
    return c && c.kind === kind ? [{ symbol: c.symbol, base: c.symbol, quote: '' }] : [];
  }
  const all = (await fetchSymbols(kind)).symbols;
  if (s.markets === 'list') {
    const want = s.list.split(/[\s,;]+/).filter(Boolean).map((x) => x.toLowerCase());
    return all.filter((x) => want.includes(x.symbol.toLowerCase()) || want.includes(x.base.toLowerCase()));
  }
  if (s.markets === 'group') return all.filter((x) => (x.market ?? '') === s.group);
  const n = s.markets === 'top10' ? 10 : s.markets === 'top25' ? 25 : s.markets === 'top50' ? 50 : Infinity;
  return all.slice(0, n);
}

export function makeCollector(d: CollectorDeps) {
  return async (s: AtSettings, from: number, to: number, only: string[] | undefined, signal: AbortSignal): Promise<AtCollected> => {
    const strats = REPORT_STRATEGIES.filter((x) => !x.tfProblem(s.tf) && (!only || only.includes(x.id)));
    const out: AtCollected = {
      trades: [],
      signals: [],
      states: {},
      bars: new Map(),
      primaries: strats.filter((x) => !x.secondaryOnly && !x.state).map((x) => x.id),
      secondaries: strats.map((x) => x.id),
      markets: 0,
      notes: [],
    };
    const tasks: Array<{ kind: string; info: SymbolInfo }> = [];
    for (const kind of s.feeds) {
      try {
        for (const info of await marketsOf(s, kind, d)) tasks.push({ kind, info });
      } catch (e) {
        out.notes.push(`${d.venueOf(kind)}: market list failed (${String((e as Error)?.message ?? e).slice(0, 60)})`);
      }
    }
    if (!tasks.length) throw new Error('no markets to trade: check the feeds / markets snapshot');
    const warm = Math.max(10 * DAY, 400 * s.tf, ...strats.map((x) => (x.warmDays ?? 0) * DAY));
    let next = 0;
    const worker = async () => {
      while (!signal.aborted && next < tasks.length) {
        const { kind, info } = tasks[next++];
        const venue = d.venueOf(kind);
        const m = `${venue}|${info.symbol}`;
        try {
          const rb = await loadRange(kind, info.symbol, s.tf, from - warm, to, signal, { fresh: true });
          if (rb.bars.length < 60) {
            out.notes.push(`${info.symbol}: too little history`);
            continue;
          }
          out.markets++;
          out.bars.set(m, { kind, bars: rb.bars.filter((b) => b.t >= from) });
          for (const st of strats) {
            if (st.state) {
              (out.states[st.id] ??= {})[m] = st.state(rb.bars, s.tf);
              continue;
            }
            let all: BtTrade[];
            try {
              all = st.run(rb.bars, info.symbol, venue, s.tf, await strategyCtx(st, kind, info.symbol, s.tf, from - warm, to, signal, info.pip));
            } catch (e) {
              if (out.notes.length < 12) out.notes.push(`${st.name} failed on ${info.symbol}: ${String((e as Error)?.message ?? e).slice(0, 60)}`);
              continue;
            }
            for (const t of all) t.strategy = st.id;
            const inRange = all.filter((t) => t.tFill >= from && t.tFill < to);
            if (st.secondaryOnly) out.signals.push(...inRange);
            else out.trades.push(...inRange);
          }
        } catch (e) {
          if (signal.aborted) return;
          if (out.notes.length < 12) out.notes.push(`${info.symbol}: ${String((e as Error)?.message ?? e).slice(0, 80)}`);
        }
        await new Promise((r) => setTimeout(r, 0));
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (signal.aborted) throw new DOMException('stopped', 'AbortError');
    if (!out.markets) throw new Error(`no market loaded: ${out.notes.slice(0, 2).join(' · ') || 'downloads failed'}`);
    return out;
  };
}
