// Encrypted store for the renderer's API keys (Finnhub, Alpaca key / secret). They used to sit in plain text in
// localStorage. Here each one is encrypted with the OS keychain (Electron safeStorage / Windows DPAPI) in
// userData/secrets.json; when the OS cannot encrypt, a key is kept in memory for this session only — never written
// as plain text. Only the names below are accepted. Values are never logged.
const fs = require('fs');
const path = require('path');

// 'coinHotEvmKey' / 'coinHotSolKey' are the trading-only hot-wallet private keys for unattended auto-sign: encrypted
// with the OS keychain like every other secret here, never written in plain text and never logged.
const NAMES = new Set(['finnhubKey', 'alpacaKey', 'alpacaSecret', 'dextoolsKey', 'birdeyeKey', 'bitqueryKey', 'etherscanKey', 'solscanKey', 'coinHotEvmKey', 'coinHotSolKey']);
const MAX_LEN = 512;

/**
 * @param {{ ipcMain: any, safeStorage: any, userData: string }} deps
 */
function registerSecretVault({ ipcMain, safeStorage, userData }) {
  const file = path.join(userData, 'secrets.json');
  /** @type {Record<string, { enc: string }>} */
  let disk = {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object') for (const [k, v] of Object.entries(raw)) if (NAMES.has(k) && v && typeof v.enc === 'string') disk[k] = { enc: v.enc };
  } catch {
    /* first run */
  }
  /** Session-only values when encryption is unavailable. */
  const session = new Map();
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
      /* settings dir not writable: the in-memory copy still works this session */
    }
  };
  const get = (name) => {
    if (!NAMES.has(name)) return '';
    if (session.has(name)) return session.get(name);
    const e = disk[name];
    if (!e) return '';
    try {
      return safeStorage.decryptString(Buffer.from(e.enc, 'base64'));
    } catch {
      return '';
    }
  };
  const set = (name, value) => {
    if (!NAMES.has(name)) return { ok: false, error: 'unknown secret' };
    const v = typeof value === 'string' ? value.trim().slice(0, MAX_LEN) : '';
    session.delete(name);
    if (!v) {
      delete disk[name];
      persist();
      return { ok: true, stored: 'none' };
    }
    if (encOk()) {
      disk[name] = { enc: safeStorage.encryptString(v).toString('base64') };
      persist();
      return { ok: true, stored: 'encrypted' };
    }
    delete disk[name];
    persist();
    session.set(name, v);
    return { ok: true, stored: 'session' };
  };

  ipcMain.handle('secret-get', (_e, name) => get(String(name)));
  ipcMain.handle('secret-set', (_e, name, value) => set(String(name), value));
}

module.exports = { registerSecretVault };
