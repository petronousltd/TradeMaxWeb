import { Aligned, AssetClass, logReturnPanel } from '../src/quant/data';
import { rng } from '../src/quant/portfolioBacktest';

export function gauss(r: () => number): () => number {
  return () => {
    const u = Math.max(1e-12, r());
    const v = r();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
}

const ASSETS: Array<[string, AssetClass, string | undefined]> = [
  ['BTC', 'crypto', undefined],
  ['ETH', 'crypto', undefined],
  ['SOL', 'crypto', undefined],
  ['xyz:SP500', 'index', undefined],
  ['xyz:BRENTOIL', 'energy', undefined],
  ['xyz:CL', 'energy', undefined],
  ['xyz:HO', 'energy', undefined],
  ['xyz:EUR', 'fx', undefined],
  ['xyz:JPY', 'fx', undefined],
  ['xyz:AAPL', 'stock', 'Tech'],
  ['xyz:NVDA', 'stock', 'Semis'],
  ['xyz:AMD', 'stock', 'Semis'],
];

/**
 * Deterministic synthetic panel (daily): a common factor, BTC led by SP500 with a one-bar lag,
 * Brent ≈ WTI + OU spread, HO×42 ≈ WTI + OU crack, ETH cointegrated with BTC, plus hourly-style funding.
 */
export function syntheticPanel(T = 320, seed = 7): Aligned {
  const g = gauss(rng(seed));
  const N = ASSETS.length;
  const logs = ASSETS.map(() => [0]);
  let ouBW = 0;
  let ouCrack = 0;
  let ouEth = 0;
  const base = [Math.log(60000), Math.log(3000), Math.log(150), Math.log(5000), Math.log(75), Math.log(70), Math.log((70 * 1.25) / 42), Math.log(1.1), Math.log(0.0068), Math.log(200), Math.log(120), Math.log(150)];
  const sp: number[] = [0];
  for (let t = 1; t < T; t++) {
    const mkt = 0.01 * g();
    const spr = 0.006 * g() + 0.3 * mkt;
    sp.push(spr);
    ouBW = 0.85 * ouBW + 0.01 * g();
    ouCrack = 0.8 * ouCrack + 0.015 * g();
    ouEth = 0.6 * ouEth + 0.01 * g();
    const wti = logs[5][t - 1] + 0.02 * g() + mkt;
    const btc = logs[0][t - 1] + 0.6 * sp[t - 1] + 0.02 * g() + mkt;
    for (let j = 0; j < N; j++) {
      let v: number;
      if (j === 0) v = btc;
      else if (j === 1) v = btc + ouEth;
      else if (j === 3) v = logs[3][t - 1] + spr;
      else if (j === 5) v = wti;
      else if (j === 4) v = wti + ouBW + 0.07;
      else if (j === 6) v = wti + ouCrack;
      else v = logs[j][t - 1] + 0.015 * g() + 0.5 * mkt + (j % 3 === 0 ? 0.0005 : -0.0002);
      logs[j].push(v);
    }
  }
  const closes = Array.from({ length: T }, (_, t) => ASSETS.map((_, j) => Math.exp(base[j] + logs[j][t])));
  const funding = closes.map((_, t) =>
    ASSETS.map((_, j) => (t === 0 ? 0 : 24 * (0.00001 * (j - 5) + 0.00002 * Math.sin((t + j * 13) / 15)))),
  );
  return {
    interval: '1d',
    periodsPerYear: 365,
    times: closes.map((_, t) => Date.UTC(2025, 0, 1) + t * 86_400_000),
    assets: ASSETS.map((a) => a[0]),
    labels: ASSETS.map((a) => a[0].replace('xyz:', '')),
    cls: ASSETS.map((a) => a[1]),
    sectors: ASSETS.map((a) => a[2]),
    closes,
    rets: logReturnPanel(closes),
    funding,
    fundingFrom: 0,
  };
}

/** Tiny hand-built panel from explicit closes (rows = bars). */
export function panelFrom(closes: number[][], funding?: number[][]): Aligned {
  const N = closes[0].length;
  return {
    interval: '1d',
    periodsPerYear: 365,
    times: closes.map((_, t) => t * 86_400_000),
    assets: Array.from({ length: N }, (_, j) => `A${j}`),
    labels: Array.from({ length: N }, (_, j) => `A${j}`),
    cls: Array.from({ length: N }, () => 'crypto' as const),
    sectors: Array.from({ length: N }, () => undefined),
    closes,
    rets: logReturnPanel(closes),
    funding,
    fundingFrom: funding ? 0 : undefined,
  };
}
