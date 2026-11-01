import { maxOf, minOf } from '../core/arrayStats';
/**
 * Canvas 2D charts for the Strategy Lab: equity + drawdown (with Monte Carlo bands and a benchmark),
 * and a correlation heatmap. Colours come from the app's CSS variables.
 */

function css(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

function setup(canvas: HTMLCanvasElement, cssHeight: number): { ctx: CanvasRenderingContext2D; w: number; h: number } | undefined {
  const w = Math.max(200, canvas.clientWidth || canvas.parentElement?.clientWidth || 300);
  const h = cssHeight;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  canvas.style.height = `${h}px`;
  const ctx = canvas.getContext('2d');
  if (!ctx) return undefined;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

export interface EquityChartInput {
  times: number[];
  equity: number[];
  drawdown: number[];
  benchmark?: number[];
  bands?: { p5: number[]; p25: number[]; p50: number[]; p75: number[]; p95: number[] };
  /** Row index where out-of-sample begins (vertical marker). */
  oosStart?: number;
}

export function drawEquityChart(canvas: HTMLCanvasElement, d: EquityChartInput): void {
  const s = setup(canvas, 230);
  if (!s) return;
  const { ctx, w, h } = s;
  const accent = css('--accent', '#f2b705');
  const red = css('--accent2', '#d32f2f');
  const muted = css('--muted', '#a8957d');
  const border = css('--border', '#3a2a20');
  const n = d.equity.length;
  if (n < 2) return;
  const padL = 40;
  const padR = 6;
  const topH = Math.round(h * 0.68);
  const ddTop = topH + 14;
  const ddH = h - ddTop - 14;
  const all = [...d.equity, ...(d.benchmark ?? []), ...(d.bands ? [...d.bands.p5, ...d.bands.p95] : [])].filter(Number.isFinite);
  let lo = minOf(all);
  let hi = maxOf(all);
  if (hi - lo < 1e-9) (hi += 0.01), (lo -= 0.01);
  const x = (i: number, len = n) => padL + (i / Math.max(1, len - 1)) * (w - padL - padR);
  const y = (v: number) => 6 + (1 - (v - lo) / (hi - lo)) * (topH - 12);

  ctx.font = '10px system-ui, sans-serif';
  ctx.fillStyle = muted;
  ctx.strokeStyle = border;
  ctx.lineWidth = 1;
  for (let k = 0; k <= 4; k++) {
    const v = lo + ((hi - lo) * k) / 4;
    const yy = Math.round(y(v)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(padL, yy);
    ctx.lineTo(w - padR, yy);
    ctx.stroke();
    ctx.fillText(`${((v - 1) * 100).toFixed(0)}%`, 2, yy + 3);
  }

  if (d.bands) {
    const m = d.bands.p50.length;
    const band = (a: number[], b: number[], alpha: number) => {
      ctx.beginPath();
      a.forEach((v, i) => (i ? ctx.lineTo(x(i, m), y(v)) : ctx.moveTo(x(i, m), y(v))));
      for (let i = m - 1; i >= 0; i--) ctx.lineTo(x(i, m), y(b[i]));
      ctx.closePath();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = accent;
      ctx.fill();
      ctx.globalAlpha = 1;
    };
    band(d.bands.p5, d.bands.p95, 0.1);
    band(d.bands.p25, d.bands.p75, 0.16);
  }

  const line = (vals: number[], color: string, width: number, dash: number[] = []) => {
    ctx.beginPath();
    vals.forEach((v, i) => (i ? ctx.lineTo(x(i, vals.length), y(v)) : ctx.moveTo(x(i, vals.length), y(v))));
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.setLineDash(dash);
    ctx.stroke();
    ctx.setLineDash([]);
  };
  if (d.benchmark) line(d.benchmark, muted, 1, [3, 3]);
  line(d.equity, accent, 1.6);

  if (d.oosStart !== undefined && d.oosStart > 0 && d.oosStart < n) {
    const xx = Math.round(x(d.oosStart)) + 0.5;
    ctx.strokeStyle = muted;
    ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.moveTo(xx, 4);
    ctx.lineTo(xx, h - 12);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = muted;
    ctx.fillText('OOS →', xx + 3, 14);
  }

  // Drawdown
  const ddMin = Math.min(-0.01, ...d.drawdown);
  const yd = (v: number) => ddTop + (v / ddMin) * ddH;
  ctx.beginPath();
  ctx.moveTo(x(0), ddTop);
  d.drawdown.forEach((v, i) => ctx.lineTo(x(i), yd(v)));
  ctx.lineTo(x(n - 1), ddTop);
  ctx.closePath();
  ctx.globalAlpha = 0.55;
  ctx.fillStyle = red;
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.fillStyle = muted;
  ctx.fillText('DD', 2, ddTop + 9);
  ctx.fillText(`${(ddMin * 100).toFixed(0)}%`, 2, ddTop + ddH);

  // Time axis
  const fmt = (t: number) => new Date(t).toISOString().slice(0, 10);
  ctx.fillText(fmt(d.times[0]), padL, h - 2);
  const last = fmt(d.times[n - 1]);
  ctx.fillText(last, w - padR - ctx.measureText(last).width, h - 2);

  // Legend
  ctx.fillStyle = accent;
  ctx.fillText('Strategy', w - 150, 12);
  if (d.benchmark) {
    ctx.fillStyle = muted;
    ctx.fillText('Equal-wt', w - 102, 12);
  }
  if (d.bands) {
    ctx.fillStyle = accent;
    ctx.globalAlpha = 0.6;
    ctx.fillText('MC 5–95%', w - 56, 12);
    ctx.globalAlpha = 1;
  }
}

/** Correlation heatmap: red = negative, gold = positive. */
export function drawHeatmap(canvas: HTMLCanvasElement, labels: string[], m: number[][]): void {
  const n = labels.length;
  const lab = 56;
  const width = Math.max(200, canvas.clientWidth || canvas.parentElement?.clientWidth || 300);
  const cell = Math.max(8, Math.min(36, (width - lab) / Math.max(1, n)));
  const s = setup(canvas, Math.ceil(lab + n * cell + 4));
  if (!s) return;
  const { ctx } = s;
  const muted = css('--muted', '#a8957d');
  ctx.font = `${Math.max(8, Math.min(10, cell - 2))}px system-ui, sans-serif`;
  const color = (v: number) => {
    const a = Math.min(1, Math.abs(v));
    return v >= 0 ? `rgba(242,183,5,${0.08 + 0.9 * a})` : `rgba(211,47,47,${0.08 + 0.9 * a})`;
  };
  for (let i = 0; i < n; i++) {
    ctx.fillStyle = muted;
    ctx.fillText(labels[i].slice(0, 8), 2, lab + i * cell + cell * 0.75);
    ctx.save();
    ctx.translate(lab + i * cell + cell * 0.75, lab - 4);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText(labels[i].slice(0, 8), 0, 0);
    ctx.restore();
    for (let j = 0; j < n; j++) {
      ctx.fillStyle = color(m[i][j]);
      ctx.fillRect(lab + j * cell, lab + i * cell, cell - 1, cell - 1);
      if (cell >= 22) {
        ctx.fillStyle = Math.abs(m[i][j]) > 0.5 ? '#1a1000' : '#eadfce';
        ctx.fillText(m[i][j].toFixed(1), lab + j * cell + 2, lab + i * cell + cell * 0.65);
      }
    }
  }
}
