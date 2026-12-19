// Fills the stored Rithmic user / password into the renderer's RequestLogin message (protobuf, template id 10).
// The renderer writes the placeholders "{{user}}" (field 131003) and "{{password}}" (field 130004); this is the only
// place the real values are added, and only on Rithmic's own WebSocket (vendorNet.cjs). Any other message is passed
// through unchanged, so the secrets cannot be placed into a different request. Nothing here logs.

const F_TEMPLATE_ID = 154467;
const F_USER = 131003;
const F_PASSWORD = 130004;
const TEMPLATE_LOGIN = 10;

function readVarint(b, i) {
  let v = 0;
  let mul = 1;
  for (let n = 0; n < 10; n++) {
    if (i >= b.length) throw new Error('truncated');
    const byte = b[i++];
    v += (byte & 0x7f) * mul;
    mul *= 128;
    if (byte < 0x80) return [v, i];
  }
  throw new Error('varint too long');
}

function writeVarint(v) {
  const out = [];
  while (v >= 0x80) {
    out.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  out.push(v);
  return Buffer.from(out);
}

/** Top-level fields: { no, wt, start, end, vs } (vs = start of the value, after key / length). */
function scan(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const start = i;
    const [key, k] = readVarint(buf, i);
    i = k;
    const no = Math.floor(key / 8);
    const wt = key % 8;
    let vs = i;
    if (wt === 0) i = readVarint(buf, i)[1];
    else if (wt === 1) i += 8;
    else if (wt === 5) i += 4;
    else if (wt === 2) {
      const [len, k2] = readVarint(buf, i);
      vs = k2;
      i = k2 + len;
    } else throw new Error('wire type');
    if (i > buf.length) throw new Error('truncated');
    out.push({ no, wt, start, end: i, vs });
  }
  return out;
}

/**
 * @param {Buffer} buf  message from the renderer
 * @param {{ user?: string, password?: string }} creds
 * @returns {Buffer | null}  bytes to send, or null when the message is malformed or a login lacks stored credentials
 */
function fillRithmicLogin(buf, creds) {
  let fields;
  try {
    fields = scan(buf);
  } catch {
    return null;
  }
  const tid = fields.find((f) => f.no === F_TEMPLATE_ID && f.wt === 0);
  if (!tid || readVarint(buf, tid.vs)[0] !== TEMPLATE_LOGIN) return buf;
  const parts = [];
  for (const f of fields) {
    const value = f.wt === 2 ? buf.subarray(f.vs, f.end).toString('utf8') : undefined;
    let fill;
    if (f.no === F_USER && value === '{{user}}') fill = creds.user;
    else if (f.no === F_PASSWORD && value === '{{password}}') fill = creds.password;
    else {
      parts.push(buf.subarray(f.start, f.end));
      continue;
    }
    if (!fill) return null;
    const bytes = Buffer.from(fill, 'utf8');
    parts.push(writeVarint(f.no * 8 + 2), writeVarint(bytes.length), bytes);
  }
  return Buffer.concat(parts);
}

const F_INFRA_TYPE = 153621;

/** infra_type of a RequestLogin (1 ticker, 2 order, 3 history), or undefined for any other message. */
function rithmicLoginInfra(buf) {
  let fields;
  try {
    fields = scan(buf);
  } catch {
    return undefined;
  }
  const tid = fields.find((f) => f.no === F_TEMPLATE_ID && f.wt === 0);
  if (!tid || readVarint(buf, tid.vs)[0] !== TEMPLATE_LOGIN) return undefined;
  const inf = fields.find((f) => f.no === F_INFRA_TYPE && f.wt === 0);
  return inf ? readVarint(buf, inf.vs)[0] : 0;
}

/** Shown when a second window / tab tries the same Rithmic login (the renderer stops on it, no retry). */
const RITHMIC_IN_USE =
  'Rithmic: this login is already connected in another TradeMax window or tab — Rithmic keeps one session per login, so this one does not log in (it would log the other out). Disconnect there, or close it, then press Connect here.';

module.exports = { fillRithmicLogin, rithmicLoginInfra, RITHMIC_IN_USE };
