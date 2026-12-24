/**
 * Reopen Scalp on the chart: Indicators & Strategies → 🔔 Reopen Scalp. Engine: src/indicators/reopenScalp.ts.
 *
 * Each reopen (18:00 New York after the maintenance break): a marker, the reopen price, the ± trigger levels for the
 * first tick travel, every fill (entry, adds, the flip), the single exit with its ticks, a rules checker, the
 * performance panel and — in the settings window — the results on the loaded history next to the trader's claims.
 * Alerts: "Reopen Scalp · SYM · BUY @ … · SL …" when a leg opens or adds on a candle that just closed (on 1-second
 * charts that is within seconds; on 1-minute charts the move is usually over). Signals only, no orders.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { perfStats } from '../indicators/perfStats';
import { RS_DEFAULTS, rsStats, runReopenScalp, type RsBar, type RsParams, type RsResult, type RsSession } from '../indicators/reopenScalp';
import { publishRules, signalLine } from '../notify/rules';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { LABEL_BG, LABEL_FONT, spreadVertically } from './labelBoard';
import { checklistTop, dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { panelPos } from './panelDrag';
import { onSettingsChanged } from './settingsBus';

const KEY = 'trademax.reopenScalp.v1';
export interface RsSizing {
  /** $ per point per contract (MGC 10 · GC 100) and contracts per fill. */
  pointValue: number;
  contracts: number;
  /** Round-turn costs per contract and fill ($). */
  costPerFill: number;
}
export interface ReopenScalpUi {
  on: boolean;
  p: RsParams;
  sz: RsSizing;
  showLevels: boolean;
  showTrades: boolean;
  showChecklist: boolean;
  alerts: boolean;
  upColor: string;
  dnColor: string;
  refColor: string;
}
export const RS_SIZING_DEFAULTS: RsSizing = { pointValue: 10, contracts: 1, costPerFill: 1.5 };
const DEF: ReopenScalpUi = {
  on: false,
  p: { ...RS_DEFAULTS },
  sz: { ...RS_SIZING_DEFAULTS },
  showLevels: true,
  showTrades: true,
  showChecklist: true,
  alerts: true,
  upColor: '#26a69a',
  dnColor: '#ef5350',
  refColor: '#ffb300',
};
/** What the video claims (one prop-firm trader, discretionary, gold only, 50K account). */
export const RS_CLAIM = {
  profit: '$10 627',
  days: 21,
  orders: { win: 68, loss: 18, rate: '79 %', rr: '9.68' },
  sessions: { win: 15, loss: 7, rate: '68 %', rr: '17' },
  maxHold: '1 min 14 s',
  text: 'Gold only, at the 18:00 New York reopen: $10 627 profit in 21 days on a 50K account. Per order 68 wins / 18 losses (79 %), average win ÷ loss 9.68; per session 15 / 7 (68 %), about 17. Longest hold 1 min 14 s',
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0x888888;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const usd = (x: number) => `${x < 0 ? '−' : ''}$${Math.round(Math.abs(x)).toLocaleString('en-US')}`;
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const tzOk = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

export function loadReopenScalpUi(): ReopenScalpUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<ReopenScalpUi>;
    const p = { ...RS_DEFAULTS, ...(raw.p ?? {}) } as RsParams;
    if (typeof p.tz !== 'string' || !tzOk(p.tz)) p.tz = RS_DEFAULTS.tz;
    return { ...DEF, ...raw, p, sz: { ...RS_SIZING_DEFAULTS, ...(raw.sz ?? {}) } };
  } catch {
    return { ...DEF, p: { ...RS_DEFAULTS }, sz: { ...RS_SIZING_DEFAULTS } };
  }
}

/** $ of a session after costs. */
export function rsSessionUsd(s: RsSession, sz: RsSizing): number {
  const fills = s.legs.reduce((a, l) => a + l.fills.length, 0);
  return s.pnl * sz.pointValue * sz.contracts - fills * sz.costPerFill * sz.contracts;
}

interface EndLabel {
  y: number;
  text: string;
  color: string;
}

export function mountReopenScalp(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: ReopenScalpUi = loadReopenScalpUi();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const decimals = () => Math.max(0, Math.min(8, -Math.floor(Math.log10(app.grid?.rowSize || 0.01))));
  const toBar = (b: FootprintBar): RsBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close });

  let cache: { key: string; bars: FootprintBar[]; res: RsResult; closed: number } | undefined;
  let alerted: Set<string> | undefined;
  const result = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    if (all.length < 3) return undefined;
    const closed = all.length - 1;
    const key = `${JSON.stringify(S.p)}|${app.feed?.symbol ?? ''}|${closed}|${all[0].start}|${all[closed - 1].start}|${all[closed - 1].close}`;
    if (cache?.key === key) return cache;
    const firstRun = !cache;
    const res = runReopenScalp(all.slice(0, closed).map(toBar), S.p);
    cache = { key, bars: all, res, closed };
    fireAlerts(res, closed);
    if (firstRun) queueMicrotask(render);
    else scheduleRender();
    return cache;
  };
  /** Each entry, add and flip on a candle that just closed (live only); the first run only records. */
  const fireAlerts = (res: RsResult, closed: number) => {
    const first = !alerted;
    const seen = (alerted ??= new Set());
    const sym = app.feed?.symbol ?? '';
    const tk = S.p.tickSize;
    for (const s of res.sessions)
      for (const l of s.legs)
        l.fills.forEach((f, k) => {
          const key = `${f.t}|${l.dir}|${k}`;
          if (seen.has(key)) return;
          seen.add(key);
          if (first || !S.alerts || app.replaying || app.status.state !== 'live' || f.i < closed - 2) return;
          const avg = l.fills.slice(0, k + 1).reduce((a, x) => a + x.px, 0) / (k + 1);
          const stop = k === 0 ? f.px - l.dir * S.p.cutTicks * tk : avg;
          const what = k > 0 ? `add #${k}, stop to the average` : l === s.legs[1] ? 'flip after the cut' : `first ${S.p.triggerTicks} ticks of travel after the reopen`;
          app.pushEvent({ ts: Date.now(), level: 'signal', text: signalLine('Reopen Scalp', sym, l.dir, f.px, stop, undefined, `${what} · exit all at once on ${S.p.giveTicks} ticks back or ${S.p.maxHoldSec} s · reopen ${s.ref}`) });
        });
  };

  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.on || tr.priceBased) return;
    const c = result();
    if (!c) return;
    draw(g, tr, c);
    drawChecker(g, tr, c);
    const done = c.res.sessions.filter((s) => s.legs.length && s.end !== 'open');
    drawPerfPanel(g, tr, 'reopen-scalp', 'REOPEN SCALP', perfStats(done.map((s) => ({ dir: s.legs[0].dir, r: s.pnl / (S.p.cutTicks * S.p.tickSize), win: s.pnl > 0 }))), {
      dir: { bars: app.fp?.bars, t: c.bars, trades: () => c.res.sessions.flatMap((s) => s.legs.map((l) => l.fills[0] && dirTrade(l.dir, l.fills[0].i, l.fills[0].px, l.fills[0].px - l.dir * S.p.cutTicks * S.p.tickSize, undefined, l.iExit, l.why === 'time'))) },
      visible: () => S.on,
      empty: 'No reopen session traded on this history',
      extra: [['CLAIMED', `${RS_CLAIM.sessions.rate} sessions · ${RS_CLAIM.profit}/${RS_CLAIM.days}d`]],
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
    const tk = S.p.tickSize;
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
    const i1 = Math.min(li, Math.ceil(tr.last) + 1);
    /** Last candle of the entry window. */
    const winEnd = (s: RsSession) => {
      let k = s.iOpen;
      while (k < li && bars[k + 1].start - bars[s.iOpen].start < S.p.windowSec * 1000) k++;
      return k;
    };
    g.save();
    g.beginPath();
    g.rect(0, top, right, bottom - top);
    g.clip();
    for (const s of res.sessions) {
      const iW = Math.max(winEnd(s), ...s.legs.map((l) => l.iExit ?? li));
      if (iW < i0 - 2 || s.iOpen > i1 + 2) continue;
      const xa = xOf(s.iOpen) - half;
      const xb = xOf(iW) + half;
      g.fillStyle = rgba(S.refColor, 0.07);
      g.fillRect(xa, top, Math.max(2, xb - xa), bottom - top);
      g.strokeStyle = rgba(S.refColor, 0.7);
      g.lineWidth = 1;
      g.setLineDash([3, 3]);
      g.beginPath();
      g.moveTo(Math.round(xa) + 0.5, top);
      g.lineTo(Math.round(xa) + 0.5, bottom);
      g.stroke();
      g.setLineDash([]);
      if (S.showLevels) {
        const xe = Math.max(xb, xa + 40);
        seg(xa, xe, s.ref, S.refColor, 1.2, []);
        seg(xa, xe, s.ref + S.p.triggerTicks * tk, rgba(S.upColor, 0.7), 1, [4, 3]);
        seg(xa, xe, s.ref - S.p.triggerTicks * tk, rgba(S.dnColor, 0.7), 1, [4, 3]);
      }
      pill(xa + 2, top + 28, `Reopen ${s.day.slice(5)} · ${s.rangeTicks} ticks`, S.refColor);
      if (!S.showTrades) continue;
      for (const l of s.legs) {
        if (dirFlipped('reopen-scalp')) break;
        const col = colOf(l.dir);
        l.fills.forEach((f, k) => {
          const x = xOf(f.i);
          const y = tr.pToY(f.px);
          g.fillStyle = col;
          g.beginPath();
          g.moveTo(x, y);
          g.lineTo(x - 5, y + (l.dir === 1 ? 8 : -8));
          g.lineTo(x + 5, y + (l.dir === 1 ? 8 : -8));
          g.closePath();
          g.fill();
          if (k) pill(x + 6, y - 6, `+${k}`, col);
        });
        if (l.exit !== undefined && l.iExit !== undefined) {
          const x = xOf(l.iExit) + half * 0.6;
          const y = tr.pToY(l.exit);
          g.strokeStyle = col;
          g.lineWidth = 1.2;
          g.beginPath();
          g.moveTo(xOf(l.fills[0].i), tr.pToY(l.fills[0].px));
          g.lineTo(x, y);
          g.stroke();
          g.fillStyle = '#e8ecf4';
          g.fillRect(x - 3, y - 3, 6, 6);
          const ticks = Math.round(l.pnl / tk);
          pill(x + 5, y + (l.dir === 1 ? -16 : 4), `${l.dir === 1 ? '▲' : '▼'} ${l.why} ${ticks >= 0 ? '+' : ''}${ticks}t`, l.pnl > 0 ? S.upColor : l.pnl < 0 ? S.dnColor : '#d1d4dc');
        } else if (l.open) {
          const avg = l.fills.reduce((a, f) => a + f.px, 0) / l.fills.length;
          labels.push({ y: tr.pToY(avg), text: `${l.dir === 1 ? 'Long' : 'Short'} avg ${fmt(avg)} × ${l.fills.length}`, color: col });
        }
      }
    }
    {
      const txt = `Reopen Scalp · ${res.stage}`;
      g.font = '600 11px Inter, system-ui, sans-serif';
      const w = Math.min(right - 8, g.measureText(txt).width + 16);
      const x = Math.max(4, right / 2 - w / 2);
      const y = top + 6;
      const open = res.now.session?.legs.find((l) => l.open);
      const col = open ? colOf(open.dir) : res.now.inWindow ? S.refColor : '#8a93a6';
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

  const tfMs = () => {
    const b = (app.fp?.bars ?? []) as FootprintBar[];
    return b.length > 2 ? b[b.length - 1].start - b[b.length - 2].start : 60_000;
  };
  const checklist = (c: NonNullable<typeof cache>) => {
    const { res } = c;
    const P = S.p;
    const n = res.now;
    const sym = (app.feed?.symbol ?? '').toUpperCase();
    const out: Array<{ t: string; ok: boolean }> = [];
    out.push({ t: `Gold only (GC / MGC / XAU) · chart ${sym || '–'}`, ok: /GC|XAU|GOLD/.test(sym) });
    out.push({ t: `Seconds chart for the real path (${Math.round(tfMs() / 1000)} s now; 1-minute candles hide the first minute)`, ok: tfMs() <= 15_000 });
    out.push({ t: `Reopen ${hhmm(P.openMin)} ${P.tz}${P.needBreak ? ` after ≥ ${P.breakMin} min without candles` : ''} · ${n.session ? `today ${n.session.day}` : `in ${n.minsToOpen} min`}`, ok: !!n.session });
    const s = n.session;
    const open = s?.legs.find((l) => l.open);
    if (open) {
      const avg = open.fills.reduce((a, f) => a + f.px, 0) / open.fills.length;
      out.push({ t: `In a ${open.dir === 1 ? 'long' : 'short'} × ${open.fills.length} · avg ${avg.toFixed(decimals())} · stop ${open.fills.length > 1 ? 'at the average' : `${P.cutTicks} ticks`} · exit all on ${P.giveTicks} back`, ok: true });
    } else if (s && n.inWindow) out.push({ t: `Travel ${P.triggerTicks} ticks from ${s.ref} → enter that way; cut at ${P.cutTicks} against → flip once`, ok: false });
    else if (s) out.push({ t: `Session ${s.end}: ${s.legs.length} leg(s), ${Math.round(s.pnl / P.tickSize)} ticks per contract · done until tomorrow`, ok: s.pnl > 0 });
    out.push({ t: `Stage: ${res.stage}`, ok: !!open || n.inWindow });
    return out;
  };

  const drawChecker = (g: CanvasRenderingContext2D, tr: ChartTransform, c: NonNullable<typeof cache>) => {
    if (!S.showChecklist) return;
    const head = 'REOPEN SCALP · gold · 18:00 NY · tick travel → add → exit all';
    const lines = checklist(c).map((l) => ({ t: `${l.ok ? '●' : '○'} ${l.t}`, ok: l.ok }));
    publishRules(
      'Reopen Scalp',
      head,
      lines.map((l) => l.t),
    );
    g.save();
    g.font = '11px Inter, system-ui, sans-serif';
    const w = Math.min(560, Math.max(g.measureText(head).width + 6, ...lines.map((l) => g.measureText(l.t).width)) + 18);
    const h = (lines.length + 1) * 14 + 10;
    const { x, y } = panelPos('reopenScalpMount:checker', Math.max(4, tr.plotRight - w - 8), checklistTop(g.canvas, tr.priceTop ?? 0, h), w, h);
    g.fillStyle = 'rgba(19,23,34,.86)';
    g.beginPath();
    g.roundRect?.(x, y, w, h, 6);
    g.fill();
    g.font = '600 11px Inter, system-ui, sans-serif';
    g.fillStyle = S.refColor;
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
    const pnum = (k: keyof RsParams, label: string, step: string, min: string) => `<label class="rs-row"><span>${esc(label)}</span><input type="number" step="${step}" min="${min}" data-rs="p.${k}" value="${P[k]}"></label>`;
    const pchk = (k: keyof RsParams, label: string) => `<label><input type="checkbox" data-rs="p.${k}" ${P[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const snum = (k: keyof RsSizing, label: string, step: string) => `<label class="rs-row"><span>${esc(label)}</span><input type="number" step="${step}" min="0" data-rs="sz.${k}" value="${S.sz[k]}"></label>`;
    const chk = (k: keyof ReopenScalpUi, label: string) => `<label><input type="checkbox" data-rs="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const col = (k: keyof ReopenScalpUi, label: string) => `<label>${esc(label)} <input type="color" data-rs="${k}" value="${esc(String(S[k]))}"></label>`;
    const st = res ? rsStats(res.sessions) : undefined;
    const traded = (res?.sessions ?? []).filter((s) => s.legs.length && s.end !== 'open');
    const netUsd = traded.reduce((a, s) => a + rsSessionUsd(s, S.sz), 0);
    const has = !!st?.traded;
    const pc = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(0)}%` : '–');
    const wl = (x: number) => (x === Infinity ? '∞' : Number.isFinite(x) ? x.toFixed(2) : '–');
    const table = `<table class="rs-t"><tr><th></th><th>Sessions (won / lost)</th><th>Session win</th><th>Orders (won / total)</th><th>Order win</th><th>Avg win ÷ loss</th><th>Net</th><th>Longest hold</th></tr>
<tr><td>Measured</td><td>${has ? `${st!.winSessions} / ${st!.traded - st!.winSessions}` : '–'}</td><td>${has ? pc(st!.winSessions, st!.traded) : '–'}</td><td>${has ? `${st!.winOrders} / ${st!.orders}` : '–'}</td><td>${has ? pc(st!.winOrders, st!.orders) : '–'}</td><td>${has ? wl(st!.winLoss) : '–'}</td><td class="${netUsd >= 0 ? 'rs-up' : 'rs-dn'}">${has ? usd(netUsd) : '–'}</td><td>${has ? `${Math.round(st!.maxHoldSec)} s` : '–'}</td></tr>
<tr class="rs-muted"><td>Claimed (Trader 315, ${RS_CLAIM.days} days)</td><td>${RS_CLAIM.sessions.win} / ${RS_CLAIM.sessions.loss}</td><td>${RS_CLAIM.sessions.rate}</td><td>${RS_CLAIM.orders.win} / ${RS_CLAIM.orders.win + RS_CLAIM.orders.loss}</td><td>${RS_CLAIM.orders.rate}</td><td>${RS_CLAIM.sessions.rr} (orders ${RS_CLAIM.orders.rr})</td><td>${RS_CLAIM.profit}</td><td>${RS_CLAIM.maxHold}</td></tr></table>`;
    const recent = (res?.sessions ?? [])
      .slice(-12)
      .reverse()
      .map((s) => {
        const ticks = Math.round(s.pnl / P.tickSize);
        const legs = s.legs.map((l) => `${l.dir === 1 ? 'L' : 'S'}×${l.fills.length} ${l.why ?? 'open'}`).join(' → ') || 'no travel';
        return `<tr><td>${esc(s.day)}</td><td>${s.ref}</td><td>${s.rangeTicks}</td><td>${esc(legs)}</td><td class="${s.pnl > 0 ? 'rs-up' : s.pnl < 0 ? 'rs-dn' : ''}">${ticks >= 0 ? '+' : ''}${ticks}</td><td>${s.legs.length ? usd(rsSessionUsd(s, S.sz)) : ''}</td></tr>`;
      })
      .join('');
    const html = `<div class="rs-win">
<div class="rs-row"><label><input type="checkbox" data-rs="on" ${S.on ? 'checked' : ''}> Show on the chart</label>${chk('alerts', 'Alerts')}</div>
<div class="rs-note"><b>Gold only.</b> At ${hhmm(P.openMin)} ${esc(P.tz)} gold futures reopen after the daily break: price discovery, thin liquidity, a burst of volatility. <b>1</b> Reference = the reopen candle's open. <b>2</b> The first ${P.triggerTicks} ticks of travel either way → enter that way, small. <b>3</b> Working: add every ${P.addTicks} ticks (up to ${P.maxAdds}), stop to the average; exit everything at once when it gives back ${P.giveTicks} ticks from its best, or after ${P.maxHoldSec} s. <b>4</b> Not working: cut at ${P.cutTicks} ticks against${P.flip ? ', flip once to the other side; a second failure ends the day' : ''}. New entries only in the first ${P.windowSec} s. Use a <b>1-second chart</b>: inside a candle the path is assumed open → nearer extreme → other extreme → close, which on 1-minute candles is a guess. The trader judged “explosive” travel by eye; these tick numbers are a stand-in.</div>
<div class="rs-h">REOPEN</div>
<div class="rs-grid2"><label class="rs-row"><span>Time zone</span><input type="text" data-rs="p.tz" value="${esc(P.tz)}" style="width:140px"></label><label class="rs-row"><span>Reopen (hour)</span><input type="number" step="0.25" min="0" max="24" data-rs="h.openMin" value="${P.openMin / 60}"></label>${pnum('breakMin', 'Break before it (min)', '1', '0')}<label class="rs-row"><span>${pchk('needBreak', 'Only after a break (off for 24-h markets)')}</span></label>${pnum('windowSec', 'Entry window (s)', '5', '1')}${pnum('maxHoldSec', 'Longest hold (s)', '1', '1')}</div>
<div class="rs-h">TICKS</div>
<div class="rs-grid2">${pnum('tickSize', 'Tick size (gold 0.1)', '0.01', '0')}${pnum('triggerTicks', 'Travel to enter', '1', '1')}${pnum('cutTicks', 'Cut against (loss)', '1', '1')}${pnum('addTicks', 'Add every', '1', '1')}${pnum('maxAdds', 'Adds at most', '1', '0')}${pnum('giveTicks', 'Exit on … back from the best', '1', '1')}<label class="rs-row"><span>${pchk('beAfterAdd', 'Stop to the average after an add')}</span></label><label class="rs-row"><span>${pchk('flip', 'Flip once after a cut')}</span></label></div>
<div class="rs-h">$ RESULTS</div>
<div class="rs-grid2">${snum('pointValue', '$ per point per contract (MGC 10 · GC 100)', '1')}${snum('contracts', 'Contracts per fill', '1')}${snum('costPerFill', 'Costs per contract and fill, round turn ($)', '0.5')}</div>
<div class="rs-h">DISPLAY</div>
<div class="rs-row rs-chips">${chk('showLevels', 'Reopen + trigger levels')}${chk('showTrades', 'Fills and exits')}${chk('showChecklist', 'Rules checker')}${col('upColor', 'Long')}${col('dnColor', 'Short')}${col('refColor', 'Reopen')}</div>
<div class="rs-row"><button type="button" data-open-scan="reopen-scalp-scan">🔎 Scan many markets</button></div>
${perfPanelSettingsHtml('reopen-scalp')}
${
  res && c
    ? `<div class="rs-h">NOW</div>${checklist(c)
        .map((l) => `<div class="${l.ok ? 'rs-pass' : 'rs-muted'}">${l.ok ? '●' : '○'} ${esc(l.t)}</div>`)
        .join('')}
<div class="rs-h">RESULTS · loaded history (${res.sessions.length} reopens, ${S.sz.contracts} × $${S.sz.pointValue} per point, after costs)</div>${table}
<div class="rs-note">${st ? `${st.sessions - st.traded} reopens without ${P.triggerTicks} ticks of travel in the window. ` : ''}His record is 21 days of one discretionary trader who sized up by feel; a rule can't copy his reading of “explosive”. 1-second history usually reaches back only about 12 hours, so a chart rarely holds more than one reopen at that resolution.</div>
${recent ? `<table class="rs-t"><tr><th>Day</th><th>Reopen</th><th>Candle range (ticks)</th><th>Legs</th><th>Ticks</th><th>$</th></tr>${recent}</table>` : '<div class="rs-note">No reopen on the loaded history yet.</div>'}`
    : `<div class="rs-note">${S.on ? 'Connect a chart to run the model.' : 'Tick “Show on the chart” to run the model on the current chart.'}</div>`
}
<div class="rs-note">Claims: ${esc(RS_CLAIM.text)}. The firm itself calls it abnormal and high-risk: a misclick or a few seconds' lapse can undo it. Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const INT_P = new Set<keyof RsParams>(['breakMin', 'triggerTicks', 'cutTicks', 'addTicks', 'maxAdds', 'giveTicks', 'windowSec', 'maxHoldSec']);
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const k = el.dataset.rs;
    if (!k) return;
    const R = S as unknown as Record<string, unknown>;
    if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof RsParams;
      const O = S.p as unknown as Record<string, unknown>;
      if (el instanceof HTMLInputElement && el.type === 'checkbox') O[pk] = el.checked;
      else if (pk === 'tz') {
        if (!tzOk(el.value.trim())) return;
        O[pk] = el.value.trim();
      } else {
        const v = Number(el.value);
        if (!Number.isFinite(v) || v < 0) return;
        if (pk === 'tickSize' && v <= 0) return;
        O[pk] = INT_P.has(pk) ? Math.max(pk === 'maxAdds' || pk === 'breakMin' ? 0 : 1, Math.floor(v)) : v;
      }
    } else if (k === 'h.openMin') {
      const v = Number(el.value);
      if (!Number.isFinite(v) || v < 0 || v >= 24) return;
      S.p.openMin = Math.round(v * 60);
    } else if (k.startsWith('sz.')) {
      const v = Number(el.value);
      if (!Number.isFinite(v) || v < 0) return;
      const sk = k.slice(3) as keyof RsSizing;
      S.sz[sk] = sk === 'contracts' ? Math.max(1, Math.floor(v)) : v;
    } else if (el instanceof HTMLInputElement && el.type === 'checkbox') R[k] = el.checked;
    else R[k] = el.value;
    changed();
  };
  let btn: HTMLButtonElement | null = null;
  const changed = () => {
    save();
    cache = undefined;
    btn?.classList.toggle('rs-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('rs-style')) {
    const stl = document.createElement('style');
    stl.id = 'rs-style';
    stl.textContent = `.rs-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:400px;max-width:760px}
.rs-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.rs-row input[type=number]{width:80px}
.rs-chips{justify-content:flex-start;gap:4px 12px}
.rs-chips input[type=color]{width:34px;height:20px;padding:0;border:0;background:none;cursor:pointer;vertical-align:middle}
.rs-grid2{display:grid;grid-template-columns:1fr 1fr;gap:4px 16px}
.rs-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.rs-note,.rs-muted{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.rs-pass{color:#d1d4dc;font-size:11px}
.rs-t{border-collapse:collapse;width:100%;font-size:11px}
.rs-t th,.rs-t td{padding:2px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.rs-t th:first-child,.rs-t td:first-child{text-align:left}
.rs-up{color:#26a69a}.rs-dn{color:#ef5350}
.rs-on{background:#2962ff !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'reopen-scalp',
        title: 'Reopen Scalp — gold · 18:00 New York reopen · tick travel · add · flip · exit all',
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
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'reopen-scalp' } }));
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="reopenScalpBtn" title="Gold 18:00 NY reopen scalp (1s chart). Right-click: settings."><span>🔔</span>Reopen Scalp</button></div>' +
      '<div class="rcap">Reopen Scalp</div>';
    pane.append(group);
    btn = group.querySelector('#reopenScalpBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('rs-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('rs-on', S.on);
  }
  registerPerfPanel('reopen-scalp', { label: 'Reopen Scalp', defPos: 'Bottom Left', redraw: () => (app.dirty = true) });
  registerChartLayer('reopen-scalp', {
    label: 'Reopen Scalp',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('rs-on');
      app.dirty = true;
      render();
    },
  });
  onSettingsChanged(KEY, () => {
    Object.assign(S, loadReopenScalpUi());
    cache = undefined;
    btn?.classList.toggle('rs-on', S.on);
    app.dirty = true;
    render();
  });
}
