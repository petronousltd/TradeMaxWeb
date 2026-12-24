/**
 * CRT + IRL / ERL on the chart: Indicators & Strategies → CRT·IRL. Engine: src/indicators/crtIrl.ts.
 * Draws on the chart's candles, from the higher timeframe (HTF): the untaken swing highs / lows (ERL, "$$" lines), the
 * fair value gaps (IRL boxes; solid while fresh, faint once tapped, ended when closed through), and each CRT: C1's range
 * (CRT high / low) with a label "CRT·IRL A+", "CRT·ERL A" or a faint "CRT —" (no context), its targets and the
 * conflict note; the lower-timeframe entries as position boxes. Shared performance panel; settings / results window
 * with each setup's reasoning; alerts (live only): CI_SETUP, CI_ENTRY, CI_FILLED, CI_TP, CI_SL. Signals only.
 */
import type { OrderflowApp } from '../app';
import { DAY, HOUR, tfName } from '../core/timeframes';
import type { FootprintBar } from '../core/types';
import { perfStats, PerfTrade } from '../indicators/perfStats';
import { CiSetup, CRT_IRL_DEFAULTS, CrtIrlAlert, crtIrlAlertJson, CrtIrlParams, CrtIrlResult, runCrtIrl } from '../indicators/crtIrl';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { onSettingsChanged } from './settingsBus';

const KEY = 'trademax.crtIrl.v1';
export interface CrtIrlUi {
  on: boolean;
  alerts: boolean;
  /** HTF in ms. */
  htf: number;
  showErl: boolean;
  showIrl: boolean;
  /** Also draw CRTs without context (faint). */
  showPlain: boolean;
  showTrades: boolean;
  showLabels: boolean;
  /** Setups drawn. */
  maxSetups: number;
  p: CrtIrlParams;
}
const DEF: CrtIrlUi = {
  on: false,
  alerts: true,
  htf: 4 * HOUR,
  showErl: true,
  showIrl: true,
  showPlain: false,
  showTrades: true,
  showLabels: true,
  maxSetups: 12,
  p: { ...CRT_IRL_DEFAULTS },
};
export const CI_HTFS: Array<[number, string]> = [
  [HOUR, '1H'],
  [4 * HOUR, '4H'],
  [DAY, '1D'],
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
const tfOf = (ms: number) => (ms >= DAY ? `${Math.round(ms / DAY)}D` : ms >= HOUR ? `${Math.round(ms / HOUR)}H` : ms >= 60_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 1000)}s`);

export function loadCrtIrlUi(): CrtIrlUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<CrtIrlUi>;
    return { ...DEF, ...raw, p: { ...CRT_IRL_DEFAULTS, ...(raw.p ?? {}) } };
  } catch {
    return { ...DEF, p: { ...CRT_IRL_DEFAULTS } };
  }
}

/** The window's defaults (what loadCrtIrlUi merges the saved settings over). */
export const crtIrlUiDefaults = (): CrtIrlUi => ({ ...DEF, p: { ...CRT_IRL_DEFAULTS } });

/** Closed CRT·IRL trades for the performance panel. */
export function crtIrlPerfTrades(setups: readonly CiSetup[]): PerfTrade[] {
  return setups.filter((s) => s.trade?.status === 'closed' && s.trade.r !== undefined).map((s) => ({ dir: s.dir, r: s.trade!.r }));
}

/** The on-chart label of a setup: "CRT·ERL A+ ▼", "CRT·IRL A ▲", "CRT — ▲". */
export function crtIrlLabel(s: CiSetup): string {
  const m = s.model === 'erl' ? 'CRT·ERL' : s.model === 'irl' ? 'CRT·IRL' : 'CRT';
  return `${m} ${s.grade} ${s.dir === 1 ? '▲' : '▼'}${s.conflict ? ' · conservative TP' : ''}`;
}

export const CI_TRADE_TEXT: Record<string, string> = {
  pending: 'Waiting for the LTF shift / fill',
  open: 'Filled · in trade',
  closed: 'Closed',
  expired: 'Limit expired',
  missed: 'TP1 first (no fill)',
  skipped: 'No trade',
};

export function mountCrtIrl(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: CrtIrlUi = loadCrtIrlUi();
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
    r: CrtIrlResult;
    barMs: number;
    dec: number;
  }
  let cache: Run | undefined;
  let alerted = new Map<string, string>();
  // The Report tab's ⚙ Inputs rewrote the saved settings: reload them and redraw.
  onSettingsChanged(KEY, () => {
    Object.assign(S, loadCrtIrlUi());
    cache = undefined;
    alerted = new Map();
    btn?.classList.toggle('ci-on', S.on);
    app.dirty = true;
    render();
  });

  const result = (): Run | undefined => {
    const fp = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1).slice(-4000);
    if (fp.length < 30) return undefined;
    const last = fp[fp.length - 1];
    const barMs = fp[fp.length - 1].start - fp[fp.length - 2].start;
    if (!(barMs > 0 && barMs < S.htf)) return undefined;
    const sym = app.feed?.symbol ?? '';
    const key = `${JSON.stringify(S.p)}|${S.htf}|${sym}|${fp.length}|${fp[0].start}|${last.start}|${last.close}`;
    if (cache?.key === key) return cache;
    const t = fp.map((b) => b.start);
    const r = runCrtIrl(
      fp.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close })),
      S.htf,
      S.p,
    );
    let dec = 0;
    for (const b of fp.slice(-200)) {
      const s = String(+b.close.toFixed(5));
      dec = Math.max(dec, s.includes('.') ? s.length - s.indexOf('.') - 1 : 0);
    }
    const prev = cache;
    cache = { key, t, r, barMs, dec: Math.min(5, dec) };
    fireAlerts(cache, !prev);
    queueMicrotask(render);
    return cache;
  };

  /** Alerts per setup state change on the newest bars (live only); the first run only records the states. */
  const fireAlerts = (c: Run, first: boolean) => {
    const { t, r } = c;
    const li = t.length - 1;
    const sym = app.feed?.symbol ?? '';
    const live = !first && S.alerts && !app.replaying && app.status.state === 'live';
    const tf = tfOf(c.barMs);
    const htf = tfOf(S.htf);
    const f = (x: number) => x.toFixed(c.dec);
    for (const s of r.setups.slice(-10)) {
      if (s.grade === '—') continue;
      const id = `${s.t2}|${s.dir}`;
      const tr = s.trade;
      const state = !tr
        ? 'setup'
        : tr.status === 'closed'
          ? `closed-${tr.how}`
          : tr.status === 'open'
            ? 'open'
            : tr.status === 'pending'
              ? tr.iArm !== undefined
                ? 'armed'
                : 'setup'
              : tr.status;
      const was = alerted.get(id);
      if (was === state) continue;
      alerted.set(id, state);
      if (!live) continue;
      const side = s.dir === 1 ? 'BUY' : 'SELL';
      let ev: CrtIrlAlert | undefined;
      let at = -1;
      let text = '';
      if (state === 'setup') {
        ev = 'CI_SETUP';
        at = t.findIndex((x) => x >= s.tConf);
        text = `${crtIrlLabel(s)} on ${htf} · TP1 ${f(s.tp1)}${s.tp2 !== undefined ? ` · TP2 ${f(s.tp2)}` : ''} · waiting for the ${tf} shift`;
      } else if (state === 'armed' && tr?.entry !== undefined && tr.sl !== undefined) {
        ev = 'CI_ENTRY';
        at = tr.iArm ?? -1;
        text = `${side} limit ${f(tr.entry)} · SL ${f(tr.sl)} (${tr.stopKind}) · ${(tr.rr ?? 0).toFixed(2)}R`;
      } else if (state === 'open' && tr?.entry !== undefined) {
        ev = 'CI_FILLED';
        at = tr.iFill ?? -1;
        text = `${side} filled ${f(tr.entry)}`;
      } else if (state.startsWith('closed') && tr) {
        ev = tr.how === 'sl' ? 'CI_SL' : 'CI_TP';
        at = tr.iExit ?? -1;
        text = `${tr.how === 'sl' ? 'Stop' : tr.how === 'be' ? 'Break-even' : tr.how === 'timeout' ? 'Timed out' : tr.how === 'tp2' ? 'TP2' : 'TP1'} ${fR(tr.r)}`;
      }
      if (!ev || at < li - 1) continue;
      app.pushEvent({
        ts: Date.now(),
        level: ev === 'CI_SL' || ev === 'CI_TP' ? 'info' : 'signal',
        text: `CRT·IRL · ${sym} ${tf} · ${text} · ${crtIrlAlertJson(ev, s, sym, tf, htf, t[at] ?? Date.now())}`,
      });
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
    const hc = r.htfClose;
    const f = (x: number) => x.toFixed(c.dec);
    g.save();
    g.beginPath();
    g.rect(0, top, right, tr.priceBottom - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';

    // IRL: HTF fair value gaps.
    if (S.showIrl) {
      for (const v of r.fvgs.slice(-40)) {
        const ended = v.jInvalid !== undefined;
        if (ended && v.jInvalid! < r.htf.length - 30) continue;
        const x0 = xT(v.t);
        const x1 = ended ? xT(hc[v.jInvalid!]) : right;
        if (x1 < 0 || x0 > right) continue;
        const col = v.dir === 1 ? BULL : BEAR;
        const fresh = v.jTapped === undefined;
        const yT = tr.pToY(v.top);
        const yB = tr.pToY(v.bot);
        g.fillStyle = rgba(col, ended ? 0.04 : fresh ? 0.16 : 0.07);
        g.fillRect(x0, yT, x1 - x0, Math.max(1, yB - yT));
        g.strokeStyle = rgba(col, ended ? 0.2 : fresh ? 0.7 : 0.35);
        g.setLineDash(fresh ? [] : [3, 3]);
        g.strokeRect(x0, yT, x1 - x0, Math.max(1, yB - yT));
        g.setLineDash([]);
        if (S.showLabels && !ended && yB - yT >= 8) {
          g.fillStyle = rgba(col, 0.9);
          g.fillText(`IRL ${tfOf(S.htf)}${fresh ? '' : ' (tapped)'}`, Math.max(x0 + 3, 3), (yT + yB) / 2 + 3);
        }
      }
    }
    // ERL: HTF swing highs / lows (live to the right edge, recently taken ones up to the taking candle).
    if (S.showErl) {
      const live = r.swings.filter((s) => s.jTaken === undefined).slice(-12);
      const taken = r.swings.filter((s) => s.jTaken !== undefined && s.jTaken >= r.htf.length - 20).slice(-12);
      for (const s of [...taken, ...live]) {
        const x0 = xT(s.t);
        const x1 = s.jTaken === undefined ? right : xT(r.htf[s.jTaken].t) + half;
        if (x1 < 0 || x0 > right) continue;
        const col = s.kind === 'high' ? BEAR : BULL;
        const y = tr.pToY(s.price);
        hline(g, x0, x1, y, rgba(col, s.jTaken === undefined ? 0.75 : 0.3), s.jTaken === undefined ? [6, 3] : [2, 3]);
        if (S.showLabels && s.jTaken === undefined) {
          g.fillStyle = rgba(col, 0.9);
          g.fillText(`$$ ERL ${s.kind}`, x0 + 3, s.kind === 'high' ? y - 3 : y + 11);
        }
      }
    }

    // CRTs and their trades.
    const shown = r.setups.filter((s) => S.showPlain || s.grade !== '—').slice(-Math.max(1, S.maxSetups));
    for (const s of shown) {
      const plain = s.grade === '—';
      const col = s.dir === 1 ? BULL : BEAR;
      const x0 = xT(s.t1);
      const xc = xT(s.tConf);
      const x1 = Math.min(right, Math.max(xc + 4 * step, s.trade?.iExit !== undefined ? xI(s.trade.iExit) : xc + 8 * step));
      if (x1 < 0 || x0 > right) continue;
      const yH = tr.pToY(s.crh);
      const yL = tr.pToY(s.crl);
      g.strokeStyle = rgba(col, plain ? 0.25 : 0.85);
      g.setLineDash(plain ? [2, 3] : []);
      g.strokeRect(x0, yH, xc - x0, Math.max(1, yL - yH));
      g.setLineDash([]);
      hline(g, xc, x1, yH, rgba(col, plain ? 0.2 : 0.5), [4, 3]);
      hline(g, xc, x1, yL, rgba(col, plain ? 0.2 : 0.5), [4, 3]);
      const xs = xT(s.t2) + (xc - xT(s.t2)) / 2;
      g.fillStyle = rgba(col, plain ? 0.35 : 0.95);
      g.beginPath();
      g.arc(xs, tr.pToY(s.sweep), 3, 0, Math.PI * 2);
      g.fill();
      if (S.showLabels) {
        const ly = s.dir === 1 ? Math.max(yH, yL) + 13 : Math.min(yH, yL) - 4;
        if (plain) {
          g.fillStyle = 'rgba(160,168,184,.6)';
          g.fillText(crtIrlLabel(s), x0 + 2, ly);
        } else tag(g, crtIrlLabel(s), x0, ly, rgba(col, s.grade === 'A+' ? 0.95 : 0.7));
      }
      if (!plain) {
        for (const [lbl, v] of [
          ['TP1', s.tp1],
          ['TP2', s.tp2],
        ] as Array<[string, number | undefined]>) {
          if (v === undefined) continue;
          hline(g, xc, x1, tr.pToY(v), rgba(col, 0.8), [1, 2]);
          if (S.showLabels) {
            g.fillStyle = rgba(col, 0.95);
            g.fillText(`${lbl} ${f(v)}`, Math.min(x1 + 3, right - 60), tr.pToY(v) + 3);
          }
        }
      }
      const t0 = s.trade;
      if (dirFlipped('crt-irl') || !S.showTrades || !t0 || t0.entry === undefined || t0.sl === undefined || t0.iArm === undefined || t0.status === 'skipped') continue;
      const a = xI(t0.iFill ?? t0.iArm) - half;
      const b =
        t0.iExit !== undefined ? xI(t0.iExit) + half : t0.status === 'open' || t0.status === 'pending' ? Math.min(right, Math.max(xI(li) + step, a + 6 * step)) : a + 4 * step;
      const ye = tr.pToY(t0.entry);
      const yst = tr.pToY(t0.sl);
      const ytp = tr.pToY(s.tp2 ?? s.tp1);
      const w = Math.max(6, b - a);
      const faded = t0.status === 'expired' || t0.status === 'missed';
      g.fillStyle = `rgba(242,54,69,${faded ? 0.07 : 0.22})`;
      g.fillRect(a, Math.min(ye, yst), w, Math.abs(yst - ye));
      g.fillStyle = `rgba(8,153,129,${faded ? 0.07 : 0.22})`;
      g.fillRect(a, Math.min(ye, ytp), w, Math.abs(ytp - ye));
      hline(g, a, a + w, ye, faded ? 'rgba(160,168,184,.5)' : '#d1d4dc', t0.status === 'pending' ? [5, 3] : []);
      if (S.showLabels) {
        const res =
          t0.status === 'closed'
            ? `${t0.how === 'sl' ? 'SL' : t0.how === 'be' ? 'BE' : t0.how === 'timeout' ? 'Time' : t0.how === 'tp2' ? 'TP2' : 'TP1'} ${fR(t0.r)}`
            : t0.status === 'open'
              ? `${s.dir === 1 ? 'Long' : 'Short'} ${f(t0.entry)} · open`
              : t0.status === 'pending'
                ? `${s.dir === 1 ? 'Buy' : 'Sell'} limit ${f(t0.entry)} · ${(t0.rr ?? 0).toFixed(1)}R${t0.stopKind === 'tight' ? ' · tight SL' : ''}`
                : CI_TRADE_TEXT[t0.status];
        tag(g, res, a + w + 4, ye + 4, t0.r !== undefined ? (t0.r > 0 ? '#1b7a70' : t0.r < 0 ? '#a83a38' : 'rgba(40,46,60,.92)') : 'rgba(40,46,60,.92)');
      }
    }
    g.restore();
    const st = r.stats;
    drawPerfPanel(g, tr, 'crt-irl', 'CRT · IRL/ERL', perfStats(crtIrlPerfTrades(r.setups)), {
      dir: { bars: app.fp?.bars, t: c.t, trades: () => r.setups.map((s) => s.trade && dirTrade(s.dir, s.trade.iFill, s.trade.entry, s.trade.sl, s.tp2 ?? s.tp1, s.trade.iExit, s.trade.how === 'timeout')) },
      visible: () => S.on,
      empty: 'No closed CRT·IRL trades yet',
      extra: [
        ['CRTs · CONTEXT · A+', `${st.crts} · ${st.context} · ${st.aPlus}`],
        ['HTF BIAS', r.bias === 1 ? 'Bullish' : r.bias === -1 ? 'Bearish' : '–'],
      ],
    });
  };

  // ── Settings / results window ──
  const bodies = new Set<HTMLElement>();
  const render = () => {
    if (!bodies.size) return;
    const c = S.on ? result() : undefined;
    const p = S.p;
    const num = (k: keyof CrtIrlParams, label: string) => `<label class="ci-row"><span>${esc(label)}</span><input type="number" step="any" data-ci="p.${k}" value="${p[k]}"></label>`;
    const chk = (k: string, label: string, v: boolean) => `<label><input type="checkbox" data-ci="${k}" ${v ? 'checked' : ''}> ${esc(label)}</label>`;
    const f = (x: number) => (c ? x.toFixed(c.dec) : String(x));
    const rows = (c?.r.setups ?? [])
      .filter((s) => S.showPlain || s.grade !== '—')
      .slice(-14)
      .reverse()
      .map((s) => {
        const tr = s.trade;
        const out = !tr ? '–' : tr.status === 'closed' ? `${(tr.how ?? '').toUpperCase()} ${fR(tr.r)}` : tr.status === 'skipped' ? `No trade: ${tr.skip}` : CI_TRADE_TEXT[tr.status];
        return `<tr><td>${new Date(s.t2).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td><td class="${s.dir === 1 ? 'ci-up' : 'ci-dn'}">${s.dir === 1 ? 'Bull' : 'Bear'}</td><td>${s.model === 'erl' ? 'ERL sweep' : s.model === 'irl' ? 'At IRL' : '—'}</td><td>${s.grade}</td><td>${f(s.tp1)}${s.tp2 !== undefined ? ` / ${f(s.tp2)}` : ''}${s.conflict ? ' ⚠' : ''}</td><td>${tr?.entry !== undefined ? `${f(tr.entry)} · ${tr.rr !== undefined ? tr.rr.toFixed(1) : '–'}R${tr.stopKind === 'tight' ? ' (tight)' : ''}` : '–'}</td><td>${esc(out)}</td></tr><tr class="ci-why"><td colspan="7">${s.why.map(esc).join(' · ')}</td></tr>`;
      })
      .join('');
    const st = c?.r.stats;
    const stops: Array<[string, string]> = [
      ['auto', 'Beyond the sweep; tight if that misses the min R:R'],
      ['sweep', 'Beyond the sweep'],
      ['tight', 'Beyond the entry FVG'],
    ];
    const html = `<div class="ci-win">
<div class="ci-row"><label><input type="checkbox" data-ci="on" ${S.on ? 'checked' : ''}> Show on the chart</label><label><input type="checkbox" data-ci="alerts" ${S.alerts ? 'checked' : ''}> Alerts</label></div>
${perfPanelSettingsHtml('crt-irl')}
<div class="ci-row"><button type="button" data-open-scan="crt-irl-scan">🔎 Open the CRT·IRL scanner (many assets)</button></div>
<div class="ci-note">A CRT alone is not a reason to trade. Model 1: price retraces into an unmitigated fair value gap (internal range liquidity) in the direction of structure and the CRT forms there → TP1 the CRT high, TP2 the next swing high (external range liquidity). Model 2: the CRT's sweep also takes a swing high / low (ERL) → expect a move back to the opposite IRL; if that gap sits inside the CRT, only the conservative target. Entry on this chart's candles: a structure shift and the fair value gap it leaves, with a minimum reward : risk.</div>
<label class="ci-row"><span>Higher timeframe (CRT, IRL, ERL)</span><select data-ci="htf">${CI_HTFS.map(([v, l]) => `<option value="${v}" ${S.htf === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
<div class="ci-h">CONTEXT</div>
${num('htfPivot', 'HTF swing length (candles each side)')}${num('fvgMinAtr', 'HTF FVG at least (× ATR)')}
<div class="ci-row">${chk('p.requireBias', 'Model 1 only with the structure bias', p.requireBias)}</div>
<div class="ci-h">ENTRY (this chart)</div>
${num('ltfPivot', 'Swing length for the shift')}${num('mssBars', 'Shift within (bars)')}${num('entryBars', 'Limit valid for (bars)')}
<label class="ci-row"><span>Stop</span><select data-ci="p.stopMode">${stops.map(([v, l]) => `<option value="${v}" ${p.stopMode === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
${num('slBufAtr', 'Sweep stop buffer (× HTF ATR)')}${num('minRR', 'Minimum reward : risk')}${num('partial', 'Share closed at TP1 (stop to BE)')}${num('maxHold', 'Max bars in trade')}
<div class="ci-h">DISPLAY</div>
<div class="ci-row ci-chips">${chk('showErl', 'ERL', S.showErl)}${chk('showIrl', 'IRL', S.showIrl)}${chk('showTrades', 'Trades', S.showTrades)}${chk('showLabels', 'Labels', S.showLabels)}${chk('showPlain', 'CRTs without context (faint)', S.showPlain)}</div>
<label class="ci-row"><span>Setups drawn</span><input type="number" step="1" data-ci="maxSetups" value="${S.maxSetups}"></label>
${
  c && st
    ? `<div class="ci-h">RESULTS · ${c.t.length} bars · ${esc(tfOf(c.barMs))} entries · ${esc(tfName(S.htf, CI_HTFS))} context · bias ${c.r.bias === 1 ? 'bullish' : c.r.bias === -1 ? 'bearish' : '–'}</div>
<div class="ci-grid"><span>CRTs</span><b>${st.crts}</b><span>With context</span><b>${st.context}</b><span>A+</span><b>${st.aPlus}</b><span>Trades</span><b>${st.trades}</b><span>Win</span><b>${st.trades ? `${st.winRate.toFixed(0)}%` : '–'}</b><span>Total</span><b>${st.trades ? fR(st.totalR) : '–'}</b></div>
<table class="ci-t"><tr><th>C2</th><th>Side</th><th>Context</th><th>Grade</th><th>TP1 / TP2</th><th>Entry</th><th>Result</th></tr>${rows}</table>`
    : `<div class="ci-note">${S.on ? `Needs a chart timeframe below ${esc(tfOf(S.htf))} with at least 30 closed bars.` : 'Tick “Show on the chart” to run it on the current chart.'}</div>`
}
<div class="ci-note">CRTs, swings and gaps are decided on closed ${esc(tfOf(S.htf))} candles, entries on this chart's closes, so nothing repaints. ⚠ = conflict (the opposite IRL sits inside the CRT). A bar touching the stop and a target counts the stop; targets count from the bar after the fill. Results are gross. Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.ci;
    if (!k) return;
    if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof CrtIrlParams;
      const cur = S.p[pk];
      const P = S.p as unknown as Record<string, unknown>;
      if (typeof cur === 'boolean') P[pk] = el.checked;
      else if (typeof cur === 'number') {
        const v = Number(el.value);
        if (!(Number.isFinite(v) && v >= 0)) return;
        if ((pk === 'htfPivot' || pk === 'ltfPivot' || pk === 'mssBars' || pk === 'entryBars') && v < 1) return;
        P[pk] = v;
      } else P[pk] = el.value;
    } else if (k === 'htf') S.htf = Number(el.value);
    else if (k === 'maxSetups') {
      const v = Math.floor(Number(el.value));
      if (!(v >= 1)) return;
      S.maxSetups = v;
    } else if (el.type === 'checkbox') (S as unknown as Record<string, unknown>)[k] = el.checked;
    save();
    cache = undefined;
    alerted = new Map();
    btn?.classList.toggle('ci-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('ci-style')) {
    const stl = document.createElement('style');
    stl.id = 'ci-style';
    stl.textContent = `.ci-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:360px;max-width:720px}
.ci-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.ci-row input[type=number]{width:90px}
.ci-chips{justify-content:flex-start}
.ci-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.ci-note{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.ci-grid{display:grid;grid-template-columns:repeat(12,auto);gap:2px 8px}.ci-grid span{color:var(--muted,#8a93a6)}
.ci-t{border-collapse:collapse;width:100%;font-size:11px}
.ci-t th,.ci-t td{padding:2px 5px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.ci-t th:first-child,.ci-t td:first-child{text-align:left}
.ci-t tr.ci-why td{text-align:left;white-space:normal;color:var(--muted,#8a93a6);font-size:10.5px;padding-bottom:5px}
.ci-up{color:#26a69a}.ci-dn{color:#ef5350}
.ci-on{background:#00897b !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'crt-irl',
        title: 'CRT · IRL / ERL — CRT only with liquidity context, LTF entry',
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
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'crt-irl' } }));

  // ── Ribbon: Indicators & Strategies → CRT·IRL (click = on + window, click again = off; right-click = settings) ──
  let btn: HTMLButtonElement | null = null;
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="crtIrlBtn" title="CRT taken at IRL fair value gaps or after ERL sweeps. Right-click: settings."><span>🎯</span>CRT·IRL</button></div>' +
      '<div class="rcap">CRT·IRL</div>';
    pane.append(group);
    btn = group.querySelector('#crtIrlBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('ci-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('ci-on', S.on);
  }
  registerPerfPanel('crt-irl', { label: 'CRT · IRL/ERL', defPos: 'Top Left', redraw: () => (app.dirty = true) });
  registerChartLayer('crt-irl', {
    label: 'CRT · IRL/ERL',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('ci-on');
      app.dirty = true;
      render();
    },
  });
}
