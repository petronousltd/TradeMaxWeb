import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { compileCustom, SandboxedDef } from '../src/indicators/custom';
import { deltaStats } from '../src/indicators/flowPack';

it('delta_strip.js compiles and matches the built-in delta stats', async () => {
  const src = readFileSync('docs/custom-indicators/delta_strip.js', 'utf8');
  const r = await compileCustom(src, 'js');
  expect(r.errors ?? []).toEqual([]);
  expect(r.testError).toBeUndefined();
  const def = r.def as SandboxedDef;
  let s = 3;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const n = 400;
  const bars = { time: [] as number[], open: [] as number[], high: [] as number[], low: [] as number[], close: [] as number[], volume: [] as number[], delta: [] as number[] };
  let p = 100;
  for (let i = 0; i < n; i++) {
    const o = p, c = o + (rnd() - 0.5) * 2;
    const v = 100 + Math.round(rnd() * 400);
    bars.time.push(Date.UTC(2026, 9, 1) + i * 900_000); bars.open.push(o); bars.close.push(c);
    bars.high.push(Math.max(o, c) + rnd()); bars.low.push(Math.min(o, c) - rnd()); bars.volume.push(v);
    bars.delta.push(Math.round((rnd() - 0.5) * v * (rnd() < 0.05 ? 1.6 : 0.5)));
    p = c;
  }
  const inputs = Object.fromEntries(def.inputs.map((i) => [i.id, i.default]));
  const out = await def.computeAsync(bars, inputs);
  const fb = bars.delta.map((d, i) => ({ delta: d, volume: bars.volume[i], maxDelta: d, minDelta: d } as never));
  const day = (t: number) => Math.floor(t / 86_400_000);
  const ref = deltaStats(fb, (i) => day(bars.time[i]) !== day(bars.time[i - 1]));
  let ex = 0;
  for (let i = 0; i < n; i++) {
    expect(out.avgBuy[i]).toBeCloseTo(ref[i].avgBuy, 9);
    expect(out.avgSell[i]).toBeCloseTo(ref[i].avgSell, 9);
    const mine = Number.isFinite(out.extremeBuy[i]) ? 'bull' : Number.isFinite(out.extremeSell[i]) ? 'bear' : undefined;
    expect(mine, `bar ${i}`).toBe(ref[i].extreme);
    if (mine) ex++;
  }
  inputs.scaleCvd = false;
  const raw = await def.computeAsync(bars, inputs);
  for (let i = 0; i < n; i++) expect(raw.cvd[i]).toBe(ref[i].sessionCvd);
  expect(ex).toBeGreaterThan(0);
  r.dispose();
});
