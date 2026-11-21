/**
 * Built-in web browser (Home / Tools → Browser): a Chromium browser with tabs, bookmarks, history, downloads, find,
 * zoom and developer tools (electron/browser.cjs). It opens DOCKED over the chart area under the ribbon; its
 * "⧉ Pop out" button moves the same tabs into their own window and "⇲ Dock" brings them back. Chart windows open it
 * in its own window. In the web build it opens a normal browser tab.
 */
type DeskBrowser = {
  open(o: { rect?: { x: number; y: number; width: number; height: number }; detached?: boolean; url?: string }): Promise<{ ok?: boolean; error?: string; docked?: boolean }>;
  dockRect(r: { x: number; y: number; width: number; height: number }): Promise<unknown>;
  close(): Promise<unknown>;
  onDock(cb: (e: { docked: boolean; closed: boolean }) => void): () => void;
};

export function mountBrowser(): void {
  const desk = (window as unknown as { trademaxDesktop?: { browser?: DeskBrowser } }).trademaxDesktop?.browser;
  const chartWindow = new URLSearchParams(location.search).has('win');
  const dock = document.createElement('div');
  dock.className = 'tmb-dock';
  dock.hidden = true;
  dock.innerHTML = '<div class="tmb-dock-msg">Opening the browser…</div>';
  document.body.append(dock);
  if (!document.getElementById('tmb-dock-style')) {
    const s = document.createElement('style');
    s.id = 'tmb-dock-style';
    s.textContent = `.tmb-dock{position:fixed;left:0;right:0;bottom:0;z-index:2400;background:#0f131c;display:grid;place-items:center}
.tmb-dock[hidden]{display:none}.tmb-dock-msg{color:#8d96aa;font:13px 'Segoe UI',system-ui,sans-serif}
.tmb-open.on{background:rgba(96,165,250,.22)!important;border-radius:6px}`;
    document.head.append(s);
  }
  const ribbonBottom = () => Math.ceil(document.getElementById('ribbon')?.getBoundingClientRect().bottom ?? 0);
  const rect = () => {
    const top = ribbonBottom();
    dock.style.top = `${top}px`;
    return { x: 0, y: top, width: window.innerWidth, height: Math.max(0, window.innerHeight - top) };
  };
  const setOn = (on: boolean) => {
    dock.hidden = !on;
    for (const b of document.querySelectorAll('.tmb-open')) b.classList.toggle('on', on);
  };
  let docked = false;
  let raf = 0;
  const push = () => {
    if (!docked || !desk) return;
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => void desk.dockRect(rect()));
  };
  window.addEventListener('resize', push);
  const ribbon = document.getElementById('ribbon');
  if (ribbon && typeof ResizeObserver !== 'undefined') new ResizeObserver(push).observe(ribbon);
  desk?.onDock((e) => {
    docked = e.docked;
    setOn(e.docked);
    if (e.docked) push();
  });

  const toggle = async () => {
    if (!desk) {
      window.open('https://www.google.com/', '_blank', 'noopener');
      return;
    }
    if (chartWindow) {
      await desk.open({ detached: true });
      return;
    }
    if (docked) {
      await desk.close();
      docked = false;
      setOn(false);
      return;
    }
    setOn(true);
    const r = await desk.open({ rect: rect() });
    if (r?.error) {
      setOn(false);
      alert(r.error);
      return;
    }
    docked = !!r?.docked;
    setOn(docked);
    push();
  };

  // ── Ribbon buttons: Home and Tools ──
  const add = (paneSel: string) => {
    const pane = document.querySelector<HTMLElement>(paneSel);
    if (!pane || pane.querySelector('.tmb-open')) return;
    const g = document.createElement('div');
    g.className = 'rgroup';
    g.dataset.rfitPin = '1';
    g.innerHTML = `<div class="rrow"><button class="rbig tmb-open" title="Web browser: tabs, bookmarks, history, downloads, find, zoom, developer tools. Opens inside TradeMax; ⧉ Pop out puts it in its own window. Click again to close."><span>🌐</span>Browser</button></div><div class="rcap">Web</div>`;
    pane.append(g);
    g.querySelector('button')!.addEventListener('click', () => void toggle());
  };
  add('[data-rpane="home"]');
  add('[data-rpane="toolsR"]');
}
