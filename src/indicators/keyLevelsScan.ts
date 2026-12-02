/**
 * Key Levels scan row (src/ui/moreScansMount.ts): runKeyLevels — the same engine the chart draws — on one market's
 * closed candles, and the newest reject / break / retest at a drawn zone as a setup: entry at that candle's close,
 * stop beyond the zone (plus 0.1 ATR), target the next drawn zone the other way (or 2R when there is none); then
 * whether it is still open, hit its target or its stop. Stage words follow src/notify/rules.ts SCAN_STAGES:
 * "rejection at support" / "break above resistance" / "retest of new support" (setup), "TP hit" / "SL hit" (exit).
 * Live (rank ≥ 4) = the event is on one of the last `recentBars` candles and still open, or it hit TP / SL there.
 * Key = event candle time + kind + side + zone mid + outcome (no scan time). Pure.
 */
import type { CrtBar } from './crt';
import type { ScanHit } from './crtIrlScan';
import { KEY_LEVELS_DEFAULTS, type KeyLevelsParams, type KlRef, runKeyLevels } from './keyLevels';
import { barVol, keyNum, planLine, planMarksAt, scanPx, type ScanPlan, walkPlan } from './scanPlanLine';

export const KL_SCAN_RECENT = 3;

const EV_TEXT = {
  reject: (d: 1 | -1) => (d === 1 ? 'rejection at support' : 'rejection at resistance'),
  break: (d: 1 | -1) => (d === 1 ? 'break above resistance' : 'break below support'),
  retest: (d: 1 | -1) => (d === 1 ? 'retest of new support' : 'retest of new resistance'),
} as const;

export function keyLevelsScanBars(bars: readonly CrtBar[], p: Partial<KeyLevelsParams> = KEY_LEVELS_DEFAULTS, refs: readonly KlRef[] = [], recentBars = KL_SCAN_RECENT): ScanHit {
  const r = runKeyLevels(
    bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: barVol(b) })),
    { ...KEY_LEVELS_DEFAULTS, ...p },
    refs,
  );
  const L = bars.length - 1;
  const price = bars[L]?.c ?? NaN;
  const st = r.stats;
  const record = st.rejects ? `${st.heldPct.toFixed(0)}% of rejects held` : 'no rejects yet';
  const recordSub = `${st.rejects} rejects · ${st.breaks} breaks · ${st.retestsHeld}/${st.retests} retests held`;
  const shown = new Set(r.shown);
  const byId = new Map(r.zones.map((z) => [z.id, z]));
  const drawn = r.shown.map((id) => byId.get(id)!).filter(Boolean);
  const ev = [...r.events].reverse().find((e) => shown.has(e.zone));
  const zoneLines = drawn
    .slice()
    .sort((a, b) => b.mid - a.mid)
    .slice(0, 4)
    .map((z) => `${z.role === 'support' ? 'S' : 'R'} ${scanPx(z.bottom)}–${scanPx(z.top)} · ${'★'.repeat(z.strength)}`);
  const zones = drawn.map((z) => ({ top: z.top, bot: z.bottom, label: `${z.role === 'support' ? 'S' : 'R'} ${'★'.repeat(z.strength)}`, color: z.role === 'support' ? 'rgba(8,153,129,0.18)' : 'rgba(242,54,69,0.18)', t: bars[z.i0]?.t }));
  if (!ev || L < 1) return { stage: drawn.length ? 'watch · no recent reaction' : 'no zones', rank: drawn.length ? 1 : 0, lines: zoneLines, record, recordSub, key: 'none', price, zones };
  const z = byId.get(ev.zone)!;
  const atr = r.atr > 0 ? r.atr : Math.abs(z.top - z.bottom);
  const entry = bars[ev.i].c;
  const stop = ev.dir === 1 ? Math.min(z.bottom, bars[ev.i].l) - 0.1 * atr : Math.max(z.top, bars[ev.i].h) + 0.1 * atr;
  const risk = Math.abs(entry - stop);
  const next = drawn.filter((o) => o.id !== z.id && (ev.dir === 1 ? o.bottom > entry : o.top < entry)).sort((a, b) => (ev.dir === 1 ? a.bottom - b.bottom : b.top - a.top))[0];
  const target = next ? (ev.dir === 1 ? next.bottom : next.top) : entry + ev.dir * 2 * risk;
  const plan: ScanPlan = { dir: ev.dir, entry, stop, target };
  const w = walkPlan(bars, ev.i, plan);
  const age = L - ev.i;
  const base = EV_TEXT[ev.kind](ev.dir);
  const exitAge = w.i !== undefined ? L - w.i : Infinity;
  const stage = w.outcome === 'tp' ? `TP hit · ${base}` : w.outcome === 'sl' ? `SL hit · ${base}` : base;
  const rank = w.outcome === 'open' ? (age < recentBars ? 6 : 4) : exitAge < recentBars ? 4 : 1;
  return {
    stage,
    rank,
    dir: ev.dir,
    at: bars[ev.i].t,
    lines: [planLine(plan), `zone ${scanPx(z.bottom)}–${scanPx(z.top)} · ${z.touches} swings${z.refs.length ? ` · ${z.refs.join('/')}` : ''}`, ...zoneLines.slice(0, 2)],
    record,
    recordSub,
    key: `${bars[ev.i].t}|${ev.kind}|${ev.dir}|${keyNum(z.mid)}|${w.outcome}`,
    price,
    distPct: w.outcome === 'open' && price ? (Math.abs(price - entry) / price) * 100 : undefined,
    marks: planMarksAt(plan, bars[ev.i].t),
    zones,
  };
}
