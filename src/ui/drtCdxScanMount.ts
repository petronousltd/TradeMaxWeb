/**
 * DRT × CDX scan — Indicators & Strategies → DRT × CDX: every asset of the chart's market, listed only where the DRT
 * Predictor and CDX agree on direction (src/indicators/drtCdx.ts), ★★★ both firing · ★★ setup + bias · ★ bias only.
 * Both engines run on the same closed candles with the user's saved settings (CDX: trademax.cdx.v2; DRT Predictor:
 * trademax.drtPredictor.v1). Each row: the agreed side, what each model says, the combined plan (CDX entry / stop,
 * DRT grades as targets) and the agreed trades' record; the performance panel sums the agreed CDX trades of every
 * scanned asset next to CDX alone. 📈 opens the chart with CDX and the DRT Predictor on. Nothing is traded.
 *
 * Feeds / All markets / Auto refresh / Alerts (src/ui/scanRuntime.ts): scans the ticked feeds, refreshes on its own,
 * and alerts each ★★ / ★★★ agreement once per stage (limit waiting / signal → in trade → TP / SL) as
 * "DRT × CDX scan · …" (Notifications → Strategies → DRT × CDX). Signals only.
 *
 * Usage (main.ts): mountDrtCdxScan({ app });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { PriceGrid } from '../core/types';
import { createFeed } from '../feeds/registry';
import type { SymbolInfo } from '../feeds/symbols';
import { drtCdxAlert } from '../indicators/scanAlertsB';
import { alertItemOf, createScanRuntime, planRR, type ScanAlertItem } from './scanRuntime';
import { fetchBarsT, marketKey, selectChartFeed } from './scanFeeds';
import { CdxBar, cdxBias, cdxStatus, htfBiasAt, runCdx } from '../indicators/cdx';
import { DrtCdxAgreement, drtCdxAgree, drtCdxPerformance, DrtCdxStats, readCdx, readDrt, sumStats } from '../indicators/drtCdx';
import { DEFAULT_PRED, PredParams, runDrtPredictor } from '../indicators/drtPredictor';
import { CDX_UI_DEFAULTS, cdxParamsOf, CdxSettings } from './cdxMount';
import { TIMEFRAMES } from '../core/timeframes';
import { DC_SCAN_SHOW, dcScanShows, DcScanShow, dcShowOfTier, showKey } from '../indicators/scanShowFilters';

const KEY = 'trademax.drtCdxScan.v1';
const TFS = TIMEFRAMES; // every timeframe, 1s … 1M (core/timeframes)

interface ScanSettings {
  tf: number;
  /** Fresh window (bars) for signals / programs. */
  recent: number;
  /** The "Show" field (display only): every asset, the lowest agreement listed (★ / ★★ / ★★★), what is firing, the side. */
  show: DcScanShow;
  /** Performance: count CDX trades when DRT was firing (3) or at least agreeing by zone (2) at the entry. */
  perfTier: 2 | 3;
  max: number;
}
const DEFAULTS: ScanSettings = { tf: 900_000, recent: 3, show: 'every', perfTier: 2, max: 80 };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Number(v.toPrecision(6)).toString());
const rText = (r: number) => `${r >= 0 ? '+' : ''}${(Number.isFinite(r) ? r : 0).toFixed(2)}R`;
const STARS = ['', '★', '★★', '★★★'];
const TIER_TXT = ['', 'bias only', 'setup + bias', 'both firing'];

/** The user's saved settings of the two models. */
function cdxSettings(): CdxSettings {
  try {
    return { ...CDX_UI_DEFAULTS, ...(JSON.parse(localStorage.getItem('trademax.cdx.v2') ?? '{}') as Partial<CdxSettings>) };
  } catch {
    return { ...CDX_UI_DEFAULTS };
  }
}
function drtParams(): PredParams {
  try {
    const v = JSON.parse(localStorage.getItem('trademax.drtPredictor.v1') ?? '{}') as Partial<{ pivot: number; target: PredParams['target']; require9am: boolean }>;
    return { ...DEFAULT_PRED, ...(v.pivot ? { pivot: v.pivot } : {}), ...(v.target ? { target: v.target } : {}), ...(v.require9am !== undefined ? { require9am: v.require9am } : {}) };
  } catch {
    return { ...DEFAULT_PRED };
  }
}

interface Row {
  kind: string;
  info: SymbolInfo;
  fp?: readonly FootprintBar[];
  /** Closed candle times (alert keys). */
  times?: number[];
  price?: number;
  ag?: DrtCdxAgreement;
  perf?: { stats: DrtCdxStats; all: DrtCdxStats };
  err?: string;
}

export function mountDrtCdxScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  const S: ScanSettings = (() => {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<ScanSettings> & { minTier?: number };
      // The old "show ★… and up" level is a Show choice now; an unknown choice → Every asset.
      const show = v.show !== undefined ? showKey(DC_SCAN_SHOW, v.show, 'every') : dcShowOfTier(v.minTier);
      delete v.minTier;
      return { ...DEFAULTS, ...v, show };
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

  let rows: Row[] = [];
  let scanKind = '';
  let running: AbortController | undefined;
  let progress = '';
  const bodies = new Set<HTMLElement>();
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'deriv';
  const rt = createScanRuntime({
    app,
    key: 'drt-cdx-scan',
    title: '🤝 DRT × CDX scan',
    storeKey: 'trademax.drtCdxScan.run.v1',
    alertName: 'DRT × CDX scan',
    indicator: { btnId: 'cdxChartBtn', onClass: 'cdx-on' },
    legacyMax: S.max,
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
  const tfLabel = (ms: number) => TFS.find(([v]) => v === ms)?.[1] ?? `${ms / 60_000}m`;
  const toBars = (bs: readonly FootprintBar[]): CdxBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
  const side = (d: number) => (d === 1 ? '<b class="dc-buy">LONG</b>' : '<b class="dc-sell">SHORT</b>');
  const ago = (k: number) => (k === 0 ? 'on the last bar' : `${k} bar${k === 1 ? '' : 's'} ago`);

  const drtCell = (a: DrtCdxAgreement): string => {
    const d = a.drt;
    const zone = d.zone ? `<div class="dc-muted">${esc(d.zone)}${d.pct !== undefined && Number.isFinite(d.pct) ? ` · ${d.pct.toFixed(0)}% of the range` : ''}</div>` : '';
    const nine = d.nine ? ' · <span class="dc-nine">9 AM</span>' : '';
    if (d.kind === 'program' && d.signal) {
      const g = d.signal;
      return `${g.dir === 1 ? 'BUY' : 'SELL'} program ${g.how === 'open' ? 'in trade' : g.how === 'target' ? 'hit its TP' : 'closed'} · ${ago(d.barsAgo ?? 0)}${nine}<div class="dc-muted">entry ${fmtP(g.entry)} · SL ${fmtP(g.stop)} · TP ${fmtP(g.target)}</div>${zone}`;
    }
    if (d.kind === 'ob' && d.ob) return `at ${d.ob.kind === 'bull' ? 'bullish' : 'bearish'} OB · ${d.ob.status}${d.ob.star ? ' ★' : ''}${nine}<div class="dc-muted">MT ${fmtP(d.ob.mt)}</div>${zone}`;
    return `${d.dir === 1 ? 'discount (buy side)' : d.dir === -1 ? 'premium (sell side)' : 'outside the range'}${nine}${zone}`;
  };
  const cdxCell = (a: DrtCdxAgreement): string => {
    const c = a.cdx;
    const st = c.st;
    if (c.kind === 'signal' && st.last) return `${st.last.dir === 1 ? 'LONG' : 'SHORT'} ${ago(st.last.barsAgo)} · confluence ${st.last.score}/6`;
    if (c.kind === 'trade' && st.open) return `${st.open.dir === 1 ? 'LONG' : 'SHORT'} trade ${ago(st.open.barsIn)} · <b>${rText(st.open.r)}</b> best`;
    if (c.kind === 'ote' && st.ote) return `${st.ote.dir === 1 ? 'LONG' : 'SHORT'} OTE at ${fmtP(st.ote.level)} · ${st.ote.distAtr.toFixed(1)} ATR away`;
    return `engine trend ${c.dir === 1 ? 'up' : 'down'}`;
  };
  const planCell = (a: DrtCdxAgreement): string => {
    const p = a.plan;
    if (!p) return '<span class="dc-muted">—</span>';
    const tg = p.targets.length ? p.targets.map((t) => `${esc(t.name)} ${fmtP(t.p)}`).join(' · ') : 'no DRT grade beyond the entry';
    const rr = a.dir ? planRR(a.dir as 1 | -1, p.entry, p.stop, p.targets[0]?.p) : undefined;
    return `${p.from === 'price' ? 'price' : 'entry'} ${fmtP(p.entry)}${p.stop !== undefined ? ` · SL ${fmtP(p.stop)}` : ''}${rr !== undefined ? ` · R:R ${rr.toFixed(1)}` : ''}<div class="dc-muted">${esc(p.from)} · TP ${tg}</div>`;
  };
  const recCell = (r: Row): string => {
    const s = r.perf?.stats;
    if (!s) return '<span class="dc-muted">—</span>';
    return s.trades ? `${s.trades} · ${s.winRate.toFixed(0)}%<div class="dc-muted">${s.wins}W ${s.losses}L${s.voids ? ` ${s.voids}V` : ''}</div>` : '<span class="dc-muted">0</span>';
  };

  const panel = (title: string, s: DrtCdxStats, accent: boolean): string =>
    `<table class="dc-perf${accent ? ' dc-acc' : ''}"><tr class="dc-ph"><td>${esc(title)}</td><td>PERFORMANCE</td></tr>
      <tr><td>WIN RATE</td><td class="dc-big">${s.winRate.toFixed(1)}%</td></tr>
      <tr><td>AVG RUNNER</td><td class="dc-big">${rText(s.avgR)}</td></tr>
      <tr><td>TRADES</td><td>${s.trades}</td></tr>
      <tr><td>WINS</td><td class="dc-buy">${s.wins}</td></tr>
      <tr><td>LOSSES</td><td class="dc-sell">${s.losses}</td></tr>
      <tr><td>VOIDS</td><td>${s.voids}</td></tr></table>`;

  const render = () => {
    const done = rows.filter((r) => r.ag);
    const shown = done.filter((r) => dcScanShows(r.ag!, S.show)).sort((a, b) => a.ag!.rank - b.ag!.rank);
    const n = [0, 0, 0, 0];
    for (const r of done) n[r.ag!.tier]++;
    const agreed = sumStats(rows.filter((r) => r.perf).map((r) => r.perf!.stats));
    const all = sumStats(rows.filter((r) => r.perf).map((r) => r.perf!.all));
    const cdxS = cdxSettings();
    const multi = new Set(rows.map((r) => r.kind)).size > 1;
    const html = `<div class="dc-win">
      <div class="dc-bar">
        ${rt.barHtml()}
        <select data-dc="tf">${TFS.map(([v, l]) => `<option value="${v}"${v === S.tf ? ' selected' : ''}>${l}</option>`).join('')}</select>
        <select data-dc="recent">${[1, 3, 5, 10].map((v) => `<option value="${v}"${v === S.recent ? ' selected' : ''}>fresh = last ${v} bar${v > 1 ? 's' : ''}</option>`).join('')}</select>
        <label>Show <select data-dc="show">${DC_SCAN_SHOW.map(([v, l]) => `<option value="${v}"${v === S.show ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
        ${running ? '<button data-dc="stop">■ Stop</button>' : '<button data-dc="scan" class="dc-go">Scan</button>'}
      </div>
      <div class="dc-sum">${esc(progress)}${done.length && !running ? ` · ${n[3]} ★★★ both firing · ${n[2]} ★★ setup + bias · ${n[1]} ★ bias only · ${n[0]} disagree${rt.autoNote()}` : ''}</div>
      <div class="dc-perfrow">
        ${panel('DRT × CDX', agreed, true)}
        ${panel('CDX alone', all, false)}
        <div class="dc-note">
          <label class="dc-chk">Count a CDX trade when, at its entry, the DRT Predictor was
            <select data-dc="perfTier"><option value="2"${S.perfTier === 2 ? ' selected' : ''}>agreeing (zone, OB or program)</option><option value="3"${S.perfTier === 3 ? ' selected' : ''}>firing (OB or program)</option></select></label>
          Summed over the scanned assets (the newest 80 CDX trades each, ${esc(tfLabel(S.tf))}); the DRT read at each entry uses only the bars up to it. CDX's rules: R = best move ÷ risk, win = best R ≥ ${cdxS.targetR}R even if stopped later, so win rates are generous. Compare the two panels to see whether the agreement filter helps on this market.
        </div>
      </div>
      <div class="dc-note">Agree = both point the same way (“Show” picks which assets are listed; display only, no rescan). DRT: a program, price at a live OB in the extreme zone, or the range half (discount = buy side, premium = sell side). CDX (entry mode <b>${esc(cdxS.mode)}</b>): a fresh signal, the open trade, an OTE limit within 1 ATR, or the engine trend. Plan = CDX entry / stop with DRT grades as targets. Closed bars only; nothing is traded.</div>
      <table class="dc-table"><thead><tr><th>Asset</th><th>Price</th><th>Agree</th><th>DRT Predictor</th><th>CDX</th><th>Plan</th><th title="CDX trades taken while the DRT Predictor agreed (this asset)">Agreed trades</th><th></th></tr></thead><tbody>
      ${
        shown.length
          ? shown
              .map((r) => {
                const a = r.ag!;
                return `<tr><td><b>${esc(r.info.symbol)}</b>${r.info.name ? `<div class="dc-muted">${esc(r.info.name)}</div>` : ''}${multi ? `<div class="dc-muted">${esc(rt.feedName(r.kind))}</div>` : ''}</td><td>${fmtP(r.price)}</td><td>${a.tier ? `${side(a.dir)} <span class="dc-stars">${STARS[a.tier]}</span><div class="dc-muted">${TIER_TXT[a.tier]}</div>` : '<span class="dc-muted">disagree</span>'}</td><td>${drtCell(a)}</td><td>${cdxCell(a)}</td><td>${planCell(a)}</td><td>${recCell(r)}</td><td><button data-dc="view" data-kind="${esc(r.kind)}" data-sym="${esc(r.info.symbol)}" title="Open the chart with CDX and the DRT Predictor on">📈</button></td></tr>`;
              })
              .join('')
          : `<tr><td colspan="8" class="dc-muted">${rows.length ? (running ? 'Scanning…' : 'No asset matches — pick another “Show” choice or change the timeframe.') : 'Press Scan.'}</td></tr>`
      }
      </tbody></table>
    </div>`;
    for (const b of bodies) b.innerHTML = html;
  };

  const scan = async (auto = false) => {
    running?.abort();
    const ac = new AbortController();
    running = ac;
    rt.started();
    scanKind = rt.kinds().join(', ');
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
      rows = uni.markets.map(({ kind, info }) => (auto ? (prev.get(marketKey(kind, info.symbol)) ?? { kind, info }) : { kind, info }));
      let done = 0;
      let next = 0;
      const grid = new PriceGrid(1);
      const cs = cdxSettings();
      const cdxP = cdxParamsOf(cs);
      const drtP = drtParams();
      const { tf, recent, perfTier } = S;
      const structTF = cs.structAlign ? cs.structTF : 0;
      const worker = async () => {
        while (!ac.signal.aborted && next < rows.length) {
          const idx = next++;
          const r: Row = { kind: rows[idx].kind, info: rows[idx].info };
          try {
            const feed = createFeed(r.kind, r.info.symbol);
            if (!feed) throw new Error('not available');
            const fp = await fetchBarsT(feed, tf, grid, 700, ac.signal);
            const bars = toBars(fp.slice(0, -1));
            if (bars.length < 120) throw new Error('not enough history');
            let structBiasAt: ((t: number) => number) | undefined;
            if (structTF) {
              const hb = toBars(await fetchBarsT(feed, structTF, grid, 400, ac.signal));
              const hbias = cdxBias(hb);
              if (hb.length) structBiasAt = (t) => htfBiasAt(hb, hbias, t);
            }
            const cdx = runCdx(bars, cdxP, { tfMs: tf, structBiasAt });
            const drt = runDrtPredictor(bars, drtP);
            r.price = fp[fp.length - 1]?.close;
            r.ag = drtCdxAgree(readDrt(drt, bars.length, recent), readCdx(cdxStatus(cdx, bars, recent), recent), r.price);
            const perf = drtCdxPerformance(bars, cdx, drtP, { recent, minTier: perfTier });
            r.perf = { stats: perf.stats, all: perf.all };
            r.fp = fp;
            r.times = bars.map((b) => b.t);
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
        const items: ScanAlertItem[] = rows
          .filter((r) => r.ag && r.times)
          .map((r) => {
            const ts = r.times!;
            const core = drtCdxAlert(r.ag, (i) => ts[i], ts.length);
            const tier = r.ag!.tier;
            return alertItemOf('DRT × CDX scan', marketKey(r.kind, r.info.symbol), r.info.symbol, tf, tfLabel(tf), core, r.fp, tier ? `${STARS[tier]} ${TIER_TXT[tier]}` : undefined);
          });
        rt.finished(items);
      }
      // Stopped by a newer pass or a settings change: the text and the rows are theirs now.
      if (ac.signal.aborted && running !== ac && (running || !rows.length)) return;
      const failed = rows.filter((r) => r.err).length;
      const nf = rt.kinds().length;
      const bad = uni.failed.length ? ` · no symbol list: ${uni.failed.map((f) => rt.feedName(f.kind)).join(', ')}` : '';
      progress = ac.signal.aborted ? `Stopped ${done}/${rows.length}` : `${rows.length} assets${nf > 1 ? ` on ${nf} feeds` : ''} · ${tfLabel(tf)}${failed ? ` · ${failed} without data` : ''}${bad}`;
    } catch (e) {
      progress = `Failed: ${String((e as Error)?.message ?? e).slice(0, 60)}`;
    }
    if (running === ac) running = undefined;
    render();
  };

  const view = (kind: string, symbol: string) => {
    selectChartFeed(kind);
    const tfSel = document.getElementById('tf') as HTMLSelectElement | null;
    if (tfSel) {
      if (!Array.from(tfSel.options).some((o) => Number(o.value) === S.tf)) {
        const o = document.createElement('option');
        o.value = String(S.tf);
        o.textContent = tfLabel(S.tf);
        tfSel.appendChild(o);
      }
      tfSel.value = String(S.tf);
    }
    // Both models on the chart.
    const cdxBtn = document.getElementById('cdxChartBtn');
    if (cdxBtn && !cdxBtn.classList.contains('cdx-on')) cdxBtn.click();
    const drtBtn = document.getElementById('drtPredChartBtn');
    if (drtBtn && !drtBtn.classList.contains('dp-on')) drtBtn.click();
    const s = document.getElementById('symbol') as HTMLInputElement | null;
    if (!s) return;
    s.value = symbol;
    s.dispatchEvent(new Event('change', { bubbles: true }));
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };

  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-dc]')?.dataset.dc;
    if (rt.handle(e)) {
      S.max = rt.S.max;
      save();
      render();
      return;
    }
    if (e.type === 'change') {
      if (act === 'show') {
        S.show = showKey(DC_SCAN_SHOW, (t as HTMLSelectElement).value, 'every'); // display only: no rescan
        save();
        render();
        return;
      }
      const v = Number((t as HTMLSelectElement).value);
      if (act === 'tf') S.tf = v;
      else if (act === 'recent') S.recent = v || 3;
      else if (act === 'perfTier') S.perfTier = v === 3 ? 3 : 2;
      else return;
      // These change what was computed: scan again.
      if (act === 'tf' || act === 'recent' || act === 'perfTier') {
        running?.abort();
        running = undefined;
        rows = [];
        progress = 'Settings changed — press Scan.';
      }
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

  if (!document.getElementById('dc-style')) {
    const st = document.createElement('style');
    st.id = 'dc-style';
    st.textContent = `.dc-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.dc-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.dc-go{background:#2ea8ff;color:#fff;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.dc-chk{display:block;margin-bottom:4px}.dc-sum,.dc-note{color:var(--muted,#a8957d)}.dc-note{font-size:11px;line-height:1.35}
.dc-perfrow{display:flex;flex-wrap:wrap;gap:8px;align-items:flex-start}.dc-perfrow .dc-note{flex:1;min-width:200px}
.dc-perf{border-collapse:collapse;background:#0d1117;border:1px solid #2a2e39;font:11px ui-monospace,Consolas,monospace;min-width:170px}
.dc-perf td{padding:2px 8px;color:#8a8f9c}.dc-perf td:last-child{text-align:right;color:#d1d4dc}
.dc-perf .dc-ph td{background:#131a24;border-bottom:2px solid #5d606b;color:#8a8f9c}.dc-perf.dc-acc .dc-ph td{border-bottom-color:#2ea8ff}.dc-perf .dc-ph td:first-child{color:#2ea8ff;font-weight:700}
.dc-perf .dc-big{font-size:13px}.dc-perf td.dc-buy{color:#00d18f}.dc-perf td.dc-sell{color:#ff4d6a}
.dc-table{width:100%;border-collapse:collapse}.dc-table th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.dc-table td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}.dc-table td:last-child{width:1%}.dc-table button{cursor:pointer;padding:2px 6px}
.dc-buy{color:#00d18f}.dc-sell{color:#ff4d6a}.dc-stars{color:#f2b705}.dc-nine{color:#f2b705}.dc-muted{color:var(--muted,#a8957d);font-size:11px}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'drt-cdx-scan',
        title: '🤝 DRT × CDX scan',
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
    if (!running && k !== shownKind && !rt.S.feeds?.length) {
      shownKind = k;
      if (k !== scanKind) {
        scanKind = '';
        rows = [];
        progress = '';
      }
      render();
    }
  }, 1000);

  // ── Ribbon: Indicators & Strategies → DRT × CDX (becomes a dropdown next to DRT and CDX) ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="drtCdxScanBtn" title="Assets where DRT Predictor and CDX agree"><span>🤝</span>DRT × CDX scan</button></div>' +
      '<div class="rcap">DRT × CDX</div>';
    pane.append(group);
    group.querySelector('#drtCdxScanBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'drt-cdx-scan' } })));
  }
}
