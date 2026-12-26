/**
 * Reversal Scanner — runs the "Reversal Confirm (gap + retest)" indicator over every asset of the current market
 * (Indicators & Strategies → Reversal scan) and lists active trades, setups waiting for their retest and recent
 * signals. "View chart" switches the main chart to that asset (and the scanned timeframe) through the same Home →
 * Connect controls the legend picker uses.
 *
 * History comes from each venue's public candle endpoint (fetchHistoryBars) — no feed is started while scanning.
 * Feeds / All markets / Auto refresh / Alerts (src/ui/scanRuntime.ts): scans the ticked feeds, refreshes on its own,
 * and alerts each setup once per stage (retest waiting → in trade → TP / SL) as "Reversal scan · …" (Notifications →
 * Strategies → Reversal). Signals only.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { PriceGrid } from '../core/types';
import { createFeed } from '../feeds/registry';
import type { SymbolInfo } from '../feeds/symbols';
import { reversalAlert } from '../indicators/scanAlerts';
import { alertItemOf, createScanRuntime, planRR, type ScanAlertItem } from './scanRuntime';
import { fetchBarsT, marketKey, selectChartFeed } from './scanFeeds';
import { toOhlcv } from '../indicators/library';
import { reversalStatus, ReversalStatus } from '../indicators/reversalPack';
import { TIMEFRAMES } from '../core/timeframes';
import { REV_SCAN_SHOW, revScanShows, RevScanShow, showKey } from '../indicators/scanShowFilters';

const KEY = 'trademax.revscan.v1';
const TFS = TIMEFRAMES; // every timeframe, 1s … 1M (core/timeframes)

interface Row {
  kind: string;
  info: SymbolInfo;
  st?: ReversalStatus;
  fp?: readonly FootprintBar[];
  err?: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(1) : Math.abs(v) >= 10 ? v.toFixed(2) : Number(v.toPrecision(6)).toString());
const RANK: Record<ReversalStatus['kind'], number> = { active: 0, setup: 1, recent: 2, none: 3 };

export function mountReversalScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  const feedSel = () => document.getElementById('feed') as HTMLSelectElement | null;
  const symEl = () => document.getElementById('symbol') as HTMLInputElement | null;
  const tfSel = () => document.getElementById('tf') as HTMLSelectElement | null;
  const kindNow = () => app.feed?.feedKind ?? feedSel()?.value ?? 'deriv';
  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem(KEY) ?? '{}') as { tf?: number; max?: number; showAll?: boolean; show?: string };
    } catch {
      return {};
    }
  })();
  let tfMs = saved.tf ?? (app.cfg.timeframeMs || 300_000);
  // Show (display only): the old "All" tick → Every asset / Anything in play; unknown → Every asset.
  let show: RevScanShow = saved.show !== undefined ? showKey(REV_SCAN_SHOW, saved.show, 'every') : saved.showAll === false ? 'signals' : 'every';
  let rows: Row[] = [];
  let kind = '';
  let running: AbortController | undefined;
  let progress = '';
  const bodies = new Set<HTMLElement>();
  const rt = createScanRuntime({
    app,
    key: 'reversal-scan',
    title: '🔎 Reversal scan',
    storeKey: 'trademax.revscan.run.v1',
    alertName: 'Reversal scan',
    legacyMax: saved.max,
    chartKind: kindNow,
    scan: (auto) => void scan(auto),
    stop: () => {
      running?.abort();
      running = undefined;
    },
    running: () => !!running,
    progress: () => progress,
    changed: () => render(),
  });
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify({ tf: tfMs, max: rt.S.max, show }));
    } catch {
      /* storage unavailable */
    }
  };

  const statusCell = (r: Row): string => {
    if (r.err) return `<span class="rs-muted">${esc(r.err)}</span>`;
    const s = r.st;
    if (!s) return '<span class="rs-muted">…</span>';
    const side = s.dir === -1 ? 'SELL' : 'BUY';
    const cls = s.dir === -1 ? 'rs-sell' : 'rs-buy';
    const rr = planRR(s.dir, s.entry, s.stop, s.target);
    if (s.kind === 'active') return `<b class="${cls}">${side}</b>${s.entry !== undefined ? ` @ ${fmtP(s.entry)}` : ''} · SL ${fmtP(s.stop)} · TP ${fmtP(s.target)}${rr !== undefined ? ` <span class="rs-muted">R:R ${rr.toFixed(1)}</span>` : ''}`;
    if (s.kind === 'setup') return `<b class="rs-setup">${side} setup</b> · retest ${fmtP(s.level)}`;
    if (s.kind === 'recent')
      return s.barsAgo === 0
        ? `<b class="${cls}">${side} now</b>`
        : `${side} · ${s.barsAgo} bars ago · ${s.outcome === 'target' ? '<span class="rs-buy">TP hit</span>' : s.outcome === 'stop' ? '<span class="rs-sell">SL hit</span>' : 'open'}`;
    return '<span class="rs-muted">—</span>';
  };

  const render = () => {
    const sorted = [...rows].sort((a, b) => RANK[a.st?.kind ?? 'none'] - RANK[b.st?.kind ?? 'none'] || (a.st?.barsAgo ?? 1e9) - (b.st?.barsAgo ?? 1e9));
    const shown = sorted.filter((r) => revScanShows(r.st, show)); // display only: no rescan
    const counts = { active: 0, setup: 0, recent: 0 };
    for (const r of rows) if (r.st && r.st.kind !== 'none') counts[r.st.kind]++;
    const multi = new Set(rows.map((r) => r.kind)).size > 1;
    for (const body of bodies) {
      body.innerHTML = `<div class="rs-win">
        <div class="rs-bar">
          ${rt.barHtml()}
          <label><select data-rs="tf">${TFS.map(([v, l]) => `<option value="${v}"${v === tfMs ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
          ${running ? '<button data-rs="stop">■ Stop</button>' : '<button data-rs="scan" class="rs-go">Scan</button>'}
          <label>Show <select data-rs="show">${REV_SCAN_SHOW.map(([v, l]) => `<option value="${v}"${v === show ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
        </div>
        <div class="rs-sum">${esc(progress)}${rows.length && !running ? ` · ${counts.active} active · ${counts.setup} setups · ${counts.recent} recent${rt.autoNote()}` : ''}</div>
        <table class="rs-table"><thead><tr><th>Asset</th><th>Price</th><th>Signal</th><th></th></tr></thead><tbody>
        ${
          shown.length
            ? shown
                .map(
                  (r) =>
                    `<tr><td><b>${esc(r.info.symbol)}</b>${r.info.name ? `<div class="rs-muted">${esc(r.info.name)}</div>` : ''}${multi ? `<div class="rs-muted">${esc(rt.feedName(r.kind))}</div>` : ''}</td><td>${fmtP(r.st?.price)}</td><td>${statusCell(r)}</td><td><button data-rs="view" data-kind="${esc(r.kind)}" data-sym="${esc(r.info.symbol)}" title="Open chart">📈</button></td></tr>`,
                )
                .join('')
            : `<tr><td colspan="4" class="rs-muted">${rows.length ? (running ? 'Scanning…' : 'No asset matches — pick another “Show” choice.') : 'Press Scan.'}</td></tr>`
        }
        </tbody></table>
      </div>`;
    }
  };

  const scan = async (auto = false) => {
    running?.abort();
    const ac = new AbortController();
    running = ac;
    rt.started();
    kind = rt.kinds().join(', ');
    const prev = new Map(rows.map((r) => [marketKey(r.kind, r.info.symbol), r]));
    if (!auto) rows = [];
    progress = auto ? 'Refreshing…' : 'Loading…';
    render();
    try {
      const uni = await rt.universe();
      if (ac.signal.aborted) {
        if (running === ac) running = undefined;
        if (!running && /^(Loading|Refreshing)/.test(progress)) progress = 'Stopped.';
        render();
        return;
      }
      rows = uni.markets.map(({ kind: k, info }) => (auto ? (prev.get(marketKey(k, info.symbol)) ?? { kind: k, info }) : { kind: k, info }));
      const tf = tfMs;
      let done = 0;
      const grid = new PriceGrid(1);
      let next = 0;
      const worker = async () => {
        while (!ac.signal.aborted && next < rows.length) {
          const idx = next++;
          const r: Row = { kind: rows[idx].kind, info: rows[idx].info };
          try {
            const feed = createFeed(r.kind, r.info.symbol);
            if (!feed) throw new Error('not available');
            const bars = await fetchBarsT(feed, tf, grid, 700, ac.signal);
            if (bars.length < 120) throw new Error('no data');
            r.st = reversalStatus(toOhlcv(bars));
            r.fp = bars;
          } catch (e) {
            if (ac.signal.aborted) return;
            r.err = String((e as Error)?.message ?? e).slice(0, 60);
          }
          if (ac.signal.aborted) return;
          rows[idx] = r;
          rt.tick();
          done++;
          progress = `${done}/${rows.length}`;
          render();
          await new Promise((res) => setTimeout(res, 120)); // gentle on public rate limits
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      if (!ac.signal.aborted) {
        const tfName = TFS.find(([v]) => v === tf)?.[1] ?? `${tf / 60_000}m`;
        const items: ScanAlertItem[] = rows
          .filter((r) => r.st)
          .map((r) => alertItemOf('Reversal scan', marketKey(r.kind, r.info.symbol), r.info.symbol, tf, tfName, reversalAlert(r.st), r.fp));
        rt.finished(items);
      }
      // Stopped by a newer pass or a settings change: the text and the rows are theirs now.
      if (ac.signal.aborted && running !== ac && (running || !rows.length)) return;
      const bad = uni.failed.length ? ` · no symbol list: ${uni.failed.map((f) => rt.feedName(f.kind)).join(', ')}` : '';
      const nf = rt.kinds().length;
      progress = ac.signal.aborted ? `Stopped ${done}/${rows.length}` : `${rows.length} assets${nf > 1 ? ` on ${nf} feeds` : ''}${bad}`;
    } catch (e) {
      progress = `Failed: ${String((e as Error)?.message ?? e).slice(0, 60)}`;
    }
    if (running === ac) running = undefined;
    render();
  };

  const view = (k: string, symbol: string) => {
    selectChartFeed(k);
    const tf = tfSel();
    if (tf) {
      if (!Array.from(tf.options).some((o) => Number(o.value) === tfMs)) {
        const o = document.createElement('option');
        o.value = String(tfMs);
        o.textContent = TFS.find(([v]) => v === tfMs)?.[1] ?? String(tfMs);
        tf.appendChild(o);
      }
      tf.value = String(tfMs);
    }
    const s = symEl();
    if (!s) return;
    s.value = symbol;
    s.dispatchEvent(new Event('change', { bubbles: true }));
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };

  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-rs]')?.dataset.rs;
    if (rt.handle(e)) {
      save();
      render();
      return;
    }
    if (e.type === 'change') {
      if (act === 'tf') tfMs = Number((t as HTMLSelectElement).value);
      else if (act === 'show') show = showKey(REV_SCAN_SHOW, (t as HTMLSelectElement).value, 'every');
      else return;
      save();
      render();
      return;
    }
    if (act === 'scan') void scan(false);
    else if (act === 'stop') {
      running?.abort();
      running = undefined;
      render();
    } else if (act === 'view') {
      const b = t.closest<HTMLElement>('[data-sym]')!;
      view(b.dataset.kind || kindNow(), b.dataset.sym!);
    }
  };

  if (!document.getElementById('rs-style')) {
    const st = document.createElement('style');
    st.id = 'rs-style';
    st.textContent = `
.rs-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.rs-bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.rs-bar select{margin-left:4px}
.rs-go{background:var(--accent2,#d32f2f);color:#fff;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.rs-chk{display:flex;gap:4px;align-items:center}
.rs-sum{color:var(--muted,#a8957d)}
.rs-table{width:100%;border-collapse:collapse;table-layout:auto}
.rs-table th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.rs-table td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}
.rs-table button{cursor:pointer;white-space:nowrap;padding:2px 6px}
.rs-table td:nth-child(3){white-space:normal}
.rs-table td:last-child{width:1%}
.rs-buy{color:#26a69a}.rs-sell{color:#ef5350}.rs-setup{color:#54aaee}.rs-muted{color:var(--muted,#a8957d);font-size:11px}
.rs-note{margin-top:4px}`;
    document.head.append(st);
  }

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'reversal-scan',
        title: '🔎 Reversal scan',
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

  // Follow the chart's market while idle (the window may be open from before a feed change).
  let shownKind = kindNow();
  setInterval(() => {
    const k = kindNow();
    if (!running && k !== shownKind && !rt.S.feeds?.length) {
      shownKind = k;
      if (k !== kind) {
        kind = '';
        rows = [];
        progress = '';
      }
      render();
    }
  }, 1000);

  // Ribbon: Indicators & Strategies → Reversal scan.
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      `<div class="rrow"><button class="rbig" id="revScanBtn" title="Reversal Confirm on every asset"><span>🔎</span>Reversal scan</button></div>` +
      `<div class="rcap">Scanner</div>`;
    pane.append(group);
    group.querySelector('#revScanBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'reversal-scan' } })));
  }
}
