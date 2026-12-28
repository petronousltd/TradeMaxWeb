/**
 * Data-quality marks: a small dot on every tool in the Indicators & Strategies menus saying whether that
 * indicator gets REAL data on the current feed, only ESTIMATED data, or data that is NOT MEANINGFUL for it
 * (plus SIMULATED for the demo feed). Hover for the reason. Recomputed every 2 s and on feed changes.
 * What each tool reads: src/ui/dataNeeds.ts. Settings, scan buttons and calculators have no mark.
 *
 * Badges are drawn with CSS (::after + data attributes) and add no text nodes, so label-based code such as
 * the command-icon matcher is unaffected.
 *
 * Usage (after the ribbon dropdowns exist):
 *   import { mountDataQuality } from './ui/dataQuality';
 *   mountDataQuality({ app });
 */
import type { OrderflowApp } from '../app';
import { cryptoMarket, generatedIndex } from '../feeds/marketKind';
import { type Need, needOf } from './dataNeeds';
import { flatVolume, realVolumeMarket } from './sourceCandles';
import { nameOf } from './timeframeBadges';
import { timeframeFor } from './timeframeGuide';

export type Quality = 'real' | 'partial' | 'estimated' | 'none' | 'sim' | 'unknown';

export type { Need } from './dataNeeds';

/** How good the current feed's trade stream is. */
export function feedTradeQuality(kind: string, bridgeMode?: 'trade' | 'quote'): Quality {
  if (kind === 'synthetic') return 'sim';
  if (kind === 'deriv' || kind === 'weltrade') return 'none';
  // London Strategic Edge: ticks with bid / ask but no aggressor flag, and forex ticks carry no traded volume.
  if (kind === 'finnhub' || kind === 'alpaca' || kind === 'oanda' || kind === 'lse') return 'estimated';
  if (kind === 'mt5') return bridgeMode === 'trade' ? 'real' : bridgeMode === 'quote' ? 'estimated' : 'unknown';
  if (kind === 'csv') return 'unknown';
  if (kind === 'atas' || kind.startsWith('atas:')) return 'real'; // ATAS (and its Rithmic/CQG… presets) sends the exchange aggressor side of every trade
  // Brokers & data vendors: dxFeed TimeAndSale and Rithmic LastTrade have the exchange aggressor side; IB / IQFeed / Exante prints are
  // classified by the quote rule against the bid/ask at trade time (see feedQualityNote).
  if (kind === 'ib' || kind === 'iqfeed' || kind === 'exante' || kind === 'dxfeed' || kind.startsWith('dxfeed:') || kind === 'dxfeed-bridge' || kind === 'rithmic') return 'real';
  return 'real'; // exchange feeds, multi-venue, TradingView→free source, NinjaTrader / Apex
}

/**
 * Extra caveat for feeds rated 'real' whose aggressor side is inferred rather than exchange-reported:
 * IB tick-by-tick AllLast, IQFeed and Exante prints are classified by the quote rule (print vs. the prevailing
 * bid/ask, tick rule inside the spread). Undefined when the side is exchange-reported.
 */
export function feedQualityNote(kind: string): string | undefined {
  if (kind === 'ib' || kind === 'iqfeed' || kind === 'exante')
    return 'Aggressor side by quote rule (print vs. bid/ask at trade time; tick rule inside the spread) — this vendor sends no aggressor flag.';
  return undefined;
}

export interface QualityInput {
  kind: string;
  bridgeMode?: 'trade' | 'quote';
  /** The chart's symbol. */
  symbol?: string;
  /** The bars carry no volume, or the same number on every bar. */
  flat?: boolean;
  /** A crypto market (the exchanges publish its liquidations). */
  crypto?: boolean;
  hasDepth: boolean;
  /** Closed bars built from real trades vs. all loaded closed bars. */
  exactBars: number;
  totalBars: number;
}

/** Quality of one indicator need on the current feed, with the reason shown in the tooltip. */
export function qualityFor(need: Need, q: QualityInput): { level: Quality; why: string } {
  const feed = feedTradeQuality(q.kind, q.bridgeMode);
  if (feed === 'sim') return { level: 'sim', why: 'Simulated demo market — not real data.' };
  if (need === 'price') return { level: 'real', why: 'Uses prices only — accurate on this feed.' };
  if (need === 'liquidations') {
    if (!q.crypto) return { level: 'none', why: 'Liquidations are published by crypto exchanges only.' };
    return { level: 'estimated', why: 'Works from the liquidations the crypto exchanges publish and from estimates — never the full list.' };
  }
  if (need === 'book') {
    if (!q.hasDepth) return { level: 'none', why: 'This feed has no order-book depth, so book-based readings are unavailable.' };
    return { level: 'partial', why: 'Uses the visible order book (top levels, sampled) since you connected — no history; icebergs/spoofing are inferred.' };
  }
  const mixed = need === 'mixed' || need === 'mixed+';
  const byVolume = mixed || need === 'volume' || need === 'volume+';
  const made = generatedIndex(q.kind, q.symbol);
  if (feed === 'none' || (q.flat && byVolume)) {
    const other = need.endsWith('+') && q.flat && !made ? realVolumeMarket(q.symbol ?? '') : undefined;
    if (other)
      return { level: 'estimated', why: `This feed has no traded volume, so with its volume source on Auto the tool reads ${other.symbol} volume from another exchange. Real volume, but not from your market.` };
    const lack = made
      ? 'Synthetic index: computer-generated prices with no real buyers, sellers or volume'
      : 'This feed sends price quotes only: no traded volume and no buyer / seller side';
    if (mixed) return { level: 'estimated', why: `${lack}. The price part of this tool is accurate; its volume part is not.` };
    return { level: 'none', why: `${lack} — ${byVolume ? 'volume' : 'order-flow'} readings are not meaningful.` };
  }
  if (feed === 'estimated') {
    if (mixed) return { level: 'estimated', why: 'The price part of this tool is accurate; its volume part uses tick volume, an estimate.' };
    return {
      level: 'estimated',
      why: byVolume ? 'Tick volume, not traded volume — an estimate.' : 'No real aggressor side on this feed (tick/quote rule) — delta, absorption and prints are estimates.',
    };
  }
  if (feed === 'unknown') return { level: 'unknown', why: 'Quality depends on the data source (connect the bridge / check your file).' };
  // Real trade stream: exact only where bars were built from real trades.
  if (byVolume) return { level: 'real', why: mixed ? 'Uses prices and real traded volume.' : 'Real traded volume.' };
  if (q.exactBars === 0) return { level: 'estimated', why: 'Real trades only from now on — all loaded history is candle-estimated (≈). Accurate on bars traded after Start.' };
  if (q.exactBars < q.totalBars * 0.95)
    return { level: 'partial', why: `Real trade data on the last ${q.exactBars} bars; ${q.totalBars - q.exactBars} older bars are candle-estimated (≈).` };
  const note = feedQualityNote(q.kind);
  return { level: 'real', why: note ? `Real trade-by-trade data. ${note}` : 'Real trade-by-trade data with aggressor side.' };
}

const SYM: Record<Quality, string> = { real: '●', partial: '◐', estimated: '≈', none: '✕', sim: 'S', unknown: '?' };
const NAME: Record<Quality, string> = { real: 'Real', partial: 'Real (recent bars)', estimated: 'Estimated', none: 'Not meaningful', sim: 'Simulated', unknown: 'Unknown' };

export function mountDataQuality(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  if (!document.getElementById('dq-style')) {
    const st = document.createElement('style');
    st.id = 'dq-style';
    st.textContent = `
      [data-dq]{position:relative}
      [data-dq]::after{content:attr(data-dq-sym);position:absolute;left:2px;top:1px;font:700 9px/1 system-ui,sans-serif;pointer-events:none}
      [data-dq="real"]::after{color:#26a69a}
      [data-dq="partial"]::after{color:#8bc34a}
      [data-dq="estimated"]::after{color:#f2b705}
      [data-dq="none"]::after{color:#ef5350}
      [data-dq="sim"]::after,[data-dq="unknown"]::after{color:#a8957d}
      .dq-legend{display:flex;gap:8px;flex-wrap:wrap;margin:-2px 0 6px;font-size:10px;color:var(--muted)}
      .dq-legend b{font-weight:700}`;
    document.head.append(st);
  }

  const feedKind = () => (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? '';

  const update = () => {
    const closed = (app.fp?.bars ?? []).slice(0, -1);
    const feed = app.feed as (typeof app.feed & { bridge?: { hello?: { mode?: 'trade' | 'quote' } } }) | undefined;
    const input: QualityInput = {
      kind: feedKind(),
      bridgeMode: feed?.bridge?.hello?.mode,
      symbol: app.feed?.symbol,
      flat: flatVolume(app.fp?.bars ?? []),
      crypto: cryptoMarket(feedKind(), app.feed?.symbol),
      hasDepth: !!feed?.hasDepth,
      exactBars: closed.reduce((n, b) => n + (b.approx ? 0 : 1), 0),
      totalBars: closed.length,
    };
    for (const el of document.querySelectorAll<HTMLElement>('.rdd-menu:not(.rdd-plain) .ofsTog, .rdd-menu:not(.rdd-plain) .rbig, .rdd-menu:not(.rdd-plain) label')) {
      if (el.classList.contains('rdd-btn') || el.parentElement?.closest('label')) continue;
      const id = el.id || el.querySelector('input')?.id || '';
      const label = nameOf(el);
      const need = needOf(el.parentElement?.dataset.ofs ? `ofs:${el.parentElement.dataset.ofs}` : id, label) ?? (timeframeFor(id, label) === undefined ? 'price' : undefined);
      if (!need) continue;
      const { level, why } = app.feed ? qualityFor(need, input) : { level: 'unknown' as Quality, why: 'No feed connected yet. Connect one to see how good its data is for this tool.' };
      if (el.dataset.dqTitled === undefined) el.dataset.dqTitled = el.title || '';
      el.dataset.dq = level;
      el.dataset.dqSym = SYM[level];
      el.title = `${el.dataset.dqTitled ? `${el.dataset.dqTitled}\n\n` : ''}Data: ${NAME[level]} — ${why}`;
    }
    // One legend line per menu that has badges.
    for (const menu of document.querySelectorAll<HTMLElement>('.rdd-menu:not(.rdd-plain)')) {
      if (menu.querySelector('.dq-legend') || !menu.querySelector('[data-dq]')) continue;
      const lg = document.createElement('div');
      lg.className = 'dq-legend';
      lg.innerHTML =
        '<span><b style="color:#26a69a">●</b> real</span><span><b style="color:#8bc34a">◐</b> real on recent bars</span>' +
        '<span><b style="color:#f2b705">≈</b> estimated</span><span><b style="color:#ef5350">✕</b> not meaningful</span><span><b style="color:#a8957d">?</b> connect a feed first</span>';
      menu.querySelector('h5')?.after(lg);
    }
  };

  update();
  setInterval(update, 2000);
  document.getElementById('feed')?.addEventListener('change', () => setTimeout(update, 50));
}
