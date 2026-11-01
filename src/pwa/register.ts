/**
 * Registers public/sw.js (app-shell cache) for the browser/PWA build.
 * Skipped in the Electron shell (file:// + its own packaging), in `vite dev` (HMR must never be served
 * from a cache) and where service workers are unsupported or the page is not a secure context.
 */
export function isElectron(): boolean {
  return location.protocol === 'file:' || /\bElectron\//.test(navigator.userAgent) || 'trademaxDesktop' in window;
}

export function registerServiceWorker(): void {
  if (import.meta.env.DEV) return;
  if (isElectron()) return;
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch((e) => console.warn('service worker registration failed', e));
  });
}
