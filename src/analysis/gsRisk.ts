/**
 * GS Quant risk (Tools → Risk): the request to and the answer from the GS Quant sidecar
 * (bridges/python/gsquant_server.py — Goldman Sachs' open-source gs_quant timeseries library, offline), plus the
 * sizing derived from it. Pure except `requestRisk`.
 *
 *  - Request: daily closes per symbol {t: ms[], c: close[]}, a benchmark symbol, the short / long windows.
 *  - Answer per symbol: last, 1D / 5D / 22D returns %, annualised volatility (short, long, EWMA) %, its percentile in
 *    the last year, daily σ of returns, 1-day historical VaR / CVaR 95 % (% of price), max drawdown over a year,
 *    Sharpe (risk-free 0), 20-day z-score, RSI 14, beta and correlation to the benchmark; and a correlation matrix.
 *  - Volatility stop: k × daily σ × price away (k = 1.5 by default) and the order value that loses `risk` $ there
 *    (before spread and fees) — the same idea as the Prop box's stake, from realised volatility instead of a drawn stop.
 * Desktop: IPC to electron/gsquant.cjs; web: the same IPC over the server; the Vite dev server: /gsquant proxy.
 */

export interface RiskBars {
  t: number[];
  c: number[];
}

export interface RiskRequest {
  series: Record<string, RiskBars>;
  benchmark?: string;
  short?: number;
  long?: number;
  corrMax?: number;
}

export interface SymbolRisk {
  last: number | null;
  points: number;
  asOf: string;
  periodsPerYear: number;
  ret1d: number | null;
  ret5d: number | null;
  ret22d: number | null;
  volShort: number | null;
  volLong: number | null;
  volEwma: number | null;
  volPctile: number | null;
  dailySigma: number | null;
  var95: number | null;
  cvar95: number | null;
  maxDrawdown: number | null;
  sharpe: number | null;
  z20: number | null;
  rsi14: number | null;
  beta: number | null;
  corrBench: number | null;
}

export interface RiskResponse {
  symbols: Record<string, SymbolRisk>;
  skipped: Record<string, string>;
  corr: { symbols: string[]; matrix: Array<Array<number | null>> } | null;
  benchmark: string | null;
  engine: string;
}

export const DAY_MS = 86_400_000;
const NOT_RUNNING = 'GS Quant sidecar not running (start bridges/python/gsquant_server.py on 127.0.0.1:6910)';

/** Daily bars → the request series (finite, positive closes; ascending; one per day). */
export function toRiskBars(bars: ReadonlyArray<{ t: number; c: number }>): RiskBars {
  const byDay = new Map<number, number>();
  for (const b of bars) if (Number.isFinite(b.t) && Number.isFinite(b.c) && b.c > 0) byDay.set(Math.floor(b.t / DAY_MS) * DAY_MS, b.c);
  const days = [...byDay.keys()].sort((a, b) => a - b);
  return { t: days, c: days.map((d) => byDay.get(d)!) };
}

/** The sidecar's JSON text → a checked response (throws on a shape it does not know). */
export function parseRisk(text: string): RiskResponse {
  const j = JSON.parse(text) as Partial<RiskResponse>;
  if (!j || typeof j !== 'object' || typeof j.symbols !== 'object' || j.symbols === null) throw new Error('GS Quant: unexpected answer');
  return { symbols: j.symbols, skipped: j.skipped ?? {}, corr: j.corr ?? null, benchmark: j.benchmark ?? null, engine: j.engine ?? 'gs_quant' };
}

/** Benchmark for a feed: the index / coin its markets move with (undefined = the first symbol). */
export function defaultBenchmark(kind: string, symbols: readonly string[]): string | undefined {
  const pick: Record<string, string> = { vest: 'NDX-USD-PERP', binance: 'BTCUSDT', bybit: 'BTCUSDT', bitget: 'BTCUSDT', okx: 'BTC-USDT-SWAP', hyperliquid: 'BTC', coinbase: 'BTC-USD', kraken: 'PF_XBTUSD', alpaca: 'SPY', finnhub: 'SPY' };
  return pick[kind] ?? symbols[0];
}

/** Volatility stop k × daily σ: distance in price and in %; undefined without σ or price. */
export function volStop(m: Pick<SymbolRisk, 'dailySigma' | 'last'>, k = 1.5): { dist: number; pct: number } | undefined {
  if (!m.dailySigma || !m.last || !(m.dailySigma > 0) || !(m.last > 0) || !(k > 0)) return undefined;
  return { dist: k * m.dailySigma * m.last, pct: k * m.dailySigma * 100 };
}

/** Order value (USD) that loses `riskUsd` at the volatility stop (before spread and fees). */
export function orderValueFor(riskUsd: number, m: Pick<SymbolRisk, 'dailySigma' | 'last'>, k = 1.5): number | undefined {
  const s = volStop(m, k);
  return s && riskUsd > 0 ? riskUsd / (s.pct / 100) : undefined;
}

/** Volatility regime from the percentile of the short-window volatility over the last year. */
export function volRegime(pctile: number | null): 'low' | 'normal' | 'high' | 'extreme' | undefined {
  if (pctile === null || !Number.isFinite(pctile)) return undefined;
  return pctile >= 95 ? 'extreme' : pctile >= 75 ? 'high' : pctile <= 25 ? 'low' : 'normal';
}

/** Sends the request: the desktop / web bridge when present, else the dev server's /gsquant proxy. */
export async function requestRisk(req: RiskRequest, opts: { fetch?: typeof fetch } = {}): Promise<RiskResponse> {
  const bridge = (globalThis as unknown as { trademaxDesktop?: { gsquant?: { risk: (p: RiskRequest) => Promise<string> } } }).trademaxDesktop?.gsquant;
  if (bridge) return parseRisk(await bridge.risk(req));
  let r: Response;
  try {
    r = await (opts.fetch ?? fetch)('/gsquant/risk', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req) });
  } catch {
    throw new Error(NOT_RUNNING);
  }
  const text = await r.text();
  if (!r.ok) {
    if (r.status >= 500 && !text.trim().startsWith('{')) throw new Error(NOT_RUNNING);
    let detail = '';
    try {
      detail = String((JSON.parse(text) as { error?: string }).error ?? '');
    } catch {
      /* not JSON */
    }
    throw new Error(`GS Quant HTTP ${r.status}${detail ? `: ${detail}` : ''}`);
  }
  return parseRisk(text);
}
