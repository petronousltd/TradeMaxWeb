/**
 * True in the self-hosted web build (`vite build --mode web`, served by `server/`): the same app in a browser, with
 * the desktop main-process features provided by the TradeMax server. Live trading cannot be armed there, the
 * Report's ⚡ Auto-trade engine is left out, and alerts are sent by the server's 24/7 alert engine.
 * False in the desktop app, the plain `npm run dev` browser build and the tests.
 */
export const IS_WEB: boolean = import.meta.env.MODE === 'web';

/** Why live trading is unavailable in the web build (shown where the desktop app would arm it). */
export const WEB_NO_LIVE = 'live trading is not available in the TradeMax web version (alerts and paper trading only) — use the desktop app to trade live';
