import { describe, expect, it } from 'vitest';
import { runScript, type IdeBars } from '../src/ide/runtime';
import { compileSource, compileTms, importPine } from '../src/ide/tms';

/** Deterministic random-walk bars. */
function walk(n: number, seed = 7): IdeBars {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647) - 0.5;
  const b: IdeBars = { time: [], open: [], high: [], low: [], close: [], volume: [] };
  let p = 100;
  for (let i = 0; i < n; i++) {
    const o = p;
    p = Math.max(1, p + rnd() * 2);
    const h = Math.max(o, p) + Math.abs(rnd());
    const l = Math.min(o, p) - Math.abs(rnd());
    b.time.push(Date.UTC(2025, 0, 1) + i * 60_000);
    b.open.push(o);
    b.high.push(h);
    b.low.push(l);
    b.close.push(p);
    b.volume.push(100 + Math.abs(rnd()) * 50);
  }
  return b;
}
const sma = (a: number[], i: number, n: number) => (i + 1 < n ? NaN : a.slice(i + 1 - n, i + 1).reduce((x, y) => x + y, 0) / n);
const run = (lang: 'js' | 'tms' | 'pine', src: string, bars: IdeBars, extra: Record<string, unknown> = {}) => {
  const c = compileSource(lang, src);
  const errs = c.diags.filter((d) => d.severity === 'error');
  if (errs.length) throw new Error(errs.map((e) => `${e.line}: ${e.msg}`).join('\n'));
  return { c, r: runScript(c.js, bars, { lineMap: c.lineMap, ...extra }) };
};

describe('IDE runtime + three languages', () => {
  const bars = walk(400);

  it('JavaScript (A): bar-by-bar SMA matches the definition, inputs come back', () => {
    const { r } = run('js', `indicator('SMA', { overlay: true })\nconst len = input.int('Length', 20, { minval: 2 })\nplot(ta.sma(close, len), 'SMA')`, bars);
    expect(r.error).toBeUndefined();
    expect(r.meta.overlay).toBe(true);
    expect(r.inputs[0]).toMatchObject({ id: 'Length', type: 'int', def: 20, min: 2 });
    expect(r.plots[0].values[18]).toBeNaN();
    for (const i of [19, 50, 399]) expect(r.plots[0].values[i]).toBeCloseTo(sma(bars.close, i, 20), 9);
  });

  it('TMScript (B) and JavaScript give identical RSI / EMA / history values', () => {
    const tms = `indicator("X")\nlen = input.int(14, "Length")\nr = ta.rsi(close, len)\ne = ta.ema(close, 10)\nplot(r, "RSI")\nplot(e - e[1], "dE")\nplot(close[2], "c2")`;
    const js = `indicator('X')\nconst len = input.int('Length', 14)\nconst r = ta.rsi(close, len)\nconst e = ta.ema(close, 10)\nplot(r, 'RSI')\nplot(e - ref(e, 1), 'dE')\nplot(ref(close, 2), 'c2')`;
    const a = run('tms', tms, bars).r;
    const b = run('js', js, bars).r;
    expect(a.error).toBeUndefined();
    expect(b.error).toBeUndefined();
    for (let p = 0; p < 3; p++) for (const i of [5, 30, 200, 399]) expect(a.plots[p].values[i]).toEqual(b.plots[p].values[i]);
    expect(a.plots[2].values[10]).toBe(bars.close[8]);
  });

  it('var keeps its value across bars; plain variables restart', () => {
    const { r } = run('tms', `indicator("count")\nvar n = 0\nn += 1\nm = 0\nm += 1\nplot(n)\nplot(m)`, bars);
    expect(r.plots[0].values[99]).toBe(100);
    expect(r.plots[1].values[99]).toBe(1);
  });

  it('functions, tuples, if / else, for, switch, ternary compile and run', () => {
    const src = `indicator("lang")
f(x, k = 2) => x * k
[m, s, h] = ta.macd(close, 12, 26, 9)
total = 0.0
for i = 0 to 4
    total += close[i]
lbl = switch
    close > open => 1
    close < open => -1
    => 0
y = if close > open
    f(1)
else
    f(1, k = 3)
plot(total / 5, "avg5")
plot(lbl)
plot(y)
plot(h > 0 ? 1 : 0)
plot(m + s)`;
    const { r } = run('tms', src, bars);
    expect(r.error).toBeUndefined();
    expect(r.plots[0].values[100]).toBeCloseTo(sma(bars.close, 100, 5), 9);
    expect(r.plots[1].values[100]).toBe(bars.close[100] > bars.open[100] ? 1 : bars.close[100] < bars.open[100] ? -1 : 0);
    expect(r.plots[2].values[100]).toBe(bars.close[100] > bars.open[100] ? 2 : 3);
  });

  it('compiler errors point at the line and suggest names', () => {
    const c = compileTms(`indicator("bad")\nx = ta.smaa(close, 5)\nplot(y)`);
    const e = c.diags.filter((d) => d.severity === 'error');
    expect(e.find((d) => d.line === 2)?.msg).toMatch(/ta\.sma/);
    expect(e.find((d) => d.line === 3)?.msg).toMatch(/not declared/);
    const r2 = compileTms(`indicator("x")\nx = 1\nx = 2`);
    expect(r2.diags.some((d) => d.severity === 'error' && /:=/.test(d.msg))).toBe(true);
    const r3 = compileTms(`indicator("x")\nif close > open\nplot(close)`);
    expect(r3.diags.some((d) => d.severity === 'error' && d.line === 2)).toBe(true);
  });

  it('runtime errors map back to the source line', () => {
    const c = compileTms(`indicator("x")\na = 1\nb = ta.sma(close, 0)\nplot(b + a)`);
    const r = runScript(c.js, bars, { lineMap: c.lineMap });
    expect(r.error?.msg).toMatch(/length must be 1/);
    expect(r.error?.line).toBe(3);
    const j = runScript(`indicator('x')\nconst a = 1\nnull.x`, bars);
    expect(j.error?.line).toBe(3);
  });

  it('no look-ahead: negative history is refused, and outputs do not change when the future is removed', () => {
    expect(compileTms(`indicator("x")\nplot(close[-1])`).diags.some((d) => d.severity === 'error')).toBe(true);
    expect(runScript(`indicator('x')\nplot(bar(-1).close)`, bars).error?.msg).toMatch(/future/);
    const src = `indicator("p")\nph = ta.pivothigh(3, 3)\nplot(ph)\n[st, dir] = ta.supertrend(3, 10)\nplot(st)\nplot(ta.sar())`;
    const full = run('tms', src, bars).r;
    const cut = 250;
    const part = run('tms', src, { time: bars.time.slice(0, cut), open: bars.open.slice(0, cut), high: bars.high.slice(0, cut), low: bars.low.slice(0, cut), close: bars.close.slice(0, cut), volume: bars.volume.slice(0, cut) }).r;
    for (let p = 0; p < 3; p++) for (let i = 0; i < cut; i++) expect(Object.is(part.plots[p].values[i], full.plots[p].values[i])).toBe(true);
  });

  it('strategy: market orders fill at the next open; stops before targets; stats add up', () => {
    const src = `strategy("t", overlay=true, initial_capital=1000, default_qty_type=strategy.fixed, default_qty_value=1)
if bar_index == 10
    strategy.entry("L", strategy.long)
strategy.exit("x", "L", stop=strategy.position_avg_price - 1, limit=strategy.position_avg_price + 1)`;
    const { r } = run('tms', src, bars);
    expect(r.error).toBeUndefined();
    const t = r.trades[0];
    expect(t.entryI).toBe(11);
    expect(t.entry).toBe(bars.open[11]);
    expect(Math.abs(t.exit - t.entry)).toBeGreaterThan(0);
    expect(r.stats!.net).toBeCloseTo(r.trades.filter((x) => !x.open).reduce((s, x) => s + x.pnl, 0), 9);
    expect(r.equity.length).toBe(bars.close.length);
  });

  it('strategy: pyramiding caps same-direction entries', () => {
    const src = `strategy("p", pyramiding=2, default_qty_type=strategy.fixed, default_qty_value=1)
if bar_index >= 10 and bar_index <= 15
    strategy.entry("L", strategy.long)`;
    const { r } = run('tms', src, bars);
    expect(r.error).toBeUndefined();
    expect(r.trades.length).toBe(1);
    expect(r.trades[0].qty).toBe(2);
  });

  it('strategy: EMA cross reverses long / short and every closed trade is consistent', () => {
    const src = `strategy("x", default_qty_type=strategy.fixed, default_qty_value=1)\nf = ta.ema(close, 9)\ns = ta.ema(close, 21)\nif ta.crossover(f, s)\n    strategy.entry("L", strategy.long)\nif ta.crossunder(f, s)\n    strategy.entry("S", strategy.short)`;
    const { r } = run('tms', src, bars);
    expect(r.trades.length).toBeGreaterThan(3);
    for (const t of r.trades.filter((x) => !x.open)) expect(t.pnl).toBeCloseTo(t.dir * (t.exit - t.entry), 9);
    for (let k = 1; k < r.trades.length; k++) expect(r.trades[k].dir).toBe(-r.trades[k - 1].dir);
  });

  it('Pine importer (C) upgrades v4 and flags what cannot run', () => {
    const v4 = `//@version=4\nstudy("Old", overlay=true)\nlen = input(14, title="Length", type=input.integer)\nm = sma(close, len)\nplot(m, color=color.red, transp=50)\nx = security(syminfo.tickerid, "D", close)`;
    const imp = importPine(v4);
    expect(imp.code).toMatch(/indicator\("Old"/);
    expect(imp.code).toMatch(/input\.int\(14/);
    expect(imp.code).toMatch(/ta\.sma\(close, len\)/);
    expect(imp.code).toMatch(/color\.new\(color\.red, 50\)/);
    expect(imp.diags.some((d) => d.line === 6 && d.severity === 'error')).toBe(true);
    const v5 = `//@version=5\nindicator("RSI", overlay=false)\nlength = input.int(14, "Length", minval=1)\nsrc = input.source(close, "Source")\nr = ta.rsi(src, length)\nplot(r, "RSI", color=color.purple)\nhline(70, "Upper", color=color.red)\nhline(30)\nbgcolor(r > 70 ? color.new(color.red, 85) : na)`;
    const { r } = run('pine', v5, bars);
    expect(r.error).toBeUndefined();
    expect(r.inputs.map((x) => x.id)).toEqual(['Length', 'Source']);
    expect(r.hlines.length).toBe(2);
    expect(r.plots[0].values[300]).toBeGreaterThan(0);
  });

  it('debugger records watches, line hits and positions', () => {
    const src = `strategy("d", default_qty_type=strategy.fixed, default_qty_value=1)\nr = ta.rsi(close, 14)\nif r < 30\n    strategy.entry("L", strategy.long)\nif r > 70\n    strategy.close("L")`;
    const { r } = run('tms', src, bars, { debug: true });
    expect(r.debug!.watches.r.length).toBe(bars.close.length);
    expect(r.debug!.hits[2]).toBe(bars.close.length);
    const entryBars = r.debug!.hitBars[4] ?? [];
    expect(entryBars.length).toBeGreaterThan(0);
    for (const i of entryBars) expect(r.debug!.watches.r[i]).toBeLessThan(30);
    expect(r.debug!.posSize.length).toBe(bars.close.length);
  });
});
