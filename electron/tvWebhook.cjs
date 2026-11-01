// TradingView alert webhook receiver for the desktop app.
// Listens on 127.0.0.1 only. TradingView can only POST to a public HTTPS URL on port 443/80, so the user runs
// their own tunnel (cloudflared / ngrok) pointing at http://127.0.0.1:<port>. Every alert must carry the
// user-set passphrase; alerts are forwarded to the renderer, which logs them and (optionally) paper-trades.
const http = require('node:http');
const crypto = require('node:crypto');

const MAX_BODY = 64 * 1024;

const num = (x) => {
  if (x === undefined || x === null || x === '') return undefined;
  const v = Number(String(x).replace(/,/g, ''));
  return Number.isFinite(v) ? v : undefined;
};
const str = (x, max = 200) => (x === undefined || x === null || x === '' ? undefined : String(x).slice(0, max));

/** buy/long → buy, sell/short → sell, exit/close/flat → flat. */
function normSide(x) {
  const s = String(x ?? '').trim().toLowerCase();
  if (/^(buy|long|enter_long|entry_long|go_long)$/.test(s)) return 'buy';
  if (/^(sell|short|enter_short|entry_short|go_short)$/.test(s)) return 'sell';
  if (/^(exit|close|flat|flatten|exit_long|exit_short|close_all|closeall)$/.test(s)) return 'flat';
  return undefined;
}

/** Plain-text alerts: "BUY ES1! @ 5012.25 passphrase=…", "ticker=CL1! side=sell price=71.2". */
function parseText(text) {
  const kv = {};
  for (const m of text.matchAll(/\b([a-z_.]+)\s*[=:]\s*("[^"]*"|\S+)/gi)) kv[m[1].toLowerCase()] = m[2].replace(/^"|"$/g, '');
  const sideWord = /\b(buy|long|sell|short|exit|close|flat)\b/i.exec(text)?.[1];
  // "BUY ES1! @ …" / "SELL 2 CME_MINI:NQ1! …": the first word after the side (and optional qty) is the ticker.
  const tm = /\b(?:buy|long|sell|short|exit|close|flat)\s+(?:([0-9.]+)\s+)?(?:([A-Za-z0-9_]+):)?([A-Za-z0-9!=^.\-]+)(?=\s|$)/i.exec(text);
  const tickerWord = tm && !/^(at|now|@)$/i.test(tm[3]) ? tm[3] : undefined;
  const priceAt = /@\s*([0-9][0-9,]*\.?[0-9]*)/.exec(text)?.[1];
  // Never echo the passphrase into the alert text shown in the UI/log.
  const message = text.replace(/\b(passphrase|secret)\s*[=:]\s*("[^"]*"|\S+)/gi, '').replace(/\s{2,}/g, ' ').trim();
  return {
    ticker: kv.ticker ?? kv.symbol ?? tickerWord,
    exchange: kv.exchange ?? (tm && tickerWord ? tm[2] : undefined),
    price: kv.price ?? kv.close ?? priceAt,
    side: kv.side ?? kv.action ?? sideWord,
    qty: kv.qty ?? kv.contracts ?? kv.quantity ?? tm?.[1],
    stop: kv.stop ?? kv.sl,
    target: kv.target ?? kv.tp,
    interval: kv.interval,
    passphrase: kv.passphrase ?? kv.secret,
    message,
  };
}

/**
 * Parses a TradingView webhook body (JSON or plain text) into a normalized alert. Never throws.
 * Returns { ok: true, alert, passphrase } or { ok: false, error }. The passphrase is returned separately and
 * never included in the alert object forwarded to the UI.
 */
function parseTvAlert(body) {
  const text = String(body ?? '').trim();
  if (!text) return { ok: false, error: 'empty body' };
  let f;
  let format = 'text';
  if (text.startsWith('{')) {
    let j;
    try {
      j = JSON.parse(text);
    } catch {
      return { ok: false, error: 'invalid JSON' };
    }
    if (!j || typeof j !== 'object' || Array.isArray(j)) return { ok: false, error: 'JSON must be an object' };
    format = 'json';
    const so = j.strategy && typeof j.strategy === 'object' ? j.strategy : {};
    const order = so.order && typeof so.order === 'object' ? so.order : {};
    f = {
      ticker: j.ticker ?? j.symbol ?? j.tickerid,
      exchange: j.exchange,
      price: j.price ?? j.close ?? order.price,
      // strategy.order.action (nested or flattened key) wins over a generic side/action field.
      side: order.action ?? j['strategy.order.action'] ?? j.side ?? j.action ?? j.order_action ?? j.signal,
      qty: order.contracts ?? j['strategy.order.contracts'] ?? j.qty ?? j.contracts ?? j.quantity ?? j.size,
      stop: j.stop ?? j.sl ?? j.stop_loss,
      target: j.target ?? j.tp ?? j.take_profit,
      interval: j.interval,
      passphrase: j.passphrase ?? j.secret,
      message: j.message ?? j.comment ?? j.text ?? order.comment,
      position: so.market_position ?? j['strategy.market_position'] ?? j.position ?? j.market_position,
      action: order.action ?? j['strategy.order.action'],
    };
  } else f = parseText(text);

  let side = normSide(f.side);
  // A strategy that went flat reports market_position "flat" with the closing order's action.
  if (String(f.position ?? '').toLowerCase() === 'flat') side = 'flat';
  const alert = {
    format,
    ticker: str(f.ticker, 64),
    exchange: str(f.exchange, 32),
    price: num(f.price),
    side,
    qty: num(f.qty),
    stop: num(f.stop),
    target: num(f.target),
    interval: str(f.interval, 16),
    message: str(f.message, 500),
  };
  if (format === 'json' && (f.action !== undefined || f.position !== undefined))
    alert.strategy = { action: str(f.action, 16), contracts: num(f.qty), position: str(f.position, 16) };
  return { ok: true, alert, passphrase: f.passphrase === undefined || f.passphrase === null ? undefined : String(f.passphrase) };
}

/** Shortest passphrase the listener accepts (guessable ones are refused outright). */
const MIN_SECRET = 16;

/** Constant-time passphrase check. A missing or short expected secret never matches (webhooks need a real secret). */
function checkSecret(expected, got) {
  if (typeof expected !== 'string' || expected.length < MIN_SECRET || typeof got !== 'string') return false;
  const a = crypto.createHash('sha256').update(expected).digest();
  const b = crypto.createHash('sha256').update(got).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * HTTP listener. opts: { port, host='127.0.0.1', secret, onAlert(alert) }.
 * Responses: 200 accepted, 400 unparseable, 401 bad passphrase, 405 not POST, 413 too large, 429 flood.
 */
function createTvWebhookServer(opts) {
  const host = '127.0.0.1'; // never configurable: exposure is the user's tunnel, not a LAN bind
  let port = opts.port;
  let secret = opts.secret ?? '';
  let server;
  let seq = 0;
  let accepted = 0;
  let rejected = 0;
  let lastError;
  const recent = [];
  // Wrong-passphrase lockout: 10 failures within 10 minutes close the door for 10 minutes (no online guessing).
  const failures = [];
  let lockedUntil = 0;

  const reply = (res, code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  };

  const handler = (req, res) => {
    if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) return reply(res, 200, { ok: true, service: 'TradeMax TradingView webhook' });
    if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' });
    // TradingView posts server-to-server; a browser page (any website the user visits) always sends an Origin.
    if (req.headers.origin) return reply(res, 403, { ok: false, error: 'browser requests are not accepted' });
    const now = Date.now();
    if (now < lockedUntil) return reply(res, 429, { ok: false, error: 'too many wrong passphrases — try again later' });
    while (recent.length && now - recent[0] > 1000) recent.shift();
    if (recent.length >= 20) return reply(res, 429, { ok: false, error: 'too many alerts' });
    recent.push(now);
    let size = 0;
    const chunks = [];
    let aborted = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        aborted = true;
        reply(res, 413, { ok: false, error: 'body too large' });
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (aborted) return;
      const parsed = parseTvAlert(Buffer.concat(chunks).toString('utf8'));
      if (!parsed.ok) {
        rejected++;
        return reply(res, 400, { ok: false, error: parsed.error });
      }
      if (!checkSecret(secret, parsed.passphrase)) {
        rejected++;
        const t = Date.now();
        failures.push(t);
        while (failures.length && t - failures[0] > 600_000) failures.shift();
        if (failures.length >= 10) {
          lockedUntil = t + 600_000;
          failures.length = 0;
          lastError = 'locked for 10 minutes after 10 wrong passphrases';
        }
        return reply(res, 401, { ok: false, error: 'bad passphrase' });
      }
      accepted++;
      const alert = { id: ++seq, receivedAt: Date.now(), ...parsed.alert };
      try {
        opts.onAlert(alert);
      } catch {
        /* renderer gone */
      }
      reply(res, 200, { ok: true, id: alert.id });
    });
    req.on('error', () => undefined);
  };

  return {
    start() {
      return new Promise((resolve, reject) => {
        if (!secret) return reject(new Error('set a passphrase first'));
        server = http.createServer(handler);
        server.once('error', (e) => {
          lastError = e.code === 'EADDRINUSE' ? `port ${port} is busy` : String(e.message || e);
          server = undefined;
          reject(new Error(lastError));
        });
        server.listen(port, host, () => {
          lastError = undefined;
          resolve(server.address().port);
        });
      });
    },
    stop() {
      return new Promise((resolve) => {
        if (!server) return resolve();
        const s = server;
        server = undefined;
        s.close(() => resolve());
        s.closeAllConnections?.();
      });
    },
    configure(next) {
      if (next.port !== undefined) port = next.port;
      if (next.secret !== undefined) secret = next.secret;
    },
    status() {
      return { listening: !!server, host, port: server ? server.address().port : port, accepted, rejected, error: lastError };
    },
  };
}

/** POSTs a sample alert to the local listener (Tools → Test). */
function postTestAlert(port, secret) {
  const body = JSON.stringify({ passphrase: secret, ticker: 'TEST', price: 100, side: 'buy', qty: 1, message: 'TradeMax webhook test' });
  return new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/webhook', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, timeout: 5000 },
      (res) => {
        let t = '';
        res.on('data', (c) => (t += c));
        res.on('end', () => resolve({ status: res.statusCode, body: t }));
      },
    );
    req.on('error', (e) => resolve({ status: 0, body: String(e.message || e) }));
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(body);
  });
}

module.exports = { parseTvAlert, checkSecret, normSide, createTvWebhookServer, postTestAlert, MIN_SECRET };
