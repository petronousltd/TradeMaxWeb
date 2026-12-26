/**
 * One pass of the five book tools on one asset's closed bars, summarised for the scanner (src/ui/toolScanMount.ts):
 *  - Pristine (Velez)       the newest live combo (CALLS / PUTS) with its state and plan;
 *  - Elliott options        the wave state now and the book's spread, the unwind and the first target;
 *  - 7 Patterns (Floyd)     the newest setups in the fresh window (codes, confluence) and the newest box's state;
 *  - Harmonics              the newest pattern: a fresh entry in the PRZ, or forming with the PRZ distance in ATR;
 *  - GUNNER24               the current setup, where price is (arc / square / time line), the newest signal, invalid.
 * Each summary has `fresh` (worth listing now) and `age` (bars since the event, for sorting). Pure; nothing is traded.
 */
import { ewAnalyze, EwParams } from './elliottOptions';
import { runGunner24, G24_ARCS } from './gunner24';
import { HB_NAMES, runHarmonics } from './harmonicBook';
import { pvOptionPlan, PvParams, runPristine } from './pristineOptions';
import { sig6 } from './scanPlanLine';
import { runSevenPatterns, SP_NAMES, SP_SHORT, SpParams } from './sevenPatterns';
import { bsActiveZones, runBsTrading, BS_TYPE_NAMES } from './bsTrading';

export interface TsBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type ToolId = 'pristine' | 'elliott' | 'seven' | 'harm' | 'g24' | 'bs';
export const TOOL_IDS: ToolId[] = ['pristine', 'elliott', 'seven', 'harm', 'g24', 'bs'];
export const TOOL_NAMES: Record<ToolId, string> = {
  pristine: '🕯 Pristine (Velez)',
  elliott: '🌊 Elliott options',
  seven: '🕯 7 Patterns',
  harm: '🦋 Harmonics',
  g24: '📐 GUNNER24',
  bs: '⚖ BS Trading',
};

export interface ToolSummary {
  /** Worth listing now (a setup inside the fresh window / live). */
  fresh: boolean;
  /** Bars since the event (0 = the last closed bar); large when none. */
  age: number;
  /** 1 long / bullish, −1 short / bearish, 0 none. */
  dir: number;
  head: string;
  lines: string[];
  state?: string;
  /** Plan prices for the mini position box. */
  box?: { entry: number; stop: number; target: number; live: boolean };
}

export interface ToolScanOpts {
  tfMs: number;
  /** Fresh window in bars. */
  recent: number;
  pristine?: Partial<PvParams>;
  elliott?: Partial<EwParams>;
  seven?: Partial<SpParams>;
  harmSwing?: number;
  g24Swing?: number;
}

const f = (x: number) => (Math.abs(x) >= 1000 ? x.toFixed(2) : Math.abs(x) >= 10 ? x.toFixed(3) : sig6(x));
const NONE = (head: string): ToolSummary => ({ fresh: false, age: 1e9, dir: 0, head, lines: [] });
const rTxt = (r: number) => `${r >= 0 ? '+' : ''}${r.toFixed(2)}R`;

export function scanTools(bars: readonly TsBar[], o: ToolScanOpts, tools: readonly ToolId[] = TOOL_IDS): Partial<Record<ToolId, ToolSummary>> {
  const out: Partial<Record<ToolId, ToolSummary>> = {};
  const li = bars.length - 1;
  if (li < 40) return out;
  const c = bars[li].c;

  if (tools.includes('pristine')) {
    const r = runPristine(bars, o.pristine);
    const s = [...r.signals].reverse().find((x) => !x.cancelled);
    if (!s) out.pristine = NONE('no combo');
    else {
      const plan = pvOptionPlan(s, o.tfMs, o.pristine?.strikeStep ?? 0);
      const age = li - s.i;
      const open = s.fillI !== undefined && !s.outcome;
      const waiting = s.fillI === undefined;
      out.pristine = {
        fresh: age <= o.recent || open || waiting,
        age,
        dir: s.dir,
        head: `${plan.title} · ${s.run} ${s.dir === 1 ? 'red' : 'green'} + ${s.trigger}`,
        lines: [plan.lines[2], plan.lines[0], plan.lines[1]],
        state: s.outcome ? `closed ${rTxt(s.outcome.r)} (${s.outcome.how})` : open ? `open ${rTxt(((c - s.entry) * s.dir) / (Math.abs(s.entry - s.stop) || 1e-9))}` : 'waiting for the entry',
        box: { entry: s.entry, stop: s.stop, target: s.t2, live: open },
      };
    }
  }

  if (tools.includes('elliott')) {
    const r = ewAnalyze(bars, o.elliott);
    const st = r.setup;
    if (!st) out.elliott = NONE('no valid count');
    else {
      const t1 = st.cluster ?? [...st.targets].sort((a, b) => (a.p - b.p) * st.dir)[0]?.p;
      const lastPivot = st.labels[st.labels.length - 1];
      out.elliott = {
        fresh: true,
        age: li - lastPivot.i,
        dir: st.dir,
        head: st.title,
        lines: [`${st.strategy.name}: ${st.strategy.legs.join(' · ')}`, `unwind ${f(st.unwind)}${t1 !== undefined ? ` · target ${f(t1)}${st.cluster !== undefined ? ' (cluster)' : ''}` : ''} · ${st.facts[0]}`],
        box: t1 !== undefined ? { entry: c, stop: st.unwind, target: t1, live: true } : undefined,
      };
    }
  }

  if (tools.includes('seven')) {
    const r = runSevenPatterns(bars, o.seven);
    const recent = r.signals.filter((s) => li - s.i <= o.recent);
    const s = [...r.signals].reverse().find((x) => !x.cancelled);
    if (!s) out.seven = NONE('no setup');
    else {
      const age = li - s.i;
      const open = s.fillI !== undefined && !s.outcome;
      const waiting = s.fillI === undefined;
      const codes = [...new Set(recent.filter((x) => x.dir === s.dir).map((x) => SP_SHORT[x.pat]))].filter((x) => x !== SP_SHORT[s.pat]);
      out.seven = {
        fresh: recent.length > 0 || open || waiting,
        age,
        dir: s.dir,
        head: `${s.dir === 1 ? '▲ LONG' : '▼ SHORT'} ${SP_NAMES[s.pat]}${codes.length ? ` (+ ${codes.join(', ')})` : ''}${s.confluence > 1 ? ` · confluence ×${s.confluence}` : ''}`,
        lines: [`${s.order === 'stop' ? 'stop entry' : 'at the open'} ${f(s.entry)} · stop ${f(s.stop)} · 1R ${f(s.t1)} · 2R ${f(s.t2)}`, ...(s.notes.length ? [s.notes.join(' · ')] : [])],
        state: s.outcome ? `closed ${rTxt(s.outcome.r)} (${s.outcome.how})` : open ? `open ${rTxt(((c - s.entry) * s.dir) / (Math.abs(s.entry - s.stop) || 1e-9))}` : 'waiting for the entry',
        box: { entry: s.entry, stop: s.stop, target: s.t2, live: open },
      };
    }
  }

  if (tools.includes('harm')) {
    const r = runHarmonics(bars, { swingK: o.harmSwing ?? 2 });
    const h = [...r.signals].reverse().find((x) => !x.invalidated);
    if (!h) out.harm = NONE('no pattern within ±3 %');
    else {
      // ATR(14) for the distance to the PRZ.
      let atr = 0;
      for (let i = Math.max(1, li - 13); i <= li; i++) atr += Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c));
      atr = atr / Math.min(14, li) || c * 0.001;
      const near = h.dir === 1 ? h.prz[1] : h.prz[0];
      const distAtr = Math.max(0, ((c - near) * h.dir) / atr);
      const ageE = h.entryI !== undefined ? li - h.entryI : 1e9;
      const open = h.entryI !== undefined && !h.outcome;
      out.harm = {
        fresh: h.state === 'forming' || ageE <= o.recent || open,
        age: h.state === 'forming' ? Math.round(distAtr) : ageE,
        dir: h.dir,
        head: `${h.dir === 1 ? 'Bullish' : 'Bearish'} ${HB_NAMES[h.pat]}${h.perfect ? ' ★' : ''} · ${h.state === 'forming' ? `forming — PRZ ${distAtr.toFixed(1)} ATR away` : 'D in the PRZ'} · score ${h.score}`,
        lines: [`PRZ ${f(h.prz[0])}–${f(h.prz[1])} · ${h.ratios}`, ...(h.entry !== undefined ? [`${h.dir === 1 ? 'BUY' : 'SELL'} ${f(h.entry)} · stop ${f(h.stop!)} · T1 ${f(h.t1!)} · T2 ${f(h.t2!)}`] : [])],
        state: h.outcome ? `closed ${rTxt(h.outcome.r)} (${h.outcome.how})` : open ? 'open' : h.state === 'forming' ? 'forming' : 'in the PRZ — waiting for a reversal bar',
        box: h.entry !== undefined ? { entry: h.entry, stop: h.stop!, target: h.t2!, live: open } : undefined,
      };
    }
  }

  if (tools.includes('g24')) {
    const r = runGunner24(bars, { swingK: o.g24Swing ?? 3 });
    const s = r.setup;
    if (!s) out.g24 = NONE('no setup');
    else {
      const sg = r.signals[r.signals.length - 1];
      const age = sg ? li - sg.i : 1e9;
      const now = r.now;
      out.g24 = {
        fresh: !r.invalid && (age <= o.recent || !!now?.timeLine || /in the (3rd|5th)/.test(now?.arc ?? '')),
        age: r.invalid ? 1e9 : age,
        dir: sg && age <= o.recent ? sg.dir : s.dir,
        head: `${s.dir === 1 ? 'Up' : 'Down'} setup (${s.nFib} candles)${r.invalid ? ' · INVALID — price back at the start' : now ? ` · ${now.arc}${now.timeLine ? ' · ON A TIME LINE' : ''}` : ''}`,
        lines: [
          sg ? `${sg.dir === 1 ? '▲' : '▼'} ${sg.text} · ${age === 0 ? 'last close' : `${age} bars ago`} · entry ${f(sg.entry)} · stop ${f(sg.stop)} · target ${f(sg.target)}` : 'no signal yet',
          `start ${f(s.op)} (the setup's stop) · main targets: the ${G24_ARCS[3].name} / ${G24_ARCS[5].name}`,
        ],
        state: sg?.outcome ? `last ${rTxt(sg.outcome.r)} (${sg.outcome.how})` : sg ? 'open' : undefined,
        box: sg && !sg.outcome ? { entry: sg.entry, stop: sg.stop, target: sg.target, live: true } : undefined,
      };
    }
  }
  if (tools.includes('bs')) {
    const r = runBsTrading(bars);
    const live = bsActiveZones(r, bars);
    const tr = r.trades[r.trades.length - 1];
    const trAge = tr ? li - tr.i : 1e9;
    const open = !!tr && !tr.outcome;
    // The nearest FRESH zone that would be traded on its first return (graded then), else the nearest live one.
    const z = live.find((x) => x.fresh) ?? live[0];
    let atr = 0;
    for (let i = Math.max(1, li - 13); i <= li; i++) atr += Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - bars[i - 1].c), Math.abs(bars[i].l - bars[i - 1].c));
    atr = atr / Math.min(14, li) || c * 0.001;
    if (!z && !tr) out.bs = NONE('no live zone that left at 2× its width');
    else {
      const dist = z ? Math.abs(c - z.proximal) / atr : Infinity;
      const nearFresh = !!z && z.fresh && dist <= 1.5;
      const lines: string[] = [];
      if (z) lines.push(`${z.side === 1 ? 'demand' : 'supply'} ${f(z.proximal)}–${f(z.distal)} · stop ${f(z.stop)} · ${dist.toFixed(1)} ATR away · departure ${z.departure.toFixed(1)}× · ${z.fresh ? 'fresh' : `tested ${z.tests}×`}${z.score ? ` · score ${z.score.total}/10` : ''}`);
      if (tr && (open || trAge <= o.recent)) lines.push(`${tr.side === 1 ? 'BUY' : 'SELL'} ${tr.mode} ${f(tr.entry)} · stop ${f(tr.stop)} · T1 ${f(tr.t1)} · score ${tr.score}/10`);
      out.bs = {
        fresh: nearFresh || open || trAge <= o.recent,
        age: open || trAge <= o.recent ? trAge : Math.round(dist),
        dir: open || trAge <= o.recent ? tr!.side : z ? z.side : 0,
        head: z ? `${z.side === 1 ? 'DEMAND' : 'SUPPLY'} ${BS_TYPE_NAMES[z.type]}${nearFresh ? ' · price near a fresh zone' : ''}` : `${tr!.side === 1 ? 'BUY' : 'SELL'} at a zone`,
        lines,
        state: tr ? (tr.outcome ? `last ${rTxt(tr.outcome.r)} (${tr.outcome.how})` : 'open') : z?.fresh ? 'waiting for the first return' : undefined,
        box: tr && open ? { entry: tr.entry, stop: tr.stop, target: tr.t1, live: true } : z ? { entry: z.proximal, stop: z.stop, target: z.proximal + z.side * 3 * Math.abs(z.proximal - z.stop), live: false } : undefined,
      };
    }
  }
  return out;
}
