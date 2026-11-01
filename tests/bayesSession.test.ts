import { describe, expect, it } from 'vitest';
import { bayesSession, BAYES_SESSION } from '../src/indicators/bayesSession';
import { INDICATOR_MAP } from '../src/indicators/library';

// 1h bars; every session (day) opens, then trades mostly ABOVE its open (an up-drifting day).
function days(nDays: number, up = true, seed = 9) {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const d = { time: [] as number[], open: [] as number[], high: [] as number[], low: [] as number[], close: [] as number[], volume: [] as number[], delta: [] as number[] };
  let p = 100;
  for (let k = 0; k < nDays; k++)
    for (let h = 0; h < 24; h++) {
      const o = p;
      const c = o + (up ? 0.25 : -0.25) + (rnd() - 0.5) * 0.4;
      d.time.push(Date.UTC(2026, 0, 1) + (k * 24 + h) * 3_600_000);
      d.open.push(o); d.close.push(c);
      d.high.push(Math.max(o, c) + rnd() * 0.2); d.low.push(Math.min(o, c) - rnd() * 0.2);
      d.volume.push(100 + rnd() * 50); d.delta.push(0);
      p = c;
    }
  return d;
}
const P = { tf: 'D', quality: 'Fast' };
const fmt = (a: number[]) => a.map((x) => (Number.isNaN(x) ? 'na' : +x.toFixed(9)));

describe('Session Bayesian Particle Filter (TradingIQ port)', () => {
  it('is registered as an overlay with its own renderer', () => {
    expect(INDICATOR_MAP.get('iq_session_bayes')?.draw).toBe('bayesSession');
    expect(BAYES_SESSION.category).toBe('Volume');
  });

  it('learns the session shape: up-drifting days → bull bias > 50 %, down-drifting days → < 50 %', () => {
    const up = bayesSession(days(40, true), P);
    const dn = bayesSession(days(40, false), { ...P, tf: 'D' });
    const last = (o: Record<string, number[]>) => o.bullPct[o.bullPct.length - 1];
    expect(last(up)).toBeGreaterThan(55);
    expect(last(dn)).toBeLessThan(45);
    expect(up._meta[7]).toBe(1);
    expect(up._dens.length).toBe(200);
  });

  it('never looks ahead and the session snapshot cache gives the same result as a fresh run', () => {
    const d = days(20, true, 4);
    const full = bayesSession(d, P);
    const cut = 20 * 24 - 7; // mid-session
    const part = bayesSession({ time: d.time.slice(0, cut), open: d.open.slice(0, cut), high: d.high.slice(0, cut), low: d.low.slice(0, cut), close: d.close.slice(0, cut), volume: d.volume.slice(0, cut), delta: d.delta.slice(0, cut) }, P);
    for (const k of ['bullPct', 'bullLevel', 'bearLevel', 'poc']) expect(fmt(full[k].slice(0, cut))).toEqual(fmt(part[k]));
    // Second run hits the cache (same finished sessions) — identical output.
    const again = bayesSession(d, P);
    for (const k of ['bullPct', 'bullLevel', 'bearLevel', 'poc', '_dens', '_live', '_meta']) expect(fmt(again[k])).toEqual(fmt(full[k]));
  });

  it('the first session only trains (no forecast yet)', () => {
    const o = bayesSession(days(2), P);
    expect(o.bullPct.slice(0, 24).every(Number.isNaN)).toBe(true);
    expect(Number.isFinite(o.bullPct[30])).toBe(true);
  });
});
