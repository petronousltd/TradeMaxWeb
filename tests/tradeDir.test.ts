import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runTrades, type Sig } from '../src/indicators/communityCore';
import { COMMUNITY_ALL } from '../src/indicators/communityScan';
import { defaultInputs, type Ohlcv } from '../src/indicators/library';
import { dirVerdict, flipLevels, flipTrades, nextDirection, walkFlipped, type DirBar } from '../src/indicators/tradeDir';
import { dirSuffix, flippedAlert } from '../src/notify/dirAlert';
import { planFromText } from '../src/notify/rules';
import { flipReportTrades } from '../src/report/flipDir';
import type { BtTrade } from '../src/report/metrics';
import { _resetPerfPanelForTests, dirFlipped, dirOf, perfOf, perfPanelSettingsHtml, registerPerfPanel, setTradeDirection } from '../src/ui/perfPanel';
import { barIndexAt, dirTrade, drawFlipped, flipSet } from '../src/ui/tradeDirLayer';
import type { ChartTransform } from '../src/ui/chart';

const bar = (o: number, h: number, l: number, c: number): DirBar => ({ o, h, l, c });
const raw = (bs: DirBar[], t0 = 0, step = 60_000) => bs.map((b, i) => ({ start: t0 + i * step, open: b.o, high: b.h, low: b.l, close: b.c }));

describe('flipLevels', () => {
  const long = { dir: 1 as const, entry: 100, stop: 98, target: 103 };
  it('Opposite keeps the stop distance and reward : risk', () => expect(flipLevels(long, 'opposite')).toEqual({ dir: -1, entry: 100, stop: 102, target: 97 }));
  it('Mirror swaps the stop and the target', () => expect(flipLevels(long, 'mirror')).toEqual({ dir: -1, entry: 100, stop: 103, target: 98 }));
  it('flips a short into a long', () => expect(flipLevels({ dir: -1, entry: 100, stop: 102, target: 97 }, 'mirror')).toEqual({ dir: 1, entry: 100, stop: 97, target: 102 }));
  it('uses 1.5R when there is no fixed target, NaN included', () => {
    expect(flipLevels({ dir: 1, entry: 100, stop: 98 }, 'opposite')).toMatchObject({ stop: 102, target: 97 });
    expect(flipLevels({ dir: 1, entry: 100, stop: 98, target: NaN }, 'mirror')).toMatchObject({ stop: 103, target: 98 });
  });
  it('refuses unusable levels', () => {
    expect(flipLevels({ dir: 1, entry: 100, stop: 100, target: 103 }, 'opposite')).toBeUndefined();
    expect(flipLevels({ dir: 1, entry: 100, stop: 101, target: 103 }, 'opposite')).toBeUndefined();
    expect(flipLevels({ dir: 1, entry: 100, stop: 98, target: 99 }, 'mirror')).toBeUndefined();
  });
  it('cycles With → Opposite → Mirror → With', () => expect([nextDirection('with'), nextDirection('opposite'), nextDirection('mirror')]).toEqual(['opposite', 'mirror', 'with']));
});

describe('walkFlipped', () => {
  const t = { dir: 1 as const, i: 0, entry: 100, stop: 98, target: 103 };
  it('starts on the bar after a fill inside the bar', () => {
    const f = walkFlipped([bar(99, 105, 90, 101), bar(100, 101, 99, 100), bar(100, 100, 96, 97)], t, 'opposite')!;
    expect(f).toMatchObject({ dir: -1, end: 2, how: 'target' });
    expect(f.r).toBeCloseTo(1.5);
  });
  it('judges the fill bar when filled at its open', () => expect(walkFlipped([bar(100, 102.5, 99, 101)], t, 'opposite')).toMatchObject({ end: 0, how: 'stop', r: -1 }));
  it('takes the stop when one bar touches both', () => expect(walkFlipped([bar(99, 100, 99, 100), bar(100, 104, 95, 100)], t, 'opposite')).toMatchObject({ how: 'stop', r: -1 }));
  it('fills a gapped stop at the open', () => expect(walkFlipped([bar(99, 100, 99, 100), bar(104, 105, 103.5, 104)], t, 'opposite')!.r).toBeCloseTo(-2));
  it('ends with a timed trade at the latest', () => expect(walkFlipped([bar(99, 100, 99, 100), bar(100, 101, 99, 99), bar(99, 100, 98, 98)], { ...t, exitI: 1, timed: true }, 'opposite')).toMatchObject({ end: 1, how: 'time', r: 0.5 }));
  it('stays open when neither level is hit', () => expect(walkFlipped([bar(99, 100, 99, 100), bar(100, 101, 99, 99)], t, 'mirror')!.how).toBe('open'));
});

describe('flipTrades', () => {
  const flat = Array.from({ length: 10 }, () => bar(100, 100.5, 99.5, 100.2));
  it('holds one trade at a time when the strategy does', () => {
    const a = { dir: 1 as const, i: 0, entry: 100, stop: 98, target: 103, exitI: 2 };
    expect(flipTrades(flat, [a, { ...a, i: 4, exitI: 6 }], 'opposite')).toHaveLength(1);
  });
  it('keeps overlapping trades when the strategy overlaps them', () => {
    const a = { dir: 1 as const, i: 0, entry: 100, stop: 98, target: 103, exitI: 6 };
    expect(flipTrades(flat, [a, { ...a, i: 4, exitI: 7 }], 'opposite')).toHaveLength(2);
  });
  it('calls a result proven only with 30 trades and t ≥ 2', () => {
    expect(dirVerdict([1, 1.2, 0.9]).text).toBe('~ not proven');
    expect(dirVerdict(Array.from({ length: 40 }, (_, i) => (i % 4 ? 1 : -1))).text).toBe('✓ proven');
    expect(dirVerdict([-1, -1, 0.5]).text).toBe('✗ losing');
  });
});

describe('flipSet', () => {
  it('places trades by time when the engine used only the latest bars', () => {
    const bs = raw([bar(1, 1, 1, 1), bar(99, 100, 99, 100), bar(100, 100, 96, 97), bar(97, 97, 97, 97), bar(97, 97, 97, 97)]);
    const set = flipSet('t1', { bars: bs, t: bs.slice(1).map((b) => ({ t: b.start })), trades: () => [dirTrade(1, 0, 100, 98, 103)] });
    expect(set.opposite[0]).toMatchObject({ i: 1, end: 2, how: 'target' });
  });
  it('leaves out trades of the forming bar, unfilled ones and ones before the history', () => {
    const bs = raw([bar(1, 1, 1, 1), bar(1, 1, 1, 1), bar(1, 1, 1, 1), bar(1, 1, 1, 1)], 60_000);
    const set = flipSet('t2', { bars: bs, t: [240_000, 0], trades: () => [dirTrade(1, 0, 1, 0.9), dirTrade(1, 1, 1, 0.9), dirTrade(1, undefined, 1, 0.9)] });
    expect(set.opposite).toHaveLength(0);
    expect(barIndexAt(bs, 3, 0)).toBe(-1);
  });
});

describe('drawFlipped', () => {
  // Price p at y = 1000 − p; bars 10 px apart, bar 0 at x = 0.
  const tr = {
    barW: 8, priceTop: 0, priceBottom: 1000, plotRight: 800,
    pToY: (v: number) => 1000 - v,
    tsToX: (t: number) => (t / 60_000) * 10,
    fmtPrice: (v: number) => v.toFixed(2),
  } as unknown as ChartTransform;

  class Ctx {
    strokeStyle = '';
    fillStyle = '';
    lineWidth = 1;
    font = '';
    textAlign = '';
    textBaseline = '';
    lines: Array<{ y: number; color: string; w: number }> = [];
    crosses: string[] = [];
    texts: string[] = [];
    private fy = 0;
    private diag = false;
    save(): void {}
    restore(): void {}
    beginPath(): void {}
    clip(): void {}
    rect(): void {}
    fillRect(): void {}
    setLineDash(): void {}
    measureText(t: string): TextMetrics {
      return { width: t.length * 6 } as TextMetrics;
    }
    moveTo(_x: number, y: number): void {
      this.fy = y;
    }
    lineTo(_x: number, y: number): void {
      if (Math.abs(y - this.fy) > 0.01) this.diag = true;
    }
    stroke(): void {
      if (this.diag) this.crosses.push(this.strokeStyle);
      else this.lines.push({ y: this.fy, color: this.strokeStyle, w: this.lineWidth });
      this.diag = false;
    }
    fillText(t: string): void {
      this.texts.push(t);
    }
  }

  it('draws entry / stop / target lines, an exit cross and native labels for a flipped trade', () => {
    const bs = raw([bar(1, 1, 1, 1), bar(99, 100, 99, 100), bar(100, 100, 96, 97), bar(97, 97, 97, 97), bar(97, 97, 97, 97)]);
    const set = flipSet('df', { bars: bs, t: bs.slice(1).map((b) => ({ t: b.start })), trades: () => [dirTrade(1, 0, 100, 98, 103)] });
    const f = set.opposite[0];
    expect(f).toMatchObject({ dir: -1, entry: 100, stop: 102, target: 97, how: 'target' });
    const g = new Ctx();
    drawFlipped(g as unknown as CanvasRenderingContext2D, tr, 'opposite', set.opposite, bs);
    const at = (price: number, col: string) => g.lines.some((l) => Math.abs(l.y - (Math.round(tr.pToY(price)) + 0.5)) < 0.01 && l.color === col);
    // The tools' own ENTRY / STOP / TARGET lines, not a plain box.
    expect(at(f.entry, '#9aa3b5')).toBe(true);
    expect(at(f.stop, '#ef5350')).toBe(true);
    expect(at(f.target, '#26a69a')).toBe(true);
    // Target reached → a teal exit cross, with price-labelled notes and the R result.
    expect(g.crosses).toContain('#26a69a');
    expect(g.texts).toContain('ENTRY 100.00');
    expect(g.texts).toContain('STOP 102.00');
    expect(g.texts).toContain('TARGET 97.00');
    expect(g.texts).toContain('+1.5R');
    // Closed trade: no open-position axis wording leaking in.
    expect(g.texts.some((t) => t.includes('LONG') || t.includes('SHORT'))).toBe(false);
  });

  it('draws the mirror setup with the swapped stop and target', () => {
    const bs = raw([bar(1, 1, 1, 1), bar(99, 100, 99, 100), bar(100, 100, 96, 97), bar(97, 97, 97, 97), bar(97, 97, 97, 97)]);
    const set = flipSet('df2', { bars: bs, t: bs.slice(1).map((b) => ({ t: b.start })), trades: () => [dirTrade(1, 0, 100, 98, 103)] });
    const f = set.mirror[0];
    expect(f).toMatchObject({ dir: -1, entry: 100, stop: 103, target: 98 });
    const g = new Ctx();
    drawFlipped(g as unknown as CanvasRenderingContext2D, tr, 'mirror', set.mirror, bs);
    const at = (price: number, col: string) => g.lines.some((l) => Math.abs(l.y - (Math.round(tr.pToY(price)) + 0.5)) < 0.01 && l.color === col);
    expect(at(100, '#9aa3b5')).toBe(true);
    expect(at(103, '#ef5350')).toBe(true);
    expect(at(98, '#26a69a')).toBe(true);
    expect(g.texts).toContain('STOP 103.00');
    expect(g.texts).toContain('TARGET 98.00');
  });
});

describe('the picked direction', () => {
  beforeEach(() => {
    const m = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
    _resetPerfPanelForTests();
  });
  afterEach(() => _resetPerfPanelForTests());
  it('is per strategy, remembered, and redraws', () => {
    let n = 0;
    registerPerfPanel('icc', { label: 'ICC', redraw: () => n++ });
    expect(dirOf('icc')).toBe('with');
    setTradeDirection('icc', 'mirror');
    expect([n, dirFlipped('icc'), dirFlipped('drt')]).toEqual([1, true, false]);
    _resetPerfPanelForTests();
    expect(dirOf('icc')).toBe('mirror');
    expect(perfPanelSettingsHtml('icc')).toContain('data-perf-dir="icc"');
  });
  it('works out a result’s own statistics once', () => {
    let n = 0;
    const res = {};
    const get = () => perfOf(res, () => (n++, [{ dir: 1 as const, r: 2 }]));
    expect(get()).toBe(get());
    expect(n).toBe(1);
  });
});

describe('alerts', () => {
  const text = 'ICC · XAUUSD · BUY @ 100 · SL 98 · TP 103';
  it('stay as they are for With and for unknown alerts', () => {
    expect(flippedAlert(text, () => 'with')).toBe(text);
    expect(flippedAlert('ICC scan · XAUUSD · BUY @ 100 · SL 98 · TP 103', () => 'mirror')).toBe('ICC scan · XAUUSD · BUY @ 100 · SL 98 · TP 103');
  });
  it('carry the flipped plan, which the trade-plan block then reads', () => {
    const f = flippedAlert(text, (id) => (id === 'icc' ? 'opposite' : 'with'));
    expect(f).toBe(`${text} · ⇄ OPPOSITE: SELL @ 100 · SL 102 · TP 97`);
    expect(planFromText(f)).toEqual({ side: 'short', entry: 100, stop: 102, target: 97 });
    expect(flippedAlert(f, () => 'mirror')).toBe(f);
  });
  it('dirSuffix is empty for With or without a plan', () => {
    expect(dirSuffix('with', { dir: 1, entry: 100, stop: 98 })).toBe('');
    expect(dirSuffix('mirror', undefined)).toBe('');
    expect(dirSuffix('mirror', { dir: 1, entry: 100, stop: 98, target: 103 })).toBe(' · ⇄ MIRROR: SELL @ 100 · SL 103 · TP 98');
  });
});

describe('community strategies', () => {
  const n = 500;
  let s = 11;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const d: Ohlcv = { time: [], open: [], high: [], low: [], close: [], volume: [], delta: [] };
  let px = 100;
  for (let i = 0; i < n; i++) {
    const c = px * (1 + (rnd() - 0.5) * 0.006 + Math.sin(i / 30) * 0.001);
    d.time.push(Date.UTC(2026, 2, 2) + i * 300_000);
    d.open.push(px);
    d.close.push(c);
    d.high.push(Math.max(px, c) * (1 + rnd() * 0.001));
    d.low.push(Math.min(px, c) * (1 - rnd() * 0.001));
    d.volume.push(100 + rnd() * 900);
    d.delta.push(0);
    px = c;
  }
  it('all have the input, With by default and equal to the strategy without it', () => {
    for (const def of COMMUNITY_ALL) {
      const p = defaultInputs(def);
      expect(p.direction, def.id).toBe('With');
      const { direction: _d, ...rest } = p;
      const a = def.compute(d, p);
      const b = def.compute(d, rest);
      for (const id of ['buy', 'sell', 'sl', 'tp']) expect(a[id], `${def.id}.${id}`).toEqual(b[id]);
    }
  });
  it('take their first trade on the other side when flipped', () => {
    let seen = 0;
    const first = (x: number[]) => x.findIndex(Number.isFinite);
    for (const def of COMMUNITY_ALL) {
      const p = defaultInputs(def);
      const w = def.compute(d, p);
      const [b, sl] = [first(w.buy), first(w.sell)];
      if (b < 0 && sl < 0) continue;
      seen++;
      for (const direction of ['Opposite', 'Mirror']) {
        const f = def.compute(d, { ...p, direction });
        const long = b >= 0 && (sl < 0 || b < sl);
        expect(first(long ? f.sell : f.buy), `${def.id} ${direction}`).toBe(long ? b : sl);
      }
    }
    expect(seen).toBeGreaterThan(20);
  });
  it('do not leave the flip on for the next indicator', () => {
    const sig: Sig[] = [{ i: 5, dir: 1, stop: d.close[5] * 0.99 }];
    COMMUNITY_ALL[0].compute(d, { ...defaultInputs(COMMUNITY_ALL[0]), direction: 'Mirror' });
    expect(Number.isFinite(runTrades(d, sig, { targetR: 1.5 }).buy[5])).toBe(true);
  });
});

describe('flipReportTrades', () => {
  const bars = [bar(99, 100, 99, 100), bar(100, 100, 96, 97), bar(97, 97, 97, 97)].map((b, i) => ({ ...b, t: i * 60_000 }));
  const t: BtTrade = { symbol: 'X', venue: 'V', dir: 1, entry: 100, sl: 98, tp: 103, r: -1, how: 'stop', tFill: 0, tExit: 60_000, alt: { be: { r: 0, tExit: 0, how: 'be' } }, draw: [{ k: 'zone', t0: 0, t1: 1, p0: 100, p1: 98, tone: 'bear' }, { k: 'zone', t0: 0, t1: 1, p0: 95, p1: 96, tone: 'key' }] };
  it('walks the other side on the same candles and drops the old boxes', () => {
    const [f] = flipReportTrades([t], bars, 'opposite');
    expect(f).toMatchObject({ dir: -1, sl: 102, tp: 97, how: 'target', tFill: 0, tExit: 60_000 });
    expect(f.r).toBeCloseTo(1.5);
    expect(f.alt).toBeUndefined();
    expect(f.draw).toHaveLength(1);
    expect(t.draw).toHaveLength(2);
  });
  it('flips the levels of a waiting setup', () => expect(flipReportTrades([{ ...t, pending: true }], bars, 'mirror')[0]).toMatchObject({ dir: -1, sl: 103, tp: 98, pending: true }));
});
