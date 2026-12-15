/**
 * EARLY-PUMP RADAR: catches tokens whose live swap flow is accelerating, before the hourly candles show it.
 *
 * Pure core (tested): per-token rolling tapes of swaps and pool snapshots → features over 1m / 5m / 15m against a
 * baseline (the 15–60 min before) → an early-pump score 0–100 with reasons and a "first seen" time; an alerter with
 * a threshold, hysteresis and a per-token cooldown (de-duped).
 *   features: volume acceleration, buy-count spike, new unique buyers / min, buy/sell imbalance, price breakout out of a
 *   low-volatility range, liquidity added, bonding-curve progress velocity (pump.fun).
 *
 * Small live driver (`PumpRadar`): pump.fun token trades from PumpPortal's free socket (subscribeNewToken +
 * subscribeTokenTrade for the newest mints), plus GeckoTerminal trades polled round-robin for a capped set of
 * new / trending pools (GeckoTerminal ~30 req/min — already queued in api.getJson; the radar adds ≤ ~8/min), and
 * batched DexScreener lookups (30 tokens per call) for liquidity snapshots. Never trades. A score is a flow reading,
 * not a forecast: most fast starts fade.
 */
import type { Candle, TokenPair } from './parsers';
import { curveProgressFromVTokens, PUMPPORTAL_WS, type SocketLike } from './pumpfun';
import { atr } from './pumpModel';
import { peakAfter, type Series } from './pumpPredict';
import { rsi } from './scoring';

const MIN = 60_000;
const clamp = (x: number, a: number, b: number) => Math.max(a, Math.min(b, x));
const fin = (x: number) => Number.isFinite(x);
const r1 = (x: number) => Math.round(x * 10) / 10;

export interface RadarTrade {
  ts: number;
  kind: 'buy' | 'sell';
  usd: number;
  wallet: string;
  priceUsd: number;
  /** Tx id (de-dupe). */
  tx?: string;
  /** pump.fun bonding-curve progress 0..100 after this trade. */
  curve?: number;
}

export interface RadarSnap {
  ts: number;
  liquidityUsd: number;
  priceUsd?: number;
}

export interface TokenTape {
  key: string;
  chainId: string;
  address: string;
  pool?: string;
  symbol: string;
  firstSeen: number;
  trades: RadarTrade[];
  snaps: RadarSnap[];
  /** wallet → first buy time seen. */
  buyers: Map<string, number>;
  txs: Set<string>;
  source: 'pump.fun' | 'geckoterminal';
  pair?: TokenPair;
}

/** Tape memory: 60 min of trades, 90 min of snapshots. */
export const TAPE_MS = 60 * MIN;

export function newTape(t: { chainId: string; address: string; symbol?: string; pool?: string; source?: TokenTape['source'] }, now: number): TokenTape {
  return { key: `${t.chainId}:${t.address.toLowerCase()}`, chainId: t.chainId, address: t.address, pool: t.pool, symbol: t.symbol || t.address.slice(0, 6), firstSeen: now, trades: [], snaps: [], buyers: new Map(), txs: new Set(), source: t.source ?? 'geckoterminal' };
}

/** Add trades (de-duped by tx; kept sorted; trimmed to TAPE_MS). Returns how many were new. */
export function ingestTrades(tape: TokenTape, trades: readonly RadarTrade[], now: number): number {
  let added = 0;
  for (const t of trades) {
    if (!(t.ts > 0) || !fin(t.usd)) continue;
    if (t.tx) {
      if (tape.txs.has(t.tx)) continue;
      tape.txs.add(t.tx);
    }
    tape.trades.push(t);
    if (t.kind === 'buy' && t.wallet && !tape.buyers.has(t.wallet)) tape.buyers.set(t.wallet, t.ts);
    else if (t.kind === 'buy' && t.wallet && (tape.buyers.get(t.wallet) ?? Infinity) > t.ts) tape.buyers.set(t.wallet, t.ts);
    added++;
  }
  if (added) tape.trades.sort((a, b) => a.ts - b.ts);
  const cut = now - TAPE_MS;
  if (tape.trades.length && tape.trades[0].ts < cut) tape.trades = tape.trades.filter((t) => t.ts >= cut);
  if (tape.txs.size > 4000) tape.txs = new Set(tape.trades.map((t) => t.tx ?? '').filter(Boolean));
  return added;
}

export function ingestSnap(tape: TokenTape, s: RadarSnap, now: number): void {
  if (!(s.liquidityUsd >= 0)) return;
  tape.snaps.push(s);
  const cut = now - 90 * MIN;
  tape.snaps = tape.snaps.filter((x) => x.ts >= cut).slice(-120);
}

// ── Features ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface RadarFeatures {
  /** USD volume per minute in the last 5 min ÷ baseline per-minute volume (≥ 0). */
  volAccel: number;
  /** Buys per minute in the last 1 min ÷ baseline buys per minute. */
  buySpike: number;
  /** First-time buyer wallets per minute over the last 5 min. */
  newBuyersPerMin: number;
  /** (buy − sell) ÷ (buy + sell) USD, last 5 min, −1..1. */
  imbalance: number;
  /** Last price ÷ baseline high − 1 (percent); positive = broke out. */
  breakoutPct: number;
  /** Baseline (high − low) ÷ mid, percent: low = it was a tight range. */
  baseRangePct: number;
  /** Liquidity change over the last 15 min, percent (snapshots). */
  liqChangePct: number;
  /** Bonding-curve progress points per minute over the last 5 min (pump.fun). */
  curveVel: number;
  /** Activity counts. */
  trades5m: number;
  usd5m: number;
  usd15m: number;
  /** Minutes of baseline actually available. */
  baselineMin: number;
}

interface Win {
  usd: number;
  buyUsd: number;
  sellUsd: number;
  buys: number;
  n: number;
  hi: number;
  lo: number;
}
function windowOf(tr: readonly RadarTrade[], from: number, to: number): Win {
  const w: Win = { usd: 0, buyUsd: 0, sellUsd: 0, buys: 0, n: 0, hi: 0, lo: Infinity };
  for (const t of tr) {
    if (t.ts < from || t.ts >= to) continue;
    w.n++;
    w.usd += t.usd;
    if (t.kind === 'buy') {
      w.buys++;
      w.buyUsd += t.usd;
    } else w.sellUsd += t.usd;
    if (t.priceUsd > 0) {
      w.hi = Math.max(w.hi, t.priceUsd);
      w.lo = Math.min(w.lo, t.priceUsd);
    }
  }
  return w;
}

/** Baseline floors: a token with no baseline is compared with a slow "quiet token" instead of zero (no ÷0 spikes). */
export const FLOOR = { usdPerMin: 50, buysPerMin: 0.5 };

export function radarFeatures(tape: TokenTape, now: number): RadarFeatures {
  const tr = tape.trades;
  const w1 = windowOf(tr, now - MIN, now + 1);
  const w5 = windowOf(tr, now - 5 * MIN, now + 1);
  const w15 = windowOf(tr, now - 15 * MIN, now + 1);
  const bStart = Math.max(now - TAPE_MS, Math.min(tape.firstSeen, tr[0]?.ts ?? now));
  const bEnd = now - 5 * MIN;
  const baselineMin = Math.max(0, (bEnd - bStart) / MIN);
  const base = windowOf(tr, bStart, bEnd);
  const bMin = Math.max(1, baselineMin);
  const usdPerMinBase = Math.max(FLOOR.usdPerMin, base.usd / bMin);
  const buysPerMinBase = Math.max(FLOOR.buysPerMin, base.buys / bMin);
  let newBuyers = 0;
  for (const t0 of tape.buyers.values()) if (t0 >= now - 5 * MIN && t0 <= now) newBuyers++;
  const last = [...tr].reverse().find((t) => t.priceUsd > 0)?.priceUsd ?? 0;
  const baseRangePct = base.hi > 0 && fin(base.lo) ? ((base.hi - base.lo) / ((base.hi + base.lo) / 2)) * 100 : NaN;
  const breakoutPct = base.hi > 0 && last > 0 ? (last / base.hi - 1) * 100 : 0;
  const snaps = tape.snaps;
  const lastSnap = snaps[snaps.length - 1];
  const ref = [...snaps].reverse().find((s) => s.ts <= now - 12 * MIN) ?? snaps[0];
  const liqChangePct = lastSnap && ref && ref !== lastSnap && ref.liquidityUsd > 0 ? (lastSnap.liquidityUsd / ref.liquidityUsd - 1) * 100 : 0;
  const curves = tr.filter((t) => t.curve !== undefined && t.ts >= now - 5 * MIN);
  let curveVel = 0;
  if (curves.length >= 2) {
    const a = curves[0];
    const b = curves[curves.length - 1];
    const dm = Math.max(1, (b.ts - a.ts) / MIN);
    curveVel = ((b.curve as number) - (a.curve as number)) / dm;
  }
  return {
    volAccel: w5.usd / 5 / usdPerMinBase,
    buySpike: w1.buys / buysPerMinBase,
    newBuyersPerMin: newBuyers / 5,
    imbalance: w5.usd > 0 ? (w5.buyUsd - w5.sellUsd) / w5.usd : 0,
    breakoutPct,
    baseRangePct,
    liqChangePct,
    curveVel,
    trades5m: w5.n,
    usd5m: w5.usd,
    usd15m: w15.usd,
    baselineMin,
  };
}

// ── Score ───────────────────────────────────────────────────────────────────────────────────────────────────────

export interface RadarReason {
  label: string;
  pts: number;
  why: string;
}

export interface RadarScore {
  score: number;
  reasons: RadarReason[];
  /** Activity gate applied (too few trades / dollars to trust the ratios). */
  gated: boolean;
}

/** Minimum activity before ratios count: 8 trades and $1.5k in the last 5 min. */
export const ACTIVITY_GATE = { trades5m: 8, usd5m: 1500 };

/** Saturating 0..1 ramp between `a` (0) and `b` (1). */
const ramp = (x: number, a: number, b: number) => (fin(x) ? clamp((x - a) / (b - a), 0, 1) : 0);

/** Early-pump score 0–100 from radar features. Pure; transparent points with reasons. */
export function radarScore(f: RadarFeatures): RadarScore {
  const reasons: RadarReason[] = [];
  const add = (label: string, pts: number, why: string) => pts >= 1 && reasons.push({ label, pts: Math.round(pts), why });
  add('Volume accelerating', 22 * ramp(f.volAccel, 1.5, 6), `5-min volume ${r1(f.volAccel)}× the baseline pace.`);
  add('Buy-count spike', 14 * ramp(f.buySpike, 2, 8), `Buys in the last minute ${r1(f.buySpike)}× the baseline rate.`);
  add('New buyers', 16 * ramp(f.newBuyersPerMin, 1, 6), `${r1(f.newBuyersPerMin)} first-time buyer wallets per minute.`);
  add('Buyers dominate', 14 * ramp(f.imbalance, 0.15, 0.6), `Buy/sell imbalance ${Math.round(f.imbalance * 100)}% of 5-min volume.`);
  const tight = fin(f.baseRangePct) ? 1 - ramp(f.baseRangePct, 15, 60) : 0.5;
  add('Breakout from range', 14 * ramp(f.breakoutPct, 3, 25) * (0.4 + 0.6 * tight), `Price ${r1(f.breakoutPct)}% above the baseline high${fin(f.baseRangePct) ? ` (baseline range ${Math.round(f.baseRangePct)}%)` : ''}.`);
  add('Liquidity added', 8 * ramp(f.liqChangePct, 5, 40), `Liquidity ${f.liqChangePct >= 0 ? '+' : ''}${r1(f.liqChangePct)}% in ~15 min.`);
  add('Curve filling fast', 12 * ramp(f.curveVel, 0.5, 4), `Bonding curve +${r1(f.curveVel)} pts / min.`);
  let score = reasons.reduce((s, r) => s + r.pts, 0);
  const gated = f.trades5m < ACTIVITY_GATE.trades5m || f.usd5m < ACTIVITY_GATE.usd5m;
  if (gated) {
    const k = Math.min(f.trades5m / ACTIVITY_GATE.trades5m, f.usd5m / ACTIVITY_GATE.usd5m);
    score *= clamp(k, 0, 1) * 0.5;
  }
  // Selling into the move: knock points off (not a pump, a dump).
  if (f.imbalance < -0.3) {
    reasons.push({ label: 'Sellers dominate', pts: -15, why: `Sell-heavy flow (${Math.round(f.imbalance * 100)}%).` });
    score -= 15;
  }
  if (f.liqChangePct < -30) {
    reasons.push({ label: 'Liquidity pulled', pts: -40, why: `Liquidity ${r1(f.liqChangePct)}%: possible rug.` });
    score -= 40;
  }
  return { score: clamp(Math.round(score), 0, 100), reasons: reasons.sort((a, b) => b.pts - a.pts), gated };
}

/** Score a tape now (features + score). */
export const scoreTape = (tape: TokenTape, now: number) => {
  const f = radarFeatures(tape, now);
  return { features: f, ...radarScore(f) };
};

// ── Alerts: threshold, hysteresis, cooldown, de-dupe ───────────────────────────────────────────────────────────

export interface AlertCfg {
  threshold: number;
  /** Minimum time between two alerts for the same token. */
  cooldownMs: number;
  /** The score must fall this far below the threshold before the token can alert again. */
  rearm: number;
}
export const DEFAULT_ALERT: AlertCfg = { threshold: 65, cooldownMs: 30 * MIN, rearm: 15 };

export class RadarAlerter {
  private last = new Map<string, { at: number; armed: boolean }>();
  constructor(public cfg: AlertCfg = DEFAULT_ALERT) {}
  /** True exactly when an alert should fire for this token now. */
  check(key: string, score: number, now: number): boolean {
    const s = this.last.get(key);
    if (s && !s.armed && score <= this.cfg.threshold - this.cfg.rearm) s.armed = true;
    if (score < this.cfg.threshold) return false;
    if (s && (!s.armed || now - s.at < this.cfg.cooldownMs)) return false;
    this.last.set(key, { at: now, armed: false });
    if (this.last.size > 2000) this.last.delete(this.last.keys().next().value as string);
    return true;
  }
  reset(): void {
    this.last.clear();
  }
}

// ── pump.fun trade messages ─────────────────────────────────────────────────────────────────────────────────────

/** PumpPortal token-trade message → trade (USD via SOL price). undefined for anything else. */
export function parsePumpTrade(raw: unknown, solUsd: number, now = Date.now()): (RadarTrade & { mint: string; marketCapSol?: number }) | undefined {
  let v = raw;
  if (typeof raw === 'string') {
    try {
      v = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  const m = v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
  if (!m) return undefined;
  const tx = String(m.txType ?? '').toLowerCase();
  if (tx !== 'buy' && tx !== 'sell') return undefined;
  const mint = typeof m.mint === 'string' ? m.mint : '';
  const sol = Number(m.solAmount);
  if (!mint || !fin(sol)) return undefined;
  const mc = Number(m.marketCapSol);
  const vt = Number(m.vTokensInBondingCurve);
  return {
    mint,
    ts: now,
    kind: tx,
    usd: sol * (solUsd > 0 ? solUsd : 0),
    wallet: typeof m.traderPublicKey === 'string' ? m.traderPublicKey : '',
    priceUsd: fin(mc) && mc > 0 && solUsd > 0 ? (mc * solUsd) / 1e9 : 0,
    tx: typeof m.signature === 'string' ? m.signature : undefined,
    curve: fin(vt) ? curveProgressFromVTokens(vt) : undefined,
    marketCapSol: fin(mc) ? mc : undefined,
  };
}

// ── Live driver ─────────────────────────────────────────────────────────────────────────────────────────────────

export interface RadarRow {
  key: string;
  chainId: string;
  address: string;
  pool?: string;
  symbol: string;
  source: TokenTape['source'];
  firstSeen: number;
  score: number;
  reasons: RadarReason[];
  features: RadarFeatures;
  gated: boolean;
  priceUsd: number;
  pair?: TokenPair;
}

export interface RadarAlert {
  key: string;
  chainId: string;
  address: string;
  symbol: string;
  score: number;
  reasons: RadarReason[];
  at: number;
  firstSeen: number;
}

export interface RadarDeps {
  /** GeckoTerminal new + trending pools (cached by api.getJson). */
  pools: () => Promise<TokenPair[]>;
  /** Recent trades of one pool (GeckoTerminal). */
  trades: (chainId: string, pool: string, address: string) => Promise<RadarTrade[]>;
  /** DexScreener batched lookup (≤ 30 per call). */
  pairs: (refs: Array<{ chainId: string; address: string }>) => Promise<TokenPair[]>;
  openSocket?: (url: string) => SocketLike;
  solUsd?: () => Promise<number>;
  onAlert?: (a: RadarAlert) => void;
  onChange?: () => void;
  now?: () => number;
}

export interface RadarCfg {
  /** Max GeckoTerminal pools polled for trades. */
  maxPools: number;
  /** Max pump.fun mints subscribed to on the socket. */
  maxMints: number;
  /** ms between two GeckoTerminal trade polls (round-robin over the pools). */
  pollMs: number;
  /** ms between pool-list refreshes. */
  poolsMs: number;
  /** ms between DexScreener snapshot batches. */
  snapMs: number;
  pumpfun: boolean;
  alert: AlertCfg;
}
export const DEFAULT_RADAR: RadarCfg = { maxPools: 20, maxMints: 40, pollMs: 8_000, poolsMs: 2 * MIN, snapMs: 60_000, pumpfun: true, alert: DEFAULT_ALERT };

export class PumpRadar {
  readonly tapes = new Map<string, TokenTape>();
  readonly alerts: RadarAlert[] = [];
  readonly alerter: RadarAlerter;
  status = { pools: 0, mints: 0, socket: 'off' as 'off' | 'connecting' | 'live' | 'error', lastPoll: 0, error: '' };
  private timers: Array<ReturnType<typeof setInterval>> = [];
  private ws: SocketLike | undefined;
  private subscribed: string[] = [];
  private rr = 0;
  private sol = 0;
  private running = false;
  constructor(
    private readonly deps: RadarDeps,
    public cfg: RadarCfg = DEFAULT_RADAR,
  ) {
    this.alerter = new RadarAlerter(cfg.alert);
  }
  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
  get active(): boolean {
    return this.running;
  }
  start(): void {
    if (this.running) return;
    this.running = true;
    void this.refreshPools();
    this.timers.push(setInterval(() => void this.refreshPools(), this.cfg.poolsMs));
    this.timers.push(setInterval(() => void this.pollNext(), this.cfg.pollMs));
    this.timers.push(setInterval(() => void this.snapshots(), this.cfg.snapMs));
    this.timers.push(setInterval(() => this.evaluate(), 10_000));
    if (this.cfg.pumpfun && this.deps.openSocket) this.connect();
  }
  stop(): void {
    this.running = false;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      ws.onclose = ws.onerror = ws.onmessage = ws.onopen = null;
      try {
        ws.close();
      } catch {
        /* closed */
      }
    }
    this.status.socket = 'off';
    this.subscribed = [];
  }
  /** Add / refresh a token on the radar (also used by tests). */
  watch(t: { chainId: string; address: string; symbol?: string; pool?: string; source?: TokenTape['source']; pair?: TokenPair }): TokenTape {
    const key = `${t.chainId}:${t.address.toLowerCase()}`;
    let tape = this.tapes.get(key);
    if (!tape) {
      tape = newTape(t, this.now());
      this.tapes.set(key, tape);
    }
    if (t.pool && !tape.pool) tape.pool = t.pool;
    if (t.pair) tape.pair = t.pair;
    return tape;
  }
  private gtTapes(): TokenTape[] {
    return [...this.tapes.values()].filter((t) => t.source === 'geckoterminal' && t.pool);
  }
  async refreshPools(): Promise<void> {
    try {
      const pools = await this.deps.pools();
      // Busiest first by 5-min / 1-h transactions: those are where an early pump would show.
      const ranked = [...pools].sort((a, b) => b.buys.m5 + b.sells.m5 - (a.buys.m5 + a.sells.m5) || b.buys.h1 + b.sells.h1 - (a.buys.h1 + a.sells.h1));
      for (const p of ranked.slice(0, this.cfg.maxPools)) this.watch({ chainId: p.chainId, address: p.address, symbol: p.symbol, pool: p.pairAddress, pair: p });
      // Cap: drop the quietest GeckoTerminal tapes beyond maxPools.
      const gt = this.gtTapes();
      if (gt.length > this.cfg.maxPools) {
        const now = this.now();
        const keep = new Set(gt.sort((a, b) => scoreTape(b, now).score - scoreTape(a, now).score || b.firstSeen - a.firstSeen).slice(0, this.cfg.maxPools).map((t) => t.key));
        for (const t of gt) if (!keep.has(t.key)) this.tapes.delete(t.key);
      }
      this.status.pools = this.gtTapes().length;
      this.deps.onChange?.();
    } catch (e) {
      this.status.error = e instanceof Error ? e.message : String(e);
    }
  }
  async pollNext(): Promise<void> {
    const gt = this.gtTapes();
    if (!gt.length) return;
    const tape = gt[this.rr++ % gt.length];
    try {
      const tr = await this.deps.trades(tape.chainId, tape.pool as string, tape.address);
      ingestTrades(tape, tr, this.now());
      this.status.lastPoll = this.now();
    } catch (e) {
      this.status.error = e instanceof Error ? e.message : String(e);
    }
  }
  async snapshots(): Promise<void> {
    const list = [...this.tapes.values()].slice(0, 60);
    if (!list.length) return;
    try {
      const ps = await this.deps.pairs(list.map((t) => ({ chainId: t.chainId, address: t.address })));
      const now = this.now();
      for (const t of list) {
        const best = ps.filter((p) => p.chainId === t.chainId && p.address.toLowerCase() === t.address.toLowerCase()).sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0];
        if (!best) continue;
        t.pair = best;
        if (!t.pool) t.pool = best.pairAddress;
        ingestSnap(t, { ts: now, liquidityUsd: best.liquidityUsd, priceUsd: best.priceUsd }, now);
      }
    } catch {
      /* next round */
    }
  }
  /** Score everything; fire alerts. Returns rows ranked by score. */
  evaluate(): RadarRow[] {
    const now = this.now();
    const rows = this.rows(now);
    for (const r of rows) {
      if (!this.alerter.check(r.key, r.score, now)) continue;
      const a: RadarAlert = { key: r.key, chainId: r.chainId, address: r.address, symbol: r.symbol, score: r.score, reasons: r.reasons, at: now, firstSeen: r.firstSeen };
      this.alerts.unshift(a);
      this.alerts.length = Math.min(this.alerts.length, 100);
      this.deps.onAlert?.(a);
    }
    // Forget silent pump.fun tapes after an hour.
    for (const t of this.tapes.values()) if (t.source === 'pump.fun' && now - (t.trades[t.trades.length - 1]?.ts ?? t.firstSeen) > TAPE_MS) this.tapes.delete(t.key);
    this.deps.onChange?.();
    return rows;
  }
  rows(now = this.now()): RadarRow[] {
    return [...this.tapes.values()]
      .map((t) => {
        const s = scoreTape(t, now);
        const px = [...t.trades].reverse().find((x) => x.priceUsd > 0)?.priceUsd ?? t.pair?.priceUsd ?? 0;
        return { key: t.key, chainId: t.chainId, address: t.address, pool: t.pool, symbol: t.symbol, source: t.source, firstSeen: t.firstSeen, score: s.score, reasons: s.reasons, features: s.features, gated: s.gated, priceUsd: px, pair: t.pair };
      })
      .sort((a, b) => b.score - a.score || b.features.usd5m - a.features.usd5m);
  }
  /** Radar score for a token currently on the radar (undefined when not watched). For the predictor / pipeline. */
  scoreOf(chainId: string, address: string): number | undefined {
    const t = this.tapes.get(`${chainId}:${address.toLowerCase()}`);
    return t ? scoreTape(t, this.now()).score : undefined;
  }
  // pump.fun socket ------------------------------------------------------------------------------------------------
  private connect(): void {
    if (!this.running || !this.deps.openSocket) return;
    this.status.socket = 'connecting';
    void this.deps.solUsd?.().then((s) => (this.sol = s || this.sol), () => undefined);
    let ws: SocketLike;
    try {
      ws = this.deps.openSocket(PUMPPORTAL_WS);
    } catch {
      this.status.socket = 'error';
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.status.socket = 'live';
      ws.send(JSON.stringify({ method: 'subscribeNewToken' }));
      if (this.subscribed.length) ws.send(JSON.stringify({ method: 'subscribeTokenTrade', keys: this.subscribed }));
    };
    ws.onmessage = (ev) => this.handleSocket(ev.data);
    ws.onerror = () => {
      this.status.socket = 'error';
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.status.socket = 'error';
      if (this.running) setTimeout(() => this.connect(), 15_000);
    };
  }
  /** One socket message (exposed for tests). */
  handleSocket(raw: unknown): void {
    const now = this.now();
    let m: Record<string, unknown> | undefined;
    try {
      m = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!m || typeof m !== 'object') return;
    const tx = String(m.txType ?? '').toLowerCase();
    if (tx === 'create' && typeof m.mint === 'string') {
      const mint = m.mint;
      const tape = this.watch({ chainId: 'solana', address: mint, symbol: typeof m.symbol === 'string' ? m.symbol : '', source: 'pump.fun' });
      const t = parsePumpTrade({ ...m, txType: 'buy' }, this.sol, now);
      if (t && t.usd > 0) ingestTrades(tape, [t], now);
      this.subscribe(mint);
      return;
    }
    const t = parsePumpTrade(m, this.sol, now);
    if (!t) return;
    const tape = this.tapes.get(`solana:${t.mint.toLowerCase()}`);
    if (tape) ingestTrades(tape, [t], now);
  }
  private subscribe(mint: string): void {
    this.subscribed.push(mint);
    const ws = this.ws;
    if (this.subscribed.length > this.cfg.maxMints) {
      // Keep the hottest mints; drop the quietest one.
      const now = this.now();
      const ranked = this.subscribed.map((k) => ({ k, s: this.tapes.get(`solana:${k.toLowerCase()}`) })).sort((a, b) => (a.s ? scoreTape(a.s, now).score : -1) - (b.s ? scoreTape(b.s, now).score : -1) || (a.s?.firstSeen ?? 0) - (b.s?.firstSeen ?? 0));
      const drop = ranked[0].k;
      this.subscribed = this.subscribed.filter((k) => k !== drop);
      this.tapes.delete(`solana:${drop.toLowerCase()}`);
      ws?.send(JSON.stringify({ method: 'unsubscribeTokenTrade', keys: [drop] }));
    }
    ws?.send(JSON.stringify({ method: 'subscribeTokenTrade', keys: [mint] }));
    this.status.mints = this.subscribed.length;
  }
}

// ── Pump phase: pre-pump / early / mid / late / exhausted ──────────────────────────────────────────────────────

export type Phase = 'pre-pump' | 'early' | 'mid' | 'late' | 'exhausted' | 'none';

export interface PhaseCfg {
  /** Bars that form the base (consolidation box) before ignition. */
  baseBars: number;
  /** Max base range (high − low) ÷ mid, percent, to count as a consolidation. */
  baseMaxRangePct: number;
  /** Bars searched back for an ignition. */
  lookback: number;
  /** Ignition bar: close above the base high by ≥ this percent … */
  igniteBreakPct: number;
  /** … on volume ≥ this × the base's median volume. */
  igniteVolX: number;
  /** Early: move from the ignition open ≤ this (percent), ATR-scaled between the two bounds. */
  earlyMinPct: number;
  earlyMaxPct: number;
  /** Early: ignition no more than this many bars ago. */
  earlyMaxBars: number;
  /** Mid → late boundary, percent above the ignition open. */
  lateMovePct: number;
  /** RSI(14) at or above this = late (overbought). */
  rsiLate: number;
  /** Close ÷ VWAP since the base at or above this = late (far above fair value). */
  vwapLateX: number;
  /** Exhausted: peak move ≥ this percent, then … */
  exhaustMinPeakPct: number;
  /** … recent volume ≤ this × the post-ignition volume, with lower highs or a drop from the peak. */
  fadeVolX: number;
  exhaustDropPct: number;
}
export const DEFAULT_PHASE: PhaseCfg = { baseBars: 24, baseMaxRangePct: 45, lookback: 36, igniteBreakPct: 3, igniteVolX: 2.5, earlyMinPct: 25, earlyMaxPct: 35, earlyMaxBars: 6, lateMovePct: 100, rsiLate: 85, vwapLateX: 1.8, exhaustMinPeakPct: 50, fadeVolX: 0.5, exhaustDropPct: 25 };

export interface PhaseResult {
  phase: Phase;
  /** Percent above the ignition bar's open (no ignition: above the base high, can be negative). */
  movedPct: number;
  /** Percent above the base high. */
  fromBase: number;
  baseLo: number;
  baseHi: number;
  ignitionAt?: number;
  barsSinceIgnition?: number;
  /** (close − base high) ÷ ATR. */
  extAtr: number;
  rsi: number;
  /** Close ÷ VWAP over the base + move (NaN when no volume). */
  vwapX: number;
  reasons: string[];
}

const medianOf = (xs: number[]) => {
  const s = xs.filter(fin).sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[s.length >> 1] : (s[(s.length >> 1) - 1] + s[s.length >> 1]) / 2) : 0;
};
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const boxOf = (c: readonly Candle[], from: number, to: number) => {
  let hi = 0;
  let lo = Infinity;
  for (let k = Math.max(0, from); k <= to; k++) {
    hi = Math.max(hi, c[k].h);
    lo = Math.min(lo, c[k].l);
  }
  return { hi, lo, rangePct: hi > 0 && fin(lo) ? ((hi - lo) / ((hi + lo) / 2)) * 100 : Infinity };
};

/**
 * Where a token is in its move, from candles (any timeframe; bars ≤ now only) and optional live trades (buy share).
 * Pure and rule-based (no fitting), so its walk-forward hit rates are honest out-of-sample numbers.
 */
export function phase(candles: readonly Candle[], trades: readonly RadarTrade[] = [], now = Infinity, cfg: PhaseCfg = DEFAULT_PHASE): PhaseResult {
  const c = candles.filter((b) => b.t <= now);
  const n = c.length;
  const none = (why: string): PhaseResult => ({ phase: 'none', movedPct: 0, fromBase: 0, baseLo: 0, baseHi: 0, extAtr: 0, rsi: 50, vwapX: NaN, reasons: [why] });
  if (n < Math.min(20, cfg.baseBars) + 2) return none('Not enough bars to find a base.');
  const last = c[n - 1];
  const closes = c.slice(-80).map((b) => b.c);
  const r = rsi(closes, 14);
  const a = atr(c, 14, n - 1);
  // Ignition: earliest bar in the lookback that breaks out of a consolidation box on a volume spike and did not fail.
  let ig = -1;
  let box = { hi: 0, lo: 0, rangePct: Infinity };
  for (let k = Math.max(cfg.baseBars, n - cfg.lookback); k < n; k++) {
    const b = boxOf(c, k - cfg.baseBars, k - 1);
    if (b.rangePct > cfg.baseMaxRangePct) continue;
    const medV = medianOf(c.slice(k - cfg.baseBars, k).map((x) => x.v));
    if (!(c[k].c >= b.hi * (1 + cfg.igniteBreakPct / 100)) || !(c[k].v >= cfg.igniteVolX * Math.max(medV, 1e-9))) continue;
    // Failed breakout: a later close back inside the lower half of the box.
    let failed = false;
    for (let j = k + 1; j < n; j++) if (c[j].c < (b.hi + b.lo) / 2) failed = true;
    if (failed) continue;
    ig = k;
    box = b;
    break;
  }
  const reasons: string[] = [];
  if (ig < 0) box = boxOf(c, n - 1 - cfg.baseBars, n - 1);
  const baseHi = box.hi;
  const baseLo = box.lo;
  const ref = ig >= 0 ? c[ig].o : baseHi;
  const movedPct = ref > 0 ? (last.c / ref - 1) * 100 : 0;
  const fromBase = baseHi > 0 ? (last.c / baseHi - 1) * 100 : 0;
  const extAtr = fin(a) && a > 0 ? (last.c - baseHi) / a : 0;
  const vFrom = Math.max(0, (ig >= 0 ? ig : n) - cfg.baseBars);
  let pv = 0;
  let vv = 0;
  for (let k = vFrom; k < n; k++) {
    pv += ((c[k].h + c[k].l + c[k].c) / 3) * c[k].v;
    vv += c[k].v;
  }
  const vwap = vv > 0 ? pv / vv : NaN;
  const vwapX = fin(vwap) && vwap > 0 ? last.c / vwap : NaN;
  const out = (p: Phase, extra: Partial<PhaseResult> = {}): PhaseResult => ({ phase: p, movedPct, fromBase, baseLo, baseHi: baseHi, extAtr, rsi: r, vwapX, reasons, ...extra });

  if (ig < 0) {
    // No ignition: pre-pump when still near the base with accumulation signs.
    if (box.rangePct > cfg.baseMaxRangePct * 1.5) {
      reasons.push(`No base: last ${cfg.baseBars} bars range ${Math.round(box.rangePct)}%.`);
      return out(fromBase > 30 ? 'mid' : 'none');
    }
    const recent = c.slice(-6);
    const prior = c.slice(-cfg.baseBars, -6);
    let signs = 0;
    const upV = recent.filter((b) => b.c >= b.o).reduce((s, b) => s + b.v, 0);
    const totV = recent.reduce((s, b) => s + b.v, 0);
    if (totV > 0 && upV / totV > 0.6) {
      signs++;
      reasons.push(`Buying rising: ${Math.round((upV / totV) * 100)}% of recent volume on up bars.`);
    }
    const buys = trades.filter((t) => t.kind === 'buy').reduce((s, t) => s + t.usd, 0);
    const all = trades.reduce((s, t) => s + t.usd, 0);
    if (all > 0 && buys / all > 0.58) {
      signs++;
      reasons.push(`Live flow ${Math.round((buys / all) * 100)}% buys.`);
    }
    const vr = avg(prior.map((b) => b.v)) > 0 ? avg(recent.map((b) => b.v)) / avg(prior.map((b) => b.v)) : 1;
    if (vr > 1.3) {
      signs++;
      reasons.push(`Volume building: ${r1(vr)}× the base average.`);
    }
    const rr = boxOf(c, n - 6, n - 1).rangePct / Math.max(1e-9, box.rangePct);
    if (rr < 0.5) {
      signs++;
      reasons.push(`Range tightening: last 6 bars span ${Math.round(rr * 100)}% of the base range.`);
    }
    if (fromBase > -15 && signs >= 2) {
      reasons.unshift(`In the base (${Math.round(box.rangePct)}% box), no ignition yet.`);
      return out('pre-pump');
    }
    reasons.unshift(signs ? `In the base, only ${signs} accumulation sign(s).` : 'Quiet base, no accumulation signs.');
    return out('none');
  }

  const since = n - 1 - ig;
  let peak = 0;
  for (let k = ig; k < n; k++) peak = Math.max(peak, c[k].h);
  const peakMove = ref > 0 ? (peak / ref - 1) * 100 : 0;
  const dropFromPeak = peak > 0 ? (1 - last.c / peak) * 100 : 0;
  const postV = avg(c.slice(ig, Math.min(n, ig + 3)).map((b) => b.v));
  const recentV = avg(c.slice(-3).map((b) => b.v));
  const volRatio = postV > 0 ? recentV / postV : 1;
  const hs = c.slice(-4).map((b) => b.h);
  const lowerHighs = since >= 4 && hs.every((h, i) => i === 0 || h < hs[i - 1]);
  reasons.push(`Ignition ${since} bar(s) ago; ${movedPct >= 0 ? '+' : ''}${Math.round(movedPct)}% from its open (peak +${Math.round(peakMove)}%).`);

  if (peakMove >= cfg.exhaustMinPeakPct && volRatio <= cfg.fadeVolX && (lowerHighs || dropFromPeak >= cfg.exhaustDropPct)) {
    reasons.push(`Volume faded to ${r1(volRatio)}× the ignition volume${lowerHighs ? ', lower highs' : ''}${dropFromPeak >= cfg.exhaustDropPct ? `, ${Math.round(dropFromPeak)}% off the peak` : ''}: distribution.`);
    return out('exhausted', { ignitionAt: c[ig].t, barsSinceIgnition: since });
  }
  const lateWhy: string[] = [];
  if (movedPct > cfg.lateMovePct) lateWhy.push(`up ${Math.round(movedPct)}% (> ${cfg.lateMovePct}%)`);
  if (r >= cfg.rsiLate) lateWhy.push(`RSI ${Math.round(r)}`);
  if (vwapX >= cfg.vwapLateX) lateWhy.push(`${r1(vwapX)}× VWAP`);
  if (lateWhy.length) {
    reasons.push(`Late: ${lateWhy.join(', ')}.`);
    return out('late', { ignitionAt: c[ig].t, barsSinceIgnition: since });
  }
  const atrPct = fin(a) && last.c > 0 ? (a / last.c) * 100 : 0;
  const earlyMax = clamp(4 * atrPct, cfg.earlyMinPct, cfg.earlyMaxPct);
  if (movedPct <= earlyMax && since <= cfg.earlyMaxBars) {
    reasons.push(`Early: within ${r1(earlyMax)}% of the ignition (ATR-scaled), ${volRatio >= 1 ? `volume still rising (${r1(volRatio)}×)` : `volume ${r1(volRatio)}× the ignition bar's`}.`);
    return out('early', { ignitionAt: c[ig].t, barsSinceIgnition: since });
  }
  reasons.push(`Mid: ${Math.round(movedPct)}% in ${since} bars${volRatio >= 1 ? ', momentum still rising' : ''}.`);
  return out('mid', { ignitionAt: c[ig].t, barsSinceIgnition: since });
}

export const PHASE_LABEL: Record<Phase, string> = { 'pre-pump': 'Pre-pump', early: 'Early', mid: 'Mid — already moving', late: 'Late — don’t chase', exhausted: 'Exhausted', none: 'No setup' };
/** Sort key: pre-pump and early first. */
export const PHASE_RANK: Record<Phase, number> = { 'pre-pump': 0, early: 0, none: 1, mid: 2, late: 3, exhausted: 3 };
export const isEntryPhase = (p: Phase) => p === 'pre-pump' || p === 'early';

/** 1-minute (or `barMs`) candles from a radar tape's trades, for phase() on live tokens. */
export function tapeCandles(tape: Pick<TokenTape, 'trades'>, barMs = MIN): Candle[] {
  const out: Candle[] = [];
  for (const t of tape.trades) {
    if (!(t.priceUsd > 0)) continue;
    const bt = Math.floor(t.ts / barMs) * barMs;
    const b = out[out.length - 1];
    if (b && b.t === bt) {
      b.h = Math.max(b.h, t.priceUsd);
      b.l = Math.min(b.l, t.priceUsd);
      b.c = t.priceUsd;
      b.v += t.usd;
    } else out.push({ t: bt, o: b?.c ?? t.priceUsd, h: t.priceUsd, l: t.priceUsd, c: t.priceUsd, v: t.usd });
  }
  return out;
}
/** Phase config for 1-minute tape candles (≤ 60 bars). */
export const TAPE_PHASE: PhaseCfg = { ...DEFAULT_PHASE, baseBars: 15, lookback: 30, earlyMaxBars: 8 };

// ── Entry candidate: phase + prediction + radar ───────────────────────────────────────────────────────────────

export interface EntryCfg {
  /** Minimum P(≥2×) within the horizon. */
  minPump2x: number;
  /** Minimum radar score for an 'early' entry (pre-pump needs none: flow has not started). */
  minEarlyScore: number;
}
/** minPump2x: the 24 h model's OOS base rate is ~1.3% and its top decile hits ~7%, so 5% ≈ "top-decile-ish". */
export const DEFAULT_ENTRY: EntryCfg = { minPump2x: 0.05, minEarlyScore: 50 };

export interface EntryCandidate {
  ok: boolean;
  phase: Phase;
  pump2x: number;
  earlyScore: number;
  why: string[];
}

/** Gate for "high potential, not started or just started". Pure. Not a trade signal on its own; not advice. */
export function entryCandidate(i: { phase: Phase | PhaseResult; pump2x?: number; earlyScore?: number }, cfg: EntryCfg = DEFAULT_ENTRY): EntryCandidate {
  const ph = typeof i.phase === 'string' ? i.phase : i.phase.phase;
  const p2 = i.pump2x ?? NaN;
  const es = i.earlyScore ?? NaN;
  const why: string[] = [];
  let ok = true;
  if (!isEntryPhase(ph)) {
    ok = false;
    why.push(ph === 'none' ? 'No pre-pump or early setup.' : `Phase ${ph}: already moving — don't chase.`);
  } else why.push(`Phase ${ph}.`);
  if (!(p2 >= cfg.minPump2x)) {
    ok = false;
    why.push(fin(p2) ? `P(≥2×) ${(p2 * 100).toFixed(1)}% < ${(cfg.minPump2x * 100).toFixed(0)}%.` : 'No prediction.');
  } else why.push(`P(≥2×) ${(p2 * 100).toFixed(1)}% ≥ ${(cfg.minPump2x * 100).toFixed(0)}%.`);
  if (ph === 'early') {
    if (!(es >= cfg.minEarlyScore)) {
      ok = false;
      why.push(fin(es) ? `Radar ${Math.round(es)} < ${cfg.minEarlyScore}: flow not confirming.` : 'Not on the radar: flow unconfirmed.');
    } else why.push(`Radar ${Math.round(es)} ≥ ${cfg.minEarlyScore}.`);
  }
  return { ok, phase: ph, pump2x: p2, earlyScore: es, why };
}

// ── Phase study (walk-forward over history; no fitting, so every row is out of sample) ─────────────────────────

export interface PhaseStudyRow {
  phase: Phase;
  n: number;
  hit2: number;
  hit3: number;
  rate2: number;
  rate3: number;
}

/** At every `step`-th bar, classify the phase from bars ≤ t, then check ≥2× / ≥3× on bars > t within the horizon. */
export function phaseStudy(series: readonly Series[], o: { horizonH: number; step?: number; cfg?: PhaseCfg }): PhaseStudyRow[] {
  const acc = new Map<Phase, { n: number; h2: number; h3: number }>();
  const step = o.step ?? 3;
  for (const s of series) {
    const c = s.candles;
    for (let i = 30; i < c.length; i += step) {
      const pk = peakAfter(c, i, { horizonBars: o.horizonH });
      if (pk === undefined) break;
      const ph = phase(c.slice(Math.max(0, i - 90), i + 1), [], Infinity, o.cfg).phase;
      const a = acc.get(ph) ?? { n: 0, h2: 0, h3: 0 };
      a.n++;
      if (pk >= 2) a.h2++;
      if (pk >= 3) a.h3++;
      acc.set(ph, a);
    }
  }
  const order: Phase[] = ['pre-pump', 'early', 'mid', 'late', 'exhausted', 'none'];
  return order.filter((p) => acc.has(p)).map((p) => {
    const a = acc.get(p)!;
    return { phase: p, n: a.n, hit2: a.h2, hit3: a.h3, rate2: a.n ? a.h2 / a.n : NaN, rate3: a.n ? a.h3 / a.n : NaN };
  });
}
