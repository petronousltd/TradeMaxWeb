import { AppConfig, OrderflowApp } from '../app';
import { MarketFeed } from '../feeds/feed';
import { ChartOptions, ChartView } from './chart';

/**
 * Multi-chart layouts (1 / 2 / 3 / 4 / 6 / 8 / 9 panes). Pane 0 is the main chart (strategy, panels, DOM).
 * Extra panes each run their own lightweight OrderflowApp + ChartView:
 *  - "linked" panes follow the main chart's feed and symbol on their own timeframe (classic 1m/15m/1h stack);
 *  - "independent" panes pick any feed kind and symbol (e.g. ETH next to BTC).
 * Extra panes skip positioning/liquidation streams to keep the connection count down. Each pane remembers its link,
 * feed, symbol and timeframe; ⧉ moves a pane into its own full TradeMax window (own indicators, scanners and
 * strategies, any monitor).
 */
export type Layout = '1' | '2h' | '2v' | '3' | '4' | '6' | '8' | '9';
export const LAYOUTS: Layout[] = ['1', '2h', '2v', '3', '4', '6', '8', '9'];
/** Extra panes (besides the main chart) a layout shows. */
export const EXTRA_PANES: Record<Layout, number> = { '1': 0, '2h': 1, '2v': 1, '3': 2, '4': 3, '6': 5, '8': 7, '9': 8 };
const PANES_KEY = 'trademax.panes.v1';
type PaneSaved = { link: boolean; kind: string; symbol: string; tf: number };

export interface FeedChoice {
  kind: string;
  symbol: string;
}

export interface MultiChartContext {
  /** Builds a feed for a kind/symbol (same factory as the main chart). */
  makeFeed(kind: string, symbol: string): MarketFeed | undefined;
  /** Config template; panes override timeframe and drop positioning. */
  config(): AppConfig;
  /** Main chart's current feed choice. */
  primary(): FeedChoice;
  viewOpts(): ChartOptions;
  /** Feed kinds offered in independent panes: [value, label]. */
  kinds: Array<[string, string]>;
  /** Opens a full chart window with this feed (desktop app); undefined = not available. */
  popOut?(c: FeedChoice & { tf: number }): void;
}

interface Pane {
  el: HTMLDivElement;
  app: OrderflowApp;
  chart: ChartView;
  link: HTMLInputElement;
  kind: HTMLSelectElement;
  symbol: HTMLInputElement;
  tf: HTMLSelectElement;
  running: boolean;
}

const TFS: Array<[number, string]> = [
  [60_000, '1m'],
  [300_000, '5m'],
  [900_000, '15m'],
  [3_600_000, '1h'],
  [14_400_000, '4h'],
  [86_400_000, '1D'],
];
/** Default timeframe of pane i (a classic stack: 1m, 15m, 1h, 5m, 4h, 1D, …). */
const DEFAULT_TF = [60_000, 900_000, 3_600_000, 300_000, 14_400_000, 86_400_000, 60_000, 900_000];

export class MultiChart {
  private readonly panes: Pane[] = [];
  private main?: ChartView;
  private saved: PaneSaved[] = [];
  layout: Layout = '1';

  constructor(
    private readonly container: HTMLElement,
    private readonly ctx: MultiChartContext,
  ) {
    try {
      const v = JSON.parse(localStorage.getItem(PANES_KEY) ?? '[]') as PaneSaved[];
      if (Array.isArray(v)) this.saved = v;
    } catch {
      /* storage unavailable */
    }
    let saved: Layout = '1';
    try {
      const v = localStorage.getItem('trademax.layout') as Layout | null;
      if (v && LAYOUTS.includes(v)) saved = v;
    } catch {
      /* storage unavailable */
    }
    this.setLayout(saved);
  }

  /** Remembers every pane's link / feed / symbol / timeframe. */
  private savePanes(): void {
    // Panes the current layout has not created keep what they had.
    this.saved = [...this.panes.map((p) => ({ link: p.link.checked, kind: p.kind.value, symbol: p.symbol.value.trim(), tf: Number(p.tf.value) })), ...this.saved.slice(this.panes.length)];
    try {
      localStorage.setItem(PANES_KEY, JSON.stringify(this.saved));
    } catch {
      /* storage unavailable */
    }
  }

  /**
   * Crosshair sync (TradingView "sync crosshair" in layouts): hovering any chart draws a dashed time line at the
   * same moment on every other chart. Call once with the main chart.
   */
  syncCrosshair(main: ChartView): void {
    this.main = main;
    this.wireCrosshair();
  }

  private wireCrosshair(): void {
    if (!this.main) return;
    const charts = [this.main, ...this.panes.map((p) => p.chart)];
    for (const c of charts) {
      c.onCursorTs = (ts) => {
        for (const o of charts) {
          if (o === c || o.syncCursorTs === ts) continue;
          o.syncCursorTs = ts;
          o.invalidate();
        }
      };
    }
  }

  setLayout(layout: Layout): void {
    this.layout = layout;
    this.container.dataset.layout = layout;
    const visible = EXTRA_PANES[layout] ?? 0;
    // Panes are created when a layout first needs them.
    if (this.panes.length < visible) {
      while (this.panes.length < visible) {
        const i = this.panes.length;
        const sv = this.saved[i];
        this.panes.push(this.createPane(sv?.tf || DEFAULT_TF[i] || 900_000, sv ? sv.link : true, sv));
      }
      this.wireCrosshair();
    }
    this.panes.forEach((p, i) => {
      p.el.hidden = i >= visible;
      if (p.el.hidden) this.stopPane(p);
    });
    try {
      localStorage.setItem('trademax.layout', layout);
    } catch {
      /* ignore */
    }
  }

  /** Main chart (re)started: restart linked visible panes on the same feed. */
  onPrimaryStart(): void {
    for (const p of this.visiblePanes()) if (p.link.checked) this.startPane(p);
  }

  private readonly lastDraw = new WeakMap<Pane, number>();

  /** Forces a redraw of every pane (window resize, layout change). */
  markDirty(): void {
    for (const p of this.panes) p.app.dirty = true;
  }

  stopAll(): void {
    for (const p of this.panes) this.stopPane(p);
  }

  /** Called from the main render loop. */
  render(opts: ChartOptions): void {
    const now = performance.now();
    for (const p of this.visiblePanes()) {
      // Market data redraws at most ~30 fps per pane; interaction / settings (dirty) redraw at once.
      const due = p.app.dataDirty && now - (this.lastDraw.get(p) ?? 0) >= 33;
      if (!p.app.dirty && !due) continue;
      p.app.dirty = false;
      p.app.dataDirty = false;
      this.lastDraw.set(p, now);
      p.chart.opts = { ...opts, profile: 'off', cvd: false };
      p.chart.render(p.app);
    }
  }

  private visiblePanes(): Pane[] {
    return this.panes.filter((p) => !p.el.hidden);
  }

  private createPane(tf: number, linked: boolean, sv?: PaneSaved): Pane {
    const el = document.createElement('div');
    el.className = 'cell sub';
    el.hidden = true;
    el.innerHTML = `
      <div class="paneBar">
        <label title="Follow the main chart's feed and symbol"><input type="checkbox" class="pLink" ${linked ? 'checked' : ''}/> link</label>
        <select class="pKind">${this.ctx.kinds.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>
        <input class="pSym" size="11" placeholder="symbol" />
        <select class="pTf">${TFS.map(([v, l]) => `<option value="${v}"${v === tf ? ' selected' : ''}>${l}</option>`).join('')}</select>
        <button class="pGo" title="Start">▶</button><button class="pStop" title="Stop">■</button>
        ${this.ctx.popOut ? '<button class="pPop" title="Open this chart in its own window — its own indicators, scanners and strategies; drag it to any monitor">⧉</button>' : ''}
        <span class="pStatus muted"></span>
      </div>
      <canvas></canvas>`;
    this.container.appendChild(el);
    const q = <T extends Element>(s: string) => el.querySelector(s) as T;
    const pane: Pane = {
      el,
      app: new OrderflowApp(this.paneConfig(tf)),
      chart: new ChartView(q<HTMLCanvasElement>('canvas'), this.ctx.viewOpts()),
      link: q('.pLink'),
      kind: q('.pKind'),
      symbol: q('.pSym'),
      tf: q('.pTf'),
      running: false,
    };
    if (sv) {
      if (sv.kind && [...pane.kind.options].some((o) => o.value === sv.kind)) pane.kind.value = sv.kind;
      pane.symbol.value = sv.symbol ?? '';
      if ([...pane.tf.options].some((o) => Number(o.value) === sv.tf)) pane.tf.value = String(sv.tf);
    }
    const syncInputs = () => {
      pane.kind.disabled = pane.symbol.disabled = pane.link.checked;
    };
    syncInputs();
    pane.link.addEventListener('change', () => {
      syncInputs();
      this.savePanes();
    });
    pane.kind.addEventListener('change', () => this.savePanes());
    pane.symbol.addEventListener('change', () => this.savePanes());
    q('.pGo').addEventListener('click', () => this.startPane(pane));
    q('.pStop').addEventListener('click', () => this.stopPane(pane));
    el.querySelector('.pPop')?.addEventListener('click', () => {
      const c = pane.link.checked ? this.ctx.primary() : { kind: pane.kind.value, symbol: pane.symbol.value.trim().toUpperCase() };
      this.ctx.popOut?.({ ...c, tf: Number(pane.tf.value) });
    });
    pane.tf.addEventListener('change', () => {
      this.savePanes();
      if (pane.running) this.startPane(pane);
    });
    setInterval(() => {
      if (el.hidden) return;
      q<HTMLSpanElement>('.pStatus').textContent = pane.running ? `${pane.app.feed?.symbol ?? ''} ${pane.app.status.state}` : 'stopped';
    }, 1000);
    return pane;
  }

  private paneConfig(tf: number): AppConfig {
    return { ...this.ctx.config(), timeframeMs: tf, positioningSymbol: undefined };
  }

  private startPane(p: Pane): void {
    const choice = p.link.checked ? this.ctx.primary() : { kind: p.kind.value, symbol: p.symbol.value.trim().toUpperCase() };
    if (p.link.checked) {
      p.kind.value = choice.kind;
      p.symbol.value = choice.symbol;
    }
    const feed = this.ctx.makeFeed(choice.kind, choice.symbol);
    if (!feed) return;
    p.chart.offset = 0;
    p.chart.vZoom = 1;
    p.chart.autoFit = true;
    p.app.connect(feed, this.paneConfig(Number(p.tf.value)));
    p.running = true;
    this.savePanes();
  }

  private stopPane(p: Pane): void {
    if (!p.running) return;
    p.app.disconnect();
    p.running = false;
  }
}
