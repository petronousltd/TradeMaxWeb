/**
 * Draws indicators: overlays on the main price pane (through the chart's overlay hook) and pane
 * indicators in resizable sub-panes stacked BELOW the main chart inside `.cell.main`.
 *
 * Sub-panes are made room for by shrinking the main canvas with an inline `height` (the chart reads
 * canvas.clientHeight on every render, so nothing in chart.ts needs to change). Every pane uses the
 * main chart's last ChartTransform (barIndexToX / first / last) so bars line up exactly; each has its
 * own auto-scaled (or fixed-range) y-axis on the right, level lines, a drag handle and a close button.
 */
import { chartColors, type ChartTransform } from './chart';
import { bookLiquiditySplit, getLatestBook } from '../indicators/liveBook';
import { IndicatorDef, Ohlcv, SeriesOut } from '../indicators/library';
import { drawPositions } from './positionsDraw';
import { panelPos } from './panelDrag';
import { IndicatorInstance, IndicatorManager, InstanceStyle } from '../indicators/manager';

const AXIS_FONT = '10px system-ui, sans-serif';
/** Sub-panes follow Chart → Colours. */
const col = () => chartColors();
/** Height of a collapsed / hidden pane: just its legend bar. */
const HDR = 22;
const MAX_PANES_FRACTION = 0.65;

export type XFn = (i: number) => number;
export type YFn = (v: number) => number;

export interface DrawArgs {
  g: CanvasRenderingContext2D;
  def: IndicatorDef;
  style: InstanceStyle;
  inputs: IndicatorInstance['inputs'];
  out: SeriesOut;
  data: Ohlcv;
  x: XFn;
  y: YFn;
  barW: number;
  first: number;
  last: number;
  left: number;
  right: number;
  /** Fixed y of the zero line for histograms (pane) — overlays use y(0). */
  zeroY?: number;
}

/** Bar width in px from a transform (barW when the chart provides it). */
export function barWidthOf(t: ChartTransform): number {
  const tw = (t as unknown as { barW?: number }).barW;
  if (tw && tw > 0) return tw;
  return Math.max(1, t.barIndexToX(t.first + 1) - t.barIndexToX(t.first));
}

/** Bar index under an x pixel (may be < first or > last; caller clamps). */
export function indexAtX(t: ChartTransform, x: number): number {
  const xi = (t as unknown as { xToIndex?: (x: number) => number }).xToIndex;
  if (xi) return xi(x);
  return Math.round(t.first + (x - t.barIndexToX(t.first)) / barWidthOf(t));
}

function offsetOf(def: IndicatorDef, id: string, inputs: IndicatorInstance['inputs']): number {
  const o = def.outputs.find((x) => x.id === id);
  return o?.offset ? Math.round(o.offset(inputs)) : 0;
}

/** Visible source-index range for a series plotted with `off` bars of displacement. */
function srcRange(first: number, last: number, off: number, n: number): [number, number] {
  return [Math.max(0, first - off - 1), Math.min(n - 1, last - off + 1)];
}

export function drawIndicator(a: DrawArgs): void {
  const { g, def, style, out, data, x, y, barW, first, last, inputs } = a;
  const n = data.close.length;
  if (def.draw === 'bsZones') {
    drawBsZones(a);
    return;
  }
  if (def.draw === 'bayesSession') {
    drawBayesSession(a);
    return;
  }
  if (def.draw === 'liqDraw') {
    drawLiqDraw(a);
    return;
  }
  // Fills first (behind lines).
  if (style.showFills)
    for (const f of def.fills ?? []) {
      const A = out[f.a];
      const B = out[f.b];
      if (!A || !B) continue;
      if (!style.outputs[f.a]?.visible && !style.outputs[f.b]?.visible) continue;
      const off = offsetOf(def, f.a, inputs);
      const [i0, i1] = srcRange(first, last, off, n);
      if (!f.colorDown) {
        // One polygon per continuous run.
        let run: number[] = [];
        const flush = () => {
          if (run.length > 1) {
            g.beginPath();
            run.forEach((i, k) => (k ? g.lineTo(x(i + off), y(A[i])) : g.moveTo(x(i + off), y(A[i]))));
            for (let k = run.length - 1; k >= 0; k--) g.lineTo(x(run[k] + off), y(B[run[k]]));
            g.closePath();
            g.fillStyle = f.color;
            g.fill();
          }
          run = [];
        };
        for (let i = i0; i <= i1; i++) {
          if (Number.isFinite(A[i]) && Number.isFinite(B[i])) run.push(i);
          else flush();
        }
        flush();
      } else {
        for (let i = i0 + 1; i <= i1; i++) {
          const a0 = A[i - 1];
          const a1 = A[i];
          const b0 = B[i - 1];
          const b1 = B[i];
          if (![a0, a1, b0, b1].every(Number.isFinite)) continue;
          g.fillStyle = a0 + a1 >= b0 + b1 ? f.color : f.colorDown;
          g.beginPath();
          g.moveTo(x(i - 1 + off), y(a0));
          g.lineTo(x(i + off), y(a1));
          g.lineTo(x(i + off), y(b1));
          g.lineTo(x(i - 1 + off), y(b0));
          g.closePath();
          g.fill();
        }
      }
    }

  if (def.draw === 'linregChannel') {
    drawLinreg(a);
    return;
  }

  for (const o of def.outputs) {
    const st = style.outputs[o.id];
    const s = out[o.id];
    if (!st?.visible || !s) continue;
    const off = o.offset ? Math.round(o.offset(inputs)) : 0;
    const [i0, i1] = srcRange(first, last, off, n);
    g.strokeStyle = st.color;
    g.fillStyle = st.color;
    g.lineWidth = st.width;
    if (o.kind === 'histogram' || o.kind === 'columns') {
      const z = a.zeroY ?? y(0);
      const w = Math.max(1, Math.min(barW * 0.7, barW - 1));
      for (let i = Math.max(0, i0); i <= i1; i++) {
        const v = s[i];
        if (!Number.isFinite(v)) continue;
        g.fillStyle = histColor(o.colorMode ?? 'single', st.color, o.color2 ?? st.color, s, i, data);
        const yy = y(v);
        g.fillRect(x(i + off) - w / 2, Math.min(yy, z), w, Math.max(1, Math.abs(z - yy)));
      }
    } else if (o.kind === 'dots') {
      const r = Math.max(1, Math.min(st.width + 0.5, barW / 3));
      for (let i = i0; i <= i1; i++) {
        if (!Number.isFinite(s[i])) continue;
        g.beginPath();
        g.arc(x(i + off), y(s[i]), r, 0, Math.PI * 2);
        g.fill();
      }
    } else if (o.kind === 'step') {
      g.beginPath();
      for (let i = i0; i <= i1; i++) {
        const v = s[i];
        if (!Number.isFinite(v)) continue;
        const xx = x(i + off);
        const yy = y(v);
        if (i > i0 && s[i - 1] === v) g.lineTo(xx + barW / 2, yy);
        else {
          g.moveTo(xx - barW / 2, yy);
          g.lineTo(xx + barW / 2, yy);
        }
      }
      g.stroke();
    } else {
      g.beginPath();
      let pen = false;
      let lastI = -1;
      // Connected series (ZigZag) must include the pivots just outside the view.
      const lo = o.connect ? 0 : i0;
      const hi = o.connect ? n - 1 : i1;
      for (let i = lo; i <= hi; i++) {
        const v = s[i];
        if (!Number.isFinite(v)) {
          if (!o.connect) pen = false;
          continue;
        }
        if (o.connect && i < i0 && nextFinite(s, i) < i0) continue;
        const xx = x(i + off);
        const yy = y(v);
        if (pen) g.lineTo(xx, yy);
        else g.moveTo(xx, yy);
        pen = true;
        lastI = i;
        if (o.connect && i > i1) break;
      }
      if (lastI >= 0) g.stroke();
    }
  }
  g.lineWidth = 1;
  if (def.drawAfter === 'reversalStatus') drawReversalStatus(a);
  if (def.drawAfter === 'confluence4') drawConfluence4(a);
  if (def.drawAfter === 'flowCast') drawFlowCast(a);
  if (def.drawAfter === 'positions') drawPositions(a);
}

/**
 * 4-in-1 Confluence extras: the BB channel fill (amber while in a squeeze, teal otherwise), BULL / BEAR markers
 * (below the low / above the high, as Pine's location.belowbar / abovebar) and the status HUD at the chosen corner.
 */
/** FlowCast 12: the forecast cone right of the live bar and the out-of-sample scorecard (src/indicators/flowCast.ts). */
function drawFlowCast(a: DrawArgs): void {
  const { g, out, data, x, y } = a;
  const L = data.close.length - 1;
  const m = out._meta;
  if (L < 0 || !m) return;
  const [p, mu, nT, hits, z, confN, confHits, brier, baseBrier, cov, real, H, nEff, ghostRange] = m;
  const q = [out._cone10, out._cone25, out._cone50, out._cone75, out._cone90];
  const tg = out._tgt;
  const up = p >= 0.5;
  const col = up ? '38,166,154' : '239,83,80';
  if (q.every((s) => s && Number.isFinite(s[H]))) {
    const band = (lo: number[], hi: number[], alpha: number) => {
      g.beginPath();
      for (let h = 0; h <= H; h++) (h ? g.lineTo : g.moveTo).call(g, x(L + h), y(hi[h]));
      for (let h = H; h >= 0; h--) g.lineTo(x(L + h), y(lo[h]));
      g.closePath();
      g.fillStyle = `rgba(${col},${alpha})`;
      g.fill();
    };
    band(q[0], q[4], 0.05);
    band(q[1], q[3], 0.09);
    g.strokeStyle = `rgba(${col},0.95)`;
    g.lineWidth = 2;
    const path = out._path && Number.isFinite(out._path[H]) ? out._path : q[2];
    g.setLineDash([5, 3]);
    g.beginPath();
    for (let h = 0; h <= H; h++) (h ? g.lineTo : g.moveTo).call(g, x(L + h), y(path[h]));
    g.stroke();
    g.setLineDash([]);
    if (tg && Number.isFinite(tg[3])) {
      // The institutional target: the pool the flow points at.
      const ty = y(tg[3]);
      g.strokeStyle = tg[4] > 0 ? 'rgba(38,166,154,.9)' : 'rgba(239,83,80,.9)';
      g.setLineDash([2, 3]);
      g.beginPath();
      g.moveTo(x(L), ty);
      g.lineTo(x(L + H), ty);
      g.stroke();
      g.setLineDash([]);
      g.font = 'bold 10px system-ui, sans-serif';
      g.fillStyle = g.strokeStyle;
      g.textAlign = 'left';
      g.fillText(`🎯 ${tg[4] > 0 ? 'buy-side' : 'sell-side'} liquidity ${Math.abs(tg[3]) >= 1000 ? tg[3].toFixed(1) : tg[3].toPrecision(6)}`, x(L) + 4, ty + (tg[4] > 0 ? -7 : 9));
    }
    if (ghostRange > 0) {
      // Ghost candles: body from one median step to the next, wicks to a typical candle's size.
      const bw = Math.max(1, Math.min(a.barW * 0.6, a.barW - 1));
      // Solid chart colours, slightly see-through so a ghost never passes for a real candle.
      g.globalAlpha = 0.85;
      const G = out._gC && out._gC.length === H + 1 ? out : undefined;
      for (let h = 1; h <= H; h++) {
        // Real candle shapes from the best-matching past stretch when available, else a typical-size candle.
        const o = G ? G._gO[h] : path[h - 1];
        const c = G ? G._gC[h] : path[h];
        const wick = Math.max(0, ghostRange - Math.abs(c - o)) / 2;
        // Wicks copied from the past stretch are capped at 1.5 × a typical candle (no replayed bad ticks).
        const cap = 1.5 * ghostRange;
        const hi = G ? Math.min(G._gH[h], Math.max(o, c) + cap) : Math.max(o, c) + wick;
        const lo = G ? Math.max(G._gL[h], Math.min(o, c) - cap) : Math.min(o, c) - wick;
        const gc = c >= o ? '#26a69a' : '#ef5350';
        const xx = x(L + h);
        g.strokeStyle = gc;
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(xx, y(hi));
        g.lineTo(xx, y(lo));
        g.stroke();
        const yt = y(Math.max(o, c));
        g.fillStyle = gc;
        g.fillRect(xx - bw / 2, yt, bw, Math.max(1, y(Math.min(o, c)) - yt));
        g.strokeRect(xx - bw / 2 + 0.5, yt + 0.5, bw - 1, Math.max(1, y(Math.min(o, c)) - yt) - 1);
      }
      g.globalAlpha = 1;
    } else {
      g.fillStyle = `rgba(${col},1)`;
      for (let h = 1; h <= H; h++) {
        g.beginPath();
        g.arc(x(L + h), y(path[h]), 2, 0, Math.PI * 2);
        g.fill();
      }
    }
    g.font = 'bold 10px system-ui, sans-serif';
    g.textAlign = 'left';
    g.textBaseline = 'middle';
    const fmt = (v: number) => (Math.abs(v) >= 1000 ? v.toFixed(1) : Math.abs(v) >= 10 ? v.toFixed(2) : v.toFixed(5));
    g.fillText(`${fmt(path[H])}  ${up ? '▲' : '▼'} ${Math.round((up ? p : 1 - p) * 100)}%`, x(L + H) + 6, y(path[H]));
    g.font = '9px system-ui, sans-serif';
    g.fillStyle = 'rgba(200,200,200,.8)';
    g.fillText(`90% ${fmt(q[4][H])}`, x(L + H) + 6, y(q[4][H]));
    g.fillText(`10% ${fmt(q[0][H])}`, x(L + H) + 6, y(q[0][H]));
  }
  // Scorecard.
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const edge = Number.isFinite(z) && z >= 2;
  const lines = [
    Number.isFinite(p) ? `FlowCast · next ${H} bars: ${up ? 'UP' : 'DOWN'} ${Math.round((up ? p : 1 - p) * 100)}% · move ${mu >= 0 ? '+' : ''}${mu.toFixed(2)} ATR` : 'FlowCast · learning (needs more history)',
    nT ? `Out-of-sample: ${pct(hits / nT)} right of ${nT.toLocaleString()} (${(nEff ?? 0).toLocaleString()} independent) · z ${z.toFixed(1)} ${edge ? '✓ significant edge' : '· no proven edge'}` : 'Out-of-sample: no scored forecasts yet',
    tg && tg[0] ? `Flow → pool reached in ${H} bars: ${pct(tg[1] / tg[0])} vs opposite pool ${pct(tg[2] / tg[0])}` : '',
    nT ? `Confident calls ${confN ? pct(confHits / confN) : '—'} of ${confN} · 80% cone held ${pct(cov)} · Brier ${brier.toFixed(3)} vs ${baseBrier.toFixed(3)}` : '',
    `Delta: ${real ? 'real bid/ask' : 'est. from candles'}${out._gFrom ? ` · ghost shapes from ${new Date(out._gFrom[0]).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` : ''} · not advice`,
  ].filter(Boolean);
  g.font = '11px system-ui, sans-serif';
  const w = Math.max(...lines.map((t) => g.measureText(t).width)) + 16;
  const bx0 = a.left + 10;
  // Classic FlowCast's card sits below the main one, so both can be on together.
  const { x: bx, y: by } = panelPos(`ind:${a.def.id}`, bx0, a.def.id === 'flowcast12c' ? 130 : 34, w, lines.length * 15 + 8);
  g.fillStyle = 'rgba(14,18,28,0.88)';
  g.strokeStyle = edge ? 'rgba(38,166,154,.7)' : 'rgba(245,179,1,.6)';
  g.lineWidth = 1;
  g.fillRect(bx, by, w, lines.length * 15 + 8);
  g.strokeRect(bx + 0.5, by + 0.5, w - 1, lines.length * 15 + 7);
  g.textAlign = 'left';
  g.textBaseline = 'middle';
  lines.forEach((t, k) => {
    g.fillStyle = k === 0 ? (Number.isFinite(p) ? `rgb(${col})` : '#ddd') : k === 1 ? (edge ? '#26a69a' : '#f5b301') : '#c8ccd6';
    g.font = k === 0 ? 'bold 11px system-ui, sans-serif' : '11px system-ui, sans-serif';
    g.fillText(t, bx + 8, by + 11 + k * 15);
  });
}

function drawConfluence4(a: DrawArgs): void {
  const { g, out, data, x, y, first, last, inputs, style, barW } = a;
  const n = data.close.length;
  if (!n) return;
  const i0 = Math.max(1, first);
  const i1 = Math.min(n - 1, last);
  const U = out.bbUpper;
  const D = out.bbLower;
  if (style.showFills && inputs.showBb !== false && U && D)
    for (let i = i0; i <= i1; i++) {
      if (![U[i - 1], U[i], D[i - 1], D[i]].every(Number.isFinite)) continue;
      g.fillStyle = out.squeeze?.[i] ? 'rgba(251,191,36,0.12)' : 'rgba(45,212,191,0.06)';
      g.beginPath();
      g.moveTo(x(i - 1), y(U[i - 1]));
      g.lineTo(x(i), y(U[i]));
      g.lineTo(x(i), y(D[i]));
      g.lineTo(x(i - 1), y(D[i - 1]));
      g.closePath();
      g.fill();
    }
  if (inputs.showSignals !== false) {
    const s = Math.max(5, Math.min(9, barW * 0.45));
    g.font = 'bold 9px system-ui, sans-serif';
    g.textAlign = 'center';
    for (let i = Math.max(0, first); i <= i1; i++) {
      const bull = out.bullSig?.[i] === 1;
      const bear = out.bearSig?.[i] === 1;
      if (!bull && !bear) continue;
      const xx = x(i);
      if (bull) {
        const yy = y(data.low[i]) + 6;
        g.fillStyle = 'rgb(16,185,129)';
        g.beginPath();
        g.moveTo(xx, yy);
        g.lineTo(xx - s, yy + s * 1.5);
        g.lineTo(xx + s, yy + s * 1.5);
        g.closePath();
        g.fill();
        tag(g, 'BULL', xx, yy + s * 1.5 + 9, 'rgb(16,185,129)');
      }
      if (bear) {
        const yy = y(data.high[i]) - 6;
        g.fillStyle = 'rgb(244,63,94)';
        g.beginPath();
        g.moveTo(xx, yy);
        g.lineTo(xx - s, yy - s * 1.5);
        g.lineTo(xx + s, yy - s * 1.5);
        g.closePath();
        g.fill();
        tag(g, 'BEAR', xx, yy - s * 1.5 - 9, 'rgb(244,63,94)');
      }
    }
  }
  if (inputs.showHud === false) return;
  const L = n - 1;
  const bs = out.bullScore?.[L] ?? 0;
  const br = out.bearScore?.[L] ?? 0;
  const minScore = Number(inputs.minScore ?? 3);
  const cBull = 'rgb(16,185,129)';
  const cBear = 'rgb(244,63,94)';
  const cNeut = 'rgb(148,163,184)';
  const rsiV = out.rsi?.[L];
  const bullLvl = Number(inputs.rsiBullLvl ?? 52);
  const bearLvl = Number(inputs.rsiBearLvl ?? 48);
  const relVol = out.relVol?.[L];
  const hasVol = out.hasVol?.[L] === 1;
  const volPass = !hasVol || relVol >= Number(inputs.volMult ?? 1);
  const emaS = out.emaState?.[L] ?? 0;
  const stD = out.stDir?.[L] ?? 0;
  const stV = stD === 1 ? out.stUp?.[L] : out.stDn?.[L];
  const sq = out.squeeze?.[L] === 1;
  const fmt = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? 'na' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 1 ? v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '') : v.toPrecision(5));
  const rows: Array<[string, string, string]> = [
    ['4-in-1 Confluence', bs > br ? `Bullish (${bs}/4)` : br > bs ? `Bearish (${br}/4)` : `Neutral (${bs}/4)`, bs >= minScore ? cBull : br >= minScore ? cBear : cNeut],
    ['EMA Ribbon', emaS > 0 ? 'Bullish' : emaS < 0 ? 'Bearish' : 'Mixed', emaS > 0 ? cBull : emaS < 0 ? cBear : cNeut],
    ['ATR Trail', `${stD === 1 ? 'Support' : 'Resistance'} (${fmt(stV)})`, stD === 1 ? cBull : cBear],
    ['BB Volatility', sq ? 'Squeeze' : 'Normal', sq ? 'rgb(251,191,36)' : cNeut],
    [`RSI (${inputs.rsiLen ?? 14})`, Number.isFinite(rsiV) ? rsiV.toFixed(1) : 'na', rsiV >= bullLvl ? cBull : rsiV <= bearLvl ? cBear : cNeut],
    ['Rel Volume', hasVol ? `${relVol.toFixed(2)}x` : 'N/A', volPass ? '#fff' : cNeut],
  ];
  g.font = '11px system-ui, sans-serif';
  g.textBaseline = 'middle';
  const w0 = Math.max(...rows.map((r) => g.measureText(r[0]).width));
  const w1 = Math.max(...rows.map((r) => g.measureText(r[1]).width));
  const rh = 18;
  const W = w0 + w1 + 30;
  const H = rows.length * rh;
  const pos = String(inputs.hudPos ?? 'Top Right');
  const plotH = a.zeroY !== undefined ? 0 : g.canvas.clientHeight;
  const defLeft = pos.includes('Left') ? a.left + 10 : a.right - W - 10;
  const defTop = pos.includes('Bottom') ? Math.max(8, (plotH || 300) - H - 40) : 46; // below the chart's top-right buttons
  // Movable on the main chart only (a sub-pane has its own canvas).
  const { x: left, y: top } = a.zeroY === undefined ? panelPos('indicatorPanes:confluence4', defLeft, defTop, W, H) : { x: defLeft, y: defTop };
  g.fillStyle = 'rgba(15,23,42,0.86)';
  g.fillRect(left, top, W, H);
  g.fillStyle = 'rgba(30,41,59,0.9)';
  g.fillRect(left, top, W, rh);
  g.strokeStyle = 'rgba(71,85,105,0.65)';
  g.lineWidth = 1;
  g.strokeRect(left + 0.5, top + 0.5, W - 1, H - 1);
  rows.forEach(([k, v, c], r) => {
    const yy = top + r * rh + rh / 2;
    if (r) {
      g.strokeStyle = 'rgba(51,65,85,0.65)';
      g.beginPath();
      g.moveTo(left, top + r * rh + 0.5);
      g.lineTo(left + W, top + r * rh + 0.5);
      g.stroke();
    }
    g.textAlign = 'left';
    g.fillStyle = r ? 'rgb(203,213,225)' : '#fff';
    g.fillText(k, left + 8, yy);
    g.textAlign = 'right';
    g.fillStyle = c;
    g.fillText(v, left + W - 8, yy);
  });
  g.textAlign = 'left';
  g.textBaseline = 'alphabetic';
}

function tag(g: CanvasRenderingContext2D, text: string, cx: number, cy: number, bg: string): void {
  const w = g.measureText(text).width + 6;
  g.fillStyle = bg;
  g.fillRect(cx - w / 2, cy - 6, w, 12);
  g.fillStyle = '#fff';
  g.textBaseline = 'middle';
  g.fillText(text, cx, cy);
  g.textBaseline = 'alphabetic';
}

/**
 * Reversal Confirm status tag (top-right of the plot): an active trade, a setup waiting for its retest, or how long
 * ago the last signal was — so the indicator visibly works on charts where no signal fired in the loaded candles.
 */
function drawReversalStatus(a: DrawArgs): void {
  const { g, out, data, y } = a;
  const L = data.close.length - 1;
  if (L < 0) return;
  const fmt = (v: number) => (Math.abs(v) >= 1000 ? v.toFixed(1) : Math.abs(v) >= 10 ? v.toFixed(2) : v.toFixed(5));
  let last = -1;
  for (let i = L; i >= 0; i--)
    if (out.signal?.[i]) {
      last = i;
      break;
    }
  let text: string;
  let bg: string;
  if (Number.isFinite(out.stop?.[L])) {
    const dir = out.stop[L] > out.target[L] ? 'SELL' : 'BUY';
    text = `${dir} · SL ${fmt(out.stop[L])} · TP ${fmt(out.target[L])}`;
    bg = dir === 'SELL' ? '#C62828' : '#1B8F5A';
  } else if (Number.isFinite(out.watch?.[L])) {
    const dir = out.watchDir[L] < 0 ? 'SELL' : 'BUY';
    text = `${dir} setup · retest ${fmt(out.watch[L])}`;
    bg = '#1E5F99';
    // Mark the level on the right edge too.
    g.fillStyle = '#54AAEE';
    g.fillRect(a.right - 6, y(out.watch[L]) - 1, 6, 3);
  } else {
    text = last >= 0 ? `Reversal · last ${out.signal[last] > 0 ? 'BUY' : 'SELL'} ${L - last} bars ago` : 'Reversal · watching';
    bg = 'rgba(60,48,42,0.92)';
  }
  g.font = 'bold 11px system-ui, sans-serif';
  const w = g.measureText(text).width + 14;
  const defX = a.right - w - 10;
  const at = a.zeroY === undefined ? panelPos('indicatorPanes:reversalStatus', defX, 8, w, 20) : { x: defX, y: 8 };
  g.fillStyle = bg;
  g.fillRect(at.x, at.y, w, 20);
  g.fillStyle = '#fff';
  g.textAlign = 'left';
  g.textBaseline = 'middle';
  g.fillText(text, at.x + 7, at.y + 10);
}

function nextFinite(s: number[], i: number): number {
  for (let k = i + 1; k < s.length; k++) if (Number.isFinite(s[k])) return k;
  return s.length;
}

function histColor(mode: string, up: string, down: string, s: number[], i: number, d: Ohlcv): string {
  const v = s[i];
  const prev = i > 0 ? s[i - 1] : NaN;
  switch (mode) {
    case 'sign':
      return v >= 0 ? up : down;
    case 'rising':
      return !Number.isFinite(prev) || v >= prev ? up : down;
    case 'candle':
      return d.close[i] >= d.open[i] ? up : down;
    case 'macd': {
      const rising = !Number.isFinite(prev) || v >= prev;
      if (v >= 0) return rising ? up : withAlpha(up, 0.45);
      return rising ? withAlpha(down, 0.45) : down;
    }
    default:
      return up;
  }
}

/** Applies alpha to #rgb/#rrggbb colours (other formats unchanged). */
export function withAlpha(c: string, a: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(c) ?? /^#([0-9a-f]{3})$/i.exec(c);
  if (!m) return c;
  const h = m[1].length === 3 ? m[1].replace(/./g, (x) => x + x) : m[1];
  return `rgba(${parseInt(h.slice(0, 2), 16)},${parseInt(h.slice(2, 4), 16)},${parseInt(h.slice(4, 6), 16)},${a})`;
}

/**
 * Buyers vs Sellers: over the CURRENT range (last `len` bars) a red sellers zone from the current price up to the range
 * high and a green buyers zone from the price down to the range low, each tagged with its share of aggressive volume.
 */
function drawBsZones(a: DrawArgs): void {
  const { g, out, x, y, inputs, data, barW } = a;
  const n = data.close.length;
  const L = n - 1;
  const hi = out.hi?.[L], sLo = out.supplyLo?.[L], dHi = out.demandHi?.[L], lo = out.lo?.[L];
  const sell = out.sellers?.[L], buy = out.buyers?.[L];
  if (![hi, sLo, dHi, lo, sell, buy].every(Number.isFinite)) return;
  const len = Math.max(2, Math.round(Number(inputs.len) || 100));
  const H = hi as number, Lo = lo as number, px = data.close[L];
  // Baseline = the current price: sellers own everything above it up to the range high, buyers everything below
  // it down to the range low. Both zones run from the start of the range to the right edge of the chart.
  const base = Math.min(H, Math.max(Lo, px));
  const x0 = x(Math.max(0, n - len));
  const x1 = Math.max(a.right, x(L) + barW * 12);
  const yH = y(H), yB = y(base), yL = y(Lo);
  g.setLineDash([]);
  g.fillStyle = 'rgba(239,83,80,0.20)';
  g.fillRect(x0, Math.min(yH, yB), x1 - x0, Math.abs(yB - yH));
  g.fillStyle = 'rgba(38,166,154,0.22)';
  g.fillRect(x0, Math.min(yB, yL), x1 - x0, Math.abs(yL - yB));
  // Baseline at the current price.
  const yb = Math.round(yB) + 0.5;
  g.strokeStyle = 'rgba(239,83,80,0.9)';
  g.lineWidth = 1;
  g.setLineDash([2, 3]);
  g.beginPath();
  g.moveTo(x0, yb);
  g.lineTo(x1, yb);
  g.stroke();
  g.setLineDash([]);
  // Tags beside the last bar: Sellers in the red zone above the baseline, Buyers in the green zone below it.
  const tag = (text: string, py: number, bg: string) => {
    g.font = 'bold 13px system-ui, sans-serif';
    const w = g.measureText(text).width + 18;
    const tx = Math.min(x1 - w - 6, x(L) - w / 2);
    g.fillStyle = bg;
    g.fillRect(tx, py - 12, w, 24);
    g.fillStyle = '#fff';
    g.textAlign = 'left';
    g.textBaseline = 'middle';
    g.fillText(text, tx + 9, py);
  };
  const sy = Math.max(yH + 14, yB - Math.max(26, (yB - yH) * 0.5));
  const by = Math.min(yL - 14, yB + Math.max(26, (yL - yB) * 0.5));
  // Basis 'Order book': the live resting liquidity inside the range replaces the (volume-profile) series value.
  let sp = sell as number, bp = buy as number, src = '';
  if (inputs.basis === 'Order book') {
    const b = getLatestBook();
    const split = b && bookLiquiditySplit(b, px, Lo, H);
    if (split) {
      sp = split.above;
      bp = split.below;
      src = ' · book';
    } else src = ' · profile';
  }
  tag(`Sellers ${sp.toFixed(1)}%${src}`, sy, '#F23645');
  tag(`Buyers ${bp.toFixed(1)}%${src}`, by, '#22AB4A');
}

/**
 * Session Bayesian Particle Filter (port of TradingIQ's script): for the CURRENT session only — the predicted volume
 * density as a heatmap behind price, a mirrored profile right of the last bar (predicted on the left, split at the
 * session open; realised on the right), the bias badge between them, expected bull / bear levels and HVN lines.
 */
function drawBayesSession(a: DrawArgs): void {
  const { g, out, x, y, inputs, data, barW } = a;
  const meta = out._meta;
  const dens = out._dens;
  const live = out._live;
  if (!meta || !dens || !live || meta[7] !== 1) return;
  const [minZ, maxZ, center, unit, start, open, conf] = meta;
  const bins = dens.length;
  const step = (maxZ - minZ) / bins;
  const priceAt = (z: number) => center + z * unit;
  const zOpen = (open - center) / unit;
  const split = Math.max(0, Math.min(bins, Math.ceil((zOpen - minZ) / step - 0.5)));
  const L = data.close.length - 1;
  const on = (k: string) => inputs[k] !== false;
  const confidence = Math.max(0, Math.min(1, conf));
  const BULL = [84, 170, 238];
  const BEAR = [176, 81, 200];
  const REAL = [168, 189, 206];
  const rgba = (c: number[], al: number) => `rgba(${c[0]},${c[1]},${c[2]},${al})`;
  const fillA = 1 - Math.max(0, Math.min(100, Number(inputs.transp ?? 60))) / 100;
  const xs = x(start);
  let maxD = 0;
  let maxL = 0;
  for (let i = 0; i < bins; i++) {
    maxD = Math.max(maxD, dens[i]);
    maxL = Math.max(maxL, live[i]);
  }
  if (!(maxD > 0)) return;
  // Bias badge between the two profile halves.
  let badgeW = 0;
  let bullFrac = 0;
  for (let i = split; i < bins; i++) bullFrac += dens[i];
  let totD = 0;
  for (const v of dens) totD += v;
  bullFrac = totD > 0 ? bullFrac / totD : 0;
  const bullTxt = `${(bullFrac * 100).toFixed(1)}%`;
  const bearTxt = `${((1 - bullFrac) * 100).toFixed(1)}%`;
  g.font = 'bold 12px system-ui, sans-serif';
  if (on('showBias')) badgeW = Math.max(Number(inputs.badge ?? 3) * barW, g.measureText(bullTxt).width + 12, g.measureText(bearTxt).width + 12);
  // Layout right of the last bar: [predicted | badge | realised]. It is kept inside the plot (never under the
  // price scale): each half is capped at 15 % of the plot width and the block slides left when there is no room.
  const plotW = Math.max(1, a.right - a.left);
  const half = Math.max(12, Math.min((Number(inputs.width ?? 30) / 2) * barW, plotW * 0.15));
  const want = x(L) + Number(inputs.offset ?? 2) * barW + half;
  const xAxis = Math.max(a.left + half, Math.min(want, a.right - 4 - (on('showProfile') ? half : 0) - badgeW));
  const xReal = xAxis + badgeW;
  const binTop = (i: number) => y(priceAt(minZ + (i + 1) * step));
  const binBot = (i: number) => y(priceAt(minZ + i * step));
  g.setLineDash([]);

  // Heatmap: above the open faint purple → bold blue as density rises; below it the tones swap.
  if (on('showHeatmap'))
    for (let i = 0; i < bins; i++) {
      const f = dens[i] / maxD;
      const bull = minZ + (i + 0.5) * step >= zOpen;
      const faint = bull ? BEAR : BULL;
      const bold = bull ? BULL : BEAR;
      const c = faint.map((v, k) => Math.round(v + (bold[k] - v) * f));
      g.fillStyle = rgba(c, 0.05 + 0.15 * f);
      const yt = binTop(i);
      g.fillRect(xs, yt, xAxis - xs, Math.max(1, binBot(i) - yt));
    }


  if (on('showProfile')) {
    // Predicted (left of the axis), bull half above the open, bear half below.
    for (let i = 0; i < bins; i++) {
      const w = (dens[i] / maxD) * half;
      if (w <= 0) continue;
      const yt = binTop(i);
      g.fillStyle = rgba(i >= split ? BULL : BEAR, fillA);
      g.fillRect(xAxis - w, yt, w, Math.max(1, binBot(i) - yt));
    }
    // Realised (right of the badge).
    if (maxL > 0)
      for (let i = 0; i < bins; i++) {
        const w = (live[i] / maxL) * half;
        if (w <= 0) continue;
        const yt = binTop(i);
        g.fillStyle = rgba(REAL, fillA);
        g.fillRect(xReal, yt, w, Math.max(1, binBot(i) - yt));
      }
    // Outlines.
    const outline = (vals: number[], max: number, ax: number, sign: number, from: number, to: number, col: number[]) => {
      if (to < from) return;
      g.strokeStyle = rgba(col, 1);
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(ax, binBot(from));
      for (let i = from; i <= to; i++) {
        const xx = ax + sign * (vals[i] / max) * half;
        g.lineTo(xx, binBot(i));
        g.lineTo(xx, binTop(i));
      }
      g.lineTo(ax, binTop(to));
      g.stroke();
    };
    outline(dens, maxD, xAxis, -1, 0, split - 1, BEAR);
    outline(dens, maxD, xAxis, -1, split, bins - 1, BULL);
    if (maxL > 0) outline(live, maxL, xReal, 1, 0, bins - 1, REAL);
  }

  if (on('showBias') && totD > 0) {
    const top = y(priceAt(maxZ));
    const bottom = y(priceAt(minZ));
    const divide = top + (bottom - top) * bullFrac;
    g.fillStyle = rgba(BULL, fillA);
    g.fillRect(xAxis, top, badgeW, divide - top);
    g.fillStyle = rgba(BEAR, fillA);
    g.fillRect(xAxis, divide, badgeW, bottom - divide);
    g.fillStyle = '#fff';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const cx = xAxis + badgeW / 2;
    if (divide - top > 30) {
      g.fillText('▲', cx, top + 12);
      g.fillText(bullTxt, cx, top + 28);
    } else g.fillText(`▲ ${bullTxt}`, cx, top - 10);
    if (bottom - divide > 30) {
      g.fillText(bearTxt, cx, bottom - 28);
      g.fillText('▼', cx, bottom - 12);
    } else g.fillText(`${bearTxt} ▼`, cx, bottom + 10);
  }

  // Expected bull / bear levels: density-weighted average price of each half.
  if (on('showLevels')) {
    const w = Math.max(1, Math.round(2 * confidence));
    const level = (from: number, to: number, col: number[]) => {
      let m = 0;
      let mo = 0;
      for (let i = from; i <= to; i++) {
        m += dens[i];
        mo += dens[i] * priceAt(minZ + (i + 0.5) * step);
      }
      if (!(m > 0)) return;
      const yy = Math.round(y(mo / m)) + 0.5;
      g.strokeStyle = rgba(col, 0.12);
      g.lineWidth = w + 4;
      g.setLineDash([]);
      g.beginPath();
      g.moveTo(xs, yy);
      g.lineTo(xAxis, yy);
      g.stroke();
      g.strokeStyle = rgba(col, 1);
      g.lineWidth = w;
      g.setLineDash([6, 4]);
      g.beginPath();
      g.moveTo(xs, yy);
      g.lineTo(xAxis, yy);
      g.stroke();
      g.setLineDash([]);
    };
    level(split, bins - 1, BULL);
    level(0, split - 1, BEAR);
  }

  // Expected high-volume nodes: local density peaks ≥ threshold × peak; the predicted POC always shows.
  if (on('showNodes')) {
    const th = maxD * (Number(inputs.nodeTh ?? 5) / 100);
    let poc = 0;
    for (let i = 1; i < bins; i++) if (dens[i] > dens[poc]) poc = i;
    for (let i = 0; i < bins; i++) {
      const v = dens[i];
      const isPoc = i === poc;
      const node = !isPoc && v >= th && (i === 0 || dens[i - 1] < v) && (i === bins - 1 || dens[i + 1] <= v);
      if (!node && !isPoc) continue;
      const yy = Math.round(y(priceAt(minZ + (i + 0.5) * step))) + 0.5;
      g.strokeStyle = rgba(REAL, 0.18);
      g.lineWidth = Math.max(1, Math.round((isPoc ? 9 : 6) * confidence));
      g.beginPath();
      g.moveTo(xs, yy);
      g.lineTo(xAxis, yy);
      g.stroke();
      g.strokeStyle = rgba(REAL, 1);
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(xs, yy);
      g.lineTo(xAxis, yy);
      g.stroke();
    }
  }
}

/**
 * Liquidity Draw: the nearest three buy-side pools (red, above price) and sell-side pools (green, below) as flat lines
 * across the chart at their current levels, the nearest of each tagged with its side's %.
 */
function drawLiqDraw(a: DrawArgs): void {
  const { g, out, y, data } = a;
  const L = data.close.length - 1;
  const line = (v: number, col: string, w: number) => {
    if (!Number.isFinite(v)) return;
    const yy = Math.round(y(v)) + (w % 2 ? 0.5 : 0);
    g.strokeStyle = col;
    g.lineWidth = w;
    g.setLineDash([]);
    g.beginPath();
    g.moveTo(a.left, yy);
    g.lineTo(a.right, yy);
    g.stroke();
  };
  const tag = (v: number, text: string, bg: string) => {
    if (!Number.isFinite(v)) return;
    g.font = 'bold 11px system-ui, sans-serif';
    const w = g.measureText(text).width + 12;
    const tx = a.right - w - 6;
    const yy = y(v);
    g.fillStyle = bg;
    g.fillRect(tx, yy - 9, w, 18);
    g.fillStyle = '#fff';
    g.textAlign = 'left';
    g.textBaseline = 'middle';
    g.fillText(text, tx + 6, yy);
  };
  line(out.a3?.[L], 'rgba(239,83,80,0.4)', 1);
  line(out.a2?.[L], 'rgba(239,83,80,0.6)', 1);
  line(out.a1?.[L], '#EF5350', 2);
  line(out.b3?.[L], 'rgba(38,166,154,0.4)', 1);
  line(out.b2?.[L], 'rgba(38,166,154,0.6)', 1);
  line(out.b1?.[L], '#26A69A', 2);
  const bs = out.buyside?.[L];
  if (Number.isFinite(bs)) {
    tag(out.a1?.[L], `Buy-side ${bs.toFixed(0)}% (${out.above[L]})`, '#EF5350');
    tag(out.b1?.[L], `Sell-side ${(100 - bs).toFixed(0)}% (${out.below[L]})`, '#26A69A');
  }
}

function drawLinreg(a: DrawArgs): void {
  const { g, out, style, x, y, inputs, data } = a;
  const n = data.close.length;
  const L = n - 1;
  const len = Number(inputs.length);
  const mid = out.mid?.[L];
  const slope = out.slope?.[L];
  if (!Number.isFinite(mid) || !Number.isFinite(slope)) return;
  const dev = out.upper[L] - mid;
  const i0 = L - len + 1;
  const m0 = mid - slope * (len - 1);
  const seg = (id: string, k: number) => {
    const st = style.outputs[id];
    if (!st?.visible) return;
    g.strokeStyle = st.color;
    g.lineWidth = st.width;
    g.beginPath();
    g.moveTo(x(i0), y(m0 + k * dev));
    g.lineTo(x(L), y(mid + k * dev));
    g.stroke();
  };
  if (style.showFills) {
    g.fillStyle = 'rgba(41,98,255,0.07)';
    g.beginPath();
    g.moveTo(x(i0), y(m0 + dev));
    g.lineTo(x(L), y(mid + dev));
    g.lineTo(x(L), y(mid - dev));
    g.lineTo(x(i0), y(m0 - dev));
    g.closePath();
    g.fill();
  }
  seg('upper', 1);
  seg('lower', -1);
  g.setLineDash([6, 4]);
  seg('mid', 0);
  g.setLineDash([]);
  g.lineWidth = 1;
}

/** Number formatting for axes and legends. */
export function fmtVal(v: number, price = false): string {
  if (!Number.isFinite(v)) return '—';
  if (v === 0) return '0';
  const a = Math.abs(v);
  if (price) return a >= 100 ? v.toFixed(2) : a >= 1 ? v.toFixed(4) : v.toPrecision(5);
  if (a >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (a >= 1e4) return (v / 1e3).toFixed(1) + 'K';
  if (a >= 100) return v.toFixed(2);
  if (a >= 1) return v.toFixed(3);
  return v.toFixed(4);
}

function niceStep(span: number, target: number): number {
  const raw = span / Math.max(1, target);
  const p = 10 ** Math.floor(Math.log10(raw));
  const m = raw / p;
  return (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10) * p;
}

// ── Sub-pane DOM ────────────────────────────────────────────────────────────

interface PaneView {
  id: string;
  el: HTMLDivElement;
  canvas: HTMLCanvasElement;
  legend: HTMLDivElement;
  ctx: CanvasRenderingContext2D;
}

export interface PaneHost {
  /** Called when a pane's legend buttons are used. */
  onSettings(instId: string): void;
  /** Builds the legend row content for an instance (shared with the main legend). */
  legendRow(inst: IndicatorInstance, inPane: boolean): HTMLElement;
  /** Bar index under the mouse (undefined = follow the last bar). */
  hoverIndex(): number | undefined;
  setHover(x: number | undefined): void;
  markDirty(): void;
}

export class IndicatorPanes {
  private wrap: HTMLDivElement;
  private views = new Map<string, PaneView>();
  private lastT?: ChartTransform;
  private layoutKey = '';
  /** Pane shown large (the others collapse to their legend bar); not persisted. */
  private maxId?: string;

  constructor(
    private readonly cell: HTMLElement,
    private readonly mainCanvas: HTMLCanvasElement,
    private readonly mgr: IndicatorManager,
    private readonly host: PaneHost,
  ) {
    this.wrap = document.createElement('div');
    this.wrap.className = 'indPanes';
    cell.appendChild(this.wrap);
    new ResizeObserver(() => this.layout()).observe(cell);
    this.rebuild();
  }

  /** Re-creates pane DOM after instances changed. */
  rebuild(): void {
    const wanted = this.mgr.panes();
    for (const [id, v] of this.views)
      if (!wanted.some((w) => w.paneId === id)) {
        v.el.remove();
        this.views.delete(id);
      }
    for (const inst of wanted) {
      let v = this.views.get(inst.paneId);
      if (!v) {
        v = this.createPane(inst);
        this.views.set(inst.paneId, v);
      }
      this.wrap.appendChild(v.el); // keeps instance order
      const row = this.host.legendRow(inst, true);
      this.addPaneButtons(row, inst);
      v.legend.replaceChildren(row);
      v.el.classList.toggle('collapsed', !!inst.collapsed);
    }
    if (this.maxId && !wanted.some((w) => w.paneId === this.maxId)) this.maxId = undefined;
    this.layout();
  }

  /** ▲ ▼ move, ▁ collapse / expand, ⤢ maximise / restore: added to the pane's legend buttons. */
  private addPaneButtons(row: HTMLElement, inst: IndicatorInstance): void {
    const box = row.querySelector('.indLegBtns') ?? row;
    const panes = this.mgr.panes();
    const k = panes.findIndex((p) => p.id === inst.id);
    const mk = (txt: string, title: string, fn: () => void, disabled = false) => {
      const b = document.createElement('button');
      b.className = 'indLegBtn';
      b.textContent = txt;
      b.title = title;
      b.disabled = disabled;
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        fn();
      });
      return b;
    };
    const maxed = this.maxId === inst.paneId;
    box.prepend(
      mk('▲', 'Move pane up', () => this.mgr.movePane(inst.id, -1), k <= 0),
      mk('▼', 'Move pane down', () => this.mgr.movePane(inst.id, 1), k < 0 || k >= panes.length - 1),
      mk(inst.collapsed ? '▣' : '▁', inst.collapsed ? 'Expand pane' : 'Collapse pane to its title bar', () => this.mgr.update(inst.id, { collapsed: !inst.collapsed })),
      mk(maxed ? '❐' : '⤢', maxed ? 'Restore pane sizes' : 'Maximise this pane (others collapse)', () => {
        this.maxId = maxed ? undefined : inst.paneId;
        this.rebuild();
      }),
    );
  }

  private createPane(inst: IndicatorInstance): PaneView {
    const el = document.createElement('div');
    el.className = 'indPane';
    el.dataset.pane = inst.paneId;
    const handle = document.createElement('div');
    handle.className = 'indPaneHandle';
    handle.title = 'Drag to resize';
    const canvas = document.createElement('canvas');
    const legend = document.createElement('div');
    legend.className = 'indLegend indPaneLegend';
    el.append(handle, canvas, legend);
    const ctx = canvas.getContext('2d', { alpha: false })!;

    // Resize by dragging the top edge: grows this pane, shrinks the main chart.
    handle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      const y0 = e.clientY;
      const cur = this.mgr.get(inst.id);
      if (cur?.collapsed) this.mgr.update(cur.id, { collapsed: false });
      this.maxId = undefined;
      const h0 = cur?.paneHeight ?? 120;
      const move = (ev: PointerEvent) => {
        const h = Math.max(40, Math.min(this.cell.clientHeight * MAX_PANES_FRACTION, h0 + (y0 - ev.clientY)));
        const c = this.mgr.get(inst.id);
        if (c) c.paneHeight = Math.round(h);
        this.layout();
      };
      const up = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', up);
        const c = this.mgr.get(inst.id);
        if (c) this.mgr.update(c.id, { paneHeight: c.paneHeight });
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
    });
    // Wheel / drag on a pane pans & zooms the main chart (forwarded).
    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.mainCanvas.dispatchEvent(new WheelEvent('wheel', { deltaX: e.deltaX, deltaY: e.deltaY, shiftKey: e.shiftKey, clientX: e.clientX, clientY: this.mainCanvas.getBoundingClientRect().top + 10, bubbles: true, cancelable: true }));
      },
      { passive: false },
    );
    canvas.addEventListener('mousedown', (e) => this.mainCanvas.dispatchEvent(new MouseEvent('mousedown', { clientX: e.clientX, clientY: e.clientY, button: e.button, bubbles: true })));
    canvas.addEventListener('dblclick', () => this.mainCanvas.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    return { id: inst.paneId, el, canvas, legend, ctx };
  }

  /** Sizes panes and shrinks the main canvas to leave room for them. */
  layout(): void {
    const panes = this.mgr.panes();
    const cellH = this.cell.clientHeight;
    const small = (p: IndicatorInstance) => (this.maxId !== undefined && this.maxId !== p.paneId) || !!p.collapsed || !p.visible;
    const want = (p: IndicatorInstance) => (small(p) ? HDR : this.maxId === p.paneId ? Math.max(80, cellH * 0.7) : (p.paneHeight ?? 120));
    let total = panes.reduce((s, p) => s + want(p), 0);
    const maxTotal = Math.max(0, cellH * (this.maxId ? 0.85 : MAX_PANES_FRACTION));
    const k = total > maxTotal && total > 0 ? maxTotal / total : 1;
    total = 0;
    for (const p of panes) {
      const v = this.views.get(p.paneId);
      if (!v) continue;
      const h = small(p) ? HDR : Math.max(30, Math.floor(want(p) * k));
      v.el.style.height = `${h}px`;
      total += h;
    }
    const key = `${total}|${cellH}`;
    this.wrap.style.height = `${total}px`;
    this.wrap.hidden = total === 0;
    if (total > 0) {
      this.mainCanvas.style.height = `calc(100% - ${total}px)`;
      this.mainCanvas.style.bottom = 'auto';
    } else {
      this.mainCanvas.style.removeProperty('height');
      this.mainCanvas.style.removeProperty('bottom');
    }
    if (key !== this.layoutKey) {
      this.layoutKey = key;
      this.host.markDirty();
    }
    if (this.lastT) this.render(this.lastT);
  }

  /** Draws every pane against the main chart's transform. */
  render(t: ChartTransform): void {
    this.lastT = t;
    const data = this.mgr.ohlcv;
    const hover = this.host.hoverIndex();
    for (const inst of this.mgr.panes()) {
      const v = this.views.get(inst.paneId);
      if (v) this.drawPane(v, inst, t, data, hover);
    }
  }

  private drawPane(v: PaneView, inst: IndicatorInstance, t: ChartTransform, data: Ohlcv, hover: number | undefined): void {
    const dpr = window.devicePixelRatio || 1;
    const W = v.canvas.clientWidth;
    const H = v.canvas.clientHeight;
    if (W === 0 || H === 0) return;
    if (v.canvas.width !== Math.round(W * dpr) || v.canvas.height !== Math.round(H * dpr)) {
      v.canvas.width = Math.round(W * dpr);
      v.canvas.height = Math.round(H * dpr);
    }
    const g = v.ctx;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = col().bg;
    g.fillRect(0, 0, W, H);
    g.strokeStyle = '#3a2a20';
    g.beginPath();
    g.moveTo(0, 0.5);
    g.lineTo(W, 0.5);
    g.stroke();

    if (H <= HDR + 2) return;
    const def = this.mgr.defOf(inst.indicatorId);
    const out = def ? this.mgr.result(inst.id) : undefined;
    const plotR = t.plotRight;
    if (!def || !out || !inst.visible) {
      g.fillStyle = col().text;
      g.font = AXIS_FONT;
      g.fillText(inst.error ? `⚠ ${inst.error}` : inst.visible ? 'Waiting for data…' : 'Hidden', 8, H - 10);
      return;
    }
    const n = data.close.length;
    const first = t.first;
    const last = Math.min(t.last, n - 1);
    const top = 22; // room for the legend
    const bottom = H - 6;

    // Value range.
    let lo = Infinity;
    let hi = -Infinity;
    if (def.range) [lo, hi] = def.range;
    else {
      for (const o of def.outputs) {
        if (!inst.style.outputs[o.id]?.visible) continue;
        const s = out[o.id];
        const off = o.offset ? Math.round(o.offset(inst.inputs)) : 0;
        for (let i = Math.max(0, first - off); i <= Math.min(n - 1, last - off); i++) {
          const x = s[i];
          if (!Number.isFinite(x)) continue;
          if (x < lo) lo = x;
          if (x > hi) hi = x;
        }
        if (o.kind === 'histogram') {
          lo = Math.min(lo, 0);
          hi = Math.max(hi, 0);
        }
      }
      if (inst.style.showLevels && lo <= hi) for (const l of def.levels ?? []) if (l.value >= lo - (hi - lo) && l.value <= hi + (hi - lo)) {
        lo = Math.min(lo, l.value);
        hi = Math.max(hi, l.value);
      }
      if (!(lo <= hi)) {
        lo = 0;
        hi = 1;
      }
      if (hi - lo < 1e-12) {
        lo -= 1;
        hi += 1;
      }
      const pad = (hi - lo) * 0.08;
      lo -= pad;
      hi += pad;
    }
    const y = (val: number) => bottom - ((val - lo) / (hi - lo)) * (bottom - top);

    // Grid + axis.
    g.font = AXIS_FONT;
    g.textBaseline = 'middle';
    const step = niceStep(hi - lo, Math.max(2, Math.floor((bottom - top) / 28)));
    for (let val = Math.ceil(lo / step) * step; val <= hi; val += step) {
      const yy = Math.round(y(val)) + 0.5;
      g.strokeStyle = col().grid;
      g.beginPath();
      g.moveTo(0, yy);
      g.lineTo(plotR, yy);
      g.stroke();
      g.fillStyle = col().text;
      g.fillText(fmtVal(Math.abs(val) < step / 1e6 ? 0 : val), plotR + 6, yy);
    }
    g.strokeStyle = '#3a2a20';
    g.beginPath();
    g.moveTo(plotR + 0.5, 0);
    g.lineTo(plotR + 0.5, H);
    g.stroke();

    g.save();
    g.beginPath();
    g.rect(0, 0, plotR, H);
    g.clip();
    if (inst.style.showLevels)
      for (const l of def.levels ?? []) {
        if (l.value < lo || l.value > hi) continue;
        g.strokeStyle = l.color;
        g.setLineDash(l.dash ? [4, 4] : []);
        const yy = Math.round(y(l.value)) + 0.5;
        g.beginPath();
        g.moveTo(0, yy);
        g.lineTo(plotR, yy);
        g.stroke();
        g.setLineDash([]);
      }
    // RSI-style band fill between the outer levels of bounded oscillators.
    if (def.range && inst.style.showLevels && (def.levels?.length ?? 0) >= 2) {
      const vals = def.levels!.map((l) => l.value);
      const a = y(Math.max(...vals));
      const b = y(Math.min(...vals));
      g.fillStyle = 'rgba(126,87,194,0.07)';
      g.fillRect(0, a, plotR, b - a);
    }
    const barW = barWidthOf(t);
    drawIndicator({ g, def, style: inst.style, inputs: inst.inputs, out, data, x: (i) => t.barIndexToX(i), y, barW, first, last, left: 0, right: plotR, zeroY: y(Math.max(lo, Math.min(hi, 0))) });
    if (hover !== undefined && hover >= first && hover <= last) {
      const xx = Math.round(t.barIndexToX(hover)) + 0.5;
      g.strokeStyle = 'rgba(200,210,230,0.35)';
      g.setLineDash([3, 3]);
      g.beginPath();
      g.moveTo(xx, 0);
      g.lineTo(xx, H);
      g.stroke();
      g.setLineDash([]);
    }
    g.restore();

    // Last-value tags on the axis (TradingView style).
    const at = hover !== undefined && hover >= 0 && hover < n ? hover : n - 1;
    for (const o of def.outputs) {
      const st = inst.style.outputs[o.id];
      const val = out[o.id]?.[at];
      if (!st?.visible || !Number.isFinite(val) || o.offset) continue;
      const yy = Math.max(top - 6, Math.min(bottom, y(val)));
      const txt = fmtVal(val);
      const w = g.measureText(txt).width + 8;
      g.fillStyle = o.kind === 'histogram' ? (val >= 0 ? o.color : o.color2 ?? o.color) : st.color;
      g.fillRect(plotR + 1, yy - 7, Math.min(W - plotR - 1, w), 14);
      g.fillStyle = '#fff';
      g.fillText(txt, plotR + 5, yy);
    }
    g.textBaseline = 'alphabetic';
  }

  /** Legend value refresh for pane rows (they hold spans marked data-out). */
  get legends(): HTMLElement[] {
    return [...this.views.values()].map((v) => v.legend);
  }
}
