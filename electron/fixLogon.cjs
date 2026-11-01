// Fills the stored FIX username / password into the renderer's Logon message (35=A) for the institutional FX venue
// connections (LMAX, Cboe FX, EBS, LSEG — vendorNet.cjs). The renderer writes the placeholders "{{username}}" in
// Username (553) and "{{password}}" in Password (554); this is the only place the real values are added, only on
// that venue's own socket, and BodyLength (9) / CheckSum (10) are recomputed. Any other message type is passed
// through unchanged (placeholders in it are refused), so the secrets cannot be placed into a different message.
// Nothing here logs.

const SOH = '\u0001';
const PLACEHOLDER = /\{\{[a-zA-Z]+\}\}/;

function checksum(s) {
  let sum = 0;
  for (const b of Buffer.from(s, 'latin1')) sum = (sum + b) % 256;
  return String(sum).padStart(3, '0');
}

/** Splits one complete FIX message into [tag, value] pairs; undefined if it is not one well-formed message. */
function parse(msg) {
  if (typeof msg !== 'string' || !msg.startsWith('8=FIX') || !msg.endsWith(SOH)) return undefined;
  const out = [];
  for (const p of msg.slice(0, -1).split(SOH)) {
    const eq = p.indexOf('=');
    if (eq <= 0 || !/^\d+$/.test(p.slice(0, eq))) return undefined;
    out.push([p.slice(0, eq), p.slice(eq + 1)]);
  }
  if (out.length < 4 || out[0][0] !== '8' || out[1][0] !== '9' || out[2][0] !== '35' || out[out.length - 1][0] !== '10') return undefined;
  if (out.filter((kv) => kv[0] === '8').length !== 1) return undefined; // exactly one message
  return out;
}

function build(fields) {
  const body = fields.slice(2, -1).map(([t, v]) => `${t}=${v}${SOH}`).join('');
  const head = `8=${fields[0][1]}${SOH}9=${Buffer.byteLength(body, 'latin1')}${SOH}`;
  return `${head}${body}10=${checksum(head + body)}${SOH}`;
}

/**
 * @param {string} text  FIX message(s) from the renderer
 * @param {{ username?: string, password?: string }} secrets
 * @returns {string | undefined} the text to send, or undefined to refuse the write
 */
function fillFixLogon(text, secrets) {
  if (typeof text !== 'string' || text.length > 1_000_000) return undefined;
  if (!PLACEHOLDER.test(text)) return text;
  // Placeholders are only allowed in a single Logon message, exactly as the whole value of 553 / 554.
  const f = parse(text);
  if (!f || f[2][1] !== 'A') return undefined;
  for (const kv of f) {
    if (!PLACEHOLDER.test(kv[1])) continue;
    if (kv[0] === '553' && kv[1] === '{{username}}' && secrets.username) kv[1] = secrets.username;
    else if (kv[0] === '554' && kv[1] === '{{password}}' && secrets.password) kv[1] = secrets.password;
    else return undefined;
  }
  return build(f);
}

module.exports = { fillFixLogon };
