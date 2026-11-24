/**
 * ⚡ Auto-trade sub-tab of the Report Optimizer (next to 🤖 Auto-pilot in src/ui/reportMount.ts): runs the engine of
 * src/report/autoTrade.ts in PAPER, shows today's pick and why, the next re-optimisation, positions, today's P&L, the
 * pick history and the log, and holds the arm / disarm and kill switch.
 *
 * Live orders use only the app's existing order path: `app.router.for('autotrade')` — the "Report auto-trade" source
 * the Trade panel lists under LIVE AUTO. That path trades the chart's feed / symbol through the broker connection
 * attached to it (Tools → Connections, or an MT5 / NT8 bridge), one position at a time. Entries on any other market
 * stay paper and the log says so.
 */
import type { OrderflowApp } from '../app';
import { AtLive, AtOrder, AtSettings, AutoTrader, dayOf, equityNow, nextRunAt, openPnl, todayPnl } from '../report/autoTrade';
import { makeCollector } from '../report/autoTradeData';
import { REPORT_STRATEGIES } from '../report/strategies';

const SOURCE = 'autotrade';
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (n: number, d = 2) => (Number.isFinite(n) ? n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '–');
const usd = (n: number, sign = false) => (Number.isFinite(n) ? `${sign && n > 0 ? '+' : n < 0 ? '−' : ''}$${fmt(Math.abs(n))}` : '–');
const fR = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${fmt(Math.abs(n))}R`;
const tone = (n: number) => (n > 0 ? 'rp-pos' : n < 0 ? 'rp-neg' : '');
const utc = (t: number) => new Date(t).toLocaleString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const dayName = (t: number) => new Date(t).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const inTime = (ms: number) => (ms <= 0 ? 'now' : ms < 3_600_000 ? `in ${Math.ceil(ms / 60_000)} min` : `in ${Math.floor(ms / 3_600_000)} h ${Math.round((ms % 3_600_000) / 60_000)} min`);
const sname = (id: string) => REPORT_STRATEGIES.find((s) => s.id === id)?.name ?? id;
const MODE: Record<string, string> = { filter: 'entries confirmed by', exit: 'exits on an opposite signal of', both: 'confirmed + exits by' };
const pickName = (c: { primary: string; secondaries: string[]; mode: string }): string =>
  c.mode === 'portfolio' || !c.secondaries.length ? `${esc(sname(c.primary))} <span class="rp-ax">alone</span>` : `${esc(sname(c.primary))} <span class="rp-ax">· ${MODE[c.mode] ?? c.mode}</span> ${esc(c.secondaries.map(sname).join(' + '))}`;

/** What the Report tab's settings contribute (structural: no import cycle with reportMount). */
export interface AtReportSnapshot {
  feeds: string[];
  markets: string;
  list: string;
  group: string;
  tf: number;
  comboH: number;
  balance: number;
  sizing: string;
  risk: number;
  cost: number;
  maxOpen: number;
  /** The 🤖 Auto-pilot tab's current pick rule (so paper trading runs the rule that was simulated). */
  rule?: Partial<Pick<AtSettings, 'lookbackDays' | 'minTrades' | 'ddShare' | 'rank' | 'stick' | 'recentDays' | 'minNetR' | 'holdDays' | 'edgeGate' | 'consistency'>>;
}

/** The live adapter: the existing router source, the chart's market only. */
export function appLive(app: OrderflowApp): AtLive {
  const chartMatches = (kind: string, symbol: string) => !!app.feed && app.feed.feedKind === kind && app.feed.symbol.toLowerCase() === symbol.toLowerCase();
  return {
    status() {
      if (!app.feed || !app.router) return 'no chart feed connected: every order stays paper';
      return app.router.for(SOURCE).isLive
        ? `routes LIVE on ${app.live.account ?? 'the armed account'} for ${app.feed.symbol} (${app.feed.feedKind}) only; other markets stay paper`
        : 'the Trade panel does not route "Report auto-trade" live (arm LIVE AUTO there and tick that source): orders stay paper';
    },
    enter(o: AtOrder) {
      const b = app.router?.for(SOURCE);
      if (!b || !app.feed) return 'no chart feed connected';
      if (!b.isLive) return 'Trade panel: LIVE AUTO not armed or the "Report auto-trade" source is off';
      if (!chartMatches(o.kind, o.symbol)) return `live routes only the chart's market (${app.feed.symbol} on ${app.feed.feedKind})`;
      if (b.position) return 'the auto-trade source already holds a live position (one at a time)';
      const pv = app.live.pointValue(o.price);
      const dist = Math.abs(o.price - o.stop);
      const qty = pv > 0 && dist > 0 ? Number((o.riskUsd / (dist * pv)).toPrecision(4)) : 0;
      if (!(qty > 0)) return 'size could not be worked out (point value / stop distance)';
      return b.enterChecked(o.side, qty, o.stop, o.target, o.tag);
    },
    flatten(kind, symbol, why) {
      const b = app.router?.for(SOURCE);
      if (b?.isLive && chartMatches(kind, symbol)) b.flatten(`auto-trade: ${why}`);
    },
    kill(why) {
      const b = app.router?.for(SOURCE);
      if (b?.isLive) b.flatten(`auto-trade: ${why}`);
      if (app.live.sources.has(SOURCE)) app.live.setSource(SOURCE, false);
    },
  };
}

export interface AutoTradeUi {
  engine: AutoTrader;
  view(): string;
  /** Handles a click inside the Report view; true when it was an auto-trade control. */
  click(el: HTMLElement): boolean;
  change(el: HTMLInputElement | HTMLSelectElement): boolean;
}

export function createAutoTrade(o: { app: OrderflowApp; venueOf(kind: string): string; report(): AtReportSnapshot; rerender(): void; visible(): boolean }): AutoTradeUi {
  const { app } = o;
  const live = appLive(app);
  const engine = new AutoTrader({
    now: () => Date.now(),
    get: (k) => {
      try {
        return localStorage.getItem(k);
      } catch {
        return null;
      }
    },
    set: (k, v) => localStorage.setItem(k, v),
    collect: makeCollector({ venueOf: o.venueOf, chart: () => (app.feed?.feedKind ? { kind: app.feed.feedKind, symbol: app.feed.symbol } : undefined) }),
    live,
    onChange: () => {
      if (o.visible()) o.rerender();
    },
  });
  const tick = () => {
    engine.tick().catch((e) => console.error('Auto-trade tick failed', e));
  };
  setInterval(tick, 10_000);
  setTimeout(tick, 3_000);
  setInterval(() => {
    if (o.visible()) o.rerender();
  }, 60_000);

  const snapshot = (): Partial<AtSettings> => {
    const r = o.report();
    return {
      feeds: [...r.feeds],
      markets: r.markets,
      list: r.list,
      group: r.group,
      tf: r.tf || 15 * 60_000,
      comboH: r.comboH,
      balance: r.balance,
      sizing: r.sizing === 'fixed' ? 'fixed' : 'percent',
      // Leveraged / contract sizing has no single $ risk: 0.5 % of equity instead.
      risk: r.sizing === 'percent' || r.sizing === 'fixed' ? r.risk : 0.5,
      cost: r.cost,
      maxOpen: r.maxOpen > 0 ? r.maxOpen : 3,
      ...(r.rule ?? {}),
    };
  };

  const view = (): string => {
    const st = engine.st;
    const s = st.settings;
    const now = Date.now();
    const eq = equityNow(st);
    const today = dayOf(now);
    const status = st.halted
      ? `<b class="rp-neg">HALTED</b><small>${esc(st.halted.reason)}${st.halted.until ? ` · until ${utc(st.halted.until)} UTC` : ' · until you resume'}</small>`
      : st.enabled
        ? engine.armed
          ? '<b class="rp-neg">LIVE ARMED</b><small>entries also go to the broker where the Trade panel routes them</small>'
          : '<b class="rp-pos">PAPER · running</b><small>simulated fills against live prices</small>'
        : '<b>Stopped</b><small>press ▶ Start paper</small>';
    const sel = (act: string, cur: number, list: Array<[number, string]>) => `<select data-act="${act}">${list.map(([v, l]) => `<option value="${v}" ${Math.abs(cur - v) < 1e-9 ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
    const num = (act: string, v: number, step: number, title: string) => `<input type="number" data-act="${act}" value="${v}" min="0" step="${step}" style="width:60px" title="${esc(title)}">`;
    const busy = engine.busy ? `<span class="rp-ax">⏳ ${esc(engine.busy)}…</span>` : '';
    const controls = `<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0 8px">
      ${st.enabled ? '<button type="button" class="rp-x" data-act="at-stop">■ Stop engine</button>' : '<button type="button" class="rp-btn" data-act="at-start">▶ Start paper</button>'}
      <button type="button" class="rp-x" data-act="at-reopt" ${engine.busy || !st.enabled ? 'disabled' : ''} title="Re-run the optimizer on the look-back now and replace today's pick">🔁 Re-optimise now</button>
      ${st.halted ? '<button type="button" class="rp-x" data-act="at-resume">↺ Resume</button>' : ''}
      ${engine.armed ? '<button type="button" class="rp-x" data-act="at-disarm">Disarm live</button>' : `<button type="button" class="rp-x" data-act="at-arm" ${st.enabled && !st.halted ? '' : 'disabled'} title="Also send entries through the Trade panel's LIVE AUTO routing">⚠ Arm live…</button>`}
      <button type="button" class="rp-btn" data-act="at-kill" style="background:#f07a72" title="Flatten every auto-trade position (paper and live), disarm, halt until you resume">⛔ Kill switch</button>
      <button type="button" class="rp-x" data-act="at-reset" title="New paper account from the Report tab's settings; clears positions, trades and pick history">Reset account</button>
      ${busy}
    </div>
    <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin:0 0 10px;font-size:12px">
      <label class="rp-ax">Look back ${sel('at-look', s.lookbackDays, [[7, '7 days'], [14, '14 days'], [21, '21 days'], [30, '30 days']])}</label>
      <label class="rp-ax">Low drawdown ${sel('at-share', s.ddShare, [[0.25, 'lowest quarter'], [1 / 3, 'lowest third'], [0.5, 'lowest half'], [1, 'any (net only)']])}</label>
      <label class="rp-ax">Min trades ${num('at-min', s.minTrades, 1, 'Fewer trades in the look-back never qualify')}</label>
      <label class="rp-ax">Risk ${sel('at-sizing', s.sizing === 'percent' ? 1 : 0, [[1, '% of equity'], [0, '$ fixed']])} ${num('at-risk', s.risk, s.sizing === 'percent' ? 0.1 : 10, 'Risk per trade')}</label>
      <label class="rp-ax">Max open ${num('at-maxopen', s.maxOpen, 1, 'Most positions open at once (0 = no cap)')}</label>
      <label class="rp-ax">Daily loss stop % ${num('at-daily', s.dailyLossPct, 0.5, 'Flat and halted until 00:00 UTC when the day loses this much (0 = off)')}</label>
      <label class="rp-ax">Max DD stop % ${num('at-maxdd', s.maxDdPct, 1, 'Flat and halted until you resume when equity falls this far from its peak (0 = off)')}</label>
      <label class="rp-ax"><input type="checkbox" data-act="at-flat" ${s.flatOnPickChange ? 'checked' : ''}> flat on pick change</label>
    </div>`;
    const universe = `${esc(s.feeds.map(o.venueOf).join(' + ') || '–')} · ${esc(s.markets === 'list' ? s.list : s.markets === 'group' ? s.group : s.markets)} · ${s.tf >= 3_600_000 ? `${s.tf / 3_600_000}h` : `${s.tf / 60_000}m`} · confirm window ±${s.comboH} h · costs ${usd(s.cost)} a trade`;
    const shareName = s.ddShare >= 1 ? 'all' : s.ddShare === 0.5 ? 'half' : s.ddShare === 0.25 ? 'quarter' : 'third';
    const intro = `<div class="rp-verdict">Trades the 🤖 Auto-pilot rule in real time: at <b>00:00 UTC every day</b> (re-picks on schedule; and when you press 🔁) it re-runs the optimizer on the <b>last ${s.lookbackDays} days</b>, keeps the profitable setups with ≥ ${s.minTrades} trades, ${s.ddShare >= 1 ? 'ranks all of them' : `takes the <b>low-drawdown ${shareName}</b>`} and picks the <b>${s.rank === 'netDd' ? 'highest net ÷ drawdown' : s.rank === 'score' ? 'best score' : s.rank === 'lcb' ? 'best shrunk net (lower confidence bound)' : 'highest net profit'}</b>${s.edgeGate ? ' only when that edge does not look like luck' : ''}${(s.consistency ?? 0) > 1 ? `, up in each of ${s.consistency} parts of the look-back` : ''}${(s.holdDays ?? 1) > 1 ? `, re-picking every ${s.holdDays} days and holding the pick in between` : ''}${s.stick ? ` (keeping yesterday’s pick within ${Math.round(s.stick * 100)} %)` : ''}${s.recentDays ? `, only if it is up over the last ${s.recentDays} days` : ''}${s.minNetR ? `, flat when under +${s.minNetR}R` : ''} — the same function the 🤖 Auto-pilot simulation uses, with the rule set there when you pressed ▶ Start. Through the day it runs that pick's engines on each new closed bar and takes only entries on the latest bar. Universe (snapshot when started): ${universe}.</div>
    <div class="rp-verdict rp-warn">Be honest with yourself: on Deriv top-10, 15m, the last 30 days the Auto-pilot simulation made about +3 % with a ~20 % max drawdown — close to noise. Paper is the default and the right place for this until the 🤖 Auto-pilot shows an edge that holds up with costs.</div>`;
    const pick = st.pick;
    const pickTile = pick?.cand
      ? `<div class="rp-tile" style="grid-column:span 2"><span>Today's pick (${dayName(pick.day)})</span><b style="font-size:13px">${pickName(pick.cand)}</b><small>why: look-back net ${fR(pick.isSumR)} with max DD ${fmt(pick.isMaxDdR, 1)}R over ${pick.isN} trades — the ${s.rank === 'lcb' ? 'best shrunk net' : s.rank === 'score' ? 'best score' : s.rank === 'netDd' ? 'best net ÷ drawdown' : 'highest net'} of ${s.ddShare >= 1 ? 'the' : 'the low-drawdown share of the'} ${pick.eligible} profitable setups${s.edgeGate ? ', with an edge that does not look like luck' : ''}${pick.heldFrom ? ` · held from ${dayName(pick.heldFrom)} (re-pick every ${s.holdDays} days)` : ''} (${pick.tested} tested on ${pick.markets} markets)${pick.kind === 'late' ? ` · picked late, ${utc(pick.at)} UTC` : ''}</small></div>`
      : `<div class="rp-tile" style="grid-column:span 2"><span>Today's pick</span><b>${pick ? 'none — flat today' : st.enabled ? 'not made yet' : '–'}</b><small>${pick ? `no setup was profitable with ≥ ${s.minTrades} trades in the look-back (${pick.tested} tested)` : st.enabled ? 'the first re-optimisation runs within seconds' : 'start the engine'}</small></div>`;
    const tiles = `<div class="rp-tiles">
      <div class="rp-tile"><span>Status</span>${status}</div>
      ${pickTile}
      <div class="rp-tile"><span>Next re-optimisation</span><b>${utc(nextRunAt(now))} UTC</b><small>${inTime(nextRunAt(now) - now)}${st.enabled && engine.nextPoll > now ? ` · next bar check ${inTime(engine.nextPoll - now)}` : ''}</small></div>
      <div class="rp-tile"><span>Equity</span><b class="${tone(eq - s.balance)}">${usd(eq)}</b><small>from ${usd(s.balance)} · ${st.positions.length} open (${usd(eq - st.balance, true)} open P&amp;L)</small></div>
      <div class="rp-tile"><span>Today's P&amp;L (UTC)</span><b class="${tone(todayPnl(st))}">${usd(st.dayStart.day === today ? todayPnl(st) : 0, true)}</b><small>daily loss stop −${s.dailyLossPct} % · max DD stop −${s.maxDdPct} % (peak ${usd(st.peak)})</small></div>
      <div class="rp-tile"><span>Live routing</span><b style="font-size:12px">${engine.armed ? 'armed' : 'paper only'}</b><small>${esc(live.status())}</small></div>
    </div>`;
    const posRows = st.positions
      .map((p) => `<tr><td class="l">${esc(p.symbol)} <span class="rp-ax">${esc(p.venue)}</span></td><td>${p.dir > 0 ? 'long' : 'short'}</td><td>${p.entry}</td><td>${p.sl}</td><td>${p.tp ?? '–'}</td><td>${p.last}</td><td>${usd(p.riskUsd)}</td><td class="${tone(openPnl(p))}">${usd(openPnl(p), true)}</td><td>${utc(p.openedAt)}</td><td class="l">${p.live ? '<b class="rp-neg">LIVE</b>' : `paper${p.liveNote ? ` <span class="rp-ax" title="${esc(p.liveNote)}">ⓘ</span>` : ''}`}</td></tr>`)
      .join('');
    const positions = `<div class="rp-card"><h3>Open positions</h3>${st.positions.length ? `<div class="rp-tw"><table class="rp-t"><tr><th class="l">Market</th><th>Side</th><th>Fill</th><th>Stop</th><th>Target</th><th>Last</th><th>Risk</th><th>Open P&amp;L</th><th>Opened (UTC)</th><th class="l">Route</th></tr>${posRows}</table></div>` : '<div class="rp-empty">Flat.</div>'}</div>`;
    const recent = st.closed.slice(-40).reverse();
    const tradeRows = recent.map((c) => `<tr><td>${utc(c.closedAt)}</td><td class="l">${esc(c.symbol)}</td><td>${c.dir > 0 ? 'long' : 'short'}</td><td>${c.entry}</td><td>${c.exit}</td><td class="l">${esc(c.why)}</td><td class="${tone(c.r)}">${fR(c.r)}</td><td class="${tone(c.pnl)}">${usd(c.pnl, true)}</td><td class="l">${c.live ? 'LIVE' : 'paper'}</td></tr>`).join('');
    const trades = `<div class="rp-card"><h3>Trade log (${st.closed.length} closed)</h3>${recent.length ? `<div class="rp-tw"><table class="rp-t"><tr><th>Closed (UTC)</th><th class="l">Market</th><th>Side</th><th>Fill</th><th>Exit</th><th class="l">Why</th><th>R</th><th>P&amp;L</th><th class="l">Route</th></tr>${tradeRows}</table></div>` : '<div class="rp-empty">No closed trades yet.</div>'}</div>`;
    const byDay = new Map<number, { n: number; pnl: number }>();
    for (const c of st.closed) {
      const d = dayOf(c.closedAt);
      const x = byDay.get(d) ?? { n: 0, pnl: 0 };
      x.n++;
      x.pnl += c.pnl;
      byDay.set(d, x);
    }
    const pickRows = st.picks
      .slice(-60)
      .reverse()
      .map((p) => {
        const x = byDay.get(p.day);
        const what = p.cand ? pickName(p.cand) : p.kind === 'missed' ? '<span class="rp-warn">missed — no run (app closed / asleep)</span>' : p.kind === 'error' ? `<span class="rp-neg">failed: ${esc(p.note ?? '')}</span>` : '<span class="rp-ax">no setup qualified — flat</span>';
        return `<tr><td>${dayName(p.day)}</td><td class="l">${what}</td><td>${p.cand ? fR(p.isSumR) : '–'}</td><td>${p.cand ? `${fmt(p.isMaxDdR, 1)}R` : '–'}</td><td>${p.cand ? p.isN : '–'}</td><td>${p.kind === 'missed' ? '–' : `${p.eligible} / ${p.tested}`}</td><td>${x?.n ?? 0}</td><td class="${tone(x?.pnl ?? 0)}">${x ? usd(x.pnl, true) : '–'}</td><td class="l rp-ax">${p.kind}${p.kind !== 'missed' ? ` · ${utc(p.at)}` : ''}</td></tr>`;
      })
      .join('');
    const picks = `<div class="rp-card"><h3>Pick history</h3>${st.picks.length ? `<div class="rp-tw"><table class="rp-t"><tr><th>Day (UTC)</th><th class="l">Pick</th><th>Look-back net</th><th>Look-back max DD</th><th>Look-back trades</th><th>Qualified / tested</th><th>Trades closed</th><th>Day P&amp;L</th><th class="l">Run</th></tr>${pickRows}</table></div>` : '<div class="rp-empty">No picks yet.</div>'}</div>`;
    const logRows = st.log
      .slice(-60)
      .reverse()
      .map((l) => `<div>${utc(l.ts)} · ${esc(l.text)}</div>`)
      .join('');
    const logCard = `<div class="rp-card"><h3>Engine log</h3><div class="rp-tw" style="max-height:220px;font:11px ui-monospace,Consolas,monospace">${logRows || '<div class="rp-empty">Nothing yet.</div>'}</div></div>`;
    return controls + intro + tiles + `<div class="rp-grid2">${positions}${picks}</div><div class="rp-grid2" style="margin-top:12px">${trades}${logCard}</div>`;
  };

  const click = (el: HTMLElement): boolean => {
    const btn = el.closest<HTMLElement>('[data-act]');
    const act = btn?.dataset.act;
    if (!act?.startsWith('at-') || btn instanceof HTMLSelectElement || btn instanceof HTMLInputElement) return false;
    if ((btn as HTMLButtonElement).disabled) return true;
    if (act === 'at-start') engine.start(snapshot(), !engine.st.picks.length && !engine.st.closed.length);
    else if (act === 'at-stop') engine.stop();
    else if (act === 'at-reopt') void engine.reoptimize(dayOf(Date.now()), 'manual');
    else if (act === 'at-kill') engine.kill();
    else if (act === 'at-resume') engine.resume();
    else if (act === 'at-disarm') engine.arm(false);
    else if (act === 'at-reset') {
      if (confirm('Reset the auto-trade paper account? Positions, trades and the pick history are cleared; the universe and account come from the Report tab again.')) {
        const was = engine.st.enabled;
        engine.start(snapshot(), true);
        if (!was) engine.stop();
      }
    } else if (act === 'at-arm') {
      const text = `ARM LIVE AUTO-TRADING?\n\nNew entries of the daily Optimizer pick will ALSO be sent as REAL orders through the Trade panel's LIVE AUTO routing ("Report auto-trade" source), for the chart's market only (${app.feed?.symbol ?? 'no chart feed'}), sized at the engine's risk per trade with the strategy's stop and target.\n\nRight now: ${live.status()}.\n\nThe simulated edge of this rule was close to noise. Continue?`;
      if (confirm(text)) {
        const why = engine.arm(true);
        if (why) alert(`Not armed: ${why}`);
      }
    }
    o.rerender();
    return true;
  };

  const change = (el: HTMLInputElement | HTMLSelectElement): boolean => {
    const act = el.dataset.act;
    if (!act?.startsWith('at-')) return false;
    const s = engine.st.settings;
    const n = Number(el.value);
    if (act === 'at-look' && n > 0) s.lookbackDays = n;
    else if (act === 'at-share' && n > 0) s.ddShare = n;
    else if (act === 'at-min' && n >= 1) s.minTrades = Math.round(n);
    else if (act === 'at-sizing') s.sizing = n === 1 ? 'percent' : 'fixed';
    else if (act === 'at-risk' && n > 0) s.risk = n;
    else if (act === 'at-maxopen' && n >= 0) s.maxOpen = Math.floor(n);
    else if (act === 'at-daily' && n >= 0) s.dailyLossPct = n;
    else if (act === 'at-maxdd' && n >= 0) s.maxDdPct = n;
    else if (act === 'at-flat') s.flatOnPickChange = (el as HTMLInputElement).checked;
    engine.save();
    return true;
  };

  return { engine, view, click, change };
}
