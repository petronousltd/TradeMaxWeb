/**
 * Confluence Suite: port of the user's Pine v6 script. A zero-lag trend line with its slower shadow and the share of
 * recent steps that agree with its direction, power signals (fast / slow zero-lag cross with the trend), trend or range
 * from DMI / ADX, volatility bands with a squeeze mark, and candle colours by volume, trend or momentum.
 * The script has no exits: the record's stop and target are this app's addition. Closed bars only. Pure and DOM-free.
 */
import { type Bar, type Signal, signalTrades, type Trade } from './barTools';
import { atr, dmi, ema, lowest, rsi, sma, stdev } from './library';

export interface CsParams {
  trend: number;
  slope: number;
  window: number;
  fast: number;
  slow: number;
  dmi: number;
  strong: number;
  band: number;
  mult: number;
  squeeze: number;
  candles: 'Off' | 'Volume' | 'Trend' | 'Momentum';
  volMult: number;
  rsi: number;
  /** Record: stop in ATRs and target × risk. */
  sl: number;
  rr: number;
}
export const CS_DEFAULTS: CsParams = { trend: 20, slope: 5, window: 20, fast: 8, slow: 21, dmi: 14, strong: 20, band: 20, mult: 2, squeeze: 50, candles: 'Trend', volMult: 1.5, rsi: 14, sl: 2, rr: 2 };
export type CsPaint = 'bull' | 'bear' | 'volUp' | 'volDown' | 'hot' | 'cold';
export interface CsResult {
  line: number[];
  shadow: number[];
  up: boolean[];
  /** % of the last steps that went the trend's way. */
  agree: number[];
  flips: Array<{ i: number; dir: 1 | -1 }>;
  /** 1 up, −1 down, 0 range; undefined while the averages fill. */
  regime: Array<1 | -1 | 0 | undefined>;
  upper: number[];
  lower: number[];
  bandUp: boolean[];
  tight: boolean[];
  paint: Array<CsPaint | undefined>;
  trades: Trade[];
}

export function runConfluenceSuite(b: readonly Bar[], p: CsParams): CsResult {
  const c = b.map((x) => x.c);
  const d = { open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: c, volume: b.map((x) => x.v), delta: [], time: [] };
  const zero = (len: number) => {
    const lag = Math.floor((len - 1) / 2);
    return ema(c.map((x, i) => 2 * x - (c[i - lag] ?? NaN)), len);
  };
  const line = zero(p.trend), fast = zero(p.fast), slow = zero(p.slow);
  const { plus, minus, adx } = dmi(d, p.dmi, p.dmi);
  const mid = ema(c, p.band), a = atr(d, p.band), sd = stdev(c, p.band);
  const half = a.map((x, i) => ((x + sd[i]) / 2) * p.mult);
  const width = mid.map((m, i) => (m ? (2 * half[i]) / m : 0));
  const narrow = lowest(width, p.squeeze);
  const vol = sma(d.volume, 20), mom = rsi(c, p.rsi);
  const out: CsResult = {
    line, shadow: ema(line, p.trend), up: line.map((x, i) => x > line[i - p.slope]), agree: [], flips: [],
    regime: adx.map((x, i) => (!Number.isFinite(x) ? undefined : x > p.strong ? (plus[i] > minus[i] ? 1 : -1) : 0)),
    upper: mid.map((m, i) => m + half[i]), lower: mid.map((m, i) => m - half[i]), bandUp: mid.map((m, i) => c[i] > m), tight: width.map((w, i) => w <= narrow[i] * 1.05), paint: [], trades: [],
  };
  // The first bar that has every step the trend and its share look at.
  const signals: Signal[] = [];
  const first = line.findIndex(Number.isFinite) + Math.max(p.slope, p.window);
  for (let i = 0; i < b.length; i++) {
    const up = out.up[i];
    const ready = i >= first && first >= p.window;
    let n = 0;
    if (ready) for (let k = i - p.window + 1; k <= i; k++) if (line[k] > line[k - 1] === up) n++;
    out.agree.push(ready ? (100 * n) / p.window : NaN);
    if (ready && i > first && up !== out.up[i - 1]) out.flips.push({ i, dir: up ? 1 : -1 });
    const x = b[i];
    const rising = mom[i] > mom[i - 1];
    out.paint.push(
      p.candles === 'Trend' ? (ready ? (up ? 'bull' : 'bear') : undefined)
      : p.candles === 'Volume' ? (vol[i] > 0 && x.v >= vol[i] * p.volMult ? (x.c >= x.o ? 'volUp' : 'volDown') : undefined)
      : p.candles === 'Momentum' ? (mom[i] > 60 && rising ? 'hot' : mom[i] < 40 && !rising ? 'cold' : undefined)
      : undefined,
    );
    if (!ready) continue;
    const dir = fast[i] > slow[i] && fast[i - 1] <= slow[i - 1] && up ? 1 : fast[i] < slow[i] && fast[i - 1] >= slow[i - 1] && !up ? -1 : 0;
    if (dir) signals.push({ i, dir });
  }
  out.trades = signalTrades(b, signals, a, p.sl, p.rr);
  return out;
}
