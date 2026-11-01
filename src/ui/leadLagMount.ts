/**
 * Indicators → Institutional ▾ → "⚛ Cross-exchange lead-lag" window (math in src/indicators/leadLag.ts): streams the
 * chart's coin on Binance, Bybit, OKX, Coinbase and Hyperliquid (only while the window is open), samples them every
 * 100 ms and shows each venue's gap to Binance, which venue leads and by how many ms, and live catch-up alerts —
 * Binance moved ≥ 5 bp in a second and a venue has not followed yet. On real archives (scripts/leadLagStudy.ts) the
 * follower then moved Binance's way 84 % of the time over the next 1–2 s (≈ 4 bp: a timing confirmation, not a trade
 * on its own after costs). When the chart's own venue is the one lagging, the alert is also marked on the chart.
 *
 * Usage (main.ts, before mountRibbonDropdowns): mountLeadLag({ app });
 */
import type { OrderflowApp } from '../app';
import type { MarketFeed } from '../feeds/feed';
import { createFeed } from '../feeds/registry';
import { splitSymbol } from '../exec/tradeCalc';
import { LeadLagMeter, LeadLagRow } from '../indicators/leadLag';

const VENUES: Array<{ kind: string; label: string; symbol: (base: string) => string }> = [
  { kind: 'binance', label: 'Binance', symbol: (b) => `${b}USDT` },
  { kind: 'bybit', label: 'Bybit', symbol: (b) => `${b}USDT` },
  { kind: 'okx', label: 'OKX', symbol: (b) => `${b}-USDT-SWAP` },
  { kind: 'coinbase', label: 'Coinbase', symbol: (b) => `${b}-USD` },
  { kind: 'hyperliquid', label: 'Hyperliquid', symbol: (b) => b },
];
const CRYPTO_BASE = /^(BTC|ETH|SOL|XRP|DOGE|BNB|ADA|LINK|AVAX|LTC|DOT|SUI|TON)$/;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const f = (x: number, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : '—');

export function mountLeadLag(ctx: { app: OrderflowApp }): { destroy(): void } {
  const { app } = ctx;
  let meter: LeadLagMeter | undefined;
  let feeds: Array<{ kind: string; feed: MarketFeed; status: string }> = [];
  let base = 'BTC';
  let timer: ReturnType<typeof setInterval> | undefined;
  let rows: LeadLagRow[] = [];
  let lastAlert = 0;
  const alerts: string[] = [];
  const bodies = new Set<HTMLElement>();

  const chartBase = () => {
    const sym = app.feed?.symbol ?? '';
    const b = (splitSymbol(sym).base ?? sym.toUpperCase()).replace(/^XBT$/, 'BTC');
    return CRYPTO_BASE.test(b) ? b : 'BTC';
  };
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
    for (const x of feeds) x.feed.stop();
    feeds = [];
    meter = undefined;
  };
  const start = () => {
    stop();
    base = chartBase();
    const m = new LeadLagMeter(
      VENUES.map((v) => v.kind),
      'binance',
    );
    meter = m;
    for (const v of VENUES) {
      const feed = createFeed(v.kind, v.symbol(base));
      if (!feed) continue;
      const entry = { kind: v.kind, feed, status: 'connecting' };
      feed.onTrade((t) => m.add(v.kind, t.price));
      feed.onStatus((s) => (entry.status = s));
      feed.start();
      feeds.push(entry);
    }
    let k = 0;
    timer = setInterval(() => {
      m.sample();
      if (++k % 10 === 0) update(); // rows + render once a second
    }, m.stepMs);
  };

  const update = () => {
    if (!meter) return;
    rows = meter.rows();
    const chartKind = app.feed?.feedKind ?? '';
    const now = Date.now();
    for (const r of rows) {
      if (!r.catchUp || now - lastAlert < 15_000) continue;
      const v = VENUES.find((x) => x.kind === r.venue)!;
      const text = `${base}: Binance ${r.catchUp.refMoveBp > 0 ? '+' : ''}${f(r.catchUp.refMoveBp)} bp in 1 s, ${v.label} only ${f(r.catchUp.moveBp)} bp → catch-up ${r.catchUp.dir > 0 ? '↑' : '↓'} expected (84 % in the study)`;
      alerts.unshift(`${new Date(now).toLocaleTimeString()} · ${text}`);
      alerts.length = Math.min(alerts.length, 8);
      lastAlert = now;
      if (r.venue === chartKind && app.lastTrade) {
        app.plugins.addMarker({ kind: 'marker', ts: app.lastTrade.ts, price: app.lastTrade.price, color: r.catchUp.dir > 0 ? '#26a69a' : '#ef5350', label: `catch-up ${r.catchUp.dir > 0 ? '↑' : '↓'}`, source: 'lead-lag' });
        app.pushEvent({ ts: now, level: 'signal', text: `[Lead-lag] ${text}` });
      }
    }
    render();
  };

  const html = () => {
    const warm = meter ? meter.samples : 0;
    const status = (k: string) => feeds.find((x) => x.kind === k)?.status ?? '—';
    return `<div class="qf-win">
<h4>${esc(base)} across exchanges · vs Binance (the leader in the study)</h4>
<table>
<tr><th>Venue</th><th class="v">Price</th><th class="v">Gap</th><th class="v">Lag</th><th class="v">Corr</th><th>Now</th></tr>
${rows
  .map((r) => {
    const v = VENUES.find((x) => x.kind === r.venue)!;
    const lag = r.venue === 'binance' ? 'reference' : !Number.isFinite(r.r) ? 'warming up' : r.lagMs > 0 ? `follows by ${r.lagMs} ms` : r.lagMs < 0 ? `leads by ${-r.lagMs} ms` : 'in step';
    const now = r.catchUp ? `<b class="${r.catchUp.dir > 0 ? 'good' : 'bad'}">catch-up ${r.catchUp.dir > 0 ? '↑' : '↓'}</b>` : `<span class="mu">${esc(status(r.venue))}</span>`;
    return `<tr><td>${v.label}${app.feed?.feedKind === r.venue ? ' <span class="mu">(chart)</span>' : ''}</td><td class="v">${Number.isFinite(r.price) ? r.price.toLocaleString(undefined, { maximumFractionDigits: 4 }) : '—'}</td><td class="v">${r.venue === 'binance' ? '' : `${f(r.gapBp)} bp`}</td><td class="v">${lag}</td><td class="v">${f(r.r, 2)}</td><td>${now}</td></tr>`;
  })
  .join('')}
</table>
<p class="mu">${warm < 600 ? `Warming up: ${Math.round(warm / 10)} s of the 60 s needed for the lag estimate. ` : ''}Sampled every 100 ms over the last ${Math.round(warm / 10)} s.</p>
<h4>Catch-up alerts</h4>
${alerts.length ? `<table>${alerts.map((a) => `<tr><td>${esc(a)}</td></tr>`).join('')}</table>` : '<p class="mu">None yet — fires when Binance moves ≥ 5 bp in a second and another venue has moved less than half of that.</p>'}
<h4>Evidence (Binance vs Bybit BTC trade archives, 100 ms clock)</h4>
<p class="mu">Moves are almost simultaneous (correlation peak at 0 ms, r 0.56) with a slight Binance lead (+200 ms: 0.052 vs 0.044 the other way). Catch-up when Binance led: Bybit followed 84 % of the time over the next 1–2 s, ≈ 4.3 bp — less than a taker round trip (≈ 8–11 bp), so use it to time entries on the lagging venue, not as a trade on its own. When Bybit led, Binance did not follow (43–54 %): price discovery happens on Binance. Re-run: <code>npx vite-node scripts/leadLagStudy.ts</code>.</p>
</div>`;
  };
  function render(): void {
    for (const b of bodies) b.innerHTML = html();
  }

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'lead-lag',
        title: '⚛ Cross-exchange lead-lag',
        build: (body: HTMLElement) => {
          bodies.add(body);
          if (!meter || base !== chartBase()) start();
          body.innerHTML = html();
          return () => {
            bodies.delete(body);
            if (!bodies.size) stop(); // no extra exchange connections while the window is closed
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
    btn.textContent = '⚛ Cross-exchange lead-lag';
    btn.title = 'Which exchange moves first right now, and live catch-up alerts (Binance vs Bybit, OKX, Coinbase, Hyperliquid)';
    btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'lead-lag' } })));
    col.append(btn);
  }

  return { destroy: stop };
}
