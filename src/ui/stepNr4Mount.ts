/**
 * Step NR4 on the chart: Indicators & Strategies → 📉 Step NR4. Engine: src/indicators/stepNr4.ts.
 *
 * Each compression (candles shrinking step by step) as a box with its ranges, the buy-stop / sell-stop levels while
 * they wait, each trade (entry, the volatility trailing stop bar by bar, the profit pieces, the exit), a rules checker,
 * the performance panel and — in the settings window — the results on the loaded history next to the trader's claims.
 * Alerts: "Step NR4 · SYM · BUY @ … · SL …" when a breakout triggers on a candle that just closed. Signals only.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { hrContracts } from '../indicators/hurstRotation';
import { perfStats } from '../indicators/perfStats';
import { SN_DEFAULTS, runStepNr4, snStats, type SnBar, type SnParams, type SnResult, type SnSides, type SnTrade } from '../indicators/stepNr4';
import { publishRules, signalLine } from '../notify/rules';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { LABEL_BG, LABEL_FONT, spreadVertically } from './labelBoard';
import { checklistTop, dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { panelPos } from './panelDrag';
import { onSettingsChanged } from './settingsBus';

const KEY = 'trademax.stepNr4.v1';
export interface SnSizing {
  account: number;
  riskPct: number;
  /** $ per point per contract (MNQ 2 · NQ 20 · MES 5 · ES 50). */
  pointValue: number;
  costPerTrade: number;
}
export interface StepNr4Ui {
  on: boolean;
  p: SnParams;
  sz: SnSizing;
  showSetups: boolean;
  showTrades: boolean;
  showChecklist: boolean;
  alerts: boolean;
  upColor: string;
  dnColor: string;
  boxColor: string;
}
export const SN_SIZING_DEFAULTS: SnSizing = { account: 50_000, riskPct: 1, pointValue: 2, costPerTrade: 1.5 };
const DEF: StepNr4Ui = {
  on: false,
  p: { ...SN_DEFAULTS },
  sz: { ...SN_SIZING_DEFAULTS },
  showSetups: true,
  showTrades: true,
  showChecklist: true,
  alerts: true,
  upColor: '#26a69a',
  dnColor: '#ef5350',
  boxColor: '#7e57c2',
};
/** What the video claims (one funded trader, several accounts, discretionary scale-outs). */
export const SN_CLAIM = {
  days: 25,
  ret: '50.15 %',
  pf: '6.84',
  win: '61.9 %',
  rr: '4.21',
  monthly: '$47 300 – $102 350',
  text: 'Last 25 days: +50.15 % return, profit factor 6.84, 61.9 % win rate, average win ÷ loss 4.21. Payouts $47 300 – $102 350 a month across several funded accounts. ES / NQ, mostly the 1-hour chart, one trade per market per day, holds overnight',
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0x888888;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const SIDES: Array<[SnSides, string]> = [
  ['both', 'Longs and shorts'],
  ['long', 'Longs only'],
  ['short', 'Shorts only'],
];
const usd = (x: number) => `${x < 0 ? '−' : ''}$${Math.round(Math.abs(x)).toLocaleString('en-US')}`;
const tzOk = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

export function loadStepNr4Ui(): StepNr4Ui {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<StepNr4Ui>;
    const p = { ...SN_DEFAULTS, ...(raw.p ?? {}) } as SnParams;
    if (!SIDES.some(([s]) => s === p.sides)) p.sides = SN_DEFAULTS.sides;
    if (typeof p.tz !== 'string' || !tzOk(p.tz)) p.tz = SN_DEFAULTS.tz;
    return { ...DEF, ...raw, p, sz: { ...SN_SIZING_DEFAULTS, ...(raw.sz ?? {}) } };
  } catch {
    return { ...DEF, p: { ...SN_DEFAULTS }, sz: { ...SN_SIZING_DEFAULTS } };
  }
}

/** $ of a closed trade sized so the first stop risks riskPct of the account (at least 1 contract), after costs. */
export function snTradeUsd(t: SnTrade, sz: SnSizing): number {
  const n = Math.max(1, hrContracts((sz.account * sz.riskPct) / 100, Math.abs(t.entry - t.stop0), sz.pointValue));
  return t.pnl * sz.pointValue * n - sz.costPerTrade * n;
}

interface EndLabel {
  y: number;
  text: string;
  color: string;
}

export function mountStepNr4(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: StepNr4Ui = loadStepNr4Ui();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const decimals = () => Math.max(0, Math.min(8, -Math.floor(Math.log10(app.grid?.rowSize || 0.01))));
  const toBar = (b: FootprintBar): SnBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close });
  const riskUsd = () => (S.sz.account * S.sz.riskPct) / 100;

  let cache: { key: string; bars: FootprintBar[]; res: SnResult; closed: number } | undefined;
  let alerted: Set<string> | undefined;
  const result = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    if (all.length < 10) return undefined;
    const closed = all.length - 1;
    const key = `${JSON.stringify(S.p)}|${app.feed?.symbol ?? ''}|${closed}|${all[0].start}|${all[closed - 1].start}|${all[closed - 1].close}`;
    if (cache?.key === key) return cache;
    const firstRun = !cache;
    const res = runStepNr4(all.slice(0, closed).map(toBar), S.p);
    cache = { key, bars: all, res, closed };
    fireAlerts(res.trades, all, closed);
    if (firstRun) queueMicrotask(render);
    else scheduleRender();
    return cache;
  };
  const fireAlerts = (trades: SnTrade[], bars: FootprintBar[], closed: number) => {
    const first = !alerted;
    const seen = (alerted ??= new Set());
    const sym = app.feed?.symbol ?? '';
    for (const t of trades) {
      const k = `${bars[t.iEntry].start}|${t.dir}`;
      if (seen.has(k)) continue;
      seen.add(k);
      if (first || !S.alerts || app.replaying || app.status.state !== 'live' || t.iEntry < closed - 2) continue;
      const n = hrContracts(riskUsd(), Math.abs(t.entry - t.stop0), S.sz.pointValue);
      const risk = Math.abs(t.entry - t.stop0);
      app.pushEvent({
        ts: Date.now(),
        level: 'signal',
        text: signalLine('Step NR4', sym, t.dir, t.entry, t.stop0, S.p.scale1R > 0 ? t.entry + t.dir * S.p.scale1R * risk : undefined, `a tick ${t.dir === 1 ? 'above' : 'below'} the tightest of ${S.p.steps} shrinking candles · other side cancelled · trail ${S.p.trailAtr} ATR · pieces at ${S.p.scale1R}R / ${S.p.scale2R}R · size ${n} for ${usd(riskUsd())} risk`),
      });
    }
  };

  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.on || tr.priceBased) return;
    const c = result();
    if (!c) return;
    draw(g, tr, c);
    drawChecker(g, tr, c);
    const closedTrades = c.res.trades.filter((t) => t.status !== 'open');
    drawPerfPanel(g, tr, 'step-nr4', 'STEP NR4', perfStats(closedTrades.map((t) => ({ dir: t.dir, r: t.r, win: t.r > 0 }))), {
      dir: { bars: app.fp?.bars, t: c.bars, trades: () => c.res.trades.map((x) => dirTrade(x.dir, x.iEntry, x.entry, x.stop0, undefined, x.iExit)) },
      visible: () => S.on,
      empty: 'No closed Step NR4 trade on this history',
      extra: [['CLAIMED', `PF ${SN_CLAIM.pf} · ${SN_CLAIM.win} win`]],
    });
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, c: NonNullable<typeof cache>) => {
    const { bars, res } = c;
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const right = tr.plotRight;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const li = bars.length - 1;
    const lc = c.closed - 1;
    const xOf = (i: number) => tr.tsToX(bars[Math.max(0, Math.min(i, li))].start);
    const endX = Math.min(right - 2, xOf(li) + half + 2);
    if (endX < 0 || lc < 0) return;
    const d = decimals();
    const fmt = (p: number) => (tr.fmtPrice ? tr.fmtPrice(p) : p.toFixed(d));
    const labels: EndLabel[] = [];
    const pill = (x: number, y: number, txt: string, color: string) => {
      g.font = LABEL_FONT;
      const w = g.measureText(txt).width + 8;
      g.fillStyle = LABEL_BG;
      g.beginPath();
      g.roundRect?.(x, y, w, 12, 3);
      g.fill();
      g.fillStyle = color;
      g.textBaseline = 'middle';
      g.fillText(txt, x + 4, y + 6.5);
      tr.labels?.reserve({ x, y, w, h: 12 });
    };
    const seg = (x0: number, x1: number, price: number, color: string, width: number, dash: number[]) => {
      const y = Math.round(tr.pToY(price)) + 0.5;
      if (y < top - 2 || y > bottom + 2 || x1 < 0 || x0 > right) return;
      g.strokeStyle = color;
      g.lineWidth = width;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(Math.max(-2, x0), y);
      g.lineTo(Math.min(endX, x1), y);
      g.stroke();
      g.setLineDash([]);
    };
    const colOf = (dir: number) => (dir === 1 ? S.upColor : S.dnColor);
    const i0 = Math.max(0, Math.floor(tr.first) - 1);
    const i1 = Math.min(lc, Math.ceil(tr.last) + 1);
    const tk = S.p.tickSize * S.p.entryTicks;
    g.save();
    g.beginPath();
    g.rect(0, top, right, bottom - top);
    g.clip();

    // ── Compressions that traded, and the one waiting ──
    if (S.showSetups) {
      for (const s of res.setups) {
        const iE = s.iEnd ?? lc;
        if (iE < i0 - 2 || s.iFirst > i1 + 2) continue;
        const active = s === res.now.setup;
        if (!active && s.end !== 'long' && s.end !== 'short') continue;
        const xa = xOf(s.iFirst) - half;
        const xb = xOf(s.iLast) + half;
        let hi = -Infinity;
        let lo = Infinity;
        for (let k = s.iFirst; k <= s.iLast; k++) {
          hi = Math.max(hi, bars[k].high);
          lo = Math.min(lo, bars[k].low);
        }
        const yh = tr.pToY(hi);
        const yl = tr.pToY(lo);
        g.fillStyle = rgba(S.boxColor, 0.1);
        g.fillRect(xa, yh, xb - xa, yl - yh);
        g.strokeStyle = rgba(S.boxColor, 0.6);
        g.lineWidth = 1;
        g.strokeRect(Math.round(xa) + 0.5, Math.round(yh) + 0.5, xb - xa, yl - yh);
        pill(xa, yh - 14, `NR${s.ranges.length} ↘`, S.boxColor);
        const xe = active ? endX : xOf(iE) + half;
        seg(xb, xe, s.hi + tk, rgba(S.upColor, 0.85), 1, [4, 3]);
        seg(xb, xe, s.lo - tk, rgba(S.dnColor, 0.85), 1, [4, 3]);
        if (active) {
          if (res.now.buyStop !== undefined) labels.push({ y: tr.pToY(res.now.buyStop), text: `Buy stop ${fmt(res.now.buyStop)}`, color: S.upColor });
          if (res.now.sellStop !== undefined) labels.push({ y: tr.pToY(res.now.sellStop), text: `Sell stop ${fmt(res.now.sellStop)}`, color: S.dnColor });
        }
      }
    }

    // ── Trades: entry, the stop bar by bar, the pieces, the exit ──
    if (S.showTrades) {
      for (const t of res.trades) {
        const iEnd = t.iExit ?? lc;
        if (iEnd < i0 - 2 || t.iEntry > i1 + 2) continue;
        const col = colOf(t.dir);
        const xs = xOf(t.iEntry);
        const ys = t.dir === 1 ? tr.pToY(bars[t.iEntry].low) + 6 : tr.pToY(bars[t.iEntry].high) - 6;
        g.fillStyle = col;
        g.beginPath();
        g.moveTo(xs, ys);
        g.lineTo(xs - 4, ys + (t.dir === 1 ? 7 : -7));
        g.lineTo(xs + 4, ys + (t.dir === 1 ? 7 : -7));
        g.closePath();
        g.fill();
        if (dirFlipped('step-nr4')) continue;
        const xe = t.status === 'open' ? endX : xOf(iEnd) + half;
        seg(xs - half, xe, t.entry, '#e8ecf4', 1.2, []);
        g.strokeStyle = S.dnColor;
        g.lineWidth = 1.4;
        g.beginPath();
        let py = tr.pToY(t.stop0);
        g.moveTo(xs - half, py);
        g.lineTo(xs + half, py);
        const lastK = Math.min(t.iExit !== undefined ? t.iExit - t.iEntry - 1 : t.stops.length - 1, t.stops.length - 1);
        for (let k = 0; k <= lastK; k++) {
          const x = xOf(t.iEntry + 1 + k);
          const y = tr.pToY(t.stops[k]);
          g.lineTo(x - half, py);
          g.lineTo(x - half, y);
          g.lineTo(x + half, y);
          py = y;
        }
        g.stroke();
        for (const pc of t.pieces) {
          const x = xOf(pc.i);
          const y = tr.pToY(pc.px);
          g.fillStyle = col;
          g.beginPath();
          g.arc(x, y, 3.5, 0, Math.PI * 2);
          g.fill();
          pill(x + 5, y - 6, `${pc.pct}% off`, col);
        }
        if (t.status === 'open') {
          labels.push({ y: tr.pToY(t.entry), text: `Entry ${fmt(t.entry)}`, color: '#e8ecf4' });
          labels.push({ y: tr.pToY(t.stop), text: `Trail ${fmt(t.stop)}`, color: S.dnColor });
        } else if (t.exit !== undefined) {
          const yx = tr.pToY(t.exit);
          pill(xOf(iEnd) + half + 2, yx - 6, `${t.dir === 1 ? '▲' : '▼'} ${t.status === 'be' ? 'BE' : t.r > 0 ? 'TRAIL' : 'SL'} ${t.r >= 0 ? '+' : ''}${t.r.toFixed(2)}R`, t.r > 0 ? S.upColor : t.r < 0 ? S.dnColor : '#d1d4dc');
        }
      }
    }

    {
      const txt = `Step NR4 · ${res.stage}`;
      g.font = '600 11px Inter, system-ui, sans-serif';
      const w = Math.min(right - 8, g.measureText(txt).width + 16);
      const x = Math.max(4, right / 2 - w / 2);
      const y = top + 6;
      const lastT = res.trades[res.trades.length - 1];
      const col = lastT?.status === 'open' ? colOf(lastT.dir) : res.now.setup ? S.boxColor : '#8a93a6';
      g.fillStyle = 'rgba(19,23,34,.88)';
      g.beginPath();
      g.roundRect?.(x, y, w, 18, 9);
      g.fill();
      g.strokeStyle = col;
      g.lineWidth = 1;
      g.stroke();
      g.fillStyle = col;
      g.textBaseline = 'middle';
      g.fillText(txt, x + 8, y + 9.5, w - 16);
      tr.labels?.reserve({ x, y, w, h: 18 });
    }
    g.restore();

    const vis = labels.filter((l) => l.y >= top && l.y <= bottom).sort((a, b) => a.y - b.y);
    if (!vis.length) return;
    g.save();
    g.font = LABEL_FONT;
    const LH = 14;
    const ys = spreadVertically(
      vis.map((l) => l.y),
      LH,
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
      g.roundRect?.(lx, y - LH / 2 + 1, w, LH - 2, 3);
      g.fill();
      g.strokeStyle = rgba(l.color, 0.9);
      g.lineWidth = 1;
      g.stroke();
      g.fillStyle = l.color;
      g.textBaseline = 'middle';
      g.fillText(l.text, lx + 5, y + 0.5);
      tr.labels?.reserve({ x: lx, y: y - LH / 2 + 1, w, h: LH - 2 });
    });
    g.restore();
  };

  const checklist = (c: NonNullable<typeof cache>) => {
    const { res, bars } = c;
    const P = S.p;
    const n = res.now;
    const d = decimals();
    const sym = (app.feed?.symbol ?? '').toUpperCase();
    const tf = bars.length > 2 ? bars[bars.length - 1].start - bars[bars.length - 2].start : 0;
    const out: Array<{ t: string; ok: boolean }> = [];
    out.push({ t: `Major index futures (ES / NQ and micros) · chart ${sym || '–'}`, ok: /\bM?(ES|NQ)/.test(sym) });
    out.push({ t: `1-hour chart (${tf ? `${Math.round(tf / 60_000)} min now` : '–'})`, ok: tf === 3_600_000 });
    out.push({ t: `${P.steps} candles shrinking step by step: ${n.run} so far`, ok: n.run >= P.steps || !!n.setup });
    const last = res.trades[res.trades.length - 1];
    const open = last?.status === 'open' ? last : undefined;
    if (open) {
      const size = hrContracts(riskUsd(), Math.abs(open.entry - open.stop0), S.sz.pointValue);
      out.push({ t: `In a ${open.dir === 1 ? 'long' : 'short'} from ${open.entry.toFixed(d)} · trail ${open.stop.toFixed(d)} (${P.trailAtr} ATR) · ${open.pieces.length} piece(s) off · best ${open.mfeR.toFixed(1)}R`, ok: true });
      out.push({ t: `Size: ${size} contract(s) for ${usd(riskUsd())} on the first stop`, ok: size > 0 });
    } else if (n.setup) {
      out.push({ t: `Buy stop ${n.buyStop?.toFixed(d) ?? '–'} · sell stop ${n.sellStop?.toFixed(d) ?? '–'} · first to trigger cancels the other`, ok: !n.dayUsed });
    }
    out.push({ t: `One trade per market per day: ${n.dayUsed ? 'used today' : 'free'}`, ok: !n.dayUsed });
    out.push({ t: 'Skip major news releases (check the calendar — not automated)', ok: true });
    out.push({ t: `Stage: ${res.stage}`, ok: !!open || (!!n.setup && !n.dayUsed) });
    return out;
  };

  const drawChecker = (g: CanvasRenderingContext2D, tr: ChartTransform, c: NonNullable<typeof cache>) => {
    if (!S.showChecklist) return;
    const head = 'STEP NR4 · compression → breakout → volatility trail';
    const lines = checklist(c).map((l) => ({ t: `${l.ok ? '●' : '○'} ${l.t}`, ok: l.ok }));
    publishRules(
      'Step NR4',
      head,
      lines.map((l) => l.t),
    );
    g.save();
    g.font = '11px Inter, system-ui, sans-serif';
    const w = Math.min(560, Math.max(g.measureText(head).width + 6, ...lines.map((l) => g.measureText(l.t).width)) + 18);
    const h = (lines.length + 1) * 14 + 10;
    const { x, y } = panelPos('stepNr4Mount:checker', Math.max(4, tr.plotRight - w - 8), checklistTop(g.canvas, tr.priceTop ?? 0, h), w, h);
    g.fillStyle = 'rgba(19,23,34,.86)';
    g.beginPath();
    g.roundRect?.(x, y, w, h, 6);
    g.fill();
    g.font = '600 11px Inter, system-ui, sans-serif';
    g.fillStyle = S.boxColor;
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
    const pnum = (k: keyof SnParams, label: string, step: string, min: string) => `<label class="sn-row"><span>${esc(label)}</span><input type="number" step="${step}" min="${min}" data-sn="p.${k}" value="${P[k]}"></label>`;
    const pchk = (k: keyof SnParams, label: string) => `<label class="sn-row"><span><input type="checkbox" data-sn="p.${k}" ${P[k] ? 'checked' : ''}> ${esc(label)}</span></label>`;
    const snum = (k: keyof SnSizing, label: string, step: string) => `<label class="sn-row"><span>${esc(label)}</span><input type="number" step="${step}" min="0" data-sn="sz.${k}" value="${S.sz[k]}"></label>`;
    const chk = (k: keyof StepNr4Ui, label: string) => `<label><input type="checkbox" data-sn="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const col = (k: keyof StepNr4Ui, label: string) => `<label>${esc(label)} <input type="color" data-sn="${k}" value="${esc(String(S[k]))}"></label>`;
    const d = decimals();
    const st = res ? snStats(res.trades) : undefined;
    const closed = (res?.trades ?? []).filter((t) => t.status !== 'open');
    const netUsd = closed.reduce((a, t) => a + snTradeUsd(t, S.sz), 0);
    const has = !!st?.trades;
    const f2 = (x: number) => (x === Infinity ? '∞' : Number.isFinite(x) ? x.toFixed(2) : '–');
    const days = c && c.closed > 1 ? (c.bars[c.closed - 1].start - c.bars[0].start) / 86_400_000 : 0;
    const table = `<table class="sn-t"><tr><th></th><th>Trades</th><th>Win</th><th>Profit factor</th><th>Avg win ÷ loss</th><th>Net R</th><th>Net $</th><th>Return</th></tr>
<tr><td>Measured (${days.toFixed(0)} days)</td><td>${st?.trades ?? 0}</td><td>${has ? `${(st!.winRate * 100).toFixed(1)}%` : '–'}</td><td>${has ? f2(st!.pfR) : '–'}</td><td>${has ? f2(st!.rr) : '–'}</td><td class="${(st?.sumR ?? 0) >= 0 ? 'sn-up' : 'sn-dn'}">${has ? `${st!.sumR >= 0 ? '+' : ''}${st!.sumR.toFixed(1)}R` : '–'}</td><td class="${netUsd >= 0 ? 'sn-up' : 'sn-dn'}">${has ? usd(netUsd) : '–'}</td><td>${has ? `${((netUsd / S.sz.account) * 100).toFixed(1)}%` : '–'}</td></tr>
<tr class="sn-muted"><td>Claimed (Trader X, ${SN_CLAIM.days} days)</td><td></td><td>${SN_CLAIM.win}</td><td>${SN_CLAIM.pf}</td><td>${SN_CLAIM.rr}</td><td></td><td>${SN_CLAIM.monthly} / month</td><td>${SN_CLAIM.ret}</td></tr></table>`;
    const recent = c
      ? c.res.trades
          .slice(-12)
          .reverse()
          .map((t) => {
            const day = new Date(c.bars[t.iEntry].start).toISOString().slice(0, 16).replace('T', ' ');
            const why = t.status === 'open' ? 'in trade' : t.status === 'be' ? 'BE' : t.r > 0 ? 'trail' : 'SL';
            return `<tr><td>${esc(day)}</td><td class="${t.dir === 1 ? 'sn-up' : 'sn-dn'}">${t.dir === 1 ? 'Long' : 'Short'}</td><td>${t.entry.toFixed(d)}</td><td>${t.stop0.toFixed(d)}</td><td>${t.pieces.length}</td><td>${t.mfeR.toFixed(1)}R</td><td class="${t.r > 0 ? 'sn-up' : t.r < 0 ? 'sn-dn' : ''}">${why} ${t.r >= 0 ? '+' : ''}${t.r.toFixed(2)}R</td></tr>`;
          })
          .join('')
      : '';
    const html = `<div class="sn-win">
<div class="sn-row"><label><input type="checkbox" data-sn="on" ${S.on ? 'checked' : ''}> Show on the chart</label>${chk('alerts', 'Alerts')}</div>
<div class="sn-note">Built for <b>ES / NQ on the 1-hour chart</b>. <b>1</b> ${P.steps} candles in a row, each range (high − low) ${P.strict ? 'smaller than' : 'no larger than'} the one before — volatility contracting step by step. <b>2</b> Mark the last (tightest) candle's high and low. A tick above → long, a tick below → short; the first side cancels the other, no re-entry the other way (one and done). <b>3</b> One trade per market per day; holds overnight. <b>4</b> Exits: a volatility trailing stop (${P.trailAtr} × ATR(${P.atrLen}) from the best price, never loosened) cuts losers early and lets winners run; ${P.scale1Pct}% off at ${P.scale1R}R${P.beAfterScale ? ' (stop to break-even)' : ''}, ${P.scale2Pct}% at ${P.scale2R}R, the rest rides the trail. He keeps his volatility measure and scale-out points private — ATR and these R levels are stand-ins. He also skips some major news; check the calendar yourself.</div>
<div class="sn-h">COMPRESSION &amp; ENTRY</div>
<div class="sn-grid2">${pnum('steps', 'Shrinking candles in a row', '1', '2')}${pchk('strict', 'Each strictly smaller')}${pnum('tickSize', 'Tick size (ES / NQ 0.25)', '0.01', '0')}${pnum('entryTicks', 'Ticks beyond the level', '1', '0')}${pnum('expiryBars', 'Levels expire after (bars)', '1', '1')}<label class="sn-row"><span>Sides</span><select data-sn="p.sides">${SIDES.map(([s, l]) => `<option value="${s}" ${P.sides === s ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>${pchk('onePerDay', 'One trade per market per day')}<label class="sn-row"><span>Day boundary time zone</span><input type="text" data-sn="p.tz" value="${esc(P.tz)}" style="width:140px"></label></div>
<div class="sn-h">EXITS</div>
<div class="sn-grid2">${pnum('atrLen', 'ATR length', '1', '1')}${pnum('trailAtr', 'Trailing stop (× ATR)', '0.25', '0.25')}${pnum('scale1R', 'First piece at (R)', '0.25', '0')}${pnum('scale1Pct', 'First piece (%)', '1', '0')}${pnum('scale2R', 'Second piece at (R)', '0.25', '0')}${pnum('scale2Pct', 'Second piece (%)', '1', '0')}${pchk('beAfterScale', 'Stop to break-even after a piece')}</div>
<div class="sn-h">POSITION SIZE &amp; $ RESULTS</div>
<div class="sn-grid2">${snum('account', 'Account size ($)', '1000')}${snum('riskPct', 'Risk per trade on the first stop (%)', '0.1')}${snum('pointValue', '$ per point per contract (MNQ 2 · NQ 20 · MES 5 · ES 50)', '0.5')}${snum('costPerTrade', 'Costs per contract, round turn ($)', '0.5')}</div>
<div class="sn-h">DISPLAY</div>
<div class="sn-row sn-chips">${chk('showSetups', 'Compressions + levels')}${chk('showTrades', 'Trades + trail')}${chk('showChecklist', 'Rules checker')}${col('upColor', 'Long')}${col('dnColor', 'Short / stop')}${col('boxColor', 'Compression')}</div>
<div class="sn-row"><button type="button" data-open-scan="step-nr4-scan">🔎 Scan many markets</button></div>
${perfPanelSettingsHtml('step-nr4')}
${
  res && c
    ? `<div class="sn-h">NOW</div>${checklist(c)
        .map((l) => `<div class="${l.ok ? 'sn-pass' : 'sn-muted'}">${l.ok ? '●' : '○'} ${esc(l.t)}</div>`)
        .join('')}
<div class="sn-h">RESULTS · loaded history (${c.closed} bars, ${res.setups.length} compressions, ${S.sz.riskPct}% risk per trade on ${usd(S.sz.account)}, after costs)</div>${table}
<div class="sn-note">${has ? `Max drawdown ${st!.maxDdR.toFixed(1)}R. ` : ''}His numbers are 25 days of one trader with discretionary scale-outs and his own volatility stop, across several funded accounts; the $ here are one account at the risk above.</div>
${recent ? `<table class="sn-t"><tr><th>Entry (UTC)</th><th>Side</th><th>Entry</th><th>First stop</th><th>Pieces</th><th>Best</th><th>Result</th></tr>${recent}</table>` : '<div class="sn-note">No trade on the loaded history yet.</div>'}`
    : `<div class="sn-note">${S.on ? 'Connect a chart to run the model.' : 'Tick “Show on the chart” to run the model on the current chart.'}</div>`
}
<div class="sn-note">Claims: ${esc(SN_CLAIM.text)}. Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const INT_P = new Set<keyof SnParams>(['steps', 'entryTicks', 'expiryBars', 'atrLen']);
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const k = el.dataset.sn;
    if (!k) return;
    const R = S as unknown as Record<string, unknown>;
    if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof SnParams;
      const O = S.p as unknown as Record<string, unknown>;
      if (el instanceof HTMLInputElement && el.type === 'checkbox') O[pk] = el.checked;
      else if (pk === 'sides') O[pk] = SIDES.some(([s]) => s === el.value) ? el.value : 'both';
      else if (pk === 'tz') {
        if (!tzOk(el.value.trim())) return;
        O[pk] = el.value.trim();
      } else {
        const v = Number(el.value);
        if (!Number.isFinite(v) || v < 0) return;
        if ((pk === 'tickSize' || pk === 'trailAtr') && v <= 0) return;
        O[pk] = INT_P.has(pk) ? Math.max(pk === 'steps' ? 2 : pk === 'entryTicks' ? 0 : 1, Math.floor(v)) : pk === 'scale1Pct' || pk === 'scale2Pct' ? Math.min(100, v) : v;
      }
    } else if (k.startsWith('sz.')) {
      const v = Number(el.value);
      if (!Number.isFinite(v) || v < 0) return;
      S.sz[k.slice(3) as keyof SnSizing] = v;
    } else if (el instanceof HTMLInputElement && el.type === 'checkbox') R[k] = el.checked;
    else R[k] = el.value;
    changed();
  };
  let btn: HTMLButtonElement | null = null;
  const changed = () => {
    save();
    cache = undefined;
    btn?.classList.toggle('sn-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('sn-style')) {
    const stl = document.createElement('style');
    stl.id = 'sn-style';
    stl.textContent = `.sn-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:400px;max-width:760px}
.sn-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.sn-row input[type=number]{width:80px}
.sn-row select{min-width:150px}
.sn-chips{justify-content:flex-start;gap:4px 12px}
.sn-chips input[type=color]{width:34px;height:20px;padding:0;border:0;background:none;cursor:pointer;vertical-align:middle}
.sn-grid2{display:grid;grid-template-columns:1fr 1fr;gap:4px 16px}
.sn-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.sn-note,.sn-muted{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.sn-pass{color:#d1d4dc;font-size:11px}
.sn-t{border-collapse:collapse;width:100%;font-size:11px}
.sn-t th,.sn-t td{padding:2px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.sn-t th:first-child,.sn-t td:first-child{text-align:left}
.sn-up{color:#26a69a}.sn-dn{color:#ef5350}
.sn-on{background:#2962ff !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'step-nr4',
        title: 'Step NR4 — step-by-step compression · one-and-done breakout · volatility trail · scale-outs',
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
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'step-nr4' } }));
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="stepNr4Btn" title="Four narrowing 1H candles, breakout entry (ES/NQ). Right-click: settings."><span>📉</span>Step NR4</button></div>' +
      '<div class="rcap">Step NR4</div>';
    pane.append(group);
    btn = group.querySelector('#stepNr4Btn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('sn-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('sn-on', S.on);
  }
  registerPerfPanel('step-nr4', { label: 'Step NR4', defPos: 'Bottom Left', redraw: () => (app.dirty = true) });
  registerChartLayer('step-nr4', {
    label: 'Step NR4',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('sn-on');
      app.dirty = true;
      render();
    },
  });
  onSettingsChanged(KEY, () => {
    Object.assign(S, loadStepNr4Ui());
    cache = undefined;
    btn?.classList.toggle('sn-on', S.on);
    app.dirty = true;
    render();
  });
}
