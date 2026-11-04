/**
 * Kumo AI — forecasts where a market goes next and how far, using an NVIDIA-hosted language model that reads ONLY what
 * four of the app's panels measure for the chart's market: 💧 Liquidity Map (pools, this market's sweep / break
 * behaviour), 🔎 Liquidity scan (the WAIT / WATCH / PLAN verdict), ⚛ Quantum Flow (tape microstructure and its
 * self-learning next-bar models) and Top-down MTF (1D → chart timeframe). No raw candles, news or other indicators go
 * in; price and ATR are given only to size the levels. Pure functions only: the prompt, a strict parser and the scorer.
 *
 * A language model has no proven edge on markets. Every forecast is therefore recorded and scored against what
 * price actually did (target first, invalidation first, or neither within the horizon), and compared with the
 * random-walk chance of reaching the target before the invalidation (distance alone) — the panel shows both, so the
 * user sees whether the model adds anything on this market.
 */
import type { ExpBar } from '../indicators/expansion';
import type { MarketAnalysis, VsChance } from '../indicators/liquidityBehaviour';
import type { TfRead, TopDown } from '../indicators/mtf';

export type KumoDir = 'up' | 'down' | 'range';

export interface KumoForecast {
  dir: KumoDir;
  /** Price expected to be reached (up / down); for range, the top of the expected range. */
  target: number;
  /** Price that proves the forecast wrong (up / down); for range, the bottom of the expected range. */
  invalidation: number;
  /** Candles of the chart timeframe the move should take. */
  horizonBars: number;
  /** Model's own confidence 0–1 (not calibrated — see the track record). */
  confidence: number;
  /** Intermediate levels on the way (≤ 3). */
  path: Array<{ price: number; label: string }>;
  reasons: string[];
  risks: string[];
  summary: string;
}

/** What the ⚛ Quantum Flow panel shows for the last closed bar (src/ui/quantumFlowMount.ts snapshot()). NaN = not measured. */
export interface KumoFlow {
  /** Bars measured from the tape (0 = only the candle forecast is ready). */
  bars: number;
  /** Prints in the last closed bar. */
  trades: number;
  /** Q-Expansion: chance the next bar moves more than usual, and its live record on this market. */
  pBig: number;
  bigHits: number;
  bigCalls: number;
  /** Q-Prob: chance the next bar closes higher, and its live record (no edge in the study). */
  pUp: number;
  hits: number;
  calls: number;
  /** Candle-only expansion forecast (ready from history on any market) and its record. */
  candlePBig: number;
  candleHits: number;
  candleCalls: number;
  vpinPct: number;
  lambdaBp: number;
  entropy: number;
  persistence: number;
  /** Buy − sell volume of the bar. */
  delta: number;
  runsZ: number;
  benford: number;
  roundShare: number;
  burst: number;
  efficiency: number;
  vacuum: number;
  /** Microprice offset in half-spreads (+ = up-tick pressure). */
  microOffset: number;
  imb1: number;
  imb5: number;
  cascade: number;
  /** Flow → next-return information (bits) and whether flow continues (+1) or reverses (−1). */
  mi: number;
  miSign: number;
}

export interface KumoContext {
  symbol: string;
  tfLabel: string;
  tfMs: number;
  /** Closed candles, oldest first (only the last close and ATR are sent, to size the levels). */
  bars: readonly ExpBar[];
  /** 💧 Liquidity Map analysis — also carries the 🔎 Liquidity scan verdict (analysis.action). */
  analysis?: MarketAnalysis;
  /** ⚛ Quantum Flow readings. */
  flow?: KumoFlow;
  /** Top-down MTF timeframe reads, highest first. */
  reads?: readonly TfRead[];
  top?: TopDown;
  fmt?: (p: number) => string;
}

/** Which of the four panels had data for a forecast (shown on the card so the user knows what Kumo read). */
export function kumoSources(ctx: Pick<KumoContext, 'analysis' | 'flow' | 'reads'>): Array<{ name: string; ok: boolean }> {
  return [
    { name: 'Liquidity Map', ok: !!ctx.analysis },
    { name: 'Liquidity scan', ok: !!ctx.analysis },
    { name: 'TM Quantum Flow', ok: !!ctx.flow },
    { name: 'Top-down MTF', ok: !!ctx.reads?.length },
  ];
}

/** Average true range over the last n closed candles. */
export function atrOf(bars: readonly ExpBar[], n = 14): number {
  const s = bars.slice(-(n + 1));
  let sum = 0;
  let k = 0;
  for (let i = 1; i < s.length; i++) {
    const tr = Math.max(s[i].h - s[i].l, Math.abs(s[i].h - s[i - 1].c), Math.abs(s[i].l - s[i - 1].c));
    if (Number.isFinite(tr)) {
      sum += tr;
      k++;
    }
  }
  return k ? sum / k : NaN;
}

export const KUMO_SYSTEM = `You are Kumo, a disciplined market analyst inside a trading platform.
You receive the readings of exactly four panels for ONE market: (1) Top-down MTF — trend and structure per timeframe;
(2) Liquidity Map — resting-stop pools and how this market behaved after sweeps and breaks, each next to chance;
(3) Liquidity scan — the rule-based WAIT / WATCH / PLAN verdict; (4) TM Quantum Flow — trade-tape microstructure and
self-learning next-bar models with their live hit rates. Base every reason ONLY on these four panels and name the panel
it comes from; do not invent news, candles or other indicators. TM Quantum Flow measured the SIZE of the next move, not its
direction: use it for how far / how soon, and use Q-Prob for direction only if its live hit rate is 55 % or better.
Trust a behaviour only where it beats chance. Decide where price most likely goes next on the given chart timeframe and
how far, or say "range" when the panels do not agree on a direction. Targets should be realistic: usually the next
liquidity pool or swing level, within a few ATR. The invalidation must be on the other side of the current price.
Prefer "range" over a weak guess.
Answer with ONLY one JSON object, no markdown, in exactly this shape:
{"dir":"up|down|range","target":number,"invalidation":number,"horizonBars":integer,"confidence":number 0-1,
"path":[{"price":number,"label":string}],"reasons":[string],"risks":[string],"summary":string}
For "range": target = top of the range, invalidation = bottom of the range.
Keep reasons to at most 5 short items, risks to at most 3, summary to one or two sentences.`;

const vsText = (v: VsChance): string =>
  v.n ? `${((v.hits / v.n) * 100).toFixed(0)} % of ${v.n} cases (distance alone predicts ${((v.chanceSum / v.n) * 100).toFixed(0)} %)` : 'no cases';

const num = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : 'n/a');
const share = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(0)} %` : 'n/a');
const record = (h: number, c: number) => (c ? `live ${((h / c) * 100).toFixed(0)} % right of ${c} calls` : 'still learning');

/** Builds the user message: the four panels' readings for the market only, nothing about the user or their account. */
export function buildKumoPrompt(ctx: KumoContext): string {
  const f = ctx.fmt ?? ((p: number) => String(+p.toPrecision(8)));
  const bars = ctx.bars;
  const last = bars[bars.length - 1];
  const atr = atrOf(bars);
  const lines: string[] = [];
  lines.push(`Market: ${ctx.symbol} · chart timeframe ${ctx.tfLabel}`);
  lines.push(`Last close: ${f(last.c)} · ATR(14): ${f(atr)} (${((atr / last.c) * 100).toFixed(3)} %) — for sizing levels only`);

  lines.push('', '1. Top-down MTF (highest first):');
  if (ctx.reads?.length) {
    for (const r of ctx.reads) {
      lines.push(
        `- ${r.tf}: trend ${r.trend} (score ${r.score.toFixed(2)}), structure ${r.structure}, RSI ${r.rsi.toFixed(0)}, ` +
          `EMA20 ${f(r.ema20)}, EMA50 ${f(r.ema50)}` +
          (r.swingHigh !== undefined && r.swingLow !== undefined ? `, swing range ${f(r.swingLow)} – ${f(r.swingHigh)}` : '') +
          (r.bos ? `, last break of structure ${r.bos.dir > 0 ? 'up' : 'down'} at ${f(r.bos.level)} ${r.bos.barsAgo} candles ago` : ''),
      );
    }
    if (ctx.top) lines.push(`Top-down bias: ${ctx.top.bias}, alignment ${(ctx.top.alignment * 100).toFixed(0)} %${ctx.top.fullyAligned ? ' (all timeframes agree)' : ''}`);
  } else lines.push('- not available on this feed');

  const a = ctx.analysis;
  lines.push('', '2. Liquidity Map:');
  if (a) {
    const pools = a.engine.pools.filter((p) => Number.isFinite(p.price));
    const above = pools.filter((p) => p.price > a.price).sort((x, y) => x.price - y.price).slice(0, 3);
    const below = pools.filter((p) => p.price < a.price).sort((x, y) => y.price - x.price).slice(0, 3);
    const pl = (p: (typeof pools)[number]) => `${f(p.price)} (${p.kind}, strength ${p.strength.toFixed(1)}, ${atr > 0 ? ((p.price - a.price) / atr).toFixed(1) : '?'} ATR)`;
    lines.push(`- pools above: ${above.length ? above.map(pl).join('; ') : 'none known'}`);
    lines.push(`- pools below: ${below.length ? below.map(pl).join('; ') : 'none known'}`);
    if (a.pUp !== undefined) lines.push(`- measured chance the upper pool is reached first: ${(a.pUp * 100).toFixed(0)} %`);
    const b = a.behaviour;
    lines.push(`- this market's history (${b.bars} candles): nearer pool reached first ${vsText(b.toward)}`);
    lines.push(`- after a sweep, continued to the next same-side pool: ${vsText(b.sweep)}`);
    lines.push(`- after a break, continued to the next same-side pool: ${vsText(b.break)}`);
    if (a.htf) lines.push(`- higher-timeframe trend (12× chart timeframe): ${a.htf > 0 ? 'up' : 'down'}`);

    const x = a.action;
    lines.push('', `3. Liquidity scan verdict: ${x.kind.toUpperCase()} — ${x.headline}`);
    if (x.dir) lines.push(`- side: ${x.dir > 0 ? 'long' : 'short'}${x.stage ? ` (${x.stage})` : ''}`);
    const lv = [x.entry !== undefined ? `entry ${f(x.entry)}` : '', x.stop !== undefined ? `stop ${f(x.stop)}` : '', x.target !== undefined ? `target ${f(x.target)}` : '', x.opp !== undefined ? `trigger pool ${f(x.opp)}` : '', x.rr !== undefined ? `R:R ${x.rr.toFixed(1)}` : ''].filter(Boolean);
    if (lv.length) lines.push(`- levels: ${lv.join(', ')}`);
    for (const st of x.steps.slice(0, 4)) lines.push(`- ${st}`);
  } else {
    lines.push('- not available (fewer than 150 closed candles)');
    lines.push('', '3. Liquidity scan verdict: not available');
  }

  const q = ctx.flow;
  lines.push('', '4. TM Quantum Flow (last closed bar):');
  if (q) {
    lines.push(`- candle forecast: ${share(q.candlePBig)} chance the next bar moves more than usual (${record(q.candleHits, q.candleCalls)})`);
    if (q.bars) {
      lines.push(`- Q-Expansion: ${share(q.pBig)} chance the next bar moves more than usual (${record(q.bigHits, q.bigCalls)})`);
      lines.push(`- Q-Prob: ${share(q.pUp)} chance the next bar closes higher (${record(q.hits, q.calls)}; no directional edge in the study)`);
      lines.push(`- tape (${q.trades} prints, ${q.bars} bars measured): flow ${q.delta >= 0 ? 'buying' : 'selling'} (delta ${+q.delta.toPrecision(4)}), VPIN percentile ${share(q.vpinPct)}, Kyle λ ${num(q.lambdaBp, 3)} bp, entropy ${num(q.entropy)}, persistence ${num(q.persistence, 3)}, runs z ${num(q.runsZ)}`);
      lines.push(`- Benford anomaly ${num(q.benford, 3)}, round-lot share ${share(q.roundShare)}, burst ${num(q.burst)}, flow efficiency ${num(q.efficiency)} (≤ 0 with strong flow = absorption)`);
      lines.push(`- book: liquidity vacuum ${num(q.vacuum)} (+ asks thinned), microprice offset ${num(q.microOffset)}, imbalance top-1 / top-5 ${num(q.imb1)} / ${num(q.imb5)}; liquidation-cascade risk ${share(q.cascade)}`);
      lines.push(`- flow → next return: ${Number.isFinite(q.mi) ? `${(q.mi * 1000).toFixed(1)} mbit` : 'n/a'}${q.miSign > 0 ? ' (continuation)' : q.miSign < 0 ? ' (reversal)' : ''}`);
    } else lines.push('- tape models still collecting (no closed bar measured yet)');
  } else lines.push('- not available');

  lines.push('', 'Give your forecast as the JSON object.');
  return lines.join('\n');
}

const str = (x: unknown, max: number): string => (typeof x === 'string' ? x.trim().slice(0, max) : '');
const strs = (x: unknown, n: number): string[] => (Array.isArray(x) ? x.map((s) => str(s, 200)).filter(Boolean).slice(0, n) : []);

/**
 * Extracts and validates the model's JSON. Rejects answers that are internally inconsistent (target on the wrong
 * side, invalidation on the same side, absurd distances) instead of drawing them.
 */
export function parseKumo(text: string, price: number, atr: number): { ok: true; forecast: KumoForecast } | { ok: false; error: string } {
  const s = String(text ?? '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return { ok: false, error: 'The model did not return a JSON forecast.' };
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(s.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return { ok: false, error: 'The model returned malformed JSON.' };
  }
  const dir = String(j.dir ?? '').toLowerCase() as KumoDir;
  if (dir !== 'up' && dir !== 'down' && dir !== 'range') return { ok: false, error: `Unknown direction "${String(j.dir)}".` };
  const target = Number(j.target);
  const invalidation = Number(j.invalidation);
  if (!(target > 0) || !(invalidation > 0)) return { ok: false, error: 'Target and invalidation must be prices.' };
  if (dir === 'up' && !(target > price && invalidation < price)) return { ok: false, error: 'Up forecast needs its target above and invalidation below the price.' };
  if (dir === 'down' && !(target < price && invalidation > price)) return { ok: false, error: 'Down forecast needs its target below and invalidation above the price.' };
  if (dir === 'range' && !(target > price && invalidation < price)) return { ok: false, error: 'Range forecast needs its top above and bottom below the price.' };
  if (atr > 0 && (Math.abs(target - price) > 25 * atr || Math.abs(invalidation - price) > 25 * atr)) return { ok: false, error: 'Levels more than 25 ATR away — not a usable forecast.' };
  const hb = Math.round(Number(j.horizonBars));
  const horizonBars = Number.isFinite(hb) ? Math.min(200, Math.max(1, hb)) : 20;
  const c = Number(j.confidence);
  const confidence = Number.isFinite(c) ? Math.min(1, Math.max(0, c > 1 ? c / 100 : c)) : 0.5;
  const path = (Array.isArray(j.path) ? (j.path as Array<Record<string, unknown>>) : [])
    .map((p) => ({ price: Number(p?.price), label: str(p?.label, 60) }))
    .filter((p) => p.price > 0 && !(atr > 0 && Math.abs(p.price - price) > 25 * atr))
    .slice(0, 3);
  return { ok: true, forecast: { dir, target, invalidation, horizonBars, confidence, path, reasons: strs(j.reasons, 5), risks: strs(j.risks, 3), summary: str(j.summary, 400) } };
}

export type KumoOutcome = 'target' | 'invalidated' | 'expired';

export interface KumoRecord {
  id: string;
  symbol: string;
  kind: string;
  tfMs: number;
  /** Open time of the last closed candle the forecast was made on. */
  at: number;
  price: number;
  dir: KumoDir;
  target: number;
  invalidation: number;
  horizonBars: number;
  confidence: number;
  model: string;
  outcome?: KumoOutcome;
  /** For expired up / down forecasts: did price end on the forecast side of the start price? */
  rightSide?: boolean;
  resolvedAt?: number;
}

/**
 * Scores a forecast with the candles that closed after it. Up / down: target reached first = 'target', invalidation
 * first = 'invalidated' (a candle touching both counts as invalidated — the conservative reading). Range: 'target'
 * when neither edge breaks within the horizon. Returns undefined while the forecast is still open.
 */
export function scoreKumo(r: KumoRecord, bars: readonly ExpBar[]): Pick<KumoRecord, 'outcome' | 'rightSide' | 'resolvedAt'> | undefined {
  let n = 0;
  for (const b of bars) {
    if (b.t <= r.at) continue;
    n++;
    if (r.dir === 'range') {
      if (b.h > r.target || b.l < r.invalidation) return { outcome: 'invalidated', resolvedAt: b.t };
    } else {
      const up = r.dir === 'up';
      if (up ? b.l <= r.invalidation : b.h >= r.invalidation) return { outcome: 'invalidated', resolvedAt: b.t };
      if (up ? b.h >= r.target : b.l <= r.target) return { outcome: 'target', resolvedAt: b.t };
    }
    if (n >= r.horizonBars) {
      if (r.dir === 'range') return { outcome: 'target', resolvedAt: b.t };
      return { outcome: 'expired', rightSide: r.dir === 'up' ? b.c > r.price : b.c < r.price, resolvedAt: b.t };
    }
  }
  return undefined;
}

/** Random-walk chance of reaching the target before the invalidation: distance to stop ÷ total distance. */
export function baselineChance(r: Pick<KumoRecord, 'dir' | 'price' | 'target' | 'invalidation'>): number | undefined {
  if (r.dir === 'range') return undefined;
  const t = Math.abs(r.target - r.price);
  const s = Math.abs(r.invalidation - r.price);
  return t + s > 0 ? s / (t + s) : undefined;
}

export interface KumoStats {
  resolved: number;
  open: number;
  /** Up / down forecasts that resolved by target or invalidation. */
  decided: number;
  hits: number;
  hitRate?: number;
  /** Mean random-walk chance of the same forecasts (what distance alone predicts). */
  baseline?: number;
  /** (hits − Σ chance) ÷ standard error: ≥ 2 on ≥ 30 forecasts suggests the model beats distance alone here. */
  z?: number;
  expired: number;
  rangeOk: number;
  rangeN: number;
}

export function kumoStats(recs: readonly KumoRecord[]): KumoStats {
  let decided = 0;
  let hits = 0;
  let base = 0;
  let varSum = 0;
  let expired = 0;
  let rangeOk = 0;
  let rangeN = 0;
  let resolved = 0;
  for (const r of recs) {
    if (!r.outcome) continue;
    resolved++;
    if (r.dir === 'range') {
      rangeN++;
      if (r.outcome === 'target') rangeOk++;
      continue;
    }
    if (r.outcome === 'expired') {
      expired++;
      continue;
    }
    const p = baselineChance(r) ?? 0.5;
    decided++;
    base += p;
    varSum += p * (1 - p);
    if (r.outcome === 'target') hits++;
  }
  return {
    resolved,
    open: recs.length - resolved,
    decided,
    hits,
    hitRate: decided ? hits / decided : undefined,
    baseline: decided ? base / decided : undefined,
    z: varSum > 0 ? (hits - base) / Math.sqrt(varSum) : undefined,
    expired,
    rangeOk,
    rangeN,
  };
}
