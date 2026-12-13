/**
 * Alerts on drawings: "price crosses this line" (sloped/extended lines are evaluated at the TRADE time) and
 * "price enters/exits this zone". Pure: feed it trades with onTrade(); it returns the messages that fired.
 */
import type { TP } from '../analysis/drawings';
import { BarLike, drtFibPlan, drtPredFibPlan, fibExtension, fibRetracement, lineAt, pitchfork, regressionChannel, segmentPriceAt } from './geometry';
import { DObj, KeyValueStore, TOOL_BY_KIND, displayName } from './model';

export interface AlertLine {
  a: TP;
  b: TP;
  extendLeft: boolean;
  extendRight: boolean;
  label: string;
  /** Horizontal lines are defined for all t. */
  horizontal?: number;
  /** Horizontal ray: defined for t ≥ from. */
  from?: number;
}

export interface AlertZone {
  /** Lower/upper boundary price at time t. */
  bounds(t: number): { lo: number; hi: number } | undefined;
}

export interface GeoCtx {
  bars: BarLike[];
  barMs: number;
}

/** Lines of a drawing that a "cross" alert watches. */
export function alertLines(d: DObj, ctx: GeoCtx): AlertLine[] {
  const s = d.style;
  const [a, b, c] = [d.pts[0], d.pts[1] ?? d.pts[0], d.pts[2] ?? d.pts[0]];
  const L = (a: TP, b: TP, label: string, extL = !!s.extendLeft, extR = !!s.extendRight): AlertLine => ({ a, b, extendLeft: extL, extendRight: extR, label });
  const H = (p: number, label: string, from?: number): AlertLine => ({ a: { t: 0, p }, b: { t: 1, p }, extendLeft: true, extendRight: true, label, horizontal: p, from });
  switch (d.kind) {
    case 'trendline':
    case 'ray':
    case 'extended':
      return [L(a, b, 'line')];
    case 'hline':
    case 'cross':
      return [H(a.p, 'level')];
    case 'hray':
      return [H(a.p, 'ray', a.t)];
    case 'channel': {
      const off = c.p - lineAt(a, b, c.t);
      return [L(a, b, 'channel line 1'), L({ t: a.t, p: a.p + off }, { t: b.t, p: b.p + off }, 'channel line 2')];
    }
    case 'flattop':
      return [L(a, b, 'sloped line'), L({ t: a.t, p: c.p }, { t: b.t, p: c.p }, 'flat line')];
    case 'disjoint':
      return [L(a, b, 'line 1'), L({ t: a.t, p: c.p }, { t: b.t, p: c.p - (b.p - a.p) }, 'line 2')];
    case 'regression': {
      const rc = regressionChannel(ctx.bars, a.t, b.t, ctx.barMs);
      if (!rc) return [];
      const sh = (q: TP, k: number) => ({ t: q.t, p: q.p + k * rc.offset });
      return [L(sh(rc.a, 1), sh(rc.b, 1), 'upper band'), L(rc.a, rc.b, 'regression line'), L(sh(rc.a, -1), sh(rc.b, -1), 'lower band')];
    }
    case 'pitchfork':
    case 'schiff':
    case 'modschiff': {
      const pf = pitchfork(a, b, c, d.kind === 'pitchfork' ? 'andrews' : d.kind);
      const ext = s.extendRight !== false;
      return [L(pf.median[0], pf.median[1], 'median', false, ext), L(pf.upper[0], pf.upper[1], 'upper', false, ext), L(pf.lower[0], pf.lower[1], 'lower', false, ext)];
    }
    case 'fib':
      return fibRetracement(a, b, d.levels ?? []).map((l) => H(l.price, `fib ${l.ratio}`));
    case 'fibext':
      return fibExtension(a, b, c, d.levels ?? []).map((l) => H(l.price, `ext ${l.ratio}`));
    case 'offib':
      return (d.levels ?? [0, 0.382, 0.618, 1, 1.272, 1.618]).map((r) => H(a.p + (b.p - a.p) * r, Math.abs(r - 1.618) < 1e-9 ? `OF Fib ${b.p >= a.p ? 'buy' : 'sell'} stop 1.618` : `OF Fib ${+r.toFixed(3)}`));
    case 'drtfib': {
      const hi = Math.max(a.p, b.p), lo = Math.min(a.p, b.p);
      const plan = drtFibPlan(a, b, s.drtModel ?? 'continuation');
      return [
        ...(d.levels ?? [1, 0.75, 0.5, 0.25, 0]).map((f) => H(lo + f * (hi - lo), f === 1 ? 'DRH' : f === 0 ? 'DRL' : `${Math.round(f * 100)}DRT`)),
        H(plan.entry, `ENTRY ${plan.dir === 1 ? 'BUY' : 'SELL'}`),
      ];
    }
    case 'drtpredfib': {
      const plan = drtPredFibPlan(a, b, ctx.bars, ctx.barMs, s.drtTarget ?? '50');
      const lv = plan.levels;
      const name = (f: number) => (f === 1 ? 'DRH' : f === 0 ? 'DRL' : `${+(f * 100).toFixed(1)}DRT`);
      return [
        ...(d.levels ?? [1, 0.75, 0.5, 0.25, 0]).map((f) => H(lv.lo + f * (lv.hi - lv.lo), name(f))),
        ...(plan.cons?.devs ?? []).map((dv) => H(dv.p, `${plan.dir === -1 ? '−' : '+'}${dv.n} dev`)),
      ];
    }
    default:
      return [];
  }
}

/** Zone of a drawing for enter/exit alerts (price band; time-unbounded for boxes). */
export function alertZone(d: DObj, ctx: GeoCtx): AlertZone | undefined {
  const [a, b] = [d.pts[0], d.pts[1] ?? d.pts[0]];
  switch (d.kind) {
    case 'rect':
    case 'pricerange':
    case 'dprange': {
      const lo = Math.min(a.p, b.p), hi = Math.max(a.p, b.p);
      return { bounds: () => ({ lo, hi }) };
    }
    case 'channel':
    case 'flattop':
    case 'disjoint':
    case 'regression': {
      const ls = alertLines(d, ctx).filter((l) => l.label !== 'regression line');
      if (ls.length < 2) return undefined;
      return {
        bounds: (t) => {
          const p1 = segmentPriceAt(ls[0].a, ls[0].b, t, true, true);
          const p2 = segmentPriceAt(ls[ls.length - 1].a, ls[ls.length - 1].b, t, true, true);
          if (p1 === undefined || p2 === undefined) return undefined;
          return { lo: Math.min(p1, p2), hi: Math.max(p1, p2) };
        },
      };
    }
    default:
      return undefined;
  }
}

/** Price of an alert line at time t, or undefined when the line does not exist there. */
export function alertLinePriceAt(l: AlertLine, t: number): number | undefined {
  if (l.horizontal !== undefined) return l.from !== undefined && t < l.from ? undefined : l.horizontal;
  return segmentPriceAt(l.a, l.b, t, l.extendLeft, l.extendRight);
}

export type DrawingAlertCondition = 'cross' | 'cross-up' | 'cross-down' | 'enter' | 'exit' | 'enter-exit';

export interface DrawingAlertRule {
  id: string;
  drawingId: string;
  condition: DrawingAlertCondition;
  /** Disable after the first firing. */
  once?: boolean;
  /** Minimum event-time gap between firings (default 30 s). */
  cooldownMs?: number;
  enabled: boolean;
  /** Snapshot of the drawing name for messages when the drawing is gone. */
  label?: string;
  lastFired?: number;
}

export interface TradeLike {
  ts: number;
  price: number;
}

export interface FiredDrawingAlert {
  ruleId: string;
  drawingId: string;
  ts: number;
  price: number;
  text: string;
}

/**
 * Evaluates drawing alert rules on a trade stream. A line cross needs the previous trade: price was strictly
 * on one side of the line at the previous trade's time and is on/over the other side at this trade's time.
 */
export class DrawingAlertEvaluator {
  rules: DrawingAlertRule[] = [];
  private prev?: TradeLike;
  private inside = new Map<string, boolean>();

  add(rule: DrawingAlertRule): void {
    this.rules = [...this.rules.filter((r) => r.id !== rule.id), rule];
  }

  remove(id: string): void {
    this.rules = this.rules.filter((r) => r.id !== id);
    this.inside.delete(id);
  }

  removeForDrawing(drawingId: string): void {
    for (const r of this.rules.filter((r) => r.drawingId === drawingId)) this.remove(r.id);
  }

  /** Forget the previous trade (feed/symbol change). */
  reset(): void {
    this.prev = undefined;
    this.inside.clear();
  }

  onTrade(tr: TradeLike, resolve: (id: string) => DObj | undefined, ctx: GeoCtx): FiredDrawingAlert[] {
    const out: FiredDrawingAlert[] = [];
    const prev = this.prev;
    this.prev = { ts: tr.ts, price: tr.price };
    for (const r of this.rules) {
      if (!r.enabled) continue;
      const d = resolve(r.drawingId);
      if (!d || d.hidden) continue;
      // tr.ts < lastFired = replay rewound: the cooldown no longer applies.
      if (r.lastFired !== undefined && tr.ts >= r.lastFired && tr.ts - r.lastFired < (r.cooldownMs ?? 30_000)) {
        // Still track zone state during cooldown so a later enter/exit is detected correctly.
        if (r.condition === 'enter' || r.condition === 'exit' || r.condition === 'enter-exit') this.zoneState(r, d, tr, ctx);
        continue;
      }
      const name = displayName(d);
      let msg: string | undefined;
      if (r.condition === 'cross' || r.condition === 'cross-up' || r.condition === 'cross-down') {
        if (!prev) continue;
        for (const l of alertLines(d, ctx)) {
          const lp = alertLinePriceAt(l, prev.ts), ln = alertLinePriceAt(l, tr.ts);
          if (lp === undefined || ln === undefined) continue;
          const up = prev.price < lp && tr.price >= ln;
          const down = prev.price > lp && tr.price <= ln;
          if ((up && r.condition !== 'cross-down') || (down && r.condition !== 'cross-up')) {
            msg = `${name}: price crossed ${up ? 'above' : 'below'} ${l.label} at ${fmt(ln)} (last ${fmt(tr.price)})`;
            break;
          }
        }
      } else {
        const ch = this.zoneState(r, d, tr, ctx);
        if (ch === 'enter' && (r.condition === 'enter' || r.condition === 'enter-exit')) msg = `${name}: price entered the zone at ${fmt(tr.price)}`;
        if (ch === 'exit' && (r.condition === 'exit' || r.condition === 'enter-exit')) msg = `${name}: price left the zone at ${fmt(tr.price)}`;
      }
      if (msg) {
        r.lastFired = tr.ts;
        if (r.once) r.enabled = false;
        out.push({ ruleId: r.id, drawingId: r.drawingId, ts: tr.ts, price: tr.price, text: msg });
      }
    }
    return out;
  }

  private zoneState(r: DrawingAlertRule, d: DObj, tr: TradeLike, ctx: GeoCtx): 'enter' | 'exit' | undefined {
    const z = alertZone(d, ctx);
    const b = z?.bounds(tr.ts);
    if (!b) return undefined;
    const now = tr.price >= b.lo && tr.price <= b.hi;
    const was = this.inside.get(r.id);
    this.inside.set(r.id, now);
    if (was === undefined || was === now) return undefined;
    return now ? 'enter' : 'exit';
  }
}

/** Default condition for a drawing (line tools → cross, zones → enter/exit). */
export function defaultCondition(d: DObj): DrawingAlertCondition | undefined {
  const a = TOOL_BY_KIND.get(d.kind)?.alert;
  if (!a) return undefined;
  return a === 'zone' ? 'enter-exit' : 'cross';
}

function fmt(x: number): string {
  const a = Math.abs(x);
  return x.toFixed(a >= 1 ? 2 : 6);
}

// ── Persistence ──────────────────────────────────────────────────────────────

export const alertsKey = (symbol: string) => `trademax.drawalerts.${symbol.toUpperCase()}`;

const CONDS: DrawingAlertCondition[] = ['cross', 'cross-up', 'cross-down', 'enter', 'exit', 'enter-exit'];

export function saveAlertRules(store: KeyValueStore, symbol: string, rules: DrawingAlertRule[]): void {
  store.setItem(alertsKey(symbol), JSON.stringify({ version: 1, rules }));
}

export function loadAlertRules(store: KeyValueStore, symbol: string): DrawingAlertRule[] {
  const s = store.getItem(alertsKey(symbol));
  if (!s) return [];
  try {
    const raw = JSON.parse(s) as { rules?: unknown[] };
    return (raw.rules ?? []).filter(
      (r): r is DrawingAlertRule =>
        !!r && typeof r === 'object' && typeof (r as DrawingAlertRule).id === 'string' && typeof (r as DrawingAlertRule).drawingId === 'string' && CONDS.includes((r as DrawingAlertRule).condition),
    );
  } catch {
    return [];
  }
}
