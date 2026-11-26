import { describe, expect, it } from 'vitest';
import { BOE_DEFAULTS, boeCandles, boeChecklist, boeStage, runBoe, type BoeBar } from '../src/indicators/boe';
import { boeScanBars } from '../src/indicators/boeScan';

const M = 60_000;
const H = 60 * M;

/** A driftless random walk of 1m candles with 16 additive sub-steps each (real high / low paths). */
function walk(n: number, seed: number, t0 = Date.UTC(2026, 0, 5), p0 = 1.3): BoeBar[] {
  let s = seed >>> 0;
  const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const out: BoeBar[] = [];
  let p = p0;
  for (let i = 0; i < n; i++) {
    const o = p;
    let h = p;
    let l = p;
    for (let k = 0; k < 16; k++) {
      p += (rnd() < 0.5 ? -1 : 1) * 0.00004;
      h = Math.max(h, p);
      l = Math.min(l, p);
    }
    out.push({ t: t0 + i * M, o, h, l, c: p });
  }
  return out;
}

describe('BOE scalping model (bias 4H · orderflow 15m · entry 1m)', () => {
  const bars = walk(60 * 24 * 40, 11);
  const r = runBoe(bars, { pip: 0.0001 });

  it('finds biases, order-flow shifts, 15m IRLs, taps and trades on a long series', () => {
    expect(r.stats.biases).toBeGreaterThan(5);
    expect(r.stats.shifts).toBeGreaterThan(2);
    expect(r.stats.zones).toBeGreaterThan(3);
    expect(r.trades.length).toBeGreaterThan(3);
  });

  it('higher-timeframe candles are complete and used only from their close', () => {
    const C = boeCandles(bars, 4 * H);
    for (const c of C) {
      expect(c.t % (4 * H)).toBe(0);
      expect(bars[c.k].t + M).toBe(c.t + 4 * H);
    }
    // A partial first bucket is dropped; real history fills in before the chart.
    const cut = bars.slice(37);
    const own = boeCandles(cut, 4 * H);
    expect(own[0].t).toBeGreaterThan(cut[0].t);
    const ext = C.map(({ t, o, h, l, c }) => ({ t, o, h, l, c }));
    const merged = boeCandles(cut, 4 * H, ext);
    expect(merged[0].t).toBe(ext[0].t);
    for (const x of merged) if (x.k >= 0) expect(cut[x.k].t + M).toBeLessThanOrEqual(x.t + 4 * H);
  });

  it('every trade follows the rules', () => {
    const C = boeCandles(bars, 4 * H);
    const byT = new Map(C.map((c, j) => [c.t, j]));
    for (const B of r.biases) {
      if (B.from === 'sweep') {
        // The bias candle swept the previous candle and closed back, at the IRL it reacted from.
        const j = byT.get(B.tSweep)!;
        const c = C[j];
        const pv = C[j - 1];
        if (B.dir === -1) {
          expect(c.h).toBeGreaterThan(pv.h);
          expect(c.c).toBeLessThan(pv.h);
          expect(c.c).toBeLessThanOrEqual(B.irl.top);
          expect(Math.max(c.h, pv.h)).toBeGreaterThanOrEqual(B.irl.bot);
          expect(B.target).toBeLessThanOrEqual(B.t1);
        } else {
          expect(c.l).toBeLessThan(pv.l);
          expect(c.c).toBeGreaterThan(pv.l);
          expect(c.c).toBeGreaterThanOrEqual(B.irl.bot);
          expect(Math.min(c.l, pv.l)).toBeLessThanOrEqual(B.irl.top);
          expect(B.target).toBeGreaterThanOrEqual(B.t1);
        }
        expect(B.irl.tKnown).toBeLessThanOrEqual(B.tSweep);
        expect(B.tStart).toBe(B.tSweep + 4 * H);
      }
      const traded = new Set<unknown>();
      for (const T of B.trades) {
        const d = B.dir;
        expect(T.of.dir).toBe(d);
        expect(traded.has(T.of)).toBe(false);
        traded.add(T.of);
        expect(T.iTap).toBeLessThanOrEqual(T.iArm);
        expect(T.iArm - T.iTap).toBeLessThanOrEqual(BOE_DEFAULTS.entryWindow);
        expect(bars[T.iArm].t).toBeGreaterThanOrEqual(T.of.tKnown);
        expect(T.iArm).toBeGreaterThanOrEqual(B.iStart);
        if (T.status === 'skipped') continue;
        expect((T.entry - T.sl) * d).toBeGreaterThan(0);
        // 1:2 by default: the target is exactly two risks away.
        expect(T.tp - T.entry).toBeCloseTo(2 * (T.entry - T.sl), 10);
        // The stop sits beyond the swing since the tap, + 1.5 pips.
        expect(T.sl).toBeCloseTo(T.swing.price - d * 1.5 * 0.0001, 10);
        if (T.model === 'bpr') expect(T.zone.top).toBeGreaterThan(T.zone.bot);
        if (T.status === 'closed') {
          expect(T.iFill).toBeDefined();
          expect(T.iExit!).toBeGreaterThanOrEqual(T.iFill!);
          if (T.how === 'tp') expect(T.r).toBeCloseTo(2, 9);
          if (T.how === 'sl') expect(T.r).toBe(-1);
        }
      }
    }
    // One trade at a time.
    const spans = r.trades.filter((T) => T.iFill !== undefined).map((T) => [T.iArm, T.iExit ?? bars.length] as const);
    for (let a = 1; a < spans.length; a++) expect(spans[a][0]).toBeGreaterThanOrEqual(spans[a - 1][1]);
  });

  it('no look-ahead: swapping the future does not change anything decided before it', () => {
    const cut = 60 * 24 * 25;
    const alt = walk(bars.length - cut, 999, bars[cut].t, bars[cut - 1].c);
    const r2 = runBoe([...bars.slice(0, cut), ...alt], { pip: 0.0001 });
    const sig = (x: typeof r) =>
      x.biases
        .filter((B) => B.iStart < cut)
        .map((B) => `${B.dir}|${B.kind}|${B.tSweep}|${B.sweepPrice}|${B.t1}|${B.target}|${B.irl.top}|${B.irl.bot}`)
        .join('\n');
    expect(sig(r2)).toBe(sig(r));
    const arms = (x: typeof r) =>
      x.trades
        .filter((T) => T.iArm < cut)
        .map((T) => `${T.iArm}|${T.model}|${T.entry}|${T.sl}|${T.tp}|${T.of.top}|${T.of.bot}`)
        .join('\n');
    expect(arms(r2)).toBe(arms(r));
    const shifts = (x: typeof r) =>
      x.biases
        .filter((B) => B.shift && B.shift.t + 15 * M <= bars[cut].t)
        .map((B) => `${B.shift!.t}|${B.shift!.level}`)
        .join('\n');
    expect(shifts(r2)).toBe(shifts(r));
  });

  it('no edge from nowhere: on driftless random walks the result is not significantly positive', () => {
    const rs: number[] = [];
    for (const seed of [1, 2, 3, 4]) for (const T of runBoe(walk(60 * 24 * 30, seed), { pip: 0.0001 }).trades) if (T.status === 'closed') rs.push(T.r!);
    expect(rs.length).toBeGreaterThan(10);
    const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
    const sd = Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / (rs.length - 1));
    expect(mean / (sd / Math.sqrt(rs.length))).toBeLessThan(3.5);
  });

  it('options: sells only, the IRL + close back without the sweep, level targets', () => {
    const s = runBoe(bars, { pip: 0.0001, dirs: 'short', erlToIrl: false });
    expect(s.biases.every((B) => B.dir === -1)).toBe(true);
    const nb = runBoe(bars, { pip: 0.0001, biasSweep: false });
    expect(nb.stats.biases).toBeGreaterThan(0);
    const t1 = runBoe(bars, { pip: 0.0001, tpMode: 't1', minRR: 1 });
    for (const B of t1.biases) for (const T of B.trades) if (T.status !== 'skipped') expect(T.tp).toBe(B.t1);
  });

  // ── The lesson pack's acceptance tests (PROMPT_BOE_Scalping_Model.md §8) and every rule's option ──
  it('§8: a 4H IRL exists only after its third candle closes; a 15m zone only after the 15m shift close', () => {
    for (const z of r.irls) expect(z.tKnown).toBe(z.t + 2 * 4 * H);
    for (const B of r.biases) {
      if (!B.shift && B.kind === 'irl-erl') {
        expect(B.zones).toHaveLength(0);
        continue;
      }
      if (B.shift && B.kind === 'irl-erl') for (const z of B.zones) expect(z.tKnown).toBeGreaterThanOrEqual(B.shift.t + 15 * M);
    }
  });

  it('§8: no entry unless the 1m confirmation formed inside the 15m-zone retracement', () => {
    const x = runBoe(bars, { pip: 0.0001, fvgInZone: true });
    let n = 0;
    for (const B of x.biases)
      for (const T of B.trades) {
        expect(T.zone.i - 2).toBeGreaterThanOrEqual(T.iTap);
        // The 1m FVG / BPR overlaps the 15m zone.
        expect(T.zone.top).toBeGreaterThan(T.of.bot);
        expect(T.zone.bot).toBeLessThan(T.of.top);
        if (T.model === 'mss') expect(T.sweep!.i).toBeGreaterThan(T.iTap);
        n++;
      }
    expect(n).toBeGreaterThan(0);
  });

  it('§8 / §3: stop above the 15m zone (slMode zone) or the 4H IRL (irl); target the 15m swing low at signal time', () => {
    const z = runBoe(bars, { pip: 0.0001, slMode: 'zone' });
    for (const T of z.trades) expect((T.sl - (T.of.dir === -1 ? T.of.top : T.of.bot)) * -T.of.dir).toBeGreaterThan(0);
    const irl = runBoe(bars, { pip: 0.0001, slMode: 'irl' });
    for (const B of irl.biases) if (B.kind === 'irl-erl') for (const T of B.trades) if (T.status !== 'skipped') expect((T.sl - (B.dir === -1 ? B.irl.top : B.irl.bot)) * -B.dir).toBeGreaterThan(0);
    const sw = runBoe(bars, { pip: 0.0001, tpMode: 'swing', minRR: 0 });
    const lows = new Set(boeCandles(bars, 15 * M).map((c) => c.l));
    const highs = new Set(boeCandles(bars, 15 * M).map((c) => c.h));
    let n = 0;
    for (const T of sw.trades) {
      expect((T.tp - T.entry) * T.of.dir).toBeGreaterThan(0);
      expect(T.of.dir === -1 ? lows.has(T.tp) : highs.has(T.tp)).toBe(true);
      n++;
    }
    expect(n).toBeGreaterThan(0);
    const opp = runBoe(bars, { pip: 0.0001, tpMode: 'irl', minRR: 0 });
    for (const T of opp.trades) expect((T.tp - T.entry) * T.of.dir).toBeGreaterThan(0);
  });

  it('§3: entry at market, partial at 1R, spread in pips; min reward : risk 2 for level targets', () => {
    const mk = runBoe(bars, { pip: 0.0001, entryAt: 'market' });
    expect(mk.trades.length).toBeGreaterThan(0);
    for (const T of mk.trades) {
      expect(T.from).toBe('market');
      expect(T.iFill).toBe(T.iArm);
    }
    const pt = runBoe(bars, { pip: 0.0001, partialR: 1, partialPct: 50 });
    for (const T of pt.trades) {
      if (T.status !== 'closed') continue;
      if (T.how === 'tp') expect(T.r).toBeCloseTo(T.partialI !== undefined ? 1.5 : 2, 9);
      if (T.how === 'sl') expect(T.r).toBeCloseTo(T.partialI !== undefined ? 0 : -1, 9);
    }
    const sp = runBoe(bars, { pip: 0.0001, spreadPips: 0.8 });
    for (const T of sp.trades) if (T.status === 'closed') expect(T.r! + T.costR!).toBeCloseTo(T.how === 'tp' ? 2 : T.how === 'sl' ? -1 : T.r! + T.costR!, 9);
    for (const T of sp.trades) if (T.status === 'closed') expect(T.costR).toBeCloseTo((0.8 * 0.0001) / Math.abs(T.entry - T.sl), 12);
    const lv = runBoe(bars, { pip: 0.0001, tpMode: 'erl' });
    for (const B of lv.biases) for (const T of B.trades) if (T.status !== 'skipped') expect(T.rr).toBeGreaterThanOrEqual(2);
  });

  it('§1: bias from the IRL reaction, the 4H structure, or both; the midline option only removes biases', () => {
    const bos = runBoe(bars, { pip: 0.0001, biasMode: 'bos', erlToIrl: false });
    expect(bos.biases.length).toBeGreaterThan(0);
    const C = boeCandles(bars, 4 * H);
    const byT = new Map(C.map((c, j) => [c.t, j]));
    // 'both': still a real candle sweep in an IRL (the structure filter only removes some).
    const both = runBoe(bars, { pip: 0.0001, biasMode: 'both', erlToIrl: false });
    for (const B of both.biases.filter((x) => x.from === 'sweep')) {
      const j = byT.get(B.tSweep)!;
      const [c, pv] = [C[j], C[j - 1]];
      expect(B.dir === -1 ? c.h > pv.h && c.c < pv.h : c.l < pv.l && c.c > pv.l).toBe(true);
      expect(B.irl.kind).toBe('fvg');
    }
    // 'bos': the bias candle closed beyond a 4H swing (a break of structure): beyond the previous candle's range end.
    expect(bos.biases.some((x) => x.from === 'bos')).toBe(true);
    for (const B of bos.biases.filter((x) => x.from === 'bos')) {
      const c = C[byT.get(B.tSweep)!];
      expect(B.dir === -1 ? c.c < C[byT.get(B.tSweep)! - 1].h : c.c > C[byT.get(B.tSweep)! - 1].l).toBe(true);
    }
    // Midline: the tap reached the IRL's midline.
    const mid = runBoe(bars, { pip: 0.0001, irlMid: true, erlToIrl: false });
    expect(mid.biases.length).toBeGreaterThan(0);
    for (const B of mid.biases.filter((x) => x.from === 'sweep')) {
      const j = byT.get(B.tSweep)!;
      const m = (B.irl.top + B.irl.bot) / 2;
      if (B.dir === -1) expect(Math.max(C[j].h, C[j - 1].h)).toBeGreaterThanOrEqual(m);
      else expect(Math.min(C[j].l, C[j - 1].l)).toBeLessThanOrEqual(m);
    }
  });

  it('§4: sessions — entries only inside London / New York (UK time) when chosen', () => {
    const s = runBoe(bars, { pip: 0.0001, session: 'ldnny' });
    for (const T of s.trades) {
      const d = new Date(T.tArm);
      // January: UK time = UTC.
      const h = d.getUTCHours() + d.getUTCMinutes() / 60;
      expect((h >= 7 && h < 10) || (h >= 12 && h < 16)).toBe(true);
    }
    const ldn = runBoe(bars, { pip: 0.0001, session: 'ldn', ldnStart: 8, ldnEnd: 9 });
    for (const T of ldn.trades) expect(new Date(T.tArm).getUTCHours()).toBe(8);
  });

  it('§5 / §6: the dashboard has a Today line; alerts use the pack’s event names', async () => {
    const rows = boeChecklist(r, (x) => x.toFixed(5), (t) => new Date(t).toISOString(), '4H', '15m', '1m', bars[bars.length - 1].t);
    expect(rows[rows.length - 1][0]).toMatch(/^Today: \d+ trades? · \d+W \/ \d+L/);
    const { boeAlertJson } = await import('../src/indicators/boe');
    const B = r.biases.find((x) => x.trades.length)!;
    const j = JSON.parse(boeAlertJson('ENTRY_1M_CONFIRMED', B, B.trades[0], 'GBPUSD', '1m', bars[0].t));
    expect(j.event).toBe('ENTRY_1M_CONFIRMED');
    expect(j).toHaveProperty('irl4h');
    if (B.trades[0].status !== 'skipped') expect(j).toHaveProperty('zone15m');
  });

  // ── The lesson's own words (transcript) ──
  it('transcript: after the ERL is taken, the retrace leg trades its 15m FVGs toward the 4H IRL; the tap of that IRL starts the IRL → ERL idea again', () => {
    const legs = r.biases.filter((B) => B.kind === 'erl-irl');
    expect(legs.length).toBeGreaterThan(0);
    // The leg's zones are FVGs in its direction from the push away from the ERL (no new shift needed).
    let zones = 0;
    for (const B of legs)
      for (const z of B.zones) {
        expect(z.dir).toBe(B.dir);
        expect(z.tKnown).toBeGreaterThan(B.tSweep);
        zones++;
      }
    expect(zones).toBeGreaterThan(0);
    // Every leg starts the bar after its IRL → ERL idea reached the ERL, toward the nearest opposite IRL.
    for (const B of legs) {
      const prev = r.biases[r.biases.indexOf(B) - 1];
      expect(prev.state).toBe('reached');
      expect(prev.kind).toBe('irl-erl');
      expect(B.dir).toBe(-prev.dir);
      expect(B.irl.dir).toBe(prev.dir);
    }
    // A leg that reached its IRL is followed by the IRL → ERL idea from that tap (target: the swept ERL extreme).
    let taps = 0;
    let reached = 0;
    for (const seed of [23, 28, 33]) {
      const x = runBoe(walk(60 * 24 * 40, seed), { pip: 0.0001 });
      for (const B of x.biases) {
        if (B.kind !== 'erl-irl' || B.state !== 'reached') continue;
        reached++;
        const next = x.biases[x.biases.indexOf(B) + 1];
        if (next?.from !== 'tap') continue;
        expect(next.dir).toBe(-B.dir);
        expect(next.irl).toBe(B.irl);
        expect(next.target).toBe(B.sweepPrice);
        expect(next.kind).toBe('irl-erl');
        expect(next.tStart).toBe(B.reachedT! + M);
        taps++;
      }
    }
    expect(taps).toBeGreaterThan(5);
    expect(taps).toBe(reached);
    const off = runBoe(bars, { pip: 0.0001, irlTapBias: false, erlIrlFvg: false });
    expect(off.biases.some((B) => B.from === 'tap')).toBe(false);
    for (const B of off.biases) if (B.kind === 'erl-irl' && !B.shift) expect(B.zones).toHaveLength(0);
  });

  it('transcript: the bias holds until the ERL is taken (no time expiry by default); the expiry is optional', () => {
    expect(r.biases.some((B) => B.state === 'expired')).toBe(false);
    const ex = runBoe(bars, { pip: 0.0001, biasMaxH: 8 });
    for (const B of ex.biases) if (B.state === 'expired') expect(B.tEnd! - B.tStart).toBeGreaterThan(8 * H);
  });

  it('checklist, scanner stage and scan row describe the latest bias', () => {
    const rows = boeChecklist(r, (x) => x.toFixed(5), (t) => new Date(t).toISOString(), '4H', '15m', '1m');
    expect(rows.length).toBeGreaterThan(3);
    expect(rows[0][0]).toMatch(/4H/);
    expect(boeStage(r).stage.length).toBeGreaterThan(3);
    const hit = boeScanBars(bars.slice(-3000), { pip: 0.0001 }, { biasTf: 4 * H, ofTf: 15 * M, extBias: boeCandles(bars, 4 * H), extOf: boeCandles(bars, 15 * M), tfName: (ms) => (ms >= H ? `${ms / H}H` : `${ms / M}m`) });
    expect(hit.record).toMatch(/biases/);
    expect(typeof hit.rank).toBe('number');
  });
});
