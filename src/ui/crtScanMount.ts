/**
 * CRT scan — Indicators & Strategies → CRT → 🔎 CRT scan: CRT Pro (src/indicators/crt.ts) on every asset of the chart's
 * market. Per asset: the entry-timeframe candles (default 15m) and the CRT timeframe's candles (default 1H; resampled
 * from the entry candles when the venue has none), with the user's saved CRT settings (trademax.crt.v1). Listed: a live
 * setup — Unconfirmed (the forming candle swept and is back inside), Confirmed, Entry hit, TP1, TP2 (All: every asset,
 * recent TP3 / SL and Waiting too) — with CRL / CRH, TP1–TP3, the SL, the entry zones still waiting for a fill and how
 * far price is from them (ATR), and the asset's own TP rates. 📈 opens the chart with CRT on. Nothing is traded.
 * Feeds / All markets / Auto refresh / Alerts (src/ui/scanRuntime.ts): scans the ticked feeds, refreshes on its own and
 * alerts each CRT once per state (unconfirmed → confirmed → entry hit → TP1 / TP2 / TP3 / SL) as "CRT scan · …"
 * (Notifications → Strategies → CRT).
 *
 * Usage (main.ts, after mountCrt): mountCrtScan({ app });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { PriceGrid } from '../core/types';
import { createFeed } from '../feeds/registry';
import type { SymbolInfo } from '../feeds/symbols';
import { crtPlan, crtScanAlert } from '../indicators/scanAlertsA';
import { alertItemOf, createScanRuntime, planRR, type ScanAlertItem } from './scanRuntime';
import { fetchBarsT, marketKey, selectChartFeed } from './scanFeeds';
import { CrtBar, CrtEntry, CrtSetup, crtState, CrtState, crtTpRates, resampleCrt, runCrtTf } from '../indicators/crt';
import { CRT_UI_DEFAULTS, crtParamsOf, CrtSettings } from './crtMount';
import { TIMEFRAMES } from '../core/timeframes';
import { CRT_SCAN_SHOW, CrtScanShow, crtScanShowOf, crtScanShows } from '../indicators/crtScanShow';

const KEY = 'trademax.crtScan.v1';
const M = 60_000;
const H = 3_600_000;
const CRT_TFS = TIMEFRAMES; // every timeframe, 1s … 1M (core/timeframes)
/** Entries run on a lower timeframe than the CRT candle (1m is the lowest: a 1m CRT candle has none below it). */
const ENTRY_TFS = TIMEFRAMES; // every timeframe, 1s … 1M (core/timeframes)
const MODEL_TXT: Record<CrtEntry['model'], string> = { fibo: 'CRT Fibo', ifvg: 'iFVG', demand: 'Demand / Supply', golden: 'Golden Zone' };
/** Lower = more actionable. */
const RANK: Record<CrtState, number> = { Unconfirmed: 0, Confirmed: 1, 'Entry hit': 2, TP1: 3, TP2: 4, TP3: 6, SL: 7, Waiting: 9 };

/** The "Signal" display filter (pure, in ../indicators/crtScanShow.ts): CRT rules passed so far, entry model of a waiting zone, side. */
type Filter = CrtScanShow;
const FILTERS = CRT_SCAN_SHOW;

interface ScanSettings {
  tf: number;
  entryTf: number;
  max: number;
  showAll: boolean;
  filter: Filter;
}
const DEFAULTS: ScanSettings = { tf: H, entryTf: 15 * M, max: 80, showAll: false, filter: 'live' };

interface Row {
  kind: string;
  info: SymbolInfo;
  fp?: readonly FootprintBar[];
  price?: number;
  state?: CrtState;
  setup?: CrtSetup;
  /** Entry zones still waiting for their fill, nearest first, with the distance from price in ATR. */
  zones?: Array<{ e: CrtEntry; distAtr: number }>;
  rates?: { n: number; tp1: number; tp2: number; tp3: number };
  barsAgo?: number;
  /** CRT candles since the confirmation close (0 = confirmed on the last closed candle). */
  confAgo?: number;
  err?: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Number(v.toPrecision(6)).toString());
const tfLabel = (ms: number) => [...CRT_TFS, ...ENTRY_TFS].find(([v]) => v === ms)?.[1] ?? `${ms / M}m`;

function crtSettings(): CrtSettings {
  try {
    return { ...CRT_UI_DEFAULTS, ...(JSON.parse(localStorage.getItem('trademax.crt.v1') ?? '{}') as Partial<CrtSettings>) };
  } catch {
    return { ...CRT_UI_DEFAULTS };
  }
}

/** ATR 14 of the last bar (Wilder). */
function lastAtr(b: readonly CrtBar[]): number {
  let a = NaN;
  for (let i = 1; i < b.length; i++) {
    const tr = Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c));
    a = Number.isNaN(a) ? tr : (a * 13 + tr) / 14;
  }
  return a;
}

export function mountCrtScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  const S: ScanSettings = (() => {
    try {
      return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<ScanSettings>) };
    } catch {
      return { ...DEFAULTS };
    }
  })();
  S.filter = crtScanShowOf(S.filter); // a stored choice this version does not know → Every asset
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
    key: 'crt-scan',
    title: '🔎 CRT scan',
    storeKey: 'trademax.crtScan.run.v1',
    alertName: 'CRT scan',
    indicator: { btnId: 'crtChartBtn', onClass: 'crt-on' },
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
  const toBars = (bs: readonly FootprintBar[]): CrtBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
  const live = (r: Row) => r.state !== undefined && RANK[r.state] <= RANK.TP2;

  const crtCell = (r: Row): string => {
    if (r.err) return `<span class="crs-muted">${esc(r.err)}</span>`;
    if (!r.state) return '<span class="crs-muted">…</span>';
    const s = r.setup;
    if (!s) return `<span class="crs-muted">${esc(r.state)}</span>`;
    const side = s.dir === 1 ? '<b class="crs-buy">BULL</b>' : '<b class="crs-sell">BEAR</b>';
    const age =
      r.confAgo !== undefined
        ? ` · confirmed ${r.confAgo === 0 ? `on the last ${tfLabel(S.tf)} close` : `${r.confAgo} ${tfLabel(S.tf)} candle${r.confAgo === 1 ? '' : 's'} ago`}`
        : r.barsAgo === 0
          ? ' · this candle'
          : '';
    const st = r.state === 'SL' ? `<b class="crs-sell">SL ✖</b>` : r.state === 'TP3' ? `<b class="crs-buy">TP3 ✔</b>` : `<b>${esc(r.state)}</b>`;
    return `${side} ${st}${age}<div class="crs-muted">CRL ${fmtP(s.crl)} · CRH ${fmtP(s.crh)} · sweep ${fmtP(s.sweep)}</div>`;
  };
  const levelsCell = (r: Row): string => {
    const s = r.setup;
    if (!s) return '<span class="crs-muted">—</span>';
    const tick = (k: 'tp1' | 'tp2' | 'tp3') => (s.hit[k] !== undefined ? ' ✔' : '');
    const p = crtPlan(s);
    const rr = planRR(s.dir, p.entry, p.stop, p.target);
    return `TP1 ${fmtP(s.tp1)}${tick('tp1')} · TP2 ${fmtP(s.tp2)}${tick('tp2')} · TP3 ${fmtP(s.tp3)}${tick('tp3')}<div class="crs-muted">entry ${fmtP(p.entry)} · SL ${fmtP(s.sl)}${rr !== undefined ? ` · R:R ${rr.toFixed(1)} (TP2)` : ''}</div>`;
  };
  const zonesCell = (r: Row): string => {
    if (!r.zones?.length) return '<span class="crs-muted">—</span>';
    return r.zones
      .slice(0, 2)
      .map((z) => {
        const lim = `${z.e.dir === 1 ? 'BUY' : 'SELL'} LIMIT ${fmtP(z.e.limit)}`;
        const zone = z.e.top !== z.e.bot ? ` (zone ${fmtP(z.e.bot)} – ${fmtP(z.e.top)})` : '';
        const dist = Number.isFinite(z.distAtr) ? ` · <span class="${z.distAtr <= 1 ? 'crs-near' : ''}">${z.distAtr.toFixed(1)} ATR away</span>` : '';
        return `${esc(MODEL_TXT[z.e.model])}: ${lim}${zone}${dist}`;
      })
      .join('<br>');
  };
  const ratesCell = (r: Row): string => {
    const q = r.rates;
    if (!q || !q.n) return '<span class="crs-muted">—</span>';
    return `${q.tp1.toFixed(0)} / ${q.tp2.toFixed(0)} / ${q.tp3.toFixed(0)}%<div class="crs-muted">${q.n} setups</div>`;
  };

  const render = () => {
    const done = rows.filter((r) => r.state);
    const sorted = [...done].sort((a, b) => RANK[a.state!] - RANK[b.state!] || (a.zones?.[0]?.distAtr ?? 99) - (b.zones?.[0]?.distAtr ?? 99) || (a.barsAgo ?? 99) - (b.barsAgo ?? 99));
    const confirmed = (r: Row) => live(r) && r.state !== 'Unconfirmed';
    const pass = (r: Row): boolean => crtScanShows(r, S.filter);
    const shown = S.showAll ? [...sorted, ...rows.filter((r) => r.err)] : sorted.filter(pass);
    const n: Partial<Record<CrtState, number>> = {};
    for (const r of done) n[r.state!] = (n[r.state!] ?? 0) + 1;
    const multi = new Set(rows.map((r) => r.kind)).size > 1;
    const html = `<div class="crs-win">
      <div class="crs-bar">
        ${rt.barHtml()}
        <label>CRT <select data-crs="tf">${CRT_TFS.map(([v, l]) => `<option value="${v}"${v === S.tf ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        <label>entries on <select data-crs="entryTf">${ENTRY_TFS.map(([v, l]) => `<option value="${v}"${v === S.entryTf ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        <label>Signal <select data-crs="filter" title="Which setups to list (All overrides it)">${FILTERS.map(([v, l]) => `<option value="${v}"${v === S.filter ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        ${running ? '<button data-crs="stop">■ Stop</button>' : '<button data-crs="scan" class="crs-go">Scan</button>'}
        <label class="crs-chk"><input type="checkbox" data-crs="all"${S.showAll ? ' checked' : ''}> All</label>
      </div>
      <div class="crs-sum">${esc(progress)}${done.length && !running ? ` · ${n.Unconfirmed ?? 0} unconfirmed · ${done.filter(confirmed).length} confirmed (${done.filter((r) => confirmed(r) && r.confAgo === 0).length} new: ${n.Confirmed ?? 0} waiting for an entry, ${n['Entry hit'] ?? 0} entry hit, ${(n.TP1 ?? 0) + (n.TP2 ?? 0)} at TP1 / TP2) · ${shown.length} shown${rt.autoNote()}` : ''}</div>
      ${S.entryTf >= S.tf ? '<div class="crs-warn">Entries must be on a lower timeframe than the CRT: pick a smaller "entries on".</div>' : ''}
      <div class="crs-note">Your CRT settings (quality filter ${crtSettings().quality ? 'on' : 'off'}, TP2 at ${(crtSettings().tp2Lvl * 100).toFixed(0)} %). Unconfirmed = the forming ${esc(tfLabel(S.tf))} candle swept the last one and is back inside (not confirmed until it closes). Entry zones = limit orders still waiting, nearest first; TP rates = this asset's own confirmed CRTs that reached TP1 / TP2 / TP3 before the SL. Tested after costs, every CRT entry model lost on 84 markets — paper trade it. Closed candles only; nothing is traded.</div>
      <table class="crs-table"><thead><tr><th>Asset</th><th>Price</th><th>CRT ${esc(tfLabel(S.tf))}</th><th>Levels</th><th>Entry zones (${esc(tfLabel(S.entryTf))})</th><th>TP1 / TP2 / TP3</th><th></th></tr></thead><tbody>
      ${
        shown.length
          ? shown
              .map((r) => `<tr><td><b>${esc(r.info.symbol)}</b>${r.info.name ? `<div class="crs-muted">${esc(r.info.name)}</div>` : ''}${multi ? `<div class="crs-muted">${esc(rt.feedName(r.kind))}</div>` : ''}</td><td>${fmtP(r.price)}</td><td>${crtCell(r)}</td><td>${levelsCell(r)}</td><td>${zonesCell(r)}</td><td>${ratesCell(r)}</td><td><button data-crs="view" data-kind="${esc(r.kind)}" data-sym="${esc(r.info.symbol)}" title="Open the chart with CRT on">📈</button></td></tr>`)
              .join('')
          : `<tr><td colspan="7" class="crs-muted">${rows.length ? (running ? 'Scanning…' : S.filter === 'live' ? 'No live CRT — tick All to see every asset.' : `Nothing matches "${esc(FILTERS.find(([v]) => v === S.filter)?.[1] ?? '')}" — pick another signal filter or tick All.`) : 'Press Scan.'}</td></tr>`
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
      const cs = crtSettings();
      const p = crtParamsOf(cs);
      const { tf } = S;
      // Entries must run below the CRT candle: a picked entry timeframe at or above it falls back to the highest one below.
      const entryTf = S.entryTf < tf ? S.entryTf : ([...ENTRY_TFS].reverse().find(([v]) => v < tf)?.[0] ?? M);
      const worker = async () => {
        while (!ac.signal.aborted && next < rows.length) {
          const idx = next++;
          const r: Row = { kind: rows[idx].kind, info: rows[idx].info };
          try {
            if (entryTf >= tf) throw new Error('entry timeframe must be below the CRT timeframe');
            const feed = createFeed(r.kind, r.info.symbol);
            if (!feed) throw new Error('not available');
            const fp = await fetchBarsT(feed, entryTf, grid, 700, ac.signal);
            r.fp = fp;
            const bars = toBars(fp.slice(0, -1));
            if (bars.length < 60) throw new Error('not enough history');
            // CRT candles: the venue's own (closed), else resampled from the entry candles.
            let tfBars: CrtBar[] = [];
            try {
              tfBars = toBars(await fetchBarsT(feed, tf, grid, 300, ac.signal));
            } catch {
              tfBars = [];
            }
            if (!tfBars.length && tf % entryTf === 0) tfBars = resampleCrt(bars, tf);
            if (tfBars.length < 3) throw new Error('no CRT candles');
            const now = bars[bars.length - 1].t + entryTf;
            const formingT = Math.floor((now - 1) / tf) * tf;
            const closed = tfBars.filter((b) => b.t + tf <= formingT + 0 && b.t < formingT);
            const own = bars.filter((b) => b.t >= formingT);
            const forming = own.length ? { t: formingT, o: own[0].o, h: Math.max(...own.map((b) => b.h)), l: Math.min(...own.map((b) => b.l)), c: own[own.length - 1].c } : undefined;
            const res = runCrtTf(tf, closed, bars, p, forming);
            const st = crtState(res, now);
            r.state = st.state;
            r.setup = st.setup;
            r.barsAgo = st.setup ? Math.max(0, Math.floor((formingT - st.setup.t2) / tf)) : undefined;
            r.confAgo = st.setup?.confirmed ? Math.max(0, Math.floor((formingT - st.setup.tConf) / tf)) : undefined;
            r.price = fp[fp.length - 1]?.close;
            r.rates = crtTpRates(res, cs.lookback);
            const atr = lastAtr(bars);
            r.zones = (st.setup?.entries ?? [])
              .filter((e) => e.tFill === undefined && !e.dropped)
              .map((e) => ({ e, distAtr: atr > 0 && r.price !== undefined ? Math.abs(r.price - e.limit) / atr : NaN }))
              .sort((a, b) => (a.distAtr || 99) - (b.distAtr || 99));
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
        // Alerts name the CRT candle's timeframe; the picture shows the entry-timeframe candles.
        const items: ScanAlertItem[] = rows
          .filter((r) => r.state)
          .map((r) => alertItemOf('CRT scan', marketKey(r.kind, r.info.symbol), r.info.symbol, entryTf, `${tfLabel(tf)} CRT`, crtScanAlert(r.state, r.setup), r.fp));
        rt.finished(items);
      }
      // Stopped by a newer pass or a settings change: the text and the rows are theirs now.
      if (ac.signal.aborted && running !== ac && (running || !rows.length)) return;
      const failed = rows.filter((r) => r.err).length;
      const nf = rt.kinds().length;
      const bad = uni.failed.length ? ` · no symbol list: ${uni.failed.map((f) => rt.feedName(f.kind)).join(', ')}` : '';
      progress = ac.signal.aborted ? `Stopped ${done}/${rows.length}` : `${rows.length} assets${nf > 1 ? ` on ${nf} feeds` : ''} · CRT ${tfLabel(tf)} · entries ${tfLabel(entryTf)}${failed ? ` · ${failed} without data` : ''}${bad}`;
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
      if (!Array.from(tfSel.options).some((o) => Number(o.value) === S.entryTf)) {
        const o = document.createElement('option');
        o.value = String(S.entryTf);
        o.textContent = tfLabel(S.entryTf);
        tfSel.appendChild(o);
      }
      tfSel.value = String(S.entryTf);
    }
    const btn = document.getElementById('crtChartBtn');
    if (btn && !btn.classList.contains('crt-on')) btn.click();
    const s = document.getElementById('symbol') as HTMLInputElement | null;
    if (!s) return;
    s.value = symbol;
    s.dispatchEvent(new Event('change', { bubbles: true }));
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };

  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-crs]')?.dataset.crs;
    if (rt.handle(e)) {
      S.max = rt.S.max;
      save();
      render();
      return;
    }
    if (e.type === 'change') {
      const v = Number((t as HTMLSelectElement).value);
      if (act === 'tf') S.tf = v;
      else if (act === 'entryTf') S.entryTf = v;
      else if (act === 'filter') S.filter = crtScanShowOf((t as HTMLSelectElement).value);
      else if (act === 'all') S.showAll = (t as HTMLInputElement).checked;
      else return;
      if (act === 'tf' || act === 'entryTf') {
        running?.abort();
        running = undefined;
        rows = [];
        progress = 'Timeframes changed — press Scan.';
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

  if (!document.getElementById('crs-style')) {
    const st = document.createElement('style');
    st.id = 'crs-style';
    st.textContent = `.crs-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.crs-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.crs-bar label{display:flex;gap:4px;align-items:center}
.crs-go{background:#2ea8ff;color:#fff;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.crs-sum,.crs-note{color:var(--muted,#a8957d)}.crs-note{font-size:11px;line-height:1.35}.crs-warn{color:#f2b705;font-size:11px}
.crs-table{width:100%;border-collapse:collapse}.crs-table th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.crs-table td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}.crs-table td:last-child{width:1%}.crs-table button{cursor:pointer;padding:2px 6px}
.crs-buy{color:#139a7a}.crs-sell{color:#f2364a}.crs-near{color:#f2b705;font-weight:600}.crs-muted{color:var(--muted,#a8957d);font-size:11px}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'crt-scan',
        title: '🔎 CRT scan',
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

  // ── Ribbon: a "CRT scan" button in the CRT group (mountCrt made it; it becomes the CRT ▾ dropdown) ──
  const settingsBtn = document.getElementById('crtSettingsBtn');
  const btn = document.createElement('button');
  btn.className = 'rbig';
  btn.id = 'crtScanBtn';
  btn.title = 'CRT on every asset of the market: unconfirmed and confirmed CRTs, entry zones near price, TP1 / TP2 in progress';
  btn.innerHTML = '<span>🔎</span>CRT scan';
  btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'crt-scan' } })));
  if (settingsBtn?.parentElement) settingsBtn.parentElement.insertBefore(btn, settingsBtn);
}
