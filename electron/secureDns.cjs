// Secure DNS for TradeMax (user setting: auto by default, or always on / off).
//
// Some networks (mobile carriers, routers) answer "name does not exist" for exchange domains. With
// Secure DNS on, TradeMax's own network stack resolves names with DNS-over-HTTPS through resolvers the
// user can see and edit in Tools → Network, instead of the network's DNS. Nothing else changes:
// connections go directly to the exchange from the user's real IP — no proxy, no VPN, no tunnel, no
// hard-coded exchange addresses — so an exchange that refuses the user's region still refuses it, and
// `probe` reports that as "restricted by the exchange" rather than trying to get around it.
const { app, net } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

// 'secure' = every name is resolved with DNS-over-HTTPS. (Chromium's 'automatic' mode ignores custom
// resolvers unless the system DNS server is itself a known DoH provider, so it cannot fix a carrier's DNS.)
// 'auto' (default) = the network's DNS, switched to 'secure' for the session when the startup check finds the
// network's DNS hiding exchange names (NAME_NOT_RESOLVED) and the DoH resolvers do resolve them. A saved 'off' stays off.
const MODES = ['auto', 'off', 'secure'];
const DEFAULTS = {
  mode: 'auto',
  servers: ['https://cloudflare-dns.com/dns-query', 'https://dns.google/dns-query'],
  /** The user dismissed the "blocked by your network" prompt for good. */
  dontAsk: false,
};

const file = () => path.join(app.getPath('userData'), 'network.json');

function load() {
  try {
    return sanitize(JSON.parse(fs.readFileSync(file(), 'utf8')));
  } catch {
    return { ...DEFAULTS };
  }
}

/** Public DNS-over-HTTPS providers the user can pick from. A resolver sees every name the app looks up, so an
 *  arbitrary URL (e.g. one planted by a compromised page) is refused rather than trusted. */
const DOH_HOSTS = ['cloudflare-dns.com', 'mozilla.cloudflare-dns.com', 'security.cloudflare-dns.com', 'family.cloudflare-dns.com',
  'dns.google', 'dns.quad9.net', 'dns9.quad9.net', 'dns10.quad9.net', 'dns11.quad9.net', 'dns.adguard-dns.com',
  'unfiltered.adguard-dns.com', 'dns.nextdns.io', 'dns.mullvad.net', 'doh.opendns.com', 'doh.cleanbrowsing.org'];
function knownDoh(u) {
  try {
    const x = new URL(u);
    return x.protocol === 'https:' && !x.username && !x.password && !x.port && DOH_HOSTS.includes(x.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Domains the reachability check may contact (the exchanges and vendors TradeMax connects to). */
const PROBE_DOMAINS = ['binance.com', 'bybit.com', 'okx.com', 'bitget.com', 'coinbase.com', 'kraken.com', 'deribit.com',
  'hyperliquid.xyz', 'bitstamp.net', 'derivws.com', 'deriv.com', 'bitfinex.com', 'phemex.com', 'whitebit.com',
  'finnhub.io', 'alpaca.markets', 'oanda.com'];
function probeAllowed(u) {
  try {
    const x = new URL(u);
    const h = x.hostname.toLowerCase();
    return x.protocol === 'https:' && !x.username && !x.password && PROBE_DOMAINS.some((d) => h === d || h.endsWith('.' + d));
  } catch {
    return false;
  }
}

function sanitize(c) {
  const servers = Array.isArray(c?.servers)
    ? c.servers.map(String).map((s) => s.trim()).filter(knownDoh).slice(0, 4)
    : [];
  return {
    mode: c?.mode === 'automatic' ? 'auto' : MODES.includes(c?.mode) ? c.mode : DEFAULTS.mode,
    servers: servers.length ? servers : DEFAULTS.servers.slice(),
    dontAsk: !!c?.dontAsk,
  };
}

function apply(c, autoSecure = false) {
  if (c.mode === 'off' || (c.mode === 'auto' && !autoSecure)) {
    app.configureHostResolver({ secureDnsMode: 'off' });
  } else {
    app.configureHostResolver({ enableBuiltInResolver: true, secureDnsMode: 'secure', secureDnsServers: c.servers });
  }
}

/**
 * Reachability + region check through the app's own network stack (so it reflects the current DNS mode).
 * restricted = the exchange answered but refuses this location (HTTP 451, or 403 with a region message).
 */
async function probeOne(url, timeoutMs = 7000) {
  const t0 = Date.now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await net.fetch(url, { method: 'GET', signal: ctl.signal, cache: 'no-store', credentials: 'omit', redirect: 'manual' });
    let text = '';
    if (r.status === 403 || r.status === 451) text = (await r.text().catch(() => '')).slice(0, 2000);
    const restricted = r.status === 451 || (r.status === 403 && /restrict|unavailable|not available|country|region|jurisdiction|location/i.test(text));
    return { url, ok: r.status < 500 && !restricted, status: r.status, ms: Date.now() - t0, restricted, dns: false };
  } catch (e) {
    const msg = String(e && e.message ? e.message : e);
    const dns = /ERR_NAME_NOT_RESOLVED|ENOTFOUND|NAME_NOT_RESOLVED/i.test(msg);
    return { url, ok: false, status: 0, ms: Date.now() - t0, restricted: false, dns, error: ctl.signal.aborted ? 'timeout' : msg.slice(0, 160) };
  } finally {
    clearTimeout(timer);
  }
}

/** Hosts that are normally reachable, used to confirm the resolvers work. */
const SELF_TEST = ['https://www.deribit.com/api/v2/public/get_time', 'https://api.hyperliquid.xyz/info'];

/** Exchange hosts the auto check looks up (ones carriers commonly hide). */
const AUTO_TEST = ['https://api.binance.com/api/v3/time', 'https://api.bybit.com/v5/market/time', 'https://futures.kraken.com/derivatives/api/v3/instruments/status'];

/**
 * Auto mode: if the network's DNS cannot resolve the exchanges, try DoH; keep it for this session when it resolves them
 * (any HTTP answer, even a region refusal, means the name resolved), else go back to the network's DNS.
 */
async function autoDetect(cfg, onChange) {
  if (cfg.mode !== 'auto') return;
  const plain = await Promise.all(AUTO_TEST.map((u) => probeOne(u, 6000)));
  if (!plain.some((t) => t.dns)) return onChange(false);
  apply(cfg, true);
  const viaDoh = await Promise.all(AUTO_TEST.map((u) => probeOne(u, 8000)));
  const fixed = viaDoh.filter((t) => t.status > 0).length > plain.filter((t) => t.status > 0).length;
  if (!fixed) apply(cfg, false);
  onChange(fixed);
}

function register(ipcMain) {
  let cfg = load();
  let autoActive = false;
  apply(cfg);
  const recheck = () => autoDetect(cfg, (on) => (autoActive = on)).catch(() => undefined);
  void recheck();
  ipcMain.handle('net-get', () => ({ ...cfg, autoActive }));
  const persist = () => {
    try {
      fs.writeFileSync(file(), JSON.stringify(cfg, null, 2));
    } catch {
      /* settings dir not writable: the choice still applies to this session */
    }
  };
  ipcMain.handle('net-set', async (_e, next) => {
    const wasOff = cfg.mode === 'off';
    cfg = sanitize({ ...cfg, ...next });
    apply(cfg);
    autoActive = false;
    if (cfg.mode === 'auto') await recheck();
    let error;
    if (cfg.mode === 'secure' && (wasOff || next?.servers)) {
      // Strict DoH has no fallback: make sure the resolvers answer before keeping it on.
      const tests = await Promise.all(SELF_TEST.map((u) => probeOne(u, 6000)));
      if (!tests.some((t) => t.status > 0)) {
        cfg = { ...cfg, mode: 'off' };
        apply(cfg);
        error = 'The secure DNS servers could not be reached from this network, so Secure DNS was switched back off.';
      }
    }
    persist();
    return error ? { ...cfg, autoActive, error } : { ...cfg, autoActive };
  });
  ipcMain.handle('net-probe', async (_e, urls) => {
    const list = Array.isArray(urls) ? urls.map(String).filter(probeAllowed).slice(0, 20) : [];
    return Promise.all(list.map((u) => probeOne(u)));
  });
}

module.exports = { registerSecureDns: register, knownDoh, probeAllowed };
