import { describe, expect, it } from 'vitest';
import { liquidityAlert, tmAlert, toolAlert, toolScanItems, TOOL_PREFIX } from '../src/indicators/scanAlertsC';
import type { NextAction } from '../src/indicators/liquidityBehaviour';
import type { ToolSummary } from '../src/indicators/toolScan';
import { alertItemOf, newScanMemory, scanAlertsDue, type ScanAlertItem, type ScanAlertMemory } from '../src/ui/scanRuntime';
import { eventOfText, strategyOfText } from '../src/notify/rules';

const armed: NextAction = { kind: 'watch', stage: 'armed', headline: 'Armed LONG', steps: [], dir: 1, target: 110, opp: 95, armedAt: 1_000 };
const plan: NextAction = { kind: 'plan', stage: 'open', headline: 'LONG', steps: [], dir: 1, entry: 96, stop: 94, target: 110, opp: 95, rr: 7, armedAt: 1_000 };

describe('Liquidity scan alerts', () => {
  it('ARMED and PLAN are live, with stable keys; WATCH / WAIT are only remembered', () => {
    const a = liquidityAlert(armed)!;
    expect(a.live).toBe(true);
    expect(liquidityAlert({ ...armed, steps: ['x'] })!.key).toBe(a.key);
    const p = liquidityAlert(plan)!;
    expect(p.live).toBe(true);
    expect(p.key).not.toBe(a.key);
    expect(liquidityAlert({ kind: 'watch', headline: '', steps: [], dir: 1, opp: 95 })!.live).toBe(false);
    expect(liquidityAlert({ kind: 'wait', headline: '', steps: [] })).toBeUndefined();
  });
  it('alert line maps to Liquidity with setup / entry stages', () => {
    const a = alertItemOf('Liquidity scan', 'binance|BTCUSDT', 'BTCUSDT', 900_000, '15m', liquidityAlert(armed));
    const p = alertItemOf('Liquidity scan', 'binance|BTCUSDT', 'BTCUSDT', 900_000, '15m', liquidityAlert(plan));
    expect(strategyOfText(a.text)).toBe('Liquidity');
    expect(eventOfText('Liquidity', a.text)).toBe('setup');
    expect(eventOfText('Liquidity', p.text)).toBe('entry');
    expect(p.text).toContain('entry 96');
    expect(p.text).toContain('R:R 7.0');
  });
});

describe('TM scanner alerts', () => {
  const setup = { state: 'setup' as const, dir: 1 as const, entry: 100, stop: 98, target: 104, t: 5_000 };
  it('SETUP then ACTIVE of the same trade is one alert', () => {
    const s = tmAlert(setup)!;
    const a = tmAlert({ ...setup, state: 'active', age: 2 })!;
    expect(s.key).toBe(a.key);
    expect(s.stage).toBe('setup');
    expect(a.stage).toBe('in trade');
    const mem = newScanMemory();
    const it = (c: typeof s): ScanAlertItem => ({ market: 'k|X', key: c.key, live: c.live, text: '', tf: 1 });
    scanAlertsDue(mem, [{ market: 'k|X', key: 'watch||1', live: false, text: '', tf: 1 }], false);
    expect(scanAlertsDue(mem, [it(s)], false)).toHaveLength(1);
    expect(scanAlertsDue(mem, [it(a)], false)).toHaveLength(0);
  });
  it('WATCH is not live', () => {
    expect(tmAlert({ state: 'watch', t: 1, zone: { lo: 1, hi: 2 } })!.live).toBe(false);
    expect(tmAlert({ state: 'none' })).toBeUndefined();
  });
  it('each prefix maps to TM scanners with stages', () => {
    for (const n of ['TM Confluence scan', 'TM VP Suite scan', 'TM Structure scan']) {
      const t = alertItemOf(n, 'k|ETHUSDT', 'ETHUSDT', 900_000, '15m', tmAlert(setup)).text;
      expect(strategyOfText(t)).toBe('TM scanners');
      expect(eventOfText('TM scanners', t)).toBe('setup');
    }
  });
});

describe('Tool scan alerts', () => {
  const s: ToolSummary = { fresh: true, age: 1, dir: 1, head: 'Bull flag', lines: [], state: 'waiting for the entry', box: { entry: 10, stop: 9, target: 12, live: false } };
  it('stages from the tool state; key includes the tool', () => {
    expect(toolAlert('pristine', s, 7)!.stage).toMatch(/^setup/);
    expect(toolAlert('pristine', { ...s, state: 'open +0.50R' }, 7)!.stage).toMatch(/^in trade/);
    expect(toolAlert('pristine', { ...s, state: 'closed +2.00R (target)' }, 7)!.stage).toMatch(/^TP hit/);
    expect(toolAlert('pristine', { ...s, state: 'closed -1.00R (stop)' }, 7)!.stage).toMatch(/^SL hit/);
    expect(toolAlert('pristine', s, 7)!.key).not.toBe(toolAlert('harm', s, 7)!.key);
    expect(toolAlert('pristine', { ...s, dir: 0 }, 7)).toBeUndefined();
  });
  it('prefixes map to Option tactics / Book patterns', () => {
    const name = (tool: keyof typeof TOOL_PREFIX) => strategyOfText(alertItemOf(`${TOOL_PREFIX[tool]} scan`, 'k|A', 'A', 3_600_000, '1H', toolAlert(tool, s, 7)).text);
    expect(name('pristine')).toBe('Option tactics');
    expect(name('elliott')).toBe('Option tactics');
    for (const t of ['seven', 'harm', 'g24', 'bs'] as const) expect(name(t)).toBe('Book patterns');
    const txt = alertItemOf('Harmonics scan', 'k|A', 'A', 3_600_000, '1H', toolAlert('harm', s, 7)).text;
    expect(eventOfText('Book patterns', txt)).toBe('setup');
  });
  it('several tools on one market: first pass remembered (desktop), then each new setup once, never repeated', () => {
    const mem = new Map<string, ScanAlertMemory>();
    const run = (items: Array<ScanAlertItem & { tool: string }>) => scanAlertsDue(rtMem, toolScanItems(mem, [{ market: 'k|A', items }], false), false);
    const rtMem = newScanMemory();
    const item = (tool: 'pristine' | 'harm', t: number, st = s) => ({ ...alertItemOf('x', 'k|A', 'A', 1, '1m', toolAlert(tool, st, t)), tool });
    expect(run([item('pristine', 1), item('harm', 1)])).toHaveLength(0);
    expect(run([item('pristine', 1), item('harm', 1)])).toHaveLength(0);
    const due = run([item('pristine', 2), item('harm', 2)]);
    expect(due.map((d) => d.key)).toEqual([toolAlert('pristine', s, 2)!.key, toolAlert('harm', s, 2)!.key]);
    expect(run([item('pristine', 2), item('harm', 2)])).toHaveLength(0);
    // Back to an earlier setup: never alerted again.
    expect(run([item('pristine', 1), item('harm', 2)])).toHaveLength(0);
  });
});
