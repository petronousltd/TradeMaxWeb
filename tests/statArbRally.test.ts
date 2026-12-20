import { describe, expect, it } from 'vitest';
import { bp, rallies, rallyStats, RALLY_DEFAULTS, type SaPoint, type SBar } from '../src/indicators/statArb';

/** Bars from closes (open = previous close, ±0.02 % wicks) and points with the given leader-implied bar moves. */
function world(closes: number[], fair: number[]): { y: SBar[]; pts: SaPoint[] } {
  const y: SBar[] = closes.map((c, i) => {
    const o = i ? closes[i - 1] : c;
    return { t: i * 300_000, o, h: Math.max(o, c) * 1.0002, l: Math.min(o, c) * 0.9998, c };
  });
  const pts = closes.slice(1).map((c, k) => ({ i: k + 1, t: (k + 1) * 300_000, ry: bp(c, closes[k]), fair: fair[k + 1] ?? 0 }) as unknown as SaPoint);
  return { y, pts };
}
/** 200 quiet bars: ±4 bp random-sign noise on both legs together, so a 6-bar P95 move is ~15–20 bp. */
function quiet(n = 200): { c: number[]; f: number[] } {
  const c = [100];
  const f = [0];
  let seed = 7;
  for (let i = 1; i < n; i++) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    const m = seed / 2147483648 < 0.5 ? 4 : -4;
    c.push(c[i - 1] * (1 + m / 1e4));
    f.push(m);
  }
  return { c, f };
}
const rp = { ...RALLY_DEFAULTS, window: 150 };

describe('rally catcher', () => {
  it('enters EARLY when the leader moved big and the target has not, then rides the rally', () => {
    const { c, f } = quiet();
    // Leader says +15 bp a bar for 6 bars; the target is flat …
    for (let k = 0; k < 6; k++) (c.push(c[c.length - 1]), f.push(15));
    // … then the target rallies 20 bp a bar, and later gives it back.
    for (let k = 0; k < 8; k++) (c.push(c[c.length - 1] * 1.002), f.push(5));
    for (let k = 0; k < 8; k++) (c.push(c[c.length - 1] * 0.998), f.push(-5));
    const { y, pts } = world(c, f);
    const ev = rallies(y, pts, rp);
    const first = ev.find((e) => e.kind === 'early');
    expect(first?.side).toBe(1);
    expect(first!.i).toBeLessThan(200 + 6);
    expect(first!.pnlBp).toBeGreaterThan(30);
    expect(first!.why).toBe('giveBack');
  });

  it('flags a TRAP when the target spikes and the leader does not back it, with no entry', () => {
    const { c, f } = quiet();
    for (let k = 0; k < 6; k++) (c.push(c[c.length - 1] * 1.002), f.push(0));
    for (let k = 0; k < 10; k++) (c.push(c[c.length - 1]), f.push(0));
    const { y, pts } = world(c, f);
    const ev = rallies(y, pts, rp);
    expect(ev.some((e) => e.kind === 'trap' && e.side === 1)).toBe(true);
    expect(ev.filter((e) => e.kind === 'trap').every((e) => e.entry === undefined)).toBe(true);
    expect(ev.some((e) => e.kind === 'breakout' && e.i >= 200)).toBe(false);
  });

  it('a BREAKOUT backed by the leader gives one entry for the whole move, not one per bar', () => {
    const { c, f } = quiet();
    for (let k = 0; k < 30; k++) (c.push(c[c.length - 1] * 1.0015), f.push(14));
    for (let k = 0; k < 40; k++) (c.push(c[c.length - 1] * 0.9985), f.push(-14));
    const { y, pts } = world(c, f);
    const ev = rallies(y, pts, rp).filter((e) => e.t >= 190 * 300_000 && e.t <= 230 * 300_000 && e.side === 1);
    expect(ev.length).toBe(1);
    expect(['early', 'breakout']).toContain(ev[0].kind);
    expect(ev[0].pnlBp).toBeGreaterThan(0);
  });

  it('marks a rally stopped straight away as FAILED (a trap after the fact)', () => {
    const { c, f } = quiet();
    for (let k = 0; k < 6; k++) (c.push(c[c.length - 1]), f.push(15));
    for (let k = 0; k < 6; k++) (c.push(c[c.length - 1] * 0.996), f.push(-2));
    const { y, pts } = world(c, f);
    const ev = rallies(y, pts, rp).find((e) => e.kind === 'early');
    expect(ev?.why).toBe('stop');
    expect(ev?.failed).toBe(true);
    expect(ev!.pnlBp).toBeLessThan(0);
    const st = rallyStats(rallies(y, pts, rp));
    expect(st.failed).toBeGreaterThanOrEqual(1);
  });

  it('never uses a later bar: events up to a bar are the same with or without the bars after it', () => {
    const { c, f } = quiet();
    for (let k = 0; k < 6; k++) (c.push(c[c.length - 1]), f.push(15));
    for (let k = 0; k < 20; k++) (c.push(c[c.length - 1] * 1.001), f.push(4));
    const full = world(c, f);
    const cut = world(c.slice(0, 207), f.slice(0, 207));
    const a = rallies(full.y, full.pts, rp).map((e) => [e.kind, e.i, e.side]);
    const b = rallies(cut.y, cut.pts, rp).map((e) => [e.kind, e.i, e.side]);
    expect(a.slice(0, b.length)).toEqual(b);
  });

  it("no delay: a signal on the newest closed bar shows at once (entry at its close); the old setup waits a bar", () => {
    const { c, f } = quiet();
    for (let k = 0; k < 30; k++) (c.push(c[c.length - 1] * 1.0015), f.push(14));
    const all = world(c, f);
    const sig = rallies(all.y, all.pts, rp).find((e) => e.i >= 200 && e.kind !== "trap")!;
    expect(sig).toBeDefined();
    // History that ends on the signal bar itself.
    const I = sig.i;
    const y = all.y.slice(0, I + 1);
    const pts = all.pts.filter((p) => p.i <= I);
    expect(rallies(y, pts, rp).some((e) => e.i === I)).toBe(false);
    const fast = rallies(y, pts, { ...rp, noDelay: true }).find((e) => e.i === I)!;
    expect([fast.kind, fast.side, fast.why]).toEqual([sig.kind, sig.side, "open"]);
    expect(fast.entry).toBe(y[I].c);
    expect(fast.side > 0 ? fast.stop! < fast.entry! : fast.stop! > fast.entry!).toBe(true);
    // With later bars both setups give the same events (next-open fills).
    expect(rallies(all.y, all.pts, { ...rp, noDelay: true })).toEqual(rallies(all.y, all.pts, rp));
  });
});
