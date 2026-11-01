// File-backed copies of small renderer stores that must survive any exit (localStorage is written lazily and can lose
// the last seconds before a crash / forced close). One JSON file per whitelisted key in userData, written atomically
// (tmp file + rename). The renderer still uses localStorage; this is the durable mirror it merges from at startup.
const fs = require('node:fs');
const path = require('node:path');

/** Keys the renderer may store; anything else is refused. */
const KEYS = new Set(['templates']);
const MAX_BYTES = 5 * 1024 * 1024;

function registerUserStore(ipcMain, dir) {
  const file = (key) => path.join(dir, `store-${key}.json`);
  ipcMain.handle('tm-store-get', (_e, key) => {
    if (!KEYS.has(key)) return null;
    try {
      return fs.readFileSync(file(key), 'utf8');
    } catch {
      return null;
    }
  });
  ipcMain.handle('tm-store-set', (_e, key, value) => {
    if (!KEYS.has(key) || typeof value !== 'string' || value.length > MAX_BYTES) return false;
    try {
      JSON.parse(value); // only well-formed JSON is written
      const f = file(key);
      const tmp = `${f}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, value, 'utf8');
      fs.renameSync(tmp, f);
      return true;
    } catch {
      return false;
    }
  });
}

module.exports = { registerUserStore };
