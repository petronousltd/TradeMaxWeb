import { FundingPoint, FundingQuote, fundingSpreads, FundingSpread, fundingStability, spotPerpCarry, SpotPerpCarry, annualiseFunding } from '../quant/arb/funding';
import { BasisPoint, basisCurve, calendarSpreads, CalendarSpread, cashAndCarry, FuturePoint } from '../quant/arb/basis';
import { CrossEdge, crossEdges, gapsVsMedian, midOf, triangular, VenueQuote } from '../quant/arb/crossExchange';
import {
  BlockedError,
  fetchBinanceBook,
  fetchBinanceFunding,
  fetchBitstamp,
  fetchBybitBook,
  fetchBybitFunding,
  fetchDeribitFundingHistory,
  fetchDeribitFutures,
  fetchDeribitPerp,
  fetchHlBook,
  fetchHlFunding,
  fetchHlFundingHistory,
  fetchHlPredicted,
  fetchOkxFunding,
  fetchOkxFundingHistory,
  fetchOkxFutures,
  fetchOkxTicker,
  isNetworkBlock,
} from '../quant/arb/venues';
import { bpsF, button, canvas, dateF, field, h, hrs, kv, lineChart, note, num, numInput, pct, section, Section, select, signCls, SortTable, sourceChips, Status, usd } from './arbDeskKit';

const VENUE_COLORS: Record<string, string> = { Hyperliquid: '#f2b705', 'HL xyz': '#ffd54f', OKX: '#80deea', 'OKX spot': '#4dd0e1', Deribit: '#ef5350', Bitstamp: '#9ccc65', Binance: '#ffb74d', Bybit: '#ce93d8' };
const colorOf = (v: string) => VENUE_COLORS[v] ?? '#bdbdbd';

/** Runs named sources in parallel, reporting each to the chips; returns the fulfilled values (by name). */
async function gather<T>(chip: (n: string, s: Status, m?: string) => void, jobs: Record<string, () => Promise<T>>): Promise<Map<string, T>> {
  const out = new Map<string, T>();
  await Promise.all(
    Object.entries(jobs).map(async ([name, fn]) => {
      chip(name, 'loading');
      try {
        out.set(name, await fn());
        chip(name, 'ok');
      } catch (e) {
        chip(name, e instanceof BlockedError || isNetworkBlock(e) ? 'blocked' : 'error', e instanceof Error ? e.message : String(e));
      }
    }),
  );
  return out;
}

const MAJORS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'BNB', 'AVAX', 'LINK', 'SUI', 'HYPE', 'LTC', 'ADA', 'TRX', 'TON', 'APT', 'ARB', 'OP', 'NEAR', 'AAVE', 'WLD'];

// ── Funding ──────────────────────────────────────────────────────────────────

export function fundingSection(parent: HTMLElement): Section {
  let quotes: FundingQuote[] = [];
  const hold = numInput(168, '1', 56);
  const slip = numInput(1, '0.5', 44);
  const scope = select([['majors', 'Majors'], ['multi', 'All coins on ≥2 venues']], 'majors');
  const coinF = h('input', { type: 'text', placeholder: 'coin filter', size: '8' });
  const s = section(parent, 'Funding-rate arbitrage', {
    autoMs: 60_000,
    hint: 'Current funding on Hyperliquid (main + xyz dex), OKX and Deribit perps, annualised (simple). Cross-venue: long the low-funding venue, short the high one; spot-perp: long spot, short perp. Break-even = round-trip taker fees (+ slippage) ÷ hourly edge. Binance/Bybit are fetched directly when reachable, otherwise their PREDICTED rates come via Hyperliquid.',
    refresh: async () => {
      const got = await gather<FundingQuote[]>(chip, {
        Hyperliquid: () => fetchHlFunding(''),
        'HL xyz': () => fetchHlFunding('xyz'),
        OKX: () => fetchOkxFunding(),
        Deribit: async () => (await Promise.all((['BTC', 'ETH'] as const).map((c) => fetchDeribitPerp(c)))).map((x) => x.funding),
        Binance: () => fetchBinanceFunding(),
        Bybit: () => fetchBybitFunding(),
        'HL predicted (Binance/Bybit)': () => fetchHlPredicted(),
      });
      const direct = new Set<string>([...got.keys()].filter((k) => k === 'Binance' || k === 'Bybit'));
      quotes = [...got.entries()].flatMap(([k, v]) => (k === 'HL predicted (Binance/Bybit)' ? v.filter((q) => !direct.has(q.venue)) : v)).filter((q) => Number.isFinite(q.rate));
      if (!quotes.length) throw new BlockedError('all funding venues');
      await spot.load();
      render();
    },
  });
  const chip = sourceChips(s.tools);
  field(s.tools, 'Hold (h)', hold);
  field(s.tools, 'Slip bp/leg', slip);
  field(s.tools, 'Scope', scope);
  s.tools.append(coinF);

  const spot = {
    px: new Map<string, { venue: string; price: number; takerBps: number }[]>(),
    async load() {
      this.px.clear();
      const jobs: Array<Promise<void>> = [];
      for (const c of ['BTC', 'ETH']) {
        const add = (q: VenueQuote) => {
          const a = this.px.get(c) ?? [];
          a.push({ venue: q.venue === 'OKX spot' ? 'OKX spot (USDT)' : q.venue, price: midOf(q), takerBps: q.takerBps });
          this.px.set(c, a);
        };
        jobs.push(fetchBitstamp(`${c.toLowerCase()}usd`).then((q) => (add(q), chip(`Bitstamp ${c}USD`, 'ok')), (e) => chip(`Bitstamp ${c}USD`, 'blocked', String(e))));
        jobs.push(fetchOkxTicker(`${c}-USDT`).then((q) => (add(q), chip(`OKX ${c}-USDT spot`, 'ok')), (e) => chip(`OKX ${c}-USDT spot`, 'blocked', String(e))));
      }
      await Promise.all(jobs);
    },
  };

  s.body.append(h('div', { class: 'arbSub', text: 'Current funding' }));
  const cur = new SortTable<FundingQuote>(
    s.body,
    [
      { key: 'coin', label: 'Coin', val: (r) => r.coin },
      { key: 'venue', label: 'Venue', val: (r) => r.venue, fmt: (r) => (r.predicted ? `${r.venue}*` : r.venue), cls: (r) => (r.predicted ? 'dim' : '') },
      { key: 'rate', label: 'Rate/int', val: (r) => r.rate, fmt: (r) => pct(r.rate, 4), cls: (r) => signCls(r.rate) },
      { key: 'int', label: 'Int', val: (r) => r.intervalHours, fmt: (r) => `${r.intervalHours}h` },
      { key: 'apr', label: 'APR', val: (r) => annualiseFunding(r.rate, r.intervalHours), fmt: (r) => pct(annualiseFunding(r.rate, r.intervalHours)), cls: (r) => signCls(r.rate) },
      { key: 'mark', label: 'Mark', val: (r) => r.mark ?? NaN, fmt: (r) => (r.mark ? num(r.mark, r.mark > 100 ? 1 : 4) : '–') },
    ],
    { sortKey: 'apr', maxRows: 150, onRow: (r) => void loadHistory(r.coin) },
  );
  note(s.body, '* predicted next rate relayed by Hyperliquid (venue blocked on this network). Click a row to load funding history for that coin.');

  s.body.append(h('div', { class: 'arbSub', text: 'Cross-venue differential (long low / short high)' }));
  const spreads = new SortTable<FundingSpread>(
    s.body,
    [
      { key: 'coin', label: 'Coin', val: (r) => r.coin },
      { key: 'long', label: 'Long', val: (r) => r.long.venue },
      { key: 'short', label: 'Short', val: (r) => r.short.venue },
      { key: 'apr', label: 'APR diff', val: (r) => r.aprDiff, fmt: (r) => pct(r.aprDiff), cls: (r) => (r.aprDiff > 0.2 ? 'hot' : '') },
      { key: 'net', label: 'Net APR@hold', val: (r) => r.netAprAtHold, fmt: (r) => pct(r.netAprAtHold), cls: (r) => signCls(r.netAprAtHold) },
      { key: 'fees', label: 'RT cost', val: (r) => r.roundTripBps, fmt: (r) => bpsF(r.roundTripBps) },
      { key: 'be', label: 'Break-even', val: (r) => r.breakEvenHours, fmt: (r) => hrs(r.breakEvenHours) },
    ],
    { sortKey: 'net', maxRows: 80, onRow: (r) => void loadHistory(r.coin) },
  );

  s.body.append(h('div', { class: 'arbSub', text: 'Spot-perp delta-neutral carry (BTC, ETH)' }));
  const carry = new SortTable<SpotPerpCarry>(
    s.body,
    [
      { key: 'coin', label: 'Coin', val: (r) => r.coin },
      { key: 'perp', label: 'Short perp', val: (r) => r.perp.venue },
      { key: 'spot', label: 'Long spot', val: (r) => r.spotVenue },
      { key: 'basis', label: 'Entry basis', val: (r) => r.basis, fmt: (r) => bpsF(r.basis * 1e4), cls: (r) => signCls(r.basis) },
      { key: 'apr', label: 'Funding APR', val: (r) => r.fundingApr, fmt: (r) => pct(r.fundingApr), cls: (r) => signCls(r.fundingApr) },
      { key: 'net', label: 'Net APR@hold', val: (r) => r.netAprAtHold, fmt: (r) => pct(r.netAprAtHold), cls: (r) => signCls(r.netAprAtHold) },
      { key: 'be', label: 'Break-even', val: (r) => r.breakEvenHours, fmt: (r) => hrs(r.breakEvenHours) },
    ],
    { sortKey: 'net' },
  );
  note(s.body, 'USDT-margined perps vs USD spot (Bitstamp) carry a USDT/USD basis; OKX spot is USDT-quoted. Entry basis assumes convergence by exit.');

  s.body.append(h('div', { class: 'arbSub', text: 'Funding history & persistence' }));
  const histTools = h('div', { class: 'arbTools' });
  const histCoin = h('input', { type: 'text', value: 'BTC', size: '6' });
  histTools.append(h('label', { class: 'arbField' }, 'Coin', histCoin), button('Load history', () => void loadHistory(histCoin.value.trim().toUpperCase())));
  s.body.append(histTools);
  const histChart = canvas(s.body, 150);
  const stab = new SortTable<{ venue: string; st: ReturnType<typeof fundingStability> }>(s.body, [
    { key: 'venue', label: 'Venue', val: (r) => r.venue },
    { key: 'n', label: 'Prints', val: (r) => r.st.n },
    { key: 'mean', label: 'Mean APR', val: (r) => r.st.meanApr, fmt: (r) => pct(r.st.meanApr), cls: (r) => signCls(r.st.meanApr) },
    { key: 'std', label: 'Std APR', val: (r) => r.st.stdApr, fmt: (r) => pct(r.st.stdApr) },
    { key: 'same', label: 'Same sign', val: (r) => r.st.sameSignShare, fmt: (r) => pct(r.st.sameSignShare, 0) },
    { key: 'ac1', label: 'AC(1)', val: (r) => r.st.ac1, fmt: (r) => num(r.st.ac1, 2) },
    { key: 'streak', label: 'Streak', val: (r) => r.st.currentStreak },
    { key: 'sh', label: 'Mean/Std', val: (r) => r.st.sharpeLike, fmt: (r) => num(r.st.sharpeLike, 2) },
  ]);
  const histMsg = note(s.body, '');

  async function loadHistory(coin: string): Promise<void> {
    if (!coin) return;
    histCoin.value = coin;
    histMsg.textContent = `Loading ${coin} funding history…`;
    const jobs: Record<string, () => Promise<{ pts: FundingPoint[]; iv: number }>> = {
      Hyperliquid: async () => ({ pts: await fetchHlFundingHistory(coin, 14), iv: 1 }),
      OKX: async () => ({ pts: await fetchOkxFundingHistory(`${coin}-USDT-SWAP`), iv: 8 }),
    };
    if (coin === 'BTC' || coin === 'ETH') jobs.Deribit = async () => ({ pts: await fetchDeribitFundingHistory(coin, 14), iv: 1 });
    const res = await gather(chip, jobs);
    const series = [...res.entries()].map(([venue, r]) => ({
      color: colorOf(venue),
      label: venue,
      pts: r.pts.sort((a, b) => a.ts - b.ts).map((p) => [p.ts, annualiseFunding(p.rate, r.iv) * 100] as [number, number]),
    }));
    lineChart(histChart, series, { yFmt: (y) => `${y.toFixed(1)}%`, xFmt: (x) => dateF(x), zero: true });
    stab.set([...res.entries()].map(([venue, r]) => ({ venue, st: fundingStability(r.pts, r.iv) })));
    histMsg.textContent = `${coin}: APR per print (HL hourly, OKX 8 h realised, Deribit hourly interest). Last ${res.size ? '14 d / 100 prints' : '—'}.`;
  }

  function render(): void {
    const f = coinF.value.trim().toUpperCase();
    const venuesPerCoin = new Map<string, Set<string>>();
    for (const q of quotes) venuesPerCoin.set(q.coin, (venuesPerCoin.get(q.coin) ?? new Set()).add(q.venue));
    const keep = (q: FundingQuote) =>
      (!f || q.coin.includes(f)) && (scope.value === 'majors' ? MAJORS.includes(q.coin) || q.venue === 'HL xyz' : (venuesPerCoin.get(q.coin)?.size ?? 0) >= 2);
    const sel = quotes.filter(keep);
    cur.set(sel);
    spreads.set(fundingSpreads(sel.filter((q) => q.venue !== 'HL xyz' || (venuesPerCoin.get(q.coin)?.size ?? 0) >= 2), { holdHours: Number(hold.value) || 168, slippageBps: Number(slip.value) || 0 }));
    const rows: SpotPerpCarry[] = [];
    for (const c of ['BTC', 'ETH'])
      for (const p of quotes.filter((q) => q.coin === c && q.mark && q.venue !== 'HL xyz' && !q.predicted))
        for (const sp of spot.px.get(c) ?? []) rows.push(spotPerpCarry(p, sp, { holdHours: Number(hold.value) || 168, slippageBps: Number(slip.value) || 0 }));
    carry.set(rows);
  }
  for (const el of [hold, slip, scope]) el.addEventListener('change', render);
  coinF.addEventListener('input', render);
  return s;
}

// ── Basis & term structure ──────────────────────────────────────────────────

export function basisSection(parent: HTMLElement): Section {
  const coin = select([['BTC', 'BTC'], ['ETH', 'ETH']], 'BTC');
  let curve: BasisPoint[] = [];
  let spotIdx = NaN;
  let bitstamp = NaN;
  const s = section(parent, 'Basis & term structure', {
    autoMs: 60_000,
    hint: 'Dated futures vs index: simple annualised basis (F/S − 1) × 365/days. Contango = futures above spot. Calendar spreads give the implied forward rate between consecutive expiries. Deribit futures are USD-settled inverse; OKX coin-margined (BTC-USD-yymmdd).',
    refresh: async () => {
      const c = coin.value as 'BTC' | 'ETH';
      const got = await gather<{ futures: FuturePoint[]; index: number }>(chip, { Deribit: () => fetchDeribitFutures(c), OKX: () => fetchOkxFutures(c) });
      if (!got.size) throw new BlockedError('Deribit and OKX');
      spotIdx = got.get('Deribit')?.index ?? got.get('OKX')?.index ?? NaN;
      bitstamp = await fetchBitstamp(`${c.toLowerCase()}usd`).then(midOf, () => NaN);
      const now = Date.now();
      curve = [...got.entries()].flatMap(([venue, g]) => basisCurve(g.futures, venue === 'OKX' && g.index > 0 ? g.index : spotIdx, now));
      table.set(curve);
      const byVenue = new Map<string, BasisPoint[]>();
      for (const p of curve) byVenue.set(p.venue, [...(byVenue.get(p.venue) ?? []), p]);
      lineChart(chart, [...byVenue.entries()].map(([v, pts]) => ({ label: v, color: colorOf(v), pts: pts.map((p) => [p.days, p.annualised * 100] as [number, number]) })), { yFmt: (y) => `${y.toFixed(2)}%`, xFmt: (x) => `${x.toFixed(0)}d`, zero: true });
      cal.set([...byVenue.values()].flatMap((pts) => calendarSpreads(pts)));
      fut.replaceChildren(...curve.map((p, i) => h('option', { value: String(i), text: `${p.venue} ${p.instrument} (${p.days.toFixed(0)}d)` })));
      const near = curve.filter((p) => p.days > 7).sort((a, b) => a.days - b.days)[0];
      if (near) fut.value = String(curve.indexOf(near));
      const states = new Set(curve.filter((p) => p.days >= 7).map((p) => p.state));
      flag.textContent = `Index ${num(spotIdx, 2)} · Bitstamp ${num(bitstamp, 2)} · curve ≥7 d: ${states.size === 1 ? [...states][0].toUpperCase() : 'MIXED (' + [...states].join('/') + ')'}`;
      calc();
    },
  });
  const chip = sourceChips(s.tools);
  field(s.tools, 'Coin', coin).addEventListener('change', () => void s.refresh?.());
  const flag = h('div', { class: 'arbSub', text: '' });
  s.body.append(flag);
  const chart = canvas(s.body, 140);
  const table = new SortTable<BasisPoint>(
    s.body,
    [
      { key: 'venue', label: 'Venue', val: (r) => r.venue },
      { key: 'inst', label: 'Future', val: (r) => r.instrument },
      { key: 'days', label: 'Days', val: (r) => r.days, fmt: (r) => r.days.toFixed(1) },
      { key: 'px', label: 'Price', val: (r) => r.price, fmt: (r) => num(r.price, 1) },
      { key: 'basis', label: 'Basis', val: (r) => r.basis, fmt: (r) => pct(r.basis, 3), cls: (r) => signCls(r.basis) },
      { key: 'ann', label: 'Ann.', val: (r) => r.annualised, fmt: (r) => pct(r.annualised), cls: (r) => signCls(r.annualised) },
      { key: 'log', label: 'Log ann.', val: (r) => r.logAnnualised, fmt: (r) => pct(r.logAnnualised) },
      { key: 'state', label: 'State', val: (r) => r.state, cls: (r) => (r.state === 'backwardation' ? 'neg' : r.state === 'contango' ? 'pos' : '') },
    ],
    { sortKey: 'days', desc: false },
  );
  s.body.append(h('div', { class: 'arbSub', text: 'Calendar spreads (consecutive expiries)' }));
  const cal = new SortTable<CalendarSpread>(
    s.body,
    [
      { key: 'near', label: 'Near', val: (r) => `${r.near.venue} ${r.near.instrument}` },
      { key: 'far', label: 'Far', val: (r) => r.far.instrument },
      { key: 'spread', label: 'F far − near', val: (r) => r.spread, fmt: (r) => num(r.spread, 1), cls: (r) => signCls(r.spread) },
      { key: 'fwd', label: 'Fwd rate', val: (r) => r.forwardRate, fmt: (r) => pct(r.forwardRate), cls: (r) => (r.inverted ? 'neg' : '') },
    ],
    { sortKey: 'near', desc: false },
  );

  s.body.append(h('div', { class: 'arbSub', text: 'Cash-and-carry calculator (buy spot + short future)' }));
  const ct = h('div', { class: 'arbTools' });
  s.body.append(ct);
  const fut = h('select');
  const qty = numInput(1, '0.01', 56);
  const spotFee = numInput(10, '0.5', 44);
  const futFee = numInput(5, '0.5', 44);
  const margin = numInput(10, '1', 44);
  const finance = numInput(0, '0.5', 44);
  const toExp = h('input', { type: 'checkbox' });
  toExp.checked = true;
  const spotSrc = select([['index', 'Index'], ['bitstamp', 'Bitstamp']], 'index');
  field(ct, 'Future', fut);
  field(ct, 'Spot', spotSrc);
  field(ct, 'Qty', qty);
  field(ct, 'Spot fee bp', spotFee);
  field(ct, 'Fut fee bp', futFee);
  field(ct, 'Margin %', margin);
  field(ct, 'Funding cost %', finance);
  ct.append(h('label', { class: 'arbField' }, toExp, 'hold to expiry'));
  const out = kv(s.body);
  function calc(): void {
    const p = curve[Number(fut.value)];
    const S = spotSrc.value === 'bitstamp' && bitstamp > 0 ? bitstamp : spotIdx;
    if (!p || !(S > 0)) return out([['', 'load the curve first']]);
    const r = cashAndCarry({ spot: S, future: p.price, expiry: p.expiry, now: Date.now(), qty: Number(qty.value) || 0, spotFeeBps: Number(spotFee.value) || 0, futFeeBps: Number(futFee.value) || 0, marginPct: (Number(margin.value) || 0) / 100, holdToExpiry: toExp.checked, fundingCostApr: (Number(finance.value) || 0) / 100 });
    out([
      ['Days', r.days.toFixed(1)],
      ['Locked F − S', usd(r.grossUsd, 2), signCls(r.grossUsd)],
      ['Fees', usd(r.feesUsd, 2)],
      ['Financing', usd(r.financingUsd, 2)],
      ['Net P&L', usd(r.netUsd, 2), signCls(r.netUsd)],
      ['Capital', usd(r.capital)],
      ['Period return', pct(r.periodReturn, 3), signCls(r.periodReturn)],
      ['Net APR', pct(r.apr), signCls(r.apr)],
      ['Gross basis APR', pct(r.grossApr)],
      ['Drag (fees+margin)', pct(r.dragApr)],
    ]);
  }
  for (const el of [fut, qty, spotFee, futFee, margin, finance, toExp, spotSrc]) el.addEventListener('change', calc);
  note(s.body, 'Margin capital earns nothing here; inverse (coin-margined) futures also carry coin-denominated margin risk. Exchange delivery/settlement fees are not modelled.');
  return s;
}

// ── Cross-exchange ───────────────────────────────────────────────────────────

export function crossSection(parent: HTMLElement): Section {
  const coin = select([['BTC', 'BTC'], ['ETH', 'ETH']], 'BTC');
  const sameKind = h('input', { type: 'checkbox' });
  let quotes: VenueQuote[] = [];
  const s = section(parent, 'Cross-exchange arbitrage', {
    autoMs: 5_000,
    hint: 'Top of book across reachable venues, polled (REST/RPC). Edge = buy at one ask, sell at another bid, minus both taker fees. Perp vs spot gaps include funding/basis; USDT vs USD quotes include the USDT/USD rate.',
    refresh: async () => {
      const c = coin.value as 'BTC' | 'ETH';
      const got = await gather<VenueQuote>(chip, {
        Hyperliquid: () => fetchHlBook(c),
        OKX: () => fetchOkxTicker(`${c}-USDT-SWAP`),
        'OKX spot': () => fetchOkxTicker(`${c}-USDT`),
        Deribit: async () => (await fetchDeribitPerp(c)).quote,
        Bitstamp: () => fetchBitstamp(`${c.toLowerCase()}usd`),
        Binance: () => fetchBinanceBook(`${c}USDT`),
        Bybit: () => fetchBybitBook(`${c}USDT`),
      });
      quotes = [...got.values()];
      if (!quotes.length) throw new BlockedError('all venues');
      render();
      await tri();
    },
  });
  const chip = sourceChips(s.tools);
  field(s.tools, 'Coin', coin).addEventListener('change', () => void s.refresh?.());
  s.tools.append(h('label', { class: 'arbField' }, sameKind, 'same kind & quote ccy only'));
  sameKind.addEventListener('change', () => render());
  const qt = new SortTable<{ q: VenueQuote; gap: number }>(
    s.body,
    [
      { key: 'venue', label: 'Venue', val: (r) => r.q.venue },
      { key: 'kind', label: 'Kind', val: (r) => r.q.kind },
      { key: 'bid', label: 'Bid', val: (r) => r.q.bid, fmt: (r) => num(r.q.bid, 2) },
      { key: 'ask', label: 'Ask', val: (r) => r.q.ask, fmt: (r) => num(r.q.ask, 2) },
      { key: 'spr', label: 'Spread', val: (r) => ((r.q.ask - r.q.bid) / midOf(r.q)) * 1e4, fmt: (r) => bpsF(((r.q.ask - r.q.bid) / midOf(r.q)) * 1e4, 2) },
      { key: 'gap', label: 'vs median', val: (r) => r.gap, fmt: (r) => bpsF(r.gap), cls: (r) => signCls(r.gap) },
      { key: 'fee', label: 'Taker', val: (r) => r.q.takerBps, fmt: (r) => bpsF(r.q.takerBps) },
      { key: 'age', label: 'Age', val: (r) => Date.now() - r.q.ts, fmt: (r) => `${((Date.now() - r.q.ts) / 1000).toFixed(1)}s` },
    ],
    { sortKey: 'gap' },
  );
  s.body.append(h('div', { class: 'arbSub', text: 'Buy here / sell there (fee-adjusted)' }));
  const et = new SortTable<CrossEdge>(
    s.body,
    [
      { key: 'buy', label: 'Buy @ask', val: (r) => r.buy.venue },
      { key: 'sell', label: 'Sell @bid', val: (r) => r.sell.venue },
      { key: 'gross', label: 'Gross', val: (r) => r.grossBps, fmt: (r) => bpsF(r.grossBps, 2), cls: (r) => signCls(r.grossBps) },
      { key: 'fees', label: 'Fees', val: (r) => r.buy.takerBps + r.sell.takerBps, fmt: (r) => bpsF(r.buy.takerBps + r.sell.takerBps) },
      { key: 'net', label: 'Net', val: (r) => r.netBps, fmt: (r) => bpsF(r.netBps, 2), cls: (r) => (r.netBps > 0 ? 'hot' : 'neg') },
      { key: 'kinds', label: 'Kinds', val: (r) => `${r.buy.kind}/${r.sell.kind}` },
    ],
    { sortKey: 'net', maxRows: 30 },
  );
  note(
    s.body,
    'Risk: quotes are up to a few seconds stale (polling + round-trip latency, typically 50–500 ms per venue); a real trade needs pre-funded inventory on both venues — moving coins costs withdrawal fees and 10–60 min of price risk. A positive net edge on a perp/spot pair is usually funding/basis, not free money.',
  );

  s.body.append(h('div', { class: 'arbSub', text: 'Triangular check — OKX spot BTC-USDT · ETH-USDT · ETH-BTC' }));
  const triFee = numInput(10, '0.5', 44);
  const tt = h('div', { class: 'arbTools' });
  field(tt, 'Taker bp/leg', triFee);
  s.body.append(tt);
  const triOut = kv(s.body);
  async function tri(): Promise<void> {
    try {
      const [a, b, x] = await Promise.all([fetchOkxTicker('BTC-USDT'), fetchOkxTicker('ETH-USDT'), fetchOkxTicker('ETH-BTC')]);
      const r = triangular(a, b, x, Number(triFee.value) || 0);
      const r0 = triangular(a, b, x, 0);
      triOut([
        ['USDT→BTC→ETH→USDT', bpsF(r.viaBaseBps, 2), signCls(r.viaBaseBps)],
        ['USDT→ETH→BTC→USDT', bpsF(r.viaCrossBps, 2), signCls(r.viaCrossBps)],
        ['Best before fees', bpsF(r0.bestBps, 2), signCls(r0.bestBps)],
        ['ETH-BTC vs implied', bpsF(r.impliedCrossGapBps, 2), signCls(r.impliedCrossGapBps)],
        ['ETH-BTC mid', num((x.bid + x.ask) / 2, 6)],
        ['Implied (ETH/BTC)', num((b.bid + b.ask) / (a.bid + a.ask), 6)],
      ]);
    } catch (e) {
      triOut([['Triangular', e instanceof BlockedError || isNetworkBlock(e) ? 'OKX blocked on this network' : String(e)]]);
    }
  }
  triFee.addEventListener('change', () => void tri());

  function render(): void {
    const gaps = gapsVsMedian(quotes);
    qt.set(gaps.map((g) => ({ q: g.quote, gap: g.gapBps })));
    et.set(crossEdges(quotes, Date.now()).filter((e) => !sameKind.checked || e.sameKind));
  }
  return s;
}
