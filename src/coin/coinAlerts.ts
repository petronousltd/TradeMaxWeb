/**
 * Coin alerts: per-token rules evaluated against DexScreener pair data (and, for two rule kinds, the deep safety scan
 * and DexScreener's paid-order list):
 *   priceAbove / priceBelow   price crosses a USD level (fires once per crossing, re-arms after it crosses back)
 *   change                    % change in a DexScreener window (5m / 1h / 6h / 24h), up / down / either
 *   volSurge                  last-5-min volume vs the 1h average per 5 min (×)
 *   liqDrop                   liquidity down X% vs the highest level seen in the last N min, price-adjusted
 *                             (a constant-product pool loses ≈ half its USD depth when the price halves; that part is
 *                             not an LP removal, so it is taken out — the result is an estimate)
 *   imbalance                 buy (or sell) share of transactions in a window ≥ X%, with a minimum number of txns
 *   safety                    the safety verdict changes, or the safety score drops ≥ 15 points
 *   promo                     a new DexScreener boost / ad / profile order is paid for (paid promotion: pump & dump flag)
 *
 * Polling is polite: one DexScreener tokens/v1 call per 30 tokens per round (default every 60 s), the deep scan at most
 * every 10 min per token, the orders list every 5 min per token, all through getJson's per-host queue and cache.
 *
 * Storage / 24-7: the rules live in localStorage `trademax.alerts.coin.v1`. That key is mirrored to the web server and
 * is personal (server PERSONAL_KEYS match /^trademax\.alerts/), so the server's headless alert engine (server/worker.ts)
 * loads the same rules and runs this same engine around the clock. Per-rule runtime state (armed flags, liquidity
 * samples, last verdict, fired log) lives in `trademax.web.coinAlerts.state.v1`, which is never mirrored (stateSync
 * excludes /^trademax\.web\./), so frequent writes do not make the engine reload. Alerts leave through the app's
 * notification outbox (Telegram / WhatsApp / email filters, de-dup and the web build's engine gate apply).
 * Pure logic + an injectable engine; nothing here trades or touches a wallet.
 */
import type { TokenPair, Win } from './parsers';
import type { Verdict } from './scoring';

export const RULES_KEY = 'trademax.alerts.coin.v1';
export const STATE_KEY = 'trademax.web.coinAlerts.state.v1';
export const MAX_RULES = 60;
export const LOG_MAX = 100;

export type RuleKind = 'priceAbove' | 'priceBelow' | 'change' | 'volSurge' | 'liqDrop' | 'imbalance' | 'safety' | 'promo';

export const RULE_KINDS: ReadonlyArray<{ kind: RuleKind; label: string; help: string; unit: string; def: number }> = [
  { kind: 'priceAbove', label: 'Price above', help: 'Fires when the USD price crosses above the level (once per crossing).', unit: '$', def: 0 },
  { kind: 'priceBelow', label: 'Price below', help: 'Fires when the USD price crosses below the level (once per crossing).', unit: '$', def: 0 },
  { kind: 'change', label: '% change', help: 'Price change in a DexScreener window reaches ±X%.', unit: '%', def: 20 },
  { kind: 'volSurge', label: 'Volume surge', help: 'Last 5 min volume ≥ X × the 1h average per 5 min (and ≥ $1k).', unit: '×', def: 3 },
  { kind: 'liqDrop', label: 'Liquidity drop', help: 'Liquidity down ≥ X% vs the highest level in the window, after removing the part a price move explains (estimate).', unit: '%', def: 20 },
  { kind: 'imbalance', label: 'Buy / sell imbalance', help: 'Buy (or sell) share of transactions in the window ≥ X% with at least the minimum txns.', unit: '%', def: 75 },
  { kind: 'safety', label: 'Safety change', help: 'The safety verdict changes, or the safety score drops 15+ points (deep scan, every 10 min).', unit: '', def: 0 },
  { kind: 'promo', label: 'Paid promotion', help: 'A new DexScreener boost, ad or profile is paid for — paid attention often comes before a pump & dump.', unit: '', def: 0 },
];
export const kindInfo = (k: RuleKind) => RULE_KINDS.find((x) => x.kind === k) ?? RULE_KINDS[0];

export interface AlertRule {
  id: string;
  chainId: string;
  address: string;
  /** The pair the rule follows (default: deepest pair). */
  pairAddress?: string;
  symbol: string;
  kind: RuleKind;
  /** Level / threshold (see RULE_KINDS units). */
  value: number;
  /** Window for change / imbalance. */
  win?: Win;
  /** change: direction; imbalance: 'up' = buy side, 'down' = sell side. */
  dir?: 'up' | 'down' | 'either';
  /** liqDrop: look-back in minutes (default 60). imbalance: minimum txns (default 20). */
  param?: number;
  /** Minutes before the same rule may fire again (default 30). */
  cooldownMin?: number;
  enabled: boolean;
  createdAt: number;
}

export interface RuleState {
  armed?: boolean;
  lastFired?: number;
  fired?: number;
  /** liqDrop samples: [t, liquidityUsd, priceUsd]. */
  liq?: Array<[number, number, number]>;
  verdict?: Verdict;
  score?: number;
  /** promo: newest paymentTimestamp already seen. */
  promoTs?: number;
  /** Last value the rule looked at (UI). */
  last?: string;
  lastAt?: number;
}

export interface Fired {
  id: string;
  ruleId: string;
  ts: number;
  symbol: string;
  chainId: string;
  address: string;
  kind: RuleKind;
  level: 'danger' | 'warn' | 'info';
  title: string;
  body: string;
  /** Stable across pages (rule + cooldown bucket) so the outbox / server sends it once. */
  dedupeKey: string;
}

export interface PromoOrder {
  type: string;
  status?: string;
  ts: number;
  amount?: number;
}

export interface Snapshot {
  pair?: TokenPair;
  verdict?: Verdict;
  score?: number;
  orders?: PromoOrder[];
}

const r2 = (x: number) => Math.round(x * 100) / 100;
const fmtPrice = (n: number) => (n >= 1 ? `$${n.toLocaleString('en-US', { maximumFractionDigits: 4 })}` : `$${n.toPrecision(4)}`);
const fmtUsd = (n: number) => (n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${n.toFixed(0)}`);

export function ruleText(r: AlertRule): string {
  switch (r.kind) {
    case 'priceAbove':
      return `price ≥ ${fmtPrice(r.value)}`;
    case 'priceBelow':
      return `price ≤ ${fmtPrice(r.value)}`;
    case 'change':
      return `${r.win ?? 'h1'} change ${r.dir === 'down' ? '≤ −' : r.dir === 'up' ? '≥ +' : '± '}${r.value}%`;
    case 'volSurge':
      return `5m volume ≥ ${r.value}× 1h average`;
    case 'liqDrop':
      return `liquidity −${r.value}% within ${r.param ?? 60} min`;
    case 'imbalance':
      return `${r.dir === 'down' ? 'sell' : 'buy'} share ≥ ${r.value}% (${r.win ?? 'h1'}, ≥ ${r.param ?? 20} txns)`;
    case 'safety':
      return 'safety verdict / score change';
    case 'promo':
      return 'new paid DexScreener promotion';
  }
}

/** Cleans a stored rule; undefined = unusable. */
export function sanitizeRule(x: unknown): AlertRule | undefined {
  const o = x && typeof x === 'object' ? (x as Partial<AlertRule>) : undefined;
  if (!o || typeof o.id !== 'string' || typeof o.chainId !== 'string' || typeof o.address !== 'string' || !o.address) return undefined;
  if (!RULE_KINDS.some((k) => k.kind === o.kind)) return undefined;
  const value = Number(o.value);
  const wins: Win[] = ['m5', 'h1', 'h6', 'h24'];
  return {
    id: o.id,
    chainId: o.chainId,
    address: o.address,
    pairAddress: typeof o.pairAddress === 'string' && o.pairAddress ? o.pairAddress : undefined,
    symbol: typeof o.symbol === 'string' ? o.symbol.slice(0, 24) : '?',
    kind: o.kind as RuleKind,
    value: Number.isFinite(value) ? value : 0,
    win: wins.includes(o.win as Win) ? (o.win as Win) : undefined,
    dir: o.dir === 'up' || o.dir === 'down' || o.dir === 'either' ? o.dir : undefined,
    param: Number.isFinite(Number(o.param)) && Number(o.param) > 0 ? Number(o.param) : undefined,
    cooldownMin: Number.isFinite(Number(o.cooldownMin)) && Number(o.cooldownMin) >= 0 ? Number(o.cooldownMin) : undefined,
    enabled: o.enabled !== false,
    createdAt: Number(o.createdAt) || 0,
  };
}

export function parseRules(raw: string | null): AlertRule[] {
  try {
    const v = JSON.parse(raw ?? '[]') as unknown;
    return Array.isArray(v) ? v.map(sanitizeRule).filter((r): r is AlertRule => !!r).slice(0, MAX_RULES) : [];
  } catch {
    return [];
  }
}

/** DexScreener /orders/v1/{chain}/{token} → paid orders and boosts (newest first). */
export function parseOrders(raw: unknown): PromoOrder[] {
  const j = raw && typeof raw === 'object' ? (raw as { orders?: unknown; boosts?: unknown }) : {};
  const out: PromoOrder[] = [];
  for (const o of Array.isArray(j.orders) ? j.orders : []) {
    const x = o as { type?: unknown; status?: unknown; paymentTimestamp?: unknown };
    const ts = Number(x.paymentTimestamp);
    if (Number.isFinite(ts) && ts > 0) out.push({ type: String(x.type ?? 'order'), status: typeof x.status === 'string' ? x.status : undefined, ts });
  }
  for (const b of Array.isArray(j.boosts) ? j.boosts : []) {
    const x = b as { amount?: unknown; paymentTimestamp?: unknown };
    const ts = Number(x.paymentTimestamp);
    if (Number.isFinite(ts) && ts > 0) out.push({ type: 'boost', ts, amount: Number(x.amount) || undefined });
  }
  return out.sort((a, b) => b.ts - a.ts);
}

const PROMO_NAME: Record<string, string> = { tokenProfile: 'token profile', tokenAd: 'ad', trendingBarAd: 'trending-bar ad', communityTakeover: 'community takeover', boost: 'boost' };

/**
 * Price-adjusted liquidity drop (0..1) between an earlier sample and now. In a constant-product pool the USD depth
 * scales with √(price ratio) when nobody adds or removes liquidity; the rest is attributed to LP changes.
 */
export function adjustedLiqDrop(liq0: number, p0: number, liq1: number, p1: number): number {
  if (!(liq0 > 0) || !(liq1 >= 0)) return 0;
  const expected = p0 > 0 && p1 > 0 ? liq0 * Math.sqrt(p1 / p0) : liq0;
  return Math.max(0, 1 - liq1 / expected);
}

const LEVEL: Record<RuleKind, Fired['level']> = { priceAbove: 'info', priceBelow: 'warn', change: 'info', volSurge: 'info', liqDrop: 'danger', imbalance: 'info', safety: 'danger', promo: 'warn' };

/**
 * Evaluates one rule against fresh data. Returns the updated state and, when the rule fires, the alert.
 * Level rules are edge-triggered (armed → fire → disarmed until the condition is false again) and respect the cooldown.
 */
export function evaluate(rule: AlertRule, snap: Snapshot, prev: RuleState, now: number): { state: RuleState; fired?: Fired } {
  const st: RuleState = { ...prev, liq: prev.liq ? [...prev.liq] : undefined };
  const p = snap.pair;
  let cond = false;
  let title = '';
  let body = '';
  let level = LEVEL[rule.kind];
  const sym = rule.symbol || p?.symbol || '?';
  switch (rule.kind) {
    case 'priceAbove':
    case 'priceBelow': {
      if (!p || !(p.priceUsd > 0) || !(rule.value > 0)) return { state: st };
      cond = rule.kind === 'priceAbove' ? p.priceUsd >= rule.value : p.priceUsd <= rule.value;
      st.last = fmtPrice(p.priceUsd);
      title = `${sym} ${rule.kind === 'priceAbove' ? 'above' : 'below'} ${fmtPrice(rule.value)}`;
      body = `Price ${fmtPrice(p.priceUsd)} (${p.chg.h1 >= 0 ? '+' : ''}${r2(p.chg.h1)}% 1h, ${p.chg.h24 >= 0 ? '+' : ''}${r2(p.chg.h24)}% 24h).`;
      break;
    }
    case 'change': {
      if (!p) return { state: st };
      const w = rule.win ?? 'h1';
      const c = p.chg[w];
      const dir = rule.dir ?? 'either';
      cond = Number.isFinite(c) && (dir === 'up' ? c >= rule.value : dir === 'down' ? c <= -rule.value : Math.abs(c) >= rule.value);
      st.last = `${c >= 0 ? '+' : ''}${r2(c)}% (${w})`;
      title = `${sym} ${c >= 0 ? '+' : ''}${r2(c)}% in ${w}`;
      body = `Price ${fmtPrice(p.priceUsd)}; rule: ${ruleText(rule)}.`;
      if (c < 0) level = 'warn';
      break;
    }
    case 'volSurge': {
      if (!p) return { state: st };
      const avg5 = p.vol.h1 / 12;
      const x = avg5 > 0 ? p.vol.m5 / avg5 : 0;
      cond = p.vol.m5 >= 1000 && x >= rule.value;
      st.last = `${r2(x)}× (${fmtUsd(p.vol.m5)} 5m)`;
      title = `${sym} volume surge ${r2(x)}×`;
      body = `5 min volume ${fmtUsd(p.vol.m5)} vs ${fmtUsd(avg5)} average per 5 min over the last hour. Price ${p.chg.m5 >= 0 ? '+' : ''}${r2(p.chg.m5)}% in 5 min.`;
      break;
    }
    case 'liqDrop': {
      if (!p || !(p.liquidityUsd >= 0)) return { state: st };
      const look = (rule.param ?? 60) * 60_000;
      const samples = (st.liq ?? []).filter(([t]) => now - t <= look);
      let worst = 0;
      let ref: [number, number, number] | undefined;
      for (const s of samples) {
        const d = adjustedLiqDrop(s[1], s[2], p.liquidityUsd, p.priceUsd);
        if (d > worst) {
          worst = d;
          ref = s;
        }
      }
      samples.push([now, p.liquidityUsd, p.priceUsd]);
      st.liq = samples.slice(-120);
      cond = worst * 100 >= rule.value;
      st.last = `−${r2(worst * 100)}% (adj.)`;
      title = `${sym} liquidity −${r2(worst * 100)}% (possible LP pull)`;
      body = ref ? `Liquidity ${fmtUsd(ref[1])} → ${fmtUsd(p.liquidityUsd)} since ${new Date(ref[0]).toISOString().slice(11, 16)} UTC; price ${r2(((p.priceUsd - ref[2]) / (ref[2] || 1)) * 100)}% in that time. Price-adjusted estimate.` : '';
      break;
    }
    case 'imbalance': {
      if (!p) return { state: st };
      const w = rule.win ?? 'h1';
      const b = p.buys[w];
      const s = p.sells[w];
      const n = b + s;
      const share = n ? ((rule.dir === 'down' ? s : b) / n) * 100 : 0;
      cond = n >= (rule.param ?? 20) && share >= rule.value;
      st.last = `${r2(share)}% ${rule.dir === 'down' ? 'sells' : 'buys'} (${n} txns ${w})`;
      title = `${sym} ${rule.dir === 'down' ? 'sell' : 'buy'} pressure ${Math.round(share)}% (${w})`;
      body = `${b} buys / ${s} sells in ${w}. Transaction counts, not volume: bots can inflate them.`;
      if (rule.dir === 'down') level = 'warn';
      break;
    }
    case 'safety': {
      if (!snap.verdict) return { state: st };
      const before = st.verdict;
      const beforeScore = st.score;
      st.verdict = snap.verdict;
      st.score = snap.score;
      st.last = `${snap.verdict} ${snap.score ?? ''}`.trim();
      if (before === undefined) return { state: st }; // first look: baseline only
      const drop = beforeScore !== undefined && snap.score !== undefined ? beforeScore - snap.score : 0;
      cond = before !== snap.verdict || drop >= 15;
      title = `${sym} safety ${before} → ${snap.verdict}${snap.score !== undefined ? ` (${snap.score})` : ''}`;
      body = drop >= 15 ? `Safety score fell ${drop} points.` : 'The deep scan verdict changed.';
      level = snap.verdict === 'safe' ? 'info' : 'danger';
      if (!cond) return { state: { ...st, armed: true } };
      // A change is an event, not a level: always armed.
      st.armed = true;
      break;
    }
    case 'promo': {
      if (!snap.orders) return { state: st };
      const newest = snap.orders[0]?.ts ?? 0;
      const seen = st.promoTs;
      st.promoTs = Math.max(seen ?? 0, newest);
      st.last = snap.orders.length ? `${snap.orders.length} paid order(s)` : 'none';
      if (seen === undefined) return { state: st };
      const fresh = snap.orders.filter((o) => o.ts > seen);
      cond = fresh.length > 0;
      title = `${sym} paid promotion: ${[...new Set(fresh.map((o) => PROMO_NAME[o.type] ?? o.type))].join(', ')}`;
      body = `${fresh.map((o) => `${PROMO_NAME[o.type] ?? o.type}${o.amount ? ` ×${o.amount}` : ''}`).join(', ')} bought on DexScreener. Paid attention often comes right before a pump & dump.`;
      st.armed = true;
      break;
    }
  }
  st.lastAt = now;
  const cool = (rule.cooldownMin ?? 30) * 60_000;
  if (!cond) {
    if (rule.kind !== 'safety' && rule.kind !== 'promo') st.armed = true;
    return { state: st };
  }
  const armed = st.armed !== false;
  if (!armed || (st.lastFired !== undefined && now - st.lastFired < cool)) {
    if (rule.kind !== 'safety' && rule.kind !== 'promo') st.armed = false;
    return { state: st };
  }
  st.armed = rule.kind === 'safety' || rule.kind === 'promo';
  st.lastFired = now;
  st.fired = (st.fired ?? 0) + 1;
  const bucket = Math.floor(now / Math.max(60_000, cool));
  const fired: Fired = { id: `${rule.id}:${now}`, ruleId: rule.id, ts: now, symbol: sym, chainId: rule.chainId, address: rule.address, kind: rule.kind, level, title, body, dedupeKey: `coinalert:${rule.id}:${bucket}` };
  return { state: st, fired };
}

// ── Engine ─────────────────────────────────────────────────────────────────

export interface KV {
  get(k: string): string | null;
  set(k: string, v: string): void;
}

export interface EngineDeps {
  kv: KV;
  /** DexScreener pairs for many tokens (api.dexTokens). */
  pairs(refs: ReadonlyArray<{ chainId: string; address: string }>): Promise<TokenPair[]>;
  /** Safety verdict + score of one token (deep scan + safetyScore). */
  safety?(pair: TokenPair): Promise<{ verdict: Verdict; score: number } | undefined>;
  /** DexScreener paid orders of one token. */
  orders?(chainId: string, address: string): Promise<PromoOrder[]>;
  onAlert(f: Fired): void;
  now?: () => number;
  pollMs?: number;
}

interface Persist {
  states: Record<string, RuleState>;
  log: Fired[];
  safetyAt: Record<string, number>;
  promoAt: Record<string, number>;
}

const tokKey = (chainId: string, address: string) => `${chainId}:${address.toLowerCase()}`;

export class CoinAlertEngine {
  rules: AlertRule[] = [];
  states: Record<string, RuleState> = {};
  log: Fired[] = [];
  lastPoll?: number;
  lastError?: string;
  polling = false;
  private safetyAt: Record<string, number> = {};
  private promoAt: Record<string, number> = {};
  private snapshots = new Map<string, Snapshot>();
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private readonly listeners = new Set<() => void>();
  private readonly now: () => number;

  constructor(private readonly d: EngineDeps) {
    this.now = d.now ?? (() => Date.now());
    this.reloadRules();
    try {
      const p = JSON.parse(d.kv.get(STATE_KEY) ?? '{}') as Partial<Persist>;
      this.states = p.states && typeof p.states === 'object' ? p.states : {};
      this.log = Array.isArray(p.log) ? p.log.slice(0, LOG_MAX) : [];
      this.safetyAt = p.safetyAt ?? {};
      this.promoAt = p.promoAt ?? {};
    } catch {
      /* fresh */
    }
  }

  get pollMs(): number {
    return Math.max(30_000, this.d.pollMs ?? 60_000);
  }

  onChange(f: () => void): () => void {
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }
  private changed(): void {
    for (const f of this.listeners) {
      try {
        f();
      } catch {
        /* UI listener */
      }
    }
  }

  /** Re-reads the mirrored rules (another tab / device / the server changed them). */
  reloadRules(): void {
    this.rules = parseRules(this.d.kv.get(RULES_KEY));
    this.changed();
  }
  private saveRules(): void {
    this.d.kv.set(RULES_KEY, JSON.stringify(this.rules));
    this.changed();
  }
  private saveState(): void {
    const ids = new Set(this.rules.map((r) => r.id));
    for (const k of Object.keys(this.states)) if (!ids.has(k)) delete this.states[k];
    const p: Persist = { states: this.states, log: this.log.slice(0, LOG_MAX), safetyAt: this.safetyAt, promoAt: this.promoAt };
    try {
      this.d.kv.set(STATE_KEY, JSON.stringify(p));
    } catch {
      /* storage full */
    }
  }

  add(r: Omit<AlertRule, 'id' | 'createdAt' | 'enabled'> & Partial<Pick<AlertRule, 'id' | 'enabled'>>): AlertRule | undefined {
    if (this.rules.length >= MAX_RULES) return undefined;
    const rule = sanitizeRule({ ...r, id: r.id ?? `ca${this.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, createdAt: this.now(), enabled: r.enabled ?? true });
    if (!rule) return undefined;
    this.rules.push(rule);
    this.saveRules();
    return rule;
  }
  update(id: string, patch: Partial<AlertRule>): void {
    const i = this.rules.findIndex((r) => r.id === id);
    if (i < 0) return;
    const n = sanitizeRule({ ...this.rules[i], ...patch, id });
    if (!n) return;
    this.rules[i] = n;
    delete this.states[id];
    this.saveRules();
  }
  remove(id: string): void {
    this.rules = this.rules.filter((r) => r.id !== id);
    delete this.states[id];
    this.saveRules();
    this.saveState();
  }
  clearLog(): void {
    this.log = [];
    this.saveState();
    this.changed();
  }
  snapshotOf(r: AlertRule): Snapshot | undefined {
    return this.snapshots.get(tokKey(r.chainId, r.address));
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(1500);
  }
  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
  }
  private schedule(ms: number): void {
    clearTimeout(this.timer);
    if (!this.running) return;
    this.timer = setTimeout(() => {
      void this.poll().finally(() => this.schedule(this.pollMs));
    }, ms);
  }

  /** One round: fetch what the enabled rules need, evaluate, fire. */
  async poll(): Promise<Fired[]> {
    const active = this.rules.filter((r) => r.enabled);
    if (!active.length || this.polling) return [];
    this.polling = true;
    const out: Fired[] = [];
    const now = this.now();
    try {
      const toks = new Map<string, { chainId: string; address: string }>();
      for (const r of active) toks.set(tokKey(r.chainId, r.address), { chainId: r.chainId, address: r.address });
      const pairs = await this.d.pairs([...toks.values()]);
      this.lastError = undefined;
      for (const [k, t] of toks) {
        const mine = pairs.filter((p) => tokKey(p.chainId, p.address) === k);
        const snap: Snapshot = { ...(this.snapshots.get(k) ?? {}) };
        const want = active.find((r) => tokKey(r.chainId, r.address) === k && r.pairAddress)?.pairAddress?.toLowerCase();
        snap.pair = (want && mine.find((p) => p.pairAddress.toLowerCase() === want)) || [...mine].sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0] || snap.pair;
        const needs = (kind: RuleKind) => active.some((r) => r.kind === kind && tokKey(r.chainId, r.address) === k);
        if (needs('safety') && this.d.safety && snap.pair && now - (this.safetyAt[k] ?? 0) >= 10 * 60_000) {
          this.safetyAt[k] = now;
          try {
            const s = await this.d.safety(snap.pair);
            if (s) {
              snap.verdict = s.verdict;
              snap.score = s.score;
            }
          } catch {
            /* next round */
          }
        } else if (!needs('safety')) {
          snap.verdict = undefined;
        }
        if (needs('promo') && this.d.orders && now - (this.promoAt[k] ?? 0) >= 5 * 60_000) {
          this.promoAt[k] = now;
          try {
            snap.orders = await this.d.orders(t.chainId, t.address);
          } catch {
            /* next round */
          }
        }
        this.snapshots.set(k, snap);
        for (const r of active.filter((x) => tokKey(x.chainId, x.address) === k)) {
          // Event rules only look at fresh data (a verdict / orders list from this round).
          const fresh: Snapshot = { pair: snap.pair, verdict: r.kind === 'safety' && this.safetyAt[k] === now ? snap.verdict : undefined, score: snap.score, orders: r.kind === 'promo' && this.promoAt[k] === now ? snap.orders : undefined };
          const { state, fired } = evaluate(r, fresh, this.states[r.id] ?? {}, now);
          this.states[r.id] = state;
          if (fired) out.push(fired);
        }
      }
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
    } finally {
      this.polling = false;
      this.lastPoll = now;
    }
    for (const f of out) {
      this.log.unshift(f);
      try {
        this.d.onAlert(f);
      } catch {
        /* sink */
      }
    }
    this.log = this.log.slice(0, LOG_MAX);
    this.saveState();
    this.changed();
    return out;
  }
}
