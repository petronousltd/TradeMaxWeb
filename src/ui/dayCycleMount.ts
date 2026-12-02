/**
 * AMD price cycle on the chart: Indicators & Strategies → AMD Cycle. Engine: src/indicators/dayCycle.ts.
 * Maps the ICT Power of 3 (Accumulation → Manipulation → Distribution → Reversal) up to the current candle for
 *  - the day (A Asia · M London · D NY AM · R NY PM, New York clock by default): shaded phase bands, the Asia range box
 *    and the midnight open, and
 *  - each 4H candle (UTC-aligned: 01:00 / 05:00 / 09:00 … at UTC+1): the 4H open, the prior 4H range for the current
 *    block, Judas sweeps (J▲ / J▼), displacements (D↑ / D↓) and a per-4H tag (bias, ✓ = with the day bias, hit / miss).
 * A "now" panel and a pill on the live candle say which phase each cycle is in and what price has done so far; the
 * current cycles' expansion targets are drawn as dotted lines. Alerts (live only): DC_PHASE (day), DC_SWEEP, DC_BIAS,
 * DC_DISPLACEMENT with a webhook / MT5 JSON payload. Signals only.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import {
  alignmentStats,
  Cycle,
  DAY_CYCLE_DEFAULTS,
  DayCycleAlert,
  dayCycleAlertJson,
  dayCycleNow,
  DayCycleParams,
  DayCycleResult,
  dayBiasAt,
  dcPhaseAt,
  DC_PHASE_NAMES,
  DcNow,
  DcPhase,
  DcUnit,
  runDayCycle,
} from '../indicators/dayCycle';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { onSettingsChanged } from './settingsBus';

const KEY = 'trademax.dayCycle.v1';
export type DcMode = 'both' | 'day' | '4h';
export interface DayCycleUi {
  on: boolean;
  alerts: boolean;
  mode: DcMode;
  /** Days of phase bands drawn. */
  days: number;
  /** 4H cycles drawn. */
  h4Count: number;
  showPanel: boolean;
  showPill: boolean;
  showTargets: boolean;
  showLabels: boolean;
  p: DayCycleParams;
}
const DEF: DayCycleUi = {
  on: false,
  alerts: true,
  mode: 'both',
  days: 3,
  h4Count: 12,
  showPanel: true,
  showPill: true,
  showTargets: true,
  showLabels: true,
  p: { ...DAY_CYCLE_DEFAULTS },
};

const PHASE_COL: Record<DcPhase, string> = { A: '#7e57c2', M: '#ef5350', D: '#26a69a', R: '#ffa726', C: '#78909c' };
const PHASE_SESSION: Record<DcPhase, string> = { A: 'Asia', M: 'London', D: 'NY AM', R: 'NY PM', C: 'Close' };
const BULL = '#26a69a';
const BEAR = '#ef5350';

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0x888888;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const tfOf = (ms: number) => (ms >= 86_400_000 ? `${Math.round(ms / 86_400_000)}D` : ms >= 3_600_000 ? `${Math.round(ms / 3_600_000)}H` : ms >= 60_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 1000)}s`);
const hhmm = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const pct = (x: number) => `${x.toFixed(0)}%`;

export function loadDayCycleUi(): DayCycleUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<DayCycleUi>;
    return { ...DEF, ...raw, p: { ...DAY_CYCLE_DEFAULTS, ...(raw.p ?? {}) } };
  } catch {
    return { ...DEF, p: { ...DAY_CYCLE_DEFAULTS } };
  }
}

/** Price decimals: the most fractional digits among recent prices (0–5). */
export function priceDecimals(prices: readonly number[]): number {
  let d = 0;
  for (const v of prices) {
    const s = String(+v.toFixed(5));
    const k = s.includes('.') ? s.length - s.indexOf('.') - 1 : 0;
    if (k > d) d = k;
  }
  return Math.min(5, d);
}

/** Short tag for a 4H cycle: "▲ bull ✓ · exp · hit". `dayBias` is the day bias in force when its bias was set. */
export function h4Tag(c: Cycle, dayBias: 0 | 1 | -1): string {
  if (!c.range) return '4H';
  const parts: string[] = [];
  if (c.bias) parts.push(`${c.bias === 1 ? '▲ bull' : '▼ bear'}${dayBias === c.bias ? ' ✓' : dayBias === -c.bias ? ' ✗' : ''}`);
  else if (c.sweeps.length) parts.push(`${c.sweeps[0].side} swept`);
  else parts.push('no sweep');
  if (c.disp) parts.push('exp');
  if (c.outcome) parts.push(c.outcome);
  return parts.join(' · ');
}

/** Phase name (+ session for the day) of a timestamp. */
export function dcPhaseLabel(ts: number, unit: DcUnit, p: Partial<DayCycleParams> = {}): string {
  const ph = dcPhaseAt(ts, unit, p);
  return `${DC_PHASE_NAMES[ph]}${unit === 'day' ? ` (${PHASE_SESSION[ph]})` : ''}`;
}

export function mountDayCycle(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: DayCycleUi = loadDayCycleUi();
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
    barMs: number;
    nowTs: number;
    formingTs?: number;
    lastClose: number;
    dec: number;
    day?: DayCycleResult;
    h4?: DayCycleResult;
    nowDay?: DcNow;
    nowH4?: DcNow;
  }
  let cache: Run | undefined;
  let alerted = new Set<string>();
  let lastPhase = '';

  const result = (): Run | undefined => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    const fp = all.slice(0, -1).slice(-3000);
    if (fp.length < 20) return undefined;
    const last = fp[fp.length - 1];
    const forming = all[all.length - 1];
    const barMs = fp.length > 1 ? fp[fp.length - 1].start - fp[fp.length - 2].start : 0;
    // The clock "now": the live time, or the replay position.
    const nowTs = app.replaying ? (forming?.start ?? last.start + barMs) : Math.max(Date.now(), last.start + barMs);
    const sym = app.feed?.symbol ?? '';
    const key = `${JSON.stringify(S.p)}|${S.mode}|${sym}|${fp.length}|${fp[0].start}|${last.start}|${last.close}|${Math.floor(nowTs / 60_000)}`;
    if (cache?.key === key) return cache;
    const t = fp.map((b) => b.start);
    const bars = fp.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
    const dec = priceDecimals(fp.slice(-200).map((b) => b.close));
    const fmtP = (x: number) => x.toFixed(dec);
    const fmtT = (i: number) => hhmm(t[i]);
    const run: Run = { key, t, barMs, nowTs, formingTs: forming && forming !== last ? forming.start : undefined, lastClose: forming?.close ?? last.close, dec };
    if (S.mode !== '4h' && barMs > 0 && barMs <= 3_600_000) {
      run.day = runDayCycle(bars, S.p, nowTs, 'day');
      run.nowDay = dayCycleNow(run.day, nowTs, S.p, fmtP, fmtT);
    }
    if (S.mode !== 'day' && barMs > 0 && barMs < 4 * 3_600_000) {
      run.h4 = runDayCycle(bars, S.p, nowTs, '4h');
      run.nowH4 = dayCycleNow(run.h4, nowTs, S.p, fmtP, fmtT);
    }
    const prev = cache;
    cache = run;
    fireAlerts(run, !prev);
    queueMicrotask(render);
    return cache;
  };

  /** Alerts on events on the newest closed bars and on day phase changes (live only); the first run only records. */
  const fireAlerts = (run: Run, first: boolean) => {
    const li = run.t.length - 1;
    const sym = app.feed?.symbol ?? '';
    const live = !first && S.alerts && !app.replaying && app.status.state === 'live';
    const tf = tfOf(run.barMs);
    const fmtP = (x: number) => x.toFixed(run.dec);
    const push = (id: string, at: number, ev: DayCycleAlert, unit: DcUnit, c: Cycle, text: string, extra: Record<string, unknown> = {}) => {
      if (alerted.has(id)) return;
      alerted.add(id);
      if (!live || at < li - 1) return;
      app.pushEvent({ ts: Date.now(), level: 'signal', text: `AMD Cycle · ${sym} ${tf} · ${text} · ${dayCycleAlertJson(ev, unit, c, sym, tf, run.t[at], extra)}` });
    };
    for (const [unit, r] of [
      ['day', run.day],
      ['4h', run.h4],
    ] as const) {
      if (!r) continue;
      const name = unit === 'day' ? 'Day' : '4H';
      for (const c of r.cycles.slice(-3)) {
        for (const s of c.sweeps) {
          push(`${unit}|sw|${c.key}|${s.side}`, s.i, 'DC_SWEEP', unit, c, `${name} Judas: ${unit === 'day' ? 'Asia' : 'prior 4H'} ${s.side} swept ${fmtP(s.extreme)}`, { side: s.side, extreme: s.extreme });
          if (s.reclaimI !== undefined) push(`${unit}|bias|${c.key}|${s.side}`, s.reclaimI, 'DC_BIAS', unit, c, `${name} bias ${s.side === 'low' ? 'bullish' : 'bearish'} (sweep reclaimed)`, { side: s.side });
        }
        if (c.disp) push(`${unit}|disp|${c.key}`, c.disp.i, 'DC_DISPLACEMENT', unit, c, `${name} displacement ${c.disp.dir === 1 ? 'up' : 'down'} ${fmtP(c.disp.close)}`, { close: c.disp.close });
      }
    }
    if (run.day && run.nowDay) {
      const c = run.day.cycles[run.day.cycles.length - 1];
      const ph = `${c?.key}|${run.nowDay.phase}`;
      if (ph !== lastPhase) {
        const was = lastPhase;
        lastPhase = ph;
        if (was && live && c)
          app.pushEvent({
            ts: Date.now(),
            level: 'info',
            text: `AMD Cycle · ${sym} ${tf} · Day phase: ${DC_PHASE_NAMES[run.nowDay.phase]} (${PHASE_SESSION[run.nowDay.phase]}) · ${dayCycleAlertJson('DC_PHASE', 'day', c, sym, tf, run.nowTs, { phase: run.nowDay.phase })}`,
          });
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
  const short = (n: DcNow) => {
    const h = n.headline.split(' · ')[1] ?? n.headline;
    return h.length > 46 ? `${h.slice(0, 45)}…` : h;
  };
  const drawEvents = (g: CanvasRenderingContext2D, c: Cycle, xOf: (i: number) => number, tr: ChartTransform, unit: DcUnit) => {
    for (const s of c.sweeps) {
      const x = xOf(s.i);
      const y = tr.pToY(s.extreme);
      const col = s.side === 'high' ? BEAR : BULL;
      g.fillStyle = rgba(col, s.reclaimI !== undefined ? 0.95 : 0.55);
      g.beginPath();
      if (s.side === 'high') {
        g.moveTo(x, y - 3);
        g.lineTo(x - 4, y - 10);
        g.lineTo(x + 4, y - 10);
      } else {
        g.moveTo(x, y + 3);
        g.lineTo(x - 4, y + 10);
        g.lineTo(x + 4, y + 10);
      }
      g.closePath();
      g.fill();
      if (S.showLabels) g.fillText(`${unit === 'day' ? 'Judas' : 'J'}${s.side === 'high' ? '▼' : '▲'}`, x + 5, s.side === 'high' ? y - 6 : y + 13);
    }
    if (c.disp) {
      const x = xOf(c.disp.i);
      const y = tr.pToY(c.disp.close);
      g.fillStyle = rgba(c.disp.dir === 1 ? BULL : BEAR, 0.95);
      g.font = '600 10px Inter, system-ui, sans-serif';
      g.fillText(`${unit === 'day' ? 'Day ' : ''}D${c.disp.dir === 1 ? '↑' : '↓'}`, x + 5, y + (c.disp.dir === 1 ? -4 : 12));
      g.font = '10px Inter, system-ui, sans-serif';
    }
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, run: Run) => {
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const step = Math.max(4, tr.barW ?? 8);
    const t = run.t;
    const li = t.length - 1;
    const xOf = (i: number) => tr.tsToX(t[Math.min(i, li)]);
    const right = tr.plotRight;
    const fmtP = (x: number) => x.toFixed(run.dec);
    const xNow = run.formingTs !== undefined ? tr.tsToX(run.formingTs) : xOf(li) + step;
    g.save();
    g.beginPath();
    g.rect(0, top, right, bottom - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';

    // Day: phase bands, Asia range, midnight open.
    if (run.day) {
      const lastDay = run.day.cycles[run.day.cycles.length - 1];
      for (const d of run.day.cycles.slice(-Math.max(1, S.days))) {
        const live = d === lastDay && !d.done;
        for (const s of d.segments) {
          const x0 = xOf(s.i0) - half;
          const x1 = live && s.i1 === li ? Math.min(right, Math.max(xOf(li) + half, xNow + half)) : xOf(s.i1) + half;
          if (x1 < 0 || x0 > right) continue;
          g.fillStyle = rgba(PHASE_COL[s.phase], s.phase === 'C' ? 0.03 : 0.055);
          g.fillRect(x0, top, x1 - x0, bottom - top);
          g.fillStyle = rgba(PHASE_COL[s.phase], 0.9);
          g.fillRect(x0, top, x1 - x0, 3);
          if (S.showLabels && x1 - x0 > 30) {
            g.fillStyle = rgba(PHASE_COL[s.phase], 0.95);
            g.fillText(`${s.phase} ${PHASE_SESSION[s.phase]}`, Math.max(x0 + 3, 3), top + 13);
          }
        }
        const rg = d.range;
        if (rg) {
          const x0 = xOf(rg.i0) - half;
          const xr = xOf(rg.i1) + half;
          const xe = live ? right : xOf(d.iLast) + half;
          const yH = tr.pToY(rg.hi);
          const yL = tr.pToY(rg.lo);
          g.strokeStyle = rgba(PHASE_COL.A, 0.85);
          g.strokeRect(x0, yH, Math.max(2, xr - x0), Math.max(1, yL - yH));
          hline(g, xr, xe, yH, rgba(PHASE_COL.A, 0.55), [4, 3]);
          hline(g, xr, xe, yL, rgba(PHASE_COL.A, 0.55), [4, 3]);
          if (S.showLabels) {
            g.fillStyle = rgba(PHASE_COL.A, 0.95);
            g.fillText('Asia H', xr + 3, yH - 3);
            g.fillText('Asia L', xr + 3, yL + 11);
          }
        }
        if (d.refOpen !== undefined && d.iRef !== undefined) {
          const y = tr.pToY(d.refOpen);
          hline(g, xOf(d.iRef) - half, live ? right : xOf(d.iLast) + half, y, 'rgba(209,212,220,.6)', [6, 4]);
          if (S.showLabels) {
            g.fillStyle = 'rgba(209,212,220,.85)';
            g.fillText('Midnight open', xOf(d.iRef) + 3, y - 3);
          }
        }
        drawEvents(g, d, xOf, tr, 'day');
      }
    }

    // 4H: separators, opens, sweeps, displacements, tags; the prior range of the current block.
    if (run.h4) {
      const lastH4 = run.h4.cycles[run.h4.cycles.length - 1];
      const dayCycles = run.day?.cycles ?? [];
      for (const c of run.h4.cycles.slice(-Math.max(1, S.h4Count))) {
        const isCur = c === lastH4 && !c.done;
        const x0 = tr.tsToX(c.start) - half;
        const x1 = isCur ? right : xOf(c.iLast) + half;
        if (x1 < 0 || x0 > right) continue;
        g.strokeStyle = 'rgba(160,168,184,.35)';
        g.setLineDash([2, 4]);
        g.beginPath();
        g.moveTo(x0, top);
        g.lineTo(x0, bottom);
        g.stroke();
        g.setLineDash([]);
        if (c.refOpen !== undefined) hline(g, x0, x1, tr.pToY(c.refOpen), 'rgba(255,213,79,.55)', [3, 3]);
        const m = c.segments.find((s) => s.phase === 'M');
        if (m) {
          g.fillStyle = rgba(PHASE_COL.M, 0.5);
          g.fillRect(xOf(m.i0) - half, top + 4, xOf(m.i1) - xOf(m.i0) + 2 * half, 2);
        }
        if (isCur && c.range) {
          hline(g, x0, right, tr.pToY(c.range.hi), rgba('#90caf9', 0.7), [5, 3]);
          hline(g, x0, right, tr.pToY(c.range.lo), rgba('#90caf9', 0.7), [5, 3]);
          if (S.showLabels) {
            g.fillStyle = rgba('#90caf9', 0.95);
            g.fillText('prior 4H H', x0 + 3, tr.pToY(c.range.hi) - 3);
            g.fillText('prior 4H L', x0 + 3, tr.pToY(c.range.lo) + 11);
          }
        }
        drawEvents(g, c, xOf, tr, '4h');
        if (S.showLabels) {
          const db = c.iBias !== undefined ? dayBiasAt(dayCycles, c.iBias) : 0;
          const tag = `4H ${hhmm(c.start)} ${h4Tag(c, db)}`;
          g.fillStyle = c.bias === 1 ? rgba(BULL, 0.95) : c.bias === -1 ? rgba(BEAR, 0.95) : 'rgba(160,168,184,.8)';
          if (x1 - x0 > g.measureText(tag).width + 6) g.fillText(tag, x0 + 3, top + (run.day ? 26 : 14));
        }
      }
    }

    // Targets of the current cycles.
    if (S.showTargets) {
      const tg: Array<{ label: string; price: number; col: string }> = [];
      if (run.nowH4) for (const x of run.nowH4.targets) tg.push({ label: `4H ${x.label}`, price: x.price, col: run.nowH4.bias === 1 ? BULL : BEAR });
      if (run.nowDay) for (const x of run.nowDay.targets) tg.push({ label: `Day ${x.label}`, price: x.price, col: run.nowDay.bias === 1 ? BULL : BEAR });
      const xs = Math.max(0, xNow + step);
      for (const x of tg) {
        const y = tr.pToY(x.price);
        hline(g, xs, right, y, rgba(x.col, 0.6), [1, 3]);
        g.fillStyle = rgba(x.col, 0.95);
        const txt = `${x.label} ${fmtP(x.price)}`;
        g.fillText(txt, right - g.measureText(txt).width - 4, y - 2);
      }
    }

    // The current candle: a pill per cycle with its phase, and a marker line.
    if (S.showPill && xNow > 0 && xNow < right + 20) {
      g.font = '600 10px Inter, system-ui, sans-serif';
      const parts: Array<[string, string]> = [];
      if (run.nowDay) parts.push([`Day ${run.nowDay.phase} ▶ ${short(run.nowDay)}`, rgba(PHASE_COL[run.nowDay.phase], 0.92)]);
      if (run.nowH4) parts.push([`4H ${run.nowH4.phase} ▶ ${short(run.nowH4)}`, rgba(PHASE_COL[run.nowH4.phase], 0.92)]);
      let y = Math.max(top + 40, Math.min(bottom - 10 - 17 * parts.length, tr.pToY(run.lastClose) - 22));
      for (const [txt, bg] of parts) {
        const w = g.measureText(txt).width + 10;
        const x = Math.max(2, Math.min(right - w - 2, xNow + half + 6));
        g.fillStyle = bg;
        g.beginPath();
        g.roundRect?.(x, y - 11, w, 15, 4);
        g.fill();
        g.fillStyle = '#fff';
        g.fillText(txt, x + 5, y);
        y += 17;
      }
      g.strokeStyle = 'rgba(255,255,255,.45)';
      g.setLineDash([2, 2]);
      g.beginPath();
      g.moveTo(xNow, top);
      g.lineTo(xNow, bottom);
      g.stroke();
      g.setLineDash([]);
    }
    g.restore();

    // The "now" panel (top right of the price pane).
    if (S.showPanel && (run.nowDay || run.nowH4)) {
      g.save();
      g.font = '11px Inter, system-ui, sans-serif';
      const rows: Array<[string, string]> = [];
      const add = (name: string, n: DcNow) => {
        rows.push([`${name} · ${n.headline}`, n.bias === 1 ? BULL : n.bias === -1 ? BEAR : '#d1d4dc']);
        rows.push([n.progress, '#9aa3b5']);
        for (const l of n.lines) rows.push([`  ${l}`, '#c3c8d4']);
      };
      if (run.nowDay) add('DAY', run.nowDay);
      if (run.nowH4) add('4H', run.nowH4);
      if (run.nowDay?.bias && run.nowH4?.bias)
        rows.push(
          run.nowH4.bias === run.nowDay.bias ? ['✓ 4H cycle aligned with the day bias', BULL] : ['✗ 4H cycle against the day bias', '#ffa726'],
        );
      const w = Math.min(470, Math.max(...rows.map(([s]) => g.measureText(s).width)) + 16);
      const h = rows.length * 14 + 10;
      const x = Math.max(4, tr.plotRight - w - 8);
      const y = top + 36;
      g.fillStyle = 'rgba(19,23,34,.86)';
      g.beginPath();
      g.roundRect?.(x, y, w, h, 6);
      g.fill();
      g.strokeStyle = 'rgba(255,255,255,.08)';
      g.stroke();
      rows.forEach(([s, col], k) => {
        g.fillStyle = col;
        g.fillText(s, x + 8, y + 17 + k * 14, w - 14);
      });
      g.restore();
    }
  };

  // ── Settings / results window ──
  const bodies = new Set<HTMLElement>();
  const render = () => {
    if (!bodies.size) return;
    const run = S.on ? result() : undefined;
    const p = S.p;
    const num = (k: keyof DayCycleParams, label: string) => `<label class="dc-row"><span>${esc(label)}</span><input type="number" step="any" data-dc="p.${k}" value="${p[k]}"></label>`;
    const time = (k: keyof DayCycleParams, label: string) => `<label class="dc-row"><span>${esc(label)}</span><input type="time" data-dc="p.${k}" value="${esc(String(p[k]))}"></label>`;
    const chk = (k: keyof DayCycleUi, label: string) => `<label><input type="checkbox" data-dc="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const tzs = ['America/New_York', 'Europe/London', 'Africa/Lagos', 'UTC', 'Asia/Tokyo'];
    const statRow = (label: string, s: DayCycleResult['stats']) =>
      `<tr><td>${esc(label)}</td><td>${s.cycles}</td><td>${s.biased}</td><td>${s.biased ? pct(s.hitPct) : '–'}</td><td>${s.textbook}</td><td>${s.textbook ? pct(s.textbookHitPct) : '–'}</td></tr>`;
    let results: string;
    if (run) {
      const rows: string[] = [];
      if (run.day) rows.push(statRow('Day', run.day.stats));
      if (run.h4) rows.push(statRow('4H', run.h4.stats));
      if (run.day && run.h4) {
        const al = alignmentStats(run.h4.cycles, run.day.cycles);
        rows.push(statRow('4H with the day bias', al.aligned), statRow('4H against the day bias', al.against));
      }
      const fmtP = (x: number) => x.toFixed(run.dec);
      const recent = (r: DayCycleResult | undefined, n: number, label: (c: Cycle) => string) =>
        (r?.cycles.slice(-n).reverse() ?? [])
          .map(
            (c) =>
              `<tr><td>${esc(label(c))}</td><td>${c.range ? `${fmtP(c.range.lo)}–${fmtP(c.range.hi)}` : '–'}</td><td>${esc(c.sweeps.map((s) => `${s.side}${s.reclaimI !== undefined ? '✓' : ''}`).join(' + ') || '–')}</td><td class="${c.bias === 1 ? 'dc-up' : c.bias === -1 ? 'dc-dn' : ''}">${c.bias === 1 ? 'Bull' : c.bias === -1 ? 'Bear' : '–'}${c.both ? ' (both)' : ''}</td><td>${c.disp ? hhmm(run.t[c.disp.i]) : '–'}</td><td>${c.textbook ? '✓' : ''}</td><td>${c.done ? (c.outcome ?? '–') : 'live'}</td></tr>`,
          )
          .join('');
      results = `<div class="dc-h">RESULTS · ${run.t.length} closed bars · ${esc(tfOf(run.barMs))}</div>
${!run.day && S.mode !== '4h' ? '<div class="dc-note">The day cycle needs a chart timeframe of 1 hour or less.</div>' : ''}${!run.h4 && S.mode !== 'day' ? '<div class="dc-note">The 4H cycle needs a chart timeframe under 4 hours.</div>' : ''}
<table class="dc-t"><tr><th>Cycle</th><th>Finished</th><th>Biased</th><th>Bias hit</th><th>Textbook</th><th>Textbook hit</th></tr>${rows.join('')}</table>
${run.day ? `<div class="dc-h">LAST DAYS</div><table class="dc-t"><tr><th>Day</th><th>Asia range</th><th>Sweeps</th><th>Bias</th><th>Displacement</th><th>Textbook</th><th>Outcome</th></tr>${recent(run.day, 7, (c) => c.key)}</table>` : ''}
${run.h4 ? `<div class="dc-h">LAST 4H CYCLES</div><table class="dc-t"><tr><th>4H open</th><th>Prior 4H range</th><th>Sweeps</th><th>Bias</th><th>Displacement</th><th>Textbook</th><th>Outcome</th></tr>${recent(run.h4, 12, (c) => new Date(c.start).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }))}</table>` : ''}`;
    } else results = `<div class="dc-note">${S.on ? 'Connect a chart with at least 20 closed bars.' : 'Tick “Show on the chart” to run it on the current chart.'}</div>`;
    const modes: Array<[DcMode, string]> = [
      ['both', 'Day + 4H'],
      ['day', 'Day only'],
      ['4h', '4H only'],
    ];
    const html = `<div class="dc-win">
<div class="dc-row"><label><input type="checkbox" data-dc="on" ${S.on ? 'checked' : ''}> Show on the chart</label><label><input type="checkbox" data-dc="alerts" ${S.alerts ? 'checked' : ''}> Alerts</label></div>
<div class="dc-row"><button type="button" data-open-scan="day-cycle-scan">🔎 Open the AMD Cycle scanner (many assets)</button></div>
<div class="dc-note">Power of 3: price ranges (Accumulation), fakes out one side to take the stops there (Manipulation / Judas swing), then expands the other way (Distribution) and retraces or reverses. Day: Asia range → London sweep → NY expansion. 4H: the prior 4H candle's range → a sweep in the first hour against the 4H open → expansion → retrace in the last hour. A sweep that closes back inside the range sets the bias; a large-bodied candle through the open is the displacement.</div>
<label class="dc-row"><span>Cycles</span><select data-dc="mode">${modes.map(([v, l]) => `<option value="${v}" ${S.mode === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
<div class="dc-h">DAY PHASES</div>
<label class="dc-row"><span>Clock</span><select data-dc="p.tz">${tzs.map((z) => `<option ${p.tz === z ? 'selected' : ''}>${z}</option>`).join('')}</select></label>
${time('dayStart', 'Day starts / A Asia from')}${time('accEnd', 'M London from (midnight open)')}${time('manEnd', 'D NY AM from')}${time('disEnd', 'R NY PM from')}${time('revEnd', 'Close from')}
<div class="dc-h">4H PHASES</div>
${num('h4Man', 'Manipulation: first minutes')}${num('h4Dis', 'Distribution until minute')}${num('h4Offset', '4H block offset from UTC (minutes)')}
<div class="dc-h">DETECTION</div>
${num('sweepAtr', 'Sweep beyond the range by (× ATR)')}${num('dispAtr', 'Displacement body (× ATR)')}${num('atrLen', 'ATR length')}
<div class="dc-h">DISPLAY</div>
<div class="dc-row dc-chips">${chk('showPanel', 'Now panel')}${chk('showPill', 'Current-candle pill')}${chk('showTargets', 'Targets')}${chk('showLabels', 'Labels')}</div>
<label class="dc-row"><span>Days drawn</span><input type="number" step="1" data-dc="days" value="${S.days}"></label>
<label class="dc-row"><span>4H cycles drawn</span><input type="number" step="1" data-dc="h4Count" value="${S.h4Count}"></label>
${results}
<div class="dc-note">Everything is decided on candle closes, so markers never repaint; the phase follows the clock. "Bias hit" = the cycle closed (day: the last NY PM candle; 4H: the 4H close) beyond its open in the bias direction. 4H blocks are UTC-aligned (01:00, 05:00, 09:00 … at UTC+1). Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.dc;
    if (!k) return;
    if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof DayCycleParams;
      const cur = S.p[pk];
      if (typeof cur === 'number') {
        const v = Number(el.value);
        if (!Number.isFinite(v) || (v < 0 && pk !== 'h4Offset')) return;
        if ((pk === 'atrLen' || pk === 'h4Man' || pk === 'h4Dis') && v <= 0) return;
        (S.p as unknown as Record<string, number>)[pk] = v;
      } else {
        if (pk !== 'tz' && !/^\d{2}:\d{2}$/.test(el.value)) return;
        (S.p as unknown as Record<string, string>)[pk] = el.value;
      }
    } else if (k === 'days' || k === 'h4Count') {
      const v = Math.floor(Number(el.value));
      if (!(Number.isFinite(v) && v >= 1)) return;
      S[k] = v;
    } else if (el.type === 'checkbox') (S as unknown as Record<string, unknown>)[k] = el.checked;
    else (S as unknown as Record<string, unknown>)[k] = el.value;
    save();
    cache = undefined;
    alerted = new Set();
    lastPhase = '';
    btn?.classList.toggle('dc-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('dc-style')) {
    const stl = document.createElement('style');
    stl.id = 'dc-style';
    stl.textContent = `.dc-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:360px;max-width:680px}
.dc-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.dc-row input[type=number]{width:90px}.dc-row input[type=time]{width:100px}
.dc-chips{justify-content:flex-start}
.dc-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.dc-note{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.dc-t{border-collapse:collapse;width:100%;font-size:11px}
.dc-t th,.dc-t td{padding:2px 5px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.dc-t th:first-child,.dc-t td:first-child{text-align:left}
.dc-up{color:#26a69a}.dc-dn{color:#ef5350}
.dc-on{background:#7e57c2 !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'day-cycle',
        title: 'AMD Cycle — Power of 3 for the day and each 4H candle, up to the current candle',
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
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'day-cycle' } }));

  // ── Ribbon: Indicators & Strategies → AMD Cycle (click = on + window, click again = off; right-click = settings) ──
  let btn: HTMLButtonElement | null = null;
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="dayCycleBtn" title="AMD Cycle (Power of 3): maps Accumulation → Manipulation → Distribution → Reversal for the day (Asia → London → NY) and for each 4H candle, up to the current candle: the range, the Judas sweep, the bias, the displacement and the targets. Click again to remove; right-click for settings."><span>🔄</span>AMD Cycle</button></div>' +
      '<div class="rcap">AMD Cycle</div>';
    pane.append(group);
    btn = group.querySelector('#dayCycleBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('dc-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('dc-on', S.on);
  }
  // The phase follows the clock: repaint once a minute while on.
  setInterval(() => {
    if (S.on) app.dirty = true;
  }, 60_000);
  registerChartLayer('day-cycle', {
    label: 'AMD Cycle',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('dc-on');
      app.dirty = true;
      render();
    },
  });
  // The Report's ⚙ Inputs rewrote the saved settings: reload them (in place) and redraw.
  onSettingsChanged(KEY, () => {
    Object.assign(S, loadDayCycleUi());
    cache = undefined;
    alerted = new Set();
    lastPhase = '';
    btn?.classList.toggle('dc-on', S.on);
    app.dirty = true;
    render();
  });
}
