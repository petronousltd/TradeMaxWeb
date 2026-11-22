# Indicator audit — code vs the uploaded source packs

Date: 2026-11-22. Question from the user: "check all the indicators accurate in relation to the files that was upload to build them up".

Every indicator built from an upload was compared to its source rule by rule: setup definition, level / Fib maths,
entry, stop and target, invalidation, direction mirroring, defaults and colours, and what is drawn and labelled.
Worked prices from the packs were turned into unit tests (`tests/audit_*.test.ts`). Real mismatches were fixed with
minimal changes; behaviour the source does not specify was left alone. Ambiguous points are marked ⚠ and kept as built.

Legend: ✅ matches · 🔧 fixed in this audit · ⚠ ambiguous / not verifiable (kept as built).

## Sources

| Indicator | Source | Code |
|---|---|---|
| Stops Tracker | Pack_7_Stops_Tracker.zip | src/indicators/stopsTracker.ts, src/ui/stopsTrackerMount.ts |
| Prop calc (drawdown ÷ 7) | Pack_8_Drawdown_Divide_By_7.zip | src/ui/propCalcMount.ts and its calculator |
| DRT Predictor | Pack_9_DRT_Predictor.zip (incl. transcript) | src/indicators/drtPredictor.ts, src/ui/drtPredictorMount.ts, src/drawing/primitives.ts (`drtpredfib`) |
| CRT Pro | Pack_10_CRT_Master_Replica.zip | src/indicators/crt.ts, src/ui/crtMount.ts |
| MSNR Levels | Pack_11_MSNR_Levels.zip | src/indicators/msnr.ts, src/ui/msnrMount.ts |
| Confirmation Entry | Pack_12_Confirmation_Entry_OB.zip | src/indicators/confEntry.ts (run by APA) |
| Double RSI | Pack_13_Double_RSI.zip | src/indicators/doubleRsi.ts, src/ui/doubleRsiMount.ts |
| Sniper Demand 50 | Pack_14_Sniper_Demand_50.zip (incl. transcript) | src/indicators/sniperDemand.ts (+ scan, mounts) |
| Engulfing Bar Play | Pack_15_Engulfing_Bar_Play.zip | src/indicators/engulfingBar.ts (+ scan, mounts) |
| Sweeps + IFVG | Pack_16_Sweeps_IFVG.zip | src/indicators/sweepsIfvg.ts (+ scan, mounts) |
| CDX V3 Pro | `CDX Pro V3/CDX_V3_Pro_Rebuild.pine` | src/indicators/cdx.ts, src/ui/cdxMount.ts |
| ICC | YouTube video "Master ICC Trading: The A-Z Guide" — ⚠ not on disk; audited against the ROADMAP v1.42.59 spec | src/indicators/icc.ts (+ scan, mounts) |

Not audited (no uploaded source on disk): TM Structure Pro (an original TradeMax design, ROADMAP v1.40.0); the DRT
model and DRT HH/LL (Market Maker lessons). Pack screenshots of Pine code and settings were read as a spec only.

## Summary of fixes

| Indicator | Fix | Visible in the app |
|---|---|---|
| Stops Tracker | Swing pool lines dim only once price swept the level **and** a stop run fired there (`poolFired`, stopsTracker.ts:620–628, stopsTrackerMount.ts:398–401) | Swept-but-no-run pool lines stay bright |
| Prop calc ÷ 7 | none — every pack number reproduces | — |
| DRT Predictor | Zone / box / FVG opacities, deviation lines solid #2962ff, fib tool colours (50 DRT #f23645, 25/75 #ff9800, consolidation + deviations blue) | Stronger zones, solid blue SD lines |
| CRT Pro | CRT Fibo zone now **below the swept low** (0.21–0.29 × range beyond CRL/CRH; old retrace kept as `fibMode: 'retrace'`); unconfirmed CRT shown during the sweep; status rows `1H BULL ●` / `1H TP1 ✔ ●`; TP-rate caption has the date | Fibo boxes below CRL; unconfirmed earlier |
| MSNR Levels | Dashboard shows the distance in pts as well as ATR (msnrMount.ts:857) | `above SBR 61346 · 429 pts · 1.2 ATR` |
| Confirmation Entry | none | — |
| Double RSI | Stop includes the signal candle's own wick (doubleRsi.ts:261–265) | SL / 2R TP further out on those signals |
| Sniper Demand 50 | "+1 pip, 5" applied to the 50 % at chart precision (sniperDemand.ts:177–178) | Only the rare carry case (ray now matches the 50 % label) |
| Engulfing Bar Play | Pending limit cancelled at L0 also with extension targets; same-bar fill + stop counts as SL (engulfingBar.ts:325–350) | Only in non-default modes |
| Sweeps + IFVG | "Only Wicks": a close exactly on the level is not a sweep (sweepsIfvg.ts:369–370) | Only that edge case |
| CDX | Pine `ta.lowest/highest` warm-up na; pending OTE line from the signal bar with label at +20; `#.##` R format; disrespected ★ OB keeps width 3 | OTE line reaches the signal candle; `+1.5R` labels |
| ICC | News window blocks any bar overlapping it; a correction candle closing through the higher low invalidates on that bar (icc.ts:193–195, 254–260) | Entries blocked in the news candle; "invalidated" earlier |

### ⚠ Points that need the user's decision

- **CRT Fibo zone band 0.21–0.29 × range** was fitted to the one labelled example (`1H Entry 3989.21 – 3991.19`); the
  pack itself marks the zone maths [INFERRED]. It satisfies the pack's explicit "below the swept low, shown before
  confirmation"; the band edges are settings (`fibExtA` / `fibExtB`). Decided: **keep the old zone as the default
  and build the new one too** — `fibMode` defaults to 'retrace' (CRT scan, flip signals and crtStudy unchanged);
  'ext' = the new band only; 'both' = the two zones, each its own entry (the CRT setting "Also the Fibo zone below the
  swept low" turns 'both' on; labelled "Entry (ext)").
- **Engulfing Bar Play** — decided: **pack rules only**. The default is now the pack's 2 rules (takes out the prior
  high, closes below the prior open; bullish mirrored). The extra checks are optional and off: `strictEngulf` (lower
  low + body over the prior body) and `closeZone` (default 1 = off; 0.25 = close in the bottom quadrant as drawn). `minRR` is 0 although the pack says
  1.0 (the pack's own default entry / stop give 0.5R, so 1.0 would trade nothing).
- **CDX** tracks the v1.42.24 engine on purpose (v1.42.28 revert); the Pine file on disk is the later v1.42.27 revision.
- **ICC** could only be checked against our own written spec; the video is not on disk.
- Found during the audit, not a pack rule: in the prop calc, losing exactly 7 × (room ÷ 7) leaves ~1e-12 of float
  residue, so the account is not flagged as breached (propCalc.ts:86, :162). Not changed.

## Verification

- `npx tsc --noEmit -p .` — clean.
- `npx vitest run` — full suite green after all fixes (171 files, 2558 tests passed).
- Real app (Playwright `_electron`, `TRADEMAX_SSO=off`, throwaway `TRADEMAX_USER_DATA`, Bitstamp btcusd 15m live):
  every audited indicator switched on and screenshotted. CRT status `4h BEAR Unconfirmed ●`, dated TP-rate caption and
  entry zones below the swept lows; MSNR dashboard with pts; DRT Predictor solid blue SD lines and stronger zones; CDX
  `+8.16R` / `+0.53R` labels; Engulfing (with a `Cancelled` setup) and Sweeps + IFVG render with their panels;
  Stops Tracker switched on (0 stop runs in the short live window, so its pool-dimming fix is covered by unit test).

---

# Per-indicator findings

## Stops Tracker (Pack 7)
Source: Pack_7_Stops_Tracker/Stops_Tracker/PROMPT_Stops_Tracker.md, Stops_Tracker_reference_sheet.png, reference/01–10 (*.png). Code: src/indicators/stopsTracker.ts, src/ui/stopsTrackerMount.ts, tests/stopsTracker.test.ts, tests/audit_stopsTracker.test.ts.

| Rule | Source says | Code | Status |
|---|---|---|---|
| Stop classification (MBO) | Aggressor with no prior resting Add, same matching event or within chainMs (2 ms), at/through the trigger price, side consistent with the move; exchange stop flag preferred | stopsTracker.ts:80 (chainMs 2), :172–188 (initiator never a stop, not resting, at/through prev price, direction check), :182 (flag wins) | ✅ |
| Sequence handling | Process in sequence order; reorder out-of-order packets | stopsTracker.ts:111–127 (buffered insert by seq) | ✅ |
| Run grouping | Same side, within maxWindowMs 250 of the run's FIRST trade and maxRangeTicks 20 | stopsTracker.ts:263 | ✅ |
| Run record | side, volume, stopsCount, priceFrom, priceTo, startTs, endTs, vwap | stopsTracker.ts:31–52, :265–275 | ✅ |
| Filters / defaults | minVolume 50, minRangeTicks 0, minStopsCount 2, maxStopsCount 0 = none, onlyMultiLevel off | stopsTracker.ts:214–225; stopsTrackerMount.ts:101–109 | ✅ |
| Alert once per run | New stop run alert fires once, when it first passes filters | stopsTracker.ts:276; stopsTrackerMount.ts:216 | ✅ |
| Estimated mode | ≥15 same-side prints in 300 ms, ≥3 levels, within 2 ticks beyond swing / prior-session H/L; EST badge | stopsTracker.ts:352, :447–466; prior-day level stopsTrackerMount.ts:277–306; badge :611, :722 | ⚠ `adaptive: true` (stopsTracker.ts:352) widens the window / lowers the count on thin feeds; busy feeds keep 15 / 300 exactly. Documented extension, kept |
| Accumulation EXPONENTIAL | S(t)=S(t−1)·0.5^(Δt/halfLife)+run, halfLife 3 bars, default mode | stopsTracker.ts:486, :508–511 | ✅ (the 90 s time-mode half-life for tick charts is not implemented; bars only ⚠) |
| SUM / RESET / SLIDING / SAME_SIDE_SUM | As listed | stopsTracker.ts:512–531 | ✅ (T is unspecified; default 20 bars) |
| Units / symmetric | Contracts (default) or stops; symmetric optional, default overlapped positive | stopsTrackerMount.ts:113–114, :554–565 | ✅ |
| Sub-chart look | Pink #ff4fa3 sell, teal #3fe0d0 buy; gradient 0.85→0.05; 2 px line, 6 px glow; sell first, buy on top at 0.85; panel #1c1f26, grid #2a2e38; sawtooth jump + decay | stopsTrackerMount.ts:115–118, :533, :536, :567–601 (jump at :579), :591, :595, :598 | ✅ |
| Crosshair | Dashed vertical, circle on each series, boxed labels (series-colour border, dark fill, white text), `149` / `6.08` | stopsTrackerMount.ts:625–670, :658; stopsTracker.ts:756 | ✅ |
| Chart markers | Sell: pink spike under the low, offset 4 px, glow, height √vol clamped 6–18, volume label box; buy: teal above the high; optional vertical line; styles Spike/Triangle/Bubble/None | stopsTrackerMount.ts:119, :437, :441–449, :450, :455, :462–493 | ✅ |
| Tooltip | `Stop Run SELL · 149 contracts · 6 stops · 21,402.25 – 21,398.50 · 09:41:07.312` | stopsTrackerMount.ts:695 | ✅ |
| Stop pools | Dotted lines at swing H/L (pivot 5) labelled Low/High; dim once swept AND a stop run fired there | stopsTracker.ts:586 (pivots), :624 (poolFired); stopsTrackerMount.ts:124, :401, :415 | 🔧 fixed (was dimmed on the sweep alone) |
| Reversal signal on/off | Optional, off by default | stopsTrackerMount.ts:125 | ✅ |
| Reversal: sweep + sell-stop run + close back above within K = 3 | As stated; target fixed R, default 2R | stopsTracker.ts:647, :706–720 | ✅ |
| Reversal: "sell accumulator decaying while buy stops start rising" | Part of the long conditions | stopsTracker.ts:716 (decaying), :647 `needOppositeRise: false`; the mount uses the out-of-sample study's rule, stopsTrackerMount.ts:350 | ⚠ the opposite-side-rising leg is optional and picked by the study, not always required. Kept (the signal is off by default and graded UNPROVEN); user decision |
| Reversal stop | Below the run's lowest price minus a buffer | stopsTracker.ts:719–722: lowest of the run low AND the sweep→reclaim bar lows, minus 0.1 ATR | ⚠ slightly wider than the literal spec. Kept because the roadmap's study results depend on it; user decision |
| Alert JSON | `{"event":"STOP_HUNT_LONG","run_volume",…,"swept_level","entry","stop","target"}` | stopsTrackerMount.ts:357 | ✅ |
| Help-text limitation | Stops triggered ≠ entries or exits | stopsTrackerMount.ts:51 | ✅ |
| Candle colours (blue down / white up) | From the reference chart | Chart theme, not this indicator | ⚠ out of scope |

Tests added: tests/audit_stopsTracker.test.ts (13 tests) covering:
- the pack defaults;
- MBO positive, negative and exchange-flag cases;
- the window measured from the first trade (0 / 200 / 260 ms);
- a 20-tick range staying in one run and 21 ticks splitting it;
- the minVolume / minStops filters and alert de-duplication;
- EXPONENTIAL decay (149 → 74.5 at 3 bars → 37.25 at 6 bars) and the sawtooth jump;
- SAME_SIDE_SUM;
- `149` / `6.08` formatting;
- poolFired (low, the high mirror, and negative cases).

All pass, run together with tests/stopsTracker.test.ts.

Fixes:
- stopsTracker.ts:620–628: new pure `poolFired(pool, runs, starts)`. A pool counts as spent only when it was swept AND a same-side stop run traded through it (SELL at a low, BUY at a high), starting on the sweep bar or later.
- stopsTrackerMount.ts:31 (import) and :398–401: stop-pool lines now dim (alpha 0.35) only when `poolFired`. Before, they dimmed on the sweep alone. This follows pack §5: "dim once price has swept the level and a stop run has fired there". Visible change: a swept High/Low line with no stop run now stays bright (0.85) up to the sweep bar.


## Prop firm calc — Drawdown ÷ 7 (Pack 8)
Source: Pack_8_Drawdown_Divide_By_7/Drawdown_Divide_By_7/PROMPT_Drawdown_Divide_By_7.md, Drawdown_Divide_By_7_reference_sheet.png, reference/01–12 (*.png). Code: src/exec/propCalc.ts, src/ui/propCalcMount.ts, tests/propCalc.test.ts, tests/audit_propCalc.test.ts.

| Rule | Source says | Code | Status |
|---|---|---|---|
| Account / max loss defaults | 50k account, $2,000 max loss; presets 25k / 50k / 100k / 150k | propCalcMount.ts:83–92 | ✅ |
| Risk rule | Risk = remaining drawdown ÷ 7 (divisor 3–15) | propCalc.ts:71 (clamp), :87; propCalcMount.ts:401, :442 | ✅ |
| Worked numbers | $2,000 → $285.71; after a loss → $1,714.29 → $244.90 (video: ~$285 / $1,715 / $245); 8-row ladder to $679.83 / $97.12; ~34 % left after 7 losses | propCalc.ts:116–125 (ladder), :149–166 (replay). Cents are kept; the video rounds | ✅ |
| Bad streak can't wipe the account | Each loss is 6/7 of the one before | propCalc.ts:121–122 | ✅ |
| Limit trails up after a win | Back to ~$2,000 of room and ~$285 risk | propCalc.ts:74–78, :159 | ✅ |
| Floor | trailing: min(peak − maxDD, start [lock]); static: start − maxDD; lock on by default | propCalc.ts:74–78; propCalcMount.ts:98–99 | ✅ |
| Drawdown types | Trailing intraday (default) / end-of-day / static | propCalc.ts:16, :158; propCalcMount.ts:98, :399 | ✅ |
| Daily limit | budget = min(÷N, daily remaining ÷ 2) | propCalc.ts:89–96 | ✅ |
| Per contract / contracts | stop × point value + round-turn commission ($1.24 MNQ); floor(budget ÷ perContract); actual = contracts × perContract | propCalc.ts:97–99 | ✅ |
| Contracts = 0 | Red warning text + micro suggestion (NQ→MNQ, ES→MES, GC→MGC, CL→MCL) | propCalc.ts:69, :108; propCalcMount.ts:349–351, :467 | ✅ (for non-futures the app rewords "1 contract" to "the minimum size (…)") |
| Losses to min | ceil(ln(perContract·N / remaining) / ln((N−1)/N)) | propCalc.ts:104 | ✅ (example table: $1,715 and $37.24 → 13) |
| NEXT IF LOSS | $1,715 − actual $216 = $1,499 → $214 | propCalc.ts:285–293 (propPlan ifLoss uses the position's actual cash risk); shown at propCalcMount.ts:468 | ✅ |
| Stop modes | ticks / points / price / ATR×k (default ATR(14)×1.5); 2R target | propCalcMount.ts:109–115, :410 | ✅ |
| Table palette | green #1f8f5f, red #ff4d5e, panel #0e1016 | propCalcMount.ts:659–660, :669 (green / red); the panel uses the app theme | ⚠ panel colour follows the app theme; kept |
| Alerts | Remaining < 25 % of max; contracts = 0 | propCalc.ts:108–109 (shown as warnings in the panel, not push alerts) | ⚠ the Pine `alert()` idea is shown as warnings; kept |
| Web calculator | Trade log; cash stack (green / dashed max / red floor); chart; Monte-Carlo ÷N vs fixed; localStorage in try/catch; CSV | propCalcMount.ts:437–441, :474, :477, :530, :158–174, :620–626; propCalc.ts:190–228 | ✅ |
| Help note | Controls size, no edge; check the firm's terms | propCalc.ts:65–66; propCalcMount.ts:480 | ✅ |
| Pack's own table vs its formula | The example table shows actual risk $216 (= 6 × 36, no commission); the formula includes the $1.24 commission (→ $223.44) | propCalc.ts:99 follows the formula | ⚠ the pack contradicts itself; the formula is kept |

Tests added: tests/audit_propCalc.test.ts (11 tests) covering:
- frames 04–05: $285.71, which floors to 285;
- frames 06–07: $1,714.29 → $244.90, and 1,715 ÷ 7 rounds to 245;
- frame 08: 7 straight ÷7 losses do not breach the account ($679.83 / $97.12 left), while a flat $286 × 7 does;
- frames 09–11: a win trails the floor to 48,314.29, giving $2,000 of room and $285.71 risk;
- the worked-numbers ladder;
- the floor cases;
- the example table: $1,715 → $245, 6 MNQ, 13 losses to min, NEXT IF LOSS $1,499 → $214;
- the daily cap;
- the divisor clamp (3–15) and the micro map;
- the contracts = 0 and < 25 % warnings.

All pass, run together with tests/propCalc.test.ts.

Fixes: none. No real mismatch with the pack was found.

Side note (not a pack rule): `breached` uses `remaining <= 0` with no epsilon (propCalc.ts:86, :162). Losing exactly 7 × (2000/7) leaves about 1e-12 of floating-point residue, so the account is not flagged as breached. `simulate` uses a 1e-9 tolerance (propCalc.ts:207). Not changed.


## DRT Predictor (Pack 9)
Source: Pack_9_DRT_Predictor/DRT_Predictor/PROMPT_DRT_Predictor.md, TRANSCRIPT_DRT.txt, DRT_Predictor_reference_sheet.png, reference/01–15 *.png. Code: src/indicators/drtPredictor.ts, src/ui/drtPredictorMount.ts, src/drawing/geometry.ts (drtPredFibPlan), src/drawing/primitives.ts (case 'drtpredfib'), tests/drtPredictor.test.ts, tests/drtPredFib.test.ts, tests/audit_drtPredictor.test.ts (new); docs/ROADMAP.md v1.42.18 / v1.42.20.

| Rule | Source says | Code | Status |
|---|---|---|---|
| Dealing range | DR high = highest high, DR low = lowest low of the leg; confirmed swing pivots, default 10 | Last confirmed major swing high and low (pivot 10); the range is the extremes since the older one (drtPredictor.ts:236-265, 67) | ✅ |
| Range mode Auto / HTF / Manual | An input | Auto only. The Manual case is covered by the separate DRT Predictor fib drawing tool (geometry.ts:419) | ⚠ HTF mode not built |
| Initial consolidation | 6–20 bars with high − low ≤ 1.5 × ATR(14), or drawn by hand | consMin 6 / consMax 20 / consK 1.5 with ATR(14). Picks the longest window holding the leg's origin extreme (drtPredictor.ts:322-349, 67; drt.ts:113) | ✅ |
| Worked example | 1.16688 / 1.16188 = 50 pips → −1 1.15688, −2 1.15188, −3 1.14688. The real low 1.14686 is 0.2 pip away | consolidationDeviations (drtPredictor.ts:95-98). Exact, and reproduced from bars (audit tests) | ✅ |
| Deviation direction / count | Away from the consolidation in the breakout direction; +1/+2/+3 for buy programs; default 4 | dir −1 goes below the low, +1 above the high; devs 4 (drtPredictor.ts:95-98, 67) | ✅ |
| Consolidation box colour | #2962ff at 60 % transparency | Was alpha 0.35 → now 0.4 (drtPredictorMount.ts:178). The fib tool was yellow #f2b705 at 0.12 → now #2962ff at 0.4 (primitives.ts:319-320) | 🔧 |
| Deviation lines | Thin blue, extended right, labelled `−1 SD 1.15688`; ★ confluence drawn thicker | Were light blue #5b8cff and dashed → now #2962ff solid 1 px, 2 px with ★ (drtPredictorMount.ts:189). The fib tool was yellow dotted → now #2962ff 1/2 px (primitives.ts:323-324). Its label stays "−1 dev (…)" (drtPredFib tests depend on it) | 🔧 (label ⚠) |
| Confluence ★ | Within a tolerance in pips of a prior-day/week H/L, an HTF DRT level or an HTF FVG CE | Tolerance is 0.15 × ATR, not pips. Checks the current range's DRT levels and DR H/L plus PDH/PDL/PWH/PWL. HTF DRT levels and HTF FVG CE are not checked (drtPredictor.ts:493-514) | ⚠ partial; unit is ATR, not pips |
| DRT grades | 50 = midpoint; 75 = midway between 50 and the high; 25 = midway between the low and 50; optional eighths | drtLevels gives 0.25 / 0.5 / 0.75 and 12.5 / 37.5 / 62.5 / 87.5 (drtPredictor.ts:80-83). Range 1.16688 / 1.14688 → 1.15188 / 1.15688 / 1.16188 | ✅ |
| DRT level colours | DR H/L blue, 75/25 orange #ff9800, 50 red #f23645, extended right from the range start; eighths dotted | drtPredictorMount.ts:160-165 match. Fib tool: 50 was #ff4d4d and 25/75 were #ff9f43 → now #f23645 / #ff9800 (primitives.ts:309) | ✅ chart / 🔧 fib |
| Zones (definition) | Extreme premium 75→high, premium 50→75, discount 25→50, extreme discount low→25 | drtZone (drtPredictor.ts:88-92) | ✅ |
| Zone colours | Extreme premium #f23645 at 55 % transparency, premium and discount at 88 %, extreme discount #4cff4c at 45 %. A zone price has left fades to 85 % | Was 0.22 / 0.07 / 0.06 / 0.18 when live and 0.08 / 0.07 faded → now 0.45 / 0.12 / 0.12 / 0.55 live, 0.15 faded for the extreme zones (drtPredictorMount.ts:136-141). The fib tool keeps the drawing's own fill alpha (primitives.ts:303-306) | 🔧 chart / ⚠ fib |
| Dashboard | `Price at 82% → EXTREME PREMIUM` | zoneTxt (drtPredictorMount.ts:68) | ✅ |
| Bearish OB | Highest up-close candle in the DR-high area, boxed open → high, extended right, MT 50 % dashed | Up-close candle with high ≥ 75 DRT and the highest high, open → high, MT dashed (drtPredictor.ts:352-379; drtPredictorMount.ts:217-236) | ✅ ("DR-high area" read as extreme premium) |
| Bullish OB | Down-close candle(s) in the extreme discount; consecutive candles merged ("two consecutive down-close candles") | Lowest down-close candle with low ≤ 25 DRT; same-colour neighbours merged, low → open (drtPredictor.ts:358-378). The merge is capped at 3 candles, which the source doesn't specify | ✅ (cap ⚠) |
| Body-only option | Option: body only | Not built; always open → high or low → open | ⚠ |
| MT validity | MT touched with no body close beyond = respected; a body close beyond = failed (greyed) | drtPredictor.ts:380-386; grey fill when failed (drtPredictorMount.ts:219-221) | ✅ |
| High-probability OB ★ | In the extreme zone and at an FVG's CE; thicker border + ★ | An FVG CE inside the OB (drtPredictor.ts:530); 2 px border and "★ at CE" (drtPredictorMount.ts:225, 236) | ✅ |
| FVG definition | Sell-side imbalance high[0] < low[2]; buy-side low[0] > high[2]; min 0.1 ATR | drtPredictor.ts:517-528 | ✅ |
| FVG drawing | Blue #2962ff at 50 % transparency; CE 50 % dashed; faded once balanced through the CE | Was 0.22 → now 0.5 (drtPredictorMount.ts:200). CE dashed and balanced logic: drtPredictor.ts:524-526, drtPredictorMount.ts:203-208 | 🔧 |
| BPR / inversion FVG | Options: box the overlap of a bullish and bearish FVG; highlight an inversion FVG on a DRT level | Not built | ⚠ not built (optional features) |
| Internal liquidity | Internal swing H/L (pivot 3) inside the range, short dotted lines labelled `$`, removed once swept | intPivot 3 (drtPredictor.ts:446-451, 533-541); drawn at drtPredictorMount.ts:239-255 | ✅ |
| External liquidity | BSL above the DR high, SSL below the DR low | drtPredictorMount.ts:170-171 | ✅ |
| Equal H/L | ≥ 2 pivots within eqTol (2 pips), labelled EQH / EQL | eqTolAtr 0.1 × ATR; labels "EQH $" / "EQL $" (drtPredictor.ts:539; drtPredictorMount.ts:254) | ⚠ tolerance in ATR, not pips |
| Sweep ✕ + alert | Mark a sweep with ✕ | A swept level is hidden; no ✕ mark (drtPredictorMount.ts:243) | ⚠ not built |
| Stop-run anchoring | ≥ 2 equal lows; a wick through that closes back inside within 3 bars → DR low = the equal-lows price, not the wick [INFERRED] | drtPredictor.ts:280-312 (also requires the wick to be within 1 ATR of the level). Wick drawn as "wick (not used)" (drtPredictorMount.ts:166-167). Tested | ✅ |
| Anchoring the other end to candle bodies | Transcript: "the equal lows and the bodies of these candles up here, not the wicks" | Only the equal-lows / equal-highs end is anchored; the opposite end still uses the wick | ⚠ ambiguous (the PROMPT's detection rule covers only the equal-lows price) |
| 9:00 timing | 09:00, America/New_York, a vertical line each day; 9 AM turn = the 9:00 bar (±1 intraday) is the session extreme and sits in an extreme zone | nineMin 540 NY (drtPredictor.ts:409-419, 543-557); lines and label at drtPredictorMount.ts:258-276. The turn checks only the exact 9:00 bar | ✅ (±1 ⚠) |
| SELL program | Extreme premium + bearish OB + MT touched, no body close above + optional 9 AM; entry on the confirmation close; SL above the OB high + buffer | drtPredictor.ts:456-477 (slBufAtr 0.1 × ATR) | ✅ |
| Targets | Internal liquidity → 50 DRT → 25 DRT → bullish OB → DR low / SSL | One selectable target from [50, 25, range extreme], default 50 DRT (drtPredictor.ts:470-471). Internal-liquidity and opposite-OB targets are not offered | ⚠ partial |
| BUY program (mirror) | Mirror in the extreme discount at a bullish OB; targets 50 → 75 → DR high | drtPredictor.ts:463-471 | ✅ |
| Labels | `SELL PROGRAM` / `BUY PROGRAM` with TP lines and R multiples | drtPredictorMount.ts:279-312 | ✅ |
| Fib tool program | (not in the pack; a hand-drawn variant) Entry at the zone edge 75/25 DRT, stop at DRH/DRL + 0.1 ATR | geometry.ts:419-458 | ⚠ the pack's stop is above the OB high; the fib tool has no OB, so it uses the range end |

Tests added: tests/audit_drtPredictor.test.ts, 17 tests:
- default parameters;
- 50-pip consolidation;
- −1/−2/−3 SD (1.15688 / 1.15188 / 1.14688) and the 0.2-pip error to the real low 1.14686;
- the +SD mirror;
- 25/50/75 DRT and the eighths for 1.16688 / 1.14688;
- deviations coinciding with the DRT grades;
- zone boundaries and the 82 % example;
- the detector on lesson-shaped bars: range, consolidation and ★ confluence;
- bearish OB respected and failed;
- bullish OB merge and low → open box;
- sell-side and buy-side FVG definitions, CE and balanced;
- equal-lows stop-run anchoring;
- fib-tool colours (blue consolidation and deviations, red 50, orange 25/75).

Result: `npx vitest run tests/audit_drtPredictor.test.ts tests/drtPredictor.test.ts tests/drtPredFib.test.ts`, 3 files, 30/30 pass.

Fixes (all visual; no detector or signal logic changed):
1. drtPredictorMount.ts:136-141: zone opacities raised to the pack's values. Live: extreme premium 0.45, premium 0.12, discount 0.12, extreme discount 0.55. Faded extreme zones: 0.15. Before, every zone was 2–3× fainter than §2.3 specifies.
2. drtPredictorMount.ts:178: consolidation box alpha 0.35 → 0.4 (#2962ff at 60 % transparency).
3. drtPredictorMount.ts:189: deviation lines in #2962ff, solid and thin, thicker only with ★ (they were a lighter blue and dashed). This matches §2.1 and frame 03.
4. drtPredictorMount.ts:200: open FVG fill alpha 0.22 → 0.5 (#2962ff at 50 %, §2.6 / frame 09).
5. primitives.ts:309: the DRT Predictor fib's 50 DRT is now #f23645 and its 25/75 DRT #ff9800. They were #ff4d4d / #ff9f43. The drtfib case at line 247 belongs to the other DRT model and was not touched.
6. primitives.ts:319-324: the DRT Predictor fib's consolidation box and deviation lines changed from yellow #f2b705 to blue #2962ff. The box alpha is 0.4; deviation lines are solid, 2 px with ★. The pack specifies blue (§2.1, frames 02–03).


## CRT Pro (Pack 10)
Source: packs/Pack_10_CRT_Master_Replica/CRT_Master_Replica/PROMPT_CRT_Master_Replica.md, CRT_Master_Replica_reference_sheet.png, reference/01–21 (frames 02, 03, 05, 06, 13, 15, 17, 18 checked closely).
Code: src/indicators/crt.ts, src/ui/crtMount.ts, src/ui/crtScanMount.ts (it uses crtParamsOf/runCrtTf, so it inherits the changes; not edited), tests/crt.test.ts, tests/audit_crt.test.ts. Roadmap: v1.42.29 / .30 / .31 (docs/ROADMAP.md:1047–1069; not edited).

| Rule | Source says | Code | Status |
|---|---|---|---|
| Mother candle C1 | closed TF candle; high = CRH, low = CRL | crt.ts:161–162, runCrtTf feeds closed TF candles only (crtMount.ts closedTf filter) | ✅ |
| Sweep C2 | next TF candle trades below CRL (bull) / above CRH (bear) | crt.ts:164–166; both sides swept = none | ✅ |
| Confirmation | C2 closes back inside → confirmed; tConf = C2 close | crt.ts:164–165, 183 | ✅ |
| Unconfirmed | "Before C2 closes, the setup is unconfirmed"; frame 06 shows the entry zone while price is still below CRL | was: forming candle had to be back inside already. Now one-sided sweep is enough (`live` flag) crt.ts:161–174, 401 | 🔧 |
| Quality filter | range ≥ 0.8 ATR14; sweep ≤ 50 % range; close back ≥ 10 %; close in own top half; all toggles; HTF bias optional | crt.ts:69–72, 169–174 (close rules skipped while live). HTF-bias rule not implemented | ✅ (HTF bias ⚠ missing, optional [INFERRED]) |
| TP1 | CRL + 0.5 × range → 4008.80 | crt.ts:186; test reproduces 4008.80 | ✅ |
| TP2 | CRL + 0.90 × range [INFERRED, input]; alert 4018.60 (≈ 0.895) | crt.ts:66, 187; 0.90 → 4018.72, input 0.8952 → 4018.60 (test). Frames 06 and 18 show the TP2 line exactly at the mother candle's OPEN (4018.60) — TP2 may really be C1's open | ⚠ kept 0.90 input as the spec instructs |
| TP3 | = CRH, label `CRH 1H \| TP3` | crt.ts:188; crtMount.ts:400 | ✅ |
| Bear mirror | all mirrored | crt.ts:186–189 (dir), crtMount.ts:400–401 labels; test covers bear Fibo band | ✅ |
| SL | C2 sweep extreme ∓ buffer (ATR input) | crt.ts:67, 189 | ✅ |
| Setup end | at TP3, SL, or newer CRT on same TF | crt.ts:376–393 | ✅ |
| Entry 1 CRT Fibo zone | blue box BELOW the swept low, `1H Entry 3989.21 – 3991.19`, shown before confirmation; [INFERRED] retrace 0.618–0.705 of sweep leg OR extension band beneath CRL; levels as inputs | was: retrace of sweep→close, which always sits ABOVE the swept low and cannot reproduce the frame. Now default = band beneath CRL at 0.21–0.29 × range (CRL 3996.40 − 0.21/0.29 × 24.80 = 3991.19 / 3989.21 exactly); retrace kept as option. crt.ts:51–53, 73–75, 266–270; settings crtMount.ts:48–50, 88–90, 117–119, 162–164; label crtMount.ts:383 | 🔧 |
| Entry 1 fill | (not specified) | fills only after confirmation, from C2 close (crt.ts:272) — a fill inside C2 would use an SL not yet known | ⚠ kept |
| Entry 1 marks | `ENTRY ZONE` text + small ▲ | only the `1H Entry a – b` label (crtMount.ts:383); "ENTRY ZONE" in frames 07/08 looks like a video caption | ⚠ |
| Entry 2 iFVG | FVG closed through (inverted) in the CRT leg; line at its edge `iFVG ▲`; wait for move away then return; limit at line | crt.ts:276–297; crtMount.ts:386 | ✅ |
| Entry 3 Demand/Supply | FVG-based zone in signal direction `DM 1H`/`SP 1H`; order at TOP (bull); removed when broken or TP2; min ATR × 0.1 | crt.ts:79, 300–313, 254–255; crtMount.ts:387 (orange border when active) | ✅ |
| Entry 3 alert SL/RR | "(5m Zone) BUY LIMIT 3998.20, SL 3993.80, Target 4018.60, RR 4.6" | limit = DM top matches frame 02 (DM box top ≈ 3998.2); the alert's SL 3993.80 is NOT the CRT sweep SL (sweep ≈ 3989.9) — the zone has its own stop the spec never defines. Code uses the CRT SL (crtMount.ts:307) so RR would read ≈ 2.4 for this frame. Alert names the model instead of "5m Zone" | ⚠ |
| Entry 4 Golden Zone | `GD 1H` orange 0.5–0.618 of current impulse swing; follows swing; locks on touch; entry at zone | crt.ts:80–81, 316–347 (fib 1 = sweep low as in frame 18); crtMount.ts:388; test | ✅ |
| Manipulation | grey box over the sweep, `▲ Manipulation` | crtMount.ts:403–406 | ✅ |
| TP1 partial / BE | close 50 % at TP1, SL to break-even [INFERRED] | crt.ts:83, 220, 230–235 | ✅ |
| TP2 close all | rest at TP2; TP3 extended target only | crt.ts:236–240 | ✅ |
| RR | (TP2 − entry)/(entry − SL) | crtMount.ts:305–307 | ✅ |
| TP-rate table | confirmed only, last 100, `64% (59)` when n < 100, TF/TP1/TP2/TP3, white card | crt.ts:426 (setups list never holds unconfirmed), crtMount.ts:486; test reproduces 64/44/36 (59) | ✅ |
| Order results row | `94 orders · +99.3 RR · Win 57% · Avg 2.6 RR` | crt.ts:433–441, crtMount.ts:491; "Avg" = average R of the WINS — the only reading consistent with the reference numbers (54 × 2.58 − 40 = 99.3); test | ✅ |
| Table caption | `SYMBOL · TF chart · date` | date was missing; now `SYM · 15m chart · Nov 12, 2026 · confirmed CRTs only, last 100` crtMount.ts:492–493 | 🔧 |
| Status dashboard | `30m Waiting ○` · `1H TP1 ✔ ●`; frame 17 `1H BULL ●` for a confirmed CRT | was `1H BULL Confirmed ●` / `1H BULL TP1 ✔ ●`; now `1H BULL ●` / `1H TP1 ✔ ●` (unconfirmed keeps `1H BULL Unconfirmed ●`) crtMount.ts:465–469 | 🔧 |
| TF defaults | TF1/2/3 = 30m/1H/4H; only TFs above chart TF | crtMount.ts:68–70, 260 | ✅ |
| Unconfirmed toggle | `Show Unconfirmed CRT + HTF Candles` on by default; `Show Entry Zone Preview` | crtMount.ts:74, 147–148 (FORM), 432 | ✅ |
| HTF candles | last N (3) to the right of price, TF label, teal #139a7a / red #f2364a | crtMount.ts:100, 194, 432–454 | ✅ (dashed sweep→mother link + ▲ not drawn ⚠ cosmetic) |
| Alerts text | `CRT 1H BULL 🟢 \| SYM` / TP1 (50%) / TP2 / TP3; zone alert BUY LIMIT/SL/Target/RR; brand replaced | crtMount.ts:302, 307 ("TP1 (50%)" is fixed text even if the partial setting changes ⚠) | ✅ |
| No repaint / stats | closed HTF bars; TP counts only if touched before SL (same bar = SL first) | crt.ts:376–390 | ✅ |

Tests added: tests/audit_crt.test.ts (7 tests)
- Reference levels: TP1 4008.80, TP3 4021.20 exact; TP2 4018.72 at default 0.90, 4018.60 at 0.8952; SL = sweep − 0.05 ATR.
- CRT Fibo zone `1H Entry 3989.21 – 3991.19` from CRL 3996.40 / range 24.80, below the swept low, shown while the sweep candle is still forming below CRL (Unconfirmed, not counted).
- Bear mirror of the Fibo band (above CRH, limit at its lower edge); retrace option still works.
- Unconfirmed one-sided sweep vs both-sided; confirmed still needs the close back inside.
- Golden Zone follows the swing 105 → 107, locks on touch at 102, 50 % at TP1 + rest at TP2 R value.
- TP-rate table `64% / 44% / 36% (59)`; unconfirmed setup excluded.
- Order row `94 orders · +99.3 RR · Win 57% · Avg 2.6 RR`.
- tests/crt.test.ts: the three tests asserting the old retrace Fibo price now pass `fibMode: 'retrace'` explicitly (RET const).
Result: `npx vitest run tests/audit_crt.test.ts tests/crt.test.ts` → 2 files, 14 tests passed.

Fixes:
1. crt.ts:51–53, 73–75, 266–270 — CRT Fibo zone default = band 0.21–0.29 × range beyond the swept end (below CRL for bull), reproducing the reference `3989.21 – 3991.19` exactly and sitting below the swept low as the spec/frames show; old retrace kept behind `fibMode: 'retrace'`. crtMount.ts settings: `fibExt` toggle + `fibExtA/B` inputs (48–50, 88–90, 117–119, 162–164). Side effect: CRT_DEFAULTS users (src/exec/flipSignals.ts `crt`, scripts/crtStudy.ts, the CRT scan) now get the new Fibo band, which fills less often (only when price returns below CRL − 0.21R after confirmation and above the SL).
2. crt.ts:161–174, 401 — unconfirmed CRT shows as soon as the forming candle sweeps one side (spec: unconfirmed until C2 closes; frame 06); close-based quality rules wait for the close.
3. crtMount.ts:465–469 — status rows match the reference wording (`1H BULL ●`, `1H TP1 ✔ ●`).
4. crtMount.ts:492–493 — TP-table caption gets the date (`SYMBOL · TF chart · date`).


## MSNR Levels (Pack 11)

Source: Pack_11_MSNR_Levels/MSNR_Levels/PROMPT_MSNR_Levels.md, MSNR_Levels_reference_sheet.png, reference/00–08b*.png ("MSNR in 3 minutes", Order The Market).
Code: src/indicators/msnr.ts, src/ui/msnrMount.ts, src/ui/msnrScanMount.ts, tests/msnr.test.ts, docs/ROADMAP.md v1.42.32/33/36–38/42.

Note: v1.42.33 applied a later user "MSNR Levels guide" (touch 0.05 ATR, OCL colour change AND ≥ 1 ATR, any-close flips, A+ score, precision mode); v1.42.36–42 added QM early stage, trade boxes, QM entry modes. Those were not undone; none of them changes a level's price definition.

| Rule | Source says | Code | Status |
|---|---|---|---|
| Core rule | Exact LINES from candle opens/closes, not wicks (except CE) | All level prices come from swing `body` (msnr.ts:167-180) or close/open (OCL msnr.ts:372); CE uses wick midpoint (msnr.ts:401,403) | ✅ |
| Swings | Confirmed pivots, len 5 left = right; optional ATR zig-zag filter | msnr.ts:183-195, default pivot 5 msnr.ts:70; zig-zag filter not built | ✅ / ⚠ optional filter absent |
| Swing-high body | max(bull close, bear open) at the peak; option bull close only; fallback body top | msnr.ts:167-172 (bodyMode 'junction' / 'close') | ✅ |
| Swing-low body | min(bear close, bull open); fallback body bottom | msnr.ts:175-180 | ✅ |
| Classic A | swing high, pullback, later high within 0.25 ATR of first body level; line at first peak's body; pink #ff5c8a dots at both peaks; resistance → sells | msnr.ts:288-300 (tol msnr.ts:72, pullback = swing low between :295, side −1); dots msnrMount.ts:564; colour msnr.ts:42 | ✅ (code also accepts the 2nd peak's body within tol, not only its top — lenient, kept ⚠) |
| Classic V | mirror; purple #a78bfa; support → buys | msnr.ts:301-313, colour msnr.ts:42 | ✅ |
| QML sell | H, HH, break below last low (MSS, by close default on); QML = body of H before HH; MSS = broken low; QM box from HH down to QML; teal #5eead4, MSS yellow #facc15 | msnr.ts:316-328 (qmlMssClose msnr.ts:76); box msnrMount.ts:525-537; MSS line #facc15 msnrMount.ts:539-541 | ✅ |
| QML buy | mirror, QM box pink/red | msnr.ts:329-337; box #ff5c8a msnrMount.ts:528 | ✅ |
| RBS | swing-high body, candle CLOSE above, later retest from above; green #4ade80; "now support"; ▲ on retest; chain of levels | msnr.ts:342-350, retest msnr.ts:239-241; "now support" msnrMount.ts:571; every swing high flips (chain) | ✅ |
| SBR | mirror; yellow #fde047; "now resistance"; ▼ on retest | msnr.ts:351-359; msnrMount.ts:571 | ✅ |
| OCL | abs(open − prev close) ≤ 0.02 ATR; keep only colour change OR next body ≥ 1.5 ATR (INFERRED, input); purple #c084fc; return → BUY below / SELL above | msnr.ts:362-373 (tol :78; default mode 'both' + 1.0 ATR from the later guide, :79-80; 'either' mode = pack's OR); side = impulse colour :372 | ⚠ default filter is the later guide's (AND, 1 ATR), pack's OR/1.5 ATR selectable; kept |
| Trendline | through last 2 body swings, extended; pink dots on touches; 3rd touch ▼/▲ + alert; BREAK on candle close through; ★ strong setup on confluence | msnr.ts:376-387 (body anchors), 3rd touch msnr.ts:229-236, break msnr.ts:210-216, ★ msnr.ts:264; dots on the 2 anchors only msnrMount.ts:557; BREAK msnrMount.ts:614 | ✅ / ⚠ break needs close beyond breakTol 0.1 ATR ("break confirmation" input); later touches not dotted |
| CE W 50% | sweep of prior swing low/high, close back inside; wick ≥ 1.5 × body; CE = (body bottom + low)/2; red #f43f5e "Wick 50%", "Sweep" line; HTF default 1H, closed candles, label "HTF · 1H" | msnr.ts:390-405 (ceMinWick :81); Sweep line msnrMount.ts:565-568; ceTf 1H msnrMount.ts:88; closed HTF bars msnrMount.ts:300; label msnrMount.ts:346 | ✅ |
| Lifecycle | fresh solid; tested dashed after first touch; broken = body close through > breakTol, grey then deleted after N bars | msnr.ts:198-244 (broken :210); dashed msnrMount.ts:551; grey dotted + keepBroken 30 msnrMount.ts:505-521, :101 | ✅ |
| Touch | wick reaches level ± touchTol | msnr.ts:211 (touchTol 0.05 from the later guide, :73) | ✅ |
| Rejection | touch + close back on original side, body ≥ 40 % of candle; ▲ BUY blue #3b82f6 / ▼ SELL red #ef4444 | msnr.ts:226-242 (rejectBody 0.4 :82); colours msnrMount.ts:181-182 | ✅ (code also requires the candle colour to point away from the level — kept ⚠) |
| Fresh-only / max / lookback | fresh-only option; max 5 per type; lookback 500 | msnrMount.ts:90-92; msnr.ts:707-720, :83 | ✅ |
| Confluence | 2+ types within tol → thicker line + label "A + OCL" | msnrConfluence msnr.ts:723-736; width 2.6 + `★ A + OCL` msnrMount.ts:550, :574 | ✅ |
| Dashboard | nearest level above/below with type and distance in pips/points; fresh counts per type | msnrMount.ts:853-860 — distance was ATR only | 🔧 fixed (msnrMount.ts:857 now shows points and ATR) |
| Alerts | TOUCH_<TYPE>, REJECT_<TYPE>, QML_MSS, RBS_RETEST, SBR_RETEST, TRENDLINE_3RD_TOUCH, TRENDLINE_BREAK, CE_SWEEP, CONFLUENCE; JSON payload | msnrEvent msnrMount.ts:166-171; QML_MSS / CE_SWEEP / CONFLUENCE msnrMount.ts:401-408; JSON msnrMount.ts:380 | ⚠ TOUCH_<TYPE> not emitted (would fire on every touching bar); others ✅ |
| Strategy twin | rejection entries, SL beyond wick, TP next opposite level or fixed R | msnrPlan msnr.ts:635-666 (SL beyond wick + 0.15 ATR, TP1 next level or 2R), msnrOutcome :672-692 | ✅ (buffer/TP2 from the later guide) |
| Scan | (not in pack) | msnrScanMount.ts:284-329 uses runMsnr with the chart's settings (+QML forced on) | ✅ no contradiction |

Tests added: tests/audit_msnr.test.ts (8 tests) — colours/labels; defaults; A-Level at max(bull close, bear open) = 110.05 not the 110.15 wick; QML at 110 (not 110.1 wick), MSS 103.9, head 114.1 above the QML; RBS retest = "now support" bar; OCL needs open = previous close within 0.02 ATR (100 → OCL, 100.2 → none); CE exact 50 %: (101 + 98)/2 = 99.5 swept 99.9, mirror (109 + 112)/2 = 110.5, short wick (1.2 < 1.5 × 1.0) → none; lifecycle fresh → tested (wick touch, BUY on 47 % body) → still tested on wick-only pierce → broken on body close; small-body touch (14 %) → tested, no signal. `npx vitest run tests/audit_msnr.test.ts tests/msnr.test.ts`: 28/28 pass.

Fixes:
- src/ui/msnrMount.ts:857 — dashboard nearest-level rows now show the distance in price points (`… 1.23 pts · 0.8 ATR`) as the pack specifies ("distance in pips/points"); the ATR distance is kept.


## Confirmation Entry OB (Pack 12)
Source: packs/Pack_12_Confirmation_Entry_OB/Confirmation_Entry_OB/PROMPT_Confirmation_Entry_OB.md, the reference sheet, reference/01–15 (GBPUSD 15m Part 1/2, XAUUSD 1H "3 minutes").
Code: src/indicators/confEntry.ts (the Pack 12 engine; v1.42.40 "APA" in src/indicators/apa.ts wraps it: `runApa` calls `runConfEntry` at apa.ts:187 and adds AOL/LE modules), src/ui/confEntryMount.ts (drawing, now shared with APA), src/ui/confEntryScanMount.ts, tests/confEntry.test.ts.

| Rule | Source says | Code | Status |
|---|---|---|---|
| Swing pivots | length 5 on 15m, left = right, confirmed only | confEntry.ts:55 (pivot 5), ceSwings confEntry.ts:166–178 (confirmed p bars later) | ✅ |
| Bearish structure | close below last swing low while last swing high < previous (LH → LL); bullish mirror | confEntry.ts:218–231 (BOS by close, `bosByClose` default true) | ✅ |
| BOS lines | dashed, labelled BOS | confEntryMount.ts:505–511 | ✅ |
| Swing labels HH/HL/LH/LL | small, optional | confEntryMount.ts:513–520, off by default (:93) | ✅ |
| Fib (bearish) | 1.0 at the latest lower high → 0.0 at the latest lower low, updates on new LL | confEntry.ts:234–258 (anchor = latest swing high, 0 = lowest low since; extends with each new low) | ✅ (⚠ code extends on every new low, not only a *confirmed* LL swing — matches "update when a new LL forms" in spirit) |
| Fib (bullish) | 0.0 at higher low → 1.0 at higher high | confEntry.ts:234–258 | ✅ |
| 0.5 equilibrium | 1.33967 → 1.33368 gives 1.33667 | ceFibLevel confEntry.ts:148 (= 1.336675, TV shows 1.33667) | ✅ |
| Premium / discount | sell only in 0.5–1; buy only in 0–0.5 | zone check confEntry.ts:305–313 | ✅ |
| Fib drawing | 0/0.5/1 grey, 0.5 green, labels `0.5 (1.33667)`, optional 0.618/0.705/0.79 | confEntryMount.ts:494–499 | ✅ |
| Zone shading | premium light red 92 % transparent; discount light green | confEntryMount.ts:490 (alpha 0.08) | ✅ |
| OB candidate | last up-close candle before the impulse down (mirror) | confEntry.ts:275 | ✅ |
| (a) FVG | 3-candle gap high[i] < low[i−2] in the first N=3 expansion candles, ≥ 0.1 ATR | confEntry.ts:278–285, defaults :57–58 | ✅ |
| (b) BOS | expansion closes below the most recent swing low before the OB within M=20 bars | confEntry.ts:288–298 (aborts if price goes back above the OB first) | ✅ |
| (c) Engulf | next candle range > OB range and body closes below OB low (strict) / open (loose) | confEntry.ts:277, default strict :60 | ⚠ the user's summary says "closes beyond the OB's body" (= loose); the build prompt lists strict first and says selectable. Kept strict as default. |
| (d) Location | OB low ≥ Fib 0.5 (option: OB 50 % ≥ 0.5) | confEntry.ts:309–312 (`inZone` edge/mid); also OB top ≤ 1.0 + 0.05 ATR | ✅ |
| Failed candidates | optional, ✗ + failed rule | reason confEntry.ts:316, drawn confEntryMount.ts:563–572 | ✅ |
| OB box | grey #b0b0b0, 75 % transparent, extended right, dashed 50 % line, label `OB ✓ FVG ✓ BOS ✓ ENG` | confEntryMount.ts:161, :581–588 | ✅ |
| Entry | limit at OB edge on first touch (default) / OB 50 % | confEntry.ts:318, touch confEntry.ts:394–402 | ✅ |
| LTF confirmation entry | optional, [INFERRED] | not implemented | ⚠ optional, not built |
| Stop | beyond OB high + buffer (1 pip or ATR × 0.1) | confEntry.ts:319, bufAtr 0.1 :64 | ✅ |
| TP1 | nearest internal swing low | confEntry.ts:322–328 | ✅ |
| TP2 | Fib 0 (the leg's low) | confEntry.ts:321 (+ follows a new low while waiting, ceTrack :405–417) | ✅ |
| TP3 −0.27 / −0.618 | optional | not implemented | ⚠ optional, not built |
| Fixed R | option, default 3R | confEntry.ts:66, :321 | ✅ |
| Min RR | skip RR < 2 | confEntry.ts:331–337, default :67 | ✅ (the video's RR 1.13 trade is skipped by default, as the prompt asks) |
| Mitigation / invalidation | first touch → ENTRY; close through the far side → INVALID (greyed) | ceTrack confEntry.ts:393 / :394; greyed confEntryMount.ts:581–583 | ✅ |
| Strategy twin | 50 % off at TP1, rest at TP2 | confEntry.ts:377–381 | ⚠ code also moves the stop to break-even after TP1 (not in the pack); kept |
| Position box | red risk / green reward, `Stop: 9.0 pips`, `Target …`, `RR 3.88`, risk amount 750 | confEntryMount.ts:602–620, riskAmount 750 :98 | ⚠ labels show price distance + % (`Stop: 0.00090 (0.067%) · Amount 750`, as TradingView's own tool in frames 07–11) and "Risk/reward ratio 3.88", but no pip count; adding pips needs a per-symbol pip size → left as is |
| 3-min variant | pivot 3, buffer ATR × 0.2, stop/target in price units and % | preset confEntryMount.ts:721; labels in price units + % :611–612 | ✅ |
| Worked numbers | RR 3.88 / 3.99 / 1.13 / 3.76; XAU 36.178 / 79.957 ≈ 2.2R | ceRR confEntry.ts:150 | ✅ (3.76 is a live trade with no readable target → not tested) |
| Sessions filter | [INFERRED] London/NY | not implemented | ⚠ optional |

Tests added: tests/audit_confEntry.test.ts (9 tests) — Fib 0.5 = 1.33667, premium/discount position; RR 3.88 / 3.99 / 1.13 / XAU 2.21; defaults; full bearish walk (Fib lower high → lower low, entry = OB low, stop = OB high + 0.1 ATR, TP2 = Fib 0, entered); OB below 0.5 → "not in premium"; strict vs loose engulf; close through the OB high → invalid; RR 1.13 → skipped (lowrr); bullish mirror (discount, buy at OB high, stop below OB low, TP2 = Fib 1). Run with tests/confEntry.test.ts: all pass.

Fixes: none — no real mismatch found in the engine; the ⚠ items are optional features or wording choices left as is.


## Double RSI (Pack 13)
Source: packs/Pack_13_Double_RSI/Double_RSI/PROMPT_Double_RSI.md, Double_RSI_reference_sheet.png, reference/01–12 (TradingView XAUUSD 5m/15m).
Code: src/indicators/doubleRsi.ts, the pane definition in src/indicators/library.ts (id doubleRsi), src/ui/doubleRsiMount.ts, tests/doubleRsi.test.ts.

| Rule | Source says | Code | Status |
|---|---|---|---|
| Yellow RSI | length 14, Close, Wilder (ta.rsi), direction | doubleRsi.ts:56, drsiRsi doubleRsi.ts:111–132 | ✅ |
| Red RSI | length 8, Close, timing | doubleRsi.ts:57 | ✅ |
| Source input | "source" input in the input list; video uses Close | close only (doubleRsi.ts:211) | ⚠ no source input; matches the video |
| Colours | yellow #f5d742 2px; red #e8504a 1.5px | library.ts:1416–1417 (red width 1) | ⚠ red 1px vs 1.5px (integer widths); colour exact |
| Bands | only the 50 middle band, dashed grey; 70/30 off (optional toggle) | library.ts:1425 (`lvl(50)` dashed) | ✅ (⚠ no 70/30 toggle — optional) |
| Range band | optional grey fill 50 ± 3 | library.ts:1418–1419, :1424; rangeBuf 3 doubleRsi.ts:58 | ✅ (shown by default) |
| Bias | yellow > 53 bull, < 47 bear, else range / no trade | biasOf doubleRsi.ts:147 | ✅ |
| Persistence | bias held ≥ 3 bars | biasHeld doubleRsi.ts:219–223 | ✅ |
| BUY pullback | red went below 50 within 10 bars, to ≤ 45 | doubleRsi.ts:333–334 | ✅ (lookback measured from the dip's start = when red "went below" 50) |
| Yellow holds | yellow never closes below 50 during the dip | doubleRsi.ts:321 | ✅ |
| Trigger | red crosses back above 50 (not red × yellow) | cross branch doubleRsi.ts:330–336 | ✅ (⚠ red exactly 50.000 counts as crossed; float edge) |
| Candle colour | optional | doubleRsi.ts:256 | ✅ |
| SELL | mirror: red ≥ 55 above 50, yellow stays ≤ 50, crossunder | doubleRsi.ts:325/333 (100 − 45) | ✅ |
| One signal per pullback | re-arm after a new pullback | `fired` flag doubleRsi.ts:253–254 | ✅ |
| Turn trigger | trough below 50 (fast[1] < fast[2], fast > fast[1]) | doubleRsi.ts:324–327 | ✅ (⚠ pbLookback not applied in Turn mode) |
| SL | lowest low since red dropped below 50 − ATR(14) × 0.2 (short mirror) | doubleRsi.ts:261–266 | 🔧 fixed: the trigger candle's wick is now included |
| TP | fixed 2R / prior swing (pivot 5) / RSI exit | doubleRsi.ts:270–278, :295; rr 2 / pivot 5 :66–67 | ✅ |
| HTF bias | optional 15m RSI 14, closed buckets | drsiHtfBias doubleRsi.ts:151–179 | ✅ |
| Sessions | optional London + NY | doubleRsi.ts:203–206, :257 (07–21 UTC) | ✅ |
| Price drawings | dashed white `Buy Entry` / `SL` / `TP` lines; optional R/R box | doubleRsiMount.ts:187–194 | ✅ |
| Labels | BUY teal #26a69a below, SELL pink #ef5350 above | doubleRsiMount.ts:45, :164 | ✅ |
| Status table | Bias (Y) / Fast ↑ / State / Last 50 | doubleRsiMount.ts:203–217 | ✅ |
| Alerts | BUY / SELL JSON incl. rsi14, rsi8, entry, sl, tp; optional bias alerts | doubleRsiMount.ts:99–107 | ✅ |
| Video example frame 09 | yellow dips to ≈ 50 at the buy | needs yellow > 53 for 3 bars at the trigger | ⚠ the pack's acceptance check (no signal while yellow is 47–53) requires this, so such touch-50 examples may be filtered out |

Tests added: tests/audit_doubleRsi.test.ts (6 tests) — defaults (14 / 8 / band 3 / 3 bars / 10 / 45 / cross / 2R / ATR 0.2); pane colours, width 2, only the dashed 50 level, BUY/SELL dot colours; bias = rules table and no trade while yellow is 47–53 (1500-bar walk); every BUY/SELL: red crosses 50 in the bias direction after a dip that reached ≤ 45 / ≥ 55, started ≤ 10 bars before, while yellow held its side; SL beyond the trigger candle's wick + 2R target. Run with tests/doubleRsi.test.ts: all pass.

Fixes:
- doubleRsi.ts:261–265 — `fire()` now extends the pullback extreme with the trigger candle's low (buys) / high (sells) before setting the stop, and `pbI` points at it. Why: the pack's SL is "the lowest low of the pullback (since rsiFast dropped below 50)", which includes the trigger candle. Before, a trigger candle that wicked below the dip left the stop above that wick, i.e. inside the entry candle (frame 09 puts SL under the turn candle). Visible: on such signals the SL line / red box sits lower (higher for sells) and the TP (2R) moves out with it.


## Sniper Demand 50% (Pack 14)
Source: Pack_14_Sniper_Demand_50 — PROMPT_Sniper_Demand_50.md, TRANSCRIPT.txt (TikTok @jconeofone), reference sheet + reference/01–10.png; build note sniper-demand-50.md.
Code: src/indicators/sniperDemand.ts, src/indicators/sniperDemandScan.ts, src/ui/sniperDemandMount.ts, src/ui/sniperDemandScanMount.ts, tests/sniperDemand.test.ts, tests/sniperDemandScan.test.ts.

| Rule | Source says | Code | Status |
|---|---|---|---|
| Mark the low and the high | Confirmed swing low → swing high that breaks the previous high by close; ≥ 3×ATR(14); pivot 5 | `pivots` sniperDemand.ts:198, BOS :341, ATR filter :348, defaults :67 | ✅ |
| Wave lines | Thin grey horizontal lines at the high and the low (frame 02) | sniperDemandMount.ts:165-166 | ✅ |
| Demand candle | Last opposite-colour candle before the first green impulse candle (frames 03/04: the red candle before the green swing-low bar) | `demandCandle` sniperDemand.ts:219 (search from the swing-low bar inclusive, then k-1) | ✅ |
| Walk-back / merge | Walk back to the nearest bearish candle "within maxBack (3) bars"; optional merge | sniperDemand.ts:230 checks k-1 … k-1-maxBack (4 candles); merge :237 | ⚠ off-by-one reading ambiguous (k-1..k-3 vs k-1 + 3 more). Kept. |
| Fib extremes | "Bottom to the top of the candle" → wick to wick; 0 % = high, 100 % = low | mid = (hi+lo)/2 :354; `fibLevel` :144 | ✅ (hand-drawn anchors in frame 04 sit between pipettes; hi 1.841296 / lo 1.834536 reproduce all 11 labels — test) |
| Fib levels | 0, 23.6, 38.2, 50, 61.8, 78.6, 100, 127.2, 161.8, −27.2, −61.8, label `50.00% (1.83792)` | `SNIPER_FIB` :143; labels sniperDemandMount.ts:185 (all-levels mode); 50 %-only mode shows `50% 1.83792` :191 | ✅ (50 %-only label format is not specified) |
| Sniper entry | "One number above with a five on the end": 1.83792 → 1.83805 = floor(p50/pip)·pip + 1.5 pip; also on an exact pip (1.8379|0 → 1.8380|5). Not "+13 pipettes", not "ceil + 0.5 pip" (both differ off this example) | `sniperEntry` sniperDemand.ts:174-181; now applied to the 50 % as displayed :178 | 🔧 fixed (carry edge case) |
| Pip per instrument | 5-digit FX 0.0001, override for gold (0.1), indices, crypto | `sniperPipFor` :161 (FX 0.0001, JPY 0.01, XAU 0.1, XAG 0.01, else 10^(floor log10 p − 4)); input `pip` | ✅ |
| Buy limit | Limit at the sniper entry | build :376-395 (`entryMode: 'limit'` default) | ✅ |
| SL | Key low = min(swing low, demand-candle low) − buffer (0) | `stopOf` :261 | ✅ (frame 07 stop is drawn a hair below the low line mid-drag; no buffer number given) |
| TP | "Target a higher high"; default wave high [INFERRED]; options fixed R (4R) | `planOf` :266, tpMode default waveHigh :67 | ⚠ frame 08 drags TP *above* the wave high to get 4R; default kept per pack; 4R available via fixedR |
| 4R / zero drawdown | MAE tracked, label `TP +4.0R · MAE 0.0 pips`, stats incl. % MAE ≤ 1 pip | track :282-319, stats :463, label sniperDemandMount.ts:239 | ✅ |
| Min RR | Default 2.0 | :67, :266 | ✅ (note: frame 07 tool shows RR 1.46 mid-drag) |
| Invalidation | Cancel if price makes a new high beyond the target first; expiry 50 bars; entry+SL same bar = SL | :292, :297, :306/:310 | ✅ |
| Non-repaint | Publish on pivot confirmation | iPub :357, missed :385 | ✅ |
| Sell mirror | Last bullish candle before the bearish impulse; round down one pip, five below; SL key high; TP lower low | `sniperEntry` dir −1 :178-180, build/stopOf with dir | ✅ |
| Position box | Green reward / red risk; `Target: 0.00901 (0.49%) 90.1`, `Stop: 0.00616 (0.34%) 61.6`, RR | sniperDemandMount.ts:223-235 | ✅ format; ⚠ "Amount from the risk input" not implemented (no risk-amount input) — left as is |
| Colours | Demand box (frame 03 circle) / grey lines / orange 50 % / blue ray | sniperDemandMount.ts:165-201 | ✅ (pack specifies none beyond green/red/grey) |
| Alerts | NEW_SETUP, LIMIT_FILLED, TP_HIT, SL_HIT, SETUP_CANCELLED JSON {event,dir,entry,sl,tp,rr,ticker,tf} | `sniperAlertJson` :472 | ✅ |
| Scanner | n/a in pack (glue) | sniperDemandScan.ts uses runSniper | ✅ no rule logic of its own |

Tests added: tests/audit_sniperDemand.test.ts (10 tests) — all 11 Fib labels of frame 04; 1.83792 → 1.83805; "one number above, five on the end" for 5th digits 0/1/5/9 and the next pip; displayed-50 % carry case (1.837996 → 1.83815, short 1.83785); JPY/gold/short generalisation; defaults vs pack; demand candle colour; full detector run 1.83792 → 1.83805, SL 1.83454, TP 1.848, MAE 0; engine carry case (p50 shown 1.83800 → entry 1.83815); fixed 4R; frame 07 label arithmetic (0.00901/0.49%/90.1, 0.00616/0.34%/61.6, RR 1.46).
Run: `npx vitest run tests/audit_sniperDemand.test.ts tests/sniperDemand.test.ts tests/sniperDemandScan.test.ts` → 3 files, 28 tests passed.

Fixes:
- sniperDemand.ts:177-178 `sniperEntry` (creator mode) now rounds the 50 % to price precision before applying "+1 pip, 5". Why: the creator reads the 50 % number off the Fib (5 digits) and the app itself displays `p50` rounded; with a raw mid like 1.8379965 the app showed "50% 1.83800" but placed the sniper at 1.83805 instead of 1.83815. Only affects mids whose 6th decimal rounds into the next pip.


## Engulfing Bar Play (Pack 15)
Source: packs/Pack_15_Engulfing_Bar_Play: PROMPT_Engulfing_Bar_Play.md, the reference sheet and reference/01–04 (Omar Agag slides).
Code: src/indicators/engulfingBar.ts, src/indicators/engulfingBarScan.ts, src/ui/engulfingBarMount.ts, src/ui/engulfingBarScanMount.ts, tests/engulfingBar.test.ts, tests/engulfingBarScan.test.ts.

| Rule | Source says | Code | Status |
|---|---|---|---|
| Rule 1 | high > high[1] | engulfingBar.ts:181 (`x.h > p.h`) | ✅ |
| Rule 2 | close < open[1]; the EB is a down candle | engulfingBar.ts:182 (`x.c < x.o && x.c < p.o`) | ✅ |
| Extra engulf conditions | Not in the pack: only the 2 rules + a down candle; "prior must be bullish" is an option, default off | engulfingBar.ts:181-182 also require a lower low (`x.l < p.l`), open ≥ prior body top and close < prior body bottom. The build note calls this the "user's rule". It is consistent with all 4 slides (EB wick and body cover the prior candle) and with the §8 test | ⚠ stricter than the pack. Kept, because the build note attributes it to the user. Please confirm. |
| Close zone | Not in the pack. The slides draw the EB close in its bottom quadrant (about 0.1 of the range) | engulfingBar.ts:78 `closeZone: 0.25` (default on), :243. 1 = off; the UI input is engulfingBarMount.ts:291 | ⚠ default-on filter not in the text. It drops EBs that close above 0.25. Kept (it is an input, matches the drawings, and stops the next candle opening inside the band). |
| Prior opposite colour | Option, default off | engulfingBar.ts:75, :240 | ✅ |
| Bullish mirror | low < low[1], close > open[1], up candle | engulfingBar.ts:183 (plus the mirrored extra conditions above) | ✅ / ⚠ (same note) |
| Optional filters (ATR range, body %, swing) | All default off | engulfingBar.ts:76-77, 79, 241-248 | ✅ |
| Session / HTF bias / HTF EB timeframe / strategy twin | Specified (§1, §5, §9) | Not built (build note) | ⚠ missing features, not a logic mismatch |
| Quadrants | Fib wick to wick, 4 equal parts; 1 = high, 0 = low (bear) | engulfingBar.ts:250-252 (`anchor − dir·f·R`, 0 = EB low for bear, EB high for bull) | ✅ |
| Bull band | 0.5–0.75 from the low = 0.25–0.5 from the top | engulfingBar.ts:250-253 (fractions measured from the high) | ✅ |
| Entry modes | Limit 0.25 (default), 0.5, scale ½/½, 0.375 | engulfingBar.ts:81, :253 | ✅ |
| Stop | Above 0.75 (default), above 1.0, ATR multiple (+ buffer) | engulfingBar.ts:82, :256 | ✅ |
| Target | L0 = EB low (bull: high); optional −0.25 / −0.5 | engulfingBar.ts:85, :257 | ✅ |
| Validity | Only the next candle (default 1, option N) | engulfingBar.ts:86, :357 | ✅ |
| Cancel: trades through L0 before a fill | Cancel | engulfingBar.ts:325-326, :344-348. Previously this happened only on reaching the *target*, so an extension target let a limit fill after price had already traded through L0 | 🔧 fixed |
| Cancel: close beyond 0.75 | [INFERRED] cancel | engulfingBar.ts:87, :352 | ✅ |
| Entry + SL on the same bar = SL | §9: conservative | engulfingBar.ts:348-350. Previously a bar that filled and touched the stop *before* the fill on its path (stop ignored while pending) could score a win | 🔧 fixed |
| Min RR | Filter, default 1.0 | engulfingBar.ts:88 `minRR: 0` | ⚠ the pack conflicts with itself: its default 0.25 entry / 0.75 stop = 0.5R, so minRR 1 would trade nothing. Kept 0 (the build note's deliberate choice). Skipped setups still count in the stats. |
| RR examples | 0.25/0.75 = 0.5R; 0.5/0.75 = 2R; 0.5/1.0 = 1R | engulfingBar.ts:258-259; table at engulfingBarMount.ts:289 | ✅ |
| Outcome tracking / stats | Filled, deepest level, result; fill rates, TP after fill, > 0.75 / 1.0, win %, avg R, bear/bull columns | engulfingBar.ts:200-220, :279-291; engulfingBarMount.ts:295 | ✅ (no expectancy column; avgR = expectancy per trade) |
| Drawing | 5 lines extending `extendBars` (3) with labels and prices; 0.25–0.5 band, red/green at 85% transparency, "Enter here"; position box | engulfingBarMount.ts:37 (extend 3), :191 (alpha 0.15), :197-202, :210, :226 ("Target this"), :229-236 | ✅ (lines are light-on-dark for the app theme, not "thin dark") |
| Alerts | EB_BEAR/BULL with 5 levels, ENTER_BAND, FILLED, TP, SL, EXPIRED; JSON | engulfingBar.ts:374-405 | ✅ |
| §8 acceptance | Levels 112/108/104/100/96; close 101 → none; high 109 → none; 103 then 95 → fill 100, TP 96 | Reproduced in tests/audit_engulfingBar.test.ts | ✅ |

Tests added: tests/audit_engulfingBar.test.ts (8 tests):
- the §8 levels, entry, stop and target;
- the §8 negatives (close 101, high 109);
- the §8 fill at 100 then TP at 96;
- the §3 RR examples;
- the bullish mirror;
- §9 entry+SL on the same bar = SL;
- L0 cancel with an extension target;
- next-candle expiry.

`npx vitest run tests/audit_engulfingBar.test.ts tests/engulfingBar.test.ts tests/engulfingBarScan.test.ts`: 3 files, 24 tests pass.

Fixes:
1. engulfingBar.ts:325-326 (and the `open` branch at :336-339). While the limit is pending, price touching L0 cancels it even when the target is the −0.25 / −0.5 extension. This is pack §3: "Cancel if, before filling, the next candle trades below L0". Default behaviour (target = L0) is unchanged.
2. engulfingBar.ts:348-350. If the bar that fills the entry also reaches the stop anywhere in its range, the trade is a loss at the stop (pack §9). Before, a stop touched earlier on the path while the order was pending was ignored, which could turn a same-bar fill into a win. In practice this only matters when the candle opens inside or above the band: validity > 1, or closeZone raised. With default settings the next candle opens at the EB close, below 0.25.


## Sweeps + IFVG (Pack 16)
Source: Pack_16_Sweeps_IFVG/Sweeps_IFVG/PROMPT_Sweeps_IFVG.md, Sweeps_IFVG_reference_sheet.png, reference/01–12 (frame 03 "Pine code" is an empty Pine editor, so it adds no spec). Build note: sweeps-ifvg.md.
Code: src/indicators/sweepsIfvg.ts, src/indicators/sweepsIfvgScan.ts, src/ui/sweepsIfvgMount.ts, src/ui/sweepsIfvgScanMount.ts, tests/sweepsIfvg.test.ts, tests/audit_sweepsIfvg.test.ts

| Rule | Source says | Code | Status |
|---|---|---|---|
| Swing length | `ta.pivothigh/low(swings, swings)`, Swings = 5 | `swings: 5` sweepsIfvg.ts:83; pivot at `i − sw`, checked on bar i, sweepsIfvg.ts:385-399 | ✅ |
| Confirmation delay | pivots are confirmed `swings` bars late; sweeps use confirmed levels only | levels pushed after this bar's sweep check, sweepsIfvg.ts:350-399 (a level is used from bar iConf+1) | ✅ |
| Pivot ties | `ta.pivothigh` (no tie rule given) | core/swings.ts:21-33: strict on the left, ≥ on the right | ⚠ Pine's own tie handling is not shown in the pack; kept as is |
| Only Wicks sweep | bearish: `high > swingHigh and close < swingHigh`; bullish mirrored | sweepsIfvg.ts:369-374. Before the fix a close exactly on the level counted as a sweep | 🔧 |
| Close beyond the level (Only Wicks) | not specified | the level ends as 'break', no sweep, sweepsIfvg.ts:375-378 | ⚠ kept |
| Outbreaks & Retest / Both | close beyond, then a retest within N (10) bars closing on the breakout side | sweepsIfvg.ts:358-368, 375-380; `retestBars: 10` :85. Direction (a broken high that is retested = bullish) is the builder's inference | ⚠ direction inferred |
| Each level swept once; max 20 per side | yes | splice on sweep :381; `maxLevels: 20` :86, :391/:397 | ✅ |
| Sweep box | from the level to the wick extreme, extended right until mitigated or maxBars 100 | Sweep{level, extreme} :331; extension/mitigation :341-347; drawn :263-285 (mount). "Mitigated" = a close beyond the extreme | ✅ (the mitigation rule is ⚠ inferred) |
| Sweep vertical line + faint swept-level line | thin vertical line on the sweep candle; the swing line stops at the sweep bar and stays faint | sweepsIfvgMount.ts:274-279; levels :252-260 (stop at iEnd, alpha 0.4) | ✅ |
| Sweep colours | bull `#ffeb3b` line, area `color.new(#ffeb3b,75)`; bear `#9c27b0` line, area `color.new(#9c27b0,70)` | sweepsIfvgMount.ts:85-86; area alpha 0.3 bear / 0.25 bull :272 | ✅. The frame-04 bull area swatch looks dark teal rather than olive, while the prompt says olive; the prompt's text is followed ⚠ |
| FVG detection | bull `low > high[2]`, gap [high[2], low]; bear `high < low[2]`, gap [high, low[2]]; origin = bar_index − 2 | sweepsIfvg.ts:446-451 | ✅ |
| Volatility filter | gap ≥ 0.5 × ATR(14); options % of price, k × stdev | fvgPasses :246-258; defaults :88-93 | ✅ |
| Inversion | bull FVG → bear IFVG on a close below the bottom; bear → bull on a close above the top; only unmitigated gaps (option: allow filled) | sweepsIfvg.ts:412-443 (filled = a wick through the far side :436) | ✅ |
| Drawn from the original gap | box from the original left bar with the original top/bottom; faint outline of the original colour | Ifvg{iOrigin, top, bottom} :424; drawn sweepsIfvgMount.ts:301-324 | ✅ |
| IFVG colours/labels | bear `#f23645` at 70% transparency, "IFVG (Bear)"; bull `#089981` at 70%, "IFVG" | sweepsIfvgMount.ts:87-88, fill alpha 0.3 :311, labels :327 | ✅ |
| IFVG invalidation | a close back through the far side ends it; dotted or delete; max 10 per side | sweepsIfvg.ts:402-410; ifvgEnd/maxIfvg sweepsIfvgMount.ts:83-84, :302 (engine live cap 50 :427 is internal) | ✅ |
| Trigger | bearish sweep within 20 bars, then a bearish IFVG after it | sweepsIfvg.ts:428-433; `sweepLookback: 20` :97 | ✅ |
| Entry | retrace into the IFVG: touch of the bottom (edge) or 50% | sweepsIfvg.ts:464; `entry: 'edge'` :98 | ✅ |
| Stop | above the sweep high + buffer ticks | sweepsIfvg.ts:465 (`slTicks: 2` :99; the buffer value is unspecified) | ✅ |
| Target | next swing low / opposite liquidity, or a fixed R (2R) | sweepsIfvg.ts:466-482; `target: 'swing'`, `rr: 2` :101-102 (the swing must pay ≥ 1R, else 2R) | ✅ (≥ 1R rule ⚠ inferred) |
| minRiskAtr skip | not in the pack | `minRiskAtr: 0.5` :100, :485 skips signals whose stop is < 0.5 ATR | ⚠ addition, kept (build note explains it) |
| Session filter | "[INFERRED] NY RTH 09:30–16:00 by default for NQ/ES, on/off" | mount "auto" = RTH for index futures intraday, sweepsIfvgMount.ts:117-120, :89 | ✅ |
| Mirroring | longs mirrored | same code paths with dir = ±1; tested via the price mirror | ✅ |
| Position labels | `22.00 (0.091%)` and similar | ptsPct sweepsIfvg.ts:599-602; reproduces all 5 labels from the video | ✅ |
| Alerts | BULL/BEAR_SWEEP, BULL/BEAR_IFVG, SHORT/LONG_SIGNAL, TP, SL, JSON with top/bottom/origin_bar/ticker/tf | sweepsIfvgAlertJson sweepsIfvg.ts:578-596 (+ FILLED); mount :165-206 | ✅ |
| Strategy twin | strategy() with commission/slippage | not built (the perf panel shows gross R) | ⚠ not built |
| Scan | (not in the pack) | sweepsIfvgScan.ts reuses the engine as is | ✅ |

The trades in the video (frames 07, 08, 10–12) are hand-placed TradingView position tools. Their stops (e.g. 22 pts) sit inside the sweep box, not above it, so the trade prices are not worked examples of the rule. Only the "pts (%)" label format was turned into a test.

Tests added: tests/audit_sweepsIfvg.test.ts (9 tests):
- the engine defaults and the UI colours;
- a close exactly on the swing high is not a sweep;
- sweep box level 110 → wick 111, with the level ending at the sweep bar;
- the bullish FVG 104–106 (origin bar 1) inverts to a bearish IFVG that keeps its origin and range;
- short: entry 104, stop 111.5 (111 + 2 × 0.25), 2R target 89, wins +2R; 50% entry 105;
- a bearish IFVG ends on a close above its top;
- the long mirror (entry 96, stop 88.5, target 111);
- the 5 video labels via ptsPct.

Run with tests/sweepsIfvg.test.ts: 24/24 pass.

Fixes:
- sweepsIfvg.ts:369-370. The Only Wicks condition was `beyondWick && !closedBeyond`, which counted a close exactly on the swing level as a sweep. The pack says `close < swingHigh` (mirror: `close > swingLow`), so it is now strict. A close exactly on the level now leaves the level live.


## CDX V3 Pro (Rebuild)

Source: `C:\Users\info\Downloads\CDX Pro V3\CDX_V3_Pro_Rebuild.pine` (Pine v6, 1069 lines). The file on disk is the **v1.42.27** revision: it has "Original exit (hold until stop or next entry)", default on, plus the "LOSS FILTERS" group. Following ROADMAP v1.42.28, which the user asked for, the code deliberately tracks the **v1.42.24 engine**. That means `iHoldExit = false` (stall / runner exits) and no loss filters (`f_qOk` ≡ true). The Pine below is compared on that basis. The hold-exit and loss-filter differences are intended and are not reported as mismatches.
Code: `src/indicators/cdx.ts`, `src/ui/cdxMount.ts`, `tests/cdx.test.ts`, `tests/audit_cdx.test.ts`

| Rule | Source says | Code | Status |
|---|---|---|---|
| Engine inputs | Sensitive true, ATR mult 3.0, source Heikin Ashi | cdx.ts:79-82, cdxMount.ts:146-148 | ✅ |
| Tuning inputs | Engine CDX Channel, orgLen 49, Rally on, grace 2, stallN 5, runR 5, runLen 50, runN 5, rally entries on, rally ATR 1.0, rally EMA off, multScale 1.4, ATR override 4, legLen 30, liqLen 5 | cdx.ts:83-97, cdxMount.ts:149-163 | ✅ |
| Hold exit / loss filters (Pine G_TUNE iHoldExit, G_QUAL) | v1.42.27 additions | not present (v1.42.28 revert) | ✅ (deliberate) |
| Visual system | Theme Dark (CDX), marker CDX Official, sizes Small, R style CDX Official (10 styles) | cdxMount.ts:164-168, 319-323 | ✅ |
| Level lines | Label size Normal, price on, width 2. Line styles Solid. Stop/target colours #FF4D6A / #00D18F | cdxMount.ts:169-183 | ✅ |
| OTE / signal entry and OTE 0 colours | #000000 | #c8ccd6 (cdxMount.ts:172-175, comment at :143: black would vanish on the dark chart) | ⚠ intentional (user can set black) |
| Signals mode | Conf req 4, max stop 3.0, show levels on, tooltip on | cdx.ts:98-99, cdxMount.ts:184-187 | ✅ |
| "Mark Liquidity Sweeps at Signals" (iSweeps) | Declared but never read anywhere in the script | not in form | ⚠ (has no effect in the source) |
| Filters | Chop off, block off, struct align off, struct TF "15" | cdx.ts:100-102, cdxMount.ts:188-191 (900 000 ms) | ✅ |
| Entry mode / OTE | Mode Signals + OTE, OTE 0.88, anchors on, pos box on, colours, transparency 75 | cdx.ts:103-104, cdxMount.ts:192-198 | ✅ |
| Risk manager | Size off, $100, Same as chart, custom 2. Micro/mini point-value switch | cdxMount.ts:199-202, 569-584 | ✅ |
| Stats / HTF dashboards | Stats on, target 0.9, Normal, Bottom Right. HTF on, all TFs on, opacity 92, Normal, Top Right | cdxMount.ts:203-216 | ✅ |
| Sessions | NY 0930-1600 UTC-5, London 0800-1700 UTC+0, Asia 0900-1800 UTC+9, Theme colours, borders #1E88A8/#6A6D78/#434651 | cdx.ts:110-114, cdxMount.ts:217-230 | ✅ |
| Order-block inputs | Show off, strength 3, max 8, HP on, keep on, #00D18F/#FF4D6A | cdx.ts:106-109, cdxMount.ts:231-237 | ✅ |
| Groups / labels | 12 groups, same labels and min/max/step | cdxMount.ts:295-412 | ✅ |
| ATR | `ta.rma(tr, atrLen)`, tr = h−l on bar 0. atrLen = override > 0 ? override : sensitive ? 10 : 14 | cdx.ts:428-430, rma :229 (SMA-seeded Wilder) | ✅ |
| ta.ema seeding | SMA of the first n values | cdx.ts:271 | ✅ |
| Heikin Ashi | haC = OHLC4, haO = (o+c)/2 then (haO[1]+haC[1])/2. haH/haL include o/h/l | cdx.ts:433-440 | ✅ |
| Supertrend / HA Supertrend | Hand-built (not `ta.supertrend`): mid2 = HA or regular hl2 ± mult×ATR (HA ST uses the HA ATR × multScale). pUp = nz(stUp[1], upB), ratchet on nz(sSrc[1]). Dir +1 = up, flips only when atrR is not na | cdx.ts:443-466 | ✅ (sign: +1 long, as in the script; `ta.supertrend`'s −1 = up convention is not used) |
| ATR trail | prevT = nz(trail[1], sSrc), 4-branch trail, trDir = sSrc > trail | cdx.ts:467-473 | ✅ |
| CDX Channel | SMA 9 of OHLC4 (HA) vs EMA 30/55 of HLC3, band = mult/6 × RMA(TR,7). Holds the direction inside the band. Starts at 0 | cdx.ts:446-451, 474-476 | ✅ |
| Raw signal | eDir == 1 and nz(eDir[1]) == −1 (and mirror) | cdx.ts:585-586 | ✅ |
| Chop guard | math.sum(flip, 30) ≥ 4 (na for the first 29 bars) | cdx.ts:576-579 | ✅ |
| Time block | NY 15:00 ≤ t < 18:30 on bar open (DST aware) | cdx.ts:580-581, nyMinutes :398 | ✅ |
| HTF alignment | `request.security(tf, f_bias1(), lookahead_on)`, i.e. the bias of the previous completed HTF bar, no repaint | htfBiasAt cdx.ts:346 (bias[k−1]), cdxMount.ts:529-534 | ✅ (chart TF lower than structure TF). ⚠ For a structure TF **lower** than the chart TF, Pine's lookahead on LTF data is not specified; the code uses the LTF bar before the chart bar's open |
| f_bias | pivots 3/3, a close through the last swing → ±1, the swing is consumed | cdx.ts:321 | ✅ |
| ta.pivothigh / pivotlow | Reported `len` bars late | pivots cdx.ts:307 (out at p+len) | ✅ delay. ⚠ tie rule (equal highs) is not documented by TradingView: the code takes the first of equal highs |
| One signal per direction | lastSig ≠ 1 / ≠ −1 | cdx.ts:587-590 | ✅ |
| Liquidity sweep check | lo20p = lowest(l,20)[1]. l < lo20p and c > lo20p. barssince ≤ 5 | cdx.ts:493-498, 593-594, conf :540 | ✅ |
| Inverted FVG check | bear gap top = l[2] when h < l[2]. Close crosses it (c[1] ≤ top) → ifvgBull, then cleared. barssince ≤ 10 | cdx.ts:595-606, conf :541 | ✅ |
| Regime / consolidation | ADX (dmi 14,14) > 20. stdev20/sma20 > 0.8 × its SMA50 | cdx.ts:372, 499-504, conf :542-543 | ✅ |
| Zone / no chase | close ≤ (≥) mid of the leg. abs(c−o) ≤ 1.2 ATR | conf cdx.ts:536-546 | ✅ |
| Confluence entry | Leg lo = lowest(l, legLen) / signal high. Extends the high. Invalid on a break of the low. Enter when zone and score ≥ req | cdx.ts:623-651 | ✅ |
| Leg warm-up (na) | `ta.lowest/highest(l, legLen)` are na before legLen bars | cdx.ts:608-609 | 🔧 fixed |
| Liquidity pools | Remove swept (h > lvl / l < lvl) first, then push the new pivot (cap 80) | cdx.ts:611-621 | ✅ |
| Targets | t1 = nearest pool ≥ ref + 0.5 ATR, t2 = the next one | targets cdx.ts:547 | ✅ |
| Stop | Mirrors TP1, capped at Max Stop × ATR. No pool: 1.5 ATR, TP1 1.5, TP2 3 ATR. No t2: 2 × the TP1 distance | plan cdx.ts:558-570 | ✅ |
| OTE level | end − oteLvl × (end − org) | cdx.ts:654, 846 | ✅ |
| OTE leg | Origin = lowest / highest of the last orgLen bars (incl. the signal bar). End = the signal bar's high / low, extended while pending | cdx.ts:691-709 | ✅ |
| OTE warm-up (na) | Origin is na before orgLen bars → the setup never fills | cdx.ts:704, 846 | 🔧 fixed |
| OTE fill | Not on a signal bar. Limit hit → px = min(open, lvl), stop = origin, TP1 = end, TP2 = pool ≥ end + 0.25 ATR or end + 0.5 × leg | cdx.ts:664-678, 749-753 | ✅ |
| Rally catcher | Previous pending setup (no trade open) fillable for `grace` bars after the flip | cdx.ts:658-663, 679-690 | ✅ |
| Rally entries | OTE mode, at the flip close, stop 1 × ATR(14), optional 100 EMA, skipped while a same-direction non-rally trade is open | cdx.ts:731-734, 747 | ✅ |
| Trade tracking | Best from the bar after entry. Stall = N closes against the 3-bar HA SMA without a new best. Runner from runR: N closes beyond EMA(runLen) | cdx.ts:716-728 | ✅ (v1.42.24) |
| Exit / result | Stop, stall, runner or replaced. r = nz(curR). Win = r ≥ targetR | cdx.ts:735-742 | ✅ |
| Void | OTE fill whose candle trades through the stop: −1R, not opened, out of the win rate | cdx.ts:757-762 | ✅ |
| Markers | Signals only: on the signal bar. Other modes: on the fill. Tooltip checklist with 6 ✔/✖ | cdx.ts:772-775, cdxMount.ts:432-443 | ✅ |
| Marker styles | Official / Pointer / Solid / Mono / Classic Balloon | cdxMount.ts:807-849 | ✅. ⚠ Balloon red #f44336 vs Pine `color.red` (TradingView palette value differs by version) |
| Order blocks | Body pivots. Pending level. Manage before create (dis = close through, resp = wick in + close out). Created on a close beyond. HP = bias + FVG in the last 3 bars. Max-N shift keeps the line | cdx.ts:778-822 | ✅ |
| OB drawing | HP width 3 else 1 (alpha .7). A disrespected line goes dotted and muted (alpha .6) but **keeps its width** | cdxMount.ts:709 | 🔧 fixed (a disrespected ★ line was drawn width 1) |
| Session boxes | Intraday only, start = in and not in[1], fill transparency 93, name top-left, Theme colours accent/#787B86/#5D606B | cdx.ts:827-844, cdxMount.ts:685-700 | ✅ |
| R readout text | `f_rText`: "#.##" (e.g. +1R, +0.5R). Void: literal "-1.00R" | cdxMount.ts:418-421, 738 | 🔧 fixed (was always 2 decimals, e.g. "+1.00R") |
| R readout styles | 10 styles: bg / text colours | cdxMount.ts:740-748 | ✅ |
| Pending OTE lines | Entry line from the **signal bar** to +12 bars, label "OTE 0.88   px" at +20. 0 line from the leg end, SL line from the origin, labels at +14 | cdxMount.ts:794-801 | 🔧 fixed (the entry line started at the last bar and its label sat at +13) |
| Open-trade ENTRY / SL / TP1 / TP2 lines | Inputs exist (cSigE/cSigS/cTgt/styles, f_tag) but this revision never draws them (`tLines` is never filled, `f_tag` is never called). Only the "SL" tag is drawn | Drawn (cdxMount.ts:757-769), as in ROADMAP v1.42.23 | ⚠ kept (left over from the earlier script; the inputs only make sense with the lines) |
| HTF dashboard | VOLATILITY (ATR ÷ SMA100: >1.25 High, <0.8 Low), RSI 14, 1m…1D bias of each TF's own candles | cdx.ts:848-857, cdxMount.ts:892-911 | ✅ |
| Performance panel | Whole history: WIN RATE, AVG RUNNER (mean R of wins), TARGET, TRADES, WINS, LOSSES | cdxStats cdx.ts:902, cdxMount.ts:913-930 | ✅. ⚠ extra "VOIDS" row (not in the script) kept |
| Alerts | Buy/Sell, confluence, OTE fill, rally, OB resp/dis texts | cdx.ts:824, cdxMount.ts:552-565 | ✅ (OTE-fill alerts without `f_qOk`, as in v1.42.24) |
| Closed bars only | barstate.isconfirmed | cdxMount.ts:520-526 (drops the forming bar) | ✅ |

Tests added: `tests/audit_cdx.test.ts`, 7 tests:
- EMA SMA seed and RMA Wilder;
- HTF alignment = previous completed HTF bar (first and last chart bar of each HTF bar);
- no signal inside the 15:00–18:30 NY block;
- stop = min(|TP1 − entry|, Max Stop × ATR), or 1.5 ATR without a pool, for Max Stop 0.5 and 3;
- OTE warm-up na → no fills and no pending OTE;
- the pending OTE's sigI is a flip bar with origin ≤ sigI ≤ end;
- Supertrend / HA Supertrend / ATR Trail sign convention.

Run with tests/cdx.test.ts and tests/drtCdx.test.ts: all pass (52/52 together with the ICC files).

Fixes:
1. `cdx.ts:608-609`: legLo / legHi are NaN until `legLen` bars exist (Pine `ta.lowest/highest` na). Confluence zones and marker checklists no longer use a partial window in the first 29 bars.
2. `cdx.ts:704, 846`: OTE origin is NaN until `orgLen` bars exist. The setup never fills (Pine: na level), and a pending OTE with no origin is not reported or drawn.
3. `cdx.ts:164-165, 519, 708` (CdxOte.sigI, an added field): records the signal bar so the chart can start the OTE entry line where the script does.
4. `cdxMount.ts:794-795`: OTE entry line now starts at the signal bar, and its label sits at bar + 20, as in `line.new(bar_index…)` / `set_xy(bar_index + 20)`.
5. `cdxMount.ts:418-421, 738`: R text uses the script's "#.##" format (+1R, +0.5R, +1.25R). A void shows "-1.00R". The AVG RUNNER cell uses the same formatter.
6. `cdxMount.ts:709`: a disrespected high-probability (★) OB line keeps width 3 (the script only restyles and recolours it).


## ICC (Indication · Correction · Continuation)

Source: ⚠ the YouTube video "Master ICC Trading: The A-Z Guide" (Taps Trades) is **not on disk**, so it could not be checked. The only record is the ROADMAP entry "v1.42.59 — ICC" plus the video timestamps in the comment at `src/indicators/icc.ts:1-17`. Every row below is checked against that roadmap spec.
Code: `src/indicators/icc.ts`, `src/indicators/iccScan.ts`, `src/ui/iccMount.ts`, `src/ui/iccScanMount.ts`, `tests/icc.test.ts`, `tests/iccScan.test.ts`, `tests/audit_icc.test.ts`

| Rule | Source says (ROADMAP v1.42.59) | Code | Status |
|---|---|---|---|
| Timeframes | 4H and 1H trends must agree | structMs 1H, htfMs 4H, align strict (icc.ts:47-50). The 4H trend must equal dir at entry (alignOk icc.ts:201, trend icc.ts:183, from the last **completed** 4H bar) | ✅ 4H. ⚠ The 1H "agreement" is the indication itself (L→H→HL→HH on 1H = a bullish 1H). There is no separate `trendAt` check on the 1H, which would usually be 0 or mixed during the correction. Kept |
| Indication | low → high → higher low → close beyond the high | L1 = the swing low before H1. First struct close beyond the LOI after H1 is confirmed. Trading below L1 first kills it. Higher low = min low between H1 and the break, must be > L1 (icc.ts:207-234) | ✅. ⚠ The break is counted only after H1's pivot confirmation (no look-ahead) |
| Level of interest | On the candle body or wick | lvl(): body = max(o,c) (default) or the high (icc.ts:188, 52) | ✅ |
| Indication timing | (no repaint implied) | Known from the first base bar after the struct bar closes (firstBaseOf icc.ts:197, 229) | ✅ |
| Target | The indication extreme | Extends with new highs until the correction (icc.ts:249), target = extreme (icc.ts:296) | ✅ |
| Correction | Close back through the level while the higher low holds | Base-bar close < LOI → correction (icc.ts:250-253). A close < HL → invalidated (icc.ts:266) | ✅ |
| Correction candle vs HL | HL must hold during the correction | The correction candle itself closing through the HL now invalidates (icc.ts:254-260) | 🔧 fixed (it was only checked from the next bar, so a candle that closed through both the LOI and the HL could survive) |
| HL "holds" | — | Judged on closes, not wicks (icc.ts:255, 266) | ⚠ unspecified, kept |
| Chart-TF BOS | The chart timeframe's break of structure after the correction | Latest opposite base-TF swing formed after the correction began, closed through → iShift (icc.ts:306-316). Must be known before the entry bar (icc.ts:272) | ✅ |
| Continuation entry | Break back through the level, no candle close needed | entry 'break': h > LOI, fill = max(open, LOI) (icc.ts:274-276) | ✅ |
| Sessions | London 03:00 NY / New York 09:30 NY only | iccSession: London 03:00–09:29, NY 09:30–16:59, else Asia. Asia off by default (icc.ts:119-124, 59-61, 270) | ✅ starts. ⚠ The end times (09:29 / 16:59) are not given in the spec: chosen in code |
| Half off | Half off at the halfway point | half = (entry + target)/2, partialPct 50, realised in R (icc.ts:297, 321, 328-333) | ✅. ⚠ The stop is not moved after the partial (unspecified) |
| Stop | Below the correction swing (or halfway) | Correction extreme − 0.1 × ATR(14) buffer. 'half' = midway between the fill and that swing stop (icc.ts:290-291) | ✅. ⚠ The buffer size and what "halfway" is measured from are not in the spec (the code comment says the video does not give them) |
| News | No entries ±10 min around high-impact USD news (economic calendar) | filterEvents High/USD, blackoutWindows ±newsMin, default 10, on by default (iccMount.ts:28, 73; iccScanMount.ts:78, 125) | ✅ |
| News vs bar span | — | Blocked when the bar's span [t, t+bar) overlaps a window [from, to) (icc.ts:193-195) | 🔧 fixed (only the bar's open time was tested, so a 15m bar opening 15 min before a release, where a break-entry can fill 5 min before it, was allowed) |
| Missed | A break past halfway to the target is "missed", not chased | fill beyond (LOI + extreme)/2 → missed. Fill at or beyond the target → missed (icc.ts:277-288) | ✅ |
| Same-bar stop | — | A break entry whose bar also hits the stop counts as a loss (conservative) (icc.ts:299) | ⚠ unspecified, kept |
| Shorts | Mirror | dir loop over ±1 (icc.ts:207), all comparisons mirrored | ✅ (tests/icc.test.ts mirror test) |
| Drawn: level / higher low | LOI line, HL | Dashed amber LOI with "LOI px", dotted HL/LH (iccMount.ts:150-172) | ✅ |
| Drawn: I / C markers, shift | — | I, C, C² (entry), "shift" (iccMount.ts:174-184) | ✅ |
| Drawn: trade box, R | — | Risk and target boxes, halfway line, "BUY px · ½ · T · R" (iccMount.ts:185-206) | ✅ |
| Trend-alignment card | — | 4H / 1H / 15m / chart trend, current phase, session (iccMount.ts:214-235) | ✅ |
| Alerts | On indication / correction / continuation | Live only, newest bars (iccMount.ts:101-120) | ✅ |
| Toggle / settings / Clear chart | Click again to remove, right-click for settings, Clear chart aware | contextmenu (iccMount.ts:367), registerChartLayer('icc') (iccMount.ts:374) | ✅ |
| Closed bars only | — | Drops the forming bar (iccMount.ts:84, iccScanMount.ts:253) | ✅ |
| Scan plan | Entry = LOI, stop = correction swing, half / target | iccScan.ts:76-80 | ✅. ⚠ The planned stop buffer uses its own ATR seed (lastAtr, first TR), not icc.ts's atr14. It only affects the "plan" figure; the real fill uses atr14 |

Tests added: `tests/audit_icc.test.ts`, 7 tests:
- body vs wick LOI;
- break entry fills at the level without a close (and the 'close' variant);
- target = extreme, halfway = mid;
- a correction candle closing through the HL is invalidated on that bar;
- a news release 15 min into the entry bar blocks it, and a window ending exactly at the bar's open does not;
- London from 03:00 NY (EST and EDT), default sessions allow the 05:00 NY entry;
- strict 4H alignment blocks the long when the 4H trend is not bullish.

Run with tests/icc.test.ts and tests/iccScan.test.ts: all pass (52/52 together with the CDX files).

Fixes:
1. `icc.ts:193-195`: a news blackout blocks every bar whose span overlaps the window (half-open [from, to), as `blackoutWindows` documents). Before, a bar counted only if its open time fell inside the window, which missed bars of 15m and longer that contain the release, and wrongly blocked a bar opening exactly at +10 min.
2. `icc.ts:254-260`: the correction candle is checked against the higher low too. A close through both the LOI and the HL invalidates the setup at once ("correction while the higher low holds").

