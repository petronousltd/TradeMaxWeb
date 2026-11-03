// TradingView alert → TradeMax trade-signal webhook (main process).
//
// TradingView cannot let a third-party app place orders, but an alert (paid plan, 2FA on) can POST its message to
// a webhook URL. This module receives those POSTs and forwards a normalized signal to the renderer
// (send('tv-signal', signal)); the renderer's TvSignalSource (src/exec/tvSignals.ts) turns it into orders through
// router.for('tv'), i.e. through the LIVE safety controller: PAPER unless LIVE AUTO is armed AND the
// "TradingView alerts" source is enabled in the Live panel.
//
// TradingView webhook facts (https://www.tradingview.com/support/solutions/43000529348-about-webhooks/, checked
// 2026-10):
//  - Only ports 80 and 443 are accepted, so the URL must be public (http/https on 80/443). TradeMax only binds
//    http://127.0.0.1:<port>/tv (default 8790) and NEVER opens a tunnel itself. The user exposes it with a tunnel
//    they control, e.g. Cloudflare Tunnel:   cloudflared tunnel --url http://127.0.0.1:8790
//    and pastes https://<random>.trycloudflare.com/tv as the alert's Webhook URL.
//  - Requests come from 52.89.214.238, 34.212.75.30, 54.218.53.128, 52.32.178.7 (IPv4 only, no IPv6).
//  - Content-Type is application/json when the alert message is valid JSON, text/plain otherwise (so a broken
//    template — e.g. a strategy placeholder in an indicator alert that is left as text — arrives as text/plain;
//    we still try JSON first, then `key=value` pairs).
//  - The request is cancelled if the receiver takes longer than 3 s → we answer immediately after validation and
//    forward asynchronously. TradingView documents no retries ("may occasionally fail"), see the alert log's
//    "Webhook status" column.
//  - Placeholders ({{ticker}}, {{exchange}}, {{close}}, {{timenow}}, {{interval}}, {{strategy.order.action}} =
//    "buy"/"sell", {{strategy.order.contracts}}, {{strategy.order.price}}, {{strategy.order.id}},
//    {{strategy.order.comment}}, {{strategy.market_position}} = "long"/"flat"/"short", …) are substituted by
//    TradingView before sending (https://www.tradingview.com/support/solutions/43000531021/). Strategy
//    placeholders only work in strategy alerts; an unsubstituted "{{…}}" value is treated as missing.
//  - TradingView advises against putting credentials in the body: the passphrase here is a random,
//    app-specific secret (not a password for any account) that only authorizes signals to this receiver.
//
// Security:
//  - 127.0.0.1 only (not configurable); POST /tv only; JSON or text/plain only; body ≤ 16 KB; ≤ 30 requests per
//    rolling minute (all requests, so passphrase guessing is throttled too).
//  - Requests carrying an Origin header are refused (403): TradingView's servers send none, browsers always send
//    one on cross-site POSTs, so a web page in the user's browser cannot fire signals at 127.0.0.1.
//  - Passphrase: generated randomly (24 random bytes → 32 base64url chars) on first start, stored encrypted with
//    Electron safeStorage (Windows DPAPI) like vendorNet, compared with crypto.timingSafeEqual over SHA-256
//    digests. It is never logged, never part of a forwarded signal, audit entry, error or HTTP response.
//  - Optional `restrictToTvIps`: requests arrive from the tunnel on loopback, so the real client IP is only known
//    from the tunnel's header (Cloudflare: CF-Connecting-IP, which Cloudflare overwrites; others: the first
//    X-Forwarded-For entry, which a client CAN forge when the tunnel appends instead of overwriting). It is a
//    defence-in-depth filter only — the passphrase remains the real authentication. Requests with no such header
//    (e.g. local tests) are refused while it is on.
//  - Disabled by default; start() only runs when the user enables it.
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const HOST = '127.0.0.1';
const DEFAULT_PORT = 8790;
const MAX_BODY = 16 * 1024;
const RATE_MAX = 30;
const RATE_WINDOW_MS = 60_000;
const TV_IPS = Object.freeze(['52.89.214.238', '34.212.75.30', '54.218.53.128', '52.32.178.7']);
const AUDIT_CAP = 200;
const DEDUPE_CAP = 500;

const validPort = (p) => Number.isInteger(p) && p >= 1024 && p <= 65535;

/** A TradingView value: trimmed string, undefined when empty or an unsubstituted "{{…}}" placeholder. */
function val(x, max = 200) {
  if (x === undefined || x === null) return undefined;
  if (typeof x === 'object') return undefined;
  const s = String(x).trim();
  if (!s || /\{\{.*\}\}/.test(s) || /^(na|nan|null|undefined)$/i.test(s)) return undefined;
  return s.slice(0, max);
}
function num(x) {
  const s = val(x, 64);
  if (s === undefined) return undefined;
  const v = Number(s.replace(/,/g, ''));
  return Number.isFinite(v) ? v : undefined;
}

/** buy/long → buy, sell/short → sell, close/exit → close, flat/flatten → flat. */
function normAction(x) {
  const s = (val(x, 32) ?? '').toLowerCase();
  if (/^(buy|long|enter_long|entry_long|go_long)$/.test(s)) return 'buy';
  if (/^(sell|short|enter_short|entry_short|go_short)$/.test(s)) return 'sell';
  if (/^(close|exit|exit_long|exit_short|close_long|close_short|close_all)$/.test(s)) return 'close';
  if (/^(flat|flatten)$/.test(s)) return 'flat';
  return undefined;
}

/** `key=value` / `key: value` pairs from a text/plain message (TradingView sends text/plain for non-JSON). */
function parseKv(text) {
  const kv = {};
  for (const m of text.matchAll(/([A-Za-z_][A-Za-z0-9_.]*)\s*[=:]\s*("[^"]*"|[^\s,;]+)/g)) kv[m[1].toLowerCase()] = m[2].replace(/^"|"$/g, '');
  return kv;
}

/**
 * Body (string) → { fields, passphrase } or { error }. Accepts flat keys, nested `strategy.order.*`, and the
 * dotted keys some users paste verbatim ("strategy.order.action": "{{strategy.order.action}}").
 */
function extract(text) {
  let j;
  const t = text.trim();
  if (!t) return { error: 'empty body' };
  if (t.startsWith('{')) {
    try {
      j = JSON.parse(t);
    } catch {
      j = undefined;
    }
    if (j !== undefined && (!j || typeof j !== 'object' || Array.isArray(j))) return { error: 'JSON must be an object' };
  }
  if (!j) j = parseKv(t);
  const lower = {};
  for (const [k, v] of Object.entries(j)) lower[k.toLowerCase()] = v;
  const st = j.strategy && typeof j.strategy === 'object' ? j.strategy : {};
  const order = st.order && typeof st.order === 'object' ? st.order : {};
  const pick = (...xs) => xs.find((x) => val(x) !== undefined);
  const passRaw = lower.passphrase ?? lower.secret;
  return {
    passphrase: typeof passRaw === 'string' || typeof passRaw === 'number' ? String(passRaw) : undefined,
    fields: {
      id: pick(lower.id, lower.alert_id, lower['strategy.order.id'] && lower.timenow ? `${lower['strategy.order.id']}@${lower.timenow}` : undefined),
      action: pick(lower.action, order.action, lower['strategy.order.action'], lower.side, lower.signal),
      position: pick(st.market_position, lower['strategy.market_position'], lower.market_position),
      symbol: pick(lower.symbol, lower.ticker, lower.tickerid),
      qty: pick(lower.qty, order.contracts, lower['strategy.order.contracts'], lower.contracts, lower.quantity),
      sl: pick(lower.sl, lower.stop, lower.stop_loss),
      tp: pick(lower.tp, lower.target, lower.take_profit),
      price: pick(lower.price, order.price, lower['strategy.order.price'], lower.close),
      comment: pick(lower.comment, order.comment, lower['strategy.order.comment'], lower.message),
    },
  };
}

/** Raw fields → normalized signal (without id/ts) or { error }. */
function normalize(f) {
  let action = normAction(f.action);
  const pos = (val(f.position, 16) ?? '').toLowerCase();
  // A strategy order that leaves the position flat is an exit, whatever its buy/sell side.
  if ((action === 'buy' || action === 'sell') && pos === 'flat') action = 'close';
  if (!action) return { error: 'missing or unknown action (buy / sell / close / flat)' };
  const s = { action };
  const symbol = val(f.symbol, 64);
  if (symbol) s.symbol = symbol;
  const qty = num(f.qty);
  if (qty !== undefined && qty > 0) s.qty = qty;
  for (const k of ['sl', 'tp', 'price']) {
    const v = num(f[k]);
    if (v !== undefined && v > 0) s[k] = v;
  }
  const comment = val(f.comment, 200);
  if (comment) s.comment = comment;
  return { signal: s };
}

/**
 * @param {{ file: string,
 *           safeStorage?: { isEncryptionAvailable(): boolean, encryptString(s: string): Buffer, decryptString(b: Buffer): string },
 *           send: (channel: string, payload: unknown) => void,
 *           now?: () => number,
 *           listenPort?: number }} opts  listenPort overrides the stored port (tests: 0 = ephemeral).
 */
function createTvWebhook(opts) {
  const { file, safeStorage, send } = opts;
  const now = opts.now || (() => Date.now());
  let store = load();
  let server;
  let lastError;
  let accepted = 0;
  let rejected = 0;
  let lastSignalAt;
  const audit = [];
  const hits = [];
  const seen = [];
  const seenSet = new Set();

  function load() {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (j && typeof j === 'object') return { v: 1, enabled: !!j.enabled, port: validPort(j.port) ? j.port : DEFAULT_PORT, restrictToTvIps: !!j.restrictToTvIps, secret: j.secret };
    } catch {
      /* first run / corrupt → defaults */
    }
    return { v: 1, enabled: false, port: DEFAULT_PORT, restrictToTvIps: false, secret: undefined };
  }
  function persist() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  const encOk = () => {
    try {
      return !!(safeStorage && safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  };
  // Without OS encryption the passphrase is kept for this session only (in memory), never written to disk in a
  // readable form (same policy as vendorNet's sealSecret).
  const sessionSecrets = new Map();
  let sessionSeq = 0;
  function seal(s) {
    if (encOk()) return { enc: safeStorage.encryptString(s).toString('base64') };
    const ref = `s${++sessionSeq}`;
    sessionSecrets.set(ref, s);
    return { session: ref };
  }
  function unseal(x) {
    if (!x || typeof x !== 'object') return undefined;
    try {
      if (x.enc) return safeStorage.decryptString(Buffer.from(x.enc, 'base64'));
      if (x.session) return sessionSecrets.get(x.session);
      if (x.plain) return Buffer.from(x.plain, 'base64').toString('utf8'); // written by older versions
    } catch {
      return undefined;
    }
    return undefined;
  }
  // A passphrase written in the clear by an older version is re-sealed once OS encryption is available.
  if (store.secret && store.secret.plain && !store.secret.enc && encOk()) {
    const s = unseal(store.secret);
    if (s) {
      store.secret = seal(s);
      try {
        persist();
      } catch {
        /* retried on the next start */
      }
    }
  }
  function secret() {
    let s = unseal(store.secret);
    if (!s || s.length < 24) {
      s = crypto.randomBytes(24).toString('base64url'); // 32 chars, URL/JSON safe
      store.secret = seal(s);
      persist();
    }
    return s;
  }
  function checkPass(got) {
    if (typeof got !== 'string' || !got) return false;
    const want = unseal(store.secret);
    if (!want) return false;
    const a = crypto.createHash('sha256').update(want).digest();
    const b = crypto.createHash('sha256').update(got).digest();
    return crypto.timingSafeEqual(a, b);
  }

  function addAudit(kind, text) {
    const e = { ts: now(), kind, text };
    audit.push(e);
    if (audit.length > AUDIT_CAP) audit.splice(0, audit.length - AUDIT_CAP);
    try {
      send('tv-webhook-audit', e);
    } catch {
      /* renderer gone */
    }
  }

  function clientIp(req) {
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf.trim()) return cf.trim();
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
    return undefined;
  }

  function reply(res, code, obj) {
    if (res.headersSent) return;
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
    res.end(JSON.stringify(obj));
  }
  function refuse(res, code, error, ip) {
    rejected++;
    addAudit('reject', `HTTP ${code}: ${error}${ip ? ` (from ${ip})` : ''}`);
    reply(res, code, { ok: false, error });
  }

  function remember(id) {
    if (seenSet.has(id)) return false;
    seenSet.add(id);
    seen.push(id);
    if (seen.length > DEDUPE_CAP) seenSet.delete(seen.shift());
    return true;
  }

  function handler(req, res) {
    const url = String(req.url || '').split('?')[0];
    if (url !== '/tv') return reply(res, 404, { ok: false, error: 'not found' });
    if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' });
    const ip = clientIp(req);
    const t = now();
    while (hits.length && t - hits[0] >= RATE_WINDOW_MS) hits.shift();
    if (hits.length >= RATE_MAX) {
      req.resume();
      return refuse(res, 429, 'rate limit: at most 30 alerts per minute', ip);
    }
    hits.push(t);
    if (req.headers.origin !== undefined) {
      req.resume();
      return refuse(res, 403, 'browser requests are not accepted', ip);
    }
    if (store.restrictToTvIps && !(ip && TV_IPS.includes(ip))) {
      req.resume();
      return refuse(res, 403, 'source IP is not a TradingView webhook server', ip ?? 'no tunnel header');
    }
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (ct !== 'text/plain' && ct !== 'application/json') {
      req.resume();
      return refuse(res, 415, 'content-type must be text/plain or application/json', ip);
    }
    const len = Number(req.headers['content-length']);
    if (Number.isFinite(len) && len > MAX_BODY) {
      req.resume();
      return refuse(res, 413, 'body too large (max 16 KB)', ip);
    }
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > MAX_BODY) {
        done = true;
        refuse(res, 413, 'body too large (max 16 KB)', ip);
        req.destroy();
      } else chunks.push(c);
    });
    req.on('error', () => undefined);
    req.on('end', () => {
      if (done) return;
      done = true;
      const body = Buffer.concat(chunks).toString('utf8');
      const x = extract(body);
      if (x.error) return refuse(res, 400, x.error, ip);
      if (!checkPass(x.passphrase)) return refuse(res, 401, x.passphrase ? 'wrong passphrase' : 'missing passphrase', ip);
      const n = normalize(x.fields);
      if (n.error) return refuse(res, 400, n.error, ip);
      const ts = now();
      const explicit = val(x.fields.id, 64);
      const id = explicit
        ? `tv:${explicit}`
        : `h:${crypto.createHash('sha256').update(JSON.stringify(n.signal)).update(String(Math.floor(ts / 60_000))).digest('hex').slice(0, 24)}`;
      if (!remember(id)) {
        addAudit('duplicate', `duplicate alert ${id} ignored`);
        return reply(res, 200, { ok: true, duplicate: true });
      }
      const signal = { id, ts, ...n.signal };
      accepted++;
      lastSignalAt = ts;
      addAudit('signal', `${signal.action}${signal.qty ? ` ${signal.qty}` : ''}${signal.symbol ? ` ${signal.symbol}` : ''}${signal.sl ? ` SL ${signal.sl}` : ''}${signal.tp ? ` TP ${signal.tp}` : ''}${ip ? ` (from ${ip})` : ''}`);
      reply(res, 200, { ok: true, id });
      // After the reply: TradingView cancels after 3 s, the renderer's order path must not hold the response.
      setImmediate(() => {
        try {
          send('tv-signal', signal);
        } catch {
          /* renderer gone */
        }
      });
    });
  }

  function port() {
    return opts.listenPort !== undefined ? opts.listenPort : store.port;
  }

  function config() {
    return {
      enabled: store.enabled,
      port: store.port,
      restrictToTvIps: store.restrictToTvIps,
      hasPassphrase: !!unseal(store.secret),
      localUrl: `http://${HOST}:${store.port}/tv`,
      tvIps: [...TV_IPS],
    };
  }

  async function start() {
    if (server) return status();
    secret(); // generate on first start
    const s = http.createServer(handler);
    s.requestTimeout = 5000;
    s.headersTimeout = 5000;
    s.maxHeadersCount = 50;
    await new Promise((resolve) => {
      s.once('error', (e) => {
        lastError = e && e.code === 'EADDRINUSE' ? `port ${port()} is busy` : String((e && e.message) || e);
        resolve();
      });
      s.listen(port(), HOST, () => {
        server = s;
        lastError = undefined;
        resolve();
      });
    });
    if (server) addAudit('state', `listening on http://${HOST}:${server.address().port}/tv`);
    return status();
  }

  function stop() {
    return new Promise((resolve) => {
      if (!server) return resolve(status());
      const s = server;
      server = undefined;
      s.close(() => resolve(status()));
      s.closeAllConnections?.();
      addAudit('state', 'stopped');
    });
  }

  /** patch: { enabled?, port?, restrictToTvIps?, rotatePassphrase? }. Starts / stops / restarts as needed. */
  async function setConfig(patch) {
    const p = patch && typeof patch === 'object' ? patch : {};
    let restart = false;
    if (p.port !== undefined) {
      const n = Number(p.port);
      if (!validPort(n)) throw new Error('port must be an integer 1024–65535');
      if (n !== store.port) restart = true;
      store.port = n;
    }
    if (p.restrictToTvIps !== undefined) store.restrictToTvIps = !!p.restrictToTvIps;
    if (p.rotatePassphrase) {
      store.secret = undefined;
      secret();
      addAudit('state', 'passphrase rotated');
    }
    if (p.enabled !== undefined) store.enabled = !!p.enabled;
    persist();
    if (!store.enabled) await stop();
    else {
      if (restart) await stop();
      await start();
    }
    return config();
  }

  function status() {
    const addr = server ? server.address() : undefined;
    return {
      enabled: store.enabled,
      listening: !!server,
      host: HOST,
      port: addr ? addr.port : port(),
      url: `http://${HOST}:${addr ? addr.port : port()}/tv`,
      accepted,
      rejected,
      lastSignalAt,
      error: lastError,
      audit: audit.slice(-50),
    };
  }

  /** The passphrase for the user to paste into the TradingView alert (explicit Reveal/Copy button only). */
  function revealPassphrase() {
    return secret();
  }

  return { config, setConfig, start, stop, status, revealPassphrase };
}

module.exports = { createTvWebhook, extract, normalize, normAction, TV_IPS, DEFAULT_PORT, MAX_BODY, RATE_MAX };
