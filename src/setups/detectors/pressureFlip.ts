/**
 * Candle Pressure Flip as a setup strategy (Tools → Strategies ▾, alerts, Rank / backtest, LIVE routing).
 * Runs the engine (src/indicators/pressureFlip.ts) over the closed bars of the window and reports a triggered setup
 * when the LAST closed bar is a flip: entry at its close, stop from the engine (ATR × 4 / wick / hybrid), one target at
 * the engine's RR. Auto best adapts the thresholds from the virtual trades inside the window only.
 */
import { DEFAULT_PF, PfMode, runPressureFlip } from '../../indicators/pressureFlip';
import { Detector } from '../types';
import { define, fmtP, mk } from './struct/core';

export const PRESSURE_FLIP_ID = 'pressure-flip';

export const PRESSURE_FLIP_DETECTORS: Detector[] = [
  define({
    id: PRESSURE_FLIP_ID,
    name: 'Candle Pressure Flip',
    family: 'Price action',
    summary:
      'Reversal after an exhaustion move (≥ 1.2×ATR over 8 bars, ≥ 4 bars one way): rejection wick ≥ 35 %, close in the outer 35 % of the range, volume ≥ 1.1× average and RSI turning — scored 0–100 (≥ 62). Stop ATR×4 (or wick / hybrid), one target at 2R; optional auto-best grid of 81 combinations from past results. Idea: trade_w_samet (TradingView).',
    style: ['scalp', 'day', 'swing'],
    minBars: 60,
    params: [
      { key: 'mode', label: 'Signal mode', type: 'select', default: 'balanced', options: ['aggressive', 'balanced', 'conservative'] },
      { key: 'lookback', label: 'Exhaustion lookback (bars)', type: 'number', default: DEFAULT_PF.lookback, min: 3, max: 50, step: 1 },
      { key: 'minMoveAtr', label: 'Minimum exhaustion move (×ATR)', type: 'number', default: DEFAULT_PF.minMoveAtr, min: 0.1, max: 10, step: 0.1 },
      { key: 'minWickPct', label: 'Minimum rejection wick %', type: 'number', default: DEFAULT_PF.minWickPct, min: 0, max: 100, step: 1 },
      { key: 'closePct', label: 'Close pressure %', type: 'number', default: DEFAULT_PF.closePct, min: 50, max: 95, step: 1 },
      { key: 'minScore', label: 'Minimum score', type: 'number', default: DEFAULT_PF.minScore, min: 0, max: 100, step: 1 },
      { key: 'useVolume', label: 'Require volume burst', type: 'boolean', default: true },
      { key: 'useRsi', label: 'Require RSI momentum flip', type: 'boolean', default: true },
      { key: 'slMode', label: 'Stop', type: 'select', default: 'atr', options: ['atr', 'wick', 'hybrid'] },
      { key: 'atrMult', label: 'ATR stop multiple', type: 'number', default: DEFAULT_PF.atrMult, min: 0.5, max: 8, step: 0.5 },
      { key: 'rr', label: 'Target (R)', type: 'number', default: DEFAULT_PF.rr, min: 0.5, max: 10, step: 0.1 },
      { key: 'autoBest', label: 'Auto best combination', type: 'boolean', default: false },
      { key: 'cooldown', label: 'Cooldown (bars)', type: 'number', default: DEFAULT_PF.cooldown, min: 0, max: 100, step: 1 },
    ],
    run(P, p, id) {
      const res = runPressureFlip(
        P.b.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v })),
        {
          mode: p.mode as PfMode,
          lookback: Number(p.lookback),
          minMoveAtr: Number(p.minMoveAtr),
          minWickPct: Number(p.minWickPct),
          closePct: Number(p.closePct),
          minScore: Number(p.minScore),
          useVolume: !!p.useVolume,
          useRsi: !!p.useRsi,
          slMode: p.slMode as 'atr' | 'wick' | 'hybrid',
          atrMult: Number(p.atrMult),
          rr: Number(p.rr),
          optimizer: !!p.autoBest,
          autoBest: !!p.autoBest,
          cooldown: Number(p.cooldown),
          oneTrade: false, // the setup engine manages open trades itself
          tick: P.tick > 0 ? P.tick : DEFAULT_PF.tick,
        },
      );
      const tr = res.trades.at(-1);
      if (!tr || tr.i !== P.L) return [];
      const dir = tr.dir === 1 ? 'long' : 'short';
      const b = P.b[P.L];
      const range = b.h - b.l || 1;
      const wickPct = ((tr.dir === 1 ? Math.min(b.o, b.c) - b.l : b.h - Math.max(b.o, b.c)) / range) * 100;
      return [
        mk(id, P, {
          dir,
          state: 'triggered',
          anchor: b.t,
          score: tr.score,
          entry: tr.entry,
          stop: tr.sl,
          targets: [tr.tp],
          rs: [],
          reasons: [
            `${tr.dir === 1 ? 'Bullish' : 'Bearish'} pressure flip, score ${tr.score.toFixed(1)}`,
            `${tr.dir === 1 ? 'Lower' : 'Upper'} rejection wick ${wickPct.toFixed(0)} % of the range`,
            tr.auto && res.best ? `Auto best: move ${res.best.moveAtr}×ATR, wick ${res.best.wickPct} %, score ${res.best.score}, ${res.best.rr}R` : 'Default thresholds',
          ],
          how: `${dir === 'long' ? 'Buy' : 'Sell'} at the close of the flip bar (≈ ${fmtP(P, tr.entry)}), stop ${fmtP(P, tr.sl)}, target ${fmtP(P, tr.tp)} (${tr.rr}R).`,
          invalidation: `A close beyond the flip bar's ${dir === 'long' ? 'low' : 'high'} before entry cancels it.`,
          management: 'Single target: hold to the target or the stop (the original treats a bar touching both as a loss). Optionally move the stop to breakeven at 1R.',
          meta: { score: tr.score, auto: tr.auto ? 'yes' : 'no' },
        }),
      ];
    },
  }),
];
