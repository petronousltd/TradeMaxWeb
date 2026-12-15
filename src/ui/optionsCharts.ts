/**
 * Small canvas charts for the Option tab (src/ui/optionsMount.ts): line charts with profit / loss fill and
 * vertical markers (payoff, term structure, smile) and horizontal diverging bars by strike (GEX, open interest).
 * DPR-aware, sized to the canvas' CSS box, theme colours from CSS variables. Pure drawing, no state.
 */
export interface Series {
  ys: number[];
  color: string;
  width?: number;
  dash?: number[];
  /** Fill green above / red below zero (payoff at expiry). */
  pnlFill?: boolean;
}

export interface Marker {
  x: number;
  color: string;
  label?: string;
  dash?: number[];
}

export interface LineOpts {
  xs: number[];
  series: Series[];
  markers?: Marker[];
  /** Shaded x band (expected move). */
  band?: { lo: number; hi: number; color: string };
  zeroLine?: boolean;
  fmtX?: (x: number) => string;
  fmtY?: (y: number) => string;
  /** Crosshair x (CSS px). */
  hoverPx?: number;
}

const css = (name: string, fb: string) => (typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fb : fb);

export function prep(cv: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; w: number; h: number } | undefined {
  const r = cv.getBoundingClientRect();
  const w = Math.max(10, Math.round(r.width));
  const h = Math.max(10, Math.round(r.height));
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
  }
  const ctx = cv.getContext('2d');
  if (!ctx) return undefined;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

function niceTicks(lo: number, hi: number, n = 5): number[] {
  const span = hi - lo || 1;
  const step0 = span / n;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0) ?? step0;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9 && out.length < 40; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

/** Line chart; returns x-from-pixel for hover read-outs. */
export function lineChart(cv: HTMLCanvasElement, o: LineOpts): { xAt: (px: number) => number } | undefined {
  const p = prep(cv);
  if (!p || o.xs.length < 2) return undefined;
  const { ctx, w, h } = p;
  const L = 56;
  const R = 10;
  const T = 12;
  const B = 22;
  const x0 = o.xs[0];
  const x1 = o.xs[o.xs.length - 1];
  let ylo = Infinity;
  let yhi = -Infinity;
  for (const s of o.series)
    for (const y of s.ys)
      if (Number.isFinite(y)) {
        ylo = Math.min(ylo, y);
        yhi = Math.max(yhi, y);
      }
  if (o.zeroLine) {
    ylo = Math.min(ylo, 0);
    yhi = Math.max(yhi, 0);
  }
  if (!Number.isFinite(ylo)) return undefined;
  const pad = (yhi - ylo || Math.abs(yhi) || 1) * 0.08;
  ylo -= pad;
  yhi += pad;
  const X = (x: number) => L + ((x - x0) / (x1 - x0 || 1)) * (w - L - R);
  const Y = (y: number) => T + (1 - (y - ylo) / (yhi - ylo || 1)) * (h - T - B);
  const muted = css('--muted', '#8a7f75');
  const border = css('--border', '#3a2a20');
  ctx.font = '10px system-ui, sans-serif';
  ctx.lineWidth = 1;
  for (const t of niceTicks(ylo, yhi)) {
    const y = Math.round(Y(t)) + 0.5;
    ctx.strokeStyle = border;
    ctx.globalAlpha = 0.5;
    ctx.beginPath();
    ctx.moveTo(L, y);
    ctx.lineTo(w - R, y);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = muted;
    ctx.textAlign = 'right';
    ctx.fillText(o.fmtY ? o.fmtY(t) : String(t), L - 4, y + 3);
  }
  ctx.textAlign = 'center';
  ctx.fillStyle = muted;
  for (const t of niceTicks(x0, x1, Math.max(3, Math.floor((w - L) / 80)))) ctx.fillText(o.fmtX ? o.fmtX(t) : String(t), X(t), h - 6);
  if (o.band) {
    ctx.fillStyle = o.band.color;
    ctx.fillRect(X(o.band.lo), T, X(o.band.hi) - X(o.band.lo), h - T - B);
  }
  if (o.zeroLine) {
    ctx.strokeStyle = muted;
    ctx.beginPath();
    ctx.moveTo(L, Math.round(Y(0)) + 0.5);
    ctx.lineTo(w - R, Math.round(Y(0)) + 0.5);
    ctx.stroke();
  }
  for (const s of o.series) {
    if (s.pnlFill) {
      for (const [sign, color] of [[1, 'rgba(38,166,154,.22)'], [-1, 'rgba(239,83,80,.22)']] as const) {
        ctx.beginPath();
        ctx.moveTo(X(o.xs[0]), Y(0));
        o.xs.forEach((x, i) => ctx.lineTo(X(x), Y(sign > 0 ? Math.max(0, s.ys[i]) : Math.min(0, s.ys[i]))));
        ctx.lineTo(X(o.xs[o.xs.length - 1]), Y(0));
        ctx.closePath();
        ctx.fillStyle = color;
        ctx.fill();
      }
    }
    ctx.beginPath();
    let pen = false;
    o.xs.forEach((x, i) => {
      const y = s.ys[i];
      if (!Number.isFinite(y)) {
        pen = false;
        return;
      }
      if (pen) ctx.lineTo(X(x), Y(y));
      else ctx.moveTo(X(x), Y(y));
      pen = true;
    });
    ctx.strokeStyle = s.color;
    ctx.lineWidth = s.width ?? 1.6;
    ctx.setLineDash(s.dash ?? []);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  let labelRow = 0;
  for (const m of o.markers ?? []) {
    if (m.x < x0 || m.x > x1) continue;
    const x = Math.round(X(m.x)) + 0.5;
    ctx.strokeStyle = m.color;
    ctx.lineWidth = 1;
    ctx.setLineDash(m.dash ?? [3, 3]);
    ctx.beginPath();
    ctx.moveTo(x, T);
    ctx.lineTo(x, h - B);
    ctx.stroke();
    ctx.setLineDash([]);
    if (m.label) {
      ctx.fillStyle = m.color;
      ctx.textAlign = x > w - 80 ? 'right' : 'left';
      ctx.fillText(m.label, x + (x > w - 80 ? -3 : 3), T + 9 + (labelRow++ % 3) * 11);
    }
  }
  if (o.hoverPx !== undefined && o.hoverPx >= L && o.hoverPx <= w - R) {
    ctx.strokeStyle = muted;
    ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.moveTo(o.hoverPx + 0.5, T);
    ctx.lineTo(o.hoverPx + 0.5, h - B);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  return { xAt: (px: number) => x0 + ((px - L) / (w - L - R)) * (x1 - x0) };
}

export interface BarRow {
  label: string;
  /** Drawn right of the centre line. */
  pos: number;
  /** Drawn left of the centre line (magnitude). */
  neg: number;
  highlight?: boolean;
}

/** Horizontal diverging bars by row (strike): e.g. call GEX right / put GEX left. */
export function barChart(cv: HTMLCanvasElement, rows: BarRow[], o: { posColor: string; negColor: string; fmt?: (v: number) => string }): void {
  const p = prep(cv);
  if (!p || !rows.length) return;
  const { ctx, w, h } = p;
  const L = 52;
  const R = 8;
  const rowH = Math.max(2, (h - 18) / rows.length);
  const max = Math.max(1e-9, ...rows.map((r) => Math.max(Math.abs(r.pos), Math.abs(r.neg))));
  const mid = L + (w - L - R) / 2;
  const half = (w - L - R) / 2 - 2;
  const muted = css('--muted', '#8a7f75');
  const every = Math.max(1, Math.ceil(9 / rowH));
  ctx.font = `${Math.min(10, Math.max(8, rowH))}px system-ui, sans-serif`;
  rows.forEach((r, i) => {
    const y = 6 + i * rowH;
    if (r.highlight) {
      ctx.fillStyle = 'rgba(242,183,5,.16)';
      ctx.fillRect(0, y, w, Math.max(rowH, 2));
    }
    ctx.fillStyle = o.posColor;
    ctx.fillRect(mid, y + 0.5, (Math.abs(r.pos) / max) * half, Math.max(1, rowH - 1));
    ctx.fillStyle = o.negColor;
    const wn = (Math.abs(r.neg) / max) * half;
    ctx.fillRect(mid - wn, y + 0.5, wn, Math.max(1, rowH - 1));
    if (i % every === 0 || r.highlight) {
      ctx.fillStyle = r.highlight ? css('--accent', '#f2b705') : muted;
      ctx.textAlign = 'right';
      ctx.fillText(r.label, L - 4, y + Math.min(rowH, 10));
    }
  });
  ctx.strokeStyle = muted;
  ctx.beginPath();
  ctx.moveTo(mid + 0.5, 4);
  ctx.lineTo(mid + 0.5, h - 12);
  ctx.stroke();
  if (o.fmt) {
    ctx.fillStyle = muted;
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(o.fmt(max), w - R, h - 2);
    ctx.textAlign = 'left';
    ctx.fillText(`−${o.fmt(max)}`, L, h - 2);
  }
}
