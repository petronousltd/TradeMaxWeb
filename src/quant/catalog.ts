/**
 * Data-driven catalogue of institutional strategy families and where (if anywhere) TradeMax covers each.
 * support:
 *   live     – runs on live data inside TradeMax (paper only, never routed)
 *   backtest – researched/backtested in TradeMax (Strategy Lab or another backtester)
 *   scanner  – TradeMax shows the signal / opportunity, but there is no full P&L simulation
 *   info     – reference only; `needs` says what data or edge is missing
 * `where` is a sidebar tab id that opens on click; `strategyId` preselects a Strategy Lab strategy.
 */

export type Support = 'live' | 'backtest' | 'scanner' | 'info';

export interface CatalogEntry {
  id: string;
  family: string;
  name: string;
  description: string;
  support: Support;
  /** Sidebar tab id that runs it (opened via openSideTab). */
  where?: string;
  /** Human label for the place in TradeMax. */
  panel?: string;
  /** Strategy Lab strategy id, when the lab implements it. */
  strategyId?: string;
  /** For info-only (or partial) entries: missing data / edge. */
  needs?: string;
  /** One of the six strategies a retail trader can realistically replicate. */
  retail?: boolean;
}

export const FAMILIES = [
  'Directional / Macro',
  'Relative Value & Arbitrage',
  'Equity Strategies',
  'Options & Volatility',
  'Forex-Specific',
  'Fixed Income & Credit',
  'Commodities',
  'Crypto',
  'High-Frequency & Microstructure',
  'Portfolio Construction & Risk-Based',
  'Bank-Specific Activities',
] as const;

export type Family = (typeof FAMILIES)[number];

const LAB = 'quantTab';
const ARB = 'arbDeskTab';

type Opt = Omit<CatalogEntry, 'id' | 'family' | 'name' | 'description' | 'support'>;
const e = (id: string, family: Family, name: string, description: string, support: Support, o: Opt = {}): CatalogEntry => ({ id, family, name, description, support, ...o });
const lab = (strategyId: string, extra: Opt = {}): Opt => ({ where: LAB, panel: 'Quant → Strategy Lab', strategyId, ...extra });
const arb = (section: string, extra: Opt = {}): Opt => ({ where: ARB, panel: `Arb & Vol → ${section}`, ...extra });
const info = (needs: string): Opt => ({ needs });

const DM: Family = 'Directional / Macro';
const RV: Family = 'Relative Value & Arbitrage';
const EQ: Family = 'Equity Strategies';
const OV: Family = 'Options & Volatility';
const FX: Family = 'Forex-Specific';
const FI: Family = 'Fixed Income & Credit';
const CO: Family = 'Commodities';
const CR: Family = 'Crypto';
const HF: Family = 'High-Frequency & Microstructure';
const PC: Family = 'Portfolio Construction & Risk-Based';
const BK: Family = 'Bank-Specific Activities';

export const CATALOG: CatalogEntry[] = [
  // 1. Directional / Macro
  e('globalmacro', DM, 'Global macro (discretionary)', 'Cross-asset views on growth, inflation and policy (rate differentials, central-bank divergence) expressed in FX, rates, equities and commodities.', 'scanner', { where: 'calendarTab', panel: 'Calendar + Position (COT) for the macro inputs', needs: 'Discretionary judgement; TradeMax supplies the event calendar, COT positioning and multi-asset prices, not the view.' }),
  e('sysmacro', DM, 'Systematic macro', 'Rules-based models on economic data, valuation and momentum signals.', 'info', info('Economic time series (PMIs, CPI, rate expectations, valuation) are not wired in; the price-momentum leg can be backtested with Time-series momentum.')),
  e('tsmom', DM, 'Trend following / CTA (time-series momentum)', 'Long markets in an uptrend, short those in a downtrend, across a multi-asset futures-style universe sized by volatility.', 'backtest', lab('tsmom', { retail: true })),
  e('xsmom', DM, 'Cross-sectional momentum', 'Buy the recent winners of a universe and short the recent losers.', 'backtest', lab('xsmom')),
  e('zfade', DM, 'Mean reversion', 'Fade moves that are statistically stretched from a rolling fair-value anchor.', 'backtest', lab('meanrev')),
  e('news', DM, 'Event / news trading', 'Trade around NFP, CPI, central-bank meetings, elections and geopolitical events.', 'live', { where: 'calendarTab', panel: 'Calendar + Strategy news blackout' }),

  // 2. Relative Value & Arbitrage
  e('statarb', RV, 'Statistical arbitrage', 'Market-neutral baskets that fade residual mispricing versus a factor model.', 'backtest', lab('statarb')),
  e('pairs', RV, 'Pairs trading', 'Long one cointegrated asset, short the other when their spread diverges; cointegration screen, hedge ratio, z-score entry/exit.', 'backtest', lab('pairs', { retail: true })),
  e('indexarb', RV, 'Index arbitrage', 'Trade gaps between index futures and the underlying stock basket.', 'info', info('Real-time prices for every index constituent plus the exchange futures; free feeds only carry index perps.')),
  e('etfarb', RV, 'ETF arbitrage', 'Create/redeem when an ETF trades away from its NAV.', 'info', info('Intraday iNAV / creation baskets and authorised-participant access.')),
  e('convarb', RV, 'Convertible arbitrage', 'Long the convertible bond, short the stock to harvest the cheap embedded option and credit spread.', 'info', info('Convertible bond prices, terms and stock borrow.')),
  e('capstruct', RV, 'Capital structure arbitrage', 'Trade mispricing between a company’s debt, equity and CDS.', 'info', info('Corporate bond and CDS quotes (dealer/OTC data).')),
  e('basiscal', RV, 'Futures basis / calendar spreads', 'Cash versus futures, or one expiry versus another.', 'scanner', arb('Basis & term')),

  // 3. Equity Strategies
  e('fundls', EQ, 'Fundamental long/short', 'Long undervalued, short overvalued stocks from company research.', 'info', info('Fundamentals (financial statements, estimates) and stock borrow.')),
  e('emn', EQ, 'Equity market neutral', 'Balanced long and short books with beta near zero.', 'backtest', lab('statarb', { needs: 'Run the stat-arb basket on the US mega-cap stock universe (dollar- and beta-neutral).' })),
  e('factor', EQ, 'Factor investing', 'Tilt toward momentum, low volatility, reversal and other factors via ranked long/short books.', 'backtest', lab('factor', { retail: true, needs: 'Value, quality, size and profitability need fundamentals; price-based factors run here.' })),
  e('mergerarb', EQ, 'Event-driven: merger arbitrage', 'Long the target, short the acquirer (stock deals) to capture the deal spread.', 'info', info('Deal announcements, terms and completion odds.')),
  e('spinoff', EQ, 'Event-driven: spin-offs', 'Trade forced selling and re-rating around corporate separations.', 'info', info('Corporate-action feed.')),
  e('indexincl', EQ, 'Event-driven: index inclusion & rebalancing', 'Position ahead of index adds/deletes and rebalance flows.', 'info', info('Index provider announcements and rebalance schedules.')),
  e('buyback', EQ, 'Event-driven: buybacks', 'Ride the price support from announced share repurchases.', 'info', info('Buyback announcements and execution data.')),
  e('activist', EQ, 'Event-driven: activist campaigns', 'Follow activist stakes (13D filings) and campaign outcomes.', 'info', info('Regulatory filings (13D/13F) feed.')),
  e('specialsit', EQ, 'Event-driven: special situations', 'Restructurings, tenders, liquidations and other one-off catalysts.', 'info', info('Corporate-action and legal-document data.')),
  e('pead', EQ, 'Post-earnings announcement drift (PEAD)', 'Trade continued drift after an earnings surprise.', 'info', info('Earnings estimates and actuals (surprise data).')),
  e('activistshort', EQ, 'Activist short selling', 'Research fraud or overvaluation, then publish and short.', 'info', info('Forensic research, stock borrow and legal capacity.')),
  e('sector', EQ, 'Sector rotation', 'Move capital between sectors by relative strength through the cycle.', 'backtest', lab('sector')),
  e('altdata', EQ, 'Alternative data alpha', 'Satellite, card spend, web traffic, NLP on filings/calls and sentiment.', 'info', info('Paid alternative datasets; on-chain flows (crypto’s free alt data) are in the On-chain tab.')),

  // 4. Options & Volatility
  e('volarb', OV, 'Volatility arbitrage', 'Implied volatility versus forecast realised volatility.', 'scanner', arb('Options & vol')),
  e('gammascalp', OV, 'Gamma scalping', 'Long options, delta-hedged repeatedly to monetise realised volatility.', 'backtest', arb('Options & vol (gamma-scalping simulator)')),
  e('vrp', OV, 'Volatility risk premium harvesting', 'Systematically short options/variance because implied usually exceeds realised; strict stops.', 'backtest', arb('Options & vol (short-vol variant)', { retail: true })),
  e('dispersion', OV, 'Dispersion trading', 'Short index volatility, long component volatility (short correlation).', 'scanner', arb('Options & vol (implied-correlation proxy)', { needs: 'Only a BTC/ETH implied-correlation proxy; equity index and single-stock option chains are not free.' })),
  e('varswap', OV, 'Variance / volatility swaps', 'Pure volatility exposure without delta noise.', 'scanner', arb('Options & vol (variance-swap fair strike)')),
  e('skew', OV, 'Skew trading', 'Risk reversals and put spreads on the shape of the smile.', 'scanner', arb('Options & vol (25Δ risk reversal / butterfly)')),
  e('termvol', OV, 'Term structure / calendar trades', 'Front-month versus back-month implied volatility.', 'scanner', arb('Options & vol (ATM term structure)')),
  e('vixroll', OV, 'VIX futures roll / contango harvesting', 'Capture roll yield from a VIX futures curve in contango.', 'info', info('The VIX futures curve (CBOE); only a single VIX perp is free here.')),
  e('tailhedge', OV, 'Tail-risk hedging', 'Hold cheap out-of-the-money puts as crash protection.', 'scanner', arb('Options & vol (tail-hedge cost table)')),
  e('corrtrade', OV, 'Correlation trading', 'Correlation swaps and basket options.', 'info', info('OTC correlation products; the dispersion proxy is the closest free view.')),
  e('gex', OV, 'Dealer gamma exposure (GEX)', 'Estimate where dealer hedging dampens or amplifies moves (TradeMax extra).', 'scanner', { where: 'optionsTab', panel: 'Options tab (Deribit GEX)' }),

  // 5. Forex-Specific
  e('fxcarry', FX, 'Carry trade', 'Long high-yielding, short low-yielding currencies; here via perp funding on FX proxies.', 'backtest', lab('fxcarry', { retail: true, needs: 'True carry needs policy-rate / forward-point data; perp funding is a proxy.' })),
  e('fxvalue', FX, 'FX value (PPP / REER)', 'Trade deviations from purchasing-power parity or the real effective exchange rate.', 'info', info('PPP and REER statistics.')),
  e('fxmom', FX, 'FX momentum', 'Follow trends in currency pairs.', 'backtest', lab('tsmom', { needs: 'Pick the FX proxies universe.' })),
  e('fixing', FX, 'Fixing flow trades', 'Position around the WM/Reuters 4pm London fix and month-end rebalancing.', 'backtest', lab('seasonality', { needs: 'Approximated by the hour-of-day / calendar return profile; actual fixing-flow data is not public.' })),
  e('triangular', FX, 'Triangular arbitrage', 'Exploit inconsistencies between cross rates.', 'scanner', arb('Cross-exchange (triangular check)', { needs: 'Checked on crypto spot triangles; interbank FX crosses are not free in real time.' })),
  e('cip', FX, 'Covered interest parity / cross-currency basis', 'Trade the gap between FX forwards and interest-rate differentials.', 'info', info('FX forward points and money-market rates.')),
  e('cbdiverge', FX, 'Central bank policy divergence', 'Macro positions on diverging monetary-policy paths.', 'scanner', { where: 'calendarTab', panel: 'Calendar (central-bank events)', needs: 'Rate-expectation curves are not wired; use the calendar and FX proxies.' }),
  e('fxoptions', FX, 'FX options', 'Risk reversals, butterflies and event volatility on currencies.', 'info', info('FX option volatility surfaces (dealer data).')),

  // 6. Fixed Income & Credit
  e('curve', FI, 'Curve trades', 'Steepeners, flatteners and butterflies.', 'info', info('A full yield curve (2y/5y/10y/30y futures or yields).')),
  e('tsybasis', FI, 'Treasury basis trade', 'Long cash bonds, short futures, financed in repo with high leverage.', 'info', info('Cash Treasury prices, CTD analytics and repo funding.')),
  e('ontherun', FI, 'On-the-run / off-the-run spread', 'Trade the liquidity premium between new and older issues.', 'info', info('Individual Treasury issue prices.')),
  e('swapspread', FI, 'Swap spread trades', 'Government yields versus swap rates.', 'info', info('Swap curve data.')),
  e('duration', FI, 'Duration / rates directional', 'Positions on the expected path of rates.', 'backtest', lab('tsmom', { needs: 'Only a young TLT perp proxy is available; histories are short.' })),
  e('rolldown', FI, 'Roll-down / carry', 'Earn yield as bonds roll down the curve.', 'info', info('Yield curve and bond-level data.')),
  e('creditls', FI, 'Credit long/short', 'Long and short credit by issuer or sector.', 'info', info('Corporate bond / CDS prices.')),
  e('cdsbond', FI, 'CDS–bond basis', 'Trade the gap between a bond’s spread and its CDS.', 'info', info('Bond spreads and CDS quotes.')),
  e('cdxskew', FI, 'CDX / iTraxx index skew arbitrage', 'Index versus its single-name constituents.', 'info', info('Credit index and single-name CDS data.')),
  e('distressed', FI, 'Distressed debt', 'Buy defaulted or near-default debt, often to influence the restructuring.', 'info', info('Distressed-debt pricing and legal process.')),
  e('structcredit', FI, 'Structured credit', 'MBS prepayment risk and CLO tranches.', 'info', info('Loan-level and tranche data.')),

  // 7. Commodities
  e('rollyield', CO, 'Term structure / roll yield', 'Trade contango and backwardation.', 'info', info('Commodity futures curves (CME/ICE); the free energy perps have no curve.')),
  e('commcal', CO, 'Calendar spreads', 'One delivery month against another.', 'info', info('Multiple delivery months of the same commodity.')),
  e('crack', CO, 'Crack spread', 'Crude versus refined products; here a 1:1 heating-oil crack (HO×42 − WTI) as a mean-reversion spread.', 'backtest', lab('crack')),
  e('spark', CO, 'Spark spread', 'Natural gas versus power.', 'info', info('Power prices (ISO / exchange power futures).')),
  e('storage', CO, 'Storage / cash-and-carry arbitrage', 'Buy spot, store and sell futures when contango is steep.', 'info', info('Physical storage access plus the futures curve.')),
  e('brentwti', CO, 'Location / quality arbitrage', 'Brent versus WTI (and grade differentials).', 'backtest', lab('brentwti')),
  e('physical', CO, 'Physical trading', 'Cargoes, shipping and blending by commodity houses and bank desks.', 'info', info('Physical assets, logistics and credit lines.')),
  e('weather', CO, 'Weather / supply-demand fundamental models', 'Forecast balances from weather, inventories and production.', 'info', info('Weather forecasts and inventory reports (e.g. EIA).')),

  // 8. Crypto
  e('cryptobasis', CR, 'Cash-and-carry / basis trade', 'Long spot, short dated futures to lock in the premium.', 'scanner', arb('Basis & term (cash-and-carry calculator)')),
  e('fundarb', CR, 'Perpetual funding-rate arbitrage', 'Collect funding while delta-neutral (spot vs perp, or across venues).', 'scanner', arb('Funding', { retail: true })),
  e('fundcarry', CR, 'Funding carry portfolio', 'Backtest long-lowest / short-highest funding across perps, with funding charged as P&L.', 'backtest', lab('carry')),
  e('xexch', CR, 'Cross-exchange arbitrage', 'Exploit price gaps between venues.', 'scanner', arb('Cross-exchange')),
  e('cryptomm', CR, 'Market making', 'Quote both sides on CEXs/DEXs and earn the spread.', 'backtest', arb('Market-making sim')),
  e('cryptovol', CR, 'Crypto options vol trading', 'Volatility and skew on Deribit (and CME).', 'scanner', arb('Options & vol')),
  e('cryptoetf', CR, 'ETF creation/redemption arbitrage', 'Spot BTC/ETH ETF premium/discount to NAV.', 'info', info('ETF NAV, flows and authorised-participant access.')),
  e('onchain', CR, 'On-chain analytics signals', 'Exchange flows, whale movements and stablecoin supply.', 'live', { where: 'onchainTab', panel: 'On-chain tab' }),
  e('defimev', CR, 'DeFi yield / liquidity provision and MEV', 'Specialist on-chain liquidity and block-building activity.', 'info', info('Wallets, smart-contract risk and block-builder infrastructure.')),

  // 9. High-Frequency & Microstructure
  e('emm', HF, 'Electronic market making', 'Continuous two-sided quotes earning spread plus rebates.', 'backtest', arb('Market-making sim', { needs: 'Simulated only; real rebates and queue priority need exchange membership.' })),
  e('latency', HF, 'Latency arbitrage', 'Be first to react to price updates across venues.', 'info', info('Co-location and microsecond infrastructure.')),
  e('obi', HF, 'Order-book imbalance / order-flow alpha', 'Predict short-term moves from book imbalance, microprice and aggressive flow.', 'live', arb('Microstructure')),
  e('queue', HF, 'Queue positioning & rebate capture', 'Manage queue priority to earn rebates.', 'scanner', arb('Microstructure (queue-position estimate)')),
  e('leadlag', HF, 'Cross-asset lead-lag', 'Futures leading cash, one ETF leading another, one venue leading another.', 'backtest', lab('leadlag')),
  e('ofdelta', HF, 'Footprint delta, absorption & imbalances', 'TradeMax’s order-flow engine: CVD, stacked imbalances, absorption and the TM Creamer process (TradeMax extra).', 'live', { where: 'strategyTab', panel: 'Chart + Strategy tab (paper)' }),
  e('icebergs', HF, 'Iceberg & stop-run detection', 'Spot refilling hidden orders and stop cascades in the tape (TradeMax extra).', 'live', { where: 'vistaTab', panel: 'Vista / Tape' }),

  // 10. Portfolio Construction & Risk-Based
  e('riskparity', PC, 'Risk parity / all-weather', 'Allocate so each asset contributes equal risk.', 'backtest', lab('riskparity')),
  e('voltarget', PC, 'Volatility targeting', 'Scale exposure inversely to realised volatility.', 'backtest', lab('voltarget')),
  e('smartbeta', PC, 'Smart beta / multi-factor portfolios', 'Composite factor ranks in a rules-based portfolio.', 'backtest', lab('factor', { needs: 'Use the composite factor mode.' })),
  e('overlay', PC, 'Overlay strategies', 'Currency hedging or a managed-futures sleeve on top of a core portfolio.', 'backtest', lab('voltarget', { needs: 'Use the vol-target overlay on any strategy; a currency-hedge overlay needs a base-currency portfolio.' })),
  e('eqw', PC, 'Equal-weight benchmark', 'Naive 1/N allocation used as the comparison line.', 'backtest', lab('eqw')),

  // 11. Bank-Specific Activities
  e('flowmm', BK, 'Flow trading / client market making', 'Make markets for clients in FX, rates, credit and equities.', 'info', info('Client flow and a dealer balance sheet.')),
  e('structprod', BK, 'Structured products', 'Build and hedge exotic option payoffs sold to clients.', 'info', info('Exotic pricing models, client distribution and hedging books.')),
  e('vwap', BK, 'Execution algorithms (VWAP, TWAP, POV, IS, iceberg)', 'Work a large parent order in child orders against a benchmark.', 'live', arb('Execution algos (paper)')),
  e('xva', BK, 'XVA desk hedging', 'Hedge counterparty, funding and capital valuation adjustments.', 'info', info('Derivative portfolios with counterparties and credit curves.')),
  e('crb', BK, 'Central risk books', 'Internalise client flow and hedge the net position.', 'info', info('Client flow across desks.')),
];

export const REALITY_CHECK: string[] = [
  'Leverage: institutional returns on carry, basis and relative-value trades come from 5–20× balance-sheet leverage and cheap financing that retail accounts do not get.',
  'Speed: market making, latency and triangular arbitrage are won by co-located firms at microsecond scale; a desktop app sees these edges only after they are gone.',
  'Data: many families depend on paid or private data (CDS, repo, ETF NAV, fundamentals, satellite, order-by-order feeds). Free perps are proxies with short, young histories.',
  'Balance sheet & access: stock borrow, repo, OTC dealers and prime brokerage are prerequisites for several strategies here.',
  'Costs: backtests charge simple bps costs and funding; real slippage, borrow and taxes are higher. Treat Sharpe ratios from one or two years of data as noisy.',
  'Most replicable with retail or small-fund infrastructure: trend following, carry, factor tilts, mean reversion and pairs trading, volatility-risk-premium harvesting with strict risk controls, and crypto funding/basis arbitrage.',
];

export function catalogCounts(): Record<Support, number> {
  const out: Record<Support, number> = { live: 0, backtest: 0, scanner: 0, info: 0 };
  for (const c of CATALOG) out[c.support]++;
  return out;
}

export function searchCatalog(q: string): CatalogEntry[] {
  const s = q.trim().toLowerCase();
  if (!s) return CATALOG;
  return CATALOG.filter((c) => [c.name, c.description, c.family, c.support, c.panel ?? '', c.needs ?? ''].some((x) => x.toLowerCase().includes(s)));
}
