/**
 * Chart-layer registry (DOM-free): every module that draws its own layer on the price chart (chart.overlay chain)
 * and is NOT a template part (src/ui/templateRegistry.ts) registers here with a tiny on/off API, so
 * "Clear chart" (src/ui/chartViewControls.ts) can switch everything off and a fresh install starts clean.
 *
 *   registerChartLayer('msnr', { label: 'MSNR levels', isOn: () => S.on, off: () => { S.on = false; save(); sync(); } });
 *
 * `off()` must persist the change (localStorage), update the module's ribbon button state and redraw
 * (app.dirty = true), exactly as if the user had switched the layer off by hand.
 */

export interface ChartLayer {
  label: string;
  isOn(): boolean;
  off(): void;
}

const layers = new Map<string, ChartLayer>();

export function registerChartLayer(id: string, layer: ChartLayer): void {
  layers.set(id, layer);
}

export function chartLayers(): ReadonlyMap<string, ChartLayer> {
  return layers;
}

/** Switches every registered layer off (except `skip` ids); returns the labels that were on. */
export function clearChartLayers(skip: readonly string[] = []): string[] {
  const out: string[] = [];
  for (const [id, l] of layers) {
    if (skip.includes(id)) continue;
    let on = false;
    try {
      on = l.isOn();
    } catch {
      /* a broken layer must not stop the others */
    }
    if (!on) continue;
    try {
      l.off();
      out.push(l.label);
    } catch {
      /* keep going */
    }
  }
  return out;
}
