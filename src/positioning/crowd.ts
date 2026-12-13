import { oiRegime, OiRegime } from '../core/institutional';
import { annualiseFunding, closedKlines, fundingIntervalOf, type RawFundingInfo, type RawKline } from '../analysis/scanner';

/**
 * Crowd vs. large-trader positioning from free exchange statistics (crypto perpetuals).
 * These are the only *direct* retail-vs-large-player positioning numbers published for free:
 *  - Binance "top traders" = the top 20% of accounts by margin balance (proxy for large / professional players)
 *  - Binance "global" account ratio = all accounts (dominated by retail)
 *  - Bybit account ratio = all accounts on a second venue
 * Plus open interest, funding and taker buy/sell volume. Endpoints verified live (CORS-enabled).
 */

export interface CrowdSnapshot {
  symbol: string;
  at: number;
  /** % of all accounts net long (retail proxy). */
  crowdLongPct?: number;
  /** % of top-trader *positions* (by size) long (large-player proxy). */
  topPositionLongPct?: number;
  /** % of top-trader accounts long. */
  topAccountLongPct?: number;
  bybitLongPct?: number;
  /** topPositionLongPct − crowdLongPct, in percentage points. > 0: big money more long than the crowd. */
  smartMinusCrowd?: number;
  openInterest?: number;
  oiChange1h?: number;
  oiChange4h?: number;
  priceChange1h?: number;
  regime1h?: OiRegime;
  fundingRate?: number;
  fundingAnnualPct?: number;
  markPrice?: number;
  takerBuySell5m?: number;
  /** OI history (5m) for a sparkline: [ts, OI value in USD]. */
  oiHistory: Array<[number, number]>;
  /** Plain-language read, most important first. */
  notes: string[];
  errors: string[];
}

const BIN = 'https://fapi.binance.com';

/** Maps venue-specific symbols to a Binance USDⓈ-M symbol (BTC-USDT-SWAP, PF_XBTUSD, BTC-PERPETUAL, BTC → BTCUSDT). */
export function toBinanceSymbol(sym: string): string {
  // Bitfinex pairs: lowercase 't' prefix and perp legs (tBTCUSD, tBTCF0:USTF0, tDOGE:USD).
  const bfx = /^t([A-Z0-9]+?)(F0)?:?(USTF0|UST|USD)?$/.exec(sym);
  let base = (bfx ? bfx[1] : sym).toUpperCase().replace(/^PF_/, '');
  base = base.replace(/[-_](SWAP|PERPETUAL|PERP)$/, '').replace(/[-_]?(USDT|USDC|USD)$/, '').replace(/[-_]/g, '');
  if (base === 'XBT') base = 'BTC';
  return `${base}USDT`;
}

async function json<T>(url: string): Promise<T> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url.split('?')[0].split('/').pop()}`);
  return (await r.json()) as T;
}

// Funding intervals change rarely; one all-symbol fetch an hour is plenty.
let fundingInfoCache: { at: number; p: Promise<RawFundingInfo[]> } | undefined;
function fundingInfo(): Promise<RawFundingInfo[]> {
  if (!fundingInfoCache || Date.now() - fundingInfoCache.at > 3_600_000) {
    const p = json<RawFundingInfo[]>(`${BIN}/fapi/v1/fundingInfo`);
    fundingInfoCache = { at: Date.now(), p };
    p.catch(() => (fundingInfoCache = undefined));
  }
  return fundingInfoCache.p;
}

export async function fetchCrowd(symbol: string): Promise<CrowdSnapshot> {
  const s = toBinanceSymbol(symbol);
  const snap: CrowdSnapshot = { symbol: s, at: Date.now(), oiHistory: [], notes: [], errors: [] };
  const pct = (x: string | undefined) => (x === undefined ? undefined : Number(x) * 100);

  const tasks: Array<Promise<void>> = [
    json<Array<{ longAccount: string }>>(`${BIN}/futures/data/globalLongShortAccountRatio?symbol=${s}&period=5m&limit=1`).then((d) => {
      snap.crowdLongPct = pct(d.at(-1)?.longAccount);
    }),
    json<Array<{ longAccount: string }>>(`${BIN}/futures/data/topLongShortPositionRatio?symbol=${s}&period=5m&limit=1`).then((d) => {
      snap.topPositionLongPct = pct(d.at(-1)?.longAccount);
    }),
    json<Array<{ longAccount: string }>>(`${BIN}/futures/data/topLongShortAccountRatio?symbol=${s}&period=5m&limit=1`).then((d) => {
      snap.topAccountLongPct = pct(d.at(-1)?.longAccount);
    }),
    json<Array<{ sumOpenInterest: string; sumOpenInterestValue: string; timestamp: number }>>(
      `${BIN}/futures/data/openInterestHist?symbol=${s}&period=5m&limit=288`,
    ).then((d) => {
      snap.oiHistory = d.map((x) => [x.timestamp, Number(x.sumOpenInterestValue)]);
      const oi = d.map((x) => Number(x.sumOpenInterest));
      const last = oi.at(-1);
      snap.openInterest = last;
      if (last !== undefined && oi.length > 12) snap.oiChange1h = last / oi[oi.length - 13] - 1;
      if (last !== undefined && oi.length > 48) snap.oiChange4h = last / oi[oi.length - 49] - 1;
    }),
    json<{ lastFundingRate: string; markPrice: string }>(`${BIN}/fapi/v1/premiumIndex?symbol=${s}`).then(async (d) => {
      snap.fundingRate = Number(d.lastFundingRate);
      snap.markPrice = Number(d.markPrice);
      // Most symbols fund every 8h, but some every 4h/1h (listed in fundingInfo); fall back to 8h if it fails.
      const info = await fundingInfo().catch(() => [] as RawFundingInfo[]);
      snap.fundingAnnualPct = annualiseFunding(snap.fundingRate, fundingIntervalOf(info, s));
    }),
    // 14 bars: the last is still forming and is dropped, leaving 13 closed closes spanning 1h.
    json<RawKline[]>(`${BIN}/fapi/v1/klines?symbol=${s}&interval=5m&limit=14`).then((raw) => {
      const d = closedKlines(raw).slice(-13);
      if (d.length === 13) snap.priceChange1h = Number(d[12][4]) / Number(d[0][4]) - 1; // index 4 = close
    }),
    json<Array<{ buySellRatio: string }>>(`${BIN}/futures/data/takerlongshortRatio?symbol=${s}&period=5m&limit=1`).then((d) => {
      snap.takerBuySell5m = Number(d.at(-1)?.buySellRatio);
    }),
    json<{ result?: { list?: Array<{ buyRatio: string }> } }>(
      `https://api.bybit.com/v5/market/account-ratio?category=linear&symbol=${s}&period=1h&limit=1`,
    ).then((d) => {
      snap.bybitLongPct = pct(d.result?.list?.[0]?.buyRatio);
    }),
  ];
  const results = await Promise.allSettled(tasks);
  for (const r of results) if (r.status === 'rejected') snap.errors.push(String(r.reason));

  if (snap.topPositionLongPct !== undefined && snap.crowdLongPct !== undefined)
    snap.smartMinusCrowd = snap.topPositionLongPct - snap.crowdLongPct;
  if (snap.priceChange1h !== undefined && snap.oiChange1h !== undefined) snap.regime1h = oiRegime(snap.priceChange1h, snap.oiChange1h);
  snap.notes = interpret(snap);
  return snap;
}

/** Rule-based read of the snapshot. Thresholds are conventional desk heuristics, not guarantees. */
export function interpret(s: CrowdSnapshot): string[] {
  const n: string[] = [];
  if (s.crowdLongPct !== undefined) {
    if (s.crowdLongPct >= 70) n.push(`Crowd ${s.crowdLongPct.toFixed(0)}% long — crowded long; downside squeeze risk (contrarian bearish).`);
    else if (s.crowdLongPct <= 35) n.push(`Crowd only ${s.crowdLongPct.toFixed(0)}% long — crowded short; short-squeeze risk (contrarian bullish).`);
  }
  if (s.smartMinusCrowd !== undefined && Math.abs(s.smartMinusCrowd) >= 5)
    n.push(
      s.smartMinusCrowd > 0
        ? `Large traders ${s.smartMinusCrowd.toFixed(1)} pts MORE long than the crowd — big money leaning long.`
        : `Large traders ${(-s.smartMinusCrowd).toFixed(1)} pts LESS long than the crowd — big money fading retail longs.`,
    );
  const regimeText: Record<OiRegime, string> = {
    'new-longs': 'Price ↑ with OI ↑ (1h): new longs entering — trend has fresh money.',
    'new-shorts': 'Price ↓ with OI ↑ (1h): new shorts entering — aggressive selling with conviction.',
    'short-covering': 'Price ↑ with OI ↓ (1h): short covering — rally driven by exits, can fade.',
    'long-liquidation': 'Price ↓ with OI ↓ (1h): longs closing/liquidated — flush, watch for exhaustion.',
    neutral: '',
  };
  if (s.regime1h && s.regime1h !== 'neutral') n.push(regimeText[s.regime1h]);
  if (s.fundingAnnualPct !== undefined) {
    if (s.fundingAnnualPct >= 30) n.push(`Funding ${s.fundingAnnualPct.toFixed(0)}%/yr — longs paying heavily (leveraged long crowd).`);
    else if (s.fundingAnnualPct <= -10) n.push(`Funding ${s.fundingAnnualPct.toFixed(0)}%/yr — shorts paying (leveraged short crowd).`);
  }
  if (s.takerBuySell5m !== undefined && (s.takerBuySell5m >= 1.5 || s.takerBuySell5m <= 0.67))
    n.push(`Taker buy/sell ${s.takerBuySell5m.toFixed(2)} (5m) — ${s.takerBuySell5m > 1 ? 'aggressive buying' : 'aggressive selling'} dominating.`);
  if (!n.length) n.push('No positioning extreme — crowd and large traders roughly balanced.');
  return n;
}
