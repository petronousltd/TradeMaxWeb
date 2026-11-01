import { OptionChainData } from '../analysis/options';
import { buildSmiles, closeToCloseVol, impliedCorrelationProxy, IvCalendar, ivCalendars, ivSurface, skewStats, Smile, SkewStats, SURFACE_DELTAS, tailHedgeTable, varianceSwapFromChain, VrpPoint, vrpSeries, Bar } from '../quant/arb/vol';
import { gbmPath, GammaScalpConfig, PathPoint, simulateGammaScalp } from '../quant/arb/gammaScalp';
import { correlation, interp } from '../quant/arb/stats';
import { fetchDeribitBars, fetchDeribitChain, fetchDvol } from '../quant/arb/venues';
import { button, canvas, dateF, field, h, heatGrid, kv, lineChart, note, num, numInput, pct, section, Section, select, signCls, SortTable, usd } from './arbDeskKit';

type Coin = 'BTC' | 'ETH';

interface CoinData {
  chain: OptionChainData;
  smiles: Smile[];
  skews: Array<SkewStats & { vs: number }>;
  dvol: Array<[number, number]>;
  daily: Bar[];
  hourly?: Bar[];
}

/** ATM IV at a constant tenor by linear interpolation of total variance σ²T across expiries. */
function atmAtTenor(skews: readonly SkewStats[], days: number): number {
  const pts = skews.filter((s) => Number.isFinite(s.atm)).map((s) => [s.days, s.atm * s.atm * s.T] as [number, number]);
  if (!pts.length) return NaN;
  const T = days / 365;
  const w = interp(pts, days);
  return Math.sqrt(Math.max(0, w) / T);
}

export function volSection(parent: HTMLElement): Section {
  const coin = select([['BTC', 'BTC'], ['ETH', 'ETH']], 'BTC');
  const cache = new Map<Coin, CoinData>();
  const now = () => Date.now();

  async function load(c: Coin): Promise<CoinData> {
    const [chain, dvol, daily] = await Promise.all([fetchDeribitChain(c), fetchDvol(c, 420), fetchDeribitBars(`${c}-PERPETUAL`, '1D', 420)]);
    const t = now();
    const smiles = buildSmiles(chain.options, t);
    const skews = smiles.map((s) => ({ ...skewStats(s), vs: varianceSwapFromChain(chain.options, s.expiry, t).vol }));
    const d: CoinData = { chain, smiles, skews, dvol, daily };
    cache.set(c, d);
    return d;
  }

  const s = section(parent, 'Options & volatility (Deribit)', {
    autoMs: 120_000,
    hint: 'Deribit option marks over the public JSON-RPC socket. Smile per expiry from OTM options; 25Δ RR = IV(25Δc) − IV(25Δp), BF = average of the wings − ATM. VRP = implied (DVOL) − trailing 30-day realised (close-to-close and Parkinson on daily perp candles). Variance-swap strike by discrete log-contract replication over listed strikes.',
    refresh: async () => {
      const c = coin.value as Coin;
      const other: Coin = c === 'BTC' ? 'ETH' : 'BTC';
      const [d, o] = await Promise.all([load(c), load(other).catch(() => undefined)]);
      render(c, d, o);
    },
  });
  field(s.tools, 'Coin', coin).addEventListener('change', () => void s.refresh?.());

  const head = kv(s.body);
  s.body.append(h('div', { class: 'arbSub', text: 'ATM term structure & variance-swap vol' }));
  const termChart = canvas(s.body, 140);
  const skewTable = new SortTable<SkewStats & { vs: number }>(
    s.body,
    [
      { key: 'exp', label: 'Expiry', val: (r) => r.expiry, fmt: (r) => dateF(r.expiry) },
      { key: 'days', label: 'Days', val: (r) => r.days, fmt: (r) => r.days.toFixed(1) },
      { key: 'fwd', label: 'Forward', val: (r) => r.forward, fmt: (r) => num(r.forward, 0) },
      { key: 'atm', label: 'ATM', val: (r) => r.atm, fmt: (r) => pct(r.atm, 1) },
      { key: 'c25', label: '25Δc', val: (r) => r.call25, fmt: (r) => pct(r.call25, 1) },
      { key: 'p25', label: '25Δp', val: (r) => r.put25, fmt: (r) => pct(r.put25, 1) },
      { key: 'rr', label: 'RR25', val: (r) => r.rr25, fmt: (r) => pct(r.rr25, 2), cls: (r) => signCls(r.rr25) },
      { key: 'bf', label: 'BF25', val: (r) => r.bf25, fmt: (r) => pct(r.bf25, 2) },
      { key: 'vs', label: 'VarSwap', val: (r) => r.vs, fmt: (r) => pct(r.vs, 1), title: 'Fair variance-swap vol from discrete replication (truncated strikes bias low)' },
    ],
    { sortKey: 'exp', desc: false },
  );
  s.body.append(h('div', { class: 'arbSub', text: 'IV surface (expiry × call delta; 75/90 = 25Δ/10Δ puts)' }));
  const surf = canvas(s.body, 200);

  s.body.append(h('div', { class: 'arbSub', text: 'Volatility risk premium (DVOL vs realised 30 d)' }));
  const vrpChart = canvas(s.body, 150);
  const zChart = canvas(s.body, 80);
  const vrpKv = kv(s.body);

  s.body.append(h('div', { class: 'arbSub', text: 'Implied correlation PROXY (BTC vs ETH, 30 d)' }));
  const corrKv = kv(s.body);
  note(s.body, 'Proxy only: ρ = (σ_BTC² + σ_ETH² − σ_ETH/BTC²) / (2 σ_BTC σ_ETH) with ATM 30-day implieds and the REALISED 30-day vol of the ETH/BTC cross (no listed cross options). Compare with the realised return correlation.');

  s.body.append(h('div', { class: 'arbSub', text: 'Tail-hedge cost: OTM put premium as % of spot notional' }));
  const tail = new SortTable<{ expiry: number; days: number; c: number[]; ann10: number }>(
    s.body,
    [
      { key: 'exp', label: 'Expiry', val: (r) => r.expiry, fmt: (r) => dateF(r.expiry) },
      { key: 'days', label: 'Days', val: (r) => r.days, fmt: (r) => r.days.toFixed(0) },
      ...[5, 10, 15, 20].map((p, i) => ({ key: `c${p}`, label: `${p}% OTM`, val: (r: { c: number[] }) => r.c[i], fmt: (r: { c: number[] }) => `${r.c[i].toFixed(3)}%` })),
      { key: 'ann', label: '10% ann.', val: (r) => r.ann10, fmt: (r) => `${r.ann10.toFixed(1)}%`, title: 'Annualised cost of rolling the 10% OTM put' },
    ],
    { sortKey: 'exp', desc: false },
  );

  s.body.append(h('div', { class: 'arbSub', text: 'IV calendar spreads (ATM, consecutive expiries)' }));
  const calT = new SortTable<IvCalendar>(
    s.body,
    [
      { key: 'near', label: 'Near', val: (r) => r.near.expiry, fmt: (r) => `${dateF(r.near.expiry)} ${pct(r.near.atm, 1)}` },
      { key: 'far', label: 'Far', val: (r) => r.far.expiry, fmt: (r) => `${dateF(r.far.expiry)} ${pct(r.far.atm, 1)}` },
      { key: 'spr', label: 'IV spread', val: (r) => r.ivSpread, fmt: (r) => pct(r.ivSpread, 2), cls: (r) => signCls(r.ivSpread) },
      { key: 'fwd', label: 'Fwd vol', val: (r) => r.forwardVol, fmt: (r) => pct(r.forwardVol, 1), cls: (r) => (Number.isFinite(r.forwardVol) ? '' : 'neg') },
      { key: 'debit', label: 'Debit $', val: (r) => r.debit, fmt: (r) => usd(r.debit) },
      { key: 'vega', label: 'Net vega', val: (r) => r.netVega, fmt: (r) => num(r.netVega, 1) },
      { key: 'theta', label: 'Net θ/day', val: (r) => r.netTheta, fmt: (r) => num(r.netTheta, 1), cls: (r) => signCls(r.netTheta) },
    ],
    { sortKey: 'near', desc: false },
  );
  note(s.body, 'Long far / short near call at the near forward, per 1 coin. Fwd vol = √((σ₂²T₂ − σ₁²T₁)/(T₂ − T₁)); blank = calendar arbitrage (total variance falling).');

  // ── Gamma scalping simulator ──
  s.body.append(h('div', { class: 'arbSub', text: 'Gamma-scalping / short-vol simulator' }));
  const gt = h('div', { class: 'arbTools' });
  s.body.append(gt);
  const side = select([['long', 'Long straddle (gamma scalp)'], ['short', 'Short straddle (VRP harvest)']], 'long');
  const tenor = numInput(30, '1', 44);
  const ivIn = numInput(50, '0.5', 44);
  const qty = numInput(1, '0.1', 44);
  const mode = select([['threshold', 'Δ band'], ['interval', 'Every N h']], 'threshold');
  const band = numInput(0.1, '0.01', 44);
  const every = numInput(4, '1', 40);
  const fee = numInput(5, '0.5', 40);
  const optFee = numInput(3, '0.5', 40);
  const pathSrc = select([['hist', 'Historical (hourly perp)'], ['sim', 'Simulated GBM']], 'hist');
  const simVol = numInput(55, '1', 44);
  const days = numInput(14, '1', 40);
  const lossStop = numInput(0, '0.1', 40);
  const moveStop = numInput(0, '1', 40);
  const seed = numInput(1, '1', 40);
  field(gt, 'Side', side);
  field(gt, 'Tenor d', tenor);
  field(gt, 'Entry IV %', ivIn);
  field(gt, 'Qty', qty);
  field(gt, 'Hedge', mode);
  field(gt, 'Band Δ', band);
  field(gt, 'N h', every);
  field(gt, 'Hedge fee bp', fee);
  field(gt, 'Option fee bp', optFee);
  field(gt, 'Path', pathSrc);
  field(gt, 'Sim vol %', simVol);
  field(gt, 'Days', days);
  field(gt, 'Loss stop ×prem (0=off)', lossStop);
  field(gt, 'Move stop % (0=off)', moveStop);
  field(gt, 'Seed', seed);
  gt.append(button('Run', () => void runScalp(), 'primary'));
  const gKv = kv(s.body);
  const gChart = canvas(s.body, 150);
  const gMsg = note(s.body, 'Historical mode replays the last N days of hourly perp closes; IV is held at the entry IV (no vega P&L) unless DVOL history is available, in which case hourly DVOL drives the mark.');

  async function runScalp(): Promise<void> {
    const c = coin.value as Coin;
    gMsg.textContent = 'Running…';
    try {
      let path: PathPoint[];
      const n = Math.max(1, Number(days.value) || 14);
      if (pathSrc.value === 'hist') {
        const [bars, dv] = await Promise.all([fetchDeribitBars(`${c}-PERPETUAL`, '60', n), fetchDvol(c, n + 1, '3600').catch(() => [] as Array<[number, number]>)]);
        const ivAt = new Map(dv.map(([t, v]) => [Math.floor(t / 3_600_000), v]));
        const iv0 = ivAt.get(Math.floor(bars[0]?.t / 3_600_000));
        const shift = iv0 !== undefined ? Number(ivIn.value) / 100 - iv0 : 0;
        path = bars.map((b) => {
          const v = ivAt.get(Math.floor(b.t / 3_600_000));
          return { t: b.t, S: b.c, iv: v !== undefined ? Math.max(0.05, v + shift) : undefined };
        });
      } else {
        path = gbmPath({ S0: cache.get(c)?.chain.spot || 80_000, vol: Number(simVol.value) / 100, years: n / 365, steps: n * 24, seed: Number(seed.value) || 1, t0: Date.now() });
      }
      const cfg: GammaScalpConfig = {
        side: side.value as 'long' | 'short',
        tenorYears: Math.max(n + 0.5, Number(tenor.value) || 30) / 365,
        iv: Number(ivIn.value) / 100,
        qty: Number(qty.value) || 1,
        hedge: mode.value === 'threshold' ? { mode: 'threshold', band: Number(band.value) || 0.1 } : { mode: 'interval', every: Number(every.value) || 1 },
        feeBps: Number(fee.value) || 0,
        optionFeeBps: Number(optFee.value) || 0,
        stop: { lossMultiple: Number(lossStop.value) > 0 ? Number(lossStop.value) : undefined, maxMove: Number(moveStop.value) > 0 ? Number(moveStop.value) / 100 : undefined },
      };
      const r = simulateGammaScalp(path, cfg);
      gKv([
        ['Premium/straddle', usd(r.premium)],
        ['Realised vol', pct(r.realisedVol, 1)],
        ['Entry IV', pct(cfg.iv, 1)],
        ['Gamma P&L', usd(r.gamma), signCls(r.gamma)],
        ['Theta P&L', usd(r.theta), signCls(r.theta)],
        ['Vega P&L', usd(r.vega), signCls(r.vega)],
        ['Residual Δ', usd(r.delta), signCls(r.delta)],
        ['Higher-order', usd(r.residual), signCls(r.residual)],
        ['Costs', usd(-r.costs), 'neg'],
        ['TOTAL', usd(r.total), signCls(r.total)],
        ['Hedge trades', String(r.hedgeTrades)],
        ['Stopped', r.stoppedAt ? `${new Date(r.stoppedAt).toISOString().slice(0, 16)} (${r.stopReason})` : 'no'],
      ]);
      lineChart(
        gChart,
        [
          { label: 'Total', color: '#f2b705', pts: r.steps.map((x) => [x.t, x.cumTotal]) },
          { label: 'Gamma', color: '#81c784', pts: r.steps.map((x) => [x.t, x.cumGamma]) },
          { label: 'Theta', color: '#ef5350', pts: r.steps.map((x) => [x.t, x.cumTheta]) },
        ],
        { yFmt: (y) => usd(y), xFmt: (x) => new Date(x).toISOString().slice(5, 13), zero: true },
      );
      gMsg.textContent = `${path.length} points; components sum: gamma + theta + vega + delta + higher-order − costs = total (${usd(r.gamma + r.theta + r.vega + r.delta + r.residual - r.costs)}).`;
    } catch (e) {
      gMsg.textContent = `Simulation failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  function render(c: Coin, d: CoinData, o?: CoinData): void {
    const atm30 = atmAtTenor(d.skews, 30);
    const lastDvol = d.dvol[d.dvol.length - 1]?.[1] ?? NaN;
    if (Number.isFinite(atm30)) ivIn.value = (atm30 * 100).toFixed(1);
    head([
      [`${c} index`, num(d.chain.spot, 2)],
      ['Options', String(d.chain.options.length)],
      ['Expiries', String(d.smiles.length)],
      ['DVOL', pct(lastDvol, 1)],
      ['ATM 30 d', pct(atm30, 1)],
    ]);
    skewTable.set(d.skews);
    lineChart(
      termChart,
      [
        { label: 'ATM IV', color: '#f2b705', pts: d.skews.map((x) => [x.days, x.atm * 100]) },
        { label: 'Var-swap vol', color: '#80deea', pts: d.skews.map((x) => [x.days, x.vs * 100]), dash: [4, 3] },
        { label: 'RR25', color: '#ef5350', pts: d.skews.map((x) => [x.days, x.rr25 * 100]) },
      ],
      { yFmt: (y) => `${y.toFixed(1)}`, xFmt: (x) => `${x.toFixed(0)}d` },
    );
    const grid = ivSurface(d.smiles);
    heatGrid(
      surf,
      grid.map((r) => `${dateF(r.expiry).slice(2)} ${r.days.toFixed(0)}d`),
      SURFACE_DELTAS.map((x) => (x === 0.5 ? 'ATM' : x < 0.5 ? `${Math.round(x * 100)}c` : `${Math.round((1 - x) * 100)}p`)),
      grid.map((r) => r.ivs.map((v) => v * 100)),
      (v) => v.toFixed(1),
    );

    // VRP
    const vrp: VrpPoint[] = vrpSeries(d.daily, d.dvol, 30, 90);
    lineChart(
      vrpChart,
      [
        { label: 'DVOL', color: '#f2b705', pts: vrp.map((p) => [p.t, p.iv * 100]) },
        { label: 'RV c-c 30d', color: '#80deea', pts: vrp.map((p) => [p.t, p.rvCc * 100]) },
        { label: 'RV Parkinson', color: '#9ccc65', pts: vrp.map((p) => [p.t, p.rvPk * 100]), dash: [3, 3] },
      ],
      { yFmt: (y) => `${y.toFixed(0)}%`, xFmt: (x) => dateF(x) },
    );
    lineChart(zChart, [{ label: 'VRP z (90 d)', color: '#ef5350', pts: vrp.map((p) => [p.t, p.z]), bars: true }], { yFmt: (y) => y.toFixed(1), zero: true });
    const L = vrp[vrp.length - 1];
    vrpKv(
      L
        ? [
            ['DVOL', pct(L.iv, 1)],
            ['RV c-c 30d', pct(L.rvCc, 1)],
            ['RV Parkinson', pct(L.rvPk, 1)],
            ['VRP (c-c)', pct(L.vrp, 1), signCls(L.vrp)],
            ['VRP (Park.)', pct(L.iv - L.rvPk, 1), signCls(L.iv - L.rvPk)],
            ['z-score', num(L.z, 2), Math.abs(L.z) > 2 ? 'hot' : ''],
            ['ATM30 − RV', pct(atm30 - L.rvCc, 1), signCls(atm30 - L.rvCc)],
          ]
        : [['VRP', 'not enough history']],
    );

    // Correlation proxy
    if (o) {
      const btc = c === 'BTC' ? d : o;
      const eth = c === 'BTC' ? o : d;
      const ivB = atmAtTenor(btc.skews, 30);
      const ivE = atmAtTenor(eth.skews, 30);
      const eDay = new Map(eth.daily.map((b) => [Math.floor(b.t / 86_400_000), b.c]));
      const pairs = btc.daily.map((b) => [b.c, eDay.get(Math.floor(b.t / 86_400_000))] as const).filter((p): p is readonly [number, number] => p[1] !== undefined).slice(-31);
      const ratio = pairs.map(([b, e]) => e / b);
      const crossVol = closeToCloseVol(ratio, 365);
      const rb = pairs.slice(1).map(([b], i) => Math.log(b / pairs[i][0]));
      const re = pairs.slice(1).map(([, e], i) => Math.log(e / pairs[i][1]));
      const p = impliedCorrelationProxy(ivB, ivE, crossVol);
      corrKv([
        ['BTC ATM 30d', pct(ivB, 1)],
        ['ETH ATM 30d', pct(ivE, 1)],
        ['ETH/BTC RV 30d', pct(crossVol, 1)],
        ['Implied ρ (proxy)', `${num(p.rho, 2)}${p.clamped ? ' (clamped)' : ''}`, p.clamped ? 'neg' : ''],
        ['Realised ρ 30d', num(correlation(rb, re), 2)],
      ]);
    } else corrKv([['Proxy', 'other coin chain unavailable']]);

    // Tail hedges
    const t = tailHedgeTable(d.smiles, d.chain.spot);
    tail.set(
      d.smiles.map((sm) => {
        const rows = t.filter((r) => r.expiry === sm.expiry);
        return { expiry: sm.expiry, days: sm.T * 365, c: rows.map((r) => r.costPct), ann10: rows.find((r) => r.otmPct === 10)?.annualPct ?? NaN };
      }),
    );
    calT.set(ivCalendars(d.smiles));
  }
  return s;
}
