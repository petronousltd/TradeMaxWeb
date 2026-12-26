import { ChartView } from './chart';
import { askText } from './askText';

/**
 * Office-style ribbon: a tab row (File · Home · Chart · Indicators · Drawing · Trade · Analysis · Tools · View
 * · Help) over a band of grouped commands. Existing controls live inside the ribbon with their original ids,
 * so the rest of the app is unchanged. Generic attributes wire most buttons without code:
 *   data-click="id"        → clicks that element (e.g. sidebar buttons)
 *   data-open-tab="tabId"  → shows that sidebar tab
 *   data-layout="2h"       → sets the chart layout
 * Also: named workspaces (all settings, localStorage + JSON file), chart snapshot, full screen, side-panel
 * toggle, keyboard shortcuts and a help dialog.
 */
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const WS_KEY = 'trademax.workspaces';

interface Workspace {
  name: string;
  savedAt: number;
  values: Record<string, string | boolean>;
  mode?: string;
}

const SHORTCUTS: Array<[string, string]> = [
  ['Ctrl + Enter', 'Start feed'],
  ['Ctrl + .', 'Stop feed'],
  ['Ctrl + S', 'Save workspace'],
  ['Ctrl + 1 … 4', 'Chart layout 1 / 2 / 3 / 4'],
  ['Ctrl + F1', 'Collapse / expand ribbon'],
  ['F11', 'Full screen'],
  ['Mouse wheel', 'Zoom bars (over price axis or Shift: zoom price)'],
  ['Drag · Double-click', 'Pan · reset chart view'],
  ['Esc · Delete', 'Cancel drawing · delete selected drawing'],
  ['?', 'This help'],
];

export class Ribbon {
  constructor(
    private readonly chart: ChartView,
    private readonly markDirty: () => void,
  ) {
    this.mountTabs();
    this.mountGenericCommands();
    this.mountChartCommands();
    this.mountWorkspaces();
    this.mountView();
    this.mountHelp();
    this.mountShortcuts();
  }

  // ── Tabs ────────────────────────────────────────────────────────────────
  private mountTabs(): void {
    const ribbon = $('ribbon');
    const show = (name: string) => {
      for (const t of document.querySelectorAll<HTMLElement>('.rtab')) t.classList.toggle('active', t.dataset.rtab === name);
      for (const p of document.querySelectorAll<HTMLElement>('.rpane')) p.hidden = p.dataset.rpane !== name;
      store('trademax.ribbonTab', name);
    };
    for (const t of document.querySelectorAll<HTMLElement>('.rtab')) {
      t.addEventListener('click', () => {
        // Clicking a tab while collapsed opens the ribbon again (Office behaviour).
        ribbon.classList.remove('collapsed');
        show(t.dataset.rtab!);
        this.markDirty();
      });
      t.addEventListener('dblclick', () => this.toggleCollapse());
    }
    $('ribbonCollapse').addEventListener('click', () => this.toggleCollapse());
    show(load('trademax.ribbonTab') ?? 'home');
    if (load('trademax.ribbonCollapsed') === '1') ribbon.classList.add('collapsed');
  }

  private toggleCollapse(): void {
    const r = $('ribbon');
    r.classList.toggle('collapsed');
    store('trademax.ribbonCollapsed', r.classList.contains('collapsed') ? '1' : '0');
    this.markDirty();
  }

  private mountGenericCommands(): void {
    document.addEventListener('click', (e) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>('#ribbon [data-click], #ribbon [data-open-tab], #ribbon [data-layout]');
      if (!el) return;
      if (el.dataset.openTab) openSideTab(el.dataset.openTab);
      if (el.dataset.click) $(el.dataset.click).click();
      if (el.dataset.layout) {
        const sel = $<HTMLSelectElement>('layout');
        sel.value = el.dataset.layout;
        sel.dispatchEvent(new Event('change'));
      }
    });
  }

  // ── Chart ───────────────────────────────────────────────────────────────
  private mountChartCommands(): void {
    const zoom = (f: number) => {
      this.chart.barW = Math.max(3, Math.min(240, this.chart.barW * f));
      this.markDirty();
    };
    $('zoomIn').addEventListener('click', () => zoom(1.25));
    $('zoomOut').addEventListener('click', () => zoom(0.8));
    $('zoomReset').addEventListener('click', () => {
      this.chart.offset = 0;
      this.chart.vZoom = 1;
      this.chart.autoFit = true;
      this.markDirty();
    });
    $('snapshot').addEventListener('click', () => {
      const c = $<HTMLCanvasElement>('chart');
      c.toBlob((b) => {
        if (b) download(`trademax-chart-${stamp()}.png`, b);
      }, 'image/png');
    });
  }

  // ── Workspaces ──────────────────────────────────────────────────────────
  private mountWorkspaces(): void {
    this.refreshWorkspaceList();
    $('wsSave').addEventListener('click', () => void this.saveWorkspace());
    $('wsLoad').addEventListener('click', () => {
      const ws = this.workspaces().find((w) => w.name === $<HTMLSelectElement>('wsList').value);
      if (!ws) return;
      try {
        applyWorkspace(ws);
      } catch (err) {
        alert(`Load failed: ${String(err)}`);
      }
    });
    $('wsDelete').addEventListener('click', () => {
      const name = $<HTMLSelectElement>('wsList').value;
      if (!name || !confirm(`Delete workspace "${name}"?`)) return;
      this.writeWorkspaces(this.workspaces().filter((w) => w.name !== name));
    });
    $('wsExport').addEventListener('click', () => {
      const ws = captureWorkspace($<HTMLSelectElement>('wsList').value || 'TradeMax workspace');
      download(`${ws.name.replace(/[^\w-]+/g, '_')}.trademax.json`, new Blob([JSON.stringify(ws, null, 2)], { type: 'application/json' }));
    });
    $('wsImport').addEventListener('change', async (e) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (!f) return;
      try {
        const ws = JSON.parse(await f.text()) as Workspace;
        if (!ws || typeof ws.values !== 'object' || typeof ws.name !== 'string' || !ws.name) throw new Error('not a TradeMax workspace file');
        applyWorkspace(ws);
        this.writeWorkspaces([...this.workspaces().filter((w) => w.name !== ws.name), ws]);
      } catch (err) {
        alert(`Import failed: ${String(err)}`);
      }
    });
  }

  async saveWorkspace(): Promise<void> {
    const current = $<HTMLSelectElement>('wsList').value || 'Default';
    // In-app dialog: window.prompt() does nothing in the desktop app, so Save never stored anything.
    const name = (await askText('Save workspace as', current, { okLabel: 'Save' }))?.trim();
    if (!name) return;
    this.writeWorkspaces([...this.workspaces().filter((w) => w.name !== name), captureWorkspace(name)]);
    $<HTMLSelectElement>('wsList').value = name;
  }

  private workspaces(): Workspace[] {
    try {
      const v: unknown = JSON.parse(load(WS_KEY) ?? '[]');
      // Wrong shape (hand-edited / old storage): keep only entries with a usable name.
      return Array.isArray(v) ? (v.filter((w) => w && typeof w === 'object' && typeof w.name === 'string') as Workspace[]) : [];
    } catch {
      return [];
    }
  }

  private writeWorkspaces(list: Workspace[]): void {
    store(WS_KEY, JSON.stringify(list));
    this.refreshWorkspaceList();
  }

  private refreshWorkspaceList(): void {
    const list = this.workspaces();
    $<HTMLSelectElement>('wsList').innerHTML = list.length
      ? list.map((w) => `<option>${w.name.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</option>`).join('')
      : '<option value="">(none saved)</option>';
  }

  // ── View ────────────────────────────────────────────────────────────────
  private mountView(): void {
    $('fullscreen').addEventListener('click', () => toggleFullscreen());
    $('toggleSide').addEventListener('click', () => {
      document.querySelector('.layout')!.classList.toggle('noside');
      this.markDirty();
    });
  }

  // ── Help ────────────────────────────────────────────────────────────────
  private mountHelp(): void {
    $('helpKeys').addEventListener('click', () => showHelp('keys'));
    $('helpAbout').addEventListener('click', () => showHelp('about'));
  }

  private mountShortcuts(): void {
    window.addEventListener('keydown', (e) => {
      // Ctrl+Enter / Ctrl+S already used by the panel that has the focus (code editor, journal): not a feed restart.
      if (e.defaultPrevented) return;
      const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement;
      if (e.ctrlKey && e.key === 'Enter') {
        e.preventDefault();
        $('start').click();
      } else if (e.ctrlKey && e.key === '.') {
        e.preventDefault();
        $('stop').click();
      } else if (e.ctrlKey && (e.key === 's' || e.key === 'S')) {
        e.preventDefault();
        this.saveWorkspace();
      } else if (e.ctrlKey && ['1', '2', '3', '4'].includes(e.key)) {
        e.preventDefault();
        const sel = $<HTMLSelectElement>('layout');
        sel.value = { '1': '1', '2': '2h', '3': '3', '4': '4' }[e.key]!;
        sel.dispatchEvent(new Event('change'));
      } else if (e.ctrlKey && e.key === 'F1') {
        e.preventDefault();
        this.toggleCollapse();
      } else if (e.key === 'F11') {
        e.preventDefault();
        toggleFullscreen();
      } else if (e.key === '?' && !typing) showHelp('keys');
    });
    document.addEventListener('fullscreenchange', () => this.markDirty());
  }
}

/** Shows a sidebar tab by id (same as clicking its tab button). */
export function openSideTab(tabId: string): void {
  document.querySelector<HTMLButtonElement>(`.tab[data-tab="${tabId}"]`)?.click();
  document.querySelector('.layout')?.classList.remove('noside');
}

/** Every input/select with an id in the ribbon and sidebar forms (files excluded). */
function settingElements(): Array<HTMLInputElement | HTMLSelectElement> {
  return [...document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('#ribbon [id], .side .form [id], .side .btnrow select[id]')].filter(
    (el) => (el instanceof HTMLSelectElement || el instanceof HTMLInputElement) && (el as HTMLInputElement).type !== 'file' && el.id !== 'wsList',
  );
}

function captureWorkspace(name: string): Workspace {
  const values: Record<string, string | boolean> = {};
  for (const el of settingElements()) values[el.id] = el instanceof HTMLInputElement && el.type === 'checkbox' ? el.checked : el.value;
  const mode = document.querySelector<HTMLInputElement>('input[name="mode"]:checked')?.value;
  return { name, savedAt: Date.now(), values, mode };
}

/** Restores a workspace: feed first (its preset resets symbol/thresholds), then everything else. */
function applyWorkspace(ws: Workspace): void {
  const set = (el: HTMLInputElement | HTMLSelectElement, v: string | boolean) => {
    if (el instanceof HTMLInputElement && el.type === 'checkbox') el.checked = Boolean(v);
    else el.value = String(v);
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  if (!ws.values || typeof ws.values !== 'object') throw new Error('workspace has no settings');
  const feed = $<HTMLSelectElement>('feed');
  if (typeof ws.values.feed === 'string') set(feed, ws.values.feed);
  for (const el of settingElements()) if (el !== feed && el.id in ws.values) set(el, ws.values[el.id]);
  if (ws.mode) {
    // Match by value, not a selector: an imported mode string could be an invalid/injected selector.
    const radio = [...document.querySelectorAll<HTMLInputElement>('input[name="mode"]')].find((r) => r.value === ws.mode);
    if (radio) {
      radio.checked = true;
      radio.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }
}

function toggleFullscreen(): void {
  if (document.fullscreenElement) void document.exitFullscreen();
  else void document.documentElement.requestFullscreen().catch(() => undefined);
}

function showHelp(kind: 'keys' | 'about'): void {
  const body = $('helpBody');
  body.innerHTML =
    kind === 'keys'
      ? `<h3>Keyboard shortcuts</h3><table>${SHORTCUTS.map(([k, v]) => `<tr><td><kbd>${k}</kbd></td><td>${v}</td></tr>`).join('')}</table>`
      : `<h3>TradeMax</h3><p><b>Powered by Petronous Ltd</b></p><p>Command icons by <a href="https://icons8.com" target="_blank" rel="noopener">Icons8</a>.</p><p>Order-flow and volume-analysis platform: footprint, profiles, CVD, heatmap, DOM, absorption,
         positioning, options/GEX, backtesting and the TM Creamer-process strategy engine (paper).</p>
         <p class="muted">Educational software, not financial advice. Market data belongs to the respective exchanges and vendors.</p>`;
  $<HTMLDialogElement>('helpDialog').showModal();
}

function download(name: string, blob: Blob): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function stamp(): string {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
}

function store(k: string, v: string): void {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* storage unavailable */
  }
}

function load(k: string): string | null {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
