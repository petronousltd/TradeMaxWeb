// Email alerts for Tools → Notifications: a small SMTP client (no dependency) and the MIME message.
//
// TLS on port 465, or STARTTLS on 587 (the upgrade is required: the password is never sent in clear text). The
// server's certificate is checked. AUTH PLAIN with the user's app password (Gmail / Yahoo / iCloud / Zoho …).
// The message is multipart/related: an HTML body with the chart image inline (cid:chart) and a plain-text part.
// Used by electron/notifyOut.cjs. Notifications only.
const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');

const TIMEOUT_MS = 30_000;

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const wrap = (s, n = 76) => s.replace(new RegExp(`(.{${n}})`, 'g'), '$1\r\n').replace(/\r\n$/, '');
/** RFC 2047 encoded header word (UTF-8, base64). */
const hdr = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);
const htmlToText = (h) =>
  String(h)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/** The MIME message (CRLF lines, base64 parts — no line starts with a dot, so no dot-stuffing is needed). */
function buildMime({ from, to, subject, html, png, now = new Date(), id = crypto.randomBytes(8).toString('hex') }) {
  const rel = `rel_${id}`;
  const alt = `alt_${id}`;
  const lines = [
    `From: TradeMax <${from}>`,
    `To: <${to}>`,
    `Subject: ${hdr(subject)}`,
    `Date: ${now.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${id}.trademax@${String(from).split('@')[1] || 'localhost'}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/related; boundary="${rel}"`,
    '',
    `--${rel}`,
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    '',
    `--${alt}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap(b64(htmlToText(html))),
    `--${alt}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap(b64(html)),
    `--${alt}--`,
  ];
  if (png) {
    lines.push(`--${rel}`, 'Content-Type: image/png; name="chart.png"', 'Content-Transfer-Encoding: base64', 'Content-ID: <chart>', 'Content-Disposition: inline; filename="chart.png"', '', wrap(Buffer.from(png).toString('base64')));
  }
  lines.push(`--${rel}--`, '');
  return lines.join('\r\n');
}

/** Reads SMTP replies ("250-…" continuation lines until "250 …"). */
function replies(sock) {
  let buf = '';
  let cur = [];
  const waiting = [];
  const ready = [];
  let err;
  const flush = () => {
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      const m = line.match(/^(\d{3})([ -]?)(.*)$/);
      if (!m) continue;
      cur.push(m[3]);
      if (m[2] !== '-') {
        const r = { code: Number(m[1]), text: cur.join('\n') };
        cur = [];
        const w = waiting.shift();
        if (w) w.res(r);
        else ready.push(r);
      }
    }
  };
  const onData = (d) => {
    buf += d.toString('utf8');
    flush();
  };
  const onErr = (e) => {
    err = err || e;
    while (waiting.length) waiting.shift().rej(err);
  };
  const onClose = () => onErr(new Error('The mail server closed the connection.'));
  sock.on('data', onData);
  sock.on('error', onErr);
  sock.on('close', onClose);
  return {
    next: () => (ready.length ? Promise.resolve(ready.shift()) : err ? Promise.reject(err) : new Promise((res, rej) => waiting.push({ res, rej }))),
    detach: () => {
      sock.removeListener('data', onData);
      sock.removeListener('error', onErr);
      sock.removeListener('close', onClose);
    },
  };
}

/**
 * Sends one message. opts: { host, port, user, pass, from, to, mime, connect? } — `connect` is for tests (returns a
 * plain socket and skips TLS); in the app the socket is TLS (465) or upgraded with STARTTLS (587).
 */
async function smtpSend(opts) {
  const { host, port, user, pass, from, to, mime } = opts;
  let sock;
  const timer = setTimeout(() => sock && sock.destroy(new Error('The mail server did not answer in time.')), TIMEOUT_MS);
  const open = () =>
    new Promise((res, rej) => {
      if (opts.connect) {
        const s = opts.connect();
        s.once('connect', () => res(s));
        s.once('error', rej);
        return;
      }
      const s = port === 465 ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
      s.once(port === 465 ? 'secureConnect' : 'connect', () => res(s));
      s.once('error', rej);
    });
  try {
    sock = await open();
    let rd = replies(sock);
    const cmd = async (line, ok, what) => {
      if (line !== undefined) sock.write(`${line}\r\n`);
      const r = await rd.next();
      if (!ok.includes(r.code)) throw new Error(`${what}: ${r.code} ${r.text.split('\n')[0].slice(0, 200)}`);
      return r;
    };
    await cmd(undefined, [220], 'Greeting');
    const ehlo = await cmd('EHLO trademax.local', [250], 'EHLO');
    if (!opts.connect && port !== 465) {
      if (!/STARTTLS/i.test(ehlo.text)) throw new Error('The mail server does not offer STARTTLS on this port — use port 465.');
      await cmd('STARTTLS', [220], 'STARTTLS');
      rd.detach();
      sock = await new Promise((res, rej) => {
        const t = tls.connect({ socket: sock, servername: host });
        t.once('secureConnect', () => res(t));
        t.once('error', rej);
      });
      rd = replies(sock);
      await cmd('EHLO trademax.local', [250], 'EHLO');
    }
    try {
      await cmd(`AUTH PLAIN ${b64(`\0${user}\0${pass}`)}`, [235], 'Sign-in');
    } catch (e) {
      throw new Error(/^Sign-in: 5/.test(e.message) ? 'The mail server refused the sign-in: use an app password (Gmail / Yahoo / iCloud: create one in your account’s security settings), not your normal password.' : e.message);
    }
    await cmd(`MAIL FROM:<${from}>`, [250], 'Sender');
    await cmd(`RCPT TO:<${to}>`, [250, 251], 'Recipient');
    await cmd('DATA', [354], 'DATA');
    sock.write(mime.endsWith('\r\n') ? mime : `${mime}\r\n`);
    await cmd('.', [250], 'Message');
    sock.write('QUIT\r\n');
    return true;
  } finally {
    clearTimeout(timer);
    const s = sock;
    if (s) setTimeout(() => s.destroy(), 200);
  }
}

module.exports = { buildMime, smtpSend, htmlToText };
