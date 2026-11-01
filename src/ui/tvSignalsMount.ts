/**
 * Tools → Connections → "TradingView alerts → trades": the desktop receiver for TradingView alert webhooks
 * (electron/tvSignalHook.cjs) and the signal source that turns them into orders (src/exec/tvSignals.ts).
 *
 * Signals go through app.router as the 'tv' source: PAPER until the user arms LIVE AUTO and enables
 * "TradingView alerts" in the Trade panel; every order then passes the LIVE risk gate and needs a stop-loss
 * (the alert's sl, or the default stop below). The receiver is off by default, listens on 127.0.0.1 only and checks
 * a passphrase; TradingView needs a public HTTPS URL, which the user provides with a tunnel they control.
 *
 * Usage (main.ts, after mountVendorConnections): mountTvSignals({ app });
 */
import type { OrderflowApp } from '../app';
import { asTvSignal, TV_ALERT_TEMPLATE, TvSignalSource } from '../exec/tvSignals';
import { Notifier } from '../setups/notify';

interface TvSigApi {
  getConfig(): Promise<{ enabled?: boolean; port?: number; restrictToTvIps?: boolean }>;
  setConfig(p: { enabled?: boolean; port?: number; restrictToTvIps?: boolean; rotatePassphrase?: boolean }): Promise<unknown>;
  status(): Promise<{ enabled?: boolean; listening?: boolean; url?: string; accepted?: number; rejected?: number; error?: string }>;
  revealPassphrase(): Promise<string>;
  onSignal(cb: (s: unknown) => void): () => void;
  onAudit(cb: (a: { ts: number; kind: string; text: string }) => void): () => void;
}

const K_DEFAULTS = 'trademax.tvSignals.defaults.v1';

export function mountTvSignals(ctx: { app: OrderflowApp }): { destroy(): void } {
  const { app } = ctx;
  const api = (window as unknown as { trademaxDesktop?: { tvSignals?: TvSigApi } }).trademaxDesktop?.tvSignals;
  const host = document.getElementById('vendorConnections');
  if (!api || !host) return { destroy() {} };

  const saved = { qty: 1, stopTicks: 0, stopPct: 0.5 };
  try {
    Object.assign(saved, JSON.parse(localStorage.getItem(K_DEFAULTS) ?? '{}') as Partial<typeof saved>);
  } catch {
    /* defaults */
  }
  // The source reads this object on every signal, so Save updates it in place.
  const defaults: { qty: number; stopTicks?: number; stopPct?: number } = { qty: 1 };
  const applyDefaults = () => {
    defaults.qty = saved.qty > 0 ? saved.qty : 1;
    defaults.stopTicks = saved.stopTicks > 0 ? saved.stopTicks : undefined;
    defaults.stopPct = saved.stopPct > 0 ? saved.stopPct : undefined;
  };
  applyDefaults();
  const notifier = new Notifier({ pushEvent: (e) => app.pushEvent(e) });
  const source = new TvSignalSource({
    router: () => app.router,
    chartSymbol: () => app.feed?.symbol ?? '',
    lastPrice: () => app.lastTrade?.price,
    tickSize: () => app.grid?.rowSize,
    defaults,
    notify: (text) => notifier.custom({ type: 'triggered', title: 'TradingView', text, tag: 'tv-signal', ts: Date.now(), source: 'TradeMax TradingView' }),
  });
  const offSignal = api.onSignal((raw) => {
    const s = asTvSignal(raw);
    if (!s) return;
    const r = source.handle(s);
    app.pushEvent({ ts: Date.now(), level: r.status === 'rejected' ? 'warn' : 'signal', text: `[TradingView] ${s.action.toUpperCase()}${s.symbol ? ` ${s.symbol}` : ''} → ${r.status}${'reason' in r ? `: ${r.reason}` : ''}` });
    void refresh();
  });

  const box = document.createElement('details');
  box.className = 'vendorConn';
  box.innerHTML = `
    <summary>TradingView alerts → trades (webhook)</summary>
    <div class="muted" style="font-size:12px">Turns your TradingView alerts into orders on the running feed's trading connection (bridge or broker account). PAPER until you arm LIVE AUTO and tick "TradingView alerts" in the Trade panel; every order needs a stop-loss and passes the risk limits.
TradingView only posts to a public HTTPS address (port 80 / 443, paid plan with 2FA). Run a tunnel you control to this receiver, e.g. <code>cloudflared tunnel --url http://127.0.0.1:8790</code>, and use <code>https://&lt;tunnel-host&gt;/tv</code> as the alert's Webhook URL. TradeMax never starts a tunnel itself.</div>
    <div style="display:grid;grid-template-columns:max-content 1fr;gap:4px 8px;align-items:center;margin:6px 0">
      <label>Receiver</label><span><input type="checkbox" data-k="enabled"> on &nbsp; port <input type="number" data-k="port" min="1024" max="65535" style="width:80px"></span>
      <label>Only TradingView IPs</label><span><input type="checkbox" data-k="restrictToTvIps"> <span class="muted">(needs a tunnel that sets CF-Connecting-IP / X-Forwarded-For)</span></span>
      <label>Default qty</label><input type="number" data-d="qty" min="0" step="any" style="width:90px">
      <label>Default stop</label><span><input type="number" data-d="stopTicks" min="0" step="1" style="width:70px"> ticks or <input type="number" data-d="stopPct" min="0" step="any" style="width:70px"> % (used when the alert has no sl)</span>
    </div>
    <div class="btnrow"><button data-a="save">Save</button><button data-a="copyTpl">Copy alert message</button><button data-a="show">Show passphrase</button><button data-a="rotate">New passphrase</button></div>
    <div class="muted tvStatus" style="font-size:12px;margin-top:4px"></div>
    <pre class="tvTpl" style="font-size:11px;white-space:pre-wrap;max-height:160px;overflow:auto"></pre>
    <div class="muted tvAudit" style="font-size:11px;max-height:120px;overflow:auto;white-space:pre-line"></div>`;
  host.append(box);
  const q = <T extends HTMLElement>(sel: string) => box.querySelector<T>(sel)!;
  const statusEl = q<HTMLElement>('.tvStatus');
  const tplEl = q<HTMLElement>('.tvTpl');
  const auditEl = q<HTMLElement>('.tvAudit');
  tplEl.textContent = TV_ALERT_TEMPLATE;
  for (const k of ['qty', 'stopTicks', 'stopPct'] as const) q<HTMLInputElement>(`[data-d="${k}"]`).value = String(saved[k]);

  const audit: string[] = [];
  const offAudit = api.onAudit((a) => {
    audit.unshift(`${new Date(a.ts).toLocaleTimeString()} ${a.kind}: ${a.text}`);
    audit.length = Math.min(audit.length, 50);
    auditEl.textContent = audit.join('\n');
  });

  async function refresh(): Promise<void> {
    const [c, st] = await Promise.all([api!.getConfig(), api!.status()]);
    q<HTMLInputElement>('[data-k="enabled"]').checked = !!c.enabled;
    if (document.activeElement !== q('[data-k="port"]')) q<HTMLInputElement>('[data-k="port"]').value = String(c.port ?? 8790);
    q<HTMLInputElement>('[data-k="restrictToTvIps"]').checked = !!c.restrictToTvIps;
    statusEl.textContent = st.listening ? `Listening on ${st.url} · ${st.accepted ?? 0} accepted, ${st.rejected ?? 0} rejected` : st.error ? `Not listening: ${st.error}` : 'Off.';
  }

  box.addEventListener('click', async (e) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('[data-a]')?.dataset.a;
    if (!a) return;
    try {
      if (a === 'save') {
        await api.setConfig({
          enabled: q<HTMLInputElement>('[data-k="enabled"]').checked,
          port: Number(q<HTMLInputElement>('[data-k="port"]').value) || 8790,
          restrictToTvIps: q<HTMLInputElement>('[data-k="restrictToTvIps"]').checked,
        });
        for (const k of ['qty', 'stopTicks', 'stopPct'] as const) saved[k] = Math.max(0, Number(q<HTMLInputElement>(`[data-d="${k}"]`).value) || 0);
        applyDefaults();
        try {
          localStorage.setItem(K_DEFAULTS, JSON.stringify(saved));
        } catch {
          /* per-viewer convenience only */
        }
      } else if (a === 'show') {
        tplEl.textContent = TV_ALERT_TEMPLATE.replace('PASTE_PASSPHRASE_HERE', await api.revealPassphrase());
      } else if (a === 'copyTpl') {
        await navigator.clipboard.writeText(TV_ALERT_TEMPLATE.replace('PASTE_PASSPHRASE_HERE', await api.revealPassphrase()));
        statusEl.textContent = "Alert message (with your passphrase) copied — paste it into the TradingView alert's Message box.";
        return;
      } else if (a === 'rotate') {
        if (!confirm('Create a new passphrase? Existing TradingView alerts stop working until you paste the new message.')) return;
        await api.setConfig({ rotatePassphrase: true });
        tplEl.textContent = TV_ALERT_TEMPLATE;
      }
    } catch (err) {
      statusEl.textContent = `Error: ${String((err as Error)?.message ?? err)}`;
      return;
    }
    void refresh();
  });

  void refresh();
  const timer = setInterval(() => {
    if (box.open) void refresh();
  }, 3000);
  return {
    destroy() {
      clearInterval(timer);
      offSignal();
      offAudit();
      box.remove();
    },
  };
}
