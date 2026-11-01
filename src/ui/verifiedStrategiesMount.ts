/**
 * Trade ribbon → "Verified strategies": the backtest study's 70 %+ win-rate strategies (≥ 30 trades) per market, and the
 * "Verified only" switch that limits Signals & trades (and LIVE AUTO) to them.
 *
 *  - Verified only (default on): the setup engine runs a strategy only on the venue + symbol + timeframe where it
 *    was verified AND profitable on average. Strategies elsewhere stay silent — no signals, no alerts, no paper or
 *    live orders. Turn it off to run any enabled strategy anywhere (study-free, as before).
 *  - Table (mini screen): Asset · TF · Strategy · Trades · Win rate · New-data win rate · Avg R, filter This chart /
 *    Profitable / All; per row "Chart" (switches the chart to that market + timeframe, enables the strategy and
 *    draws its setups) and "Auto" (also adds it as a LIVE AUTO source when LIVE AUTO is armed).
 *
 * Usage (main.ts, after mountStrategiesTools): mountVerifiedStrategies({ app, setups });
 */
import type { OrderflowApp } from '../app';
import type { SetupEngine } from '../setups/engine';
import { isVerified, tfToMs, VERIFIED, verifiedFor, VerifiedRow } from '../setups/verified';
import { PriceGrid } from '../core/types';
import { fetchHistoryBars } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import { fpToSBar } from '../setups/engine';
import { Opportunity, scanOpportunity } from '../setups/opportunity';
import { detectorById } from '../setups/registry';

interface SetupsHandle {
  engine: SetupEngine;
  refresh(): void;
  autoChart: { get(): boolean; set(on: boolean): void };
}

const K_ON = 'trademax.setups.verifiedOnly.v1';
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

const CSS = `
.vs-win{display:flex;flex-direction:column;height:100%;font-size:12px}
.vs-bar{display:flex;gap:8px;align-items:center;padding:8px;border-bottom:1px solid var(--border);flex-wrap:wrap}
.vs-bar .muted{font-size:11px}
.vs-scroll{overflow:auto;flex:1}
.vs-t{width:100%;border-collapse:collapse}
.vs-t th{position:sticky;top:0;background:#b71c1c;color:#fff;text-align:left;font-weight:600;padding:5px 6px;border-right:1px solid rgba(255,255,255,.25);white-space:nowrap;cursor:pointer}
.vs-t td{padding:4px 6px;border-bottom:1px solid var(--border);white-space:nowrap}
.vs-t tr.cur td{background:rgba(242,183,5,.08)}
.vs-t tr.loss td{opacity:.6}
.vs-t .good{color:#26a69a;font-weight:600}.vs-t .bad{color:#ef5350}
.vs-t button{font-size:11px;padding:1px 7px}
.vs-note{padding:6px 8px;color:var(--muted);font-size:11px;border-top:1px solid var(--border)}
#vsBtn .cnt{margin-left:3px;color:var(--accent);font-weight:700}
`;

export function mountVerifiedStrategies(ctx: { app: OrderflowApp; setups: SetupsHandle }): { destroy(): void } {
  const { app, setups } = ctx;
  const engine = setups.engine;
  const pane = document.querySelector<HTMLElement>('[data-rpane="tradeR"]');
  if (!pane || document.getElementById('vsGroup')) return { destroy() {} };
  if (!document.getElementById('vs-style')) {
    const st = document.createElement('style');
    st.id = 'vs-style';
    st.textContent = CSS;
    document.head.append(st);
  }
  let on = true;
  try {
    on = localStorage.getItem(K_ON) !== '0';
  } catch {
    /* default on */
  }
  // The gate: strategies fire only where verified (and profitable) while the switch is on.
  engine.detectorGate = (d, s) => !on || isVerified(d.id, s.venue, s.symbol, s.tfMs, true);

  const venue = () => (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? '';
  const here = () => (app.feed ? verifiedFor(venue(), app.feed.symbol, app.cfg.timeframeMs) : []);
  const setOn = (v: boolean) => {
    on = v;
    try {
      localStorage.setItem(K_ON, v ? '1' : '0');
    } catch {
      /* ignore */
    }
    setups.refresh();
    render();
  };

  // ── Ribbon group ──
  const group = document.createElement('div');
  group.className = 'rgroup';
  group.id = 'vsGroup';
  group.innerHTML =
    `<div class="rrow"><button class="rbig" id="vsBtn" title="Strategies with a 70 %+ win rate in the backtest study, per market"><span>🎯</span>Strategies ▾<b class="cnt"></b></button>` +
    `<label class="cx-check" title="Signals & trades (and LIVE AUTO) only from strategies verified 70 %+ and profitable on this market + timeframe"><input type="checkbox" id="vsOn"><span>Verified only<br>(70 %+)</span></label></div>` +
    `<div class="rcap">Verified strategies</div>`;
  const anchor = document.getElementById('trRoute');
  if (anchor) anchor.after(group);
  else pane.append(group);
  const onBox = group.querySelector<HTMLInputElement>('#vsOn')!;
  onBox.checked = on;
  onBox.addEventListener('change', () => setOn(onBox.checked));
  group.querySelector('#vsBtn')!.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'verified' } })));

  // ── Table (mini screen) ──
  let filter: 'chart' | 'all' | 'profit' = 'chart';
  let sortKey: keyof VerifiedRow = 'winRate';
  const bodies = new Set<HTMLElement>();
  const switchTo = (r: VerifiedRow) => {
    const feed = document.getElementById('feed') as HTMLSelectElement | null;
    const sym = document.getElementById('symbol') as HTMLInputElement | null;
    const tf = document.getElementById('tf') as HTMLSelectElement | null;
    if (!feed || !sym || !tf) return;
    if (app.feed) document.getElementById('stop')?.click();
    feed.value = r.venue;
    feed.dispatchEvent(new Event('change', { bubbles: true }));
    sym.value = r.symbol;
    sym.dispatchEvent(new Event('change', { bubbles: true }));
    const ms = r.tf === '5m' ? '300000' : r.tf === '1h' ? '3600000' : '';
    if (ms && Array.from(tf.options).some((o) => o.value === ms)) {
      tf.value = ms;
      tf.dispatchEvent(new Event('change', { bubbles: true }));
    }
    document.getElementById('start')?.click();
  };
  const enable = (r: VerifiedRow) => {
    engine.setEnabled(r.id, true, { confirmKiller: true });
    setups.autoChart.set(true);
    setups.refresh();
  };
  // ── Opportunity scan: each listed row's strategy on fresh candles of its market + timeframe ──
  const opp = new Map<number, Opportunity>();
  let scanning: AbortController | undefined;
  let scanMsg = '';
  const listed = () => {
    const cur = here();
    return filter === 'chart' ? cur : filter === 'profit' ? VERIFIED.rows.filter((r) => r.avgR > 0) : VERIFIED.rows;
  };
  /** Price step from the closes' decimals (rounding only). */
  const tickOf = (closes: number[]) => {
    let dec = 0;
    for (const c of closes.slice(-50)) {
      const s = String(c);
      const k = s.includes('.') ? s.split('.')[1].length : 0;
      if (k > dec) dec = k;
    }
    return 10 ** -Math.min(dec, 8);
  };
  const scan = async () => {
    scanning?.abort();
    const ac = new AbortController();
    scanning = ac;
    opp.clear();
    const rows = listed();
    const markets = new Map<string, VerifiedRow[]>();
    for (const r of rows) {
      const k = `${r.venue}|${r.symbol}|${r.tf}`;
      markets.set(k, [...(markets.get(k) ?? []), r]);
    }
    const list = [...markets.values()];
    let done = 0;
    let next = 0;
    scanMsg = `0/${list.length}`;
    render();
    const worker = async () => {
      while (!ac.signal.aborted && next < list.length) {
        const group = list[next++];
        const r0 = group[0];
        const tfMs = tfToMs(r0.tf);
        try {
          const feed = createFeed(r0.venue, r0.symbol);
          if (!feed) throw new Error('no feed');
          const fp = await fetchHistoryBars(feed, tfMs, new PriceGrid(1), 700, ac.signal);
          const closed = fp.slice(0, -1).map(fpToSBar); // the last candle is still forming
          const tick = tickOf(closed.map((b) => b.c));
          for (const r of group) {
            const d = detectorById(r.id);
            opp.set(VERIFIED.rows.indexOf(r), d ? scanOpportunity(d, closed, { symbol: r.symbol, venue: r.venue, tfMs, tick }) : { state: 'none', error: 'unknown strategy' });
          }
        } catch (e) {
          if (ac.signal.aborted) return;
          for (const r of group) opp.set(VERIFIED.rows.indexOf(r), { state: 'none', error: 'no data' });
        }
        done++;
        scanMsg = `${done}/${list.length}`;
        render();
        await new Promise((res) => setTimeout(res, 120));
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (scanning === ac) scanning = undefined;
    const n = [...opp.values()].filter((o) => o.state === 'triggered').length;
    const f = [...opp.values()].filter((o) => o.state === 'forming').length;
    scanMsg = ac.signal.aborted ? `Stopped ${done}/${list.length}` : `${n} signal${n === 1 ? '' : 's'} · ${f} forming`;
    render();
  };
  const fmtP = (v?: number) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(1) : Math.abs(v) >= 10 ? v.toFixed(2) : Number(v.toPrecision(6)).toString());
  const oppCell = (i: number) => {
    const o = opp.get(i);
    if (!o) return scanning ? '<span class="muted">…</span>' : '';
    if (o.error) return `<span class="muted">${esc(o.error)}</span>`;
    const side = o.dir === 'short' ? 'SELL' : 'BUY';
    const cls = o.dir === 'short' ? 'bad' : 'good';
    if (o.state === 'triggered') return `<b class="${cls}">${side}</b> E ${fmtP(o.entry)} · SL ${fmtP(o.stop)} · TP ${fmtP(o.target)}${o.barsAgo ? ` · ${o.barsAgo} bars ago` : ''}`;
    if (o.state === 'forming') return `<span style="color:#54aaee">${side} forming</span>`;
    return '<span class="muted">—</span>';
  };
  const OPP_RANK = { triggered: 0, forming: 1, none: 2 } as const;

  const renderBody = (body: HTMLElement) => {
    const cur = here();
    const isCur = (r: VerifiedRow) => cur.some((c) => c.id === r.id && c.symbol === r.symbol && c.tf === r.tf);
    let rows = listed();
    rows = [...rows].sort((a, b) => (typeof a[sortKey] === 'number' ? (b[sortKey] as number) - (a[sortKey] as number) : String(a[sortKey]).localeCompare(String(b[sortKey]))));
    // After a scan, rows with an opportunity come first.
    if (opp.size) {
      const rank = (r: VerifiedRow) => {
        const o = opp.get(VERIFIED.rows.indexOf(r));
        return o ? OPP_RANK[o.state] : 3;
      };
      rows.sort((a, b) => rank(a) - rank(b));
    }
    const autoArmed = app.live.mode === 'live-auto';
    const nProfit = VERIFIED.rows.filter((r) => r.avgR > 0).length;
    const cols: Array<[keyof VerifiedRow, string]> = [
      ['asset', 'Asset'],
      ['tf', 'TF'],
      ['name', 'Strategy'],
      ['trades', 'Trades'],
      ['winRate', 'Win rate'],
      ['newWinRate', 'New data'],
      ['avgR', 'Avg R'],
    ];
    body.innerHTML =
      `<div class="vs-win"><div class="vs-bar">` +
      `<select data-vs="filter"><option value="chart"${filter === 'chart' ? ' selected' : ''}>This chart (${cur.length})</option><option value="profit"${filter === 'profit' ? ' selected' : ''}>Profitable, all markets (${nProfit})</option><option value="all"${filter === 'all' ? ' selected' : ''}>All 70 %+ (${VERIFIED.rows.length})</option></select>` +
      `<label class="cx-check"><input type="checkbox" data-vs="on"${on ? ' checked' : ''}> Verified only — signals & trades only from these</label>` +
      (scanning ? '<button data-vs="stop">■ Stop</button>' : '<button data-vs="scan" class="vs-scan" title="Check every listed row for a trade opportunity now">🔎 Scan</button>') + (scanMsg ? ` <span class="muted">${esc(scanMsg)}</span> ` : ' ') + `<span class="muted">Study ${esc(VERIFIED.generated)} · ${VERIFIED.rule.minTrades}+ trades · ${pct(VERIFIED.rule.minWinRate)}+ win rate</span></div>` +
      `<div class="vs-scroll"><table class="vs-t"><thead><tr>${cols.map(([k, l]) => `<th data-sort="${k}">${l}${sortKey === k ? ' ▾' : ''}</th>`).join('')}<th>Now</th><th></th></tr></thead><tbody>${
        rows
          .map((r) => {
            const i = VERIFIED.rows.indexOf(r);
            const tip = `${r.venueLabel} · ${r.family} · PF ${r.pf} · max DD ${r.maxDD} R · new data ${r.newTrades} trades, avg ${r.newAvgR} R`;
            return (
              `<tr class="${isCur(r) ? 'cur' : ''} ${r.avgR > 0 ? '' : 'loss'}" title="${esc(tip)}"><td>${esc(r.asset)}</td><td>${esc(r.tf)}</td><td>${esc(r.name)}</td><td>${r.trades}</td>` +
              `<td class="good">${pct(r.winRate)}</td><td class="${r.newWinRate >= 0.7 ? 'good' : 'bad'}">${pct(r.newWinRate)} <span class="muted">(${r.newTrades})</span></td><td class="${r.avgR > 0 ? 'good' : 'bad'}">${r.avgR.toFixed(2)}</td><td>${oppCell(i)}</td>` +
              `<td><button data-vs="chart" data-i="${i}" title="Open this market + timeframe, enable the strategy, draw its setups">Chart</button> <button data-vs="auto" data-i="${i}" ${r.avgR > 0 ? '' : 'disabled title="Loses money on average — never auto-traded"'}>Auto</button></td></tr>`
            );
          })
          .join('') || `<tr><td colspan="9" class="muted">${filter === 'chart' ? 'No verified strategy for this market + timeframe. Pick “Profitable, all markets” and press Chart on a row.' : 'None.'}</td></tr>`
      }</tbody></table></div>` +
      `<div class="vs-note">${on ? '✔ Verified only is ON: strategies fire only on the market + timeframe where they are listed here (and profitable).' : '⚠ Verified only is OFF: every enabled strategy fires on every market.'} ${autoArmed ? 'LIVE AUTO is armed — “Auto” adds the strategy as a live source.' : '“Auto” adds the strategy as a LIVE AUTO source once LIVE AUTO is armed (Trade → ⚡ Go LIVE → LIVE AUTO).'} Past results don’t guarantee future results — demo first.</div></div>`;
  };
  const onBody = (e: Event) => {
    const t = e.target as HTMLElement;
    const sortTh = t.closest<HTMLElement>('[data-sort]');
    if (e.type === 'click' && sortTh) {
      sortKey = sortTh.dataset.sort as keyof VerifiedRow;
      return render();
    }
    const act = t.closest<HTMLElement>('[data-vs]')?.dataset.vs;
    if (e.type === 'change' && act === 'filter') {
      filter = (t as HTMLSelectElement).value as typeof filter;
      return render();
    }
    if (e.type === 'change' && act === 'on') return setOn((t as HTMLInputElement).checked);
    if (e.type === 'click' && act === 'scan') return void scan();
    if (e.type === 'click' && act === 'stop') {
      scanning?.abort();
      scanning = undefined;
      return render();
    }
    if (e.type !== 'click' || (act !== 'chart' && act !== 'auto')) return;
    const r = VERIFIED.rows[Number(t.closest<HTMLElement>('[data-i]')?.dataset.i)];
    if (!r) return;
    if (!here().some((c) => c.id === r.id)) switchTo(r);
    enable(r);
    if (act === 'auto') {
      if (app.live.mode !== 'live-auto') app.pushEvent({ ts: Date.now(), level: 'info', text: `[Verified] ${r.name} enabled on ${r.asset} ${r.tf}. Arm LIVE AUTO (Trade → ⚡ Go LIVE) to let it place orders.` });
      else {
        app.live.setSource(`setups:${r.id}`, true);
        app.pushEvent({ ts: Date.now(), level: 'warn', text: `[Verified] LIVE AUTO source on: ${r.name} (${r.asset} ${r.tf}, ${pct(r.winRate)} in the study)` });
      }
    }
    render();
  };
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'verified',
        title: '🎯 Verified strategies (70 %+)',
        build: (body: HTMLElement) => {
          bodies.add(body);
          renderBody(body);
          body.addEventListener('click', onBody);
          body.addEventListener('change', onBody);
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onBody);
            body.removeEventListener('change', onBody);
          };
        },
      },
    }),
  );

  const stateKey = () => `${on}|${venue()}|${app.feed?.symbol}|${app.cfg.timeframeMs}|${app.live.mode}|${filter}|${String(sortKey)}`;
  let sig = '';
  function render(): void {
    const cur = here();
    group.querySelector<HTMLElement>('.cnt')!.textContent = cur.length ? String(cur.length) : '';
    group.title = cur.length ? `${cur.length} verified strateg${cur.length === 1 ? 'y' : 'ies'} for this chart` : 'No verified strategy for this chart';
    onBox.checked = on;
    sig = stateKey();
    for (const b of bodies) renderBody(b);
  }
  const timer = setInterval(() => {
    if (stateKey() !== sig) render();
  }, 1000);
  render();

  return {
    destroy() {
      clearInterval(timer);
      engine.detectorGate = undefined;
      group.remove();
    },
  };
}
