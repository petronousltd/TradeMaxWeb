/**
 * Indicators → Institutional ▾ → "💧 Liquidity Map" (engine: src/indicators/liquidityMap.ts):
 *  - on the chart: untaken liquidity pools — buy-side (BSL, stops above highs, orange) and sell-side (SSL, below
 *    lows, cyan); thicker = stronger (equal highs / lows, prior day / week levels); recent sweeps as ×;
 *    resting-order walls from the order book (feeds with depth: time-weighted size, persistent walls only) as bands
 *    at the right edge; recent liquidation clusters (crypto) as dots; and the next draw on liquidity: an arrow to
 *    the pool above or below with the probability it is reached first.
 *  - the "💧 Liquidity Map panel" window: the nearest pools each side with distance and probability, and the tested
 *    record for this asset class (scripts/liquidityStudy.ts → liquidityDraw.json).
 *
 * The probability is shown next to the distance-only (random walk) number on purpose: in the study the nearer pool
 * was reached first ~69–71 % of the time, and pool strength / trend / sweeps added < 1 point. Liquidity location
 * tells you where targets and stop runs sit; it does not give a directional edge by itself.
 *
 * Usage (main.ts, before mountRibbonDropdowns): mountLiquidityMap({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { ExpBar } from '../indicators/expansion';
import { baselineProbability, bookPools, drawProbability, DrawModel, LiquidityEngine, liquidationClusters, Pool } from '../indicators/liquidityMap';
import study from '../indicators/liquidityDraw.json';
import { categoryOf } from '../setups/quantStudy';
import type { ChartView } from './chart';

const STORAGE_KEY = 'trademax.liquidityMap.v1';

interface Settings {
  on: boolean;
  pools: boolean;
  book: boolean;
  liq: boolean;
  draw: boolean;
  sweeps: boolean;
  perSide: number;
  swingLen: number;
  bookMinutes: number;
}
const DEFAULTS: Settings = { on: false, pools: true, book: true, liq: true, draw: true, sweeps: true, perSide: 6, swingLen: 3, bookMinutes: 30 };

interface ClassRecord {
  model: DrawModel;
  beatsDistance: boolean;
  test: { samples: number; hit: number; baseHit: number; confCalls: number; confHit: number };
  after?: { bars: number; sweeps: number; sweepReverseShare: number; breaks: number; breakReverseShare: number };
}
const STUDY = study as unknown as { classes: Record<string, ClassRecord>; horizon: number };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const KIND: Record<Pool['kind'], string> = { swing: 'swing', equal: 'EQ', pdh: 'PDH', pdl: 'PDL', pwh: 'PWH', pwl: 'PWL' };

export function mountLiquidityMap(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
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

  const newEngine = () => new LiquidityEngine({ swingLen: s.swingLen, eqTolAtr: 0.15, maxPools: 40, periodLevels: true });
  let engine = newEngine();
  let sig = '';
  const cls = () => {
    const f = app.feed;
    const c = f ? categoryOf(f.feedKind ?? '', f.symbol) : undefined;
    return c && STUDY.classes[c] ? { name: c, rec: STUDY.classes[c] } : undefined;
  };

  const rebuild = () => {
    const closed = (app.fp?.bars ?? []).slice(0, -1);
    const last = closed[closed.length - 1];
    const next = `${closed.length}|${last?.start}|${last?.close}|${s.swingLen}`;
    if (next === sig) return;
    sig = next;
    engine = newEngine();
    for (const b of closed.slice(-3000)) engine.push({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume } satisfies ExpBar);
    app.dirty = true;
  };
  const timer = setInterval(() => {
    if (s.on) rebuild();
  }, 500);

  const nextDraw = () => {
    const f = engine.drawFeatures();
    if (!f) return undefined;
    const c = cls();
    return { f, p: drawProbability(f, c?.rec.model), base: baselineProbability(f), cls: c };
  };

  const prev = chart.overlay;
  chart.overlay = (g, tr) => {
    prev?.(g, tr);
    if (!s.on || !app.grid) return;
    try {
      const top = tr.priceTop ?? 0;
      const bottom = tr.priceBottom;
      const right = tr.plotRight;
      const inView = (p: number) => {
        const y = tr.pToY(p);
        return y >= top && y <= bottom;
      };
      const price = app.lastTrade?.price ?? engine.bars[engine.bars.length - 1]?.c;
      g.save();
      if (s.pools && price !== undefined) {
        const above = engine.pools.filter((p) => p.side === 'buy' && p.price > price).sort((a, b) => a.price - b.price).slice(0, s.perSide);
        const below = engine.pools.filter((p) => p.side === 'sell' && p.price < price).sort((a, b) => b.price - a.price).slice(0, s.perSide);
        for (const p of [...above, ...below]) {
          if (!inView(p.price)) continue;
          const y = Math.round(tr.pToY(p.price)) + 0.5;
          const x0 = Math.max(0, tr.tsToX(p.born));
          const col = p.side === 'buy' ? '255,112,67' : '38,198,218';
          g.strokeStyle = `rgba(${col},${Math.min(0.95, 0.45 + 0.12 * p.strength)})`;
          g.lineWidth = Math.min(4, 1 + 0.5 * (p.strength - 1));
          g.setLineDash(p.kind === 'swing' ? [4, 3] : []);
          g.beginPath();
          g.moveTo(x0, y);
          g.lineTo(right, y);
          g.stroke();
          const label = `${p.side === 'buy' ? 'BSL' : 'SSL'}${p.kind !== 'swing' ? ` ${KIND[p.kind]}` : ''}${p.touches > 1 ? ` ×${p.touches}` : ''}`;
          if (tr.labels) tr.labels.price({ price: p.price, text: label, color: `rgb(${col})`, priority: 40 + p.strength });
          else {
            g.fillStyle = `rgb(${col})`;
            g.font = '10px system-ui, sans-serif';
            g.fillText(label, right - 70, y - 3);
          }
        }
        g.setLineDash([]);
      }
      if (s.sweeps)
        for (const w of engine.sweeps.slice(-15)) {
          if (!inView(w.pool.price)) continue;
          const x = tr.tsToX(w.t);
          const y = tr.pToY(w.pool.price);
          g.strokeStyle = w.how === 'sweep' ? '#ffd54f' : '#9e9e9e';
          g.lineWidth = 1.5;
          g.beginPath();
          g.moveTo(x - 4, y - 4);
          g.lineTo(x + 4, y + 4);
          g.moveTo(x + 4, y - 4);
          g.lineTo(x - 4, y + 4);
          g.stroke();
        }
      if (s.book && app.feed?.hasDepth && app.heatmap) {
        const now = app.heatmap.columns[app.heatmap.columns.length - 1]?.ts ?? 0;
        const rs = app.grid.rowSize;
        for (const z of bookPools(app.heatmap.columns, rs, now - s.bookMinutes * 60_000)) {
          const y0 = tr.pToY(z.hi + rs / 2);
          const y1 = tr.pToY(z.lo - rs / 2);
          if (Math.max(y0, y1) < top || Math.min(y0, y1) > bottom) continue;
          const a = Math.min(0.55, 0.12 + 0.04 * z.score);
          g.fillStyle = z.side === 'bid' ? `rgba(30,136,229,${a})` : `rgba(239,83,80,${a})`;
          const w = Math.min(90, 20 + 6 * z.score);
          g.fillRect(right - w, Math.min(y0, y1), w, Math.max(2, Math.abs(y1 - y0)));
        }
      }
      if (s.liq && app.liquidations.length && engine.atr > 0) {
        const since = (app.lastTrade?.ts ?? Date.now()) - 6 * 3_600_000;
        for (const c of liquidationClusters(app.liquidations, since, engine.atr * 0.25)) {
          if (!inView(c.price)) continue;
          g.fillStyle = c.liquidated === 'longs' ? 'rgba(239,83,80,0.85)' : 'rgba(38,166,154,0.85)';
          g.beginPath();
          g.arc(right - 100, tr.pToY(c.price), Math.min(9, 3 + Math.log10(Math.max(10, c.usd)) - 1), 0, Math.PI * 2);
          g.fill();
        }
      }
      const d = s.draw ? nextDraw() : undefined;
      if (d && price !== undefined) {
        const up = d.p >= 0.5;
        const target = up ? d.f.above.price : d.f.below.price;
        const x = right - 40;
        const y0 = tr.pToY(price);
        const y1 = Math.max(top + 4, Math.min(bottom - 4, tr.pToY(target)));
        const color = up ? '#ff7043' : '#26c6da';
        g.strokeStyle = color;
        g.fillStyle = color;
        g.lineWidth = 2;
        g.setLineDash([6, 4]);
        g.beginPath();
        g.moveTo(x, y0);
        g.lineTo(x, y1);
        g.stroke();
        g.setLineDash([]);
        g.beginPath();
        g.moveTo(x, y1);
        g.lineTo(x - 5, y1 + (up ? 9 : -9));
        g.lineTo(x + 5, y1 + (up ? 9 : -9));
        g.closePath();
        g.fill();
        const prob = up ? d.p : 1 - d.p;
        const base = up ? d.base : 1 - d.base;
        const text = `${up ? '↑ BSL' : '↓ SSL'} first ${(prob * 100).toFixed(0)}% (distance alone ${(base * 100).toFixed(0)}%)`;
        if (tr.labels) tr.labels.text({ x: x - 8, y: (y0 + y1) / 2, text, color, align: 'right', baseline: 'middle', bg: true, priority: 90 });
        else {
          g.font = '11px system-ui, sans-serif';
          g.textAlign = 'right';
          g.fillText(text, x - 8, (y0 + y1) / 2);
        }
      }
      g.restore();
    } catch (e) {
      console.error('[liquidity map]', e);
    }
  };

  // ── Panel window ──
  const bodies = new Set<HTMLElement>();
  const html = (): string => {
    if (!s.on) return `<div class="llw"><p class="mu">Liquidity Map is off — tick “💧 Liquidity Map” in Indicators → Institutional.</p></div>`;
    const price = app.lastTrade?.price ?? engine.bars[engine.bars.length - 1]?.c;
    if (price === undefined || !(engine.atr > 0)) return `<div class="llw"><p class="mu">Waiting for bars…</p></div>`;
    const dp = Math.min(8, Math.max(2, Math.ceil(-Math.log10(app.grid.rowSize) - 1e-9)));
    const d = nextDraw();
    const c = cls();
    const row = (p: Pool) =>
      `<tr><td>${p.side === 'buy' ? 'BSL' : 'SSL'} ${KIND[p.kind]}${p.touches > 1 ? ` ×${p.touches}` : ''}</td><td class="v">${p.price.toFixed(dp)}</td><td class="v">${(Math.abs(p.price - price) / engine.atr).toFixed(1)} ATR</td><td class="v">${p.strength}</td></tr>`;
    const above = engine.pools.filter((p) => p.side === 'buy' && p.price > price).sort((a, b) => a.price - b.price).slice(0, 5);
    const below = engine.pools.filter((p) => p.side === 'sell' && p.price < price).sort((a, b) => b.price - a.price).slice(0, 5);
    const rec = c?.rec;
    const lbl: Record<string, string> = { pools: 'Pools', sweeps: 'Sweeps', book: 'Book walls', liq: 'Liquidations', draw: 'Next draw' };
    return `<div class="llw">
<h4>Next draw on liquidity</h4>
${
  d
    ? `<p><b>${d.p >= 0.5 ? '↑ buy-side' : '↓ sell-side'}</b> pool first: <b>${((d.p >= 0.5 ? d.p : 1 - d.p) * 100).toFixed(0)} %</b> · distance alone ${((d.p >= 0.5 ? d.base : 1 - d.base) * 100).toFixed(0)} % · above ${d.f.above.price.toFixed(dp)} (${d.f.du.toFixed(1)} ATR), below ${d.f.below.price.toFixed(dp)} (${d.f.dd.toFixed(1)} ATR)</p>`
    : '<p class="mu">Needs an untaken pool on both sides.</p>'
}
<table><tr><th>Above (buy-side)</th><th class="v">Price</th><th class="v">Away</th><th class="v">Strength</th></tr>${above.map(row).join('') || '<tr><td colspan="4" class="mu">none</td></tr>'}</table>
<table><tr><th>Below (sell-side)</th><th class="v">Price</th><th class="v">Away</th><th class="v">Strength</th></tr>${below.map(row).join('') || '<tr><td colspan="4" class="mu">none</td></tr>'}</table>
<h4>Tested record${c ? ` · ${esc(c.name)}` : ''}</h4>
${
  rec
    ? `<p class="mu">Newest 30 % of the ${esc(c!.name)} study markets (${rec.test.samples.toLocaleString()} calls, within ${STUDY.horizon} bars): the model picked the pool reached first ${rec.test.hit} % of the time vs ${rec.test.baseHit} % for distance alone${rec.beatsDistance ? ' — a small but real improvement' : ' — no improvement over distance'}.${rec.after ? ` After a stop run (wick through a pool, close back inside) price moved away from the swept side over the next ${rec.after.bars} bars ${rec.after.sweepReverseShare} % of the time (${rec.after.sweeps.toLocaleString()} sweeps) — close to a coin flip, so a sweep alone is not a reversal signal.` : ''}</p>`
    : '<p class="mu">No study for this market’s asset class: the arrow uses distance alone (random walk).</p>'
}
<p class="mu">Use pools as targets, stop locations to avoid and places where stop runs happen — not as a direction call on their own.</p>
<h4>Show</h4>
<p>${(['pools', 'sweeps', 'book', 'liq', 'draw'] as const).map((k) => `<label><input type="checkbox" data-lm="${k}"${s[k] ? ' checked' : ''}> ${lbl[k]}</label>`).join(' ')}</p>
</div>`;
  };
  const render = () => {
    for (const b of bodies) b.innerHTML = html();
  };
  let panelTimer: ReturnType<typeof setInterval> | undefined;
  const onToggle = (e: Event) => {
    const t = e.target as HTMLInputElement | null;
    const k = t?.dataset?.lm;
    if (!t || !k || !(k in s)) return;
    (s as unknown as Record<string, boolean>)[k] = t.checked;
    save();
    app.dirty = true;
  };
  document.addEventListener('change', onToggle);
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'liquidity-map',
        title: '💧 Liquidity Map',
        build: (body: HTMLElement) => {
          bodies.add(body);
          body.innerHTML = html();
          panelTimer ??= setInterval(render, 1500);
          return () => {
            bodies.delete(body);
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
  if (col) {
    const lab = document.createElement('label');
    lab.title = 'Where liquidity sits: untaken stop pools above highs (BSL) and below lows (SSL), equal highs / lows, prior day / week levels, persistent order-book walls, liquidation clusters — and which pool price is likely to reach first';
    lab.innerHTML = `<input type="checkbox" data-lmon="1"${s.on ? ' checked' : ''}> 💧 Liquidity Map`;
    lab.querySelector('input')!.addEventListener('change', (e) => {
      s.on = (e.target as HTMLInputElement).checked;
      save();
      sig = '';
      if (s.on) rebuild();
      app.dirty = true;
    });
    const btn = document.createElement('button');
    btn.textContent = '💧 Liquidity Map panel';
    btn.title = 'Nearest pools each side, the next draw with its probability, and the tested record for this asset class';
    btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'liquidity-map' } })));
    col.append(lab, btn);
  }

  return {
    destroy: () => {
      clearInterval(timer);
      clearInterval(panelTimer);
      document.removeEventListener('change', onToggle);
    },
  };
}
