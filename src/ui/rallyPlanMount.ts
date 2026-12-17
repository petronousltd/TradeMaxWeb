/**
 * Trade tab → 🚀 Rally Plan: the Stat Arb rally catcher's BREAKOUT / EARLY signals on Gold ~ DXY (Weltrade, signal timeframe 5m–4h, 30m by default),
 * traded aggressively on the next candle with pyramiding on shorter execution bars (1m by default) (indicators/rallyPlan.ts).
 *
 *  - Planner: the lot size of every stage, its trigger, the stop after it, equity if stopped / at the next stage,
 *    margin, and the move the goal needs vs the size of a typical breakout candle.
 *  - Live: when a signal has just closed, the forming 30m candle is tracked minute by minute (stages fill as it grows).
 *  - Animated replay of any past rally: 1m candles, the growing 30m candle, stage lines, stop steps, lot stack, equity.
 *  - Backtest in the Sim trades book format (one record per position, CSV export), compounding one bankroll, plus
 *    bootstrapped odds of reaching the goal or blowing the account.
 *
 * Simulation only: nothing is sent to a broker.
 */
import type { OrderflowApp } from '../app';
import type { ChartView } from './chart';
import { PriceGrid } from '../core/types';
import { fetchHistoryBars, hasHistory } from '../feeds/history';
import { weltradePausedUntil, weltradeQueued } from '../feeds/weltrade';
import { autoRowSize, createFeed, normalizeSymbol } from '../feeds/registry';
import { alignSeries, analyze, rallies, RALLY_DEFAULTS, SA_DEFAULTS, type RallyParams, type SaParams, type SBar } from '../indicators/statArb';
import { atrBefore, backtestRallies, type RpFeed, planStages, rallyOdds, rallyPoints, RP_DEFAULTS, RP_OPT_AXES, tradeRally, type RpOptAxis, type RpOptKey, type Backtest, type Odds, type Plan, type RallyResult, type RpBar, type RpParams, type RpSignal } from '../indicators/rallyPlan';
import { simCsv, simStats } from '../exec/simTrades';
import { axisValues, inputImportance, rankTrials, SEARCH_METHODS, smartSearchSteps, type SearchMethod, type SmartResult, type Trial } from '../report/smartOpt';
import { PARAM_RANK, type ParamAxis, type ParamRank } from '../report/paramOpt';

const KEY = 'trademax.rallyPlan.v1';
/** Signal candle (Stat Arb runs on it) and execution bar (the stages fill on it) choices. */
const SIG_TFS = [300_000, 900_000, 1_800_000, 3_600_000, 7_200_000, 14_400_000];
const BAR_TFS = [60_000, 300_000, 900_000];
/** Fallback execution bars for signals older than the fine history. */
const COARSE = 300_000;
const lbl = (ms: number) => (ms >= 3_600_000 ? `${ms / 3_600_000}h` : `${ms / 60_000}m`);
const UP = '#26a69a';
const DN = '#ef5350';
const GOLD = '#f5b301';

interface Ui {
  p: Partial<RpParams>;
  /** Signal timeframe and execution bar (ms). */
  tf: number;
  bar: number;
  /** Days of execution-bar Gold history for the backtest. */
  days: number;
  /** Rallies per odds run. */
  horizon: number;
  /** Template side when no signal is live. */
  side: 1 | -1;
}
function load(): Ui {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Ui> | null;
    const tf = SIG_TFS.includes(Number(v?.tf)) ? Number(v?.tf) : 1_800_000;
    const bar = BAR_TFS.includes(Number(v?.bar)) && Number(v?.bar) < tf ? Number(v?.bar) : 60_000;
    return { p: v?.p && typeof v.p === 'object' ? v.p : {}, tf, bar, days: Math.min(30, Math.max(2, Number(v?.days) || 10)), horizon: Math.min(100, Math.max(5, Number(v?.horizon) || 20)), side: v?.side === -1 ? -1 : 1 };
  } catch {
    return { p: {}, tf: 1_800_000, bar: 60_000, days: 10, horizon: 20, side: 1 };
  }
}
/** The Stat Arb window's own settings, so the signals here match its chart markers. */
function arbSettings(): { p: Partial<SaParams>; rally: Partial<RallyParams> } {
  try {
    const v = JSON.parse(localStorage.getItem('trademax.statArb.v1') ?? '{}') as { p?: Partial<SaParams>; rally?: Partial<RallyParams> };
    return { p: v.p ?? {}, rally: v.rally ?? {} };
  } catch {
    return { p: {}, rally: {} };
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const usd = (v: number) => (Number.isFinite(v) ? `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: Math.abs(v) < 1000 ? 2 : 0, maximumFractionDigits: Math.abs(v) < 1000 ? 2 : 0 })}` : '—');
const px = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(2));
const pc = (v: number, d = 0) => (Number.isFinite(v) ? `${(v * 100).toFixed(d)}%` : '—');
const lot = (v: number) => v.toFixed(2);
const when = (t: number) => new Date(t).toISOString().slice(5, 16).replace('T', ' ');
const median = (xs: number[]) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[s.length >> 1];
};

interface Data {
  g30: SBar[];
  d30: SBar[];
  g1: RpBar[];
  /** 5m Gold back to the start of the signal history: older signals are traded on it (empty when executing on 5m+). */
  gc: RpBar[];
  at: number;
}
interface Live {
  sig: RpSignal;
  i0: number;
  run?: RallyResult;
}

export function mountRallyPlan(ctx: { app: OrderflowApp; chart?: ChartView }): void {
  void ctx;
  const S = load();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const P = (): RpParams => ({ ...RP_DEFAULTS, ...S.p, tf: S.tf, bar: S.bar });
  const bodies = new Set<HTMLElement>();

  let data: Data | undefined;
  let busy = '';
  let busyStep = 0;
  let busySince = 0;
  let error = '';
  let ac: AbortController | undefined;
  // Results.
  let signals: RpSignal[] = [];
  let bt: Backtest | undefined;
  let odds: Odds | undefined;
  let plan: Plan | undefined;
  let live: Live | undefined;
  let medCandle = NaN;
  let medSignal = NaN;
  let lastPx = NaN;
  // Replay: 'live' or a rally index; frame = 1m bars shown.
  let sel: number | 'live' = 'live';
  let frame = 0;
  let lastFrameAt = 0;
  let playing = true;
  /** The More fields row stays open across re-renders. */
  let moreOpen = false;

  // ── data ──
  const toR = (b: { start: number; open: number; high: number; low: number; close: number }): RpBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close });
  const fetchWt = async (sym: string, tf: number, count: number, signal: AbortSignal, budget: number): Promise<RpBar[]> => {
    const feed = createFeed('weltrade', sym);
    if (!feed || !hasHistory(feed)) return [];
    const grid = new PriceGrid(autoRowSize('weltrade', normalizeSymbol('weltrade', sym)));
    const h = await fetchHistoryBars(feed, tf, grid, count, signal, budget).catch(() => []);
    return h.map(toR);
  };
  const merge = (a: RpBar[], b: RpBar[]) => {
    const m = new Map<number, RpBar>();
    for (const x of a) m.set(x.t, x);
    for (const x of b) m.set(x.t, x);
    return [...m.values()].sort((x, y) => x.t - y.t);
  };
  /** Execution bars for the asked days (capped: Weltrade pages 2,000 at a time). */
  const nExec = () => Math.min(30_000, Math.ceil((S.days * 86_400_000) / S.bar));
  const reload = async (full: boolean) => {
    // A new full load (timeframe / days changed) cancels the one in flight; a live top-up waits its turn.
    if (busy && !full) return;
    ac?.abort();
    const a = (ac = new AbortController());
    busySince = Date.now();
    error = '';
    try {
      if (full || !data) {
        busyStep = 0;
        busy = `Loading Gold ${lbl(S.tf)} (Weltrade XAUUSD)…`;
        render();
        const g30 = await fetchWt('XAUUSD_r', S.tf, 2000, a.signal, 20_000);
        busyStep = 1;
        busy = `Loading the US Dollar Index ${lbl(S.tf)}…`;
        render();
        const d30 = await fetchWt('DXYUSD_r', S.tf, 2000, a.signal, 20_000);
        busyStep = 2;
        busy = `Loading Gold ${lbl(S.bar)} · ${S.days} days (~${Math.ceil(nExec() / 2000)} pages)…`;
        render();
        const g1 = await fetchWt('XAUUSD_r', S.bar, nExec(), a.signal, 90_000);
        // The fine history is often shorter than the signal history (Weltrade can return only a few days of 1m):
        // signals older than it are traded on 5m candles reaching back as far as the signals.
        let gc: RpBar[] = [];
        if (S.bar < COARSE && g30.length && !a.signal.aborted) {
          busyStep = 2.5;
          busy = 'Loading Gold 5m for the older signals…';
          render();
          const span = Date.now() - g30[0].t;
          gc = await fetchWt('XAUUSD_r', COARSE, Math.min(15_000, Math.ceil(span / COARSE)), a.signal, 60_000);
        }
        if (a.signal.aborted) return;
        if (!g30.length || !d30.length || !g1.length) throw new Error('Weltrade returned no history (market closed, offline or rate-limited): press ↻ in a minute.');
        data = { g30, d30, g1, gc, at: Date.now() };
      } else {
        // Live top-up: only the newest candles (the history cache fetches just what is new).
        const [g30, d30, g1] = [await fetchWt('XAUUSD_r', S.tf, 4, a.signal, 0), await fetchWt('DXYUSD_r', S.tf, 4, a.signal, 0), await fetchWt('XAUUSD_r', S.bar, Math.max(10, Math.ceil((3 * S.tf) / S.bar)), a.signal, 0)];
        if (a.signal.aborted || !data) return;
        data = { g30: merge(data.g30, g30), d30: merge(data.d30, d30), g1: merge(data.g1, g1), gc: data.gc, at: Date.now() };
      }
    } catch (e) {
      if (!a.signal.aborted) error = e instanceof Error ? e.message : String(e);
    } finally {
      if (a === ac) busy = '';
    }
    if (a !== ac) return;
    compute();
  };

  // ── compute ──
  /** 5m bars before the fine history starts (none when the execution bars are 5m or longer). */
  const coarseFeed = (fine: readonly RpBar[]): RpFeed | undefined => {
    if (!data?.gc.length || S.bar >= COARSE) return undefined;
    const start = fine[0]?.t ?? Infinity;
    const bars = data.gc.filter((b) => b.t + COARSE <= start);
    return bars.length ? { bars, bar: COARSE } : undefined;
  };
  const compute = () => {
    if (!data) return render();
    const p = P();
    const now = Date.now();
    const [y, x] = alignSeries([data.g30.filter((b) => b.t + S.tf <= now), data.d30.filter((b) => b.t + S.tf <= now)]);
    if (!y || y.length < 300) {
      error = `Not enough aligned Gold / DXY ${lbl(S.tf)} candles yet.`;
      return render();
    }
    const sa = arbSettings();
    const sp: SaParams = { ...SA_DEFAULTS, ...sa.p, multY: 1, multX: 1, multXs: undefined, tickXs: undefined, commission: 0, costBps: sa.p.costBps && sa.p.costBps > 0 ? sa.p.costBps : 1, roundHedge: false, notionalUsd: 100_000, useQ: false, useErr: false };
    const pts = analyze(y, [x], sp);
    const ev = rallies(y, pts, { ...RALLY_DEFAULTS, ...sa.rally }, 2 * sp.costBps);
    signals = ev.filter((e) => e.kind !== 'trap').map((e) => ({ t: e.t, side: e.side, kind: e.kind as 'early' | 'breakout' }));
    const want = (s: RpSignal) => p.kinds === 'both' || s.kind === p.kinds;
    const g1 = data.g1.filter((b) => b.t + S.bar <= now);
    bt = backtestRallies(g1, signals.filter(want), p, false, true, coarseFeed(g1));
    odds = rallyOdds(bt.returns, p.start, p.goal, S.horizon);
    // Candle sizes: every 30m candle vs the candles right after a signal.
    const byT = new Map(y.map((b) => [b.t, b]));
    medCandle = median(y.slice(-500).map((b) => Math.abs(b.c - b.o)));
    medSignal = median(signals.filter(want).flatMap((s) => (byT.get(s.t + S.tf) ? [Math.abs(byT.get(s.t + S.tf)!.c - byT.get(s.t + S.tf)!.o)] : [])));
    lastPx = g1[g1.length - 1]?.c ?? y[y.length - 1].c;
    // Live: the newest wanted signal closed and its trade candle is forming now.
    const cur = Math.floor(now / S.tf) * S.tf;
    const ls = [...signals].reverse().find(want);
    live = undefined;
    if (ls && ls.t + S.tf === cur) {
      let i0 = g1.findIndex((b) => b.t >= cur);
      if (i0 < 0) i0 = g1.length;
      const run = i0 < g1.length && i0 > 0 ? tradeRally(g1, i0, g1.length, ls, p.start, p) : undefined;
      live = { sig: ls, i0, run };
    }
    // The planner: the live trade, else a template at the current price.
    const side = live?.sig.side ?? S.side;
    const i0 = live ? live.i0 : g1.length;
    const atr = atrBefore(g1, Math.min(i0, g1.length)) ?? lastPx * 0.0005;
    const entry = live?.run ? live.run.entry : lastPx + (side * p.spread) / 2;
    plan = live?.run ? planStages(p.start, live.run.entry, side, live.run.stopDist, p) : planStages(p.start, entry, side, Math.max(atr * p.stopAtr, entry * 0.0002), p);
    if (sel !== 'live' && !bt.rallies[sel]) sel = 'live';
    if (sel === 'live' && !live?.run && bt.rallies.length) sel = bt.rallies.length - 1;
    frame = 0;
    render();
  };

  // ── view ──
  const num = (k: string, v: number, step: string, w = 62, title = '') => `<label title="${esc(title)}">${k}<input type="number" data-k="${k}" value="${v}" step="${step}" style="width:${w}px"></label>`;
  const kpi = (label: string, v: string, cls = '') => `<div class="rp-kpi"><div class="rp-kl">${label}</div><div class="rp-kv ${cls}">${v}</div></div>`;
  const html = (): string => {
    const p = P();
    const head = `<div class="rp-top">
      <span class="rp-pill ${live ? 'rp-live' : ''}">${live ? `● LIVE · ${live.sig.kind.toUpperCase()} ${live.sig.side > 0 ? 'BUY' : 'SELL'} XAU · trading this ${lbl(S.tf)} candle` : `○ Waiting for the next Stat Arb BREAKOUT on Gold ${lbl(S.tf)}`}</span>
      <span class="rp-mut">Weltrade XAUUSD ~ DXY · signals from Stat Arb's rally catcher (its saved settings) · simulation only</span>
      <span class="rp-sp"></span>
      <button data-act="refresh" title="Reload all history">↻</button>
      <button data-act="reset" title="Every plan setting back to the defaults: 30m signal, 1m execution, 10 days, $100 → $1,000, 20 % risk, 4 stages…">⟲ Reset</button>
      <button data-act="csv" title="Every simulated position in the Sim trades CSV format"${bt?.rallies.length ? '' : ' disabled'}>Export CSV</button>
      <button data-act="opt" title="Find better risk / stages / step / add / stop inputs with a statistical or ML model (in-sample vs out-of-sample)">🎛 Optimizer</button>
      <button data-act="sim" title="Open the Sim trades window to paper-trade the live plan by hand">Open Sim trades</button></div>`;
    const set = `<div class="rp-set">
      ${num('start', p.start, '10', 70, 'Starting balance $')}${num('goal', p.goal, '100', 76, 'Goal balance $')}${num('risk %', Math.round(p.riskPct * 100), '1', 52, 'Equity lost if the first position is stopped')}
      ${num('stages', p.stages, '1', 46, 'Most positions: first + adds')}${num('step R', p.stepR, '0.25', 52, 'Add a position every step × the first stop distance in profit')}${num('add ×', p.addScale, '0.1', 52, 'Grow: each add risks risk % of the equity then, × this. Fixed: each add = the previous size × this.')}
      <label title="Grow: each add is sized from your balance plus the open profit at that moment, so the lots get bigger as the candle runs. Fixed: each add = the previous size × add ×.">Sizing<select data-k="sizing"><option value="grow"${p.sizing === 'grow' ? ' selected' : ''}>Grow with profit</option><option value="fixed"${p.sizing === 'fixed' ? ' selected' : ''}>Fixed adds</option></select></label>
      ${num('stop ATR', p.stopAtr, '0.5', 52, `First stop = this × the ${lbl(S.bar)} ATR(14)`)}${num('leverage', p.leverage, '50', 62, 'Account leverage (check your broker: metals are often 1:100–1:500)')}${num('spread $', p.spread, '0.05', 56, 'Spread in $ per oz, paid on every position')}
      <label>Signals<select data-k="kinds"><option value="breakout"${p.kinds === 'breakout' ? ' selected' : ''}>BREAKOUT</option><option value="early"${p.kinds === 'early' ? ' selected' : ''}>EARLY</option><option value="both"${p.kinds === 'both' ? ' selected' : ''}>Both</option></select></label>
      <label title="Stat Arb finds the signal on this candle; the plan trades the next one">Signal TF<select data-k="tf">${SIG_TFS.map((m) => `<option value="${m}"${m === S.tf ? ' selected' : ''}>${lbl(m)}</option>`).join('')}</select></label>
      <label title="The bars the entry and adds fill on (shorter than the signal TF)">Execute on<select data-k="bar">${BAR_TFS.filter((m) => m < S.tf).map((m) => `<option value="${m}"${m === S.bar ? ' selected' : ''}>${lbl(m)}</option>`).join('')}</select></label>
      ${num('days', S.days, '1', 46, `Days of ${lbl(S.bar)} history for the backtest (each 2,000 candles ≈ 2 s at Weltrade)`)}</div>
      <details class="rp-more"${moreOpen ? ' open' : ''}><summary>More fields: broker &amp; contract</summary><div class="rp-set">
      ${num('commission $', p.commission, '0.5', 56, 'Commission $ per lot, round turn')}${num('stop-out %', Math.round(p.stopOut * 100), '5', 52, 'Margin level at which the broker closes everything')}${num('margin use %', Math.round(p.marginUse * 100), '5', 52, 'Most of the equity the stack may tie up as margin')}
      ${num('max lot', p.maxLot, '1', 56, 'Largest total stack')}${num('oz / lot', p.contract, '1', 56, 'Contract size: XAUUSD is 100 oz per lot at most brokers (check yours)')}${num('min lot', p.minLot, '0.01', 56, 'Smallest order')}${num('lot step', p.lotStep, '0.01', 56, 'Lot size increment')}
      </div></details>`;
    if (busy || !data) {
      const pctDone = Math.round(((busyStep + 0.5) / 3.5) * 100);
      const wait = Math.ceil((weltradePausedUntil() - Date.now()) / 1000);
      const q = weltradeQueued();
      return `<div class="rp-win">${head}${set}<div class="rp-load"><div class="rp-load-t">${esc(busy || error || 'Loading…')} ${Math.round((Date.now() - busySince) / 1000)} s${wait > 0 ? ` · Weltrade rate limit: resumes in ${wait} s` : q ? ` · ${q} requests queued` : ''}</div><div class="rp-bar"><i style="width:${pctDone}%"></i></div></div></div>`;
    }
    if (error && !bt) return `<div class="rp-win">${head}${set}<div class="rp-err">${esc(error)}</div></div>`;
    let h = `<div class="rp-win">${head}${set}`;
    // Planner.
    if (plan) {
      const pl = plan;
      const sideTxt = pl.side > 0 ? '<b class="rp-up">BUY</b>' : '<b class="rp-dn">SELL</b>';
      const goalMult = pl.moveToGoal !== undefined && medSignal > 0 ? pl.moveToGoal / medSignal : NaN;
      const replayTxt = sel === 'live' ? (live?.run ? `Live: the forming ${lbl(S.tf)} candle` : 'No live trade') : bt?.rallies[sel] ? `Replay of rally #${sel + 1} · ${when(bt.rallies[sel].sig.t + S.tf)} UTC` : '';
      h += `<div class="rp-grid"><div class="rp-cv"><canvas data-cv="anim"></canvas>
        <div class="rp-cvbar"><button data-act="play">${playing ? '❚❚ Pause' : '▶ Play'}</button><button data-act="live"${live?.run ? '' : ' disabled'}>Live candle</button>
        <span class="rp-mut">${replayTxt}</span></div></div>
        <div class="rp-plan"><div class="rp-h">${live ? 'LIVE PLAN' : 'PLAN TEMPLATE'} · ${sideTxt} XAU ${live ? '' : `<button data-act="buy" class="${S.side > 0 ? 'on' : ''}">Buy</button><button data-act="sell" class="${S.side < 0 ? 'on' : ''}">Sell</button>`}</div>
        <div class="rp-mut">Balance ${usd(p.start)} · entry ≈ ${px(pl.entry)} · first stop ${px(pl.stopDist)} away (${p.stopAtr}× ${lbl(S.bar)} ATR) · risk ${usd(pl.riskUsd)}${pl.minLotOverRisk ? ` · <span class="rp-dn">0.01 lot already risks ${usd(pl.stopDist * p.contract * p.minLot)}</span>` : ''}</div>
        <table class="rp-t"><thead><tr><th>#</th><th>Add at</th><th>Lots</th><th>Total</th><th>Stop after</th><th>If stopped</th><th>At next step</th><th>Margin lvl</th></tr></thead><tbody>
        ${pl.stages
          .map((s) => {
            const hit = live?.run ? live.run.filled > s.k : false;
            return `<tr class="${hit ? 'rp-hit' : ''}"><td>${s.k + 1}</td><td>${s.k === 0 ? 'entry ' : ''}${px(s.trigger)}</td><td><b>${lot(s.lots)}</b></td><td>${lot(s.totalLots)}</td><td>${px(s.stop)}</td><td class="${s.ifStopped >= p.start ? 'rp-up' : 'rp-dn'}">${usd(s.ifStopped)}</td><td class="rp-up">${usd(s.atNext)}</td><td class="${s.marginLevel < 2 ? 'rp-dn' : ''}">${Number.isFinite(s.marginLevel) ? pc(s.marginLevel) : '—'}${s.note ? ` <span class="rp-gold" title="${esc(s.note)}">⚠</span>` : ''}</td></tr>`;
          })
          .join('')}</tbody></table>
        <div class="rp-goal">${pl.moveToGoal !== undefined ? `${usd(p.goal)} needs Gold to move <b>$${pl.moveToGoal.toFixed(2)}</b> ${pl.side > 0 ? 'up' : 'down'} in this one candle with the full stack${Number.isFinite(goalMult) ? ` — <b class="${goalMult > 2 ? 'rp-dn' : 'rp-gold'}">${goalMult.toFixed(1)}×</b> the median candle after a signal ($${medSignal.toFixed(2)}; any ${lbl(S.tf)} candle: $${medCandle.toFixed(2)})` : ''}.` : 'The goal is out of reach of this stack (margin caps the lots).'}</div>
        <div class="rp-mut rp-small">Every add moves the whole stop to the previous trigger, so after stage 2 a reversal gives back only the newest add. All positions close at the ${lbl(S.tf)} candle's close, at the stop, at the goal or at a ${pc(p.stopOut)} margin stop-out.</div></div></div>`;
    }
    // Odds + backtest.
    if (bt) {
      const b = bt;
      const st = simStats(b.rallies.flatMap((r) => r.sims));
      const rets = b.returns;
      const avgRet = rets.length ? rets.reduce((s, v) => s + v, 0) / rets.length : NaN;
      const winR = b.rallies.length ? b.wins / b.rallies.length : 0;
      h += `<div class="rp-h">ODDS FROM THE BACKTEST · ${S.horizon} rallies, ${odds?.runs ?? 0} bootstrapped runs ${num('horizon', S.horizon, '5', 46, 'Rallies per run')}</div>`;
      h += odds
        ? `<div class="rp-kpis">${kpi(`Reach ${usd(p.goal)}`, pc(odds.goal, 1), odds.goal >= 0.3 ? 'rp-up' : 'rp-dn')}${kpi('Blow the account', pc(odds.bust, 1), odds.bust > 0.3 ? 'rp-dn' : '')}${kpi('Median end balance', usd(odds.median))}${kpi('Bad case (10 %)', usd(odds.p10), 'rp-dn')}${kpi('Good case (90 %)', usd(odds.p90), 'rp-up')}</div>`
        : `<div class="rp-note">Only ${bt?.rallies.length ?? 0} rallies: the odds need 5 or more — pick “Both” signals or a shorter Signal TF (Stat Arb's BREAKOUT fires only a few times a month).</div>`;
      h += `<div class="rp-h">BACKTEST · Sim trades book · ${b.rallies.length} rallies on ${data.g1.length ? ((data.g1[data.g1.length - 1].t - data.g1[0].t) / 864e5).toFixed(1) : 0} days of ${lbl(S.bar)} Gold (asked ${S.days}) · ${signals.filter((x) => p.kinds === 'both' || x.kind === p.kinds).length} signals on ${lbl(S.tf)}${b.rallies.some((r) => r.coarse) ? ` · <span class="rp-gold">${b.rallies.filter((r) => r.coarse).length} older ones on 5m candles</span> (before the ${lbl(S.bar)} history; stop = ${P().stopAtr}× 5m ATR)` : ''}${b.skipped ? ` · ${b.skipped} skipped (no candles: market closed or not loaded)` : ''}</div>
        <div class="rp-kpis">${kpi('Start → end', `${usd(p.start)} → <b>${usd(b.final)}</b>`, b.final >= p.start ? 'rp-up' : 'rp-dn')}${kpi('Peak', usd(b.peak))}${kpi('Max drawdown', pc(b.maxDd), b.maxDd > 0.5 ? 'rp-dn' : '')}${kpi('Rallies won', `${b.wins}/${b.rallies.length} · ${pc(winR)}`)}${kpi('Avg / rally', pc(avgRet, 1), avgRet > 0 ? 'rp-up' : 'rp-dn')}${kpi('Best / worst', rets.length ? `${pc(Math.max(...rets))} / ${pc(Math.min(...rets))}` : '—')}${kpi('Goal reached', b.goalAt ? `rally #${b.goalAt}` : 'no')}${kpi('Account blown', b.bustAt !== undefined ? `rally #${b.bustAt}` : 'no', b.bustAt !== undefined ? 'rp-dn' : '')}${kpi('Positions', `${st.trades} · ${pc(st.winRate)} won`)}${kpi('Profit factor', st.profitFactor === Infinity ? '∞' : st.profitFactor.toFixed(2))}${kpi('Expectancy', `${st.expectancyR.toFixed(2)} R`)}</div>
        <canvas data-cv="eq" height="110"></canvas>
        <div class="rp-tw"><table class="rp-t"><thead><tr><th>#</th><th>Candle (UTC)</th><th>Signal</th><th>Stages</th><th>Max lots</th><th>Exit</th><th>P&amp;L</th><th>Balance</th><th></th></tr></thead><tbody>
        ${b.rallies
          .map((r, i) => ({ r, i }))
          .reverse()
          .slice(0, 60)
          .map(({ r, i }) => `<tr data-r="${i}" class="${sel === i ? 'rp-sel' : ''}"><td>${i + 1}</td><td>${when(r.sig.t + S.tf)}</td><td class="${r.sig.side > 0 ? 'rp-up' : 'rp-dn'}">${r.sig.kind === 'breakout' ? 'BREAKOUT' : 'EARLY'} ${r.sig.side > 0 ? 'BUY' : 'SELL'}${r.coarse ? ' <span class="rp-gold" title="Older than the fine history: traded on 5m candles">5m</span>' : ''}</td><td>${r.filled}</td><td>${lot(r.maxLots)}</td><td>${r.exit}</td><td class="${r.pnl >= 0 ? 'rp-up' : 'rp-dn'}">${usd(r.pnl)} (${pc(r.pnl / r.equityBefore)})</td><td>${usd(r.equityAfter)}</td><td><button data-r="${i}">▶</button></td></tr>`)
          .join('')}</tbody></table></div>`;
    }
    h += `<div class="rp-note">Simulated on past Weltrade candles with ${p.spread} $/oz spread, fills at the trigger price and the stop checked before any add in each minute (no slippage on fast moves: real fills are worse). A past record is no promise; turning $50–$100 into $1,000+ on single candles needs a run of outsized moves, and the odds above show how often the account is lost first. Not financial advice.</div></div>`;
    return h;
  };

  const render = () => {
    for (const b of bodies) {
      b.innerHTML = html();
      drawEq(b);
    }
    // The optimizer window shows the data state too.
    if (!optRun) renderOpt();
  };

  // ── drawing ──
  const sizeCv = (cv: HTMLCanvasElement, hCss: number) => {
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth || cv.parentElement?.clientWidth || 400;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(hCss * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(hCss * dpr);
    }
    const g = cv.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { g, w, h: hCss };
  };
  const drawEq = (root: HTMLElement) => {
    const cv = root.querySelector<HTMLCanvasElement>('canvas[data-cv="eq"]');
    if (!cv || !bt) return;
    const { g, w, h } = sizeCv(cv, 110);
    g.clearRect(0, 0, w, h);
    const c = bt.curve;
    const p = P();
    const hi = Math.max(...c, p.start * 1.05);
    const lo = 0;
    const X = (i: number) => 30 + (i / Math.max(1, c.length - 1)) * (w - 40);
    const Y = (v: number) => h - 14 - ((v - lo) / (hi - lo || 1)) * (h - 24);
    g.font = '10px system-ui';
    g.fillStyle = '#8a93a6';
    g.fillText(usd(hi), 2, 10);
    g.strokeStyle = 'rgba(255,255,255,.15)';
    g.setLineDash([3, 3]);
    g.beginPath();
    g.moveTo(30, Y(p.start));
    g.lineTo(w - 10, Y(p.start));
    g.stroke();
    if (p.goal <= hi) {
      g.strokeStyle = GOLD;
      g.beginPath();
      g.moveTo(30, Y(p.goal));
      g.lineTo(w - 10, Y(p.goal));
      g.stroke();
      g.fillStyle = GOLD;
      g.fillText('goal', w - 34, Y(p.goal) - 3);
    }
    g.setLineDash([]);
    g.strokeStyle = bt.final >= p.start ? UP : DN;
    g.lineWidth = 2;
    g.beginPath();
    c.forEach((v, i) => (i ? g.lineTo(X(i), Y(v)) : g.moveTo(X(i), Y(v))));
    g.stroke();
    g.lineWidth = 1;
    g.fillStyle = '#8a93a6';
    g.fillText(`balance after each rally (${c.length - 1})`, 34, h - 2);
  };

  /** The animated replay: 1m candles of the trade window, the growing 30m candle, stages, stop steps, lot stack. */
  const drawAnim = (root: HTMLElement, now: number) => {
    const cv = root.querySelector<HTMLCanvasElement>('canvas[data-cv="anim"]');
    if (!cv || !data) return;
    const p = P();
    let g1 = data.g1;
    let xb = S.bar;
    let r: RallyResult | undefined;
    let i0: number;
    let i1: number;
    if (sel === 'live') {
      r = live?.run;
      i0 = live?.i0 ?? g1.length;
      i1 = g1.length;
    } else {
      r = bt?.rallies[sel];
      if (r?.coarse) {
        g1 = data.gc;
        xb = COARSE;
      }
      i0 = r?.i0 ?? 0;
      i1 = r?.i1 ?? 0;
    }
    const { g, w, h } = sizeCv(cv, 300);
    g.clearRect(0, 0, w, h);
    const total = Math.max(0, i1 - i0);
    if (!r || !total) {
      g.fillStyle = '#8a93a6';
      g.font = '12px system-ui';
      g.fillText(live ? 'The live candle has not printed a closed minute yet…' : 'Waiting for a signal · pick a past rally below (▶) to replay it.', 14, h / 2);
      return;
    }
    // Advance one minute every 140 ms; hold the last frame ~2 s, then loop.
    if (playing && now - lastFrameAt > 140) {
      frame = frame >= total + 14 ? 0 : frame + 1;
      lastFrameAt = now;
    }
    const k = Math.min(total, Math.max(1, frame));
    const bars = g1.slice(i0, i0 + k);
    const pl = planStages(r.equityBefore, r.entry, r.sig.side, r.stopDist, p);
    const side = r.sig.side;
    const levels = [r.entry, r.entry - side * r.stopDist, ...pl.stages.map((s) => s.trigger)];
    const all = g1.slice(i0, i1);
    let hi = Math.max(...all.map((b) => b.h), ...levels);
    let lo = Math.min(...all.map((b) => b.l), ...levels);
    const pad = (hi - lo) * 0.08 || 1;
    hi += pad;
    lo -= pad;
    const L = 52;
    const R = w - 150;
    const Y = (v: number) => 14 + ((hi - v) / (hi - lo)) * (h - 40);
    const cw = (R - L) / Math.max(total, Math.round(S.tf / xb));
    // Grid + price labels.
    g.font = '10px system-ui';
    g.strokeStyle = 'rgba(255,255,255,.05)';
    for (let q = 0; q <= 4; q++) {
      const v = lo + ((hi - lo) * q) / 4;
      g.beginPath();
      g.moveTo(L, Y(v));
      g.lineTo(R, Y(v));
      g.stroke();
      g.fillStyle = '#8a93a6';
      g.fillText(v.toFixed(2), 2, Y(v) + 3);
    }
    // Stage lines (filled = solid gold with a pulsing glow).
    const filledNow = r.fills.filter((f) => f.i < i0 + k);
    pl.stages.forEach((s, j) => {
      const on = j < filledNow.length;
      g.strokeStyle = on ? GOLD : 'rgba(245,179,1,.35)';
      g.setLineDash(on ? [] : [4, 4]);
      g.lineWidth = on ? 1.5 : 1;
      if (on) {
        g.shadowColor = GOLD;
        g.shadowBlur = 6 + 3 * Math.sin(now / 200);
      }
      g.beginPath();
      g.moveTo(L, Y(s.trigger));
      g.lineTo(R, Y(s.trigger));
      g.stroke();
      g.shadowBlur = 0;
      g.fillStyle = on ? GOLD : 'rgba(245,179,1,.6)';
      g.fillText(`${j === 0 ? 'ENTRY' : `+ADD ${j}`} ${lot(s.lots)} lot`, L + 4, Y(s.trigger) - 3);
    });
    g.setLineDash([]);
    g.lineWidth = 1;
    // Stop: steps up with each fill.
    const stopAt = filledNow.length ? pl.stages[Math.min(pl.stages.length - 1, filledNow.length - 1)].stop : r.entry - side * r.stopDist;
    g.strokeStyle = DN;
    g.beginPath();
    g.moveTo(L, Y(stopAt));
    g.lineTo(R, Y(stopAt));
    g.stroke();
    g.fillStyle = DN;
    g.fillText(`STOP ${stopAt.toFixed(2)}`, R - 70, Y(stopAt) + 11);
    // 1m candles.
    bars.forEach((b, j) => {
      const x = L + j * cw + cw / 2;
      const c = b.c >= b.o ? UP : DN;
      g.strokeStyle = c;
      g.fillStyle = c;
      g.beginPath();
      g.moveTo(x, Y(b.h));
      g.lineTo(x, Y(b.l));
      g.stroke();
      const top = Y(Math.max(b.o, b.c));
      g.fillRect(x - Math.max(1, cw * 0.35), top, Math.max(2, cw * 0.7), Math.max(1, Y(Math.min(b.o, b.c)) - top));
    });
    // Fill markers.
    for (const f of filledNow) {
      const x = L + (f.i - i0) * cw + cw / 2;
      g.fillStyle = GOLD;
      g.beginPath();
      g.arc(x, Y(f.px), 4, 0, Math.PI * 2);
      g.fill();
    }
    // The growing 30m candle on the right.
    const O = bars[0].o;
    const C = bars[bars.length - 1].c;
    const H = Math.max(...bars.map((b) => b.h));
    const Lo = Math.min(...bars.map((b) => b.l));
    const bx = R + 18;
    const col = C >= O ? UP : DN;
    g.globalAlpha = 0.85;
    g.strokeStyle = col;
    g.beginPath();
    g.moveTo(bx + 14, Y(H));
    g.lineTo(bx + 14, Y(Lo));
    g.stroke();
    g.fillStyle = col;
    g.fillRect(bx, Y(Math.max(O, C)), 28, Math.max(2, Math.abs(Y(O) - Y(C))));
    g.globalAlpha = 1;
    g.fillStyle = '#8a93a6';
    g.fillText(`${lbl(S.tf)} · ${k}/${Math.round(S.tf / xb)} × ${lbl(xb)}`, bx - 4, h - 8);
    // Lot stack.
    const sx = bx + 44;
    let sy = h - 30;
    const maxLots = Math.max(...pl.stages.map((s) => s.totalLots), 0.01);
    filledNow.forEach((f, j) => {
      const bh = Math.max(6, (f.lots / maxLots) * (h - 90));
      sy -= bh + 2;
      const grd = g.createLinearGradient(sx, sy, sx + 40, sy + bh);
      grd.addColorStop(0, side > 0 ? '#3ee0a8' : '#ff7a8a');
      grd.addColorStop(1, side > 0 ? '#17a879' : '#d8435a');
      g.fillStyle = grd;
      g.fillRect(sx, sy, 40, bh);
      g.fillStyle = '#0b0f17';
      if (bh > 11) g.fillText(lot(f.lots), sx + 6, sy + bh / 2 + 3);
      if (j === filledNow.length - 1) {
        g.fillStyle = GOLD;
        g.fillText(`Σ ${lot(filledNow.reduce((s, x) => s + x.lots, 0))}`, sx, sy - 4);
      }
    });
    // Equity counter.
    const eq = r.path[Math.min(r.path.length - 1, k - 1)] ?? r.equityBefore;
    const done = k >= total && (sel !== 'live' || r.exit !== 'candle close');
    const shown = done ? r.equityAfter : eq;
    g.font = 'bold 18px system-ui';
    g.fillStyle = shown >= r.equityBefore ? UP : DN;
    g.fillText(`${usd(shown)}  ×${(shown / r.equityBefore).toFixed(2)}`, L + 4, h - 10);
    g.font = '11px system-ui';
    g.fillStyle = '#c9d1e0';
    g.fillText(`${side > 0 ? 'BUY' : 'SELL'} XAU · from ${usd(r.equityBefore)} · ${filledNow.length}/${pl.stages.length} positions`, L + 4, h - 30);
    if (done) {
      g.font = 'bold 12px system-ui';
      g.fillStyle = r.pnl >= 0 ? UP : DN;
      g.fillText(`EXIT · ${r.exit.toUpperCase()} @ ${r.exitPx.toFixed(2)} · ${usd(r.pnl)}`, L + 4, 26);
    }
  };

  let raf = 0;
  const tick = (now: number) => {
    raf = 0;
    if (!bodies.size) return;
    for (const b of bodies) drawAnim(b, now);
    raf = requestAnimationFrame(tick);
  };
  const startAnim = () => {
    if (!raf) raf = requestAnimationFrame(tick);
  };

  // ── events ──
  const onChange = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.k;
    if (!k) return;
    const v = Number(el.value);
    const set = (key: keyof RpParams, val: number, lo: number, hi: number) => {
      if (Number.isFinite(val)) (S.p as Record<string, number>)[key] = Math.min(hi, Math.max(lo, val));
    };
    if (k === 'start') set('start', v, 1, 1e7);
    else if (k === 'goal') set('goal', v, 2, 1e9);
    else if (k === 'risk %') set('riskPct', v / 100, 0.005, 1);
    else if (k === 'stages') set('stages', Math.round(v), 1, 10);
    else if (k === 'step R') set('stepR', v, 0.25, 10);
    else if (k === 'add ×') set('addScale', v, 0.1, 3);
    else if (k === 'stop ATR') set('stopAtr', v, 0.5, 20);
    else if (k === 'leverage') set('leverage', v, 1, 3000);
    else if (k === 'spread $') set('spread', v, 0, 5);
    else if (k === 'commission $') set('commission', v, 0, 100);
    else if (k === 'stop-out %') set('stopOut', v / 100, 0, 1);
    else if (k === 'margin use %') set('marginUse', v / 100, 0.05, 1);
    else if (k === 'max lot') set('maxLot', v, 0.01, 1000);
    else if (k === 'oz / lot') set('contract', v, 1, 10_000);
    else if (k === 'min lot') set('minLot', v, 0.001, 100);
    else if (k === 'lot step') set('lotStep', v, 0.001, 100);
    else if (k === 'sizing') S.p.sizing = el.value === 'fixed' ? 'fixed' : 'grow';
    else if (k === 'kinds') S.p.kinds = (el.value as RpParams['kinds']) || 'breakout';
    else if (k === 'horizon') S.horizon = Math.min(100, Math.max(5, Math.round(v) || 20));
    else if (k === 'tf' || k === 'bar') {
      const m = Number(el.value);
      if (k === 'tf' && SIG_TFS.includes(m)) S.tf = m;
      if (k === 'bar' && BAR_TFS.includes(m)) S.bar = m;
      // The execution bar must be shorter than the signal candle.
      if (S.bar >= S.tf) S.bar = [...BAR_TFS].reverse().find((b) => b < S.tf) ?? 60_000;
      sel = 'live';
      save();
      return void reload(true);
    } else if (k === 'days') {
      S.days = Math.min(30, Math.max(2, Math.round(v) || 10));
      save();
      return void reload(true);
    }
    save();
    compute();
  };
  const onClick = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-act]')?.dataset.act;
    const row = t.closest<HTMLElement>('[data-r]');
    const sum = t.closest('summary');
    if (sum) moreOpen = !(sum.parentElement as HTMLDetailsElement).open;
    if (act === 'refresh') return void reload(true);
    if (act === 'opt') return openOpt();
    if (act === 'sim') return void document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'sim-trades' } }));
    if (act === 'csv' && bt) {
      const blob = new Blob([simCsv(bt.rallies.flatMap((r) => r.sims))], { type: 'text/csv' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `rally-plan-backtest-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      return;
    }
    if (act === 'reset') {
      const reTf = S.tf !== 1_800_000 || S.bar !== 60_000 || S.days !== 10;
      S.p = {};
      S.tf = 1_800_000;
      S.bar = 60_000;
      S.days = 10;
      S.horizon = 20;
      sel = 'live';
      save();
      return reTf ? void reload(true) : compute();
    }
    if (act === 'play') {
      playing = !playing;
      return render();
    }
    if (act === 'live') {
      sel = 'live';
      frame = 0;
      return render();
    }
    if (act === 'buy' || act === 'sell') {
      S.side = act === 'buy' ? 1 : -1;
      save();
      return compute();
    }
    if (row) {
      sel = Number(row.dataset.r);
      frame = 0;
      playing = true;
      render();
    }
  };

  // ── 🎛 Optimizer: a copy of Indicators → Optimizer, on the Rally Plan engine ──
  // The same search (Bayesian GP / random forest / random / grid, src/report/smartOpt.ts), the same in-sample /
  // out-of-sample split and ranking; scored per rally in % of equity after spread and commission.
  interface OptVary {
    on: boolean;
    from: number;
    to: number;
    step: number;
  }
  interface OptCfg {
    method: SearchMethod;
    budget: number;
    by: ParamRank;
    split: number;
    minN: number;
    vary: Partial<Record<RpOptKey, OptVary>>;
  }
  const OKEY = KEY + '.opt';
  const O: OptCfg = (() => {
    const def: OptCfg = { method: 'gp', budget: 60, by: 'score', split: 0.7, minN: 3, vary: {} };
    try {
      const v = JSON.parse(localStorage.getItem(OKEY) ?? 'null') as Partial<OptCfg> | null;
      return { ...def, ...(v ?? {}), vary: { ...(v?.vary ?? {}) } };
    } catch {
      return def;
    }
  })();
  const vary = (a: RpOptAxis): OptVary => O.vary[a.k] ?? { on: a.k !== 'addScale', from: a.from, to: a.to, step: a.step };
  const saveO = () => {
    try {
      localStorage.setItem(OKEY, JSON.stringify(O));
    } catch {
      /* storage unavailable */
    }
  };
  const optBodies = new Set<HTMLElement>();
  let opt: { res: SmartResult; ranked: Trial[]; keys: RpOptKey[]; scales: number[]; rallies: number; at: number } | undefined;
  let optRun: { done: number; total: number; best: number } | undefined;
  let optErr = '';
  let undoP: Partial<RpParams> | undefined;
  let optToken = 0;
  const shownOf = (k: RpOptKey, v: number) => (k === 'riskPct' ? Math.round(v * 100) : v);
  const runOpt = () => {
    optErr = '';
    if (!data) {
      optErr = 'Open Rally Plan and let its data load first.';
      return renderOpt();
    }
    const axesOn = RP_OPT_AXES.filter((a) => vary(a).on);
    if (!axesOn.length) {
      optErr = 'Tick at least one input to vary.';
      return renderOpt();
    }
    const base = P();
    const now = Date.now();
    const g1 = data.g1.filter((b) => b.t + S.bar <= now);
    const sigs = signals.filter((s) => base.kinds === 'both' || s.kind === base.kinds);
    const axes: ParamAxis[] = axesOn.map((a) => {
      const v = vary(a);
      return { label: a.label, values: axisValues(Math.min(v.from, v.to), Math.max(v.from, v.to), Math.max(1e-6, v.step)).map((x) => x * a.scale), target: { kind: 'section', section: 'rallyPlan', k: a.k }, step: v.step * a.scale };
    });
    const keys = axesOn.map((a) => a.k);
    const coarse = coarseFeed(g1);
    const from = Math.min(g1[0]?.t ?? now, coarse?.bars[0]?.t ?? Infinity);
    const to = (g1[g1.length - 1]?.t ?? now) + S.bar;
    const gen = smartSearchSteps(axes, (vals) => rallyPoints(g1, sigs, { ...base, ...Object.fromEntries(keys.map((k, j) => [k, vals[j]])) }, coarse), {
      method: O.method,
      budget: O.budget,
      by: O.by,
      minTrades: O.minN,
      split: O.split,
      from,
      to,
      current: keys.map((k) => base[k]),
      seed: 7,
    });
    const token = ++optToken;
    optRun = { done: 0, total: O.budget, best: NaN };
    renderOpt();
    // A few combinations per frame so the page stays responsive.
    const step = () => {
      if (token !== optToken) return;
      const t0 = performance.now();
      for (;;) {
        const r = gen.next();
        if (r.done) {
          const res = r.value;
          opt = { res, ranked: rankTrials(res), keys, scales: axesOn.map((a) => a.scale), rallies: backtestRallies(g1, sigs, base, false, false, coarse).rallies.length, at: Date.now() };
          optRun = undefined;
          return renderOpt();
        }
        optRun = r.value;
        if (performance.now() - t0 > 30) break;
      }
      renderOpt();
      setTimeout(step, 0);
    };
    setTimeout(step, 0);
  };
  const optHtml = (): string => {
    const p = P();
    const ax = RP_OPT_AXES.map((a) => {
      const v = vary(a);
      return `<tr><td><label><input type="checkbox" data-ov="on" data-ok="${a.k}"${v.on ? ' checked' : ''}> ${a.label}</label></td><td class="rp-mut">${shownOf(a.k, p[a.k])}</td><td><input type="number" data-ov="from" data-ok="${a.k}" value="${v.from}" step="${a.step}" style="width:58px"></td><td><input type="number" data-ov="to" data-ok="${a.k}" value="${v.to}" step="${a.step}" style="width:58px"></td><td><input type="number" data-ov="step" data-ok="${a.k}" value="${v.step}" step="${a.step}" style="width:58px"></td><td class="rp-mut">${axisValues(Math.min(v.from, v.to), Math.max(v.from, v.to), Math.max(1e-6, v.step)).length}</td></tr>`;
    }).join('');
    const space = RP_OPT_AXES.filter((a) => vary(a).on).reduce((s, a) => s * axisValues(Math.min(vary(a).from, vary(a).to), Math.max(vary(a).from, vary(a).to), Math.max(1e-6, vary(a).step)).length, 1);
    let h = `<div class="rp-win">
      <div class="rp-mut">Finds better Rally Plan inputs on Gold ${lbl(S.tf)} signals traded on ${lbl(S.bar)} bars — the same models as Indicators → 🎛 Optimizer. Each rally is scored as % of a ${usd(p.start)} balance after spread and commission; the out-of-sample share is never used to choose.</div>
      <div class="rp-set"><label>Model<select data-oc="method">${SEARCH_METHODS.map(([k, name, tip]) => `<option value="${k}" title="${esc(tip)}"${O.method === k ? ' selected' : ''}>${esc(name)}</option>`).join('')}</select></label>
      <label>Rank by<select data-oc="by">${PARAM_RANK.map(([k, name]) => `<option value="${k}"${O.by === k ? ' selected' : ''}>${esc(name.replace(' R', ' %'))}</option>`).join('')}</select></label>
      <label title="Combinations to backtest">Budget<input type="number" data-oc="budget" value="${O.budget}" step="10" style="width:56px"></label>
      <label title="Share of the period used to choose">In-sample<input type="number" data-oc="split" value="${Math.round(O.split * 100)}" step="5" style="width:48px">%</label>
      <label title="Fewer in-sample rallies than this = not ranked">Min rallies<input type="number" data-oc="minN" value="${O.minN}" step="1" style="width:44px"></label>
      <button data-oa="reset" title="Model, budget, ranking and every range back to the defaults">⟲ Reset</button><button data-oa="run"${optRun ? ' disabled' : ''}>${optRun ? `Running ${optRun.done}/${optRun.total}…` : '▶ Optimize'}</button>${optRun ? '<button data-oa="stop">Stop</button>' : ''}</div>
      <table class="rp-t" style="max-width:520px"><thead><tr><th>Vary</th><th>Now</th><th>From</th><th>To</th><th>Step</th><th>Values</th></tr></thead><tbody>${ax}</tbody></table>
      <div class="rp-mut">${space.toLocaleString()} combinations in the ranges · ${Math.min(O.budget, space + 1)} will be tried · settings in the Rally Plan window (timeframes, goal, leverage, spread, signals) stay as they are.</div>`;
    if (optRun) h += `<div class="rp-bar"><i style="width:${Math.round((100 * optRun.done) / Math.max(1, optRun.total))}%"></i></div>`;
    if (optErr) h += `<div class="rp-err">${esc(optErr)}</div>`;
    if (opt) {
      const { res, ranked, keys, scales } = opt;
      const cur = res.rows.find((r) => r.current);
      const best = ranked[0];
      const f = (v: number, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : '—');
      const tone = (v: number) => (v > 0 ? 'rp-up' : v < 0 ? 'rp-dn' : '');
      const vals = (r: Trial) => r.values.map((v, j) => `<td>${shownOf(keys[j], Number(v) / (keys[j] === 'riskPct' ? 1 : scales[j]))}</td>`).join('');
      const row = (r: Trial, i: number | string) => `<tr class="${r.current ? 'rp-sel' : ''}"><td>${i}</td><td>${r.current ? 'now' : r.via === 'model' ? '🧠' : r.via === 'grid' ? '▦' : '🎲'}</td>${vals(r)}<td>${r.is.n}</td><td class="${tone(r.is.meanR)}">${f(r.is.meanR)}%</td><td>${f(r.is.pf, 2)}</td><td>${f(r.is.sharpe, 2)}</td><td>${r.oos.n}</td><td class="${tone(r.oos.meanR)}">${f(r.oos.meanR)}%</td><td class="${tone(r.oos.sumR)}">${f(r.oos.sumR)}%</td><td>${r.current ? '' : `<button data-oa="apply" data-oi="${res.rows.indexOf(r)}">Apply</button>`}</td></tr>`;
      const few = opt.rallies < 20;
      const oosOk = best && best.oos.n >= 2 && best.oos.sumR > 0;
      const beat = best && cur ? best.oos.sumR > cur.oos.sumR : false;
      h += `<div class="rp-h">RESULTS · ${res.tested} tried of ${res.space.toLocaleString()} · ${opt.rallies} rallies · in-sample to ${when(res.splitAt)} UTC</div>
        <div class="rp-goal">${!best ? 'No combination reached the minimum rallies in-sample: lower “Min rallies”, raise “days” or pick “Both” signals.' : `${oosOk ? (beat ? '<b class="rp-up">Held up out-of-sample and beat the current settings.</b>' : '<b class="rp-gold">Positive out-of-sample, but not better than the current settings.</b>') : '<b class="rp-dn">Did not hold up out-of-sample (or too few rallies there to judge).</b>'}${few ? ` <span class="rp-dn">Only ${opt.rallies} rallies: with this few, the “best” inputs mostly fit noise — treat them as a guess.</span>` : ''}`}</div>
        <div class="rp-tw"><table class="rp-t"><thead><tr><th>#</th><th>How</th>${keys.map((k) => `<th>${RP_OPT_AXES.find((a) => a.k === k)!.label}</th>`).join('')}<th title="In-sample rallies">IS n</th><th>IS avg</th><th>IS PF</th><th>IS Sharpe</th><th title="Out-of-sample rallies">OOS n</th><th>OOS avg</th><th>OOS total</th><th></th></tr></thead><tbody>
        ${cur ? row(cur, 'now') : ''}${ranked.slice(0, 15).map((r, i) => row(r, i + 1)).join('')}</tbody></table></div>
        ${undoP ? '<button data-oa="undo">↶ Undo apply</button>' : ''}`;
      if (ranked.length >= 5 && (res.method === 'gp' || res.method === 'rf') && res.rows.length >= 10 && keys.length > 1) {
        const imp = inputImportance(res);
        h += `<div class="rp-mut">What matters (ML importance): ${imp.map((x) => `${esc(x.label)} ${Math.round(x.share * 100)}%`).join(' · ')}</div>`;
      }
    }
    h += '<div class="rp-note">Optimised numbers are in-sample; the out-of-sample columns are closer to what trading them would have given. Simulation only, nothing here promises profit.</div></div>';
    return h;
  };
  const renderOpt = () => {
    for (const b of optBodies) b.innerHTML = optHtml();
  };
  const onOptChange = (e: Event) => {
    const el = e.target as HTMLInputElement;
    if (el.dataset.oc) {
      const k = el.dataset.oc;
      const v = Number(el.value);
      if (k === 'method') O.method = el.value as SearchMethod;
      else if (k === 'by') O.by = el.value as ParamRank;
      else if (k === 'budget' && Number.isFinite(v)) O.budget = Math.min(2000, Math.max(5, Math.round(v)));
      else if (k === 'split' && Number.isFinite(v)) O.split = Math.min(0.9, Math.max(0.4, v / 100));
      else if (k === 'minN' && Number.isFinite(v)) O.minN = Math.min(100, Math.max(1, Math.round(v)));
    } else if (el.dataset.ov && el.dataset.ok) {
      const a = RP_OPT_AXES.find((x) => x.k === el.dataset.ok)!;
      const v = { ...vary(a) };
      if (el.dataset.ov === 'on') v.on = el.checked;
      else {
        const n = Number(el.value);
        if (Number.isFinite(n)) v[el.dataset.ov as 'from' | 'to' | 'step'] = el.dataset.ov === 'step' ? Math.max(a.k === 'stages' ? 1 : 0.01, n) : n;
      }
      O.vary[a.k] = v;
    } else return;
    saveO();
    renderOpt();
  };
  const onOptClick = (e: Event) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-oa]');
    if (!b) return;
    const act = b.dataset.oa;
    if (act === 'run') return runOpt();
    if (act === 'reset') {
      Object.assign(O, { method: 'gp', budget: 60, by: 'score', split: 0.7, minN: 3, vary: {} });
      saveO();
      return renderOpt();
    }
    if (act === 'stop') {
      optToken++;
      optRun = undefined;
      return renderOpt();
    }
    if (act === 'apply' && opt) {
      const r = opt.res.rows[Number(b.dataset.oi)];
      if (!r) return;
      undoP = { ...S.p };
      opt.keys.forEach((k, j) => ((S.p as Record<string, number>)[k] = Number(r.values[j])));
      save();
      compute();
      return renderOpt();
    }
    if (act === 'undo' && undoP) {
      S.p = undoP;
      undoP = undefined;
      save();
      compute();
      renderOpt();
    }
  };
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'rally-plan-opt',
        title: 'Rally Plan Optimizer — statistical / ML search (simulated)',
        build: (body: HTMLElement) => {
          optBodies.add(body);
          body.addEventListener('change', onOptChange);
          body.addEventListener('click', onOptClick);
          renderOpt();
          if (!data && !busy) void reload(true);
          return () => {
            optBodies.delete(body);
            body.removeEventListener('change', onOptChange);
            body.removeEventListener('click', onOptClick);
          };
        },
      },
    }),
  );
  const openOpt = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'rally-plan-opt' } }));

  // Styles.
  const st = document.createElement('style');
  st.textContent = `
.rp-win{font-size:12px;display:flex;flex-direction:column;gap:7px;padding:2px}
.rp-top,.rp-set,.rp-cvbar{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center}
.rp-set label{display:flex;gap:4px;align-items:center;color:var(--muted,#8a93a6)}
.rp-sp{flex:1}
.rp-more summary{cursor:pointer;color:var(--muted,#8a93a6);font-size:11px;margin-bottom:4px}
.rp-pill{padding:3px 10px;border-radius:999px;border:1px solid rgba(255,255,255,.15);font-weight:700}
.rp-live{border-color:${UP};color:${UP};animation:rpPulse 1.4s ease-in-out infinite}
@keyframes rpPulse{0%,100%{box-shadow:0 0 0 0 rgba(38,166,154,.5)}50%{box-shadow:0 0 0 6px rgba(38,166,154,0)}}
.rp-grid{display:grid;grid-template-columns:minmax(320px,1.2fr) minmax(300px,1fr);gap:10px}
@media (max-width:820px){.rp-grid{grid-template-columns:1fr}}
.rp-cv canvas{width:100%;height:300px;display:block;border-radius:10px;background:linear-gradient(180deg,rgba(245,179,1,.04),rgba(0,0,0,.15));border:1px solid rgba(255,255,255,.07)}
canvas[data-cv="eq"]{width:100%;height:110px;display:block}
.rp-plan{display:flex;flex-direction:column;gap:5px}
.rp-h{font-weight:700;font-size:11.5px;letter-spacing:.4px;color:${GOLD};display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.rp-h button.on{border-color:${GOLD};color:${GOLD}}
.rp-t{width:100%;border-collapse:collapse;font-size:11px}
.rp-t th{text-align:left;color:var(--muted,#8a93a6);font-weight:600;padding:3px 5px;border-bottom:1px solid rgba(255,255,255,.08)}
.rp-t td{padding:3px 5px;border-bottom:1px solid rgba(255,255,255,.04)}
.rp-t tr[data-r]{cursor:pointer}.rp-t tr[data-r]:hover,.rp-sel{background:rgba(245,179,1,.08)}
.rp-hit{background:rgba(245,179,1,.12);animation:rpIn .5s ease}
@keyframes rpIn{from{background:rgba(245,179,1,.4)}}
.rp-tw{max-height:260px;overflow:auto}
.rp-goal{padding:6px 8px;border-radius:8px;background:rgba(255,255,255,.04)}
.rp-kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:4px}
.rp-kpi{padding:5px 7px;border-radius:8px;background:rgba(255,255,255,.04)}
.rp-kl{font-size:10px;color:var(--muted,#8a93a6)}.rp-kv{font-weight:700;font-size:12.5px}
.rp-load{padding:16px;display:flex;flex-direction:column;gap:8px}
.rp-bar{height:6px;border-radius:3px;background:rgba(255,255,255,.08);overflow:hidden}
.rp-bar i{display:block;height:100%;background:linear-gradient(90deg,${GOLD},#fff2c2,${GOLD});background-size:200% 100%;animation:rpBar 1.2s linear infinite;transition:width .4s}
@keyframes rpBar{from{background-position:200% 0}to{background-position:0 0}}
.rp-err{color:${DN};padding:10px}.rp-note{font-size:10.5px;color:var(--muted,#8a93a6)}.rp-small{font-size:10.5px}
.rp-up{color:${UP}}.rp-dn{color:${DN}}.rp-gold{color:${GOLD}}.rp-mut{color:var(--muted,#8a93a6)}
@media (prefers-reduced-motion:reduce){.rp-live,.rp-bar i,.rp-hit{animation:none}}`;
  document.head.append(st);

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'rally-plan',
        title: 'Rally Plan — Gold breakout · staged pyramid (simulated)',
        build: (body: HTMLElement) => {
          bodies.add(body);
          body.addEventListener('change', onChange);
          body.addEventListener('click', onClick);
          render();
          if (!data && !busy) void reload(true);
          startAnim();
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onChange);
            body.removeEventListener('click', onClick);
          };
        },
      },
    }),
  );
  const open = () => {
    document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'rally-plan' } }));
    startAnim();
  };
  document.addEventListener('trademax:rally-plan-open', open);
  // While open: the loading line ticks every second; live top-up every 60 s (bar closes, the forming candle).
  setInterval(() => {
    if (bodies.size && busy) render();
  }, 1000);
  setInterval(() => {
    if (bodies.size && data && !busy) void reload(false);
  }, 60_000);

  // Ribbon: Trade tab (present anywhere counts: the ribbon fit may move it into ⋯ More).
  const ensure = () => {
    const pane = document.querySelector<HTMLElement>('[data-rpane="tradeR"]');
    if (!pane || document.querySelector('[data-rp-btn]')) return;
    const g = document.createElement('div');
    g.className = 'rgroup';
    g.innerHTML = `<div class="rrow"><button class="rbig" data-rp-btn title="Rally Plan: Stat Arb's BREAKOUT on Gold (30m by default, adjustable), traded on 1m bars with a staged pyramid — lot sizes per stage, animated replay, Sim trades backtest and odds. Simulation only."><span>🚀</span>Rally Plan</button><button class="rbig" data-rp-opt title="Rally Plan Optimizer: the Indicators → Optimizer models on the Rally Plan inputs"><span>🎛</span>Optimizer</button></div><div class="rcap">Gold 30m</div>`;
    g.querySelector('[data-rp-btn]')!.addEventListener('click', open);
    g.querySelector('[data-rp-opt]')!.addEventListener('click', openOpt);
    pane.append(g);
  };
  ensure();
  const pane = document.querySelector<HTMLElement>('[data-rpane="tradeR"]');
  if (pane) new MutationObserver(ensure).observe(pane, { childList: true });
}
