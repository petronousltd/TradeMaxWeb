import type { OrderflowApp } from '../app';
import type { BookLevel } from '../core/types';
import { getLatestBook } from '../indicators/liveBook';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';

/**
 * Bookmap view: the chart shows the liquidity heatmap with trade bubbles and best bid / ask lines instead of
 * candles, plus two columns right of the live bar — COB (current order book: ask sizes red above, bid sizes green
 * below) and SVP (session volume profile per price, buy share green / sell share red). Toggle under
 * Indicators → Order flow.
 */

interface Settings {
  on: boolean;
  cob: boolean;
  svp: boolean;
  candles: boolean;
}
const STORAGE_KEY = 'trademax.bookmapView.v1';
const DEFAULTS: Settings = { on: false, cob: true, svp: true, candles: true };
const COL_W = 78;
const ASK = '#ef3b2c';
const BID = '#22c55e';
const BUY = '#22c55e';
const SELL = '#ef3b2c';

const fmtSize = (v: number): string => (v >= 10_000 ? `${(v / 1000).toFixed(0)}k` : v >= 1000 ? `${(v / 1000).toFixed(1)}k` : v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2));

export function mountBookmapView(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  let s: Settings = { ...DEFAULTS };
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<Settings>;
    s = { on: raw.on === true, cob: raw.cob !== false, svp: raw.svp !== false, candles: raw.candles !== false };
  } catch {
    s = { ...DEFAULTS };
  }
  const save = () => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
    } catch {
      /* storage blocked */
    }
  };
  const heatBox = () => document.getElementById('heatmap') as HTMLInputElement | null;
  const apply = () => {
    const cols = (s.cob ? 1 : 0) + (s.svp ? 1 : 0);
    chart.bookmapView = { on: s.on, stripW: s.on ? cols * COL_W + (cols ? 6 : 0) : 0, candles: s.candles };
    // The view is built on the heatmap: switch it on with the view.
    const hb = heatBox();
    if (s.on && hb && !hb.checked) hb.click();
    app.dirty = true;
    chart.invalidate?.();
  };

  const prev = chart.overlay;
  chart.overlay = (g, tr) => {
    prev?.(g, tr);
    if (!s.on || tr.priceBased) return;
    const { x0, x1 } = chart.bookmapStrip;
    if (!(x1 > x0)) return;
    const grid = app.grid;
    if (!grid) return;
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const rs = grid.rowSize;
    const rowHi = grid.row(tr.yToP(top)) + 1;
    const rowLo = grid.row(tr.yToP(bottom)) - 1;
    if (rowHi - rowLo > 1500) return; // zoomed far out: rows are sub-pixel
    const rowH = Math.abs(tr.pToY(grid.price(rowLo)) - tr.pToY(grid.price(rowLo + 1)));
    const yRow = (row: number) => tr.pToY(grid.price(row) + rs / 2);
    const text = rowH >= 9;

    g.save();
    g.beginPath();
    g.rect(x0, top, x1 - x0, bottom - top);
    g.clip();
    g.fillStyle = 'rgba(8,12,20,0.94)';
    g.fillRect(x0, top, x1 - x0, bottom - top);
    g.font = `${Math.max(8, Math.min(11, Math.floor(rowH) - 1))}px ui-monospace, Consolas, monospace`;
    g.textBaseline = 'middle';

    let cx = x0 + 3;
    const header = (label: string, x: number) => {
      g.fillStyle = 'rgba(8,12,20,0.98)';
      g.fillRect(x, top, COL_W - 3, 14);
      g.fillStyle = '#cfd8e3';
      g.font = '10px system-ui, sans-serif';
      g.textAlign = 'center';
      g.fillText(label, x + (COL_W - 3) / 2, top + 7);
      g.font = `${Math.max(8, Math.min(11, Math.floor(rowH) - 1))}px ui-monospace, Consolas, monospace`;
    };

    // COB: current resting size per price row.
    if (s.cob) {
      const book = getLatestBook(10_000);
      if (book) {
        const rows = new Map<number, { v: number; ask: boolean }>();
        const add = (lv: readonly BookLevel[], ask: boolean) => {
          for (const l of lv) {
            const r = grid.row(l[0]);
            if (r < rowLo || r > rowHi) continue;
            const cur = rows.get(r);
            rows.set(r, { v: (cur?.v ?? 0) + l[1], ask });
          }
        };
        add(book.asks, true);
        add(book.bids, false);
        let max = 0;
        for (const x of rows.values()) max = Math.max(max, x.v);
        for (const [r, x] of rows) {
          const yy = yRow(r);
          const w = max > 0 ? Math.max(1, (x.v / max) * (COL_W - 6)) : 0;
          g.fillStyle = x.ask ? ASK : BID;
          g.globalAlpha = 0.85;
          g.fillRect(cx, yy + 0.5, w, Math.max(1, rowH - 1));
          g.globalAlpha = 1;
          if (text) {
            g.fillStyle = '#ffffff';
            g.textAlign = 'left';
            g.fillText(fmtSize(x.v), cx + 2, yy + rowH / 2);
          }
        }
      } else if (text) {
        g.fillStyle = '#7f8b99';
        g.textAlign = 'left';
        g.fillText('no book', cx + 2, (top + bottom) / 2);
      }
      header('COB', cx);
      cx += COL_W;
    }

    // SVP: session volume per price row, split by aggressor (buy = lifted the ask, sell = hit the bid).
    if (s.svp) {
      const prof = app.derived().profile;
      let max = 0;
      for (const [r, l] of prof.rows) if (r >= rowLo && r <= rowHi) max = Math.max(max, l.bid + l.ask);
      for (const [r, l] of prof.rows) {
        if (r < rowLo || r > rowHi) continue;
        const tot = l.bid + l.ask;
        if (!(tot > 0)) continue;
        const yy = yRow(r);
        const w = max > 0 ? Math.max(1, (tot / max) * (COL_W - 6)) : 0;
        const wb = (l.ask / tot) * w;
        g.globalAlpha = 0.85;
        g.fillStyle = BUY;
        g.fillRect(cx, yy + 0.5, wb, Math.max(1, rowH - 1));
        g.fillStyle = SELL;
        g.fillRect(cx + wb, yy + 0.5, w - wb, Math.max(1, rowH - 1));
        g.globalAlpha = 1;
        if (text) {
          g.fillStyle = '#ffffff';
          g.textAlign = 'left';
          g.fillText(fmtSize(tot), cx + 2, yy + rowH / 2);
        }
      }
      header('SVP', cx);
    }
    g.restore();
  };

  // Ribbon: a checkbox next to "Liquidity heatmap" (Indicators → Order flow).
  const heatLab = heatBox()?.closest('label');
  let onBox: HTMLInputElement | undefined;
  if (heatLab?.parentElement) {
    const lab = document.createElement('label');
    lab.title = 'Bookmap-style view: heatmap with trade bubbles and best bid / ask (candles optional), plus current order book (COB) and session volume (SVP) columns at the right. Best on 1 s – 1 m.';
    lab.innerHTML = `<input type="checkbox"${s.on ? ' checked' : ''}> 🗺 Bookmap view <span data-bm="candles" style="cursor:pointer;opacity:${s.candles ? 1 : 0.4}" title="Show / hide the candles over the heatmap">Candles</span> <span data-bm="cob" style="cursor:pointer;opacity:${s.cob ? 1 : 0.4}" title="Show / hide the current order book column">COB</span> <span data-bm="svp" style="cursor:pointer;opacity:${s.svp ? 1 : 0.4}" title="Show / hide the session volume profile column">SVP</span>`;
    onBox = lab.querySelector('input')!;
    onBox.addEventListener('change', () => {
      s.on = onBox!.checked;
      save();
      apply();
    });
    for (const sp of lab.querySelectorAll<HTMLElement>('[data-bm]')) {
      sp.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const k = sp.dataset.bm as 'cob' | 'svp' | 'candles';
        s[k] = !s[k];
        sp.style.opacity = s[k] ? '1' : '0.4';
        save();
        apply();
      });
    }
    heatLab.after(lab);
  }
  registerChartLayer('bookmap-view', {
    label: 'Bookmap view',
    isOn: () => s.on,
    off: () => {
      s.on = false;
      save();
      if (onBox) onBox.checked = false;
      apply();
    },
  });
  apply();
}
