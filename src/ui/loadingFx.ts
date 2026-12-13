/**
 * Animated loading graphics.
 *  - Boot: index.html shows #tmBoot (logo ring, candles, progress bar) from the first paint and hides the app
 *    (html.tm-booting) so the unstyled layout never flashes; the bar fills as the app's parts load, then it fades.
 *  - Everywhere after: any element whose text is a busy message ("Loading…", "Scanning…", "Running…" …) gets an
 *    animated ring and a shimmer (class tm-busy, CSS in glass.css), and loses it when the text changes.
 */

const BUSY = /^\s*(?:[⏳⌛]\s*)?(?:Loading|Scanning|Running|Computing|Fetching|Downloading|Optimi[sz]ing|Backtesting|Connecting|Calculating|Analy[sz]ing|Reconnecting|Preparing|Rendering|Searching|Checking)\b[^\n]{0,100}?(?:…|\.\.\.)\s*\S{0,40}\s*$/i;

export function isBusyText(s: string): boolean {
  return s.length < 160 && BUSY.test(s);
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

function mark(el: Element): void {
  // Only small text holders (a status line, a button, a cell), never a whole panel.
  if (el.childElementCount > 2) return;
  const busy = isBusyText(el.textContent ?? '');
  el.classList.toggle('tm-busy', busy);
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
    if (!el || el === document.body || el.closest('#tmBoot, canvas, svg, script, style, textarea, [contenteditable]')) return;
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
        for (const n of r.addedNodes) if (n instanceof Element && n.childElementCount <= 2) queue(n);
      }
    }
  }).observe(document.body, { subtree: true, childList: true, characterData: true });
}
