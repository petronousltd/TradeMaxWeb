# Accuracy audit — indicators, Pro platforms pack, Stats and quant maths

Date: 2026-12-13. Request: "do this for all indicators and logics and stats like audit (use accurate computation …
real … valid and correct values and output)". Companion to `docs/indicator-audit.md` (the Nov 2026 pack audit).

Every calculation was recomputed independently in Python (TA-Lib 0.8.4, statsmodels 0.15, scipy 1.17, numpy) from
the published definition (TradingView Pine manual / the indicator author / the original paper), never from the TS
code, and compared bar by bar on seeded synthetic data (3000 bars with volatility and trend regimes, gaps, huge bars,
zero-volume and flat runs) plus edge sets. Pass rule: max abs or relative error ≤ 1e-9 with the same na pattern.
Each indicator was also recomputed on 5 data prefixes to detect look-ahead.

Legend: ✅ matches · 🔧 fixed · ⚠ convention / ambiguous (kept, needs a decision).

## Totals

| Area | Checked | ✅ | 🔧 | ❌ left |
|---|---|---|---|---|
| Core library (`src/indicators/library.ts`) | 63 indicators, 81 runs | 57 | 6 | 0 |
| Pro platforms pack (`src/indicators/platformPack.ts`) | 67 indicators | 61 | 6 | 0 |
| Stats / quant (`src/stats/microlab.ts`, `src/quant/stats.ts`) | ~45 functions | 40 | 5 (+1 in `statsMount.ts`) | 0 |
| New tools' helpers (`setups/detectors/ind/math.ts`) | CHOP, ER, Chandelier | 3 | 0 | 0 |

No unmarked look-ahead anywhere (only ZigZag, marked `repaints`, changes its provisional last vertex).

## Fixes

### Core library
| Fix | Before → after |
|---|---|
| `sma()` running-sum residue: windows summing to 0 gave noise; reaches MFI, RVGI, CMF, Vortex, UO, KST… (each window now summed fresh) | MFI −48.83 (outside 0–100) → na; RVGI 0.114 → na |
| SuperTrend now follows `ta.supertrend`: starts in a down-trend, ratchets on equality | 19 early bars drew the wrong band; a missed flip in a constructed case now matches Pine |
| CCI / mean deviation on a constant window | −66.67 / 333.33 noise → na |
| ZigZag vertices on the leg's true extreme | 7 of 53 vertices wrong → 0 of 63; 10 missed swings ≥ 5 % recovered |
| Vortex when the true-range sum is 0 | ±Infinity → na |

### Pro platforms pack
| Fix | Before → after |
|---|---|
| Premier Stochastic: EMA(√25 = 5) twice per Leibfarth (was EMA(25)) | max error 1.71 (sign flips) → 2e-16 |
| Schaff Trend Cycle holds %K on a zero-range window | 17 NaN gaps → none |
| DeMark REI conditions per the published versions (was stricter) | 2522 of 2982 bars changed, e.g. 0 → 24.93 |
| Z-Score, %B, Woodie CCI on flat windows (σ > 1e-10·|mean| guard, as TV) | Turbo CCI 1133.3 noise → na |

### Stats / quant
| Fix | Before → after |
|---|---|
| ADF p-value: exact MacKinnon (1994), new `mackinnonP` (was a rough interpolation) | error up to 0.28, decisions flipped at 1/5/10 % → 7e-8, none flipped |
| MacKinnon critical values: typo −22.527 → −33.527, 1/T³ terms added | error 0.018 at T = 25 → < 1e-15 |
| Engle–Granger residual ADF without a constant (as statsmodels `coint`) | p off by up to 0.287 → 7e-8 |
| Volume profile: no phantom row above the session high | VAH 4 → 3 on a hand case |
| `pairStats` cointegration threshold: MacKinnon 5 % for the sample (was fixed −3.37) | −3.388 at n = 120, −3.555 at n = 30 |
| Stats tab CORR and RV: assets paired by date, not array position (`statsMount.ts`) | crypto vs stock: true corr 0.84 shown as 0.08 → aligned |

## ⚠ Open choices (kept as built)

- **Klinger**: TS uses |2·dm/cm − 1|; the common formula is 2·(dm/cm − 1) (magnitude differs a lot).
- **Dynamic Momentum Index**: TS rounds 14/Vi; Chande / MetaStock truncate (max diff 18.7).
- **CFO**: compares to yesterday's forecast; MetaStock uses today's.
- **DPO**: centred formula drawn without TV's offset; TV's default is non-centred.
- **CMO**: Chande's sums (correct); TA-Lib's is Wilder-smoothed.
- **SMA speed**: the exact SMA is O(n·len) (100k bars × 200: 12 → 61 ms). A cheaper option keeps the running sum
  and snaps only all-zero windows.
- **CCI epsilon**: TV's `ta.dev` has no guard, so TV itself may show the noise value.
- Minor: MFI shows 100 with no negative flow; HMA ⌊√len⌋; DMI na instead of `fixnan` after 14+ flat bars; Super
  Smoother √2 vs 1.414; McGinley / VIDYA seeding converges by bar ~330; Laguerre RSI 0.5 on no movement; trend t-stat
  AR(1) correction is more conservative than Newey–West; BVC uses whole-sample σ (as the paper); value area expands
  one row at a time (CBOT uses two); VWAP uses typical price; Hurst (variance estimator) reads ~0.01–0.03 low.

## Tests added

`tests/audit_library_fixes.test.ts`, `tests/audit_library_reference.test.ts` (79 runs × 9 bars golden values),
`tests/audit_platformPack_fixes.test.ts`, `tests/audit_stats_quant.test.ts`, `tests/audit_stats_microlab.test.ts` —
all values hard-coded from the Python reference runs.
