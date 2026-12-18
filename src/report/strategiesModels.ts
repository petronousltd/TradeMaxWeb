/**
 * Report / optimizer strategies for the three ICT/SMC "model" indicators (ribbon: Indicators → ICT/SMC):
 *  - DOL Model (src/indicators/dolModel.ts, window src/ui/dolModelMount.ts, store trademax.dolModel.v1);
 *  - SZS Model (src/indicators/szsModel.ts, window src/ui/szsModelMount.ts, store trademax.szsModel.v1);
 *  - CLC Model (src/indicators/clcModel.ts, window src/ui/clcModelMount.ts, store trademax.clcModel.v1).
 *
 * Each runs the indicator's own engine on the market's closed candles with the settings saved in its window (read
 * through the window's own loader) and returns the engine's own trades: closed ones (win / loss / be / flat) with the
 * engine's realised R, fill and exit bars — the numbers the window's performance panel and the scanner count —
 * and the open / waiting ones as chart-only open / pending trades. Skipped, invalidated, expired and "nipple"
 * breakouts are not trades (the window does not count them either).
 *
 * Inputs (⚙, the optimizer): MODELS_INPUTS, pointing at the same stores. Imported by strategies.ts and
 * strategyInputs.ts — so this file imports only TYPES from them (no runtime cycle).
 */
import type { CrtBar } from '../indicators/crt';
import { CLC_DEFAULTS, runClcModel, type ClcBar, type ClcSetup } from '../indicators/clcModel';
import { DOL_DEFAULTS, dolPeerSymbol, runDolModel, type DmBar, type DolTrade } from '../indicators/dolModel';
import { runSzsModel, SZS_DEFAULTS, type SzsSetup } from '../indicators/szsModel';
import { vpSessionSpec, type VpSessionSpec } from '../indicators/vwapProfile';
import { loadClcModelUi } from '../ui/clcModelMount';
import { loadDolModelUi } from '../ui/dolModelMount';
import { loadSzsModelUi } from '../ui/szsModelMount';
import type { BtTrade, SetupDraw } from './metrics';
import type { ReportStrategy } from './strategies';
import type { StrategyInputs } from './strategyInputs';

const M = 60_000;
const H = 60 * M;
const DOL_KEY = 'trademax.dolModel.v1';
const SZS_KEY = 'trademax.szsModel.v1';
const CLC_KEY = 'trademax.clcModel.v1';

type Bars = readonly CrtBar[];
const tAt = (bars: Bars, i: number | undefined): number => bars[Math.max(0, Math.min(bars.length - 1, i ?? bars.length - 1))].t;
const toneOf = (dir: number): 'bull' | 'bear' => (dir === 1 ? 'bull' : 'bear');
const tfName = (ms: number) => (ms >= 86_400_000 ? `${ms / 86_400_000}D` : ms >= H ? `${ms / H}H` : `${ms / M}m`);
const hm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const ohlc = (bars: Bars) => bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c }));

/** One engine trade in bar indices, as the Report needs it. */
interface Raw {
  dir: 1 | -1;
  entry: number;
  stop: number;
  target?: number;
  /** Closed trade: realised R, fill and exit bars. */
  r?: number;
  iFill?: number;
  iExit?: number;
  how: string;
  /** Still open at the last bar (filled) or waiting to fill (no iFill). */
  live?: boolean;
  draw?: SetupDraw[];
}
/** Engine trades → BtTrade[] (closed ones for the statistics; live ones chart-only, as strategies.ts toTrades). */
function toTrades(bars: Bars, symbol: string, venue: string, raws: Raw[]): BtTrade[] {
  const out: BtTrade[] = [];
  const last = bars[bars.length - 1];
  if (!last) return out;
  for (const x of raws) {
    if (!Number.isFinite(x.entry) || !Number.isFinite(x.stop) || !((x.entry - x.stop) * x.dir > 0)) continue;
    const tp = x.target !== undefined && Number.isFinite(x.target) ? x.target : undefined;
    const draw = x.draw?.length ? { draw: x.draw } : {};
    if (x.live) {
      const f = x.iFill !== undefined ? bars[x.iFill] : undefined;
      const risk = Math.abs(x.entry - x.stop);
      out.push({ symbol, venue, dir: x.dir, entry: x.entry, sl: x.stop, tp, r: f ? ((last.c - x.entry) * x.dir) / risk : 0, how: f ? 'open' : 'waiting', tFill: f ? f.t : last.t, tExit: last.t, open: true, pending: !f, ...draw });
      continue;
    }
    if (x.iFill === undefined || x.iExit === undefined || !Number.isFinite(x.r)) continue;
    const f = bars[x.iFill];
    const e = bars[Math.min(x.iExit, bars.length - 1)];
    if (!f || !e || e.t < f.t) continue;
    out.push({ symbol, venue, dir: x.dir, entry: x.entry, sl: x.stop, tp, r: x.r!, how: x.how, tFill: f.t, tExit: e.t, ...draw });
  }
  return out.sort((a, b) => a.tFill - b.tFill);
}

// ── DOL Model ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** The SMT peer the DOL window uses: its saved symbol, else the automatic pair (NQ ↔ ES, BTC ↔ ETH, …). */
export function dolPeerFor(symbol: string): string | undefined {
  const u = loadDolModelUi();
  if (u.p.smt === 'off') return undefined;
  return u.peer.trim() ? u.peer.trim().toUpperCase() : dolPeerSymbol(symbol);
}

/** DOL Model trades exactly as the window counts them (its perf panel: every trade whose outcome is not 'open'). */
export function dolModelRaws(bars: Bars, peer?: Bars): Raw[] {
  const S = loadDolModelUi();
  const pb: DmBar[] | undefined = S.p.smt !== 'off' && peer?.length ? ohlc(peer) : undefined;
  const res = runDolModel(ohlc(bars), S.p, { peer: pb });
  return res.trades.map((t) => dolRaw(bars, t));
}
function dolRaw(bars: Bars, t: DolTrade): Raw {
  const live = t.outcome === 'open';
  const tEnd = live ? tAt(bars, undefined) : tAt(bars, t.iExit);
  const tone = toneOf(t.dir);
  const draw: SetupDraw[] = [
    { k: 'line', t0: tAt(bars, t.iManip), t1: tEnd, p0: t.target, tone: 'key', dash: true, label: `DOL ${t.dol}` },
    { k: 'mark', t: tAt(bars, t.iManip), p: t.dir === 1 ? t.rangeLo : t.rangeHi, label: `Manip${t.smt ? ' · SMT' : ''}`, tone: 'info', below: t.dir === 1 },
    { k: 'line', t0: tAt(bars, t.iManip), t1: tAt(bars, t.i), p0: (t.rangeLo + t.rangeHi) / 2, tone: 'info', dash: true, label: '0.5' },
    { k: 'zone', t0: tAt(bars, t.iArm), t1: tAt(bars, t.i), p0: t.fvgTop, p1: t.fvgBot, tone, label: `${tfName(t.fvgTf * M)} FVG` },
  ];
  if (t.iInv >= 0) draw.push({ k: 'mark', t: tAt(bars, t.iInv), p: bars[Math.min(t.iInv, bars.length - 1)].c, label: 'IFVG', tone, below: t.dir === 1 });
  return {
    dir: t.dir,
    entry: t.entry,
    stop: t.stop0,
    target: t.target,
    r: t.r,
    iFill: t.i,
    iExit: live ? undefined : t.iExit,
    how: `${t.outcome} · → ${t.dol} · ${t.manip}${t.smt ? ' · SMT' : ''} · ${t.discount === 'time' ? 'time ' : ''}${t.dir === 1 ? 'discount' : 'premium'}`,
    live,
    draw,
  };
}

// ── SZS Model ──────────────────────────────────────────────────────────────────────────────────────────────────────

const SZS_LIVE = new Set<SzsSetup['status']>(['open', 'waiting']);
const SZS_CLOSED = new Set<SzsSetup['status']>(['win', 'loss', 'be', 'flat']);
/** SZS Model trades as the window / scanner count them: filled and closed (win / loss / be / flat), plus live ones. */
export function szsModelRaws(bars: Bars): Raw[] {
  const S = loadSzsModelUi();
  // The window builds the daily / 4H / weekly candles from the chart's own bars (no fetched history): the same here.
  const res = runSzsModel(ohlc(bars), S.p);
  const out: Raw[] = [];
  for (const s of res.setups) {
    const live = SZS_LIVE.has(s.status);
    if (!live && !(SZS_CLOSED.has(s.status) && s.iFill !== undefined && s.iExit !== undefined)) continue;
    const tone = toneOf(s.dir);
    const tEnd = live ? tAt(bars, undefined) : tAt(bars, s.iExit);
    const draw: SetupDraw[] = [
      { k: 'zone', t0: tAt(bars, s.iRange), t1: tAt(bars, s.iBreak), p0: s.rangeTop, p1: s.rangeBot, tone: 'key', label: `${s.window} range` },
      { k: 'mark', t: tAt(bars, s.iBreak), p: s.dir === 1 ? bars[s.iBreak].h : bars[s.iBreak].l, label: 'Breakout', tone, below: s.dir === -1 },
      { k: 'line', t0: tAt(bars, s.iBreak), t1: s.iFill !== undefined ? tAt(bars, s.iFill) : tEnd, p0: s.trigger, tone, dash: true, label: s.dir === 1 ? 'Buy stop' : 'Sell stop' },
    ];
    if (Number.isFinite(s.target)) draw.push({ k: 'line', t0: tAt(bars, s.iFill ?? s.iBreak), t1: tEnd, p0: s.target, tone: 'key', dash: true, label: s.targetWhy });
    out.push({ dir: s.dir, entry: s.entry, stop: s.stop0, target: s.target, r: s.r, iFill: s.iFill, iExit: live ? undefined : s.iExit, how: `${s.status} · ${s.window} · ${s.targetWhy}${s.sweep ? ' · sweep' : ''}`, live, draw });
  }
  return out;
}

// ── CLC Model ──────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The CLC window's session on the Report: 'feed' is the app's feed session — 00:00 UTC on around-the-clock markets
 * (crypto, synthetics), 18:00 New York otherwise (src/main.ts makeConfig). The Report has no feed config, so a market
 * with weekend candles in its first 10 days counts as around the clock (the first days only: no look-ahead).
 */
export function clcSpecFor(bars: Bars, session = loadClcModelUi().session): VpSessionSpec {
  const t0 = bars[0]?.t ?? 0;
  let weekend = false;
  for (let i = 0; i < bars.length && bars[i].t < t0 + 10 * 24 * H; i++) {
    const wd = new Date(bars[i].t).getUTCDay();
    if (wd === 6) {
      weekend = true;
      break;
    }
  }
  return vpSessionSpec(session, weekend ? { tz: 'UTC', sessionStart: '00:00' } : { tz: 'America/New_York', sessionStart: '18:00' }, { tz: 'UTC', start: '00:00', hours: 24 });
}
/** CLC Model trades as the window / scanner count them (status ≠ skip; 'open' = live). */
export function clcModelRaws(bars: Bars, tick?: number): Raw[] {
  const S = loadClcModelUi();
  // As the scanner (src/indicators/clcScan.ts): candles have no footprint, so the volume is spread over each candle,
  // the delta is the bar's own when it carries one (else estimated from the candle), the stop goes beyond the candle's
  // extreme; the profile row height is the engine's own (from the first bars, as on the chart).
  const cb: ClcBar[] = bars.map((b) => {
    const x = b as CrtBar & { v?: number; delta?: number };
    return { t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: x.v ?? 0, ...(x.delta !== undefined && Number.isFinite(x.delta) ? { delta: x.delta } : {}) };
  });
  const res = runClcModel(cb, S.p, { spec: clcSpecFor(bars, S.session), ...(tick && tick > 0 ? { rowSize: tick } : {}) });
  const out: Raw[] = [];
  for (const s of res.trades as ClcSetup[]) {
    const live = s.status === 'open';
    if (!live && s.iExit === undefined) continue;
    const tEnd = live ? tAt(bars, undefined) : tAt(bars, s.iExit);
    const t0 = tAt(bars, Math.max(0, s.iBreak - S.p.balanceLook));
    const draw: SetupDraw[] = [
      { k: 'zone', t0, t1: tAt(bars, s.iBreak), p0: s.vah, p1: s.val, tone: 'key', label: 'Value area' },
      { k: 'line', t0, t1: tAt(bars, s.iBreak), p0: s.poc, tone: 'info', dash: true, label: 'POC' },
      { k: 'mark', t: tAt(bars, s.iBreak), p: s.entry, label: s.dir === 1 ? 'Break VAH' : 'Break VAL', tone: toneOf(s.dir), below: s.dir === -1 },
      { k: 'line', t0: tAt(bars, s.iBreak), t1: tEnd, p0: s.target, tone: 'key', dash: true, label: s.targetWhy },
    ];
    if (s.deltaLevel !== undefined) draw.push({ k: 'line', t0, t1: tAt(bars, s.iBreak), p0: s.deltaLevel, tone: toneOf(s.dir), label: 'Delta row' });
    out.push({ dir: s.dir, entry: s.entry, stop: s.stop0, target: s.target, r: s.r, iFill: s.iBreak, iExit: live ? undefined : s.iExit, how: `${s.status} · ${s.targetWhy} · stop ${s.stopWhy}`, live, draw });
  }
  return out;
}

// ── Strategies ─────────────────────────────────────────────────────────────────────────────────────────────────────

export const MODELS_STRATEGIES: ReportStrategy[] = [
  {
    id: 'dol-model',
    name: 'DOL Model (draw on liquidity · NY AM)',
    group: 'Liquidity & SMC',
    warmDays: 12,
    about: () => {
      const p = loadDolModelUi().p;
      return `Picks the draw on liquidity before NY AM (NWOG, data H/L, EQH/EQL, HTF FVG, Asia/London, BSL/SSL; score ≥ ${p.minScore}, ${p.margin} above the other side) · ${hm(p.amStart)}–${hm(p.amEnd)} NY: manipulation${p.needManip ? ' into a key level / HTF FVG' : ''} → its FVG inverts → limit at the first FVG of the distribution leg in ${p.timeDiscount ? 'price or time ' : ''}discount, stop ${p.stopMode === 'manip' ? 'beyond the manipulation extreme' : 'beyond the FVG'}, target ${p.targetMode === 'fvg' ? 'the first HTF FVG on the way' : 'the DOL'} (R:R ≥ ${p.minRR})${p.beOnInternal ? ', breakeven once the internal high is taken' : ''}, flat ${hm(p.flatMin)}. SMT ${p.smt}${p.smt !== 'off' ? ' (the correlated market from the same venue)' : ''}. Your DOL Model settings.`;
    },
    defaultTf: M,
    // The engine's own rule (DolResult.tfWarning): entries are on charts at or below the highest entry FVG timeframe.
    tfProblem: (tf) => {
      const mx = Math.max(1, loadDolModelUi().p.entryMaxTf);
      return tf <= mx * M ? '' : `needs a 1m–${mx}m chart (the model enters on FVGs up to its ${mx}m entry timeframe)`;
    },
    needs: (_tf, symbol) => {
      const peer = dolPeerFor(symbol);
      return peer && peer.toUpperCase() !== symbol.toUpperCase() ? { pair: [peer] } : {};
    },
    run: (bars, symbol, venue, _tf, ctx) => {
      if (bars.length < 30) return [];
      const peer = dolPeerFor(symbol);
      return toTrades(bars, symbol, venue, dolModelRaws(bars, peer ? ctx?.legs?.[peer] : undefined));
    },
  },
  {
    id: 'szs-model',
    name: 'SZS Model (story · zone · strat breakout)',
    group: 'Liquidity & SMC',
    warmDays: 30,
    about: () => {
      const p = loadSzsModelUi().p;
      const w = p.windows.filter((x) => x.on).map((x) => `${x.name} ${hm(x.start)}`);
      return `Bias from the previous daily + 4H candle (mixed → ${p.mixed === 'skip' ? 'skipped' : 'weekly / daily structure'})${p.zoneFilter ? ', no trades into an unbroken daily / 4H body level' : ''} · in the session windows (${w.join(', ') || 'none on'} NY): a range with ≥ ${p.minOpp} opposing candles → a strong close beyond it → a dip → stop order at the breakout candle's extreme, stop beyond its other end, target ${p.target === '1r' ? `1:${p.rr}` : p.target === 'level' ? 'the next 15m / 1H level' : `the next level or 1:${p.rr}`}${p.beAt1R ? ', breakeven at 1R' : ''}, flat ${p.flatAfterMin} min after the window. Daily / 4H / weekly candles built from the chart's bars, as the window does. Your SZS Model settings.`;
    },
    defaultTf: 5 * M,
    tfProblem: (tf) => (tf <= 15 * M ? '' : 'needs a 1m–15m chart (built for 5m / 15m)'),
    run: (bars, symbol, venue) => (bars.length < 30 ? [] : toTrades(bars, symbol, venue, szsModelRaws(bars))),
  },
  {
    id: 'clc-model',
    name: 'CLC Model (context · location · confirmation)',
    group: 'Liquidity & SMC',
    warmDays: 10,
    about: () => {
      const u = loadClcModelUi();
      const p = u.p;
      return `Session volume profile (${u.session === 'feed' ? 'trading day' : u.session.toUpperCase()}, ${Math.round(p.vaPct * 100)} % value area): after balance (${Math.round(p.balancePct * 100)} % of the last ${p.balanceLook} closes inside value) a close through VAH / VAL${p.needDelta ? ` and the extreme delta row at that edge (≥ ${p.deltaMult}× the average)` : ''}${p.volMult > 0 ? ` on ≥ ${p.volMult}× volume` : ''}${p.needCandleDelta ? ', no absorption' : ''} → enter at that close, stop beyond the candle's extreme, target ${p.target === 'poc' ? `the next earlier-session POC (${p.minR}–${p.maxR}R, else 1:${p.rr})` : `1:${p.rr}`}${p.beAt1R ? ', breakeven at 1R' : ''}, flat at the session end. Candles only (no footprint): volume spread over each candle, delta estimated from the candle unless the venue gives one. Your CLC Model settings.`;
    },
    defaultTf: 5 * M,
    tfProblem: (tf) => (tf <= H ? '' : 'needs an intraday chart (1H or lower) for the session profile'),
    run: (bars, symbol, venue, _tf, ctx) => (bars.length < 30 ? [] : toTrades(bars, symbol, venue, clcModelRaws(bars, ctx?.tick))),
  },
];

// ── ⚙ Inputs (the windows' own stores) ─────────────────────────────────────────────────────────────────────────────

const DOL_P = () => ({ ...DOL_DEFAULTS }) as unknown as Record<string, unknown>;
const SZS_P = () => ({ ...SZS_DEFAULTS }) as unknown as Record<string, unknown>;
const CLC_P = () => ({ ...CLC_DEFAULTS }) as unknown as Record<string, unknown>;
const NY_MIN: Array<[number, string]> = [];
for (let m = 7 * 60; m <= 13 * 60; m += 15) NY_MIN.push([m, hm(m)]);

export const MODELS_INPUTS: StrategyInputs[] = [
  {
    id: 'dol-model',
    note: 'Same settings as the DOL Model window (trademax.dolModel.v1). SMT uses the correlated market from the same venue (the window’s peer, else NQ ↔ ES, BTC ↔ ETH …); it only changes trades when set to “required”.',
    groups: [
      {
        title: 'DOL · session',
        key: DOL_KEY,
        path: 'p',
        defaults: DOL_P,
        fields: [
          { k: 'amStart', label: 'Entries from (NY)', type: 'select', opts: NY_MIN },
          { k: 'amEnd', label: 'Entries until (NY)', type: 'select', opts: NY_MIN },
          { k: 'maxTrades', label: 'Trades per session at most', type: 'num', min: 1, max: 4, step: 1 },
        ],
      },
      {
        title: 'DOL · draw on liquidity',
        key: DOL_KEY,
        path: 'p',
        defaults: DOL_P,
        fields: [
          { k: 'useNwog', label: 'NWOG', type: 'bool' },
          { k: 'useData', label: '8:30 data candle H / L', type: 'bool' },
          { k: 'useEq', label: 'Equal highs / lows', type: 'bool' },
          { k: 'useFvg', label: 'HTF FVGs', type: 'bool' },
          { k: 'useSessions', label: 'Asia / London H / L', type: 'bool' },
          { k: 'useSwings', label: 'BSL / SSL (1H swings)', type: 'bool' },
          { k: 'fvgMinAtr', label: 'HTF FVG at least (× ATR)', type: 'num', min: 0, max: 1, step: 0.05 },
          { k: 'lrlMinSwings', label: 'LRL: stepped swings at least (0 = off)', type: 'num', min: 0, max: 5, step: 1 },
          { k: 'dolMaxAdr', label: 'DOL at most (× ADR away)', type: 'num', min: 0.3, max: 3, step: 0.1 },
          { k: 'dolMinAdr', label: 'DOL at least (× ADR away)', type: 'num', min: 0, max: 0.5, step: 0.05 },
          { k: 'minScore', label: 'Confidence: best score at least', type: 'num', min: 1, max: 8, step: 0.5 },
          { k: 'margin', label: 'Confidence: above the other side by', type: 'num', min: 0, max: 4, step: 0.5 },
          { k: 'blockHrl', label: 'Skip high-resistance liquidity (HRL)', type: 'bool' },
        ],
      },
      {
        title: 'DOL · entry and exit',
        key: DOL_KEY,
        path: 'p',
        defaults: DOL_P,
        fields: [
          { k: 'needManip', label: 'Manipulation must tap a key level / HTF FVG', type: 'bool' },
          { k: 'wickMin', label: 'Manipulation wick at least (share of range, 0 = off)', type: 'num', min: 0, max: 0.8, step: 0.05 },
          { k: 'legLook', label: 'Manipulation leg look-back (bars)', type: 'num', min: 10, max: 90, step: 5 },
          { k: 'entryMaxTf', label: 'Highest entry FVG timeframe', type: 'select', opts: [[1, '1m'], [2, '2m'], [3, '3m'], [5, '5m']] },
          { k: 'timeDiscount', label: 'Time discount (below the key opens) counts', type: 'bool' },
          { k: 'stopMode', label: 'Stop', type: 'select', opts: [['fvg', 'Beyond the entry FVG'], ['manip', 'Beyond the manipulation extreme']] },
          { k: 'stopBufAtr', label: 'Stop buffer (× ATR)', type: 'num', min: 0, max: 1, step: 0.05 },
          { k: 'minRR', label: 'R:R at least', type: 'num', min: 1, max: 8, step: 0.5 },
          { k: 'targetMode', label: 'Target', type: 'select', opts: [['dol', 'The DOL'], ['fvg', 'First HTF FVG on the way']] },
          { k: 'beOnInternal', label: 'Breakeven once the internal high is taken', type: 'bool' },
          { k: 'smt', label: 'SMT divergence', type: 'select', opts: [['off', 'Off'], ['bonus', 'Bonus (label only)'], ['require', 'Required']] },
        ],
      },
    ],
  },
  {
    id: 'szs-model',
    note: 'Same settings as the SZS Model window (trademax.szsModel.v1). Session windows (London / NYSE / power hour / Asia) are switched in the window.',
    groups: [
      {
        title: 'SZS · story and zone',
        key: SZS_KEY,
        path: 'p',
        defaults: SZS_P,
        fields: [
          { k: 'mixed', label: 'Daily and 4H disagree', type: 'select', opts: [['story', 'Weekly / daily structure decides'], ['skip', 'Skip the session']] },
          { k: 'zoneFilter', label: 'No trades into an unbroken daily / 4H level', type: 'bool' },
          { k: 'useH4Zone', label: '4H levels too', type: 'bool' },
          { k: 'atLevelAtr', label: '“At” the level within (× ATR)', type: 'num', min: 0, max: 1, step: 0.05 },
        ],
      },
      {
        title: 'SZS · strat (range → breakout → dip)',
        key: SZS_KEY,
        path: 'p',
        defaults: SZS_P,
        fields: [
          { k: 'minOpp', label: 'Opposing candles in the range at least', type: 'num', min: 1, max: 5, step: 1 },
          { k: 'minRangeBars', label: 'Range candles at least', type: 'num', min: 2, max: 12, step: 1 },
          { k: 'maxRangeBars', label: 'Range candles at most', type: 'num', min: 10, max: 60, step: 5 },
          { k: 'bodyMin', label: 'Breakout body at least (share of range)', type: 'num', min: 0.3, max: 0.9, step: 0.05 },
          { k: 'maxBreakRange', label: 'Breakout candle at most (× range height, 0 = off)', type: 'num', min: 0, max: 1.5, step: 0.1 },
          { k: 'wickMinAtr', label: 'Dip wick at least (× ATR)', type: 'num', min: 0, max: 0.5, step: 0.05 },
          { k: 'maxWait', label: 'Candles to wait for the dip + break', type: 'num', min: 2, max: 15, step: 1 },
        ],
      },
      {
        title: 'SZS · stop and target',
        key: SZS_KEY,
        path: 'p',
        defaults: SZS_P,
        fields: [
          { k: 'stopBufAtr', label: 'Stop buffer (× ATR)', type: 'num', min: 0, max: 0.5, step: 0.05 },
          { k: 'maxRiskAtr', label: 'Skip stops wider than (× ATR, 0 = off)', type: 'num', min: 0, max: 6, step: 0.5 },
          { k: 'target', label: 'Target', type: 'select', opts: [['1r', '1:RR'], ['level', 'Next 15m / 1H level'], ['first', 'Whichever comes first']] },
          { k: 'rr', label: 'RR of the fixed target', type: 'num', min: 0.5, max: 4, step: 0.25 },
          { k: 'minLevelR', label: 'Level target at least (R)', type: 'num', min: 0.25, max: 2, step: 0.25 },
          { k: 'beAt1R', label: 'Breakeven at 1R', type: 'bool' },
          { k: 'flatAfterMin', label: 'Flat after the window (minutes)', type: 'num', min: 0, max: 360, step: 30 },
        ],
      },
    ],
  },
  {
    id: 'clc-model',
    note: 'Same settings as the CLC Model window (trademax.clcModel.v1). The Report has candles only: volume is spread over each candle and the delta is estimated from it, so the delta checks mostly restate the candle colour, and the stop goes beyond the candle (no footprint node).',
    groups: [
      {
        title: 'CLC · session',
        key: CLC_KEY,
        path: '',
        defaults: () => ({ session: 'feed' }),
        fields: [{ k: 'session', label: 'Profile session', type: 'select', opts: [['feed', 'Trading day (feed session)'], ['utc', 'UTC day'], ['cme', 'CME Globex (17:00 CT)'], ['rth', 'US RTH (09:30–16:00 ET)']] }],
      },
      {
        title: 'CLC · context and location',
        key: CLC_KEY,
        path: 'p',
        defaults: CLC_P,
        fields: [
          { k: 'minSessionBars', label: 'Session bars before the first trade', type: 'num', min: 4, max: 40, step: 2 },
          { k: 'balanceLook', label: 'Balance: last closes checked', type: 'num', min: 4, max: 40, step: 2 },
          { k: 'balancePct', label: 'Balance: share inside value at least', type: 'num', min: 0.3, max: 0.9, step: 0.05 },
          { k: 'vaPct', label: 'Value area', type: 'num', min: 0.5, max: 0.9, step: 0.05 },
          { k: 'binAtr', label: 'Profile row (× median range)', type: 'num', min: 0.1, max: 1, step: 0.05 },
        ],
      },
      {
        title: 'CLC · confirmation',
        key: CLC_KEY,
        path: 'p',
        defaults: CLC_P,
        fields: [
          { k: 'needDelta', label: 'Close through the extreme delta row', type: 'bool' },
          { k: 'deltaMult', label: 'Delta row at least (× average)', type: 'num', min: 1, max: 4, step: 0.25 },
          { k: 'edgePct', label: 'Edge zone (share of the value area)', type: 'num', min: 0.1, max: 0.6, step: 0.05 },
          { k: 'volMult', label: 'Volume at least (× average, 0 = off)', type: 'num', min: 0, max: 3, step: 0.1 },
          { k: 'volLen', label: 'Volume average (bars)', type: 'num', min: 5, max: 50, step: 5 },
          { k: 'closeLoc', label: 'Close in the outer share of the candle (1 = off)', type: 'num', min: 0.2, max: 1, step: 0.05 },
          { k: 'needCandleDelta', label: 'No absorption (candle delta with the move)', type: 'bool' },
          { k: 'cvdLook', label: 'Session CVD agrees over (bars, 0 = off)', type: 'num', min: 0, max: 20, step: 1 },
        ],
      },
      {
        title: 'CLC · stop and target',
        key: CLC_KEY,
        path: 'p',
        defaults: CLC_P,
        fields: [
          { k: 'stopBufAtr', label: 'Stop buffer (× ATR)', type: 'num', min: 0, max: 0.5, step: 0.05 },
          { k: 'minStopAtr', label: 'Stop at least (× ATR)', type: 'num', min: 0, max: 1, step: 0.05 },
          { k: 'maxRiskAtr', label: 'Skip stops wider than (× ATR, 0 = off)', type: 'num', min: 0, max: 6, step: 0.5 },
          { k: 'target', label: 'Target', type: 'select', opts: [['poc', 'Next earlier-session POC'], ['rr', '1:RR']] },
          { k: 'rr', label: 'RR (fixed target)', type: 'num', min: 0.5, max: 5, step: 0.25 },
          { k: 'minR', label: 'POC target at least (R)', type: 'num', min: 0.5, max: 3, step: 0.25 },
          { k: 'maxR', label: 'POC target at most (R)', type: 'num', min: 1, max: 6, step: 0.5 },
          { k: 'tgtBufAtr', label: 'Exit before the POC (× ATR)', type: 'num', min: 0, max: 0.5, step: 0.05 },
          { k: 'pocSessions', label: 'Earlier sessions for POC targets', type: 'num', min: 1, max: 10, step: 1 },
          { k: 'beAt1R', label: 'Breakeven at 1R', type: 'bool' },
          { k: 'maxPerSession', label: 'Trades per session at most', type: 'num', min: 1, max: 5, step: 1 },
        ],
      },
    ],
  },
];
