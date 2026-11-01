import { describe, expect, it } from 'vitest';
import { candleExpansion, ExpBar } from '../src/indicators/expansion';
import { LeadLagMeter } from '../src/indicators/leadLag';
import { BookPressure } from '../src/indicators/quantumFlow';
import { expansionGateFor, QUANT, QUANT_CATS, quantTfMs } from '../src/setups/quantStudy';
import gated from '../src/setups/quantGated.json';

let seed = 5;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;

describe('candle expansion forecast', () => {
  /** Volatility regimes: calm stretches and wild stretches (vol clusters), plus a busy hour every day. */
  function bars(n: number): ExpBar[] {
    const out: ExpBar[] = [];
    let p = 100;
    let vol = 0.1;
    for (let i = 0; i < n; i++) {
      if (rnd() < 0.03) vol = vol > 0.3 ? 0.1 : 1;
      const t = i * 900_000;
      const busy = Math.floor((t % 86_400_000) / 3_600_000) === 14 ? 3 : 1;
      const o = p;
      p = p + (rnd() - 0.5) * vol * busy;
      out.push({ t, o, h: Math.max(o, p) + vol * 0.1, l: Math.min(o, p) - vol * 0.1, c: p, v: 100 * busy * (vol > 0.3 ? 3 : 1) });
    }
    return out;
  }

  it('learns volatility clustering and beats a coin flip', () => {
    const r = candleExpansion(bars(3000));
    expect(r.calls).toBeGreaterThan(300);
    expect(r.hits / r.calls).toBeGreaterThan(0.6);
    expect(r.expMoveAtr.filter((x) => Number.isFinite(x)).length).toBeGreaterThan(100);
  });

  it('is causal and needs ~100 samples first', () => {
    const b = bars(800);
    const a = candleExpansion(b.slice(0, 500)).pBig;
    const full = candleExpansion(b).pBig.slice(0, 500);
    expect(full).toEqual(a);
    expect(Number.isNaN(a[50])).toBe(true);
  });
});

describe('cross-exchange lead-lag meter', () => {
  it('finds the leader and its delay, and flags a catch-up', () => {
    const m = new LeadLagMeter(['lead', 'follow'], 'lead', 100, 2000);
    const path: number[] = [];
    let p = 100;
    for (let i = 0; i < 1500; i++) {
      p *= 1 + (rnd() - 0.5) * 0.002;
      path.push(p);
    }
    // The follower copies the leader 3 samples (300 ms) later.
    for (let i = 0; i < 1500; i++) {
      m.add('lead', path[i]);
      m.add('follow', path[Math.max(0, i - 3)]);
      m.sample();
    }
    const row = m.rows().find((r) => r.venue === 'follow')!;
    expect(row.lagMs).toBe(300);
    expect(row.r).toBeGreaterThan(0.9);
    // Leader jumps +10 bp, follower still flat → catch-up up.
    const last = path[1499];
    for (let k = 0; k < 10; k++) {
      m.add('lead', last * (1 + (0.001 * (k + 1)) / 10));
      m.add('follow', path[1499 - 3]);
      m.sample();
    }
    const c = m.rows().find((r) => r.venue === 'follow')!.catchUp;
    expect(c?.dir).toBe(1);
    expect(c!.refMoveBp).toBeGreaterThan(5);
  });
});

describe('book pressure / microprice', () => {
  it('nudges the mid toward the thinner side', () => {
    const b = new BookPressure();
    // Big bid, small ask → the next tick tends up → microprice above the mid.
    b.onBook({ ts: 0, bids: [[100, 9]], asks: [[101, 1]] });
    expect(b.mid).toBe(100.5);
    expect(b.micro).toBeCloseTo((100 * 1 + 101 * 9) / 10, 10);
    expect(b.offset).toBeCloseTo(0.8, 10);
    expect(b.imb1).toBeCloseTo(0.8, 10);
    b.onBook({ ts: 1, bids: [[100, 1]], asks: [[101, 1]] });
    expect(b.takeBarAverage()).toBeCloseTo(0.4, 10);
    expect(Number.isNaN(b.takeBarAverage())).toBe(true);
  });
});

describe('expansion-gated setups', () => {
  const rows = (gated as { setups: Array<{ cat: string; id: string; venue: string; symbol: string; tf: string; gate: string; winRate: number; avgR: number; oosWinRate: number; oosAvgR: number; baseAvgR: number }> }).setups;

  it('only contain runs that met the rule, beat their ungated version, outside synthetics', () => {
    expect(rows.length).toBeGreaterThan(0);
    for (const g of rows) {
      expect(g.winRate).toBeGreaterThanOrEqual(0.7);
      expect(g.avgR).toBeGreaterThan(0);
      expect(g.oosWinRate).toBeGreaterThanOrEqual(0.65);
      expect(g.oosAvgR).toBeGreaterThan(0);
      expect(g.avgR).toBeGreaterThan(g.baseAvgR);
      expect(g.cat).not.toBe('synthetic');
      expect(['big', 'quiet']).toContain(g.gate);
    }
  });

  it('are merged into their category and report their gate', () => {
    const g = rows[0];
    expect(QUANT.categories[g.cat as (typeof QUANT_CATS)[number]].setups.some((s) => s.id === g.id && s.gate === g.gate)).toBe(true);
    const plainToo = QUANT_CATS.flatMap((c) => QUANT.categories[c].setups).some((s) => !s.gate && s.id === g.id && s.venue === g.venue && s.symbol === g.symbol && s.tf === g.tf);
    expect(expansionGateFor(g.id, g.venue, g.symbol, quantTfMs(g.tf))).toBe(plainToo ? undefined : g.gate);
    expect(expansionGateFor('no-such-setup', g.venue, g.symbol, quantTfMs(g.tf))).toBeUndefined();
  });
});
