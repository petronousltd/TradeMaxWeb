/**
 * Indicators & Strategies → Patterns → EBP SUITE: the EBP Suite (src/indicators/ebpSuite.ts, Pack 28) on the chart.
 *  - Draws each setup like the video's slides and chart: EBP▲ / EBP▼ marker, the swept prior high / low (dotted) with
 *    the pink sweep-wick box, the Fib 0 · 0.25 · 0.5 · 0.75 · 1 with the 0.25–0.5 zone shaded, the key level
 *    ("Liquidity / FVG", PDH / PDL, swing, EQH / EQL), the PO3 mark, and the position box (grey risk, teal reward)
 *    with the "Stop: 85.75 (0.326%), Amount" / "Target … R:R 1.7" tags and the "5% / 10% Profit Target", "2R" or
 *    "DOL" target line.
 *  - Dashboard (top-right): model, EBP checks, entry / stop / target, prop account state, PO3, daily bias, H4 windows.
 *  - Settings: models, rules, prop account; "NQ on Vest" / "ES on Vest" open Vest's perps for testing; Monte-Carlo
 *    challenge pass rates (Full DD vs ⅓ DD vs 1 %, 5 % vs 10 %); tuning in the Report and the Indicator optimizer
 *    (strategies ebp-m5 / ebp-m3 / ebp-m4, src/report/strategiesEbp.ts).
 *  - Alerts (live): EBP_BULL / EBP_BEAR / PIN_*, PO3_ARMED, FILLED, NO_FILL_CANCEL, TP, SL, DOL_HIT,
 *    CHALLENGE_PASSED / FAILED with the JSON payload. Signals only — no orders are sent.
 * Real venue history (1H → NY 4H, 1D, the M5 timeframe) is loaded for the higher-timeframe models; closed candles only.
 */
import { panelPos } from './panelDrag';
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { fetchHistoryBars, hasHistory } from '../feeds/history';
import { EBP_DEFAULTS, ebpAlertJson, ebpClosed, ebpMcGrid, runEbpSuite, type EbpBar, type EbpEvent, type EbpParams, type EbpResult, type EbpSetup, type McCell } from '../indicators/ebpSuite';
import { EBP_KEY } from '../report/strategiesEbp';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { type DirSource, dirFlipped, dirOf, dirTrade, drawPerfPanel, perfOf, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { dirSuffix } from '../notify/dirAlert';

const M = 60_000;
const H = 60 * M;
const D = 24 * H;

interface Ui {
  on: boolean;
  /** Most recent setups drawn (0 = all on screen). */
  maxDraw: number;
  fib: boolean;
  skipped: boolean;
  card: boolean;
  alerts: boolean;
  p: EbpParams;
}
const UI_DEFAULTS: Ui = { on: false, maxDraw: 12, fib: true, skipped: false, card: true, alerts: true, p: { ...EBP_DEFAULTS } };

const esc = (x: unknown) => String(x).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const GREY = '#9e9e9e';
const TEAL = '#4dd0e1';
const PINK = '#f48fb1';
const BULL = '#26a69a';
const BEAR = '#ef5350';
const rgba = (hex: string, a: number) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const tfName = (ms: number) => (ms >= D ? `${ms / D}D` : ms >= H ? `H${ms / H}` : `M${ms / M}`);
const money = (x: number) => x.toLocaleString(undefined, { maximumFractionDigits: 2 });

export function mountEbpSuite(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const load = (): Ui => {
    try {
      const v = JSON.parse(localStorage.getItem(EBP_KEY) ?? '{}') as Partial<Ui>;
      return { ...UI_DEFAULTS, ...v, p: { ...EBP_DEFAULTS, ...(v.p ?? {}) } };
    } catch {
      return { ...UI_DEFAULTS, p: { ...EBP_DEFAULTS } };
    }
  };
  const S = load();
  const save = () => {
    try {
      localStorage.setItem(EBP_KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  let fmtP = (p: number) => String(Math.round(p * 100) / 100);

  // ── Real venue history for the higher-timeframe models (per feed · symbol, refreshed every 10 min) ──
  let ext: { key: string; at: number; data: Record<number, EbpBar[]> } | undefined;
  let extBusy = '';
  const loadExt = () => {
    const feed = app.feed;
    const grid = app.grid;
    if (!feed || !grid || !hasHistory(feed)) return;
    const key = `${feed.feedKind}|${feed.symbol}|${S.p.m5Tf}`;
    if (extBusy === key || (ext?.key === key && Date.now() - ext.at < 600_000)) return;
    extBusy = key;
    void (async () => {
      const get = async (tf: number, count: number): Promise<EbpBar[]> => {
        try {
          const now = Date.now();
          return (await fetchHistoryBars(feed, tf, grid, count)).filter((b) => b.start + tf <= now).map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
        } catch {
          return [];
        }
      };
      const data: Record<number, EbpBar[]> = {};
      data[H] = await get(H, 1000);
      data[D] = await get(D, 400);
      data[4 * H] = await get(4 * H, 600); // M4's older entry candles
      if (S.p.m5Tf < H) data[S.p.m5Tf] = await get(S.p.m5Tf, 1000);
      extBusy = '';
      if (app.feed !== feed) return;
      ext = { key, at: Date.now(), data };
      cache = undefined;
      app.dirty = true;
      render();
    })();
  };

  // ── Engine run on the chart's closed bars, cached until a bar closes or a setting changes ──
  let cache: { key: string; r: EbpResult } | undefined;
  const barMsOf = (fp: readonly FootprintBar[]) => {
    const gaps: number[] = [];
    for (let k = Math.max(1, fp.length - 200); k < fp.length; k++) gaps.push(fp[k].start - fp[k - 1].start);
    gaps.sort((a, b) => a - b);
    return gaps[Math.floor(gaps.length / 2)] || app.cfg.timeframeMs || M;
  };
  const chartBars = () => {
    const fp = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1).slice(-8000); // the forming bar is never used
    return { fp, bars: fp.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close })) };
  };
  const result = (): EbpResult | undefined => {
    const { fp, bars } = chartBars();
    if (fp.length < 3) return undefined;
    loadExt();
    const key = `${fp[0].start}|${fp[fp.length - 1].start}|${fp.length}|${ext?.key}|${ext?.at}|${JSON.stringify(S.p)}`;
    if (cache?.key === key) return cache.r;
    const r = runEbpSuite({ bars, barMs: barMsOf(fp), ext: ext?.data, symbol: app.feed?.symbol ?? '' }, S.p);
    cache = { key, r };
    fireAlerts(r);
    return r;
  };

  // ── Alerts (live only; the first run after a load only records the states) ──
  const alerted = new Map<string, string>();
  let primed = false;
  let lastChallenge = '';
  const eventOf = (s: EbpSetup): EbpEvent | undefined => {
    switch (s.status) {
      case 'pending':
        return s.tPo3 !== undefined ? 'PO3_ARMED' : s.kind === 'pin' ? (s.dir === 1 ? 'PIN_BULL' : 'PIN_BEAR') : s.dir === 1 ? 'EBP_BULL' : 'EBP_BEAR';
      case 'open':
        return 'FILLED';
      case 'nofill':
        return 'NO_FILL_CANCEL';
      case 'win':
        return s.model === 'M4' ? 'DOL_HIT' : 'TP';
      case 'loss':
        return 'SL';
      default:
        return undefined;
    }
  };
  const fireAlerts = (r: EbpResult) => {
    const live = S.alerts && S.on && !app.replaying && app.status.state === 'live';
    const sym = app.feed?.symbol ?? '';
    for (const s of r.setups) {
      const id = `${s.model}|${s.t}|${s.dir}`;
      const ev = eventOf(s);
      if (!ev || alerted.get(id) === ev) continue;
      alerted.set(id, ev);
      if (!primed || !live) continue;
      const side = s.dir === 1 ? 'BUY' : 'SELL';
      app.pushEvent({
        ts: Date.now(),
        level: ev === 'TP' || ev === 'SL' || ev === 'NO_FILL_CANCEL' || ev === 'DOL_HIT' ? 'info' : 'signal',
        text: `EBP Suite · ${sym} · ${s.model} ${tfName(s.tf)} · ${ev} · ${side} ${fmtP(s.entry)} SL ${fmtP(s.stop)} TP ${fmtP(s.target)} (${s.rr.toFixed(2)}R)${s.status === 'pending' || s.status === 'open' ? dirSuffix(dirOf('ebp-suite'), s) : ''} · ${ebpAlertJson(s, ev, sym)}`,
      });
    }
    const ch = `${r.challenge.attempts}|${r.challenge.state}`;
    if (primed && live && ch !== lastChallenge && r.challenge.state !== 'IN CHALLENGE') {
      const last = ebpClosed(r.setups).pop();
      const ev = r.challenge.state === 'PASSED' ? 'CHALLENGE_PASSED' : 'CHALLENGE_FAILED';
      if (last) app.pushEvent({ ts: Date.now(), level: 'signal', text: `EBP Suite · ${sym} · ${ev} · ${ebpAlertJson(last, ev, sym)}` });
    }
    lastChallenge = ch;
    primed = true;
  };

  // ── Chart layer ──
  let onBtn: HTMLButtonElement | null = null;
  const toggle = () => {
    S.on = !S.on;
    save();
    onBtn?.classList.toggle('ebs-on', S.on);
    app.dirty = true;
    render();
  };
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.on || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const r = result();
    if (!r) return;
    draw(g, tr, r);
    const own = ebpDir(r);
    drawPerfPanel(g, tr, 'ebp-suite', 'EBP SUITE', perfOf(r, () => own.done), { dir: { bars: app.fp?.bars, t: own.t, trades: () => own.trades }, visible: () => S.on });
  };
  const dirCache = new WeakMap<EbpResult, { t: number[]; trades: ReturnType<DirSource['trades']>; done: Array<{ dir: 1 | -1; r: number }> }>();
  const ebpDir = (r: EbpResult) => {
    let o = dirCache.get(r);
    if (!o) {
      const t: number[] = [];
      const filled = r.setups.filter((s) => s.tFill !== undefined && (s.status === 'open' || s.status === 'win' || s.status === 'loss' || s.status === 'timeout')).sort((a, b) => a.tFill! - b.tFill!);
      const trades = filled.map((s) => dirTrade(s.dir, t.push(s.tFill!) - 1, s.entry, s.stop, s.target, s.tExit !== undefined ? t.push(s.tExit) - 1 : undefined, s.status === 'timeout'));
      dirCache.set(r, (o = { t, trades, done: filled.filter((s) => s.r !== undefined).map((s) => ({ dir: s.dir, r: s.r! })) }));
    }
    return o;
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, r: EbpResult) => {
    const bars = app.fp?.bars ?? [];
    const tf = app.cfg.timeframeMs || M;
    const top = tr.priceTop ?? 0;
    const xR = tr.plotRight;
    const t0 = bars[Math.max(0, tr.first)]?.start ?? 0;
    const t1 = (bars[Math.min(bars.length - 1, tr.last)]?.start ?? Infinity) + tf;
    const X = (t: number) => tr.tsToX(t);
    const Y = (p: number) => tr.pToY(p);
    const line = (x0: number, x1: number, y: number, col: string, dash: number[] = [], w = 1) => {
      g.strokeStyle = col;
      g.lineWidth = w;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(x0, Math.round(y) + 0.5);
      g.lineTo(x1, Math.round(y) + 0.5);
      g.stroke();
      g.setLineDash([]);
    };
    const text = (s: string, x: number, y: number, col: string, align: CanvasTextAlign = 'left') => {
      g.font = '600 10px system-ui, sans-serif';
      g.fillStyle = col;
      g.textAlign = align;
      g.textBaseline = 'middle';
      g.fillText(s, x, y);
    };
    const tag = (s: string, x: number, y: number, bg: string, fg = '#001014') => {
      g.font = '600 10px system-ui, sans-serif';
      const w = g.measureText(s).width + 10;
      const xx = Math.max(2, Math.min(x, xR - w - 2));
      const yy = Math.max(top + 8, Math.min(tr.priceBottom - 8, y));
      g.fillStyle = rgba(bg, 0.92);
      g.fillRect(xx, yy - 7, w, 14);
      g.fillStyle = fg;
      g.textAlign = 'left';
      g.textBaseline = 'middle';
      g.fillText(s, xx + 5, yy + 0.5);
    };
    g.save();
    g.beginPath();
    g.rect(0, top, xR, tr.priceBottom - top);
    g.clip();

    const p = S.p;
    const vis = r.setups.filter((s) => (S.skipped || (s.status !== 'skipped' && s.status !== 'nofill' && s.status !== 'missed' && s.status !== 'invalid')) && s.t + s.tf <= t1 && (s.tExit ?? s.deadline) >= t0);
    const list = S.maxDraw > 0 ? vis.slice(-S.maxDraw) : vis;
    for (const s of list) {
      const col = s.dir === 1 ? BULL : BEAR;
      const faint = s.status === 'skipped' || s.status === 'invalid' || s.status === 'missed' || s.status === 'nofill';
      g.globalAlpha = faint ? 0.45 : 1;
      const xa = X(s.t);
      const xb = X(s.t + s.tf);
      const xEnd = Math.min(xR, Math.max(xb + 40, X(s.tExit ?? s.deadline)));
      // Swept prior extreme (dotted) and the sweep wick (pink box), as on the slides.
      const yS = Y(s.swept);
      line(X(s.t - s.tf), xb, yS, '#cfd8dc', [2, 3]);
      const yX = Y(s.dir === 1 ? s.lo : s.hi);
      g.fillStyle = rgba(PINK, 0.28);
      g.fillRect(xa, Math.min(yS, yX), Math.max(3, xb - xa), Math.abs(yX - yS));
      const lab = `${s.kind === 'pin' ? 'PIN' : 'EBP'}${s.dir === 1 ? '▲' : '▼'} ${s.model} ${tfName(s.tf)}${s.window ? ` ${s.window}` : ''}`;
      text(lab, (xa + xb) / 2, s.dir === 1 ? Y(s.lo) + 12 : Y(s.hi) - 12, col, 'center');
      if (s.locPrice !== undefined) {
        line(X(s.t - 4 * s.tf), xb, Y(s.locPrice), '#e0e0e0', [], 1.5);
        text(s.locLabel === 'FVG' ? 'Liquidity / FVG' : (s.locLabel ?? ''), X(s.t - 4 * s.tf), Y(s.locPrice) + (s.dir === 1 ? 9 : -9), '#e0e0e0');
      }
      if (S.fib) {
        const y25 = Y(s.levels[1]);
        const y50 = Y(s.levels[2]);
        g.fillStyle = rgba(col, 0.12);
        g.fillRect(xb, Math.min(y25, y50), xEnd - xb, Math.abs(y50 - y25));
        ['0', '0.25', '0.5', '0.75', '1'].forEach((name, k) => {
          const y = Y(s.levels[k]);
          line(xa, xEnd, y, k === 2 ? '#b0bec5' : rgba('#90a4ae', 0.7), k === 2 ? [] : [4, 3]);
          text(`${name} ${fmtP(s.levels[k])}`, xEnd + 3, y, '#90a4ae');
        });
      }
      if (s.model === 'M4' && s.dol !== undefined) {
        line(xa, xEnd, Y(s.dol), '#ffd54f', [6, 4], 1.5);
        text(`DOL ${fmtP(s.dol)}`, xEnd + 3, Y(s.dol) - 9, '#ffd54f');
        if (s.fvg) {
          g.fillStyle = rgba(col, 0.2);
          g.fillRect(X(s.fvg.t), Y(s.fvg.top), Math.max(3, xEnd - X(s.fvg.t)), Y(s.fvg.bottom) - Y(s.fvg.top));
        }
        if (s.mss) text('MSS', X(s.mss.t), Y(s.mss.price) + (s.dir === 1 ? -9 : 9), '#e0e0e0');
      }
      if (s.tPo3 !== undefined) text(s.dir === 1 ? 'PO3 dip' : 'PO3 push', X(s.tPo3), Y(s.nextOpen ?? s.entry) + (s.dir === 1 ? 10 : -10), '#ce93d8');
      g.globalAlpha = 1;
      if (faint) {
        text(s.status === 'nofill' ? 'no fill — cancelled at the candle close' : `✕ ${s.why ?? s.status}`, xb + 4, Y(s.levels[2]) + 10, '#9e9e9e');
        continue;
      }
      // Position box (from the fill, or the planned limit while it waits).
      if (dirFlipped('ebp-suite')) continue;
      const xf = s.tFill !== undefined ? X(s.tFill) : xb;
      const xe = s.tExit !== undefined ? Math.max(xf + 8, X(s.tExit) + (tr.barW ?? 6)) : xEnd;
      const yE = Y(s.entry);
      const yStop = Y(s.stop);
      const yT = Y(s.target);
      g.fillStyle = rgba(GREY, s.tFill !== undefined ? 0.45 : 0.22);
      g.fillRect(xf, Math.min(yE, yStop), xe - xf, Math.abs(yStop - yE));
      g.fillStyle = rgba(TEAL, s.tFill !== undefined ? 0.45 : 0.22);
      g.fillRect(xf, Math.min(yE, yT), xe - xf, Math.abs(yT - yE));
      const stopPts = Math.abs(s.entry - s.stop);
      const tgtPts = Math.abs(s.target - s.entry);
      const pct = (x: number) => ((x / s.entry) * 100).toFixed(3);
      tag(`Stop: ${fmtP(stopPts)} (${pct(stopPts)}%), Amount: ${money(s.riskCash)}`, xf, s.dir === 1 ? yStop + 9 : yStop - 9, GREY, '#111');
      tag(`Target: ${fmtP(tgtPts)} (${pct(tgtPts)}%), Amount: ${money(s.riskCash * s.rr)} · R:R ${s.rr.toFixed(2)} · Qty ${s.qty.toFixed(s.qty < 10 ? 3 : 1)}`, xf, s.dir === 1 ? yT - 9 : yT + 9, TEAL);
      const tl = s.model === 'M4' ? 'DOL' : s.model === 'M3' ? `${p.m3TargetR}R` : p.targetMode === 'prop' ? `${p.profitTargetPct}% Profit Target` : p.targetMode === 'funded' ? `Funded ${p.fundedR}R` : `${p.fixedR}R`;
      line(xf, xe + 60, yT, '#455a64');
      text(tl, Math.min(xR - 90, xe + 62), yT, '#b0bec5');
      if (s.model === 'M5' && p.targetMode === 'prop' && p.riskMode === 'full') {
        // The other prop target line, as on the video (5 % and 10 %).
        const alt = p.profitTargetPct === 10 ? 5 : 10;
        const rawAlt = alt / p.maxDDPct;
        const rAlt = p.propRound ? Math.ceil(rawAlt * 10 - 1e-9) / 10 : rawAlt;
        const yA = Y(s.entry + s.dir * rAlt * stopPts);
        line(xf, xe + 60, yA, '#455a64', [3, 3]);
        text(`${alt}% Profit Target (${rAlt.toFixed(2)}R)`, Math.min(xR - 130, xe + 62), yA, '#78909c');
      }
      if (s.r !== undefined) tag(`${s.r >= 0 ? '+' : ''}${s.r.toFixed(2)}R ${s.status === 'win' ? (s.model === 'M4' ? 'DOL' : 'TP') : s.status === 'loss' ? 'SL' : s.status}`, xe + 3, Y(s.exit ?? s.entry), s.r >= 0 ? BULL : BEAR, '#fff');
      else if (s.status === 'pending') tag(`limit ${fmtP(s.entry)} · ${s.model === 'M5' ? 'next candle only' : 'waiting'}`, xb + 3, yE, '#607d8b', '#fff');
    }
    if (S.card) drawCard(g, tr, r);
    g.restore();
  };

  const drawCard = (g: CanvasRenderingContext2D, tr: ChartTransform, r: EbpResult) => {
    const p = S.p;
    const cur = [...r.setups].reverse().find((s) => s.status !== 'skipped') ?? r.setups[r.setups.length - 1];
    const lines: string[] = [];
    const models = [p.m5 && `M5 Intraday (${tfName(p.m5Tf)})`, p.m3 && 'M3 H4', p.m4 && 'M4 Daily'].filter(Boolean).join(' + ') || 'none';
    if (cur) {
      const ch = cur.kind === 'pin' ? `PIN ${cur.dir === 1 ? '▲ took the prior low' : '▼ took the prior high'}, closed inside ✓` : cur.dir === -1 ? 'EBP ▼ swept prior high, closed < prior open ✓' : 'EBP ▲ swept prior low, closed > prior open ✓';
      const loc = cur.location === 'fvg' ? 'At FVG ✓' : cur.location === 'liquidity' ? `At ${cur.locLabel} ✓` : cur.model === 'M5' ? 'no key level ✕' : '';
      lines.push(`Model: ${models} | last ${cur.model} ${tfName(cur.tf)} · ${ch}${loc ? ` | ${loc}` : ''}`);
      const stopPts = Math.abs(cur.entry - cur.stop);
      const where = cur.model === 'M4' ? 'FVG edge' : cur.entry === cur.levels[2] ? '0.5' : cur.entry === cur.levels[1] ? '0.25' : '0.25 + 0.5';
      lines.push(`Entry: limit ${where} = ${fmtP(cur.entry)}${cur.model === 'M5' ? ' (next candle only)' : ''} | SL ${fmtP(cur.stop)} (${fmtP(stopPts)}) | Target ${cur.rr.toFixed(2)}R = ${fmtP(cur.target)} | ${cur.status}${cur.why ? ` (${cur.why})` : ''}`);
      lines.push(`PO3: next open ${cur.nextOpen !== undefined ? fmtP(cur.nextOpen) : '—'} · ${cur.tPo3 !== undefined ? (cur.dir === 1 ? 'dipped below ✓' : 'pushed above ✓') : 'not yet'}${cur.model === 'M5' && !p.m5Po3 ? ' (not required)' : ''}`);
    } else lines.push(`Model: ${models} | no EBP yet`);
    const ch = r.challenge;
    lines.push(`Prop: $${money(p.accountSize)} · DD ${p.maxDDPct}% · risk ${p.riskMode === 'full' ? 'FULL DD' : `${r.riskPct.toFixed(2)}%`} ($${money((p.accountSize * r.riskPct) / 100)}) · ${p.profitTargetPct}% → ${r.propR.toFixed(2)}R · balance $${money(ch.balance)} · ${ch.state} (attempt ${ch.attempts}: ${ch.passed} passed, ${ch.failed} failed)`);
    lines.push(`Daily bias: ${r.dailyBias === 0 || r.dailyDol === undefined ? 'n/a' : `${r.dailyBias === 1 ? 'BULLISH' : 'BEARISH'} → DOL ${fmtP(r.dailyDol)}`} · 4H bias ${r.h4Bias === 1 ? 'bull' : r.h4Bias === -1 ? 'bear' : 'n/a'}`);
    lines.push(`H4 windows: pre-NY ${p.m3PreNy && !p.nineToFive ? '☑' : '☐'} AM ${p.m3Am || p.nineToFive ? '☑' : '☐'} PM ${p.m3Pm && !p.nineToFive ? '☑' : '☐'}${p.nineToFive ? ' (9-to-5 mode)' : ''}`);
    const a = r.all;
    lines.push(`This chart: ${a.trades} trades${a.trades ? ` · ${a.winRate.toFixed(0)}% win · ${a.totalR >= 0 ? '+' : ''}${a.totalR.toFixed(1)}R` : ''} (M5 ${r.byModel.M5.trades} · M3 ${r.byModel.M3.trades} · M4 ${r.byModel.M4.trades}) · candles ${Object.entries(r.counts).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
    g.font = '600 10px system-ui, sans-serif';
    const w = Math.min(tr.plotRight - 16, Math.max(...lines.map((l) => g.measureText(l).width)) + 14);
    const { x, y } = panelPos('ebp:dashboard', tr.plotRight - w - 8, (tr.priceTop ?? 0) + 8, w, lines.length * 13 + 8);
    g.fillStyle = 'rgba(13,17,23,0.86)';
    g.fillRect(x, y, w, lines.length * 13 + 8);
    g.strokeStyle = TEAL;
    g.strokeRect(x + 0.5, y + 0.5, w - 1, lines.length * 13 + 7);
    g.textAlign = 'left';
    g.textBaseline = 'top';
    lines.forEach((l, i) => {
      g.fillStyle = i === 0 ? TEAL : '#d0d4dc';
      g.fillText(l, x + 7, y + 5 + i * 13, w - 12);
    });
  };

  // ── ⚙ Settings window ──
  const bodies = new Set<HTMLElement>();
  let mc: { cells: McCell[]; note: string } | undefined;
  const html = () => {
    const p = S.p;
    const ck = (k: keyof EbpParams, label: string) => `<label><input type="checkbox" data-ebs-p="${k}" ${p[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const nm = (k: keyof EbpParams, label: string, step = 1) => `<label>${esc(label)} <input type="number" step="${step}" data-ebs-p="${k}" value="${p[k]}"></label>`;
    const sl = (k: keyof EbpParams, label: string, opts: Array<[string | number, string]>) =>
      `<label>${esc(label)} <select data-ebs-p="${k}">${opts.map(([v, l]) => `<option value="${v}" ${String(p[k]) === String(v) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
    const ui = (k: keyof Ui, label: string) => `<label><input type="checkbox" data-ebs-ui="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const mcHtml = mc
      ? `${mc.cells.length ? `<table class="ebs-mc"><tr><th>Risk</th><th>Target</th><th>Trades</th><th>Pass rate</th><th>Trades to finish</th><th>Attempts / funded</th></tr>${mc.cells
          .map((c) => `<tr><td>${esc(c.risk)} (${c.riskPct.toFixed(2)}%)</td><td>${c.targetPct}%</td><td>${c.trades}</td><td>${c.trades ? `${c.passRate.toFixed(1)}%` : '—'}</td><td>${c.trades ? c.avgTrades.toFixed(1) : '—'}</td><td>${Number.isFinite(c.attempts) ? c.attempts.toFixed(1) : '∞'}</td></tr>`)
          .join('')}</table>` : ''}<div class="ebs-note">${esc(mc.note)}</div>`
      : '';
    return `<div class="ebs-win">
      <div class="ebs-row"><button type="button" class="${S.on ? 'ebs-on' : ''}" data-ebs-act="toggle">${S.on ? 'On — click to hide' : 'Off — click to draw'}</button>
      <button type="button" data-ebs-act="vest-nq" title="Vest NQ perpetual (NDX-USD-PERP) on the M5 timeframe">NQ on Vest</button>
      <button type="button" data-ebs-act="vest-es" title="Vest ES perpetual (SPX-USD-PERP) on the M5 timeframe">ES on Vest</button></div>
      <b>Models</b>
      <div class="ebs-row">${ck('m5', 'M5 Intraday prop')}${ck('m3', 'M3 H4 candle')}${ck('m4', 'M4 Daily bias → DOL')}</div>
      ${sl('side', 'Direction', [['both', 'Both'], ['bull', 'Longs only'], ['bear', 'Shorts only']])}
      <b>M1 EBP rules</b>
      ${ck('priorOpposite', 'Prior candle must be the opposite colour')}
      ${nm('minBodyPct', 'Min body % of range (0 = off)')} ${nm('minRangeAtr', 'Min range × ATR (0 = off)', 0.1)}
      ${nm('slBufferPts', 'Stop buffer (points — "a few points")', 0.25)} ${nm('maxHold', 'Max candles in trade')}
      <b>M5 Intraday prop (M30 / H1)</b>
      ${sl('m5Tf', 'Timeframe', [[30 * M, 'M30'], [H, 'H1']])}
      ${sl('m5Loc', 'Key level', [['any', 'FVG or liquidity pool (default)'], ['fvg', 'FVG only'], ['liq', 'Liquidity only'], ['off', 'Off']])}
      ${ck('m5NeedBias', 'Also require daily / 4H bias (not needed at a key level)')} ${ck('m5Po3', 'PO3 gate')}
      ${sl('m5SlRef', 'Stop beyond', [['ebp', 'EBP extreme (the video chart)'], ['prior', 'Swept (prior) candle (the notes)']])}
      ${sl('targetMode', 'Target', [['prop', 'Prop maths: target % ÷ risk %'], ['funded', 'Funded: 3R, ½ at 2.8R, needs bias'], ['fixed', 'Fixed R']])}
      ${ck('propRound', 'Round up as in the video (0.83 → 0.9, 1.67 → 1.7)')} ${nm('fixedR', 'Fixed R', 0.1)} ${nm('fundedR', 'Funded R', 0.1)} ${nm('fundedPartialR', 'Funded: half off at R (0 = none)', 0.1)}
      <b>Prop account</b>
      ${nm('accountSize', 'Account size $', 500)} ${sl('profitTargetPct', 'Profit target', [[5, '5 %'], [10, '10 %'], [20, '20 %']])} ${nm('maxDDPct', 'Max drawdown %', 0.5)}
      ${sl('ddType', 'Drawdown', [['static', 'Static'], ['trailing', 'Trailing']])}
      ${sl('riskMode', 'Risk per trade', [['full', 'Full DD (the video: one loss fails)'], ['frac', 'DD ÷ trades to pass'], ['fixed', 'Fixed %']])}
      ${nm('tradesToPass', 'Trades to pass')} ${nm('fixedRiskPct', 'Fixed risk %', 0.25)}
      ${nm('pointValue', 'Point value per unit (0 = auto: NQ 20, MNQ 2, ES 50, MES 5, perps 1)', 1)}
      ${ck('costs', 'Costs (futures $2.25/side + 1 tick; perps the fee below)')} ${nm('perpFeeBps', 'Perp fee per side (bps)', 0.5)}
      <b>M3 H4 candle (New York 4H)</b>
      <div class="ebs-row">${ck('m3PreNy', 'pre-NY (02:00)')}${ck('m3Am', 'AM (06:00)')}${ck('m3Pm', 'PM (10:00)')}${ck('nineToFive', '9-to-5 mode (AM only)')}</div>
      ${sl('m3Entry', 'Entry', [['q50', 'Limit 0.5'], ['q25', 'Limit 0.25'], ['scale', 'Scale 0.25 + 0.5']])} ${sl('m3Sl', 'Stop', [['q75', 'Past 0.75'], ['ext', 'Past the candle low / high']])}
      ${ck('m3Po3', 'PO3 gate')} ${ck('m3Pin', 'Pin-bar variant (needs an opposite FVG)')} ${sl('m3PinFvgTf', 'Pin FVG on', [['same', '4H'], ['lower', '1H']])} ${nm('m3TargetR', 'Target R', 0.25)}
      <label>15M refinement <input type="number" value="15" disabled> rules TBD (covered in a later video)</label>
      <b>M4 Daily bias → DOL</b>
      ${sl('m4EntryTf', 'Entry timeframe', [[4 * H, '4H'], [H, '1H']])} ${nm('m4MaxDays', 'Days to find the entry')} ${nm('m4MinRR', 'Min R:R to the DOL', 0.25)}
      ${sl('dailySource', 'Daily candles', [['venue', 'Venue (Vest: UTC days, 500)'], ['ny', 'New York 18:00 sessions']])} ${nm('pivotLen', 'Swing / MSS length')} ${nm('eqTolAtr', 'Equal H/L tolerance × ATR', 0.05)} ${nm('liqLookback', 'Liquidity lookback (candles)', 10)}
      <b>Draw</b>
      <div class="ebs-row">${ui('fib', 'Fib + 0.25–0.5 zone')}${ui('skipped', 'Skipped / no-fill setups (faint)')}${ui('card', 'Dashboard')}${ui('alerts', 'Alerts (live)')}</div>
      <label>Setups drawn <input type="number" data-ebs-num="maxDraw" value="${S.maxDraw}" min="0" step="1"> (0 = all)</label>
      <b>Test &amp; tune</b>
      <div class="ebs-row"><button type="button" data-ebs-act="mc" title="Challenge pass rate: this chart's trades resampled at random, 2,000 paths per cell">Monte-Carlo challenge</button>
      <button type="button" data-ebs-act="report" title="Report: backtest EBP Suite · M5 / M3 / M4 on Vest NQ / ES. Indicators → Optimizer tunes the same settings (in- / out-of-sample, Auto self-learning).">Open Report</button>
      <button type="button" data-ebs-act="reset">⟲ Reset</button></div>
      ${mcHtml}
      <div class="ebs-note">Closed candles only. Inside a candle the path is O→L→H→C (up) / O→H→L→C (down); stop first when stop and target are in one leg. Vest gives 500 candles per timeframe (M30 ≈ 10 days, H1 ≈ 3 weeks, 1D ≈ 16 months), so small samples need care. Risking the full drawdown means one loss fails the challenge: the pass rate is the one-trade win rate. The video's "87% win rate" is unverified until these results show it. Signals only, no orders; not financial advice.</div>
    </div>`;
  };
  const render = () => {
    for (const b of bodies) b.innerHTML = html() + perfPanelSettingsHtml('ebp-suite');
  };
  const changed = () => {
    save();
    cache = undefined;
    mc = undefined;
    app.dirty = true;
  };
  const openVest = (sym: string) => {
    const tfSel = document.getElementById('tf') as HTMLSelectElement | null;
    const want = String(S.p.m5Tf);
    if (tfSel && [...tfSel.options].some((o) => o.value === want) && tfSel.value !== want) {
      tfSel.value = want;
      tfSel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (!S.on) toggle();
    document.dispatchEvent(new CustomEvent('trademax:main-chart-open', { detail: { kind: 'vest', symbol: sym } }));
  };
  const runMc = () => {
    const { fp, bars } = chartBars();
    if (fp.length < 3) {
      mc = { cells: [], note: 'Load a chart first (NQ or ES on Vest).' };
      render();
      return;
    }
    const cells = ebpMcGrid({ bars, barMs: barMsOf(fp), ext: ext?.data, symbol: app.feed?.symbol ?? '' }, S.p, 2000);
    const n = Math.max(...cells.map((c) => c.trades));
    mc = { cells, note: `${app.feed?.symbol ?? ''}: the models ticked above, re-run for each risk / target (the prop R changes with both). ${n < 30 ? `Only ${n} trades — too few to trust.` : `${n} trades.`} Before the firm's other rules (daily loss, consistency, news).` };
    render();
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    if (e.type === 'click') {
      const act = (el as HTMLElement).dataset?.ebsAct;
      if (act === 'toggle') toggle();
      else if (act === 'vest-nq') openVest('NQ');
      else if (act === 'vest-es') openVest('ES');
      else if (act === 'mc') runMc();
      else if (act === 'report') (document.querySelector('[data-rtab="report"]') as HTMLElement | null)?.click();
      else if (act === 'reset') {
        S.p = { ...EBP_DEFAULTS };
        changed();
        render();
      }
      return;
    }
    const k = el.dataset.ebsP as keyof EbpParams | undefined;
    if (k) {
      const cur = (S.p as unknown as Record<string, unknown>)[k];
      let v: unknown;
      if (typeof cur === 'boolean') v = (el as HTMLInputElement).checked;
      else if (typeof cur === 'number') {
        const n = Number(el.value);
        if (!Number.isFinite(n)) return;
        v = n;
      } else v = el.value;
      (S.p as unknown as Record<string, unknown>)[k] = v;
      changed();
      return;
    }
    const u = el.dataset.ebsUi as keyof Ui | undefined;
    if (u) {
      (S as unknown as Record<string, unknown>)[u] = (el as HTMLInputElement).checked;
      save();
      app.dirty = true;
      return;
    }
    if (el.dataset.ebsNum === 'maxDraw') {
      S.maxDraw = Math.max(0, Math.round(Number(el.value) || 0));
      save();
      app.dirty = true;
    }
  };
  if (!document.getElementById('ebs-style')) {
    const st = document.createElement('style');
    st.id = 'ebs-style';
    st.textContent = `.ebs-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:340px;max-width:560px}
.ebs-win input[type=number]{width:70px}.ebs-win b{margin-top:5px;color:var(--accent,#ff9800)}
.ebs-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.ebs-win button{cursor:pointer;padding:3px 10px}
.ebs-on{background:${TEAL}!important;color:#001014!important;border-color:${TEAL}!important;font-weight:600}
.ebs-note{color:var(--muted,#a8957d);font-size:11px;line-height:1.35}
.ebs-mc{border-collapse:collapse;font-size:11px}.ebs-mc td,.ebs-mc th{border:1px solid #333;padding:2px 6px;text-align:right}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'ebp-suite',
        title: '▼▲ EBP Suite — settings, Vest test & tune',
        build: (body: HTMLElement) => {
          bodies.add(body);
          body.innerHTML = html() + perfPanelSettingsHtml('ebp-suite');
          body.addEventListener('click', onWin);
          body.addEventListener('change', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onWin);
            body.removeEventListener('change', onWin);
          };
        },
      },
    }),
  );
  const openSettings = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'ebp-suite' } }));

  // ── Ribbon: Indicators & Strategies → EBP SUITE (moved into Patterns → Candle & sniper by ribbonCategories) ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="ebsBtn" title="EBP Suite: engulfing bar play, PO3, H4 windows, daily DOL and the intraday prop model (right-click: settings)"><span>▼▲</span>EBP Suite</button>' +
      '<button class="rbig" id="ebsSettingsBtn" title="EBP Suite — models, prop account, Vest NQ / ES, Monte-Carlo"><span>⚙️</span>EBP settings</button></div>' +
      '<div class="rcap">EBP Suite</div>';
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('#ebsBtn');
    onBtn?.classList.toggle('ebs-on', S.on);
    onBtn?.addEventListener('click', toggle);
    onBtn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openSettings();
    });
    group.querySelector('#ebsSettingsBtn')?.addEventListener('click', openSettings);
  }
  registerPerfPanel('ebp-suite', { label: 'EBP Suite', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  registerChartLayer('ebp-suite', {
    label: 'EBP Suite',
    isOn: () => S.on,
    off: () => {
      if (S.on) toggle();
    },
  });
}
