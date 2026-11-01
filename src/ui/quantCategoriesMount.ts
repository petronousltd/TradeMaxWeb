/**
 * Trade ribbon → "Winning setups (70 %+)": one dropdown button per asset class — 💱 Forex, ₿ Crypto, 🥇 Gold,
 * 📈 Stocks, 📊 Indices, 🎲 Synthetics (Deriv), 🛢 Commodities & Metals. Each lists the strategies that passed the quant study on that class's real market data
 * (src/setups/quantStudy.ts: ≥ 70 % winners, positive average R after costs, holding up on the newest 30 %).
 *  - Pick a setup → the chart switches to its market (Forex: Kraken FX) and timeframe, the strategy is enabled and
 *    its setups are drawn.
 *  - "Scan all … markets" opens the class window and checks every listed setup on every market of the class for a
 *    trade right now (entry / stop / target from the latest closed candles).
 *
 *  - Live check: every setup's live results since tracking began are shown next to the study's; once it has
 *    >= 10 live trades with under 55 % winners or a negative average it is flagged and dropped from "Verified only".
 *
 * Usage (main.ts, after mountVerifiedStrategies): mountQuantCategories({ app, setups });
 */
import type { OrderflowApp } from '../app';
import type { SetupEngine } from '../setups/engine';
import { PriceGrid } from '../core/types';
import { fetchHistoryBars } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import { fpToSBar } from '../setups/engine';
import { Opportunity, scanOpportunity } from '../setups/opportunity';
import { FORWARD_RULE, forwardKey, ForwardStats, forwardStats, QUANT, QUANT_CATS, QuantCat, QuantSetup, quantTfMs, setQuantDegraded } from '../setups/quantStudy';
import { detectorById } from '../setups/registry';

interface SetupsHandle {
  engine: SetupEngine;
  refresh(): void;
  autoChart: { get(): boolean; set(on: boolean): void };
}

const ICON: Record<QuantCat, string> = { forex: '💱', crypto: '₿', gold: '🥇', stocks: '📈', indices: '📊', synthetic: '🎲', commodities: '🛢' };
/** Market a category-wide setup opens on (Forex: Kraken FX, the feed with real FX trades). */
const HOME: Record<QuantCat, { venue: string; symbol: string }> = {
  forex: { venue: 'cx-kraken', symbol: 'EUR/USD' },
  crypto: { venue: 'binance', symbol: 'BTCUSDT' },
  gold: { venue: 'hyperliquid', symbol: 'xyz:GOLD' },
  stocks: { venue: 'hyperliquid', symbol: 'xyz:NVDA' },
  indices: { venue: 'hyperliquid', symbol: 'xyz:XYZ100' },
  synthetic: { venue: 'deriv', symbol: 'R_100' },
  commodities: { venue: 'hyperliquid', symbol: 'xyz:SILVER' },
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const pct = (x: number) => `${(x * 100).toFixed(0)}%`;
const fmtP = (v?: number) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(1) : Math.abs(v) >= 10 ? v.toFixed(2) : Number(v.toPrecision(6)).toString());

const CSS = `
.qc-btn{position:relative;min-width:64px}
.qc-btn .qc-n{position:absolute;top:2px;right:3px;min-width:14px;height:14px;padding:0 3px;border-radius:7px;background:var(--accent);color:#1a1000;font-size:9px;font-weight:700;line-height:14px}
.qc-btn .qc-n:empty{display:none}
.qc-btn.open{background:#2c1d14;border-color:var(--accent)}
.qc-menu{position:fixed;z-index:1500;width:480px;max-width:calc(100vw - 16px);max-height:72vh;overflow:auto;background:var(--panel);border:1px solid var(--border);border-top:2px solid var(--accent);border-radius:0 0 6px 6px;box-shadow:0 10px 28px rgba(0,0,0,.55);padding:8px 10px;font-size:12px}
.qc-menu h5{margin:0 0 4px;font-size:11px;color:var(--accent);letter-spacing:.3px;text-transform:uppercase}
.qc-menu .qc-sub{color:var(--muted);font-size:11px;margin-bottom:6px}
.qc-menu .qc-act{display:flex;gap:6px;margin-bottom:6px}
.qc-row{display:grid;grid-template-columns:1fr 34px 66px 46px 44px;gap:6px;align-items:center;padding:4px 6px;border-radius:4px;cursor:pointer}
.qc-row:hover{background:rgba(242,183,5,.1)}
.qc-row .good{color:#26a69a;font-weight:600}
.qc-row small{display:block;color:var(--muted);font-size:10px;font-weight:400}
.qc-head{color:var(--muted);font-size:10px;cursor:default}
.qc-head:hover{background:none}
.qc-none{color:var(--muted);padding:6px}
.qc-win{display:flex;flex-direction:column;height:100%;font-size:12px}
.qc-bar{display:flex;gap:8px;align-items:center;padding:8px;border-bottom:1px solid var(--border);flex-wrap:wrap}
.qc-scroll{overflow:auto;flex:1}
.qc-t{width:100%;border-collapse:collapse}
.qc-t th{position:sticky;top:0;background:#b71c1c;color:#fff;text-align:left;font-weight:600;padding:5px 6px;white-space:nowrap}
.qc-t td{padding:4px 6px;border-bottom:1px solid var(--border);white-space:nowrap}
.qc-t .good{color:#26a69a;font-weight:600}.qc-t .bad{color:#ef5350}
.qc-t button{font-size:11px;padding:1px 7px}
.qc-note{padding:6px 8px;color:var(--muted);font-size:11px;border-top:1px solid var(--border)}
`;

export function mountQuantCategories(ctx: { app: OrderflowApp; setups: SetupsHandle }): { destroy(): void } {
  const { app, setups } = ctx;
  const pane = document.querySelector<HTMLElement>('[data-rpane="tradeR"]');
  if (!pane || document.getElementById('qcGroup')) return { destroy() {} };
  if (!document.getElementById('qc-style')) {
    const st = document.createElement('style');
    st.id = 'qc-style';
    st.textContent = CSS;
    document.head.append(st);
  }

  // ── Live forward tracking (since tracking first started on this machine) ──
  const K_SINCE = 'trademax.quant.forwardSince.v1';
  let since = Date.now();
  try {
    const v = Number(localStorage.getItem(K_SINCE));
    if (v > 0) since = v;
    else localStorage.setItem(K_SINCE, String(since));
  } catch {
    /* tracking starts now */
  }
  let live = new Map<string, ForwardStats>();
  const flagged = new Set<string>();
  const recompute = () => {
    live = forwardStats(setups.engine.history, since);
    const bad = [...live].filter(([, st]) => st.degraded).map(([k]) => k);
    setQuantDegraded(bad);
    for (const k of bad) {
      if (flagged.has(k)) continue;
      flagged.add(k);
      const st = live.get(k)!;
      const [id, , sym, tf] = k.split('|');
      app.pushEvent({
        ts: Date.now(),
        level: 'warn',
        text: `[Live check] ${id} on ${sym} ${Math.round(Number(tf) / 60_000)}m fell short live: ${st.n} trades, ${pct(st.winRate)} winners, avg ${st.avgR.toFixed(2)} R — removed from Verified only until it recovers.`,
      });
    }
    for (const k of [...flagged]) if (!live.get(k)?.degraded) flagged.delete(k);
    if (bad.length) setups.refresh();
  };
  recompute();
  const offEngine = setups.engine.onEvent((e) => {
    if (e.type === 'won' || e.type === 'lost' || e.type === 'closed') {
      recompute();
      render();
    }
  });
  /** Live stats of a setup on one market (its own market for a single-market setup). */
  const liveOf = (s: QuantSetup, venue?: string, symbol?: string): ForwardStats | undefined => {
    const tf = quantTfMs(s.tf);
    if (venue && symbol) return live.get(forwardKey(s.id, venue, symbol, tf));
    if (s.venue && s.symbol) return live.get(forwardKey(s.id, s.venue, s.symbol, tf));
    return undefined;
  };
  const liveCell = (st?: ForwardStats) =>
    !st ? '<span class="muted">—</span>' : st.degraded ? `<b class="bad" title="Fell short live: removed from Verified only">⚠ ${pct(st.winRate)} (${st.n})</b>` : `<span class="${st.n >= FORWARD_RULE.minTrades ? 'good' : ''}">${pct(st.winRate)} (${st.n})</span>`;
  const liveNote = (s: QuantSetup) => {
    const st = liveOf(s);
    return st ? ` · live ${st.degraded ? '⚠ ' : ''}${pct(st.winRate)} (${st.n})` : '';
  };

  // ── Chart switching + enabling ──
  const switchTo = (venue: string, symbol: string, tf: string) => {
    const feed = document.getElementById('feed') as HTMLSelectElement | null;
    const sym = document.getElementById('symbol') as HTMLInputElement | null;
    const tfSel = document.getElementById('tf') as HTMLSelectElement | null;
    if (!feed || !sym || !tfSel) return;
    const ms = String(quantTfMs(tf));
    if (app.feed && feed.value === venue && app.feed.symbol.toUpperCase() === symbol.toUpperCase() && String(app.cfg.timeframeMs) === ms) return;
    if (app.feed) document.getElementById('stop')?.click();
    feed.value = venue;
    feed.dispatchEvent(new Event('change', { bubbles: true }));
    sym.value = symbol;
    sym.dispatchEvent(new Event('change', { bubbles: true }));
    if (Array.from(tfSel.options).some((o) => o.value === ms)) {
      tfSel.value = ms;
      tfSel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    document.getElementById('start')?.click();
  };
  const marketOf = (cat: QuantCat, s: QuantSetup) => (s.scope === 'market' && s.venue && s.symbol ? { venue: s.venue, symbol: s.symbol } : HOME[cat]);
  const apply = (cat: QuantCat, s: QuantSetup, venue?: string, symbol?: string) => {
    const m = venue && symbol ? { venue, symbol } : marketOf(cat, s);
    switchTo(m.venue, m.symbol, s.tf);
    setups.engine.setEnabled(s.id, true, { confirmKiller: true });
    setups.autoChart.set(true);
    setups.refresh();
    app.pushEvent({ ts: Date.now(), level: 'info', text: `[${QUANT.categories[cat].label}] ${s.name} on ${m.symbol} ${s.tf} — ${pct(s.winRate)} winners over ${s.trades} study trades (newest data ${pct(s.oosWinRate)}).` });
  };

  // ── Ribbon group with one dropdown per class ──
  const group = document.createElement('div');
  group.className = 'rgroup';
  group.id = 'qcGroup';
  group.innerHTML =
    `<div class="rrow">${QUANT_CATS.map((c) => `<button class="rbig qc-btn" data-qc="${c}" title="${esc(QUANT.categories[c].label)} setups with 70 %+ winners on real data"><span>${ICON[c]}</span>${esc(QUANT.categories[c].label)} ▾<b class="qc-n">${QUANT.categories[c].setups.length || ''}</b></button>`).join('')}</div>` +
    '<div class="rcap">Winning setups (70 %+)</div>';
  const anchor = document.getElementById('vsGroup') ?? document.getElementById('trRoute');
  if (anchor) anchor.after(group);
  else pane.append(group);

  let menu: HTMLElement | undefined;
  let menuCat: QuantCat | undefined;
  const closeMenu = () => {
    menu?.remove();
    menu = undefined;
    menuCat = undefined;
    group.querySelectorAll('.qc-btn.open').forEach((b) => b.classList.remove('open'));
  };
  const gateBadge = (s: QuantSetup) => (s.gate === 'big' ? ' · ⚡ only before big moves' : s.gate === 'quiet' ? ' · 🌙 only before quiet bars' : '');
  const setupLine = (s: QuantSetup) =>
    `${esc(s.name)}<small>${s.scope === 'category' ? `all ${s.marketsTraded ?? ''} markets · ${esc(s.family)}` : `${esc(s.market ?? s.symbol ?? '')} only · ${esc(s.family)}`}${gateBadge(s)}</small>`;
  const openMenu = (cat: QuantCat, btn: HTMLElement) => {
    closeMenu();
    const c = QUANT.categories[cat];
    menuCat = cat;
    btn.classList.add('open');
    const m = document.createElement('div');
    m.className = 'qc-menu';
    const rows = c.setups
      .map(
        (s, i) =>
          `<div class="qc-row" data-i="${i}" title="Profit factor ${s.pf} · max drawdown ${s.maxDD} R · newest 30 %: ${s.oosTrades} trades, ${pct(s.oosWinRate)} winners, avg ${s.oosAvgR} R"><div>${setupLine(s)}</div><div>${s.tf}</div><div class="good">${pct(s.winRate)}<small>new ${pct(s.oosWinRate)}${liveNote(s)}</small></div><div>${s.avgR.toFixed(2)}R</div><div>${s.trades}</div></div>`,
      )
      .join('');
    m.innerHTML =
      `<h5>${ICON[cat]} ${esc(c.label)} — winning setups</h5>` +
      `<div class="qc-sub">${c.setups.length} passed of ${QUANT.strategiesTested} strategies tested on ${c.markets.length} ${esc(c.label.toLowerCase())} markets (study ${esc(QUANT.generated)}). Click one to open it on the chart.</div>` +
      `<div class="qc-act"><button data-qa="scan">🔎 Scan all ${esc(c.label)} markets now</button><button data-qa="window">Open table</button></div>` +
      (c.setups.length
        ? `<div class="qc-row qc-head"><div>Setup</div><div>TF</div><div>Win rate</div><div>Avg</div><div>Trades</div></div>${rows}`
        : `<div class="qc-none">No strategy reached 70 % winners with a positive result after costs on ${esc(c.label.toLowerCase())} data — nothing is offered rather than a losing setup.</div>`);
    document.body.append(m);
    const r = btn.getBoundingClientRect();
    m.style.top = `${r.bottom + 2}px`;
    m.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - m.offsetWidth - 8))}px`;
    m.addEventListener('click', (e) => {
      const t = e.target as HTMLElement;
      const act = t.closest<HTMLElement>('[data-qa]')?.dataset.qa;
      if (act) {
        closeMenu();
        document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: `quant-${cat}` } }));
        if (act === 'scan') void scan(cat);
        return;
      }
      const row = t.closest<HTMLElement>('.qc-row[data-i]');
      if (!row) return;
      const s = c.setups[Number(row.dataset.i)];
      closeMenu();
      if (s) apply(cat, s);
    });
    menu = m;
  };
  group.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-qc]');
    if (!btn) return;
    e.stopPropagation();
    const cat = btn.dataset.qc as QuantCat;
    if (menuCat === cat) return closeMenu();
    openMenu(cat, btn);
  });
  const onDoc = (e: MouseEvent) => {
    if (menu && !menu.contains(e.target as Node)) closeMenu();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') closeMenu();
  };
  document.addEventListener('click', onDoc);
  document.addEventListener('keydown', onKey);

  // ── Per-class window: every setup × market, with a live opportunity scan ──
  interface Row {
    s: QuantSetup;
    venue: string;
    symbol: string;
    label: string;
  }
  const rowsOf = (cat: QuantCat): Row[] => {
    const c = QUANT.categories[cat];
    const out: Row[] = [];
    for (const s of c.setups) {
      if (s.scope === 'market' && s.venue && s.symbol) out.push({ s, venue: s.venue, symbol: s.symbol, label: s.market ?? s.symbol });
      else for (const m of c.markets) out.push({ s, venue: m.venue, symbol: m.symbol, label: m.label });
    }
    return out;
  };
  interface ScanState {
    opp: Map<number, Opportunity>;
    ac?: AbortController;
    msg: string;
  }
  const state: Partial<Record<QuantCat, ScanState>> = {};
  const bodies = new Map<HTMLElement, QuantCat>();
  const tickOf = (closes: number[]) => {
    let dec = 0;
    for (const c of closes.slice(-50)) {
      const s = String(c);
      const k = s.includes('.') ? s.split('.')[1].length : 0;
      if (k > dec) dec = k;
    }
    return 10 ** -Math.min(dec, 8);
  };
  const scan = async (cat: QuantCat) => {
    const st: ScanState = (state[cat] ??= { opp: new Map(), msg: '' });
    st.ac?.abort();
    const ac = new AbortController();
    st.ac = ac;
    st.opp.clear();
    const rows = rowsOf(cat);
    const groups = new Map<string, number[]>();
    rows.forEach((r, i) => {
      const k = `${r.venue}|${r.symbol}|${r.s.tf}`;
      groups.set(k, [...(groups.get(k) ?? []), i]);
    });
    const list = [...groups.values()];
    let next = 0;
    let done = 0;
    st.msg = `0/${list.length} markets`;
    render();
    const worker = async () => {
      while (!ac.signal.aborted && next < list.length) {
        const idx = list[next++];
        const r0 = rows[idx[0]];
        const tfMs = quantTfMs(r0.s.tf);
        try {
          const feed = createFeed(r0.venue, r0.symbol);
          if (!feed) throw new Error('no feed');
          const fp = await fetchHistoryBars(feed, tfMs, new PriceGrid(1), 400, ac.signal);
          const closed = fp.slice(0, -1).map(fpToSBar); // the last candle is still forming
          const tick = tickOf(closed.map((b) => b.c));
          for (const i of idx) {
            const d = detectorById(rows[i].s.id);
            st.opp.set(i, d ? scanOpportunity(d, closed, { symbol: rows[i].symbol, venue: rows[i].venue, tfMs, tick }) : { state: 'none', error: 'unknown strategy' });
          }
        } catch {
          if (ac.signal.aborted) return;
          for (const i of idx) st.opp.set(i, { state: 'none', error: 'no data' });
        }
        done++;
        st.msg = `${done}/${list.length} markets`;
        render();
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (st.ac === ac) st.ac = undefined;
    const n = [...st.opp.values()].filter((o) => o.state === 'triggered').length;
    st.msg = ac.signal.aborted ? `Stopped ${done}/${list.length}` : `${n} signal${n === 1 ? '' : 's'} now`;
    render();
  };
  const oppCell = (o: Opportunity | undefined, scanning: boolean) => {
    if (!o) return scanning ? '<span class="muted">…</span>' : '';
    if (o.error) return `<span class="muted">${esc(o.error)}</span>`;
    const side = o.dir === 'short' ? 'SELL' : 'BUY';
    if (o.state === 'triggered') return `<b class="${o.dir === 'short' ? 'bad' : 'good'}">${side}</b> E ${fmtP(o.entry)} · SL ${fmtP(o.stop)} · TP ${fmtP(o.target)}${o.barsAgo ? ` · ${o.barsAgo} bars ago` : ''}`;
    if (o.state === 'forming') return `<span style="color:#54aaee">${side} forming</span>`;
    return '<span class="muted">—</span>';
  };
  const RANK = { triggered: 0, forming: 1, none: 2 } as const;
  const renderBody = (body: HTMLElement, cat: QuantCat) => {
    const c = QUANT.categories[cat];
    const st = state[cat];
    const rows = rowsOf(cat).map((r, i) => ({ r, i, o: st?.opp.get(i) }));
    if (st?.opp.size) rows.sort((a, b) => (a.o ? RANK[a.o.state] : 3) - (b.o ? RANK[b.o.state] : 3));
    body.innerHTML =
      `<div class="qc-win"><div class="qc-bar">${st?.ac ? '<button data-qw="stop">■ Stop</button>' : `<button data-qw="scan">🔎 Scan all ${esc(c.label)} markets</button>`} <span class="muted">${esc(st?.msg ?? '')}</span>` +
      `<span class="muted">${c.setups.length} setups · ${c.markets.length} markets · study ${esc(QUANT.generated)}</span></div>` +
      `<div class="qc-scroll"><table class="qc-t"><thead><tr><th>Setup</th><th>TF</th><th>Market</th><th>Win rate</th><th>Newest 30 %</th><th>Avg R</th><th>Trades</th><th>Live</th><th>Now</th><th></th></tr></thead><tbody>${
        rows
          .map(
            ({ r, i, o }) =>
              `<tr><td>${esc(r.s.name)}${r.s.gate ? ` <span title="Only fires when the expansion forecast says ${r.s.gate} next (without the gate: ${pct(r.s.baseWinRate ?? NaN)} winners, ${(r.s.baseAvgR ?? NaN).toFixed(2)} R)">${r.s.gate === 'big' ? '⚡' : '🌙'}</span>` : ''}</td><td>${r.s.tf}</td><td>${esc(r.label)}</td><td class="good">${pct(r.s.winRate)}</td><td class="${r.s.oosWinRate >= 0.7 ? 'good' : ''}">${pct(r.s.oosWinRate)} <span class="muted">(${r.s.oosTrades})</span></td><td class="good">${r.s.avgR.toFixed(2)}</td><td>${r.s.trades}</td><td>${liveCell(liveOf(r.s, r.venue, r.symbol))}</td><td>${oppCell(o, !!st?.ac)}</td><td><button data-qw="chart" data-i="${i}">Chart</button></td></tr>`,
          )
          .join('') || `<tr><td colspan="10" class="muted">No ${esc(c.label.toLowerCase())} strategy passed the 70 % rule with a positive result.</td></tr>`
      }</tbody></table></div>` +
      `<div class="qc-note">Win rates come from the backtest study on real ${esc(c.label.toLowerCase())} data, with trading costs; "Newest 30 %" is data the selection never saw. "Live" counts this setup's own live trades since ${esc(new Date(since).toISOString().slice(0, 10))}; ⚠ = fell short live (${FORWARD_RULE.minTrades}+ trades, under ${pct(FORWARD_RULE.minWinRate)} winners or a negative average) and is out of Verified only. Past results do not guarantee future results — paper-trade first.${cat === 'forex' ? ' Kraken charges its spot fees on FX pairs; execute through your forex broker if its costs are lower.' : ''}${cat === 'synthetic' ? ' Deriv synthetic indices are generated by a random-number process, so a pattern that held in the past can stop at any time — size small.' : ''}</div></div>`;
  };
  const onBody = (cat: QuantCat) => (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-qw]')?.dataset.qw;
    if (act === 'scan') return void scan(cat);
    if (act === 'stop') {
      const st = state[cat];
      st?.ac?.abort();
      if (st) st.ac = undefined;
      return render();
    }
    if (act === 'chart') {
      const r = rowsOf(cat)[Number(t.closest<HTMLElement>('[data-i]')?.dataset.i)];
      if (r) apply(cat, r.s, r.venue, r.symbol);
    }
  };
  for (const cat of QUANT_CATS) {
    const handler = onBody(cat);
    document.dispatchEvent(
      new CustomEvent('trademax:mini-register', {
        detail: {
          key: `quant-${cat}`,
          title: `${ICON[cat]} ${QUANT.categories[cat].label} — winning setups (70 %+)`,
          build: (body: HTMLElement) => {
            bodies.set(body, cat);
            renderBody(body, cat);
            body.addEventListener('click', handler);
            return () => {
              bodies.delete(body);
              body.removeEventListener('click', handler);
            };
          },
        },
      }),
    );
  }
  function render(): void {
    for (const [b, cat] of bodies) renderBody(b, cat);
  }

  return {
    destroy() {
      offEngine();
      closeMenu();
      document.removeEventListener('click', onDoc);
      document.removeEventListener('keydown', onKey);
      group.remove();
    },
  };
}
