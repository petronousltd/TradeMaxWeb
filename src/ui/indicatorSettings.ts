/**
 * Indicator settings — every tool's tunable values that had no input in the app (ATR multipliers, lookbacks,
 * expiries, max-hold bars, thresholds, buffers …), in one window: Indicators & Strategies → Indicator settings.
 * Sections per tool (searchable); number boxes / switches with the factory default beside each; reset per tool or
 * all. Values are written into each tool's exported defaults object, which the tools read on every calculation, so
 * a change applies on the next candle close everywhere (chart, scanners, alerts); "Recalculate now" reloads the view.
 * Saved values are applied when this module loads — import it before the tool mounts (main.ts does).
 * Storage: localStorage trademax.indicatorSettings.v1 = { toolId: { param: number | boolean } }.
 */
import { DEFAULT_DRT, DEFAULT_DRT_CONT } from '../indicators/drt';
import { DEFAULT_HHLL } from '../indicators/drtHhLl';
import { DEFAULT_PRED } from '../indicators/drtPredictor';
import { DEFAULT_ORB } from '../indicators/nyOrbFvg';
import { MSNR_DEFAULTS } from '../indicators/msnr';
import { DRSI_DEFAULTS } from '../indicators/doubleRsi';
import { SP_DEFAULTS } from '../indicators/sevenPatterns';
import { HB_DEFAULTS } from '../indicators/harmonicBook';
import { G24_DEFAULTS } from '../indicators/gunner24';
import { BS_DEFAULTS } from '../indicators/bsTrading';
import { PV_DEFAULTS } from '../indicators/pristineOptions';
import { EW_DEFAULTS } from '../indicators/elliottOptions';
import { DEFAULT_PF } from '../indicators/pressureFlip';
import { DEFAULT_SP as TMS_DEFAULTS } from '../indicators/tmStructurePro';
import { DEFAULT_EST, DEFAULT_HUNT, DEFAULT_MBO } from '../indicators/stopsTracker';
import { DEFAULT_CALLOUTS } from '../indicators/vpCallouts';
import { DEFAULT_LIQ_PARAMS } from '../indicators/liquidityMap';
import { DEFAULT_PLAN_OPTS } from '../indicators/liquidityPlan';
import { onSettingsChanged, settingsChanged } from './settingsBus';

const KEY = 'trademax.indicatorSettings.v1';

/** [param, label, min, max, step] — booleans ignore min / max / step. */
type Field = [string, string, number?, number?, number?];
interface Section {
  id: string;
  tool: string;
  group: string;
  obj: Record<string, unknown>;
  fields: Field[];
  note?: string;
}

const o = (x: unknown) => x as Record<string, unknown>;
export const SECTIONS: Section[] = [
  { id: 'drt', tool: 'DRT — reversal', group: 'DRT', obj: o(DEFAULT_DRT), fields: [['k', 'Swing size (ATR ×)', 0.5, 20, 0.5], ['buf', 'Stop buffer (ATR ×)', 0, 2, 0.05], ['eqTol', 'Equal highs / lows tolerance (ATR ×)', 0, 2, 0.05], ['requireEqual', 'Require equal highs / lows'], ['expiry', 'Setup expiry (bars)', 1, 500, 1], ['minAtr', 'Min range (ATR ×)', 0, 50, 0.5], ['maxAtr', 'Max range (ATR ×)', 1, 200, 1], ['maxHold', 'Max hold (bars)', 1, 2000, 1], ['smt', 'SMT divergence filter'], ['liqK', 'Liquidity filter (ATR ×, 0 = off)', 0, 10, 0.5]] },
  { id: 'drtCont', tool: 'DRT — continuation', group: 'DRT', obj: o(DEFAULT_DRT_CONT), fields: [['k', 'Swing size (ATR ×)', 0.5, 20, 0.5], ['sweep', 'Require a sweep'], ['buf', 'Stop buffer (ATR ×)', 0, 2, 0.05], ['expiry', 'Setup expiry (bars)', 1, 500, 1], ['minAtr', 'Min range (ATR ×)', 0, 50, 0.5], ['maxAtr', 'Max range (ATR ×)', 1, 200, 1], ['maxHold', 'Max hold (bars)', 1, 2000, 1]] },
  { id: 'hhll', tool: 'DRT HH / LL', group: 'DRT', obj: o(DEFAULT_HHLL), fields: [['k', 'Swing size (ATR ×)', 0.5, 20, 0.5], ['buf', 'Stop buffer (ATR ×)', 0, 2, 0.05], ['expiry', 'Setup expiry (bars)', 1, 500, 1], ['minAtr', 'Min range (ATR ×)', 0, 50, 0.5], ['maxAtr', 'Max range (ATR ×)', 1, 200, 1], ['maxHold', 'Max hold (bars)', 1, 2000, 1]] },
  { id: 'pred', tool: 'DRT Predictor', group: 'DRT', obj: o(DEFAULT_PRED), fields: [['intPivot', 'Internal pivot (bars each side)', 1, 20, 1], ['consMin', 'Consolidation min (bars)', 2, 200, 1], ['consMax', 'Consolidation max (bars)', 3, 500, 1], ['consK', 'Consolidation width (ATR ×)', 0.1, 10, 0.1], ['devs', 'Deviations projected', 1, 10, 1], ['eqTolAtr', 'Equal-level tolerance (ATR ×)', 0, 2, 0.01], ['confTolAtr', 'Confluence tolerance (ATR ×)', 0, 2, 0.01], ['fvgMinAtr', 'Min FVG size (ATR ×)', 0, 2, 0.01], ['slBufAtr', 'Stop buffer (ATR ×)', 0, 2, 0.01], ['nineMin', '9 AM window start (minutes after midnight NY)', 0, 1439, 5], ['maxHold', 'Max hold (bars)', 1, 2000, 1], ['stopRun', 'Require a stop run']] },
  { id: 'orb', tool: 'NY 9 AM ORB FVG', group: 'Sessions', obj: o(DEFAULT_ORB), fields: [['rr', 'Reward : risk', 0.5, 10, 0.1], ['start', 'Range start (minutes after midnight NY)', 0, 1439, 5], ['rangeMin', 'Range length (minutes)', 1, 240, 1], ['lastEntry', 'Last entry (minutes after midnight NY)', 0, 1439, 5], ['flat', 'Flat by (minutes after midnight NY)', 0, 1439, 5]] },
  { id: 'msnr', tool: 'MSNR', group: 'Levels', obj: o(MSNR_DEFAULTS), fields: [['avLookback', 'A / V lookback (bars)', 1, 100, 1], ['oclTol', 'OCL tolerance (fraction)', 0, 0.5, 0.005]] },
  { id: 'drsi', tool: 'Double RSI', group: 'Oscillators', obj: o(DRSI_DEFAULTS), fields: [['pivot', 'Swing pivot for the stop (bars)', 1, 20, 1], ['maxHold', 'Max hold (bars)', 1, 2000, 1]] },
  { id: 'pristine', tool: 'Pristine (Velez)', group: 'Option tactics', obj: o(PV_DEFAULTS), fields: [['maLen', 'SMA / Bollinger length', 2, 400, 1], ['bbMult', 'Bollinger width (σ)', 0.5, 5, 0.1], ['cciLen', 'CCI length', 2, 100, 1], ['minRun', 'Min run of same-colour bars', 2, 12, 1], ['entryBars', 'Entry stop valid (bars)', 1, 20, 1], ['maxHold', 'Max hold (bars)', 1, 2000, 1]] },
  { id: 'elliott', tool: 'Elliott options', group: 'Option tactics', obj: o(EW_DEFAULTS), fields: [['atrLen', 'ATR length', 2, 200, 1], ['clusterAtr', 'Target cluster width (ATR ×)', 0, 5, 0.05]] },
  { id: 'seven', tool: '7 Patterns (Floyd)', group: 'Book patterns', obj: o(SP_DEFAULTS), fields: [['tickAtr', 'Entry / stop buffer (ATR ×)', 0, 2, 0.01], ['entryBars', 'Stop entry valid (bars)', 1, 50, 1], ['maxHold', 'Max hold (bars)', 1, 2000, 1], ['minStopAtr', 'Skip stops under (ATR ×)', 0, 5, 0.05], ['maxStopAtr', 'Skip stops over (ATR ×)', 0.5, 50, 0.5]] },
  { id: 'harm', tool: 'Harmonics', group: 'Book patterns', obj: o(HB_DEFAULTS), fields: [['confirmBars', 'Bars to wait for the reversal bar', 1, 100, 1], ['maxHold', 'Max hold (bars)', 1, 2000, 1]] },
  { id: 'g24', tool: 'GUNNER24', group: 'Book patterns', obj: o(G24_DEFAULTS), fields: [['bufferAtr', 'Lost-motion buffer (ATR ×)', 0, 3, 0.05], ['maxHold', 'Max hold (bars)', 1, 2000, 1]] },
  { id: 'bs', tool: 'BS Trading (supply & demand)', group: 'Book patterns', obj: o(BS_DEFAULTS), fields: [['baseMax', 'Base: max candles', 1, 20, 1], ['baseBodyPct', 'Base candle: max body (% of range)', 5, 100, 1], ['baseRangeAtr', 'Base: max height (ATR ×)', 0.2, 10, 0.1], ['legBodyAtr', 'Leg-out candle body (ATR ×)', 0.2, 10, 0.1], ['legMoveAtr', 'Leg-out move in 3 candles (ATR ×)', 0.2, 20, 0.1], ['departMult', 'Must leave by (× zone width)', 1, 20, 0.5], ['failBars', 'Failed if back within (bars)', 0, 50, 1], ['stopAtr', 'Stop beyond the distal line (ATR ×)', 0, 2, 0.01], ['minScore', 'Trade from score (confirmation)', 0, 10, 1], ['limitScore', 'Limit order from score', 0, 10, 1], ['minT1R', 'T1 (nearest opposing zone) at least (R)', 0.5, 20, 0.5], ['htfMult', 'Big picture: chart bars per HTF bar', 0, 100, 1], ['maxHold', 'Max hold (bars)', 1, 5000, 1]] },
  { id: 'pf', tool: 'Pressure Flip (CPFE)', group: 'Reversal engines', obj: o(DEFAULT_PF), fields: [['lookback', 'Exhaustion lookback (bars)', 2, 100, 1], ['minMoveAtr', 'Min move into the flip (ATR ×)', 0, 10, 0.1], ['minDirBars', 'Min directional bars', 1, 30, 1], ['minBodyPct', 'Min body (% of range)', 0, 100, 1], ['minWickPct', 'Min rejection wick (% of range)', 0, 100, 1], ['closePct', 'Close position (% of range)', 0, 100, 1], ['minScore', 'Min score', 0, 100, 1], ['volLen', 'Volume average length', 2, 200, 1], ['volMult', 'Volume multiple', 0.5, 10, 0.05], ['rsiLen', 'RSI length', 2, 100, 1], ['rsiTurn', 'RSI turn (points)', 0, 20, 0.5], ['buyRsiMax', 'Buy only under RSI', 0, 100, 1], ['sellRsiMin', 'Sell only over RSI', 0, 100, 1], ['atrLen', 'ATR length', 2, 200, 1], ['bufTicks', 'Stop buffer (ticks)', 0, 100, 1], ['optMinTrades', 'Optimizer min trades', 1, 500, 1]] },
  { id: 'tms', tool: 'TM Structure Pro', group: 'Structure', obj: o(TMS_DEFAULTS), fields: [['erLen', 'Efficiency-ratio length', 2, 200, 1], ['fast', 'Adaptive MA fast', 1, 50, 1], ['slow', 'Adaptive MA slow', 2, 400, 1], ['bandInner', 'Inner band (ATR ×)', 0, 10, 0.1], ['bandOuter', 'Outer band (ATR ×)', 0, 20, 0.1], ['slAtr', 'ATR stop (×)', 0.1, 20, 0.1], ['maxHold', 'Max hold (bars)', 1, 2000, 1]] },
  { id: 'est', tool: 'Stops Tracker — estimated stops', group: 'Order flow', obj: o(DEFAULT_EST), fields: [['windowMs', 'Burst window (ms)', 10, 10000, 10], ['minLevels', 'Min price levels crossed', 1, 50, 1], ['nearTicks', 'Near a level (ticks)', 0, 100, 1], ['adaptive', 'Adaptive thresholds']] },
  { id: 'hunt', tool: 'Stops Tracker — stop hunt', group: 'Order flow', obj: o(DEFAULT_HUNT), fields: [['k', 'Swing size (ATR ×)', 0.5, 20, 0.5], ['minVolume', 'Min sweep volume', 0, 1e9, 1], ['bufferAtr', 'Stop buffer (ATR ×)', 0, 3, 0.05], ['maxHold', 'Max hold (bars)', 1, 2000, 1]] },
  { id: 'mbo', tool: 'Stops Tracker — MBO book', group: 'Order flow', obj: o(DEFAULT_MBO), fields: [['reorderWindow', 'Re-order window (events)', 1, 10000, 1]] },
  { id: 'callouts', tool: 'VP callouts', group: 'Profiles', obj: o(DEFAULT_CALLOUTS), fields: [['levelAtr', 'At a level (ATR ×)', 0, 3, 0.01], ['bufAtr', 'Stop buffer (ATR ×)', 0, 3, 0.01], ['pivotL', 'Pivot left (bars)', 1, 20, 1], ['pivotR', 'Pivot right (bars)', 1, 20, 1], ['lookback', 'Lookback (bars)', 1, 500, 1], ['maxRiskAtr', 'Max risk (ATR ×)', 0.1, 50, 0.1]] },
  { id: 'liq', tool: 'Liquidity map', group: 'Liquidity', obj: o(DEFAULT_LIQ_PARAMS), fields: [['eqTolAtr', 'Equal highs / lows tolerance (ATR ×)', 0, 2, 0.01], ['maxPools', 'Max pools tracked', 1, 500, 1], ['periodLevels', 'Daily / weekly levels as pools']] },
  { id: 'liqPlan', tool: 'Liquidity map — trade plan', group: 'Liquidity', obj: o(DEFAULT_PLAN_OPTS), fields: [['fillBars', 'Fill within (bars)', 1, 500, 1], ['armBars', 'Armed for (bars)', 1, 500, 1], ['maxHold', 'Max hold (bars)', 1, 5000, 1], ['bufferAtr', 'Stop buffer (ATR ×)', 0, 3, 0.05]] },
];

/** Factory values (before any saved change). */
const FACTORY = new Map<string, Record<string, unknown>>();
for (const s of SECTIONS) FACTORY.set(s.id, { ...s.obj });

type Saved = Record<string, Record<string, number | boolean>>;
const load = (): Saved => {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Saved;
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
};
const store = (v: Saved) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(v));
  } catch {
    /* storage unavailable */
  }
};

/** Write a value into a tool's defaults object (type-checked against the factory value). */
function setParam(s: Section, k: string, v: unknown): boolean {
  const f = FACTORY.get(s.id)?.[k];
  if (typeof f === 'number' && typeof v === 'number' && Number.isFinite(v)) {
    s.obj[k] = v;
    return true;
  }
  if (typeof f === 'boolean' && typeof v === 'boolean') {
    s.obj[k] = v;
    return true;
  }
  return false;
}

// Apply the saved values now — before the tools' mounts copy or read their defaults.
{
  const saved = load();
  for (const s of SECTIONS) for (const [k, v] of Object.entries(saved[s.id] ?? {})) setParam(s, k, v);
}

/** A tool section's fields, current values and factory values (for the Report tab's ⚙ Inputs). */
export function settingsSection(id: string): { tool: string; fields: Field[]; value: (k: string) => unknown; factory: (k: string) => unknown } | undefined {
  const s = SECTIONS.find((x) => x.id === id);
  if (!s) return undefined;
  return { tool: s.tool, fields: s.fields, value: (k) => s.obj[k], factory: (k) => FACTORY.get(s.id)?.[k] };
}
/** Change one value of a tool section and save it (the same store as the Indicator settings window). */
export function setSettingsValue(id: string, k: string, v: number | boolean): boolean {
  const s = SECTIONS.find((x) => x.id === id);
  if (!s || !setParam(s, k, v)) return false;
  const saved = load();
  saved[s.id] = { ...(saved[s.id] ?? {}), [k]: v };
  store(saved);
  settingsChanged(KEY);
  return true;
}
/**
 * Set one value of a tool section for a moment WITHOUT saving it (the Report's parameter optimizer tries values this
 * way inside one synchronous step); returns the function that puts the previous value back, or undefined if refused.
 */
export function overrideSection(id: string, k: string, v: number | boolean): (() => void) | undefined {
  const s = SECTIONS.find((x) => x.id === id);
  if (!s) return undefined;
  const prev = s.obj[k];
  if (!setParam(s, k, v)) return undefined;
  return () => {
    s.obj[k] = prev;
  };
}

/** Back to the factory values for one tool section. */
export function resetSettingsSection(id: string): void {
  const s = SECTIONS.find((x) => x.id === id);
  if (!s) return;
  Object.assign(s.obj, FACTORY.get(s.id) ?? {});
  const saved = load();
  delete saved[s.id];
  store(saved);
  settingsChanged(KEY);
}

const esc = (x: string) => x.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function mountIndicatorSettings(ctx: { app: { dirty: boolean } }): void {
  let saved = load();
  let filter = '';
  const bodies = new Set<HTMLElement>();
  // The Report tab's ⚙ Inputs writes the same store: pick its changes up (and redraw if the window is open).
  onSettingsChanged(KEY, () => {
    saved = load();
    if (bodies.size) render();
  });
  const live = (s: Section) => s.fields.filter(([k]) => typeof FACTORY.get(s.id)?.[k] === 'number' || typeof FACTORY.get(s.id)?.[k] === 'boolean');

  const render = () => {
    const q = filter.trim().toLowerCase();
    const groups = new Map<string, Section[]>();
    for (const s of SECTIONS) {
      const fs = live(s);
      if (!fs.length) continue;
      if (q && !`${s.tool} ${s.group} ${fs.map((f) => f[1]).join(' ')}`.toLowerCase().includes(q)) continue;
      groups.set(s.group, [...(groups.get(s.group) ?? []), s]);
    }
    const nChanged = Object.values(saved).reduce((a, m) => a + Object.keys(m).length, 0);
    const html =
      `<div class="isx-win"><div class="isx-bar"><input type="search" data-isx="q" placeholder="Search a tool or setting…" value="${esc(filter)}"><span class="isx-muted">${nChanged ? `${nChanged} changed` : 'All factory values'}</span><button data-isx="resetAll"${nChanged ? '' : ' disabled'}>Reset all</button><button data-isx="reload" class="primary" title="Reload the chart view so every tool recalculates now">Recalculate now</button></div>` +
      '<div class="isx-note">The values the tools used to keep in code. A change is saved at once and applies from the next candle close everywhere — chart, scanners and alerts; Recalculate now applies it immediately.</div>' +
      [...groups.entries()]
        .map(
          ([g, ss]) =>
            `<div class="isx-group">${esc(g)}</div>` +
            ss
              .map((s) => {
                const fs = live(s);
                const ch = Object.keys(saved[s.id] ?? {}).length;
                return `<details class="isx-sec"${q || ch ? ' open' : ''}><summary><b>${esc(s.tool)}</b><span class="isx-muted">${fs.length} setting${fs.length === 1 ? '' : 's'}${ch ? ` · ${ch} changed` : ''}</span>${ch ? `<button data-isx="reset" data-sec="${s.id}">Reset</button>` : ''}</summary><div class="isx-grid">` +
                  fs
                    .map(([k, label, mn, mx, st]) => {
                      const def = FACTORY.get(s.id)![k];
                      const cur = s.obj[k];
                      const changed = cur !== def;
                      const input =
                        typeof def === 'boolean'
                          ? `<label class="isx-sw"><input type="checkbox" data-sec="${s.id}" data-k="${k}"${cur ? ' checked' : ''}><i></i></label>`
                          : `<input type="number" data-sec="${s.id}" data-k="${k}" value="${cur as number}"${mn !== undefined ? ` min="${mn}"` : ''}${mx !== undefined ? ` max="${mx}"` : ''} step="${st ?? 'any'}">`;
                      return `<div class="isx-row${changed ? ' isx-changed' : ''}"><span>${esc(label)}</span>${input}<span class="isx-def" title="Factory value">${changed ? `default ${String(def)}` : ''}</span></div>`;
                    })
                    .join('') +
                  '</div></details>';
              })
              .join(''),
        )
        .join('') +
      (groups.size ? '' : '<div class="isx-muted" style="padding:10px">No setting matches.</div>') +
      '</div>';
    for (const b of bodies) {
      const focus = document.activeElement as HTMLInputElement | null;
      const wasQ = focus?.dataset?.isx === 'q' && b.contains(focus);
      const caret = wasQ ? focus!.selectionStart : null;
      b.innerHTML = html;
      if (wasQ) {
        const inp = b.querySelector<HTMLInputElement>('[data-isx="q"]');
        inp?.focus();
        if (inp && caret !== null) inp.setSelectionRange(caret, caret);
      }
    }
  };

  const commit = (s: Section, k: string, v: number | boolean) => {
    const def = FACTORY.get(s.id)![k];
    if (!setParam(s, k, v)) return;
    saved[s.id] ??= {};
    if (v === def) delete saved[s.id][k];
    else saved[s.id][k] = v;
    if (!Object.keys(saved[s.id]).length) delete saved[s.id];
    store(saved);
    ctx.app.dirty = true;
  };
  const resetSec = (s: Section) => {
    for (const [k, v] of Object.entries(FACTORY.get(s.id)!)) s.obj[k] = v;
    delete saved[s.id];
    store(saved);
    ctx.app.dirty = true;
  };

  const onWin = (e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.isx === 'q') {
      if (e.type === 'input') {
        filter = t.value;
        render();
      }
      return;
    }
    if (e.type === 'change' && t.dataset.sec && t.dataset.k) {
      const s = SECTIONS.find((x) => x.id === t.dataset.sec);
      if (!s) return;
      if (t.type === 'checkbox') commit(s, t.dataset.k, t.checked);
      else {
        const v = Number(t.value);
        if (!Number.isFinite(v)) return render();
        const mn = Number(t.min), mx = Number(t.max);
        commit(s, t.dataset.k, Math.min(Number.isFinite(mx) && t.max !== '' ? mx : v, Math.max(Number.isFinite(mn) && t.min !== '' ? mn : v, v)));
      }
      render();
      return;
    }
    if (e.type !== 'click') return;
    const btn = t.closest<HTMLElement>('[data-isx]');
    if (!btn) return;
    const act = btn.dataset.isx;
    if (act === 'reset') {
      e.preventDefault();
      const s = SECTIONS.find((x) => x.id === btn.dataset.sec);
      if (s) resetSec(s);
      render();
    } else if (act === 'resetAll') {
      for (const s of SECTIONS) resetSec(s);
      saved = {};
      store(saved);
      render();
    } else if (act === 'reload') location.reload();
  };

  if (!document.getElementById('isx-style')) {
    const st = document.createElement('style');
    st.id = 'isx-style';
    st.textContent = `.isx-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:420px;max-width:640px}
.isx-bar{display:flex;gap:6px;align-items:center;position:sticky;top:0;z-index:1;padding:2px 0 6px;background:inherit}
.isx-bar input[type=search]{flex:1;min-width:160px}
.isx-note,.isx-muted{color:var(--muted,#8f97a8);font-size:11px;line-height:1.35}
.isx-group{margin-top:6px;font-size:10px;font-weight:800;letter-spacing:1.2px;text-transform:uppercase;color:var(--accent,#f5b301)}
.isx-sec{border:1px solid var(--border,rgba(255,255,255,.08));border-radius:8px;background:rgba(255,255,255,.025)}
.isx-sec summary{display:flex;gap:8px;align-items:center;padding:6px 10px;cursor:pointer;list-style:none}
.isx-sec summary::-webkit-details-marker{display:none}
.isx-sec summary::before{content:'›';display:inline-block;transition:transform .15s;color:var(--muted)}
.isx-sec[open] summary::before{transform:rotate(90deg)}
.isx-sec summary button{margin-left:auto;padding:1px 8px;font-size:11px}
.isx-grid{display:grid;grid-template-columns:1fr;gap:2px;padding:2px 10px 8px}
.isx-row{display:grid;grid-template-columns:1fr 92px 84px;gap:8px;align-items:center;padding:3px 0;border-top:1px solid rgba(255,255,255,.04)}
.isx-row input[type=number]{width:92px}
.isx-row.isx-changed>span:first-child{color:var(--text)}
.isx-row.isx-changed>span:first-child::after{content:' •';color:var(--accent,#f5b301)}
.isx-def{color:var(--muted);font-size:10px;text-align:right}
.isx-sw{position:relative;display:inline-block;width:34px;height:18px}
.isx-sw input{opacity:0;width:0;height:0}
.isx-sw i{position:absolute;inset:0;border-radius:9px;background:rgba(255,255,255,.12);transition:background .15s;cursor:pointer}
.isx-sw i::after{content:'';position:absolute;left:2px;top:2px;width:14px;height:14px;border-radius:50%;background:#cfd5e0;transition:transform .15s}
.isx-sw input:checked+i{background:rgba(245,179,1,.75)}
.isx-sw input:checked+i::after{transform:translateX(16px);background:#1a1000}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'indicator-settings',
        title: 'Indicator settings',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('click', onWin);
          body.addEventListener('change', onWin);
          body.addEventListener('input', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onWin);
            body.removeEventListener('change', onWin);
            body.removeEventListener('input', onWin);
          };
        },
      },
    }),
  );

  // Ribbon: Indicators & Strategies → the Indicators group (beside Indicators / Favourites / Templates), so it is
  // always on the ribbon, never in More.
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane && !document.getElementById('isxBtn')) {
    const b = document.createElement('button');
    b.className = 'rbig';
    b.id = 'isxBtn';
    b.title = "Every tool's hidden values (lengths, ATR multipliers, thresholds, expiries) in one place";
    b.innerHTML = '<span>⚙</span>Settings';
    b.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'indicator-settings' } })));
    // The group captioned "Indicators" once the tab is organised (else the first group).
    const groups = Array.from(pane.querySelectorAll<HTMLElement>(':scope > .rgroup'));
    const first = groups.find((g) => g.querySelector(':scope > .rcap')?.textContent?.trim() === 'Indicators') ?? groups[0];
    const row = first?.querySelector<HTMLElement>(':scope > .rrow');
    if (row) row.append(b);
    else {
      const g = document.createElement('div');
      g.className = 'rgroup';
      g.innerHTML = '<div class="rrow"></div><div class="rcap">Settings</div>';
      g.querySelector('.rrow')!.append(b);
      pane.prepend(g);
    }
  }
}
