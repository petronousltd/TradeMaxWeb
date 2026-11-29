/**
 * The web server's 24/7 alert engine (a headless TradeMax nobody looks at): a scanner alert about a market the chart
 * does not show is pictured on the real chart — the engine's chart is switched to that market, timeframe and
 * strategy (e.g. POI·CISD on, as the 📈 button does), the 1D / 4H / 1H swing levels are shown, and once history and
 * the indicator have drawn, the chart's own screenshot is taken (with the alert's entry / SL / TP); then the chart is
 * put back exactly as it was. One capture at a time (alerts queue meanwhile); a capture that cannot finish in
 * CAPTURE_TIMEOUT_MS returns undefined and the caller sends the drawn picture instead (src/notify/scanChart.ts).
 * Never used in a browser tab or the desktop app: a user's own chart is never moved.
 */
import type { OrderflowApp } from '../app';
import { mtfLevelsFor } from '../ui/mtfMount';

export interface CaptureTarget {
  kind: string;
  symbol: string;
  tfMs: number;
  /** The strategy's chart indicator (ribbon button + its "on" class). */
  indicator?: { btnId: string; onClass: string };
}

export const CAPTURE_TIMEOUT_MS = 30_000;
/** Time given to the indicator and the levels to compute and draw after the history has loaded. */
export const SETTLE_MS = 2_500;

const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
export const sameSymbol = (a: string | undefined, b: string | undefined): boolean => !!a && !!b && norm(a) === norm(b);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const frames = (n: number) =>
  new Promise<void>((resolve) => {
    let k = 0;
    const step = () => (++k >= n ? resolve() : requestAnimationFrame(step));
    requestAnimationFrame(step);
  });

let chain: Promise<unknown> = Promise.resolve();

/** Pictures `t` on the chart and returns the screenshot (base64 PNG), or undefined (timed out / not possible). */
export function captureOnChart(app: OrderflowApp, t: CaptureTarget, snap: () => Promise<string | undefined>, timeoutMs = CAPTURE_TIMEOUT_MS): Promise<string | undefined> {
  const job = chain.then(() => run(app, t, snap, Date.now() + timeoutMs));
  // The next capture waits until this one has also put the chart back, even when it timed out.
  chain = job.catch(() => undefined);
  return Promise.race([job.catch(() => undefined), sleep(timeoutMs + 1_000).then(() => undefined)]);
}

/** The chart's market, as the 📈 buttons of the scanners set it. */
function showMarket(app: OrderflowApp, kind: string, symbol: string, tfMs: number): void {
  const fs = document.getElementById('feed') as HTMLSelectElement | null;
  if (fs && kind && fs.value !== kind) {
    fs.value = kind;
    fs.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const tf = document.getElementById('tf') as HTMLSelectElement | null;
  if (tf && tfMs) {
    if (!Array.from(tf.options).some((o) => Number(o.value) === tfMs)) {
      const o = document.createElement('option');
      o.value = String(tfMs);
      o.textContent = String(tfMs);
      tf.appendChild(o);
    }
    tf.value = String(tfMs);
  }
  const s = document.getElementById('symbol') as HTMLInputElement | null;
  if (s) {
    s.value = symbol;
    s.dispatchEvent(new Event('change', { bubbles: true }));
  }
  if (app.feed) document.getElementById('stop')?.click();
  document.getElementById('start')?.click();
}

async function run(app: OrderflowApp, t: CaptureTarget, snap: () => Promise<string | undefined>, deadline: number): Promise<string | undefined> {
  const fs = document.getElementById('feed') as HTMLSelectElement | null;
  const sym = document.getElementById('symbol') as HTMLInputElement | null;
  const tf = document.getElementById('tf') as HTMLSelectElement | null;
  if (!fs || !sym || !tf) return undefined;
  const prev = { kind: fs.value, symbol: sym.value, tf: Number(tf.value) };
  const btn = t.indicator ? document.getElementById(t.indicator.btnId) : null;
  const indicatorWasOn = !btn || btn.classList.contains(t.indicator!.onClass);
  const same = prev.kind === t.kind && sameSymbol(app.feed?.symbol ?? prev.symbol, t.symbol) && prev.tf === t.tfMs;
  try {
    if (!indicatorWasOn) btn!.click();
    if (!same) showMarket(app, t.kind, t.symbol, t.tfMs);
    // History of the new market loaded (and replayed into the chart).
    while (Date.now() < deadline) {
      if (app.feed && sameSymbol(app.feed.symbol, t.symbol) && (app.fp?.bars?.length ?? 0) >= 30 && !app.replaying) break;
      await sleep(250);
    }
    if (!(app.feed && sameSymbol(app.feed.symbol, t.symbol))) return undefined;
    await mtfLevelsFor(true);
    await sleep(Math.min(SETTLE_MS, Math.max(0, deadline - Date.now())));
    app.dirty = true;
    await frames(3);
    return Date.now() <= deadline + 1_000 ? await snap() : undefined;
  } finally {
    await mtfLevelsFor(false);
    if (!indicatorWasOn) btn?.click();
    if (!same) showMarket(app, prev.kind, prev.symbol, prev.tf);
  }
}
