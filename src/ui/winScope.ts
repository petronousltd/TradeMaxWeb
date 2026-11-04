/**
 * Chart windows (Layout → New window, or ⧉ on a pane; opened by the desktop process as `index.html?win=N`) are full
 * TradeMax pages: their own feed, indicators, scanners and strategies. They share the browser storage with the main
 * window, so here — before any other module reads a setting — a chart window's localStorage is scoped:
 *  - reads look for this window's own value (`w<N>:key`) first and fall back to the main window's, so a new window
 *    starts looking like the main one;
 *  - writes and removals stay in this window (a removal is remembered, so it does not fall back again).
 * The main window (no `win`, or win=1) is untouched.
 *
 * Usage: `import './ui/winScope';` as the very first import of main.ts.
 */
const REMOVED = '\u0000removed';
/** Keys every window shares (never scoped): live-trading limits, the day lock, the audit log, prop accounts. */
const SHARED = /^trademax\.live\./;

/** Window number from the page address (1 = the main window). */
export function windowIdFrom(search: string): number {
  try {
    const v = new URLSearchParams(search).get('win') ?? '';
    return /^\d{1,2}$/.test(v) && Number(v) >= 2 ? Number(v) : 1;
  } catch {
    return 1;
  }
}

/** Scopes `store` (a Storage) to `prefix` through its prototype methods (only for that one store object). */
export function scopeStorage(proto: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, store: object, prefix: string): void {
  const get = proto.getItem;
  const set = proto.setItem;
  const remove = proto.removeItem;
  proto.getItem = function (this: Storage, key: string): string | null {
    if (this !== store || SHARED.test(key)) return get.call(this, key);
    const own = get.call(this, prefix + key);
    if (own === REMOVED) return null;
    return own !== null ? own : get.call(this, key);
  };
  proto.setItem = function (this: Storage, key: string, value: string): void {
    if (this !== store || SHARED.test(key)) return set.call(this, key, value);
    set.call(this, prefix + key, String(value));
  };
  proto.removeItem = function (this: Storage, key: string): void {
    if (this !== store || SHARED.test(key)) return remove.call(this, key);
    set.call(this, prefix + key, REMOVED);
  };
}

export const WINDOW_ID = typeof location !== 'undefined' ? windowIdFrom(location.search) : 1;

if (WINDOW_ID > 1 && typeof Storage !== 'undefined' && typeof localStorage !== 'undefined') {
  try {
    scopeStorage(Storage.prototype, localStorage, `w${WINDOW_ID}:`);
    document.title = `TradeMax — Chart ${WINDOW_ID}`;
    document.documentElement.dataset.chartWindow = String(WINDOW_ID);
  } catch {
    /* storage unavailable: the window still works with the shared settings */
  }
}
