import type { OrderflowApp } from '../app';
import { bookRecBytes, bookRecEnabled, idbBookStore, setBookRecEnabled } from '../feeds/bookRecStore';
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
      <tr><td title="Saves the live order book (one sample per second, only changed levels) in this computer's browser storage, so the heatmap keeps its history after a restart. Last 6 hours per venue and symbol.">Keep history (record the book)</td><td><input data-k="record" type="checkbox"${bookRecEnabled() ? ' checked' : ''}> <button data-act="clear" title="Delete every saved order-book recording">Clear</button></td></tr>
    </table>
    <p data-rec style="opacity:.85;margin:6px 0 0">Recording: …</p>
    <p style="opacity:.75;margin:8px 0 0">Exchanges do not send past order books, so the heatmap shows the book TradeMax has recorded: with Keep history on it reaches back up to 6 hours of the time the app was running (time it was closed stays empty). Use a short timeframe (1 s – 1 m) to see it like Bookmap. A change to Keep history applies on the next connect.</p>
  </div>`;

  const onPanel = (e: Event) => {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    const k = t.dataset.k;
    if (k === 'record') {
      setBookRecEnabled((t as HTMLInputElement).checked);
      return;
    }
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
          const status = () => {
            const el = body.querySelector<HTMLElement>('[data-rec]');
            if (!el || typeof indexedDB === 'undefined') return;
            void bookRecBytes()
              .then((r) => {
                const hrs = Number.isFinite(r.oldest) ? (Date.now() - r.oldest) / 3600_000 : 0;
                el.textContent = `Recording: ${bookRecEnabled() ? 'on' : 'off'} · ${(r.bytes / 1048576).toFixed(1)} MB saved${r.chunks ? ` · oldest ${hrs.toFixed(1)} h ago` : ''}${app.bookRecLoaded ? ` · ${app.bookRecLoaded} s of history loaded on connect` : ''}`;
              })
              .catch(() => (el.textContent = 'Recording: browser storage not available'));
          };
          const onClick = (e: Event) => {
            if ((e.target as HTMLElement).dataset.act !== 'clear') return;
            void idbBookStore.clear().then(status, status);
          };
          body.addEventListener('click', onClick);
          status();
          const iv = setInterval(status, 5000);
          return () => {
            clearInterval(iv);
            body.removeEventListener('change', onPanel);
            body.removeEventListener('click', onClick);
          };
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
