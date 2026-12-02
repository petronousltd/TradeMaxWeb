/**
 * AMT Grade on the chart: Indicators & Strategies → 🅰 AMT Grade. Engine: src/indicators/amtGrade.ts.
 *
 * The previous cash session's value area (VAH / POC / VAL) for each session, the edge being worked (failed auction
 * beyond it or holding at it), every graded setup (A+ / A / B / C — taken ones with entry / stop / target and the
 * initiative candle's imbalance zone, skipped ones as a small grey grade), a stage banner, the context / location /
 * trigger checker, the performance panel and — in the settings window — results per grade. Alerts:
 * "AMT Grade · SYM · BUY @ … · SL … · TP …" on a taken trigger. Signals only, no orders.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { AG_DEFAULTS, AG_ES_1M, AG_GRADES, AG_REGIME_LABEL, runAmtGrade, type AgBar, type AgGrade, type AgParams, type AgResult, type AgSetup } from '../indicators/amtGrade';
import { perfStats } from '../indicators/perfStats';
import { publishRules, signalLine } from '../notify/rules';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { LABEL_BG, LABEL_FONT, spreadVertically } from './labelBoard';
import { checklistTop, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { onSettingsChanged } from './settingsBus';

const KEY = 'trademax.amtGrade.v1';
export type AgMacro = '' | 'hiking' | 'waiting' | 'cutting';
export interface AmtGradeUi {
  on: boolean;
  p: AgParams;
  /** Your macro read (shown in the checker; the trade filter is p.sides). */
  macro: AgMacro;
  showVa: boolean;
  showSkipped: boolean;
  showChecklist: boolean;
  alerts: boolean;
}
const DEF: AmtGradeUi = { on: false, p: { ...AG_DEFAULTS }, macro: '', showVa: true, showSkipped: true, showChecklist: true, alerts: true };
/** What the interview says (shown next to the measured results). */
export const AG_CLAIM = 'Discretionary: R:R 1:5–1:7, many small stops — "the only way you can be profitable with my setups is if you\'re me"';
const MACRO_TXT: Record<AgMacro, string> = { '': 'not set', hiking: 'hiking cycle (hawkish)', waiting: 'on hold', cutting: 'cutting cycle (dovish)' };
const GRADE_COL: Record<AgGrade, string> = { 'A+': '#00e5ff', A: '#26a69a', B: '#f5a623', C: '#9e9e9e' };

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0x888888;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const STATUS_TXT: Record<AgSetup['status'], string> = { open: 'in trade', win: 'TP', loss: 'SL', cut: 'cut (zone)', flat: 'flat', skip: 'skipped' };

export function loadAmtGradeUi(): AmtGradeUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<AmtGradeUi>;
    const p = { ...AG_DEFAULTS, ...(raw.p ?? {}) } as AgParams;
    if (!AG_GRADES.includes(p.minGrade)) p.minGrade = AG_DEFAULTS.minGrade;
    return { ...DEF, ...raw, p };
  } catch {
    return { ...DEF, p: { ...AG_DEFAULTS } };
  }
}

export function mountAmtGrade(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: AmtGradeUi = loadAmtGradeUi();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const decimals = () => Math.max(0, Math.min(8, -Math.floor(Math.log10(app.grid?.rowSize || 0.01))));
  // Footprint bars carry the exact delta; candle backfill (approx) lets the engine estimate it.
  const toAg = (b: FootprintBar): AgBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, delta: b.approx ? undefined : b.delta });

  let cache: { key: string; bars: FootprintBar[]; res: AgResult; closed: number } | undefined;
  let alerted: Set<string> | undefined;
  const result = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    if (all.length < 30) return undefined;
    const closed = all.length - 1;
    const key = `${JSON.stringify(S.p)}|${app.feed?.symbol ?? ''}|${closed}|${all[0].start}|${all[closed - 1].start}|${all[closed - 1].close}|${all[closed - 1].volume}`;
    if (cache?.key === key) return cache;
    const firstRun = !cache;
    const res = runAmtGrade(all.slice(0, closed).map(toAg), S.p);
    cache = { key, bars: all, res, closed };
    fireAlerts(res.trades, all, closed);
    if (firstRun) queueMicrotask(render);
    else scheduleRender();
    return cache;
  };
  const fireAlerts = (trades: AgSetup[], bars: FootprintBar[], closed: number) => {
    const first = !alerted;
    alerted ??= new Set();
    const sym = app.feed?.symbol ?? '';
    for (const t of trades) {
      const k = `${bars[t.iTrig].start}|${t.dir}`;
      if (alerted.has(k)) continue;
      alerted.add(k);
      if (first || !S.alerts || app.replaying || app.status.state !== 'live' || t.iTrig < closed - 2) continue;
      app.pushEvent({
        ts: Date.now(),
        level: 'signal',
        text: signalLine('AMT Grade', sym, t.dir, t.entry, t.stop, t.target, `grade ${t.grade} (location ${t.loc}: ${t.loc === 'A' ? 'failed auction' : 'at the edge'}, trigger ${t.trig}) · 1:${t.rr.toFixed(1)}`),
      });
    }
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.on || tr.priceBased) return;
    const c = result();
    if (!c) return;
    draw(g, tr, c);
    drawChecker(g, tr, c);
    const closedTrades = c.res.trades.filter((t) => t.status !== 'open');
    const byGrade = AG_GRADES.map((gr) => {
      const x = closedTrades.filter((t) => t.grade === gr);
      return x.length ? `${gr} ${x.length}·${x.reduce((a, t) => a + t.r, 0).toFixed(1)}R` : '';
    })
      .filter(Boolean)
      .join('  ');
    drawPerfPanel(g, tr, 'amt-grade', 'AMT GRADE', perfStats(closedTrades.map((t) => ({ dir: t.dir, r: t.r, win: t.r > 0 }))), {
      visible: () => S.on,
      empty: 'No closed AMT Grade trade on this history',
      extra: byGrade ? [['BY GRADE', byGrade]] : [],
    });
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, c: NonNullable<typeof cache>) => {
    const { bars, res } = c;
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const right = tr.plotRight;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const li = bars.length - 1;
    const xOf = (i: number) => tr.tsToX(bars[Math.max(0, Math.min(i, li))].start);
    const endX = Math.min(right - 2, xOf(li) + half + 2);
    if (endX < 0) return;
    const d = decimals();
    const fmt = (p: number) => (tr.fmtPrice ? tr.fmtPrice(p) : p.toFixed(d));
    const labels: Array<{ y: number; text: string; color: string }> = [];
    const hline = (x0: number, x1: number, p: number, color: string, w: number, dash: number[]) => {
      const y = Math.round(tr.pToY(p)) + 0.5;
      if (y < top - 2 || y > bottom + 2 || x1 < 0 || x0 > right) return;
      g.strokeStyle = color;
      g.lineWidth = w;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(Math.max(-2, x0), y);
      g.lineTo(Math.min(endX, x1), y);
      g.stroke();
      g.setLineDash([]);
    };
    const pill = (x: number, y: number, txt: string, color: string) => {
      g.font = LABEL_FONT;
      const w = g.measureText(txt).width + 8;
      g.fillStyle = LABEL_BG;
      g.beginPath();
      g.roundRect?.(x - w / 2, y, w, 12, 3);
      g.fill();
      g.fillStyle = color;
      g.textBaseline = 'middle';
      g.fillText(txt, x - w / 2 + 4, y + 6.5);
    };
    g.save();
    g.beginPath();
    g.rect(0, top, right, bottom - top);
    g.clip();
    const i0 = Math.max(0, Math.floor(tr.first) - 1);
    const i1 = Math.min(li, Math.ceil(tr.last) + 1);

    // ── Previous session's value area over each session ──
    if (S.showVa) {
      for (const s of res.sessions) {
        if (!s.ref || s.i1 < i0 || s.i0 > i1) continue;
        const x0 = xOf(s.i0) - half;
        const x1 = s.i1 >= li - 1 ? endX : xOf(s.i1) + half;
        const yH = tr.pToY(s.ref.vah);
        const yL = tr.pToY(s.ref.val);
        g.fillStyle = 'rgba(120,144,156,0.06)';
        g.fillRect(x0, Math.min(yH, yL), x1 - x0, Math.abs(yL - yH));
        hline(x0, x1, s.ref.vah, '#ef5350', 1, [5, 3]);
        hline(x0, x1, s.ref.val, '#26a69a', 1, [5, 3]);
        hline(x0, x1, s.ref.poc, '#f5a623', 1, [2, 3]);
      }
      const lastS = res.sessions[res.sessions.length - 1];
      if (lastS?.ref && res.sessionOf[li - 1] >= 0) {
        labels.push({ y: tr.pToY(lastS.ref.vah), text: `pVAH ${fmt(lastS.ref.vah)}`, color: '#ef5350' });
        labels.push({ y: tr.pToY(lastS.ref.poc), text: `pPOC ${fmt(lastS.ref.poc)}`, color: '#f5a623' });
        labels.push({ y: tr.pToY(lastS.ref.val), text: `pVAL ${fmt(lastS.ref.val)}`, color: '#26a69a' });
      }
    }

    // ── Edge being worked now ──
    for (const w of res.watch) {
      const x0 = xOf(w.iExt) - half;
      const y0 = tr.pToY(w.edge);
      const y1 = tr.pToY(w.ext);
      g.fillStyle = w.dir === 1 ? 'rgba(38,166,154,0.14)' : 'rgba(239,83,80,0.14)';
      g.fillRect(x0, Math.min(y0, y1), endX - x0, Math.max(2, Math.abs(y1 - y0)));
    }

    // ── Setups ──
    for (const s of res.setups) {
      const iEnd = s.iExit ?? (s.status === 'open' ? li : s.iTrig);
      if (iEnd < i0 - 2 || s.iExt > i1 + 2) continue;
      const col = GRADE_COL[s.grade];
      const xt = xOf(s.iTrig);
      if (!s.taken) {
        if (!S.showSkipped) continue;
        const y = s.dir === 1 ? tr.pToY(bars[s.iTrig].low) + 6 : tr.pToY(bars[s.iTrig].high) - 18;
        pill(xt, y, `${s.grade}·skip`, '#8a93a6');
        continue;
      }
      const xb = xt + half;
      const xe = s.status === 'open' ? endX : xOf(iEnd) + half;
      const yE = tr.pToY(s.entry);
      const yS = tr.pToY(s.stop);
      const yP = tr.pToY(s.target);
      g.fillStyle = 'rgba(239,83,80,0.12)';
      g.fillRect(xb, Math.min(yE, yS), Math.max(2, xe - xb), Math.abs(yS - yE));
      g.fillStyle = 'rgba(38,166,154,0.12)';
      g.fillRect(xb, Math.min(yE, yP), Math.max(2, xe - xb), Math.abs(yP - yE));
      // Imbalance zone of the initiative candle.
      const yz0 = tr.pToY(s.zoneLo);
      const yz1 = tr.pToY(s.zoneHi);
      g.fillStyle = rgba(col, 0.22);
      g.fillRect(xt - half, Math.min(yz0, yz1), xe - (xt - half), Math.max(1, Math.abs(yz1 - yz0)));
      hline(xb, xe, s.entry, '#e8ecf4', 1.2, []);
      const y = s.dir === 1 ? tr.pToY(Math.min(s.ext, bars[s.iTrig].low)) + 6 : tr.pToY(Math.max(s.ext, bars[s.iTrig].high)) - 18;
      pill(xt, y, `${s.dir === 1 ? '▲' : '▼'} ${s.grade}${s.status !== 'open' ? ` ${STATUS_TXT[s.status]} ${s.r >= 0 ? '+' : ''}${s.r.toFixed(1)}R` : ''}`, col);
      if (s.status === 'open') {
        labels.push({ y: yE, text: `Entry ${fmt(s.entry)} · ${s.grade}`, color: '#e8ecf4' });
        labels.push({ y: yS, text: `SL ${fmt(s.stop)}`, color: '#ef5350' });
        labels.push({ y: yP, text: `TP ${fmt(s.target)} (1:${s.rr.toFixed(1)})`, color: '#26a69a' });
      }
    }

    // ── Stage banner ──
    {
      const txt = `AMT Grade · ${res.stage}`;
      g.font = '600 11px Inter, system-ui, sans-serif';
      const w = Math.min(right - 8, g.measureText(txt).width + 16);
      const x = Math.max(4, right / 2 - w / 2);
      const y = top + 6;
      g.fillStyle = 'rgba(19,23,34,.88)';
      g.beginPath();
      g.roundRect?.(x, y, w, 18, 9);
      g.fill();
      g.strokeStyle = '#00e5ff';
      g.lineWidth = 1;
      g.stroke();
      g.fillStyle = '#00e5ff';
      g.textBaseline = 'middle';
      g.fillText(txt, x + 8, y + 9.5, w - 16);
      tr.labels?.reserve({ x, y, w, h: 18 });
    }
    g.restore();

    const vis = labels.filter((l) => l.y >= top && l.y <= bottom).sort((a, b) => a.y - b.y);
    if (!vis.length) return;
    g.save();
    g.font = LABEL_FONT;
    const H = 14;
    const ys = spreadVertically(
      vis.map((l) => l.y),
      H,
      top,
      bottom,
    );
    const widest = vis.reduce((m, l) => Math.max(m, g.measureText(l.text).width), 0) + 10;
    const lx = Math.max(4, Math.min(endX + 6, right - widest - 2));
    vis.forEach((l, k) => {
      const y = ys[k];
      const w = g.measureText(l.text).width + 10;
      g.fillStyle = LABEL_BG;
      g.beginPath();
      g.roundRect?.(lx, y - H / 2 + 1, w, H - 2, 3);
      g.fill();
      g.strokeStyle = rgba(l.color, 0.9);
      g.lineWidth = 1;
      g.stroke();
      g.fillStyle = l.color;
      g.textBaseline = 'middle';
      g.fillText(l.text, lx + 5, y + 0.5);
      tr.labels?.reserve({ x: lx, y: y - H / 2, w, h: H });
    });
    g.restore();
  };

  /** Context → location → trigger, as of now. */
  const checklist = (c: NonNullable<typeof cache>): Array<{ t: string; ok: boolean }> => {
    const { res } = c;
    const P = S.p;
    const d = decimals();
    const out: Array<{ t: string; ok: boolean }> = [];
    if (res.noVolume) return [{ t: 'No volume on this feed — the model needs volume', ok: false }];
    out.push({ t: `Context · macro: ${MACRO_TXT[S.macro]} · bias: ${P.sides === 'both' ? 'both sides' : `${P.sides} only`}`, ok: S.macro !== '' || P.sides !== 'both' });
    const rg = res.regime;
    out.push({ t: `Context · regime: ${AG_REGIME_LABEL[rg.kind]}${rg.kind !== 'unknown' ? ` (directionality ${rg.directionality.toFixed(2)}, vol ×${rg.volRatio.toFixed(2)}${rg.dir ? `, ${rg.dir === 1 ? 'up' : 'down'}` : ''})` : ''}`, ok: rg.kind === 'rotHigh' || rg.kind === 'rotLow' });
    const s = res.sessions[res.sessions.length - 1];
    out.push({ t: s?.ref ? `Location · previous session pVAH ${s.ref.vah.toFixed(d)} · pPOC ${s.ref.poc.toFixed(d)} · pVAL ${s.ref.val.toFixed(d)}` : 'Location · waiting for a completed session', ok: !!s?.ref });
    const w = res.watch[0];
    out.push({ t: w ? `Location ${w.poked ? 'A · failed auction' : 'B · at the edge'} ${w.dir === 1 ? 'below pVAL' : 'above pVAH'} (extreme ${w.ext.toFixed(d)})` : 'Location · price not at a value-area edge', ok: !!w });
    const unit = P.volUnit === 'rel' ? '× avg' : ' contracts';
    out.push({ t: `Trigger · initiative candle back inside: volume ≥ ${P.initVol}${unit}, delta ≥ ${Math.round(P.initDelta * 100)}% of its volume`, ok: !!w });
    const last = res.setups[res.setups.length - 1];
    if (last) {
      const f = last.facts;
      out.push({
        t: `Last ${last.grade} ${last.dir === 1 ? 'long' : 'short'} (loc ${last.loc} · trig ${last.trig}): move ${f.moveVol.toFixed(1)}, low ${f.dryVol.toFixed(1)}, back ${f.trigVol.toFixed(1)}${P.volUnit === 'rel' ? '×' : ''} · delta ${Math.round(f.trigDelta * 100)}%${f.absorption ? ' · absorption' : ''} · ${last.taken ? STATUS_TXT[last.status] : `skipped: ${last.why}`}${last.status !== 'open' && last.taken ? ` ${last.r >= 0 ? '+' : ''}${last.r.toFixed(1)}R` : ''}`,
        ok: last.taken && (last.status === 'open' || last.r > 0),
      });
    }
    out.push({ t: `Stage: ${res.stage}`, ok: /^(Trigger|In trade|Failed auction|At the edge)/.test(res.stage) });
    if (res.approxDelta) out.push({ t: 'Delta estimated from candles (no footprint on part of the history)', ok: false });
    return out;
  };

  const drawChecker = (g: CanvasRenderingContext2D, tr: ChartTransform, c: NonNullable<typeof cache>) => {
    if (!S.showChecklist) return;
    const head = 'AMT GRADE · context → location (value-area edge) → trigger (initiative)';
    const lines = checklist(c).map((l) => ({ t: `${l.ok ? '●' : '○'} ${l.t}`, ok: l.ok }));
    publishRules(
      'AMT Grade',
      head,
      lines.map((l) => l.t),
    );
    g.save();
    g.font = '11px Inter, system-ui, sans-serif';
    const w = Math.min(600, Math.max(g.measureText(head).width + 6, ...lines.map((l) => g.measureText(l.t).width)) + 18);
    const h = (lines.length + 1) * 14 + 10;
    const x = Math.max(4, tr.plotRight - w - 8);
    const y = checklistTop(g.canvas, tr.priceTop ?? 0, h);
    g.fillStyle = 'rgba(19,23,34,.86)';
    g.beginPath();
    g.roundRect?.(x, y, w, h, 6);
    g.fill();
    g.font = '600 11px Inter, system-ui, sans-serif';
    g.fillStyle = '#00e5ff';
    g.textBaseline = 'alphabetic';
    g.fillText(head, x + 8, y + 16, w - 14);
    g.font = '11px Inter, system-ui, sans-serif';
    lines.forEach((l, k) => {
      g.fillStyle = l.ok ? '#d1d4dc' : '#8a93a6';
      g.fillText(l.t, x + 8, y + 30 + k * 14, w - 14);
    });
    tr.labels?.reserve({ x, y, w, h });
    g.restore();
  };

  // ── Settings / results window ──
  const bodies = new Set<HTMLElement>();
  let renderQueued = false;
  const scheduleRender = () => {
    if (renderQueued || !bodies.size) return;
    renderQueued = true;
    setTimeout(() => {
      renderQueued = false;
      render();
    }, 1000);
  };
  const render = () => {
    if (!bodies.size) return;
    const c = S.on ? result() : undefined;
    const res = c?.res;
    const P = S.p;
    const d = decimals();
    const num = (k: keyof AgParams, label: string, step: string, min = '0') => `<label class="ag-row"><span>${esc(label)}</span><input type="number" step="${step}" min="${min}" data-ag="p.${k}" value="${P[k]}"></label>`;
    const sel = (k: string, label: string, val: string, opts: Array<[string, string]>) => `<label class="ag-row"><span>${esc(label)}</span><select data-ag="${k}">${opts.map(([v, l]) => `<option value="${v}" ${v === val ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
    const chk = (k: string, label: string, on: boolean) => `<label><input type="checkbox" data-ag="${k}" ${on ? 'checked' : ''}> ${esc(label)}</label>`;
    const unit = P.volUnit === 'rel' ? '× avg' : 'contracts';
    const gradeRow = (gr: AgGrade | 'All') => {
      const set = (res?.setups ?? []).filter((s) => gr === 'All' || s.grade === gr);
      const tk = set.filter((s) => s.taken && s.status !== 'open');
      const w = tk.filter((s) => s.r > 0).length;
      const R = tk.reduce((a, s) => a + s.r, 0);
      return `<tr><td>${gr}</td><td>${set.length}</td><td>${tk.length}</td><td>${tk.length ? `${Math.round((w / tk.length) * 100)}%` : '–'}</td><td class="${R >= 0 ? 'ag-up' : 'ag-dn'}">${tk.length ? `${R >= 0 ? '+' : ''}${R.toFixed(1)}R` : '–'}</td><td>${tk.length ? `${(R / tk.length).toFixed(2)}R` : '–'}</td></tr>`;
    };
    const recent = (res?.setups ?? [])
      .slice(-12)
      .reverse()
      .map(
        (s) =>
          `<tr><td>${esc(s.day)}</td><td style="color:${GRADE_COL[s.grade]}">${s.grade}</td><td class="${s.dir === 1 ? 'ag-up' : 'ag-dn'}">${s.dir === 1 ? 'Long' : 'Short'}</td><td>${s.loc}/${s.trig}</td><td>${s.entry.toFixed(d)}</td><td>${s.stop.toFixed(d)}</td><td>${s.target.toFixed(d)}</td><td>${s.taken ? `${esc(STATUS_TXT[s.status])}${s.status !== 'open' ? ` ${s.r >= 0 ? '+' : ''}${s.r.toFixed(1)}R` : ''}` : `<span class="ag-muted">${esc(s.why)}</span>`}</td></tr>`,
      )
      .join('');
    const html = `<div class="ag-win">
<div class="ag-row"><label><input type="checkbox" data-ag="on" ${S.on ? 'checked' : ''}> Show on the chart</label>${chk('alerts', 'Alerts', S.alerts)}</div>
<div class="ag-note"><b>Context</b> (your macro read + the regime) → <b>location</b> at the previous cash session's value area (B = holding at VAL / VAH, A = failed auction beyond it and back inside) → <b>trigger</b>: an initiative candle back towards value with high volume and delta on its side (C = high volume down and up, B = volume dries up at the low then picks up, A = absorption at the low and extreme delta back inside). Grade = location × trigger. Stop beyond the extreme, target 1:${P.rr}; out early if the initiative candle's imbalance zone breaks.</div>
<div class="ag-h">CONTEXT</div>
<div class="ag-grid2">${sel('macro', 'Macro regime (your read)', S.macro, [['', 'Not set'], ['hiking', 'Hiking (hawkish)'], ['waiting', 'On hold'], ['cutting', 'Cutting (dovish)']])}${sel('p.sides', 'Bias: trade', P.sides, [['both', 'Both sides'], ['long', 'Longs only'], ['short', 'Shorts only']])}${sel('p.regimeFilter', 'Regime filter', P.regimeFilter, [['off', 'Off'], ['noCounter', 'Not against a directional regime'], ['rotational', 'Rotational regimes only']])}${num('regimeSessions', 'Sessions in the regime read', '1', '3')}${num('dirMin', 'Directional at (net ÷ range)', '0.05')}${num('volHigh', 'High volatility at (× baseline)', '0.05')}</div>
<div class="ag-h">LOCATION</div>
<div class="ag-grid2">${sel('p.session', 'Session', P.session, [['ny', 'New York cash 09:30–16:00'], ['utc', 'UTC day (crypto)']])}${num('vaPct', 'Value area share', '0.05')}${num('touchAtr', 'At the edge within (× ATR)', '0.05')}${num('pokeAtr', 'Failed auction beyond (× ATR)', '0.05')}${num('maxPokeBars', 'Trigger within (candles)', '1', '1')}${sel('p.minGrade', 'Lowest grade traded', P.minGrade, AG_GRADES.map((x) => [x, x] as [string, string]))}</div>
<div class="ag-h">TRIGGER (volume in ${esc(unit)})</div>
<div class="ag-grid2">${sel('p.volUnit', 'Volume', P.volUnit, [['rel', '× average of recent candles'], ['abs', 'Contracts per candle']])}${num('volLen', 'Average over (candles)', '1', '2')}${num('highVol', 'High volume (move / absorption)', '0.1')}${num('dryVol', 'Drying up at the low ≤', '0.1')}${num('initVol', 'Initiative candle volume ≥', '0.1')}${num('initDelta', 'Initiative delta ≥ (share of volume)', '0.05')}${num('strongDelta', 'Extreme delta (A) ≥', '0.05')}${num('absorbDelta', 'Absorption delta against ≥', '0.05')}</div>
<div class="ag-row"><button type="button" data-ag-preset="es">ES 1-minute numbers (3 500 / 1 500 / 3 000 contracts)</button><button type="button" data-ag-preset="rel">Relative volume (default)</button></div>
<div class="ag-h">EXITS</div>
<div class="ag-grid2">${sel('p.target', 'Target', P.target, [['rr', 'Fixed R:R'], ['poc', 'Previous POC'], ['edge', 'Other value-area edge']])}${num('rr', 'R:R', '0.5', '0.5')}${num('stopBufAtr', 'Stop beyond the extreme (× ATR)', '0.05')}${num('maxTries', 'Tries per side per session', '1', '1')}</div>
<div class="ag-row ag-chips">${chk('p.clusterExit', 'Out when the imbalance zone is violated / tested 3×', P.clusterExit)}${chk('showVa', 'Value areas', S.showVa)}${chk('showSkipped', 'Skipped grades', S.showSkipped)}${chk('showChecklist', 'Checker', S.showChecklist)}</div>
<div class="ag-row"><button type="button" data-open-scan="amt-grade-scan">🔎 Scan many markets</button></div>
${perfPanelSettingsHtml('amt-grade')}
${
  res && c
    ? `<div class="ag-h">NOW</div>${checklist(c)
        .map((l) => `<div class="${l.ok ? 'ag-pass' : 'ag-muted'}">${l.ok ? '●' : '○'} ${esc(l.t)}</div>`)
        .join('')}
<div class="ag-h">RESULTS BY GRADE · loaded history (${c.closed} bars, ${res.sessions.length} sessions, gross)</div>
<table class="ag-t"><tr><th>Grade</th><th>Setups</th><th>Traded</th><th>Win</th><th>Total</th><th>Per trade</th></tr>${(['A+', 'A', 'B', 'C', 'All'] as const).map(gradeRow).join('')}</table>
<div class="ag-note">A grading system is only worth it if A+ beats A beats B beats C on your own history — check that here before trusting it.</div>
${recent ? `<table class="ag-t"><tr><th>Day</th><th>Grade</th><th>Side</th><th>Loc/Trig</th><th>Entry</th><th>Stop</th><th>Target</th><th>Result</th></tr>${recent}</table>` : '<div class="ag-note">No setup on the loaded history yet.</div>'}`
    : `<div class="ag-note">${S.on ? 'Connect a chart to run the model.' : 'Tick “Show on the chart” to run the model on the current chart.'}</div>`
}
<div class="ag-note">${esc(AG_CLAIM)}. The macro read is yours to set; the rules here only systematise the location and the trigger. Built for 1m–5m index futures with a real footprint (exact delta); on candle history the delta is estimated. The stop-run setup from the interview needs tick-by-tick bid / ask and is not included. Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const INT_P = new Set<keyof AgParams>(['maxPokeBars', 'volLen', 'maxTries', 'regimeSessions']);
  const SEL_P: Record<string, string[]> = { sides: ['both', 'long', 'short'], regimeFilter: ['off', 'noCounter', 'rotational'], session: ['ny', 'utc'], minGrade: AG_GRADES, volUnit: ['rel', 'abs'], target: ['rr', 'poc', 'edge'] };
  let btn: HTMLButtonElement | null = null;
  const changed = () => {
    save();
    cache = undefined;
    btn?.classList.toggle('ag-on', S.on);
    app.dirty = true;
    render();
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const k = el.dataset.ag;
    if (!k) return;
    if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof AgParams;
      const O = S.p as unknown as Record<string, unknown>;
      if (el instanceof HTMLInputElement && el.type === 'checkbox') O[pk] = el.checked;
      else if (SEL_P[pk]) {
        if (!SEL_P[pk].includes(el.value)) return;
        O[pk] = el.value;
      } else {
        const v = Number(el.value);
        if (!Number.isFinite(v) || v < 0) return;
        O[pk] = INT_P.has(pk) ? Math.max(1, Math.floor(v)) : v;
      }
    } else if (k === 'macro') S.macro = (['', 'hiking', 'waiting', 'cutting'].includes(el.value) ? el.value : '') as AgMacro;
    else if (el instanceof HTMLInputElement && el.type === 'checkbox') (S as unknown as Record<string, unknown>)[k] = el.checked;
    changed();
  };
  const onClick = (e: Event) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-ag-preset]');
    if (!b) return;
    Object.assign(S.p, b.dataset.agPreset === 'es' ? AG_ES_1M : { volUnit: AG_DEFAULTS.volUnit, highVol: AG_DEFAULTS.highVol, dryVol: AG_DEFAULTS.dryVol, initVol: AG_DEFAULTS.initVol });
    changed();
  };
  if (!document.getElementById('ag-style')) {
    const stl = document.createElement('style');
    stl.id = 'ag-style';
    stl.textContent = `.ag-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:420px;max-width:720px}
.ag-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.ag-row input[type=number]{width:80px}
.ag-row select{min-width:150px}
.ag-chips{justify-content:flex-start;gap:4px 12px}
.ag-grid2{display:grid;grid-template-columns:1fr 1fr;gap:4px 16px}
.ag-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.ag-note,.ag-muted{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.ag-pass{color:#d1d4dc;font-size:11px}
.ag-t{border-collapse:collapse;width:100%;font-size:11px}
.ag-t th,.ag-t td{padding:2px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.ag-t th:first-child,.ag-t td:first-child{text-align:left}
.ag-up{color:#26a69a}.ag-dn{color:#ef5350}
.ag-on{background:#2962ff !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'amt-grade',
        title: 'AMT Grade — context · value-area location · initiative trigger, graded A+ / A / B / C',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('change', onWin);
          body.addEventListener('click', onClick);
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onWin);
            body.removeEventListener('click', onClick);
          };
        },
      },
    }),
  );
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'amt-grade' } }));

  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="amtGradeBtn" title="AMT Grade: reversals at the previous cash session\'s value area, graded A+ / A / B / C — location (failed auction beyond VAL / VAH = A, holding at the edge = B) × trigger (absorption + extreme delta = A, volume drying up then back = B, strong low = C), entered on the initiative candle, 1:5 target, out if its imbalance zone breaks. Regime and your macro bias as context. Click again to remove; right-click for settings."><span>🅰</span>AMT Grade</button></div>' +
      '<div class="rcap">AMT Grade</div>';
    pane.append(group);
    btn = group.querySelector('#amtGradeBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('ag-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('ag-on', S.on);
  }
  registerPerfPanel('amt-grade', { label: 'AMT Grade', defPos: 'Bottom Left', redraw: () => (app.dirty = true) });
  registerChartLayer('amt-grade', {
    label: 'AMT Grade',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('ag-on');
      app.dirty = true;
      render();
    },
  });
  onSettingsChanged(KEY, () => {
    Object.assign(S, loadAmtGradeUi());
    cache = undefined;
    btn?.classList.toggle('ag-on', S.on);
    app.dirty = true;
    render();
  });
}
