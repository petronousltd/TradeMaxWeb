/**
 * ICC (Indication · Correction · Continuation — Trades By Sci) on the chart: Indicators & Strategies → ICC.
 * Engine: src/indicators/icc.ts. Draws the level of interest, the swing points, the current phase, the entry / stop /
 * halfway / target box and the result; a card shows the 4H / 1H / 15m / chart-TF trend alignment. Alerts fire on
 * indication, correction and continuation (live only). High-impact USD news blocks entries (economic calendar).
 * Signals only; nothing places orders.
 */
import type { OrderflowApp } from '../app';
import { panelPos } from './panelDrag';
import type { FootprintBar } from '../core/types';
import { blackoutWindows, fetchCalendar, filterEvents } from '../analysis/calendar';
import { ICC_DEFAULTS, iccSession, IccParams, IccResult, IccSetup, runIcc } from '../indicators/icc';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { perfStats } from '../indicators/perfStats';
import { dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { onSettingsChanged } from './settingsBus';
import { TIMEFRAMES } from '../core/timeframes';

const KEY = 'trademax.icc.v1';
type Saved = Omit<IccParams, 'blackouts'>;
interface IccUi {
  on: boolean;
  alerts: boolean;
  news: boolean;
  newsMin: number;
  p: Saved;
}
const BASE: Saved = (({ blackouts: _b, ...rest }) => rest)(ICC_DEFAULTS);
const DEF: IccUi = { on: false, alerts: true, news: true, newsMin: 10, p: { ...BASE } };

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const fx = (v: number | undefined, d = 2) => (v !== undefined && Number.isFinite(v) ? v.toFixed(d) : '–');
const fR = (v: number | undefined) => (v !== undefined && Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}R` : '–');
const PHASE: Record<IccSetup['phase'], string> = {
  indication: 'Indication',
  correction: 'Correction',
  open: 'Continuation · in trade',
  win: 'Target hit',
  loss: 'Stopped',
  timeout: 'Timed out',
  invalidated: 'Invalidated',
  expired: 'Expired',
  missed: 'Missed',
};
const trendTxt = (t: number) => (t > 0 ? '▲ bull' : t < 0 ? '▼ bear' : '– mixed');

export function mountIcc(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const load = (): IccUi => {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<IccUi>;
      return { ...DEF, ...raw, p: { ...BASE, ...(raw.p ?? {}) } };
    } catch {
      return { ...DEF, p: { ...BASE } };
    }
  };
  const S: IccUi = load();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };

  // ── Engine run (cached per bars + settings) ──
  let cache: { key: string; t: number[]; r: IccResult } | undefined;
  let alerted = new Map<string, string>();
  // The Report tab's ⚙ Inputs rewrote the saved settings: reload them and redraw.
  onSettingsChanged(KEY, () => {
    Object.assign(S, load());
    cache = undefined;
    alerted = new Map();
    btn?.classList.toggle('icc-on', S.on);
    app.dirty = true;
    render();
  });

  // ── News blackouts (high-impact USD, ±newsMin) from the economic calendar ──
  let blackouts: Array<{ from: number; to: number }> = [];
  const loadNews = async () => {
    try {
      const ev = await fetchCalendar(false);
      blackouts = blackoutWindows(filterEvents(ev, 'High', 'USD'), S.newsMin, S.newsMin).map((w) => ({ from: w.from, to: w.to }));
    } catch {
      blackouts = [];
    }
    cache = undefined;
    app.dirty = true;
  };
  void loadNews();
  setInterval(() => void loadNews(), 3_600_000);

  const result = () => {
    const fp = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1).slice(-3000);
    if (fp.length < 60) return undefined;
    const last = fp[fp.length - 1];
    const key = `${JSON.stringify(S.p)}|${S.news ? blackouts.length : 0}|${app.feed?.symbol ?? ''}|${fp.length}|${fp[0].start}|${last.start}|${last.close}`;
    if (cache?.key === key) return cache;
    const t = fp.map((b) => b.start);
    const r = runIcc(
      fp.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close })),
      { ...S.p, blackouts: S.news ? blackouts : [] },
    );
    const prev = cache;
    cache = { key, t, r };
    if (prev) fireAlerts(r, t);
    else for (const s of r.setups) alerted.set(`${s.dir}|${t[s.iInd]}`, s.phase);
    queueMicrotask(render);
    return cache;
  };
  /** Alerts when a setup reaches a new phase on the newest bars (indication / correction / continuation), live only. */
  const fireAlerts = (r: IccResult, t: number[]) => {
    const li = t.length - 1;
    const sym = app.feed?.symbol ?? '';
    const live = S.alerts && !app.replaying && app.status.state === 'live';
    for (const s of r.setups) {
      const id = `${s.dir}|${t[s.iInd]}`;
      if (alerted.get(id) === s.phase) continue;
      alerted.set(id, s.phase);
      const at = s.phase === 'indication' ? s.iInd : s.phase === 'correction' ? s.iCorr : s.phase === 'open' ? s.iEntry : undefined;
      if (!live || at === undefined || at < li - 1) continue;
      const side = s.dir === 1 ? 'BUY' : 'SELL';
      const text =
        s.phase === 'indication'
          ? `ICC · ${sym} · Indication (${s.dir === 1 ? 'higher high' : 'lower low'}) · level of interest ${fx(s.loi, 5)} — wait for the correction`
          : s.phase === 'correction'
            ? `ICC · ${sym} · Correction back through ${fx(s.loi, 5)} — must hold ${fx(s.guard, 5)}; watch the 15m / 5m for the shift`
            : `ICC · ${sym} · Continuation ${side} ${fx(s.entry, 5)} · stop ${fx(s.stop, 5)} · half off ${fx(s.half, 5)} · target ${fx(s.target, 5)}`;
      app.pushEvent({ ts: Date.now(), level: s.phase === 'open' ? 'signal' : 'info', text });
    }
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.on || tr.priceBased) return;
    const c = result();
    if (c) draw(g, tr, c.t, c.r);
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, t: number[], r: IccResult) => {
    const top = tr.priceTop ?? 0;
    const li = t.length - 1;
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, tr.priceBottom - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';
    const structT = (i: number) => r.struct[i]?.t ?? t[0];
    for (const s of r.setups.slice(-8)) {
      const col = s.dir === 1 ? '#26a69a' : '#ef5350';
      const xInd = tr.tsToX(t[s.iInd]);
      const xEnd = s.iExit !== undefined ? tr.tsToX(t[s.iExit]) : tr.plotRight;
      if (xEnd < -20 || xInd > tr.plotRight + 40) continue;
      // Swing points L / H (H / L for shorts) on the phase timeframe.
      const p1 = { x: tr.tsToX(structT(s.s1.i)), y: tr.pToY(s.s1.p) }, p2 = { x: tr.tsToX(structT(s.s2.i)), y: tr.pToY(s.s2.p) };
      g.fillStyle = '#cfd6e4';
      g.fillText(s.dir === 1 ? 'L' : 'H', p1.x - 3, p1.y + (s.dir === 1 ? 12 : -4));
      g.fillText(s.dir === 1 ? 'H' : 'L', p2.x - 3, p2.y + (s.dir === 1 ? -4 : 12));
      // Level of interest.
      const x0 = Math.max(0, p2.x);
      const yL = tr.pToY(s.loi);
      g.strokeStyle = '#f2a93b';
      g.setLineDash([5, 3]);
      g.beginPath();
      g.moveTo(x0, yL);
      g.lineTo(xEnd, yL);
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = '#f2a93b';
      g.fillText(`LOI ${fx(s.loi, 5)}`, x0 + 3, yL - 3);
      // The higher low (lower high) that must hold.
      const yG = tr.pToY(s.guard);
      g.strokeStyle = 'rgba(207,214,228,.35)';
      g.setLineDash([2, 3]);
      g.beginPath();
      g.moveTo(x0, yG);
      g.lineTo(xEnd, yG);
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = 'rgba(207,214,228,.7)';
      g.fillText(s.dir === 1 ? 'HL' : 'LH', x0 + 3, yG + (s.dir === 1 ? 11 : -3));
      // Phase markers: I = indication, C = correction, C² = continuation entry.
      const mark = (i: number | undefined, label: string) => {
        if (i === undefined) return;
        g.fillStyle = col;
        g.fillText(label, tr.tsToX(t[i]) - 3, s.dir === 1 ? yL - 14 : yL + 20);
      };
      mark(s.iInd, 'I');
      mark(s.iCorr, 'C');
      if (s.iShift !== undefined) {
        g.fillStyle = '#4fc3f7';
        g.fillText('shift', tr.tsToX(t[s.iShift]) - 8, s.dir === 1 ? yL + 22 : yL - 16);
      }
      if (s.iEntry !== undefined && s.entry !== undefined && s.stop !== undefined && s.target !== undefined && s.half !== undefined) {
        if (dirFlipped('icc')) {
          mark(s.iEntry, 'C²');
          continue;
        }
        const xe = tr.tsToX(t[s.iEntry]);
        const ye = tr.pToY(s.entry), ys = tr.pToY(s.stop), yt = tr.pToY(s.target), yh = tr.pToY(s.half);
        const w = Math.max(2, xEnd - xe);
        g.fillStyle = 'rgba(239,83,80,.13)';
        g.fillRect(xe, Math.min(ye, ys), w, Math.abs(ys - ye));
        g.fillStyle = 'rgba(38,166,154,.13)';
        g.fillRect(xe, Math.min(ye, yt), w, Math.abs(yt - ye));
        g.strokeStyle = col;
        g.beginPath();
        g.moveTo(xe, ye);
        g.lineTo(xe + w, ye);
        g.stroke();
        g.strokeStyle = 'rgba(38,166,154,.6)';
        g.setLineDash([3, 3]);
        g.beginPath();
        g.moveTo(xe, yh);
        g.lineTo(xe + w, yh);
        g.stroke();
        g.setLineDash([]);
        mark(s.iEntry, 'C²');
        g.fillStyle = col;
        const res = s.phase === 'open' ? ' · open' : s.r !== undefined ? ` · ${fR(s.r)}` : '';
        g.fillText(`${s.dir === 1 ? 'BUY' : 'SELL'} ${fx(s.entry, 5)} · ½ ${fx(s.half, 5)} · T ${fx(s.target, 5)}${res}`, xe + 3, s.dir === 1 ? Math.max(ye, ys) + 12 : Math.min(ye, ys) - 4);
      } else if (s.phase === 'invalidated' || s.phase === 'expired' || s.phase === 'missed') {
        g.fillStyle = '#8a93a6';
        g.fillText(PHASE[s.phase], Math.max(x0, xEnd - 60), yL + (s.dir === 1 ? 12 : -4));
      }
    }
    // Card: the trend alignment and the newest setup's phase.
    // The newest setup that is still live (an older one may still be running after a newer one finished).
    const live = [...r.setups].reverse().find((x) => x.phase === 'indication' || x.phase === 'correction' || x.phase === 'open');
    const sess = iccSession(t[li]);
    const lines = [
      `ICC · ${Math.round(S.p.htfMs / 3_600_000)}H ${trendTxt(r.trend.htf[li])} · ${Math.round(S.p.structMs / 3_600_000)}H ${trendTxt(r.trend.struct[li])} · 15m ${trendTxt(r.trend.m15[li])} · chart ${trendTxt(r.trend.base[li])}`,
      live
        ? `Now: ${live.dir === 1 ? 'LONG' : 'SHORT'} ${PHASE[live.phase]} · LOI ${fx(live.loi, 5)}${live.phase === 'correction' ? ` · hold ${fx(live.guard, 5)}${live.iShift !== undefined ? ' · shift ✓' : ' · wait for the shift'}` : ''}${live.phase === 'open' ? ` · stop ${fx(live.stop, 5)} · T ${fx(live.target, 5)}` : ''}`
        : 'Now: waiting for an indication',
      `${r.stats.trades} trades · win ${fx(r.stats.winRate, 0)} % · avg ${fR(r.stats.avgR)} · total ${fR(r.stats.totalR)} · ${sess === 'newYork' ? 'New York session' : sess === 'london' ? 'London session' : 'Asia (no entries)'}`,
    ];
    const w = Math.max(...lines.map((l) => g.measureText(l).width)) + 14;
    const { x: bx, y: by } = panelPos('iccMount:card', 10, top + 10, w, lines.length * 14 + 8);
    g.fillStyle = 'rgba(10,12,19,.84)';
    g.strokeStyle = 'rgba(242,169,59,.55)';
    g.beginPath();
    g.roundRect?.(bx, by, w, lines.length * 14 + 8, 6);
    g.fill();
    g.stroke();
    lines.forEach((l, i) => {
      g.fillStyle = i === 0 ? '#eef1f6' : '#cfd6e4';
      g.fillText(l, bx + 7, by + 15 + i * 14);
    });
    g.restore();
    // Performance panel (shared; × hides it, the title folds it).
    const closed = r.setups.filter((x) => (x.phase === 'win' || x.phase === 'loss' || x.phase === 'timeout') && x.r !== undefined);
    drawPerfPanel(g, tr, 'icc', 'ICC', perfStats(closed.map((x) => ({ dir: x.dir, r: x.r }))), { dir: { bars: app.fp?.bars, t: t, trades: () => r.setups.map((x) => dirTrade(x.dir, x.iEntry, x.entry, x.stop, x.target, x.iExit, x.phase === 'timeout')) }, visible: () => S.on, extra: [['SETUPS', String(r.stats.setups)]] });
  };

  // ── Settings / results window ──
  const bodies = new Set<HTMLElement>();
  const TFS = TIMEFRAMES; // every timeframe (core/timeframes)
  const render = () => {
    if (!bodies.size) return;
    const c = S.on ? result() : undefined;
    const p = S.p;
    const sel = (k: keyof Saved, opts: Array<[string | number, string]>) =>
      `<select data-icc="${k}">${opts.map(([v, l]) => `<option value="${v}" ${String(p[k]) === String(v) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    const chk = (k: string, label: string, val: boolean) => `<label class="icc-row"><span>${esc(label)}</span><input type="checkbox" data-icc="${k}" ${val ? 'checked' : ''}></label>`;
    const num = (k: string, label: string, val: number) => `<label class="icc-row"><span>${esc(label)}</span><input type="number" step="any" data-icc="${k}" value="${val}"></label>`;
    const recent = (c?.r.setups ?? []).slice(-10).reverse();
    const html = `<div class="icc-win">
<div class="icc-row"><label><input type="checkbox" data-icc="on" ${S.on ? 'checked' : ''}> Show on the chart</label><label><input type="checkbox" data-icc="alerts" ${S.alerts ? 'checked' : ''}> Alerts</label></div>
${perfPanelSettingsHtml('icc')}
<div class="icc-note">Indication (higher high / lower low) → Correction (back through the level of interest while the higher low holds) → Continuation (break back through the level after the 15m / 5m shift). Target = the indication extreme, half off at the halfway point, stop below the correction low.</div>
<label class="icc-row"><span>Mark the phases on</span>${sel('structMs', TFS)}</label>
<label class="icc-row"><span>Must agree with</span>${sel('htfMs', TFS)}</label>
<label class="icc-row"><span>Alignment</span>${sel('align', [['strict', 'Same trend (video)'], ['notAgainst', 'Not against'], ['off', 'Off']])}</label>
<label class="icc-row"><span>Level of interest</span>${sel('level', [['body', 'Candle body (video default)'], ['wick', 'Wick']])}</label>
${chk('ltfConfirm', 'Wait for the small-TF break of structure', p.ltfConfirm)}
<label class="icc-row"><span>Entry</span>${sel('entry', [['break', 'On the break (no close needed)'], ['close', 'On a candle close']])}</label>
<label class="icc-row"><span>Stop</span>${sel('stop', [['swing', 'Below the correction swing'], ['half', 'Halfway point']])}</label>
${chk('partial', 'Take part off at the halfway point', p.partial)}
${num('partialPct', 'Part off at halfway, %', p.partialPct)}
<div class="icc-row"><span>Sessions</span><span class="icc-sess"><label><input type="checkbox" data-icc="london" ${p.london ? 'checked' : ''}> London</label> <label><input type="checkbox" data-icc="newYork" ${p.newYork ? 'checked' : ''}> New York</label> <label><input type="checkbox" data-icc="asia" ${p.asia ? 'checked' : ''}> Asia</label></span></div>
${chk('news', 'No entries around high-impact USD news', S.news)}
${num('newsMin', 'News window ± minutes', S.newsMin)}
<details><summary class="icc-h">Chosen settings (the video gives no numbers)</summary>
${num('pivot', 'Swing size (bars each side)', p.pivot)}${num('stopBuf', 'Stop buffer (× ATR)', p.stopBuf)}${num('minRR', 'Minimum reward : risk (target ÷ stop distance)', p.minRR)}${num('maxWait', 'Wait for the continuation (phase-TF bars)', p.maxWait)}${num('maxHold', 'Max bars in trade', p.maxHold)}</details>
${
  c
    ? `<div class="icc-h">Results on ${c.t.length} closed bars</div>
<div class="icc-grid"><span>Setups</span><b>${c.r.stats.setups}</b><span>Trades</span><b>${c.r.stats.trades}</b><span>Win rate</span><b>${fx(c.r.stats.winRate, 1)} %</b><span>Average</span><b>${fR(c.r.stats.avgR)}</b><span>Total</span><b>${fR(c.r.stats.totalR)}</b><span>News windows</span><b>${S.news ? blackouts.length : 'off'}</b></div>
<table class="icc-t"><tr><th>Side</th><th>LOI</th><th>Phase</th><th>Entry</th><th>Stop</th><th>Target</th><th>R</th></tr>${recent
        .map((s) => `<tr><td>${s.dir === 1 ? 'Long' : 'Short'}</td><td>${fx(s.loi, 5)}</td><td>${esc(PHASE[s.phase])}${s.note ? ` <span class="icc-note">(${esc(s.note)})</span>` : ''}</td><td>${fx(s.entry, 5)}</td><td>${fx(s.stop, 5)}</td><td>${fx(s.target, 5)}</td><td class="${(s.r ?? 0) >= 0 ? 'icc-up' : 'icc-dn'}">${s.r !== undefined ? fR(s.r) : '–'}</td></tr>`)
        .join('')}</table>`
    : `<div class="icc-note">${S.on ? 'Connect a chart with at least 60 closed bars — 5m or 15m works best (the phases are marked on the 1H / 4H built from it).' : 'Tick “Show on the chart” to run it on the current chart.'}</div>`
}
<div class="icc-note">ICC — Trades By Sci's method as explained in "Master ICC Trading: The A-Z Guide" (Taps Trades). Sessions are New York time: London from 03:00, New York from 09:30. Results are gross (no costs). Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.icc;
    if (!k) return;
    if (k === 'on') S.on = el.checked;
    else if (k === 'alerts') S.alerts = el.checked;
    else if (k === 'news') S.news = el.checked;
    else if (k === 'newsMin') {
      const v = Number(el.value);
      if (!(Number.isFinite(v) && v >= 0)) return;
      S.newsMin = v;
      void loadNews();
    } else {
      const cur = (S.p as unknown as Record<string, unknown>)[k];
      const v = el.type === 'checkbox' ? el.checked : typeof cur === 'number' ? Number(el.value) : el.value;
      if (typeof v === 'number' && !(Number.isFinite(v) && v >= 0)) return;
      (S.p as unknown as Record<string, unknown>)[k] = v;
    }
    save();
    cache = undefined;
    alerted = new Map();
    btn?.classList.toggle('icc-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('icc-style')) {
    const stl = document.createElement('style');
    stl.id = 'icc-style';
    stl.textContent = `.icc-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:360px;max-width:560px}
.icc-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.icc-row input[type=number]{width:90px}
.icc-sess label{margin-left:8px}
.icc-h{font-weight:700;margin-top:6px;cursor:pointer}
.icc-note{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.icc-grid{display:grid;grid-template-columns:auto auto auto auto;gap:2px 10px}
.icc-grid span{color:var(--muted,#8a93a6)}
.icc-t{border-collapse:collapse;width:100%;font-size:11px}
.icc-t th,.icc-t td{padding:2px 5px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06)}
.icc-t th:first-child,.icc-t td:first-child{text-align:left}
.icc-up{color:#26a69a}.icc-dn{color:#ef5350}
.icc-on{background:#26a69a !important;color:#000 !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'icc',
        title: 'ICC — Indication · Correction · Continuation',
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
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'icc' } }));

  // ── Ribbon: Indicators & Strategies → ICC (click = on + window, click again = off; right-click = settings) ──
  let btn: HTMLButtonElement | null = null;
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="iccBtn" title="ICC: Indication, Correction, Continuation (London/NY). Right-click: settings."><span>📈</span>ICC</button></div>' +
      '<div class="rcap">ICC</div>';
    pane.append(group);
    btn = group.querySelector('#iccBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('icc-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('icc-on', S.on);
  }
  registerPerfPanel('icc', { label: 'ICC', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  registerChartLayer('icc', {
    label: 'ICC',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('icc-on');
      app.dirty = true;
      render();
    },
  });
}
