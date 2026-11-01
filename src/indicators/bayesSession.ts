/**
 * This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not
 * distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * TypeScript port of "IQ Session Bayesian Particle Filter [TradingIQ]" (Pine Script v6, © Trading-IQ, MPL-2.0).
 *
 * Each session (D / 4h / 1h / W) gets a forecast of WHERE its volume will trade, before the session has traded:
 *   • a "shape" particle swarm learns the volume-profile shape of past sessions (in units of the average session
 *     range, centred on the open) — weighted by how well each particle explained the last session's realised profile;
 *   • a "drift" swarm learns how far the session's middle tends to sit from its open; that offset moves the forecast
 *     centre only as far as it has predicted well (empirical-Bayes trust).
 * Drawn for the current session: the predicted density as a heatmap behind price, a mirrored profile right of price
 * (predicted on the left — bull half above the open, bear half below; realised volume on the right), a bias badge
 * (share of predicted volume above vs below the open), the expected bull / bear levels (density-weighted average of
 * each half) and expected high-volume nodes (the predicted POC always shows).
 * No look-ahead: a session's forecast uses only finished sessions; the realised profile only bars traded so far.
 */
import { IndicatorDef, Inputs, Ohlcv, registerIndicators, SeriesOut } from './library';

// ── Constants (as in the original) ───────────────────────────────────────────
const I_SQRT_2PI = 0.3989422804014327;
const MUTATION_BASE = 0.1;
const MUTATION_SCALE = 8.0;
const MUTATION_WIDTH = 0.5;
const NOISE_FLOOR = 0.01;
const NOISE_CEILING = 1000.0;
const BASE_NOISE = 0.01;
const BASE_RNGE = 1.0;
const SHAPE_LIMIT = 0.5;
const DRIFT_LIMIT = 0.5;
const DRIFT_NOISE = 0.2;
const DOMAIN_K = 1.6;
const DOMAIN_LO = 0.45;
const DOMAIN_HI = 1.5;
const DOMAIN_ALPHA = 0.2;
export const BAYES_BINS = 200;
/** The original's calc_bars_count. */
const MAX_BARS = 5000;

const clamp = (v: number, lo: number, hi: number) => Math.max(Math.min(v, hi), lo);
const gauss = (d: number, s: number) => (Math.exp(-0.5 * (d / s) * (d / s)) * I_SQRT_2PI) / s;
const silverman = (sigma: number, n: number, floor: number, ceiling: number) => clamp(1.06 * sigma * Math.pow(n, -0.2), floor, ceiling);

// ── PRNG (LCG, same constants and seed as the original) ──────────────────────
class Prng {
  constructor(public seed = 12345678.0) {}
  uniform(): number {
    this.seed = (1664525.0 * this.seed + 1013904223.0) % 4294967296.0;
    return this.seed / 4294967296.0;
  }
  gaussian(sigma: number): number {
    const u1 = Math.max(1e-6, this.uniform());
    const u2 = this.uniform();
    return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2) * sigma;
  }
}

// ── Swarm ────────────────────────────────────────────────────────────────────
interface Particle {
  z: number;
  m: number;
  pn: number;
}
interface Swarm {
  particles: Particle[];
  domain: number;
  error: number;
}

function initSwarm(count: number, domain: number, spread: number, rng: Prng): Swarm {
  const particles: Particle[] = [];
  for (let i = 0; i < count; i++) particles.push({ z: clamp(rng.gaussian(spread), -domain, domain), m: 1 / count, pn: BASE_NOISE });
  return { particles, domain, error: 0 };
}

function swarmMean(s: Swarm): number {
  let m = 0;
  for (const p of s.particles) m += p.z * p.m;
  return m;
}

function swarmSpread(s: Swarm): number {
  const mean = swarmMean(s);
  let v = 0;
  for (const p of s.particles) v += (p.z - mean) * (p.z - mean) * p.m;
  return Math.sqrt(v);
}

function swarmDensity(s: Swarm, z: number, bw: number): number {
  let d = 0;
  for (const p of s.particles) d += p.m * gauss(z - p.z, bw);
  return d;
}

/** Weigh by a binned observation (mixture likelihood). Returns true when starved (weights reset to uniform). */
function weighProfile(s: Swarm, obs: number[], minZ: number, step: number, sigma: number): boolean {
  const n = s.particles.length;
  const total = obs.reduce((a, b) => a + b, 0);
  let sum = 0;
  let starved = total <= 0;
  if (!starved) {
    const inv = 1 / total;
    for (const p of s.particles) {
      let fit = 0;
      for (let i = 0; i < obs.length; i++) {
        const mass = obs[i];
        if (mass > 0) fit += mass * inv * gauss(minZ + (i + 0.5) * step - p.z, sigma);
      }
      p.m = p.m * Math.max(1e-10, fit);
      sum += p.m;
    }
    starved = sum <= 1e-8;
  }
  for (const p of s.particles) p.m = starved ? 1 / n : p.m / sum;
  return starved;
}

function weighPoint(s: Swarm, obs: number, sigma: number): boolean {
  let sum = 0;
  for (const p of s.particles) {
    p.m = p.m * Math.max(1e-10, gauss(obs - p.z, sigma));
    sum += p.m;
  }
  const starved = sum <= 1e-8;
  for (const p of s.particles) p.m = starved ? 1 / s.particles.length : p.m / sum;
  return starved;
}

function evolve(s: Swarm, rng: Prng, scoutMin: number, scoutMax: number, starved: boolean): void {
  const count = s.particles.length;
  const um = 1 / count;
  let sq = 0;
  for (const p of s.particles) sq += p.m * p.m;
  let effective = sq > 0 ? 1 / sq : 0;
  if (starved) effective = 0;
  const rate = MUTATION_BASE * (1 + s.error * MUTATION_SCALE);
  const scoutChance = starved ? 1 : 0.05 + s.error * 0.2;
  if (effective < count / 2) {
    // Systematic resampling, then mutation; a few particles scout fresh ground.
    const fresh: Particle[] = [];
    let u = rng.uniform() * um;
    let cdf = s.particles[0].m;
    let idx = 0;
    for (let i = 0; i < count; i++) {
      while (u > cdf && idx < count - 1) {
        idx++;
        cdf += s.particles[idx].m;
      }
      const parent = s.particles[idx];
      let pn = clamp(parent.pn + rng.gaussian(MUTATION_WIDTH * rate), NOISE_FLOOR, NOISE_CEILING);
      let z: number;
      if (rng.uniform() < scoutChance) {
        z = clamp(rng.uniform() * (scoutMax - scoutMin) + scoutMin, -s.domain, s.domain);
        pn = BASE_NOISE;
      } else z = clamp(parent.z + rng.gaussian(pn), -s.domain, s.domain);
      fresh.push({ z, m: um, pn });
      u += um;
    }
    s.particles = fresh;
  } else
    for (const p of s.particles) {
      // Mutate in place so the filter never freezes.
      p.pn = clamp(p.pn + rng.gaussian(MUTATION_WIDTH * rate), NOISE_FLOOR, NOISE_CEILING);
      p.z = clamp(p.z + rng.gaussian(p.pn), -s.domain, s.domain);
    }
}

// ── Stats ────────────────────────────────────────────────────────────────────
interface Stats {
  avgRnge: number;
  avgSpread: number;
  offsetScale: number;
  confidence: number;
  trustCx: number;
  trustCc: number;
  ready: boolean;
}

const newStats = (): Stats => ({ avgRnge: NaN, avgSpread: NaN, offsetScale: 0.25, confidence: 1, trustCx: 0, trustCc: 1e-6, ready: false });

// ── Session ──────────────────────────────────────────────────────────────────
interface Session {
  open: number;
  high: number;
  low: number;
  vol: number;
  start: number;
  center: number;
  rawOffset: number;
  minZ: number;
  maxZ: number;
  bandwidth: number;
  live: number[];
  density: number[];
}

const newSession = (): Session => ({ open: NaN, high: NaN, low: NaN, vol: 0, start: 0, center: NaN, rawOffset: 0, minZ: NaN, maxZ: NaN, bandwidth: 0.25, live: new Array(BAYES_BINS).fill(0), density: new Array(BAYES_BINS).fill(0) });
const stepOf = (s: Session) => (s.maxZ - s.minZ) / s.live.length;

function sessionSpread(s: Session): number {
  const step = stepOf(s);
  const total = s.live.reduce((a, b) => a + b, 0);
  if (total <= 0) return step * 2;
  let mean = 0;
  for (let i = 0; i < s.live.length; i++) mean += (s.minZ + (i + 0.5) * step) * (s.live[i] / total);
  let v = 0;
  for (let i = 0; i < s.live.length; i++) {
    const d = s.minZ + (i + 0.5) * step - mean;
    v += d * d * (s.live[i] / total);
  }
  return Math.sqrt(v);
}

/** Total-variation distance between predicted and realised profile (0..1). */
function divergence(s: Session): number {
  const dt = s.density.reduce((a, b) => a + b, 0);
  const lt = s.live.reduce((a, b) => a + b, 0);
  if (!(dt > 0 && lt > 0)) return 0;
  let d = 0;
  for (let i = 0; i < s.live.length; i++) d += Math.abs(s.density[i] / dt - s.live[i] / lt);
  return d / 2;
}

function makeDensity(s: Session, shp: Swarm): void {
  const step = stepOf(s);
  for (let i = 0; i < s.density.length; i++) s.density[i] = swarmDensity(shp, s.minZ + (i + 0.5) * step, s.bandwidth);
}

// ── Engine ───────────────────────────────────────────────────────────────────
interface Engine {
  rng: Prng;
  stats: Stats;
  shp: Swarm;
  drift: Swarm;
  sesh: Session;
}

function cloneEngine(e: Engine): Engine {
  const sw = (s: Swarm): Swarm => ({ particles: s.particles.map((p) => ({ ...p })), domain: s.domain, error: s.error });
  return { rng: new Prng(e.rng.seed), stats: { ...e.stats }, shp: sw(e.shp), drift: sw(e.drift), sesh: { ...e.sesh, live: [...e.sesh.live], density: [...e.sesh.density] } };
}

const PARTICLES: Record<string, number> = { Fast: 100, Balanced: 500, Precision: 1000, Extra: 2000, Max: 4000 };
const H = 3_600_000;
const D = 24 * H;
function bucketOf(tf: string): (t: number) => number {
  if (tf === '1h') return (t) => Math.floor(t / H);
  if (tf === '4h') return (t) => Math.floor(t / (4 * H));
  if (tf === 'W') return (t) => Math.floor((t - 4 * D) / (7 * D)); // weeks start on Monday (1970-01-05)
  return (t) => Math.floor(t / D);
}

const OUT_KEYS = ['bullPct', 'bullLevel', 'bearLevel', 'poc'] as const;

interface Snapshot {
  key: string;
  at: number;
  engine: Engine;
  outs: Record<string, number[]>;
}
const snapshots = new Map<string, Snapshot>();

/** Runs the filter. Exported for tests. */
export function bayesSession(d: Ohlcv, p: { tf: string; quality: string }): SeriesOut {
  const n = d.close.length;
  const out: SeriesOut = {};
  for (const k of OUT_KEYS) out[k] = new Array(n).fill(NaN);
  if (!n) return out;
  // Stable start (moves in steps of 1 000 bars) so the cached snapshot survives new bars.
  const i0 = n > MAX_BARS ? Math.floor((n - MAX_BARS) / 1000) * 1000 : 0;
  const bucket = bucketOf(p.tf);
  let lastStart = i0;
  for (let i = n - 1; i > i0; i--)
    if (bucket(d.time[i]) !== bucket(d.time[i - 1])) {
      lastStart = i;
      break;
    }
  // Fingerprint of every finished bar before the current session.
  let fp = 0;
  for (let i = i0; i < lastStart; i++) fp = (fp * 31 + d.high[i] * 7 + d.low[i] * 13 + (d.volume[i] || 0) + d.time[i] / 1e6) % 1e12;
  const ckey = `${p.tf}|${p.quality}`;
  const key = `${i0}|${d.time[i0]}|${lastStart}|${d.time[lastStart]}|${fp}`;
  const count = PARTICLES[p.quality] ?? 500;
  const tick = Math.max(1e-12, Math.abs(d.close[n - 1]) * 1e-7);
  const unitOf = (s: Stats) => Math.max(tick, Number.isFinite(s.avgRnge) ? s.avgRnge : tick);

  let e: Engine;
  let from = i0;
  const snap = snapshots.get(ckey);
  if (snap && snap.key === key) {
    e = cloneEngine(snap.engine);
    from = snap.at;
    for (const k of OUT_KEYS) for (let i = i0; i < from; i++) out[k][i] = snap.outs[k][i];
  } else {
    const rng = new Prng();
    const stats = newStats();
    const shp = initSwarm(count, SHAPE_LIMIT, BASE_RNGE * 0.5, rng);
    const drift = initSwarm(count, DRIFT_LIMIT, 0, rng);
    e = { rng, stats, shp, drift, sesh: newSession() };
  }

  for (let i = from; i < n; i++) {
    if (i === lastStart && !(snap && snap.key === key && from === i)) {
      const outs: Record<string, number[]> = {};
      for (const k of OUT_KEYS) outs[k] = out[k].slice(0, i);
      snapshots.set(ckey, { key, at: i, engine: cloneEngine(e), outs });
    }
    const { stats, shp, drift, rng } = e;
    let s = e.sesh;
    const isNew = i === i0 || bucket(d.time[i]) !== bucket(d.time[i - 1]);
    if (isNew) {
      if (i !== i0 && s.vol > 0) {
        const unit = unitOf(stats);
        const trueOffset = ((s.high + s.low) / 2 - s.open) / unit;
        if (stats.ready) {
          const step = stepOf(s);
          let occupied = 0;
          for (const v of s.live) if (v > 0) occupied++;
          const noise = silverman(sessionSpread(s), Math.max(occupied, 1), step, 1.0);
          const shapeStarved = weighProfile(shp, s.live, s.minZ, step, noise);
          const driftStarved = weighPoint(drift, trueOffset, DRIFT_NOISE);
          shp.error = divergence(s);
          drift.error = clamp(Math.abs(s.rawOffset - trueOffset) / 2, 0, 1);
          const spread = sessionSpread(s);
          stats.avgSpread = Number.isFinite(stats.avgSpread) ? stats.avgSpread * (1 - DOMAIN_ALPHA) + spread * DOMAIN_ALPHA : spread;
          shp.domain = clamp(stats.avgSpread * DOMAIN_K, DOMAIN_LO, DOMAIN_HI);
          evolve(shp, rng, -shp.domain, shp.domain, shapeStarved);
          const scout = clamp(stats.offsetScale * 3, 0.1, DRIFT_LIMIT);
          evolve(drift, rng, -scout, scout, driftStarved);
        }
        // Stats update (error = the worse of the two forecasts).
        const error = Math.max(shp.error, drift.error);
        stats.trustCx = 0.8 * stats.trustCx + 0.2 * s.rawOffset * trueOffset;
        stats.trustCc = 0.8 * stats.trustCc + 0.2 * s.rawOffset * s.rawOffset;
        const rnge = s.high - s.low;
        if (!stats.ready) {
          stats.avgRnge = rnge;
          stats.ready = true;
        } else {
          const alpha = Math.max(0.05, error);
          stats.avgRnge = stats.avgRnge * (1 - alpha) + rnge * alpha;
          stats.offsetScale = stats.offsetScale * (1 - alpha) + Math.abs(trueOffset) * alpha;
        }
        stats.confidence = 1 - error;
      }
      const rawOffset = swarmMean(drift);
      const trust = clamp(stats.trustCx / Math.max(stats.trustCc, 1e-9), 0, 1);
      const center = stats.ready ? d.open[i] + trust * rawOffset * unitOf(stats) : d.open[i];
      s = e.sesh = { ...newSession(), open: d.open[i], high: d.high[i], low: d.low[i], start: i, center, rawOffset, minZ: -BASE_RNGE, maxZ: BASE_RNGE, bandwidth: s.bandwidth };
      if (stats.ready) {
        s.bandwidth = silverman(swarmSpread(shp), shp.particles.length, stepOf(s), 1.0);
        makeDensity(s, shp);
      }
    }
    s.high = Math.max(s.high, d.high[i]);
    s.low = Math.min(s.low, d.low[i]);
    s.vol += d.volume[i] || 0;
    if (!stats.ready) continue;
    rasterize(s, d, i, unitOf(stats), shp);
    writeOutputs(s, unitOf(stats), out, i);
  }

  const s = e.sesh;
  out._dens = [...s.density];
  out._live = [...s.live];
  out._meta = [s.minZ, s.maxZ, s.center, unitOf(e.stats), s.start, s.open, e.stats.confidence, e.stats.ready ? 1 : 0];
  return out;
}

/** Adds bar i's volume to the realised profile, growing the z-range (and re-binning) when price leaves it. */
function rasterize(s: Session, d: Ohlcv, i: number, unit: number, shp: Swarm): void {
  let step = stepOf(s);
  const zh = (d.high[i] - s.center) / unit;
  const zl = (d.low[i] - s.center) / unit;
  const pad = (zh - zl) * 0.1;
  let nmin = s.minZ;
  let nmax = s.maxZ;
  let resized = false;
  if (zh > nmax) {
    nmax = zh + pad;
    resized = true;
  }
  if (zl < nmin) {
    nmin = zl - pad;
    resized = true;
  }
  const count = s.live.length;
  if (resized) {
    const nstep = (nmax - nmin) / count;
    const fresh = new Array(count).fill(0);
    for (let k = 0; k < count; k++) {
      const mass = s.live[k];
      if (mass > 0) {
        const idx = clamp(Math.floor((s.minZ + (k + 0.5) * step - nmin) / nstep), 0, count - 1);
        fresh[idx] += mass;
      }
    }
    s.live = fresh;
    s.minZ = nmin;
    s.maxZ = nmax;
    step = nstep;
    makeDensity(s, shp);
  }
  const top = clamp(Math.floor((clamp(zh, s.minZ, s.maxZ) - s.minZ) / step), 0, count - 1);
  const bot = clamp(Math.floor((clamp(zl, s.minZ, s.maxZ) - s.minZ) / step), 0, count - 1);
  const amount = d.volume[i] || 0;
  if (amount > 0) {
    const a = Math.min(top, bot);
    const b = Math.max(top, bot);
    const share = amount / (b - a + 1);
    for (let k = a; k <= b; k++) s.live[k] += share;
  }
}

/** First bin whose centre is at or above the session open. */
export function splitBin(minZ: number, maxZ: number, bins: number, zOpen: number): number {
  const step = (maxZ - minZ) / bins;
  return clamp(Math.ceil((zOpen - minZ) / step - 0.5), 0, bins);
}

function writeOutputs(s: Session, unit: number, out: SeriesOut, i: number): void {
  const bins = s.density.length;
  const step = stepOf(s);
  const split = splitBin(s.minZ, s.maxZ, bins, (s.open - s.center) / unit);
  let bm = 0, bmo = 0, sm = 0, smo = 0, best = -1, poc = 0;
  for (let k = 0; k < bins; k++) {
    const m = s.density[k];
    const price = s.center + (s.minZ + (k + 0.5) * step) * unit;
    if (k >= split) (bm += m), (bmo += m * price);
    else (sm += m), (smo += m * price);
    if (m > best) (best = m), (poc = price);
  }
  const tot = bm + sm;
  out.bullPct[i] = tot > 0 ? (bm / tot) * 100 : NaN;
  out.bullLevel[i] = bm > 0 ? bmo / bm : NaN;
  out.bearLevel[i] = sm > 0 ? smo / sm : NaN;
  out.poc[i] = tot > 0 ? poc : NaN;
}

const sel = (id: string, label: string, options: string[], def: string) => ({ id, label, type: 'select' as const, default: def, options });
const bool = (id: string, label: string, def = true) => ({ id, label, type: 'bool' as const, default: def });
const int = (id: string, label: string, def: number, min: number, max: number) => ({ id, label, type: 'int' as const, default: def, min, max, step: 1 });

export const BAYES_SESSION: IndicatorDef = {
  id: 'iq_session_bayes',
  name: 'Session Bayesian Particle Filter (TradingIQ)',
  short: 'BPF',
  category: 'Volume',
  placement: 'overlay',
  draw: 'bayesSession',
  doc: 'Port of "IQ Session Bayesian Particle Filter" by Trading-IQ (MPL-2.0). A particle filter learns the volume-profile shape and the open-to-middle drift of past sessions and forecasts where the current session\'s volume will trade: heatmap behind price, predicted vs realised profile, bull / bear bias (share of predicted volume above / below the open), expected bull / bear levels and expected high-volume nodes (POC always shown). Needs volume; the session must be longer than the chart timeframe.',
  inputs: [
    sel('tf', 'Session timeframe', ['D', '4h', '1h', 'W'], 'D'),
    sel('quality', 'Prediction quality', ['Fast', 'Balanced', 'Precision', 'Extra', 'Max'], 'Balanced'),
    bool('showProfile', 'Show volume profile'),
    bool('showBias', 'Show bias badge'),
    bool('showLevels', 'Show expected levels'),
    bool('showHeatmap', 'Show session heatmap'),
    bool('showNodes', 'Show HVN lines'),
    { id: 'nodeTh', label: 'HVN threshold %', type: 'float', default: 5, min: 5, max: 100, step: 5 },
    int('width', 'Profile width (bars)', 30, 5, 200),
    int('offset', 'Profile offset (bars)', 2, 0, 100),
    int('badge', 'Info box width (bars)', 3, 2, 30),
    { id: 'transp', label: 'Profile transparency %', type: 'float', default: 60, min: 0, max: 100, step: 5 },
  ],
  outputs: [
    { id: 'bullPct', title: 'Bull bias %', kind: 'line', color: '#54AAEE', hidden: true },
    { id: 'bullLevel', title: 'Expected bull level', kind: 'step', color: '#54AAEE', width: 2 },
    { id: 'bearLevel', title: 'Expected bear level', kind: 'step', color: '#B051C8', width: 2 },
    { id: 'poc', title: 'Predicted POC', kind: 'step', color: '#A8BDCE', width: 1 },
  ],
  compute: (d: Ohlcv, p: Inputs) => bayesSession(d, { tf: String(p.tf ?? 'D'), quality: String(p.quality ?? 'Balanced') }),
};

registerIndicators([BAYES_SESSION]);
