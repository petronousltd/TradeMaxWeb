/**
 * The Indicators & Strategies tools in the Report (src/report/strategiesTools.ts): the same two bias checks as
 * reportBiasAudit.test.ts (no profit on a driftless random walk, no entry that depends on later bars), for every tool,
 * and that each one is well formed. The walk is built from 1-minute candles, so the tools that look inside a bar or at
 * higher timeframes get the real thing.
 */
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { inputsOf, isSection } from '../src/report/strategyInputs';
import type { RunCtx } from '../src/report/strategies';
import { LEFT_OUT, REPORT_ALL, REPORT_TOOLS, TOOL_INPUTS } from '../src/report/strategiesTools';

type Bar = { t: number; o: number; h: number; l: number; c: number; v: number };
const M = 60_000, N = 2000, T0 = Date.UTC(2026, 5, 1);

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** 1-minute candles, each opening at the close before it. */
function minutes(n: number, seed: number, start = 1000, from = 0): Bar[] {
  const r = rng(seed), out: Bar[] = [];
  let x = start;
  for (let i = 0; i < n; i++) {
    const vol = 0.0006 * (0.6 + 0.8 * Math.abs(Math.sin((i + from) / 900))), o = x;
    let h = x, l = x;
    for (let k = 0; k < 6; k++) {
      x += x * (r() - 0.5) * vol;
      h = Math.max(h, x);
      l = Math.min(l, x);
    }
    out.push({ t: T0 + (i + from) * M, o, h, l, c: x, v: 10 + r() * 90 });
  }
  return out;
}
function bars(m: readonly Bar[], tf: number): Bar[] {
  const out: Bar[] = [];
  for (const b of m) {
    const t = Math.floor(b.t / tf) * tf, p = out[out.length - 1];
    if (p?.t !== t) out.push({ ...b, t });
    else Object.assign(p, { h: Math.max(p.h, b.h), l: Math.min(p.l, b.l), c: b.c, v: p.v + b.v });
  }
  return out;
}
const cache = new Map<string, Bar[]>();
const walk = (seed: number, tf: number, cut = 0): { m: Bar[]; key: string } => {
  const n = (N * tf) / M, key = `${seed}|${tf}|${cut}`;
  let m = cache.get(key);
  if (!m) {
    m = minutes(n, seed);
    if (cut) {
      const at = (cut * tf) / M;
      m = [...m.slice(0, at), ...minutes(n - at, 9000 + cut, m[at - 1].c, at)];
    }
    if (cache.size > 12) cache.clear();
    cache.set(key, m);
  }
  return { m, key };
};
const runOn = (st: (typeof REPORT_TOOLS)[number], tf: number, w: { m: Bar[] }) => {
  const ctx: RunCtx = { kind: 'okx', tick: 0.01 }, end = w.m[w.m.length - 1].t + M;
  for (const h of st.needs?.(tf, 'RW-USDT', 'okx').htf ?? []) (ctx.ext ??= {})[h.tf] = bars(w.m, h.tf).filter((b) => b.t + h.tf <= end);
  return st.run(bars(w.m, tf), 'RW-USDT', 'Audit', tf, ctx);
};
const tfOf = (st: (typeof REPORT_TOOLS)[number]) => [15 * M, 5 * M, 30 * M].find((t) => !st.tfProblem(t)) ?? st.defaultTf;
const rows: string[] = [];

describe('tools of the Indicators & Strategies tab in the Report', () => {
  it('has unique ids, a group, a text and a timeframe it accepts', () => {
    expect(new Set(REPORT_ALL.map((s) => s.id)).size).toBe(REPORT_ALL.length);
    for (const s of REPORT_TOOLS) {
      expect(s.group, s.id).toBeTruthy();
      expect(s.about().length, s.id).toBeGreaterThan(20);
      expect(s.tfProblem(s.defaultTf), s.id).toBe('');
    }
    expect(LEFT_OUT.every(([n, w]) => n && w)).toBe(true);
  });

  it('has inputs that exist in the settings they write to', () => {
    const ids = new Set(REPORT_TOOLS.map((s) => s.id));
    for (const x of TOOL_INPUTS) {
      if (x.id !== 'orochi') expect(ids.has(x.id), x.id).toBe(true);
      expect(x.groups.length || x.note, x.id).toBeTruthy();
      for (const g of x.groups) {
        if (isSection(g)) continue;
        const d = g.defaults() as Record<string, unknown>;
        for (const f of g.fields) expect(d[f.k], `${x.id}.${f.k}`).toBeDefined();
      }
    }
    // Never two sets of inputs for one tool.
    expect(TOOL_INPUTS.filter((x) => inputsOf(x.id)).map((x) => x.id)).toEqual([]);
  });

  for (const st of REPORT_TOOLS)
    it(st.name, () => {
      const tf = tfOf(st), rs: number[] = [], t0 = performance.now();
      for (const seed of [11, 22, 33]) {
        const w = walk(seed, tf), first = w.m[0].t, last = w.m[w.m.length - 1].t + M;
        for (const t of runOn(st, tf, w)) {
          expect((t.entry - t.sl) * t.dir, 'risk').toBeGreaterThan(0);
          expect(t.tFill).toBeGreaterThanOrEqual(first);
          expect(t.tExit).toBeLessThanOrEqual(last);
          expect(t.tExit).toBeGreaterThanOrEqual(t.tFill);
          expect(Number.isFinite(t.r)).toBe(true);
          if (st.secondaryOnly) expect(t.how).toMatch(/^signal/);
          if (!t.open) rs.push(t.r);
        }
      }
      const ms = (performance.now() - t0) / 3;
      const base = walk(44, tf), full = runOn(st, tf, base);
      const key = (t: { tFill: number; dir: number; entry: number }) => `${t.tFill}|${t.dir}|${t.entry.toPrecision(8)}`;
      let odd: string | undefined, checked = 0;
      for (const cut of [900, 1500]) {
        const end = T0 + cut * tf, other = runOn(st, tf, walk(44, tf, cut));
        // Signals carry the close of their candle; trades the open of the candle they filled on.
        const seen = (t: { tFill: number; pending?: boolean }) => !t.pending && (st.secondaryOnly ? t.tFill <= end : t.tFill < end);
        const A = new Set(full.filter(seen).map(key)), B = new Set(other.filter(seen).map(key));
        checked += A.size;
        for (const x of A) if (!B.has(x)) odd ??= `cut ${cut}: ${x} only with the real future`;
        for (const x of B) if (!A.has(x)) odd ??= `cut ${cut}: ${x} only with the swapped future`;
      }
      const n = rs.length, mean = n ? rs.reduce((a, b) => a + b, 0) / n : 0;
      const sd = n > 1 ? Math.sqrt(rs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
      const t = sd > 0 ? (mean / sd) * Math.sqrt(n) : 0;
      rows.push([st.id, tf / M, n, mean.toFixed(3), t.toFixed(2), checked, odd ?? '', ms.toFixed(0)].join('\t'));
      expect(odd).toBeUndefined();
      if (!st.secondaryOnly && n >= 10) expect(Math.abs(t)).toBeLessThan(3.5);
    }, 120_000);

  it('writes the table when asked', () => {
    if (process.env.AUDIT_OUT) writeFileSync(process.env.AUDIT_OUT, rows.join('\n'));
  });
});

