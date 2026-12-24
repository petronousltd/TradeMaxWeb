/**
 * OPTION TACTICS on the chart — Indicators & Strategies → OPTION TACTICS (two option-trading books, built in):
 *  - "🕯 Pristine (Velez)": "Options Trading The Pristine Way" — the 3–5 bar run + Changing of the Guard / tail at
 *    the outer Bollinger band with CCI(5) beyond ±100 → CALLS / PUTS labels, the entry / stop / T1 (20 SMA) /
 *    T2 (opposite band) box with the result in R, the faint 20 SMA and bands, and the option plan (ATM or ITM strike,
 *    expiry ≥ holding + 15 days). Math: src/indicators/pristineOptions.ts.
 *  - "🌊 Elliott options": Gorman / EWI "Elliott Wave … Vertical Spreads" — the live wave count (ATR zigzag + hard
 *    rules), the targets (Fib projections, the cluster), the unwind level, the 2–4 channel, the time projections and
 *    the book's spread for the wave (debit spread, ladder, credit ladder, ratio backspread) with strikes as price
 *    levels. Math: src/indicators/elliottOptions.ts.
 *  - A plan card (top left) with both plans; alerts to the Signals & Trades log.
 * No option chain: strikes are price levels, premiums are not quoted. Closed candles only; nothing is traded.
 *
 * Usage (main.ts): mountOptionTactics({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { panelPos } from './panelDrag';
import type { FootprintBar } from '../core/types';
import { ewAnalyze, ewFmt, EwResult, ewTenorText } from '../indicators/elliottOptions';
import { pvOptionPlan, PvResult, runPristine } from '../indicators/pristineOptions';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { dirFlipped, dirOf, dirTrade, drawPerfPanel, perfOf, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { dirSuffix } from '../notify/dirAlert';
import { onSettingsChanged } from './settingsBus';

const KEY = 'trademax.optionTactics.v1';

interface OtUi {
  pristine: boolean;
  elliott: boolean;
  /** Pristine: boxes for the newest N signals. */
  maxTrades: number;
  bands: boolean;
  card: boolean;
  alerts: boolean;
  /** Elliott swing size in ATRs (2 = primary degree, 1 = one degree lower). */
  swingK: number;
  /** Strike increment (0 = automatic). */
  strikeStep: number;
  /** Pristine: chart bars per higher-timeframe bar for the 20 / 40 trend grade (0 = off). */
  htfMult: number;
}
const UI_DEFAULTS: OtUi = { pristine: false, elliott: false, maxTrades: 5, bands: true, card: true, alerts: true, swingK: 2, strikeStep: 0, htfMult: 5 };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const v = parseInt(m[1], 16);
  return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${a})`;
};
const BUY = '#26a69a', SELL = '#ef5350', WAVE = '#7aa2f7', GOLD = '#f2b705';

type Bar = { t: number; o: number; h: number; l: number; c: number };

export function mountOptionTactics(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: OtUi = (() => {
    try {
      return { ...UI_DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<OtUi>) };
    } catch {
      return { ...UI_DEFAULTS };
    }
  })();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };

  type Cache = { key: string; bars: Bar[]; pv?: PvResult; ew?: EwResult };
  let cache: Cache | undefined;
  let alertedT = 0;
  let lastStage = '';
  const state = (): Cache | undefined => {
    const closed = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1);
    if (closed.length < 40) return undefined;
    const last = closed[closed.length - 1];
    const key = `${JSON.stringify(S)}|${app.feed?.symbol ?? ''}|${app.cfg.timeframeMs}|${closed.length}|${closed[0].start}|${last.start}|${last.close}`;
    if (cache?.key !== key) {
      const bars = closed.slice(-2000).map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
      const prev = cache;
      cache = {
        key,
        bars,
        pv: S.pristine ? runPristine(bars, { htfMult: S.htfMult, strikeStep: S.strikeStep }) : undefined,
        ew: S.elliott ? ewAnalyze(bars, { swingK: S.swingK, strikeStep: S.strikeStep }) : undefined,
      };
      if (prev && prev.bars.length && last.start > prev.bars[prev.bars.length - 1].t) fireAlerts(cache);
    }
    return cache;
  };

  // ── Alerts: once per closed live candle ──
  const fireAlerts = (cs: Cache) => {
    const li = cs.bars.length - 1;
    const t = cs.bars[li]?.t ?? 0;
    if (!S.alerts || t <= alertedT || app.replaying || app.status.state !== 'live') return;
    alertedT = t;
    const sym = app.feed?.symbol ?? '';
    const tf = app.cfg.timeframeMs || 60_000;
    for (const s of cs.pv?.signals ?? []) {
      if (s.i !== li) continue;
      const plan = pvOptionPlan(s, tf, S.strikeStep);
      app.pushEvent({ ts: Date.now(), level: 'signal', text: `Pristine · ${plan.title} · ${sym} · ${s.run} ${s.dir === 1 ? 'red' : 'green'} bars + ${s.trigger} · ${plan.lines[2]}${dirSuffix(dirOf('pristine'), { dir: s.dir, entry: s.entry, stop: s.stop, target: s.t2 })}` });
    }
    const st = cs.ew?.setup;
    const stage = st ? `${st.stage}${st.dir}` : '';
    if (S.elliott && st && stage !== lastStage) app.pushEvent({ ts: Date.now(), level: 'signal', text: `Elliott options · ${sym} · ${st.title} · ${st.strategy.legs.join(' · ')} · unwind ${ewFmt(st.unwind)}` });
    lastStage = stage;
  };

  // ── Price-chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if ((!S.pristine && !S.elliott) || tr.priceBased) return;
    const cs = state();
    if (!cs) return;
    draw(g, tr, cs);
    const { pv, bars } = cs;
    if (!S.pristine || !pv) return;
    const list = pv.signals.filter((s) => !s.cancelled);
    drawPerfPanel(g, tr, 'pristine', 'PRISTINE', perfOf(pv, () => list.filter((s) => s.outcome).map((s) => ({ dir: s.dir, r: s.outcome!.r }))), {
      dir: { bars: app.fp?.bars, t: bars, trades: () => list.map((s) => dirTrade(s.dir, s.fillI, s.entry, s.stop, s.t2, s.outcome?.exitI, s.outcome?.how === 'time')) },
      visible: () => S.pristine,
    });
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, cs: Cache) => {
    const tf = app.cfg.timeframeMs || 60_000;
    const { bars } = cs;
    const li = bars.length - 1;
    const top = tr.priceTop ?? 0;
    const xR = tr.plotRight;
    const xT = (i: number) => tr.tsToX(i < bars.length ? bars[Math.max(0, i)].t : bars[li].t + (i - li) * tf);
    const xC = (i: number) => xT(i) + (xT(i + 1) - xT(i)) / 2;
    const yOf = (p: number) => tr.pToY(p);
    const fmt = (p: number) => (tr.fmtPrice ? tr.fmtPrice(p) : ewFmt(p));
    const firstT = (app.fp?.bars ?? [])[Math.max(0, tr.first)]?.start ?? 0;
    const tag = (txt: string, x: number, y: number, col: string, bg = '#0d1117', align: CanvasTextAlign = 'left') => {
      g.font = '600 10px system-ui, sans-serif';
      const w = g.measureText(txt).width + 8;
      const x0 = align === 'right' ? x - w : x;
      const yy = Math.max(top + 8, Math.min(tr.priceBottom - 8, y));
      g.fillStyle = rgba(bg, 0.88);
      g.fillRect(x0, yy - 7, w, 14);
      g.strokeStyle = col;
      g.strokeRect(x0 + 0.5, yy - 6.5, w - 1, 13);
      g.fillStyle = col;
      g.textAlign = 'left';
      g.textBaseline = 'middle';
      g.fillText(txt, x0 + 4, yy + 0.5);
    };
    const line = (x0: number, y0: number, x1: number, y1: number, col: string, dashArr: number[] = [], w = 1) => {
      g.strokeStyle = col;
      g.lineWidth = w;
      g.setLineDash(dashArr);
      g.beginPath();
      g.moveTo(x0, y0);
      g.lineTo(x1, y1);
      g.stroke();
      g.setLineDash([]);
    };
    g.save();
    g.beginPath();
    g.rect(0, top, xR, tr.priceBottom - top);
    g.clip();

    // ── Pristine ──
    const pv = cs.pv;
    if (S.pristine && pv) {
      if (S.bands) {
        const from = Math.max(0, bars.findIndex((b) => b.t >= firstT) - 1);
        for (const [arr, col] of [[pv.sma, 'rgba(242,183,5,0.55)'], [pv.upper, 'rgba(158,158,158,0.35)'], [pv.lower, 'rgba(158,158,158,0.35)']] as const) {
          g.strokeStyle = col;
          g.lineWidth = 1;
          g.beginPath();
          let on = false;
          for (let i = from; i <= li; i++) {
            const v = arr[i];
            if (!Number.isFinite(v)) continue;
            const x = xC(i), y = yOf(v);
            if (on) g.lineTo(x, y);
            else g.moveTo(x, y);
            on = true;
          }
          g.stroke();
        }
      }
      const shown = pv.signals.filter((s) => !s.cancelled).slice(-Math.max(1, S.maxTrades)).filter((s) => bars[Math.min(li, s.outcome?.exitI ?? li)].t >= firstT);
      for (const s of shown) {
        const col = s.dir === 1 ? BUY : SELL;
        const x = xC(s.i);
        const y = s.dir === 1 ? yOf(bars[s.i].l) + 15 : yOf(bars[s.i].h) - 15;
        g.font = '700 10px system-ui, sans-serif';
        const txt = `${s.dir === 1 ? 'CALLS' : 'PUTS'} ${s.grade}${s.run > 5 ? '!' : ''}`;
        const w = g.measureText(txt).width + 8;
        g.fillStyle = col;
        g.fillRect(x - w / 2, y - 7, w, 14);
        g.fillStyle = '#ffffff';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(txt, x, y + 0.5);
        g.font = '600 9px system-ui, sans-serif';
        g.fillStyle = col;
        g.fillText(`${s.run} ${s.dir === 1 ? '▼' : '▲'} · ${s.trigger}`, x, y + (s.dir === 1 ? 13 : -13));
        if (dirFlipped('pristine')) continue;
        // Entry / stop / T1 / T2 box from the fill (or the next bar while waiting) to the exit / right edge.
        const i0 = s.fillI ?? s.i + 1;
        const x0 = xT(i0);
        const x1 = s.outcome ? xT(s.outcome.exitI + 1) : xR;
        const bw = Math.max(8, Math.min(xR, x1) - x0);
        const yE = yOf(s.entry), yS = yOf(s.stop), y1 = yOf(s.t1), y2 = yOf(s.t2);
        g.fillStyle = 'rgba(239,68,68,0.15)';
        g.fillRect(x0, Math.min(yE, yS), bw, Math.abs(yS - yE));
        g.fillStyle = 'rgba(38,166,154,0.15)';
        g.fillRect(x0, Math.min(yE, y2), bw, Math.abs(y2 - yE));
        for (const yy of [yE, yS, y1, y2]) line(x0, Math.round(yy) + 0.5, x0 + bw, Math.round(yy) + 0.5, 'rgba(255,255,255,0.7)', [5, 4]);
        const risk = Math.abs(s.entry - s.stop) || 1e-9;
        const lx = x0 + bw + 4 > xR - 130 ? x0 + 2 : x0 + bw + 4;
        tag(`${s.fillI !== undefined ? 'Entry' : `Stop entry ${s.dir === 1 ? '>' : '<'}`} ${fmt(s.entry)}`, lx, yE, '#ffffff');
        tag(`Stop ${fmt(s.stop)}`, lx, yS + (s.dir === 1 ? 8 : -8), '#ffffff', '#7f1d1d');
        tag(`T1 ${fmt(s.t1)} (${(Math.abs(s.t1 - s.entry) / risk).toFixed(1)}R)`, lx, y1, '#ffffff', '#1b5e20');
        if (Math.abs(y2 - y1) > 12) tag(`T2 ${fmt(s.t2)} (${(Math.abs(s.t2 - s.entry) / risk).toFixed(1)}R)`, lx, y2, '#ffffff', '#1b5e20');
        const o = s.outcome;
        const rNow = s.fillI !== undefined ? ((bars[li].c - s.entry) * s.dir) / risk : 0;
        tag(o ? `${o.r >= 0 ? '+' : ''}${o.r.toFixed(2)}R · ${o.how === 'stop' ? 'stop' : o.how === 'time' ? 'time' : o.how.toUpperCase()}` : s.fillI !== undefined ? `open · ${rNow >= 0 ? '+' : ''}${rNow.toFixed(2)}R` : 'waiting for the entry', x0 + 2, yE + (s.dir === 1 ? 11 : -11), o ? (o.r > 0 ? BUY : o.r < 0 ? SELL : '#9e9e9e') : GOLD);
      }
    }

    // ── Elliott ──
    const st = cs.ew?.setup;
    if (S.elliott && cs.ew) {
      const pts = cs.ew.pivots;
      g.strokeStyle = 'rgba(122,162,247,0.25)';
      g.lineWidth = 1;
      g.beginPath();
      pts.forEach((p, k) => (k ? g.lineTo(xC(p.i), yOf(p.p)) : g.moveTo(xC(p.i), yOf(p.p))));
      g.stroke();
      if (st) {
        const col = st.dir === 1 ? BUY : SELL;
        const lastPv = pts[pts.length - 1];
        g.strokeStyle = WAVE;
        g.lineWidth = 2;
        g.beginPath();
        st.labels.forEach((p, k) => (k ? g.lineTo(xC(p.i), yOf(p.p)) : g.moveTo(xC(p.i), yOf(p.p))));
        g.lineTo(xC(lastPv.i), yOf(lastPv.p));
        g.stroke();
        for (let k = 0; k < st.labels.length; k++) {
          const p = st.labels[k];
          const next = st.labels[k + 1] ?? lastPv;
          const above = p.p >= next.p;
          const x = xC(p.i), y = yOf(p.p) + (above ? -12 : 12);
          g.fillStyle = 'rgba(13,17,23,0.9)';
          g.beginPath();
          g.arc(x, y, 8, 0, Math.PI * 2);
          g.fill();
          g.strokeStyle = WAVE;
          g.lineWidth = 1;
          g.stroke();
          g.fillStyle = '#ffffff';
          g.font = '700 10px system-ui, sans-serif';
          g.textAlign = 'center';
          g.textBaseline = 'middle';
          g.fillText(p.label, x, y + 0.5);
        }
        if (st.channel) {
          const { a, b, c } = st.channel;
          const off = c[1] - (a[1] + ((b[1] - a[1]) * (c[0] - a[0])) / Math.max(1, b[0] - a[0]));
          line(xC(a[0]), yOf(a[1]), xC(b[0]), yOf(b[1]), 'rgba(122,162,247,0.6)', [2, 3]);
          line(xC(a[0]), yOf(a[1] + off), xC(b[0]), yOf(b[1] + off), 'rgba(122,162,247,0.6)', [2, 3]);
        }
        // Targets, the cluster and the unwind from the last bar to the right edge.
        const xs = xC(li);
        for (const lv of st.targets) {
          const y = yOf(lv.p);
          line(xs, Math.round(y) + 0.5, xR, Math.round(y) + 0.5, rgba(col, 0.6), [4, 4]);
          tag(`${lv.label} ${fmt(lv.p)}`, xR - 4, y, col, '#0d1117', 'right');
        }
        if (st.cluster !== undefined) {
          const y = yOf(st.cluster);
          line(xs, Math.round(y) + 0.5, xR, Math.round(y) + 0.5, GOLD, [], 2);
          tag(`🎯 cluster ${fmt(st.cluster)}`, xs + 4, y, GOLD);
        }
        const yU = yOf(st.unwind);
        line(xs, Math.round(yU) + 0.5, xR, Math.round(yU) + 0.5, SELL, [6, 3], 1.5);
        tag(`Unwind ${fmt(st.unwind)}`, xs + 4, yU, '#ffffff', '#7f1d1d');
        for (const tm of st.time) {
          const x = xC(tm.i);
          if (x > xR || x < 0) continue;
          line(x, tr.priceBottom - 30, x, tr.priceBottom, rgba(GOLD, 0.8), [2, 2]);
          g.font = '600 9px system-ui, sans-serif';
          g.fillStyle = GOLD;
          g.textAlign = 'center';
          g.textBaseline = 'bottom';
          g.fillText(`⏱ ${tm.label}`, x, tr.priceBottom - 32);
        }
      }
    }
    g.restore();

    // ── Plan card (top left) ──
    if (S.card) {
      const rows: Array<[string, string]> = [];
      if (S.elliott) {
        if (st) {
          rows.push([`🌊 ${st.title} · ${st.facts[0]}`, st.dir === 1 ? BUY : SELL]);
          rows.push([`   ${st.strategy.legs.join(' · ')}`, '#e6e6e6']);
          rows.push([`   ${st.strategy.risk} · expiry ${ewTenorText(st.strategy.tenorBars, tf)}`, '#c9d1d9']);
          rows.push([`   ${st.exit}`, GOLD]);
        } else rows.push(['🌊 Elliott: no valid count at this swing size — try swing size 1 (one degree lower) in Settings', '#9aa4b2']);
      }
      if (S.pristine && pv) {
        const s = [...pv.signals].reverse().find((x) => !x.cancelled);
        if (s && (!s.outcome || s.outcome.exitI >= li - 2)) {
          const plan = pvOptionPlan(s, tf, S.strikeStep);
          rows.push([`🕯 Pristine · ${plan.title} · ${s.run} ${s.dir === 1 ? 'red' : 'green'} bars + ${s.trigger}`, s.dir === 1 ? BUY : SELL]);
          rows.push([`   ${plan.lines[0]} · ${plan.lines[1]}`, '#e6e6e6']);
          rows.push([`   ${plan.lines[2]}`, '#e6e6e6']);
          rows.push([`   ${plan.lines[3]} · ${plan.lines[4]}`, '#c9d1d9']);
        } else {
          const done = pv.signals.filter((x) => x.outcome).slice(-50);
          const wins = done.filter((x) => x.outcome!.r > 0).length;
          const avg = done.length ? done.reduce((a, x) => a + x.outcome!.r, 0) / done.length : 0;
          rows.push([`🕯 Pristine: no live combo (3–5 bar run + COG / tail at the outer band, CCI(5) ±100)${done.length ? ` · last ${done.length}: win ${Math.round((wins / done.length) * 100)}% · avg ${avg >= 0 ? '+' : ''}${avg.toFixed(2)}R` : ''}`, '#9aa4b2']);
        }
      }
      if (rows.length) {
        g.save();
        g.font = '600 10px system-ui, sans-serif';
        // Clear of the floating drawing toolbar on the left; long rows wrap (never squeezed).
        const defX = 56, defY = top + 70;
        const maxW = Math.max(200, Math.min(xR - defX - 12, 640)) - 16;
        const wrapped: Array<[string, string]> = [];
        for (const [t, c] of rows) {
          const indent = t.startsWith('   ') ? '      ' : '';
          let cur = '';
          for (const word of t.split(' ')) {
            const next = cur ? `${cur} ${word}` : word;
            if (cur && g.measureText(next).width > maxW) {
              wrapped.push([cur, c]);
              cur = indent + word;
            } else cur = next;
          }
          wrapped.push([cur, c]);
        }
        rows.length = 0;
        rows.push(...wrapped);
        const w = Math.min(maxW, Math.max(...rows.map(([t]) => g.measureText(t).width))) + 16;
        const h = rows.length * 13 + 8;
        const { x: x0, y: y0 } = panelPos('optionTacticsMount:planCard', defX, defY, w, h);
        tr.labels?.reserve({ x: x0, y: y0, w, h });
        g.fillStyle = rgba('#0d1117', 0.9);
        g.fillRect(x0, y0, w, h);
        g.strokeStyle = 'rgba(122,162,247,0.5)';
        g.strokeRect(x0 + 0.5, y0 + 0.5, w - 1, h - 1);
        g.textAlign = 'left';
        g.textBaseline = 'middle';
        rows.forEach(([t, c], k) => {
          g.fillStyle = c;
          g.fillText(t, x0 + 8, y0 + 10 + k * 13, w - 16);
        });
        g.restore();
      }
    }
  };

  // ── Settings window ──
  let btnP: HTMLButtonElement | null = null, btnE: HTMLButtonElement | null = null;
  const bodies = new Set<HTMLElement>();
  const CHECKS: Array<[keyof OtUi, string]> = [
    ['pristine', '🕯 Pristine (Velez): CALLS / PUTS signals with entry / stop / T1 / T2'],
    ['bands', '   20 SMA and Bollinger bands (faint)'],
    ['elliott', '🌊 Elliott options: wave count, targets, unwind, channel, time'],
    ['card', 'Plan card (top left) with the option plans'],
    ['alerts', 'Alerts to the Signals & Trades log'],
  ];
  const NUMS: Array<[keyof OtUi, string, number, number, number]> = [
    ['maxTrades', 'Pristine boxes for the newest N signals', 1, 50, 1],
    ['htfMult', 'Pristine grade A: chart bars per higher-timeframe bar for the 20 / 40 SMA trend (0 = off)', 0, 50, 1],
    ['swingK', 'Elliott swing size in ATRs (2 = primary degree, 1 = one degree lower)', 0.5, 6, 0.5],
    ['strikeStep', 'Strike increment (0 = automatic ≈ 0.5 % of price)', 0, 1e9, 0.01],
  ];
  const render = () => {
    const html =
      '<div class="ot-win">' +
      '<div class="ot-note">Two option books on the chart. <b>Pristine</b>: 3–5 bars of one colour + Changing of the Guard or a tail, at the outer band with CCI(5) beyond ±100 → buy ATM calls / puts (ITM against the bigger trend), expiry ≥ holding + 15 days. <b>Elliott</b>: the wave now → the book\'s vertical spread with strikes as price levels, an unwind level instead of a stop, Fib price and time targets. No option chain: premiums are not quoted. Heuristic counts; nothing is traded.</div>' +
      CHECKS.map(([k, l]) => `<label class="ot-row"><span>${esc(l)}</span><input type="checkbox" data-ot-f="${k}"${S[k] ? ' checked' : ''}></label>`).join('') +
      NUMS.map(([k, l, mn, mx, stp]) => `<label class="ot-row"><span>${esc(l)}</span><input type="number" data-ot-n="${k}" min="${mn}" max="${mx}" step="${stp}" value="${S[k]}" style="width:70px"></label>`).join('') +
      '</div>';
    for (const b of bodies) b.innerHTML = html + perfPanelSettingsHtml('pristine');
  };
  const changed = () => {
    save();
    cache = undefined;
    app.dirty = true;
    btnP?.classList.toggle('ot-on', S.pristine);
    btnE?.classList.toggle('ot-on', S.elliott);
    render();
  };
  // The Report tab's ⚙ Inputs rewrote the settings: reload them (no save back) and redraw.
  onSettingsChanged(KEY, () => {
    try {
      Object.assign(S, UI_DEFAULTS, JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<OtUi>);
    } catch {
      /* keep the current settings */
    }
    cache = undefined;
    app.dirty = true;
    btnP?.classList.toggle('ot-on', S.pristine);
    btnE?.classList.toggle('ot-on', S.elliott);
    render();
  });
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const f = el.dataset.otF as keyof OtUi | undefined;
    if (f) (S as unknown as Record<string, unknown>)[f] = el.checked;
    const n = el.dataset.otN as keyof OtUi | undefined;
    if (n) {
      const spec = NUMS.find((x) => x[0] === n)!;
      const v = Number(el.value);
      (S as unknown as Record<string, unknown>)[n] = Number.isFinite(v) ? Math.max(spec[2], Math.min(spec[3], v)) : UI_DEFAULTS[n];
    }
    changed();
  };
  if (!document.getElementById('ot-style')) {
    const stl = document.createElement('style');
    stl.id = 'ot-style';
    stl.textContent = `.ot-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:320px;max-width:460px}
.ot-on{background:#7aa2f7 !important;color:#000 !important;border-radius:4px}
.ot-note{color:var(--muted,#a8957d);font-size:11px;line-height:1.35}.ot-row{display:flex;gap:6px;align-items:center;justify-content:space-between}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'option-tactics',
        title: '🎯 Option tactics — settings',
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

  // ── Ribbon: Indicators & Strategies → OPTION TACTICS ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="otPristineBtn" title="Pristine options setups at the outer Bollinger band"><span>🕯</span>Pristine (Velez)</button>' +
      '<button class="rbig" id="otElliottBtn" title="Elliott wave count, Fib targets and option spread"><span>🌊</span>Elliott options</button>' +
      '<button class="rbig" id="otSettingsBtn" title="Option tactics — settings"><span>⚙️</span>Settings</button></div>' +
      '<div class="rcap">OPTION TACTICS</div>';
    pane.append(group);
    btnP = group.querySelector<HTMLButtonElement>('#otPristineBtn');
    btnE = group.querySelector<HTMLButtonElement>('#otElliottBtn');
    btnP?.addEventListener('click', () => {
      S.pristine = !S.pristine;
      changed();
    });
    btnE?.addEventListener('click', () => {
      S.elliott = !S.elliott;
      changed();
    });
    group.querySelector('#otSettingsBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'option-tactics' } })));
    btnP?.classList.toggle('ot-on', S.pristine);
    btnE?.classList.toggle('ot-on', S.elliott);
  }
  registerPerfPanel('pristine', { label: 'Pristine', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  registerChartLayer('optionTactics', {
    label: 'Option tactics (Pristine, Elliott)',
    isOn: () => S.pristine || S.elliott,
    off: () => {
      S.pristine = S.elliott = false;
      changed();
    },
  });
}
