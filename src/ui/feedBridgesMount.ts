import type { OrderflowApp } from '../app';
import { APEX_SETUP } from '../feeds/ninjaBridge';
import {
  alertToPaperOrder,
  PineLevel,
  pineAlertJsonTemplate,
  pineAlertSnippet,
  pineLevelsScript,
  tickerMatches,
  toTradingViewSymbol,
  tradingViewChartUrl,
  TvAlert,
} from '../feeds/tradingview';

/**
 * Feed bridges panel (Tools tab): TradingView alert webhooks (desktop app), Pine Script
 * export, Apex setup notes, plus the "Open in TradingView" button next to the symbol box.
 * PAPER only: TradingView alerts can drive app.broker (the paper broker) when the user opts in; default off.
 */

interface WebhookStatus {
  listening: boolean;
  host: string;
  port: number;
  accepted: number;
  rejected: number;
  error?: string;
}

interface DesktopBridgeApi {
  openExternal?(url: string): Promise<boolean>;
  tvWebhook?: {
    configure(cfg: { enabled: boolean; port: number; secret: string }): Promise<WebhookStatus>;
    status(): Promise<WebhookStatus>;
    test(): Promise<{ status: number; body: string }>;
    onAlert(cb: (a: TvAlert) => void): () => void;
  };
}

interface Settings {
  enabled: boolean;
  port: number;
  secret: string;
  paper: boolean;
  qty: number;
  stopRows: number;
}

const KEY = 'trademax.tvWebhook';
const DEFAULTS: Settings = { enabled: false, port: 8780, secret: '', paper: false, qty: 1, stopRows: 20 };

function load(): Settings {
  try {
    return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>) };
  } catch {
    return { ...DEFAULTS };
  }
}
function save(s: Settings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
}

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

let toastBox: HTMLDivElement | undefined;
function toast(text: string): void {
  if (!toastBox) {
    toastBox = el('div', { style: 'position:fixed;right:16px;bottom:16px;z-index:9999;display:flex;flex-direction:column;gap:6px;max-width:min(380px,calc(100vw - 32px));pointer-events:none' });
    document.body.append(toastBox);
  }
  const t = el('div', {
    text,
    style: 'background:#14202f;color:#e6edf3;border:1px solid #2f81f7;border-left-width:4px;border-radius:6px;padding:8px 10px;font:12px system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.4)',
  });
  toastBox.append(t);
  setTimeout(() => t.remove(), 6000);
}

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function mountFeedBridges(ctx: { app: OrderflowApp; feedKind: () => string; symbol: () => string }): { destroy(): void } {
  const { app } = ctx;
  const api = (window as unknown as { trademaxDesktop?: DesktopBridgeApi }).trademaxDesktop;
  const cleanups: Array<() => void> = [];

  // ── "Open in TradingView" ────────────────────────────────────────────────
  const tvBtn = document.getElementById('openTv');
  const openTv = (e: Event) => {
    e.preventDefault();
    const kind = ctx.feedKind();
    const tv = toTradingViewSymbol(kind, ctx.symbol() || app.feed?.symbol || '');
    if (!tv) return toast(`No TradingView equivalent for the ${kind} feed.`);
    const url = tradingViewChartUrl(tv);
    if (api?.openExternal) void api.openExternal(url);
    else window.open(url, '_blank', 'noopener,noreferrer');
  };
  tvBtn?.addEventListener('click', openTv);
  cleanups.push(() => tvBtn?.removeEventListener('click', openTv));

  const tools = document.getElementById('toolsTab');
  if (!tools || document.getElementById('feedBridges')) return { destroy: () => cleanups.forEach((f) => f()) };
  const root = el('div', { id: 'feedBridges' });
  tools.append(root);

  // ── TradingView webhooks ─────────────────────────────────────────────────
  const s = load();
  const enabled = el('input', { type: 'checkbox' });
  enabled.checked = s.enabled;
  const port = el('input', { type: 'number', min: '1024', max: '65535', value: String(s.port), style: 'width:80px' });
  const secret = el('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: 'passphrase', value: s.secret, size: '16' });
  const paper = el('input', { type: 'checkbox' });
  paper.checked = s.paper;
  const qty = el('input', { type: 'number', min: '0', step: 'any', value: String(s.qty), style: 'width:64px' });
  const stopRows = el('input', { type: 'number', min: '1', step: '1', value: String(s.stopRows), style: 'width:64px' });
  const status = el('div', { class: 'muted', text: api?.tvWebhook ? 'off' : 'Webhook listener runs in the TradeMax desktop app only.' });
  const apply = el('button', { class: 'primary', text: 'Apply' });
  const test = el('button', { text: 'Send test alert' });
  const copyTpl = el('button', { text: 'Copy alert JSON (with my passphrase)' });
  const gen = el('button', { text: 'Generate', title: 'A random 32-character passphrase' });
  gen.addEventListener('click', () => {
    const b = new Uint8Array(24);
    crypto.getRandomValues(b);
    secret.value = btoa(String.fromCharCode(...b)).replace(/[+/=]/g, '').slice(0, 32);
    secret.type = 'text';
  });
  const tpl = el('pre', { style: 'white-space:pre-wrap;font-size:11px;user-select:text', text: pineAlertJsonTemplate() });
  const snippet = el('pre', { style: 'white-space:pre-wrap;font-size:11px;user-select:text', text: pineAlertSnippet() });

  const read = (): Settings => ({
    enabled: enabled.checked,
    port: Math.round(Number(port.value)) || 8780,
    secret: secret.value.trim(),
    paper: paper.checked,
    qty: Number(qty.value) > 0 ? Number(qty.value) : 1,
    stopRows: Math.max(1, Math.round(Number(stopRows.value)) || 20),
  });
  let current = s;
  const showStatus = (st: WebhookStatus) => {
    status.textContent = st.listening
      ? `listening on http://${st.host}:${st.port}/webhook · accepted ${st.accepted} · rejected ${st.rejected}`
      : st.error
        ? `not running: ${st.error}`
        : 'off';
    status.className = st.listening ? 'pos' : st.error ? 'neg' : 'muted';
  };
  const configure = async () => {
    current = read();
    save(current);
    if (!api?.tvWebhook) return;
    if (current.enabled && current.secret.length < 16) {
      status.textContent = 'Set a passphrase of at least 16 characters first (Generate makes one) — alerts without the matching passphrase are rejected.';
      status.className = 'neg';
      return;
    }
    showStatus(await api.tvWebhook.configure(current));
  };
  apply.addEventListener('click', () => void configure());
  test.addEventListener('click', async () => {
    if (!api?.tvWebhook) return toast('Desktop app only.');
    const r = await api.tvWebhook.test();
    toast(r.status === 200 ? 'Webhook test accepted (see the event log).' : `Webhook test failed: ${r.status || ''} ${r.body}`);
    showStatus(await api.tvWebhook.status());
  });
  copyTpl.addEventListener('click', async () => {
    const ok = await copy(pineAlertJsonTemplate(secret.value.trim() || 'YOUR_SECRET'));
    toast(ok ? 'Alert JSON copied — paste it into the TradingView alert "Message" box.' : 'Clipboard unavailable; copy the template by hand.');
  });
  paper.addEventListener('change', () => {
    current = read();
    save(current);
  });

  root.append(
    el('h3', { text: 'TradingView alert webhooks (paper practice) — for real orders use Tools → Connections → "TradingView alerts → trades"' }),
    el(
      'div',
      { class: 'muted' },
      'Receives TradingView alerts on 127.0.0.1 only. TradingView can only call a public HTTPS URL, so run your own tunnel, e.g. ',
      el('code', { text: `cloudflared tunnel --url http://127.0.0.1:${s.port}` }),
      ' or ',
      el('code', { text: `ngrok http ${s.port}` }),
      ', then put ',
      el('code', { text: 'https://<your-tunnel-host>/webhook' }),
      ' in the alert\'s Notifications → Webhook URL and the JSON below in its Message. TradingView webhooks need a paid TradingView plan with 2FA enabled. Anyone who knows the tunnel URL can POST, which is why every alert must carry your passphrase.',
    ),
    el(
      'div',
      { style: 'display:grid;grid-template-columns:max-content minmax(0,1fr);gap:6px 10px;align-items:center;margin:8px 0;font-size:12px' },
      el('span', { class: 'muted', text: 'Listener' }),
      el('label', { style: 'display:flex;align-items:center;gap:6px' }, enabled, 'Enable'),
      el('span', { class: 'muted', text: 'Port' }),
      port,
      el('span', { class: 'muted', text: 'Passphrase' }),
      el('span', { style: 'display:flex;gap:6px' }, secret, gen),
      el('span', { class: 'muted', text: 'Paper trading', title: 'Off by default. Places PAPER orders on the running feed via the built-in paper broker — never a real order.' }),
      el('label', { style: 'display:flex;align-items:center;gap:6px' }, paper, 'Paper-trade alerts'),
      el('span', { class: 'muted', text: 'Paper qty' }),
      qty,
      el('span', { class: 'muted', text: 'Stop rows', title: 'Stop distance in footprint rows when the alert carries no stop' }),
      stopRows,
    ),
    el('div', { class: 'btnrow' }, apply, test, copyTpl),
    status,
    el('details', {}, el('summary', { text: 'Alert message JSON (strategy alerts)' }), tpl),
    el('details', {}, el('summary', { text: 'Pine indicator alert() example' }), snippet),
  );

  if (api?.tvWebhook) {
    if (s.enabled && s.secret) void configure();
    else void api.tvWebhook.status().then(showStatus);
    cleanups.push(api.tvWebhook.onAlert((a) => onAlert(a)));
  }

  function onAlert(a: TvAlert): void {
    const what = [a.side?.toUpperCase() ?? 'ALERT', a.qty !== undefined ? String(a.qty) : '', a.ticker ?? '', a.price !== undefined ? `@ ${a.price}` : ''].filter(Boolean).join(' ');
    const text = `TradingView: ${what}${a.message ? ` — ${a.message}` : ''}`;
    app.pushEvent({ ts: Date.now(), level: 'signal', text });
    toast(text);
    if (current.paper) paperTrade(a);
  }

  /** Last paper entry we queued: the paper broker fills on the next trade and ignores new entries until then. */
  let queued: { broker: unknown; tradeCount: number } | undefined;

  function paperTrade(a: TvAlert): void {
    const log = (level: 'info' | 'warn' | 'trade', text: string) => app.pushEvent({ ts: Date.now(), level, text });
    if (!app.feed || !app.router) return log('warn', 'TradingView paper trade skipped: start a feed first.');
    if (!tickerMatches(a.ticker, app.feed.symbol)) return log('warn', `TradingView paper trade skipped: alert ticker ${a.ticker} ≠ chart ${app.feed.symbol}.`);
    // Router source 'tv-paper': not a LIVE AUTO source, so this practice panel can never route an order live (real
    // TradingView trading is the hardened "TradingView alerts → trades" listener, router source 'tv').
    const broker = app.router.for('tv-paper');
    const P = 'PAPER';
    if (queued && queued.broker === broker && queued.tradeCount === app.tradeCount && !broker.position)
      return log('warn', 'TradingView paper trade skipped: the previous paper order has not filled yet (no trade since).');
    const d = alertToPaperOrder(a, {
      lastPrice: app.lastTrade?.price,
      rowSize: app.grid.rowSize,
      position: broker.position?.side,
      defaultQty: current.qty,
      stopRows: current.stopRows,
    });
    if (d.action === 'skip') return log('info', `TradingView paper trade skipped: ${d.reason}.`);
    if (d.action === 'flatten') {
      broker.flatten('TradingView alert');
      return log('trade', `TradingView alert → ${P} flatten`);
    }
    const enter = () => {
      const refused = broker.enterChecked(d.side, d.qty, d.stop, d.target, 'TradingView');
      if (refused) return log('warn', `TradingView ${P} order refused: ${refused}`);
      queued = { broker, tradeCount: app.tradeCount };
      log('trade', `TradingView alert → ${P} ${d.side} ${d.qty} stop ${d.stop}${d.target !== undefined ? ` target ${d.target}` : ''} (fills on the next trade)`);
    };
    if (d.action === 'enter') return enter();
    // Reverse: flatten, then enter once the paper broker reports flat (fills need live trades).
    broker.flatten('TradingView reverse');
    const t0 = Date.now();
    const wait = setInterval(() => {
      if (app.router.for('tv-paper') !== broker || Date.now() - t0 > 15_000) {
        clearInterval(wait);
        log('warn', 'TradingView reverse: entry dropped (feed changed or no trades for 15 s).');
      } else if (!broker.position) {
        clearInterval(wait);
        enter();
      }
    }, 250);
  }

  // ── Pine Script export ───────────────────────────────────────────────────
  const pineOut = el('textarea', { rows: '6', style: 'width:100%;font-size:11px', readonly: '' });
  pineOut.hidden = true;
  const exportBtn = el('button', { text: 'Export Pine levels' });
  exportBtn.addEventListener('click', async () => {
    const levels: PineLevel[] = [];
    const va = app.feed ? app.strategy?.prevVA : undefined;
    if (va) levels.push({ label: 'Prior VAH', price: va.vah, color: '#2f81f7' }, { label: 'Prior POC', price: va.poc, color: '#f2cc60' }, { label: 'Prior VAL', price: va.val, color: '#2f81f7' });
    const leg = app.feed ? app.strategy?.leg : undefined;
    if (leg) levels.push({ label: 'Leg high', price: leg.high, color: '#3fb950' }, { label: 'Leg low', price: leg.low, color: '#f85149' });
    const pos = app.feed ? app.broker?.position : undefined;
    if (pos) {
      levels.push({ label: `Paper ${pos.side} entry`, price: pos.entry, color: '#c9d1d9' }, { label: 'Paper stop', price: pos.stop, color: '#f85149' });
      if (pos.target !== undefined) levels.push({ label: 'Paper target', price: pos.target, color: '#3fb950' });
    }
    const sym = app.feed?.symbol ?? ctx.symbol();
    pineOut.value = pineLevelsScript(`TradeMax levels ${sym}`, sym, levels);
    pineOut.hidden = false;
    const ok = await copy(pineOut.value);
    toast(levels.length ? `Pine script with ${levels.length} levels${ok ? ' copied' : ' ready'} — paste into the TradingView Pine editor.` : 'No levels yet (start a feed and let a session complete).');
  });
  root.append(el('h3', { text: 'Pine Script export' }), el('div', { class: 'muted', text: 'Prior value area, current leg and paper position as a Pine v5 indicator.' }), el('div', { class: 'btnrow' }, exportBtn), pineOut);

  // ── Apex ─────────────────────────────────────────────────────────────────
  root.append(
    el('h3', { text: 'Apex Trader Funding (via NinjaTrader 8)' }),
    el('div', { class: 'muted', text: `${APEX_SETUP}. Then choose Home → Connect → Apex, pick the same instrument and press Connect. TradeMax never logs in to Rithmic/Tradovate.` }),
  );

  return {
    destroy() {
      cleanups.forEach((f) => f());
      root.remove();
    },
  };
}
