/**
 * DOL Model on the chart: Indicators & Strategies → DOL Model. Engine: src/indicators/dolModel.ts.
 *
 * The NY AM "draw on liquidity" model (from a trader's video, NQ with ES as the correlated pair):
 *  - DOL candidates with labels (NWOG, Data H/L, EQH/EQL, HTF FVG, Asia/London H/L, BSL/SSL, LRL) and their scores;
 *    the chosen DOL highlighted, high-resistance liquidity (behind a respected HTF FVG) dashed.
 *  - HTF FVGs (15m … daily) marked fresh / tested / respected / IFVG (disrespected).
 *  - Key opens (midnight, 6:00, 8:30, 9:30 NY), the premium / discount range with 0.5, each setup's entry / stop /
 *    target with R:R and a stage label; a rules checker (published to the alerts) and the shared performance panel.
 *  - SMT with the correlated market (ES for NQ, ETH for BTC, …): fetched from the chart's feed; unavailable when that
 *    feed has no history for it (shown as such — the model then runs without SMT).
 * Alerts: "DOL Model · SYM · BUY @ … · SL … · TP …". Signals only, no orders.
 */
import type { OrderflowApp } from '../app';
import { PriceGrid, type FootprintBar } from '../core/types';
import { fetchHistoryBars, hasHistory } from '../feeds/history';
import { autoRowSize, createFeed, normalizeSymbol } from '../feeds/registry';
import { DOL_DEFAULTS, dolPeerSymbol, fmtMin, fvgStateAt, runDolModel, tfName, type DmBar, type DolCandidate, type DolParams, type DolResult, type DolTrade } from '../indicators/dolModel';
import { perfStats } from '../indicators/perfStats';
import { publishRules, signalLine } from '../notify/rules';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { LABEL_BG, LABEL_FONT, spreadVertically } from './labelBoard';
import { checklistTop, dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { onSettingsChanged } from './settingsBus';
import { panelPos } from './panelDrag';

const KEY = 'trademax.dolModel.v1';
export interface DolModelUi {
  on: boolean;
  p: DolParams;
  /** SMT peer symbol on the chart's feed ('' = automatic pair). */
  peer: string;
  showCandidates: boolean;
  /** Candidate lines drawn (best scores first). */
  maxCandidates: number;
  showFvgs: boolean;
  /** Smallest HTF FVG timeframe drawn, minutes. */
  fvgMinTfShow: number;
  showOpens: boolean;
  showSessions: boolean;
  showRange: boolean;
  showChecklist: boolean;
  alerts: boolean;
  winColor: string;
  lossColor: string;
  dolColor: string;
  bullFvgColor: string;
  bearFvgColor: string;
}
const DEF: DolModelUi = {
  on: false,
  p: { ...DOL_DEFAULTS },
  peer: '',
  showCandidates: true,
  maxCandidates: 8,
  showFvgs: true,
  fvgMinTfShow: 60,
  showOpens: true,
  showSessions: true,
  showRange: true,
  showChecklist: true,
  alerts: true,
  winColor: '#089981',
  lossColor: '#f23645',
  dolColor: '#f5c542',
  bullFvgColor: '#26a69a',
  bearFvgColor: '#ef5350',
};
/** What the video claims (shown next to the measured results). */
export const DOL_CLAIM = '60–70 % win · R:R 3–8';

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0x888888;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const hhmm = (s: string): number | undefined => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return undefined;
  const v = Number(m[1]) * 60 + Number(m[2]);
  return v >= 0 && v < 1440 ? v : undefined;
};
const OPEN_COLOR = '#9c8cff';
/** Longs buy in discount, shorts sell in premium (price, or time: beyond the midnight / 6:00 / 8:30 opens). */
const zoneText = (t: Pick<DolTrade, 'dir' | 'discount'>, long = false): string =>
  t.discount === 'time'
    ? t.dir === 1
      ? `time discount${long ? ' (below the key opens)' : ''}`
      : `time premium${long ? ' (above the key opens)' : ''}`
    : t.dir === 1
      ? `discount${long ? ' (≤ 0.5)' : ''}`
      : `premium${long ? ' (≥ 0.5)' : ''}`;
const SESSION_COLOR = '#b0bec5';

export function loadDolModelUi(): DolModelUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<DolModelUi>;
    const s: DolModelUi = { ...DEF, ...raw, p: { ...DOL_DEFAULTS, ...(raw.p ?? {}) } };
    if (s.p.stopMode !== 'manip') s.p.stopMode = 'fvg';
    if (s.p.targetMode !== 'fvg') s.p.targetMode = 'dol';
    if (s.p.smt !== 'off' && s.p.smt !== 'require') s.p.smt = 'bonus';
    if (!Array.isArray(s.p.htfTfs)) s.p.htfTfs = [...DOL_DEFAULTS.htfTfs];
    if (typeof s.peer !== 'string') s.peer = '';
    return s;
  } catch {
    return { ...DEF, p: { ...DOL_DEFAULTS } };
  }
}

interface EndLabel {
  y: number;
  text: string;
  color: string;
}

export function mountDolModel(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: DolModelUi = loadDolModelUi();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const decimals = () => Math.max(0, Math.min(8, -Math.floor(Math.log10(app.grid?.rowSize || 0.01))));
  const toDm = (b: FootprintBar): DmBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close });

  // ── SMT peer: the correlated market's candles from the chart's feed (refreshed once per chart bar) ──
  let peer: { key: string; bars: DmBar[]; lastTry: number; inflight: boolean; error?: string; symbol?: string; ac?: AbortController } = { key: '', bars: [], lastTry: 0, inflight: false };
  const peerSymbol = () => (S.peer.trim() ? S.peer.trim().toUpperCase() : dolPeerSymbol(app.feed?.symbol ?? ''));
  const peerBars = (count: number, lastClosed: number): DmBar[] | undefined => {
    if (S.p.smt === 'off') return undefined;
    const kind = app.feed?.feedKind;
    const sym = peerSymbol();
    if (!kind || !sym) {
      if (peer.key !== '') peer.ac?.abort();
      peer = { key: '', bars: [], lastTry: 0, inflight: false, error: !sym ? 'no correlated market known for this symbol — set one' : 'unknown chart feed' };
      return undefined;
    }
    const tf = app.cfg.timeframeMs;
    const key = `${kind}|${sym}|${tf}`;
    if (peer.key !== key) {
      peer.ac?.abort();
      peer = { key, bars: [], lastTry: 0, inflight: false, symbol: sym };
    }
    const stale = !peer.bars.length || peer.bars[peer.bars.length - 1].t < lastClosed;
    const now = Date.now();
    if (stale && !peer.inflight && now - peer.lastTry > (peer.error ? 60_000 : 15_000)) {
      peer.inflight = true;
      peer.lastTry = now;
      const ac = new AbortController();
      peer.ac = ac;
      const cur = peer;
      void (async () => {
        try {
          const feed = createFeed(kind, sym);
          if (!feed) throw new Error(`${sym} is not available on this feed`);
          if (!hasHistory(feed)) throw new Error(`this feed has no candle history for ${sym}`);
          const grid = new PriceGrid(autoRowSize(kind, normalizeSymbol(kind, sym)));
          const hist = await fetchHistoryBars(feed, tf, grid, Math.min(5000, count), ac.signal);
          if (!hist.length) throw new Error(`no ${sym} history on this feed / timeframe`);
          cur.bars = hist.map(toDm);
          cur.error = undefined;
        } catch (e) {
          if (!ac.signal.aborted) cur.error = e instanceof Error ? e.message : String(e);
        } finally {
          cur.inflight = false;
          cache = undefined;
          app.dirty = true;
        }
      })();
    }
    return peer.bars.length ? peer.bars : undefined;
  };
  const smtText = (r: DolResult | undefined) => {
    if (S.p.smt === 'off') return 'SMT off';
    const sym = peer.symbol ?? peerSymbol();
    if (peer.bars.length && r?.smt === 'ok') return `SMT vs ${sym}: on (${peer.bars.length} bars)${S.p.smt === 'require' ? ' · required' : ' · bonus'}`;
    if (peer.inflight) return `SMT vs ${sym ?? '?'}: loading…`;
    return `SMT unavailable${peer.error ? ` — ${peer.error}` : ''}${S.p.smt === 'require' ? ' · no trades while required' : ''}`;
  };

  // ── Engine: rerun when a bar closes ──
  let cache: { key: string; bars: FootprintBar[]; res: DolResult; closed: number } | undefined;
  let alerted: Set<string> | undefined;
  const result = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    if (all.length < 40) return undefined;
    const closed = all.length - 1;
    const lastClosed = all[closed - 1].start;
    const pb = peerBars(closed, lastClosed);
    const key = `${JSON.stringify(S.p)}|${app.feed?.symbol ?? ''}|${closed}|${all[0].start}|${lastClosed}|${all[closed - 1].close}|${pb?.length ?? 0}|${pb?.[pb.length - 1]?.t ?? 0}`;
    if (cache?.key === key) return cache;
    const firstRun = !cache;
    const res = runDolModel(all.slice(0, closed).map(toDm), S.p, { peer: pb });
    cache = { key, bars: all, res, closed };
    fireAlerts(res.trades, all, closed);
    if (firstRun) queueMicrotask(render);
    else scheduleRender();
    return cache;
  };
  /** A new entry on the bar that just closed (live only); the first run only records the history on screen. */
  const fireAlerts = (trades: DolTrade[], bars: FootprintBar[], closed: number) => {
    const first = !alerted;
    alerted ??= new Set();
    for (const t of trades) {
      const id = `${bars[t.i].start}|${t.dir}|${t.entry}`;
      if (alerted.has(id)) continue;
      alerted.add(id);
      if (first || !S.alerts || app.replaying || app.status.state !== 'live' || t.i < closed - 2) continue;
      app.pushEvent({
        ts: Date.now(),
        level: 'signal',
        text: signalLine('DOL Model', app.feed?.symbol ?? '', t.dir, t.entry, t.stop0, t.target, `→ ${t.dol} · 1:${t.rr.toFixed(1)} · ${t.manip}${t.smt ? ' · SMT' : ''}`),
      });
    }
  };

  /** The DOL in play: today's session pick when it was confident, else the live pick. */
  const activePick = (res: DolResult) => {
    const d = res.days[res.days.length - 1];
    if (d?.pick?.confident) return { pick: d.pick, from: 'session' as const };
    return res.now ? { pick: res.now, from: 'now' as const } : undefined;
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.on || tr.priceBased) return;
    const c = result();
    if (!c) return;
    draw(g, tr, c);
    drawChecker(g, tr, c.res);
    const closedTrades = c.res.trades.filter((t) => t.outcome !== 'open');
    drawPerfPanel(g, tr, 'dol-model', 'DOL MODEL', perfStats(closedTrades.map((t) => ({ dir: t.dir, r: t.r, win: t.outcome === 'be' ? undefined : t.r > 0 }))), {
      dir: { bars: app.fp?.bars, t: c.bars, trades: () => c.res.trades.map((x) => dirTrade(x.dir, x.i, x.entry, x.stop0, x.target, x.outcome === 'open' ? undefined : x.iExit, x.outcome === 'flat')) },
      visible: () => S.on,
      empty: 'No closed DOL setup on this history',
      extra: [['CLAIMED', DOL_CLAIM]],
    });
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, c: NonNullable<typeof cache>) => {
    const { bars, res } = c;
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const right = tr.plotRight;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const li = bars.length - 1;
    const xOf = (i: number) => tr.tsToX(bars[Math.min(i, li)].start);
    const xT = (t: number) => tr.tsToX(t);
    const endX = Math.min(right - 2, xOf(li) + half + 2);
    if (endX < 0) return;
    const d = decimals();
    const fmt = (p: number) => (tr.fmtPrice ? tr.fmtPrice(p) : p.toFixed(d));
    const labels: EndLabel[] = [];
    const inView = (p: number) => {
      const y = tr.pToY(p);
      return y >= top - 1 && y <= bottom + 1;
    };
    const tag = (name: string, price: number, color: string) => {
      if (Number.isFinite(price) && inView(price)) labels.push({ y: tr.pToY(price), text: `${name} ${fmt(price)}`, color });
    };
    const hline = (x0: number, price: number, color: string, width: number, dash: number[]) => {
      const y = Math.round(tr.pToY(price)) + 0.5;
      if (y < top - 2 || y > bottom + 2) return;
      g.strokeStyle = color;
      g.lineWidth = width;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(Math.max(-2, x0), y);
      g.lineTo(endX, y);
      g.stroke();
      g.setLineDash([]);
    };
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
    g.save();
    g.beginPath();
    g.rect(0, top, right, bottom - top);
    g.clip();
    const lastI = c.closed - 1;
    const today = res.days[res.days.length - 1];

    // ── HTF FVGs: fresh / tested / respected / IFVG ──
    if (S.showFvgs) {
      g.font = LABEL_FONT;
      for (const f of res.fvgs) {
        if (f.tf < S.fvgMinTfShow) continue;
        const yT = tr.pToY(f.top);
        const yB = tr.pToY(f.bot);
        if (yB < top || yT > bottom) continue;
        const st = fvgStateAt(f, lastI);
        const x0 = Math.max(-2, xT(f.t0));
        const x1 = st === 'ifvg' ? xOf(f.iDisr) + half : endX;
        if (x1 < 0 || x0 > right) continue;
        const col = st === 'ifvg' ? '#b388ff' : f.dir === 1 ? S.bullFvgColor : S.bearFvgColor;
        g.fillStyle = rgba(col, st === 'fresh' ? 0.14 : st === 'respected' ? 0.12 : 0.07);
        g.fillRect(x0, yT, x1 - x0, yB - yT);
        g.strokeStyle = rgba(col, st === 'respected' ? 0.85 : 0.45);
        g.lineWidth = 1;
        g.setLineDash(st === 'tested' ? [3, 3] : st === 'ifvg' ? [1, 3] : []);
        g.strokeRect(x0 + 0.5, yT + 0.5, x1 - x0 - 1, yB - yT);
        g.setLineDash([]);
        const txt = `${tfName(f.tf)} ${st === 'ifvg' ? 'IFVG (disrespected)' : `FVG${st === 'respected' ? ' · respected' : st === 'tested' ? ' · tested' : ''}`}`;
        g.fillStyle = rgba(col, 0.95);
        g.textBaseline = 'top';
        if (yB - yT >= 9) g.fillText(txt, Math.max(4, x0 + 3), yT + 1);
      }
    }

    // ── Premium / discount of the model's range (today's last trade, else the live leg) ──
    if (S.showRange) {
      const lastTrade = res.trades[res.trades.length - 1];
      const rng = lastTrade && lastTrade.day === today?.day ? { from: lastTrade.rangeLo, to: lastTrade.rangeHi, iFrom: lastTrade.iManip, dir: lastTrade.dir } : today?.range;
      if (rng && Number.isFinite(rng.from) && Number.isFinite(rng.to) && rng.from !== rng.to) {
        const x0 = xOf(rng.iFrom);
        const eq = (rng.from + rng.to) / 2;
        const yF = tr.pToY(rng.from);
        const yE = tr.pToY(eq);
        const yTo = tr.pToY(rng.to);
        // From the manipulation extreme to 0.5 is where the model buys (longs) / sells (shorts).
        g.fillStyle = rgba(S.winColor, 0.06);
        g.fillRect(x0, Math.min(yF, yE), endX - x0, Math.abs(yE - yF));
        g.fillStyle = rgba(S.lossColor, 0.06);
        g.fillRect(x0, Math.min(yE, yTo), endX - x0, Math.abs(yTo - yE));
        hline(x0, eq, 'rgba(209,212,220,.75)', 1, [5, 4]);
        hline(x0, rng.from, 'rgba(209,212,220,.35)', 1, []);
        hline(x0, rng.to, 'rgba(209,212,220,.35)', 1, []);
        g.font = LABEL_FONT;
        g.textBaseline = 'middle';
        g.fillStyle = rgba(S.winColor, 0.9);
        g.fillText(rng.dir === 1 ? 'Discount' : 'Premium', x0 + 4, (yF + yE) / 2);
        g.fillStyle = rgba(S.lossColor, 0.9);
        g.fillText(rng.dir === 1 ? 'Premium' : 'Discount', x0 + 4, (yE + yTo) / 2);
        tag('EQ 0.5', eq, '#d1d4dc');
      }
    }

    // ── Key opens and session levels (today) ──
    if (today) {
      if (S.showOpens)
        for (const o of today.opens) {
          hline(xOf(o.i), o.price, rgba(OPEN_COLOR, 0.75), 1, [2, 3]);
          tag(o.name === 'Midnight' ? 'Midnight open' : `${o.name} open`, o.price, OPEN_COLOR);
        }
      if (S.showSessions)
        for (const [s, nm] of [
          [today.asia, 'Asia'],
          [today.london, 'London'],
          [today.data, 'Data'],
        ] as const) {
          if (!s) continue;
          hline(xOf(s.i0), s.h, rgba(SESSION_COLOR, 0.45), 1, [6, 4]);
          hline(xOf(s.i0), s.l, rgba(SESSION_COLOR, 0.45), 1, [6, 4]);
          tag(`${nm} H`, s.h, SESSION_COLOR);
          tag(`${nm} L`, s.l, SESSION_COLOR);
        }
    }

    // ── DOL candidates and the chosen DOL ──
    const ap = activePick(res);
    if (S.showCandidates && ap) {
      const best = ap.pick.confident ? ap.pick.best : undefined;
      const list = ap.pick.list.slice(0, Math.max(0, S.maxCandidates));
      if (best && !list.includes(best)) list.push(best);
      for (const cd of list) {
        const isBest = cd === best;
        const base = cd.hrl ? '#78909c' : cd.side === 1 ? S.winColor : S.lossColor;
        hline(xT(cd.t0), cd.price, isBest ? S.dolColor : rgba(base, 0.55), isBest ? 2 : 1, isBest ? [] : cd.hrl ? [2, 4] : [8, 4]);
        tag(`${isBest ? '★ DOL · ' : ''}${cd.label}${cd.hrl ? ' · HRL' : ''} · score ${cd.score}`, cd.price, isBest ? S.dolColor : base);
      }
    }

    // ── Setups: entry → target (green), entry → stop (red), entry FVG, manipulation marker, BE ──
    for (const t of res.trades) {
      if (dirFlipped('dol-model')) break;
      const x0 = xOf(t.i);
      const open = t.outcome === 'open';
      const x1 = Math.max(x0 + 6 * half, open ? endX : xOf(t.iExit) + half);
      if (x1 < 0 || x0 > right) continue;
      const yE = tr.pToY(t.entry);
      const yT = tr.pToY(t.target);
      const yS = tr.pToY(t.stop0);
      g.fillStyle = rgba(S.winColor, t.outcome === 'win' ? 0.22 : open ? 0.2 : 0.08);
      g.fillRect(x0, Math.min(yE, yT), x1 - x0, Math.abs(yT - yE));
      g.fillStyle = rgba(S.lossColor, t.outcome === 'loss' ? 0.22 : open ? 0.2 : 0.08);
      g.fillRect(x0, Math.min(yE, yS), x1 - x0, Math.abs(yS - yE));
      g.lineWidth = 1;
      g.strokeStyle = rgba(S.winColor, open ? 0.9 : 0.5);
      g.strokeRect(x0 + 0.5, Math.min(yE, yT) + 0.5, x1 - x0 - 1, Math.abs(yT - yE));
      g.strokeStyle = rgba(S.lossColor, open ? 0.9 : 0.5);
      g.strokeRect(x0 + 0.5, Math.min(yE, yS) + 0.5, x1 - x0 - 1, Math.abs(yS - yE));
      const xa = xOf(t.iArm) - half;
      g.strokeStyle = 'rgba(209,212,220,.5)';
      g.setLineDash([2, 2]);
      g.strokeRect(xa, tr.pToY(t.fvgTop), Math.max(4, x0 - xa), tr.pToY(t.fvgBot) - tr.pToY(t.fvgTop));
      g.setLineDash([]);
      const xm = xOf(t.iManip);
      const ym = tr.pToY(t.rangeLo);
      const s = t.dir === 1 ? 1 : -1;
      g.fillStyle = S.dolColor;
      g.beginPath();
      g.moveTo(xm, ym + 4 * s);
      g.lineTo(xm - 4, ym + 11 * s);
      g.lineTo(xm + 4, ym + 11 * s);
      g.fill();
      if (t.beMoved) {
        g.strokeStyle = 'rgba(209,212,220,.8)';
        g.setLineDash([4, 2]);
        g.beginPath();
        g.moveTo(x0, Math.round(yE) + 0.5);
        g.lineTo(x1, Math.round(yE) + 0.5);
        g.stroke();
        g.setLineDash([]);
      }
      const out = t.outcome === 'win' ? ' ✓' : t.outcome === 'loss' ? ' ✕' : t.outcome === 'be' ? ' BE' : t.outcome === 'flat' ? ` flat ${t.r >= 0 ? '+' : ''}${t.r.toFixed(1)}R` : '';
      // Beside the stop (next to the entry): the DOL target is often far off-screen.
      pill(x0, t.dir === 1 ? Math.max(yE, yS) + 2 : Math.min(yE, yS) - 14, `DOL ${t.dir === 1 ? '▲' : '▼'} → ${t.dol} 1:${t.rr.toFixed(1)}${t.smt ? ' · SMT' : ''}${out}`, t.outcome === 'loss' ? S.lossColor : S.winColor);
      if (open) {
        tag('DOL TP', t.target, S.winColor);
        tag('DOL entry', t.entry, '#e6eaf2');
        tag(t.beMoved ? 'DOL SL (BE)' : 'DOL SL', t.stop, S.lossColor);
      }
    }

    // ── Stage badge ──
    {
      const warn = !!res.tfWarning;
      const txt = `DOL MODEL · ${res.tfWarning ?? res.stage}`;
      g.font = '600 11px Inter, system-ui, sans-serif';
      const w = Math.min(right - 8, g.measureText(txt).width + 16);
      const { x, y } = panelPos('dolModelMount:stage', Math.max(4, right / 2 - w / 2), top + 6, w, 18);
      g.fillStyle = 'rgba(19,23,34,.88)';
      g.beginPath();
      g.roundRect?.(x, y, w, 18, 9);
      g.fill();
      g.strokeStyle = warn ? '#f5a623' : S.dolColor;
      g.lineWidth = 1;
      g.stroke();
      g.fillStyle = warn ? '#f5a623' : S.dolColor;
      g.textBaseline = 'middle';
      g.fillText(txt, x + 8, y + 9.5, w - 16);
      tr.labels?.reserve({ x, y, w, h: 18 });
    }
    g.restore();

    // ── End-of-line labels, stacked ──
    if (!labels.length) return;
    g.save();
    g.font = LABEL_FONT;
    const H = 14;
    labels.sort((a, b) => a.y - b.y);
    const ys = spreadVertically(
      labels.map((l) => l.y),
      H,
      top,
      bottom,
    );
    const widest = labels.reduce((m, l) => Math.max(m, g.measureText(l.text).width), 0) + 10;
    const lx = Math.max(4, Math.min(endX + 6, right - widest - 2));
    labels.forEach((l, k) => {
      const y = ys[k];
      const w = g.measureText(l.text).width + 10;
      if (Math.abs(y - l.y) > 1.5 || lx < endX) {
        g.strokeStyle = rgba(l.color, 0.7);
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(Math.min(endX, lx), l.y);
        g.lineTo(lx, y);
        g.stroke();
      }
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

  /** Checklist lines: where the model stands now. */
  const checklist = (res: DolResult): Array<{ t: string; ok: boolean }> => {
    const out: Array<{ t: string; ok: boolean }> = [];
    const today = res.days[res.days.length - 1];
    const ap = activePick(res);
    const pk = ap?.pick;
    const d = decimals();
    out.push({
      t: pk?.confident && pk.best ? `DOL${ap!.from === 'now' ? ' (live)' : ''}: ${pk.best.label} ${pk.best.side === 1 ? 'above' : 'below'} at ${pk.best.price.toFixed(d)} · ${pk.why}` : `No confident DOL — ${pk?.why ?? '…'} → no trade`,
      ok: !!pk?.confident,
    });
    const lt = res.trades[res.trades.length - 1];
    if (lt && lt.day === today?.day) {
      out.push({ t: `Manipulation into ${lt.manip}${lt.smt === true ? ' · SMT ✓' : lt.smt === false ? ' · no SMT' : ''} → IFVG`, ok: true });
      out.push({ t: `First FVG (${tfName(lt.fvgTf)}) in ${zoneText(lt, true)}`, ok: true });
      out.push({ t: `Entry ${lt.entry.toFixed(d)} · SL ${lt.stop0.toFixed(d)} · TP ${lt.target.toFixed(d)} · 1:${lt.rr.toFixed(1)}${lt.beMoved ? ' · stop at BE' : ''}`, ok: lt.outcome === 'open' || lt.outcome === 'win' });
    }
    out.push({ t: `Stage: ${res.stage}`, ok: /In trade|✓/.test(res.stage) });
    out.push({ t: `Window ${fmtMin(S.p.amStart)}–${fmtMin(S.p.amEnd)} NY · max ${S.p.maxTrades} trades · ${smtText(res)}`, ok: res.smt === 'ok' || S.p.smt === 'off' });
    if (res.tfWarning) out.push({ t: res.tfWarning, ok: false });
    return out;
  };

  /** Rules checker (top right, stacked with the other checklists). */
  const drawChecker = (g: CanvasRenderingContext2D, tr: ChartTransform, res: DolResult) => {
    if (!S.showChecklist) return;
    const head = 'DOL MODEL · NY AM draw on liquidity';
    const lines = checklist(res).map((l) => ({ t: `${l.ok ? '●' : '○'} ${l.t}`, ok: l.ok }));
    publishRules(
      'DOL Model',
      head,
      lines.map((l) => l.t),
    ); // the rules go with the Telegram / WhatsApp alerts
    g.save();
    g.font = '11px Inter, system-ui, sans-serif';
    const w = Math.min(560, Math.max(g.measureText(head).width + 6, ...lines.map((l) => g.measureText(l.t).width)) + 18);
    const h = (lines.length + 1) * 14 + 10;
    const { x, y } = panelPos('dolModelMount:checker', Math.max(4, tr.plotRight - w - 8), checklistTop(g.canvas, tr.priceTop ?? 0, h), w, h);
    g.fillStyle = 'rgba(19,23,34,.86)';
    g.beginPath();
    g.roundRect?.(x, y, w, h, 6);
    g.fill();
    g.font = '600 11px Inter, system-ui, sans-serif';
    g.fillStyle = S.dolColor;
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
    const pchk = (k: keyof DolParams, label: string) => `<label><input type="checkbox" data-dol="p.${k}" ${P[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const pnum = (k: keyof DolParams, label: string, step: string, min: string, title = '') =>
      `<label class="dol-row"${title ? ` title="${esc(title)}"` : ''}><span>${esc(label)}</span><input type="number" step="${step}" min="${min}" data-dol="p.${k}" value="${P[k]}"></label>`;
    const ptime = (k: 'amStart' | 'amEnd' | 'flatMin', label: string) => `<label class="dol-row"><span>${esc(label)}</span><input type="text" data-dol="p.${k}" value="${fmtMin(P[k])}"></label>`;
    const psel = (k: keyof DolParams, label: string, opts: Array<[string, string]>) =>
      `<label class="dol-row"><span>${esc(label)}</span><select data-dol="p.${k}">${opts.map(([v, l]) => `<option value="${v}" ${String(P[k]) === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
    const chk = (k: keyof DolModelUi, label: string) => `<label><input type="checkbox" data-dol="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const num = (k: keyof DolModelUi, label: string, step: string, min: string) => `<label class="dol-row"><span>${esc(label)}</span><input type="number" step="${step}" min="${min}" data-dol="${k}" value="${S[k]}"></label>`;
    const col = (k: keyof DolModelUi, label: string) => `<label>${esc(label)} <input type="color" data-dol="${k}" value="${esc(String(S[k]))}"></label>`;
    const d = decimals();
    const fR = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}R`;
    const closed = (res?.trades ?? []).filter((t) => t.outcome !== 'open');
    const nT = closed.length;
    const wins = closed.filter((t) => t.outcome === 'win').length;
    const bes = closed.filter((t) => t.outcome === 'be').length;
    const net = closed.reduce((a, t) => a + t.r, 0);
    const avgRR = nT ? closed.reduce((a, t) => a + t.rr, 0) / nT : NaN;
    const sessions = (res?.days ?? []).filter((x) => x.iS !== undefined);
    const confident = sessions.filter((x) => x.pick?.confident).length;
    const resultsTable = `<table class="dol-t"><tr><th>Sessions</th><th>Confident DOL</th><th>Trades</th><th>Win</th><th>BE</th><th>Avg R</th><th>Net R</th><th>Avg R:R</th><th>Claimed</th></tr><tr><td>${sessions.length}</td><td>${confident}</td><td>${nT}</td><td>${nT ? `${((wins / nT) * 100).toFixed(0)}%` : '–'}</td><td>${bes}</td><td>${nT ? fR(net / nT) : '–'}</td><td class="${net >= 0 ? 'dol-up' : 'dol-dn'}">${nT ? fR(net) : '–'}</td><td>${nT ? `1:${avgRR.toFixed(1)}` : '–'}</td><td class="dol-muted">${DOL_CLAIM}</td></tr></table>`;
    const recent = (res?.trades ?? [])
      .slice(-12)
      .reverse()
      .map(
        (t) =>
          `<tr><td>${esc(t.day)}</td><td class="${t.dir === 1 ? 'dol-up' : 'dol-dn'}">${t.dir === 1 ? 'Long' : 'Short'}</td><td>${t.entry.toFixed(d)}</td><td>${t.stop0.toFixed(d)}</td><td>${t.target.toFixed(d)}</td><td>1:${t.rr.toFixed(1)}</td><td class="${t.outcome === 'win' ? 'dol-up' : t.outcome === 'loss' ? 'dol-dn' : ''}">${t.outcome === 'open' ? 'Open' : t.outcome === 'be' ? 'BE' : fR(t.r)}</td><td class="dol-muted">${esc(`→ ${t.dol} · ${t.manip}${t.smt === true ? ' · SMT' : ''} · ${tfName(t.fvgTf)} FVG · ${zoneText(t)}`)}</td></tr>`,
      )
      .join('');
    const cands = (res ? (activePick(res)?.pick.list ?? []) : [])
      .slice(0, 10)
      .map((cd: DolCandidate) => `<tr><td>${esc(cd.label)}</td><td>${cd.side === 1 ? 'above' : 'below'}</td><td>${cd.price.toFixed(d)}</td><td>${cd.score}</td><td class="dol-muted">${cd.hrl ? 'HRL — behind a respected HTF FVG, not targeted' : cd.lrl ? 'LRL — stepped swings into the gap' : ''}</td></tr>`)
      .join('');
    const html = `<div class="dol-win">
<div class="dol-row"><label><input type="checkbox" data-dol="on" ${S.on ? 'checked' : ''}> Show on the chart</label>${chk('alerts', 'Alerts')}</div>
<div class="dol-note">NY AM draw-on-liquidity model. <b>1</b> Find the DOL first — no confident DOL, no trade. <b>2</b> Trade only toward it: the open manipulates into a key level / HTF FVG, the manipulation leg's FVG inverts (IFVG), then the first FVG on the distribution leg is bought in discount (≤ 0.5 of manipulation low → high, or below the midnight / 6:00 / 8:30 opens). Stop below, target the DOL, breakeven once the internal high is taken. Mirrored for shorts. Built for 15s–3m NQ / ES charts.</div>
<div class="dol-h">SESSION &amp; ENTRY</div>
<div class="dol-grid2">${ptime('amStart', 'Entries from (NY)')}${ptime('amEnd', 'Entries until (NY)')}${ptime('flatMin', 'Flat at (NY)')}${pnum('maxTrades', 'Max trades per session', '1', '1')}${psel('stopMode', 'Stop', [
      ['fvg', 'Below the first FVG'],
      ['manip', 'Below the manipulation'],
    ])}${pnum('stopBufAtr', 'Stop buffer (× ATR)', '0.05', '0')}${psel('targetMode', 'Target', [
      ['dol', 'The DOL'],
      ['fvg', 'First unmitigated HTF FVG on the way'],
    ])}${pnum('minRR', 'Min R:R', '0.5', '0')}${pnum('wickMin', 'Manipulation wick (share, 0 = off)', '0.05', '0')}${pnum('legLook', 'Manipulation leg look-back (bars)', '1', '3')}${pnum('entryMaxTf', 'Highest entry TF for the first FVG (min)', '1', '1')}</div>
<div class="dol-row dol-chips">${pchk('needManip', 'Manipulation must tap a key level / HTF FVG')}${pchk('timeDiscount', 'Time discount counts')}${pchk('beOnInternal', 'Breakeven when the internal high is taken')}</div>
<div class="dol-h">DRAW ON LIQUIDITY</div>
<div class="dol-row dol-chips">${pchk('useNwog', 'NWOG')}${pchk('useData', 'Data H/L (8:30)')}${pchk('useEq', 'EQH / EQL')}${pchk('useFvg', 'HTF FVG')}${pchk('useSessions', 'Asia / London H/L')}${pchk('useSwings', 'BSL / SSL')}${pchk('blockHrl', 'Skip HRL')}</div>
<div class="dol-grid2">${psel('dataMinutes', 'Data candle', [
      ['1', '8:30 1-minute'],
      ['30', '8:30 30-minute'],
    ])}${pnum('hrlMinTf', 'HRL: respected FVGs of ≥ (min)', '15', '15')}${pnum('minScore', 'Confident: min score', '0.5', '0', 'Heuristic: the best candidate must score at least this')}${pnum('margin', 'Confident: lead over the other side', '0.5', '0', 'Heuristic: and beat the best candidate on the other side by this much')}${pnum('dolMaxAdr', 'In reach: within × ADR', '0.1', '0.1')}${pnum('lrlMinSwings', 'LRL: stepped swings (0 = off)', '1', '0', 'Heuristic: untaken stepped swings between price and an unmitigated HTF FVG')}${pnum('eqTolPct', 'Equal highs/lows tolerance (%)', '0.01', '0')}${pnum('fvgMaxAgeDays', 'HTF FVGs from the last (days)', '1', '1')}</div>
<div class="dol-h">DOL SCORES (heuristic)</div>
<div class="dol-grid2">${pnum('wNwog', 'NWOG', '0.5', '0')}${pnum('wData', 'Data H/L', '0.5', '0')}${pnum('wEq', 'EQH/EQL', '0.5', '0')}${pnum('wFvg', 'HTF FVG (+0.25 30m … +1.5 D)', '0.5', '0')}${pnum('wSession', 'Asia/London H/L', '0.5', '0')}${pnum('wSwing', 'BSL/SSL', '0.5', '0')}${pnum('wLrl', 'LRL bonus', '0.5', '0')}${pnum('wCluster', 'Per level within 0.05 ADR', '0.25', '0')}</div>
<div class="dol-h">SMT</div>
<div class="dol-grid2">${psel('smt', 'SMT divergence', [
      ['bonus', 'Bonus (shown, not required)'],
      ['require', 'Required'],
      ['off', 'Off'],
    ])}<label class="dol-row"><span>Correlated symbol (blank = auto)</span><input type="text" data-dol="peer" value="${esc(S.peer)}" placeholder="${esc(dolPeerSymbol(app.feed?.symbol ?? '') ?? 'e.g. ES')}"></label></div>
<div class="dol-note">${esc(smtText(res))}</div>
<div class="dol-h">DISPLAY</div>
<div class="dol-row dol-chips">${chk('showCandidates', 'DOL candidates')}${chk('showFvgs', 'HTF FVGs')}${chk('showOpens', 'Key opens')}${chk('showSessions', 'Asia / London / Data')}${chk('showRange', 'Premium / discount')}${chk('showChecklist', 'Rules checker')}</div>
<div class="dol-grid2">${num('maxCandidates', 'Candidate lines', '1', '0')}${num('fvgMinTfShow', 'Draw HTF FVGs from (min)', '15', '15')}</div>
<div class="dol-row dol-chips">${col('dolColor', 'DOL')}${col('winColor', 'Target')}${col('lossColor', 'Stop')}${col('bullFvgColor', 'Bull FVG')}${col('bearFvgColor', 'Bear FVG')}</div>
${perfPanelSettingsHtml('dol-model')}
${
  res && c
    ? `<div class="dol-h">NOW</div>${checklist(res)
        .map((l) => `<div class="${l.ok ? 'dol-pass' : 'dol-muted'}">${l.ok ? '●' : '○'} ${esc(l.t)}</div>`)
        .join('')}
${cands ? `<table class="dol-t"><tr><th>Candidate</th><th>Side</th><th>Price</th><th>Score</th><th>Note</th></tr>${cands}</table>` : ''}
<div class="dol-h">RESULTS · loaded history (${c.closed} bars, gross, no costs)</div>${resultsTable}
${recent ? `<table class="dol-t"><tr><th>Day</th><th>Side</th><th>Entry</th><th>Stop</th><th>Target</th><th>R:R</th><th>Result</th><th>Why</th></tr>${recent}</table>` : '<div class="dol-note">No setup on the loaded history yet.</div>'}`
    : `<div class="dol-note">${S.on ? 'Connect a chart to run the model.' : 'Tick “Show on the chart” to run the model on the current chart.'}</div>`
}
<div class="dol-note">Heuristics, labelled as such: the "confident" DOL score, LRL and HRL. Entries fill on the touch of the first FVG (no candle close); a stop and a target on one candle count as the stop; the entry candle can only stop out. NWOG and the 8:30 data candle are futures / US-session concepts. Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const k = el.dataset.dol;
    if (!k) return;
    const R = S as unknown as Record<string, unknown>;
    if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof DolParams;
      const O = S.p as unknown as Record<string, unknown>;
      if (el instanceof HTMLInputElement && el.type === 'checkbox') O[pk] = el.checked;
      else if (pk === 'stopMode') O[pk] = el.value === 'manip' ? 'manip' : 'fvg';
      else if (pk === 'targetMode') O[pk] = el.value === 'fvg' ? 'fvg' : 'dol';
      else if (pk === 'smt') O[pk] = el.value === 'off' || el.value === 'require' ? el.value : 'bonus';
      else if (pk === 'amStart' || pk === 'amEnd' || pk === 'flatMin') {
        const v = hhmm(el.value);
        if (v === undefined) return;
        O[pk] = v;
      } else {
        const v = Number(el.value);
        if (!Number.isFinite(v) || v < 0) return;
        O[pk] = pk === 'maxTrades' || pk === 'legLook' || pk === 'fvgMaxAgeDays' ? Math.max(1, Math.floor(v)) : pk === 'lrlMinSwings' ? Math.floor(v) : v;
      }
    } else if (k === 'peer') S.peer = el.value.trim();
    else if (el instanceof HTMLInputElement && el.type === 'checkbox') R[k] = el.checked;
    else if (el instanceof HTMLInputElement && el.type === 'number') {
      const v = Number(el.value);
      if (!(Number.isFinite(v) && v >= 0)) return;
      R[k] = v;
    } else R[k] = el.value;
    save();
    cache = undefined;
    btn?.classList.toggle('dol-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('dol-style')) {
    const stl = document.createElement('style');
    stl.id = 'dol-style';
    stl.textContent = `.dol-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:400px;max-width:680px}
.dol-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.dol-row input[type=number]{width:80px}
.dol-row input[type=text]{width:110px}
.dol-row select{min-width:150px}
.dol-chips{justify-content:flex-start;gap:4px 12px}
.dol-chips input[type=color]{width:34px;height:20px;padding:0;border:0;background:none;cursor:pointer;vertical-align:middle}
.dol-grid2{display:grid;grid-template-columns:1fr 1fr;gap:4px 16px}
.dol-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.dol-note,.dol-muted{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.dol-pass{color:#d1d4dc;font-size:11px}
.dol-t{border-collapse:collapse;width:100%;font-size:11px}
.dol-t th,.dol-t td{padding:2px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.dol-t th:first-child,.dol-t td:first-child{text-align:left}
.dol-t td:last-child{white-space:normal;text-align:left}
.dol-up{color:#26a69a}.dol-dn{color:#ef5350}
.dol-on{background:#2962ff !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'dol-model',
        title: 'DOL Model — NY AM draw on liquidity · manipulation · IFVG · first FVG in discount',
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
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'dol-model' } }));

  // ── Ribbon: Indicators & Strategies → DOL Model (click = on + window, click again = off; right-click = settings) ──
  let btn: HTMLButtonElement | null = null;
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="dolModelBtn" title="NY AM draw-on-liquidity model with IFVG entries. Right-click: settings."><span>🎯</span>DOL Model</button></div>' +
      '<div class="rcap">DOL Model</div>';
    pane.append(group);
    btn = group.querySelector('#dolModelBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('dol-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('dol-on', S.on);
  }
  registerPerfPanel('dol-model', { label: 'DOL Model', defPos: 'Bottom Left', redraw: () => (app.dirty = true) });
  registerChartLayer('dol-model', {
    label: 'DOL Model',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('dol-on');
      app.dirty = true;
      render();
    },
  });
  onSettingsChanged(KEY, () => {
    Object.assign(S, loadDolModelUi());
    cache = undefined;
    btn?.classList.toggle('dol-on', S.on);
    app.dirty = true;
    render();
  });
}
