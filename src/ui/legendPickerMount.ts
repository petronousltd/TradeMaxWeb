/**
 * Market dropdown on the chart legend (TradingView-style): click "SYMBOL ▾ · 5m · Candles" at the top-left of the
 * chart to open a panel with
 *   - Market: every feed (venue) grouped like the Connect window — picking one connects it;
 *   - Timeframe chips;
 *   - the venue's symbols, searchable (↑ / ↓ / Enter, Esc closes) — picking one switches the chart.
 *   - DEX pool market: every coin from every Coin source (src/coin/universe.ts) + GeckoTerminal trending, listed by
 *     name (BONK / SOL), with chain / source filters, sort, price, 24 h change, liquidity, age and sources.
 * It drives the same controls as Home → Connect (#feed, #symbol, #tf, Connect / Disconnect).
 *
 * Usage (main.ts): mountLegendPicker({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { clearSymbolCache, fetchSymbols, peekSymbols, prefetchSymbols, searchSymbols, SymbolInfo } from '../feeds/symbols';
import { dexCoinFilter, dexSources, type DexSort } from '../feeds/dexPool';
import type { ChartView } from './chart';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const fmtVol = (v?: number) => (v === undefined ? '' : v >= 1e9 ? `${(v / 1e9).toFixed(1)}B` : v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(0)}K` : v.toFixed(0));

const CSS = `
.lp{position:fixed;z-index:1600;width:360px;max-width:calc(100vw - 16px);background:var(--panel);border:1px solid var(--border);border-top:2px solid var(--accent);border-radius:0 0 8px 8px;box-shadow:0 12px 30px rgba(0,0,0,.55);font-size:12px;display:flex;flex-direction:column;max-height:70vh}
.lp[hidden]{display:none}
.lp-row{display:flex;gap:6px;align-items:center;padding:8px 8px 4px}
.lp-row label{color:var(--muted);flex:none}
.lp-row select{flex:1;min-width:0}
.lp-tfs{display:flex;flex-wrap:wrap;gap:3px;padding:2px 8px 6px}
.lp-tfs button{font-size:11px;padding:1px 7px}
.lp-tfs button.on{background:var(--accent);color:#1a1000;border-color:var(--accent)}
.lp input{margin:0 8px 6px;background:#0e0a09;color:var(--text);border:1px solid var(--border);border-radius:4px;padding:5px 7px}
.lp ul{list-style:none;margin:0;padding:0 4px 6px;overflow:auto;flex:1}
.lp li{display:grid;grid-template-columns:1fr auto auto;gap:8px;padding:4px 8px;border-radius:4px;cursor:pointer;align-items:baseline}
.lp li.sel,.lp li:hover{background:rgba(242,183,5,.12)}
.lp li.cur b{color:var(--accent)}
.lp li span{color:var(--muted);font-size:11px}
.lp li small{display:block;color:var(--muted);font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lp .lp-note{color:var(--muted);padding:6px 10px;display:block}
.lp.lp-dex{width:520px}
.lp-flt{display:flex;flex-wrap:wrap;gap:4px;padding:0 8px 6px;align-items:center}
.lp-flt select{font-size:11px;padding:1px 4px;max-width:150px}
.lp-flt small{color:var(--muted);font-size:10.5px;margin-left:auto}
.lp li.lp-coin{grid-template-columns:minmax(0,1fr) auto auto auto;align-items:center}
.lp li.lp-coin b{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:block}
.lp li.lp-coin .lp-ch{font-size:9.5px;padding:0 5px;border-radius:8px;background:rgba(255,255,255,.08);color:var(--muted);margin-left:5px;font-weight:400}
.lp li.lp-coin .up{color:#26a69a}.lp li.lp-coin .dn{color:#ef5350}
.lp li.lp-coin .px{color:var(--text);font-variant-numeric:tabular-nums}
`;

export function mountLegendPicker(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
  const { app, chart } = ctx;
  const canvas = document.getElementById('chart') as HTMLCanvasElement | null;
  const feedSel = () => document.getElementById('feed') as HTMLSelectElement | null;
  const symEl = () => document.getElementById('symbol') as HTMLInputElement | null;
  const tfSel = () => document.getElementById('tf') as HTMLSelectElement | null;
  if (!canvas) return { destroy() {} };
  if (!document.getElementById('lp-style')) {
    const st = document.createElement('style');
    st.id = 'lp-style';
    st.textContent = CSS;
    document.head.append(st);
  }
  const box = document.createElement('div');
  box.className = 'lp';
  box.hidden = true;
  document.body.append(box);
  let symbols: SymbolInfo[] = [];
  let shown: SymbolInfo[] = [];
  let sel = 0;
  let loadedKind = '';
  /** DEX pool list filters (kept while the app runs). */
  const dex = { chain: '', source: '', sort: 'vol' as DexSort };
  const isDex = () => loadedKind === 'dexpool';
  const fmtPx = (v?: number) => (v === undefined || !(v > 0) ? '' : v >= 1 ? v.toFixed(v >= 1000 ? 0 : 2) : v.toPrecision(3));
  const ago = (t?: number) => {
    if (!t) return '';
    const h = (Date.now() - t) / 3_600_000;
    return h < 1 ? `${Math.max(1, Math.round(h * 60))}m old` : h < 48 ? `${Math.round(h)}h old` : `${Math.round(h / 24)}d old`;
  };

  const reconnect = () => {
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };
  const close = () => {
    box.hidden = true;
  };
  const pickSymbol = (s: string) => {
    const el = symEl();
    if (!el) return;
    el.value = s;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    close();
    reconnect();
  };

  const dexRow = (s: SymbolInfo, i: number, cur: string) => {
    const pair = s.quote ? `${s.base} / ${s.quote}` : s.base;
    const full = s.name && s.name.includes(' · ') ? s.name.split(' · ').slice(1).join(' · ') : '';
    const meta = [full, s.liq ? `liq ${fmtVol(s.liq)}` : '', ago(s.createdAt), (s.sources ?? []).slice(0, 3).join(', ')].filter(Boolean).join(' · ');
    const chg = s.chg24 ?? 0;
    const tip = `${pair} · ${s.market ?? ''}\nToken: ${s.token ?? '—'}\nPool: ${s.symbol}\nSources: ${(s.sources ?? []).join(', ') || '—'}`;
    return `<li data-i="${i}" class="lp-coin${i === sel ? ' sel' : ''}${s.symbol.toUpperCase() === cur ? ' cur' : ''}" title="${esc(tip)}"><div><b>${esc(pair)}<span class="lp-ch">${esc(s.market ?? '')}</span></b><small>${esc(meta)}</small></div><span class="px">${fmtPx(s.last)}</span><span class="${chg >= 0 ? 'up' : 'dn'}">${s.chg24 !== undefined ? `${chg >= 0 ? '+' : ''}${chg.toFixed(1)}%` : ''}</span><span>${s.quoteVolume ? `${fmtVol(s.quoteVolume)}` : ''}</span></li>`;
  };
  const renderFilters = () => {
    const f = box.querySelector<HTMLElement>('.lp-flt');
    if (!f) return;
    if (!isDex()) {
      f.hidden = true;
      return;
    }
    f.hidden = false;
    const chains = [...new Map(symbols.filter((s) => s.chain).map((s) => [s.chain!, s.market ?? s.chain!])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
    const srcs = dexSources(symbols);
    const opt = (v: string, l: string, on: string) => `<option value="${esc(v)}"${v === on ? ' selected' : ''}>${esc(l)}</option>`;
    f.innerHTML =
      `<select data-f="chain" title="Chain">${opt('', 'All chains', dex.chain)}${chains.map(([v, l]) => opt(v, l, dex.chain)).join('')}</select>` +
      `<select data-f="source" title="Source that listed the coin">${opt('', 'All sources', dex.source)}${srcs.map((s) => opt(s, s, dex.source)).join('')}</select>` +
      `<select data-f="sort" title="Sort">${([['vol', 'Volume 24h'], ['chg', 'Gainers 24h'], ['los', 'Losers 24h'], ['liq', 'Liquidity'], ['new', 'Newest'], ['name', 'Name']] as const).map(([v, l]) => opt(v, l, dex.sort)).join('')}</select>` +
      `<small>${symbols.length} coins from ${srcs.length} sources</small>`;
  };
  const renderList = () => {
    const q = box.querySelector<HTMLInputElement>('.lp-q')?.value ?? '';
    shown = isDex() ? dexCoinFilter(symbols, { q, ...dex }).slice(0, 300) : searchSymbols(symbols, q, 120);
    sel = Math.min(sel, Math.max(0, shown.length - 1));
    const cur = (app.feed?.symbol ?? symEl()?.value ?? '').toUpperCase();
    const ul = box.querySelector('ul');
    if (!ul) return;
    ul.innerHTML = shown.length
      ? shown
          .map(
            (s, i) =>
              isDex() ? dexRow(s, i, cur) : `<li data-i="${i}" class="${i === sel ? 'sel' : ''}${s.symbol.toUpperCase() === cur ? ' cur' : ''}"><div><b>${esc(s.symbol)}</b>${s.name ? `<small>${esc(s.name)}</small>` : ''}</div><span>${s.last !== undefined ? esc(String(s.last)) : ''}</span><span>${fmtVol(s.quoteVolume)}</span></li>`,
          )
          .join('')
      : `<li class="lp-note">${symbols.length ? (isDex() ? 'No coin matches — clear a filter, or paste network:poolAddress and press Enter.' : 'No match — press Enter to use what you typed.') : isDex() ? 'Loading coins from every source…' : 'Loading symbols…'}</li>`;
    ul.querySelector('li.sel')?.scrollIntoView({ block: 'nearest' });
  };
  const loadSymbols = async (kind: string, keep = false) => {
    loadedKind = kind;
    box.classList.toggle('lp-dex', kind === 'dexpool');
    if (kind === 'dexpool') window.dispatchEvent(new CustomEvent('trademax:coin-discover-all'));
    if (!keep) {
      // The list already at hand (this session's or the one kept on the device) shows at once; the fresh one follows.
      symbols = kind === 'dexpool' ? [] : (peekSymbols(kind)?.symbols ?? []);
      renderList();
    }
    renderFilters();
    try {
      const list = await fetchSymbols(kind);
      if (loadedKind !== kind) return;
      symbols = list.symbols;
    } catch {
      symbols = [];
    }
    if (loadedKind !== kind) return;
    const ul = box.querySelector('ul');
    renderFilters();
    if (!symbols.length && ul) ul.innerHTML = '<li class="lp-note">This market has no symbol list — type the symbol and press Enter, or pick another market.</li>';
    else renderList();
  };

  const open = (x: number, y: number) => {
    const fs = feedSel();
    const tf = tfSel();
    const groups = Array.from(fs?.querySelectorAll('optgroup') ?? []);
    box.innerHTML =
      `<div class="lp-row"><label>Market</label><select class="lp-feed">${groups
        .map(
          (g) =>
            `<optgroup label="${esc(g.label)}">${Array.from(g.querySelectorAll('option'))
              .map((o) => `<option value="${esc(o.value)}"${o.value === fs?.value ? ' selected' : ''}${o.disabled ? ' disabled' : ''}>${esc(o.textContent ?? o.value)}</option>`)
              .join('')}</optgroup>`,
        )
        .join('')}</select></div>` +
      `<div class="lp-tfs">${Array.from(tf?.options ?? [])
        .map((o) => `<button type="button" data-tf="${o.value}" class="${o.value === tf?.value ? 'on' : ''}">${esc(o.textContent ?? '')}</button>`)
        .join('')}</div>` +
      `<input class="lp-q" placeholder="${fs?.value === 'dexpool' ? 'Search name, symbol, token or pool address…' : 'Search symbol…'}" spellcheck="false" autocomplete="off"><div class="lp-flt" hidden></div><ul></ul>`;
    box.hidden = false;
    box.style.left = `${Math.max(8, Math.min(innerWidth - box.offsetWidth - 8, x))}px`;
    box.style.top = `${y}px`;
    sel = 0;
    void loadSymbols(fs?.value ?? '');
    box.querySelector<HTMLInputElement>('.lp-q')!.focus();
  };

  box.addEventListener('mousedown', (e) => e.stopPropagation());
  box.addEventListener('pointerdown', (e) => e.stopPropagation());
  box.addEventListener('change', (e) => {
    const el = e.target as HTMLSelectElement;
    const f = el.dataset.f as 'chain' | 'source' | 'sort' | undefined;
    if (f) {
      (dex as Record<string, string>)[f] = el.value;
      sel = 0;
      return renderList();
    }
    if (!el.classList.contains('lp-feed')) return;
    const fs = feedSel();
    if (!fs) return;
    // New market: select it (with its default symbol) and connect; the panel stays open to pick a symbol.
    if (app.feed) document.getElementById('stop')?.click();
    fs.value = el.value;
    fs.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('start')?.click();
    void loadSymbols(el.value);
  });
  box.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const tfb = t.closest<HTMLElement>('[data-tf]');
    if (tfb) {
      const tf = tfSel();
      if (!tf) return;
      tf.value = tfb.dataset.tf!;
      tf.dispatchEvent(new Event('change', { bubbles: true }));
      box.querySelectorAll('[data-tf]').forEach((b) => b.classList.toggle('on', b === tfb));
      return;
    }
    const li = t.closest<HTMLElement>('li[data-i]');
    if (li) pickSymbol(shown[Number(li.dataset.i)].symbol);
  });
  box.addEventListener('input', (e) => {
    if ((e.target as HTMLElement).classList.contains('lp-q')) {
      sel = 0;
      renderList();
    }
  });
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') return close();
    const q = e.target as HTMLInputElement;
    if (!q.classList.contains('lp-q')) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      sel = Math.max(0, Math.min(shown.length - 1, sel + (e.key === 'ArrowDown' ? 1 : -1)));
      renderList();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const s = shown[sel]?.symbol ?? q.value.trim().toUpperCase();
      if (s) pickSymbol(s);
    }
    e.stopPropagation();
  });

  const hit = (e: MouseEvent) => {
    const b = chart.legendBox;
    if (!b || !chart.legend) return false;
    const r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    // A finger is less precise than a cursor: widen the tap target on touch / pen.
    const pad = (e as PointerEvent).pointerType && (e as PointerEvent).pointerType !== 'mouse' ? 10 : 0;
    return x >= b.x0 - pad && x <= b.x1 + pad && y >= b.y0 - pad && y <= b.y1 + pad;
  };
  // Capture phase: runs before the chart's pan and the drawing tools. Pointer events, so a tap works on phones and
  // tablets too (the chart's touch handling suppresses the compatibility mouse events there).
  const onDown = (e: PointerEvent) => {
    if (e.target !== canvas || e.button !== 0) {
      if (!box.hidden && !box.contains(e.target as Node)) close();
      return;
    }
    if (!hit(e)) {
      if (!box.hidden) close();
      return;
    }
    e.stopImmediatePropagation();
    e.preventDefault();
    if (!box.hidden) return close();
    const r = canvas.getBoundingClientRect();
    open(r.left + 6, r.top + (chart.legendBox?.y1 ?? 22) + 2);
  };
  const onMove = (e: MouseEvent) => {
    if (e.target !== canvas) return;
    if (hit(e)) canvas.style.cursor = 'pointer';
    else if (canvas.style.cursor === 'pointer') canvas.style.cursor = '';
  };
  // New coins found by any Coin source while the DEX pool list is open: refresh it (GeckoTerminal part is cached).
  let uniTimer: ReturnType<typeof setTimeout> | undefined;
  const onUniverse = () => {
    if (box.hidden || !isDex() || uniTimer) return;
    uniTimer = setTimeout(() => {
      uniTimer = undefined;
      clearSymbolCache('dexpool');
      void loadSymbols('dexpool', true);
    }, 1500);
  };
  window.addEventListener('trademax:coin-universe', onUniverse);
  // Load the active market's list in the background once the app is idle (and again when the market changes), so the
  // picker opens full instead of waiting on a slow venue (Weltrade's list takes ~12 s).
  const warm = () => {
    const k = feedSel()?.value;
    if (k && k !== 'dexpool') prefetchSymbols(k);
  };
  const idle = (cb: () => void) => ((window as Window & { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => number }).requestIdleCallback ?? ((f: () => void) => setTimeout(f, 1500)))(cb, { timeout: 4000 });
  idle(warm);
  feedSel()?.addEventListener('change', warm);
  window.addEventListener('pointerdown', onDown, true);
  canvas.addEventListener('mousemove', onMove);

  return {
    destroy() {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('trademax:coin-universe', onUniverse);
      feedSel()?.removeEventListener('change', warm);
      canvas.removeEventListener('mousemove', onMove);
      box.remove();
    },
  };
}
