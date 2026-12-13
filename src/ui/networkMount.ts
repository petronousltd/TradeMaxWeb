/**
 * Tools → Network: the Secure DNS setting (desktop app) and an exchange reachability check.
 *
 * When the network's DNS hides exchange domains ("name does not exist"), Secure DNS makes TradeMax
 * resolve names with DNS-over-HTTPS through resolvers listed here (editable). Connections still go
 * straight to the exchange from the user's own IP: no proxy, VPN, tunnel or hard-coded exchange
 * addresses. An exchange that refuses the user's region (HTTP 451 / regional 403) is reported as
 * "restricted by the exchange" and left alone.
 *
 * Usage:
 *   import { mountNetwork } from './ui/networkMount';
 *   mountNetwork();
 */
import './network.css';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

type Mode = 'auto' | 'off' | 'secure';
interface NetCfg {
  mode: Mode;
  servers: string[];
  dontAsk: boolean;
  /** Auto mode: the startup check found exchanges hidden by the network's DNS and switched to the resolvers. */
  autoActive?: boolean;
  /** Set when turning it on failed and it was switched back off. */
  error?: string;
}
interface Probe {
  url: string;
  ok: boolean;
  status: number;
  ms: number;
  restricted: boolean;
  dns?: boolean;
  error?: string;
}
interface NetApi {
  get(): Promise<NetCfg>;
  set(c: Partial<NetCfg>): Promise<NetCfg>;
  probe(urls: string[]): Promise<Probe[]>;
}

/** One lightweight public endpoint per feed (the feed's own host). */
export const EXCHANGE_CHECKS: Array<{ kind: string; label: string; url: string }> = [
  { kind: 'binance', label: 'Binance', url: 'https://fapi.binance.com/fapi/v1/ping' },
  { kind: 'bybit', label: 'Bybit', url: 'https://api.bybit.com/v5/market/time' },
  { kind: 'okx', label: 'OKX', url: 'https://www.okx.com/api/v5/public/time' },
  { kind: 'bitget', label: 'Bitget', url: 'https://api.bitget.com/api/v2/public/time' },
  { kind: 'coinbase', label: 'Coinbase', url: 'https://api.exchange.coinbase.com/time' },
  { kind: 'kraken', label: 'Kraken Futures', url: 'https://futures.kraken.com/derivatives/api/v3/instruments' },
  { kind: 'deribit', label: 'Deribit', url: 'https://www.deribit.com/api/v2/public/get_time' },
  { kind: 'hyperliquid', label: 'Hyperliquid', url: 'https://api.hyperliquid.xyz/info' },
  { kind: 'bitstamp', label: 'Bitstamp', url: 'https://www.bitstamp.net/api/v2/ticker/btcusd/' },
  { kind: 'deriv', label: 'Deriv', url: 'https://api.derivws.com/' },
  { kind: 'weltrade', label: 'Weltrade', url: 'https://calc.sharewt.com/api/symbols' },
];

export const RESOLVER_PRESETS: Array<[string, string]> = [
  ['Cloudflare', 'https://cloudflare-dns.com/dns-query'],
  ['Google', 'https://dns.google/dns-query'],
  ['Quad9', 'https://dns.quad9.net/dns-query'],
];

export type Verdict = 'ok' | 'dns' | 'restricted' | 'down';

/** Classifies one probe result (exported for tests). */
export function verdictOf(p: Pick<Probe, 'ok' | 'restricted' | 'dns'>): Verdict {
  if (p.restricted) return 'restricted';
  if (p.ok) return 'ok';
  return p.dns ? 'dns' : 'down';
}

const RESTRICTED_SUFFIX = ' — restricted by the exchange in your region';
const VERDICT_TEXT: Record<Verdict, string> = {
  ok: '✓ reachable',
  dns: '✗ hidden by your network’s DNS',
  restricted: '⛔ the exchange restricts your region',
  down: '✗ unreachable (network / timeout)',
};

const api = (): NetApi | undefined => (window as unknown as { trademaxNet?: NetApi }).trademaxNet;

export function mountNetwork(): void {
  if (document.documentElement.dataset.tmRole === 'member') return; // web: the server's network settings are the admin's
  const net = api();
  let cfg: NetCfg | undefined;
  let last: Array<{ kind: string; label: string; p: Probe }> = [];
  let checking = false;

  // ── Ribbon: Tools → Network ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="toolsR"]');
  const group = document.createElement('div');
  group.className = 'rgroup';
  group.innerHTML =
    `<div class="rrow"><button class="rbig" id="netDnsBtn" title="Secure DNS: look up exchange addresses with DNS-over-HTTPS when your network hides them"><span>🛡</span><b id="netDnsLbl">Secure DNS</b></button>` +
    `<button class="rbig" id="netCheckBtn" title="Check which exchanges this connection can reach"><span>📡</span>Check feeds</button></div><div class="rcap">Network</div>`;
  pane?.append(group);
  const lbl = group.querySelector<HTMLElement>('#netDnsLbl')!;

  // ── Settings popover ──
  const pop = document.createElement('div');
  pop.className = 'net-pop';
  pop.hidden = true;
  document.body.append(pop);
  document.addEventListener('mousedown', (e) => {
    const t = e.target as HTMLElement;
    if (!pop.hidden && !pop.contains(t) && !t.closest('#netDnsBtn, #netCheckBtn')) pop.hidden = true;
  });
  const place = (anchor: HTMLElement) => {
    const r = anchor.getBoundingClientRect();
    pop.hidden = false;
    pop.style.left = `${Math.max(6, Math.min(r.left, window.innerWidth - pop.offsetWidth - 6))}px`;
    pop.style.top = `${r.bottom + 4}px`;
  };

  const paintLabel = () => {
    const on = !!cfg && (cfg.mode === 'secure' || (cfg.mode === 'auto' && !!cfg.autoActive));
    lbl.textContent = net ? `Secure DNS: ${cfg?.mode === 'auto' ? `Auto${on ? ' (on)' : ''}` : on ? 'On' : 'Off'}` : 'Secure DNS';
    group.querySelector('#netDnsBtn')!.classList.toggle('active', on);
  };

  const resultsHtml = () =>
    last.length
      ? `<table class="net-tbl"><tr><th>Feed</th><th>Result</th><th>ms</th></tr>${last
          .map(({ label, p }) => {
            const v = verdictOf(p);
            return `<tr class="v-${v}"><td>${label}</td><td title="${(p.error ?? `HTTP ${p.status}`).replace(/"/g, '&quot;')}">${VERDICT_TEXT[v]}</td><td>${p.ms}</td></tr>`;
          })
          .join('')}</table>`
      : `<div class="muted">${checking ? 'Checking…' : 'Not checked yet.'}</div>`;

  const render = () => {
    if (!net) {
      pop.innerHTML =
        `<h4>Secure DNS</h4><p>This setting works in the TradeMax desktop app. In a web browser, turn on the browser’s own secure DNS ` +
        `(Chrome/Edge: Settings → Privacy and security → Security → Use secure DNS) and reload.</p>`;
      return;
    }
    const c = cfg ?? { mode: 'off', servers: [], dontAsk: false };
    pop.innerHTML = `
      <h4>Secure DNS <span class="muted">(DNS-over-HTTPS)</span></h4>
      <p>Your network can hide exchange addresses (it answers “name does not exist”). Secure DNS makes TradeMax look addresses up
      through the encrypted resolvers below instead. Connections still go <b>directly</b> to each exchange from your own IP —
      no proxy, VPN or tunnel — so an exchange that restricts your region will still refuse, and is shown as ⛔.</p>
      <p class="net-warn">Only use this where you’re allowed to: if a site is blocked by law in your country, or an exchange’s terms exclude your
      region, changing DNS does not make using it permitted.</p>
      <div class="net-modes">
        <label><input type="radio" name="netMode" value="auto" ${c.mode === 'auto' ? 'checked' : ''}> Auto — use the network’s DNS, and switch to the resolvers below when it hides exchanges${c.mode === 'auto' ? (c.autoActive ? ' <b>(on now: your network’s DNS was hiding exchanges)</b>' : ' <span class="muted">(not needed now)</span>') : ''}</label>
        <label><input type="radio" name="netMode" value="off" ${c.mode === 'off' ? 'checked' : ''}> Off — use the network’s DNS</label>
        <label><input type="radio" name="netMode" value="secure" ${c.mode === 'secure' ? 'checked' : ''}> On — look up every address through the resolvers below</label>
      </div>
      <label class="net-srv">Resolvers (one https URL per line, max 4 — Cloudflare, Google, Quad9, AdGuard, NextDNS, Mullvad, OpenDNS or CleanBrowsing)<textarea rows="3" spellcheck="false">${esc(c.servers.join('\n'))}</textarea></label>
      <div class="net-presets">${RESOLVER_PRESETS.map(([n, u]) => `<button data-preset="${u}">+ ${n}</button>`).join('')}</div>
      <div class="net-row"><button class="primary" data-act="save">Apply</button><button data-act="check">Check exchanges</button></div>
      ${c.error ? `<p class="net-warn">${esc(c.error)}</p>` : ''}
      <div class="net-res">${resultsHtml()}</div>`;
  };

  async function check(): Promise<void> {
    if (!net || checking) return;
    checking = true;
    if (!pop.hidden) render();
    try {
      const res = await net.probe(EXCHANGE_CHECKS.map((x) => x.url));
      last = EXCHANGE_CHECKS.map((x, i) => ({ kind: x.kind, label: x.label, p: res[i] }));
    } finally {
      checking = false;
    }
    if (!pop.hidden) render();
    // main.ts re-probes every feed with the new DNS and refreshes the "blocked" labels.
    window.dispatchEvent(new Event('trademax:recheck-feeds'));
  }

  pop.addEventListener('click', async (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!b || !net) return;
    const ta = pop.querySelector('textarea')!;
    if (b.dataset.preset) {
      const lines = ta.value.split('\n').map((s) => s.trim()).filter(Boolean);
      if (!lines.includes(b.dataset.preset)) lines.push(b.dataset.preset);
      ta.value = lines.slice(-4).join('\n');
    } else if (b.dataset.act === 'save') {
      const mode = (pop.querySelector<HTMLInputElement>('input[name=netMode]:checked')?.value ?? 'off') as Mode;
      cfg = await net.set({ mode, servers: ta.value.split('\n').map((s) => s.trim()).filter(Boolean) });
      paintLabel();
      await check();
    } else if (b.dataset.act === 'check') await check();
  });

  // After main.ts refreshes the feed list, mark exchanges that refuse this region.
  window.addEventListener('trademax:feeds-checked', () => {
    const sel = document.getElementById('feed') as HTMLSelectElement | null;
    if (!sel) return;
    for (const opt of Array.from(sel.options)) {
      const hit = last.find((l) => l.kind === opt.value);
      const base = opt.text.replace(RESTRICTED_SUFFIX, '');
      opt.text = hit && verdictOf(hit.p) === 'restricted' ? base + RESTRICTED_SUFFIX : base;
    }
  });

  group.querySelector('#netDnsBtn')!.addEventListener('click', (e) => {
    if (!pop.hidden) {
      pop.hidden = true;
      return;
    }
    render();
    place(e.currentTarget as HTMLElement);
  });
  group.querySelector('#netCheckBtn')!.addEventListener('click', (e) => {
    render();
    place(e.currentTarget as HTMLElement);
    void check();
  });

  paintLabel();
  if (!net) return;

  // ── Startup: if the network hides exchanges, offer Secure DNS once (never switched on silently) ──
  void (async () => {
    cfg = await net.get();
    paintLabel();
    // Auto mode decides in the main process at startup (≈ 6–14 s); show its outcome when it is in.
    if (cfg.mode === 'auto') {
      setTimeout(() => void net.get().then((c) => ((cfg = c), paintLabel())), 15_000);
      return;
    }
    if (cfg.mode !== 'off' || cfg.dontAsk) return;
    const res = await net.probe(EXCHANGE_CHECKS.map((x) => x.url));
    last = EXCHANGE_CHECKS.map((x, i) => ({ kind: x.kind, label: x.label, p: res[i] }));
    const hidden = last.filter((l) => verdictOf(l.p) === 'dns').map((l) => l.label);
    if (!hidden.length) return;
    const bar = document.createElement('div');
    bar.className = 'net-banner';
    bar.innerHTML =
      `<span>🛡 Your network’s DNS is hiding <b>${hidden.join(', ')}</b>. Turn on Secure DNS for TradeMax? ` +
      `<span class="muted">(direct connections from your own IP; exchanges that restrict your region will still refuse)</span></span>` +
      `<button class="primary" data-b="on">Turn on</button><button data-b="later">Not now</button><button data-b="never">Don’t ask again</button>`;
    document.body.append(bar);
    bar.addEventListener('click', async (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button')?.dataset.b;
      if (!b) return;
      if (b === 'on') {
        cfg = await net.set({ mode: 'secure' });
        paintLabel();
        const msg = bar.querySelector('span')!;
        if (cfg.error) {
          msg.textContent = cfg.error;
          bar.querySelectorAll('button').forEach((x) => x.remove());
          setTimeout(() => bar.remove(), 15000);
          return;
        }
        msg.textContent = 'Secure DNS is on — checking exchanges…';
        bar.querySelectorAll('button').forEach((x) => x.remove());
        await check();
        const ok = last.filter((l) => verdictOf(l.p) === 'ok').length;
        const still = last.filter((l) => verdictOf(l.p) !== 'ok').map((l) => `${l.label} (${VERDICT_TEXT[verdictOf(l.p)]})`);
        msg.textContent = `Secure DNS is on. ${ok}/${last.length} feeds reachable.${still.length ? ` Still not available: ${still.join(', ')}.` : ''} Change it in Tools → Network.`;
        setTimeout(() => bar.remove(), 15000);
      } else {
        if (b === 'never') cfg = await net.set({ dontAsk: true });
        bar.remove();
      }
    });
  })();
}
