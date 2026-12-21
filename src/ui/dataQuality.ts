/**
 * Data-quality badges: a small dot on every indicator in the Indicators dropdown menus saying whether that
 * indicator gets REAL data on the current feed, only ESTIMATED data, or data that is NOT MEANINGFUL for it
 * (plus SIMULATED for the demo feed). Hover for the reason. Recomputed every 2 s and on feed changes.
 *
 * Badges are drawn with CSS (::after + data attributes) and add no text nodes, so label-based code such as
 * the command-icon matcher is unaffected.
 *
 * Usage (after the ribbon dropdowns exist):
 *   import { mountDataQuality } from './ui/dataQuality';
 *   mountDataQuality({ app });
 */
import type { OrderflowApp } from '../app';

export type Quality = 'real' | 'partial' | 'estimated' | 'none' | 'sim' | 'unknown';

/** What an indicator needs to be accurate. */
export type Need = 'trades' | 'book' | 'volume' | 'price';

/** Indicator label (as shown in the menus) → what it needs. Unlisted labels default to 'price'. */
const NEEDS: Record<string, Need> = {
  // Per-trade aggressor data (footprint, delta, prints).
  'Big prints': 'trades', 'Δ surge': 'trades', 'Imb zones': 'trades', 'Dir POC': 'trades', Pulse: 'trades',
  'HVN profile': 'trades', HVN: 'trades', 'Wick POC': 'trades', 'Vol ladders': 'trades', Auctions: 'trades',
  'Flow control': 'trades', 'CVD VWAP': 'trades', 'Δ reversal': 'trades', 'CVD div': 'trades', 'Δ analysis': 'trades',
  'Abs candle': 'trades', 'Session VP': 'trades', 'Swing profile': 'trades', 'HTF candles': 'trades', 'Failed auct.': 'trades',
  'Cumulative delta': 'trades', 'HVN / LVN': 'trades', 'Big prints / sweeps': 'trades',
  // Order-book depth.
  Pressure: 'book', 'Liquidity heatmap': 'book',
  // Volume (real volume matters, side does not).
  'Vol spikes': 'volume', 'Vol setups': 'volume', 'Multi VWAP': 'volume', 'VWAP trend': 'volume', 'VWAP ±σ': 'volume',
};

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
  if (kind === 'ib' || kind === 'iqfeed' || kind === 'exante' || kind === 'dxfeed' || kind.startsWith('dxfeed:') || kind === 'rithmic') return 'real';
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
  if (need === 'book') {
    if (!q.hasDepth) return { level: 'none', why: 'This feed has no order-book depth, so book-based readings are unavailable.' };
    return { level: 'partial', why: 'Uses the visible order book (top levels, sampled) since you connected — no history; icebergs/spoofing are inferred.' };
  }
  if (feed === 'none') {
    return {
      level: 'none',
      why:
        need === 'volume'
          ? 'Synthetic index: "volume" is a tick count from a random generator — not market volume.'
          : 'Synthetic index: computer-generated ticks with no real buyers/sellers — order-flow readings are not meaningful.',
    };
  }
  if (feed === 'estimated') {
    return {
      level: 'estimated',
      why: need === 'volume' ? 'Tick volume, not traded volume — an estimate.' : 'No real aggressor side on this feed (tick/quote rule) — delta, absorption and prints are estimates.',
    };
  }
  if (feed === 'unknown') return { level: 'unknown', why: 'Quality depends on the data source (connect the bridge / check your file).' };
  // Real trade stream: exact only where bars were built from real trades.
  if (need === 'volume') return { level: 'real', why: 'Real traded volume.' };
  if (q.exactBars === 0) return { level: 'estimated', why: 'Real trades only from now on — all loaded history is candle-estimated (≈). Accurate on bars traded after Start.' };
  if (q.exactBars < q.totalBars * 0.95)
    return { level: 'partial', why: `Real trade data on the last ${q.exactBars} bars; ${q.totalBars - q.exactBars} older bars are candle-estimated (≈).` };
  const note = feedQualityNote(q.kind);
  return { level: 'real', why: note ? `Real trade-by-trade data. ${note}` : 'Real trade-by-trade data with aggressor side.' };
}

const SYM: Record<Quality, string> = { real: '●', partial: '◐', estimated: '≈', none: '✕', sim: 'S', unknown: '?' };
const NAME: Record<Quality, string> = { real: 'Real', partial: 'Real (recent bars)', estimated: 'Estimated', none: 'Not meaningful', sim: 'Simulated', unknown: 'Unknown' };

/** The command label of a menu item, without its glyph, gear, count or caret. */
function labelOf(el: HTMLElement): string {
  if (el.tagName === 'LABEL') return (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  const glyph = el.querySelector(':scope > span');
  let t = '';
  for (const n of Array.from(el.childNodes)) if (n !== glyph && !(n instanceof HTMLElement && /gear|count/.test(n.className))) t += n.textContent ?? '';
  return t.replace(/[▾▸⚙]/g, '').replace(/\s+/g, ' ').trim();
}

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
      hasDepth: !!feed?.hasDepth,
      exactBars: closed.reduce((n, b) => n + (b.approx ? 0 : 1), 0),
      totalBars: closed.length,
    };
    for (const el of document.querySelectorAll<HTMLElement>('.rdd-menu:not(.rdd-plain) .ofsTog, .rdd-menu:not(.rdd-plain) .rbig, .rdd-menu:not(.rdd-plain) label')) {
      const label = labelOf(el);
      if (!label) continue;
      const need: Need = NEEDS[label] ?? 'price';
      const { level, why } = app.feed ? qualityFor(need, input) : { level: 'unknown' as Quality, why: 'Press Start to check the data quality.' };
      if (el.dataset.dqTitled === undefined) el.dataset.dqTitled = el.title || '';
      // Price-only tools stay unbadged when real, so the menus stay quiet; everything else shows its state.
      if (need === 'price' && level === 'real') {
        delete el.dataset.dq;
        delete el.dataset.dqSym;
        el.title = el.dataset.dqTitled;
        continue;
      }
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
        '<span><b style="color:#f2b705">≈</b> estimated</span><span><b style="color:#ef5350">✕</b> not meaningful</span>';
      menu.querySelector('h5')?.after(lg);
    }
  };

  update();
  setInterval(update, 2000);
  document.getElementById('feed')?.addEventListener('change', () => setTimeout(update, 50));
}
