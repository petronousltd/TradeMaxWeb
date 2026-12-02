/**
 * Scanner alert items (pure) for the Liquidity scan, the TM scanners (Confluence / VP Suite / Structure) and the Tool
 * scan (Pristine · Elliott options · 7 Patterns · Harmonics · GUNNER24 · BS Trading): each market's current setup as
 * a stable key (setup candle + direction + level + stage, never the time of scanning), whether the stage is worth an
 * alert, and the plan. The stage words are those of SCAN_STAGES in src/notify/rules.ts (setup / entry / TP-SL), so the
 * Notifications stage filter works. src/ui/scanRuntime.ts sends them (one alert per setup per stage, never repeated).
 */
import type { NextAction } from './liquidityBehaviour';
import { keyPx, type ScanAlertCore } from './scanAlerts';
import type { ToolId, ToolSummary } from './toolScan';
import { newScanMemory, scanAlertsDue, type ScanAlertItem, type ScanAlertMemory } from '../ui/scanRuntime';

/**
 * Liquidity Map next action: ARMED (waiting for the opposing sweep) = setup, alerted; PLAN (entered on that sweep) =
 * entry, alerted. A plain WATCH (price at a pool, no verdict yet) and WAIT are only remembered: they change too often
 * to be worth a message.
 */
export function liquidityAlert(a: NextAction | undefined): ScanAlertCore | undefined {
  if (!a || !a.dir) return undefined;
  const id = a.armedAt !== undefined ? String(a.armedAt) : keyPx(a.opp);
  if (a.stage === 'armed') return { key: `${id}|${a.dir}|armed|${keyPx(a.opp)}`, live: true, stage: 'armed · waiting for the sweep', dir: a.dir, target: a.target, t: a.armedAt };
  if (a.kind === 'plan') return { key: `${id}|${a.dir}|plan|${keyPx(a.opp)}`, live: true, stage: 'triggered', dir: a.dir, entry: a.entry, stop: a.stop, target: a.target, t: a.armedAt };
  return { key: `${a.kind}|${a.dir}|${keyPx(a.opp)}`, live: false, stage: a.kind, dir: a.dir };
}

/** The TM scanners' idea (src/ui/tmScannerMount.ts ScanIdea), as far as the alert needs it. */
export interface TmIdeaLike {
  state: 'setup' | 'active' | 'watch' | 'none';
  dir?: 1 | -1;
  entry?: number;
  stop?: number;
  target?: number;
  age?: number;
  t?: number;
  zone?: { lo: number; hi: number };
  level?: { name: string; price: number };
}

/**
 * TM Confluence / VP Suite / Structure: SETUP (trigger on the last closed candle) and ACTIVE (the same trade, still
 * open) are one stage — the trade — so it alerts once ("setup" when seen on its candle, "in trade" when first seen
 * later). WATCH (price at a zone / level, no trigger yet) is only remembered.
 */
export function tmAlert(i: TmIdeaLike | undefined): ScanAlertCore | undefined {
  if (!i || i.state === 'none') return undefined;
  if (i.state === 'watch') return { key: `watch|${i.t ?? ''}|${keyPx(i.zone?.lo ?? i.level?.price)}`, live: false, stage: 'watch' };
  if (!i.dir || i.t === undefined) return undefined;
  return { key: `${i.t}|${i.dir}|trade|${keyPx(i.entry)}`, live: true, stage: i.state === 'setup' ? 'setup' : 'in trade', dir: i.dir, entry: i.entry, stop: i.stop, target: i.target, t: i.t };
}

/** Alert prefix of each book tool ("<prefix> scan · …" counts as Option tactics / Book patterns in Notifications). */
export const TOOL_PREFIX: Record<ToolId, string> = { pristine: 'Pristine', elliott: 'Elliott options', seven: '7 Patterns', harm: 'Harmonics', g24: 'GUNNER24', bs: 'BS Trading' };

/** One book tool's newest setup; `eventT` = start time of the setup's candle (the bar `age` bars before the last). */
export function toolAlert(tool: ToolId, s: ToolSummary | undefined, eventT: number | undefined): ScanAlertCore | undefined {
  if (!s || !s.dir || eventT === undefined) return undefined;
  const dir = (s.dir > 0 ? 1 : -1) as 1 | -1;
  const st = s.state ?? '';
  const closed = /^(closed|last) ([+-])/.exec(st);
  const stage = closed ? (closed[2] === '+' ? 'TP hit' : 'SL hit') : /^open/.test(st) ? 'in trade' : 'setup';
  const id = stage === 'TP hit' || stage === 'SL hit' ? 'exit' : stage === 'in trade' ? 'entry' : 'setup';
  return {
    key: `${tool}|${eventT}|${dir}|${id}`,
    live: s.fresh || id === 'exit',
    stage: `${stage} · ${s.head}`,
    dir,
    entry: s.box?.entry,
    stop: s.box?.stop,
    target: s.box?.target,
    t: eventT,
  };
}

/**
 * The Tool scan reports up to six tools per market, but the runtime remembers one key per market: each tool keeps
 * its own memory here, and the runtime gets, per market, a remembered "seen" item first (so it knows the market from
 * the first pass) followed by the tools' new alerts. Pure.
 */
export function toolScanItems(mem: Map<string, ScanAlertMemory>, perMarket: ReadonlyArray<{ market: string; items: ReadonlyArray<ScanAlertItem & { tool: string }> }>, web?: boolean): ScanAlertItem[] {
  const out: ScanAlertItem[] = [];
  for (const m of perMarket) {
    out.push({ market: m.market, key: '~seen', live: false, text: '', tf: m.items[0]?.tf ?? 0 });
    const byTool = new Map<string, Array<ScanAlertItem & { tool: string }>>();
    for (const it of m.items) byTool.set(it.tool, [...(byTool.get(it.tool) ?? []), it]);
    for (const [tool, items] of byTool) {
      let tm = mem.get(tool);
      if (!tm) mem.set(tool, (tm = newScanMemory()));
      out.push(...scanAlertsDue(tm, items, web).map(({ tool: _t, ...it }) => ({ ...it, live: true })));
    }
  }
  return out;
}
