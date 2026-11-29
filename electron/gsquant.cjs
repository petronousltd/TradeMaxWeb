// GS Quant risk sidecar: bridges/python/gsquant_server.py (Goldman Sachs' open-source gs_quant timeseries library)
// computes volatility, EWMA volatility, VaR / CVaR, drawdown, Sharpe, z-score, RSI, beta and correlations on daily
// closes the renderer sends (Tools → Risk, src/ui/riskMount.ts). The renderer never talks to it directly: it asks
// over IPC ('gsquant-risk', 'gsquant-status') and this module posts to the local server.
//
//  - Desktop (electron/main.cjs): started on first use with a Python that has gs-quant installed, found via
//    TRADEMAX_GSQUANT_PYTHON, ../quant-tools/.venv next to the app folder (dev layout) or
//    ~/Downloads/TradeHub/quant-tools/.venv (where the installed app's helpers live on this PC). Stopped on quit.
//    If a server already answers on the port it is reused.
//  - Web (server/modules.ts): no launch; TRADEMAX_GSQUANT_URL points at the compose service (http://gsquant:6910).
//  - Not installed / not running: every call rejects with a short "GS Quant sidecar not running" message.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

const DEFAULT_PORT = 6910;
const START_TIMEOUT_MS = 90_000;
const MAX_BODY = 8 * 1024 * 1024;

const isFile = (p) => {
  try {
    return !!p && fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** Python with gs-quant: explicit env, the dev layout beside the app folder, or the user's quant-tools folder. */
function findPython(appDir, env = process.env, home = os.homedir()) {
  const exe = process.platform === 'win32' ? path.join('Scripts', 'python.exe') : path.join('bin', 'python');
  return [env.TRADEMAX_GSQUANT_PYTHON, appDir && path.join(appDir, '..', 'quant-tools', '.venv', exe), home && path.join(home, 'Downloads', 'TradeHub', 'quant-tools', '.venv', exe)].find(isFile);
}

/** The server script: packaged (resources/bridges/python) or the source tree. */
function findScript(appDir, resourcesPath = process.resourcesPath) {
  return [resourcesPath && path.join(resourcesPath, 'bridges', 'python', 'gsquant_server.py'), appDir && path.join(appDir, 'bridges', 'python', 'gsquant_server.py')].find(isFile);
}

/** Request checks before anything reaches Python: an object of {t, c} arrays per symbol, bounded. */
function validRisk(p) {
  if (!p || typeof p !== 'object' || !p.series || typeof p.series !== 'object') return 'series missing';
  const keys = Object.keys(p.series);
  if (!keys.length || keys.length > 40) return 'between 1 and 40 symbols';
  for (const k of keys) {
    const s = p.series[k];
    if (!s || !Array.isArray(s.t) || !Array.isArray(s.c) || s.t.length !== s.c.length || s.t.length > 3000) return `bad series ${k}`;
  }
  return '';
}

/**
 * @param {{ baseUrl?: string, port?: number, python?: string, script?: string, log?: (s: string) => void, fetch?: typeof fetch }} o
 */
function createGsquant(o = {}) {
  const port = o.port ?? DEFAULT_PORT;
  const base = String(o.baseUrl ?? `http://127.0.0.1:${port}`).replace(/\/+$/, '');
  const f = o.fetch ?? fetch;
  const log = o.log ?? (() => undefined);
  let child;
  let starting;
  const stopped = new WeakSet();
  let lastError = '';
  let tail = '';
  let version = '';

  async function alive() {
    try {
      const r = await f(`${base}/health`, { signal: AbortSignal.timeout(3000) });
      if (!r.ok) return false;
      const j = await r.json().catch(() => ({}));
      version = typeof j.gs_quant === 'string' ? j.gs_quant : version;
      return j.ok === true;
    } catch {
      return false;
    }
  }

  const notRunning = (why) => new Error(`GS Quant sidecar not running (${why})`);

  async function launch() {
    if (!o.python || !o.script) throw notRunning(lastError || 'gs-quant is not installed for TradeMax — set TRADEMAX_GSQUANT_PYTHON to a Python that has gs-quant');
    log(`gsquant: starting ${o.python} ${o.script} on 127.0.0.1:${port}`);
    tail = '';
    const proc = spawn(o.python, ['-I', o.script, '--host', '127.0.0.1', '--port', String(port)], {
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child = proc;
    const keep = (b) => (tail = (tail + b.toString()).slice(-2000));
    proc.stdout.on('data', keep);
    proc.stderr.on('data', keep);
    const exited = new Promise((resolve) => {
      proc.on('error', (e) => resolve(`could not start: ${e.message}`));
      proc.on('exit', (code) => resolve(`exited with code ${code}`));
    });
    exited.then((why) => {
      if (child === proc) child = undefined;
      if (stopped.has(proc)) return log('gsquant: stopped');
      lastError = `${why}${tail ? ` — ${tail.trim().split(/\r?\n/).slice(-2).join(' ')}` : ''}`;
      log(`gsquant: ${lastError}`);
    });
    const t0 = Date.now();
    while (Date.now() - t0 < START_TIMEOUT_MS) {
      const r = await Promise.race([exited.then((why) => ({ why })), new Promise((res) => setTimeout(() => res(undefined), 700))]);
      if (r) throw notRunning(lastError || r.why);
      if (await alive()) {
        lastError = '';
        log('gsquant: ready');
        return;
      }
    }
    stop();
    throw notRunning(`it did not answer within ${START_TIMEOUT_MS / 1000} s`);
  }

  async function ensure() {
    if (await alive()) return;
    if (!starting) {
      if (child) stop();
      starting = launch().finally(() => (starting = undefined));
    }
    return starting;
  }

  /** Risk metrics for daily close series (see bridges/python/gsquant_server.py); the response JSON text. */
  async function risk(payload) {
    const bad = validRisk(payload);
    if (bad) throw new Error(`GS Quant request: ${bad}`);
    const body = JSON.stringify(payload);
    if (body.length > MAX_BODY) throw new Error('GS Quant request too large');
    await ensure();
    const r = await f(`${base}/risk`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body, redirect: 'error', signal: AbortSignal.timeout(120_000) });
    const text = await r.text();
    if (!r.ok) {
      let detail = '';
      try {
        detail = String(JSON.parse(text).error ?? '');
      } catch {
        /* not JSON */
      }
      throw new Error(`GS Quant HTTP ${r.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
    }
    return text;
  }

  async function status() {
    const up = await alive();
    return { running: up, starting: !!starting, url: base, managed: !!child, canLaunch: !!(o.python && o.script), version: up ? version : '', error: up ? '' : lastError };
  }

  function stop() {
    const c = child;
    child = undefined;
    if (!c || c.exitCode !== null) return;
    stopped.add(c);
    if (process.platform === 'win32' && c.pid) execFile('taskkill', ['/pid', String(c.pid), '/T', '/F'], { windowsHide: true }, () => undefined);
    else c.kill();
  }

  return { risk, status, stop, ensure };
}

/** IPC: gsquant-status, gsquant-risk (payload). */
function registerGsquant(ipcMain, opts) {
  const g = createGsquant(opts);
  ipcMain.handle('gsquant-status', () => g.status());
  ipcMain.handle('gsquant-risk', (_e, payload) => g.risk(payload));
  return g;
}

module.exports = { createGsquant, registerGsquant, findPython, findScript, validRisk };
