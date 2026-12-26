import type { OrderflowApp } from '../app';
import { isBridgeFeed } from '../feeds/bridgeProtocol';
import { LiveLimits, PropGuard } from '../exec/liveRisk';
import { brokerPointValue } from '../exec/pointValue';
import { AUTO_SOURCES, LiveMode, PROP_WARNING } from '../exec/routing';
import { DETECTORS } from '../setups/registry';
import { IS_WEB } from '../web/flags';
import { mountAlpacaAccount } from './alpacaAccountMount';
import type { PropRules, PropTracker } from '../setups/money';

/**
 * Live trading panel (Trade tab + Trade ribbon + Tools tab), status-bar LIVE badge and kill switch.
 * Every app start is PAPER. Arming LIVE needs a connected v2 bridge, an account the bridge reported with orders
 * allowed, and the account name typed as confirmation. Nothing here is persisted except the risk limits, the
 * prop-account marks and the audit log.
 */

const K_PROP = 'trademax.setups.prop.v1';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: Array<Node | string>): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else e.setAttribute(k, v);
  }
  e.append(...kids);
  return e;
}

/** Setups prop-tracker rules + trades (for the live prop guard). */
function loadPropGuard(): PropGuard | undefined {
  try {
    const s = JSON.parse(localStorage.getItem(K_PROP) ?? '{}') as { rules?: PropRules; trades?: PropTracker['trades'] };
    return s.rules ? { rules: s.rules, trades: Array.isArray(s.trades) ? s.trades.filter((t) => !t.paper) : [] } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Arms LIVE on the chart feed's trading connection (MT5 / NinjaTrader bridge, or the broker account saved for the
 * feed, e.g. Deriv). Shared by the Live trading panel and the Trade ribbon's "Send orders to" group; every check
 * (typed account name, orders allowed, stop-loss, risk limits) stays in LiveTrading.arm.
 */
export function armLive(app: OrderflowApp, o: { mode: Exclude<LiveMode, 'paper'>; account: string; typed: string; propAck?: boolean }): { ok: boolean; reason?: string } {
  const feed = app.feed;
  const link = feed && isBridgeFeed(feed) ? feed.bridge : undefined;
  if (!link || !feed) return { ok: false, reason: 'start the MetaTrader 5 / NinjaTrader bridge feed, or a feed whose broker account is saved (Deriv: Home → Connect → 🔑 on Deriv)' };
  const symbol = link.hello?.symbol ?? feed.symbol;
  const feedKind = feed.feedKind ?? '';
  const broker = (feed as { broker?: { pointValue?(p: number): number | undefined } }).broker;
  // Direct broker links size in units / coins / shares: the point value comes from the broker (Deriv: stake →
  // multiplier / price) or the instrument (FX quote → account currency, linear perps = 1); the futures setting is only
  // the last resort. Bridges (NT8 / MT5) keep the setting.
  const pvInfo = (price: number | undefined) =>
    link.kind === 'broker'
      ? brokerPointValue({ symbol, feedKind, accountCurrency: link.accounts.get(o.account)?.currency, price, broker: price !== undefined ? broker?.pointValue?.(price) : undefined, setting: app.cfg.risk.pointValue })
      : undefined;
  const pv0 = pvInfo(app.lastTrade?.price);
  const r = app.live.arm({
    mode: o.mode,
    link,
    account: o.account,
    typed: o.typed,
    symbol,
    feedKind,
    pointValue: pv0?.value ?? app.cfg.risk.pointValue,
    pointValueAt: link.kind === 'broker' ? (p) => pvInfo(p)?.value : undefined,
    tick: app.grid.rowSize,
    lastPrice: () => app.lastTrade?.price,
    propAck: !!o.propAck,
    prop: loadPropGuard(),
  });
  if (r.ok) {
    app.pushEvent({ ts: Date.now(), level: 'warn', text: `[LIVE] ARMED ${o.mode.toUpperCase()} on ${o.account} · ${symbol}` });
    if (pv0?.warning) app.pushEvent({ ts: Date.now(), level: 'warn', text: `[LIVE] ⚠ ${pv0.warning}` });
  }
  return r;
}

/** Where LIVE orders of the current feed go: "MT5", "NinjaTrader", "ATAS", or the broker's label (e.g. "Deriv"). */
export function routeName(app: OrderflowApp): string {
  const feed = app.feed;
  const link = feed && isBridgeFeed(feed) ? feed.bridge : undefined;
  if (!link) return 'no trading connection';
  if (link.kind === 'mt5') return 'MT5';
  if (link.kind === 'nt8') return 'NinjaTrader';
  if (link.kind === 'atas') return 'ATAS';
  return (feed as { broker?: { label?: string } }).broker?.label ?? 'broker';
}

const CSS = `
#liveBadge{display:none;align-items:center;gap:6px;margin-left:8px}
#liveBadge.on{display:inline-flex}
#liveBadge .lb{background:#d32f2f;color:#fff;font-weight:700;padding:2px 8px;border-radius:4px;font-size:12px;letter-spacing:.3px}
#liveBadge button,.ltKill{background:#b71c1c;color:#fff;border:1px solid #ff5252;font-weight:700;border-radius:4px;cursor:pointer}
#liveBadge button{padding:2px 8px;font-size:11px}
.ltKill{padding:8px 12px;font-size:13px;width:100%}
.ltPanel{border:1px solid #2f3b4c;border-radius:6px;padding:8px;margin-bottom:10px}
.ltPanel.armed{border-color:#d32f2f;box-shadow:0 0 0 1px #d32f2f inset}
.ltMode{font-weight:700}
.ltMode.paper{color:#69f0ae}
.ltMode.live{color:#ff5252}
.ltGrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:4px 8px;font-size:12px}
.ltGrid label{display:flex;flex-direction:column;gap:2px}
.ltAudit{max-height:180px;overflow:auto;font:11px ui-monospace,monospace;white-space:pre-wrap}
.ltWarn{background:#3a2a00;border:1px solid #ffb300;color:#ffe082;padding:6px;border-radius:4px;font-size:12px;margin:6px 0}
#log li.liveEv{border-left:3px solid #d32f2f;padding-left:4px}
`;

export function mountLiveTrading(ctx: { app: OrderflowApp }): { destroy(): void } {
  const { app } = ctx;
  const live = app.live;
  const trade = document.getElementById('tradeTab');
  if (!trade || document.getElementById('liveTrading')) return { destroy() {} };
  document.head.append(el('style', { text: CSS }));
  live.confirmFn = (text) => window.confirm(text);

  // ── Status bar badge + kill switch ───────────────────────────────────────
  const badge = el('span', { id: 'liveBadge' });
  const badgeText = el('span', { class: 'lb' });
  const badgeKill = el('button', { text: 'FLATTEN ALL + DISARM', title: 'Kill switch (Ctrl+Shift+K): flattens every position, cancels working orders, back to PAPER' });
  badge.append(badgeText, badgeKill);
  document.getElementById('status')?.after(badge);
  const kill = (why: string) => {
    if (!live.armed && !live.link) {
      app.pushEvent({ ts: Date.now(), level: 'info', text: '[LIVE] kill switch: nothing armed (PAPER).' });
      return;
    }
    const sent = live.kill(why);
    app.pushEvent({ ts: Date.now(), level: 'warn', text: `[LIVE] KILL SWITCH (${why}): flatten all + cancel working orders ${sent ? 'sent' : 'NOT SENT — bridge not connected, flatten in the platform!'} · back to PAPER` });
  };
  badgeKill.addEventListener('click', () => kill('status bar button'));
  const onKey = (e: KeyboardEvent) => {
    if (e.ctrlKey && e.shiftKey && (e.key === 'K' || e.key === 'k')) {
      e.preventDefault();
      kill('Ctrl+Shift+K');
    }
  };
  window.addEventListener('keydown', onKey);

  // ── Event log: LIVE badge on live lines ──────────────────────────────────
  const logEl = document.getElementById('log');
  const mo = logEl
    ? new MutationObserver((ms) => {
        for (const m of ms) for (const n of m.addedNodes) if (n instanceof HTMLElement && n.textContent?.includes('[LIVE')) n.classList.add('liveEv');
      })
    : undefined;
  if (logEl) mo?.observe(logEl, { childList: true });
  live.onAlert((level, text) => app.pushEvent({ ts: Date.now(), level: level === 'trade' ? 'trade' : level === 'warn' ? 'warn' : 'info', text: `[LIVE] ${text}` }));

  // Live fills → shared paper-monitor ledger (source "LIVE …").
  live.onLiveFill((e) => {
    const entry = { ts: e.fill.ts, kind: e.fill.kind, side: e.fill.side, price: e.fill.price, qty: e.fill.qty, r: e.fill.r, pnl: e.pnl, symbol: e.symbol, source: `LIVE ${e.source} · ${e.account}` };
    try {
      window.dispatchEvent(new CustomEvent('trademax:ledger-append', { detail: entry }));
    } catch {
      /* no window */
    }
  });

  // ── Panel ────────────────────────────────────────────────────────────────
  const panel = el('div', { id: 'liveTrading', class: 'ltPanel' });
  trade.insertBefore(panel, trade.firstChild);
  // Web version: the signed-in user's own Alpaca account (paper / real-money keys, positions, manual ticket).
  const own = IS_WEB ? mountAlpacaAccount(app, panel) : undefined;
  const modeLine = el('div');
  const modeSel = el('select', {}, el('option', { value: 'paper', text: 'PAPER (default)' }), el('option', { value: 'live-manual', text: 'LIVE MANUAL' }), el('option', { value: 'live-auto', text: 'LIVE AUTO' }));
  const acctSel = el('select');
  const acctInfo = el('div', { class: 'muted', style: 'font-size:12px' });
  const propChk = el('input', { type: 'checkbox' });
  const typed = el('input', { placeholder: 'type the account name', autocomplete: 'off', spellcheck: 'false', size: '20' });
  const propAck = el('input', { type: 'checkbox' });
  const propWarn = el('div', { class: 'ltWarn' }, el('b', { text: 'Prop-firm warning: ' }), PROP_WARNING, el('label', { style: 'display:block;margin-top:4px' }, propAck, ' I have checked my firm’s rules'));
  const armBtn = el('button', { class: 'primary', text: 'Arm LIVE' });
  const disarmBtn = el('button', { text: 'Disarm → PAPER' });
  const armMsg = el('div', { style: 'font-size:12px' });
  const skipChk = el('input', { type: 'checkbox' });
  const sourcesBox = el('div', { class: 'ltGrid' });
  const stateBox = el('div', { style: 'font-size:12px' });
  const killBtn = el('button', { class: 'ltKill', text: 'FLATTEN ALL + DISARM (Ctrl+Shift+K)' });
  killBtn.addEventListener('click', () => kill('panel button'));
  const auditBox = el('div', { class: 'ltAudit' });
  const exportBtn = el('button', { text: 'Export audit CSV' });
  exportBtn.addEventListener('click', () => {
    const blob = new Blob([live.audit.toCsv()], { type: 'text/csv' });
    const a = el('a', { href: URL.createObjectURL(blob), download: `trademax-live-audit-${new Date().toISOString().slice(0, 10)}.csv` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  });

  // Limits editor.
  const L = live.gate.limits;
  const numField = (key: keyof LiveLimits, label: string, step = '1') => {
    const i = el('input', { type: 'number', min: '0', step, value: String(L[key]), 'data-k': key, style: 'width:90px' });
    return el('label', {}, label, i);
  };
  const txtField = (key: 'hoursStart' | 'hoursEnd' | 'tz', label: string) => el('label', {}, label, el('input', { value: String(L[key]), 'data-k': key, size: '10' }));
  const symField = el('input', { value: L.symbols.join(','), 'data-k': 'symbols', placeholder: 'empty = chart symbol only', size: '18' });
  const limitsBox = el(
    'div',
    { class: 'ltGrid' },
    numField('maxQtyPerOrder', 'Max qty / order', 'any'),
    numField('maxPosition', 'Max open position', 'any'),
    numField('maxOrdersPerMinute', 'Max orders / minute'),
    numField('maxOrdersPerDay', 'Max orders / day'),
    numField('maxDailyLoss', 'Max daily loss $ (flatten + lock)', 'any'),
    numField('maxConsecLosses', 'Max consecutive losses (lock)'),
    numField('maxRiskPerTrade', 'Max $ risk / trade', 'any'),
    txtField('hoursStart', 'Trading from (HH:MM)'),
    txtField('hoursEnd', 'Trading until (HH:MM)'),
    txtField('tz', 'Time zone'),
    el('label', {}, 'Symbol whitelist', symField),
    numField('staleSec', 'Stale data → disarm AUTO (s)'),
    numField('algoStopTicks', 'Exec-algo stop (ticks, 0 = reject)'),
  );
  const saveLimits = el('button', { text: 'Save limits' });
  saveLimits.addEventListener('click', () => {
    const p: Record<string, unknown> = {};
    for (const i of limitsBox.querySelectorAll<HTMLInputElement>('input[data-k]')) {
      const k = i.dataset.k!;
      p[k] = k === 'symbols' ? i.value.split(',').map((x) => x.trim()).filter(Boolean) : k === 'hoursStart' || k === 'hoursEnd' || k === 'tz' ? i.value.trim() : Number(i.value);
    }
    const n = live.setLimits(p as Partial<LiveLimits>);
    app.pushEvent({ ts: Date.now(), level: 'info', text: `[LIVE] risk limits saved: qty ≤ ${n.maxQtyPerOrder}, position ≤ ${n.maxPosition}, daily loss ${n.maxDailyLoss}, risk/trade ${n.maxRiskPerTrade}` });
  });

  panel.append(
    el('h3', { text: 'Live trading' }),
    modeLine,
    el('div', { class: 'muted', style: 'font-size:12px', text: 'Orders go to your NinjaTrader 8 / Apex / MetaTrader 5 account through the bridge, or to a broker account saved in Tools → Connections → Trade with your broker (Deriv, Binance, Bybit, OANDA, Alpaca) on its feed. Every start is PAPER. LIVE needs a v2 bridge with "Allow order commands from TradeMax" on, an account it reports, and your typed confirmation. Every live order carries a stop-loss and passes the hard risk limits below.' }),
    el('div', { class: 'form' }, el('label', {}, 'Mode ', modeSel), el('label', {}, 'Account ', acctSel), el('label', {}, el('span', {}, propChk, ' Prop-firm account'))),
    acctInfo,
    el('div', { class: 'form' }, el('label', {}, 'Account # ', typed)),
    propWarn,
    el('div', { class: 'btnrow' }, armBtn, disarmBtn),
    armMsg,
    el('label', { style: 'font-size:12px' }, el('span', {}, skipChk, ' Skip the confirmation dialog for manual LIVE orders (this session only)')),
    el('h3', { text: 'LIVE AUTO sources (each off by default)' }),
    sourcesBox,
    el('h3', { text: 'Hard risk limits (always on in LIVE)' }),
    limitsBox,
    el('div', { class: 'btnrow' }, saveLimits),
    stateBox,
    killBtn,
    el('h3', { text: 'Audit log' }),
    el('div', { class: 'btnrow' }, exportBtn),
    auditBox,
  );

  skipChk.addEventListener('change', () => {
    live.skipConfirm = skipChk.checked;
    live.audit.add(Date.now(), 'mode', `manual confirmation dialog ${skipChk.checked ? 'SKIPPED for this session' : 'on'}`);
  });
  propChk.addEventListener('change', () => {
    if (acctSel.value) live.setPropAccount(acctSel.value, propChk.checked);
  });

  // Sources.
  const sourceList: Array<[string, string]> = [...Object.entries(AUTO_SOURCES), ...DETECTORS.map((d) => [`setups:${d.id}`, `Setups: ${d.name}`] as [string, string])];
  const sourceChecks = new Map<string, HTMLInputElement>();
  for (const [id, label] of sourceList) {
    const c = el('input', { type: 'checkbox' });
    c.addEventListener('change', () => {
      live.setSource(id, c.checked);
      if (c.checked && !live.sources.has(id)) c.checked = false;
      if (c.checked) app.pushEvent({ ts: Date.now(), level: 'warn', text: `[LIVE] AUTO source enabled: ${label}` });
    });
    sourceChecks.set(id, c);
    sourcesBox.append(el('label', { style: 'flex-direction:row;align-items:center;gap:4px' }, c, label));
  }

  // ── Arm / disarm ─────────────────────────────────────────────────────────
  const bridge = () => (app.feed && isBridgeFeed(app.feed) ? app.feed.bridge : undefined);
  armBtn.addEventListener('click', () => {
    const mode = modeSel.value as LiveMode;
    if (mode === 'paper') {
      armMsg.className = 'muted';
      armMsg.textContent = 'Choose LIVE MANUAL or LIVE AUTO first.';
      return;
    }
    const r = armLive(app, { mode, account: acctSel.value, typed: typed.value, propAck: propAck.checked });
    typed.value = '';
    propAck.checked = false;
    armMsg.className = 'neg';
    armMsg.textContent = r.ok ? `ARMED ${mode.toUpperCase()} — real orders can now be sent on ${acctSel.value}.` : `Not armed: ${r.reason}`;
    render();
  });
  disarmBtn.addEventListener('click', () => {
    live.disarm('user');
    render();
  });

  // ── Ribbon + Tools tab entries ───────────────────────────────────────────
  const tradePane = document.querySelector<HTMLElement>('[data-rpane="tradeR"]');
  const ribbonCap = tradePane?.querySelector<HTMLElement>('.rgroup .rcap');
  // (The Trade ribbon's "Send orders to" group — tradeRouteMount — arms LIVE and opens this panel.)
  const tools = document.getElementById('toolsTab');
  const toolsBox = el('div', { id: 'liveTradingTools' });
  if (tools) {
    const open = el('button', { text: 'Open Live trading panel' });
    open.addEventListener('click', () => document.querySelector<HTMLButtonElement>('.tab[data-tab="tradeTab"]')?.click());
    const k2 = el('button', { class: 'ltKill', text: 'FLATTEN ALL + DISARM' });
    k2.addEventListener('click', () => kill('Tools tab button'));
    const toolsState = el('div', { class: 'muted', style: 'font-size:12px' });
    toolsBox.append(el('h3', { text: 'Live trading' }), toolsState, el('div', { class: 'btnrow' }, open), k2);
    tools.append(toolsBox);
  }

  // ── Rendering ────────────────────────────────────────────────────────────
  let lastAccounts = '';
  let auditN = -1;
  const render = () => {
    const armed = live.armed;
    const modeTxt = live.mode === 'paper' ? 'PAPER' : live.mode === 'live-manual' ? 'LIVE MANUAL' : 'LIVE AUTO';
    modeLine.innerHTML = '';
    modeLine.append('Mode: ', el('span', { class: `ltMode ${armed ? 'live' : 'paper'}`, text: modeTxt }), armed ? ` · ${live.account} · ${live.symbol}` : '');
    panel.classList.toggle('armed', armed);
    badge.classList.toggle('on', armed);
    badgeText.textContent = armed ? `LIVE — ${live.account}${live.mode === 'live-auto' ? ' (AUTO)' : ''}` : '';
    const dest = routeName(app);
    if (ribbonCap) ribbonCap.textContent = live.routesLive('manual') ? `LIVE → ${dest} · ${live.account} (SL/TP on every order)` : 'Paper order (ATM bracket)';
    for (const id of ['atmBuy', 'atmSell']) {
      const b = document.getElementById(id);
      if (b) b.textContent = `${id === 'atmBuy' ? 'Buy' : 'Sell'} mkt${live.routesLive('manual') ? ` (LIVE ${dest})` : ''}`;
    }
    const h3 = trade.querySelector('h3:not(#liveTrading h3)');
    if (h3 && h3.parentElement === trade) h3.textContent = live.routesLive('manual') ? 'Manual LIVE trading — ATM brackets (real orders)' : 'Manual paper trading — ATM brackets';

    // Accounts from the bridge.
    const link = bridge();
    const accounts = link ? [...link.accounts.values()] : [];
    const key = accounts.map((a) => `${a.id}|${a.ordersAllowed}`).join(';');
    if (key !== lastAccounts) {
      lastAccounts = key;
      const cur = acctSel.value;
      acctSel.innerHTML = '';
      acctSel.append(el('option', { value: '', text: accounts.length ? '— select —' : '(no accounts reported)' }));
      for (const a of accounts) acctSel.append(el('option', { value: a.id, text: `${a.name}${a.demo === true ? ' (sim/demo)' : a.demo === false ? ' (REAL)' : ''}${a.ordersAllowed ? '' : ' — orders off'}` }));
      if (accounts.some((a) => a.id === cur)) acctSel.value = cur;
      else if (accounts.length === 1) acctSel.value = accounts[0].id; // the only account: preselect it
    }
    // Armed (possibly from the Go LIVE window): the disabled form shows the live mode and account, not stale values.
    if (armed) {
      if (live.mode !== 'paper') modeSel.value = live.mode;
      if (live.account && accounts.some((x) => x.id === live.account)) acctSel.value = live.account;
    }
    typed.placeholder = acctSel.value || 'account number';
    const a = link?.accounts.get(acctSel.value);
    acctInfo.textContent = a
      ? `${a.name}: balance ${a.balance ?? '?'} · equity ${a.equity ?? '?'} · uPnL ${a.unrealized ?? '?'} ${a.currency ?? ''} · ${a.demo === false ? 'REAL MONEY' : a.demo ? 'simulation/demo' : 'type unknown'} · orders ${a.ordersAllowed ? 'allowed' : `OFF${a.reason ? ` (${a.reason})` : ''}`}`
      : link
        ? live.canArm(link, acctSel.value || undefined) ?? ''
        : 'No trading connection: start a bridge feed, or a feed whose broker account is saved in Tools → Connections.';
    propChk.checked = !!acctSel.value && live.propAccounts().includes(acctSel.value);
    const isProp = (app.feed?.feedKind === 'apex' || propChk.checked) && modeSel.value === 'live-auto';
    propWarn.style.display = isProp ? '' : 'none';
    armBtn.disabled = armed;
    disarmBtn.disabled = !armed;
    modeSel.disabled = armed;
    acctSel.disabled = armed;
    for (const [id, c] of sourceChecks) {
      c.disabled = live.mode !== 'live-auto';
      c.checked = live.sources.has(id);
    }
    const g = live.gate;
    const pos = live.broker?.position;
    const now = Date.now();
    stateBox.innerHTML = '';
    stateBox.append(
      el('div', { text: `Live position: ${pos ? `${pos.side} ${pos.qty} @ ${pos.entry} SL ${pos.stop}${pos.target !== undefined ? ` TP ${pos.target}` : ''} (${pos.tag})` : live.broker ? 'flat' : '—'}` }),
      el('div', { text: `Today: realised ${g.realizedToday.toFixed(2)} · open ${g.unrealized.toFixed(2)} · consecutive losses ${g.consecLosses}` }),
      el('div', { class: g.lockedReason(now) ? 'neg' : 'muted', text: g.lockedReason(now) ? `LOCKED for today: ${g.lockedReason(now)}` : `Trading hours ${g.limits.hoursStart}–${g.limits.hoursEnd} ${g.limits.tz}: ${g.inHours(now) ? 'open' : 'closed'}` }),
    );
    const toolsState = toolsBox.querySelector('div');
    if (toolsState) toolsState.textContent = `Mode: ${modeTxt}${armed ? ` · ${live.account}` : ''}`;
    if (live.audit.entries.length !== auditN) {
      auditN = live.audit.entries.length;
      auditBox.textContent = live.audit.entries
        .slice(-40)
        .reverse()
        .map((e) => `${new Date(e.ts).toLocaleTimeString()} ${e.kind.toUpperCase().padEnd(8)} ${e.text}`)
        .join('\n');
    }
  };
  live.onChange(render);
  const timer = setInterval(() => {
    live.tick();
    render();
  }, 500);
  render();

  return {
    destroy() {
      own?.destroy();
      clearInterval(timer);
      window.removeEventListener('keydown', onKey);
      mo?.disconnect();
      panel.remove();
      badge.remove();
      toolsBox.remove();
    },
  };
}
