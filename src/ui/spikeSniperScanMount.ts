/**
 * Spike Sniper scan — Indicators & Strategies → ⚡ Spike Sniper → 🔎 Spike scan: the Spike Sniper engine
 * (src/indicators/spikeSniper.ts) on every Deriv synthetic and Weltrade SyntX market at once, with the saved Spike
 * Sniper settings (tuned per family when "Tuned settings" is on). Per market: a signal on the newest closed bar, the
 * next spike zone (side, price, distance in bar ranges, expected spike size, spike-bar volume), the record on the
 * loaded history and the family's out-of-sample verdict. Auto refresh + alerts on new signals. 📈 opens the market on
 * the chart with Spike Sniper on. Signals only; nothing is traded.
 *
 * Usage (main.ts, after mountSpikeSniper): mountSpikeSniperScan({ app });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { PriceGrid } from '../core/types';
import { ensureWeltradeSpecs } from '../feeds/weltrade';
import { createFeed } from '../feeds/registry';
import { autoScanDue, autoSelectHtml, fetchBarsT, STALL_MS, watchStoredSettings } from './scanFeeds';
import { registerScanner, scannerChanged } from '../notify/scanners';
import { marketImage } from '../notify/scanChart';
import { runSpikeSniper, SPIKE_STUDY, spikeForecast, SpikeForecast, spikeGroup, spikeParamsFor, SpikeStats, SpikeTrade, SpikeUiSaved } from '../indicators/spikeSniper';
import { showKey, SPIKE_SCAN_SHOW, spikeScanShows, SpikeScanShow } from '../indicators/scanShowFilters';

const KEY = 'trademax.spikeScan.v1';
const M = 60_000;
/** The scanned markets (venue kind, symbol). */
export const SPIKE_SCAN_MARKETS: Array<[string, string]> = [
  ...['BOOM1000', 'BOOM900', 'BOOM600', 'BOOM500', 'BOOM300N', 'CRASH1000', 'CRASH900', 'CRASH600', 'CRASH500', 'CRASH300N', 'JD10', 'JD25', 'JD50', 'JD75', 'JD100', 'stpRNG', 'R_10', 'R_25', 'R_50', 'R_75', 'R_100', '1HZ10V', '1HZ25V', '1HZ50V', '1HZ75V', '1HZ100V'].map((s): [string, string] => ['deriv', s]),
  ...['GainX-400', 'GainX-600', 'GainX-800', 'GainX-999', 'GainX-1200', 'PainX-400', 'PainX-600', 'PainX-800', 'PainX-999', 'PainX-1200', 'SFX-Vol-20', 'SFX-Vol-60', 'SFX-Vol-99', 'BreakX-600', 'SwitchX-600', 'TrendX-600', 'FX-Vol-20', 'FX-Vol-60', 'FX-Vol-99', 'FlipX-1'].map((s): [string, string] => ['weltrade', s]),
];
const TFS: Array<[number, string]> = [
  [M, '1m'],
  [2 * M, '2m'],
  [5 * M, '5m'],
  [15 * M, '15m'],
];
/** The "Show" field (display only): src/indicators/scanShowFilters.ts SPIKE_SCAN_SHOW ('all' = every market). */
type Filter = SpikeScanShow;
interface ScanSettings {
  tf: number;
  deriv: boolean;
  weltrade: boolean;
  /** 'action' = a signal now, or within `near` bar ranges of a next-spike zone. */
  filter: Filter;
  near: number;
  auto: number;
  alerts: boolean;
}
const DEFAULTS: ScanSettings = { tf: M, deriv: true, weltrade: true, filter: 'all', near: 3, auto: 0, alerts: true };
interface Hit {
  signal?: SpikeTrade;
  fc: SpikeForecast[];
  stats: SpikeStats;
  last: number;
  at: number;
}
interface Row {
  kind: string;
  symbol: string;
  hit?: Hit;
  err?: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const decOf = (p: number) => (Math.abs(p) >= 1000 ? 2 : Math.abs(p) >= 10 ? 3 : 5);
const f1 = (v: number | undefined, d = 1) => (v !== undefined && Number.isFinite(v) ? v.toFixed(d) : '–');
const savedUi = (): SpikeUiSaved => {
  try {
    return JSON.parse(localStorage.getItem('trademax.spikeSniper.v1') ?? '{}') as SpikeUiSaved;
  } catch {
    return {};
  }
};

export function mountSpikeSniperScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  const S: ScanSettings = (() => {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<ScanSettings>;
      return { ...DEFAULTS, ...v, filter: showKey(SPIKE_SCAN_SHOW, v.filter, 'all') };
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
  let running: AbortController | undefined;
  let progress = 'Press Scan.';
  let lastScan = 0;
  const alerted = new Set<string>();
  const bodies = new Set<HTMLElement>();

  const verdictOf = (symbol: string) => {
    const g = spikeGroup(symbol);
    return g ? SPIKE_STUDY.groups?.[g.key]?.verdict : undefined;
  };
  /** The Show field: display only (rows are hidden, never rescanned). */
  const pass = (r: Row) => spikeScanShows(r.hit, S.filter, { near: S.near, verdict: verdictOf(r.symbol) });

  /** Last time the running pass finished a market (stall watchdog). */
  let progressAt = 0;
  const scan = async (auto = false) => {
    if (running) return;
    const ac = new AbortController();
    running = ac;
    progressAt = Date.now();
    const markets = SPIKE_SCAN_MARKETS.filter(([k]) => (k === 'deriv' ? S.deriv : S.weltrade));
    const prev = new Map(rows.map((r) => [`${r.kind}|${r.symbol}`, r]));
    rows = markets.map(([kind, symbol]) => (auto ? (prev.get(`${kind}|${symbol}`) ?? { kind, symbol }) : { kind, symbol }));
    const saved = savedUi();
    const grid = new PriceGrid(1);
    let done = 0;
    if (S.weltrade) await ensureWeltradeSpecs().catch(() => false);
    const queue = rows.map((_, i) => i);
    const worker = async () => {
      while (!ac.signal.aborted && queue.length) {
        const idx = queue.shift()!;
        const { kind, symbol } = rows[idx];
        const r: Row = { kind, symbol };
        try {
          const g = spikeGroup(symbol);
          if (!g) throw new Error('not a synthetic');
          const feed = createFeed(kind, symbol);
          if (!feed) throw new Error('feed not available');
          const fp = (await fetchBarsT(feed, S.tf, grid, kind === 'deriv' ? 3000 : 2000, ac.signal)) as FootprintBar[];
          const closed = fp.slice(0, -1);
          if (closed.length < 300) throw new Error(`only ${closed.length} bars`);
          const bars = closed.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
          const p = spikeParamsFor(g.key, saved);
          const res = runSpikeSniper(bars, p, g.family);
          const signal = res.trades.find((t) => t.status === 'pending');
          r.hit = {
            signal,
            fc: spikeForecast(
              bars,
              res,
              p,
              closed.map((b) => b.volume),
              2,
            ),
            stats: res.stats,
            last: bars[bars.length - 1].c,
            at: bars[bars.length - 1].t,
          };
          if (signal && S.alerts && auto) {
            const id = `${symbol}|${r.hit.at}|${signal.dir}`;
            if (!alerted.has(id)) {
              alerted.add(id);
              const d = decOf(signal.entry);
              app.pushEvent({ ts: Date.now(), level: 'signal', text: `Spike scan · ${symbol} · ${signal.dir === 1 ? 'BUY' : 'SELL'} next open ≈${signal.entry.toFixed(d)} · level ${signal.level.toFixed(d)} ×${signal.touches} spikes · SL ${signal.stop.toFixed(d)} · TP ${signal.target.toFixed(d)} · signal only`, market: { symbol, feed: kind, tfMs: S.tf, key: `Spike scan|${kind}|${id}|${S.tf}`, indicator: { btnId: 'spikeSniperBtn', onClass: 'spk-on' }, image: marketImage({ kind, symbol, feedLabel: kind === 'deriv' ? 'Deriv' : 'Weltrade', tfMs: S.tf, bars: fp, hit: { dir: signal.dir === 1 ? 1 : -1 } }) } });
            }
          }
        } catch (e) {
          if ((e as Error)?.name === 'AbortError' || ac.signal.aborted) break;
          r.err = String((e as Error)?.message ?? e).slice(0, 60);
        }
        if (ac.signal.aborted) return;
        rows[idx] = r;
        done++;
        progressAt = Date.now();
        progress = `Scanning ${done} / ${rows.length}…`;
        render();
      }
    };
    progress = `Scanning 0 / ${rows.length}…`;
    render();
    await Promise.all([worker(), worker(), worker()]);
    // Stopped by a newer pass or a settings change: the text and the rows are theirs now.
    if (ac.signal.aborted && running !== ac && (running || !rows.length)) return;
    if (running === ac) running = undefined;
    lastScan = Date.now();
    progress = ac.signal.aborted ? 'Stopped.' : `Scanned ${rows.length} markets at ${new Date(lastScan).toLocaleTimeString()}.`;
    render();
    scannerChanged();
  };

  const zoneCell = (r: Row) => {
    const f = r.hit?.fc[0];
    if (!f) return '<span class="sps-m">no valid level near</span>';
    const d = decOf(f.p);
    return `<b class="${f.dir === 1 ? 'sps-up' : 'sps-dn'}">${f.dir === 1 ? 'SPIKE ▲' : 'CRASH ▼'}</b> ${f.p.toFixed(d)}<div class="sps-m">${f1(Math.abs(f.away))}× range away · ×${f.touches} spikes${f.hitRate !== undefined ? ` · came ${f1(f.hitRate, 0)}% of ${f.signals}` : ''}</div>`;
  };
  const render = () => {
    if (!bodies.size) return;
    // Markets still loading / without data stay listed, except under the family filter (known before the scan).
    const shown = rows.filter((r) => (S.filter === 'edge' ? pass(r) : !r.hit || pass(r) || r.err));
    const html = `<div class="sps-win">
<div class="sps-row">
<label>Timeframe <select data-sps="tf">${TFS.map(([v, l]) => `<option value="${v}" ${v === S.tf ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
<label><input type="checkbox" data-sps="deriv" ${S.deriv ? 'checked' : ''}> Deriv synthetics</label>
<label><input type="checkbox" data-sps="weltrade" ${S.weltrade ? 'checked' : ''}> Weltrade SyntX</label>
<label>Show <select data-sps="filter">${SPIKE_SCAN_SHOW.map(([v, l]) => `<option value="${v}" ${S.filter === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
<label>Near ≤ <input type="number" step="0.5" min="0" data-sps="near" value="${S.near}" style="width:56px"> ranges</label>
<label>Auto ${autoSelectHtml('sps', S.auto)}</label>
<label><input type="checkbox" data-sps="alerts" ${S.alerts ? 'checked' : ''}> Alerts</label>
<button data-sps="scan">${running ? 'Stop' : 'Scan'}</button></div>
<div class="sps-m">${esc(progress)} Settings: the Spike Sniper window (${savedUi().tested === false ? 'your settings' : 'tuned per family'}). Weltrade history is rate-limited: a full scan can pause a few minutes.</div>
<table class="sps-t"><tr><th>Market</th><th>Last</th><th>Signal now</th><th>Next spike zone</th><th>Size · vol</th><th>Record here</th><th>Family OOS</th><th></th></tr>${shown
      .map((r) => {
        const g = spikeGroup(r.symbol);
        const row = g ? SPIKE_STUDY.groups?.[g.key] : undefined;
        const h = r.hit;
        const s = h?.signal;
        const d = h ? decOf(h.last) : 2;
        const f = h?.fc[0];
        return `<tr><td><b>${esc(r.symbol)}</b><div class="sps-m">${esc(r.kind === 'deriv' ? 'Deriv' : 'Weltrade')}</div></td><td>${h ? h.last.toFixed(d) : r.err ? '' : '…'}</td><td>${r.err ? `<span class="sps-m">${esc(r.err)}</span>` : s ? `<b class="${s.dir === 1 ? 'sps-up' : 'sps-dn'}">${s.dir === 1 ? 'BUY' : 'SELL'}</b> next open<div class="sps-m">SL ${s.stop.toFixed(d)} · TP ${s.target.toFixed(d)}</div>` : h ? '<span class="sps-m">—</span>' : ''}</td><td>${h ? zoneCell(r) : ''}</td><td>${f ? `${f.size.toFixed(2)} pts<div class="sps-m">vol ${f.volume !== undefined ? f.volume.toFixed(0) : 'n/a'}</div>` : ''}</td><td>${h ? `${h.stats.trades} tr · ${f1(h.stats.winRate, 0)}%<div class="sps-m">${h.stats.avgR >= 0 ? '+' : ''}${f1(h.stats.avgR, 2)}R · spike came ${f1(h.stats.predHit, 0)}% vs ${f1(h.stats.baseHit, 0)}%</div>` : ''}</td><td>${row ? `<span class="${row.verdict === 'edge' ? 'sps-up' : row.verdict === 'weak' ? '' : 'sps-m'}">${esc(row.verdict)}</span><div class="sps-m">${f1(row.test.winRate, 0)}% · ${row.test.avgR >= 0 ? '+' : ''}${f1(row.test.avgR, 2)}R</div>` : '<span class="sps-m">not tuned</span>'}</td><td><button data-sps="view" data-kind="${esc(r.kind)}" data-sym="${esc(r.symbol)}" title="Open on the chart with Spike Sniper on">📈</button></td></tr>`;
      })
      .join('')}</table>
<div class="sps-m">"Record here" is in-sample on the loaded bars; "Family OOS" is the walk-forward test (unseen data, net of costs). Synthetic spikes come from a random number generator; treat a zone as where a spike is more likely only if the family's OOS verdict says so. Signals only; nothing is traded.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };

  const openOnChart = (kind: string, symbol: string) => {
    const set = (id: string, v: string) => {
      const e = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
      if (!e) return;
      if (e instanceof HTMLSelectElement && !Array.from(e.options).some((o) => o.value === v)) {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = v;
        e.appendChild(o);
      }
      e.value = v;
      e.dispatchEvent(new Event('change', { bubbles: true }));
    };
    set('feed', kind);
    set('tf', String(S.tf));
    set('symbol', symbol);
    const b = document.getElementById('spikeSniperBtn');
    if (b && !b.classList.contains('spk-on')) b.click();
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };

  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const el = t.closest<HTMLElement>('[data-sps]');
    const act = el?.dataset.sps;
    if (!act) return;
    if (e.type === 'click') {
      if (act === 'scan') {
        if (running) running.abort();
        else void scan(false);
      } else if (act === 'view' && el.dataset.sym && el.dataset.kind) openOnChart(el.dataset.kind, el.dataset.sym);
      return;
    }
    const inp = t as HTMLInputElement;
    if (act === 'deriv' || act === 'weltrade' || act === 'alerts') S[act] = inp.checked;
    else if (act === 'tf' || act === 'auto' || act === 'near') {
      const v = Number(inp.value);
      if (!(Number.isFinite(v) && v >= 0)) return;
      S[act] = v;
      if (act === 'tf') {
        running?.abort();
        running = undefined;
        rows = [];
        progress = 'Timeframe changed — press Scan.';
      }
    } else if (act === 'filter') S.filter = showKey(SPIKE_SCAN_SHOW, inp.value, 'all');
    save();
    render();
  };
  if (!document.getElementById('sps-style')) {
    const stl = document.createElement('style');
    stl.id = 'sps-style';
    stl.textContent = `.sps-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:560px;max-width:980px}
.sps-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.sps-m{color:var(--muted,#8a93a6);font-size:11px}
.sps-up{color:#2ea8ff}.sps-dn{color:#ff7043}
.sps-t{border-collapse:collapse;width:100%;font-size:11px}
.sps-t th,.sps-t td{padding:3px 6px;text-align:left;border-bottom:1px solid rgba(255,255,255,.06);vertical-align:top}`;
    document.head.append(stl);
  }
  // Tools → Notifications → Monitor → Strategy scanners: its two market families stand in for "feeds".
  // Settings changed in another tab / device / the alert engine's copy: follow them live.
  watchStoredSettings([KEY], () => {
    const before = `${S.deriv}|${S.weltrade}`;
    let saved: Partial<ScanSettings> = {};
    try {
      saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<ScanSettings>;
    } catch {
      /* keep the defaults */
    }
    Object.assign(S, DEFAULTS, saved);
    if (`${S.deriv}|${S.weltrade}` !== before) {
      running?.abort();
      running = undefined;
      rows = [];
      lastScan = 0;
    }
    render();
    scannerChanged();
  });
  registerScanner({
    key: 'spike-scan',
    title: 'Spike Sniper scan',
    strategy: 'Spike Sniper',
    settings: () => ({ alerts: S.alerts, feeds: [...(S.deriv ? ['deriv'] : []), ...(S.weltrade ? ['weltrade'] : [])], auto: S.auto }),
    update: (p) => {
      if (p.feeds) {
        S.deriv = p.feeds.includes('deriv');
        S.weltrade = p.feeds.includes('weltrade');
      }
      if (p.auto !== undefined) S.auto = p.auto;
      if (p.alerts !== undefined) S.alerts = p.alerts;
      save();
      render();
      scannerChanged();
    },
    status: () => ({ progress, lastScan, running: !!running }),
    feedChoices: () => [
      ['deriv', 'Deriv synthetics'],
      ['weltrade', 'Weltrade SyntX'],
    ],
    scanNow: () => void scan(),
  });
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'spike-scan',
        title: 'Spike scan — next spike zones on every synthetic',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('change', onWin);
          body.addEventListener('click', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onWin);
            body.removeEventListener('click', onWin);
          };
        },
      },
    }),
  );
  // Auto refresh starts on its own and runs with the window closed too, so the alerts keep coming.
  const startedAt = Date.now();
  setInterval(() => {
    // A pass that stopped making progress (a feed that never answers) is stopped and started again.
    if (running && Date.now() - progressAt > STALL_MS) {
      running.abort();
      running = undefined;
      progress = 'Restarting: the last pass stopped making progress.';
      lastScan = 0;
    }
    if (running || app.replaying) return;
    if (autoScanDue(S.auto, lastScan, startedAt, Date.now())) void scan(true);
  }, 5_000);

  // ── Ribbon: "Spike scan" next to the Spike Sniper button (mountSpikeSniper made the group) ──
  const sb = document.getElementById('spikeSniperBtn');
  const btn = document.createElement('button');
  btn.className = 'rbig';
  btn.id = 'spikeScanBtn';
  btn.title = 'Spike Sniper on every Deriv synthetic and Weltrade SyntX market: signals now, the next spike zone with its expected size and volume, each family’s out-of-sample verdict; auto refresh and alerts';
  btn.innerHTML = '<span>🔎</span>Spike scan';
  btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'spike-scan' } })));
  if (sb) sb.after(btn);
}
