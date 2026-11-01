import type { OrderflowApp } from '../app';
import type { Trade } from '../core/types';
import type { ChartView } from './chart';
import { DrawingTools } from './drawingTools';
import type { GannOverlay } from './gannOverlay';

export interface DrawingMountContext {
  app: OrderflowApp;
  chart: ChartView;
  notify(text: string): void;
  /** Optional: include the Gann items (extras.gann) in the object tree. */
  gann?: GannOverlay;
  /**
   * Feed drawing alerts automatically from every trade the app processes (default true). It wraps
   * app.plugins.onTrade — the plugin host survives reconnects, so this works for every feed and replay.
   * Set false if you prefer to call the returned onTrade() yourself.
   */
  autoHookTrades?: boolean;
}

export interface DrawingMount {
  tools: DrawingTools;
  /** Evaluate drawing alerts for one trade (only needed when autoHookTrades is false). */
  onTrade(t: { ts: number; price: number }): void;
}

/**
 * Mounts the drawing layer on the main chart: grouped toolbar in the ribbon's Drawing pane, mouse/keyboard
 * handling, overlay (chained after any existing chart.overlay), style editor, object tree and drawing alerts.
 * Call once after the other chart overlays (AnalysisPanels, Extras) are created.
 */
export function mountDrawing(ctx: DrawingMountContext): DrawingMount {
  const tools = new DrawingTools({ app: ctx.app, chart: ctx.chart, notify: ctx.notify, gann: ctx.gann });
  const pane = document.querySelector<HTMLElement>('[data-rpane="drawing"]');
  if (pane) tools.mountToolbar(pane);
  const onTrade = (t: { ts: number; price: number }) => {
    try {
      tools.onTrade(t);
    } catch {
      /* never break the trade pipeline */
    }
  };
  if (ctx.autoHookTrades !== false) {
    const host = ctx.app.plugins;
    const orig = host.onTrade.bind(host);
    host.onTrade = (t: Trade) => {
      orig(t);
      // History replay: old prints must not fire (and consume) drawing alerts.
      if (!ctx.app.replaying) onTrade(t);
    };
  }
  return { tools, onTrade };
}
