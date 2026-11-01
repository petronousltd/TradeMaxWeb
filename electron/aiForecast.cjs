// Kumo AI — NVIDIA-hosted language model for market forecasts (Indicators → Institutional → Kumo AI).
//
// The renderer sends a prompt built from the chart's own analysis; this module adds the user's NVIDIA API key and
// calls NVIDIA's OpenAI-compatible endpoint. The key never leaves the main process: it is encrypted with the OS
// keychain (safeStorage) at rest, kept in memory only for this session when encryption is unavailable, never logged
// and never sent back to the renderer. The host is fixed (no user-supplied URL), so the key can only go to NVIDIA.
const fs = require('node:fs');
const path = require('node:path');

const HOST = 'https://integrate.api.nvidia.com';
const DEFAULT_MODEL = 'meta/llama-3.3-70b-instruct';
const KEY_RE = /^nvapi-[A-Za-z0-9_-]{20,200}$/;
const MODEL_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:-]+$/;
const MAX_PROMPT = 60_000;
const MIN_GAP_MS = 4000;
const TIMEOUT_MS = 90_000;

/**
 * @param {{ ipcMain: any, net: { fetch: typeof fetch }, safeStorage: any, userData: string }} deps
 */
function registerAiForecast({ ipcMain, net, safeStorage, userData }) {
  const file = path.join(userData, 'ai.json');
  let cfg = { model: DEFAULT_MODEL, key: undefined };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof raw.model === 'string' && MODEL_RE.test(raw.model)) cfg.model = raw.model;
    if (raw.key && typeof raw.key.enc === 'string') cfg.key = { enc: raw.key.enc };
  } catch {
    /* first run */
  }
  let sessionKey; // used when the OS cannot encrypt: never written to disk
  let busy = false;
  let lastCall = 0;

  const encOk = () => {
    try {
      return !!(safeStorage && safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  };
  const persist = () => {
    try {
      fs.writeFileSync(file, JSON.stringify({ model: cfg.model, key: cfg.key }, null, 2));
    } catch {
      /* settings dir not writable: kept for this session */
    }
  };
  const key = () => {
    if (sessionKey) return sessionKey;
    if (!cfg.key) return undefined;
    try {
      return safeStorage.decryptString(Buffer.from(cfg.key.enc, 'base64'));
    } catch {
      return undefined;
    }
  };
  const status = () => ({ hasKey: !!key(), model: cfg.model, stored: cfg.key ? 'encrypted' : sessionKey ? 'session' : 'none' });
  /** Error text from NVIDIA without anything that could echo the key. */
  const clean = (s) => String(s ?? '').replace(/nvapi-[A-Za-z0-9_-]+/g, 'nvapi-…').slice(0, 300);

  const call = async (pathname, init) => {
    const k = key();
    if (!k) throw new Error('Add your NVIDIA API key first.');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const r = await net.fetch(HOST + pathname, {
        ...init,
        signal: ctl.signal,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        headers: { Authorization: `Bearer ${k}`, Accept: 'application/json', ...(init && init.body ? { 'Content-Type': 'application/json' } : {}) },
      });
      const text = await r.text();
      if (r.status === 401 || r.status === 403) throw new Error('NVIDIA refused the API key (check it, or create a new one at build.nvidia.com).');
      if (r.status === 429) throw new Error('NVIDIA rate limit reached — wait a minute and try again.');
      if (!r.ok) throw new Error(`NVIDIA error ${r.status}: ${clean(text)}`);
      try {
        return JSON.parse(text);
      } catch {
        throw new Error('NVIDIA returned something that is not JSON.');
      }
    } catch (e) {
      if (ctl.signal.aborted) throw new Error('NVIDIA did not answer in time.');
      throw new Error(clean(e && e.message ? e.message : e));
    } finally {
      clearTimeout(timer);
    }
  };

  ipcMain.handle('ai-status', () => status());

  ipcMain.handle('ai-set-key', (_e, k) => {
    const v = typeof k === 'string' ? k.trim() : '';
    if (!v) {
      cfg.key = undefined;
      sessionKey = undefined;
      persist();
      return status();
    }
    if (!KEY_RE.test(v)) return { ...status(), error: 'That does not look like an NVIDIA API key (it starts with "nvapi-").' };
    if (encOk()) {
      cfg.key = { enc: safeStorage.encryptString(v).toString('base64') };
      sessionKey = undefined;
    } else {
      cfg.key = undefined;
      sessionKey = v;
    }
    persist();
    return status();
  });

  ipcMain.handle('ai-set-model', (_e, m) => {
    const v = String(m ?? '').trim();
    if (!MODEL_RE.test(v)) return { ...status(), error: 'Model ids look like "vendor/model-name".' };
    cfg.model = v;
    persist();
    return status();
  });

  ipcMain.handle('ai-models', async () => {
    try {
      const j = await call('/v1/models', { method: 'GET' });
      const ids = Array.isArray(j && j.data) ? j.data.map((m) => String(m && m.id)).filter((id) => MODEL_RE.test(id)) : [];
      return { models: [...new Set(ids)].sort().slice(0, 400) };
    } catch (e) {
      return { error: String(e.message || e) };
    }
  });

  ipcMain.handle('ai-forecast', async (_e, req) => {
    const system = String((req && req.system) ?? '');
    const user = String((req && req.user) ?? '');
    if (!user || system.length + user.length > MAX_PROMPT) return { error: 'Prompt missing or too large.' };
    if (busy) return { error: 'A forecast is already running.' };
    const wait = lastCall + MIN_GAP_MS - Date.now();
    if (wait > 0) return { error: `Please wait ${Math.ceil(wait / 1000)} s between forecasts.` };
    busy = true;
    lastCall = Date.now();
    try {
      const j = await call('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: cfg.model,
          temperature: 0.2,
          top_p: 0.9,
          max_tokens: 900,
          stream: false,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
      });
      const text = j && j.choices && j.choices[0] && j.choices[0].message ? String(j.choices[0].message.content ?? '') : '';
      if (!text) return { error: 'The model returned an empty answer.' };
      return { text: text.slice(0, 20_000), model: String((j && j.model) || cfg.model) };
    } catch (e) {
      return { error: String(e.message || e) };
    } finally {
      busy = false;
    }
  });
}

module.exports = { registerAiForecast, KEY_RE, DEFAULT_MODEL };
