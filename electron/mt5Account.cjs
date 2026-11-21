// MT5 account login from TradeMax (Tools → Bridges → MetaTrader 5 → Log in to account).
//
// MetaQuotes does not let third-party programs connect to MT5 trade servers, so TradeMax uses the terminal's own,
// documented startup configuration: `terminal64.exe /config:<file.ini>` with
//   [Common]   Login / Password / Server   → the official MT5 terminal logs in to YOUR broker account
//   [StartUp]  Expert / Symbol / Period    → and attaches the TradeMax bridge EA to a chart by itself.
// The account is yours and the connection is MetaQuotes' own; TradeMax only starts the terminal with these settings.
//
// Secrets: the password is kept only if you tick "Remember" — encrypted with the OS keychain (safeStorage) in
// userData/mt5-accounts.json, decrypted only here in the main process, never logged. The startup file holding it is
// written to the system temp folder and deleted 20 s after the terminal starts (or when TradeMax quits).
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const PERIODS = { 60000: 'M1', 300000: 'M5', 900000: 'M15', 1800000: 'M30', 3600000: 'H1', 14400000: 'H4', 86400000: 'D1', 604800000: 'W1' };
/** Largest MT5 chart period not above the TradeMax timeframe (M1 for seconds / ticks). */
function periodFor(tfMs) {
  let best = 'M1';
  for (const [ms, p] of Object.entries(PERIODS)) if (Number(ms) <= tfMs) best = p;
  return best;
}

const okLogin = (x) => typeof x === 'string' && /^\d{1,20}$/.test(x);
const okServer = (x) => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9 ._-]{1,63}$/.test(x);
const okSymbol = (x) => typeof x === 'string' && /^[A-Za-z0-9._#$&+-]{1,32}$/.test(x);
/** Ini values must stay on one line (no injected sections / keys). */
const oneLine = (x) => typeof x === 'string' && !/[\r\n\0]/.test(x);

/**
 * The terminal startup file. Pure (tested). Throws on invalid input.
 * @param {{ login: string, server: string, password?: string, keepPassword?: boolean, symbol: string, period: string, expert: string, allowAlgo?: boolean, preset?: string }} o
 */
function buildStartupIni(o) {
  if (!okLogin(o.login)) throw new Error('Login must be your MT5 account number (digits only)');
  if (!okServer(o.server)) throw new Error('Server name looks wrong (copy it from MT5: File → Login to Trade Account)');
  if (!okSymbol(o.symbol)) throw new Error('Symbol name looks wrong');
  if (!Object.values(PERIODS).includes(o.period)) throw new Error('bad chart period');
  if (o.password !== undefined && (!oneLine(o.password) || o.password.length > 64)) throw new Error('Password cannot contain line breaks');
  if (!oneLine(o.expert) || !oneLine(o.preset ?? '')) throw new Error('bad expert path');
  const lines = ['[Common]', `Login=${o.login}`];
  if (o.password) lines.push(`Password=${o.password}`);
  lines.push(`Server=${o.server}`, `KeepPrivate=${o.keepPassword ? 1 : 0}`, 'NewsEnable=0', '', '[Experts]', `AllowLiveTrading=${o.allowAlgo ? 1 : 0}`, 'AllowDllImport=0', 'Enabled=1', 'Account=0', 'Profile=0', '', '[StartUp]', `Expert=${o.expert}`);
  if (o.preset) lines.push(`ExpertParameters=${o.preset}`);
  lines.push(`Symbol=${o.symbol}`, `Period=${o.period}`, '');
  return lines.join('\r\n');
}

/** UTF-16LE with BOM (the encoding MT5 writes its own ini files in). */
function utf16(text) {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
}

/**
 * @param {{ ipcMain: any, app: any, safeStorage: any, userData: string, findTerm: (id: string) => Promise<any> }} deps
 */
function registerMt5Account({ ipcMain, app, safeStorage, userData, findTerm }) {
  const file = path.join(userData, 'mt5-accounts.json');
  const pending = new Set();
  const cleanup = (f) => {
    try {
      fs.rmSync(f, { force: true });
    } catch {
      /* already gone */
    }
    pending.delete(f);
  };
  app.on('will-quit', () => {
    for (const f of [...pending]) cleanup(f);
  });
  // A crash / kill inside the 20 s window leaves the startup ini (with the password) in %TEMP%: sweep our own
  // leftovers (tm-mt5-<16 hex>.ini, created below) at every start.
  try {
    for (const name of fs.readdirSync(os.tmpdir())) if (/^tm-mt5-[0-9a-f]{16}\.ini$/.test(name)) cleanup(path.join(os.tmpdir(), name));
  } catch {
    /* temp dir not readable */
  }
  const read = () => {
    try {
      const a = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(a) ? a.filter((x) => x && okLogin(x.login) && okServer(x.server)) : [];
    } catch {
      return [];
    }
  };
  const write = (a) => fs.writeFileSync(file, JSON.stringify(a, null, 1), { mode: 0o600 });
  const canEncrypt = () => {
    try {
      return !!(safeStorage && safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  };
  const fail = (e) => ({ ok: false, error: String((e && e.message) || e) });

  ipcMain.handle('mt5-accounts-list', () => ({ accounts: read().map((a) => ({ login: a.login, server: a.server, hasPassword: !!a.enc })), canEncrypt: canEncrypt() }));

  ipcMain.handle('mt5-account-forget', (_e, login, server) => {
    write(read().filter((a) => !(a.login === String(login) && a.server === String(server))));
    return true;
  });

  ipcMain.handle('mt5-account-login', async (_e, req) => {
    try {
      const r = req && typeof req === 'object' ? req : {};
      const login = String(r.login ?? '').trim();
      const server = String(r.server ?? '').trim();
      const symbol = String(r.symbol ?? '').trim() || 'EURUSD';
      const term = await findTerm(String(r.termId ?? ''));
      if (!term.terminal64) return { ok: false, error: 'terminal64.exe not found for this terminal' };
      if (!term.installed) return { ok: false, error: 'Install the bridge in this terminal first (Install bridge).' };
      if (term.running)
        return { ok: false, error: 'This terminal is already running. Close it in MetaTrader 5 first (TradeMax never closes a terminal) — the login and the bridge apply when the terminal starts.' };
      const accounts = read();
      const saved = accounts.find((a) => a.login === login && a.server === server);
      let password = typeof r.password === 'string' && r.password ? r.password : undefined;
      if (!password && saved && saved.enc && canEncrypt()) password = safeStorage.decryptString(Buffer.from(saved.enc, 'base64'));
      // Orders from TradeMax stay off unless asked for: a preset turns the EA input on for this start.
      let preset;
      if (r.allowOrders === true) {
        const dir = path.join(term.dataDir, 'MQL5', 'Presets');
        fs.mkdirSync(dir, { recursive: true });
        preset = 'TradeMaxBridge-orders.set';
        fs.writeFileSync(path.join(dir, preset), utf16('AllowOrderCommands=true\r\n'));
      }
      const ini = buildStartupIni({
        login,
        server,
        password,
        keepPassword: r.mt5Remember === true,
        symbol,
        period: periodFor(Number(r.tfMs) || 60000),
        expert: 'TradeMax\\TradeMaxBridge',
        allowAlgo: r.allowOrders === true,
        preset,
      });
      // Remember the account (password only when asked, and only encrypted).
      const rest = accounts.filter((a) => !(a.login === login && a.server === server));
      const entry = { login, server };
      if (r.remember === true && password && canEncrypt()) entry.enc = safeStorage.encryptString(password).toString('base64');
      else if (saved && saved.enc && r.remember !== false) entry.enc = saved.enc;
      write([entry, ...rest].slice(0, 20));
      const f = path.join(os.tmpdir(), `tm-mt5-${crypto.randomBytes(8).toString('hex')}.ini`);
      fs.writeFileSync(f, utf16(ini), { mode: 0o600 });
      pending.add(f);
      setTimeout(() => cleanup(f), 20_000);
      const child = spawn(term.terminal64, [`/config:${f}`], { detached: true, stdio: 'ignore', windowsHide: false });
      child.on('error', () => cleanup(f));
      child.unref();
      return { ok: true, period: periodFor(Number(r.tfMs) || 60000), symbol, usedSavedPassword: !r.password && !!password, noPassword: !password };
    } catch (e) {
      return fail(e);
    }
  });
}

module.exports = { registerMt5Account, buildStartupIni, periodFor };
