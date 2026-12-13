import type { OrderflowApp } from '../app';
import type { ChartView } from './chart';

/**
 * Settings for the Liquidity heatmap (Indicators → Order flow): colour style (Bookmap or classic), opacity,
 * contrast and the brightness cut. Saved in localStorage and applied to `chart.heatOpts`.
 */

type Opts = ChartView['heatOpts'];
const STORAGE_KEY = 'trademax.heatmap.v2';
const DEFAULTS: Opts = { palette: 'bookmap', opacity: 0.6, gamma: 0.9, percentile: 0.98 };
const RANGES: Record<'opacity' | 'gamma' | 'percentile', [number, number]> = { opacity: [0.1, 1], gamma: [0.2, 2], percentile: [0.5, 1] };

export function mountHeatmapSettings(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  let s: Opts = { ...DEFAULTS };
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<Opts>;
    s = { ...DEFAULTS, ...raw };
    if (s.palette !== 'classic' && s.palette !== 'bookmap') s.palette = DEFAULTS.palette;
    for (const k of Object.keys(RANGES) as Array<keyof typeof RANGES>) {
      const [lo, hi] = RANGES[k];
      if (!Number.isFinite(s[k])) s[k] = DEFAULTS[k];
      s[k] = Math.max(lo, Math.min(hi, s[k]));
    }
  } catch {
    s = { ...DEFAULTS };
  }
  const apply = () => {
    chart.heatOpts = { ...s };
    app.dirty = true;
  };
  const save = () => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
    } catch {
      /* storage full or blocked */
    }
  };
  apply();

  const html = () => `<div style="padding:8px;font-size:12px;line-height:1.5">
    <table style="width:100%;border-collapse:collapse">
      <tr><td>Colour style</td><td><select data-k="palette">
        <option value="bookmap"${s.palette === 'bookmap' ? ' selected' : ''}>Bookmap (blue → yellow → red)</option>
        <option value="classic"${s.palette === 'classic' ? ' selected' : ''}>Classic (blue → cyan → white)</option>
      </select></td></tr>
      <tr><td>Opacity</td><td><input data-k="opacity" type="number" step="0.05" min="0.1" max="1" value="${s.opacity}" style="width:70px"></td></tr>
      <tr><td title="Lower = thin liquidity shows brighter; higher = only big walls stand out">Contrast (gamma)</td><td><input data-k="gamma" type="number" step="0.05" min="0.2" max="2" value="${s.gamma}" style="width:70px"></td></tr>
      <tr><td title="Size share that maps to full colour: 0.98 = the top 2 % of resting sizes on screen are red">Brightest at percentile</td><td><input data-k="percentile" type="number" step="0.01" min="0.5" max="1" value="${s.percentile}" style="width:70px"></td></tr>
    </table>
    <p style="opacity:.75;margin:8px 0 0">The heatmap is the order book TradeMax has recorded since it connected (exchanges do not send past order books), so it fills in from the right as time passes. Use a short timeframe (1 s – 1 m) to see it like Bookmap; on 15 m the first hour sits inside a few candles.</p>
  </div>`;

  const onPanel = (e: Event) => {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    const k = t.dataset.k;
    if (k === 'palette') s.palette = t.value === 'classic' ? 'classic' : 'bookmap';
    else if (k && k in RANGES) {
      const [lo, hi] = RANGES[k as keyof typeof RANGES];
      const v = Number(t.value);
      if (!Number.isFinite(v)) return;
      s[k as keyof typeof RANGES] = Math.max(lo, Math.min(hi, v));
      t.value = String(s[k as keyof typeof RANGES]);
    } else return;
    save();
    apply();
  };

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'heatmap-settings',
        title: '🌡 Liquidity heatmap',
        build: (body: HTMLElement) => {
          body.innerHTML = html();
          body.addEventListener('change', onPanel);
          return () => body.removeEventListener('change', onPanel);
        },
      },
    }),
  );

  const lab = document.getElementById('heatmap')?.closest('label');
  if (lab) {
    const btn = document.createElement('button');
    btn.textContent = '⚙';
    btn.title = 'Heatmap colours and contrast';
    btn.style.cssText = 'margin-left:4px;padding:0 4px;font-size:11px;line-height:14px';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'heatmap-settings' } }));
    });
    lab.append(btn);
  }
}
