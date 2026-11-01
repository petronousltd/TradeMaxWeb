import { OrderflowApp } from '../app';
import { scaleFromAtr } from '../analysis/gann';
import type { GannTool } from '../analysis/gann';
import { ChartView } from './chart';
import { GannOverlay } from './gannOverlay';
import { LessonsPanel } from './lessons';
import { OnchainPanel } from './onchainPanel';
import { openSideTab } from './ribbon';

/**
 * Mounts the Gann tools (ribbon Drawing → Gann), the On-chain tab and the Learn tab.
 * Gann tools own the chart mouse while active; the regular drawing tools are switched off when one is picked.
 */
export class Extras {
  readonly gann: GannOverlay;
  private tool?: GannTool;

  constructor(
    private readonly app: OrderflowApp,
    chart: ChartView,
  ) {
    this.gann = new GannOverlay({
      barMs: () => app.cfg.timeframeMs,
      autoScale: () => {
        const bars = app.fp?.bars ?? [];
        if (bars.length < 20) return undefined;
        return scaleFromAtr(
          bars.map((b) => b.high),
          bars.map((b) => b.low),
          bars.map((b) => b.close),
          14,
        );
      },
      onChange: () => (app.dirty = true),
    });
    const prev = chart.overlay;
    chart.overlay = (g, t) => {
      prev?.(g, t);
      this.gann.draw(g, t);
    };

    const buttons = [...document.querySelectorAll<HTMLButtonElement>('[data-gann]')];
    for (const b of buttons)
      b.addEventListener('click', () => {
        const next = (this.tool === b.dataset.gann ? undefined : b.dataset.gann) as GannTool | undefined;
        // Only one tool at a time: release any regular drawing tool first.
        document.querySelector<HTMLButtonElement>('[data-tool].active')?.click();
        this.tool = next;
        this.gann.cancel();
        chart.toolActive = !!next;
        for (const o of buttons) o.classList.toggle('active', o.dataset.gann === next);
      });
    document.getElementById('gannClear')!.addEventListener('click', () => {
      if (confirm('Remove all Gann items for this symbol?')) this.gann.clear();
    });

    const canvas = document.getElementById('chart') as HTMLCanvasElement;
    canvas.addEventListener('click', (e) => {
      const tr = chart.transform;
      if (!tr || e.offsetX > tr.plotRight || e.offsetY > tr.priceBottom) return;
      const q = { t: tr.xToTs(e.offsetX), p: tr.yToP(e.offsetY) };
      if (this.tool) this.gann.handleClick(q, this.tool);
      else this.gann.select(q, { t: 6 * tr.msPerPx, p: 6 * tr.pricePerPx });
      app.dirty = true;
    });
    window.addEventListener('keydown', (e) => {
      if ((e.key === 'Delete' || e.key === 'Backspace') && !(e.target instanceof HTMLInputElement) && this.gann.selected) {
        this.gann.remove();
        app.dirty = true;
      }
      if (e.key === 'Escape') this.gann.cancel();
    });

    new OnchainPanel(document.getElementById('onchainRoot')!);
    new LessonsPanel(document.getElementById('lessonsRoot')!, {
      openTab: (id) => openSideTab(id),
      setChartMode: (m) => document.querySelector<HTMLInputElement>(`input[name="mode"][value="${m}"]`)?.click(),
    });
  }

  /** Call after every main-feed start. */
  onConnect(symbol: string): void {
    this.gann.load(symbol);
    this.app.dirty = true;
  }
}
