/**
 * CDX V3 Pro (rebuild) on the chart — Indicators & Strategies → CDX: "CDX on chart" (toggle) and "CDX settings" (all
 * the script's inputs, in its groups). Draws src/indicators/cdx.ts on the chart's closed bars:
 *  - CDX LONG / CDX SHORT markers (5 marker styles; hover one for the confluence checklist, ✔ / ✖ of 6),
 *  - per trade: risk box (entry ↔ stop) and profit box (entry ↔ best price), live R readout (10 styles), SL / entry /
 *    TP1 / TP2 lines with price tags, and the position size label (risk manager),
 *  - the pending OTE setup (OTE entry, 0 and SL anchor lines with prices),
 *  - order blocks (OB+ / OB−, ★ high probability, ✔ respected, ✖ disrespected), New York / London / Asia boxes,
 *  - the HTF dashboard (volatility, RSI, 1m … 1D bias from each timeframe's own candles) and the performance panel
 *    (win rate, average runner R of the wins, trades / wins / losses / voids over the whole history).
 * Alerts (signals, entries, OB respected / disrespected) go to the Signals & Trades log when a live bar closes.
 *
 * Usage (main.ts): mountCdx({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { futuresPointValue, futuresRoot } from '../feeds/futuresSpecs';
import { fetchHistoryBars } from '../feeds/history';
import { PriceGrid } from '../core/types';
import { createFeed } from '../feeds/registry';
import { fetchSymbols, SymbolInfo } from '../feeds/symbols';
import { CDX_DEFAULTS, CdxBar, cdxBias, CdxEngine, CdxMode, CdxParams, cdxRealised, CdxResult, cdxStats, CdxStatus, cdxStatus, htfBiasAt, runCdx } from '../indicators/cdx';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { dirFlipped, dirOf, dirTrade, drawPerfPanel, perfOf, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { dirSuffix } from '../notify/dirAlert';
import { tfBucketStart, tfDivides, TIMEFRAMES } from '../core/timeframes';
import { cdxScanShows, loadShow, saveShow, showSelectHtml, showsRow, validShow } from './scanShowSets';
import { panelPos } from './panelDrag';

/** v2 = the CDX Channel rebuild: v1 settings carry over except the engine (its default changed to CDX Channel). */
const KEY = 'trademax.cdx.v2';
const KEY_V1 = 'trademax.cdx.v1';
type Size = 'Small' | 'Normal' | 'Large' | 'Huge';
type Pos = 'Top Left' | 'Top Center' | 'Top Right' | 'Middle Left' | 'Middle Right' | 'Bottom Left' | 'Bottom Center' | 'Bottom Right';
type LStyle = 'Solid' | 'Dashed' | 'Dotted';

export interface CdxSettings {
  enabled: boolean;
  // Engine
  sensitive: boolean;
  atrMult: number;
  srcType: CdxParams['srcType'];
  engine: CdxEngine;
  orgLen: number;
  rally: boolean;
  grace: number;
  stallN: number;
  runR: number;
  runLen: number;
  runN: number;
  rallyEnt: boolean;
  rallyAtr: number;
  rallyEma: boolean;
  multScale: number;
  atrLenOv: number;
  legLen: number;
  liqLen: number;
  // Visual
  theme: 'Dark (CDX)' | 'Light';
  marker: 'CDX Official' | 'CDX Pointer' | 'CDX Solid' | 'CDX Mono' | 'Classic Balloon';
  sigSize: Size;
  rStyle: 'CDX Official' | 'Solid Chip' | 'Solid Chip (no tail)' | 'Dark Chip' | 'Dark Chip (no tail)' | 'White on Dark' | 'Plain Text' | 'Plain Text Dark' | 'In Profit Zone' | 'Hidden';
  rSize: Size;
  // Level lines
  lvlLblSize: 'Small' | 'Normal' | 'Large';
  lvlPrice: boolean;
  lineW: number;
  cOteE: string;
  cOte0: string;
  cOteS: string;
  cSigE: string;
  cSigS: string;
  cTgt: string;
  oteEStyle: LStyle;
  ote0Style: LStyle;
  oteSStyle: LStyle;
  sigEStyle: LStyle;
  sigSStyle: LStyle;
  tgtStyle: LStyle;
  // Signals
  confReq: number;
  maxStop: number;
  showLvls: boolean;
  tooltip: boolean;
  // Filters
  chop: boolean;
  noTrade: boolean;
  structAlign: boolean;
  structTF: number;
  // Entry mode
  mode: CdxMode;
  oteLvl: number;
  anchors: boolean;
  posBox: boolean;
  cProf: string;
  cRisk: string;
  boxTransp: number;
  // Risk manager
  showSize: boolean;
  riskUsd: number;
  instr: 'Same as chart' | 'Micros' | 'Minis' | 'Custom $ per point';
  customPV: number;
  // Stats
  showStats: boolean;
  targetR: number;
  statsSize: 'Small' | 'Normal' | 'Large';
  statsPos: Pos;
  // HTF dashboard
  showHTF: boolean;
  use1m: boolean;
  use5m: boolean;
  use15m: boolean;
  use1h: boolean;
  use4h: boolean;
  use1D: boolean;
  opacity: number;
  htfSize: 'Small' | 'Normal' | 'Large';
  htfPos: Pos;
  // Sessions
  sessBoxes: boolean;
  showNY: boolean;
  showLon: boolean;
  showAsia: boolean;
  nySess: string;
  lonSess: string;
  asiaSess: string;
  nyOff: number;
  lonOff: number;
  asiaOff: number;
  sessCol: 'Theme' | 'Custom';
  cNY: string;
  cLon: string;
  cAsia: string;
  // Order blocks
  showOB: boolean;
  obLen: number;
  obMax: number;
  obHP: boolean;
  obKeep: boolean;
  cObBull: string;
  cObBear: string;
  // Alerts
  alerts: boolean;
}

/** The script's defaults. Its black OTE / signal entry lines would vanish on the dark chart: light grey instead. */
export const CDX_UI_DEFAULTS: CdxSettings = {
  enabled: false,
  sensitive: true,
  atrMult: 3,
  srcType: 'Heikin Ashi',
  engine: 'CDX Channel',
  orgLen: 49,
  rally: true,
  grace: 2,
  stallN: 5,
  runR: 5,
  runLen: 50,
  runN: 5,
  rallyEnt: true,
  rallyAtr: 1,
  rallyEma: false,
  multScale: 1.4,
  atrLenOv: 4,
  legLen: 30,
  liqLen: 5,
  theme: 'Dark (CDX)',
  marker: 'CDX Official',
  sigSize: 'Small',
  rStyle: 'CDX Official',
  rSize: 'Small',
  lvlLblSize: 'Normal',
  lvlPrice: true,
  lineW: 2,
  cOteE: '#c8ccd6',
  cOte0: '#c8ccd6',
  cOteS: '#ff4d6a',
  cSigE: '#c8ccd6',
  cSigS: '#ff4d6a',
  cTgt: '#00d18f',
  oteEStyle: 'Solid',
  ote0Style: 'Solid',
  oteSStyle: 'Solid',
  sigEStyle: 'Solid',
  sigSStyle: 'Solid',
  tgtStyle: 'Solid',
  confReq: 4,
  maxStop: 3,
  showLvls: true,
  tooltip: true,
  chop: false,
  noTrade: false,
  structAlign: false,
  structTF: 900_000,
  mode: 'Signals + OTE',
  oteLvl: 0.88,
  anchors: true,
  posBox: true,
  cProf: '#00d18f',
  cRisk: '#ff4d6a',
  boxTransp: 75,
  showSize: false,
  riskUsd: 100,
  instr: 'Same as chart',
  customPV: 2,
  showStats: true,
  targetR: 0.9,
  statsSize: 'Normal',
  statsPos: 'Bottom Right',
  showHTF: true,
  use1m: true,
  use5m: true,
  use15m: true,
  use1h: true,
  use4h: true,
  use1D: true,
  opacity: 92,
  htfSize: 'Normal',
  htfPos: 'Top Right',
  sessBoxes: true,
  showNY: true,
  showLon: true,
  showAsia: true,
  nySess: '0930-1600',
  lonSess: '0800-1700',
  asiaSess: '0900-1800',
  nyOff: -5,
  lonOff: 0,
  asiaOff: 9,
  sessCol: 'Theme',
  cNY: '#1e88a8',
  cLon: '#6a6d78',
  cAsia: '#434651',
  showOB: false,
  obLen: 3,
  obMax: 8,
  obHP: true,
  obKeep: true,
  cObBull: '#00d18f',
  cObBear: '#ff4d6a',
  alerts: true,
};

export function cdxParamsOf(s: CdxSettings): CdxParams {
  return {
    ...CDX_DEFAULTS,
    sensitive: s.sensitive,
    atrMult: s.atrMult,
    srcType: s.srcType,
    engine: s.engine,
    orgLen: s.orgLen,
    rally: s.rally,
    grace: s.grace,
    stallN: s.stallN,
    runR: s.runR,
    runLen: s.runLen,
    runN: s.runN,
    rallyEnt: s.rallyEnt,
    rallyAtr: s.rallyAtr,
    rallyEma: s.rallyEma,
    multScale: s.multScale,
    atrLenOv: s.atrLenOv,
    legLen: s.legLen,
    liqLen: s.liqLen,
    confReq: s.confReq,
    maxStop: s.maxStop,
    chop: s.chop,
    noTrade: s.noTrade,
    structAlign: s.structAlign,
    mode: s.mode,
    oteLvl: s.oteLvl,
    targetR: s.targetR,
    obLen: s.obLen,
    obMax: s.obMax,
    obHP: s.obHP,
    obKeep: s.obKeep,
    sessions: [
      { name: 'New York', sess: s.nySess, utcOffset: s.nyOff, on: s.sessBoxes && s.showNY },
      { name: 'London', sess: s.lonSess, utcOffset: s.lonOff, on: s.sessBoxes && s.showLon },
      { name: 'Asia', sess: s.asiaSess, utcOffset: s.asiaOff, on: s.sessBoxes && s.showAsia },
    ],
  };
}

// ── Settings form (the script's groups and inputs) ──
type Field =
  | { k: keyof CdxSettings; label: string; t: 'bool' }
  | { k: keyof CdxSettings; label: string; t: 'num'; min?: number; max?: number; step?: number }
  | { k: keyof CdxSettings; label: string; t: 'sel'; opts: Array<string | [string | number, string]> }
  | { k: keyof CdxSettings; label: string; t: 'color' }
  | { k: keyof CdxSettings; label: string; t: 'text' };
const SIZES = ['Small', 'Normal', 'Large', 'Huge'];
const SIZES3 = ['Small', 'Normal', 'Large'];
const POS = ['Top Left', 'Top Center', 'Top Right', 'Middle Left', 'Middle Right', 'Bottom Left', 'Bottom Center', 'Bottom Right'];
const LS = ['Solid', 'Dashed', 'Dotted'];
const OFFS: Array<[number, string]> = Array.from({ length: 27 }, (_, k) => [k - 12, `UTC${k - 12 >= 0 ? '+' : ''}${k - 12}`]);
const TF_OPTS = TIMEFRAMES; // every timeframe, 1s … 1M (core/timeframes)
const FORM: Array<[string, Field[]]> = [
  ['Engine', [
    { k: 'sensitive', label: 'Moderate Sensitive Mode (ATR 10, else 14)', t: 'bool' },
    { k: 'atrMult', label: 'ATR Multiplier (signal sensitivity)', t: 'num', min: 0.5, step: 0.1 },
    { k: 'srcType', label: 'Signal Candle Source', t: 'sel', opts: ['Heikin Ashi', 'Regular Candles'] },
  ]],
  ['Tuning (rebuild only)', [
    { k: 'engine', label: 'Engine', t: 'sel', opts: ['CDX Channel', 'HA Supertrend', 'Supertrend', 'ATR Trail'] },
    { k: 'orgLen', label: 'OTE leg origin lookback (bars)', t: 'num', min: 5, step: 1 },
    { k: 'rally', label: 'Rally catcher (CDX Channel trend 30, else 55 · late OTE fills)', t: 'bool' },
    { k: 'grace', label: 'Late-fill window (bars)', t: 'num', min: 0, max: 10, step: 1 },
    { k: 'stallN', label: 'Exit: closes against 3-bar HA average', t: 'num', min: 1, step: 1 },
    { k: 'runR', label: 'Runner mode from (R)', t: 'num', min: 0.5, step: 0.5 },
    { k: 'runLen', label: 'Runner trail EMA length', t: 'num', min: 2, step: 1 },
    { k: 'runN', label: 'Runner exit: closes beyond trail EMA', t: 'num', min: 1, step: 1 },
    { k: 'rallyEnt', label: 'Rally entries (OTE mode: enter on every CDX flip)', t: 'bool' },
    { k: 'rallyAtr', label: 'Rally entry stop (× ATR 14)', t: 'num', min: 0.2, step: 0.1 },
    { k: 'rallyEma', label: 'Rally entries only with the 100 EMA trend', t: 'bool' },
    { k: 'multScale', label: 'Multiplier scale (HA Supertrend)', t: 'num', min: 0.1, step: 0.05 },
    { k: 'atrLenOv', label: 'ATR Length override (0 = auto)', t: 'num', min: 0, step: 1 },
    { k: 'legLen', label: 'Leg origin lookback (bars)', t: 'num', min: 3, step: 1 },
    { k: 'liqLen', label: 'Liquidity pivot length', t: 'num', min: 2, step: 1 },
  ]],
  ['CDX visual system', [
    { k: 'theme', label: 'Theme', t: 'sel', opts: ['Dark (CDX)', 'Light'] },
    { k: 'marker', label: 'Signal Marker', t: 'sel', opts: ['CDX Official', 'CDX Pointer', 'CDX Solid', 'CDX Mono', 'Classic Balloon'] },
    { k: 'sigSize', label: 'Signal Size', t: 'sel', opts: SIZES },
    { k: 'rStyle', label: 'R Readout Style', t: 'sel', opts: ['CDX Official', 'Solid Chip', 'Solid Chip (no tail)', 'Dark Chip', 'Dark Chip (no tail)', 'White on Dark', 'Plain Text', 'Plain Text Dark', 'In Profit Zone', 'Hidden'] },
    { k: 'rSize', label: 'R Readout Size', t: 'sel', opts: SIZES },
  ]],
  ['Level lines', [
    { k: 'lvlLblSize', label: 'Level Label Size', t: 'sel', opts: SIZES3 },
    { k: 'lvlPrice', label: 'Show Price on Level Labels', t: 'bool' },
    { k: 'lineW', label: 'Line Width', t: 'num', min: 1, max: 5, step: 1 },
    { k: 'cOteE', label: 'OTE Entry Line', t: 'color' },
    { k: 'oteEStyle', label: 'OTE Entry Line Style', t: 'sel', opts: LS },
    { k: 'cOte0', label: 'OTE 0 Line', t: 'color' },
    { k: 'ote0Style', label: 'OTE 0 Line Style', t: 'sel', opts: LS },
    { k: 'cOteS', label: 'OTE Stop Line', t: 'color' },
    { k: 'oteSStyle', label: 'OTE Stop Line Style', t: 'sel', opts: LS },
    { k: 'cSigE', label: 'Signal Entry Line', t: 'color' },
    { k: 'sigEStyle', label: 'Signal Entry Line Style', t: 'sel', opts: LS },
    { k: 'cSigS', label: 'Signal Stop Line', t: 'color' },
    { k: 'sigSStyle', label: 'Signal Stop Line Style', t: 'sel', opts: LS },
    { k: 'cTgt', label: 'Target Lines', t: 'color' },
    { k: 'tgtStyle', label: 'Target Line Style', t: 'sel', opts: LS },
  ]],
  ['Signals mode', [
    { k: 'confReq', label: 'Confluences Required to Enter (of 6)', t: 'num', min: 1, max: 6, step: 1 },
    { k: 'maxStop', label: 'Max Stop Distance (× ATR)', t: 'num', min: 0.5, step: 0.5 },
    { k: 'showLvls', label: 'Show Entry / SL / TP Lines & Price Tags', t: 'bool' },
    { k: 'tooltip', label: 'Confluence Checklist Tooltip (hover the signal)', t: 'bool' },
  ]],
  ['Signal filters', [
    { k: 'chop', label: 'Chop Guard (blocks signals in flip storms)', t: 'bool' },
    { k: 'noTrade', label: 'Block 15:00-18:30 ET (no-trade hours)', t: 'bool' },
    { k: 'structAlign', label: 'Require Structure Alignment', t: 'bool' },
    { k: 'structTF', label: 'Structure Timeframe', t: 'sel', opts: TF_OPTS },
  ]],
  ['Entry mode / OTE', [
    { k: 'mode', label: 'Entry Mode', t: 'sel', opts: ['Signals only', 'Signals + Confluences', 'Signals + OTE'] },
    { k: 'oteLvl', label: 'OTE Entry Level (0 = leg end, 1 = leg origin)', t: 'num', min: 0, max: 1, step: 0.01 },
    { k: 'anchors', label: 'Show SL / 0 Anchor Lines', t: 'bool' },
    { k: 'posBox', label: 'Show Long/Short Position Box (live R tracking)', t: 'bool' },
    { k: 'cProf', label: 'Position Box Profit Color', t: 'color' },
    { k: 'cRisk', label: 'Position Box Risk Color', t: 'color' },
    { k: 'boxTransp', label: 'Position Box Fill Transparency (0-100)', t: 'num', min: 0, max: 100, step: 5 },
  ]],
  ['Risk manager', [
    { k: 'showSize', label: 'Show Position Size on Entries', t: 'bool' },
    { k: 'riskUsd', label: 'Risk per Trade ($)', t: 'num', min: 1, step: 10 },
    { k: 'instr', label: 'I trade', t: 'sel', opts: ['Same as chart', 'Micros', 'Minis', 'Custom $ per point'] },
    { k: 'customPV', label: 'Custom $ per Point', t: 'num', min: 0.0001, step: 0.5 },
  ]],
  ['Stats dashboard', [
    { k: 'showStats', label: 'Show Trade Stats Dashboard', t: 'bool' },
    { k: 'targetR', label: 'Target (R multiple - win rate basis)', t: 'num', min: 0.1, step: 0.1 },
    { k: 'statsSize', label: 'Signal Stats Dashboard Size', t: 'sel', opts: SIZES3 },
    { k: 'statsPos', label: 'Performance Panel Position', t: 'sel', opts: POS },
  ]],
  ['CDX HTF dashboard', [
    { k: 'showHTF', label: 'Show HTF Dashboard', t: 'bool' },
    { k: 'use1m', label: 'Use 1m', t: 'bool' },
    { k: 'use5m', label: 'Use 5m', t: 'bool' },
    { k: 'use15m', label: 'Use 15m', t: 'bool' },
    { k: 'use1h', label: 'Use 1h', t: 'bool' },
    { k: 'use4h', label: 'Use 4h', t: 'bool' },
    { k: 'use1D', label: 'Use 1D', t: 'bool' },
    { k: 'opacity', label: 'Dashboard Opacity (0-100)', t: 'num', min: 0, max: 100, step: 5 },
    { k: 'htfSize', label: 'HTF Dashboard Size', t: 'sel', opts: SIZES3 },
    { k: 'htfPos', label: 'HTF Dashboard Position', t: 'sel', opts: POS },
  ]],
  ['Sessions', [
    { k: 'sessBoxes', label: 'Show Session Boxes', t: 'bool' },
    { k: 'showNY', label: 'Show New York Box', t: 'bool' },
    { k: 'nySess', label: 'NY Session (HHMM-HHMM)', t: 'text' },
    { k: 'nyOff', label: 'NY UTC Offset', t: 'sel', opts: OFFS },
    { k: 'showLon', label: 'Show London Box', t: 'bool' },
    { k: 'lonSess', label: 'London Session (HHMM-HHMM)', t: 'text' },
    { k: 'lonOff', label: 'London UTC Offset', t: 'sel', opts: OFFS },
    { k: 'showAsia', label: 'Show Asia Box', t: 'bool' },
    { k: 'asiaSess', label: 'Asia Session (HHMM-HHMM)', t: 'text' },
    { k: 'asiaOff', label: 'Asia UTC Offset', t: 'sel', opts: OFFS },
    { k: 'sessCol', label: 'Session Colours', t: 'sel', opts: ['Theme', 'Custom'] },
    { k: 'cNY', label: 'New York Border', t: 'color' },
    { k: 'cLon', label: 'London Border', t: 'color' },
    { k: 'cAsia', label: 'Asia Border', t: 'color' },
  ]],
  ['Order blocks', [
    { k: 'showOB', label: 'Show Order Blocks', t: 'bool' },
    { k: 'obLen', label: 'Swing Strength (bars each side)', t: 'num', min: 1, max: 10, step: 1 },
    { k: 'obMax', label: 'Max Active Order Blocks', t: 'num', min: 1, max: 30, step: 1 },
    { k: 'obHP', label: 'Highlight High-Probability OBs (structure + FVG)', t: 'bool' },
    { k: 'obKeep', label: 'Keep Disrespected OBs on Chart (dimmed)', t: 'bool' },
    { k: 'cObBull', label: 'OB+ Colour', t: 'color' },
    { k: 'cObBear', label: 'OB- Colour', t: 'color' },
  ]],
  ['Alerts', [{ k: 'alerts', label: 'Signals, entries and OB alerts in the Signals & Trades log', t: 'bool' }]],
];

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number) => (!Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Number(v.toPrecision(6)).toString());
/** The script's f_rText: str.tostring(r, "#.##") — up to 2 decimals, no trailing zeros (+1R, +0.5R, +1.25R). */
const rText = (r: number) => {
  const v = Number.isFinite(r) ? r : 0;
  return `${v >= 0 ? '+' : ''}${Number(v.toFixed(2))}R`;
};
const fontPx = (s: string) => (s === 'Small' ? 10 : s === 'Normal' ? 11 : s === 'Large' ? 13 : s === 'Huge' ? 16 : 9);
const dashOf = (s: LStyle): number[] => (s === 'Dashed' ? [6, 4] : s === 'Dotted' ? [2, 3] : []);
const rgba = (hex: string, alpha: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const v = parseInt(m[1], 16);
  return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${Math.max(0, Math.min(1, alpha))})`;
};

/** The script's f_tip: side, confluence score and the six checks, ✔ / ✖. */
export function cdxTipText(dir: 1 | -1, k: CdxResult['markers'][number]['checks']): string {
  const ck = (b: boolean) => (b ? '✔ ' : '✖ ');
  return [
    `${dir === 1 ? 'CDX LONG' : 'CDX SHORT'}  |  Confluence ${k.score}/6`,
    `${ck(k.zone)}Zone (discount / premium)`,
    `${ck(k.noChase)}No chase`,
    `${ck(k.sweep)}Liquidity sweep`,
    `${ck(k.ifvg)}Inverted FVG`,
    `${ck(k.regime)}Clean regime`,
    `${ck(k.clear)}Clear of consolidation`,
  ].join('\n');
}

const HTF_TFS: Array<[number, string, keyof CdxSettings]> = [
  [60_000, '1m', 'use1m'],
  [300_000, '5m', 'use5m'],
  [900_000, '15m', 'use15m'],
  [3_600_000, '1h', 'use1h'],
  [14_400_000, '4h', 'use4h'],
  [86_400_000, '1D', 'use1D'],
];

/** The saved CDX settings (v2, else the v1 settings without the old engine field); also read by the CDX alert scanner. */
export function loadCdxSettings(): CdxSettings {
  try {
    const v2 = localStorage.getItem(KEY);
    if (v2) return { ...CDX_UI_DEFAULTS, ...(JSON.parse(v2) as Partial<CdxSettings>) };
    const { engine: _oldEngine, ...v1 } = JSON.parse(localStorage.getItem(KEY_V1) ?? '{}') as Partial<CdxSettings>;
    return { ...CDX_UI_DEFAULTS, ...v1 };
  } catch {
    return { ...CDX_UI_DEFAULTS };
  }
}

export function mountCdx(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: CdxSettings = loadCdxSettings();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };

  // ── Other timeframes: each timeframe's own candles (dashboard + structure alignment), refreshed every minute ──
  const htf = new Map<number, { bars: CdxBar[]; at: number; loading?: boolean }>();
  let htfOwner = '';
  const ownerKey = () => `${app.feed?.name ?? ''}|${app.feed?.symbol ?? ''}`;
  const toCdx = (bs: readonly FootprintBar[]): CdxBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
  const resample = (bars: readonly CdxBar[], tf: number): CdxBar[] => {
    const out: CdxBar[] = [];
    for (const b of bars) {
      const t = tfBucketStart(b.t, tf);
      const last = out[out.length - 1];
      if (last && last.t === t) {
        last.h = Math.max(last.h, b.h);
        last.l = Math.min(last.l, b.l);
        last.c = b.c;
      } else out.push({ ...b, t });
    }
    return out;
  };
  const tfBars = (tf: number): CdxBar[] | undefined => {
    const own = ownerKey();
    if (own !== htfOwner) {
      htf.clear();
      htfOwner = own;
    }
    const e = htf.get(tf);
    if (app.feed && !e?.loading && (!e || Date.now() - e.at > 60_000)) {
      const feed = app.feed;
      htf.set(tf, { bars: e?.bars ?? [], at: e?.at ?? 0, loading: true });
      fetchHistoryBars(feed, tf, app.grid, 300)
        .then((bs) => {
          if (ownerKey() === own) htf.set(tf, { bars: toCdx(bs), at: Date.now() });
        })
        .catch(() => {
          if (ownerKey() === own) htf.set(tf, { bars: [], at: Date.now() });
        })
        .finally(() => {
          cache = undefined;
          app.dirty = true;
        });
    }
    const got = htf.get(tf)?.bars;
    if (got?.length) return got;
    // No venue candles for this timeframe: build it from the chart's bars when it is a multiple of them.
    const ct = app.cfg.timeframeMs;
    const all = toCdx((app.fp?.bars ?? []) as FootprintBar[]);
    return tf >= ct && tfDivides(ct, tf) && all.length ? resample(all, tf) : undefined;
  };

  // ── Engine run (closed bars only; recomputed when the bars or the settings change) ──
  let cache: { key: string; res: CdxResult; bars: CdxBar[] } | undefined;
  const state = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    const closed = all.slice(0, -1);
    if (closed.length < 30) return undefined;
    const last = closed[closed.length - 1];
    const sbars = S.structAlign ? tfBars(S.structTF) : undefined;
    const key = `${JSON.stringify(S)}|${closed.length}|${closed[0].start}|${last.start}|${last.close}|${sbars?.length ?? 0}|${sbars?.[sbars.length - 1]?.t ?? 0}`;
    if (cache?.key !== key) {
      const bars = toCdx(closed);
      const sb = sbars && sbars.length ? { bars: sbars, bias: cdxBias(sbars) } : undefined;
      const res = runCdx(bars, cdxParamsOf(S), { tfMs: app.cfg.timeframeMs || 60_000, structBiasAt: sb ? (t) => htfBiasAt(sb.bars, sb.bias, t) : undefined });
      const prev = cache;
      cache = { key, res, bars };
      if (prev && prev.bars.length && last.start > prev.bars[prev.bars.length - 1].t) fireAlerts(res, bars);
    }
    return cache;
  };

  // ── Alerts: once per closed live bar ──
  let alertedT = 0;
  const fireAlerts = (res: CdxResult, bars: CdxBar[]) => {
    const lastT = bars[bars.length - 1]?.t ?? 0;
    if (!S.alerts || !S.enabled || lastT <= alertedT || app.replaying || app.status.state !== 'live') return;
    alertedT = lastT;
    const sym = app.feed?.symbol ?? '';
    const px = fmtP(bars[bars.length - 1].c);
    const a = res.alerts;
    const fresh = res.trades.find((x) => x.i === bars.length - 1 && x.res !== 0);
    const flip = dirSuffix(dirOf('cdx'), fresh && { dir: fresh.dir, entry: fresh.entry, stop: fresh.stop, target: fresh.entry + fresh.dir * S.targetR * fresh.risk });
    const say = (text: string) => app.pushEvent({ ts: Date.now(), level: 'signal', text: /^CDX (LONG|SHORT)/.test(text) ? text + flip : text });
    if (a.buy) say(`CDX LONG on ${sym} @ ${px}`);
    if (a.sell) say(`CDX SHORT on ${sym} @ ${px}`);
    if (a.cfL) say(`CDX LONG confluence entry on ${sym} @ ${px}`);
    if (a.cfS) say(`CDX SHORT confluence entry on ${sym} @ ${px}`);
    if (a.otL) say(`CDX LONG OTE fill on ${sym}`);
    if (a.otS) say(`CDX SHORT OTE fill on ${sym}`);
    if (a.rlyL) say(`CDX LONG rally entry on ${sym} @ ${px}`);
    if (a.rlyS) say(`CDX SHORT rally entry on ${sym} @ ${px}`);
    if (S.showOB) {
      if (a.obRespBull) say(`Bullish order block respected on ${sym} @ ${px}`);
      if (a.obRespBear) say(`Bearish order block respected on ${sym} @ ${px}`);
      if (a.obDisBull) say(`Bullish order block disrespected on ${sym} @ ${px}`);
      if (a.obDisBear) say(`Bearish order block disrespected on ${sym} @ ${px}`);
    }
  };

  // ── Risk manager: $ per point ──
  const pointValue = (): number => {
    const sym = app.feed?.symbol ?? '';
    const root = futuresRoot(sym);
    const chartPv = futuresPointValue(sym) ?? (Number((document.getElementById('pointValue') as HTMLInputElement | null)?.value) || 1);
    const micro = !!root && root.startsWith('M');
    switch (S.instr) {
      case 'Micros':
        return micro ? chartPv : chartPv / 10;
      case 'Minis':
        return micro ? chartPv * 10 : chartPv;
      case 'Custom $ per point':
        return S.customPV;
      default:
        return chartPv;
    }
  };

  // ── Confluence checklist tooltip (the script's marker tooltip): hover a CDX LONG / SHORT marker ──
  const markerHits: Array<{ x0: number; x1: number; y0: number; y1: number; m: CdxResult['markers'][number] }> = [];
  const tip = document.createElement('div');
  tip.style.cssText =
    'position:fixed;z-index:60;pointer-events:none;background:#1e222d;border-radius:4px;color:#fff;font:12px system-ui,sans-serif;line-height:1.45;padding:6px 10px;white-space:pre;box-shadow:0 4px 14px #000a';
  tip.hidden = true;
  document.body.append(tip);
  const canvas = chart.element;
  canvas.addEventListener('mousemove', (e) => {
    if (!S.enabled || !S.tooltip || !markerHits.length) {
      tip.hidden = true;
      return;
    }
    const r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    const h = markerHits.find((q) => x >= q.x0 - 2 && x <= q.x1 + 2 && y >= q.y0 - 2 && y <= q.y1 + 2);
    if (!h) {
      tip.hidden = true;
      return;
    }
    tip.textContent = cdxTipText(h.m.dir, h.m.checks);
    tip.style.left = `${e.clientX + 14}px`;
    tip.style.top = `${e.clientY + 12}px`;
    tip.hidden = false;
  });
  canvas.addEventListener('mouseleave', () => (tip.hidden = true));

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    const cs = state();
    if (!cs) return;
    draw(g, tr, cs.res, cs.bars);
    const { res, bars } = cs;
    drawPerfPanel(g, tr, 'cdx', 'CDX', perfOf(res, () => res.trades.flatMap((x) => { const e = cdxRealised(x, bars, S.targetR); return e ? [{ dir: x.dir, r: e.r }] : []; })), {
      dir: { bars: app.fp?.bars, t: bars, trades: () => res.trades.map((x) => (x.res === 0 ? undefined : dirTrade(x.dir, x.i, x.entry, x.stop, x.entry + x.dir * S.targetR * x.risk, x.exitI))) },
      visible: () => S.enabled,
      extra: [['EXITS', `stop or ${S.targetR}R target`]],
    });
  };

  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, res: CdxResult, bars: CdxBar[]) => {
    const dark = S.theme === 'Dark (CDX)';
    const C = {
      bull: '#00d18f',
      bear: '#ff4d6a',
      accent: '#2ea8ff',
      panel: dark ? '#0d1117' : '#ffffff',
      head: dark ? '#131a24' : '#eef2f7',
      text: dark ? '#d1d4dc' : '#131722',
      muted: dark ? '#8a8f9c' : '#6a6d78',
      chip: dark ? '#0b1e33' : '#e3f2fd',
    };
    const tf = app.cfg.timeframeMs || 60_000;
    const top = tr.priceTop ?? 0;
    const xR = tr.plotRight;
    const lastI = bars.length - 1;
    const tOf = (i: number) => (i <= lastI ? bars[Math.max(0, i)].t : bars[lastI].t + (i - lastI) * tf);
    const xC = (i: number) => tr.tsToX(tOf(i) + tf / 2);
    const xL = (i: number) => tr.tsToX(tOf(i));
    const yOf = (p: number) => tr.pToY(p);
    const fmt = (p: number) => (tr.fmtPrice ? tr.fmtPrice(p) : fmtP(p));
    const firstVis = Math.max(0, tr.first - 2);
    g.save();
    g.beginPath();
    g.rect(0, top, xR, tr.priceBottom - top);
    g.clip();
    g.textBaseline = 'middle';

    const hline = (x0: number, x1: number, p: number, col: string, w: number, dash: number[]) => {
      const y = Math.round(yOf(p)) + 0.5;
      g.strokeStyle = col;
      g.lineWidth = w;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(x0, y);
      g.lineTo(x1, y);
      g.stroke();
      g.setLineDash([]);
      g.lineWidth = 1;
    };
    const chip = (x: number, y: number, text: string, bg: string | undefined, fg: string, px: number, align: 'left' | 'center' | 'right' = 'left', border?: string) => {
      g.font = `600 ${px}px system-ui, sans-serif`;
      const w = g.measureText(text).width + 8;
      const h = px + 6;
      const x0 = align === 'left' ? x : align === 'center' ? x - w / 2 : x - w;
      if (bg) {
        g.fillStyle = bg;
        g.fillRect(x0, y - h / 2, w, h);
      }
      if (border) {
        g.strokeStyle = border;
        g.strokeRect(x0 + 0.5, y - h / 2 + 0.5, w - 1, h - 1);
      }
      g.fillStyle = fg;
      g.textAlign = 'left';
      g.fillText(text, x0 + 4, y + 0.5);
      return w;
    };
    const tag = (x: number, p: number, name: string, col: string) => chip(x, yOf(p), S.lvlPrice ? `${name}  ${fmt(p)}` : name, col, '#ffffff', fontPx(S.lvlLblSize));

    // Sessions.
    if (S.sessBoxes && tf < 86_400_000) {
      const col = (name: string) => (S.sessCol === 'Theme' ? (name === 'New York' ? C.accent : name === 'London' ? '#787b86' : '#5d606b') : name === 'New York' ? S.cNY : name === 'London' ? S.cLon : S.cAsia);
      for (const s of res.sessions) {
        if (s.i1 < firstVis) continue;
        const x0 = xL(s.i0), x1 = xL(s.i1 + 1), y0 = yOf(s.hi), y1 = yOf(s.lo);
        const c = col(s.name);
        g.fillStyle = rgba(c, 0.07);
        g.fillRect(x0, y0, x1 - x0, y1 - y0);
        g.strokeStyle = c;
        g.strokeRect(x0 + 0.5, y0 + 0.5, x1 - x0 - 1, y1 - y0 - 1);
        g.font = '9px system-ui, sans-serif';
        g.fillStyle = c;
        g.textAlign = 'left';
        g.fillText(s.name, x0 + 3, y0 + 7);
      }
    }

    // Order blocks.
    if (S.showOB)
      for (const ob of res.obs) {
        if (ob.endI < firstVis) continue;
        const col = ob.dir === 1 ? S.cObBull : S.cObBear;
        const dis = ob.state === 'dis';
        const x0 = xC(ob.i0), x1 = xC(ob.state === 'active' ? lastI : ob.endI);
        hline(x0, x1, ob.level, dis ? rgba(C.muted, 0.6) : ob.hp ? col : rgba(col, 0.7), ob.hp ? 3 : 1, dis ? [2, 3] : []); // a disrespected ★ keeps width 3 (the script only restyles / recolours it)
        g.font = '9px system-ui, sans-serif';
        g.fillStyle = dis ? C.muted : col;
        g.textAlign = 'left';
        g.fillText(`${ob.dir === 1 ? 'OB+' : 'OB-'}${ob.hp ? ' ★' : ''}${dis ? ' ✖' : ob.respected ? ' ✔' : ''}`, x0 + 2, yOf(ob.level) + (ob.dir === 1 ? -7 : 7));
      }

    // Trades: position boxes, R readout, levels, size.
    const size = fontPx(S.rSize);
    for (const t of res.trades) {
      const end = t.exitI ?? lastI;
      if (end < firstVis) continue;
      // The script's boxes span at least 3 bars (a void: bars +1 … +3 after its fill candle).
      const x0 = xL(t.i + 1), x1 = xL(Math.max(end, t.i + 3) + 1);
      const alpha = 1 - S.boxTransp / 100;
      if (S.posBox && !dirFlipped('cdx')) {
        const yE = yOf(t.entry), yS = yOf(t.stop), yB = yOf(t.best);
        g.fillStyle = rgba(S.cRisk, alpha);
        g.fillRect(x0, Math.min(yE, yS), x1 - x0, Math.abs(yS - yE));
        g.strokeStyle = S.cRisk;
        g.strokeRect(x0 + 0.5, Math.min(yE, yS) + 0.5, x1 - x0 - 1, Math.abs(yS - yE) - 1);
        if (Math.abs(yB - yE) >= 1) {
          g.fillStyle = rgba(S.cProf, alpha);
          g.fillRect(x0, Math.min(yE, yB), x1 - x0, Math.abs(yB - yE));
          g.strokeStyle = S.cProf;
          g.strokeRect(x0 + 0.5, Math.min(yE, yB) + 0.5, x1 - x0 - 1, Math.abs(yB - yE) - 1);
        }
        if (S.rStyle !== 'Hidden') {
          const up = t.r >= 0;
          const txt = t.res === 0 ? '-1.00R' : rText(t.r); // a void: the script's literal "-1.00R"
          const st = S.rStyle;
          const [bg, fg] =
            st === 'Solid Chip' || st === 'Solid Chip (no tail)' ? [up ? C.bull : C.bear, '#ffffff'] :
            st === 'Dark Chip' || st === 'Dark Chip (no tail)' ? ['#1e222d', '#ffffff'] :
            st === 'White on Dark' ? ['#000000', '#ffffff'] :
            st === 'Plain Text' ? [undefined, C.text] :
            st === 'Plain Text Dark' ? [undefined, '#131722'] :
            st === 'In Profit Zone' ? [undefined, '#ffffff'] : [C.chip, up ? C.text : C.bear];
          const yR = st === 'In Profit Zone' ? yOf((t.entry + t.best) / 2) : yOf(t.best);
          chip(st === 'In Profit Zone' ? x1 - 4 : x1 + 2, yR, txt, bg, fg, size, st === 'In Profit Zone' ? 'right' : 'left');
        }
        if (S.showLvls) {
          g.font = '9px system-ui, sans-serif';
          g.fillStyle = S.cRisk;
          g.textAlign = 'left';
          g.fillText('SL', x1 + 2, yOf(t.stop));
        }
      }
      if (S.showLvls && t.exitI === undefined && !dirFlipped('cdx')) {
        // The open trade: entry / SL / TP1 / TP2 lines with price tags.
        const isOte = S.mode === 'Signals + OTE';
        const xe = xL(lastI + 12);
        hline(x0, xe, t.entry, isOte ? S.cOteE : S.cSigE, S.lineW, dashOf(isOte ? S.oteEStyle : S.sigEStyle));
        hline(x0, xe, t.stop, isOte ? S.cOteS : S.cSigS, S.lineW, dashOf(isOte ? S.oteSStyle : S.sigSStyle));
        hline(x0, xe, t.t1, S.cTgt, S.lineW, dashOf(S.tgtStyle));
        hline(x0, xe, t.t2, S.cTgt, S.lineW, dashOf(S.tgtStyle));
        tag(xe + 2, t.entry, 'ENTRY', '#3a3f4b');
        tag(xe + 2, t.stop, 'SL', S.cSigS);
        tag(xe + 2, t.t1, 'TP1', S.cTgt);
        tag(xe + 2, t.t2, 'TP2', S.cTgt);
      }
      if (S.showSize && !dirFlipped('cdx')) {
        const pv = pointValue();
        const dist = Math.abs(t.entry - t.stop);
        const qty = S.riskUsd / (dist * pv);
        const fut = futuresRoot(app.feed?.symbol ?? '') !== undefined;
        const q = fut ? `${Math.floor(qty)} contracts` : `${Number(qty.toFixed(4))} units`;
        const lines = [`${t.dir === 1 ? 'LONG' : 'SHORT'}  ${q}`, `$${S.riskUsd} risk · ${fmt(dist)} pts to SL`];
        g.font = '10px system-ui, sans-serif';
        const w = Math.max(...lines.map((l) => g.measureText(l).width)) + 8;
        const xs = xC(t.i) - w - 4, ys = yOf(t.entry);
        g.fillStyle = C.chip;
        g.fillRect(xs, ys - 14, w, 28);
        g.fillStyle = C.text;
        g.textAlign = 'left';
        g.fillText(lines[0], xs + 4, ys - 6);
        g.fillText(lines[1], xs + 4, ys + 7);
      }
    }

    // Pending OTE setup.
    if (S.mode === 'Signals + OTE' && res.ote && S.showLvls) {
      const o = res.ote;
      const xe = xL(lastI + 12);
      // The script's OTE entry line starts at the signal bar and its label sits at bar + 20.
      hline(xC(o.sigI), xe, o.level, S.cOteE, S.lineW, dashOf(S.oteEStyle));
      chip(xC(lastI + 20), yOf(o.level), S.lvlPrice ? `OTE ${S.oteLvl}   ${fmt(o.level)}` : `OTE ${S.oteLvl}`, undefined, C.text, fontPx(S.lvlLblSize));
      if (S.anchors) {
        hline(xC(o.endI), xe, o.end, S.cOte0, S.lineW, dashOf(S.ote0Style));
        hline(xC(o.orgI), xe, o.org, S.cOteS, S.lineW, dashOf(S.oteSStyle));
        chip(xe + 2, yOf(o.end), S.lvlPrice ? `0   ${fmt(o.end)}` : '0', undefined, C.text, 10);
        chip(xe + 2, yOf(o.org), S.lvlPrice ? `SL   ${fmt(o.org)}` : 'SL', undefined, S.cOteS, 10);
      }
    }

    // Signal markers (hit boxes kept for the confluence checklist tooltip).
    markerHits.length = 0;
    const mPx = fontPx(S.sigSize);
    for (const m of res.markers) {
      if (m.i < firstVis) continue;
      const L = m.dir === 1;
      const x = xC(m.i);
      const y = L ? yOf(bars[m.i].l) + 8 : yOf(bars[m.i].h) - 8;
      let tx = L ? '▲ CDX LONG' : '▼ CDX SHORT';
      let bg: string = C.chip, fg = C.accent;
      if (S.marker === 'CDX Pointer') {
        g.fillStyle = L ? C.bull : C.bear;
        g.beginPath();
        const s = mPx * 0.7;
        if (L) {
          g.moveTo(x, y);
          g.lineTo(x - s, y + s * 1.4);
          g.lineTo(x + s, y + s * 1.4);
        } else {
          g.moveTo(x, y);
          g.lineTo(x - s, y - s * 1.4);
          g.lineTo(x + s, y - s * 1.4);
        }
        g.closePath();
        g.fill();
      } else {
        if (S.marker === 'CDX Solid') {
          tx = L ? 'CDX LONG' : 'CDX SHORT';
          bg = L ? C.bull : C.bear;
          fg = '#ffffff';
        } else if (S.marker === 'CDX Mono') {
          tx = L ? 'CDX LONG' : 'CDX SHORT';
          bg = dark ? '#2a2e39' : '#e0e3eb';
          fg = C.text;
        } else if (S.marker === 'Classic Balloon') {
          tx = L ? 'BUY' : 'SELL';
          bg = L ? '#4caf50' : '#f44336';
          fg = '#ffffff';
        }
        const h = mPx + 6;
        const w = chip(x, L ? y + h / 2 : y - h / 2, tx, bg, fg, mPx, 'center', S.marker === 'CDX Official' ? rgba(C.accent, 0.6) : undefined);
        markerHits.push({ x0: x - w / 2, x1: x + w / 2, y0: L ? y : y - h, y1: L ? y + h : y, m });
        continue;
      }
      const s = mPx * 0.7;
      markerHits.push({ x0: x - s, x1: x + s, y0: L ? y : y - s * 1.4, y1: L ? y + s * 1.4 : y, m });
    }
    g.restore();

    // Dashboards (outside the clip, over the plot).
    const bgA = S.opacity / 100;
    const table = (key: string, pos: Pos, rows: Array<Array<{ t: string; c: string; b?: boolean; big?: boolean; right?: boolean }>>, px: number, cols: number) => {
      g.save();
      const fontOf = (c: { b?: boolean; big?: boolean }) => `${c.b ? '700 ' : ''}${c.big ? px + 3 : px}px ui-monospace, Consolas, monospace`;
      const colW = new Array<number>(cols).fill(0);
      for (const r of rows)
        r.forEach((c, k) => {
          g.font = fontOf(c);
          colW[k] = Math.max(colW[k], g.measureText(c.t).width + 14);
        });
      const rowH = px + 8;
      const W = colW.reduce((a, b) => a + b, 0);
      const H = rows.length * rowH + 3;
      const pad = 8;
      const left0 = pos.endsWith('Left') ? pad : pos.endsWith('Right') ? xR - W - pad : (xR - W) / 2;
      const top0 = pos.startsWith('Top') ? top + pad : pos.startsWith('Bottom') ? tr.priceBottom - H - pad : (top + tr.priceBottom - H) / 2;
      const { x: left, y: topY } = panelPos(key, left0, top0, W, H);
      g.fillStyle = rgba(C.panel, bgA);
      g.fillRect(left, topY, W, H);
      g.fillStyle = rgba(C.head, bgA);
      g.fillRect(left, topY, W, rowH);
      g.fillStyle = C.accent;
      g.fillRect(left, topY + rowH, W, 2);
      g.strokeStyle = rgba(C.muted, 0.3);
      g.strokeRect(left + 0.5, topY + 0.5, W - 1, H - 1);
      g.textBaseline = 'middle';
      rows.forEach((r, ri) => {
        let x = left;
        const y = topY + ri * rowH + rowH / 2 + (ri ? 3 : 0);
        r.forEach((c, k) => {
          g.font = fontOf(c);
          g.fillStyle = c.c;
          g.textAlign = c.right ? 'right' : 'left';
          g.fillText(c.t, c.right ? x + colW[k] - 7 : x + 7, y);
          x += colW[k];
        });
      });
      g.restore();
    };
    if (S.showHTF) {
      const px = fontPx(S.htfSize);
      const cell = (tfMs: number, use: boolean) => {
        if (!use) return { t: '—', c: C.muted, right: true };
        const hb = tfBars(tfMs);
        const b = hb && hb.length ? cdxBias(hb)[hb.length - 1] : undefined;
        return b === undefined ? { t: '…', c: C.muted, right: true } : { t: b === 1 ? 'Bullish' : b === -1 ? 'Bearish' : 'Neutral', c: b === 1 ? C.bull : b === -1 ? C.bear : C.muted, right: true };
      };
      const u = (k: keyof CdxSettings) => !!S[k];
      table(
        'cdxMount:htf',
        S.htfPos,
        [
          [{ t: 'CDX', c: C.accent, b: true }, { t: 'HTF BIAS', c: C.muted }, { t: '', c: C.muted }, { t: app.feed?.symbol ?? '', c: C.text, right: true }],
          [{ t: 'VOLATILITY', c: C.muted }, { t: res.volatility, c: C.text, right: true }, { t: 'RSI', c: C.muted }, { t: Number.isFinite(res.rsi) ? res.rsi.toFixed(2) : '—', c: C.text, right: true }],
          [{ t: 'TF', c: C.muted }, { t: 'TREND', c: C.muted, right: true }, { t: 'TF', c: C.muted }, { t: 'TREND', c: C.muted, right: true }],
          [{ t: '1m', c: C.muted }, cell(HTF_TFS[0][0], u('use1m')), { t: '1h', c: C.muted }, cell(HTF_TFS[3][0], u('use1h'))],
          [{ t: '5m', c: C.muted }, cell(HTF_TFS[1][0], u('use5m')), { t: '4h', c: C.muted }, cell(HTF_TFS[4][0], u('use4h'))],
          [{ t: '15m', c: C.muted }, cell(HTF_TFS[2][0], u('use15m')), { t: '1D', c: C.muted }, cell(HTF_TFS[5][0], u('use1D'))],
        ],
        px,
        4,
      );
    }
    if (S.showStats) {
      const st = cdxStats(res.trades, bars); // the script's panel: whole history
      const px = fontPx(S.statsSize);
      table(
        'cdxMount:stats',
        S.statsPos,
        [
          [{ t: 'CDX', c: C.accent, b: true }, { t: 'PERFORMANCE', c: C.muted, right: true }],
          [{ t: 'WIN RATE', c: C.muted }, { t: `${st.winRate.toFixed(1)}%`, c: C.text, big: true, right: true }],
          [{ t: 'AVG RUNNER', c: C.muted }, { t: rText(st.avgR), c: C.text, big: true, right: true }],
          [{ t: 'TARGET', c: C.muted }, { t: `${S.targetR}R`, c: C.text, right: true }],
          [{ t: 'TRADES', c: C.muted }, { t: String(st.trades), c: C.text, right: true }],
          [{ t: 'WINS', c: C.muted }, { t: String(st.wins), c: C.bull, right: true }],
          [{ t: 'LOSSES', c: C.muted }, { t: String(st.losses), c: C.bear, right: true }],
          [{ t: 'VOIDS', c: C.muted }, { t: String(st.voids), c: C.muted, right: true }],
        ],
        px,
        2,
      );
    }
  };

  // ── Settings window ──
  const bodies = new Set<HTMLElement>();
  const fieldHtml = (f: Field): string => {
    const v = S[f.k];
    const id = `data-cdx="${f.k}"`;
    switch (f.t) {
      case 'bool':
        return `<label class="cdx-row cdx-chk"><input type="checkbox" ${id}${v ? ' checked' : ''}> ${esc(f.label)}</label>`;
      case 'num':
        return `<label class="cdx-row"><span>${esc(f.label)}</span><input type="number" ${id} value="${v}"${f.min !== undefined ? ` min="${f.min}"` : ''}${f.max !== undefined ? ` max="${f.max}"` : ''} step="${f.step ?? 1}"></label>`;
      case 'sel':
        return `<label class="cdx-row"><span>${esc(f.label)}</span><select ${id}>${f.opts
          .map((o) => {
            const [val, lab] = Array.isArray(o) ? o : [o, o];
            return `<option value="${esc(String(val))}"${String(val) === String(v) ? ' selected' : ''}>${esc(lab)}</option>`;
          })
          .join('')}</select></label>`;
      case 'color':
        return `<label class="cdx-row"><span>${esc(f.label)}</span><input type="color" ${id} value="${esc(String(v))}"></label>`;
      default:
        return `<label class="cdx-row"><span>${esc(f.label)}</span><input type="text" ${id} value="${esc(String(v))}" size="10"></label>`;
    }
  };
  const render = () => {
    const html =
      `<div class="cdx-win"><div class="cdx-top"><button data-cdx-act="toggle" class="${S.enabled ? 'cdx-on' : ''}">${S.enabled ? '● CDX on chart' : '○ CDX off'}</button>` +
      '<button data-cdx-act="reset">Reset to defaults</button></div>' +
      "<div class=\"cdx-note\">R = best move in your favour ÷ risk (the script's live R). A trade ends at its stop, when it stalls (closes against the 3-bar HA average), on the runner trail once it reaches the runner R, or at the next entry: win = best R ≥ Target, loss = closed below it, void = the fill candle traded through the stop (−1R, not in the win rate). Stats cover the whole history. Closed bars only; nothing is traded.</div>" +
      perfPanelSettingsHtml('cdx') +
      FORM.map(([grp, fs]) => `<details class="cdx-grp"${grp === 'Engine' || grp === 'Entry mode / OTE' ? ' open' : ''}><summary>${esc(grp)}</summary>${fs.map(fieldHtml).join('')}</details>`).join('') +
      '</div>';
    for (const b of bodies) {
      // Keep the open / closed state of the groups across re-renders.
      const open = Array.from(b.querySelectorAll('details')).map((d) => d.open);
      b.innerHTML = html;
      if (open.length) b.querySelectorAll('details').forEach((d, k) => (d.open = open[k] ?? d.open));
    }
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLElement;
    const act = el.closest<HTMLElement>('[data-cdx-act]')?.dataset.cdxAct;
    if (e.type === 'click' && act) {
      if (act === 'toggle') setEnabled(!S.enabled);
      if (act === 'reset') {
        Object.assign(S, { ...CDX_UI_DEFAULTS, enabled: S.enabled });
        save();
      }
      cache = undefined;
      app.dirty = true;
      render();
      return;
    }
    const k = (el as HTMLInputElement).dataset?.cdx as keyof CdxSettings | undefined;
    if (!k || e.type !== 'change') return;
    const inp = el as HTMLInputElement;
    const cur = S[k];
    const next: unknown = inp.type === 'checkbox' ? inp.checked : typeof cur === 'number' ? Number(inp.value) : inp.value;
    if (typeof next === 'number' && !Number.isFinite(next)) return;
    (S as unknown as Record<string, unknown>)[k] = next;
    save();
    cache = undefined;
    app.dirty = true;
  };
  if (typeof document !== 'undefined' && !document.getElementById('cdx-css')) {
    const st = document.createElement('style');
    st.id = 'cdx-css';
    st.textContent = `.cdx-win{font-size:12px;display:flex;flex-direction:column;gap:6px;min-width:300px}
.cdx-top{display:flex;gap:6px}.cdx-top button{padding:4px 10px}.cdx-on{outline:1px solid #2ea8ff;color:#2ea8ff}
.cdx-note{color:var(--muted,#a8957d);font-size:11px;line-height:1.35}
.cdx-grp{border:1px solid var(--border,#2a2e39);border-radius:4px;padding:2px 8px}.cdx-grp summary{cursor:pointer;font-weight:600;padding:4px 0;color:#2ea8ff}
.cdx-row{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:3px 0}.cdx-row input[type=number]{width:80px}.cdx-chk{justify-content:flex-start}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'cdx',
        title: '📊 CDX V3 Pro — settings',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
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

  // ── Scanner: CDX on every asset of the chart's market (the same settings as the chart) ──
  const SCAN_KEY = 'trademax.cdxScan.v1';
  const SCAN_TFS = TIMEFRAMES; // every timeframe (core/timeframes)
  const SC: { tf: number; recent: number; max: number; showAll: boolean } = (() => {
    const d = { tf: 900_000, recent: 3, max: 80, showAll: false };
    try {
      return { ...d, ...(JSON.parse(localStorage.getItem(SCAN_KEY) ?? '{}') as Partial<typeof d>) };
    } catch {
      return d;
    }
  })();
  const saveScan = () => {
    try {
      localStorage.setItem(SCAN_KEY, JSON.stringify(SC));
    } catch {
      /* storage unavailable */
    }
  };
  interface Row {
    info: SymbolInfo;
    st?: CdxStatus;
    price?: number;
    err?: string;
  }
  let rows: Row[] = [];
  let scanKind = '';
  let running: AbortController | undefined;
  let progress = '';
  const scanBodies = new Set<HTMLElement>();
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'deriv';
  const tfLabel = (ms: number) => TF_OPTS.find(([v]) => v === ms)?.[1] ?? SCAN_TFS.find(([v]) => v === ms)?.[1] ?? `${ms / 60_000}m`;
  const ago = (k: number) => (k === 0 ? 'on the last bar' : `${k} bar${k === 1 ? '' : 's'} ago`);
  // "Show" display filter (rules passed so far; remembered; the labels follow the fresh window and entry mode).
  let scanShow = validShow(cdxScanShows(SC.recent, false), loadShow('cdx'));
  const side = (d: number) => (d === 1 ? '<b class="cs-buy">LONG</b>' : '<b class="cs-sell">SHORT</b>');
  const cell = (r: Row): string => {
    if (r.err) return `<span class="cs-muted">${esc(r.err)}</span>`;
    const s = r.st;
    if (!s) return '<span class="cs-muted">…</span>';
    const out: string[] = [];
    if (s.open)
      out.push(
        `${side(s.open.dir)} trade ${s.open.barsIn <= SC.recent ? '<b>new</b> ' : ''}${ago(s.open.barsIn)} · <b>${rText(s.open.r)}</b> best · entry ${fmtP(s.open.entry)} · SL ${fmtP(s.open.stop)} · TP1 ${fmtP(s.open.t1)} · TP2 ${fmtP(s.open.t2)}`,
      );
    if (s.ote) out.push(`${side(s.ote.dir)} OTE waiting at <b>${fmtP(s.ote.level)}</b> (${Number.isFinite(s.ote.distAtr) ? s.ote.distAtr.toFixed(1) : '—'} ATR away) · SL ${fmtP(s.ote.stop)} · TP1 ${fmtP(s.ote.target)}`);
    // In OTE / Confluence mode the markers sit on the fills: the last one is an entry, not the raw signal.
    if (s.last) out.push(`<span class="${s.last.barsAgo <= SC.recent ? '' : 'cs-muted'}">${S.mode === 'Signals only' ? 'CDX' : 'Last CDX'} ${s.last.dir === 1 ? 'LONG' : 'SHORT'} ${S.mode === 'Signals only' ? 'signal' : 'entry'} ${ago(s.last.barsAgo)} · confluence ${s.last.score}/6</span>`);
    out.push(`<span class="cs-muted">Engine trend ${s.trend === 1 ? 'up' : 'down'}</span>`);
    return out.join('<br>');
  };
  const renderScan = () => {
    const sorted = [...rows].sort((a, b) => (a.st?.rank ?? 1e9) - (b.st?.rank ?? 1e9));
    const shows = cdxScanShows(SC.recent, S.mode === 'Signals only');
    const shown = scanShow !== 'all' ? sorted.filter((r) => r.st && showsRow(shows, scanShow, r.st)) : SC.showAll ? sorted : sorted.filter((r) => r.st?.hot);
    const n = { sig: 0, trade: 0, ote: 0 };
    for (const r of rows) {
      const s = r.st;
      if (!s) continue;
      if (s.last && s.last.barsAgo <= SC.recent) n.sig++;
      if (s.open) n.trade++;
      if (s.ote && s.ote.distAtr <= 1) n.ote++;
    }
    for (const body of scanBodies)
      body.innerHTML = `<div class="cs-win">
        <div class="cs-bar">
          <b>${esc(scanKind || kindNow())}</b>
          <select data-cs="tf">${SCAN_TFS.map(([v, l]) => `<option value="${v}"${v === SC.tf ? ' selected' : ''}>${l}</option>`).join('')}</select>
          <select data-cs="recent">${[1, 3, 5, 10].map((v) => `<option value="${v}"${v === SC.recent ? ' selected' : ''}>fresh = last ${v} bar${v > 1 ? 's' : ''}</option>`).join('')}</select>
          <select data-cs="max">${[30, 80, 150, 400].map((v) => `<option value="${v}"${v === SC.max ? ' selected' : ''}>${v === 400 ? 'All' : `Top ${v}`}</option>`).join('')}</select>
          ${running ? '<button data-cs="stop">■ Stop</button>' : '<button data-cs="scan" class="cs-go">Scan</button>'}
          ${showSelectHtml('cs', shows, scanShow)}
          <label class="cs-chk"><input type="checkbox" data-cs="all"${SC.showAll ? ' checked' : ''}> All</label>
        </div>
        <div class="cs-sum">${esc(progress)}${rows.length && !running ? ` · ${n.sig} fresh ${S.mode === 'Signals only' ? 'signals' : 'entries'} · ${n.ote} OTE within 1 ATR · ${n.trade} open trades` : ''}</div>
        <div class="cs-note">Uses your CDX settings (engine, filters, entry mode <b>${esc(S.mode)}</b>, OTE ${S.oteLvl}). Shown: a signal or a new trade in the fresh window, or an OTE limit within 1 ATR of price (tick All for every asset). R = best move so far ÷ risk. Closed bars only; nothing is traded.</div>
        <table class="cs-table"><thead><tr><th>Asset</th><th>Price</th><th>CDX · ${esc(tfLabel(SC.tf))}</th><th></th></tr></thead><tbody>
        ${
          shown.length
            ? shown
                .map((r) => `<tr><td><b>${esc(r.info.symbol)}</b>${r.info.name ? `<div class="cs-muted">${esc(r.info.name)}</div>` : ''}</td><td>${fmtP(r.price ?? NaN)}</td><td>${cell(r)}</td><td><button data-cs="view" data-sym="${esc(r.info.symbol)}" title="Open the chart with CDX on">📈</button></td></tr>`)
                .join('')
            : `<tr><td colspan="4" class="cs-muted">${rows.length ? (scanShow !== 'all' ? 'No asset matches — pick another “Show” filter.' : 'Nothing fresh — tick All to see every asset.') : 'Press Scan.'}</td></tr>`
        }
        </tbody></table>
      </div>`;
  };
  const scan = async () => {
    running?.abort();
    const ac = new AbortController();
    running = ac;
    scanKind = kindNow();
    rows = [];
    progress = 'Loading…';
    renderScan();
    try {
      const list = await fetchSymbols(scanKind);
      rows = list.symbols.slice(0, SC.max).map((info) => ({ info }));
      let done = 0;
      let next = 0;
      const grid = new PriceGrid(1);
      const params = cdxParamsOf(S);
      const tf = SC.tf;
      const recent = SC.recent;
      const structTF = S.structAlign ? S.structTF : 0;
      const worker = async () => {
        while (!ac.signal.aborted && next < rows.length) {
          const r = rows[next++];
          try {
            const feed = createFeed(scanKind, r.info.symbol);
            if (!feed) throw new Error('not available');
            const fp = await fetchHistoryBars(feed, tf, grid, 700, ac.signal);
            const closed = toCdx(fp.slice(0, -1));
            if (closed.length < 60) throw new Error('not enough history');
            let structBiasAt: ((t: number) => number) | undefined;
            if (structTF) {
              const hb = toCdx(await fetchHistoryBars(feed, structTF, grid, 400, ac.signal));
              const hbias = cdxBias(hb);
              if (hb.length) structBiasAt = (t) => htfBiasAt(hb, hbias, t);
            }
            const res = runCdx(closed, params, { tfMs: tf, structBiasAt });
            r.st = cdxStatus(res, closed, recent);
            r.price = fp[fp.length - 1]?.close;
          } catch (e) {
            if (ac.signal.aborted) return;
            r.err = String((e as Error)?.message ?? e).slice(0, 60);
          }
          done++;
          progress = `${done}/${rows.length}`;
          renderScan();
          await new Promise((res) => setTimeout(res, 120)); // gentle on public rate limits
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      progress = ac.signal.aborted ? `Stopped ${done}/${rows.length}` : `${rows.length} assets · CDX · ${tfLabel(tf)}`;
    } catch (e) {
      progress = `Failed: ${String((e as Error)?.message ?? e).slice(0, 60)}`;
    }
    if (running === ac) running = undefined;
    renderScan();
  };
  const view = (symbol: string) => {
    if (!S.enabled) setEnabled(true);
    const fs = document.getElementById('feed') as HTMLSelectElement | null;
    if (fs && scanKind && fs.value !== scanKind) {
      fs.value = scanKind;
      fs.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const tfSel = document.getElementById('tf') as HTMLSelectElement | null;
    if (tfSel) {
      if (!Array.from(tfSel.options).some((o) => Number(o.value) === SC.tf)) {
        const o = document.createElement('option');
        o.value = String(SC.tf);
        o.textContent = tfLabel(SC.tf);
        tfSel.appendChild(o);
      }
      tfSel.value = String(SC.tf);
    }
    const s = document.getElementById('symbol') as HTMLInputElement | null;
    if (!s) return;
    s.value = symbol;
    s.dispatchEvent(new Event('change', { bubbles: true }));
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };
  const onScan = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-cs]')?.dataset.cs;
    if (e.type === 'change') {
      const v = (t as HTMLSelectElement).value;
      if (act === 'tf') SC.tf = Number(v);
      else if (act === 'recent') SC.recent = Number(v) || 3;
      else if (act === 'max') SC.max = Number(v);
      else if (act === 'all') SC.showAll = (t as HTMLInputElement).checked;
      else if (act === 'show') {
        scanShow = validShow(cdxScanShows(SC.recent, false), v);
        saveShow('cdx', scanShow);
        renderScan();
        return;
      } else return;
      if (act === 'tf') rows = [];
      saveScan();
      renderScan();
      return;
    }
    if (act === 'scan') void scan();
    else if (act === 'stop') {
      running?.abort();
      running = undefined;
      renderScan();
    } else if (act === 'view') view(t.closest<HTMLElement>('[data-sym]')!.dataset.sym!);
  };
  if (!document.getElementById('cs-style')) {
    const st = document.createElement('style');
    st.id = 'cs-style';
    st.textContent = `.cs-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.cs-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.cs-go{background:#2ea8ff;color:#fff;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.cs-chk{display:flex;gap:4px;align-items:center}.cs-sum,.cs-note{color:var(--muted,#a8957d)}.cs-note{font-size:11px}
.cs-table{width:100%;border-collapse:collapse}.cs-table th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.cs-table td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}.cs-table td:last-child{width:1%}.cs-table button{cursor:pointer;padding:2px 6px}
.cs-buy{color:#00d18f}.cs-sell{color:#ff4d6a}.cs-muted{color:var(--muted,#a8957d);font-size:11px}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'cdx-scan',
        title: '🔎 CDX scan',
        build: (body: HTMLElement) => {
          scanBodies.add(body);
          renderScan();
          body.addEventListener('click', onScan);
          body.addEventListener('change', onScan);
          return () => {
            scanBodies.delete(body);
            body.removeEventListener('click', onScan);
            body.removeEventListener('change', onScan);
          };
        },
      },
    }),
  );
  // Follow the chart's market while idle.
  let shownKind = kindNow();
  setInterval(() => {
    const k = kindNow();
    if (!running && k !== shownKind) {
      shownKind = k;
      if (k !== scanKind) {
        scanKind = '';
        rows = [];
        progress = '';
      }
      renderScan();
    }
  }, 1000);

  // ── Ribbon: Indicators & Strategies → CDX ──
  let onBtn: HTMLButtonElement | null = null;
  const setEnabled = (on: boolean) => {
    S.enabled = on;
    onBtn?.classList.toggle('cdx-on', on);
    if (onBtn) onBtn.title = `CDX on chart: ${on ? 'ON' : 'off'} — CDX LONG / SHORT signals, OTE entries, position boxes with live R, liquidity targets, order blocks, sessions, HTF bias and performance dashboards`;
    save();
    cache = undefined;
    app.dirty = true;
    render();
  };
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="cdxChartBtn"><span>📊</span>CDX on chart</button>' +
      '<button class="rbig" id="cdxScanBtn" title="CDX on every asset of the market: fresh signals, OTE limits near price, open trades with their R"><span>🔎</span>CDX scan</button>' +
      '<button class="rbig" id="cdxSettingsBtn" title="CDX V3 Pro settings"><span>⚙️</span>CDX settings</button></div>' +
      '<div class="rcap">CDX</div>';
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('#cdxChartBtn');
    // Right-click = this strategy's settings window (the settings are saved and shared with the chart and its scanners).
    onBtn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'cdx' } }));
    });
    onBtn?.addEventListener('click', () => setEnabled(!S.enabled));
    group.querySelector('#cdxSettingsBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'cdx' } })));
    group.querySelector('#cdxScanBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'cdx-scan' } })));
  }
  setEnabled(S.enabled);
  registerPerfPanel('cdx', { label: 'CDX', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  registerChartLayer('cdx', { label: 'CDX', isOn: () => S.enabled, off: () => setEnabled(false) });
}
