/**
 * The extra inputs a Report strategy's chart tool uses (src/report/strategies.ts `needs` / RunCtx): real
 * higher-timeframe history loaded from the venue (as the chart's BOE, Spike Sniper and CRT·Loc windows load it), the
 * economic calendar (ICC, CRT·Loc news blackouts) and the symbol's tick size (the chart's row size). Loaded once per
 * market and timeframe; loadRange caches the candles.
 */
import { fetchCalendar, filterEvents, type CalendarEvent } from '../analysis/calendar';
import { loadRange } from './data';
import type { ReportStrategy, RunCtx } from './strategies';

let news: { at: number; ev: CalendarEvent[] } | undefined;
/** High-impact events from the app's calendar (it holds the current week only); [] when it cannot be loaded. */
async function highImpactNews(): Promise<CalendarEvent[]> {
  if (news && Date.now() - news.at < 3_600_000) return news.ev;
  let ev: CalendarEvent[] = [];
  try {
    ev = filterEvents(await fetchCalendar(false), 'High');
  } catch {
    ev = [];
  }
  news = { at: Date.now(), ev };
  return ev;
}

/** The RunCtx for one strategy on one market: `from` is where the market's bars start (the warm-up), `to` its end. */
export async function strategyCtx(st: ReportStrategy, kind: string, symbol: string, tf: number, from: number, to: number, signal: AbortSignal, tick?: number): Promise<RunCtx> {
  const ctx: RunCtx = tick && tick > 0 ? { tick, kind } : { kind };
  const need = st.needs?.(tf, symbol, kind);
  if (!need) return ctx;
  for (const h of need.htf ?? []) {
    if (!(h.tf > 0)) continue;
    try {
      const rb = await loadRange(kind, symbol, h.tf, from - h.count * h.tf, to, signal);
      (ctx.ext ??= {})[h.tf] = rb.bars.filter((b) => b.t + h.tf <= to);
    } catch {
      if (signal.aborted) throw new DOMException('stopped', 'AbortError');
    }
  }
  // Paired markets (same venue and timeframe, same period): a leg that cannot load is left out.
  for (const sym of need.pair ?? []) {
    try {
      const rb = await loadRange(kind, sym, tf, from, to, signal);
      (ctx.legs ??= {})[sym] = rb.bars.filter((b) => b.t + tf <= to);
    } catch {
      if (signal.aborted) throw new DOMException('stopped', 'AbortError');
    }
  }
  if (need.news) ctx.news = await highImpactNews();
  return ctx;
}
