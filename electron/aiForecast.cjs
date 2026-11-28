// Kumo AI — NVIDIA-hosted language model for market forecasts (Indicators → Institutional → Kumo AI).
//
// The renderer sends a prompt built from the chart's own analysis; this module adds the user's NVIDIA API key and
// calls NVIDIA's OpenAI-compatible endpoint. The key never leaves the main process: it is encrypted with the OS
// keychain (safeStorage) at rest, kept in memory only for this session when encryption is unavailable, never logged
// and never sent back to the renderer. The host is fixed (no user-supplied URL), so the key can only go to NVIDIA.
const fs = require('node:fs');
const path = require('node:path');

const HOST = 'https://integrate.api.nvidia.com';
// NVIDIA kumo-relational (KumoRFM): in-context predictions on structured data.
const KUMO_HOST = 'https://ai.api.nvidia.com';
const KUMO_PATH = '/v1/structured-data/nvidia/kumo-relational/predictions';
const MAX_KUMO_BYTES = 3_000_000;
const DEFAULT_MODEL = 'meta/llama-3.3-70b-instruct';
const KEY_RE = /^nvapi-[A-Za-z0-9_-]{20,200}$/;
const MODEL_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:-]+$/;
/** Preferred replacements when the chosen model is retired (first match in NVIDIA's live list wins). */
const PREFERRED = [
  /^meta\/llama-4-maverick.*instruct/i,
  /^meta\/llama-4.*instruct/i,
  /^nvidia\/llama-3\.3-nemotron-super-49b/i,
  /^nvidia\/.*nemotron.*(super|ultra)/i,
  /^meta\/llama-3\.\d+-(70b|405b)-instruct/i,
  /^qwen\/qwen3.*(instruct|a22b)/i,
  /^deepseek-ai\/deepseek-v3/i,
  /^mistralai\/mistral-(large|medium)/i,
  /instruct|chat/i,
];
const NOT_CHAT = /embed|rerank|retriev|guard|safety|reward|vision|vlm|parse|ocr|clip|whisper|tts|asr|nemoretriever|diffusion|flux|sdxl|cosmos|code-?gemma/i;
/** Picks a current chat model from NVIDIA's model ids (undefined if none look usable). */
function pickModel(ids, avoid) {
  const usable = ids.filter((id) => id !== avoid && !NOT_CHAT.test(id));
  for (const re of PREFERRED) {
    const hit = usable.filter((id) => re.test(id)).sort().reverse()[0];
    if (hit) return hit;
  }
  return undefined;
}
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

  const call = async (pathname, init, host = HOST) => {
    const k = key();
    if (!k) throw new Error('Add your NVIDIA API key first.');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const r = await net.fetch(host + pathname, {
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
      if (!r.ok) {
        const err = new Error(`NVIDIA error ${r.status}: ${clean(text)}`);
        err.status = r.status;
        err.modelGone = (r.status === 404 || r.status === 410) && /model|end of life|not found|no longer available/i.test(text);
        throw err;
      }
      try {
        return JSON.parse(text);
      } catch {
        throw new Error('NVIDIA returned something that is not JSON.');
      }
    } catch (e) {
      if (ctl.signal.aborted) throw new Error('NVIDIA did not answer in time.');
      const out = new Error(clean(e && e.message ? e.message : e));
      out.modelGone = !!(e && e.modelGone);
      throw out;
    } finally {
      clearTimeout(timer);
    }
  };

  ipcMain.handle('ai-status', () => status());

  // Kumo relational: the renderer builds the request from market data only; the host and path are fixed here.
  ipcMain.handle('ai-kumo', async (_e, payload) => {
    if (!payload || typeof payload !== 'object' || payload.model !== 'kumo-relational') return { error: 'Not a kumo-relational request.' };
    const body = JSON.stringify(payload);
    if (body.length > MAX_KUMO_BYTES) return { error: 'Kumo request too large.' };
    if (!key()) return { error: 'Add your NVIDIA API key first.' };
    if (busy) return { error: 'A forecast is already running.' };
    const wait = lastCall + MIN_GAP_MS - Date.now();
    if (wait > 0) return { error: `Please wait ${Math.ceil(wait / 1000)} s between forecasts.` };
    busy = true;
    lastCall = Date.now();
    try {
      return { result: await call(KUMO_PATH, { method: 'POST', body }, KUMO_HOST) };
    } catch (e) {
      return { error: String(e.message || e) };
    } finally {
      busy = false;
    }
  });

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
    // Answer budget: forecasts keep 1500 tokens; the IDE's code assistant asks for more (bounded).
    const maxTokens = Math.max(256, Math.min(6000, Math.round(Number(req && req.maxTokens) || 1500)));
    if (!user || system.length + user.length > MAX_PROMPT) return { error: 'Prompt missing or too large.' };
    if (!key()) return { error: 'Add your NVIDIA API key first.' };
    if (busy) return { error: 'A forecast is already running.' };
    const wait = lastCall + MIN_GAP_MS - Date.now();
    if (wait > 0) return { error: `Please wait ${Math.ceil(wait / 1000)} s between forecasts.` };
    busy = true;
    lastCall = Date.now();
    const ask = (model) =>
      call('/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model,
          temperature: 0.2,
          top_p: 0.9,
          max_tokens: maxTokens,
          stream: false,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
      });
    try {
      let j;
      let switched;
      try {
        j = await ask(cfg.model);
      } catch (e) {
        if (!e.modelGone) throw e;
        // NVIDIA retired the chosen model: move to a current chat model from the live list and retry once.
        const list = await call('/v1/models', { method: 'GET' });
        const ids = Array.isArray(list && list.data) ? list.data.map((m) => String(m && m.id)).filter((id) => MODEL_RE.test(id)) : [];
        const next = pickModel(ids, cfg.model);
        if (!next) throw new Error(`${e.message} — and no replacement chat model was found; press "Load models" and pick one.`);
        switched = { from: cfg.model, to: next };
        cfg.model = next;
        persist();
        j = await ask(next);
      }
      const raw = j && j.choices && j.choices[0] && j.choices[0].message ? String(j.choices[0].message.content ?? '') : '';
      // Reasoning models prefix their answer with a <think>…</think> block.
      const text = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      if (!text) return { error: 'The model returned an empty answer.', switched };
      return { text: text.slice(0, 20_000), model: String((j && j.model) || cfg.model), switched };
    } catch (e) {
      return { error: String(e.message || e) };
    } finally {
      busy = false;
    }
  });
}

module.exports = { registerAiForecast, KEY_RE, DEFAULT_MODEL, pickModel };
