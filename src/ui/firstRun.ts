/**
 * First-launch detection. Imported FIRST in src/main.ts, before any module reads or writes its settings, so it
 * sees localStorage exactly as the previous session left it: no TradeMax key at all = a brand-new install.
 * main.ts then starts that install with a clean chart (no indicators, overlays or drawings).
 */
export const FRESH_INSTALL: boolean = (() => {
  try {
    if (typeof localStorage === 'undefined') return false;
    for (let i = 0; i < localStorage.length; i++) if (localStorage.key(i)?.toLowerCase().startsWith('trademax')) return false;
    return true;
  } catch {
    return false;
  }
})();
