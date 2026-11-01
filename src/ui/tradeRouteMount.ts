/**
 * Trade ribbon → "Send orders to": where Buy market / Sell market / Flatten go — Paper (simulated), MetaTrader 5
 * (TradeMaxBridge EA) or Deriv (your API token) — and a Go LIVE mini screen to arm it.
 *
 * Orders always go through the trading connection of the chart's own feed, so the prices you see are the prices you
 * trade: choosing MetaTrader 5 switches the chart to the MT5 bridge feed, choosing Deriv to the Deriv feed. Arming
 * uses the same LiveTrading checks as the Live trading panel (account the platform reports with orders allowed, the
 * account name typed, stop-loss on every order, hard risk limits, kill switch). Every app start is PAPER.
 *
 * Usage (main.ts, after mountLiveTrading): mountTradeRoute({ app });
 */
import type { OrderflowApp } from '../app';
import { isBridgeFeed, type BridgeLink } from '../feeds/bridgeProtocol';
import { hasCredentials } from '../exec/brokers';
import { desktopBrokerTransport } from '../exec/brokers/attach';
import { armLive, routeName } from './liveTradingMount';

type Route = 'paper' | 'mt5' | 'deriv';

const ROUTES: Array<{ id: Route; label: string; feed?: string }> = [
  { id: 'paper', label: 'Paper (simulated)' },
  { id: 'mt5', label: 'MetaTrader 5', feed: 'mt5' },
  { id: 'deriv', label: 'Deriv', feed: 'deriv' },
];

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const CSS = `
.tr-route{display:flex;flex-direction:column;gap:3px;min-width:170px;font-size:12px}
.tr-route select{font-size:12px}
.tr-state{display:flex;align-items:center;gap:5px;color:var(--muted);white-space:nowrap;max-width:230px;overflow:hidden;text-overflow:ellipsis}
.tr-state i{display:inline-block;width:8px;height:8px;border-radius:50%;background:#6b6058;flex:none}
.tr-state i.ok{background:#26a69a}.tr-state i.wait{background:#f2b705}.tr-state i.live{background:#ef5350;box-shadow:0 0 6px #ef5350}
#trLiveBtn.armed{background:#b71c1c;border-color:#ff5252;color:#fff}
.tr-win{padding:10px;font-size:12px;display:flex;flex-direction:column;gap:8px;height:100%;overflow:auto;box-sizing:border-box}
.tr-checks{display:flex;flex-direction:column;gap:3px;padding:8px;border:1px solid var(--border);border-radius:6px;background:rgba(0,0,0,.2)}
.tr-checks div{display:flex;gap:6px}.tr-checks .ok{color:#26a69a}.tr-checks .no{color:#ef5350}.tr-checks .sub{color:var(--muted)}
.tr-form{display:grid;grid-template-columns:110px 1fr;gap:6px 8px;align-items:center}
.tr-form input,.tr-form select{min-width:0}
.tr-warn{background:#3a1010;border:1px solid #ef5350;color:#ffcdd2;padding:6px 8px;border-radius:4px}
.tr-btns{display:flex;gap:6px;flex-wrap:wrap}
.tr-arm{background:#b71c1c;border-color:#ff5252;color:#fff;font-weight:700}
.tr-arm:disabled{opacity:.4;cursor:not-allowed}
.tr-msg{min-height:16px}
`;

export function mountTradeRoute(ctx: { app: OrderflowApp }): { destroy(): void } {
  const { app } = ctx;
  const live = app.live;
  const pane = document.querySelector<HTMLElement>('[data-rpane="tradeR"]');
  const feedSel = document.getElementById('feed') as HTMLSelectElement | null;
  if (!pane || !feedSel || document.getElementById('trRoute')) return { destroy() {} };
  if (!document.getElementById('tr-style')) {
    const st = document.createElement('style');
    st.id = 'tr-style';
    st.textContent = CSS;
    document.head.append(st);
  }

  const link = (): BridgeLink | undefined => (app.feed && isBridgeFeed(app.feed) ? app.feed.bridge : undefined);
  /** The route of the running feed (orders follow the chart's feed). */
  const current = (): Route => (app.feed?.feedKind === 'mt5' ? 'mt5' : app.feed?.feedKind === 'deriv' ? 'deriv' : 'paper');
  let wanted: Route = current();
  let derivKeys: boolean | undefined;
  const checkDerivKeys = async () => {
    const t = desktopBrokerTransport();
    derivKeys = t ? hasCredentials(await t.settings('deriv').catch(() => ({}))) : false;
  };
  void checkDerivKeys();

  // ── Ribbon group (after the Buy / Sell / Flatten group) ──
  const group = document.createElement('div');
  group.className = 'rgroup';
  group.id = 'trRoute';
  group.innerHTML =
    `<div class="rrow"><div class="tr-route"><select id="trRouteSel" title="Where Buy market / Sell market / Flatten go">${ROUTES.map((r) => `<option value="${r.id}">${esc(r.label)}</option>`).join('')}</select>` +
    `<span class="tr-state"><i></i><span class="tr-txt"></span></span></div>` +
    `<button class="rbig" id="trLiveBtn" title="Arm LIVE: real orders on your MT5 / Deriv account"><span>⚡</span>Go LIVE</button></div>` +
    `<div class="rcap">Send orders to</div>`;
  const first = pane.querySelector(':scope > .rgroup');
  if (first) first.after(group);
  else pane.prepend(group);
  const sel = group.querySelector<HTMLSelectElement>('#trRouteSel')!;
  const dotEl = group.querySelector<HTMLElement>('.tr-state i')!;
  const txtEl = group.querySelector<HTMLElement>('.tr-txt')!;
  const liveBtn = group.querySelector<HTMLButtonElement>('#trLiveBtn')!;

  /** Switches the chart to the feed that carries this route's trading connection. */
  const switchFeed = (r: Route) => {
    const kind = ROUTES.find((x) => x.id === r)?.feed;
    if (!kind || app.feed?.feedKind === kind) return;
    if (!Array.from(feedSel.options).some((o) => o.value === kind)) return;
    if (app.feed) document.getElementById('stop')?.click();
    feedSel.value = kind;
    feedSel.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('start')?.click();
  };
  const openPanel = (key: string) => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key } }));
  const openKeys = () => {
    // Deriv token box (Tools → Connections → Trade with your broker) as its own mini screen.
    const box = document.querySelector<HTMLDetailsElement>('#vendorConnections details[data-broker="deriv"]');
    if (!box) return openPanel('tab:toolsTab');
    document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key: 'keys:deriv', title: '🔑 Deriv', el: box } }));
    box.open = true;
    openPanel('keys:deriv');
  };

  sel.addEventListener('change', () => {
    wanted = sel.value as Route;
    if (wanted === 'paper') {
      if (live.armed) live.disarm('Send orders to → Paper');
      return render();
    }
    if (live.armed && wanted !== current()) live.disarm(`Send orders to → ${wanted}`);
    if (wanted === 'deriv') void checkDerivKeys().then(render);
    switchFeed(wanted);
    render();
  });
  liveBtn.addEventListener('click', () => {
    if (live.armed) {
      live.disarm('Trade ribbon');
      return render();
    }
    if (wanted === 'paper') {
      wanted = 'mt5';
      sel.value = 'mt5';
      switchFeed('mt5');
    }
    openPanel('live-arm');
  });

  // ── Go LIVE mini screen ──
  const bodies = new Set<HTMLElement>();
  const checks = (): Array<{ ok: boolean; text: string; fix?: string }> => {
    const r = wanted === 'paper' ? current() : wanted;
    const l = link();
    const accts = l ? [...l.accounts.values()] : [];
    const onFeed = r !== 'paper' && current() === r;
    const out: Array<{ ok: boolean; text: string; fix?: string }> = [];
    if (r === 'mt5') {
      out.push({ ok: onFeed, text: 'Chart on the MetaTrader 5 bridge feed', fix: 'switch' });
      out.push({ ok: onFeed && !!l?.connected, text: 'TradeMaxBridge EA connected (MT5 desktop app)', fix: 'In MT5: attach TradeMaxBridge to a chart of the symbol and allow Algo Trading.' });
      out.push({
        ok: onFeed && accts.some((a) => a.ordersAllowed),
        text: 'EA reports an account with orders allowed',
        fix: accts.length ? `In the EA inputs turn on "Allow order commands from TradeMax"${accts[0]?.reason ? ` (${accts[0].reason})` : ''}.` : 'Waiting for the EA to report the account.',
      });
    } else if (r === 'deriv') {
      out.push({ ok: derivKeys === true, text: 'Deriv API token saved (Trade scope)', fix: 'keys' });
      out.push({ ok: onFeed, text: 'Chart on the Deriv feed (same symbol you trade)', fix: 'switch' });
      out.push({ ok: onFeed && !!l?.connected && l.kind === 'broker', text: 'Deriv trading connection open', fix: derivKeys ? 'Press Connect again after saving the token.' : 'Save the token first.' });
      out.push({ ok: onFeed && accts.some((a) => a.ordersAllowed), text: 'Deriv reports the account with trading allowed', fix: 'Use a token with the Trade scope (demo account first).' });
    }
    return out;
  };
  const renderWin = (body: HTMLElement) => {
    const l = link();
    const accts = l ? [...l.accounts.values()] : [];
    const list = checks();
    const ready = list.length > 0 && list.every((c) => c.ok);
    const r = wanted === 'paper' ? current() : wanted;
    // Keep what the user picked / typed: the window re-renders whenever the bridge reports an account update.
    const prev = body.querySelector<HTMLSelectElement>('[data-tr="acct"]')?.value;
    const prevMode = body.querySelector<HTMLSelectElement>('[data-tr="mode"]')?.value;
    const prevTyped = body.querySelector<HTMLInputElement>('[data-tr="typed"]');
    const typedVal = prevTyped?.value ?? '';
    const typedFocus = !!prevTyped && document.activeElement === prevTyped;
    body.innerHTML = `<div class="tr-win">
      <div class="tr-form"><span>Send orders to</span><select data-tr="route">${ROUTES.filter((x) => x.id !== 'paper').map((x) => `<option value="${x.id}"${x.id === r ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}</select></div>
      <div class="tr-checks">${
        list.length
          ? list
              .map(
                (c) =>
                  `<div><span class="${c.ok ? 'ok' : 'no'}">${c.ok ? '✔' : '✖'}</span><span>${esc(c.text)}${
                    c.ok ? '' : c.fix === 'switch' ? ' <button data-tr="switch">Switch the chart</button>' : c.fix === 'keys' ? ' <button data-tr="keys">🔑 Enter token</button>' : c.fix ? `<br><span class="sub">${esc(c.fix)}</span>` : ''
                  }</span></div>`,
              )
              .join('')
          : '<div class="sub">Choose MetaTrader 5 or Deriv.</div>'
      }</div>
      ${
        live.armed
          ? `<div class="tr-warn"><b>LIVE</b> — ${esc(live.mode === 'live-auto' ? 'MANUAL + AUTO' : 'MANUAL')} orders go to <b>${esc(routeName(app))} · ${esc(live.account ?? '')}</b>. Buy / Sell market send real orders with a stop-loss; Flatten closes the real position.</div>
             <div class="tr-btns"><button data-tr="disarm">■ Back to PAPER</button><button data-tr="kill" class="tr-arm">FLATTEN ALL + DISARM</button><button data-tr="panel">Risk limits & audit…</button></div>`
          : `<div class="tr-form">
               <span>Account</span><select data-tr="acct">${accts.length ? accts.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}${a.demo === true ? ' (demo)' : a.demo === false ? ' (REAL MONEY)' : ''}${a.ordersAllowed ? '' : ' — orders off'}</option>`).join('') : '<option value="">(no account reported yet)</option>'}</select>
               <span>Mode</span><select data-tr="mode"><option value="live-manual">LIVE MANUAL — my clicks only</option><option value="live-auto">LIVE AUTO — also enabled strategies</option></select>
               <span>Account #</span><input data-tr="typed" placeholder="${esc(accts.find((x) => x.id === prev)?.id ?? accts[0]?.id ?? 'account number')}" autocomplete="off" spellcheck="false">
             </div>
             <div class="tr-warn">Real money. Start on a <b>demo</b> account. Every order carries the bracket's stop-loss; daily-loss and size limits apply; Ctrl+Shift+K flattens everything.</div>
             <div class="tr-btns"><button data-tr="arm" class="tr-arm"${ready ? '' : ' disabled'}>⚡ Arm LIVE</button><button data-tr="panel">Risk limits & audit…</button></div>`
      }
      <div class="tr-msg"></div>
    </div>`;
    const a = body.querySelector<HTMLSelectElement>('[data-tr="acct"]');
    if (a && prev && accts.some((x) => x.id === prev)) a.value = prev;
    const m = body.querySelector<HTMLSelectElement>('[data-tr="mode"]');
    if (m && prevMode) m.value = prevMode;
    const ty = body.querySelector<HTMLInputElement>('[data-tr="typed"]');
    if (ty && !live.armed) {
      ty.value = typedVal;
      if (typedFocus) ty.focus();
    }
  };
  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const body = e.currentTarget as HTMLElement;
    const act = t.closest<HTMLElement>('[data-tr]')?.dataset.tr;
    const msg = (s: string) => {
      const m = body.querySelector('.tr-msg');
      if (m) m.textContent = s;
    };
    if (e.type === 'change' && act === 'route') {
      sel.value = (t as HTMLSelectElement).value;
      sel.dispatchEvent(new Event('change'));
      return;
    }
    if (e.type !== 'click') return;
    if (act === 'switch') switchFeed(wanted === 'paper' ? current() : wanted);
    else if (act === 'keys') openKeys();
    else if (act === 'panel') openPanel('tab:tradeTab');
    else if (act === 'disarm') live.disarm('Go LIVE window');
    else if (act === 'kill') live.kill('Go LIVE window');
    else if (act === 'arm') {
      const account = body.querySelector<HTMLSelectElement>('[data-tr="acct"]')?.value ?? '';
      const mode = (body.querySelector<HTMLSelectElement>('[data-tr="mode"]')?.value ?? 'live-manual') as 'live-manual' | 'live-auto';
      const typed = body.querySelector<HTMLInputElement>('[data-tr="typed"]')?.value ?? '';
      const r = armLive(app, { mode, account, typed });
      if (!r.ok) return msg(`Not armed: ${r.reason}`);
    } else return;
    render();
  };
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'live-arm',
        title: '⚡ Go LIVE — MT5 / Deriv',
        build: (body: HTMLElement) => {
          bodies.add(body);
          renderWin(body);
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

  // ── State ──
  let sig = '';
  function render(): void {
    const cur = current();
    if (document.activeElement !== sel) sel.value = live.armed ? cur : wanted;
    const l = link();
    const accts = l ? [...l.accounts.values()] : [];
    let cls = '';
    let text: string;
    if (live.armed) {
      cls = 'live';
      text = `LIVE → ${routeName(app)} · ${live.account}`;
    } else if (wanted === 'paper') text = 'Simulated fills — no real orders';
    else if (cur !== wanted) {
      cls = 'wait';
      text = `Switching the chart to ${wanted === 'mt5' ? 'MT5' : 'Deriv'}…`;
    } else if (!l?.connected) {
      cls = 'wait';
      text = wanted === 'mt5' ? 'Waiting for the MT5 EA…' : derivKeys === false ? 'Deriv token not saved — 🔑' : 'Connecting to Deriv…';
    } else {
      cls = 'ok';
      text = `${accts.length ? accts.map((a) => a.name).join(', ') : 'connected'} · PAPER until armed`;
    }
    dotEl.className = cls;
    txtEl.textContent = text;
    group.title = text;
    liveBtn.classList.toggle('armed', live.armed);
    liveBtn.innerHTML = live.armed ? '<span>■</span>Disarm' : '<span>⚡</span>Go LIVE';
    // Re-render the window only when something it shows changed (keeps the typed confirmation).
    const s = `${live.armed}|${live.mode}|${wanted}|${cur}|${!!l?.connected}|${derivKeys}|${accts.map((a) => `${a.id}:${a.ordersAllowed}`).join(',')}`;
    if (s !== sig) {
      sig = s;
      for (const b of bodies) renderWin(b);
    }
  }
  live.onChange(render);
  const timer = setInterval(render, 700);
  render();

  return {
    destroy() {
      clearInterval(timer);
      group.remove();
    },
  };
}
