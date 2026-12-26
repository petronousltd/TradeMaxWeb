/**
 * Perps trade panel (inside the 📉 Perps window): real long / short orders on the user's own Hyperliquid account
 * (src/perps/hlClient.ts). Testnet by default; mainnet needs "REAL MONEY" typed and passes the market checks.
 * The wallet signs approve-key and withdraw; a trade-only key in this browser signs orders. Nothing goes via the server.
 * Usage: const stop = mountPerpsTrade(host, statusOf) where statusOf(coin) is the phase-1 status on mainnet.
 */
import { discoverEvm, evmConnect, type EvmWallet } from '../coin/wallet';
import {
  account,
  agentSlot,
  APP,
  approveAgent,
  assets,
  audit,
  buildOrder,
  cancelAction,
  checkOrder,
  closeAction,
  estLiqPx,
  leverageAction,
  LIVE_CONFIRM,
  loadAudit,
  loadSettings,
  mids,
  openOrders,
  saveSettings,
  sendL1,
  withdraw,
  type Account,
  type AssetMeta,
  type OpenOrder,
  type Ticket,
} from '../perps/hlClient';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const usd = (v: number) => (Number.isFinite(v) ? `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString(undefined, { maximumFractionDigits: 2 })}` : '–');
const px = (v: number) => (!Number.isFinite(v) ? '–' : v >= 1000 ? v.toLocaleString(undefined, { maximumFractionDigits: 1 }) : v >= 1 ? v.toFixed(4) : v.toPrecision(4));
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function mountPerpsTrade(host: HTMLElement, statusOf: (coin: string) => string | undefined): () => void {
  const S = loadSettings();
  let wallet: EvmWallet | undefined;
  let user = '';
  let meta = new Map<string, AssetMeta>();
  let mid: Record<string, number> = {};
  let acct: Account | undefined;
  let orders: OpenOrder[] = [];
  let side: 'long' | 'short' = 'long';
  let msg = '';
  let alive = true;
  let busy = false;
  const agent = () => (user ? S.agents[agentSlot(S.net, user)] : undefined);
  const typing = () => {
    const a = document.activeElement;
    return !!a && host.contains(a) && (a.tagName === 'INPUT' || a.tagName === 'SELECT');
  };

  const say = (m: string) => {
    msg = m;
    paint();
  };
  const fail = (e: unknown) => say(`⚠ ${e instanceof Error ? e.message : String(e)}`);

  const loadAccount = async () => {
    if (!user) return;
    const [net, u] = [S.net, user];
    const r = await Promise.all([account(net, u), openOrders(net, u)]);
    if (net === S.net && u === user) [acct, orders] = r; // a late answer for the other network is dropped
  };
  const refresh = async () => {
    if (busy || !alive) return;
    try {
      const net = S.net;
      const r = await Promise.all([assets(net), mids(net)]);
      if (net !== S.net) return;
      [meta, mid] = r;
      await loadAccount();
    } catch (e) {
      msg = `⚠ ${e instanceof Error ? e.message : String(e)}`;
    }
    if (!typing()) paint();
  };

  const val = (k: string) => (host.querySelector(`[data-t="${k}"]`) as HTMLInputElement | null)?.value;
  const ticket = (): Ticket => {
    const n = (k: string) => (val(k) ? Number(val(k)) : undefined);
    return { coin: val('coin') ?? '', isLong: side === 'long', usd: n('usd') ?? 0, lev: n('lev') ?? 1, kind: val('kind') === 'limit' ? 'limit' : 'market', limitPx: n('limitPx'), slip: 0.01, slPct: n('sl'), tpPct: n('tp'), reduceOnly: false };
  };
  const preview = (): { text: string; ok: boolean } => {
    const t = ticket();
    const m = meta.get(t.coin);
    const problems = checkOrder(t, { net: S.net, settings: S, meta: m, mid: mid[t.coin] ?? NaN, status: statusOf(t.coin) });
    if (problems.length || !m) return { text: `✘ ${problems.join(' · ')}`, ok: false };
    const o = buildOrder(t, m, mid[t.coin]);
    const liq = estLiqPx(o.px, t.isLong, t.lev, m.maxLeverage);
    return {
      text: `${t.isLong ? 'LONG' : 'SHORT'} ${o.sz} ${t.coin} ${t.kind === 'market' ? `market (≤ ${px(o.px)})` : `@ ${px(o.px)}`} · ${usd(o.sz * o.px)} · ${t.lev}× isolated · margin ≈ ${usd((o.sz * o.px) / t.lev)} · liq ≈ ${px(liq)}${t.slPct ? ` · SL −${t.slPct}%` : ''}${t.tpPct ? ` · TP +${t.tpPct}%` : ''}`,
      ok: true,
    };
  };
  const repreview = () => {
    const p = host.querySelector('.ptr-prev');
    if (p) p.textContent = preview().text;
  };

  const act = async (what: string, fn: () => Promise<void>) => {
    if (busy) return;
    busy = true;
    say(`${what}…`);
    try {
      await fn();
      await loadAccount().catch(() => undefined);
    } catch (e) {
      // Show what is really open now, whatever went wrong half-way.
      await loadAccount().catch(() => undefined);
      busy = false;
      if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) return say('⚠ No answer from Hyperliquid: the order may or may not have gone through. Check positions and orders here before sending again.');
      return fail(e);
    }
    busy = false;
    paint();
  };

  /** Sends one action per item; one failure never stops the rest. Throws at the end naming what failed. */
  const each = async <T extends { coin: string }>(items: T[], kind: 'close' | 'cancel', label: (x: T) => string, make: (x: T, m: AssetMeta) => Parameters<typeof sendL1>[2]) => {
    const ag = agent();
    const net = S.net;
    if (!ag) throw new Error('No trade key');
    const bad: string[] = [];
    for (const x of items) {
      try {
        const m = meta.get(x.coin);
        if (!m) throw new Error('market data not loaded');
        await sendL1(net, ag, make(x, m));
        audit({ net, kind, text: label(x), ok: true });
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        audit({ net, kind, text: `${label(x)} → ${why}`, ok: false });
        bad.push(`${x.coin}: ${why}`);
      }
    }
    if (bad.length) throw new Error(`${items.length - bad.length} of ${items.length} done. Failed: ${bad.join(' · ')}`);
  };

  const paint = () => {
    if (!alive) return;
    const ag = agent();
    const live = S.net === 'mainnet';
    const coins = [...meta.keys()].filter((c) => !live || statusOf(c) === 'eligible').sort();
    const keep = (k: string, d: string) => esc(val(k) ?? d);
    const sel = val('coin') && coins.includes(val('coin')!) ? val('coin')! : coins.includes('BTC') ? 'BTC' : coins[0] ?? '';
    const pos = acct?.positions ?? [];
    host.innerHTML = `<div class="ptr ${live ? 'ptr-live' : ''}">
      <div class="ptr-row"><b>Trade</b>
        <select data-a="net"><option value="testnet"${live ? '' : ' selected'}>Testnet (practice)</option><option value="mainnet"${live ? ' selected' : ''}>Mainnet (real money)</option></select>
        ${user ? `<span class="ptr-ok">👛 ${esc(short(user))}</span>` : '<button data-a="connect">Connect wallet</button>'}
        ${user && !ag ? '<button data-a="approve" title="Your wallet signs once: a trade-only key in this browser may place orders. It cannot withdraw.">Approve trade key</button>' : ''}
        ${ag ? `<span class="ptr-dim" title="Trade-only key ${esc(ag.address)}">🔑 ${esc(short(ag.address))}</span><button data-a="forget" title="Delete the key here (revoke it on Hyperliquid → API too)">Forget key</button>` : ''}
        ${live ? `<label class="ptr-arm"><input type="checkbox" data-a="arm"${S.armedMainnet ? ' checked' : ''}> real money armed</label>` : ''}
        <label>Max $ <input data-a="max" type="number" min="1" step="10" value="${S.maxNotionalUsd}"></label>
        <label>Max lev <input data-a="maxlev" type="number" min="1" max="50" step="1" value="${S.maxLev}"></label>
        <a href="${APP[S.net]}" target="_blank" rel="noopener noreferrer">Hyperliquid ↗</a>
      </div>
      ${acct ? `<div class="ptr-row">Value <b>${usd(acct.accountValue)}</b> · Withdrawable <b>${usd(acct.withdrawable)}</b> · Margin ${usd(acct.marginUsed)}
        <input data-a="wamt" type="number" min="0" step="1" placeholder="$" style="width:70px"><button data-a="withdraw" title="To your connected wallet only. Your wallet signs.">Withdraw</button>
        ${!live ? `<a class="ptr-dim" href="${APP.testnet}/drip" target="_blank" rel="noopener noreferrer">test USDC ↗</a>` : ''}</div>` : ''}
      ${ag && coins.length ? `<div class="ptr-row ptr-ticket">
        <select data-t="coin">${coins.map((c) => `<option${c === sel ? ' selected' : ''}>${esc(c)}</option>`).join('')}</select>
        <span class="ptr-side"><button data-a="long" class="${side === 'long' ? 'on' : ''}">Long</button><button data-a="short" class="${side === 'short' ? 'on' : ''}">Short</button></span>
        <label>$ <input data-t="usd" type="number" min="1" step="5" value="${keep('usd', '20')}"></label>
        <label>Lev <input data-t="lev" type="number" min="1" step="1" value="${keep('lev', '2')}"></label>
        <select data-t="kind"><option value="market"${val('kind') === 'limit' ? '' : ' selected'}>Market</option><option value="limit"${val('kind') === 'limit' ? ' selected' : ''}>Limit</option></select>
        <label>Px <input data-t="limitPx" type="number" step="any" value="${keep('limitPx', '')}" placeholder="${esc(px(mid[sel] ?? NaN))}"></label>
        <label>SL % <input data-t="sl" type="number" min="0" step="0.5" value="${keep('sl', '3')}"></label>
        <label>TP % <input data-t="tp" type="number" min="0" step="0.5" value="${keep('tp', '')}"></label>
        <button data-a="send" class="ptr-send">${live ? 'Send REAL order' : 'Send test order'}</button>
      </div><div class="ptr-prev"></div>` : ''}
      ${pos.length ? `<table class="ptr-t"><thead><tr><th>Position</th><th>Size</th><th>Entry</th><th>Mark</th><th>P/L</th><th>Liq</th><th></th></tr></thead><tbody>${pos
        .map((p) => `<tr><td class="${p.szi > 0 ? 'ptr-pos' : 'ptr-neg'}">${esc(p.coin)} ${p.szi > 0 ? 'long' : 'short'} ${p.leverage}×</td><td>${Math.abs(p.szi)}</td><td>${px(p.entryPx)}</td><td>${px(mid[p.coin] ?? NaN)}</td><td class="${p.unrealizedPnl < 0 ? 'ptr-neg' : 'ptr-pos'}">${usd(p.unrealizedPnl)}</td><td>${p.liquidationPx ? px(p.liquidationPx) : '–'}</td><td><button data-a="close" data-c="${esc(p.coin)}">Close</button></td></tr>`)
        .join('')}</tbody></table><div><button data-a="closeall" class="ptr-kill">Close all</button></div>` : ''}
      ${orders.length ? `<table class="ptr-t"><thead><tr><th>Order</th><th>Side</th><th>Price</th><th>Size</th><th></th></tr></thead><tbody>${orders
        .map((o) => `<tr><td>${esc(o.coin)}${o.orderType && o.orderType !== 'Limit' ? ` <small>${esc(o.orderType)}</small>` : ''}</td><td>${o.side === 'B' ? 'buy' : 'sell'}</td><td>${px(o.limitPx)}</td><td>${o.sz}</td><td><button data-a="cancel" data-o="${o.oid}">Cancel</button></td></tr>`)
        .join('')}</tbody></table><div><button data-a="cancelall">Cancel all</button></div>` : ''}
      ${msg ? `<div class="ptr-msg">${esc(msg)}</div>` : ''}
      <details><summary>Log</summary>${loadAudit().slice(-12).reverse().map((r) => `<div class="${r.ok ? '' : 'ptr-neg'}">${new Date(r.at).toLocaleTimeString()} ${r.net} ${esc(r.kind)}: ${esc(r.text)}</div>`).join('') || '<div class="ptr-dim">Empty.</div>'}</details>
    </div>`;
    repreview();
  };

  const onClick = (e: Event) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('button[data-a]');
    if (!b) return;
    const a = b.dataset.a;
    const ag = agent();
    if (a === 'connect')
      void act('Connecting', async () => {
        const ws = await discoverEvm();
        if (!ws.length) throw new Error('No browser wallet found (MetaMask, Rabby…)');
        wallet = ws[0];
        user = (await evmConnect(wallet)).address;
        msg = '';
      });
    else if (a === 'approve' && wallet)
      void act('Approve in your wallet', async () => {
        const k = await approveAgent(S.net, wallet!.provider, user);
        S.agents[agentSlot(S.net, user)] = k;
        saveSettings(S);
        audit({ net: S.net, kind: 'approve', text: `trade key ${k.address}`, ok: true });
        msg = 'Trade key approved.';
      });
    else if (a === 'forget' && ag && confirm('Delete the trade key from this browser? Revoke it on Hyperliquid (API) too.')) {
      delete S.agents[agentSlot(S.net, user)];
      saveSettings(S);
      say('Key deleted here.');
    } else if (a === 'long' || a === 'short') {
      side = a;
      host.querySelectorAll('.ptr-side button').forEach((x) => x.classList.toggle('on', (x as HTMLElement).dataset.a === side));
      repreview();
    } else if (a === 'send' && ag) {
      const t = ticket();
      const p = preview();
      if (!p.ok) return say(p.text);
      if (!confirm(`${S.net === 'mainnet' ? 'REAL MONEY order' : 'Testnet order'}:\n${p.text}\n\nSend?`)) return;
      void act('Sending', async () => {
        const m = meta.get(t.coin)!;
        try {
          await sendL1(S.net, ag, leverageAction(m.index, t.lev, false));
          await sendL1(S.net, ag, buildOrder(t, m, mid[t.coin]).action);
          audit({ net: S.net, kind: 'order', text: p.text, ok: true });
          msg = `Sent: ${p.text}`;
        } catch (e) {
          audit({ net: S.net, kind: 'order', text: `${p.text} → ${e instanceof Error ? e.message : String(e)}`, ok: false });
          throw e;
        }
      });
    } else if ((a === 'close' || a === 'closeall') && ag && acct) {
      const ps = acct.positions.filter((p) => a === 'closeall' || p.coin === b.dataset.c);
      if (!ps.length || !confirm(`Close ${ps.map((p) => p.coin).join(', ')} at market?`)) return;
      void act('Closing', async () => {
        await each(ps, 'close', (p) => `${p.coin} ${p.szi}`, (p, m) => closeAction(p, m, mid[p.coin]));
        await loadAccount().catch(() => undefined);
        const left = acct?.positions.filter((p) => ps.some((x) => x.coin === p.coin)).map((p) => p.coin) ?? [];
        msg = left.length ? `Close sent, still open: ${left.join(', ')} (not or only partly filled). Close again.` : 'Closed.';
      });
    } else if ((a === 'cancel' || a === 'cancelall') && ag) {
      const os = orders.filter((o) => a === 'cancelall' || o.oid === Number(b.dataset.o));
      void act('Cancelling', async () => {
        await each(os, 'cancel', (o) => `${o.coin} #${o.oid}`, (o, m) => cancelAction(m.index, o.oid));
        msg = 'Cancelled.';
      });
    } else if (a === 'withdraw' && wallet && acct) {
      const amt = Number((host.querySelector('[data-a="wamt"]') as HTMLInputElement).value);
      if (!confirm(`Withdraw ${usd(amt)} USDC to ${user} (${S.net})? Your wallet signs. Hyperliquid charges a $1 fee.`)) return;
      void act('Withdraw: sign in your wallet', async () => {
        await withdraw(S.net, wallet!.provider, user, amt, acct!.withdrawable);
        audit({ net: S.net, kind: 'withdraw', text: `${usd(amt)} to ${user}`, ok: true });
        msg = `Withdrawal of ${usd(amt)} requested: it reaches your wallet on Arbitrum in a few minutes.`;
      });
    }
  };
  const onChange = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const a = el.dataset.a;
    if (a === 'net') {
      S.net = el.value === 'mainnet' ? 'mainnet' : 'testnet';
      if (S.net === 'testnet') S.armedMainnet = false;
      saveSettings(S);
      acct = undefined;
      orders = [];
      meta = new Map();
      mid = {};
      msg = '';
      void refresh();
    } else if (a === 'arm') {
      S.armedMainnet = el.checked && prompt(`Real money: orders use your real Hyperliquid balance and losses are real.\nType ${LIVE_CONFIRM} to arm.`)?.trim() === LIVE_CONFIRM;
      saveSettings(S);
      paint();
    } else if (a === 'max' || a === 'maxlev') {
      const v = Number(el.value);
      if (v >= 1) {
        if (a === 'max') S.maxNotionalUsd = v;
        else S.maxLev = Math.round(v);
        saveSettings(S);
      }
      repreview();
    } else if (el.dataset.t === 'coin') paint();
    else if (el.dataset.t) repreview();
  };
  const onInput = (e: Event) => {
    if ((e.target as HTMLElement).dataset.t) repreview();
  };
  host.addEventListener('click', onClick);
  host.addEventListener('change', onChange);
  host.addEventListener('input', onInput);
  const timer = setInterval(() => void refresh(), 10_000);
  paint();
  void refresh();
  return () => {
    alive = false;
    clearInterval(timer);
    host.removeEventListener('click', onClick);
    host.removeEventListener('change', onChange);
    host.removeEventListener('input', onInput);
  };
}

export const PERPS_TRADE_CSS = `.ptr{border:1px solid var(--border);border-radius:6px;padding:6px;display:flex;flex-direction:column;gap:5px}
.ptr-live{border-color:#ef5350;box-shadow:0 0 0 1px rgba(239,83,80,.35) inset}
.ptr-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;font-size:11px}
.ptr-row label{display:flex;align-items:center;gap:3px}
.ptr-row input[type=number]{width:64px}
.ptr button{padding:2px 8px;border:1px solid var(--border);border-radius:4px;background:#1d2a2c;color:var(--text);cursor:pointer}
.ptr-side button.on{background:#26a69a;color:#fff}.ptr-side button[data-a=short].on{background:#ef5350}
.ptr-send{font-weight:700}.ptr-live .ptr-send{background:#7f1d1d!important}
.ptr-kill{color:#ef5350}
.ptr-prev{font-size:11px;opacity:.9}
.ptr-msg{font-size:11px;color:#ffa726}
.ptr-ok{color:#26a69a}.ptr-dim{opacity:.7}
.ptr-pos{color:#26a69a}.ptr-neg{color:#ef5350}
.ptr-t{border-collapse:collapse;font-size:11px}
.ptr-t th,.ptr-t td{padding:2px 6px;border-bottom:1px solid var(--border);text-align:right;white-space:nowrap}
.ptr-t td:first-child,.ptr-t th:first-child{text-align:left}
.ptr details{font-size:11px}
@container (max-width:520px){.ptr-row input[type=number]{width:52px}.ptr-ticket label{flex:1 1 40%}}`;
