/**
 * Top-down POI → CISD on the chart: Indicators & Strategies → POI·CISD. Engine: src/indicators/poiCisd.ts.
 * Draws for the latest legs: the break of structure, the draw on liquidity ($$ DOL), the POIs (Extreme OB, Reclaim
 * block; dotted and stopped where a close through failed them), the mitigation (M) and the mitigation high, the sweep
 * (✕) and the point of total liquidity, the CISD level and the trade as a position box. A top-down checklist panel
 * says where the current leg stands. Shared performance panel; settings / results window; alerts (live only):
 * PC_LEG, PC_MITIGATED, PC_SWEEP, PC_CISD, PC_FILLED, PC_TP, PC_SL. Signals only.
 */
import { publishRules } from '../notify/rules';
import { panelPos } from './panelDrag';
import type { OrderflowApp } from '../app';
import { DAY, HOUR } from '../core/timeframes';
import type { FootprintBar } from '../core/types';
import { perfStats, PerfTrade } from '../indicators/perfStats';
import { PcLeg, POI_CISD_DEFAULTS, PoiCisdAlert, poiCisdAlertJson, poiCisdChecklist, PoiCisdParams, PoiCisdResult, poiName, runPoiCisd } from '../indicators/poiCisd';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { checklistTop, dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { onSettingsChanged } from './settingsBus';

const KEY = 'trademax.poiCisd.v1';
export interface PoiCisdUi {
  on: boolean;
  alerts: boolean;
  htf: number;
  mtf: number;
  showPois: boolean;
  showLevels: boolean;
  showTrades: boolean;
  showPanel: boolean;
  showLabels: boolean;
  maxLegs: number;
  p: PoiCisdParams;
}
const DEF: PoiCisdUi = {
  on: false,
  alerts: true,
  htf: 4 * HOUR,
  mtf: HOUR,
  showPois: true,
  showLevels: true,
  showTrades: true,
  showPanel: true,
  showLabels: true,
  maxLegs: 4,
  p: { ...POI_CISD_DEFAULTS },
};
export const PC_HTFS: Array<[number, string]> = [
  [4 * HOUR, '4H'],
  [DAY, '1D'],
];
export const PC_MTFS: Array<[number, string]> = [
  [15 * 60_000, '15m'],
  [HOUR, '1H'],
  [4 * HOUR, '4H'],
];

const BULL = '#26a69a';
const BEAR = '#ef5350';
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0x888888;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const fR = (v: number | undefined) => (v !== undefined && Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}R` : '–');
export const tfShort = (ms: number) => (ms >= DAY ? `${Math.round(ms / DAY)}D` : ms >= HOUR ? `${Math.round(ms / HOUR)}H` : ms >= 60_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 1000)}s`);
const when = (ts: number) => {
  const d = new Date(ts);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${hm}`;
};

export function loadPoiCisdUi(): PoiCisdUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<PoiCisdUi>;
    return { ...DEF, ...raw, p: { ...POI_CISD_DEFAULTS, ...(raw.p ?? {}) } };
  } catch {
    return { ...DEF, p: { ...POI_CISD_DEFAULTS } };
  }
}

/** The window's defaults (what loadPoiCisdUi merges the saved settings over). */
export const poiCisdUiDefaults = (): PoiCisdUi => ({ ...DEF, p: { ...POI_CISD_DEFAULTS } });

/** Closed POI·CISD trades for the performance panel. */
export function poiCisdPerfTrades(legs: readonly PcLeg[]): PerfTrade[] {
  return legs.filter((L) => L.trade?.status === 'closed' && L.trade.r !== undefined).map((L) => ({ dir: L.dir, r: L.trade!.r }));
}

export function mountPoiCisd(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: PoiCisdUi = loadPoiCisdUi();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  interface Run {
    key: string;
    t: number[];
    r: PoiCisdResult;
    barMs: number;
    dec: number;
    /** Bar lows / highs (where the current leg's draw on liquidity gets reached). */
    lo: number[];
    hi: number[];
  }
  let cache: Run | undefined;
  let alerted = new Set<string>();
  // The Report tab's ⚙ Inputs rewrote the saved settings: reload them and redraw.
  onSettingsChanged(KEY, () => {
    Object.assign(S, loadPoiCisdUi());
    cache = undefined;
    alerted = new Set();
    btn?.classList.toggle('pc-on', S.on);
    app.dirty = true;
    render();
  });

  const result = (): Run | undefined => {
    const fp = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1).slice(-5000);
    if (fp.length < 30) return undefined;
    const last = fp[fp.length - 1];
    const barMs = fp[fp.length - 1].start - fp[fp.length - 2].start;
    if (!(barMs > 0 && barMs < S.mtf && S.mtf < S.htf)) return undefined;
    const sym = app.feed?.symbol ?? '';
    const key = `${JSON.stringify(S.p)}|${S.htf}|${S.mtf}|${sym}|${fp.length}|${fp[0].start}|${last.start}|${last.close}`;
    if (cache?.key === key) return cache;
    const t = fp.map((b) => b.start);
    const r = runPoiCisd(
      fp.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close })),
      S.htf,
      S.mtf,
      S.p,
    );
    let dec = 0;
    for (const b of fp.slice(-200)) {
      const s = String(+b.close.toFixed(5));
      dec = Math.max(dec, s.includes('.') ? s.length - s.indexOf('.') - 1 : 0);
    }
    const prev = cache;
    cache = { key, t, r, barMs, dec: Math.min(5, dec), lo: fp.map((b) => b.low), hi: fp.map((b) => b.high) };
    fireAlerts(cache, !prev);
    queueMicrotask(render);
    return cache;
  };

  /** One alert per stage reached by the last legs, on the newest bars (live only); the first run only records. */
  const fireAlerts = (c: Run, first: boolean) => {
    const { t, r } = c;
    const li = t.length - 1;
    const sym = app.feed?.symbol ?? '';
    const live = !first && S.alerts && !app.replaying && app.status.state === 'live';
    const tf = tfShort(c.barMs);
    const f = (x: number) => x.toFixed(c.dec);
    const atIdx = (ts: number) => {
      let k = t.length - 1;
      while (k > 0 && t[k] > ts) k--;
      return k;
    };
    for (const L of r.legs.slice(-3)) {
      const id = `${L.tBos}|${L.dir}`;
      const T = L.trade;
      const events: Array<[string, PoiCisdAlert, number, string]> = [
        ['leg', 'PC_LEG', L.iBos, `${tfShort(S.htf)} ${L.dir === -1 ? 'bearish' : 'bullish'} BOS ${f(L.bosLevel)} · DOL ${f(L.dol)} · ${L.pois.length} POI${L.pois.length === 1 ? '' : 's'}`],
      ];
      if (L.mit) events.push(['mit', 'PC_MITIGATED', atIdx(L.mit.t + S.mtf - 1), `${poiName(L.mit.kind)} mitigated on ${tfShort(S.mtf)}`]);
      if (L.sweep) events.push(['sweep', 'PC_SWEEP', L.sweep.i, `Mitigation ${L.dir === -1 ? 'high' : 'low'} swept ${f(L.sweep.price)} · waiting for the CISD`]);
      if (L.cisd && T && T.status !== 'skipped')
        events.push(['cisd', 'PC_CISD', L.cisd.i, `CISD · ${L.dir === -1 ? 'SELL' : 'BUY'} ${T.from === 'market' ? 'at market' : 'limit'} ${f(T.entry)} · SL ${f(T.sl)} · TP ${f(T.tp)} · ${T.rr.toFixed(1)}R`]);
      if (T?.iFill !== undefined && T.from !== 'market') events.push(['fill', 'PC_FILLED', T.iFill, `${L.dir === -1 ? 'SELL' : 'BUY'} filled ${f(T.entry)}`]);
      if (T?.status === 'closed' && T.iExit !== undefined) events.push(['exit', T.how === 'sl' ? 'PC_SL' : 'PC_TP', T.iExit, `${T.how === 'tp' ? 'TP' : T.how === 'sl' ? 'Stop' : 'Timed out'} ${fR(T.r)}`]);
      for (const [k, ev, at, text] of events) {
        const kk = `${id}|${k}`;
        if (alerted.has(kk)) continue;
        alerted.add(kk);
        if (!live || at < li - 1) continue;
        app.pushEvent({ ts: Date.now(), level: ev === 'PC_SL' || ev === 'PC_TP' ? 'info' : 'signal', text: `POI·CISD · ${sym} ${tf} · ${text} · ${poiCisdAlertJson(ev, L, sym, tf, t[at] ?? Date.now())}` });
      }
    }
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.on || tr.priceBased) return;
    const c = result();
    if (c) draw(g, tr, c);
  };
  const hline = (g: CanvasRenderingContext2D, x0: number, x1: number, y: number, col: string, dash: number[] = [], w = 1) => {
    g.strokeStyle = col;
    g.lineWidth = w;
    g.setLineDash(dash);
    g.beginPath();
    g.moveTo(x0, y);
    g.lineTo(x1, y);
    g.stroke();
    g.setLineDash([]);
    g.lineWidth = 1;
  };
  const tag = (g: CanvasRenderingContext2D, txt: string, x: number, y: number, bg: string) => {
    const w = g.measureText(txt).width + 8;
    g.fillStyle = bg;
    g.beginPath();
    g.roundRect?.(x, y - 10, w, 14, 3);
    g.fill();
    g.fillStyle = '#fff';
    g.fillText(txt, x + 4, y);
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, c: Run) => {
    const { t, r } = c;
    const top = tr.priceTop ?? 0;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const step = Math.max(4, tr.barW ?? 8);
    const li = t.length - 1;
    const right = tr.plotRight;
    const xT = (ts: number) => tr.tsToX(ts);
    const xI = (i: number) => tr.tsToX(t[Math.min(i, li)]);
    const f = (x: number) => x.toFixed(c.dec);
    g.save();
    g.beginPath();
    g.rect(0, top, right, tr.priceBottom - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';
    for (const L of r.legs.slice(-Math.max(1, S.maxLegs))) {
      const isCur = L === r.current;
      const col = L.dir === 1 ? BULL : BEAR;
      const live = L.trade && (L.trade.status === 'open' || L.trade.status === 'pending');
      // The draw on liquidity ends where price reaches it after the mitigation (the engine's dolHit; before the
      // mitigation the DOL still extends with price, so a new low is not "taken").
      const dolTaken = !!L.dolHit;
      let xDol = L.dolHit ? xI(L.dolHit.i) + half : right;
      // Older legs stop shortly after they ended; the current leg's levels stay until its draw on liquidity is taken.
      const xEnd = isCur ? (dolTaken && !live ? Math.min(right, xDol + 6 * step) : right) : L.tEnd !== undefined && !live ? Math.min(right, xT(L.tEnd) + 6 * step) : right;
      xDol = Math.min(xDol, xEnd);
      const fade = isCur ? 1 : 0.55;
      // BOS: the broken level from the origin to the BOS candle.
      const xb = xT(L.tBosCandle);
      hline(g, xT(L.origin.t), xb + half, tr.pToY(L.bosLevel), rgba(col, 0.7 * fade), [4, 2]);
      if (S.showLabels) {
        g.fillStyle = rgba(col, fade);
        g.fillText(`BOS ${tfShort(S.htf)}`, xb + half + 2, tr.pToY(L.bosLevel) + (L.dir === -1 ? 11 : -3));
      }
      if (S.showLevels) {
        const y = tr.pToY(L.dol);
        hline(g, xT(L.dolT), xDol, y, rgba(col, 0.85 * fade), [6, 3], 1.5);
        if (S.showLabels) {
          g.fillStyle = rgba(col, fade);
          g.fillText(`$$ DOL ${f(L.dol)}${xDol < xEnd ? ' ✓ taken' : ''}`, Math.max(xT(L.dolT) + 3, Math.min(xDol - 75, right - 75)), y + (L.dir === -1 ? 11 : -3));
        }
      }
      if (S.showPois) {
        for (const z of L.pois) {
          const x0 = xT(z.t);
          const x1 = z.failT !== undefined ? xT(z.failT) : xEnd;
          if (x1 < 0 || x0 > right) continue;
          const yT = tr.pToY(z.top);
          const yB = tr.pToY(z.bot);
          const failed = z.failT !== undefined;
          const used = L.mit?.kind === z.kind;
          g.fillStyle = rgba(col, failed ? 0.04 : used ? 0.2 : 0.12);
          g.fillRect(x0, yT, x1 - x0, Math.max(1, yB - yT));
          g.strokeStyle = rgba(col, (failed ? 0.3 : 0.75) * fade);
          g.setLineDash(failed ? [2, 3] : []);
          g.strokeRect(x0, yT, x1 - x0, Math.max(1, yB - yT));
          g.setLineDash([]);
          if (S.showLabels && yB - yT >= 7) {
            g.fillStyle = rgba(col, fade);
            g.fillText(`${poiName(z.kind)} ${tfShort(S.htf)}${failed ? ' ✗' : ''}`, Math.max(x0 + 3, 3), (yT + yB) / 2 + 3);
          }
        }
      }
      if (S.showLevels) {
        if (L.mit) tag(g, 'M', xT(L.mit.t), L.mh ? tr.pToY(L.mh.price) + (L.dir === -1 ? -6 : 16) : top + 30, rgba(col, 0.85 * fade));
        if (L.mh) {
          const y = tr.pToY(L.mh.price);
          const x1 = L.sweep ? xI(L.sweep.i) : Math.min(right, L.mh.tConf !== Infinity ? xT(L.mh.tConf) + 10 * step : xT(L.mh.t) + 6 * step);
          hline(g, xT(L.mh.t), x1, y, rgba('#ffd54f', 0.8 * fade), [3, 2]);
          if (S.showLabels) {
            g.fillStyle = rgba('#ffd54f', fade);
            g.fillText(`mitigation ${L.dir === -1 ? 'high' : 'low'}`, xT(L.mh.t) + 3, y + (L.dir === -1 ? -3 : 11));
          }
        }
        if (L.sweep) {
          const x = xI(L.sweep.i);
          const y = tr.pToY(L.sweep.price);
          g.strokeStyle = rgba('#ffd54f', fade);
          g.lineWidth = 1.5;
          g.beginPath();
          g.moveTo(x - 4, y - 4);
          g.lineTo(x + 4, y + 4);
          g.moveTo(x + 4, y - 4);
          g.lineTo(x - 4, y + 4);
          g.stroke();
          g.lineWidth = 1;
        }
        if (L.potl && (L.cisd || isCur)) {
          const y = tr.pToY(L.potl.price);
          hline(g, xI(L.potl.i) - half, L.cisd ? xI(L.cisd.i) + half : right, y, rgba(col, 0.6 * fade), [1, 2]);
          if (S.showLabels) {
            g.fillStyle = rgba(col, fade);
            g.fillText('point of total liquidity', xI(L.potl.i) + half + 2, y + (L.dir === -1 ? -3 : 11));
          }
        }
        if (L.cisd) {
          const y = tr.pToY(L.cisd.level);
          hline(g, xI(L.cisd.iRun) - half, xI(L.cisd.i) + half, y, rgba(col, fade), [], 1.5);
          if (S.showLabels) tag(g, 'CISD', xI(L.cisd.i) + half + 2, y + 4, rgba(col, 0.9 * fade));
        }
      }
      const T = L.trade;
      if (S.showTrades && !dirFlipped('poi-cisd') && T && T.status !== 'skipped') {
        const a = xI(T.iFill ?? T.iArm) - half;
        const b = T.iExit !== undefined ? xI(T.iExit) + half : T.status === 'open' || T.status === 'pending' ? Math.min(right, Math.max(xI(li) + step, a + 6 * step)) : a + 4 * step;
        const ye = tr.pToY(T.entry);
        const ys = tr.pToY(T.sl);
        const yt = tr.pToY(T.tp);
        const w = Math.max(6, b - a);
        const faded = T.status === 'expired' || T.status === 'missed';
        g.fillStyle = `rgba(242,54,69,${faded ? 0.07 : 0.22})`;
        g.fillRect(a, Math.min(ye, ys), w, Math.abs(ys - ye));
        g.fillStyle = `rgba(8,153,129,${faded ? 0.07 : 0.22})`;
        g.fillRect(a, Math.min(ye, yt), w, Math.abs(yt - ye));
        hline(g, a, a + w, ye, faded ? 'rgba(160,168,184,.5)' : '#d1d4dc', T.status === 'pending' ? [5, 3] : []);
        if (S.showLabels) {
          const res =
            T.status === 'closed'
              ? `${T.how === 'tp' ? 'TP' : T.how === 'sl' ? 'SL' : 'Time'} ${fR(T.r)}`
              : T.status === 'open'
                ? `${L.dir === 1 ? 'Long' : 'Short'} ${f(T.entry)} · open`
                : T.status === 'pending'
                  ? `${L.dir === 1 ? 'Buy' : 'Sell'} limit ${f(T.entry)} · ${T.rr.toFixed(1)}R`
                  : T.status === 'missed'
                    ? 'DOL first (no fill)'
                    : 'Limit expired';
          tag(g, res, a + w + 4, ye + 4, T.r !== undefined ? (T.r > 0 ? '#1b7a70' : '#a83a38') : 'rgba(40,46,60,.92)');
        }
      }
    }
    g.restore();

    // Top-down checklist of the current leg.
    if (S.showPanel && r.current) {
      g.save();
      g.font = '11px Inter, system-ui, sans-serif';
      const rows = poiCisdChecklist(r.current, f, when, tfShort(S.htf), tfShort(S.mtf));
      // Once price has reached the draw on liquidity the leg is complete: say so (its levels are no longer drawn).
      const C = r.current;
      const live = C.trade && (C.trade.status === 'open' || C.trade.status === 'pending');
      if (C.dolHit && !live) rows.push([`DOL taken ${when(C.dolHit.t)} · leg complete · waiting for the next ${tfShort(S.htf)} break of structure`, true]);
      const head = `TOP-DOWN · ${tfShort(S.htf)} → ${tfShort(S.mtf)} → ${tfShort(c.barMs)}`;
      const lines = rows.map(([s, ok]) => `${ok ? '✓' : '○'} ${s}`);
      const w = Math.min(480, Math.max(g.measureText(head).width, ...lines.map((s) => g.measureText(s).width)) + 18);
      const h = (lines.length + 1) * 14 + 10;
      const defX = Math.max(4, tr.plotRight - w - 8);
      publishRules('POI·CISD', head, lines); // the rules checker goes with its Telegram / WhatsApp alerts
      const { x, y } = panelPos('poiCisdMount:checklist', defX, checklistTop(g.canvas, top, h), w, h);
      g.fillStyle = 'rgba(19,23,34,.86)';
      g.beginPath();
      g.roundRect?.(x, y, w, h, 6);
      g.fill();
      g.fillStyle = r.current.dir === 1 ? BULL : BEAR;
      g.font = '600 11px Inter, system-ui, sans-serif';
      g.fillText(head, x + 8, y + 16);
      g.font = '11px Inter, system-ui, sans-serif';
      lines.forEach((s, k) => {
        g.fillStyle = rows[k][1] ? '#d1d4dc' : '#8a93a6';
        g.fillText(s, x + 8, y + 30 + k * 14, w - 14);
      });
      g.restore();
    }
    const st = r.stats;
    drawPerfPanel(g, tr, 'poi-cisd', 'POI · CISD', perfStats(poiCisdPerfTrades(r.legs)), {
      dir: { bars: app.fp?.bars, t: c.t, trades: () => r.legs.map((L) => L.trade && dirTrade(L.dir, L.trade.iFill, L.trade.entry, L.trade.sl, L.trade.tp, L.trade.iExit, L.trade.how === 'timeout')) },
      visible: () => S.on,
      empty: 'No closed POI·CISD trades yet',
      extra: [['LEGS · MITIGATED · CISD', `${st.legs} · ${st.mitigated} · ${st.cisd}`]],
    });
  };

  // ── Settings / results window ──
  const bodies = new Set<HTMLElement>();
  const render = () => {
    if (!bodies.size) return;
    const c = S.on ? result() : undefined;
    const p = S.p;
    const num = (k: keyof PoiCisdParams, label: string) => `<label class="pc-row"><span>${esc(label)}</span><input type="number" step="any" data-pc="p.${k}" value="${p[k]}"></label>`;
    const chk = (k: keyof PoiCisdUi, label: string) => `<label><input type="checkbox" data-pc="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const sel = (k: 'htf' | 'mtf', list: Array<[number, string]>) => `<select data-pc="${k}">${list.map(([v, l]) => `<option value="${v}" ${S[k] === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
    const f = (x: number) => (c ? x.toFixed(c.dec) : String(x));
    const rows = (c?.r.legs ?? [])
      .slice(-12)
      .reverse()
      .map((L) => {
        const T = L.trade;
        const res = !T ? `${L.state}${L.note ? `: ${L.note}` : ''}` : T.status === 'closed' ? `${(T.how ?? '').toUpperCase()} ${fR(T.r)}` : T.status === 'skipped' ? `No trade: ${T.skip}` : T.status;
        return `<tr><td>${esc(when(L.tBos))}</td><td class="${L.dir === 1 ? 'pc-up' : 'pc-dn'}">${L.dir === 1 ? 'Bull' : 'Bear'}</td><td>${f(L.dol)}</td><td>${L.pois.map((z) => `${poiName(z.kind, true)}${z.failT !== undefined ? '✗' : ''}`).join(' ') || '–'}</td><td>${L.mit ? poiName(L.mit.kind) : '–'}</td><td>${L.sweep ? '✓' : '–'}</td><td>${L.cisd ? '✓' : '–'}</td><td>${T && T.status !== 'skipped' ? `${f(T.entry)} · ${T.rr.toFixed(1)}R` : '–'}</td><td>${esc(res)}</td></tr>`;
      })
      .join('');
    const st = c?.r.stats;
    const html = `<div class="pc-win">
<div class="pc-row"><label><input type="checkbox" data-pc="on" ${S.on ? 'checked' : ''}> Show on the chart</label><label><input type="checkbox" data-pc="alerts" ${S.alerts ? 'checked' : ''}> Alerts</label></div>
${perfPanelSettingsHtml('poi-cisd')}
<div class="pc-row"><button type="button" data-open-scan="poi-cisd-scan">🔎 Open the POI·CISD scanner (many assets)</button></div>
<div class="pc-note">Top-down: the structure timeframe's last break of structure sets the direction and the draw on liquidity (DOL); its unmitigated Extreme OB, Reclaim block and FVG (in premium for sells / discount for buys) are the POIs; price reaching the DOL before the CISD ends the leg. On the mitigation timeframe price must trade into a POI without closing through it, then on this chart sweep the high (low) that mitigation made and give a change in state of delivery (a close through the open of the up-close run that made the high). Sell from the CISD's fair value gap, stop above the high, target the DOL.</div>
<div class="pc-row"><span>Structure → mitigation</span><span>${sel('htf', PC_HTFS)} → ${sel('mtf', PC_MTFS)} → this chart</span></div>
<div class="pc-h">STRUCTURE &amp; MITIGATION</div>
${num('htfPivot', 'Structure swing length (candles each side)')}${num('mtfPivot', 'Mitigation high confirmed after (candles)')}${num('maxWait', 'Wait for a mitigation (mitigation candles)')}
<label class="pc-row"><span>Sell POIs only in premium / buy POIs only in discount (beyond 50 % of the dealing range)</span><input type="checkbox" data-pc="p.premium" ${p.premium !== false ? 'checked' : ''}></label>
<div class="pc-h">ENTRY (this chart)</div>
${num('cisdBars', 'CISD within (bars of the sweep)')}${num('entryBars', 'Limit valid for (bars)')}${num('slBufAtr', 'Stop buffer (× ATR)')}${num('minRR', 'Minimum reward : risk')}${num('maxHold', 'Max bars in trade')}
<div class="pc-h">DISPLAY</div>
<div class="pc-row pc-chips">${chk('showPois', 'POIs')}${chk('showLevels', 'DOL / mitigation / sweep / CISD')}${chk('showTrades', 'Trades')}${chk('showPanel', 'Checklist')}${chk('showLabels', 'Labels')}</div>
<label class="pc-row"><span>Legs drawn</span><input type="number" step="1" data-pc="maxLegs" value="${S.maxLegs}"></label>
${
  c && st
    ? `<div class="pc-h">RESULTS · ${c.t.length} bars · ${esc(tfShort(S.htf))} → ${esc(tfShort(S.mtf))} → ${esc(tfShort(c.barMs))}</div>
<div class="pc-grid"><span>Legs</span><b>${st.legs}</b><span>Mitigated</span><b>${st.mitigated}</b><span>CISD</span><b>${st.cisd}</b><span>Trades</span><b>${st.trades}</b><span>Win</span><b>${st.trades ? `${st.winRate.toFixed(0)}%` : '–'}</b><span>Total</span><b>${st.trades ? fR(st.totalR) : '–'}</b></div>
<table class="pc-t"><tr><th>BOS</th><th>Side</th><th>DOL</th><th>POIs</th><th>Mitigated</th><th>Sweep</th><th>CISD</th><th>Entry</th><th>Result</th></tr>${rows}</table>`
    : `<div class="pc-note">${S.on ? `Needs a chart timeframe below ${esc(tfShort(S.mtf))} (and the mitigation timeframe below the structure one) with at least 30 closed bars.` : 'Tick “Show on the chart” to run it on the current chart.'}</div>`
}
<div class="pc-note">Each step uses only closed candles of its timeframe, so nothing repaints. One trade per leg; a new break of structure replaces a leg that has not traded. A bar touching the stop and the target counts the stop. Results are gross. Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.pc;
    if (!k) return;
    if (k === 'p.premium') S.p.premium = el.checked;
    else if (k.startsWith('p.')) {
      const pk = k.slice(2) as Exclude<keyof PoiCisdParams, 'premium'>;
      const v = Number(el.value);
      if (!(Number.isFinite(v) && v >= 0)) return;
      if ((pk === 'htfPivot' || pk === 'cisdBars' || pk === 'entryBars' || pk === 'maxWait') && v < 1) return;
      S.p[pk] = v;
    } else if (k === 'htf' || k === 'mtf') S[k] = Number(el.value);
    else if (k === 'maxLegs') {
      const v = Math.floor(Number(el.value));
      if (!(v >= 1)) return;
      S.maxLegs = v;
    } else if (el.type === 'checkbox') (S as unknown as Record<string, unknown>)[k] = el.checked;
    save();
    cache = undefined;
    alerted = new Set();
    btn?.classList.toggle('pc-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('pc-style')) {
    const stl = document.createElement('style');
    stl.id = 'pc-style';
    stl.textContent = `.pc-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:360px;max-width:720px}
.pc-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.pc-row input[type=number]{width:90px}
.pc-chips{justify-content:flex-start}
.pc-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.pc-note{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.pc-grid{display:grid;grid-template-columns:repeat(12,auto);gap:2px 8px}.pc-grid span{color:var(--muted,#8a93a6)}
.pc-t{border-collapse:collapse;width:100%;font-size:11px}
.pc-t th,.pc-t td{padding:2px 5px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.pc-t th:first-child,.pc-t td:first-child{text-align:left}
.pc-up{color:#26a69a}.pc-dn{color:#ef5350}
.pc-on{background:#5c6bc0 !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'poi-cisd',
        title: 'POI · CISD — top-down: structure → POI mitigation → sweep → change in state of delivery',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('change', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onWin);
          };
        },
      },
    }),
  );
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'poi-cisd' } }));

  let btn: HTMLButtonElement | null = null;
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="poiCisdBtn" title="Top-down POI to CISD entries toward liquidity. Right-click: settings."><span>🧭</span>POI·CISD</button></div>' +
      '<div class="rcap">POI·CISD</div>';
    pane.append(group);
    btn = group.querySelector('#poiCisdBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('pc-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('pc-on', S.on);
  }
  registerPerfPanel('poi-cisd', { label: 'POI · CISD', defPos: 'Top Left', redraw: () => (app.dirty = true) });
  registerChartLayer('poi-cisd', {
    label: 'POI · CISD',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('pc-on');
      app.dirty = true;
      render();
    },
  });
}
