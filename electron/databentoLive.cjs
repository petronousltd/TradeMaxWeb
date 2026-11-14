// Databento Live API — gateway handshake (raw TCP, CRAM authentication) for the TradeMax desktop app main process.
//
// Protocol (Databento Live "raw" API, as implemented by Databento's own clients, databento-python live/gateway.py,
// common/cram.py, live/session.py):
//   - TCP to <dataset lowercased, '.' → '-'>.lsg.databento.com:13000 (GLBX.MDP3 → glbx-mdp3.lsg.databento.com).
//   - Control messages are text lines: `key=value` pairs joined by '|', terminated by '\n'.
//   - The gateway greets with `lsg_version=<v>` and sends a challenge `cram=<challenge>`.
//   - The client answers `auth=<sha256hex("<challenge>|<api key>")>-<last 5 chars of the key>|dataset=…|encoding=dbn|…`.
//     The key itself never goes on the wire; only its hash with the one-time challenge, plus the 5-char bucket id.
//   - The gateway replies `success=1|session_id=…` or `success=0|error=…`.
//   - The client then sends subscription lines (`schema=…|stype_in=…|symbols=…|snapshot=0|is_last=1`) and
//     `start_session=0`; from then on the gateway streams DBN binary (metadata header, then records).
//
// Everything that touches the API key lives here and in vendorNet.cjs. The renderer only gets the DBN bytes after a
// successful login, and may only write subscription / start_session lines (validClientLine). Nothing here logs.
const crypto = require('node:crypto');

const DEFAULT_PORT = 13000;
const BUCKET_ID_LENGTH = 5;

/** Live gateway host for a dataset code (GLBX.MDP3 → glbx-mdp3.lsg.databento.com). */
function gatewayHost(dataset) {
  return `${String(dataset).toLowerCase().replace(/\./g, '-')}.lsg.databento.com`;
}

/** CRAM response: sha256 hex of "<challenge>|<key>", a dash, and the key's last 5 characters (bucket id). */
function cramResponse(challenge, key) {
  const sha = crypto.createHash('sha256').update(`${challenge}|${key}`, 'utf8').digest('hex');
  return `${sha}-${String(key).slice(-BUCKET_ID_LENGTH)}`;
}

/** One control line → { key: value } (split on '|', each pair on its first '='). */
function parseControlLine(line) {
  const out = {};
  for (const part of String(line).replace(/\r?\n$/, '').split('|')) {
    if (!part) continue;
    const i = part.indexOf('=');
    if (i < 0) out[part] = '';
    else out[part.slice(0, i)] = part.slice(i + 1);
  }
  return out;
}

/** The authentication request line. */
function authLine(o) {
  const parts = [`auth=${cramResponse(o.challenge, o.key)}`, `dataset=${o.dataset}`, 'encoding=dbn', 'ts_out=0'];
  if (o.heartbeatS) parts.push(`heartbeat_interval_s=${o.heartbeatS}`);
  parts.push(`client=${o.client || 'TradeMax'}`);
  return `${parts.join('|')}\n`;
}

const SCHEMAS = new Set(['trades', 'mbp-1', 'mbp-10', 'mbo', 'tbbo', 'bbo-1s', 'bbo-1m', 'ohlcv-1s', 'ohlcv-1m', 'definition', 'statistics', 'status']);
const STYPES = new Set(['raw_symbol', 'instrument_id', 'continuous', 'parent']);
const SUB_FIELDS = new Set(['schema', 'stype_in', 'symbols', 'start', 'snapshot', 'id', 'is_last']);

/**
 * What the renderer may write on a Databento live connection: subscription lines and start_session — no other
 * fields (an `auth=` line or anything that could carry a secret is refused).
 */
function validClientLine(text) {
  if (typeof text !== 'string' || text.length > 64_000 || !text.endsWith('\n')) return false;
  for (const l of text.slice(0, -1).split('\n')) {
    if (l === 'start_session=0') continue;
    if (!/^[a-z_]+=[A-Za-z0-9.,_:\- ]*(\|[a-z_]+=[A-Za-z0-9.,_:\- ]*)*$/.test(l)) return false;
    const f = parseControlLine(l);
    for (const k of Object.keys(f)) if (!SUB_FIELDS.has(k)) return false;
    if (!SCHEMAS.has(f.schema) || !STYPES.has(f.stype_in) || !f.symbols) return false;
    if (f.start !== undefined && !/^\d{1,20}$/.test(f.start)) return false;
    if (f.snapshot !== undefined && !/^[01]$/.test(f.snapshot)) return false;
    if (f.is_last !== undefined && !/^[01]$/.test(f.is_last)) return false;
    if (f.id !== undefined && !/^\d{1,10}$/.test(f.id)) return false;
  }
  return true;
}

/** A gateway error with any trace of the key removed (it should never contain it; belt and braces). */
function scrub(msg, key) {
  let s = String(msg || '').slice(0, 300);
  if (key) s = s.split(key).join('***');
  return s.replace(/[\u0000-\u001f]/g, ' ').trim();
}

/**
 * Handshake state machine over a byte stream. `push(chunk)` until it reports authed; the remaining bytes (if any)
 * are DBN data for the renderer.
 *   opts: { key, dataset, client?, heartbeatS?, write(line) }
 *   push → { state: 'pending' } | { state: 'authed', sessionId, rest: Buffer } | { state: 'failed', error }
 */
function createHandshake(opts) {
  let buf = Buffer.alloc(0);
  let sentAuth = false;
  let done = false;
  return {
    push(chunk) {
      if (done) return { state: 'failed', error: 'handshake finished' };
      buf = Buffer.concat([buf, Buffer.from(chunk)]);
      for (;;) {
        const nl = buf.indexOf(0x0a);
        if (nl < 0) {
          if (buf.length > 64_000) {
            done = true;
            return { state: 'failed', error: 'unexpected gateway reply' };
          }
          return { state: 'pending' };
        }
        const line = buf.subarray(0, nl).toString('utf8');
        buf = buf.subarray(nl + 1);
        const f = parseControlLine(line);
        if (f.cram !== undefined && !sentAuth) {
          if (!opts.key) {
            done = true;
            return { state: 'failed', error: 'Databento API key not set (Tools → Connections → Databento)' };
          }
          sentAuth = true;
          opts.write(authLine({ challenge: f.cram, key: opts.key, dataset: opts.dataset, client: opts.client, heartbeatS: opts.heartbeatS }));
          continue;
        }
        if (f.success !== undefined) {
          done = true;
          if (f.success === '1') return { state: 'authed', sessionId: f.session_id || '', rest: Buffer.from(buf) };
          return { state: 'failed', error: `Databento refused the login: ${scrub(f.error || 'authentication failed', opts.key)}` };
        }
        // lsg_version greeting and other informational lines are ignored.
      }
    },
  };
}

module.exports = { DEFAULT_PORT, BUCKET_ID_LENGTH, gatewayHost, cramResponse, parseControlLine, authLine, validClientLine, createHandshake, scrub };
