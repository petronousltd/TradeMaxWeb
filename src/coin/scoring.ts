/**
 * The Coin tab's screening maths: technicals from OHLCV (EMA trend, RSI, drawdown, volatility), and four transparent
 * scores, each a list of signed parts with the reason, so the UI can show exactly why:
 *  - Safety (0–100) with hard FAIL gates (honeypot, failed sell simulation, sell tax > 20%, unrenounced owner who can
 *    mint / blacklist / freeze / edit balances …): any gate → never in a "safe" list.
 *  - Momentum (0–100): turnover, buy / sell imbalance, multi-window price change, liquidity depth, activity, trend.
 *  - Social presence (0–100): website, X, Telegram, Discord, age.
 *  - Hold (0–100): age, liquidity depth, FDV / liquidity, steadier growth, socials, holders.
 * `shortlists` ranks safe tokens into short-term trade and longer-hold candidates.
 * Screening scores, not financial advice. Pure, no I/O.
 */
import type { CodeReport } from './contractScan';
import type { Candle, Security, TokenPair } from './parsers';

export interface Part {
  label: string;
  /** Points added (+) or taken (−). */
  pts: number;
  why: string;
}

export type Verdict = 'safe' | 'caution' | 'danger' | 'honeypot' | 'unknown';

export interface SafetyResult {
  score: number;
  verdict: Verdict;
  gates: string[];
  parts: Part[];
}

export interface Technicals {
  bars: number;
  last: number;
  ema20: number;
  ema50: number;
  rsi: number;
  /** Drop from the highest high in the window, percent (0 = at the high). */
  ddPct: number;
  /** Std-dev of bar log returns, percent. */
  volPct: number;
  /** Return over the window, percent. */
  retPct: number;
  trend: 'up' | 'down' | 'flat';
}

const clamp = (x: number, a: number, b: number) => Math.max(a, Math.min(b, x));
const r1 = (x: number) => Math.round(x * 10) / 10;

// ── Technicals ─────────────────────────────────────────────────────────────

export function ema(values: readonly number[], n: number): number[] {
  const k = 2 / (n + 1);
  const out: number[] = [];
  let e = NaN;
  for (const v of values) {
    e = Number.isNaN(e) ? v : v * k + e * (1 - k);
    out.push(e);
  }
  return out;
}

/** Wilder RSI of the last bar (50 when there is not enough data). */
export function rsi(closes: readonly number[], n = 14): number {
  if (closes.length <= n) return 50;
  let g = 0;
  let l = 0;
  for (let i = 1; i <= n; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) g += d;
    else l -= d;
  }
  g /= n;
  l /= n;
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    g = (g * (n - 1) + Math.max(0, d)) / n;
    l = (l * (n - 1) + Math.max(0, -d)) / n;
  }
  if (l === 0) return g === 0 ? 50 : 100;
  return 100 - 100 / (1 + g / l);
}

export function technicals(candles: readonly Candle[]): Technicals | undefined {
  if (candles.length < 5) return undefined;
  const c = candles.map((x) => x.c);
  const last = c[c.length - 1];
  const e20 = ema(c, 20);
  const e50 = ema(c, 50);
  const hi = Math.max(...candles.map((x) => x.h));
  const rets: number[] = [];
  for (let i = 1; i < c.length; i++) if (c[i - 1] > 0 && c[i] > 0) rets.push(Math.log(c[i] / c[i - 1]));
  const mu = rets.reduce((s, x) => s + x, 0) / Math.max(1, rets.length);
  const sd = Math.sqrt(rets.reduce((s, x) => s + (x - mu) ** 2, 0) / Math.max(1, rets.length - 1));
  const a20 = e20[e20.length - 1];
  const a50 = e50[e50.length - 1];
  const slope = e20.length > 5 ? (a20 - e20[e20.length - 6]) / e20[e20.length - 6] : 0;
  const trend: Technicals['trend'] = last > a20 && a20 >= a50 && slope > 0 ? 'up' : last < a20 && a20 <= a50 && slope < 0 ? 'down' : 'flat';
  return {
    bars: candles.length,
    last,
    ema20: a20,
    ema50: a50,
    rsi: rsi(c),
    ddPct: hi > 0 ? ((hi - last) / hi) * 100 : 0,
    volPct: sd * 100,
    retPct: c[0] > 0 ? (last / c[0] - 1) * 100 : 0,
    trend,
  };
}

/** Five-point price path (24h, 6h, 1h, 5m ago, now) rebuilt from the window changes — the table sparkline. */
export function pathFromChanges(p: Pick<TokenPair, 'priceUsd' | 'chg'>): number[] {
  const now = p.priceUsd;
  if (!(now > 0)) return [];
  const back = (pct: number) => (pct > -100 ? now / (1 + pct / 100) : now);
  return [back(p.chg.h24), back(p.chg.h6), back(p.chg.h1), back(p.chg.m5), now];
}

export const ageDays = (p: Pick<TokenPair, 'createdAt'>, now = Date.now()) => (p.createdAt > 0 ? Math.max(0, (now - p.createdAt) / 86_400_000) : NaN);

// ── Safety ─────────────────────────────────────────────────────────────────

export interface SafetyInput {
  pair: TokenPair;
  sec?: Security;
  code?: CodeReport;
  /** Chain is EVM (open-source matters). */
  evm?: boolean;
}

export function safetyScore({ pair, sec, code, evm }: SafetyInput): SafetyResult {
  const parts: Part[] = [];
  const gates: string[] = [];
  const add = (label: string, pts: number, why: string) => parts.push({ label, pts, why });
  const gate = (why: string) => gates.push(why);
  let honeypot = false;

  if (!sec || !sec.sources.length) {
    add('No security data', -50, 'No security provider covered this token (or the scan has not run yet).');
  } else {
    const live = sec.ownerRenounced !== true; // owner (or authority) still in control
    if (sec.isHoneypot) {
      honeypot = true;
      gate('Flagged as a honeypot');
    }
    if (sec.simulationOk === false) gate('Buy / sell simulation failed');
    if (sec.cannotSell) gate('Cannot sell (all) tokens');
    if (sec.cannotBuy) add('Cannot buy', -20, 'Buying is blocked right now.');
    const st = sec.sellTax ?? 0;
    const bt = sec.buyTax ?? 0;
    if (st > 20) gate(`Sell tax ${r1(st)}% (> 20%)`);
    if (bt > 20) add('High buy tax', -25, `Buy tax ${r1(bt)}%.`);
    if (st + bt > 0) add('Taxes', -clamp(Math.round(st + bt), 0, 30), `Buy ${r1(bt)}% · sell ${r1(st)}%.`);
    // Missing data is not safe data: an unanswered field costs points instead of counting as 0 / clean.
    if (evm && sec.sellTax === undefined && sec.simulationOk !== true) add('Sell tax unknown', -10, 'No provider measured the sell tax and no buy / sell simulation ran.');
    if (pair.chainId === 'solana' && sec.mintable === undefined && sec.freezeAuthority === undefined) add('Authorities unknown', -15, 'No provider reported the mint / freeze authority.');
    if (sec.mintable && live) gate('Owner / mint authority can mint new supply');
    if (sec.blacklist && live) gate('Owner can blacklist wallets');
    if (sec.freezeAuthority) gate('Freeze authority can freeze holder accounts');
    // Not gated by `live`: like freezeAuthority this is an independent authority (Solana
    // balance_mutable_authority survives a mint renounce), so it stays a gate regardless of renounce.
    if (sec.ownerChangeBalance) gate('Owner can change balances');
    if (sec.hiddenOwner) add('Hidden owner', -20, 'Control is kept by an address that is not the visible owner.');
    if (sec.canTakeBackOwnership) add('Can take back ownership', -25, 'A renounce can be reversed.');
    if (sec.honeypotSameCreator) add('Creator made honeypots', -25, 'The same deployer created honeypots before.');
    if (sec.transferPausable && live) add('Transfers can be paused', -15, 'The owner can stop all transfers.');
    if (sec.taxModifiable && live) add('Tax can be changed', -15, 'The owner can change the tax (up to blocking sells).');
    if (sec.tradingCooldown) add('Trading cooldown', -8, 'Per-wallet transfer cooldown.');
    if (sec.whitelist && live) add('Whitelist', -8, 'Some functions are whitelist-only.');
    if (sec.proxy) add('Upgradeable proxy', -15, 'The logic can be swapped later.');
    if (sec.selfdestruct) add('selfdestruct', -20, 'The contract can self-destruct.');
    if (sec.externalCall) add('External call', -5, 'Transfers call another contract.');
    if (sec.antiWhaleModifiable && live) add('Anti-whale adjustable', -5, 'Max tx / wallet can be changed by the owner.');
    if (sec.transferHook) add('Transfer hook', -10, 'A Token-2022 transfer hook runs custom code on each transfer.');
    if (sec.metadataMutable) add('Mutable metadata', -3, 'Name / image can be changed.');
    if (sec.closable) add('Closable', -5, 'The mint can be closed.');
    if (evm && sec.openSource === false) add('Not verified', -25, 'Source code is not published: what it does cannot be checked.');
    if (sec.ownerRenounced === true) add('Renounced', +0, 'No owner / authority: owner-only switches are dead.');
    if (sec.lpLockedPct !== undefined) {
      const lp = sec.lpLockedPct;
      if (lp < 50) add('LP mostly unlocked', -20, `Only ${r1(lp)}% of liquidity is locked or burned: it can be pulled.`);
      else if (lp < 90) add('LP partly unlocked', -8, `${r1(lp)}% of liquidity locked / burned.`);
      else add('LP locked', 0, `${r1(lp)}% of liquidity locked / burned.`);
    } else add('LP lock unknown', -5, 'No provider reported the LP lock.');
    if (sec.top10Pct !== undefined) {
      const t = sec.top10Pct;
      if (t > 50) add('Concentrated holders', -20, `Top 10 wallets hold ${r1(t)}%.`);
      else if (t > 30) add('Holder concentration', -10, `Top 10 wallets hold ${r1(t)}%.`);
    } else add('Top holders unknown', -8, 'No provider reported the top-10 holder share.');
    if ((sec.creatorPct ?? 0) > 5) add('Creator holds a lot', -10, `Creator wallet holds ${r1(sec.creatorPct ?? 0)}%.`);
    if (sec.holderCount !== undefined && sec.holderCount < 100) add('Few holders', -10, `${sec.holderCount} holders.`);
    const danger = sec.risks.filter((r) => r.level === 'danger');
    const warn = sec.risks.filter((r) => r.level === 'warn');
    if (danger.length) add('Provider danger flags', -clamp(danger.length * 10, 0, 30), danger.map((r) => r.name).join(', '));
    if (warn.length) add('Provider warnings', -clamp(warn.length * 3, 0, 12), warn.map((r) => r.name).join(', '));
    if (sec.inCex.length) add('Listed on CEX', +5, sec.inCex.slice(0, 4).join(', '));
  }
  if (code) {
    const h = code.counts.high;
    const m = code.counts.medium;
    if (h) add('Risky code', -clamp(h * 8, 0, 24), `${h} high-severity pattern(s) in the source.`);
    if (m) add('Code to review', -clamp(m * 3, 0, 9), `${m} medium-severity pattern(s).`);
  }
  if (pair.liquidityUsd < 10_000) add('Thin liquidity', -15, `$${Math.round(pair.liquidityUsd).toLocaleString()} liquidity.`);
  else if (pair.liquidityUsd < 50_000) add('Low liquidity', -5, `$${Math.round(pair.liquidityUsd).toLocaleString()} liquidity.`);

  const score = clamp(Math.round(100 + parts.reduce((s, p) => s + p.pts, 0)), 0, 100);
  const noData = !sec || !sec.sources.length;
  let verdict: Verdict;
  if (honeypot) verdict = 'honeypot';
  else if (gates.length) verdict = 'danger';
  else if (noData) verdict = 'unknown';
  else verdict = score >= 70 ? 'safe' : score >= 45 ? 'caution' : 'danger';
  return { score: gates.length ? Math.min(score, 20) : score, verdict, gates, parts };
}

// ── Momentum ───────────────────────────────────────────────────────────────

export interface ScoreResult {
  score: number;
  parts: Part[];
}

const imbalance = (b: number, s: number) => (b + s > 0 ? (b - s) / (b + s) : 0);

export function momentumScore(p: TokenPair, tech?: Technicals): ScoreResult {
  const parts: Part[] = [];
  const add = (label: string, pts: number, why: string) => parts.push({ label, pts: Math.round(pts * 10) / 10, why });
  // Turnover: 24h volume / liquidity. 0.5–5× is healthy activity; > 15× is churn (wash or a frenzy).
  const turn = p.liquidityUsd > 0 ? p.vol.h24 / p.liquidityUsd : 0;
  const tPts = turn <= 0 ? 0 : turn > 15 ? 10 : clamp((Math.log10(turn) + 1) * 10, 0, 20);
  add('Turnover', tPts, `24h volume is ${r1(turn)}× liquidity.`);
  // Buy / sell transaction imbalance (1h weighs more than 24h).
  const ib1 = imbalance(p.buys.h1, p.sells.h1);
  const ib24 = imbalance(p.buys.h24, p.sells.h24);
  add('Buy pressure', clamp((ib1 * 0.6 + ib24 * 0.4) * 30, -15, 15), `Buys vs sells: 1h ${p.buys.h1}/${p.sells.h1}, 24h ${p.buys.h24}/${p.sells.h24}.`);
  // Price change across windows: aligned up-moves score, a blow-off (> +300% 24h) is discounted.
  const c = p.chg;
  const aligned = [c.m5, c.h1, c.h6, c.h24].filter((x) => x > 0).length;
  let pc = clamp(c.h1 / 4, -6, 6) + clamp(c.h6 / 8, -6, 6) + clamp(c.h24 / 15, -6, 6) + clamp(c.m5 / 2, -3, 3) + (aligned === 4 ? 4 : aligned >= 3 ? 2 : 0);
  if (c.h24 > 300) pc -= 6;
  add('Price trend', clamp(pc, -20, 25), `5m ${r1(c.m5)}% · 1h ${r1(c.h1)}% · 6h ${r1(c.h6)}% · 24h ${r1(c.h24)}% (${aligned}/4 windows up).`);
  // Liquidity depth: $10k → 0, $1M → 15.
  add('Liquidity depth', p.liquidityUsd > 0 ? clamp((Math.log10(p.liquidityUsd) - 4) * 7.5, 0, 15) : 0, `$${Math.round(p.liquidityUsd).toLocaleString()} in the pool.`);
  // Activity: 24h trades.
  const tx = p.buys.h24 + p.sells.h24;
  add('Activity', tx > 0 ? clamp((Math.log10(tx) - 1.5) * 5, 0, 10) : 0, `${tx.toLocaleString()} trades in 24h.`);
  if (tech) {
    add('EMA trend', tech.trend === 'up' ? 10 : tech.trend === 'down' ? -10 : 0, `Close vs EMA20 / EMA50: ${tech.trend}.`);
    const rs = tech.rsi;
    add('RSI', rs > 80 ? -5 : rs >= 50 && rs <= 70 ? 5 : rs < 30 ? -3 : 0, `RSI(14) ${r1(rs)}${rs > 80 ? ' (overbought)' : rs < 30 ? ' (oversold)' : ''}.`);
    if (tech.ddPct > 50) add('Deep drawdown', -10, `${r1(tech.ddPct)}% below the window high.`);
  }
  const raw = parts.reduce((s, x) => s + x.pts, 0);
  // Raw range ≈ −45…+105: map to 0–100 with 30 raw ≈ 50.
  return { score: clamp(Math.round(50 + (raw - 30) * 0.8), 0, 100), parts };
}

// ── Social ─────────────────────────────────────────────────────────────────

export interface Socials {
  website?: string;
  x?: string;
  telegram?: string;
  discord?: string;
  other: Array<{ type: string; url: string }>;
}

export function socialsOf(p: Pick<TokenPair, 'websites' | 'socials'>): Socials {
  const s: Socials = { other: [] };
  if (p.websites[0]) s.website = p.websites[0];
  for (const x of p.socials) {
    const t = x.type.toLowerCase();
    if ((t === 'twitter' || t === 'x' || /(twitter|x)\.com\//.test(x.url)) && !s.x) s.x = x.url;
    else if ((t === 'telegram' || /t\.me\//.test(x.url)) && !s.telegram) s.telegram = x.url;
    else if ((t === 'discord' || /discord\.(gg|com)/.test(x.url)) && !s.discord) s.discord = x.url;
    else s.other.push(x);
  }
  return s;
}

export function socialScore(p: TokenPair, now = Date.now()): ScoreResult {
  const s = socialsOf(p);
  const parts: Part[] = [];
  const add = (label: string, pts: number, why: string) => parts.push({ label, pts, why });
  add('Website', s.website ? 30 : 0, s.website ? s.website : 'No website listed.');
  add('X / Twitter', s.x ? 30 : 0, s.x ? s.x : 'No X account listed.');
  add('Telegram', s.telegram ? 20 : 0, s.telegram ? s.telegram : 'No Telegram listed.');
  if (s.discord) add('Discord', 5, s.discord);
  if (s.other.length) add('Other links', 5, s.other.map((x) => x.type).join(', '));
  const age = ageDays(p, now);
  add('Age', age >= 7 ? 10 : age >= 1 ? 5 : 0, Number.isFinite(age) ? `${r1(age)} days old.` : 'Pair age unknown.');
  if (p.boosts > 0) add('Paid promotion', 0, `${p.boosts} active DexScreener boosts (paid: not organic).`);
  return { score: clamp(parts.reduce((x, y) => x + y.pts, 0), 0, 100), parts };
}

// ── Hold ───────────────────────────────────────────────────────────────────

export function holdScore(p: TokenPair, safety: SafetyResult, social: ScoreResult, sec?: Security, tech?: Technicals, now = Date.now()): ScoreResult {
  const parts: Part[] = [];
  const add = (label: string, pts: number, why: string) => parts.push({ label, pts: Math.round(pts * 10) / 10, why });
  const age = ageDays(p, now);
  add('Age', Number.isFinite(age) ? clamp(Math.log2(1 + age) * 4, 0, 25) : 0, Number.isFinite(age) ? `${r1(age)} days of trading history.` : 'Age unknown.');
  add('Liquidity depth', p.liquidityUsd > 0 ? clamp((Math.log10(p.liquidityUsd) - 4) * 10, 0, 25) : 0, `$${Math.round(p.liquidityUsd).toLocaleString()} liquidity.`);
  const fl = p.liquidityUsd > 0 ? (p.fdv || p.mcap) / p.liquidityUsd : Infinity;
  add('FDV / liquidity', !Number.isFinite(fl) ? 0 : fl <= 10 ? 10 : fl <= 30 ? 5 : fl > 100 ? -10 : 0, Number.isFinite(fl) ? `FDV is ${r1(fl)}× liquidity${fl > 100 ? ' (thin vs. valuation)' : ''}.` : 'No liquidity.');
  const steady = p.chg.h24 > -15 && p.chg.h24 < 60 && p.chg.h6 > -10;
  add('Steadiness', steady ? 10 : p.chg.h24 < -30 ? -10 : 0, `24h ${r1(p.chg.h24)}%, 6h ${r1(p.chg.h6)}%.`);
  if (tech) {
    add('Volatility', tech.volPct < 3 ? 5 : tech.volPct > 12 ? -5 : 0, `Bar volatility ${r1(tech.volPct)}%.`);
    add('Long trend', tech.trend === 'up' ? 8 : tech.trend === 'down' ? -8 : 0, `Trend ${tech.trend}, ${r1(tech.retPct)}% over the window, ${r1(tech.ddPct)}% off the high.`);
  }
  add('Social presence', social.score / 10, `Social score ${social.score}.`);
  if (sec?.holderCount !== undefined) add('Holders', clamp((Math.log10(Math.max(1, sec.holderCount)) - 2) * 5, 0, 10), `${sec.holderCount.toLocaleString()} holders.`);
  add('Safety', (safety.score - 70) / 5, `Safety ${safety.score}.`);
  return { score: clamp(Math.round(parts.reduce((x, y) => x + y.pts, 0) * 1.1), 0, 100), parts };
}

// ── Rankings ───────────────────────────────────────────────────────────────

export interface Scored {
  pair: TokenPair;
  safety: SafetyResult;
  momentum: ScoreResult;
  social: ScoreResult;
  hold: ScoreResult;
}

export interface ShortlistOpts {
  minMomentum?: number;
  minHold?: number;
  minAgeDays?: number;
  minLiqHold?: number;
  minSocialHold?: number;
  now?: number;
  max?: number;
}

/** Only tokens that passed the gates with a "safe" verdict qualify for either list. */
export function shortlists(rows: readonly Scored[], o: ShortlistOpts = {}): { trade: Scored[]; hold: Scored[] } {
  const now = o.now ?? Date.now();
  const max = o.max ?? 8;
  const safe = rows.filter((r) => r.safety.verdict === 'safe' && !r.safety.gates.length);
  const trade = safe
    .filter((r) => r.momentum.score >= (o.minMomentum ?? 55))
    .sort((a, b) => b.momentum.score * 0.7 + b.safety.score * 0.3 - (a.momentum.score * 0.7 + a.safety.score * 0.3))
    .slice(0, max);
  const hold = safe
    .filter((r) => {
      const age = ageDays(r.pair, now);
      return Number.isFinite(age) && age >= (o.minAgeDays ?? 7) && r.pair.liquidityUsd >= (o.minLiqHold ?? 50_000) && r.social.score >= (o.minSocialHold ?? 50) && r.hold.score >= (o.minHold ?? 50);
    })
    .sort((a, b) => b.hold.score - a.hold.score)
    .slice(0, max);
  return { trade, hold };
}

/** One-word screening label for a row. */
export function screenLabel(r: Scored, lists: { trade: Scored[]; hold: Scored[] }): string {
  if (r.safety.verdict === 'honeypot' || r.safety.verdict === 'danger') return 'Avoid';
  if (lists.trade.includes(r) && lists.hold.includes(r)) return 'Trade + hold';
  if (lists.trade.includes(r)) return 'Trade candidate';
  if (lists.hold.includes(r)) return 'Hold candidate';
  if (r.safety.verdict === 'unknown') return 'Unscanned';
  return 'Watch';
}
