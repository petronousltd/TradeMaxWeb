/**
 * Indicators → Institutional ▾ → "🫧 Tape Bubbles" (engine: src/indicators/tapeBubbles.ts).
 *
 * On any time-based chart: the best bid (green) and best offer (red) as step lines, and one circle per trade on the
 * tape, sized by that trade's size relative to the visible trades and coloured by the aggressor. Large prints
 * (≥ "large" × median) get an outline and their size. Works over candles (no need to switch on the heatmap).
 *
 * Data: the app's tick store (app.heatHi): trades from every feed, best bid / offer from feeds with depth; the last
 * 6 hours are kept. Use a small timeframe (seconds / 1 min): every print is drawn, so a zoomed-out chart overlaps.
 *
 * Usage (main.ts): mountTapeBubbles({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { bubbleRadius, bubbleStats } from '../indicators/tapeBubbles';

const STORAGE_KEY = 'trademax.tapeBubbles.v1';
const MAX_DRAWN = 25_000;

interface Settings {
  on: boolean;
  bbo: boolean;
  /** Hide trades smaller than this × median trade size (0 = show all). */
  minRel: number;
  /** Trades at least this × median are "large": outlined and labelled. */
  bigRel: number;
  maxR: number;
  opacity: number;
  buys: boolean;
  sells: boolean;
  labels: boolean;
  outline: boolean;
  /** 'auto' = one bubble per trade when candles are wide, else trades combined per candle and price cell. */
  combine: 'auto' | 'trade' | 'candle';
}
const DEFAULTS: Settings = { on: false, bbo: true, minRel: 0, bigRel: 10, maxR: 18, opacity: 0.8, buys: true, sells: true, labels: true, outline: true, combine: 'auto' };

export function mountTapeBubbles(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
  const { app, chart } = ctx;
  let s: Settings = { ...DEFAULTS };
  try {
    s = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') };
  } catch {
    /* defaults */
  }
  const save = () => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
    } catch {
      /* storage unavailable */
    }
  };
  let info = '';
  let combined = false;
  let rCap = 18;
  let bid = new Float64Array(0);
  let ask = new Float64Array(0);
  const T: number[] = [];
  const P: number[] = [];
  const S: number[] = [];
  const B: boolean[] = [];

  // Redraw as prints arrive.
  let lastN = -1;
  const timer = setInterval(() => {
    if (!s.on || !app.heatHi) return;
    const n = (app.heatHi as unknown as { lastTradeTs: number }).lastTradeTs;
    if (n !== lastN) {
      lastN = n;
      app.dirty = true;
    }
  }, 250);

  const prev = chart.overlay;
  chart.overlay = (g, tr) => {
    prev?.(g, tr);
    const m = app.heatHi;
    if (!s.on || !m || !app.grid) return;
    if (tr.priceBased) {
      info = 'Renko / range charts do not map time linearly: switch to a time chart.';
      return;
    }
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const right = tr.plotRight;
    const t0 = tr.xToTs(0);
    const t1 = tr.xToTs(right);
    if (!(t1 > t0)) return;
    g.save();
    g.beginPath();
    g.rect(0, top, right, bottom - top);
    g.clip();

    // Best bid / offer step lines (1 sample per 2 px).
    if (s.bbo) {
      const w = Math.max(1, Math.floor(right / 2));
      if (bid.length < w) {
        bid = new Float64Array(w);
        ask = new Float64Array(w);
      }
      m.bboInto(bid, ask, t0, (t1 - t0) / w, w);
      for (const [arr, col] of [
        [bid, 'rgba(38,214,140,0.95)'],
        [ask, 'rgba(255,82,82,0.95)'],
      ] as const) {
        g.strokeStyle = col;
        g.lineWidth = 1.5;
        g.beginPath();
        let on = false;
        let py = 0;
        for (let i = 0; i < w; i++) {
          const v = arr[i];
          if (!Number.isFinite(v) || v <= 0) {
            on = false;
            continue;
          }
          const x = i * 2;
          const y = tr.pToY(v);
          if (!on) g.moveTo(x, y);
          else {
            g.lineTo(x, py);
            g.lineTo(x, y);
          }
          g.lineTo(x + 2, y);
          py = y;
          on = true;
        }
        g.stroke();
      }
    }

    // One bubble per trade, or (narrow candles) per candle and price cell so a candle's prints do not pile up.
    T.length = P.length = S.length = B.length = 0;
    const tf = Number((document.getElementById('tf') as HTMLSelectElement | null)?.value) || 60_000;
    const barPx = tf / Math.max(1e-9, tr.msPerPx);
    combined = s.combine === 'candle' || (s.combine === 'auto' && barPx < 2 * s.maxR);
    if (!combined) {
      m.forEachTrade(t0, t1, (ts, price, size, isBuy) => {
        T.push(ts);
        P.push(price);
        S.push(size);
        B.push(isBuy);
      });
    } else {
      const cellPx = Math.max(4, Math.min(2 * s.maxR, barPx));
      const cell = cellPx * Math.abs(tr.pricePerPx) || 1;
      const agg = new Map<string, { ts: number; pv: number; buy: number; sell: number }>();
      m.forEachTrade(t0, t1, (ts, price, size, isBuy) => {
        const bs = Math.floor(ts / tf) * tf;
        const k = `${bs}|${Math.floor(price / cell)}`;
        let e = agg.get(k);
        if (!e) agg.set(k, (e = { ts: bs + tf / 2, pv: 0, buy: 0, sell: 0 }));
        e.pv += price * size;
        if (isBuy) e.buy += size;
        else e.sell += size;
      });
      for (const e of agg.values()) {
        const v = e.buy + e.sell;
        if (!(v > 0)) continue;
        T.push(e.ts);
        P.push(e.pv / v);
        S.push(v);
        B.push(e.buy >= e.sell);
      }
      rCap = Math.max(3, Math.min(s.maxR, cellPx * 0.6));
    }
    if (!combined) rCap = s.maxR;
    const st = bubbleStats(S);
    const minSize = s.minRel > 0 ? st.median * s.minRel : 0;
    const big = st.median * s.bigRel;
    // Too many prints: keep the largest MAX_DRAWN (small ones are invisible at that density anyway).
    let cut = minSize;
    if (T.length > MAX_DRAWN) {
      const sorted = S.slice().sort((a, b) => b - a);
      cut = Math.max(cut, sorted[MAX_DRAWN - 1]);
    }
    let drawn = 0;
    const order: number[] = [];
    for (let i = 0; i < T.length; i++) if (S[i] >= cut && (B[i] ? s.buys : s.sells)) order.push(i);
    // Small first so large prints sit on top.
    order.sort((a, b) => S[a] - S[b]);
    g.globalAlpha = s.opacity;
    for (const i of order) {
      const y = tr.pToY(P[i]);
      if (y < top - 20 || y > bottom + 20) continue;
      const x = tr.tsToX(T[i]);
      const r = bubbleRadius(S[i], st, 2, rCap);
      const grad = g.createRadialGradient(x - r * 0.35, y - r * 0.35, r * 0.1, x, y, r);
      grad.addColorStop(0, B[i] ? '#9dffc9' : '#ffb3a8');
      grad.addColorStop(1, B[i] ? '#1fa463' : '#c62828');
      g.fillStyle = grad;
      g.beginPath();
      g.arc(x, y, r, 0, Math.PI * 2);
      g.fill();
      if (s.outline && S[i] >= big && st.median > 0) {
        g.strokeStyle = 'rgba(255,255,255,0.9)';
        g.lineWidth = 1.2;
        g.stroke();
      }
      drawn++;
    }
    g.globalAlpha = 1;
    g.font = 'bold 10px Inter, system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (const i of order) {
      if (!s.labels || !(S[i] >= big && st.median > 0)) continue;
      const r = bubbleRadius(S[i], st, 2, rCap);
      // Label only the biggest bubbles (near full size) so the tape stays readable.
      if (r < Math.max(8, rCap * 0.75)) continue;
      const y = tr.pToY(P[i]);
      if (y < top || y > bottom) continue;
      g.fillStyle = '#fff';
      g.fillText(S[i] >= 1000 ? `${(S[i] / 1000).toFixed(1)}k` : S[i] < 10 ? S[i].toFixed(S[i] < 1 ? 3 : 1) : String(Math.round(S[i])), tr.tsToX(T[i]), y);
    }
    g.restore();
    info = !T.length
      ? 'No trades in view yet (history loaded at connect plus live prints; the store keeps 6 h).'
      : `${combined ? 'Candles are narrow: trades combined per candle and price (zoom in for single trades) · ' : ''}${T.length.toLocaleString()} ${combined ? 'cells' : 'prints'} in view · ${drawn.toLocaleString()} drawn · median size ${st.median.toPrecision(3)}${T.length > MAX_DRAWN ? ' · very dense: zoom in or use a smaller timeframe' : ''}`;
  };

  // ── Panel ──
  const bodies = new Set<HTMLElement>();
  const html = () => {
    const num = (k: keyof Settings, label: string, step: number, min: number, title: string) =>
      `<label title="${title}" style="display:flex;justify-content:space-between;gap:8px;margin:3px 0">${label}<input type="number" data-tb="${k}" value="${s[k]}" step="${step}" min="${min}" style="width:70px"></label>`;
    return `<div style="font-size:12px;line-height:1.45">
<p style="margin:0 0 6px">${app.feed ? (info || 'Switch the layer on to draw it.') : 'Start a feed first.'}${app.feed && !app.feed.hasDepth ? '<br>This feed has no order book: bubbles only, no bid / offer lines.' : ''}</p>
<label title="Master switch" style="display:block;margin:3px 0"><input type="checkbox" data-tb="on"${s.on ? ' checked' : ''}> <b>Show on chart</b></label><label style="display:block;margin:3px 0"><input type="checkbox" data-tb="bbo"${s.bbo ? ' checked' : ''}> Best bid / offer lines</label><label title="Buyer lifted the offer" style="display:block;margin:3px 0"><input type="checkbox" data-tb="buys"${s.buys ? ' checked' : ''}> Buy bubbles (green)</label><label title="Seller hit the bid" style="display:block;margin:3px 0"><input type="checkbox" data-tb="sells"${s.sells ? ' checked' : ''}> Sell bubbles (red)</label><label title="White ring on trades ≥ large × median" style="display:block;margin:3px 0"><input type="checkbox" data-tb="outline"${s.outline ? ' checked' : ''}> Outline large trades</label><label title="Only the biggest bubbles" style="display:block;margin:3px 0"><input type="checkbox" data-tb="labels"${s.labels ? ' checked' : ''}> Size labels on large trades</label>
<label style="display:flex;justify-content:space-between;gap:8px;margin:3px 0" title="Auto: single trades when the candles are wide enough, otherwise combined per candle and price">Bubbles<select data-tb="combine"><option value="auto"${s.combine === 'auto' ? ' selected' : ''}>Auto</option><option value="trade"${s.combine === 'trade' ? ' selected' : ''}>One per trade</option><option value="candle"${s.combine === 'candle' ? ' selected' : ''}>Combined per candle</option></select></label>
${num('minRel', 'Hide trades under × median', 0.5, 0, '0 = every trade; 2 = only trades at least twice the median size')}
${num('bigRel', 'Large trade at × median', 1, 1, 'Outlined and labelled with its size')}
${num('maxR', 'Largest bubble (px)', 1, 4, 'Radius of a trade at the 99th percentile size or bigger')}
${num('opacity', 'Opacity', 0.05, 0.1, '0.1 – 1')}
<p style="margin:6px 0 0;color:var(--muted)">One circle = one trade. Green = buyer lifted the offer, red = seller hit the bid. Use a seconds or 1-minute chart and zoom in; hide the candles (chart type / style) for the pure tape view.</p></div>`;
  };
  const render = () => {
    for (const b of bodies) if (!b.contains(b.ownerDocument.activeElement)) b.innerHTML = html();
  };
  const onPanelChange = (e: Event) => {
    const t = e.target as HTMLInputElement;
    const k = t.dataset?.tb as keyof Settings | undefined;
    if (!k) return;
    if (t.tagName === 'SELECT') (s as unknown as Record<string, string>)[k] = t.value;
    else if (t.type === 'checkbox') {
      (s as unknown as Record<string, boolean>)[k] = t.checked;
      if (k === 'on' && onBox) onBox.checked = t.checked;
    }
    else {
      const v = Number(t.value);
      if (!Number.isFinite(v)) return;
      (s as unknown as Record<string, number>)[k] = k === 'opacity' ? Math.min(1, Math.max(0.1, v)) : Math.max(0, v);
    }
    save();
    app.dirty = true;
    t.blur();
    render();
  };
  let panelTimer: ReturnType<typeof setInterval> | undefined;
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'tape-bubbles',
        title: '🫧 Tape Bubbles',
        build: (body: HTMLElement) => {
          bodies.add(body);
          body.addEventListener('change', onPanelChange);
          body.innerHTML = html();
          panelTimer ??= setInterval(render, 1500);
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onPanelChange);
            if (!bodies.size) {
              clearInterval(panelTimer);
              panelTimer = undefined;
            }
          };
        },
      },
    }),
  );

  // ── Ribbon: Indicators → Institutional ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const group = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup') ?? []).find((g) => g.querySelector('.rcap')?.textContent?.trim() === 'Institutional');
  const col = group?.querySelector<HTMLElement>('.rcol2');
  let onBox: HTMLInputElement | undefined;
  if (col) {
    const lab = document.createElement('label');
    lab.title = 'Best bid / offer lines and one bubble per trade on the tape, sized by the trade’s relative size, coloured by the aggressor';
    lab.innerHTML = `<input type="checkbox" data-tbon="1"${s.on ? ' checked' : ''}> 🫧 Tape Bubbles`;
    onBox = lab.querySelector('input')!;
    onBox.addEventListener('change', (e) => {
      s.on = (e.target as HTMLInputElement).checked;
      save();
      app.dirty = true;
    });
    const btn = document.createElement('button');
    btn.textContent = '🫧 Tape Bubbles settings';
    btn.title = 'Size filter, large-trade threshold, bubble size, bid / offer lines';
    btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'tape-bubbles' } })));
    col.append(lab, btn);
  }
  registerChartLayer('tape-bubbles', {
    label: 'Tape Bubbles',
    isOn: () => s.on,
    off: () => {
      s.on = false;
      save();
      if (onBox) onBox.checked = false;
      app.dirty = true;
    },
  });

  return {
    destroy: () => {
      clearInterval(timer);
      clearInterval(panelTimer);
    },
  };
}
