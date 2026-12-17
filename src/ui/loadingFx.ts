/**
 * Animated loading graphics.
 *  - Boot: index.html shows #tmBoot (logo ring, candles, progress bar) from the first paint and hides the app
 *    (html.tm-booting) so the unstyled layout never flashes; the bar fills as the app's parts load, then it fades.
 *  - Everywhere after: any element whose text is a busy message ("Loading…", "Scanning…", "Running…" …) gets an
 *    animated ring and a shimmer (class tm-busy, CSS in glass.css), and loses it when the text changes. That includes
 *    messages with progress after the ellipsis ("Loading XAU (1/2)… · 30 s"), status lines ending in ⏳, and lines
 *    deep inside a panel that re-renders its whole body at once. A container marked data-busy-fx="off" (one with its
 *    own animated loader) is left alone.
 */

const VERBS = 'Loading|Scanning|Running|Computing|Fetching|Downloading|Optimi[sz]ing|Re-?optimi[sz]ing|Backtesting|Connecting|Calculating|Analy[sz]ing|Reconnecting|Preparing|Rendering|Searching|Checking|Refreshing|Measuring|Updating|Syncing|Waiting';
const BUSY = new RegExp(`^\\s*(?:[⏳⌛]\\s*)?(?:${VERBS})\\b[^\\n]{0,110}?(?:…|\\.\\.\\.)[^\\n]{0,90}$`, 'i');
/** A status line that ends in an hourglass ("Scanning 12 markets ⏳"). */
const HOURGLASS_END = /[⏳⌛]\s*$/;
/** Cheap pre-check before walking a big re-rendered subtree. */
const MAYBE = new RegExp(`(?:${VERBS})\\b|[⏳⌛]`, 'i');

export function isBusyText(s: string): boolean {
  if (s.length >= 200) return false;
  const t = s.trim();
  return BUSY.test(t) || (t.length > 1 && HOURGLASS_END.test(t));
}

/** Fills the boot bar as the app's parts settle. */
export function bootProgress(parts: Array<Promise<unknown>>): void {
  const boot = document.getElementById('tmBoot');
  if (!boot) return;
  const msg = boot.querySelector<HTMLElement>('.tmb-msg');
  const total = parts.length || 1;
  let done = 0;
  const show = () => {
    const p = Math.min(96, 12 + (done / total) * 84);
    boot.style.setProperty('--tmb-p', `${p.toFixed(1)}%`);
    if (msg) msg.textContent = done < total ? `Loading tools… ${done}/${total}` : 'Arranging your workspace…';
  };
  show();
  for (const p of parts) void Promise.resolve(p).finally(() => ((done += 1), show()));
}

/** The app is built: fill the bar, show the app, fade the boot screen out. */
export function endBoot(): void {
  const root = document.documentElement;
  const boot = document.getElementById('tmBoot');
  boot?.style.setProperty('--tmb-p', '100%');
  requestAnimationFrame(() => {
    root.classList.remove('tm-booting');
    root.classList.add('tm-ready');
    if (boot) {
      boot.classList.add('tmb-out');
      setTimeout(() => boot.remove(), 600);
    }
  });
}

const SKIP = '#tmBoot, canvas, svg, script, style, textarea, [contenteditable], [data-busy-fx="off"]';

function mark(el: Element): void {
  // Only small text holders (a status line, a button, a cell), never a whole panel.
  if (el.childElementCount > 2) {
    scan(el);
    return;
  }
  const busy = isBusyText(el.textContent ?? '');
  el.classList.toggle('tm-busy', busy);
}

/** A panel re-rendered in one go (innerHTML): find its busy lines among the text nodes. */
function scan(root: Element): void {
  const txt = root.textContent ?? '';
  if (txt.length > 300_000 || !MAYBE.test(txt)) return;
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const seen = new Set<Element>();
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    const el = n.parentElement;
    if (!el || seen.has(el) || !MAYBE.test(n.textContent ?? '')) continue;
    seen.add(el);
    if (el.childElementCount > 2 || el.closest(SKIP)) continue;
    if (isBusyText(el.textContent ?? '')) el.classList.add('tm-busy');
  }
}

let mounted = false;
export function mountLoadingFx(): void {
  if (mounted || typeof MutationObserver === 'undefined') return;
  mounted = true;
  const pending = new Set<Element>();
  let queued = false;
  const flush = () => {
    queued = false;
    for (const el of pending) if (el.isConnected) mark(el);
    pending.clear();
  };
  const queue = (el: Element | null) => {
    if (!el || el === document.body || el.closest(SKIP)) return;
    pending.add(el);
    if (!queued) {
      queued = true;
      requestAnimationFrame(flush);
    }
  };
  new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'characterData') queue(r.target.parentElement);
      else {
        if (r.target instanceof Element) queue(r.target);
        for (const n of r.addedNodes) if (n instanceof Element) queue(n);
      }
    }
  }).observe(document.body, { subtree: true, childList: true, characterData: true });
}
