/**
 * True in the self-hosted web build (`vite build --mode web`, served by `server/`): the same app in a browser, with
 * the desktop main-process features provided by the TradeMax server. Live trading can be armed there only on the
 * signed-in user's OWN Alpaca account (Trade → Your Alpaca account; server/userBroker.ts) — never with the server's
 * shared data keys — and alerts are sent by the server's 24/7 alert engine.
 * False in the desktop app, the plain `npm run dev` browser build and the tests.
 */
export const IS_WEB: boolean = import.meta.env.MODE === 'web';

/** Why live trading is unavailable in the web build (shown where the desktop app would arm it). */
export const WEB_NO_LIVE = 'in the web version only your own Alpaca account can be traded: save your paper or real-money keys in Trade → Your Alpaca account, put the chart on the Alpaca feed and press Start (other brokers and bridges: desktop app)';
