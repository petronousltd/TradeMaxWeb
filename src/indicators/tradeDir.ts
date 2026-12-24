/**
 * Trade direction for every strategy: take its trades as they are, or the other side of them.
 *   with     — the strategy's own trades and exits;
 *   opposite — the other side at the same entry, same stop distance and reward : risk;
 *   mirror   — the other side with the stop at the old target and the target at the old stop.
 * A flipped trade is walked forward again on the real bars (it is never the old result with its sign changed).
 * Pure and DOM-free. The button and the drawing: src/ui/perfPanel.ts. Positions has its own copy of the same rules.
 */
export type TradeDirection = 'with' | 'opposite' | 'mirror';
export const TRADE_DIRECTIONS: readonly TradeDirection[] = ['with', 'opposite', 'mirror'];
export const DIRECTION_LABEL: Record<TradeDirection, string> = { with: 'With', opposite: 'Opposite', mirror: 'Mirror' };
export const isTradeDirection = (v: unknown): v is TradeDirection => TRADE_DIRECTIONS.includes(v as TradeDirection);
export const nextDirection = (d: TradeDirection): TradeDirection => TRADE_DIRECTIONS[(TRADE_DIRECTIONS.indexOf(d) + 1) % 3];

/** Reward : risk used when a strategy has no fixed target (it trails or exits on a rule). */
export const FLIP_DEFAULT_RR = 1.5;
/** A flipped trade that reaches neither level is closed at the market after this many bars. */
export const FLIP_MAX_BARS = 500;

export interface DirLevels {
  dir: 1 | -1;
  entry: number;
  /** The stop the trade was opened with (not a trailed or break-even stop). */
  stop: number;
  target?: number;
}
/** The other side's levels; undefined when the trade's own levels are not usable. */
export function flipLevels(t: DirLevels, d: 'opposite' | 'mirror'): Required<DirLevels> | undefined {
  const risk = (t.entry - t.stop) * t.dir;
  if (!(risk > 0) || !Number.isFinite(risk)) return undefined;
  const own = t.target !== undefined && Number.isFinite(t.target) ? (t.target - t.entry) * t.dir : NaN;
  if (own <= 0) return undefined;
  const reward = Number.isFinite(own) ? own : FLIP_DEFAULT_RR * risk;
  const dir = -t.dir as 1 | -1;
  const [sl, tp] = d === 'mirror' ? [reward, risk] : [risk, reward];
  return { dir, entry: t.entry, stop: t.entry - dir * sl, target: t.entry + dir * tp };
}

export interface DirBar {
  o: number;
  h: number;
  l: number;
  c: number;
}
export interface DirTrade extends DirLevels {
  /** Bar the trade was filled on. */
  i: number;
  /** Bar the strategy's own trade ended on (undefined = still open). */
  exitI?: number;
  /** The strategy closed it on the clock (session end, time stop): the flipped trade ends there at the latest. */
  timed?: boolean;
}
export interface FlippedTrade extends Required<DirLevels> {
  i: number;
  end: number;
  exit: number;
  /** Result in R of the flipped trade (its own risk); unrealised while open. */
  r: number;
  how: 'target' | 'stop' | 'time' | 'open';
}

/**
 * Walks one flipped trade from the bar after its fill. A bar touching both levels counts as the stop; an open beyond
 * the stop fills at that open. The fill bar itself is only judged when the trade was filled at its open (otherwise the
 * order of prices inside it is unknown).
 */
export function walkFlipped(bars: readonly DirBar[], t: DirTrade, d: 'opposite' | 'mirror', maxBars = FLIP_MAX_BARS): FlippedTrade | undefined {
  const f = flipLevels(t, d);
  const n = bars.length;
  if (!f || !(t.i >= 0) || t.i >= n) return undefined;
  const risk = Math.abs(f.entry - f.stop);
  const done = (end: number, exit: number, how: FlippedTrade['how']): FlippedTrade => ({ ...f, i: t.i, end, exit, r: ((exit - f.entry) * f.dir) / risk, how });
  const last = Math.min(t.i + maxBars, t.timed && t.exitI !== undefined ? Math.max(t.i, t.exitI) : Infinity);
  const b0 = bars[t.i];
  const first = b0.o === t.entry && b0.c !== t.entry ? t.i : t.i + 1;
  for (let j = first; j < n; j++) {
    const b = bars[j];
    if (f.dir === 1 ? b.l <= f.stop : b.h >= f.stop) return done(j, f.dir === 1 ? Math.min(b.o, f.stop) : Math.max(b.o, f.stop), 'stop');
    if (f.dir === 1 ? b.h >= f.target : b.l <= f.target) return done(j, f.target, 'target');
    if (j >= last) return done(j, b.c, 'time');
  }
  // Closed on the clock on its fill bar, with no bar after it yet.
  if (last <= t.i) return done(t.i, b0.c, 'time');
  return done(n - 1, bars[n - 1].c, 'open');
}

/**
 * The strategy's trades taken on the other side (oldest first). When the strategy itself never holds two trades at
 * once, neither does the flipped version: a trade that starts while the previous flipped one still runs is left out.
 */
export function flipTrades(bars: readonly DirBar[], trades: readonly DirTrade[], d: 'opposite' | 'mirror', maxBars = FLIP_MAX_BARS): FlippedTrade[] {
  const src = [...trades].sort((a, b) => a.i - b.i);
  let single = true;
  for (let k = 1; k < src.length && single; k++) if (src[k].i < (src[k - 1].exitI ?? Infinity)) single = false;
  const out: FlippedTrade[] = [];
  let busy = -1;
  for (const t of src) {
    if (single && t.i < busy) continue;
    const f = walkFlipped(bars, t, d, maxBars);
    if (!f) continue;
    out.push(f);
    busy = f.how === 'open' ? Infinity : f.end;
  }
  return out;
}

/** Mean R with its t-value, for the honest verdict: proven needs ≥ 30 closed trades and t ≥ 2. */
export function dirVerdict(rs: readonly number[]): { n: number; mean: number; t: number; text: string } {
  const n = rs.length;
  if (!n) return { n: 0, mean: 0, t: 0, text: 'no trades' };
  const mean = rs.reduce((a, r) => a + r, 0) / n;
  const sd = n > 1 ? Math.sqrt(rs.reduce((a, r) => a + (r - mean) ** 2, 0) / (n - 1)) : 0;
  const t = sd > 0 ? (mean / sd) * Math.sqrt(n) : 0;
  return { n, mean, t, text: mean > 0 ? (n >= 30 && t >= 2 ? '✓ proven' : '~ not proven') : '✗ losing' };
}
