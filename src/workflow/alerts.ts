import { AbsorptionSignal } from '../core/absorption';
import { LargePrint } from '../core/institutional';
import { Trade } from '../core/types';
import { Liquidation } from '../positioning/liquidations';
import { StrategyEvent } from '../strategy/creamer';

/**
 * Alert engine. Rules are evaluated against events the app pushes in (onTrade, onAbsorption, …); a rule that
 * matches and is out of cooldown produces an AlertFired and runs its actions. Cooldowns use EVENT time, so
 * alerts behave the same in replay as live.
 *
 * Privacy: nothing leaves the machine unless a rule carries a webhook URL the user typed in. There is no
 * default endpoint. Webhooks go through the injected `fetch`, with a timeout, and errors are captured.
 */

export type AlertCondition =
  /** Last trade crosses `level` (prev < level ≤ price for up, prev > level ≥ price for down). */
  | { type: 'price-cross'; level: number; direction?: 'up' | 'down' | 'any' }
  /** Price moves from outside [low, high] to inside it. */
  | { type: 'price-zone'; low: number; high: number }
  | { type: 'absorption'; bias?: 'bullish' | 'bearish'; minScore?: number; minVolume?: number; source?: 'footprint' | 'book' }
  /** Large print matches when size ≥ minSize OR multiple ≥ minMultiple (whichever are set; both unset = any). */
  | { type: 'large-print'; minSize?: number; minMultiple?: number; sweepOnly?: boolean; side?: 'buy' | 'sell' }
  | { type: 'liquidation'; minUsd: number; liquidated?: 'longs' | 'shorts'; symbol?: string }
  | { type: 'delta-divergence'; kind?: 'bullish' | 'bearish' }
  /** Regex tested against StrategyEvent.text. */
  | { type: 'strategy-event'; pattern: string; flags?: string; level?: StrategyEvent['level'] };

export type AlertType = AlertCondition['type'];

export interface WebhookAction {
  /** http(s) URL supplied by the user. */
  url: string;
  method?: 'POST';
  headers?: Record<string, string>;
  /**
   * JSON body with {{placeholders}}: rule, name, type, message, ts, time (ISO) plus event vars
   * (price, size, side, usd, kind, bias, score, volume, text, …). Values are JSON-string-escaped, so put
   * string placeholders inside quotes. Unknown placeholders become empty. Omitted = default JSON body.
   */
  bodyTemplate?: string;
}

export interface AlertActions {
  sound?: boolean;
  desktop?: boolean;
  webhook?: WebhookAction;
}

export interface AlertRule {
  id: string;
  name?: string;
  enabled: boolean;
  /** Minimum event-time gap between two firings of this rule. */
  cooldownMs: number;
  condition: AlertCondition;
  actions: AlertActions;
}

export interface WebhookResult {
  ok: boolean;
  status?: number;
  error?: string;
  ms: number;
}

export interface AlertFired {
  ruleId: string;
  name: string;
  type: AlertType;
  ts: number;
  message: string;
  vars: Record<string, string | number>;
  /** Present when the rule has a webhook; never rejects. */
  webhook?: Promise<WebhookResult>;
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

export interface AlertEngineOptions {
  /** Called for rules with actions.sound. */
  sound?: (a: AlertFired) => void;
  /** Called for rules with actions.desktop (wrap the Notification API / Electron here). */
  notify?: (a: AlertFired) => void;
  /** Every fired alert. */
  onFired?: (a: AlertFired) => void;
  onWebhookResult?: (a: AlertFired, r: WebhookResult) => void;
  /** Injectable for tests; defaults to globalThis.fetch, used only for user-configured webhook URLs. */
  fetch?: FetchLike;
  webhookTimeoutMs?: number;
  /** History length kept in `history` (default 200). */
  historySize?: number;
}

/** Rule-based alerts over trades and analytics signals. */
export class AlertEngine {
  private readonly ruleMap = new Map<string, AlertRule>();
  private readonly lastFired = new Map<string, number>();
  private readonly regexCache = new Map<string, RegExp | null>();
  private lastPrice?: number;
  readonly history: AlertFired[] = [];

  constructor(private readonly opts: AlertEngineOptions = {}) {}

  /** Adds or replaces a rule (by id). Throws on an invalid rule. */
  setRule(rule: AlertRule): void {
    const err = validateRule(rule);
    if (err) throw new Error(err);
    this.ruleMap.set(rule.id, rule);
    this.regexCache.delete(rule.id);
  }

  removeRule(id: string): void {
    this.ruleMap.delete(id);
    this.lastFired.delete(id);
    this.regexCache.delete(id);
  }

  setEnabled(id: string, enabled: boolean): void {
    const r = this.ruleMap.get(id);
    if (r) r.enabled = enabled;
  }

  rules(): AlertRule[] {
    return [...this.ruleMap.values()];
  }

  /** Plain JSON for localStorage / settings files. */
  exportRules(): string {
    return JSON.stringify(this.rules());
  }

  /** Loads rules from exportRules() output; invalid rules are skipped and returned as errors. */
  importRules(json: string): string[] {
    const errors: string[] = [];
    let arr: unknown;
    try {
      arr = JSON.parse(json);
    } catch (e) {
      return [`invalid JSON: ${String(e)}`];
    }
    if (!Array.isArray(arr)) return ['expected an array of rules'];
    for (const r of arr as AlertRule[]) {
      const err = validateRule(r);
      if (err) errors.push(`${r?.id ?? '?'}: ${err}`);
      else this.setRule(r);
    }
    return errors;
  }

  /** Price-cross and price-zone rules. */
  onTrade(t: Trade): AlertFired[] {
    const prev = this.lastPrice;
    this.lastPrice = t.price;
    if (prev === undefined) return [];
    const vars = { price: t.price, prevPrice: prev, size: t.size, side: t.side };
    return this.evaluate(t.ts, (c) => {
      if (c.type === 'price-cross') {
        const dir = c.direction ?? 'any';
        const up = prev < c.level && t.price >= c.level;
        const down = prev > c.level && t.price <= c.level;
        if ((up && dir !== 'down') || (down && dir !== 'up'))
          return { message: `Price crossed ${up ? 'above' : 'below'} ${c.level} (${t.price})`, vars: { ...vars, level: c.level, direction: up ? 'up' : 'down' } };
      } else if (c.type === 'price-zone') {
        const inside = (p: number) => p >= c.low && p <= c.high;
        if (!inside(prev) && inside(t.price))
          return { message: `Price entered zone ${c.low}–${c.high} (${t.price})`, vars: { ...vars, low: c.low, high: c.high } };
      }
      return undefined;
    });
  }

  onAbsorption(s: AbsorptionSignal, price?: number): AlertFired[] {
    return this.evaluate(s.ts, (c) => {
      if (c.type !== 'absorption') return undefined;
      if (c.bias && c.bias !== s.bias) return undefined;
      if (c.source && c.source !== s.source) return undefined;
      if (c.minScore !== undefined && s.score < c.minScore) return undefined;
      if (c.minVolume !== undefined && s.volume < c.minVolume) return undefined;
      return {
        message: `${s.kind} (${s.bias}, ${s.source}) vol ${s.volume}, score ${s.score.toFixed(2)}`,
        vars: { kind: s.kind, bias: s.bias, source: s.source, volume: s.volume, score: s.score, row: s.row, ...(price !== undefined ? { price } : {}) },
      };
    });
  }

  onLargePrint(p: LargePrint): AlertFired[] {
    return this.evaluate(p.ts, (c) => {
      if (c.type !== 'large-print') return undefined;
      if (c.sweepOnly && !p.sweep) return undefined;
      if (c.side && c.side !== p.side) return undefined;
      const bySize = c.minSize !== undefined && p.size >= c.minSize;
      const byMult = c.minMultiple !== undefined && p.multiple >= c.minMultiple;
      if ((c.minSize !== undefined || c.minMultiple !== undefined) && !bySize && !byMult) return undefined;
      return {
        message: `${p.sweep ? 'Sweep' : 'Large print'} ${p.side} ${p.size} @ ${p.price} (${p.multiple.toFixed(1)}×, ${p.levels} lvl)`,
        vars: { side: p.side, size: p.size, price: p.price, multiple: p.multiple, levels: p.levels, sweep: p.sweep ? 'yes' : 'no' },
      };
    });
  }

  onLiquidation(l: Liquidation): AlertFired[] {
    return this.evaluate(l.ts, (c) => {
      if (c.type !== 'liquidation' || l.usd < c.minUsd) return undefined;
      if (c.liquidated && c.liquidated !== l.liquidated) return undefined;
      if (c.symbol && c.symbol !== l.symbol) return undefined;
      return {
        message: `${l.symbol} ${l.liquidated} liquidated $${Math.round(l.usd).toLocaleString('en-US')} @ ${l.price}`,
        vars: { symbol: l.symbol, liquidated: l.liquidated, usd: l.usd, price: l.price, qty: l.qty },
      };
    });
  }

  /** Feed from deltaDivergences / barDeltaDivergence when a divergence is confirmed. */
  onDeltaDivergence(kind: 'bullish' | 'bearish', ts: number, price?: number): AlertFired[] {
    return this.evaluate(ts, (c) => {
      if (c.type !== 'delta-divergence' || (c.kind && c.kind !== kind)) return undefined;
      return { message: `${kind} delta divergence${price !== undefined ? ` @ ${price}` : ''}`, vars: { kind, ...(price !== undefined ? { price } : {}) } };
    });
  }

  onStrategyEvent(e: StrategyEvent): AlertFired[] {
    return this.evaluate(e.ts, (c, rule) => {
      if (c.type !== 'strategy-event' || (c.level && c.level !== e.level)) return undefined;
      const re = this.regex(rule.id, c.pattern, c.flags);
      if (!re || !re.test(e.text)) return undefined;
      return { message: e.text, vars: { text: e.text, level: e.level } };
    });
  }

  private regex(id: string, pattern: string, flags?: string): RegExp | null {
    if (!this.regexCache.has(id)) {
      let re: RegExp | null = null;
      try {
        re = new RegExp(pattern, (flags ?? 'i').replace(/[gy]/g, '')); // stateless test()
      } catch {
        re = null;
      }
      this.regexCache.set(id, re);
    }
    return this.regexCache.get(id)!;
  }

  private evaluate(
    ts: number,
    match: (c: AlertCondition, r: AlertRule) => { message: string; vars: Record<string, string | number> } | undefined,
  ): AlertFired[] {
    const out: AlertFired[] = [];
    for (const rule of this.ruleMap.values()) {
      if (!rule.enabled) continue;
      const m = match(rule.condition, rule);
      if (!m) continue;
      const last = this.lastFired.get(rule.id);
      if (last !== undefined && ts >= last && ts - last < rule.cooldownMs) continue; // ts < last = replay rewound
      this.lastFired.set(rule.id, ts);
      out.push(this.fire(rule, ts, m.message, m.vars));
    }
    return out;
  }

  private fire(rule: AlertRule, ts: number, message: string, vars: Record<string, string | number>): AlertFired {
    const name = rule.name ?? rule.id;
    const a: AlertFired = { ruleId: rule.id, name, type: rule.condition.type, ts, message: `${name}: ${message}`, vars };
    const safe = (fn?: (a: AlertFired) => void) => {
      try {
        fn?.(a);
      } catch {
        /* a broken callback must not break the feed */
      }
    };
    const act: AlertActions = rule.actions ?? {}; // persisted / imported rules may lack actions
    if (act.sound) safe(this.opts.sound);
    if (act.desktop) safe(this.opts.notify);
    if (act.webhook) {
      a.webhook = this.sendWebhook(act.webhook, a).then((r) => {
        try {
          this.opts.onWebhookResult?.(a, r);
        } catch {
          /* ignore */
        }
        return r;
      });
    }
    this.history.push(a);
    const max = this.opts.historySize ?? 200;
    if (this.history.length > max) this.history.splice(0, this.history.length - max);
    safe(this.opts.onFired);
    return a;
  }

  private async sendWebhook(w: WebhookAction, a: AlertFired): Promise<WebhookResult> {
    const t0 = Date.now();
    const f = this.opts.fetch ?? (typeof fetch !== 'undefined' ? (fetch.bind(globalThis) as unknown as FetchLike) : undefined);
    if (!f) return { ok: false, error: 'fetch unavailable', ms: 0 };
    if (!isHttpUrl(w.url)) return { ok: false, error: 'webhook url must be http(s)', ms: 0 };
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
    const timeoutMs = this.opts.webhookTimeoutMs ?? 5000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctrl?.abort();
        reject(new Error(`timeout after ${timeoutMs} ms`));
      }, timeoutMs);
    });
    try {
      const body = renderWebhookBody(w.bodyTemplate, a);
      const res = await Promise.race([
        f(w.url, { method: w.method ?? 'POST', headers: { 'Content-Type': 'application/json', ...(w.headers ?? {}) }, body, signal: ctrl?.signal }),
        timeout,
      ]);
      return { ok: res.ok, status: res.status, ms: Date.now() - t0, ...(res.ok ? {} : { error: `HTTP ${res.status}` }) };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e), ms: Date.now() - t0 };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Fills {{placeholders}} (JSON-string-escaped); no template → JSON of rule/name/type/message/ts/time + vars. */
export function renderWebhookBody(template: string | undefined, a: AlertFired): string {
  const all: Record<string, string | number> = {
    ...a.vars,
    rule: a.ruleId,
    name: a.name,
    type: a.type,
    message: a.message,
    ts: a.ts,
    time: new Date(a.ts).toISOString(),
  };
  if (!template) return JSON.stringify(all);
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, k: string) => {
    const v = all[k];
    if (v === undefined) return '';
    return typeof v === 'number' ? String(v) : JSON.stringify(v).slice(1, -1);
  });
}

/** Returns an error message, or undefined when the rule is valid. */
export function validateRule(r: AlertRule): string | undefined {
  if (!r || typeof r.id !== 'string' || !r.id) return 'rule needs an id';
  if (!r.condition || typeof r.condition.type !== 'string') return 'rule needs a condition';
  if (!(r.cooldownMs >= 0)) return 'cooldownMs must be ≥ 0';
  const c = r.condition;
  if (c.type === 'price-zone' && !(c.low <= c.high)) return 'zone low must be ≤ high';
  if (c.type === 'price-cross' && !Number.isFinite(c.level)) return 'level must be a number';
  if (c.type === 'liquidation' && !(c.minUsd >= 0)) return 'minUsd must be ≥ 0';
  if (c.type === 'strategy-event') {
    try {
      new RegExp(c.pattern, c.flags);
    } catch {
      return 'invalid regex';
    }
  }
  if (r.actions !== undefined && (typeof r.actions !== 'object' || r.actions === null)) return 'actions must be an object';
  if (r.actions?.webhook && !isHttpUrl(r.actions.webhook.url)) return 'webhook url must be http(s)';
  return undefined;
}

function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}
