/**
 * Option tab → PDF library: the strategies, rules and models of eleven option books, grouped by book, in one mini
 * window (registered as `opt-pdf` by src/ui/optionsMount.ts).
 *  - Pick a PDF and one of its strategies: legs priced with Black-Scholes on a model market (spot, ATM IV, skew,
 *    DTE, strike step) — or the loaded chain's spot / IV / strike step — with max P/L, break-evens, POP, EV, Greeks
 *    and Johnson's DTRRR / VTRRR tiles; "Open in Builder" maps the legs onto the loaded chain.
 *  - Charts: payoff at expiry / today / mid-life, Greek curves (Δ Γ Θ vega), a rotatable 3-D P&L surface (price × time
 *    or price × IV), a price × date scenario heat table, and the book's own worked example (stated vs recomputed).
 *  - Per-book tools: Elliott planner, Johnson ratio desk + condor optimiser, Catolico adjustment simulator, cheat-sheet
 *    checklist, Pristine scan, GARCH / TARCH / CTARCH lab, RBF pricer with its V(S, t) surface, primer charts,
 *    futures MTM / chips & hawa, option analysis.
 *  - Scanner: every strategy (this book or all) built on the loaded chain or a watchlist and checked against its book's
 *    entry conditions (src/options/pdfScanner.ts), ranked ENTRY / WATCH.
 *  - Trade plans: recorded end to end (thesis, Plan A target / stop / time exit, Plan B moves with concrete legs,
 *    journal of every trigger and action) in localStorage `trademax.options.pdfplans.v1` (src/options/optionPlan.ts).
 * Analysis only: nothing is sent to a broker. Maths: src/options/{pdfLibrary,johnson,garch,rbf,elliottPlan,pdfRules}.ts.
 */
import type { Bar, UsChain } from '../options/chain';
import { strikesOf } from '../options/chain';
import { annualised, fitGarch, forecastVol, pctLogReturns, volSignal, type GarchFit, type GarchKind } from '../options/garch';
import { DEFAULT_HPD, positionRatios, ratioScenarios, ratioVerdict, scenarioMoves, warningCross, WARNING_LEVEL, type RatioEnv } from '../options/johnson';
import { clusters, dividerTargets, pickEwStrategy, retracements, ruleChecks, timeTargets, wave4Levels, wave5Targets, zigzagC, type EwInput, type WavePos } from '../options/elliottPlan';
import { autoStep, buildModelLegs, exampleNet, exampleRows, parseExLegs, examplePnl, PDF_STRATEGIES, PDFS, pdfStrategy, strategiesOf, type ModelMarket, type PdfId, type PdfStrategy } from '../options/pdfLibrary';
import { ADJ_EXITS, adjustBook, CHEAT_SHEET, coverage, cheatCheck, chipsHawa, DELTA_BANDS, ironFlyWing, majorDowntrend, markToMarket, nextAdjustment, NORMAL_COVERAGE, optionAnalysis, parityCall, PROB_TABLE, sigmaMove, surrogate, triggerMove, type AdjState, type CallBook, type IvTrend } from '../options/pdfRules';
import { bsm } from '../options/pricing';
import { rbfPrice, type RbfContract } from '../options/rbf';
import { analyze, MULT, pnlAt, positionGreeks, type Env, type OptLeg } from '../options/strategies';
import { mapToChain, marketState, scanPdfStrategies, strategyBias, strategyStep, type MarketState, type ScanRow } from '../options/pdfScanner';
import { addNote, applyPlanB, buildOptionPlan, closePlan, evaluatePlan, recordMark, type OptionPlan } from '../options/optionPlan';
import { expiryVols } from '../options/vol';
import { runPristine, pvOptionPlan } from '../indicators/pristineOptions';
import { ewAnalyze } from '../indicators/elliottOptions';
import { lineChart } from './optionsCharts';
import { orbit, surfaceChart } from './surface3d';

export interface PdfLabCtx {
  chain(): UsChain | undefined;
  bars(): Bar[] | undefined;
  env(): Env;
  /** Stored daily IV30 history of a symbol (fractions). */
  ivHistory(sym: string): number[];
  /** Map model legs (priced on spot `modelSpot`) onto the loaded chain and open the Builder; returns an error text. */
  sendToBuilder(legs: OptLeg[], modelSpot: number): string | undefined;
  /** Fetch another symbol's chain, daily history and stored IV history (scanner watchlists, plan marks). */
  fetchSymbol(sym: string): Promise<{ chain: UsChain; bars: Bar[]; ivHist: number[] }>;
  /** Subscribe to chain / store changes; returns unsubscribe. */
  onChange(fn: () => void): () => void;
}

const KEY = 'trademax.options.pdf.v1';
const PLAN_KEY = 'trademax.options.pdfplans.v1';
const DAY = 86_400_000;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const f2 = (x: number | undefined, d = 2) => (x === undefined || !Number.isFinite(x) ? '—' : x.toFixed(d));
const fp = (x: number) => (Math.abs(x) >= 1000 ? x.toFixed(0) : Math.abs(x) >= 100 ? x.toFixed(1) : Math.abs(x) >= 1 ? x.toFixed(2) : x.toPrecision(4));
const pct = (x: number | undefined, d = 1) => (x === undefined || !Number.isFinite(x) ? '—' : `${(x * 100).toFixed(d)}%`);
const usd = (x: number | undefined, d = 0) => {
  if (x === undefined || Number.isNaN(x)) return '—';
  if (Math.abs(x) < 0.5 && d === 0) return '$0';
  if (x === Infinity) return 'Unlimited';
  if (x === -Infinity) return '−Unlimited';
  return `${x < 0 ? '−' : ''}$${Math.abs(x).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })}`;
};
const num = (x: number) => (Math.abs(x) >= 1e5 ? Math.round(x).toLocaleString() : Number(x.toPrecision(6)).toLocaleString(undefined, { maximumFractionDigits: 6 }));
const tile = (k: string, v: string, title = '') => `<div class="ox-tile"${title ? ` title="${esc(title)}"` : ''}><small>${esc(k)}</small><b>${v}</b></div>`;
const heat = (v: number, amax: number) => {
  const t = Math.min(1, Math.abs(v) / (amax || 1));
  return v >= 0 ? `rgba(38,166,154,${(0.12 + 0.6 * t).toFixed(2)})` : `rgba(239,83,80,${(0.12 + 0.6 * t).toFixed(2)})`;
};
const list = (title: string, xs: string[] | undefined) => (xs?.length ? `<div class="px-rule"><b>${esc(title)}</b><ul>${xs.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : '');

interface Saved {
  pdf: PdfId;
  id: string;
  mkt: Partial<ModelMarket>;
  hpd: number;
  dviv: number;
  dvrf: number;
}

const PDF_MARKET: Partial<Record<PdfId, Partial<ModelMarket>>> = {
  strategies: { S: 5200, step: 100, iv: 0.2, skew: 0.3 },
  elliott: { S: 100, step: 2.5, iv: 0.25, skew: 0.2 },
  cheat: { S: 100, step: 2.5, iv: 0.3, skew: 0.4 },
  velez: { S: 50, step: 2.5, iv: 0.4, skew: 0.2 },
  garch: { S: 100, step: 1, iv: 0.22, skew: 0.3 },
  derivative: { S: 100, step: 5, iv: 0.25, skew: 0 },
  basics: { S: 1000, step: 20, iv: 0.22, skew: 0.2 },
};

function load(): Saved {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Saved>;
    return { pdf: v.pdf && PDFS.some((p) => p.id === v.pdf) ? v.pdf : 'strategies', id: v.id && pdfStrategy(v.id) ? v.id : 'iron_condor', mkt: v.mkt ?? {}, hpd: v.hpd ?? DEFAULT_HPD, dviv: v.dviv ?? 2.57, dvrf: v.dvrf ?? 0.0095 };
  } catch {
    return { pdf: 'strategies', id: 'iron_condor', mkt: {}, hpd: DEFAULT_HPD, dviv: 2.57, dvrf: 0.0095 };
  }
}

const CSS = `
.px-root .px-rule ul{margin:2px 0 4px;padding-left:18px}
.px-root .px-rule li{margin:1px 0}
.px-root .px-card{border:1px solid var(--border);border-radius:6px;padding:6px 8px;line-height:1.45}
.px-root .px-card .px-view{color:var(--muted)}
.px-root .px-src{border-left:3px solid var(--accent);padding:3px 8px;background:rgba(242,183,5,.05)}
.px-root .px-src b{color:var(--text)}
.px-root .px-mkt input[type=number]{width:70px}
.px-root .px-legs td,.px-root .px-legs th{text-align:center}
.px-root details>summary{cursor:pointer;color:var(--accent);font-weight:600;margin:4px 0}
.px-root .px-ok{color:#26a69a;font-weight:700}
.px-root .px-no{color:#ef5350;font-weight:700}
.px-root .px-bad td{background:rgba(239,83,80,.18)}
.px-root .ox-chartbox.surf{height:300px}
.px-root .px-tool{display:flex;flex-direction:column;gap:6px}
.px-root .px-btns{display:flex;flex-wrap:wrap;gap:4px}
.px-root .px-tag{display:inline-block;padding:0 6px;border-radius:8px;font-size:10px;border:1px solid var(--border);color:var(--muted)}
.px-root .px-pick{border:1px solid rgba(242,183,5,.5);border-radius:6px;padding:6px 8px}
.px-root .ox-table td.l,.px-root .ox-table th.l{text-align:left;white-space:normal}`;
let cssDone = false;

export function buildPdfLab(body: HTMLElement, ctx: PdfLabCtx): () => void {
  if (!cssDone && typeof document !== 'undefined') {
    const s = document.createElement('style');
    s.textContent = CSS;
    document.head.append(s);
    cssDone = true;
  }
  const saved = load();
  const env0 = ctx.env();
  const st = {
    ...saved,
    mkt: { S: 100, iv: 0.25, skew: 0.3, r: env0.r, q: 0, now: env0.now, nearDte: 30, farDte: 60, step: 2.5, qty: 1, ...PDF_MARKET[saved.pdf], ...saved.mkt } as ModelMarket,
    cam: { yaw: -0.65, pitch: 0.6 },
    surf: 'time' as 'time' | 'iv',
    greek: 'delta' as 'delta' | 'gamma' | 'theta' | 'vega',
    hover: undefined as number | undefined,
  };
  const persist = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify({ pdf: st.pdf, id: st.id, mkt: { S: st.mkt.S, iv: st.mkt.iv, skew: st.mkt.skew, nearDte: st.mkt.nearDte, farDte: st.mkt.farDte, step: st.mkt.step, r: st.mkt.r, qty: st.mkt.qty }, hpd: st.hpd, dviv: st.dviv, dvrf: st.dvrf }));
    } catch {
      /* private mode */
    }
  };

  body.classList.add('px-root');
  body.innerHTML = `<div class="ox-bar"><b>📚 Strategy library</b>
      <label class="ox-l">Book <select class="px-pdf">${PDFS.map((p) => `<option value="${p.id}">${esc(p.title)} (${strategiesOf(p.id).length})</option>`).join('')}</select></label>
      <label class="ox-l">Strategy <select class="px-st"></select></label>
      <button data-act="chain" title="Use the loaded chain's spot, ATM IV, strike step and rate">Use loaded chain</button>
      <button data-act="plan" title="Record an end-to-end trade plan (Plan A, Plan B, journal) for this strategy">Record plan</button>
      <button class="ox-go" data-act="builder" title="Map these legs to the nearest listed strikes / expiries of the loaded chain">Open in Builder</button>
      <span class="ox-status px-status"></span></div>
    <div class="ox-form px-mkt">
      <label>Spot <input type="number" data-m="S" step="any"></label>
      <label>ATM IV % <input type="number" data-m="iv" step="0.1"></label>
      <label title="IV(K) = IV − skew · ln(K / S): puts richer for skew > 0">Skew <input type="number" data-m="skew" step="0.05"></label>
      <label>Near DTE <input type="number" data-m="nearDte" min="1" step="1"></label>
      <label>Far DTE <input type="number" data-m="farDte" min="1" step="1"></label>
      <label>Strike step <input type="number" data-m="step" step="any"></label>
      <label>Rate % <input type="number" data-m="r" step="0.05"></label>
      <label>Qty × <input type="number" data-m="qty" min="1" step="1"></label>
    </div>
    <div class="ox-note px-src"></div>
    <div class="ox-stats px-tiles"></div>
    <div class="px-card"></div>
    <div class="ox-two">
      <div><h4>Payoff — at expiry, today and mid-life <small>(model market)</small></h4><div class="ox-chartbox"><canvas class="px-payoff"></canvas></div><div class="ox-hover px-hover"></div></div>
      <div><h4>Greeks vs price <select class="px-greek"><option value="delta">Delta (shares)</option><option value="gamma">Gamma</option><option value="theta">Theta $/day</option><option value="vega">Vega $/pt</option></select></h4><div class="ox-chartbox"><canvas class="px-greeks"></canvas></div></div>
    </div>
    <div class="ox-two">
      <div><h4>3-D P&L surface <select class="px-surf"><option value="time">price × days to expiry</option><option value="iv">price × IV shift (today)</option></select> <small>drag to rotate</small></h4><div class="ox-chartbox surf"><canvas class="px-3d"></canvas></div></div>
      <div><h4>Scenario table — P&L by price and date</h4><div class="ox-tablewrap px-scen"></div></div>
    </div>
    <details class="px-scanwrap" open><summary>Scanner — every strategy's entry conditions on live chains</summary><div class="px-scan"></div></details>
    <details class="px-planwrap" open><summary>Trade plans — recorded end to end, Plan A and Plan B</summary><div class="px-plans"></div></details>
    <details class="px-exwrap" open><summary>Worked example from the book</summary><div class="px-ex"></div></details>
    <details class="px-toolwrap" open><summary class="px-toolsum">Tools</summary><div class="px-tool"></div></details>
    <details><summary>What this book describes that is not built, and why</summary><div class="px-limits ox-note"></div></details>
    <div class="ox-note">Model prices: Black-Scholes with a linear skew; paper analysis only — nothing is sent to a broker and none of this is financial advice.</div>`;
  const $ = <T extends HTMLElement = HTMLElement>(s: string) => body.querySelector<T>(s)!;
  const pdfSel = $<HTMLSelectElement>('.px-pdf');
  const stSel = $<HTMLSelectElement>('.px-st');

  const strategy = (): PdfStrategy => pdfStrategy(st.id) ?? strategiesOf(st.pdf)[0];
  const env = (): Env => ({ r: st.mkt.r, q: st.mkt.q, now: st.mkt.now });
  const legsNow = (): OptLeg[] => buildModelLegs(strategy(), st.mkt);
  const ratioEnv = (): RatioEnv => ({ hpd: st.hpd, dviv: st.dviv, dvrf: st.dvrf, ivAt: () => st.mkt.iv });

  const fillStrategies = () => {
    const xs = strategiesOf(st.pdf);
    if (!xs.some((x) => x.id === st.id)) st.id = xs[0].id;
    stSel.innerHTML = xs.map((x) => `<option value="${x.id}"${x.id === st.id ? ' selected' : ''}>${esc(x.name)}</option>`).join('');
    pdfSel.value = st.pdf;
  };
  const applyStrategyMarket = () => {
    const s = strategy();
    Object.assign(st.mkt, s.market ?? {});
    if (s.dte) {
      st.mkt.nearDte = s.dte[0];
      st.mkt.farDte = s.dte[1];
    }
  };
  const syncInputs = () => {
    for (const el of body.querySelectorAll<HTMLInputElement>('[data-m]')) {
      const k = el.dataset.m as keyof ModelMarket;
      const v = st.mkt[k] as number;
      el.value = k === 'iv' || k === 'r' ? (v * 100).toFixed(k === 'r' ? 2 : 1) : String(Number(v.toPrecision(8)));
    }
  };

  // ── Core drawing ───────────────────────────────────────────────────────────
  let lastLegs: OptLeg[] = [];
  let lastA: ReturnType<typeof analyze> | undefined;
  const sdOf = () => st.mkt.iv * Math.sqrt(Math.max(1, st.mkt.nearDte) / 365);
  const priceGrid = (n: number) => {
    const sd = Math.max(0.03, sdOf());
    const lo = st.mkt.S * Math.exp(-2.6 * sd);
    const hi = st.mkt.S * Math.exp(2.6 * sd);
    return Array.from({ length: n }, (_, i) => lo + ((hi - lo) * i) / (n - 1));
  };

  const drawCore = () => {
    const s = strategy();
    const src = PDFS.find((p) => p.id === s.pdf)!;
    $('.px-src').innerHTML = `<b>${esc(src.title)}</b> — ${esc(src.by)}<br>${esc(src.built)}`;
    $('.px-limits').innerHTML = `<ul>${src.limits.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`;
    let legs: OptLeg[];
    try {
      legs = legsNow();
    } catch (e) {
      $('.px-card').innerHTML = `<span class="ox-bad">⚠ ${esc(String(e))}</span>`;
      return;
    }
    lastLegs = legs;
    const e = env();
    const a = analyze(legs, st.mkt.S, e, { points: 160 });
    lastA = a;
    const rr = positionRatios(legs, st.mkt.S, e, ratioEnv());
    $('.px-tiles').innerHTML = [
      tile(a.net >= 0 ? 'Net debit' : 'Net credit', usd(Math.abs(a.net))),
      tile('Max profit', a.unlimitedProfit ? 'Unlimited' : usd(a.maxProfit)),
      tile('Max loss', a.unlimitedLoss ? '−Unlimited' : usd(a.maxLoss)),
      tile('Break-evens', a.breakevens.length ? a.breakevens.map(fp).join(' / ') : '—'),
      tile('POP', pct(a.pop, 0), 'Probability of profit at the first expiry (lognormal at the legs\' IV)'),
      tile('EV', usd(a.ev), 'Expected P&L at expiry under the model distribution'),
      tile('Δ', a.greeks.delta.toFixed(1)),
      tile('Γ', a.greeks.gamma.toFixed(3)),
      tile('Θ/day', usd(a.greeks.theta, 2)),
      tile('Vega', usd(a.greeks.vega, 2)),
      tile('DTRRR', rr.valid ? f2(rr.dtrrr) : 'n/a', 'Johnson: (Delta + Gamma effect) / Theta effect over the holding period; needs Θ > 0, Γ < 0'),
      tile('VTRRR', rr.valid ? f2(rr.vtrrr) : 'n/a', 'Johnson: Vega effect / Theta effect'),
      tile('Capital', usd(a.buyingPower)),
    ].join('');
    $('.px-card').innerHTML = `<div><b>${esc(s.name)}</b> <span class="px-view">· ${esc(s.view)}</span>${s.cheat ? ' <span class="px-tag">cheat-sheet row</span>' : ''}</div>
      <table class="ox-table px-legs"><thead><tr><th>Qty</th><th>Type</th><th>Strike</th><th>DTE</th><th>IV</th><th>Model price</th><th>Δ</th></tr></thead><tbody>${legs
        .map((l) => {
          if (l.kind === 'stock') return `<tr><td>${l.qty}</td><td>${l.qty >= 0 ? 'Long' : 'Short'} stock / future</td><td>—</td><td>—</td><td>—</td><td>${fp(l.price)}</td><td>${l.qty}</td></tr>`;
          const dte = Math.round((l.expiry! - st.mkt.now) / 86_400_000);
          const g = bsm({ right: l.kind, S: st.mkt.S, K: l.strike!, T: dte / 365, sigma: l.iv!, r: st.mkt.r, q: st.mkt.q });
          return `<tr class="${l.qty < 0 ? 'ox-short' : 'ox-long'}"><td>${l.qty > 0 ? '+' : ''}${l.qty}</td><td>${l.kind.toUpperCase()}</td><td>${fp(l.strike!)}</td><td>${dte}</td><td>${pct(l.iv)}</td><td>${fp(l.price)}</td><td>${g.delta.toFixed(2)}</td></tr>`;
        })
        .join('')}</tbody></table>
      ${list('Entry', s.entry)}${list('Adjust', s.adjust)}${list('Exit', s.exit)}`;
    drawPayoff();
    drawGreeks();
    draw3d();
    drawScen();
    drawExample();
  };

  const firstExpiry = () => (lastA ? lastA.firstExpiry : st.mkt.now + st.mkt.nearDte * 86_400_000);

  let xAt: ((px: number) => number) | undefined;
  const drawPayoff = () => {
    const cv = $<HTMLCanvasElement>('.px-payoff');
    if (!lastLegs.length) return;
    const e = env();
    const xs = priceGrid(201);
    const fe = firstExpiry();
    const mid = e.now + (fe - e.now) / 2;
    const r = lineChart(cv, {
      xs,
      series: [
        { ys: xs.map((x) => pnlAt(lastLegs, x, fe, e)), color: '#e0e0e0', width: 1.8, pnlFill: true },
        { ys: xs.map((x) => pnlAt(lastLegs, x, mid, e)), color: '#ab47bc', width: 1.3, dash: [2, 3] },
        { ys: xs.map((x) => pnlAt(lastLegs, x, e.now, e)), color: '#4fc3f7', width: 1.5, dash: [5, 3] },
      ],
      markers: [{ x: st.mkt.S, color: '#f2b705', label: `Spot ${fp(st.mkt.S)}`, dash: [] }, ...(lastA?.breakevens ?? []).map((b) => ({ x: b, color: '#9aa0a6', label: `BE ${fp(b)}` }))],
      band: { lo: st.mkt.S * (1 - sdOf()), hi: st.mkt.S * (1 + sdOf()), color: 'rgba(79,195,247,.07)' },
      zeroLine: true,
      fmtX: fp,
      fmtY: (y) => usd(y),
      hoverPx: st.hover,
    });
    xAt = r?.xAt;
    const box = $('.px-hover');
    if (st.hover !== undefined && xAt) {
      const S = xAt(st.hover);
      box.innerHTML = `Price <b>${fp(S)}</b> · expiry <b>${usd(pnlAt(lastLegs, S, fe, e))}</b> · mid-life <b>${usd(pnlAt(lastLegs, S, mid, e))}</b> · today <b>${usd(pnlAt(lastLegs, S, e.now, e))}</b>`;
    } else box.innerHTML = '<span class="ox-key"><i style="background:#e0e0e0"></i>At expiry</span><span class="ox-key"><i style="background:#ab47bc"></i>Mid-life</span><span class="ox-key"><i style="background:#4fc3f7"></i>Today</span><span class="ox-key"><i style="background:rgba(79,195,247,.35)"></i>±1σ</span>';
  };

  const drawGreeks = () => {
    const cv = $<HTMLCanvasElement>('.px-greeks');
    if (!lastLegs.length) return;
    const e = env();
    const xs = priceGrid(121);
    const fe = firstExpiry();
    const half = { ...e, now: e.now + (fe - e.now) / 2 };
    const g = st.greek;
    lineChart(cv, {
      xs,
      series: [
        { ys: xs.map((x) => positionGreeks(lastLegs, x, e)[g]), color: '#4fc3f7', width: 1.6 },
        { ys: xs.map((x) => positionGreeks(lastLegs, x, half)[g]), color: '#ab47bc', width: 1.3, dash: [4, 3] },
      ],
      markers: [{ x: st.mkt.S, color: '#f2b705', label: 'Spot', dash: [] }],
      zeroLine: true,
      fmtX: fp,
      fmtY: (y) => (Math.abs(y) >= 100 ? y.toFixed(0) : y.toFixed(g === 'gamma' ? 3 : 1)),
    });
  };

  const draw3d = () => {
    const cv = $<HTMLCanvasElement>('.px-3d');
    if (!lastLegs.length) return;
    const e = env();
    const xs = priceGrid(36);
    const fe = firstExpiry();
    const days = Math.max(1, (fe - e.now) / 86_400_000);
    if (st.surf === 'time') {
      const ys = Array.from({ length: 16 }, (_, j) => days - (days * j) / 15);
      surfaceChart(cv, { xs, ys, z: ys.map((d) => xs.map((x) => pnlAt(lastLegs, x, fe - d * 86_400_000, e))), yaw: st.cam.yaw, pitch: st.cam.pitch, xLabel: 'Price', yLabel: 'Days to expiry', zLabel: 'P&L $', fmtX: fp, fmtY: (v) => v.toFixed(0), fmtZ: (v) => usd(v), pnl: true, markX: st.mkt.S });
    } else {
      const ys = Array.from({ length: 13 }, (_, j) => -15 + j * 2.5);
      surfaceChart(cv, { xs, ys, z: ys.map((v) => xs.map((x) => pnlAt(lastLegs, x, e.now, e, v / 100))), yaw: st.cam.yaw, pitch: st.cam.pitch, xLabel: 'Price', yLabel: 'IV shift (pts)', zLabel: 'P&L $', fmtX: fp, fmtY: (v) => `${v > 0 ? '+' : ''}${v.toFixed(0)}`, fmtZ: (v) => usd(v), pnl: true, markX: st.mkt.S });
    }
  };

  const drawScen = () => {
    if (!lastLegs.length) return;
    const e = env();
    const fe = firstExpiry();
    const sd = sdOf();
    const ks = [-2, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2];
    const prices = ks.map((k) => st.mkt.S * Math.exp(k * sd));
    const dates = [0, 0.25, 0.5, 0.75, 1].map((f) => e.now + f * (fe - e.now));
    const cells = dates.map((t) => prices.map((p) => pnlAt(lastLegs, p, t, e)));
    const amax = Math.max(...cells.flat().map(Math.abs));
    $('.px-scen').innerHTML = `<table class="ox-table ox-heat"><thead><tr><th>Date \\ Price</th>${prices.map((p, i) => `<th>${fp(p)}<small>${ks[i] === 0 ? 'spot' : `${ks[i] > 0 ? '+' : '−'}${Math.abs(ks[i])}σ`}</small></th>`).join('')}</tr></thead><tbody>${cells
      .map((row, j) => `<tr><th>${j === 4 ? 'Expiry' : j === 0 ? 'Today' : `+${Math.round((dates[j] - e.now) / 86_400_000)}d`}</th>${row.map((v) => `<td style="background:${heat(v, amax)}">${usd(v)}</td>`).join('')}</tr>`)
      .join('')}</tbody></table>`;
  };

  const drawExample = () => {
    const s = strategy();
    const box = $('.px-ex');
    const wrap = $<HTMLDetailsElement>('.px-exwrap');
    wrap.hidden = !s.example;
    if (!s.example) return;
    const ex = s.example;
    const legs = parseExLegs(ex.legs, ex.spot);
    const rows = exampleRows(ex);
    const net = exampleNet(legs, ex.lot);
    box.innerHTML = `<div class="ox-note">Spot at entry <b>${num(ex.spot)}</b> · lot <b>${ex.lot}</b> · legs <b>${esc(ex.legs.replace(/@/g, ' @ '))}</b> · net ${net >= 0 ? 'debit' : 'credit'} <b>${num(Math.abs(net))}</b>${ex.note ? ` — ${esc(ex.note)}` : ''}</div>
      ${rows.length ? `<table class="ox-table"><thead><tr><th>Price at expiry</th><th>P&L stated in the book</th><th>Recomputed</th><th></th></tr></thead><tbody>${rows.map((r) => `<tr class="${r.ok ? '' : 'px-bad'}"><td>${num(r.S)}</td><td>${num(r.stated)}</td><td>${num(r.computed)}</td><td>${r.ok ? '<span class="px-ok">✓ matches</span>' : '<span class="px-no">✗ book arithmetic differs</span>'}</td></tr>`).join('')}</tbody></table>` : ''}
      <div class="ox-chartbox sm"><canvas class="px-excv"></canvas></div>`;
    const ks = legs.filter((l) => l.K !== undefined).map((l) => l.K!);
    const lo = Math.min(ex.spot, ...ks, ...rows.map((r) => r.S)) * 0.94;
    const hi = Math.max(ex.spot, ...ks, ...rows.map((r) => r.S)) * 1.06;
    const xs = Array.from({ length: 161 }, (_, i) => lo + ((hi - lo) * i) / 160);
    lineChart(box.querySelector<HTMLCanvasElement>('.px-excv')!, { xs, series: [{ ys: xs.map((x) => examplePnl(legs, x, ex.lot)), color: '#e0e0e0', width: 1.8, pnlFill: true }], markers: [{ x: ex.spot, color: '#f2b705', label: 'Entry spot', dash: [] }, ...rows.map((r) => ({ x: r.S, color: r.ok ? '#26a69a' : '#ef5350', label: num(r.stated) }))], zeroLine: true, fmtX: fp, fmtY: num });
  };

  // ── PDF tools ──────────────────────────────────────────────────────────────
  let toolCleanup: (() => void) | undefined;
  const toolBox = () => $('.px-tool');
  const closes = () => (ctx.bars() ?? []).map((b) => b.close).filter((x) => x > 0);
  const hv20 = () => {
    const c = closes();
    if (c.length < 22) return undefined;
    const r = pctLogReturns(c.slice(-21)).map((x) => x / 100);
    const m = r.reduce((a, b) => a + b, 0) / r.length;
    return Math.sqrt((r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1)) * 252);
  };

  const tools: Record<PdfId, () => string> = {
    strategies: () => {
      const groups: Array<[string, PdfStrategy[]]> = [
        ['Bullish', strategiesOf('strategies').slice(0, 15)],
        ['Neutral', strategiesOf('strategies').slice(15, 43)],
        ['Bearish', strategiesOf('strategies').slice(43)],
      ];
      const e = env();
      return `<h4>All ${strategiesOf('strategies').length} strategies on this market <small>(click a row to load it)</small></h4><div class="ox-tablewrap"><table class="ox-table px-all"><thead><tr><th class="l">Group</th><th class="l">Strategy</th><th class="l">View</th><th>Net</th><th>Max profit</th><th>Max loss</th><th>Break-evens</th><th>POP</th><th>Book example</th></tr></thead><tbody>${groups
        .flatMap(([g, xs]) =>
          xs.map((x) => {
            const legs = buildModelLegs(x, st.mkt);
            const a = analyze(legs, st.mkt.S, e, { points: 60 });
            const ex = x.example ? exampleRows(x.example) : [];
            const okN = ex.filter((r) => r.ok).length;
            return `<tr data-id="${x.id}" style="cursor:pointer"${x.id === st.id ? ' class="ox-sel"' : ''}><td class="l">${g}</td><td class="l">${esc(x.name)}</td><td class="l">${esc(x.view)}</td><td>${usd(a.net)}</td><td>${a.unlimitedProfit ? '∞' : usd(a.maxProfit)}</td><td>${a.unlimitedLoss ? '−∞' : usd(a.maxLoss)}</td><td>${a.breakevens.map(fp).join(' / ') || '—'}</td><td>${pct(a.pop, 0)}</td><td>${ex.length ? `${okN}/${ex.length} ${okN === ex.length ? '<span class="px-ok">✓</span>' : '<span class="px-no">✗</span>'}` : '—'}</td></tr>`;
          }),
        )
        .join('')}</tbody></table></div>`;
    },
    elliott: () => {
      const bars = ctx.bars();
      let auto = '<div class="ox-note">Load a chain (daily history) to see the automatic wave count from the chart layer.</div>';
      if (bars && bars.length > 60) {
        const r = ewAnalyze(bars.map((b) => ({ t: b.t, o: b.open, h: b.high, l: b.low, c: b.close })));
        auto = r.setup ? `<div class="px-pick"><b>Automatic count (daily, ATR zigzag):</b> ${esc(r.setup.title)} — <b>${esc(r.setup.strategy.name)}</b><br><small>${esc(r.setup.facts.join(' · '))}</small><br>${r.setup.strategy.legs.map(esc).join(' · ')} · unwind ${fp(r.setup.unwind)}</div>` : '<div class="ox-note">The automatic count finds no tradable wave state on the daily bars right now.</div>';
      }
      return `<h4>Wave → strategy matrix (your count)</h4>
        <div class="ox-form px-ew">
          <label>Trend <select data-e="trend"><option value="up">Up</option><option value="down">Down</option></select></label>
          <label>Wave <select data-e="position">${['1', '2', '3', '4', '5', 'A', 'B', 'C', 'D', 'E', 'X'].map((w) => `<option${w === '4' ? ' selected' : ''}>${w}</option>`).join('')}</select></label>
          <label>Stage <select data-e="stage"><option>early</option><option>middle</option><option>late</option></select></label>
          <label>Structure <select data-e="structure"><option>zigzag</option><option>flat</option><option>triangle</option><option>impulse</option><option>combination</option></select></label>
          <label>Prior 2 / 4 <select data-e="priorDepth"><option value="shallow">shallow</option><option value="deep">deep</option></select></label>
          <label class="ox-chk"><input type="checkbox" data-e="highDegree"> high degree</label>
          <label class="ox-chk"><input type="checkbox" data-e="ambiguous"> ambiguous</label>
          <label class="ox-chk"><input type="checkbox" data-e="nestedCountertrend"> countertrend 2 degrees up</label>
          <label class="ox-chk"><input type="checkbox" data-e="inEndingDiagonal"> in ending diagonal</label>
          <label class="ox-chk"><input type="checkbox" data-e="keyReversal"> key reversal</label>
        </div><div class="px-ewpick"></div>
        <h4>Fibonacci targets <small>(type the wave points)</small></h4>
        <div class="ox-form px-ewp">${['Start of 1', 'End of 1', 'End of 2', 'End of 3', 'End of 4', 'A start', 'A end', 'B end'].map((n, i) => `<label>${n} <input type="number" step="any" data-p="${i}"></label>`).join('')}
          <label>Entry date <input type="date" data-t="entry"></label><label>Waves 1–3 took (days) <input type="number" data-t="dur" value="405"></label></div>
        <div class="px-ewout"></div>${auto}`;
    },
    johnson: () => `<div class="ox-form px-jn">
        <label title="Holding period, calendar days">HPD <input type="number" data-j="hpd" min="1" step="1" value="${st.hpd}"></label>
        <label title="Daily vol of the vol index (RMS of the last 5 daily changes), vol points">DVIV <input type="number" data-j="dviv" step="0.01" value="${st.dviv}"></label>
        <label title="Daily vol of the 90-day T-bill (RMS of the last 22 daily changes), % points">DVRF <input type="number" data-j="dvrf" step="0.0001" value="${st.dvrf}"></label>
        <button data-act="jnopt">Optimise condor</button></div>
      <div class="ox-stats px-jntiles"></div>
      <div class="ox-two"><div><h4>DTRRR / VTRRR vs instantaneous price change <small>(red line −4.00 warning)</small></h4><div class="ox-chartbox"><canvas class="px-jncv"></canvas></div></div><div><h4>Risk / return table</h4><div class="ox-tablewrap px-jntab"></div></div></div>
      <div class="px-jnopt"></div>`,
    adjust: () => `<h4>Noise trigger — σ = P·V / √t</h4>
      <div class="ox-form px-ca"><label>Price P <input type="number" data-c="P" step="any" value="${st.mkt.S}"></label><label>IV V % <input type="number" data-c="V" step="0.5" value="${(st.mkt.iv * 100).toFixed(1)}"></label><label>k × σ <input type="number" data-c="k" step="0.1" value="1.5"></label><label>Frame <select data-c="frame"><option value="252">1 day</option><option value="1638">1 hour</option><option value="50.4">1 week</option></select></label><label>Price now <input type="number" data-c="now" step="any" value="${st.mkt.S}"></label></div>
      <div class="ox-stats px-catiles"></div>
      <div class="ox-two"><div><h4>Normal probability table</h4><table class="ox-table"><thead><tr><th>± σ</th><th>Coverage</th></tr></thead><tbody>${PROB_TABLE.map((r) => `<tr><td>${r.k}</td><td>${pct(r.p)}</td></tr>`).join('')}</tbody></table></div>
      <div><h4>Adjustment simulator <small>(model prices; moves of k·σ, 2 days per step)</small></h4><div class="px-btns"><button data-act="caup">▲ Rally</button><button data-act="cadown">▼ Drop</button><button data-act="careset">Reset to long call</button></div><div class="px-cahist"></div></div></div>
      <div class="ox-chartbox sm"><canvas class="px-cacv"></canvas></div>
      ${list('Exit rules', ADJ_EXITS)}`,
    cheat: () => `<div class="ox-form px-cs"><label>HV % <input type="number" data-cs="hv" step="0.1" value="${((hv20() ?? st.mkt.iv * 0.85) * 100).toFixed(1)}"></label><label>IV trend <select data-cs="trend"><option>stable</option><option>falling</option><option>rising</option></select></label><label>IV rank % <input type="number" data-cs="rank" step="1" value="50"></label></div>
      <div class="px-csout"></div>
      <h4>Iron-butterfly wings = ATM IV × √(days / 365) × ATM strike</h4><div class="ox-stats px-csfly"></div>`,
    velez: () => {
      const bars = ctx.bars();
      if (!bars || bars.length < 40) return '<div class="ox-note">Load a chain: its daily history is scanned for the Pristine buy / sell combinations (3–5 bar run + COG / tail at the band with CCI(5)).</div>';
      const r = runPristine(bars.map((b) => ({ t: b.t, o: b.open, h: b.high, l: b.low, c: b.close })));
      const sigs = r.signals.slice(-8).reverse();
      const c = closes();
      const sma = (n: number, end = c.length) => c.slice(end - n, end).reduce((a, b) => a + b, 0) / n;
      const up = c.length > 45 && c[c.length - 1] > sma(20) && sma(20) > sma(20, c.length - 5) && c[c.length - 1] > sma(40);
      const dn = c.length > 45 && c[c.length - 1] < sma(20) && sma(20) < sma(20, c.length - 5) && c[c.length - 1] < sma(40);
      return `<div class="px-pick"><b>20 / 40 MA rule (as for the NASDAQ):</b> ${up ? 'above rising averages → buy calls / sell puts' : dn ? 'below falling averages → buy puts / sell calls' : 'mixed — no side'}</div>
        <h4>Latest Pristine combinations on the daily bars</h4>${
          sigs.length
            ? `<table class="ox-table"><thead><tr><th class="l">Date</th><th>Side</th><th>Run</th><th>Trigger</th><th>CCI(5)</th><th>Entry</th><th>Stop</th><th>T1</th><th>T2</th><th class="l">Option plan</th></tr></thead><tbody>${sigs
                .map((sg) => {
                  const plan = pvOptionPlan(sg, 86_400_000, st.mkt.step);
                  return `<tr><td class="l">${new Date(bars[sg.i].t).toISOString().slice(0, 10)}</td><td class="${sg.dir > 0 ? 'ox-good' : 'ox-bad'}">${sg.dir > 0 ? 'CALLS' : 'PUTS'}</td><td>${sg.run}</td><td>${sg.trigger}</td><td>${sg.cci.toFixed(0)}</td><td>${fp(sg.entry)}</td><td>${fp(sg.stop)}</td><td>${fp(sg.t1)}</td><td>${fp(sg.t2)}</td><td class="l"><small>${esc(plan.lines[0])}; ${esc(plan.lines[1])}</small></td></tr>`;
                })
                .join('')}</tbody></table>`
            : '<div class="ox-note">No combination in the loaded history.</div>'
        }`;
    },
    garch: () => `<div class="ox-form px-ga"><label>Model <select data-g="kind"><option value="tarch">TARCH (best fit in the paper)</option><option value="garch">GARCH(1,1)</option><option value="ctarch">CTARCH</option></select></label><label title="Trade only when |forecast − IV| exceeds this (vol points)">Filter pts <input type="number" data-g="filter" step="0.5" value="2"></label><label>IV % <input type="number" data-g="iv" step="0.1" value="${(st.mkt.iv * 100).toFixed(1)}"></label><button class="ox-go" data-act="gafit">Fit on loaded history</button></div>
      <div class="px-gaout ox-note">Load a chain (2-year daily history) and press <b>Fit</b>. Student-t maximum likelihood, the last ≤ 750 daily returns.</div>`,
    radial: () => `<div class="ox-form px-rb"><label>Contract <select data-r="contract"><option value="euro_call">European call</option><option value="american_put">American put</option><option value="up_out_call">Up-and-out call (barrier = b)</option><option value="euro_put">European put</option></select></label>
        <label>E <input type="number" data-r="E" value="15" step="any"></label><label>T yrs <input type="number" data-r="T" value="1" step="any"></label><label>σ % <input type="number" data-r="sigma" value="30" step="any"></label><label>r % <input type="number" data-r="r" value="5" step="any"></label><label>a <input type="number" data-r="a" value="1" step="any"></label><label>b <input type="number" data-r="b" value="30" step="any"></label><label>N = M <input type="number" data-r="N" value="50" min="10" max="120" step="1"></label><label>S <input type="number" data-r="S" value="15" step="any"></label>
        <button class="ox-go" data-act="rbrun">Price</button><button data-act="rbpaper">Paper cases</button></div>
      <div class="ox-stats px-rbtiles"></div>
      <div class="ox-two"><div><h4>V(S, t) surface <small>(log-spaced nodes × time to expiry)</small></h4><div class="ox-chartbox surf"><canvas class="px-rb3d"></canvas></div></div><div><h4>V today vs payoff, and Δ</h4><div class="ox-chartbox surf"><canvas class="px-rbcv"></canvas></div></div></div>
      <div class="px-rbtab"></div>`,
    derivative: () => {
      const { S, r } = st.mkt;
      const K = Math.round(S / st.mkt.step) * st.mkt.step;
      const T = st.mkt.nearDte / 365;
      const sig = st.mkt.iv;
      const c = bsm({ right: 'call', S, K, T, sigma: sig, r }).price;
      const p = bsm({ right: 'put', S, K, T, sigma: sig, r }).price;
      return `<div class="ox-stats">${[tile('ATM call', fp(c)), tile('ATM put', fp(p)), tile('Parity call S + p − K e^−rT', fp(parityCall(S, p, K, r, T))), tile('Parity gap', f2(c - parityCall(S, p, K, r, T), 6))].join('')}</div>
        <div class="ox-two"><div><h4>Premium vs volatility <small>(ATM call; 30 / 15 / 5 days)</small></h4><div class="ox-chartbox sm"><canvas class="px-dvvol"></canvas></div></div><div><h4>Time decay <small>(ATM call value vs days to expiry)</small></h4><div class="ox-chartbox sm"><canvas class="px-dvdecay"></canvas></div></div></div>
        <div class="ox-two"><div><h4>Delta vs spot <small>(call and put)</small></h4><div class="ox-chartbox sm"><canvas class="px-dvdelta"></canvas></div></div><div><h4>Gamma vs spot <small>(three strikes)</small></h4><div class="ox-chartbox sm"><canvas class="px-dvgamma"></canvas></div></div></div>
        <div class="ox-two"><div><h4>Delta by moneyness</h4><table class="ox-table"><tbody>${DELTA_BANDS.map((b) => `<tr><td class="l">${b.band}</td><td>${b.lo.toFixed(2)} – ${b.hi.toFixed(2)}</td></tr>`).join('')}</tbody></table></div><div><h4>Normal coverage</h4><table class="ox-table"><tbody>${NORMAL_COVERAGE.map((x) => `<tr><td>± ${x.k} σ</td><td>${pct(x.p)}</td></tr>`).join('')}</tbody></table></div></div>`;
    },
    basics: () => {
      const ch = ctx.chain();
      const S = ch?.spot ?? st.mkt.S;
      const fut = S * Math.exp((st.mkt.r - st.mkt.q) * (st.mkt.nearDte / 365));
      const step = st.mkt.step;
      const atm = Math.round(fut / step) * step;
      const rows = [-4, -2, -1, 0, 1, 2].map((n) => {
        const K = atm + n * step;
        const prem = bsm({ right: 'call', S, K, T: st.mkt.nearDte / 365, sigma: st.mkt.iv, r: st.mkt.r }).price;
        return { K, prem, ...chipsHawa('call', K, fut, prem) };
      });
      return `<h4>Futures daily mark-to-market</h4><div class="ox-form px-fb"><label>Entry <input type="number" data-f="entry" value="1000" step="any"></label><label>Lot <input type="number" data-f="lot" value="500" step="1"></label><label>Side <select data-f="side"><option value="1">Long</option><option value="-1">Short</option></select></label><label>Closes <input data-f="closes" value="1100, 1050, 1120, 1200" style="width:220px"></label></div><div class="px-fbout"></div>
        <h4>Chips (intrinsic vs the futures price) and hawa (time value) <small>futures ≈ ${fp(fut)}${ch ? ` (${esc(ch.symbol)})` : ' (model)'}</small></h4>
        <table class="ox-table"><thead><tr><th>Call strike</th><th>Premium</th><th>Chips</th><th>Hawa</th></tr></thead><tbody>${rows.map((r) => `<tr${r.K === atm ? ' class="ox-sel"' : ''}><td>${fp(r.K)}</td><td>${fp(r.prem)}</td><td>${fp(r.chips)}</td><td>${fp(r.hawa)}</td></tr>`).join('')}</tbody></table>`;
    },
    secrets: () => {
      const c = closes();
      const guard = c.length > 60 ? majorDowntrend(c) : undefined;
      const hv = hv20() ?? st.mkt.iv * 0.85;
      const T = st.mkt.nearDte / 365;
      const rows = lastLegs.filter((l) => l.kind !== 'stock').map((l) => ({ l, a: optionAnalysis(l.kind as 'call' | 'put', st.mkt.S, l.strike!, Math.max(1 / 365, (l.expiry! - st.mkt.now) / 31_536_000_000), l.price, l.iv!, hv, st.mkt.r) }));
      const sg = surrogate(2000, 105, 2400, 50);
      return `<div class="px-pick"><b>Write-side guard:</b> ${guard === undefined ? 'load a chain to check the trend' : guard ? '<span class="ox-bad">major downtrend (below a falling 50-day average) — do not write puts</span>' : '<span class="ox-good">no major downtrend — put writing allowed</span>'}</div>
        <h4>Option analysis — fair value at HV ${pct(hv)} vs the IV paid, P(profit), P(touch), delta <small>(${Math.round(T * 365)} DTE)</small></h4>
        <table class="ox-table"><thead><tr><th>Leg</th><th>Market (IV)</th><th>Fair (HV)</th><th>Rich / cheap</th><th>Buyer POP</th><th>P(touch)</th><th>Δ</th><th class="l">Verdict</th></tr></thead><tbody>${rows
          .map(({ l, a }) => `<tr><td>${l.qty > 0 ? '+' : ''}${l.qty} ${l.kind.toUpperCase()} ${fp(l.strike!)}</td><td>${fp(a.market)}</td><td>${fp(a.fair)}</td><td class="${a.rich > 0 ? 'ox-bad' : 'ox-good'}">${pct(a.rich, 0)}</td><td>${pct(a.popBuyer, 0)}</td><td>${pct(a.pTouch, 0)}</td><td>${a.delta.toFixed(2)}</td><td class="l">${(l.qty > 0) === (a.rich < 0) ? '<span class="ox-good">buy undervalued / sell overvalued ✓</span>' : '<span class="ox-bad">against the fair-value rule</span>'}</td></tr>`)
          .join('')}</tbody></table>
        <div class="ox-stats">${[tile('Surrogate cost', fp(sg.cost)), tile('Payoff at 2400', fp(sg.width)), tile('Payoff ÷ cost', `${sg.payoffOverCost.toFixed(2)}×`), tile('Profit ÷ cost', `${sg.profitOverCost.toFixed(2)}×`)].join('')}</div>`;
    },
  };

  // Wiring for each tool panel, run after its HTML is in place.
  const wire: Partial<Record<PdfId, (box: HTMLElement) => (() => void) | void>> = {
    strategies: (box) => {
      box.querySelector('.px-all')?.addEventListener('click', (e) => {
        const id = (e.target as HTMLElement).closest<HTMLElement>('[data-id]')?.dataset.id;
        if (id) select('strategies', id);
      });
    },
    elliott: (box) => {
      const run = () => {
        const v = (k: string) => box.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-e="${k}"]`)!;
        const b = (k: string) => (v(k) as HTMLInputElement).checked;
        const input: EwInput = { trend: v('trend').value as 'up' | 'down', position: v('position').value as WavePos, stage: v('stage').value as EwInput['stage'], structure: v('structure').value as EwInput['structure'], priorDepth: v('priorDepth').value as 'shallow' | 'deep', highDegree: b('highDegree'), ambiguous: b('ambiguous'), nestedCountertrend: b('nestedCountertrend'), inEndingDiagonal: b('inEndingDiagonal'), keyReversal: b('keyReversal') };
        const pk = pickEwStrategy(input);
        const s = pk.key ? pdfStrategy(pk.key) : undefined;
        box.querySelector('.px-ewpick')!.innerHTML = `<div class="px-pick">${s ? `<b>${esc(s.name)}</b> · ${pk.function} · expecting ${pk.direction} · ${pk.tenorDays[0]}–${pk.tenorDays[1]} days <button data-load="${s.id}">Load it</button>` : '<b>No vertical for this wave</b>'}${pk.reasons.map((r) => `<br>✓ ${esc(r)}`).join('')}${pk.warnings.map((w) => `<br><span class="ox-warn">⚠ ${esc(w)}</span>`).join('')}</div>`;
        // Targets
        const p = [...box.querySelectorAll<HTMLInputElement>('[data-p]')].map((el) => (el.value === '' ? undefined : Number(el.value)));
        const out: string[] = [];
        const lv: number[] = [];
        if (p[0] !== undefined && p[1] !== undefined) {
          for (const c of ruleChecks({ p0: p[0], p1: p[1], p2: p[2], p3: p[3], p4: p[4] })) out.push(`<tr><td class="l">Rule: ${esc(c.rule)}</td><td>${c.ok ? '<span class="px-ok">✓</span>' : '<span class="px-no">✗ count invalid</span>'}</td></tr>`);
          for (const x of retracements(p[0], p[1], [0.382, 0.5, 0.618, 0.786])) out.push(`<tr><td class="l">Wave 2 at ${x.r} of wave 1${x.r === 0.382 ? ' (shallow)' : ''}</td><td>${fp(x.price)}</td></tr>`);
        }
        if (p[2] !== undefined && p[3] !== undefined && p[1] !== undefined) for (const x of wave4Levels(p[2], p[3], p[1])) out.push(`<tr${x.valid ? '' : ' class="px-bad"'}><td class="l">Wave 4 at ${x.r} of wave 3${x.valid ? '' : ' — inside wave-1 territory, discarded'}</td><td>${fp(x.price)}</td></tr>`);
        if (p[0] !== undefined && p[3] !== undefined && p[4] !== undefined) {
          for (const x of wave5Targets(p[0], p[3], p[4])) {
            out.push(`<tr><td class="l">Wave 5 = end of 4 + ${x.k} × (3 − start of 1)</td><td>${fp(x.price)}</td></tr>`);
            lv.push(x.price);
          }
          const d = dividerTargets(p[0], p[4]);
          out.push(`<tr><td class="l">Wave 4 as divider: equal halves / golden section</td><td>${fp(d.equal)} / ${fp(d.golden)}</td></tr>`);
          lv.push(d.equal, d.golden);
        }
        if (p[5] !== undefined && p[6] !== undefined && p[7] !== undefined) {
          for (const x of zigzagC(p[5], p[6], p[7])) {
            out.push(`<tr><td class="l">Zigzag C = ${x.k} × A from B</td><td>${fp(x.price)}</td></tr>`);
            lv.push(x.price);
          }
        }
        const span = lv.length ? Math.max(...lv) - Math.min(...lv) : 0;
        for (const c of clusters(lv, span * 0.03)) out.push(`<tr class="ox-sel"><td class="l">Cluster (${c.n} levels)</td><td>${fp(c.lo)} – ${fp(c.hi)}</td></tr>`);
        const ent = box.querySelector<HTMLInputElement>('[data-t="entry"]')!.value;
        const dur = Number(box.querySelector<HTMLInputElement>('[data-t="dur"]')!.value);
        if (ent && dur > 0) for (const t of timeTargets(Date.parse(`${ent}T00:00:00Z`), dur * 86_400_000)) out.push(`<tr><td class="l">Wave-5 time target ${t.k} × (1–3)</td><td>${new Date(t.t).toISOString().slice(0, 10)}</td></tr>`);
        box.querySelector('.px-ewout')!.innerHTML = out.length ? `<table class="ox-table">${out.join('')}</table>` : '<div class="ox-note">Enter at least the start and end of wave 1. Example (natural gas): start of 1 = 6.838, end of 3 = 10.294, end of 4 = 8.663 → 9.983 / 10.799 / 14.255.</div>';
      };
      box.addEventListener('input', run);
      box.addEventListener('change', run);
      box.addEventListener('click', (e) => {
        const id = (e.target as HTMLElement).closest<HTMLElement>('[data-load]')?.dataset.load;
        if (id) select('elliott', id);
      });
      run();
    },
    johnson: (box) => {
      const run = () => {
        for (const k of ['hpd', 'dviv', 'dvrf'] as const) {
          const v = Number(box.querySelector<HTMLInputElement>(`[data-j="${k}"]`)!.value);
          if (Number.isFinite(v) && v > 0) st[k] = v;
        }
        persist();
        const e = env();
        const re = ratioEnv();
        const r = positionRatios(lastLegs, st.mkt.S, e, re);
        const cross = warningCross(lastLegs, st.mkt.S, e, re);
        const verdict = ratioVerdict(r);
        box.querySelector('.px-jntiles')!.innerHTML = [
          tile('Theta effect', usd(r.te, 2)),
          tile('EPC', fp(r.epc), 'Expected price change over HPD'),
          tile('Delta effect', usd(r.de, 2)),
          tile('Gamma effect', usd(r.ge, 2)),
          tile('Vega effect', usd(r.ve, 2)),
          tile('Rho effect', usd(r.re, 4)),
          tile('DTRRR', r.valid ? f2(r.dtrrr) : 'n/a'),
          tile('VTRRR', r.valid ? f2(r.vtrrr) : 'n/a'),
          tile('RTRRR', r.valid ? f2(r.rtrrr, 4) : 'n/a'),
          tile('Verdict', verdict === 'ok' ? '<span class="ox-good">inside −4</span>' : verdict === 'adjust' ? '<span class="ox-warn">adjust</span>' : verdict === 'exit' ? '<span class="ox-bad">exit</span>' : '<span class="ox-bad">needs Θ>0, Γ<0</span>'),
          tile('Warning cross', `${cross.down !== undefined ? fp(cross.down) : '—'} / ${cross.up !== undefined ? `+${fp(cross.up)}` : '—'}`, 'Instantaneous move at which DTRRR or VTRRR first falls below −4'),
        ].join('');
        const moves = scenarioMoves(st.mkt.S);
        const rows = ratioScenarios(lastLegs, st.mkt.S, e, re, moves);
        const fine = scenarioMoves(st.mkt.S, 40, 0.0111 / 10);
        const fr = ratioScenarios(lastLegs, st.mkt.S, e, re, fine);
        const clip = (v: number) => Math.max(-20, Number.isFinite(v) ? v : -20);
        lineChart(box.querySelector<HTMLCanvasElement>('.px-jncv')!, {
          xs: fine,
          series: [
            { ys: fr.map((x) => clip(x.r.dtrrr)), color: '#4fc3f7', width: 1.6, dash: [2, 2] },
            { ys: fr.map((x) => clip(x.r.vtrrr)), color: '#ab47bc', width: 1.6, dash: [6, 3] },
            { ys: fine.map(() => WARNING_LEVEL), color: '#ef5350', width: 1.2 },
          ],
          markers: [{ x: 0, color: '#f2b705', label: 'entry', dash: [] }],
          fmtX: (x) => `${x > 0 ? '+' : ''}${fp(x)}`,
          fmtY: (y) => y.toFixed(1),
        });
        const cell = (v: number, d = 2) => `<td${v < WARNING_LEVEL ? ' style="background:rgba(239,83,80,.3)"' : ''}>${Number.isFinite(v) ? v.toFixed(d) : '—'}</td>`;
        box.querySelector('.px-jntab')!.innerHTML = `<table class="ox-table"><thead><tr><th>Move</th>${rows.map((x) => `<th>${x.move > 0 ? '+' : ''}${fp(x.move)}</th>`).join('')}</tr></thead><tbody>
          <tr><th>Price</th>${rows.map((x) => `<td>${fp(x.S)}</td>`).join('')}</tr>
          <tr><th>Delta</th>${rows.map((x) => `<td>${x.r.delta.toFixed(2)}</td>`).join('')}</tr>
          <tr><th>Gamma</th>${rows.map((x) => `<td>${x.r.gamma.toFixed(3)}</td>`).join('')}</tr>
          <tr><th>Theta</th>${rows.map((x) => `<td>${x.r.theta.toFixed(2)}</td>`).join('')}</tr>
          <tr><th>Vega</th>${rows.map((x) => `<td>${x.r.vega.toFixed(2)}</td>`).join('')}</tr>
          <tr><th>Rho</th>${rows.map((x) => `<td>${x.r.rho.toFixed(2)}</td>`).join('')}</tr>
          <tr><th>DTRRR</th>${rows.map((x) => cell(x.r.valid ? x.r.dtrrr : -Infinity)).join('')}</tr>
          <tr><th>VTRRR</th>${rows.map((x) => cell(x.r.valid ? x.r.vtrrr : -Infinity)).join('')}</tr>
          <tr><th>RTRRR</th>${rows.map((x) => cell(x.r.valid ? x.r.rtrrr : -Infinity, 4)).join('')}</tr></tbody></table>`;
      };
      box.addEventListener('change', run);
      box.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('[data-act="jnopt"]')) optimise(box);
      });
      run();
    },
    adjust: (box) => {
      let state: AdjState = 'long_call';
      let book: CallBook = {};
      let spot = st.mkt.S;
      let days = 0;
      let K0 = 0;
      const hist: Array<{ label: string; spot: number; cost: number; book: CallBook; days: number }> = [];
      const price = (K: number, S: number, d: number) => bsm({ right: 'call', S, K, T: Math.max(0.5, st.mkt.nearDte - d) / 365, sigma: st.mkt.iv, r: st.mkt.r }).price;
      const reset = () => {
        state = 'long_call';
        spot = st.mkt.S;
        days = 0;
        K0 = Math.round(spot / st.mkt.step) * st.mkt.step;
        book = { [K0]: 1 };
        hist.length = 0;
        hist.push({ label: 'Buy 1 ATM call', spot, cost: price(K0, spot, 0), book: { ...book }, days });
      };
      const legsOf = (b: CallBook, d: number): OptLeg[] => Object.entries(b).map(([k, q]) => ({ kind: 'call' as const, qty: q, strike: Number(k), expiry: st.mkt.now + (st.mkt.nearDte - d) * 86_400_000, price: 0, iv: st.mkt.iv }));
      const show = () => {
        const v = (k: string) => Number(box.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-c="${k}"]`)!.value);
        const sd = sigmaMove(v('P'), v('V') / 100, v('frame'));
        const tm = triggerMove(v('P'), v('now'), v('V') / 100, v('k'), v('frame'));
        box.querySelector('.px-catiles')!.innerHTML = [tile('1 σ', fp(sd)), tile(`${v('k')} σ band`, `${fp(v('P') - tm.band)} – ${fp(v('P') + tm.band)}`), tile('Coverage', pct(coverage(v('k')))), tile('Signal', tm.move === 'none' ? 'noise — hold' : tm.move === 'up' ? '<span class="ox-good">rally — adjust</span>' : '<span class="ox-bad">drop — adjust</span>')].join('');
        box.querySelector('.px-cahist')!.innerHTML = `<table class="ox-table"><thead><tr><th class="l">Step</th><th>Spot</th><th>Day</th><th class="l">Position (calls)</th><th>Cost basis</th></tr></thead><tbody>${hist
          .map((h) => `<tr><td class="l">${esc(h.label)}</td><td>${fp(h.spot)}</td><td>${h.days}</td><td class="l">${Object.entries(h.book).sort((a, b) => Number(a[0]) - Number(b[0])).map(([k, q]) => `${q > 0 ? '+' : ''}${q} ${fp(Number(k))}`).join(' / ')}</td><td class="${h.cost < 0 ? 'ox-good' : ''}">${h.cost < 0 ? `credit ${fp(-h.cost)}` : fp(h.cost)}</td></tr>`)
          .join('')}</tbody></table>`;
        const e = { r: st.mkt.r, q: 0, now: st.mkt.now + days * 86_400_000 };
        const xs = Array.from({ length: 161 }, (_, i) => st.mkt.S * (0.8 + (0.4 * i) / 160));
        const fe = st.mkt.now + st.mkt.nearDte * 86_400_000;
        const series = hist.slice(-4).map((h, i, arr) => {
          const legs = legsOf(h.book, h.days);
          return { ys: xs.map((x) => (pnlAt(legs, x, fe, e) / MULT - h.cost) * MULT), color: i === arr.length - 1 ? '#e0e0e0' : ['#546e7a', '#78909c', '#90a4ae'][i], width: i === arr.length - 1 ? 1.8 : 1, pnlFill: i === arr.length - 1, dash: i === arr.length - 1 ? undefined : [3, 3] };
        });
        lineChart(box.querySelector<HTMLCanvasElement>('.px-cacv')!, { xs, series, markers: [{ x: spot, color: '#f2b705', label: `P = ${fp(spot)}`, dash: [] }], zeroLine: true, fmtX: fp, fmtY: (y) => usd(y) });
      };
      const step = (move: 'up' | 'down') => {
        const nx = nextAdjustment(state, move);
        if (!nx) {
          hist.push({ label: `No ${move === 'up' ? 'rally' : 'drop'} rule from "${state.replace(/_/g, ' ')}" in the book — consider closing`, spot, cost: hist[hist.length - 1].cost, book: { ...book }, days });
          show();
          return;
        }
        const k = Number(box.querySelector<HTMLInputElement>('[data-c="k"]')!.value) || 1.5;
        days += 2;
        spot += (move === 'up' ? 1 : -1) * k * sigmaMove(spot, st.mkt.iv);
        // Every step of the book tree is written as strike offsets from the original long-call strike.
        const ref = K0;
        let cash = 0;
        for (const a of nx.add) cash += a.qty * price(ref + a.dk * st.mkt.step, spot, days);
        book = adjustBook(book, ref, st.mkt.step, nx.add);
        state = nx.to;
        hist.push({ label: nx.text.split(':')[0] + ` → ${nx.to.replace(/_/g, ' ')}`, spot, cost: hist[hist.length - 1].cost + cash, book: { ...book }, days });
        show();
      };
      box.addEventListener('input', show);
      box.addEventListener('click', (e) => {
        const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
        if (act === 'caup') step('up');
        else if (act === 'cadown') step('down');
        else if (act === 'careset') {
          reset();
          show();
        }
      });
      reset();
      show();
    },
    cheat: (box) => {
      const run = () => {
        const v = (k: string) => box.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-cs="${k}"]`)!.value;
        const x = { iv: st.mkt.iv, hv: Number(v('hv')) / 100, trend: v('trend') as IvTrend, dte: st.mkt.nearDte, ivRank: Number(v('rank')) / 100, net: lastA ? lastA.net : undefined };
        const cur = strategy().cheat;
        box.querySelector('.px-csout')!.innerHTML = `<table class="ox-table"><thead><tr><th class="l">Row</th><th class="l">Skew</th><th>Target</th><th class="l">Checks (current market)</th><th class="l">Notes</th></tr></thead><tbody>${CHEAT_SHEET.map((row) => {
          const cs = cheatCheck(row, { ...x, net: row.key === cur ? x.net : undefined });
          return `<tr${row.key === cur ? ' class="ox-sel"' : ''}><td class="l"><b>${esc(row.name)}</b></td><td class="l"><small>${esc(row.skew)}</small></td><td>${row.target ? `${Math.round(row.target[0] * 100)}${row.target[1] !== row.target[0] ? `–${Math.round(row.target[1] * 100)}` : ''} %` : '—'}</td><td class="l">${cs.map((c) => `${c.ok === undefined ? '•' : c.ok ? '<span class="px-ok">✓</span>' : '<span class="px-no">✗</span>'} ${esc(c.test)}`).join('<br>')}</td><td class="l"><small>${row.notes.map(esc).join(' ')}</small></td></tr>`;
        }).join('')}</tbody></table>`;
        const atm = Math.round(st.mkt.S / st.mkt.step) * st.mkt.step;
        const w = ironFlyWing(st.mkt.iv, st.mkt.nearDte, atm);
        const wk = Math.max(1, Math.round(w / st.mkt.step));
        box.querySelector('.px-csfly')!.innerHTML = [tile('ATM strike', fp(atm)), tile('Wing width', fp(w)), tile('Wings at', `${fp(atm - wk * st.mkt.step)} / ${fp(atm + wk * st.mkt.step)}`), tile('In strikes', String(wk))].join('');
      };
      box.addEventListener('input', run);
      box.addEventListener('change', run);
      run();
    },
    garch: (box) => {
      const out = box.querySelector<HTMLElement>('.px-gaout')!;
      let fits: Partial<Record<GarchKind, GarchFit>> = {};
      const render = () => {
        const kind = box.querySelector<HTMLSelectElement>('[data-g="kind"]')!.value as GarchKind;
        const filt = Number(box.querySelector<HTMLInputElement>('[data-g="filter"]')!.value) / 100;
        const iv = Number(box.querySelector<HTMLInputElement>('[data-g="iv"]')!.value) / 100;
        const f = fits[kind];
        if (!f) return;
        const tdays = Math.max(1, Math.round((st.mkt.nearDte * 252) / 365));
        const fv = forecastVol(f, tdays);
        const sig = volSignal(fv, iv, 0);
        const sigF = volSignal(fv, iv, filt);
        const pr = f.params;
        const ch = ctx.chain();
        const term = ch ? expiryVols(ch).filter((v) => v.atmIv && v.dte > 1 && v.dte < 400) : [];
        out.innerHTML = `<div class="ox-stats">${[
          tile('Forecast over life', pct(fv), `Average variance over ${tdays} trading days, annualised`),
          tile('Implied vol', pct(iv)),
          tile('Signal', sig === 'buy' ? '<span class="ox-good">BUY hedged option</span>' : '<span class="ox-bad">SELL hedged option</span>'),
          tile(`Filtered (±${(filt * 100).toFixed(1)} pts)`, sigF === 'none' ? 'no trade' : sigF.toUpperCase()),
          tile('Persistence', f.persistence.toFixed(4)),
          tile('Log-lik', f.logLik.toFixed(1)),
          tile('t d.o.f.', pr.nu.toFixed(1)),
        ].join('')}</div>
          <table class="ox-table"><thead><tr><th>Model</th><th>ω</th><th>α</th><th>γ</th><th>β</th><th>ρ</th><th>φ</th><th>ν</th><th>Log-lik</th><th>Forecast</th><th>vs IV</th></tr></thead><tbody>${(['garch', 'tarch', 'ctarch'] as GarchKind[])
            .filter((k) => fits[k])
            .map((k) => {
              const x = fits[k]!;
              const p = x.params;
              const v = forecastVol(x, tdays);
              return `<tr${k === kind ? ' class="ox-sel"' : ''}><td>${k.toUpperCase()}</td><td>${p.omega.toPrecision(3)}</td><td>${p.alpha.toFixed(4)}</td><td>${p.gamma.toFixed(4)}</td><td>${p.beta.toFixed(4)}</td><td>${k === 'ctarch' ? p.rho.toFixed(4) : '—'}</td><td>${k === 'ctarch' ? p.phi.toFixed(4) : '—'}</td><td>${p.nu.toFixed(1)}</td><td>${x.logLik.toFixed(1)}</td><td>${pct(v)}</td><td>${volSignal(v, iv, 0).toUpperCase()}</td></tr>`;
            })
            .join('')}</tbody></table>
          <div class="ox-two"><div><h4>Conditional volatility (annualised, last 250 days)</h4><div class="ox-chartbox"><canvas class="px-gacv"></canvas></div></div><div><h4>Forecast vol by horizon vs the market's ATM IV term structure</h4><div class="ox-chartbox"><canvas class="px-gaterm"></canvas></div></div></div>
          <div class="ox-note">Trade rule (paper): GARCH forecast above IV → long one option + Δ hedge for one day; below → short it. Return R = (Π₁ − Π₀) / S (eq. 7). Gaps in the IV history make a true back-test impossible here.</div>`;
        const n = Math.min(250, f.variance.length);
        const xs = Array.from({ length: n }, (_, i) => i - n + 1);
        const colors: Record<GarchKind, string> = { garch: '#4fc3f7', tarch: '#f2b705', ctarch: '#ab47bc' };
        const ser = (['garch', 'tarch', 'ctarch'] as GarchKind[]).filter((k) => fits[k]).map((k) => ({ ys: annualised(fits[k]!.variance.slice(-n)).map((v) => v * 100), color: colors[k], width: k === kind ? 1.8 : 1 }));
        const c = closes();
        const hv = xs.map((_, i) => {
          const end = c.length - (n - 1 - i);
          const r = pctLogReturns(c.slice(Math.max(0, end - 21), end));
          const m = r.reduce((a, b) => a + b, 0) / Math.max(1, r.length);
          return Math.sqrt((r.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, r.length - 1)) * 252);
        });
        lineChart(box.querySelector<HTMLCanvasElement>('.px-gacv')!, { xs, series: [...ser, { ys: hv, color: '#9aa0a6', width: 1, dash: [3, 3] }, { ys: xs.map(() => iv * 100), color: '#ef5350', width: 1, dash: [6, 3] }], fmtX: (x) => `${x}d`, fmtY: (y) => `${y.toFixed(0)}%` });
        const hs = Array.from({ length: 24 }, (_, i) => 5 + i * 5);
        lineChart(box.querySelector<HTMLCanvasElement>('.px-gaterm')!, {
          xs: hs,
          series: [
            ...(['garch', 'tarch', 'ctarch'] as GarchKind[]).filter((k) => fits[k]).map((k) => ({ ys: hs.map((h) => forecastVol(fits[k]!, h) * 100), color: colors[k], width: k === kind ? 1.8 : 1 })),
            ...(term.length ? [{ ys: hs.map((h) => {
              const d = (h * 365) / 252;
              const a = term.reduce((b, x) => (Math.abs(x.dte - d) < Math.abs(b.dte - d) ? x : b), term[0]);
              return (a.atmIv ?? NaN) * 100;
            }), color: '#ef5350', width: 1.2, dash: [5, 3] }] : []),
          ],
          fmtX: (x) => `${x}d`,
          fmtY: (y) => `${y.toFixed(0)}%`,
        });
      };
      box.addEventListener('change', render);
      box.addEventListener('click', (e) => {
        if (!(e.target as HTMLElement).closest('[data-act="gafit"]')) return;
        const c = closes();
        const r = pctLogReturns(c).slice(-750);
        if (r.length < 60) {
          out.innerHTML = '<span class="ox-bad">Need at least 60 daily returns — load a chain first (its 2-year history is used).</span>';
          return;
        }
        out.innerHTML = '<span class="ox-spin"></span> Fitting GARCH, TARCH and CTARCH (Student-t MLE)…';
        setTimeout(() => {
          try {
            fits = { garch: fitGarch(r, 'garch'), tarch: fitGarch(r, 'tarch'), ctarch: fitGarch(r, 'ctarch') };
            render();
          } catch (err) {
            out.innerHTML = `<span class="ox-bad">⚠ ${esc(String(err))}</span>`;
          }
        }, 20);
      });
    },
    radial: (box) => {
      const cam = { yaw: -0.7, pitch: 0.55 };
      let last: ReturnType<typeof rbfPrice> | undefined;
      let lastIn: Parameters<typeof rbfPrice>[0] | undefined;
      const v = (k: string) => box.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-r="${k}"]`)!.value;
      const surf = () => {
        if (!last || !lastIn) return;
        const M = last.surface.length - 1;
        const idx = Array.from({ length: Math.min(30, last.nodesS.length) }, (_, i) => Math.round((i * (last!.nodesS.length - 1)) / (Math.min(30, last!.nodesS.length) - 1)));
        const tk = Array.from({ length: Math.min(20, M + 1) }, (_, i) => Math.round((i * M) / (Math.min(20, M + 1) - 1)));
        surfaceChart(box.querySelector<HTMLCanvasElement>('.px-rb3d')!, { xs: idx.map((i) => last!.nodesS[i]), ys: tk.map((k) => (k * lastIn!.T) / M), z: tk.map((k) => idx.map((i) => last!.surface[k][i])), yaw: cam.yaw, pitch: cam.pitch, xLabel: 'S (log nodes)', yLabel: 'Time to expiry', zLabel: 'V', fmtX: fp, fmtY: (y) => y.toFixed(2), fmtZ: (z) => z.toFixed(2) });
      };
      const run = () => {
        const o = { contract: v('contract') as RbfContract, E: Number(v('E')), T: Number(v('T')), sigma: Number(v('sigma')) / 100, r: Number(v('r')) / 100, a: Number(v('a')), b: Number(v('b')), N: Math.max(10, Math.min(120, Math.round(Number(v('N'))))), M: Math.max(10, Math.min(120, Math.round(Number(v('N'))))) };
        const S = Number(v('S'));
        if (!(o.E > 0 && o.T > 0 && o.sigma > 0 && o.a > 0 && o.b > o.a && S > o.a && S < o.b)) {
          box.querySelector('.px-rbtiles')!.innerHTML = '<span class="ox-bad">Need E, T, σ > 0 and a < S < b.</span>';
          return;
        }
        const t0 = performance.now();
        last = rbfPrice(o);
        lastIn = o;
        const ms = performance.now() - t0;
        const right = o.contract === 'euro_call' || o.contract === 'up_out_call' ? 'call' : 'put';
        const bs = bsm({ right, S, K: o.E, T: o.T, sigma: o.sigma, r: o.r });
        const val = last.value(S);
        box.querySelector('.px-rbtiles')!.innerHTML = [tile('RBF value', val.toFixed(5)), tile(o.contract === 'euro_call' || o.contract === 'euro_put' ? 'Black-Scholes' : 'European BS (reference)', bs.price.toFixed(5)), tile('Rel. error', o.contract.startsWith('euro') ? pct(Math.abs(val - bs.price) / bs.price, 3) : '—'), tile('Δ', last.delta(S).toFixed(4)), tile('Γ', last.gamma(S).toFixed(4)), tile('Time', `${ms.toFixed(0)} ms`)].join('');
        const xs = Array.from({ length: 161 }, (_, i) => o.a + ((o.b - o.a) * i) / 160);
        lineChart(box.querySelector<HTMLCanvasElement>('.px-rbcv')!, { xs, series: [{ ys: xs.map((x) => last!.value(x)), color: '#4fc3f7', width: 1.8 }, { ys: xs.map((x) => Math.max(0, right === 'call' ? x - o.E : o.E - x) * (o.contract === 'up_out_call' && x >= o.b ? 0 : 1)), color: '#9aa0a6', width: 1, dash: [4, 3] }, { ys: xs.map((x) => last!.delta(x) * o.E), color: '#f2b705', width: 1, dash: [2, 2] }], markers: [{ x: S, color: '#f2b705', label: `S ${fp(S)}`, dash: [] }], fmtX: fp, fmtY: (y) => y.toFixed(2) });
        surf();
      };
      box.addEventListener('click', (e) => {
        const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
        if (act === 'rbrun') run();
        if (act === 'rbpaper') {
          const bs = bsm({ right: 'call', S: 15, K: 15, T: 1, sigma: 0.3, r: 0.05 }).price;
          const rows = [30, 40, 50, 60, 70, 80].map((N) => {
            const x = rbfPrice({ contract: 'euro_call', E: 15, T: 1, sigma: 0.3, r: 0.05, a: 1, b: 30, N, M: N }).value(15);
            return `<tr><td>${N}</td><td>${x.toFixed(5)}</td><td>${pct(Math.abs(x - bs) / bs, 4)}</td></tr>`;
          });
          const bar = rbfPrice({ contract: 'up_out_call', E: 15, T: 1, sigma: 0.3, r: 0.05, a: 1, b: 30, N: 40, M: 40 }).value(15);
          const am = rbfPrice({ contract: 'american_put', E: 50, T: 5 / 12, sigma: 0.4, r: 0.1, a: 1, b: 100, N: 50, M: 50 }).value(50);
          const am2 = rbfPrice({ contract: 'american_put', E: 100, T: 3, sigma: 0.2, r: 0.08, a: 1, b: 200, N: 50, M: 50 }).value(100);
          box.querySelector('.px-rbtab')!.innerHTML = `<div class="ox-two"><div><h4>European call E = 15, T = 1, σ 30 %, r 5 % — convergence (BS ${bs.toFixed(4)})</h4><table class="ox-table"><thead><tr><th>N = M</th><th>V_RBF(E, 0)</th><th>Rel. error</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>
            <div><h4>Other paper cases</h4><table class="ox-table"><tbody><tr><td class="l">Up-and-out call, B = 30, N = M = 40 (paper 1.82173)</td><td>${bar.toFixed(5)}</td></tr><tr><td class="l">American put E 50, T 5/12, σ 40 %, r 10 % (paper 4.2932)</td><td>${am.toFixed(5)}</td></tr><tr><td class="l">American put E 100, T 3, σ 20 %, r 8 % (paper 6.9305; binomial 6.9320)</td><td>${am2.toFixed(5)}</td></tr></tbody></table></div></div>`;
        }
      });
      const det = orbit(box.querySelector<HTMLCanvasElement>('.px-rb3d')!, cam, surf);
      run();
      return det;
    },
    derivative: (box) => {
      const { S, r } = st.mkt;
      const K = Math.round(S / st.mkt.step) * st.mkt.step;
      const vols = Array.from({ length: 41 }, (_, i) => 5 + i);
      const c = (d: number, sg: number, s = S, k = K) => bsm({ right: 'call', S: s, K: k, T: Math.max(1e-6, d / 365), sigma: sg, r }).price;
      lineChart(box.querySelector<HTMLCanvasElement>('.px-dvvol')!, { xs: vols, series: [30, 15, 5].map((d, i) => ({ ys: vols.map((v) => c(d, v / 100)), color: ['#4fc3f7', '#f2b705', '#ab47bc'][i], width: 1.6 })), fmtX: (x) => `${x}%`, fmtY: (y) => y.toFixed(2) });
      const days = Array.from({ length: 121 }, (_, i) => 120 - i);
      lineChart(box.querySelector<HTMLCanvasElement>('.px-dvdecay')!, { xs: days.map((d) => -d), series: [{ ys: days.map((d) => c(d, st.mkt.iv)), color: '#4fc3f7', width: 1.8 }], fmtX: (x) => `${-x}d`, fmtY: (y) => y.toFixed(2) });
      const ss = Array.from({ length: 121 }, (_, i) => S * (0.7 + (0.6 * i) / 120));
      const T = st.mkt.nearDte / 365;
      lineChart(box.querySelector<HTMLCanvasElement>('.px-dvdelta')!, { xs: ss, series: (['call', 'put'] as const).map((rt, i) => ({ ys: ss.map((x) => bsm({ right: rt, S: x, K, T, sigma: st.mkt.iv, r }).delta), color: i ? '#ef5350' : '#26a69a', width: 1.6 })), markers: [{ x: K, color: '#f2b705', label: `K ${fp(K)}`, dash: [] }], zeroLine: true, fmtX: fp, fmtY: (y) => y.toFixed(2) });
      lineChart(box.querySelector<HTMLCanvasElement>('.px-dvgamma')!, { xs: ss, series: [0.8, 1, 1.2].map((m, i) => ({ ys: ss.map((x) => bsm({ right: 'call', S: x, K: K * m, T, sigma: st.mkt.iv, r }).gamma), color: ['#4fc3f7', '#f2b705', '#ab47bc'][i], width: 1.6 })), fmtX: fp, fmtY: (y) => y.toFixed(3) });
    },
    basics: (box) => {
      const run = () => {
        const v = (k: string) => box.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-f="${k}"]`)!.value;
        const cl = v('closes').split(/[,\s]+/).map(Number).filter((x) => x > 0);
        const rows = markToMarket(Number(v('entry')), cl, Number(v('lot')), Number(v('side')) as 1 | -1);
        box.querySelector('.px-fbout')!.innerHTML = `<table class="ox-table"><thead><tr><th>Day</th><th>Close</th><th>MTM credit / debit</th><th>Cumulative</th></tr></thead><tbody>${rows.map((r, i) => `<tr><td>${i + 1}</td><td>${fp(r.close)}</td><td class="${r.mtm >= 0 ? 'ox-good' : 'ox-bad'}">${num(r.mtm)}</td><td>${num(r.cum)}</td></tr>`).join('')}</tbody></table>`;
      };
      box.addEventListener('input', run);
      run();
    },
  };

  const optimise = (box: HTMLElement) => {
    const e = env();
    const re = ratioEnv();
    const rows: Array<{ sd: number; ld: number; dte: number; r: ReturnType<typeof positionRatios>; theta: number }> = [];
    for (const dte of [8, 15, 29, 45])
      for (const sd of [0.1, 0.15, 0.2, 0.25])
        for (const ld of [0.03, 0.05, 0.07]) {
          if (ld >= sd) continue;
          const legs = buildModelLegs({ legs: [{ kind: 'call', qty: 1, k: { delta: ld } }, { kind: 'call', qty: -1, k: { delta: sd } }, { kind: 'put', qty: -1, k: { delta: sd } }, { kind: 'put', qty: 1, k: { delta: ld } }] }, { ...st.mkt, nearDte: dte });
          const r = positionRatios(legs, st.mkt.S, e, re);
          if (r.valid) rows.push({ sd, ld, dte, r, theta: r.theta });
        }
    rows.sort((a, b) => b.r.sum - a.r.sum);
    box.querySelector('.px-jnopt')!.innerHTML = `<h4>Iron condor candidates ranked by DTRRR + VTRRR + RTRRR <small>(1 lot, valid only: Θ > 0, Γ < 0)</small></h4><div class="ox-tablewrap"><table class="ox-table"><thead><tr><th>#</th><th>DTE</th><th>Short Δ</th><th>Long Δ</th><th>Theta</th><th>DTRRR</th><th>VTRRR</th><th>RTRRR</th><th>Sum</th></tr></thead><tbody>${rows
      .slice(0, 15)
      .map((x, i) => `<tr${i === 0 ? ' class="ox-sel"' : ''}><td>${i + 1}</td><td>${x.dte}</td><td>${x.sd.toFixed(2)}</td><td>${x.ld.toFixed(2)}</td><td>${x.theta.toFixed(2)}</td><td>${x.r.dtrrr.toFixed(2)}</td><td>${x.r.vtrrr.toFixed(2)}</td><td>${x.r.rtrrr.toFixed(4)}</td><td><b>${x.r.sum.toFixed(2)}</b></td></tr>`)
      .join('')}</tbody></table></div>`;
  };

  const drawTool = () => {
    toolCleanup?.();
    toolCleanup = undefined;
    const box = toolBox();
    $('.px-toolsum').textContent = `Tools — ${PDFS.find((p) => p.id === st.pdf)!.title}`;
    box.innerHTML = tools[st.pdf]();
    const c = wire[st.pdf]?.(box);
    if (typeof c === 'function') toolCleanup = c;
  };

  const redrawAll = () => {
    drawCore();
    drawTool();
    persist();
  };

  function select(pdf: PdfId, id?: string) {
    st.pdf = pdf;
    if (id) st.id = id;
    const changedPdf = pdfSel.value !== pdf;
    if (changedPdf) Object.assign(st.mkt, PDF_MARKET[pdf] ?? {});
    fillStrategies();
    applyStrategyMarket();
    syncInputs();
    redrawAll();
  }

  // ── Scanner: every strategy's entry checks on real chains ──────────────────
  const scanBox = $('.px-scan');
  let scanRows: Array<ScanRow & { ms: MarketState }> = [];
  scanBox.innerHTML = `<div class="ox-form"><label>Scope <select class="px-scope"><option value="pdf">This book</option><option value="all">All 11 books</option></select></label>
      <label>Symbols <input class="px-syms" placeholder="loaded symbol, or e.g. SPY, QQQ, AAPL" style="width:220px"></label>
      <label class="ox-chk"><input type="checkbox" class="px-onlyent"> entries only</label>
      <button class="ox-go" data-act="scan">Scan</button><span class="ox-status px-scanst"></span></div>
    <div class="ox-tablewrap px-scanout"><div class="ox-note">Each strategy is built on the chain (nearest listed expiry to the book's DTE, the book's strike rule, fair mid) and checked against its book's entry conditions: trend vs direction, IV vs HV / IV rank vs its volatility side, POP for premium sellers, DTE, quote width and open interest, plus the book's own rules (cheat-sheet row, Johnson ratios, Pristine setup, Elliott count, TARCH vs IV, downtrend guard / fair value). <b>ENTRY</b> = every decidable check passes (≥ 3); <b>WATCH</b> = ≥ 2/3.</div></div>`;
  const drawScan = () => {
    const only = scanBox.querySelector<HTMLInputElement>('.px-onlyent')!.checked;
    const rows = scanRows.filter((r) => !r.error && (!only || r.status === 'entry'));
    const out = scanBox.querySelector('.px-scanout')!;
    if (!scanRows.length) return;
    out.innerHTML = `<table class="ox-table"><thead><tr><th>Status</th><th>Symbol</th><th class="l">Book</th><th class="l">Strategy</th><th>Bias</th><th>Expiry</th><th>Net</th><th>Max P</th><th>Max L</th><th>POP</th><th>EV</th><th>Checks</th><th></th></tr></thead><tbody>${rows
      .map((r) => {
        const i = scanRows.indexOf(r);
        const tag = r.status === 'entry' ? '<span class="px-ok">ENTRY</span>' : r.status === 'watch' ? '<span class="ox-warn">WATCH</span>' : '<span class="px-tag">no</span>';
        const tip = r.checks.map((c) => `${c.ok === undefined ? '•' : c.ok ? '✓' : '✗'} ${c.test}`).join('\n');
        return `<tr><td>${tag}</td><td>${esc(r.symbol)}</td><td class="l"><small>${esc(PDFS.find((p) => p.id === r.pdf)!.title)}</small></td><td class="l">${esc(r.name)}</td><td><small>${r.bias.dir} / ${r.bias.vol} vol</small></td><td>${r.expDates.join(' / ')}</td><td>${usd(r.net)}</td><td>${Number.isFinite(r.maxProfit) ? usd(r.maxProfit) : '∞'}</td><td>${Number.isFinite(r.maxLoss) ? usd(r.maxLoss) : '−∞'}</td><td>${pct(r.pop, 0)}</td><td>${usd(r.ev)}</td><td title="${esc(tip)}">${r.passed}/${r.known} <details style="display:inline"><summary>why</summary><div style="text-align:left;white-space:normal;min-width:260px">${r.checks.map((c) => `${c.ok === undefined ? '•' : c.ok ? '<span class="px-ok">✓</span>' : '<span class="px-no">✗</span>'} ${esc(c.test)}`).join('<br>')}</div></details></td><td><div class="px-btns"><button data-scan="load" data-i="${i}" title="Show it above on this market">Load</button><button data-scan="plan" data-i="${i}" title="Record an end-to-end trade plan">Plan</button><button data-scan="builder" data-i="${i}">Builder</button></div></td></tr>`;
      })
      .join('')}</tbody></table>${scanRows.some((r) => r.error) ? `<div class="ox-note">Not buildable on these chains: ${scanRows.filter((r) => r.error).map((r) => `${esc(r.symbol)} ${esc(r.name)} (${esc(r.error!)})`).join('; ')}</div>` : ''}`;
  };
  const runScan = async () => {
    const stEl = scanBox.querySelector('.px-scanst')!;
    const loaded = ctx.chain();
    const typed = scanBox.querySelector<HTMLInputElement>('.px-syms')!.value.toUpperCase().split(/[\s,;]+/).filter(Boolean).slice(0, 12);
    const syms = typed.length ? typed : loaded ? [loaded.symbol] : [];
    if (!syms.length) {
      stEl.innerHTML = '<span class="ox-bad">Load a ticker in the Option tab or type symbols.</span>';
      return;
    }
    const ids = scanBox.querySelector<HTMLSelectElement>('.px-scope')!.value === 'pdf' ? strategiesOf(st.pdf).map((s) => s.id) : undefined;
    scanRows = [];
    for (const sym of syms) {
      stEl.innerHTML = `<span class="ox-spin"></span> ${esc(sym)}…`;
      try {
        const d = loaded && loaded.symbol === sym ? { chain: loaded, bars: ctx.bars() ?? [], ivHist: ctx.ivHistory(sym) } : await ctx.fetchSymbol(sym);
        await new Promise((r) => setTimeout(r, 0));
        const env = { ...ctx.env(), now: Math.max(Date.now(), d.chain.asOf ?? 0) };
        const ms = marketState(d.chain, d.bars, d.ivHist);
        for (const r of scanPdfStrategies({ chain: d.chain, bars: d.bars, env, ivHist: d.ivHist }, ids)) scanRows.push({ ...r, ms });
        scanChains.set(sym, d);
      } catch (e) {
        stEl.innerHTML = `<span class="ox-bad">${esc(sym)}: ${esc(String((e as Error).message ?? e))}</span>`;
      }
    }
    scanRows.sort((a, b) => (a.error ? 1 : 0) - (b.error ? 1 : 0) || ({ entry: 0, watch: 1, no: 2 } as const)[a.status] - ({ entry: 0, watch: 1, no: 2 } as const)[b.status] || b.score - a.score);
    const n = scanRows.filter((r) => r.status === 'entry').length;
    stEl.textContent = `${scanRows.length} strategy × symbol rows · ${n} entries · ${scanRows.filter((r) => r.status === 'watch').length} watch`;
    drawScan();
  };
  const scanChains = new Map<string, { chain: UsChain; bars: Bar[]; ivHist: number[] }>();
  scanBox.addEventListener('change', (e) => {
    if ((e.target as HTMLElement).classList.contains('px-onlyent')) drawScan();
  });
  scanBox.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    if (t.closest('[data-act="scan"]')) return void runScan();
    const b = t.closest<HTMLElement>('[data-scan]');
    if (!b) return;
    const r = scanRows[Number(b.dataset.i)];
    if (!r) return;
    if (b.dataset.scan === 'load') {
      Object.assign(st.mkt, { S: r.ms.spot, iv: r.ms.atmIv, step: r.ms.step, skew: r.ms.skew });
      select(r.pdf, r.id);
      body.scrollTo?.({ top: 0, behavior: 'smooth' });
    } else if (b.dataset.scan === 'plan') {
      const s = pdfStrategy(r.id)!;
      savePlan(buildOptionPlan({ st: s, legs: r.legs, symbol: r.symbol, ms: r.ms, bias: r.bias, env: ctx.env(), checks: r.checks }));
      $<HTMLDetailsElement>('.px-planwrap').open = true;
      $('.px-planwrap').scrollIntoView?.({ behavior: 'smooth' });
    } else if (b.dataset.scan === 'builder') {
      const msg = ctx.sendToBuilder(r.legs, r.ms.spot);
      scanBox.querySelector('.px-scanst')!.textContent = msg ?? 'Opened in the Builder.';
    }
  });

  // ── Trade plans: recorded, Plan A / Plan B, journal ────────────────────────
  const planBox = $('.px-plans');
  const loadPlans = (): OptionPlan[] => {
    try {
      const v = JSON.parse(localStorage.getItem(PLAN_KEY) ?? '[]');
      return Array.isArray(v) ? (v as OptionPlan[]).map((p) => ({ ...p, maxProfit: p.maxProfit ?? Infinity, maxLoss: p.maxLoss ?? -Infinity })) : [];
    } catch {
      return [];
    }
  };
  let plans = loadPlans();
  const storePlans = () => {
    try {
      localStorage.setItem(PLAN_KEY, JSON.stringify(plans.slice(0, 200)));
    } catch {
      /* quota */
    }
  };
  function savePlan(p: OptionPlan) {
    plans = [p, ...plans];
    storePlans();
    drawPlans();
  }
  const replacePlan = (p: OptionPlan) => {
    plans = plans.map((x) => (x.id === p.id ? p : x));
    storePlans();
  };
  const chainFor = (sym: string) => {
    const c = ctx.chain();
    return c && c.symbol === sym ? c : scanChains.get(sym)?.chain;
  };
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  const openPlans = new Set<string>();
  const drawPlans = () => {
    if (!plans.length) {
      planBox.innerHTML = '<div class="ox-note">No plans yet. Press <b>Record plan</b> above (current strategy) or <b>Plan</b> on a scanner row. Each plan stores the thesis, Plan A (entry, target, stop, time exit, the book\'s exits), the Plan B moves if A goes wrong, and a journal of every trigger and action. Saved in this browser.</div>';
      return;
    }
    const now = Date.now();
    planBox.innerHTML = plans
      .map((p) => {
        const env = { ...ctx.env(), now };
        const chain = chainFor(p.symbol);
        let mk = evaluatePlan(p, env, chain);
        if (mk.fresh.length && p.status !== 'closed') {
          const np = recordMark(p, mk, now);
          replacePlan(np);
          p = np;
          mk = evaluatePlan(p, env, chain);
        }
        const st0 = p.status === 'closed' ? '<span class="px-tag">closed</span>' : p.status === 'planB' ? '<span class="ox-warn">Plan B</span>' : '<span class="px-ok">Plan A</span>';
        const hit = (id: string) => mk.hits.some((h) => h.id === id);
        return `<details class="px-card px-plan" data-plan="${esc(p.id)}"${openPlans.has(p.id) ? ' open' : ''}><summary>${st0} <b>${esc(p.symbol)}</b> · ${esc(p.name)} · ${day(p.created)} · P&L <b class="${mk.pnl >= 0 ? 'ox-good' : 'ox-bad'}">${usd(p.status === 'closed' ? p.closedPnl ?? mk.pnl : mk.pnl)}</b> ${mk.live ? '' : '<small>(model mark — load the symbol for live)</small>'} — <i>${esc(mk.advice)}</i></summary>
          <div class="ox-stats">${[tile('Spot', `${fp(mk.spot)} <small>from ${fp(p.spot0)}</small>`), tile('P&L % of risk', pct(mk.pnlPct, 0)), tile('DTE', mk.dte.toFixed(0)), tile('Δ', mk.delta.toFixed(1)), ...(mk.dtrrr !== undefined ? [tile('DTRRR', f2(mk.dtrrr)), tile('VTRRR', f2(mk.vtrrr))] : [])].join('')}</div>
          <div class="ox-two"><div>${list('Thesis', p.thesis)}${list('Plan A — entry', p.planA.entry)}
            <div class="px-rule"><b>Plan A — management</b><ul>${p.rules.filter((r) => r.plan === 'A').map((r) => `<li${hit(r.id) ? ' class="ox-warn"' : ''}>${hit(r.id) ? '● ' : ''}${esc(r.text)}</li>`).join('')}${p.planA.exits.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div></div>
          <div><div class="px-rule"><b>Plan B — if Plan A goes wrong</b><ul>${p.rules.filter((r) => r.plan === 'B').map((r) => `<li${hit(r.id) ? ' class="ox-warn"' : ''}>${hit(r.id) ? '● ' : ''}Trigger: ${esc(r.text)}</li>`).join('')}${p.planB
            .map((m) => `<li><b>${esc(m.when)}:</b> ${esc(m.action)} <small>${esc(m.result)}</small> ${p.status !== 'closed' ? `<button data-pb="${esc(m.id)}"${mk.moves.includes(m) ? ' class="ox-go"' : ''}>Take Plan B</button>` : ''}</li>`)
            .join('') || '<li>No mechanical Plan B for this structure — close at the stop.</li>'}</ul></div>
            <div class="ox-chartbox sm"><canvas class="px-plancv"></canvas></div></div></div>
          <div class="px-rule"><b>Journal</b><ul>${p.journal.map((j) => `<li><small>${new Date(j.t).toISOString().slice(0, 16).replace('T', ' ')}</small> ${esc(j.text)}${j.spot !== undefined ? ` <small>@ ${fp(j.spot)}${j.pnl !== undefined ? `, ${usd(j.pnl)}` : ''}</small>` : ''}</li>`).join('')}</ul></div>
          <div class="px-btns"><input class="px-note" placeholder="note…" style="width:220px"><button data-pa="note">Add note</button>${p.status !== 'closed' ? '<button data-pa="mark">Mark (fetch chain)</button><button data-pa="close">Close at mark</button>' : ''}<button data-pa="builder">Builder</button><button data-pa="delete">Delete</button></div>
        </details>`;
      })
      .join('');
    for (const el of planBox.querySelectorAll<HTMLDetailsElement>('.px-plan')) {
      const draw = () => {
        if (!el.open) return;
        const p = plans.find((x) => x.id === el.dataset.plan);
        if (!p) return;
        const e0 = ctx.env();
        const env = { r: p.r ?? e0.r, q: p.q ?? e0.q, now: Date.now() };
        const sd = p.iv0 * Math.sqrt(Math.max(5, (p.firstExpiry - p.created) / DAY) / 365);
        const xs = Array.from({ length: 121 }, (_, i) => p.spot0 * Math.exp(-2.4 * sd + (4.8 * sd * i) / 120));
        const lv = p.rules.filter((r) => r.kind === 'above' || r.kind === 'below');
        lineChart(el.querySelector<HTMLCanvasElement>('.px-plancv')!, {
          xs,
          series: [
            { ys: xs.map((x) => pnlAt(p.legs, x, p.firstExpiry, env)), color: '#e0e0e0', width: 1.6, pnlFill: true },
            { ys: xs.map((x) => pnlAt(p.legs, x, env.now, env)), color: '#4fc3f7', width: 1.3, dash: [5, 3] },
            { ys: xs.map(() => p.planA.target), color: '#26a69a', width: 1, dash: [2, 3] },
            { ys: xs.map(() => p.planA.stop), color: '#ef5350', width: 1, dash: [2, 3] },
          ],
          markers: [{ x: p.spot0, color: '#f2b705', label: 'entry', dash: [] }, ...lv.map((r) => ({ x: r.level, color: '#ab47bc', label: r.kind === 'above' ? 'B ▲' : 'B ▼' }))],
          zeroLine: true,
          fmtX: fp,
          fmtY: (y) => usd(y),
        });
      };
      el.addEventListener('toggle', () => {
        if (el.open) openPlans.add(el.dataset.plan!);
        else openPlans.delete(el.dataset.plan!);
        draw();
      });
      draw();
    }
  };
  planBox.addEventListener('click', async (e) => {
    const t = e.target as HTMLElement;
    const card = t.closest<HTMLElement>('[data-plan]');
    const p = card && plans.find((x) => x.id === card.dataset.plan);
    if (!p || !card) return;
    const now = Date.now();
    const env = { ...ctx.env(), now };
    const pb = t.closest<HTMLElement>('[data-pb]')?.dataset.pb;
    const act = t.closest<HTMLElement>('[data-pa]')?.dataset.pa;
    if (!pb && !act) return;
    e.preventDefault();
    const chain = chainFor(p.symbol);
    const mk = evaluatePlan(p, env, chain);
    if (pb) {
      const move = p.planB.find((m) => m.id === pb)!;
      let add: OptLeg[] = [];
      if (move.id === 'B-hedge') add = [{ kind: 'stock', qty: Math.round(-mk.delta), price: mk.spot }];
      else if (move.add.length) {
        if (!chain) {
          alert(`Load ${p.symbol} (or press "Mark") first: Plan B legs are priced on the live chain.`);
          return;
        }
        const m = mapToChain(move.add, chain, chain.spot, now);
        if (!m.legs) {
          alert(m.error);
          return;
        }
        add = m.legs;
      }
      replacePlan(applyPlanB(p, move, add, now, mk.spot, mk.pnl));
    } else if (act === 'note') {
      const v = card.querySelector<HTMLInputElement>('.px-note')!.value.trim();
      if (v) replacePlan(addNote(p, now, v));
    } else if (act === 'close') {
      replacePlan(closePlan(p, now, mk.spot, mk.pnl, mk.live ? 'at the chain mark' : 'at the model mark'));
    } else if (act === 'delete') {
      if (!confirm(`Delete the ${p.symbol} ${p.name} plan and its journal? This cannot be undone.`)) return;
      plans = plans.filter((x) => x.id !== p.id);
      storePlans();
    } else if (act === 'builder') {
      const msg = ctx.sendToBuilder(p.legs, p.spot0);
      if (msg) alert(msg);
      return;
    } else if (act === 'mark') {
      try {
        scanChains.set(p.symbol, await ctx.fetchSymbol(p.symbol));
      } catch (err) {
        alert(String((err as Error).message ?? err));
        return;
      }
      const np = evaluatePlan(p, env, chainFor(p.symbol));
      replacePlan({ ...recordMark(p, np, now), journal: [...recordMark(p, np, now).journal, { t: now, kind: 'mark', text: `Marked: ${np.advice}`, spot: np.spot, pnl: np.pnl }] });
    }
    drawPlans();
  });
  const recordCurrent = () => {
    const s = strategy();
    const c = ctx.chain();
    const status = $('.px-status');
    if (c) {
      const m = mapToChain(lastLegs, c, st.mkt.S, Date.now());
      if (!m.legs) {
        status.innerHTML = `<span class="ox-bad">${esc(m.error ?? '')}</span>`;
        return;
      }
      const ms = marketState(c, ctx.bars() ?? [], ctx.ivHistory(c.symbol));
      const row = scanPdfStrategies({ chain: c, bars: ctx.bars() ?? [], env: ctx.env(), ivHist: ctx.ivHistory(c.symbol), garch: s.pdf === 'garch' }, [s.id])[0];
      savePlan(buildOptionPlan({ st: s, legs: m.legs, symbol: c.symbol, ms, bias: strategyBias(s), env: ctx.env(), checks: row?.checks }));
      status.textContent = `Plan recorded on ${c.symbol} (legs mapped to listed contracts).`;
    } else {
      savePlan(buildOptionPlan({ st: s, legs: lastLegs, symbol: 'MODEL', ms: { spot: st.mkt.S, atmIv: st.mkt.iv, step: st.mkt.step }, bias: strategyBias(s), env: env() }));
      status.textContent = 'Plan recorded on the model market (no chain loaded) — it is marked by Black-Scholes.';
    }
    $<HTMLDetailsElement>('.px-planwrap').open = true;
  };
  drawPlans();

  // ── Events ─────────────────────────────────────────────────────────────────
  pdfSel.addEventListener('change', () => {
    Object.assign(st.mkt, PDF_MARKET[pdfSel.value as PdfId] ?? {});
    st.pdf = pdfSel.value as PdfId;
    st.id = strategiesOf(st.pdf)[0].id;
    fillStrategies();
    applyStrategyMarket();
    syncInputs();
    redrawAll();
  });
  stSel.addEventListener('change', () => {
    st.id = stSel.value;
    applyStrategyMarket();
    syncInputs();
    redrawAll();
  });
  $('.px-mkt').addEventListener('change', (e) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.m as keyof ModelMarket | undefined;
    if (!k) return;
    let v = Number(el.value);
    if (!Number.isFinite(v)) return;
    if (k === 'iv' || k === 'r') v /= 100;
    if (k === 'iv') v = Math.max(0.01, v);
    if (k === 'S' || k === 'step') v = Math.max(1e-6, v);
    if (k === 'nearDte' || k === 'farDte' || k === 'qty') v = Math.max(1, Math.round(v));
    (st.mkt[k] as number) = v;
    if (st.mkt.farDte <= st.mkt.nearDte) st.mkt.farDte = st.mkt.nearDte + 28;
    syncInputs();
    redrawAll();
  });
  $<HTMLSelectElement>('.px-greek').addEventListener('change', (e) => {
    st.greek = (e.target as HTMLSelectElement).value as typeof st.greek;
    drawGreeks();
  });
  $<HTMLSelectElement>('.px-surf').addEventListener('change', (e) => {
    st.surf = (e.target as HTMLSelectElement).value as typeof st.surf;
    draw3d();
  });
  const pcv = $<HTMLCanvasElement>('.px-payoff');
  pcv.addEventListener('pointermove', (e) => {
    st.hover = e.clientX - pcv.getBoundingClientRect().left;
    drawPayoff();
  });
  pcv.addEventListener('pointerleave', () => {
    st.hover = undefined;
    drawPayoff();
  });
  const detachOrbit = orbit($<HTMLCanvasElement>('.px-3d'), st.cam, draw3d);
  body.querySelector('.ox-bar')!.addEventListener('click', (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
    const status = $('.px-status');
    if (act === 'chain') {
      const ch = ctx.chain();
      if (!ch) {
        status.innerHTML = '<span class="ox-bad">Load a ticker in the Option tab first.</span>';
        return;
      }
      const vols = expiryVols(ch).filter((v) => v.atmIv);
      const near = vols.reduce<(typeof vols)[number] | undefined>((b, v) => (!b || Math.abs(v.dte - st.mkt.nearDte) < Math.abs(b.dte - st.mkt.nearDte) ? v : b), undefined);
      const ks = near ? strikesOf(ch, near.expDate) : [];
      const diffs = ks.map((k, i) => (i ? k - ks[i - 1] : 0)).filter((d, i) => i && Math.abs(ks[i] - ch.spot) < ch.spot * 0.05 && d > 0);
      const e0 = ctx.env();
      Object.assign(st.mkt, { S: ch.spot, iv: near?.atmIv ?? st.mkt.iv, step: strategyStep(ch.spot, diffs.length ? Math.min(...diffs) : autoStep(ch.spot)), r: e0.r, q: e0.q, now: e0.now });
      if (near?.rr25 !== undefined && near.put25 && near.call25) {
        // Fit the linear skew from the 25Δ wings: IV(K) = IV − skew·ln(K/S), K25 ≈ S·e^{∓0.674 σ√T}.
        const lnSpan = 2 * 0.674 * (near.atmIv ?? st.mkt.iv) * Math.sqrt(Math.max(1, near.dte) / 365);
        if (lnSpan > 0) st.mkt.skew = Math.max(-2, Math.min(3, (near.put25 - near.call25) / lnSpan));
      }
      status.textContent = `Using ${ch.symbol}: spot ${fp(ch.spot)}, ATM IV ${pct(st.mkt.iv)} (${near ? Math.round(near.dte) : '?'} DTE), step ${fp(st.mkt.step)}, skew ${st.mkt.skew.toFixed(2)}.`;
      syncInputs();
      redrawAll();
    } else if (act === 'plan') {
      recordCurrent();
    } else if (act === 'builder') {
      const msg = ctx.sendToBuilder(lastLegs, st.mkt.S);
      status.innerHTML = msg ? `<span class="ox-bad">${esc(msg)}</span>` : 'Opened in the Builder, mapped to the nearest listed strikes and expiries.';
    }
  });
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => drawCore()) : undefined;
  ro?.observe($('.px-payoff'));
  const off = ctx.onChange(() => {
    const c = ctx.chain();
    $('.px-status').textContent = c ? `Chain loaded: ${c.symbol} ${fp(c.spot)} — press "Use loaded chain" to price on it.` : '';
  });

  fillStrategies();
  applyStrategyMarket();
  syncInputs();
  redrawAll();
  return () => {
    off();
    ro?.disconnect();
    detachOrbit();
    toolCleanup?.();
  };
}

/** For tests: every strategy builds on its default market without throwing. */
export const ALL_PDF_STRATEGY_IDS = PDF_STRATEGIES.map((s) => s.id);
