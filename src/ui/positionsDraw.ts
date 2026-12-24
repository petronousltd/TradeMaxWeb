/**
 * Draws the Positions Profile (src/indicators/positionsProfile.ts) — the "Positions" chart type: the profile as
 * people (blue = buyers, orange = sellers) in the empty space right of the live candle, the active node coloured by
 * who is winning / trapped / underwater, the "they step in" and "they have to get out" bands across the chart, the air
 * pocket to the next node, bounce / break projection paths and a dashboard. Called from indicatorPanes.drawIndicator.
 */
import type { DrawArgs } from './indicatorPanes';
import { panelPos } from './panelDrag';
import { BREAK_MIN_RISK_ATR, DIR_NAME, EV_NAME, KIND_NAME, setupVerdict, type PPSetupStats, positionsNow, twoPropZ, wilson, activeContexts, nodeState, optsOf, profileAt, rangeStart, type PPContext, type PPProfile } from '../indicators/positionsProfile';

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

  // Each setup kind's out-of-sample record (n, wins, ΣR, ΣR²) and verdict.
  const ssArr = out._setStats ?? [];
  const sstat = (k: number): PPSetupStats => ({ n: ssArr[k * 4] ?? 0, wins: ssArr[k * 4 + 1] ?? 0, sumR: ssArr[k * 4 + 2] ?? 0, sumR2: ssArr[k * 4 + 3] ?? 0 });
  const verdict = [0, 1, 2].map((k) => setupVerdict(sstat(k)));
  const kindOn = [inputs.setPoc !== false, inputs.setDef !== false, inputs.setBreak !== false];
  const KSHORT = ['POC', 'BAND', 'BREAK'];
  const pf = out._perf ?? [];
  const dirIdx = pf.length >= 35 ? pf[33] : 0;
  let dashBottom = 34;

  g.save();
  // ── Trade setup boxes (long / short): red = risk, teal = reward; label = side, setup, result ──
  const bx = out._boxes;
  if (inputs.boxes !== false && bx && bx.length) {
    // Only the newest N boxes in view; labels skip spots another label already took.
    const maxB = Math.max(1, Number(inputs.maxBoxes ?? 20));
    const idx: number[] = [];
    for (let k = bx.length - 9; k >= 0 && idx.length < maxB; k -= 9) if (bx[k + 5] >= a.first && bx[k + 1] <= a.last && !(inputs.onlyProven === true && verdict[bx[k + 7]] !== 'proven')) idx.push(k);
    const labelsAt: Array<[number, number]> = [];
    for (const k of idx.reverse()) {
      const at = bx[k + 1];
      const endAt = bx[k + 5];
      if (endAt < a.first || at > a.last) continue;
      const xa = x(at) + a.barW / 2;
      const xb = Math.max(xa + 3, x(endAt) + a.barW / 2);
      const ye = y(bx[k + 2]);
      const ys = y(bx[k + 3]);
      const yt = y(bx[k + 4]);
      const res = bx[k + 6];
      g.fillStyle = res === -1 ? 'rgba(239,83,80,.18)' : 'rgba(239,83,80,.09)';
      g.fillRect(xa, Math.min(ye, ys), xb - xa, Math.abs(ys - ye));
      g.fillStyle = res === 1 ? 'rgba(38,166,154,.2)' : 'rgba(38,166,154,.09)';
      g.fillRect(xa, Math.min(ye, yt), xb - xa, Math.abs(yt - ye));
      g.strokeStyle = bx[k] > 0 ? 'rgba(91,155,213,.9)' : 'rgba(245,166,35,.9)';
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(xa, ye);
      g.lineTo(xb, ye);
      g.stroke();
      const ly = (ye + yt) / 2;
      if (xb - xa > 26 && !labelsAt.some(([lx, lyy]) => Math.abs(lx - xa) < 70 && Math.abs(lyy - ly) < 12)) {
        labelsAt.push([xa, ly]);
        g.font = '9px system-ui, sans-serif';
        g.textAlign = 'left';
        g.textBaseline = 'middle';
        g.fillStyle = 'rgba(230,230,235,.85)';
        g.fillText(`${bx[k] > 0 ? 'LONG' : 'SHORT'} ${KSHORT[bx[k + 7]] ?? ''}${res === 1 ? ' ✓' : res === -1 ? ' ✗' : ' (open)'}`, xa + 3, (ye + yt) / 2);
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
    // Who: a node below price is held by buyers (long), one above by sellers (short).
    const who = isLong ? 'buyers (longs)' : 'sellers (shorts)';
    text(`${who} step in ${f(cx.stepIn[0])}–${f(cx.stepIn[1])}`, a.left + 10, y(stepEdge) + (isLong ? -off : off), BLUE, sz);
    text(`${who} have to get out ${isLong ? 'below' : 'above'} ${f(outEdge)}`, a.left + 10, y(outEdge) + (isLong ? off : -off), RED, sz);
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
    // Who holds the busiest row (long = buyers, short = sellers), how much, and the node's average entries.
    const rp = Math.max(nd.r0, Math.min(nd.r1, Math.floor((nd.poc - pr.lo) / pr.step)));
    const rb = pr.buy[rp] || 0;
    const rs = pr.sell[rp] || 0;
    const kv = (v: number) => (v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e4 ? `${(v / 1e3).toFixed(0)}k` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}k` : v.toFixed(0));
    const longRow = rb >= rs;
    const share = rb + rs > 0 ? Math.round((100 * (longRow ? rb : rs)) / (rb + rs)) : 50;
    const l1 = `a lot of positions @ ${f(nd.poc)} · ${share}% ${longRow ? 'LONG (buyers)' : 'SHORT (sellers)'}`;
    const l2 = `vol ${kv(rb + rs)}: long ${kv(rb)} / short ${kv(rs)} · avg entry long ${Number.isFinite(nd.avgBuy) ? f(nd.avgBuy) : '–'} / short ${Number.isFinite(nd.avgSell) ? f(nd.avgSell) : '–'}`;
    g.font = '600 10px system-ui, sans-serif';
    const tw = Math.max(g.measureText(l1).width, g.measureText(l2).width * 0.92);
    // Right of the people when it fits, otherwise over them on a dark backing.
    const tx = Math.max(x0 + 2, Math.min(lx, a.right - tw - 6));
    if (tx + 60 < a.right) {
      if (tx < lx) {
        g.fillStyle = 'rgba(13,17,23,0.82)';
        g.fillRect(tx - 3, y(nd.poc) - 12, Math.min(tw + 6, a.right - tx), 25);
      }
      text(l1, tx, y(nd.poc) - 5, longRow ? BLUE : ORANGE, 10, 'left', true);
      text(l2, tx, y(nd.poc) + 7, '190,190,198', 9, 'left', false);
    }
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
    if (inputs.boxes !== false && ssArr.length >= 15) {
      const rr = dirIdx === 2 ? +(1 / ssArr[14]).toFixed(2) : ssArr[14];
      const VTXT = { proven: '✓ proven edge', positive: '~ positive, not proven', losing: '✗ losing', none: 'no closed trades' };
      for (const k of [0, 1, 2]) {
        if (!kindOn[k]) continue;
        const st = sstat(k);
        const v = verdict[k];
        const mean = st.n ? st.sumR / st.n : 0;
        const avgRr = k === 2 && st.wins ? (st.sumR + (st.n - st.wins)) / st.wins : rr;
        const need = 1 / (1 + avgRr);
        lines.push([
          st.n
            ? `${KIND_NAME[k]}${k === 2 ? ' (to next node)' : ` 1:${rr}`}: ${st.n} trades · win ${pc(st.wins / st.n)} (need ${pc(need)}) · ${mean >= 0 ? '+' : ''}${mean.toFixed(2)} R/trade · ${VTXT[v]}`
            : `${KIND_NAME[k]}: no closed trades yet`,
          v === 'proven' ? '38,166,154' : v === 'losing' ? '239,83,80' : '245,179,1',
        ]);
      }
      const bn = ssArr[12];
      if (bn) lines.push([`Control: the POC box taken every ${o.step} bars wins ${pc(ssArr[13] / bn)} of ${bn}`, '160,160,165']);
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
    dashBottom = by + lines.length * 17 + 8;
  }
  // ── Watch now: where each setup would trigger next from the live profile, plus open trades ──
  if (inputs.boxes !== false && inputs.dash !== false) {
    const rr = Number(inputs.rr ?? 1.5);
    const buf = Number(inputs.stopAtr ?? 0.1) * (atrNow > 0 ? atrNow : 0);
    const minRr = Number(inputs.breakMinRr ?? 1);
    const VT = { proven: '✓ proven', positive: '~ not proven', losing: '✗ losing record', none: 'no record yet' };
    const wl: Array<[string, string]> = [['Watch now (rules, not advice) — trigger · stop · target · that setup\'s record', '230,230,235']];
    if (dirIdx > 0)
      wl.push([`Direction: ${DIR_NAME[dirIdx]} — on each trigger below take the OTHER side (${dirIdx === 1 ? 'same stop distance and R:R, flipped' : 'stop where its target was, target where its stop was'}); the records are for that`, '245,179,1']);
    for (const cx of [cs.below, cs.above]) {
      if (!cx) continue;
      const L = cx.side === 'long';
      const S = L ? 'LONG' : 'SHORT';
      const col = L ? BLUE : ORANGE;
      if (kindOn[0] && !(inputs.onlyProven === true && verdict[0] !== 'proven'))
        wl.push([`${S} POC bounce: price ${L ? 'dips to' : 'rises to'} ${f(cx.node.poc)} and closes back ${L ? 'above' : 'below'} · stop past that wick ${L ? '−' : '+'}${f(buf)} · target ${rr}R · ${VT[verdict[0]]}`, col]);
      if (kindOn[1] && !(inputs.onlyProven === true && verdict[1] !== 'proven'))
        wl.push([`${S} band bounce: test of ${f(cx.stepIn[0])}–${f(cx.stepIn[1])}, close back ${L ? 'above ' + f(cx.stepIn[1]) : 'below ' + f(cx.stepIn[0])} · stop ${f(L ? cx.stepIn[0] - buf : cx.stepIn[1] + buf)} · target ${rr}R · ${VT[verdict[1]]}`, col]);
      if (kindOn[2] && Number.isFinite(cx.next) && !(inputs.onlyProven === true && verdict[2] !== 'proven')) {
        // The break goes against this node's holders: a node below breaking down → SHORT, above breaking up → LONG.
        const edge = L ? cx.node.bot : cx.node.top;
        const fl = BREAK_MIN_RISK_ATR * (atrNow > 0 ? atrNow : 0);
        const stop = L ? Math.max(cx.getOut[1] + buf, edge + fl) : Math.min(cx.getOut[0] - buf, edge - fl);
        const rNext = Math.abs(cx.next - edge) / Math.max(1e-9, Math.abs(stop - edge));
        if (rNext >= minRr)
          wl.push([`${L ? 'SHORT' : 'LONG'} air-pocket break: close ${L ? 'below' : 'above'} ${f(edge)} · stop ${f(stop)} · target next node ${f(cx.next)} (≈${rNext.toFixed(1)}R) · ${VT[verdict[2]]}`, L ? ORANGE : BLUE]);
      }
    }
    // Open trades (still running on the last bar).
    if (bx) for (let k = 0; k + 8 < bx.length; k += 9) {
      if (bx[k + 6] !== 0) continue;
      if (inputs.onlyProven === true && verdict[bx[k + 7]] !== 'proven') continue;
      wl.push([`OPEN ${bx[k] > 0 ? 'LONG' : 'SHORT'} ${KIND_NAME[bx[k + 7]]}: entry ${f(bx[k + 2])} · stop ${f(bx[k + 3])} · target ${f(bx[k + 4])}`, '230,230,235']);
    }
    if (wl.length > (dirIdx > 0 ? 2 : 1)) {
      g.font = '11px system-ui, sans-serif';
      const ww = Math.max(...wl.map(([t]) => g.measureText(t).width)) + 18;
      const wh = wl.length * 15 + 8;
      const { x: wx, y: wy } = panelPos('ind:positionsSetups', a.left + 8, Math.max(40, (g.canvas as HTMLCanvasElement).clientHeight - wh - 56), ww, wh);
      g.fillStyle = 'rgba(12,14,20,0.86)';
      g.strokeStyle = 'rgba(38,166,154,0.55)';
      g.lineWidth = 1;
      g.fillRect(wx, wy, ww, wh);
      g.strokeRect(wx + 0.5, wy + 0.5, ww - 1, wh - 1);
      wl.forEach(([t, rgb], i) => text(t, wx + 8, wy + 12 + i * 15, rgb, 11, 'left', i === 0));
    }
  }
  // ── Performance: one trade at a time, every direction walked on the real bars, after the set cost ──
  if (inputs.boxes !== false && inputs.perf !== false && pf.length >= 35) {
    const cost = pf[34];
    const COL = ['160,160,165', '91,155,213', '245,179,1'];
    const pc = (v: number) => `${Math.round(v * 100)}%`;
    const sg = (v: number, d = 1) => `${v >= 0 ? '+' : ''}${v.toFixed(d)}`;
    const pl: Array<[string, string, boolean]> = [[`Performance — one trade at a time · out of sample · cost ${cost > 0 ? f(cost) : '0 (set "Cost per trade")'}`, '230,230,235', true]];
    for (const k of [0, 1, 2]) {
      const b = k * 11;
      const [n, w, sR, sR2, gw, gl, dd] = pf.slice(b, b + 7);
      const mean = n ? sR / n : 0;
      const sd = Math.sqrt(Math.max(0, (n ? sR2 / n : 0) - mean * mean));
      const t = sd > 0 ? (mean / sd) * Math.sqrt(n) : 0;
      const v = !n ? 'no trades' : mean > 0 && n >= 30 && t >= 2 ? '✓ proven' : mean > 0 ? '~ not proven' : '✗ losing';
      pl.push([
        `${k === dirIdx ? '▶ ' : '   '}${DIR_NAME[k]}: ${n} trades · win ${n ? pc(w / n) : '–'} · net ${sg(sR)}R · ${sg(mean, 2)}R/trade · PF ${gl > 0 ? (gw / gl).toFixed(2) : '–'} · max DD ${dd.toFixed(1)}R · t ${t.toFixed(1)} · ${v}`,
        COL[k],
        k === dirIdx,
      ]);
    }
    const c = dirIdx * 11;
    pl.push([`Chosen: longs ${pf[c + 7]} (win ${pf[c + 7] ? pc(pf[c + 8] / pf[c + 7]) : '–'}) · shorts ${pf[c + 9]} (win ${pf[c + 9] ? pc(pf[c + 10] / pf[c + 9]) : '–'})`, '210,210,215', false]);
    pl.push(['Past results on this data only — a flipped loser is not automatically a winner (stops, timeouts and cost hit both sides) · not advice', '150,150,155', false]);
    g.font = '11px system-ui, sans-serif';
    const pw = Math.max(300, ...pl.map(([t]) => g.measureText(t).width)) + 18;
    const chartH = 70;
    const ph = pl.length * 15 + chartH + 16;
    const { x: px, y: py } = panelPos('ind:positionsPerf', Math.max(a.left + 8, a.right - pw - 10), dashBottom + 8, pw, ph);
    g.fillStyle = 'rgba(12,14,20,0.88)';
    g.strokeStyle = 'rgba(245,179,1,0.5)';
    g.lineWidth = 1;
    g.fillRect(px, py, pw, ph);
    g.strokeRect(px + 0.5, py + 0.5, pw - 1, ph - 1);
    pl.forEach(([t, rgb, bold], i) => text(t, px + 8, py + 12 + i * 15, rgb, 11, 'left', bold));
    // Equity in R after each closed trade, all three directions on one scale; the chosen one drawn thicker.
    const eqs = [0, 1, 2].map((k) => out['_eq' + k] ?? []);
    const cy0 = py + pl.length * 15 + 6;
    const cw = pw - 16;
    let lo = 0;
    let hi = 0;
    let len = 1;
    for (const e of eqs) {
      for (const v of e) {
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
      len = Math.max(len, e.length);
    }
    const span = Math.max(1e-9, hi - lo);
    const yv = (v: number) => cy0 + chartH - ((v - lo) / span) * chartH;
    g.strokeStyle = 'rgba(255,255,255,0.18)';
    g.setLineDash([3, 3]);
    g.beginPath();
    g.moveTo(px + 8, yv(0));
    g.lineTo(px + 8 + cw, yv(0));
    g.stroke();
    g.setLineDash([]);
    for (const k of [0, 1, 2].sort((p, q) => (p === dirIdx ? 1 : 0) - (q === dirIdx ? 1 : 0))) {
      const e = eqs[k];
      if (!e.length) continue;
      g.strokeStyle = `rgba(${COL[k]},${k === dirIdx ? 1 : 0.55})`;
      g.lineWidth = k === dirIdx ? 2 : 1;
      g.beginPath();
      g.moveTo(px + 8, yv(0));
      e.forEach((v, j) => g.lineTo(px + 8 + ((j + 1) / len) * cw, yv(v)));
      g.stroke();
    }
    text(`${sg(hi)}R`, px + pw - 8, cy0 + 9, '150,150,155', 10, 'right', false);
    text(`${sg(lo)}R`, px + pw - 8, cy0 + chartH, '150,150,155', 10, 'right', false);
  }
  g.restore();
}
