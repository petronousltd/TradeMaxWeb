// Telegram / WhatsApp notifications (Tools → Notifications). Notifications only: nothing here can place a trade.
//
// The renderer sends { channel, text, caption, image } (image = a PNG of the chart as base64). This module adds the
// user's credentials and calls one of these hosts:
//   Telegram Bot API          https://api.telegram.org          (bot token + chat id)
//   WhatsApp Cloud API (Meta) https://graph.facebook.com        (access token + phone number id + recipient)
//   CallMeBot WhatsApp        https://api.callmebot.com         (phone + api key; text only, no images)
//   Email (SMTP)              the user's mail server, TLS 465 / STARTTLS 587 (app password; electron/notifyEmail.cjs)
// Credentials are encrypted with the OS keychain (safeStorage) in userData/notify.json, kept in memory for this
// session only when encryption is unavailable, never logged and never sent back to the renderer (status reports
// only "configured" and a masked hint). Error texts are scrubbed of anything that could echo a secret.
const fs = require('node:fs');
const { buildMime, smtpSend } = require('./notifyEmail.cjs');
const path = require('node:path');

const TG_HOST = 'https://api.telegram.org';
const WA_HOST = 'https://graph.facebook.com';
const WA_VER = 'v21.0';
const CMB_HOST = 'https://api.callmebot.com';

const TG_TOKEN_RE = /^\d{5,12}:[A-Za-z0-9_-]{30,64}$/;
const TG_CHAT_RE = /^(-?\d{1,20}|@[A-Za-z0-9_]{5,32})$/;
const WA_TOKEN_RE = /^[A-Za-z0-9_\-.|]{20,1024}$/;
const WA_PHONE_ID_RE = /^\d{6,20}$/;
const PHONE_RE = /^\d{7,15}$/;
const CMB_KEY_RE = /^[A-Za-z0-9]{4,40}$/;
const HOST_RE = /^(?=.{4,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/i;
const EMAIL_RE = /^[^\s@<>()",;:]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const MAX_HTML = 200_000;

const MAX_TEXT = 4096;
const MAX_CAPTION = 1024;
const MAX_IMAGE = 8 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
/** Defence in depth (the renderer has its own, user-set limit): per channel. */
const MIN_GAP_MS = 1000;
const HARD_PER_MIN = 30;

/** digits only ("+234 801-234" → "234801234"). */
const digits = (s) => String(s ?? '').replace(/[^\d]/g, '');
const mask = (s) => {
  const v = String(s ?? '');
  return v.length <= 4 ? '••••' : `••••${v.slice(-4)}`;
};

/** Validates Telegram credentials; returns the cleaned value or an error text. */
function checkTelegram(c) {
  const token = String((c && c.token) ?? '').trim();
  const chatId = String((c && c.chatId) ?? '').trim();
  if (!TG_TOKEN_RE.test(token)) return { error: 'That does not look like a bot token (it looks like 123456789:AA…, from @BotFather).' };
  if (!TG_CHAT_RE.test(chatId)) return { error: 'The chat id is a number (e.g. 123456789, or -100… for a group/channel) or a public @channelname.' };
  return { value: { token, chatId } };
}

/** Validates WhatsApp credentials (mode "cloud" or "callmebot"). */
function checkWhatsApp(c) {
  const mode = c && c.mode === 'callmebot' ? 'callmebot' : 'cloud';
  const to = digits(c && c.to);
  if (!PHONE_RE.test(to)) return { error: 'The recipient number must be in international format with the country code (e.g. +2348012345678).' };
  if (mode === 'cloud') {
    const token = String((c && c.token) ?? '').trim();
    const phoneId = digits(c && c.phoneId);
    if (!WA_TOKEN_RE.test(token)) return { error: 'The access token is missing or has unexpected characters (copy it from Meta → WhatsApp → API Setup).' };
    if (!WA_PHONE_ID_RE.test(phoneId)) return { error: 'The phone number ID is the long number under “From” in Meta → WhatsApp → API Setup (not the phone number).' };
    return { value: { mode, token, phoneId, to } };
  }
  const apiKey = String((c && c.apiKey) ?? '').trim();
  if (!CMB_KEY_RE.test(apiKey)) return { error: 'The CallMeBot api key is the short code CallMeBot sent you on WhatsApp.' };
  return { value: { mode, apiKey, to } };
}

/** Validates email (SMTP) settings: host, port 465 / 587, user, app password, recipient. */
function checkEmail(c) {
  const host = String((c && c.host) ?? '').trim().toLowerCase();
  const port = Number(c && c.port);
  const user = String((c && c.user) ?? '').trim();
  const pass = String((c && c.pass) ?? '').replace(/\s+/g, '');
  const to = String((c && c.to) ?? '').trim() || user;
  if (!HOST_RE.test(host)) return { error: 'The SMTP server looks like smtp.gmail.com.' };
  if (port !== 465 && port !== 587) return { error: 'Use port 465 (TLS) or 587 (STARTTLS).' };
  if (!user || user.length > 254) return { error: 'Type the email account (user name) to sign in with.' };
  if (pass.length < 4 || pass.length > 200) return { error: 'Paste the app password for that account.' };
  if (!EMAIL_RE.test(to)) return { error: 'The “send to” address does not look like an email address.' };
  const from = EMAIL_RE.test(user) ? user : to;
  return { value: { host, port, user, pass, from, to } };
}

/** Checks the renderer's send request; returns the cleaned request or an error text. */
function checkSend(p) {
  if (!p || typeof p !== 'object') return { error: 'Bad request.' };
  const channel = p.channel === 'telegram' || p.channel === 'whatsapp' || p.channel === 'email' ? p.channel : undefined;
  if (!channel) return { error: 'Unknown channel.' };
  // Email: caption = subject, text = the HTML body.
  const text = String(p.text ?? '').slice(0, channel === 'email' ? MAX_HTML : MAX_TEXT);
  const caption = String(p.caption ?? '').slice(0, channel === 'email' ? 300 : MAX_CAPTION);
  let image;
  if (p.image != null && p.image !== '') {
    const b64 = String(p.image).replace(/^data:image\/png;base64,/, '');
    if (!/^[A-Za-z0-9+/]+=*$/.test(b64)) return { error: 'The chart image is not base64 PNG.' };
    image = Buffer.from(b64, 'base64');
    if (image.length > MAX_IMAGE) return { error: 'The chart image is too large.' };
    // PNG signature.
    if (image.length < 8 || image.readUInt32BE(0) !== 0x89504e47) return { error: 'The chart image is not a PNG.' };
  }
  if (!text && !caption && !image) return { error: 'Nothing to send.' };
  return { value: { channel, text, caption, image } };
}

/** multipart/form-data body (fields + one file) as a Buffer. */
function multipart(fields, file) {
  const boundary = `----trademax${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`, 'utf8'));
  }
  if (file) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`, 'utf8'));
    parts.push(file.data);
    parts.push(Buffer.from('\r\n', 'utf8'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
}

/**
 * @param {{ ipcMain: any, net: { fetch: typeof fetch }, safeStorage: any, userData: string, now?: () => number }} deps
 */
function registerNotifyOut({ ipcMain, net, safeStorage, userData, now = () => Date.now(), smtp = smtpSend }) {
  const file = path.join(userData, 'notify.json');
  /** @type {{ telegram?: { enc: string }, whatsapp?: { enc: string } }} */
  let disk = {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const ch of ['telegram', 'whatsapp', 'email']) if (raw && raw[ch] && typeof raw[ch].enc === 'string') disk[ch] = { enc: raw[ch].enc };
  } catch {
    /* first run */
  }
  const session = new Map();
  const sent = { telegram: [], whatsapp: [], email: [] };

  const encOk = () => {
    try {
      return !!(safeStorage && safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  };
  const persist = () => {
    try {
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(disk));
      fs.renameSync(tmp, file);
    } catch {
      /* settings dir not writable: kept for this session */
    }
  };
  const creds = (ch) => {
    if (session.has(ch)) return session.get(ch);
    const e = disk[ch];
    if (!e) return undefined;
    try {
      return JSON.parse(safeStorage.decryptString(Buffer.from(e.enc, 'base64')));
    } catch {
      return undefined;
    }
  };
  const secrets = () => {
    const out = [];
    for (const ch of ['telegram', 'whatsapp', 'email']) {
      const c = creds(ch);
      if (c) for (const k of ['token', 'apiKey', 'pass']) if (c[k]) out.push(String(c[k]));
    }
    return out;
  };
  /** Error text without anything that could echo a secret. */
  const clean = (s) => {
    let t = String(s ?? '');
    for (const v of secrets()) if (v) t = t.split(v).join('•••');
    return t.replace(/bot\d{5,12}:[A-Za-z0-9_-]+/g, 'bot•••').replace(/(apikey|access_token)=[^&\s]+/gi, '$1=•••').slice(0, 300);
  };
  const status = () => {
    const tg = creds('telegram');
    const wa = creds('whatsapp');
    const em = creds('email');
    const stored = (ch) => (session.has(ch) ? 'session' : disk[ch] ? 'encrypted' : 'none');
    return {
      desktop: true,
      telegram: tg ? { configured: true, hint: mask(tg.chatId), stored: stored('telegram') } : { configured: false, stored: 'none' },
      whatsapp: wa ? { configured: true, mode: wa.mode, hint: mask(wa.to), stored: stored('whatsapp') } : { configured: false, stored: 'none' },
      email: em ? { configured: true, hint: `${String(em.to).slice(0, 2)}•••@${String(em.to).split('@')[1] || ''}`, host: em.host, stored: stored('email') } : { configured: false, stored: 'none' },
    };
  };
  const save = (ch, value) => {
    session.delete(ch);
    if (!value) delete disk[ch];
    else if (encOk()) disk[ch] = { enc: safeStorage.encryptString(JSON.stringify(value)).toString('base64') };
    else {
      delete disk[ch];
      session.set(ch, value);
    }
    persist();
  };

  const call = async (url, init) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const r = await net.fetch(url, { ...init, signal: ctl.signal, credentials: 'omit', redirect: 'error', cache: 'no-store' });
      const text = await r.text();
      let j;
      try {
        j = JSON.parse(text);
      } catch {
        j = undefined;
      }
      return { status: r.status, ok: r.ok, j, text };
    } catch (e) {
      if (ctl.signal.aborted) throw new Error('The server did not answer in time.');
      throw new Error(clean(e && e.message ? e.message : e));
    } finally {
      clearTimeout(timer);
    }
  };

  // ── Telegram ──
  const tgErr = (r) => {
    const d = (r.j && r.j.description) || r.text;
    if (r.status === 401 || r.status === 404) return 'Telegram refused the bot token (check it in @BotFather).';
    if (r.status === 403) return 'The bot cannot message this chat: open the bot in Telegram and press Start (for a group or channel, add the bot first).';
    if (r.status === 400 && /chat not found/i.test(d)) return 'Telegram: chat not found — press Start in the bot, then use “Find my chat id”.';
    if (r.status === 429) return `Telegram rate limit — retry in ${(r.j && r.j.parameters && r.j.parameters.retry_after) || 30} s.`;
    return `Telegram error ${r.status}: ${clean(d)}`;
  };
  const tgSend = async (c, req) => {
    const base = `${TG_HOST}/bot${c.token}`;
    if (req.image) {
      const mp = multipart({ chat_id: c.chatId, caption: req.caption || undefined, parse_mode: req.caption ? 'HTML' : undefined }, { field: 'photo', name: 'chart.png', type: 'image/png', data: req.image });
      const r = await call(`${base}/sendPhoto`, { method: 'POST', headers: { 'Content-Type': mp.type }, body: mp.body });
      if (!r.ok || !(r.j && r.j.ok)) throw new Error(tgErr(r));
    }
    const body = req.image ? (req.text && req.text !== req.caption ? req.text : '') : req.text || req.caption;
    if (body) {
      const r = await call(`${base}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: c.chatId, text: body, parse_mode: 'HTML', disable_web_page_preview: true }),
      });
      if (!r.ok || !(r.j && r.j.ok)) throw new Error(tgErr(r));
    }
  };

  // ── WhatsApp Cloud API ──
  const waErr = (r) => {
    const e = (r.j && r.j.error) || {};
    const code = Number(e.code);
    if (r.status === 401 || code === 190) return 'WhatsApp refused the access token (it may have expired: temporary tokens last 24 h — create a permanent system-user token in Meta Business settings).';
    if (code === 131030) return 'This recipient is not allowed yet: with a test number, add it under “To” in Meta → WhatsApp → API Setup and verify it.';
    if (code === 131047 || code === 131026) return 'WhatsApp only delivers free-form messages within 24 h of the recipient messaging your business number: send any message to that number from WhatsApp, then retry.';
    if (r.status === 429 || code === 130429 || code === 131056) return 'WhatsApp rate limit — retry in a minute.';
    return `WhatsApp error ${r.status}${e.code ? ` (${e.code})` : ''}: ${clean(e.message || r.text)}`;
  };
  const waSend = async (c, req) => {
    const base = `${WA_HOST}/${WA_VER}/${c.phoneId}`;
    const auth = { Authorization: `Bearer ${c.token}` };
    const msg = async (payload) => {
      const r = await call(`${base}/messages`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: c.to, ...payload }) });
      if (!r.ok) throw new Error(waErr(r));
    };
    if (req.image) {
      const mp = multipart({ messaging_product: 'whatsapp', type: 'image/png' }, { field: 'file', name: 'chart.png', type: 'image/png', data: req.image });
      const up = await call(`${base}/media`, { method: 'POST', headers: { ...auth, 'Content-Type': mp.type }, body: mp.body });
      if (!up.ok || !(up.j && up.j.id)) throw new Error(waErr(up));
      await msg({ type: 'image', image: { id: String(up.j.id), caption: req.caption || undefined } });
    }
    const body = req.image ? (req.text && req.text !== req.caption ? req.text : '') : req.text || req.caption;
    if (body) await msg({ type: 'text', text: { body, preview_url: false } });
  };

  // ── CallMeBot (text only) ──
  const cmbSend = async (c, req) => {
    const body = (req.text || req.caption).slice(0, 2000);
    if (!body) return;
    const q = `phone=${encodeURIComponent(c.to)}&text=${encodeURIComponent(body)}&apikey=${encodeURIComponent(c.apiKey)}`;
    const r = await call(`${CMB_HOST}/whatsapp.php?${q}`, { method: 'GET' });
    if (!r.ok || /APIKey is invalid|not valid|error/i.test(r.text.slice(0, 400))) throw new Error(`CallMeBot: ${r.ok ? 'the api key or phone was refused' : `HTTP ${r.status}`} — ${clean(r.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 160)}`);
  };

  const gate = (ch) => {
    const t = now();
    const list = sent[ch];
    while (list.length && list[0] <= t - 60_000) list.shift();
    if (list.length && t - list[list.length - 1] < MIN_GAP_MS) return 'Sending too fast — retry in a second.';
    if (list.length >= HARD_PER_MIN) return `More than ${HARD_PER_MIN} messages in a minute on this channel — held back.`;
    list.push(t);
    return undefined;
  };

  ipcMain.handle('notify-status', () => status());

  ipcMain.handle('notify-set', (_e, ch, value) => {
    if (ch !== 'telegram' && ch !== 'whatsapp' && ch !== 'email') return { ...status(), error: 'Unknown channel.' };
    if (value == null || value === '') {
      save(ch, undefined);
      return status();
    }
    const r = ch === 'telegram' ? checkTelegram(value) : ch === 'email' ? checkEmail(value) : checkWhatsApp(value);
    if (r.error) return { ...status(), error: r.error };
    save(ch, r.value);
    return status();
  });

  // Telegram helper: the chat ids that recently messaged the bot (after the user pressed Start), from getUpdates.
  ipcMain.handle('notify-tg-chats', async (_e, token) => {
    const saved = creds('telegram');
    const t = String(token ?? '').trim() || (saved && saved.token) || '';
    if (!TG_TOKEN_RE.test(t)) return { error: 'Paste the bot token first.' };
    try {
      const r = await call(`${TG_HOST}/bot${t}/getUpdates?limit=50`, { method: 'GET' });
      if (!r.ok || !(r.j && r.j.ok)) return { error: tgErr(r).split(t).join('•••') };
      const seen = new Map();
      for (const u of r.j.result || []) {
        const chat = (u.message && u.message.chat) || (u.channel_post && u.channel_post.chat) || (u.my_chat_member && u.my_chat_member.chat);
        if (chat && chat.id != null) seen.set(String(chat.id), String(chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || chat.type || '').slice(0, 60));
      }
      return { chats: [...seen].map(([id, name]) => ({ id, name })) };
    } catch (e) {
      return { error: clean(e && e.message ? e.message : e).split(t).join('•••') };
    }
  });

  ipcMain.handle('notify-send', async (_e, payload) => {
    const r = checkSend(payload);
    if (r.error) return { ok: false, error: r.error };
    const req = r.value;
    const c = creds(req.channel);
    if (!c) return { ok: false, error: `Connect ${req.channel === 'telegram' ? 'Telegram' : req.channel === 'email' ? 'email' : 'WhatsApp'} first.` };
    const held = gate(req.channel);
    if (held) return { ok: false, error: held, retryable: true };
    try {
      if (req.channel === 'email') {
        const mime = buildMime({ from: c.from, to: c.to, subject: req.caption || 'TradeMax alert', html: req.text || req.caption, png: req.image });
        await smtp({ host: c.host, port: c.port, user: c.user, pass: c.pass, from: c.from, to: c.to, mime });
        return { ok: true, imageSent: !!req.image };
      }
      if (req.channel === 'telegram') await tgSend(c, req);
      else if (c.mode === 'callmebot') await cmbSend(c, req);
      else await waSend(c, req);
      return { ok: true, imageSent: !!req.image && !(req.channel === 'whatsapp' && c.mode === 'callmebot') };
    } catch (e) {
      return { ok: false, error: clean(e && e.message ? e.message : e), retryable: true };
    }
  });
}

module.exports = { registerNotifyOut, checkTelegram, checkWhatsApp, checkEmail, checkSend, multipart };
