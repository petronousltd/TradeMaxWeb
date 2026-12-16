/**
 * Trade tab → "Your Alpaca account" (web version): the signed-in user's OWN Alpaca trading account.
 *
 *  - Keys: PAPER and REAL-MONEY keys in separate slots (server/userBroker.ts keeps them per user, encrypted; the admin
 *    can also set them up on the Users page). Real money needs "Allow real-money orders" confirmed by typing REAL MONEY.
 *  - Active account switch (paper / real money). The chart's Alpaca feed trades the active account after Start, and
 *    LIVE MANUAL / LIVE AUTO (incl. the Report's ⚡ Auto-trade) arm on it through the Live trading panel above — with
 *    every existing gate: typed account name, stop-loss on every order, hard risk limits, audit log, kill switch.
 *  - Account, positions and open orders (refresh, cancel, close).
 *  - Manual order ticket: any Alpaca stock / ETF (crypto: market / limit / stop-limit), market / limit / stop /
 *    stop-limit, optional stop-loss / take-profit (OTO / bracket). "Preview" shows the exact order JSON without sending
 *    (as the Alpaca CLI's --dry-run); "Send" asks for confirmation naming PAPER or REAL MONEY and writes the audit log.
 */
import type { OrderflowApp } from '../app';
import { userBrokerApi } from '../exec/brokers/attach';
import type { BrokerResponse } from '../exec/brokers/types';

interface View {
  environment: 'paper' | 'live';
  liveEnabled: boolean;
  paper: { set: boolean; hint?: string };
  live: { set: boolean; hint?: string };
}
type Json = Record<string, unknown>;

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const n = (x: unknown) => (typeof x === 'number' ? x : typeof x === 'string' && x !== '' ? Number(x) : NaN);
const money = (x: unknown) => (Number.isFinite(n(x)) ? `$${n(x).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '–');
const parse = (r: BrokerResponse): unknown => {
  try {
    return JSON.parse(r.body);
  } catch {
    return undefined;
  }
};
const errOf = (r: BrokerResponse) => {
  const j = parse(r) as Json | undefined;
  return r.status ? `HTTP ${r.status}${j && typeof j.message === 'string' ? `: ${j.message}` : ''}` : r.body || 'not sent';
};
const price = (p: number) => (p >= 1 ? p.toFixed(2) : p.toFixed(4));

export interface Ticket {
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  type: 'market' | 'limit' | 'stop' | 'stop_limit';
  limit?: number;
  stop?: number;
  tif: 'day' | 'gtc';
  sl?: number;
  tp?: number;
}

/** The Alpaca POST /v2/orders body for a ticket, or a reason it cannot be sent (exported for tests). */
export function ticketOrder(t: Ticket, now = Date.now()): { body: Json } | { error: string } {
  const sym = t.symbol.trim().toUpperCase();
  if (!/^[A-Z0-9.]{1,12}(\/[A-Z]{3,5})?$/.test(sym)) return { error: 'enter a symbol (e.g. AAPL, SPY, BTC/USD)' };
  const crypto = sym.includes('/');
  if (!(t.qty > 0)) return { error: 'quantity must be above 0' };
  const bracket = t.sl !== undefined || t.tp !== undefined;
  if (!crypto && bracket && !Number.isInteger(t.qty)) return { error: 'a stop-loss / take-profit order needs whole shares' };
  if ((t.type === 'limit' || t.type === 'stop_limit') && !(t.limit && t.limit > 0)) return { error: 'enter the limit price' };
  if ((t.type === 'stop' || t.type === 'stop_limit') && !(t.stop && t.stop > 0)) return { error: 'enter the stop (trigger) price' };
  if (crypto && (t.type === 'stop' || bracket)) return { error: 'Alpaca crypto takes market, limit and stop-limit orders only, without a stop-loss / take-profit' };
  const ref = t.type === 'limit' || t.type === 'stop_limit' ? t.limit : t.type === 'stop' ? t.stop : undefined;
  if (t.sl !== undefined && ref !== undefined && (t.side === 'buy' ? t.sl >= ref : t.sl <= ref)) return { error: `the stop-loss must be ${t.side === 'buy' ? 'below' : 'above'} the entry price` };
  if (t.tp !== undefined && ref !== undefined && (t.side === 'buy' ? t.tp <= ref : t.tp >= ref)) return { error: `the take-profit must be ${t.side === 'buy' ? 'above' : 'below'} the entry price` };
  if (t.sl !== undefined && t.tp !== undefined && (t.side === 'buy' ? t.sl >= t.tp : t.sl <= t.tp)) return { error: 'the stop-loss and take-profit are on the wrong sides' };
  const body: Json = { symbol: sym, qty: String(t.qty), side: t.side, type: t.type, time_in_force: crypto ? 'gtc' : t.tif, client_order_id: `tm-manual-${now.toString(36)}` };
  if (t.limit && (t.type === 'limit' || t.type === 'stop_limit')) body.limit_price = price(t.limit);
  if (t.stop && (t.type === 'stop' || t.type === 'stop_limit')) body.stop_price = price(t.stop);
  if (bracket) {
    body.order_class = t.sl !== undefined && t.tp !== undefined ? 'bracket' : 'oto';
    if (t.tp !== undefined) body.take_profit = { limit_price: price(t.tp) };
    if (t.sl !== undefined) body.stop_loss = { stop_price: price(t.sl) };
  }
  return { body };
}

const CSS = `
.aa{border:1px solid #2f3b4c;border-radius:6px;padding:8px;margin-bottom:10px;font-size:12px}
.aa.live{border-color:#d32f2f;box-shadow:0 0 0 1px #d32f2f inset}
.aa h4{margin:0 0 6px}
.aa .row{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin:5px 0}
.aa input[type=text],.aa input[type=password]{min-width:150px;flex:1}
.aa input[type=number]{width:90px}
.aa .paper{color:#69f0ae;font-weight:700}.aa .live{color:#ff5252;font-weight:700}
.aa small,.aa .mut{color:var(--muted,#8a93a6)}
.aa table{width:100%;border-collapse:collapse;margin:4px 0}.aa td,.aa th{padding:2px 4px;text-align:left;border-bottom:1px solid rgba(255,255,255,.06)}
.aa .up{color:#26a69a}.aa .dn{color:#ef5350}
.aa pre{max-height:140px;overflow:auto;background:rgba(0,0,0,.3);padding:6px;border-radius:4px;font-size:11px;white-space:pre-wrap}
.aa .msg{min-height:16px}.aa .msg.bad{color:#ff8a80}.aa .msg.ok{color:#69f0ae}
.aa details{margin:6px 0}
`;

export function mountAlpacaAccount(app: OrderflowApp, after: Element): { destroy(): void } {
  const api = userBrokerApi();
  if (!api || document.getElementById('alpacaAccount')) return { destroy() {} };
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  const box = document.createElement('div');
  box.id = 'alpacaAccount';
  box.className = 'aa';
  after.after(box);

  let view: View | undefined;
  let acct: Json | undefined;
  let positions: Json[] = [];
  let orders: Json[] = [];
  let msg = { text: '', kind: '' };
  let preview = '';

  const say = (text: string, kind: '' | 'ok' | 'bad' = '') => {
    msg = { text, kind };
    const m = box.querySelector('.msg');
    if (m) (m.textContent = text), (m.className = `msg ${kind}`);
  };
  const clean = (e: unknown) => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const req = (method: 'GET' | 'POST' | 'DELETE', path: string, o: { query?: Record<string, string | number | boolean>; body?: Json } = {}) =>
    api.request('alpaca', { method, path, query: o.query, body: o.body }).catch((e: unknown) => ({ status: 0, body: clean(e) }));
  const envName = () => (view?.environment === 'live' ? 'REAL MONEY' : 'PAPER');
  const audit = (text: string) => {
    app.live.audit.add(Date.now(), 'order', `[Alpaca ${envName()}] ${text}`);
    app.pushEvent({ ts: Date.now(), level: 'warn', text: `[Alpaca ${envName()}] ${text}` });
  };

  const refresh = async () => {
    try {
      view = (await api.settings('alpaca')) as unknown as View;
    } catch (e) {
      say(clean(e), 'bad');
      return render();
    }
    if (view[view.environment].set) {
      const [a, p, o] = await Promise.all([req('GET', '/v2/account'), req('GET', '/v2/positions'), req('GET', '/v2/orders', { query: { status: 'open', nested: true, limit: 100 } })]);
      acct = a.status === 200 ? (parse(a) as Json) : undefined;
      const pj = parse(p);
      const oj = parse(o);
      positions = p.status === 200 && Array.isArray(pj) ? (pj as Json[]) : [];
      orders = o.status === 200 && Array.isArray(oj) ? (oj as Json[]) : [];
      if (a.status !== 200) msg = { text: `account: ${errOf(a)}`, kind: 'bad' };
    } else {
      acct = undefined;
      positions = [];
      orders = [];
    }
    render();
  };

  const slot = (env: 'paper' | 'live') => {
    const s = view?.[env];
    return `<div class="row"><b class="${env}">${env === 'paper' ? 'PAPER' : 'REAL MONEY'}</b><small>${env === 'paper' ? 'fake money · key id starts with PK' : 'live account · key id starts with AK'} · ${s?.set ? `saved ${esc(s.hint)}` : 'not set'}</small></div>
<div class="row"><input type="text" data-k="${env}-id" placeholder="API key id" autocomplete="off" spellcheck="false"><input type="password" data-k="${env}-secret" placeholder="Secret key" autocomplete="new-password"><button data-a="save" data-env="${env}">Save</button>${s?.set ? `<button data-a="clear" data-env="${env}">Remove</button>` : ''}</div>`;
  };

  const render = () => {
    const v = view;
    const live = v?.environment === 'live';
    box.classList.toggle('live', !!live);
    const sym = app.feed?.feedKind === 'alpaca' ? app.feed.symbol : '';
    const posHtml = positions.length
      ? `<table><tr><th>Position</th><th>Qty</th><th>Avg</th><th>P&amp;L</th><th></th></tr>${positions
          .map((p) => `<tr><td>${esc(p.symbol)}</td><td>${esc(p.qty)}</td><td>${esc(p.avg_entry_price)}</td><td class="${n(p.unrealized_pl) >= 0 ? 'up' : 'dn'}">${money(p.unrealized_pl)}</td><td><button data-a="close" data-sym="${esc(p.symbol)}">Close</button></td></tr>`)
          .join('')}</table>`
      : acct
        ? '<div class="mut">No positions.</div>'
        : '';
    const ordHtml = orders.length
      ? `<table><tr><th>Open order</th><th>Side</th><th>Qty</th><th>Type</th><th>Price</th><th></th></tr>${orders
          .map((o) => `<tr><td>${esc(o.symbol)}</td><td>${esc(o.side)}</td><td>${esc(o.qty)}</td><td>${esc(o.type)}${o.order_class && o.order_class !== 'simple' ? ` · ${esc(o.order_class)}` : ''}</td><td>${esc(o.limit_price ?? o.stop_price ?? 'mkt')}</td><td><button data-a="cancel" data-id="${esc(o.id)}">Cancel</button></td></tr>`)
          .join('')}</table>`
      : '';
    const ticketHtml =
      v && v[v.environment].set
        ? `<details open><summary><b>Manual order</b> → ${live ? '<span class="live">REAL MONEY</span>' : '<span class="paper">PAPER</span>'}</summary>
<div class="row"><input type="text" data-k="sym" placeholder="Symbol" value="${esc(sym)}" style="min-width:90px;flex:0"><select data-k="side"><option value="buy">Buy</option><option value="sell">Sell</option></select>
<input type="number" data-k="qty" min="0" step="any" value="1" title="Quantity (shares; crypto may be fractional)"><select data-k="type"><option value="market">Market</option><option value="limit">Limit</option><option value="stop">Stop</option><option value="stop_limit">Stop-limit</option></select>
<select data-k="tif"><option value="day">Day</option><option value="gtc">GTC</option></select></div>
<div class="row"><label>Limit <input type="number" data-k="limit" step="any"></label><label>Stop <input type="number" data-k="stop" step="any"></label><label>Stop-loss <input type="number" data-k="sl" step="any"></label><label>Take-profit <input type="number" data-k="tp" step="any"></label></div>
<div class="row"><button data-a="preview">Preview (dry run)</button><button data-a="send">Send ${live ? 'REAL-MONEY' : 'paper'} order</button></div>
${preview ? `<pre>${esc(preview)}</pre>` : ''}
<small>Orders here go straight to your Alpaca account. Chart orders and auto-trading use the Live trading panel above (Alpaca feed → Start → arm LIVE MANUAL / LIVE AUTO), with its stop-loss and risk limits.</small></details>`
        : '<div class="mut">Save the keys of the active account to trade.</div>';
    box.innerHTML = `<h4>Your Alpaca account <small>only you can trade it · ${v ? (live ? '<span class="live">REAL MONEY active</span>' : '<span class="paper">PAPER active</span>') : 'loading…'}</small></h4>
<div class="msg ${msg.kind}">${esc(msg.text)}</div>
${
  v
    ? `<div class="row">Account: <select data-k="active"><option value="paper"${!live ? ' selected' : ''}>Paper (fake money)</option><option value="live"${live ? ' selected' : ''}${v.live.set && v.liveEnabled ? '' : ' disabled'}>Real money</option></select>
<label><input type="checkbox" data-k="liveEnabled"${v.liveEnabled ? ' checked' : ''}${v.live.set ? '' : ' disabled'}> Allow real-money orders</label><button data-a="refresh" title="Reload account, positions and orders">⟳</button></div>
<details${v.paper.set || v.live.set ? '' : ' open'}><summary>API keys (paper and real money kept apart)</summary>${slot('paper')}${slot('live')}<small>Alpaca dashboard → API keys. Keys are encrypted on the server and cannot be read back. Your admin can also set them up for you.</small></details>
${acct ? `<div class="row">Equity <b>${money(acct.equity)}</b> · cash ${money(acct.cash)} · buying power ${money(acct.buying_power)} · ${esc(acct.status)}${acct.pattern_day_trader ? ' · <span class="dn">PDT</span>' : ''}${acct.trading_blocked ? ' · <span class="dn">trading blocked</span>' : ''}</div>` : ''}
${posHtml}${ordHtml}${ticketHtml}`
    : ''
}`;
  };

  const ticket = (): Ticket => {
    const q = (k: string) => box.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-k="${k}"]`)?.value.trim() ?? '';
    const num = (k: string) => (q(k) === '' ? undefined : Number(q(k)));
    return { symbol: q('sym'), side: q('side') === 'sell' ? 'sell' : 'buy', qty: Number(q('qty')), type: (q('type') || 'market') as Ticket['type'], limit: num('limit'), stop: num('stop'), tif: q('tif') === 'gtc' ? 'gtc' : 'day', sl: num('sl'), tp: num('tp') };
  };

  const save = async (patch: Json, done: string) => {
    try {
      view = (await api.save('alpaca', patch)) as unknown as View;
      // The running Alpaca feed trades the account it started with: a switch needs a fresh Start.
      msg = { text: 'active' in patch && app.feed?.feedKind === 'alpaca' ? `${done} Press Start on the Alpaca feed to trade it from the chart.` : done, kind: 'ok' };
    } catch (e) {
      msg = { text: clean(e), kind: 'bad' };
    }
    await refresh();
  };

  const onClick = async (e: Event) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('[data-a]');
    if (!a) return;
    const act = a.dataset.a;
    if (act === 'refresh') return void refresh();
    if (act === 'save' || act === 'clear') {
      const env = a.dataset.env === 'live' ? 'live' : 'paper';
      if (act === 'clear') {
        if (!confirm(`Remove your ${env === 'live' ? 'REAL-MONEY' : 'paper'} Alpaca keys?`)) return;
        return void save({ [env]: null }, `${env === 'live' ? 'Real-money' : 'Paper'} keys removed.`);
      }
      const id = box.querySelector<HTMLInputElement>(`[data-k="${env}-id"]`)?.value.trim() ?? '';
      const secret = box.querySelector<HTMLInputElement>(`[data-k="${env}-secret"]`)?.value.trim() ?? '';
      if (!id || !secret) return say('Enter both the API key id and the secret key.', 'bad');
      return void save({ [env]: { keyId: id, secretKey: secret } }, `${env === 'live' ? 'Real-money' : 'Paper'} keys saved.`);
    }
    if (act === 'preview' || act === 'send') {
      const r = ticketOrder(ticket());
      if ('error' in r) return say(r.error, 'bad');
      const b = r.body;
      if (act === 'preview') {
        preview = `POST /v2/orders  (${envName()} account)\n${JSON.stringify(b, null, 2)}`;
        msg = { text: 'Preview only — nothing was sent.', kind: 'ok' };
        return render();
      }
      const what = `${String(b.side).toUpperCase()} ${String(b.qty)} ${String(b.symbol)} ${String(b.type)}${b.limit_price ? ` @ ${String(b.limit_price)}` : ''}${b.stop_price ? ` stop ${String(b.stop_price)}` : ''}${b.stop_loss ? ` · SL ${String((b.stop_loss as Json).stop_price)}` : ''}${b.take_profit ? ` · TP ${String((b.take_profit as Json).limit_price)}` : ''}`;
      if (!confirm(`Send this order to your Alpaca ${envName()} account?\n\n${what}${view?.environment === 'live' ? '\n\nThis uses REAL MONEY.' : ''}`)) return;
      audit(`manual order sent: ${what}`);
      const res = await req('POST', '/v2/orders', { body: b });
      if (res.status === 200) {
        const o = parse(res) as Json | undefined;
        audit(`accepted: ${what} · ${String(o?.status ?? '')} · id ${String(o?.id ?? '')}`);
        msg = { text: `Order accepted (${String(o?.status ?? 'new')}).`, kind: 'ok' };
      } else {
        audit(`rejected: ${what} · ${errOf(res)}`);
        msg = { text: `Rejected: ${errOf(res)}`, kind: 'bad' };
      }
      preview = '';
      return void refresh();
    }
    if (act === 'cancel' && a.dataset.id) {
      if (!confirm('Cancel this open order?')) return;
      const r = await req('DELETE', `/v2/orders/${a.dataset.id}`);
      const ok = r.status === 204 || r.status === 200;
      audit(`cancel order ${a.dataset.id}: ${ok ? 'done' : errOf(r)}`);
      msg = { text: ok ? 'Order cancelled.' : errOf(r), kind: ok ? 'ok' : 'bad' };
      return void refresh();
    }
    if (act === 'close' && a.dataset.sym) {
      if (!confirm(`Close your whole ${a.dataset.sym} position at market (${envName()})?\n\nIf Alpaca refuses because its stop / target orders hold the shares, cancel those first.`)) return;
      const r = await req('DELETE', `/v2/positions/${a.dataset.sym.replace('/', '')}`);
      const ok = r.status === 200 || r.status === 207;
      audit(`close position ${a.dataset.sym}: ${ok ? 'sent' : errOf(r)}`);
      msg = { text: ok ? 'Close order sent.' : errOf(r), kind: ok ? 'ok' : 'bad' };
      return void refresh();
    }
  };
  const onChange = (e: Event) => {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    if (t.dataset.k === 'active') {
      if (app.live.armed) {
        t.value = view?.environment ?? 'paper';
        return say('Disarm LIVE first (Live trading panel) before switching accounts.', 'bad');
      }
      return void save({ active: t.value }, `Active account: ${t.value === 'live' ? 'REAL MONEY' : 'paper'}.`);
    }
    if (t.dataset.k === 'liveEnabled') {
      const box2 = t as HTMLInputElement;
      if (!box2.checked) {
        if (app.live.armed && view?.environment === 'live') {
          box2.checked = true;
          return say('Disarm LIVE first (Live trading panel).', 'bad');
        }
        return void save({ liveEnabled: false, active: 'paper' }, 'Real-money orders turned off — back to paper.');
      }
      const typed = prompt('Allow REAL-MONEY orders on your Alpaca live account?\n\nOrders there move real money and can lose it. Type REAL MONEY to confirm.');
      if (typed !== 'REAL MONEY') return void (box2.checked = false);
      return void save({ liveEnabled: true, confirm: 'REAL MONEY' }, 'Real-money orders allowed. Pick "Real money" as the account to use them.');
    }
  };
  const click = (e: Event) => void onClick(e);
  box.addEventListener('click', click);
  box.addEventListener('change', onChange);
  render();
  void refresh();
  return {
    destroy: () => {
      box.removeEventListener('click', click);
      box.removeEventListener('change', onChange);
      box.remove();
      st.remove();
    },
  };
}
