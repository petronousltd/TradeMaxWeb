/**
 * Settings bus: when one part of the app (the Report tab's ⚙ Inputs) rewrites a tool's saved settings
 * (localStorage key), the tool's window reloads them instead of keeping a stale copy and overwriting the change on
 * its next save. Same-window only (CustomEvent); the 'storage' event covers other windows.
 */
export const SETTINGS_EVENT = 'trademax:settings';

/** Tell every listener that `key` was rewritten. */
export function settingsChanged(key: string): void {
  try {
    window.dispatchEvent(new CustomEvent(SETTINGS_EVENT, { detail: key }));
  } catch {
    /* no window (tests) */
  }
}

/** Run `fn` whenever `key` is rewritten elsewhere (this window or another). Returns an unsubscribe. */
export function onSettingsChanged(key: string, fn: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const own = (e: Event) => {
    if ((e as CustomEvent<string>).detail === key) fn();
  };
  const other = (e: StorageEvent) => {
    if (e.key === key) fn();
  };
  window.addEventListener(SETTINGS_EVENT, own);
  window.addEventListener('storage', other);
  return () => {
    window.removeEventListener(SETTINGS_EVENT, own);
    window.removeEventListener('storage', other);
  };
}
