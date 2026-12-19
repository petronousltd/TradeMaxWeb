/**
 * ROC Signals in the Indicators & Strategies → DRT group:
 *  - "ROC Signals": adds / removes the "Rate of Change — Signals" indicator (src/indicators/library.ts, id rocSignals)
 *    in its own pane under the chart — ROC line, zero line, overbought / oversold band, zero-cross buy / sell dots and
 *    divergence dots. Its settings are edited like any indicator (click its name in the pane legend).
 *  - "ROC scan": the same on every asset of the chart's market at the chosen timeframe — fresh zero-line crosses,
 *    fresh divergences, overbought / oversold now, the ROC value and whether it is rising. 📈 opens the chart with the
 *    ROC Signals pane on. Closed bars only; nothing is traded.
 *
 * Usage (main.ts, after the DRT mounts): mountRocSignalsButton({ app, indicators: indicatorsHandle.manager });
 */
import type { OrderflowApp } from '../app';
import { PriceGrid } from '../core/types';
import { fetchHistoryBars } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import { fetchSymbols, SymbolInfo } from '../feeds/symbols';
import { RocScanStatus, rocScanStatus, rocSignals } from '../indicators/library';
import type { IndicatorManager } from '../indicators/manager';
import { TIMEFRAMES } from '../core/timeframes';
import { loadShow, rocScanShows, saveShow, showSelectHtml, showsRow, validShow } from './scanShowSets';

const ID = 'rocSignals';
const KEY = 'trademax.rocScan.v1';
const TFS = TIMEFRAMES; // every timeframe, 1s … 1M (core/timeframes)
interface ScanSettings {
  tf: number;
  length: number;
  /** A cross / divergence counts as fresh within this many bars. */
  recent: number;
  max: number;
  showAll: boolean;
}
const DEFAULTS: ScanSettings = { tf: 3_600_000, length: 12, recent: 3, max: 80, showAll: false };
const OPTS = { obos: 'Adaptive ±σ' as const, bandLen: 100, bandK: 2, fixed: 5, divLen: 5 };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Number(v.toPrecision(6)).toString());
const ago = (n: number) => (n === 0 ? 'on the last bar' : `${n} bar${n === 1 ? '' : 's'} ago`);
const fmtR = (v: number) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}%` : '—');

export function mountRocSignalsButton(ctx: { app: OrderflowApp; indicators: IndicatorManager }): void {
  const { app, indicators } = ctx;
  const S: ScanSettings = (() => {
    try {
      return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<ScanSettings>) };
    } catch {
      return { ...DEFAULTS };
    }
  })();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const on = () => indicators.instances.some((x) => x.indicatorId === ID);
  const addPane = () => {
    if (!on()) indicators.add(ID, { length: S.length });
    app.dirty = true;
  };

  // ── Scanner ──
  interface Row {
    info: SymbolInfo;
    st?: RocScanStatus;
    price?: number;
    err?: string;
  }
  let rows: Row[] = [];
  let kind = '';
  let running: AbortController | undefined;
  let progress = '';
  const bodies = new Set<HTMLElement>();
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'deriv';
  const tfLabel = (ms: number) => TFS.find(([v]) => v === ms)?.[1] ?? `${ms / 60_000}m`;
  // "Show" display filter (which signal; remembered).
  let show = validShow(rocScanShows(S.recent), loadShow('roc'));
  /** Sort: fresh crosses / divergences first (newest first), then overbought / oversold, then the rest by |ROC|. */
  const score = (s?: RocScanStatus) => {
    if (!s) return 1e9;
    const fresh = Math.min(s.cross && s.cross.barsAgo <= S.recent ? s.cross.barsAgo : 1e6, s.div && s.div.barsAgo <= S.recent ? s.div.barsAgo : 1e6);
    if (fresh < 1e6) return fresh;
    if (s.zone !== 'normal') return 1000;
    return 10000 - Math.min(9999, Math.abs(s.roc) * 100);
  };

  const cell = (r: Row): string => {
    if (r.err) return `<span class="rs-muted">${esc(r.err)}</span>`;
    const s = r.st;
    if (!s) return '<span class="rs-muted">…</span>';
    const parts: string[] = [];
    if (s.cross && s.cross.barsAgo <= S.recent) parts.push(`<b class="${s.cross.dir === 1 ? 'rs-buy' : 'rs-sell'}">${s.cross.dir === 1 ? 'BUY · crossed above 0' : 'SELL · crossed below 0'}</b> ${ago(s.cross.barsAgo)}`);
    if (s.div && s.div.barsAgo <= S.recent) parts.push(`<b class="${s.div.dir === 1 ? 'rs-bdiv' : 'rs-sdiv'}">${s.div.dir === 1 ? 'Bullish divergence' : 'Bearish divergence'}</b> ${ago(s.div.barsAgo)}`);
    if (s.zone !== 'normal') parts.push(`<b class="${s.zone === 'overbought' ? 'rs-sell' : 'rs-buy'}">${s.zone === 'overbought' ? 'Overbought — may drop' : 'Oversold — may bounce'}</b>`);
    const mom = `ROC ${fmtR(s.roc)} · ${s.roc >= 0 ? 'bullish' : 'bearish'} momentum, ${s.rising ? 'rising' : 'falling'}`;
    const last = !parts.length && s.cross ? ` · last ${s.cross.dir === 1 ? 'buy' : 'sell'} cross ${ago(s.cross.barsAgo)}` : '';
    return `${parts.join('<br>')}${parts.length ? '<div class="rs-muted">' : '<div>'}${mom}${last}</div>`;
  };

  const render = () => {
    const sorted = [...rows].sort((a, b) => score(a.st) - score(b.st));
    const shows = rocScanShows(S.recent);
    const shown = show !== 'all' ? sorted.filter((r) => r.st && showsRow(shows, show, r.st)) : S.showAll ? sorted : sorted.filter((r) => r.st?.hot);
    const n = { buy: 0, sell: 0, div: 0, zone: 0 };
    for (const r of rows) {
      const s = r.st;
      if (!s) continue;
      if (s.cross && s.cross.barsAgo <= S.recent) n[s.cross.dir === 1 ? 'buy' : 'sell']++;
      if (s.div && s.div.barsAgo <= S.recent) n.div++;
      if (s.zone !== 'normal') n.zone++;
    }
    for (const body of bodies) {
      body.innerHTML = `<div class="rs-win">
        <div class="rs-bar">
          <b>${esc(kind || kindNow())}</b>
          <select data-rs="tf">${TFS.map(([v, l]) => `<option value="${v}"${v === S.tf ? ' selected' : ''}>${l}</option>`).join('')}</select>
          <select data-rs="length">${[9, 12, 14, 25].map((v) => `<option value="${v}"${v === S.length ? ' selected' : ''}>ROC ${v}${v === 9 ? ' (sensitive)' : v === 25 ? ' (stable)' : ''}</option>`).join('')}</select>
          <select data-rs="recent">${[1, 3, 5, 10].map((v) => `<option value="${v}"${v === S.recent ? ' selected' : ''}>fresh = last ${v} bar${v > 1 ? 's' : ''}</option>`).join('')}</select>
          <select data-rs="max">${[30, 80, 150, 400].map((v) => `<option value="${v}"${v === S.max ? ' selected' : ''}>${v === 400 ? 'All' : `Top ${v}`}</option>`).join('')}</select>
          ${running ? '<button data-rs="stop">■ Stop</button>' : '<button data-rs="scan" class="rs-go">Scan</button>'}
          ${showSelectHtml('rs', shows, show)}
          <label class="rs-chk"><input type="checkbox" data-rs="all"${S.showAll ? ' checked' : ''}> All</label>
        </div>
        <div class="rs-sum">${esc(progress)}${rows.length && !running ? ` · ${n.buy} buy crosses · ${n.sell} sell crosses · ${n.div} divergences · ${n.zone} overbought / oversold` : ''}</div>
        <div class="rs-note">Buy = ROC crosses above 0, sell = below 0; divergence = price higher high + ROC lower high (bearish) or price lower low + ROC higher low (bullish), counted when the swing is confirmed (5 bars); overbought / oversold = ROC beyond its mean ± 2σ of the last 100 bars. Whipsaws in ranges — confirm with trend / structure.</div>
        <table class="rs-table"><thead><tr><th>Asset</th><th>Price</th><th>ROC ${S.length} · ${esc(tfLabel(S.tf))}</th><th></th></tr></thead><tbody>
        ${
          shown.length
            ? shown
                .map((r) => `<tr><td><b>${esc(r.info.symbol)}</b>${r.info.name ? `<div class="rs-muted">${esc(r.info.name)}</div>` : ''}</td><td>${fmtP(r.price)}</td><td>${cell(r)}</td><td><button data-rs="view" data-sym="${esc(r.info.symbol)}" title="Open the chart with the ROC Signals pane">📈</button></td></tr>`)
                .join('')
            : `<tr><td colspan="4" class="rs-muted">${rows.length ? (show !== 'all' ? 'No asset matches — pick another “Show” filter.' : 'No fresh ROC signals.') : 'Press Scan.'}</td></tr>`
        }
        </tbody></table>
      </div>`;
    }
  };

  const scan = async () => {
    running?.abort();
    const ac = new AbortController();
    running = ac;
    kind = kindNow();
    rows = [];
    progress = 'Loading…';
    render();
    try {
      const list = await fetchSymbols(kind);
      rows = list.symbols.slice(0, S.max).map((info) => ({ info }));
      let done = 0;
      let next = 0;
      const grid = new PriceGrid(1);
      const settings = { ...S };
      const worker = async () => {
        while (!ac.signal.aborted && next < rows.length) {
          const r = rows[next++];
          try {
            const feed = createFeed(kind, r.info.symbol);
            if (!feed) throw new Error('not available');
            const fp = await fetchHistoryBars(feed, settings.tf, grid, 400, ac.signal);
            const closed = fp.slice(0, -1);
            if (closed.length < settings.length + 30) throw new Error('not enough history');
            const sig = rocSignals(
              closed.map((b) => b.close),
              closed.map((b) => b.high),
              closed.map((b) => b.low),
              settings.length,
              OPTS,
              closed.map((b) => b.volume ?? 0),
            );
            r.st = rocScanStatus(sig, settings.recent);
            r.price = fp[fp.length - 1]?.close;
          } catch (e) {
            if (ac.signal.aborted) return;
            r.err = String((e as Error)?.message ?? e).slice(0, 60);
          }
          done++;
          progress = `${done}/${rows.length}`;
          render();
          await new Promise((res) => setTimeout(res, 120)); // gentle on public rate limits
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      progress = ac.signal.aborted ? `Stopped ${done}/${rows.length}` : `${rows.length} assets · ROC ${settings.length} · ${tfLabel(settings.tf)}`;
    } catch (e) {
      progress = `Failed: ${String((e as Error)?.message ?? e).slice(0, 60)}`;
    }
    if (running === ac) running = undefined;
    render();
  };

  const view = (symbol: string) => {
    addPane();
    const fs = document.getElementById('feed') as HTMLSelectElement | null;
    if (fs && fs.value !== kind) {
      fs.value = kind;
      fs.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const tf = document.getElementById('tf') as HTMLSelectElement | null;
    if (tf) {
      if (!Array.from(tf.options).some((o) => Number(o.value) === S.tf)) {
        const o = document.createElement('option');
        o.value = String(S.tf);
        o.textContent = tfLabel(S.tf);
        tf.appendChild(o);
      }
      tf.value = String(S.tf);
    }
    const s = document.getElementById('symbol') as HTMLInputElement | null;
    if (!s) return;
    s.value = symbol;
    s.dispatchEvent(new Event('change', { bubbles: true }));
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };

  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-rs]')?.dataset.rs;
    if (e.type === 'change') {
      const v = (t as HTMLSelectElement).value;
      if (act === 'tf') S.tf = Number(v);
      else if (act === 'length') S.length = Number(v) || 12;
      else if (act === 'recent') S.recent = Number(v) || 3;
      else if (act === 'max') S.max = Number(v);
      else if (act === 'all') S.showAll = (t as HTMLInputElement).checked;
      else if (act === 'show') {
        show = validShow(rocScanShows(S.recent), v);
        saveShow('roc', show);
        render();
        return;
      } else return;
      if (act === 'tf' || act === 'length') rows = [];
      save();
      render();
      return;
    }
    if (act === 'scan') void scan();
    else if (act === 'stop') {
      running?.abort();
      running = undefined;
      render();
    } else if (act === 'view') view(t.closest<HTMLElement>('[data-sym]')!.dataset.sym!);
  };

  if (!document.getElementById('rs-style')) {
    const st = document.createElement('style');
    st.id = 'rs-style';
    st.textContent = `
.rs-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.rs-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.rs-go{background:var(--accent2,#d32f2f);color:#fff;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.rs-chk{display:flex;gap:4px;align-items:center}
.rs-sum,.rs-note{color:var(--muted,#a8957d)}
.rs-note{font-size:11px}
.rs-table{width:100%;border-collapse:collapse}
.rs-table th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.rs-table td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}
.rs-table td:last-child{width:1%}
.rs-table button{cursor:pointer;padding:2px 6px}
.rs-buy{color:#26a69a}.rs-sell{color:#ef5350}.rs-bdiv{color:#00bcd4}.rs-sdiv{color:#ff6d00}.rs-muted{color:var(--muted,#a8957d);font-size:11px}`;
    document.head.append(st);
  }

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'roc-scan',
        title: '📉 ROC Signals scan',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('click', onWin);
          body.addEventListener('change', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onWin);
            body.removeEventListener('change', onWin);
          };
        },
      },
    }),
  );

  // Follow the chart's market while idle.
  let shownKind = kindNow();
  setInterval(() => {
    const k = kindNow();
    if (!running && k !== shownKind) {
      shownKind = k;
      if (k !== kind) {
        kind = '';
        rows = [];
        progress = '';
      }
      render();
    }
  }, 1000);

  // ── Ribbon buttons (DRT group) ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (!pane) return;
  const html =
    '<button class="rbig" id="rocSignalsBtn"><span>📉</span>ROC Signals</button>' +
    '<button class="rbig" id="rocScanBtn" title="ROC Signals on every asset of the market: fresh zero-line crosses, divergences, overbought / oversold"><span>🔍</span>ROC scan</button>';
  const drtGroup = Array.from(pane.querySelectorAll<HTMLElement>('.rgroup')).find((g) => g.querySelector('.rcap')?.textContent?.trim() === 'DRT');
  const row = drtGroup?.querySelector<HTMLElement>('.rrow');
  if (row) row.insertAdjacentHTML('beforeend', html);
  else {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML = `<div class="rrow">${html}</div><div class="rcap">ROC</div>`;
    pane.append(group);
  }
  const btn = pane.querySelector<HTMLButtonElement>('#rocSignalsBtn');
  const paint = () => {
    if (!btn) return;
    btn.style.outline = on() ? '1px solid var(--accent, #f2b705)' : '';
    btn.title = `Rate of Change — Signals: ${on() ? 'ON' : 'off'} — ROC with zero-line buy / sell crosses, overbought / oversold band and divergences, in a pane under the chart`;
  };
  btn?.addEventListener('click', () => {
    if (on()) indicators.removeIndicator(ID);
    else indicators.add(ID);
    app.dirty = true;
    paint();
  });
  pane.querySelector('#rocScanBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'roc-scan' } })));
  paint();
  // Follow changes made elsewhere (indicator dialog, templates).
  setInterval(paint, 1500);
}
