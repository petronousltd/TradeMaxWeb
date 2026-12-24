/**
 * Draws the Positions Profile (src/indicators/positionsProfile.ts) — the "Positions" chart type: the profile as
 * people (blue = buyers, orange = sellers) in the empty space right of the live candle, the active node coloured by
 * who is winning / trapped / underwater, the "they step in" and "they have to get out" bands across the chart, the air
 * pocket to the next node, bounce / break projection paths and a dashboard. Called from indicatorPanes.drawIndicator.
 */
import type { DrawArgs } from './indicatorPanes';
import { panelPos } from './panelDrag';
import { EV_NAME, positionsNow, twoPropZ, wilson, activeContexts, nodeState, optsOf, profileAt, rangeStart, type PPContext, type PPProfile } from '../indicators/positionsProfile';

const BLUE = '91,155,213';
const ORANGE = '245,166,35';
const RED = '229,72,77';
const GREY = '200,200,205';

let memo: { key: string; pr?: PPProfile } | undefined;

export function drawPositions(a: DrawArgs): void {
  const { g, out, data, x, y, inputs } = a;
  const n = data.close.length;
  const L = n - 1;
  if (n < 30) return;
  const o = optsOf(inputs);
  const end = L - 1; // closed bars only
  const vis = o.mode === 'Visible range';
  const from = vis ? Math.max(0, a.first) : rangeStart(data, end, o);
  const to = vis ? Math.min(end, a.last) : end;
  const key = `${n}|${data.time[end]}|${data.close[end]}|${JSON.stringify(inputs)}|${from}|${to}`;
  if (!memo || memo.key !== key) memo = { key, pr: profileAt(data, from, to, o) };
  const pr = memo.pr;
  if (!pr || !(pr.max > 0)) return;
  const close = data.close[L];
  const atrNow = out._atr?.[0] ?? NaN;
  const cs = activeContexts(pr, close, o.depthPct, o.depthAtr, atrNow);
  const primary = cs.inside ?? cs.below ?? cs.above;
  const shown: PPContext[] = [];
  if (primary) shown.push(primary);
  if (inputs.showAbove !== false && cs.above && cs.above !== primary) shown.push(cs.above);
  if (cs.inside && cs.below && inputs.showAbove !== false) shown.push(cs.below);
  const activeNodes = new Set(shown.map((c) => c.node));

  const W = a.right - a.left;
  const maxW = Math.max(60, (W * Number(inputs.widthPct ?? 24)) / 100);
  const xLive = x(L) + a.barW;
  const x0 = Math.max(a.left + W * 0.45, Math.min(xLive + Math.max(70, 8 * a.barW), a.right - maxW - 8));
  const dec = Math.max(0, Math.min(6, Math.ceil(-Math.log10(pr.step)) + 1));
  const f = (v: number) => v.toFixed(dec);

  g.save();
  // ── Trade boxes (long / short) on defended nodes: red = risk, teal = reward ──
  const bx = out._boxes;
  if (inputs.boxes !== false && bx && bx.length) {
    for (let k = 0; k + 6 < bx.length; k += 7) {
      const at = bx[k + 1];
      const endAt = bx[k + 5];
      if (endAt < a.first || at > a.last) continue;
      const xa = x(at) + a.barW / 2;
      const xb = Math.max(xa + 3, x(endAt) + a.barW / 2);
      const ye = y(bx[k + 2]);
      const ys = y(bx[k + 3]);
      const yt = y(bx[k + 4]);
      const res = bx[k + 6];
      g.fillStyle = res === -1 ? 'rgba(239,83,80,.24)' : 'rgba(239,83,80,.13)';
      g.fillRect(xa, Math.min(ye, ys), xb - xa, Math.abs(ys - ye));
      g.fillStyle = res === 1 ? 'rgba(38,166,154,.28)' : 'rgba(38,166,154,.13)';
      g.fillRect(xa, Math.min(ye, yt), xb - xa, Math.abs(yt - ye));
      g.strokeStyle = bx[k] > 0 ? 'rgba(91,155,213,.9)' : 'rgba(245,166,35,.9)';
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(xa, ye);
      g.lineTo(xb, ye);
      g.stroke();
      if (xb - xa > 26) {
        g.font = '9px system-ui, sans-serif';
        g.textAlign = 'left';
        g.textBaseline = 'middle';
        g.fillStyle = 'rgba(230,230,235,.85)';
        g.fillText(`${bx[k] > 0 ? 'LONG' : 'SHORT'}${res === 1 ? ' ✓' : res === -1 ? ' ✗' : ''}`, xa + 3, (ye + yt) / 2);
      }
    }
  }
  // ── Bands across the chart (under the profile) ──
  const band = (lo: number, hi: number, rgb: string, alpha: number) => {
    const yt = y(hi);
    const yb = y(lo);
    g.fillStyle = `rgba(${rgb},${alpha})`;
    g.fillRect(a.left, Math.min(yt, yb), x0 + maxW - a.left, Math.abs(yb - yt));
  };
  const hline = (v: number, rgb: string, alpha: number, dash: number[] = []) => {
    g.strokeStyle = `rgba(${rgb},${alpha})`;
    g.lineWidth = 1.5;
    g.setLineDash(dash);
    g.beginPath();
    g.moveTo(a.left, Math.round(y(v)) + 0.5);
    g.lineTo(x0 + maxW, Math.round(y(v)) + 0.5);
    g.stroke();
    g.setLineDash([]);
  };
  const text = (s: string, px: number, py: number, rgb: string, size: number, align: CanvasTextAlign = 'left', bold = true) => {
    g.font = `${bold ? '600 ' : ''}${size}px system-ui, sans-serif`;
    g.textAlign = align;
    g.textBaseline = 'middle';
    g.fillStyle = `rgb(${rgb})`;
    g.fillText(s, px, py);
  };
  shown.forEach((cx, k) => {
    const main = k === 0;
    const al = main ? 1 : 0.55;
    const isLong = cx.side === 'long';
    band(cx.stepIn[0], cx.stepIn[1], BLUE, 0.16 * al);
    band(cx.getOut[0], cx.getOut[1], RED, 0.16 * al);
    const stepEdge = isLong ? cx.stepIn[1] : cx.stepIn[0];
    const outEdge = isLong ? cx.node.bot : cx.node.top;
    hline(stepEdge, BLUE, 0.95 * al);
    hline(outEdge, RED, 0.95 * al);
    const sz = main ? 14 : 11;
    const off = main ? 11 : 9;
    text('they step in', a.left + 10, y(stepEdge) + (isLong ? -off : off), BLUE, sz);
    text('they have to get out', a.left + 10, y(outEdge) + (isLong ? off : -off), RED, sz);
    // Air pocket to the next node.
    if (Number.isFinite(cx.next)) {
      const y1 = y(outEdge);
      const y2 = y(cx.next);
      g.fillStyle = `rgba(255,255,255,${0.035 * al})`;
      g.fillRect(a.left, Math.min(y1, y2), x0 - a.left, Math.abs(y2 - y1));
      hline(cx.next, GREY, 0.45 * al, [3, 4]);
      if (Math.abs(y2 - y1) > 18) text(cx.gap?.thin === false ? 'air pocket' : 'nobody to catch it', x0 - 10, (y1 + y2) / 2, GREY, main ? 12 : 10, 'right', false);
    }
  });

  // ── Profile: people (or bars) per row ──
  const rows = pr.vol.length;
  const nodeOfRow = new Array<number>(rows).fill(-1);
  pr.nodes.forEach((nd, k) => {
    for (let r = nd.r0; r <= nd.r1; r++) nodeOfRow[r] = k;
  });
  const rowH = Math.abs(y(pr.lo) - y(pr.lo + pr.step));
  const people = inputs.style !== 'Bars' && rowH >= 4;
  let dots = 0;
  g.strokeStyle = `rgba(${GREY},0.35)`;
  g.setLineDash([2, 3]);
  g.beginPath();
  g.moveTo(x0 - 2, y(pr.lo + rows * pr.step));
  g.lineTo(x0 - 2, y(pr.lo));
  g.stroke();
  g.setLineDash([]);
  for (let r = 0; r < rows; r++) {
    const v = pr.vol[r];
    if (!(v > 0)) continue;
    const yt = y(pr.lo + (r + 1) * pr.step);
    const yb = y(pr.lo + r * pr.step);
    const h = Math.abs(yb - yt);
    const len = (v / pr.max) * maxW;
    const k = nodeOfRow[r];
    const nd = k >= 0 ? pr.nodes[k] : undefined;
    // Buyers blue, sellers orange; buyers above the live price are underwater → red. Active node brighter.
    const rowMid = pr.lo + (r + 0.5) * pr.step;
    const cBuy = rowMid > close ? RED : BLUE;
    const cSell = ORANGE;
    const alpha = nd && activeNodes.has(nd) ? 0.95 : nd ? 0.7 : 0.45;
    const bs = pr.buy[r] / v;
    if (people && dots < 6000) {
      const s = Math.min(h * 0.92, 10);
      const gap = s * 0.95;
      const cnt = Math.max(1, Math.floor(len / gap));
      const cy = (yt + yb) / 2;
      for (let j = 0; j < cnt; j++, dots++) {
        // Scatter buyers and sellers through the row in their real proportion.
        const t = (j * 0.618034 + r * 0.371) % 1;
        g.fillStyle = `rgba(${t < bs ? cBuy : cSell},${alpha})`;
        const px = x0 + j * gap + gap / 2;
        g.beginPath();
        g.arc(px, cy - s * 0.2, s * 0.2, 0, Math.PI * 2);
        g.fill();
        g.beginPath();
        g.ellipse(px, cy + s * 0.28, s * 0.3, s * 0.22, 0, Math.PI, 0);
        g.fill();
      }
    } else {
      const hh = Math.max(1, h - 1);
      g.fillStyle = `rgba(${cBuy},${alpha})`;
      g.fillRect(x0, Math.min(yt, yb), len * bs, hh);
      g.fillStyle = `rgba(${cSell},${alpha})`;
      g.fillRect(x0 + len * bs, Math.min(yt, yb), len * (1 - bs), hh);
    }
  }
  // Colour key under the profile.
  {
    const ky = Math.max(y(pr.lo), y(pr.lo + rows * pr.step)) + 14;
    let kx = x0;
    for (const [rgb, label] of [[BLUE, 'buyers'], [ORANGE, 'sellers'], [RED, 'buyers underwater']] as const) {
      g.fillStyle = `rgb(${rgb})`;
      g.beginPath();
      g.arc(kx + 4, ky, 4, 0, Math.PI * 2);
      g.fill();
      text(label, kx + 12, ky, rgb, 11, 'left', false);
      g.font = '11px system-ui, sans-serif';
      kx += 22 + g.measureText(label).width;
    }
  }
  // Node labels: who is winning, and the buyers' estimated P&L.
  for (const cx of shown) {
    const nd = cx.node;
    const s = nodeState(nd, close);
    const msg = s === 'above' ? 'buyers winning · sellers trapped' : s === 'below' ? 'sellers winning · buyers underwater' : 'contested';
    const rgb = s === 'above' ? BLUE : s === 'below' ? RED : GREY;
    const z = atrNow > 0 && Number.isFinite(nd.avgBuy) ? (close - nd.avgBuy) / atrNow : NaN;
    const pnl = Number.isFinite(z) ? ` · buyers ${z >= 0 ? '+' : ''}${z.toFixed(1)} ATR` : '';
    text(msg + pnl, x0 + 4, y(nd.top) - 9, rgb, 11);
    // Just past the widest row of the node, clear of the people.
    let wide = 0;
    for (let r = nd.r0; r <= nd.r1; r++) wide = Math.max(wide, pr.vol[r]);
    const lx = x0 + (wide / pr.max) * maxW + 6;
    if (lx + 90 < a.right) text('a lot of positions', lx, y(nd.poc), GREY, 10, 'left', false);
  }
  const labelled = new Set(shown.map((c) => c.gap));
  for (const gp of pr.gaps) if (gp.thin && !labelled.has(gp) && Math.abs(y(gp.top) - y(gp.bot)) > 14) text('almost nobody', x0 + 6, (y(gp.top) + y(gp.bot)) / 2, GREY, 10, 'left', false);

  // ── Projection paths: bounce at the step-in band, break to the next node ──
  if (inputs.arrows !== false && primary && primary !== cs.inside) {
    const isLong = primary.side === 'long';
    const stepEdge = isLong ? primary.stepIn[1] : primary.stepIn[0];
    const px = x(L) + a.barW / 2;
    const midX = px + (x0 - px) * 0.35;
    const endX = px + (x0 - px) * 0.75;
    g.lineWidth = 2;
    g.setLineDash([2, 4]);
    g.strokeStyle = `rgba(${BLUE},0.9)`;
    g.beginPath();
    g.moveTo(px, y(close));
    g.lineTo(midX, y(stepEdge));
    g.stroke();
    if (Number.isFinite(primary.next)) {
      g.strokeStyle = `rgba(${RED},0.9)`;
      g.beginPath();
      g.moveTo(midX, y(stepEdge));
      g.lineTo(endX, y(primary.next));
      g.stroke();
    }
    g.setLineDash([]);
    const dot = (cx: number, cy: number, rgb: string) => {
      g.fillStyle = `rgb(${rgb})`;
      g.beginPath();
      g.arc(cx, cy, 4.5, 0, Math.PI * 2);
      g.fill();
    };
    dot(midX, y(stepEdge), BLUE);
    if (Number.isFinite(primary.next)) dot(endX, y(primary.next), RED);
  }

  // ── Dashboard ──
  if (inputs.dash !== false) {
    const st = out._stats ?? [];
    const lines: Array<[string, string]> = [];
    lines.push([`Positions · ${o.mode}${vis ? '' : ` · ${to - from + 1} bars`} · ${rows} rows`, '230,230,235']);
    if (primary) {
      const s = nodeState(primary.node, close);
      const who = s === 'above' ? 'ABOVE → buyers winning / sellers trapped' : s === 'below' ? 'BELOW → sellers winning / buyers underwater' : 'INSIDE → contested';
      lines.push([`Node ${f(primary.node.bot)}–${f(primary.node.top)} (POC ${f(primary.node.poc)}) · price ${who}`, s === 'above' ? BLUE : s === 'below' ? RED : GREY]);
      lines.push([`Step in ${f(primary.stepIn[0])}–${f(primary.stepIn[1])} · Get out ${f(primary.getOut[0])}–${f(primary.getOut[1])}`, '210,210,215']);
      if (Number.isFinite(primary.next)) {
        const edge = primary.side === 'long' ? primary.node.bot : primary.node.top;
        const gp = primary.gap;
        lines.push([`Air pocket ${f(edge)} → ${f(primary.next)} (${f(Math.abs(edge - primary.next))}${gp ? `, LVN ${Math.round(gp.meanPct * 100)}% of max` : ''})`, '210,210,215']);
      }
    }
    // Live (recomputed every frame with the forming bar): who is trapped, who just came in, who may be getting out.
    const nw = positionsNow(data, pr, to, Number(inputs.recent ?? 10));
    const p0 = (v: number) => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : '–');
    lines.push([`Now (est.): trapped buyers ${p0(nw.trappedBuy)} of buy volume (avg entry ${Number.isFinite(nw.trappedBuyAt) ? f(nw.trappedBuyAt) : '–'}) · trapped sellers ${p0(nw.trappedSell)} (avg ${Number.isFinite(nw.trappedSellAt) ? f(nw.trappedSellAt) : '–'})`, '235,200,120']);
    lines.push([`Last ${inputs.recent ?? 10} bars: ${p0(nw.newPct)} of the volume just entered (${p0(nw.newBuyShare)} buys) · possible exits: trapped buyers selling ${nw.trappedBuy >= 0.02 ? `≤${p0(nw.exitLong)}` : "(almost none trapped)"} · trapped sellers covering ${nw.trappedSell >= 0.02 ? `≤${p0(nw.exitShort)}` : "(almost none trapped)"}`, '235,200,120']);
    const last = out._last;
    if (last && last.length) {
      const t = new Date(data.time[last[1]]);
      lines.push([`Last event: ${EV_NAME[last[0]]} (${last[2] > 0 ? 'node below' : 'node above'}) ${t.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`, '210,210,215']);
    }
    const [tests = 0, def = 0, brk = 0, runs = 0, runBars = 0, runAtr = 0, cT = 0, cD = 0] = st;
    const pc = (v: number) => `${Math.round(v * 100)}%`;
    if (tests > 0 || brk > 0) {
      const [lo, hi] = wilson(def, tests);
      lines.push([`Out-of-sample: nodes defended ${def} of ${tests} tests (${pc(def / Math.max(1, tests))}, 95% ${pc(lo)}–${pc(hi)}) · ${inputs.confirm ?? 'Close back'}`, '245,179,1']);
      const z = twoPropZ(def, tests, cD, cT);
      const sig = Number.isFinite(z) && z >= 1.96 && tests >= 30 && cT >= 30;
      lines.push([
        cT > 0 ? `Thin areas, same rules: ${pc(cD / cT)} of ${cT} · z ${z.toFixed(1)} · ${sig ? '✓ significant: nodes hold more' : 'no proven edge over thin areas'}` : 'Thin areas: no control tests yet',
        sig ? '38,166,154' : '239,154,80',
      ]);
      lines.push([`${brk} breaks · ${pc(runs / Math.max(1, brk))} ran to next node${runs ? ` (avg ${(runAtr / runs).toFixed(1)} ATR in ${Math.round(runBars / runs)} bars)` : ''}`, '210,210,215']);
    } else lines.push(['History: no tests measured yet', '160,160,165']);
    const bs = out._boxStats;
    if (inputs.boxes !== false && bs && bs.length === 5) {
      const [bw, bl, rr, bn, bbw] = bs;
      const nT = bw + bl;
      const be = 1 / (1 + rr);
      const exp = nT ? (bw * rr - bl) / nT : 0;
      lines.push([
        nT
          ? `Boxes 1:${rr}${inputs.boxFrom === 'A lot of positions (POC)' ? ' at POC' : ''}: ${nT} trades · win ${pc(bw / nT)} (need ${pc(be)}) · ${exp >= 0 ? '+' : ''}${exp.toFixed(2)} R/trade · same box every ${o.step} bars: ${bn ? pc(bbw / bn) : '–'}${nT < 30 ? ' · too few trades to judge' : ''}`
          : `Boxes 1:${rr}: no closed trades yet`,
        nT && exp > 0 && nT >= 30 ? '38,166,154' : '245,179,1',
      ]);
    }
    lines.push([`Buy/sell split: ${pr.realDelta ? 'real delta' : 'estimated from closes'} · context, not a prediction · not advice`, '150,150,155']);
    g.font = '12px system-ui, sans-serif';
    const w = Math.max(...lines.map(([s]) => g.measureText(s).width)) + 20;
    const { x: bx, y: by } = panelPos('ind:positionsprofile', Math.max(a.left + 8, a.right - w - 10), 34, w, lines.length * 17 + 8);
    g.fillStyle = 'rgba(12,14,20,0.82)';
    g.strokeStyle = `rgba(${BLUE},0.5)`;
    g.lineWidth = 1;
    g.fillRect(bx, by, w, lines.length * 17 + 8);
    g.strokeRect(bx + 0.5, by + 0.5, w - 1, lines.length * 17 + 7);
    lines.forEach(([s, rgb], i) => text(s, bx + 8, by + 13 + i * 17, rgb, 12, 'left', i === 0));
  }
  g.restore();
}
