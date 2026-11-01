/**
 * Indicators → Institutional ▾ → "🏦 FX venue liquidity" window for the institutional FX venue feeds (src/feeds/venue):
 * each venue's own book side by side (best bid / ask, sizes, spread, displayed depth near the mid, order counts when
 * the venue publishes them), which venue drives the DOM / heatmap, and the data badge per venue — how many trade
 * sides came from the venue itself vs inferred from its book. The books are compared, never merged.
 *
 * Usage (main.ts, before mountRibbonDropdowns): mountFxVenues({ app });
 */
import type { OrderflowApp } from '../app';
import { MultiVenueFxFeed } from '../feeds/venue';
import { FixVenueFeed } from '../feeds/venue/fixVenueFeed';
import { VenueBook, venueComparison, VenueStream } from '../feeds/venue/normalize';
import { VenueReplayFeed } from '../feeds/venue/venueFile';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const big = (x: number | undefined) => (x === undefined || !Number.isFinite(x) ? '—' : x >= 1e6 ? `${(x / 1e6).toFixed(x >= 1e8 ? 0 : 1)}M` : x >= 1e3 ? `${(x / 1e3).toFixed(0)}k` : x.toFixed(0));
const px = (x: number | undefined, d: number) => (x === undefined ? '—' : x.toFixed(d));
const sum = (m: Map<number, number>) => [...m.values()].reduce((a, x) => a + x, 0);

interface Source {
  label: string;
  stream: VenueStream;
  status: string;
}

export function mountFxVenues(ctx: { app: OrderflowApp }): { destroy(): void } {
  const { app } = ctx;
  const bodies = new Set<HTMLElement>();
  let timer: ReturnType<typeof setInterval> | undefined;

  const sources = (): { multi?: MultiVenueFxFeed; list: Source[] } => {
    const f = app.feed;
    if (f instanceof MultiVenueFxFeed)
      return { multi: f, list: f.legs.map((l) => ({ label: l.feed.profile.short, stream: l.feed.stream, status: l.status === 'live' ? 'live' : `${l.status}${l.detail ? `: ${l.detail}` : ''}` })) };
    if (f instanceof FixVenueFeed) return { list: [{ label: f.profile.short, stream: f.stream, status: f.lastNotice || 'live' }] };
    if (f instanceof VenueReplayFeed) return { list: [{ label: `${f.stream.venue.toUpperCase()} (file)`, stream: f.stream, status: 'replay' }] };
    return { list: [] };
  };

  const html = (): string => {
    const { multi, list } = sources();
    if (!list.length)
      return `<div class="llw"><p class="mu">Pick an institutional FX feed in Home → Feed: <b>LMAX</b>, <b>Cboe FX</b>, <b>FX multi-venue</b>, or a <b>venue history file</b> (Cboe DataShop / EBS DataMine). Set the sessions up in Tools → Connections.</p></div>`;
    const books: VenueBook[] = list.map((s) => s.stream.book);
    const mid = books.map((b) => (b.bestBid() !== undefined && b.bestAsk() !== undefined ? (b.bestBid()! + b.bestAsk()!) / 2 : undefined)).find((x) => x !== undefined);
    const pip = mid !== undefined && mid > 20 ? 0.01 : 0.0001;
    const d = pip === 0.01 ? 3 : 5;
    const rows = venueComparison(books, 5 * pip);
    const active = multi?.activeBookVenue();
    const live = (s: Source) => s.status === 'live' || s.status === 'replay';
    return `<div class="llw">
<h4>${esc(app.feed?.symbol ?? '')} · each venue's own book${multi ? ' (compared, not merged)' : ''}</h4>
<table>
<tr><th>Venue</th><th class="v">Bid</th><th class="v">Size</th><th class="v">Ask</th><th class="v">Size</th><th class="v">Spread</th><th class="v">Depth ±5 pip</th><th class="v">Orders</th>${multi ? '<th>DOM</th>' : ''}</tr>
${rows
  .map((r, i) => {
    const s = list[i];
    const b = books[i];
    const ord = b.bidOrders.size || b.askOrders.size ? `${sum(b.bidOrders)} / ${sum(b.askOrders)}` : '—';
    const dom = multi ? `<td>${s.status === 'live' ? `<label><input type="radio" name="fxv-dom" data-venue="${b.venue}"${active === b.venue ? ' checked' : ''}> show</label>` : ''}</td>` : '';
    return `<tr><td>${esc(s.label)}${live(s) ? '' : ` <span class="mu">${esc(s.status.slice(0, 120))}</span>`}</td><td class="v">${px(r.bid, d)}</td><td class="v">${big(r.bidSize)}</td><td class="v">${px(r.ask, d)}</td><td class="v">${big(r.askSize)}</td><td class="v">${r.spread !== undefined ? `${(r.spread / pip).toFixed(1)} pip` : '—'}</td><td class="v">${big(r.bidDepth)} / ${big(r.askDepth)}</td><td class="v">${ord}</td>${dom}</tr>`;
  })
  .join('')}
</table>
<h4>Data badge per venue</h4>
<table>
<tr><th>Venue</th><th class="v">Trades</th><th class="v">Side from venue</th><th class="v">Side inferred</th><th>Notes</th></tr>
${list
  .map((s) => {
    const st = s.stream.stats;
    const share = s.stream.venueSideShare();
    const codes = s.stream.codes.map ? `venue bought / sold codes learned: ${Object.entries(s.stream.codes.map).map(([k, v]) => `${k} = ${v}`).join(', ')}` : '';
    const note = !st.trades ? 'no prints on this feed (book only)' : share >= 0.99 ? 'real aggressor side on every trade' : share > 0 ? 'mixed: venue side where given, inferred elsewhere' : 'sides inferred from this venue’s book (quote rule)';
    return `<tr><td>${esc(s.label)}</td><td class="v">${st.trades.toLocaleString()}</td><td class="v">${st.trades ? `${(share * 100).toFixed(0)} %` : '—'}</td><td class="v">${st.inferredSide.toLocaleString()}</td><td>${esc([note, codes, st.crossed ? `${st.crossed} crossed-book updates` : ''].filter(Boolean).join(' · '))}</td></tr>`;
  })
  .join('')}
</table>
<p class="mu">Each venue keeps its own book, timestamps and message types (normalisation layer). ${multi ? 'Trades from every live venue feed the footprint / delta; the DOM and heatmap show the one venue picked above. ' : ''}A venue's book is that venue's liquidity only — not the whole FX market.</p>
</div>`;
  };

  function render(): void {
    for (const b of bodies) b.innerHTML = html();
  }

  const onPick = (e: Event) => {
    const t = e.target as HTMLInputElement | null;
    if (!t || t.name !== 'fxv-dom') return;
    const f = app.feed;
    if (f instanceof MultiVenueFxFeed) {
      f.bookVenue = t.dataset.venue;
      render();
    }
  };
  document.addEventListener('change', onPick);

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'fx-venues',
        title: '🏦 FX venue liquidity',
        build: (body: HTMLElement) => {
          bodies.add(body);
          body.innerHTML = html();
          timer ??= setInterval(render, 1000);
          return () => {
            bodies.delete(body);
            if (!bodies.size) {
              clearInterval(timer);
              timer = undefined;
            }
          };
        },
      },
    }),
  );

  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const group = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup') ?? []).find((g) => g.querySelector('.rcap')?.textContent?.trim() === 'Institutional');
  const col = group?.querySelector<HTMLElement>('.rcol2');
  if (col) {
    const btn = document.createElement('button');
    btn.textContent = '🏦 FX venue liquidity';
    btn.title = 'LMAX / Cboe FX / EBS (file) books side by side, which venue drives the DOM, and how many trade sides are real vs inferred';
    btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'fx-venues' } })));
    col.append(btn);
  }

  return {
    destroy: () => {
      clearInterval(timer);
      timer = undefined;
      document.removeEventListener('change', onPick);
    },
  };
}
