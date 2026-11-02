/**
 * Kumo AI on NVIDIA's kumo-relational model (KumoRFM, in-context predictions on structured data).
 *
 * Question asked for the latest closed candle: "within the next H candles, does price reach close ± k·ATR?" for
 * k = 1, 2, 3 in both directions. The request carries this market's own recent history as labelled context rows
 * (the same question answered for ~200 past candles, from the same causal features), so the model learns how THIS
 * market behaves before predicting the six rows for now. Direction = the side with the higher +1 ATR probability;
 * how far = the furthest level still above 50 %. Every probability is shown next to its base rate in the context, so
 * the panel says when the model has nothing to add.
 *
 * Request shape follows NVIDIA's documented binary_classification example (instance table + related table +
 * relationship, arrays format). The response parser is tolerant: NVIDIA does not document the REST response.
 */
import type { ExpBar } from '../indicators/expansion';
import { LiquidityEngine } from '../indicators/liquidityMap';
import type { KumoForecast } from './kumo';

export const KUMO_LEVELS = [1, 2, 3] as const;
export const KUMO_HORIZON = 24;
const MAX_ANCHORS = 200;

export interface KumoFeatures {
  ret5: number;
  ret20: number;
  ret100: number;
  rangePos: number;
  atrPct: number;
  emaDev: number;
  rsi: number;
  poolUp: number;
  poolDn: number;
  strUp: number;
  strDn: number;
  lastSweep: number;
  htf: number;
}
const FEATURE_KEYS: Array<keyof KumoFeatures> = ['ret5', 'ret20', 'ret100', 'rangePos', 'atrPct', 'emaDev', 'rsi', 'poolUp', 'poolDn', 'strUp', 'strDn', 'lastSweep', 'htf'];

const finite = (x: number, dflt = 0) => (Number.isFinite(x) ? +x.toFixed(4) : dflt);

/** Causal features for every candle (index-aligned with bars; undefined during warm-up). */
export function kumoFeatures(bars: readonly ExpBar[]): Array<KumoFeatures | undefined> {
  const e = new LiquidityEngine();
  const out: Array<KumoFeatures | undefined> = [];
  let ema50 = NaN;
  let ema200 = NaN;
  let gain = NaN;
  let loss = NaN;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    e.push(b);
    ema50 = Number.isFinite(ema50) ? ema50 + ((b.c - ema50) * 2) / 51 : b.c;
    ema200 = Number.isFinite(ema200) ? ema200 + ((b.c - ema200) * 2) / 201 : b.c;
    if (i > 0) {
      const ch = b.c - bars[i - 1].c;
      const g = Math.max(0, ch);
      const l = Math.max(0, -ch);
      gain = Number.isFinite(gain) ? gain + (g - gain) / 14 : g;
      loss = Number.isFinite(loss) ? loss + (l - loss) / 14 : l;
    }
    const atr = e.atr;
    if (i < 120 || !(atr > 0)) {
      out.push(undefined);
      continue;
    }
    const back = (n: number) => (b.c - bars[i - n].c) / atr;
    const win = bars.slice(i - 99, i + 1);
    const hi = Math.max(...win.map((x) => x.h));
    const lo = Math.min(...win.map((x) => x.l));
    const { above, below } = e.nearest(b.c);
    const last = e.sweeps[e.sweeps.length - 1];
    const recent = last && last.t >= bars[Math.max(0, i - 19)].t ? last : undefined;
    out.push({
      ret5: finite(back(5)),
      ret20: finite(back(20)),
      ret100: finite(back(100)),
      rangePos: finite((b.c - lo) / (hi - lo || 1), 0.5),
      atrPct: finite((atr / b.c) * 100),
      emaDev: finite((b.c - ema50) / atr),
      rsi: finite(loss > 0 ? 100 - 100 / (1 + gain / loss) : 100, 50),
      poolUp: finite(above ? (above.price - b.c) / atr : 20, 20),
      poolDn: finite(below ? (b.c - below.price) / atr : 20, 20),
      strUp: finite(above?.strength ?? 0),
      strDn: finite(below?.strength ?? 0),
      lastSweep: recent ? (recent.pool.side === 'sell' ? 1 : -1) * (recent.how === 'sweep' ? 1 : 0.5) : 0,
      htf: ema200 > 0 ? (ema50 > ema200 ? 1 : ema50 < ema200 ? -1 : 0) : 0,
    });
  }
  return out;
}

/** Did price touch close + dir·k·ATR within the next `h` candles? (undefined when not enough future candles). */
export function reachLabel(bars: readonly ExpBar[], i: number, dir: 1 | -1, k: number, atr: number, h = KUMO_HORIZON): boolean | undefined {
  if (i + h >= bars.length) return undefined;
  const lvl = bars[i].c + dir * k * atr;
  for (let j = i + 1; j <= i + h; j++) if (dir > 0 ? bars[j].h >= lvl : bars[j].l <= lvl) return true;
  return false;
}

/** ATR (14, Wilder-style EMA) at every candle. */
function atrSeries(bars: readonly ExpBar[]): number[] {
  const out: number[] = [];
  let a = NaN;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const p = bars[i - 1];
    const tr = p ? Math.max(b.h - b.l, Math.abs(b.h - p.c), Math.abs(b.l - p.c)) : b.h - b.l;
    a = Number.isFinite(a) ? a + (tr - a) / 14 : tr;
    out.push(a);
  }
  return out;
}

export interface KumoRequest {
  payload: Record<string, unknown>;
  /** Predict rows in order: instance id → (dir, k). */
  rows: Array<{ id: number; dir: 1 | -1; k: number }>;
  /** Base rate of each (dir, k) label in the context rows. */
  base: Record<string, number>;
  price: number;
  atr: number;
  anchors: number;
}

const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
const keyOf = (dir: 1 | -1, k: number) => `${dir > 0 ? 'up' : 'down'}${k}`;

/** Builds the kumo-relational request for the latest closed candle (undefined when history is too short). */
export function buildKumoRelational(bars: readonly ExpBar[], marketId = 1): KumoRequest | undefined {
  const n = bars.length;
  if (n < 300) return undefined;
  const feats = kumoFeatures(bars);
  const atrs = atrSeries(bars);
  const now = n - 1;
  const fNow = feats[now];
  if (!fNow) return undefined;
  const firstOk = feats.findIndex((f) => !!f);
  const lastCtx = now - KUMO_HORIZON - 1;
  if (lastCtx - firstOk < 60) return undefined;
  const step = Math.max(1, Math.ceil((lastCtx - firstOk) / MAX_ANCHORS));

  const instCols = ['instance_id', 'anchor_time', 'market_id', 'label'];
  const relCols = ['instance_id', 'market_id', 'direction', 'level_atr', ...FEATURE_KEYS];
  const ctxInst: unknown[][] = [];
  const ctxRel: unknown[][] = [];
  const counts: Record<string, { y: number; n: number }> = {};
  let id = 0;
  let anchors = 0;
  for (let i = lastCtx; i >= firstOk && anchors < MAX_ANCHORS; i -= step) {
    const f = feats[i];
    if (!f) continue;
    anchors++;
    for (const dir of [1, -1] as const)
      for (const k of KUMO_LEVELS) {
        const y = reachLabel(bars, i, dir, k, atrs[i]);
        if (y === undefined) continue;
        const key = keyOf(dir, k);
        counts[key] = { y: (counts[key]?.y ?? 0) + (y ? 1 : 0), n: (counts[key]?.n ?? 0) + 1 };
        ctxInst.push([id, iso(bars[i].t), marketId, y]);
        ctxRel.push([id, marketId, dir > 0 ? 'up' : 'down', k, ...FEATURE_KEYS.map((c) => f[c])]);
        id++;
      }
  }
  const rows: KumoRequest['rows'] = [];
  const predInst: unknown[][] = [];
  const predRel: unknown[][] = [];
  for (const dir of [1, -1] as const)
    for (const k of KUMO_LEVELS) {
      rows.push({ id, dir, k });
      predInst.push([id, iso(bars[now].t), marketId]);
      predRel.push([id, marketId, dir > 0 ? 'up' : 'down', k, ...FEATURE_KEYS.map((c) => fNow[c])]);
      id++;
    }
  const num = (stype = 'numerical') => ({ dtype: 'float64', stype });
  const payload = {
    model: 'kumo-relational',
    task: {
      kind: 'binary_classification',
      target: { column_name: 'label', dtype: 'bool', classes: ['false', 'true'], positive_class: 'true' },
      entity_table_names: ['bars'],
      anchor_time_column: 'anchor_time',
    },
    schema: {
      instance_table: {
        columns: {
          instance_id: { dtype: 'int64', stype: 'ID', nullable: false },
          anchor_time: { dtype: 'timestamp[us]', stype: 'timestamp', nullable: false },
          market_id: { dtype: 'int64', stype: 'ID', nullable: false },
          label: { dtype: 'bool', stype: 'categorical' },
        },
        primary_key: 'instance_id',
      },
      related_tables: {
        bars: {
          columns: {
            instance_id: { dtype: 'int64', stype: 'ID', nullable: false },
            market_id: { dtype: 'int64', stype: 'ID', nullable: false },
            direction: { dtype: 'string', stype: 'categorical' },
            level_atr: num(),
            ...Object.fromEntries(FEATURE_KEYS.map((c) => [c, num()])),
          },
          primary_key: ['instance_id', 'market_id'],
        },
      },
      relationships: [{ source_columns: ['instance_id', 'market_id'], target_table: 'bars', target_columns: ['instance_id', 'market_id'] }],
    },
    context: {
      instance_table: { format: 'arrays', columns: instCols, rows: ctxInst },
      related_tables: { bars: { format: 'arrays', columns: relCols, rows: ctxRel } },
    },
    predict: {
      instance_table: { format: 'arrays', columns: instCols.slice(0, 3), rows: predInst },
      related_tables: { bars: { format: 'arrays', columns: relCols, rows: predRel } },
    },
    output: { fields: ['prediction', 'probabilities'] },
  };
  const base = Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, v.y / v.n]));
  return { payload, rows, base, price: bars[now].c, atr: atrs[now], anchors };
}

/** P(true) from one prediction item, whatever shape NVIDIA uses for it. */
function pTrue(item: unknown): number | undefined {
  if (item === null || typeof item !== 'object') return undefined;
  const o = item as Record<string, unknown>;
  const pr = o.probabilities ?? o.probability ?? o.scores;
  if (Array.isArray(pr)) {
    if (pr.length === 2 && pr.every((x) => typeof x === 'number')) return pr[1] as number;
    for (const x of pr) if (x && typeof x === 'object') {
      const r = x as Record<string, unknown>;
      if (String(r.class ?? r.label ?? r.name).toLowerCase() === 'true') return Number(r.probability ?? r.score ?? r.value);
    }
  } else if (pr && typeof pr === 'object') {
    const r = pr as Record<string, unknown>;
    const v = r.true ?? r.True ?? r.TRUE ?? r['1'];
    if (v !== undefined) return Number(v);
  } else if (typeof pr === 'number') return pr;
  for (const k of ['probability_true', 'probability_True', 'TRUE_PROB', 'true_prob', 'p_true']) if (typeof o[k] === 'number') return o[k] as number;
  if (typeof o.score === 'number') return o.score;
  return undefined;
}

/** Shape of an unexpected response (keys only, never values) for the error message. */
export function describeShape(x: unknown, depth = 0): string {
  if (Array.isArray(x)) return `[${x.length ? describeShape(x[0], depth + 1) : ''}]`;
  if (x && typeof x === 'object') return depth > 2 ? '{…}' : `{${Object.keys(x).slice(0, 8).map((k) => `${k}: ${describeShape((x as Record<string, unknown>)[k], depth + 1)}`).join(', ')}}`;
  return typeof x;
}

/** Maps the response to P(reach) per predict row; throws with the response shape when it cannot. */
export function parseKumoRelational(res: unknown, req: Pick<KumoRequest, 'rows'>): Map<string, number> {
  const r = res as Record<string, unknown> | unknown[];
  const list = (Array.isArray(r) ? r : (r?.predictions ?? r?.results ?? r?.data ?? r?.output ?? (r as Record<string, unknown>)?.rows)) as unknown;
  const items = Array.isArray(list) ? list : list && typeof list === 'object' && Array.isArray((list as Record<string, unknown>).predictions) ? ((list as Record<string, unknown>).predictions as unknown[]) : undefined;
  if (!items || items.length < req.rows.length) throw new Error(`Unexpected Kumo response shape: ${describeShape(res)}`);
  const out = new Map<string, number>();
  req.rows.forEach((row, i) => {
    const byId = items.find((it) => {
      const o = it as Record<string, unknown>;
      return o && (Number(o.instance_id ?? o.id ?? o.entity ?? o.ENTITY) === row.id);
    });
    const byIndex = items.find((it) => Number((it as Record<string, unknown>)?.row_index) === i);
    const p = pTrue(byId ?? byIndex ?? items[i]);
    if (p === undefined || !Number.isFinite(p)) throw new Error(`Kumo response has no probability for row ${i}: ${describeShape(res)}`);
    out.set(keyOf(row.dir, row.k), Math.min(1, Math.max(0, p > 1 ? p / 100 : p)));
  });
  return out;
}

/** Direction, distance and invalidation from the six probabilities. */
export function kumoRelationalForecast(p: Map<string, number>, req: Pick<KumoRequest, 'base' | 'price' | 'atr'>, fmt: (x: number) => string = (x) => String(+x.toPrecision(8))): KumoForecast {
  const P = (dir: 1 | -1, k: number) => p.get(keyOf(dir, k)) ?? NaN;
  const B = (dir: 1 | -1, k: number) => req.base[keyOf(dir, k)];
  const up1 = P(1, 1);
  const dn1 = P(-1, 1);
  const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(0)} %` : '—');
  const lines = ([1, -1] as const).flatMap((d) => KUMO_LEVELS.map((k) => `${d > 0 ? '+' : '−'}${k} ATR (${fmt(req.price + d * k * req.atr)}): ${pct(P(d, k))} vs base rate ${pct(B(d, k))}`));
  if (!(Math.abs(up1 - dn1) >= 0.05)) {
    return {
      dir: 'range',
      target: req.price + req.atr,
      invalidation: req.price - req.atr,
      horizonBars: KUMO_HORIZON,
      confidence: Math.min(up1, dn1),
      path: [],
      reasons: lines.slice(0, 1).concat(lines.slice(3, 4)),
      risks: ['Both directions about equally likely: no directional call.'],
      summary: `Kumo sees no favoured side: +1 ATR ${pct(up1)} vs −1 ATR ${pct(dn1)} within ${KUMO_HORIZON} candles — expect a range of about ±1 ATR.`,
    };
  }
  const dir: 1 | -1 = up1 > dn1 ? 1 : -1;
  let k = 1;
  for (const lvl of KUMO_LEVELS) if (P(dir, lvl) >= 0.5) k = lvl;
  const edge = P(dir, k) - B(dir, k);
  return {
    dir: dir > 0 ? 'up' : 'down',
    target: req.price + dir * k * req.atr,
    invalidation: req.price - dir * req.atr,
    horizonBars: KUMO_HORIZON,
    confidence: P(dir, k),
    path: KUMO_LEVELS.filter((l) => l !== k).map((l) => ({ price: req.price + dir * l * req.atr, label: `${dir > 0 ? '+' : '−'}${l} ATR ${pct(P(dir, l))}` })),
    reasons: lines,
    risks: Number.isFinite(edge) && edge < 0.05 ? [`Only ${pct(edge)} above this market's base rate — little better than history alone.`] : [],
    summary: `${dir > 0 ? 'Up' : 'Down'} is favoured (${pct(P(dir, 1))} vs ${pct(P(-dir as 1 | -1, 1))} for the other side); furthest level above 50 %: ${dir > 0 ? '+' : '−'}${k} ATR (${fmt(req.price + dir * k * req.atr)}) within ${KUMO_HORIZON} candles.`,
  };
}
