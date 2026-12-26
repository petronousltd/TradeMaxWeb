/**
 * Liquidity scanner — runs the Liquidity Map's WAIT / WATCH / PLAN analysis (src/indicators/liquidityBehaviour.ts
 * analyzeMarket, the same code the panel uses) over every asset of the selected feed, at a chosen timeframe, and lists
 * PLANs first (strongest evidence first), then WATCHes, then WAITs. 📈 opens that asset on the chart.
 *
 * History comes from each venue's public candle endpoint (fetchHistoryBars) — no feed is started while scanning;
 * three requests at a time with a short pause, so public rate limits are respected.
 * Feeds / All markets / Auto refresh / Alerts (src/ui/scanRuntime.ts): scans the ticked feeds, refreshes on its own,
 * and alerts each trade idea once per stage — ARMED (waiting for the opposing sweep) and PLAN (entered on it) — as
 * "Liquidity scan · …" (Notifications → Strategies → Liquidity). WATCH / WAIT are not alerted. Signals only.
 *
 * Usage (main.ts, before mountRibbonDropdowns): mountLiquidityScan({ app });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { PriceGrid } from '../core/types';
import { createFeed } from '../feeds/registry';
import type { SymbolInfo } from '../feeds/symbols';
import { liquidityAlert } from '../indicators/scanAlertsC';
import { alertItemOf, createScanRuntime, type ScanAlertItem } from './scanRuntime';
import { fetchBarsT, marketKey, selectChartFeed } from './scanFeeds';
import type { ExpBar } from '../indicators/expansion';
import { analyzeMarket, MarketAnalysis, planTestedNote, rate } from '../indicators/liquidityBehaviour';
import type { DrawModel } from '../indicators/liquidityMap';
import study from '../indicators/liquidityDraw.json';
import { categoryOf } from '../setups/quantStudy';
import { TIMEFRAMES } from '../core/timeframes';
import { LIQ_SCAN_SHOW, liqScanShows, LiqScanShow, showKey } from '../indicators/scanShowFilters';

const KEY = 'trademax.liqscan.v1';
const TFS = TIMEFRAMES; // every timeframe, 1s … 1M (core/timeframes)
const MODELS = (study as unknown as { classes: Record<string, { model: DrawModel }> }).classes;
const RANK = { plan: 0, watch: 1, wait: 2 } as const;

interface Row {
  kind: string;
  info: SymbolInfo;
  fp?: readonly FootprintBar[];
  a?: MarketAnalysis;
  /** Asset class (for the plan rule's tested result). */
  cat?: string;
  err?: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Number(v.toPrecision(6)).toString());

/** |z| of the statistic behind a PLAN (ranks PLANs by strength of evidence). */
function planZ(a: MarketAnalysis): number {
  const s = a.engine.sweeps[a.engine.sweeps.length - 1];
  return s ? Math.abs(rate(a.behaviour[s.how]).z) || 0 : 0;
}

export function mountLiquidityScan(ctx: { app: OrderflowApp }): { open(): void } {
  const { app } = ctx;
  const feedSel = () => document.getElementById('feed') as HTMLSelectElement | null;
  const symEl = () => document.getElementById('symbol') as HTMLInputElement | null;
  const tfSel = () => document.getElementById('tf') as HTMLSelectElement | null;
  const kindNow = () => app.feed?.feedKind ?? feedSel()?.value ?? 'deriv';
  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem(KEY) ?? '{}') as { tf?: number; max?: number; bars?: number; showAll?: boolean; show?: string };
    } catch {
      return {};
    }
  })();
  let tfMs = saved.tf ?? (TFS.some(([v]) => v === app.cfg.timeframeMs) ? app.cfg.timeframeMs : 900_000);
  let nBars = saved.bars ?? 1000;
  // Show (display only): the old "Show WAIT too" tick → Every asset / At liquidity or later; unknown → Every asset.
  let show: LiqScanShow = saved.show !== undefined ? showKey(LIQ_SCAN_SHOW, saved.show, 'every') : saved.showAll === false ? 'watch' : 'every';
  let rows: Row[] = [];
  let kind = '';
  let running: AbortController | undefined;
  let progress = '';
  const bodies = new Set<HTMLElement>();
  const rt = createScanRuntime({
    app,
    key: 'liquidity-scan',
    title: '🔎 Liquidity scan',
    storeKey: 'trademax.liqscan.run.v1',
    alertName: 'Liquidity scan',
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
      localStorage.setItem(KEY, JSON.stringify({ tf: tfMs, max: rt.S.max, bars: nBars, show }));
    } catch {
      /* storage unavailable */
    }
  };

  const kindCell = (r: Row): string => {
    if (r.err) return `<span class="rs-muted">${esc(r.err)}</span>`;
    const a = r.a?.action;
    if (!a) return '<span class="rs-muted">…</span>';
    const col = a.kind === 'plan' ? '#26a69a' : a.kind === 'watch' ? '#ffb74d' : '#90a4ae';
    const side = a.kind === 'plan' || a.stage === 'armed' ? (a.dir === 1 ? ' LONG' : ' SHORT') : '';
    return `<b style="color:${col}">${a.stage === 'armed' ? 'ARMED' : a.kind.toUpperCase()}${side}</b>`;
  };
  const detailCell = (r: Row): string => {
    const a = r.a;
    if (!a) return '';
    const act = a.action;
    const tested = act.kind === 'plan' || act.stage === 'armed' ? `<div class="rs-muted">${esc(planTestedNote(r.cat))}</div>` : '';
    const levels =
      act.kind === 'plan'
        ? `<div class="rs-muted">entry ${fmtP(act.entry)} · stop ${fmtP(act.stop)} · target ${fmtP(act.target)}${act.rr ? ` · R:R ${act.rr.toFixed(1)}` : ''} · |z| ${planZ(a).toFixed(1)}</div>`
        : act.stage === 'armed'
          ? `<div class="rs-muted">wait for a sweep of ${fmtP(act.opp)} · then target ${fmtP(act.target)} · cancel on a close beyond ${fmtP(act.opp)}</div>`
          : '';
    return `${esc(act.headline)}${levels}${tested}<div class="rs-muted">${a.behaviour.bars.toLocaleString()} candles · sweeps ${a.behaviour.sweep.n} · breaks ${a.behaviour.break.n}${a.htf ? ` · HTF ${a.htf > 0 ? 'up' : 'down'}` : ''}</div>`;
  };
  /** PLAN first, then ARMED, then WATCH, then WAIT. */
  const rankOf = (a?: MarketAnalysis) => (a ? (a.action.stage === 'armed' ? 0.5 : RANK[a.action.kind]) : 3);

  const render = () => {
    const sorted = [...rows].sort((x, y) => {
      const kx = rankOf(x.a);
      const ky = rankOf(y.a);
      if (kx !== ky) return kx - ky;
      return x.a && y.a && kx === 0 ? planZ(y.a) - planZ(x.a) : 0;
    });
    const shown = sorted.filter((r) => liqScanShows(r.a, show)); // display only: no rescan
    const counts = { plan: 0, armed: 0, watch: 0, wait: 0 };
    for (const r of rows) if (r.a) counts[r.a.action.stage === 'armed' ? 'armed' : r.a.action.kind]++;
    const multi = new Set(rows.map((r) => r.kind)).size > 1;
    for (const body of bodies) {
      body.innerHTML = `<div class="rs-win">
        <div class="rs-bar">
          ${rt.barHtml()}
          <label><select data-ls="tf">${TFS.map(([v, l]) => `<option value="${v}"${v === tfMs ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
          <label title="Candles of history per asset (more = more sweeps / breaks to judge, slower)"><select data-ls="bars">${[500, 1000, 2000].map((n) => `<option value="${n}"${n === nBars ? ' selected' : ''}>${n} candles</option>`).join('')}</select></label>
          ${running ? '<button data-ls="stop">■ Stop</button>' : '<button data-ls="scan" class="rs-go">Scan</button>'}
          <label>Show <select data-ls="show">${LIQ_SCAN_SHOW.map(([v, l]) => `<option value="${v}"${v === show ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
        </div>
        <div class="rs-sum">${esc(progress)}${rows.length && !running ? ` · ${counts.plan} PLAN · ${counts.armed} ARMED · ${counts.watch} WATCH · ${counts.wait} WAIT${rt.autoNote()}` : ''}</div>
        <table class="rs-table"><thead><tr><th>Asset</th><th>Price</th><th>Now</th><th>Why</th><th></th></tr></thead><tbody>
        ${
          shown.length
            ? shown
                .map(
                  (r) =>
                    `<tr><td><b>${esc(r.info.symbol)}</b>${r.info.name ? `<div class="rs-muted">${esc(r.info.name)}</div>` : ''}${multi ? `<div class="rs-muted">${esc(rt.feedName(r.kind))}</div>` : ''}</td><td>${fmtP(r.a?.price)}</td><td>${kindCell(r)}</td><td>${detailCell(r)}</td><td><button data-ls="view" data-kind="${esc(r.kind)}" data-sym="${esc(r.info.symbol)}" title="Open chart">📈</button></td></tr>`,
                )
                .join('')
            : `<tr><td colspan="5" class="rs-muted">${rows.length ? (running ? 'Scanning…' : 'No asset matches — pick another “Show” choice (Every asset lists them all).') : 'Press Scan.'}</td></tr>`
        }
        </tbody></table>
        <p class="rs-muted rs-note">Same analysis as the Liquidity Map panel, on each asset's own history. A trade idea appears only when that asset's past behaviour after the sweep / break that just happened differs from chance (≥ 30 cases, ≥ 2 standard errors). It is first ARMED: the entry waits for the nearest pool on the stop side to be swept (wick through, close back), so the stop sits beyond liquidity that was already taken; it becomes a PLAN on that sweep and is cancelled if that pool breaks. Each row shows how this rule did out of sample after costs — confirm with order flow and paper trade first; not financial advice.</p>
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
    progress = auto ? 'Refreshing…' : 'Loading symbols…';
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
      let next = 0;
      const grid = new PriceGrid(1);
      const worker = async () => {
        while (!ac.signal.aborted && next < rows.length) {
          const idx = next++;
          const r: Row = { kind: rows[idx].kind, info: rows[idx].info };
          try {
            const feed = createFeed(r.kind, r.info.symbol);
            if (!feed) throw new Error('not available');
            const now = Date.now();
            const fp = (await fetchBarsT(feed, tf, grid, nBars, ac.signal)).filter((b) => b.start + tf <= now);
            const bars: ExpBar[] = fp.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume }));
            if (bars.length < 150) throw new Error('not enough history');
            const cat = categoryOf(r.kind, r.info.symbol);
            r.cat = cat;
            r.a = analyzeMarket(bars, tf, cat ? MODELS[cat]?.model : undefined, fmtP, cat);
            if (!r.a) throw new Error('no liquidity picture yet');
            r.fp = fp;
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
          await new Promise((res) => setTimeout(res, 150)); // gentle on public rate limits
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      const tfName = TFS.find(([v]) => v === tf)?.[1] ?? `${tf / 60_000}m`;
      if (!ac.signal.aborted) {
        const items: ScanAlertItem[] = rows
          .filter((r) => r.a)
          .map((r) => alertItemOf('Liquidity scan', marketKey(r.kind, r.info.symbol), r.info.symbol, tf, tfName, liquidityAlert(r.a?.action), r.fp));
        rt.finished(items);
      }
      // Stopped by a newer pass or a settings change: the text and the rows are theirs now.
      if (ac.signal.aborted && running !== ac && (running || !rows.length)) return;
      const bad = uni.failed.length ? ` · no symbol list: ${uni.failed.map((f) => rt.feedName(f.kind)).join(', ')}` : '';
      const nf = rt.kinds().length;
      progress = ac.signal.aborted ? `Stopped ${done}/${rows.length}` : `${rows.length} assets${nf > 1 ? ` on ${nf} feeds` : ''} · ${tfName}${bad}`;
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
    if (rt.handle(e)) {
      save();
      render();
      return;
    }
    const act = t.closest<HTMLElement>('[data-ls]')?.dataset.ls;
    if (!act) return;
    if (e.type === 'change') {
      if (act === 'tf') tfMs = Number((t as HTMLSelectElement).value);
      else if (act === 'bars') nBars = Number((t as HTMLSelectElement).value);
      else if (act === 'show') show = showKey(LIQ_SCAN_SHOW, (t as HTMLSelectElement).value, 'every');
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

  // Follow the chart's feed while idle, when no feed is ticked.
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

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'liquidity-scan',
        title: '🔎 Liquidity scan — WAIT / WATCH / PLAN',
        build: (body: HTMLElement) => {
          bodies.add(body);
          body.addEventListener('click', onWin);
          body.addEventListener('change', onWin);
          render();
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onWin);
            body.removeEventListener('change', onWin);
          };
        },
      },
    }),
  );
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'liquidity-scan' } }));

  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const group = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup') ?? []).find((g) => g.querySelector('.rcap')?.textContent?.trim() === 'Institutional');
  const col = group?.querySelector<HTMLElement>('.rcol2');
  if (col) {
    const btn = document.createElement('button');
    btn.textContent = '🔎 Liquidity scan (all assets)';
    btn.title = 'WAIT / WATCH / PLAN for every asset of the selected feed';
    btn.addEventListener('click', open);
    col.append(btn);
  }
  return { open };
}
