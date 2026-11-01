// Secure DNS for TradeMax (user setting, off until the user turns it on).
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
const MODES = ['off', 'secure'];
const DEFAULTS = {
  mode: 'off',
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

function sanitize(c) {
  const servers = Array.isArray(c?.servers)
    ? c.servers.map(String).map((s) => s.trim()).filter((s) => /^https:\/\/[^\s/]+\/\S*$/i.test(s)).slice(0, 4)
    : [];
  return {
    mode: c?.mode === 'automatic' ? 'secure' : MODES.includes(c?.mode) ? c.mode : DEFAULTS.mode,
    servers: servers.length ? servers : DEFAULTS.servers.slice(),
    dontAsk: !!c?.dontAsk,
  };
}

function apply(c) {
  if (c.mode === 'off') {
    app.configureHostResolver({ secureDnsMode: 'off' });
  } else {
    app.configureHostResolver({ enableBuiltInResolver: true, secureDnsMode: c.mode, secureDnsServers: c.servers });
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
    const r = await net.fetch(url, { method: 'GET', signal: ctl.signal, cache: 'no-store' });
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

function register(ipcMain) {
  let cfg = load();
  apply(cfg);
  ipcMain.handle('net-get', () => cfg);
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
    let error;
    if (cfg.mode !== 'off' && (wasOff || next?.servers)) {
      // Strict DoH has no fallback: make sure the resolvers answer before keeping it on.
      const tests = await Promise.all(SELF_TEST.map((u) => probeOne(u, 6000)));
      if (!tests.some((t) => t.status > 0)) {
        cfg = { ...cfg, mode: 'off' };
        apply(cfg);
        error = 'The secure DNS servers could not be reached from this network, so Secure DNS was switched back off.';
      }
    }
    persist();
    return error ? { ...cfg, error } : cfg;
  });
  ipcMain.handle('net-probe', async (_e, urls) => {
    const list = Array.isArray(urls) ? urls.map(String).filter((u) => /^https:\/\//i.test(u)).slice(0, 20) : [];
    return Promise.all(list.map((u) => probeOne(u)));
  });
}

module.exports = { registerSecureDns: register };
