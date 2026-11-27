import { describe, expect, it } from 'vitest';
import { runSessionIfvg, SLI_DEFAULTS, sliChecklist, type SliBar } from '../src/indicators/sessionIfvg';

const M = 60_000;
// 19:00 New York on 23 Nov 2026 (EST, UTC−5) = 00:00 UTC on 24 Nov.
const T0 = Date.UTC(2026, 10, 24, 0, 0);
/** New York clock time on the London day (24 Nov) → minutes from T0 (19:00 NY the evening before). */
const ny = (h: number, m = 0) => (h >= 19 ? (h - 19) * 60 + m : (h + 5) * 60 + m);
type Row = [number, number, number, number];
/** 1-minute bars moving linearly between [minute, price] points (no wicks: high / low = the body). */
function path(points: Array<[number, number]>): SliBar[] {
  const out: SliBar[] = [];
  for (let s = 0; s + 1 < points.length; s++) {
    const [a, pa] = points[s];
    const [b, pb] = points[s + 1];
    for (let k = a; k < b; k++) {
      const o = pa + ((pb - pa) * (k - a)) / (b - a);
      const c = pa + ((pb - pa) * (k + 1 - a)) / (b - a);
      out.push({ t: T0 + k * M, o, h: Math.max(o, c), l: Math.min(o, c), c });
    }
  }
  return out;
}
/**
 * The video, as numbers (NQ): Asia 20:00–00:00 NY makes AS.H 23,421.75 and AS.L 23,371.00. Price rallies and takes
 * AS.H — London's high LO.H 23,434.50 — then sells off; at 04:01 a big candle drops through AS.L (the sweep), leaving
 * a bearish FVG 23,381.25–23,389.00 (c1 low 23,389.00, c3 high 23,381.25); the low 23,355.75 is LO.L. At 04:06 a
 * candle closes 23,390.00 above the FVG (the inversion) → long, stop just under the FVG, target LO.H.
 */
function video(entryClose = 23390): SliBar[] {
  const head = path([
    [ny(19), 23400],
    [ny(20), 23400],
    [ny(21), 23421.75], // AS.H
    [ny(22, 30), 23371], // AS.L
    [ny(23, 59), 23395],
    [ny(2, 30), 23434.5], // takes AS.H → LO.H
    [ny(3, 30), 23395],
    [ny(4), 23392],
  ]);
  const rows: Row[] = [
    [23392, 23392, 23389, 23389.5], // 04:00 c1 (low 23,389.00)
    [23389.5, 23389.5, 23360, 23362], // 04:01 c2: through AS.L — the sweep
    [23362, 23381.25, 23356, 23358], // 04:02 c3 (high 23,381.25) → bearish FVG 23,381.25–23,389.00
    [23358, 23362, 23355.75, 23360], // 04:03 the low (LO.L)
    [23360, 23375, 23359, 23374],
    [23374, 23386, 23372, 23385], // 04:05 still inside the FVG
    [23385, 23391, 23383, entryClose], // 04:06 the inversion close
  ];
  const mid: SliBar[] = rows.map(([o, h, l, c], k) => ({ t: T0 + (ny(4) + k) * M, o, h, l, c }));
  const tail = path([
    [ny(4, 7), entryClose],
    [ny(7), 23436], // up through LO.H → TP
    [ny(8), 23420],
  ]);
  return [...head, ...mid, ...tail];
}
const mirror = (bs: SliBar[]): SliBar[] => bs.map((b) => ({ t: b.t, o: 46800 - b.o, h: 46800 - b.l, l: 46800 - b.h, c: 46800 - b.c }));

describe('Session Liquidity + IFVG (video rules)', () => {
  it('sessions, AS.H then AS.L taken, the bearish FVG inverted → long to LO.H at ≈ 4.94R (the video’s trade)', () => {
    const [d] = runSessionIfvg(video());
    expect(d.day).toBe('2026-11-24');
    expect(d.asia.hi).toBe(23421.75);
    expect(d.asia.lo).toBe(23371);
    expect(d.london!.hi).toBe(23434.5);
    expect(d.london!.lo).toBe(23355.75);
    expect(d.asHSwept).toBeLessThan(d.asLSwept!);
    expect(d.setups).toHaveLength(1);
    const s = d.setups[0];
    expect(s).toMatchObject({ dir: 1, swept: 'AS.L', level: 23371, ext: 23355.75, targetName: 'LO.H', target: 23434.5, entry: 23390, status: 'done', how: 'target' });
    expect(s.fvg).toMatchObject({ top: 23389, bot: 23381.25 });
    expect(s.stop).toBeCloseTo(23381.25 - 0.03 * 7.75, 6); // just below the FVG (the video: 23,381.00)
    expect(s.rr).toBeCloseTo(44.5 / (23390 - s.stop!), 6);
    expect(s.rr).toBeGreaterThan(4.9);
    expect(s.rr).toBeLessThan(5);
  });

  it('a close inside the FVG is not an inversion; the order rule and the min R:R are applied', () => {
    // 04:06 closes 23,388.75 (a wick above, a close inside): that candle is not the entry.
    const s = runSessionIfvg(video(23388.75))[0].setups[0];
    expect(s.invI === undefined || s.entry! > 23389).toBe(true);
    // Without AS.H taken first (needOther) there is no long; turning the rule off allows it.
    const noHigh = video().map((b) => (b.h > 23421.75 && b.t < T0 + ny(4) * M ? { ...b, h: Math.min(b.h, 23420), c: Math.min(b.c, 23420), o: Math.min(b.o, 23420) } : b));
    expect(runSessionIfvg(noHigh)[0].setups.filter((x) => x.dir === 1)).toHaveLength(0);
    expect(runSessionIfvg(noHigh, { ...SLI_DEFAULTS, needOther: false })[0].setups.some((x) => x.dir === 1)).toBe(true);
    // With a 6R minimum the 04:06 inversion (≈ 4.95R) is skipped; the setup keeps watching for a later one.
    const f = runSessionIfvg(video(), { ...SLI_DEFAULTS, minRR: 6 })[0].setups[0];
    expect(f.entry).not.toBe(23390);
    expect(f.rr === undefined || f.rr >= 6).toBe(true);
  });

  it('stop options: below the inversion candle, below the sweep low', () => {
    expect(runSessionIfvg(video(), { ...SLI_DEFAULTS, stopMode: 'candle', stopBuf: 0 })[0].setups[0].stop).toBe(23383);
    expect(runSessionIfvg(video(), { ...SLI_DEFAULTS, stopMode: 'sweep', stopBuf: 0, minRR: 1 })[0].setups[0].stop).toBe(23355.75);
  });

  it('short is the mirror image', () => {
    const s = runSessionIfvg(mirror(video()))[0].setups[0];
    expect(s).toMatchObject({ dir: -1, swept: 'AS.H', targetName: 'LO.L', entry: 46800 - 23390, target: 46800 - 23434.5, how: 'target' });
  });

  it('no look-ahead: the entry decided on a bar never changes as more bars arrive', () => {
    const all = video();
    const full = runSessionIfvg(all)[0].setups[0];
    for (let n = 300; n <= all.length; n += 7) {
      const s = runSessionIfvg(all.slice(0, n))[0]?.setups[0];
      if (s?.invI !== undefined) {
        expect(s.invI).toBe(full.invI);
        expect(s.entry).toBe(full.entry);
        expect(s.stop).toBe(full.stop);
        expect(s.target).toBe(full.target);
      }
    }
  });

  it('rules checker: each rule turns ✓ in order', () => {
    const all = video();
    const at = (t: number) => {
      const bs = all.filter((b) => b.t < T0 + t * M);
      return sliChecklist(runSessionIfvg(bs), bs, SLI_DEFAULTS);
    };
    expect(at(ny(22)).head).toMatch(/Asia session running/);
    const w = at(ny(3));
    expect(w.checks[0].mark).toBe('✓');
    expect(w.checks[1].text).toMatch(/AS\.H taken .* → long once AS\.L is taken/);
    const sw = at(ny(4, 5));
    expect(sw.checks.map((c) => c.mark).slice(0, 3)).toEqual(['✓', '✓', '✓']);
    expect(sw.checks[3].text).toMatch(/waiting for a close above 23389/);
    const done = at(ny(8));
    expect(done.checks.map((c) => c.mark)).toEqual(['✓', '✓', '✓', '✓', '✓']);
    expect(done.checks[4].text).toMatch(/TP LO\.H 23434\.50 .* TP hit/);
  });
});
