/**
 * Key Levels in the Market: price-action support / resistance zones. Pure and DOM-free; drawn by
 * src/ui/keyLevelsMount.ts.
 *
 * A. Zones from confirmed swings (fractal `pivot` bars each side, used only `pivot` bars late): a swing high or low
 *    joins the nearest live zone whose band is within ½ × zoneAtr × ATR of it (if the zone stays narrower than
 *    maxZoneAtr × ATR), otherwise it starts a new zone of zoneAtr × ATR around the swing. Overlapping zones merge.
 *    Higher-timeframe swings (bars grouped × htfMult, pivot htfPivot, only on completed HTF bars) mark a zone HTF;
 *    the same swing is never counted twice (members are keyed by the bar of the extreme).
 * B. Interactions, decided on each bar's CLOSE against the zones known before it:
 *    - reject: support (price above) wicked into and closed back above the zone (resistance mirrored). A reject within
 *      retestBars of a break in the same direction is a retest instead (the zone flipped: support ↔ resistance); a
 *      held retest counts as a flip.
 *    - break: a close beyond the far side by more than breakAtr × ATR; the zone stays, with its role flipped.
 *    Each reject / retest is followed: "held" if price moves reactAtr × ATR away before closing through the zone
 *    within reactBars, "failed" if it closes through first, "faded" if neither.
 *    Zones with no swing or interaction for maxAge bars are dropped.
 * C. Score = 10 × swings + 6 × held rejects + 2 × undecided / faded rejects − 4 × failed rejects + 8 × flips +
 *    12 × HTF swings + 8 × confluences (PDH/PDL, opens… passed as `refs`) + 8 if the swings came on above-average
 *    volume + 5 if both highs and lows formed there, × a recency factor (1 → 0.5 as the last interaction ages to
 *    maxAge). Strength 1–5 stars: the absolute scale, capped by the score relative to the strongest live zone.
 * Non-repainting: every event is known on the close of the bar it is stamped on and uses no later bar. Scores and roles
 * describe the zones as of the last bar.
 */

export interface KlBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** Volume (optional; used for the volume bonus). */
  v?: number;
}

export interface KeyLevelsParams {
  /** Fractal length each side. */
  pivot: number;
  atrLen: number;
  /** Zone thickness and merge distance, × ATR. */
  zoneAtr: number;
  /** A zone wider than this (× ATR) stops absorbing swings. */
  maxZoneAtr: number;
  /** Higher-timeframe multiple (bars grouped by time × this); 0 or 1 = off. */
  htfMult: number;
  htfPivot: number;
  /** Swings + rejects a zone needs to be shown. */
  minTouches: number;
  /** A close beyond the zone by more than this (× ATR) breaks it. */
  breakAtr: number;
  /** A reject within this many bars of a break, on the breakout side, is a retest (flip). */
  retestBars: number;
  /** A reaction "held" when price moves this far (× ATR) away from the zone. */
  reactAtr: number;
  reactBars: number;
  /** Bars without a swing or interaction before a zone is dropped. */
  maxAge: number;
  /** Strongest zones shown above / below the price. */
  maxAbove: number;
  maxBelow: number;
  /** Price tick; 0 = inferred. */
  tick: number;
}

export const KEY_LEVELS_DEFAULTS: KeyLevelsParams = {
  pivot: 5,
  atrLen: 14,
  zoneAtr: 0.5,
  maxZoneAtr: 1.5,
  htfMult: 4,
  htfPivot: 3,
  minTouches: 2,
  breakAtr: 0.1,
  retestBars: 30,
  reactAtr: 1,
  reactBars: 50,
  maxAge: 1500,
  maxAbove: 4,
  maxBelow: 4,
  tick: 0,
};

export type KlRole = 'support' | 'resistance';
export type KlEventKind = 'reject' | 'break' | 'retest';
export type KlOutcome = 'held' | 'failed' | 'faded';

export interface KeyZone {
  id: number;
  top: number;
  bottom: number;
  /** Mean of the member swing prices. */
  mid: number;
  /** First swing bar (the zone is drawn from here). */
  i0: number;
  /** Bar the zone became known (first swing confirmed). */
  iConf: number;
  /** Swings in the zone (distinct extremes). */
  touches: number;
  highs: number;
  lows: number;
  /** Higher-timeframe swings in the zone. */
  htf: number;
  rejects: number;
  breaks: number;
  /** Breaks followed by a held retest (support ↔ resistance). */
  flips: number;
  held: number;
  failed: number;
  /** Last swing / interaction bar. */
  lastI: number;
  /** Mean relative volume of the member swings (1 = average; NaN = no volume). */
  volRel: number;
  /** Confluent reference levels (PDH, Week open…). */
  refs: string[];
  /** Role as of the last bar. */
  role: KlRole;
  score: number;
  /** 1–5. */
  strength: number;
  /** Bar the zone was dropped (too old / merged); undefined = live. */
  dead?: number;
}

export interface KlEvent {
  i: number;
  zone: number;
  kind: KlEventKind;
  /** +1 bullish (bounce up from support, break up), −1 bearish. */
  dir: 1 | -1;
  /** The zone edge it reacted at / broke. */
  price: number;
  /** For reject / retest: what followed (undefined = still running). */
  outcome?: KlOutcome;
  iOutcome?: number;
}

export interface KeyLevelsResult {
  zones: KeyZone[];
  /** Live zones that pass minTouches, strongest first. */
  live: KeyZone[];
  /** Ids drawn: the strongest maxAbove above and maxBelow below the last close. */
  shown: number[];
  events: KlEvent[];
  tick: number;
  atr: number;
  stats: { zones: number; rejects: number; held: number; failed: number; heldPct: number; breaks: number; retests: number; retestsHeld: number };
}

export interface KlRef {
  label: string;
  price: number;
}

/** Wilder ATR; the first atrLen − 1 values are the running mean of the true range. */
export function klAtr(bars: readonly KlBar[], n: number): number[] {
  const out: number[] = [];
  let a = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const tr = i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c));
    a = i < n ? (a * i + tr) / (i + 1) : (a * (n - 1) + tr) / n;
    out.push(a);
  }
  return out;
}

/** Smallest price step seen (rounded), for display decimals. */
export function klInferTick(bars: readonly KlBar[]): number {
  let best = Infinity;
  const vals: number[] = [];
  for (const b of bars.slice(-400)) vals.push(b.o, b.h, b.l, b.c);
  vals.sort((x, y) => x - y);
  for (let i = 1; i < vals.length; i++) {
    const d = vals[i] - vals[i - 1];
    if (d > 1e-9 && d < best) best = d;
  }
  if (!Number.isFinite(best)) return 0.01;
  const p = Math.pow(10, Math.floor(Math.log10(best) + 1e-9));
  return Math.round(best / p) * p;
}

export function klDecimals(tick: number): number {
  if (!(tick > 0)) return 2;
  return Math.max(0, Math.min(8, Math.ceil(-Math.log10(tick) - 1e-9)));
}

export function klStrength(score: number): number {
  return score >= 80 ? 5 : score >= 55 ? 4 : score >= 35 ? 3 : score >= 20 ? 2 : 1;
}

/** 1–5 by the share of the strongest zone's score (≥ 85 % → 5, ≥ 65 % → 4, ≥ 45 % → 3, ≥ 25 % → 2). */
export function klRelStrength(score: number, best: number): number {
  const f = best > 0 ? score / best : 0;
  return f >= 0.85 ? 5 : f >= 0.65 ? 4 : f >= 0.45 ? 3 : f >= 0.25 ? 2 : 1;
}

export interface KlSwing {
  /** Bar of the extreme (dedupe key). */
  at: number;
  /** Confirmation bar. */
  conf: number;
  price: number;
  kind: 'high' | 'low';
  htf: boolean;
}

/** Fractal swings, plus HTF swings mapped back to the bar of their extreme and confirmed at their HTF bar's end. */
export function klSwings(bars: readonly KlBar[], params: Partial<KeyLevelsParams> = {}): KlSwing[] {
  const p: KeyLevelsParams = { ...KEY_LEVELS_DEFAULTS, ...params };
  const n = bars.length;
  const out: KlSwing[] = [];
  const k = Math.max(1, Math.floor(p.pivot));
  for (let i = k; i + k < n; i++) {
    let hi = true;
    let lo = true;
    for (let j = i - k; j <= i + k && (hi || lo); j++) {
      if (j === i) continue;
      if (j < i ? bars[j].h >= bars[i].h : bars[j].h > bars[i].h) hi = false;
      if (j < i ? bars[j].l <= bars[i].l : bars[j].l < bars[i].l) lo = false;
    }
    if (hi) out.push({ at: i, conf: i + k, price: bars[i].h, kind: 'high', htf: false });
    if (lo) out.push({ at: i, conf: i + k, price: bars[i].l, kind: 'low', htf: false });
  }
  const m = Math.floor(p.htfMult);
  if (m > 1 && n > 2) {
    const diffs: number[] = [];
    for (let i = Math.max(1, n - 200); i < n; i++) diffs.push(bars[i].t - bars[i - 1].t);
    diffs.sort((a, b) => a - b);
    const ms = diffs[Math.floor(diffs.length / 2)] * m;
    if (ms > 0) {
      const G: Array<{ hi: number; lo: number; iHi: number; iLo: number; last: number }> = [];
      let key = NaN;
      for (let i = 0; i < n; i++) {
        const b = bars[i];
        const kk = Math.floor(b.t / ms);
        const g = G[G.length - 1];
        if (kk !== key || !g) {
          key = kk;
          G.push({ hi: b.h, lo: b.l, iHi: i, iLo: i, last: i });
        } else {
          if (b.h > g.hi) {
            g.hi = b.h;
            g.iHi = i;
          }
          if (b.l < g.lo) {
            g.lo = b.l;
            g.iLo = i;
          }
          g.last = i;
        }
      }
      // The last group may still be forming: it never confirms a swing.
      const done = G.length - 1;
      const q = Math.max(1, Math.floor(p.htfPivot));
      for (let j = q; j + q < done; j++) {
        let hi = true;
        let lo = true;
        for (let x = j - q; x <= j + q; x++) {
          if (x === j) continue;
          if (x < j ? G[x].hi >= G[j].hi : G[x].hi > G[j].hi) hi = false;
          if (x < j ? G[x].lo <= G[j].lo : G[x].lo < G[j].lo) lo = false;
        }
        const conf = G[j + q].last;
        if (hi) out.push({ at: G[j].iHi, conf, price: G[j].hi, kind: 'high', htf: true });
        if (lo) out.push({ at: G[j].iLo, conf, price: G[j].lo, kind: 'low', htf: true });
      }
    }
  }
  out.sort((a, b) => a.conf - b.conf || (a.htf === b.htf ? a.at - b.at : a.htf ? 1 : -1));
  return out;
}

interface Work extends KeyZone {
  members: number[];
  memberAt: Set<number>;
  vols: number[];
  /** +1 price above (support), −1 below (resistance). */
  side: 1 | -1;
  brokeAt: number;
  brokeDir: 1 | -1;
  lastRej: number;
}

export function runKeyLevels(bars: readonly KlBar[], params: Partial<KeyLevelsParams> = {}, refs: readonly KlRef[] = []): KeyLevelsResult {
  const p: KeyLevelsParams = { ...KEY_LEVELS_DEFAULTS, ...params };
  const n = bars.length;
  const tick = p.tick > 0 ? p.tick : klInferTick(bars);
  const empty: KeyLevelsResult = {
    zones: [],
    live: [],
    shown: [],
    events: [],
    tick,
    atr: NaN,
    stats: { zones: 0, rejects: 0, held: 0, failed: 0, heldPct: 0, breaks: 0, retests: 0, retestsHeld: 0 },
  };
  if (n < 3) return empty;
  const A = klAtr(bars, Math.max(1, Math.floor(p.atrLen)));
  const hasVol = bars.some((b) => (b.v ?? 0) > 0);
  const relVol = (i: number) => {
    if (!hasVol) return NaN;
    let s = 0;
    let c = 0;
    for (let j = Math.max(0, i - 20); j < i; j++) {
      s += bars[j].v ?? 0;
      c++;
    }
    const avg = c ? s / c : 0;
    return avg > 0 ? (bars[i].v ?? 0) / avg : NaN;
  };
  const swings = klSwings(bars, p);
  const zones: Work[] = [];
  const events: KlEvent[] = [];
  const open: Array<{ ev: KlEvent; z: Work }> = [];
  let nextId = 1;
  let si = 0;

  const recentre = (z: Work) => {
    z.mid = z.members.reduce((s, x) => s + x, 0) / z.members.length;
  };
  const absorb = (into: Work, from: Work, i: number) => {
    // A swing extreme only ever joins one zone, so the members never overlap.
    into.members.push(...from.members);
    for (const a of from.memberAt) into.memberAt.add(a);
    into.vols.push(...from.vols);
    into.top = Math.max(into.top, from.top);
    into.bottom = Math.min(into.bottom, from.bottom);
    into.i0 = Math.min(into.i0, from.i0);
    into.iConf = Math.min(into.iConf, from.iConf);
    into.touches += from.touches;
    into.highs += from.highs;
    into.lows += from.lows;
    into.htf += from.htf;
    into.rejects += from.rejects;
    into.breaks += from.breaks;
    into.flips += from.flips;
    into.held += from.held;
    into.failed += from.failed;
    into.lastI = Math.max(into.lastI, from.lastI);
    into.lastRej = Math.max(into.lastRej, from.lastRej);
    recentre(into);
    from.dead = i;
    for (const ev of events) if (ev.zone === from.id) ev.zone = into.id;
    for (const o of open) if (o.z === from) o.z = into;
  };

  const addSwing = (s: KlSwing, i: number) => {
    const a = A[i] > 0 ? A[i] : bars[i].h - bars[i].l || tick;
    const half = (p.zoneAtr * a) / 2;
    let best: Work | undefined;
    let bestD = Infinity;
    for (const z of zones) {
      if (z.dead !== undefined) continue;
      const d = s.price > z.top ? s.price - z.top : s.price < z.bottom ? z.bottom - s.price : 0;
      if (d <= half && d < bestD) {
        const w = Math.max(z.top, s.price) - Math.min(z.bottom, s.price);
        if (w <= p.maxZoneAtr * a) {
          best = z;
          bestD = d;
        }
      }
    }
    const vr = relVol(s.at);
    if (!best) {
      const c = bars[i].c;
      best = {
        id: nextId++,
        top: s.price + half,
        bottom: s.price - half,
        mid: s.price,
        i0: s.at,
        iConf: i,
        touches: 0,
        highs: 0,
        lows: 0,
        htf: 0,
        rejects: 0,
        breaks: 0,
        flips: 0,
        held: 0,
        failed: 0,
        lastI: i,
        volRel: NaN,
        refs: [],
        role: c >= s.price ? 'support' : 'resistance',
        score: 0,
        strength: 1,
        members: [],
        memberAt: new Set(),
        vols: [],
        side: c >= s.price ? 1 : -1,
        brokeAt: -1,
        brokeDir: 1,
        lastRej: -1e9,
      };
      zones.push(best);
    }
    const z = best;
    // The same extreme seen on both timeframes (or twice) counts once; ±1 bar tolerates ties.
    const seen = z.memberAt.has(s.at) || z.memberAt.has(s.at - 1) || z.memberAt.has(s.at + 1);
    if (!seen) {
      z.members.push(s.price);
      z.memberAt.add(s.at);
      z.touches++;
      if (s.kind === 'high') z.highs++;
      else z.lows++;
      if (Number.isFinite(vr)) z.vols.push(vr);
    }
    if (s.htf) z.htf++;
    z.i0 = Math.min(z.i0, s.at);
    z.lastI = i;
    z.top = Math.max(z.top, s.price);
    z.bottom = Math.min(z.bottom, s.price);
    recentre(z);
    // Overlapping zones merge into the older one.
    let cur = z;
    for (;;) {
      const o = zones.find((x) => x !== cur && x.dead === undefined && x.bottom <= cur.top && x.top >= cur.bottom);
      if (!o) break;
      if (o.id < cur.id) {
        absorb(o, cur, i);
        cur = o;
      } else absorb(cur, o, i);
    }
  };

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const a = A[i] > 0 ? A[i] : b.h - b.l || tick;
    const buf = p.breakAtr * a;

    // Follow open reactions (from the bar after the event).
    for (let k = open.length - 1; k >= 0; k--) {
      const { ev, z } = open[k];
      if (i <= ev.i) continue;
      const moved = ev.dir === 1 ? b.h - ev.price : ev.price - b.l;
      const through = ev.dir === 1 ? b.c < z.bottom - buf : b.c > z.top + buf;
      let out: KlOutcome | undefined;
      if (through) out = 'failed';
      else if (moved >= p.reactAtr * a) out = 'held';
      else if (i - ev.i >= p.reactBars) out = 'faded';
      if (!out) continue;
      ev.outcome = out;
      ev.iOutcome = i;
      if (out === 'held') {
        z.held++;
        if (ev.kind === 'retest') z.flips++;
      } else if (out === 'failed') z.failed++;
      open.splice(k, 1);
    }

    // Interactions with the zones known before this bar.
    for (const z of zones) {
      if (z.dead !== undefined || z.iConf >= i) continue;
      if (z.side === 1) {
        if (b.c < z.bottom - buf) {
          z.side = -1;
          z.breaks++;
          z.brokeAt = i;
          z.brokeDir = -1;
          z.lastI = i;
          events.push({ i, zone: z.id, kind: 'break', dir: -1, price: z.bottom });
        } else if (b.l <= z.top && b.c > z.top && i - z.lastRej > p.pivot) {
          const retest = z.brokeAt >= 0 && z.brokeDir === 1 && i - z.brokeAt <= p.retestBars;
          const ev: KlEvent = { i, zone: z.id, kind: retest ? 'retest' : 'reject', dir: 1, price: z.top };
          events.push(ev);
          open.push({ ev, z });
          z.rejects++;
          z.lastRej = i;
          z.lastI = i;
          if (retest) z.brokeAt = -1;
        }
      } else {
        if (b.c > z.top + buf) {
          z.side = 1;
          z.breaks++;
          z.brokeAt = i;
          z.brokeDir = 1;
          z.lastI = i;
          events.push({ i, zone: z.id, kind: 'break', dir: 1, price: z.top });
        } else if (b.h >= z.bottom && b.c < z.bottom && i - z.lastRej > p.pivot) {
          const retest = z.brokeAt >= 0 && z.brokeDir === -1 && i - z.brokeAt <= p.retestBars;
          const ev: KlEvent = { i, zone: z.id, kind: retest ? 'retest' : 'reject', dir: -1, price: z.bottom };
          events.push(ev);
          open.push({ ev, z });
          z.rejects++;
          z.lastRej = i;
          z.lastI = i;
          if (retest) z.brokeAt = -1;
        }
      }
    }

    // Swings confirmed on this bar.
    while (si < swings.length && swings[si].conf <= i) {
      if (swings[si].conf === i) addSwing(swings[si], i);
      si++;
    }

    // Drop stale zones.
    for (const z of zones) if (z.dead === undefined && i - z.lastI > p.maxAge) z.dead = i;
  }

  // Score as of the last bar.
  const L = n - 1;
  const last = bars[L].c;
  const aL = A[L] > 0 ? A[L] : tick;
  for (const z of zones) {
    z.volRel = z.vols.length ? z.vols.reduce((s, x) => s + x, 0) / z.vols.length : NaN;
    const pad = 0.25 * p.zoneAtr * aL;
    z.refs = refs.filter((r) => Number.isFinite(r.price) && r.price >= z.bottom - pad && r.price <= z.top + pad).map((r) => r.label);
    z.role = last > z.top ? 'support' : last < z.bottom ? 'resistance' : z.side === 1 ? 'support' : 'resistance';
    const recency = 1 - 0.5 * Math.min(1, (L - z.lastI) / Math.max(1, p.maxAge));
    const raw =
      10 * z.touches +
      6 * z.held +
      2 * (z.rejects - z.held - z.failed) -
      4 * z.failed +
      8 * z.flips +
      12 * z.htf +
      8 * z.refs.length +
      (z.volRel > 1.2 ? 8 : 0) +
      (z.highs > 0 && z.lows > 0 ? 5 : 0);
    z.score = Math.max(0, Math.round(raw * recency));
  }
  // Stars: the absolute scale, capped by the score relative to the strongest live zone (so a choppy market full of
  // heavily-tested zones still ranks them).
  const best = Math.max(1, ...zones.filter((z) => z.dead === undefined).map((z) => z.score));
  for (const z of zones) z.strength = Math.min(klStrength(z.score), klRelStrength(z.score, best));

  const out: KeyZone[] = zones.map((z) => ({
    id: z.id,
    top: z.top,
    bottom: z.bottom,
    mid: z.mid,
    i0: z.i0,
    iConf: z.iConf,
    touches: z.touches,
    highs: z.highs,
    lows: z.lows,
    htf: z.htf,
    rejects: z.rejects,
    breaks: z.breaks,
    flips: z.flips,
    held: z.held,
    failed: z.failed,
    lastI: z.lastI,
    volRel: z.volRel,
    refs: [...z.refs],
    role: z.role,
    score: z.score,
    strength: z.strength,
    ...(z.dead !== undefined ? { dead: z.dead } : {}),
  }));
  const live = out.filter((z) => z.dead === undefined && z.touches + z.rejects >= p.minTouches).sort((x, y) => y.score - x.score || y.lastI - x.lastI);
  const above = live.filter((z) => z.mid > last).slice(0, Math.max(0, Math.floor(p.maxAbove)));
  const below = live.filter((z) => z.mid <= last).slice(0, Math.max(0, Math.floor(p.maxBelow)));
  const reacts = events.filter((e) => e.kind !== 'break');
  const held = reacts.filter((e) => e.outcome === 'held').length;
  const failed = reacts.filter((e) => e.outcome === 'failed').length;
  const decided = reacts.filter((e) => e.outcome !== undefined).length;
  const retests = events.filter((e) => e.kind === 'retest');
  return {
    zones: out,
    live,
    shown: [...above, ...below].map((z) => z.id),
    events,
    tick,
    atr: A[L],
    stats: {
      zones: live.length,
      rejects: reacts.length,
      held,
      failed,
      heldPct: decided ? (held / decided) * 100 : 0,
      breaks: events.filter((e) => e.kind === 'break').length,
      retests: retests.length,
      retestsHeld: retests.filter((e) => e.outcome === 'held').length,
    },
  };
}

export type KeyLevelsAlert = 'KL_REJECT' | 'KL_BREAK' | 'KL_RETEST';

/** Webhook / MT5 JSON payload of an event (signals only; nothing is traded). */
export function keyLevelsAlertJson(ev: KlEvent, z: KeyZone | undefined, tick: number, symbol: string, tf: string, ts: number): string {
  const d = klDecimals(tick);
  const kind: KeyLevelsAlert = ev.kind === 'break' ? 'KL_BREAK' : ev.kind === 'retest' ? 'KL_RETEST' : 'KL_REJECT';
  return JSON.stringify({
    event: kind,
    symbol,
    tf,
    time: new Date(ts).toISOString(),
    dir: ev.dir === 1 ? 'up' : 'down',
    level: +ev.price.toFixed(d),
    ...(z ? { zoneTop: +z.top.toFixed(d), zoneBottom: +z.bottom.toFixed(d), touches: z.touches, strength: z.strength, htf: z.htf > 0, refs: z.refs } : {}),
  });
}
