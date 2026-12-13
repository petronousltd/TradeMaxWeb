/**
 * Indicators → Institutional ▾ → "🔥 Resting Liquidity" (engine: src/indicators/restingLiquidity.ts).
 *
 * A heatmap that stays mostly transparent: only price bins with above-average resting size that has sat there for
 * the minimum time (default 6 h) are coloured, warmer the longer and larger. Bins default to 4 rows (1 point on ES)
 * so an order re-quoted a tick or two away keeps its timer. Needs a feed with order-book depth.
 *
 * The book is read from the app's sampled heatmap (app.heatmap.columns, every 500 ms); the engine processes a sample
 * every 2 s and stores a history column every 30 s. Timers are saved every minute and restored after a reload when
 * the gap is shorter than the grace window (otherwise the book may have changed while nobody was watching).
 *
 * Usage (main.ts, before mountRibbonDropdowns): mountRestingLiquidity({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { replayBookChunks } from '../core/bookRecorder';
import { RestingLiquidity, restingColor, type RestingSnapshot } from '../indicators/restingLiquidity';

const STORAGE_KEY = 'trademax.restingLiq.v1';
const SNAP_KEY = 'trademax.restingLiq.snap.v1';

interface Settings {
  on: boolean;
  /** Bin height in chart rows (ticks): 4 = 1 point on ES. */
  binRows: number;
  minAgeH: number;
  relMult: number;
  graceMin: number;
  scoreFull: number;
  opacity: number;
  /** Parts that can be switched off one by one. */
  history: boolean;
  live: boolean;
  labels: boolean;
  /** Show large levels still building (cold) before the minimum resting time. */
  building: boolean;
}
const DEFAULTS: Settings = { on: false, binRows: 4, minAgeH: 6, relMult: 1, graceMin: 5, scoreFull: 6, opacity: 0.85, history: true, live: true, labels: true, building: true };

type SavedSnap = RestingSnapshot & { key: string; cols: Array<[number, Array<[number, number]>]> };

export function mountRestingLiquidity(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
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

  let engine: RestingLiquidity | undefined;
  let key = '';
  let fedTs = 0;
  const keyNow = () => (app.feed && app.grid ? `${app.feed.feedKind ?? ''}|${app.feed.symbol}|${app.grid.rowSize * s.binRows}|${s.minAgeH}|${s.relMult}|${s.graceMin}|${s.scoreFull}` : '');

  const persist = () => {
    if (!engine || !engine.lastTs) return;
    const snap: SavedSnap = {
      key,
      ...engine.snapshot(),
      cols: engine.columns.filter((c) => c.heat.size).map((c) => [c.ts, [...c.heat].map(([b, h]) => [b, Math.round(h * 1000) / 1000] as [number, number])]),
    };
    try {
      localStorage.setItem(SNAP_KEY, JSON.stringify(snap));
    } catch {
      /* too big / unavailable: timers just restart after a reload */
    }
  };

  const ensure = () => {
    const k = keyNow();
    if (!k) return undefined;
    if (k === key && engine) return engine;
    persist();
    key = k;
    fedTs = 0;
    engine = new RestingLiquidity({ binSize: app.grid.rowSize * s.binRows, minAgeMs: s.minAgeH * 3_600_000, relMult: s.relMult, graceMs: s.graceMin * 60_000, scoreFull: s.scoreFull, showBuilding: s.building });
    try {
      const snap = JSON.parse(localStorage.getItem(SNAP_KEY) ?? 'null') as SavedSnap | null;
      if (snap?.key === k && Date.now() - snap.at <= engine.p.graceMs) {
        engine.restore(snap);
        for (const [ts, hs] of snap.cols) engine.columns.push({ ts, heat: new Map(hs) });
        fedTs = snap.at;
      }
    } catch {
      /* fresh */
    }
    return engine;
  };

  const feed = () => {
    if (!s.on || !app.feed?.hasDepth || !app.heatmap) return;
    const e = ensure();
    if (!e) return;
    const cols = app.heatmap.columns;
    let changed = false;
    for (let i = Math.max(0, cols.length - 600); i < cols.length; i++) {
      const c = cols[i];
      if (c.ts <= fedTs) continue;
      fedTs = c.ts;
      const pairs: Array<[number, number]> = [];
      for (const [row, size] of c.liquidity) pairs.push([app.grid.price(row), size]);
      if (e.onSample(c.ts, pairs)) changed = true;
    }
    if (changed) app.dirty = true;
  };
  // Recorded order book (heatmap history): rebuild the resting timers from it, so levels resting for hours
  // before this connect count from when they were first recorded, not from now.
  const onHistory = (ev: Event) => {
    const chunks = (ev as CustomEvent<{ chunks: Float64Array[] }>).detail?.chunks;
    if (!s.on || !chunks?.length) return;
    const k = keyNow();
    if (!k) return;
    key = k;
    const e = new RestingLiquidity({ binSize: app.grid.rowSize * s.binRows, minAgeMs: s.minAgeH * 3_600_000, relMult: s.relMult, graceMs: s.graceMin * 60_000, scoreFull: s.scoreFull, showBuilding: s.building });
    replayBookChunks({ onBook: (b) => e.onSample(b.ts, [...b.bids, ...b.asks]) }, chunks);
    if (!e.lastTs) return;
    engine = e;
    fedTs = e.lastTs;
    feed();
    app.dirty = true;
  };
  document.addEventListener('trademax:book-history', onHistory);
  const timer = setInterval(feed, 1000);
  const saveTimer = setInterval(persist, 60_000);
  const onUnload = () => persist();
  window.addEventListener('pagehide', onUnload);

  // ── Chart ──
  const prev = chart.overlay;
  chart.overlay = (g, tr) => {
    prev?.(g, tr);
    if (!s.on) return;
    // Status while there is nothing to draw yet, so an empty chart does not look broken.
    const status = (msg: string) => {
      g.save();
      g.font = '11px Inter, system-ui, sans-serif';
      const w = g.measureText(msg).width + 12;
      const y = (tr.priceTop ?? 0) + 52;
      g.fillStyle = 'rgba(0,0,0,0.55)';
      g.fillRect(8, y, w, 18);
      g.fillStyle = '#ffb74d';
      g.textBaseline = 'middle';
      g.fillText(msg, 14, y + 9);
      g.restore();
    };
    if (!app.feed?.hasDepth) return status('🔥 Resting Liquidity needs an order-book feed (e.g. Binance, Bybit, Rithmic).');
    if (!engine || !app.grid) return status('🔥 Resting Liquidity: starting…');
    if (!engine.levels().some((l) => !l.building) && !(s.building && engine.levels().length)) {
      const h = (engine.lastTs - engine.firstTs) / 3_600_000;
      status(`🔥 Resting Liquidity: watching ${h.toFixed(1)} h of ${s.minAgeH} h · ${engine.bins.size} large levels building (lower "Minimum resting time" in its settings to see them sooner)`);
    }
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const right = tr.plotRight;
    const bs = engine.p.binSize;
    g.save();
    g.beginPath();
    g.rect(0, top, right, bottom - top);
    g.clip();
    const band = (bin: number, x0: number, x1: number, h: number) => {
      const yHi = tr.pToY((bin + 1) * bs);
      const yLo = tr.pToY(bin * bs);
      if (Math.max(yHi, yLo) < top || Math.min(yHi, yLo) > bottom) return;
      const y = Math.min(yHi, yLo);
      const hh = Math.max(2, Math.abs(yLo - yHi));
      g.fillStyle = restingColor(h, s.opacity);
      g.fillRect(x0, y, Math.max(1, x1 - x0), hh);
    };
    const cols = engine.columns;
    // History (time charts only: Renko / range charts do not map time linearly).
    if (!tr.priceBased && s.history) {
      for (let i = 0; i < cols.length; i++) {
        const c = cols[i];
        if (!c.heat.size) continue;
        const x0 = tr.tsToX(c.ts);
        const x1 = tr.tsToX(cols[i + 1]?.ts ?? engine.lastTs);
        if (x1 < 0 || x0 > right) continue;
        for (const [bin, h] of c.heat) band(bin, Math.max(0, x0), Math.min(right, x1), h);
      }
    }
    // Live levels: from the last stored column to the right edge (the whole width on price-based charts).
    const lv = engine.levels();
    const xl = tr.priceBased ? 0 : Math.max(0, Math.min(right, tr.tsToX(cols.at(-1)?.ts ?? engine.lastTs)));
    const dp = Math.min(8, Math.max(0, Math.ceil(-Math.log10(bs) - 1e-9)));
    g.font = '10px Inter, system-ui, sans-serif';
    g.textAlign = 'right';
    g.textBaseline = 'middle';
    for (const l of lv) {
      if (s.live) band(l.bin, xl, right, l.heat);
      const y = tr.pToY((l.lo + l.hi) / 2);
      if (!s.labels || y < top + 6 || y > bottom - 6 || l.heat < 0.55) continue;
      g.fillStyle = 'rgba(255,255,255,0.9)';
      g.fillText(`${l.lo.toFixed(dp)} · ${(l.ageMs / 3_600_000).toFixed(1)}h · ${l.rel.toFixed(1)}×`, right - 4, y);
    }
    g.restore();
  };

  // ── Panel ──
  const bodies = new Set<HTMLElement>();
  const html = () => {
    const f = app.feed;
    const status = !f
      ? 'Start a feed first.'
      : !f.hasDepth
        ? `${f.symbol}: this feed has no order-book depth, so there is no resting liquidity to measure. Use a feed with depth (e.g. Rithmic / dxFeed / Databento for ES, or a crypto exchange).`
        : !engine?.lastTs
          ? 'Waiting for book samples…'
          : `Watching ${f.symbol} for ${((engine.lastTs - engine.firstTs) / 3_600_000).toFixed(2)} h · ${engine.bins.size} bins above average now, ${engine.levels().filter((l) => !l.building).length} resting ≥ ${s.minAgeH} h (cold = still building).`;
    const lv = engine?.levels().slice(0, 12) ?? [];
    const bs = engine?.p.binSize ?? 1;
    const dp = Math.min(8, Math.max(0, Math.ceil(-Math.log10(bs) - 1e-9)));
    const num = (k: keyof Settings, label: string, step: number, min: number, title: string) =>
      `<label title="${title}" style="display:flex;justify-content:space-between;gap:8px;margin:3px 0">${label}<input type="number" data-rl="${k}" value="${s[k]}" step="${step}" min="${min}" style="width:70px"></label>`;
    return `<div style="font-size:12px;line-height:1.45">
<p style="margin:0 0 6px">${status}</p>
<label title="Master switch" style="display:block;margin:3px 0"><input type="checkbox" data-rl="on"${s.on ? ' checked' : ''}> <b>Show on chart</b></label><label title="The heat over time" style="display:block;margin:3px 0"><input type="checkbox" data-rl="history"${s.history ? ' checked' : ''}> History (past columns)</label><label title="Bins resting now" style="display:block;margin:3px 0"><input type="checkbox" data-rl="live"${s.live ? ' checked' : ''}> Live levels (to the right edge)</label><label title="On the hottest levels" style="display:block;margin:3px 0"><input type="checkbox" data-rl="labels"${s.labels ? ' checked' : ''}> Price · age · size labels</label><label title="Large levels younger than the minimum time, in cold blue; they turn yellow → red once they have rested the full time" style="display:block;margin:3px 0"><input type="checkbox" data-rl="building"${s.building ? ' checked' : ''}> Show levels still building (cold)</label>
${num('binRows', 'Bin size (rows / ticks)', 1, 1, '4 = 1 point on ES (0.25 ticks). Wider bins keep timers when orders shift a tick or two')}
${num('minAgeH', 'Minimum resting time (hours)', 0.25, 0.05, 'Only bins resting at least this long are shown (6 h by default)')}
${num('relMult', 'Size above average ×', 0.1, 1, '1 = exclude bins at or below the average bin size; 1.5 = only 50 % above average')}
${num('graceMin', 'Dip forgiven (minutes)', 1, 0, 'A bin that drops below the threshold for less than this keeps its timer')}
${num('scoreFull', 'Full heat at score', 0.5, 0.5, 'Score = (size / average − threshold) × age / minimum age')}
${num('opacity', 'Opacity', 0.05, 0.1, '0.1 – 1')}
<p style="margin:6px 0 2px;color:var(--muted)">Changing a setting restarts the timers.</p>
${lv.length ? `<table style="width:100%;border-collapse:collapse;margin-top:6px"><thead><tr><th style="text-align:left">Bin</th><th>Resting</th><th>Size</th><th>× avg</th><th>Heat</th></tr></thead><tbody>${lv
      .map((l) => `<tr><td>${l.lo.toFixed(dp)}–${l.hi.toFixed(dp)}</td><td style="text-align:center">${(l.ageMs / 3_600_000).toFixed(1)} h</td><td style="text-align:center">${Math.round(l.size)}</td><td style="text-align:center">${l.rel.toFixed(1)}</td><td><span style="display:inline-block;width:40px;height:9px;border-radius:2px;background:${restingColor(l.heat)}"></span></td></tr>`)
      .join('')}</tbody></table>` : ''}
<p style="margin:6px 0 0;color:var(--muted)">Timers start when TradeMax starts watching the book; 6-hour levels need 6 hours of watching (kept across reloads shorter than the dip window).</p></div>`;
  };
  const render = () => {
    for (const b of bodies) if (!b.contains(b.ownerDocument.activeElement)) b.innerHTML = html();
  };
  let panelTimer: ReturnType<typeof setInterval> | undefined;
  const onPanelChange = (e: Event) => {
    const t = e.target as HTMLInputElement;
    const k = t.dataset?.rl as keyof Settings | undefined;
    if (!k) return;
    if (t.type === 'checkbox') {
      (s as unknown as Record<string, boolean>)[k] = t.checked;
      if (k === 'on' && onBox) onBox.checked = t.checked;
      if (k === 'building' && engine) engine.p.showBuilding = t.checked;
      save();
      app.dirty = true;
      return;
    }
    const v = Number(t.value);
    if (!Number.isFinite(v)) return;
    (s as unknown as Record<string, number>)[k] = k === 'binRows' ? Math.max(1, Math.round(v)) : k === 'opacity' ? Math.min(1, Math.max(0.1, v)) : Math.max(0, v);
    save();
    app.dirty = true;
    t.blur();
    render();
  };
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'resting-liquidity',
        title: '🔥 Resting Liquidity',
        build: (body: HTMLElement) => {
          bodies.add(body);
          body.addEventListener('change', onPanelChange);
          body.innerHTML = html();
          panelTimer ??= setInterval(render, 2000);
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
    lab.title = 'Heatmap of long-resting large orders: only bins with above-average resting size that has sat ≥ 6 h (settable), warmer the longer and larger. Needs order-book depth';
    lab.innerHTML = `<input type="checkbox" data-rlon="1"${s.on ? ' checked' : ''}> 🔥 Resting Liquidity`;
    onBox = lab.querySelector('input')!;
    onBox.addEventListener('change', (e) => {
      s.on = (e.target as HTMLInputElement).checked;
      save();
      app.dirty = true;
    });
    const btn = document.createElement('button');
    btn.textContent = '🔥 Resting Liquidity settings';
    btn.title = 'Bin size, minimum resting time, size threshold, and the levels resting now';
    btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'resting-liquidity' } })));
    col.append(lab, btn);
  }
  registerChartLayer('resting-liquidity', {
    label: 'Resting Liquidity',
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
      persist();
      clearInterval(timer);
      clearInterval(saveTimer);
      clearInterval(panelTimer);
      window.removeEventListener('pagehide', onUnload);
      document.removeEventListener('trademax:book-history', onHistory);
    },
  };
}
