/**
 * Sniper Demand 50% on the chart: Indicators & Strategies → Sniper 50%.
 * Engine: src/indicators/sniperDemand.ts. Draws the wave's low and high, the demand (supply) candle, its Fib (50 % or
 * every level), the sniper entry ray ("50 % rounded up one pip, five on the end"), the TradingView-style position (green
 * reward to the higher high, red risk to the key low) and the result with the max adverse excursion ("zero
 * drawdown"). A card shows Setups · Filled % · Win % · Avg R · Avg MAE · % with MAE ≤ 1 pip. Alerts (live only):
 * NEW_SETUP, LIMIT_FILLED, TP_HIT, SL_HIT, SETUP_CANCELLED with an MT5 / webhook JSON payload. Signals only.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { fibLevel, priceDecimals, runSniper, SNIPER_DEFAULTS, SNIPER_FIB, sniperAlertJson, sniperEventOf, SniperParams, sniperPipFor, SniperResult, SniperSetup, SniperStatus } from '../indicators/sniperDemand';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { perfStats, PerfTrade } from '../indicators/perfStats';
import { dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { onSettingsChanged } from './settingsBus';

/** Closed Sniper trades (TP, SL or timeout) for the performance panel. */
export function sniperPerfTrades(setups: readonly SniperSetup[]): PerfTrade[] {
  return setups.filter((s) => (s.status === 'win' || s.status === 'loss' || s.status === 'timeout') && s.r !== undefined).map((s) => ({ dir: s.dir, r: s.r }));
}

const KEY = 'trademax.sniper.v1';
interface SniperUi {
  on: boolean;
  alerts: boolean;
  /** Every Fib level (else the 50 % only). */
  fib: boolean;
  p: SniperParams;
}
const DEF: SniperUi = { on: false, alerts: true, fib: false, p: { ...SNIPER_DEFAULTS } };

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const fR = (v: number | undefined) => (v !== undefined && Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}R` : '–');
const f1 = (v: number | undefined, d = 1) => (v !== undefined && Number.isFinite(v) ? v.toFixed(d) : '–');
export const SNIPER_STATUS_TEXT: Record<SniperStatus, string> = {
  pending: 'Limit waiting',
  open: 'Filled · in trade',
  win: 'TP hit',
  loss: 'SL hit',
  timeout: 'Timed out',
  expired: 'Limit expired',
  cancelled: 'Cancelled (target first)',
  missed: 'Missed (filled before confirmed)',
};
const tfOf = (t: number[]) => {
  const ms = t.length > 1 ? t[t.length - 1] - t[t.length - 2] : 0;
  return ms >= 86_400_000 ? `${Math.round(ms / 86_400_000)}D` : ms >= 3_600_000 ? `${Math.round(ms / 3_600_000)}H` : ms >= 60_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 1000)}s`;
};

export function mountSniperDemand(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const load = (): SniperUi => {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<SniperUi>;
      return { ...DEF, ...raw, p: { ...SNIPER_DEFAULTS, ...(raw.p ?? {}) } };
    } catch {
      return { ...DEF, p: { ...SNIPER_DEFAULTS } };
    }
  };
  const S: SniperUi = load();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };

  let cache: { key: string; t: number[]; r: SniperResult } | undefined;
  let alerted = new Map<string, string>();
  // The Report tab's ⚙ Inputs rewrote the saved settings: reload them and redraw.
  onSettingsChanged(KEY, () => {
    Object.assign(S, load());
    cache = undefined;
    alerted = new Map();
    btn?.classList.toggle('snp-on', S.on);
    app.dirty = true;
    render();
  });
  const idOf = (s: SniperSetup, t: number[]) => `${s.dir}|${t[s.zone.i1]}`;

  const result = () => {
    const fp = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1).slice(-3000);
    if (fp.length < 40) return undefined;
    const last = fp[fp.length - 1];
    const sym = app.feed?.symbol ?? '';
    const key = `${JSON.stringify(S.p)}|${sym}|${fp.length}|${fp[0].start}|${last.start}|${last.close}`;
    if (cache?.key === key) return cache;
    const t = fp.map((b) => b.start);
    const pip = S.p.pip > 0 ? S.p.pip : sniperPipFor(sym, last.close);
    const r = runSniper(
      fp.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close })),
      { ...S.p, pip },
    );
    const prev = cache;
    cache = { key, t, r };
    if (prev) fireAlerts(r, t);
    else for (const s of r.setups) alerted.set(idOf(s, t), s.status);
    queueMicrotask(render);
    return cache;
  };
  /** Alerts on a status change that happened on the newest bars (live only). */
  const fireAlerts = (r: SniperResult, t: number[]) => {
    const li = t.length - 1;
    const sym = app.feed?.symbol ?? '';
    const live = S.alerts && !app.replaying && app.status.state === 'live';
    const tf = tfOf(t);
    for (const s of r.setups) {
      const id = idOf(s, t);
      if (alerted.get(id) === s.status) continue;
      alerted.set(id, s.status);
      const ev = sniperEventOf(s);
      const at = s.status === 'pending' ? s.iPub : s.status === 'open' ? s.iFill : s.iExit;
      if (!live || !ev || at === undefined || at < li - 1) continue;
      const d = priceDecimals(s.pip);
      const side = s.dir === 1 ? 'BUY' : 'SELL';
      const head =
        ev === 'NEW_SETUP'
          ? `${side} limit ${s.entry.toFixed(d)} · SL ${s.stop.toFixed(d)} · TP ${s.target.toFixed(d)} · ${s.rr.toFixed(2)}R`
          : ev === 'LIMIT_FILLED'
            ? s.entryType === 'market'
              ? `${side} at market ${s.entry.toFixed(d)} (no pullback) · SL ${s.stop.toFixed(d)} · TP ${s.target.toFixed(d)} · ${s.rr.toFixed(2)}R`
              : `${side} limit filled ${s.entry.toFixed(d)}`
            : ev === 'TP_HIT'
              ? `TP hit ${fR(s.r)} · MAE ${f1(s.maePips)} pips`
              : ev === 'SL_HIT'
                ? `SL hit ${fR(s.r)}`
                : `${side} limit cancelled (price reached the target first)`;
      app.pushEvent({ ts: Date.now(), level: ev === 'NEW_SETUP' || ev === 'LIMIT_FILLED' ? 'signal' : 'info', text: `Sniper 50% · ${sym} ${tf} · ${head} · ${sniperAlertJson(ev, s, sym, tf)}` });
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
  const line = (g: CanvasRenderingContext2D, x0: number, x1: number, y: number, col: string, dash: number[] = []) => {
    g.strokeStyle = col;
    g.setLineDash(dash);
    g.beginPath();
    g.moveTo(x0, y);
    g.lineTo(x1, y);
    g.stroke();
    g.setLineDash([]);
  };
  const tag = (g: CanvasRenderingContext2D, txt: string, x: number, y: number, bg: string, fg = '#fff') => {
    const w = g.measureText(txt).width + 8;
    g.fillStyle = bg;
    g.beginPath();
    g.roundRect?.(x, y - 10, w, 14, 3);
    g.fill();
    g.fillStyle = fg;
    g.fillText(txt, x + 4, y);
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, t: number[], r: SniperResult) => {
    const top = tr.priceTop ?? 0;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    // Bar centre: tsToX(bar start) is the bar's left edge.
    const xOf = (i: number) => tr.tsToX(t[i]) + (tr.barW ?? 8) / 2;
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, tr.priceBottom - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';
    for (const s of r.setups.slice(-8)) {
      const d = priceDecimals(s.pip);
      const xS = xOf(s.waveStart.i);
      const xEnd = s.iExit !== undefined ? xOf(s.iExit) + half : tr.plotRight;
      if (xEnd < -20 || xS > tr.plotRight + 40) continue;
      const bullish = s.dir === 1;
      const col = bullish ? '#26a69a' : '#ef5350';
      // 1–2. The wave's low and high (thin grey, as in frame 02).
      line(g, xS, xEnd, tr.pToY(s.waveStart.p), 'rgba(160,168,184,.55)');
      line(g, xOf(s.waveEnd.i) - half, xEnd, tr.pToY(s.waveEnd.p), 'rgba(160,168,184,.55)');
      // 3. Demand / supply candle.
      const zx0 = xOf(s.zone.i0) - half - 2;
      const zx1 = xOf(s.zone.i1) + half + 2;
      const zyH = tr.pToY(s.zone.hi), zyL = tr.pToY(s.zone.lo);
      g.strokeStyle = '#4fc3f7';
      g.lineWidth = 1.5;
      g.strokeRect(zx0, zyH - 2, zx1 - zx0, zyL - zyH + 4);
      g.lineWidth = 1;
      g.fillStyle = '#4fc3f7';
      g.fillText(bullish ? 'Demand' : 'Supply', zx0, bullish ? zyL + 13 : zyH - 6);
      // 4. Fib on the candle.
      const fx1 = xOf(Math.min(t.length - 1, s.iPub)) + half;
      if (S.fib) {
        for (const f of SNIPER_FIB) {
          const p = fibLevel(s.zone.hi, s.zone.lo, f, s.dir);
          const y = tr.pToY(p);
          line(g, zx0, fx1, y, f === 0.5 ? '#f2a93b' : 'rgba(242,169,59,.35)', f === 0.5 ? [] : [2, 3]);
          g.fillStyle = f === 0.5 ? '#f2a93b' : 'rgba(242,169,59,.7)';
          g.fillText(`${(f * 100).toFixed(2)}% (${p.toFixed(d)})`, fx1 + 3, y + 3);
        }
      } else {
        const y = tr.pToY(s.p50);
        line(g, zx0, fx1, y, '#f2a93b');
        g.fillStyle = '#f2a93b';
        g.fillText(`50% ${s.p50.toFixed(d)}`, fx1 + 3, y + 3);
      }
      // 5–6. Sniper entry ray (to the fill / exit, or to the right edge while waiting). A market entry (no pullback)
      // keeps the sniper ray faint for reference and marks its own fill price.
      const mkt = s.entryType === 'market';
      const ye = tr.pToY(s.entry);
      const ySn = tr.pToY(s.sniper);
      const rayEnd = !mkt && s.iFill !== undefined ? xOf(s.iFill) : xEnd;
      line(g, zx0, rayEnd, ySn, mkt ? 'rgba(46,168,255,.4)' : '#2ea8ff', [6, 3]);
      g.fillStyle = mkt ? 'rgba(46,168,255,.6)' : '#2ea8ff';
      g.fillText(`Sniper ${s.sniper.toFixed(d)}`, zx1 + 3, ySn + (bullish ? -3 : 11));
      if (mkt && s.iFill !== undefined) {
        const xf = xOf(s.iFill);
        g.fillStyle = '#f2b705';
        g.beginPath();
        g.moveTo(xf, ye);
        g.lineTo(xf - 5, ye + (bullish ? 8 : -8));
        g.lineTo(xf + 5, ye + (bullish ? 8 : -8));
        g.closePath();
        g.fill();
        g.fillText(`Market ${s.entry.toFixed(d)}`, xf + 7, ye + (bullish ? 12 : -5));
      }
      if (s.status === 'missed') {
        g.fillStyle = '#8a93a6';
        g.fillText('Missed', xEnd - 36, ye + (bullish ? 12 : -4));
        continue;
      }
      if (dirFlipped('sniper')) continue;
      // 7–8. Position box: limit at the entry, SL at the key low, TP at the higher high.
      const xp = xOf(Math.min(t.length - 1, s.iPub));
      const w = Math.max(4, xEnd - xp);
      const ys = tr.pToY(s.stop), yt = tr.pToY(s.target);
      const faded = s.status === 'cancelled' || s.status === 'expired';
      g.fillStyle = faded ? 'rgba(239,83,80,.06)' : 'rgba(239,83,80,.2)';
      g.fillRect(xp, Math.min(ye, ys), w, Math.abs(ys - ye));
      g.fillStyle = faded ? 'rgba(38,166,154,.06)' : 'rgba(38,166,154,.2)';
      g.fillRect(xp, Math.min(ye, yt), w, Math.abs(yt - ye));
      line(g, xp, xp + w, ye, faded ? 'rgba(160,168,184,.5)' : col);
      const pipsOf = (a: number) => (Math.abs(a - s.entry) / s.pip).toFixed(1);
      const pctOf = (a: number) => ((Math.abs(a - s.entry) / s.entry) * 100).toFixed(2);
      const tTxt = `Target: ${Math.abs(s.target - s.entry).toFixed(d)} (${pctOf(s.target)}%) ${pipsOf(s.target)}`;
      const sTxt = `Stop: ${Math.abs(s.entry - s.stop).toFixed(d)} (${pctOf(s.stop)}%) ${pipsOf(s.stop)}`;
      tag(g, tTxt, xp + 2, bullish ? yt - 4 : yt + 14, faded ? 'rgba(38,166,154,.45)' : '#26a69a');
      tag(g, sTxt, xp + 2, bullish ? ys + 14 : ys - 4, faded ? 'rgba(239,83,80,.45)' : '#ef5350');
      g.fillStyle = '#eef1f6';
      g.fillText(`${bullish ? 'Buy' : 'Sell'} ${mkt ? 'market (no pullback)' : 'limit'} · RR ${s.rr.toFixed(2)}`, xp + 3, (ye + yt) / 2 + 3);
      // 9–10. Result + max adverse excursion.
      const res =
        s.status === 'win'
          ? `TP ${fR(s.r)} · MAE ${f1(s.maePips)} pips`
          : s.status === 'loss'
            ? `SL ${fR(s.r)}`
            : s.status === 'timeout'
              ? `Timeout ${fR(s.r)} · MAE ${f1(s.maePips)} pips`
              : s.status === 'open'
                ? `Filled · MAE ${f1(s.maePips)} pips`
                : s.status === 'pending'
                  ? 'Waiting for the fill'
                  : SNIPER_STATUS_TEXT[s.status];
      tag(g, res, Math.max(xp + 2, xEnd - g.measureText(res).width - 12), bullish ? Math.min(ye, yt) - 18 : Math.max(ye, yt) + 26, s.status === 'win' ? '#1b7a70' : s.status === 'loss' ? '#a83a38' : 'rgba(40,46,60,.92)');
    }
    g.restore();
    // Performance panel (shared with every signal indicator; × hides it, the title folds it).
    const st = r.stats;
    drawPerfPanel(g, tr, 'sniper', 'SNIPER 50%', perfStats(sniperPerfTrades(r.setups)), {
      dir: { bars: app.fp?.bars, t: t, trades: () => r.setups.map((x) => dirTrade(x.dir, x.iFill, x.entry, x.stop, x.target, x.iExit, x.status === 'timeout')) },
      visible: () => S.on,
      extra: [
        ['SETUPS · FILLED', `${st.setups} · ${f1(st.filledPct, 0)}%`],
        ['AVG MAE', `${f1(st.avgMaePips)} pips`],
        ['MAE ≤ 1 PIP', `${f1(st.zeroDdPct, 0)}%`],
        ['PIP · SIDE', `${r.pip} · ${S.p.dir === 'both' ? 'long + short' : S.p.dir === 'long' ? 'long only' : 'short only'}`],
      ],
    });
  };

  // ── Settings / results window ──
  const bodies = new Set<HTMLElement>();
  const render = () => {
    if (!bodies.size) return;
    const c = S.on ? result() : undefined;
    const p = S.p;
    const sel = (k: keyof SniperParams, opts: Array<[string | number, string]>) =>
      `<select data-snp="${k}">${opts.map(([v, l]) => `<option value="${v}" ${String(p[k]) === String(v) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    const chk = (k: string, label: string, val: boolean) => `<label class="snp-row"><span>${esc(label)}</span><input type="checkbox" data-snp="${k}" ${val ? 'checked' : ''}></label>`;
    const num = (k: keyof SniperParams, label: string) => `<label class="snp-row"><span>${esc(label)}</span><input type="number" step="any" data-snp="${k}" value="${p[k]}"></label>`;
    const recent = (c?.r.setups ?? []).slice(-12).reverse();
    const d = c ? priceDecimals(c.r.pip) : 5;
    const html = `<div class="snp-win">
<div class="snp-row"><label><input type="checkbox" data-snp="on" ${S.on ? 'checked' : ''}> Show on the chart</label><label><input type="checkbox" data-snp="alerts" ${S.alerts ? 'checked' : ''}> Alerts</label><label><input type="checkbox" data-snp="fib" ${S.fib ? 'checked' : ''}> Every Fib level</label></div>
${perfPanelSettingsHtml('sniper')}
<div class="snp-note">Mark the low and the high → the demand candle is the opposite-colour candle right before the green candle that started the move → Fib wick to wick, take the 50 % → go one pip above with a five on the end (1.83792 → 1.83805) → buy limit there, stop at the key low, target the higher high. Shorts mirror it.</div>
<label class="snp-row"><span>Direction</span>${sel('dir', [['both', 'Long + short'], ['long', 'Long only (demand)'], ['short', 'Short only (supply)']])}</label>
<label class="snp-row"><span>Get in</span>${sel('entryMode', [['limit', 'Limit at the sniper, wait for the pullback (video)'], ['limitOrMarket', 'Limit, or market if the pullback was missed'], ['market', 'Market on the confirmed high (no pullback)'], ['breakout', 'Market on the break of structure (earliest, TP in R)']])}</label>
<label class="snp-row"><span>Sniper price</span>${sel('rounding', [['creator', 'Creator: +1 pip, +5'], ['plain', 'Plain 50 %'], ['offset', 'Custom offset (pips)']])}</label>
${num('offsetPips', 'Custom offset, pips')}
${num('pip', 'Pip size (0 = auto from the symbol)')}
<label class="snp-row"><span>Stop</span>${sel('slMode', [['keyLow', 'Key low / high (video)'], ['candle', 'Demand-candle wick'], ['swing', 'Swing low / high']])}</label>
${num('slBufPips', 'Stop buffer, pips')}
<label class="snp-row"><span>Target</span>${sel('tpMode', [['waveHigh', 'The higher high (wave high)'], ['fixedR', 'Fixed R multiple']])}</label>
${num('rMult', 'R multiple (fixed R target)')}
${num('minRR', 'Minimum reward : risk')}
${num('expiry', 'Limit expires after (bars)')}
<details><summary class="snp-h">Wave and candle (the video gives no numbers)</summary>
${num('pivot', 'Swing size (bars each side)')}${num('minWaveAtr', 'Minimum wave, × ATR(14)')}${chk('requireBos', 'The wave must break the previous high / low by close', p.requireBos)}${num('maxBack', 'Look back for the opposite colour (bars)')}${chk('merge', 'Merge consecutive opposite-colour candles', p.merge)}${num('maxHold', 'Max bars in trade')}</details>
${
  c
    ? `<div class="snp-h">Results on ${c.t.length} closed bars · pip ${c.r.pip}</div>
<div class="snp-grid"><span>Setups</span><b>${c.r.stats.setups}</b><span>Filled</span><b>${f1(c.r.stats.filledPct, 0)} %</b><span>Win rate</span><b>${f1(c.r.stats.winRate, 1)} %</b><span>Average</span><b>${fR(c.r.stats.avgR)}</b><span>Total</span><b>${fR(c.r.stats.totalR)}</b><span>Avg MAE</span><b>${f1(c.r.stats.avgMaePips)} pips</b><span>MAE ≤ 1 pip</span><b>${f1(c.r.stats.zeroDdPct, 0)} %</b><span>Skipped (RR)</span><b>${c.r.stats.skippedRR}</b></div>
<table class="snp-t"><tr><th>Side</th><th>Candle</th><th>50 %</th><th>Entry</th><th>Stop</th><th>Target</th><th>Status</th><th>MAE</th><th>R</th></tr>${recent
        .map(
          (s) =>
            `<tr><td>${s.dir === 1 ? 'Long' : 'Short'}</td><td>${new Date(c.t[s.zone.i1]).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td><td>${s.p50.toFixed(d)}</td><td>${s.entry.toFixed(d)}</td><td>${s.stop.toFixed(d)}</td><td>${s.target.toFixed(d)}</td><td>${esc(SNIPER_STATUS_TEXT[s.status])}</td><td>${s.maePips !== undefined ? `${f1(s.maePips)} p` : '–'}</td><td class="${(s.r ?? 0) >= 0 ? 'snp-up' : 'snp-dn'}">${fR(s.r)}</td></tr>`,
        )
        .join('')}</table>`
    : `<div class="snp-note">${S.on ? 'Connect a chart with at least 40 closed bars.' : 'Tick “Show on the chart” to run it on the current chart.'}</div>`
}
<div class="snp-note">Sniper Demand 50% — @jconeofone, "How to get ZERO drawdown for your trades". Setups are published only once the swing high is confirmed (no repaint); a limit that would have filled before that is "missed". A bar touching the entry and the stop counts as a loss. MAE = how far price went against the filled limit. Results are gross (no spread). Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.snp;
    if (!k) return;
    if (k === 'on') S.on = el.checked;
    else if (k === 'alerts') S.alerts = el.checked;
    else if (k === 'fib') S.fib = el.checked;
    else {
      const cur = (S.p as unknown as Record<string, unknown>)[k];
      const v = el.type === 'checkbox' ? el.checked : typeof cur === 'number' ? Number(el.value) : el.value;
      if (typeof v === 'number' && !(Number.isFinite(v) && v >= 0)) return;
      (S.p as unknown as Record<string, unknown>)[k] = v;
    }
    save();
    cache = undefined;
    alerted = new Map();
    btn?.classList.toggle('snp-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('snp-style')) {
    const stl = document.createElement('style');
    stl.id = 'snp-style';
    stl.textContent = `.snp-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:360px;max-width:620px}
.snp-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.snp-row input[type=number]{width:90px}
.snp-h{font-weight:700;margin-top:6px;cursor:pointer}
.snp-note{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.snp-grid{display:grid;grid-template-columns:auto auto auto auto;gap:2px 10px}
.snp-grid span{color:var(--muted,#8a93a6)}
.snp-t{border-collapse:collapse;width:100%;font-size:11px}
.snp-t th,.snp-t td{padding:2px 5px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06)}
.snp-t th:first-child,.snp-t td:first-child{text-align:left}
.snp-up{color:#26a69a}.snp-dn{color:#ef5350}
.snp-on{background:#2ea8ff !important;color:#000 !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'sniper',
        title: 'Sniper Demand 50% — demand candle · Fib 50 % · +1 pip +5',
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
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'sniper' } }));

  // ── Ribbon: Indicators & Strategies → Sniper 50% (click = on + window, click again = off; right-click = settings) ──
  let btn: HTMLButtonElement | null = null;
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="sniperBtn" title="Buy limit at the 50 % of the pre-impulse candle. Right-click: settings."><span>🎯</span>Sniper 50%</button></div>' +
      '<div class="rcap">Sniper 50%</div>';
    pane.append(group);
    btn = group.querySelector('#sniperBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('snp-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('snp-on', S.on);
  }
  registerPerfPanel('sniper', { label: 'Sniper 50%', defPos: 'Top Left', redraw: () => (app.dirty = true) });
  registerChartLayer('sniper', {
    label: 'Sniper 50%',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('snp-on');
      app.dirty = true;
      render();
    },
  });
}
