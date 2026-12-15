// OpenBB data sidecar: the OpenBB Platform REST server (`openbb-api`, FastAPI on 127.0.0.1:6900) as a local helper
// for stock / ETF options chains (yfinance: expiration, strike, open interest, implied volatility) — Tools → Options
// levels uses them for IV walls and open-interest / gamma walls. The renderer never talks to it directly (no CORS
// there): it asks over IPC, this module fetches.
// (The economic calendar with actuals does NOT go through OpenBB: its Nasdaq fetcher labels every day's rows with
// the next day's date and never requests Saturdays, which drops Friday releases such as NFP. main.cjs fetches the
// same Nasdaq endpoint directly — 'nasdaq-calendar-day' — and src/analysis/calendar.ts corrects the date.)
//
//  - Desktop (electron/main.cjs): started on first use from a Python venv that has OpenBB installed, found via
//    TRADEMAX_OPENBB_API (path to openbb-api[.exe]) or ../quant-tools/.venv next to the app folder (dev layout).
//    Stopped (with its Python child) when the app quits. If a server already answers on the port it is reused.
//  - Web (server/modules.ts): no launch; TRADEMAX_OPENBB_URL points at the compose service (http://openbb:6900).
//  - Not installed / not running: every call rejects with a short "sidecar not running" message, and the renderer
//    falls back to realised-volatility walls.
// Requests are fixed paths on the configured base URL; the only caller-supplied value (the ticker) is validated.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

const DEFAULT_PORT = 6900;
const START_TIMEOUT_MS = 150_000;
const MAX_BYTES = 32 * 1024 * 1024;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Equity / ETF / index tickers as yfinance spells them: SPY, BRK-B, ^SPX, RDS.A. */
const TICKER_RE = /^\^?[A-Z0-9][A-Z0-9.\-]{0,11}$/;

function validDate(s) {
  return typeof s === 'string' && DATE_RE.test(s) && Number.isFinite(Date.parse(`${s}T00:00:00Z`));
}
function validTicker(s) {
  return typeof s === 'string' && TICKER_RE.test(s.toUpperCase());
}

/** openbb-api executable: explicit env, else the dev layout ../quant-tools/.venv beside the app folder. */
function findLauncher(appDir, env = process.env, home = os.homedir()) {
  const exe = process.platform === 'win32' ? 'openbb-api.exe' : 'openbb-api';
  const bin = process.platform === 'win32' ? 'Scripts' : 'bin';
  // …and ~/Downloads/TradeHub/quant-tools: the installed app's folder has no quant-tools beside it.
  const candidates = [env.TRADEMAX_OPENBB_API, appDir && path.join(appDir, '..', 'quant-tools', '.venv', bin, exe), home && path.join(home, 'Downloads', 'TradeHub', 'quant-tools', '.venv', bin, exe)].filter(Boolean);
  return candidates.find((p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * @param {{ baseUrl?: string, port?: number, launcher?: string, log?: (s: string) => void, fetch?: typeof fetch }} o
 */
function createOpenbb(o = {}) {
  const port = o.port ?? DEFAULT_PORT;
  const base = String(o.baseUrl ?? `http://127.0.0.1:${port}`).replace(/\/+$/, '');
  const f = o.fetch ?? fetch;
  const log = o.log ?? (() => undefined);
  let child;
  let starting;
  /** Processes ended by stop(): their exit is not an error. */
  const stopped = new WeakSet();
  let lastError = '';
  let tail = '';

  async function alive() {
    try {
      const r = await f(`${base}/docs`, { signal: AbortSignal.timeout(3000) });
      return r.ok;
    } catch {
      return false;
    }
  }

  function notRunning(why) {
    return new Error(`OpenBB sidecar not running (${why})`);
  }

  async function launch() {
    if (!o.launcher) throw notRunning(lastError || 'OpenBB is not installed for TradeMax — set TRADEMAX_OPENBB_API to the openbb-api executable');
    log(`openbb: starting ${o.launcher} on 127.0.0.1:${port}`);
    tail = '';
    const proc = spawn(o.launcher, ['--host', '127.0.0.1', '--port', String(port)], {
      // OpenBB prints Unicode banners; Windows' default console code page cannot encode them.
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
      if (stopped.has(proc)) return log('openbb: stopped');
      lastError = `${why}${tail ? ` — ${tail.trim().split(/\r?\n/).slice(-2).join(' ')}` : ''}`;
      log(`openbb: ${lastError}`);
    });
    const t0 = Date.now();
    while (Date.now() - t0 < START_TIMEOUT_MS) {
      const r = await Promise.race([exited.then((why) => ({ why })), new Promise((res) => setTimeout(() => res(undefined), 1500))]);
      if (r) throw notRunning(lastError || r.why);
      if (await alive()) {
        lastError = '';
        log('openbb: ready');
        return;
      }
    }
    stop();
    throw notRunning(`it did not answer within ${START_TIMEOUT_MS / 1000} s`);
  }

  /** Resolves when the server answers; starts it once (shared by concurrent callers). */
  async function ensure() {
    if (await alive()) return;
    if (!starting) {
      if (child) stop(); // a managed process that stopped answering: restart it
      starting = launch().finally(() => (starting = undefined));
    }
    return starting;
  }

  async function getJson(pathAndQuery, timeoutMs) {
    await ensure();
    const r = await f(`${base}${pathAndQuery}`, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    const body = await r.text();
    if (body.length > MAX_BYTES) throw new Error('OpenBB response too large');
    if (!r.ok) {
      let detail = '';
      try {
        const j = JSON.parse(body);
        detail = typeof j.detail === 'string' ? j.detail : (j.message ?? '');
      } catch {
        /* not JSON */
      }
      throw new Error(`OpenBB HTTP ${r.status}${detail ? `: ${String(detail).slice(0, 200)}` : ''}`);
    }
    return body;
  }

  /** yfinance options chain for an equity / ETF / index ticker; the raw OBBject JSON text. */
  function optionChain(symbol) {
    if (!validTicker(symbol)) return Promise.reject(new Error('bad ticker'));
    return getJson(`/api/v1/derivatives/options/chains?provider=yfinance&symbol=${encodeURIComponent(String(symbol).toUpperCase())}`, 120_000);
  }

  async function status() {
    const up = await alive();
    return { running: up, starting: !!starting, url: base, managed: !!child, canLaunch: !!o.launcher, error: up ? '' : lastError };
  }

  function stop() {
    const c = child;
    child = undefined;
    if (!c || c.exitCode !== null) return;
    stopped.add(c);
    // The Windows launcher runs Python as a child process: end the whole tree.
    if (process.platform === 'win32' && c.pid) execFile('taskkill', ['/pid', String(c.pid), '/T', '/F'], { windowsHide: true }, () => undefined);
    else c.kill();
  }

  return { optionChain, status, stop, ensure };
}

/** IPC: openbb-status, openbb-options (symbol). */
function registerOpenbb(ipcMain, opts) {
  const ob = createOpenbb(opts);
  ipcMain.handle('openbb-status', () => ob.status());
  ipcMain.handle('openbb-options', (_e, symbol) => ob.optionChain(symbol));
  return ob;
}

const NASDAQ_HEADERS = {
  // api.nasdaq.com answers browsers only (the same headers OpenBB's Nasdaq provider sends).
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  Origin: 'https://www.nasdaq.com',
  Referer: 'https://www.nasdaq.com/',
};

/**
 * Nasdaq economic calendar for one `date=` query (YYYY-MM-DD) — the raw response JSON text. Note: Nasdaq returns the
 * events of the day BEFORE `date` (verified Nov 2026); src/analysis/calendar.ts asks for D + 1 to get day D.
 * Fixed URL, validated date, no cookies.
 */
async function nasdaqCalendarDay(date, f = fetch) {
  if (!validDate(date)) throw new Error('bad calendar date');
  const r = await f(`https://api.nasdaq.com/api/calendar/economicevents?date=${date}`, { headers: NASDAQ_HEADERS, redirect: 'error', signal: AbortSignal.timeout(15_000) });
  if (r.status === 429) throw new Error('Nasdaq calendar is rate-limiting this network (HTTP 429)');
  if (!r.ok) throw new Error(`Nasdaq calendar HTTP ${r.status}`);
  const body = await r.text();
  if (body.length > 4 * 1024 * 1024) throw new Error('Nasdaq calendar response too large');
  return body;
}

/** Nasdaq quote endpoints answer only for the right asset class: stocks first, then ETFs (verified Dec 2026). */
const NASDAQ_CLASSES = ['stocks', 'etf'];

async function nasdaqGet(url, f, label, maxBytes) {
  const get = () => f(url, { headers: NASDAQ_HEADERS, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  let r;
  try {
    r = await get();
  } catch {
    // One retry: a cold connection to api.nasdaq.com sometimes fails before any response (seen Dec 2026).
    await new Promise((res) => setTimeout(res, 400));
    r = await get();
  }
  if (r.status === 429) throw new Error(`Nasdaq ${label} is rate-limiting this network (HTTP 429)`);
  if (!r.ok) throw new Error(`Nasdaq ${label} HTTP ${r.status}`);
  const body = await r.text();
  if (body.length > maxBytes) throw new Error(`Nasdaq ${label} response too large`);
  return body;
}

/**
 * US listed options chain from Nasdaq (api.nasdaq.com/api/quote/<SYM>/option-chain, delayed quotes, all strikes,
 * expirations from `fromDate` to `toDate`, YYYY-MM-DD). Returns {assetclass, body} with the raw JSON text; the asset
 * class (stocks / etf) is found by trying each. Fixed host, validated ticker and dates, no cookies.
 */
async function nasdaqOptionChain(symbol, fromDate, toDate, f = fetch) {
  const sym = String(symbol ?? '').toUpperCase();
  if (!validTicker(sym) || !/^[A-Z.]{1,6}$/.test(sym)) throw new Error('bad ticker');
  if (!validDate(fromDate) || !validDate(toDate)) throw new Error('bad option-chain dates');
  for (const ac of NASDAQ_CLASSES) {
    const q = `assetclass=${ac}&limit=10000&fromdate=${fromDate}&todate=${toDate}&excode=oprac&callput=callput&money=all&type=all`;
    const body = await nasdaqGet(`https://api.nasdaq.com/api/quote/${encodeURIComponent(sym)}/option-chain?${q}`, f, 'option chain', 24 * 1024 * 1024);
    if (!/"data"\s*:\s*null/.test(body.slice(0, 200))) return { assetclass: ac, body };
  }
  throw new Error(`Nasdaq has no listed options for ${sym}`);
}

/** Daily price history (about 1 year) from Nasdaq for realized volatility: {assetclass, body} raw JSON text. */
async function nasdaqHistory(symbol, fromDate, toDate, f = fetch) {
  const sym = String(symbol ?? '').toUpperCase();
  if (!validTicker(sym) || !/^[A-Z.]{1,6}$/.test(sym)) throw new Error('bad ticker');
  if (!validDate(fromDate) || !validDate(toDate)) throw new Error('bad history dates');
  for (const ac of NASDAQ_CLASSES) {
    const body = await nasdaqGet(`https://api.nasdaq.com/api/quote/${encodeURIComponent(sym)}/historical?assetclass=${ac}&fromdate=${fromDate}&todate=${toDate}&limit=800`, f, 'history', 4 * 1024 * 1024);
    if (!/"data"\s*:\s*null/.test(body.slice(0, 200))) return { assetclass: ac, body };
  }
  throw new Error(`Nasdaq has no price history for ${sym}`);
}

module.exports = { createOpenbb, registerOpenbb, findLauncher, nasdaqCalendarDay, nasdaqOptionChain, nasdaqHistory, validDate, validTicker };
