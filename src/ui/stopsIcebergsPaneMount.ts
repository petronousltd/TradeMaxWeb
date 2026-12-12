/**
 * Indicators → Institutional ▾ → "🧊 Icebergs & Stops" — a pane along the bottom of the price chart with two step
 * lines (in the style of a depth tool's "Stops & Icebergs" study), from the app's detectors (src/core/stopsIcebergs.ts):
 *  - Icebergs (blue): cumulative net iceberg volume — + executed into hidden bids (a buyer reloading), − into hidden
 *    offers (a seller reloading);
 *  - Stops (orange): cumulative net stop-run volume — + buy stops run (up), − sell stops run (down).
 * Both reset at the left edge of the view (or at a time you set with the RESET button), plus two dials with the net
 * of the last N minutes. Needs order-book depth for icebergs; stop runs work from trades alone.
 * Confluence to look for: stops run into an iceberg at a range extreme (stops absorbed by hidden size).
 *
 * Usage (main.ts): mountStopsIcebergsPane({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';

const STORAGE_KEY = 'trademax.siPane.v1';
interface Settings {
  on: boolean;
  /** Pane height, px. */
  height: number;
  /** Dial window, minutes. */
  dialMin: number;
  /** Reset time (ms) or 0 = reset at the left edge of the view. */
  resetAt: number;
  ice: boolean;
  stops: boolean;
  dials: boolean;
}
const DEFAULTS: Settings = { on: false, height: 120, dialMin: 5, resetAt: 0, ice: true, stops: true, dials: true };
const ICE = '#29b6f6';
const STOP = '#ff7043';

export function mountStopsIcebergsPane(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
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
  let lastLen = -1;
  const timer = setInterval(() => {
    if (s.on && app.flowSignals.length !== lastLen) {
      lastLen = app.flowSignals.length;
      app.dirty = true;
    }
  }, 500);
  let resetBox: { x: number; y: number; w: number; h: number } | undefined;

  const fmt = (v: number) => {
    const a = Math.abs(v);
    return `${v < 0 ? '−' : ''}${a >= 1e6 ? `${(a / 1e6).toFixed(1)}M` : a >= 1e3 ? `${(a / 1e3).toFixed(1)}k` : a >= 10 ? a.toFixed(0) : a.toFixed(a >= 1 ? 1 : 3)}`;
  };

  const prev = chart.overlay;
  chart.overlay = (g, tr) => {
    prev?.(g, tr);
    resetBox = undefined;
    if (!s.on || tr.priceBased) return;
    const top0 = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const h = Math.min(s.height, Math.max(60, (bottom - top0) * 0.4));
    const top = bottom - h;
    const right = tr.plotRight;
    const t0 = tr.xToTs(0);
    const t1 = tr.xToTs(right);
    const from = s.resetAt && s.resetAt > t0 ? s.resetAt : t0;
    const sig = app.flowSignals;
    // Cumulative step series per kind inside the view.
    const series: Record<'ice' | 'stop', Array<[number, number]>> = { ice: [[from, 0]], stop: [[from, 0]] };
    const acc = { ice: 0, stop: 0 };
    for (const x of sig) {
      if (x.ts < from || x.ts > t1) continue;
      acc[x.kind] += x.v;
      series[x.kind].push([x.ts, acc[x.kind]]);
    }
    g.save();
    g.fillStyle = 'rgba(12,16,24,0.82)';
    g.fillRect(0, top, right, h);
    g.strokeStyle = 'rgba(255,255,255,0.12)';
    g.beginPath();
    g.moveTo(0, top + 0.5);
    g.lineTo(right, top + 0.5);
    g.stroke();
    const dialW = s.dials ? 150 : 0;
    const plotW = right - dialW;
    const pad = 8;
    // Each line on its own symmetric scale (like the reference: two y axes).
    const drawLine = (pts: Array<[number, number]>, col: string, labelY: number, name: string) => {
      const m = Math.max(1e-9, ...pts.map((p) => Math.abs(p[1])));
      const y = (v: number) => top + h / 2 - (v / m) * (h / 2 - pad);
      g.strokeStyle = col;
      g.lineWidth = 1.6;
      g.beginPath();
      let px = Math.max(0, tr.tsToX(pts[0][0]));
      let py = y(0);
      g.moveTo(px, py);
      for (let i = 1; i < pts.length; i++) {
        const x = Math.min(plotW, tr.tsToX(pts[i][0]));
        g.lineTo(x, py);
        py = y(pts[i][1]);
        g.lineTo(x, py);
        px = x;
      }
      g.lineTo(plotW, py);
      g.stroke();
      g.fillStyle = col;
      g.font = '10px Inter, system-ui, sans-serif';
      g.textAlign = 'left';
      g.textBaseline = 'top';
      g.fillText(`${name} ±${fmt(m)}`, 6 + (name === 'Stops' ? 90 : 0), labelY);
    };
    g.strokeStyle = 'rgba(255,255,255,0.18)';
    g.setLineDash([3, 3]);
    g.beginPath();
    g.moveTo(0, top + h / 2);
    g.lineTo(plotW, top + h / 2);
    g.stroke();
    g.setLineDash([]);
    if (s.resetAt && s.resetAt > t0 && s.resetAt < t1) {
      const xr = tr.tsToX(s.resetAt);
      g.strokeStyle = 'rgba(255,255,255,0.5)';
      g.beginPath();
      g.moveTo(xr, top);
      g.lineTo(xr, bottom);
      g.stroke();
    }
    if (s.ice) drawLine(series.ice, ICE, top + 4, 'Icebergs');
    if (s.stops) drawLine(series.stop, STOP, top + 4, 'Stops');
    if (series.ice.length === 1 && series.stop.length === 1) {
      g.fillStyle = 'rgba(255,255,255,0.55)';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(app.feed?.hasDepth ? 'No iceberg / stop-run signals in view yet' : 'No signals in view (icebergs need order-book depth; stop runs come from trades)', plotW / 2, top + h / 2 + 14);
    }
    // Dials: net of the last N minutes.
    const now = app.lastTrade?.ts ?? t1;
    const win = s.dialMin * 60_000;
    const net = { ice: 0, stop: 0 };
    const gross = { ice: 0, stop: 0 };
    for (let i = sig.length - 1; i >= 0 && sig[i].ts >= now - win; i--) {
      net[sig[i].kind] += sig[i].v;
      gross[sig[i].kind] += Math.abs(sig[i].v);
    }
    const r = Math.min(30, h / 2 - 14);
    if (s.dials) ([
      ['ice', 'Icebergs', ICE, plotW + 38],
      ['stop', 'Stops', STOP, plotW + 110],
    ] as const).forEach(([k, name, col, cx]) => {
      const cy = top + h / 2 + 4;
      const f = gross[k] ? net[k] / gross[k] : 0;
      g.lineWidth = 5;
      g.strokeStyle = 'rgba(255,255,255,0.12)';
      g.beginPath();
      g.arc(cx, cy, r, Math.PI * 0.75, Math.PI * 2.25);
      g.stroke();
      g.strokeStyle = col;
      g.beginPath();
      const mid = Math.PI * 1.5;
      g.arc(cx, cy, r, Math.min(mid, mid + f * Math.PI * 0.75), Math.max(mid, mid + f * Math.PI * 0.75));
      g.stroke();
      g.fillStyle = col;
      g.font = '9px Inter, system-ui, sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(name, cx, cy - 7);
      g.fillStyle = '#fff';
      g.font = 'bold 11px Inter, system-ui, sans-serif';
      g.fillText(fmt(net[k]), cx, cy + 7);
    });
    g.fillStyle = 'rgba(255,255,255,0.5)';
    g.font = '9px Inter, system-ui, sans-serif';
    g.textAlign = 'center';
    if (s.dials) g.fillText(`net, last ${s.dialMin} min`, plotW + 74, top + 8);
    // RESET button.
    resetBox = { x: plotW - 54, y: top + 4, w: 48, h: 15 };
    g.fillStyle = s.resetAt ? 'rgba(255,255,255,0.25)' : 'rgba(255,255,255,0.1)';
    g.fillRect(resetBox.x, resetBox.y, resetBox.w, resetBox.h);
    g.fillStyle = '#fff';
    g.textBaseline = 'middle';
    g.fillText(s.resetAt ? 'UNRESET' : 'RESET', resetBox.x + resetBox.w / 2, resetBox.y + resetBox.h / 2);
    g.restore();
  };

  // RESET click on the chart canvas (capture, so the chart does not start a pan).
  const onDown = (e: PointerEvent) => {
    if (!resetBox || !s.on) return;
    const cv = e.target as HTMLElement;
    if (!(cv instanceof HTMLCanvasElement)) return;
    const rc = cv.getBoundingClientRect();
    const x = e.clientX - rc.left;
    const y = e.clientY - rc.top;
    const b = resetBox;
    if (x < b.x || x > b.x + b.w || y < b.y || y > b.y + b.h) return;
    e.stopPropagation();
    e.preventDefault();
    s.resetAt = s.resetAt ? 0 : (app.lastTrade?.ts ?? Date.now());
    save();
    app.dirty = true;
  };
  document.addEventListener('pointerdown', onDown, true);

  // ── Settings window ──
  const bodies = new Set<HTMLElement>();
  const html = () => {
    const sig = app.flowSignals;
    const nIce = sig.filter((x) => x.kind === 'ice').length;
    const nStop = sig.length - nIce;
    const num = (k: 'height' | 'dialMin', label: string, step: number, min: number, title: string) =>
      `<label title="${title}" style="display:flex;justify-content:space-between;gap:8px;margin:3px 0">${label}<input type="number" data-si="${k}" value="${s[k]}" step="${step}" min="${min}" style="width:70px"></label>`;
    return `<div style="font-size:12px;line-height:1.45">
<p style="margin:0 0 6px">${app.feed ? `${nIce} iceberg and ${nStop} stop-run signals recorded this session${app.feed.hasDepth ? '' : ' (this feed has no depth: icebergs cannot be detected, stop runs can)'}.` : 'Start a feed first.'}</p>
<label style="display:block;margin:3px 0"><input type="checkbox" data-si="on"${s.on ? ' checked' : ''}> <b>Show on chart</b></label><label style="display:block;margin:3px 0"><input type="checkbox" data-si="ice"${s.ice ? ' checked' : ''}> Icebergs line (blue)</label><label style="display:block;margin:3px 0"><input type="checkbox" data-si="stops"${s.stops ? ' checked' : ''}> Stops line (orange)</label><label style="display:block;margin:3px 0"><input type="checkbox" data-si="dials"${s.dials ? ' checked' : ''}> Dials</label>
${num('height', 'Pane height (px)', 10, 60, 'Height of the pane at the bottom of the chart (max 40 % of the chart)')}
${num('dialMin', 'Dial window (minutes)', 1, 1, 'The dials show the net iceberg / stop volume of this many minutes')}
<p style="margin:6px 0 2px">Counting starts: <b>${s.resetAt ? new Date(s.resetAt).toLocaleTimeString() : 'left edge of the view'}</b></p>
<button type="button" data-si-act="reset">RESET (count from now)</button> <button type="button" data-si-act="unreset"${s.resetAt ? '' : ' disabled'}>Count from view</button>
<p style="margin:6px 0 0;color:var(--muted)">Blue = icebergs (+ hidden buyer reloading, − hidden seller). Orange = stop runs (+ buy stops run up, − sell stops run down). Look for stops run into an iceberg at a range extreme.</p></div>`;
  };
  const render = () => {
    for (const b of bodies) if (!b.contains(b.ownerDocument.activeElement)) b.innerHTML = html();
  };
  const onPanel = (e: Event) => {
    const t = e.target as HTMLInputElement;
    const act = t.closest?.<HTMLElement>('[data-si-act]')?.dataset.siAct;
    if (e.type === 'click' && act) {
      s.resetAt = act === 'reset' ? (app.lastTrade?.ts ?? Date.now()) : 0;
    } else if (e.type === 'change' && t.type === 'checkbox' && t.dataset?.si) {
      (s as unknown as Record<string, boolean>)[t.dataset.si] = t.checked;
      if (t.dataset.si === 'on' && onBox) onBox.checked = t.checked;
    } else if (e.type === 'change' && (t.dataset?.si === 'height' || t.dataset?.si === 'dialMin')) {
      const v = Number(t.value);
      if (!(v > 0)) return;
      s[t.dataset.si] = t.dataset.si === 'height' ? Math.max(60, Math.round(v)) : Math.max(1, Math.round(v));
      t.blur();
    } else return;
    save();
    app.dirty = true;
    render();
  };
  let panelTimer: ReturnType<typeof setInterval> | undefined;
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'icebergs-stops',
        title: '🧊 Icebergs & Stops',
        build: (body: HTMLElement) => {
          bodies.add(body);
          body.addEventListener('change', onPanel);
          body.addEventListener('click', onPanel);
          body.innerHTML = html();
          panelTimer ??= setInterval(render, 2000);
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onPanel);
            body.removeEventListener('click', onPanel);
            if (!bodies.size) {
              clearInterval(panelTimer);
              panelTimer = undefined;
            }
          };
        },
      },
    }),
  );

  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const group = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup') ?? []).find((g) => g.querySelector('.rcap')?.textContent?.trim() === 'Institutional');
  const col = group?.querySelector<HTMLElement>('.rcol2');
  let onBox: HTMLInputElement | undefined;
  if (col) {
    const lab = document.createElement('label');
    lab.title = 'Pane with cumulative iceberg (blue) and stop-run (orange) volume, RESET to start counting from now, and dials with the last minutes’ net. Icebergs need order-book depth';
    lab.innerHTML = `<input type="checkbox" data-sion="1"${s.on ? ' checked' : ''}> 🧊 Icebergs & Stops`;
    onBox = lab.querySelector('input')!;
    onBox.addEventListener('change', (e) => {
      s.on = (e.target as HTMLInputElement).checked;
      save();
      app.dirty = true;
    });
    const btn = document.createElement('button');
    btn.textContent = '🧊 Icebergs & Stops settings';
    btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'icebergs-stops' } })));
    col.append(lab, btn);
  }
  registerChartLayer('icebergs-stops', {
    label: 'Icebergs & Stops',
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
      document.removeEventListener('pointerdown', onDown, true);
    },
  };
}
