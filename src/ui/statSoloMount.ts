/**
 * Stat Solo window: Stat Arb's statistics on the chart's own market, no second leg (`indicators/statSolo.ts`).
 * Fair price (Kalman, VWAP, POC), stretch (z), regime (variance ratio, half-life), stop pools and how often they get
 * swept, absorption, live order-book walls, sweep-and-reclaim traps, a walk-forward record for every signal type,
 * and a plan card for the live setup. Drawn on the main chart on request.
 *
 * Data: the chart's real bars (closed bars only for the statistics) and the live order book when the feed streams
 * one. Recomputed when a bar closes. Signals only: nothing is sent to a broker. Settings: `trademax.statSolo.v1`.
 */
import type { OrderflowApp } from '../app';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { fetchHistoryBars, hasHistory } from '../feeds/history';
import type { ExpBar } from '../indicators/expansion';
import { alignOf, htfBiasAt, htfReads, splitByBias, type Align, type AlignStats, type HtfContext } from '../indicators/htfContext';
import { HTF_CSS, drawHtfLevels, htfCardHtml } from './htfCard';
import { autoSwitch, bandBreakout, idxAt, metaLabel, ouBands, returnsBp, rollingRegime, sessionProfile, type Deal, type MetaSample, type Regime } from '../indicators/statStar';
import { STAR_CSS, starCardHtml, type StarView } from './starCard';
import { SOLO_DEFAULTS, analyzeSolo, type SoloBar, type SoloParams, type SoloResult, type SoloStats } from '../indicators/statSolo';

const KEY = 'trademax.statSolo.v1';
const UP = '#26a69a';
const DN = '#ef5350';
const GOLD = '#f5b301';

interface Ui {
  p: Partial<SoloParams>;
  onChart: boolean;
  /** 1D / 4H / 1H swing levels on the chart. */
  htfLevels: boolean;
  /** Hide live setups against the higher-timeframe bias. */
  htfOnly: boolean;
  /** View: 'mtf' = with the top-down MTF context, 'classic' = the original single-asset statistics only. */
  view: 'mtf' | 'classic';
}

function load(key = KEY): Ui {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null') as Partial<Ui> | null;
    return { p: v?.p && typeof v.p === 'object' ? v.p : {}, onChart: v?.onChart === true, htfLevels: v?.htfLevels === true, htfOnly: v?.htfOnly === true, view: v?.view === 'classic' ? 'classic' : 'mtf' };
  } catch {
    return { p: {}, onChart: false, htfLevels: false, htfOnly: false, view: 'mtf' };
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const f2 = (v: number | undefined, d = 2) => (v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d));
const pct = (v: number) => (Number.isFinite(v) ? `${(v * 100).toFixed(0)}%` : '—');

/** Mean and σ of the last N finite residuals (the fade zone is fair + mean ± z·σ). */
function residBand(resid: readonly number[], N: number): { m: number; sd: number } {
  const r = resid.slice(-N).filter(Number.isFinite);
  const m = r.reduce((a, v) => a + v, 0) / Math.max(1, r.length);
  const sd = Math.sqrt(r.reduce((a, v) => a + (v - m) ** 2, 0) / Math.max(1, r.length));
  return { m, sd };
}

/** `star`: the Stat Solo* copy (own window, ribbon button and settings) with the extra single-asset models. */
export function mountStatSolo(ctx: { app: OrderflowApp; chart?: ChartView }, opt: { star?: boolean } = {}): void {
  const { app, chart } = ctx;
  const star = opt.star === true;
  const SKEY = star ? KEY + '.star' : KEY;
  const MK = star ? 'stat-solo-star' : 'stat-solo';
  const S = load(SKEY);
  const save = () => {
    try {
      localStorage.setItem(SKEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const P = (): SoloParams => ({ ...SOLO_DEFAULTS, ...S.p });
  const bodies = new Set<HTMLElement>();
  let res: SoloResult | undefined;
  let bars: SoloBar[] = [];
  let sig = '';
  let approx = false;
  let hasBook = false;
  let note = '';
  let htf: HtfContext | undefined;
  let split: Record<Align, AlignStats> | undefined;
  let biasTfs: string[] = [];
  /** Daily candles from the venue (the chart's own bars rarely cover 30+ days): refreshed every 30 min. */
  let d1: { key: string; at: number; bars: ExpBar[]; busy: boolean } = { key: '', at: 0, bars: [], busy: false };
  /** Stat Solo* only: regime auto-switch, calculated bands, ML filter and session drift on the chart's market. */
  let sv: StarView | undefined;
  const starUpdate = (r: SoloResult, tf: number) => {
    const n = bars.length;
    const name = app.feed?.symbol ?? '';
    if (n < 400) {
      sv = { names: [name], notes: ['Needs at least 400 closed bars.'] };
      return;
    }
    const p = P();
    const t = bars.map((b) => b.t);
    const c = bars.map((b) => b.c);
    const lp = c.map((v) => 1e4 * Math.log(v));
    const rg = rollingRegime(lp);
    const regAt = (ts: number): Regime => {
      const k = idxAt(t, ts);
      return k < 0 ? 'unclear' : rg.regime[k];
    };
    const fades: Deal[] = r.trades.filter((x) => x.kind === 'fade').map((x) => ({ t: x.t, side: x.side, bp: x.netBps }));
    const brks = bandBreakout(c, r.z, t, { entry: p.entryZ, exit: 0.5, maxHold: p.maxHold, cost: p.costBps, from: p.N });
    const ang = (ts: number) => (new Date(ts).getUTCHours() / 24) * 2 * Math.PI;
    const fx = (i: number, trap: boolean) => [Math.abs(r.z[i] ?? 0), rg.z[i] ?? 0, Math.sin(ang(t[i])), Math.cos(ang(t[i])), trap ? 1 : 0, ((r.atr[i] ?? 0) / c[i]) * 1e4];
    const samples: MetaSample[] = r.trades.map((x) => ({ t: x.t, bp: x.netBps, x: fx(x.i, x.kind === 'trap') }));
    const liveX = r.signal ? fx(n - 1, r.signal.kind === 'trap') : undefined;
    sv = {
      names: [name],
      regime: { now: rg.regime[n - 1], z: rg.z[n - 1], sw: autoSwitch(regAt, fades, brks), fade: 'stretch fade', brk: 'band breakout' },
      bands: { b: ouBands(r.resid.map((v, i) => (v / c[i]) * 1e4), lp, t, { demean: false, cost: p.costBps, maxHold: p.maxHold }), unit: 'residual from fair price' },
      meta: { m: metaLabel(samples, liveX), what: 'Stat Solo signal', live: !!liveX },
      session: tf < 3_600_000 ? sessionProfile(t, returnsBp(c, t)) : undefined,
      notes: ['Lead–lag, correlation break, copula and ratio extremes need a second market: they are in Stat Arb*.', `Costs: ${p.costBps} bp per round trip.`],
    };
  };
  const loadDaily = () => {
    const feed = app.feed;
    const grid = app.grid;
    if (!feed || !grid || !hasHistory(feed) || d1.busy) return;
    const key = `${feed.feedKind}|${feed.symbol}`;
    if (key === d1.key && Date.now() - d1.at < 30 * 60_000) return;
    d1 = { key, at: Date.now(), bars: key === d1.key ? d1.bars : [], busy: true };
    void fetchHistoryBars(feed, 86_400_000, grid, 150)
      .then((h) => {
        if (app.feed !== feed) return;
        d1.bars = h.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume }));
        compute(true);
      })
      .catch(() => undefined)
      .finally(() => (d1.busy = false));
  };

  const dp = () => {
    const x = res?.last.price ?? 1;
    return x >= 1000 ? 2 : x >= 10 ? 3 : x >= 1 ? 4 : 6;
  };
  const px = (v: number | undefined) => f2(v, dp());

  /** The latest order-book column (only when the feed streams a live book). */
  const bookLevels = () => {
    const cols = app.heatmap?.columns;
    const c = cols?.[cols.length - 1];
    const grid = app.grid;
    if (!c || !grid || Date.now() - c.ts > 15_000 || c.bestBid === undefined || c.bestAsk === undefined) return undefined;
    const mid = (c.bestBid + c.bestAsk) / 2;
    const out: Array<{ price: number; size: number; side: 'bid' | 'ask' }> = [];
    for (const [row, size] of c.liquidity) {
      const price = grid.price(row);
      out.push({ price, size, side: price < mid ? 'bid' : 'ask' });
    }
    return out.length ? out : undefined;
  };

  const compute = (force = false) => {
    const raw = app.fp?.bars ?? [];
    const tf = app.fp?.timeframeMs ?? 60_000;
    const now = Date.now();
    const lastRaw = raw[raw.length - 1];
    // Closed bars only (the newest one is usually still forming).
    const closed = lastRaw && lastRaw.start + tf > now ? raw.slice(0, -1) : raw.slice();
    const key = `${app.feed?.symbol ?? ''}|${tf}|${closed.length}|${closed[closed.length - 1]?.start ?? 0}|${closed[0]?.start ?? 0}|${JSON.stringify(S.p)}`;
    if (!force && key === sig) return;
    sig = key;
    // The most recent 5,000 bars: keeps each recompute light (~70 ms) and the record about the current market.
    bars = closed.slice(-5000).map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, delta: b.delta }));
    approx = closed.slice(-5000).some((b) => b.approx);
    const book = bookLevels();
    hasBook = !!book;
    res = bars.length ? analyzeSolo(bars, S.p, book) : undefined;
    // Top-down context of the same market: its own bars resampled to 4H / 1H / 15m / 5m, plus venue daily candles.
    if (S.view === 'mtf') loadDaily();
    if (res && S.view === 'mtf') {
      const exp: ExpBar[] = bars.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }));
      const extra = d1.key === `${app.feed?.feedKind}|${app.feed?.symbol}` && d1.bars.length ? { '1D': d1.bars } : {};
      htf = htfReads(exp, tf, extra);
      const b = htfBiasAt(exp, tf, extra);
      biasTfs = b.tfs;
      split = splitByBias(
        res.trades.map((t) => ({ t: t.t + tf, side: t.side, net: t.netBps })),
        b.at,
      );
    } else htf = split = undefined;
    if (star) {
      try {
        sv = res ? (starUpdate(res, tf), sv) : undefined;
      } catch (e) {
        console.warn('Stat Solo* models failed', e);
        sv = undefined;
      }
    }
    note = !app.feed ? 'Start a feed on the chart first: Stat Solo reads the chart’s own market.' : !res ? `Needs at least ${Math.max(60, P().N + 10)} closed bars on the chart (has ${bars.length}). Load more history or wait.` : '';
    render();
    if (S.onChart) app.dirty = true;
  };

  const statRow = (label: string, s: SoloStats) =>
    `<tr><td>${label}</td><td>${s.n}</td><td>${pct(s.hit)}</td><td class="${s.avgBps > 0 ? 'ss-up' : s.avgBps < 0 ? 'ss-dn' : ''}">${f2(s.avgBps, 1)}</td><td>${s.pf === Infinity ? '∞' : f2(s.pf, 2)}</td><td>${f2(s.avgBars, 0)}</td></tr>`;

  const html = (): string => {
    const p = P();
    const num = (k: keyof SoloParams, v: number, step = 'any', w = 58) => `<input type="number" data-k="${k}" value="${v}" step="${step}" style="width:${w}px">`;
    const sym = app.feed?.symbol ?? '—';
    const tf = app.fp?.timeframeMs ?? 0;
    const tfL = tf >= 3_600_000 ? `${tf / 3_600_000}h` : tf >= 60_000 ? `${tf / 60_000}m` : `${Math.round(tf / 1000)}s`;
    let h = `<div class="ss-win"><div class="ss-row"><b>${esc(sym)}</b> · ${tfL} · ${bars.length >= 5000 ? "last " : ""}${bars.length.toLocaleString()} closed bars · ${esc(app.feed?.name ?? 'no feed')}
      <label title="Draw fair price, fade zone, stop pools, absorption, past signals and the live setup on the main chart"><input type="checkbox" data-k="onChart"${S.onChart ? ' checked' : ''}> Draw on chart</label>
      <select data-k="view" title="Classic = the original single-asset statistics. + Top-down MTF = also the 1D → 5m read, the bias split of the record and the 1D / 4H / 1H swing levels."><option value="mtf"${S.view === 'mtf' ? ' selected' : ''}>View: + Top-down MTF</option><option value="classic"${S.view === 'classic' ? ' selected' : ''}>View: Classic</option></select>
      <button data-act="refresh" title="Recompute now">↻</button>
      <button data-act="defaults" title="Every model setting back to the original values">⟲ Reset</button></div>`;
    if (note || !res) return `${h}<div class="ss-note">${esc(note || 'Loading…')}</div></div>`;
    const r = res;
    const L = r.n - 1;
    const lp = r.last.price;
    const zc = r.last.z >= p.entryZ ? 'ss-dn' : r.last.z <= -p.entryZ ? 'ss-up' : '';
    const regC = r.regime === 'reverting' ? 'ss-up' : r.regime === 'trending' ? 'ss-gold' : '';
    const k = (l: string, v: string, c = '', t = '') => `<div class="ss-k" title="${esc(t)}"><div class="ss-kl">${l}</div><div class="ss-kv ${c}">${v}</div></div>`;
    h += `<div class="ss-kpis">${k('Price', px(lp))}${k('Fair (Kalman)', px(r.last.fair))}${k('Stretch z', f2(r.last.z), zc, `Distance from fair ÷ its ${p.N}-bar σ. Fades trigger at ±${p.entryZ}.`)}${k('Zone', r.last.premium, r.last.premium === 'premium' ? 'ss-dn' : r.last.premium === 'discount' ? 'ss-up' : '')}${k('Regime', r.regime, regC, `Variance ratio VR(${p.vrQ}) over the last ${p.regimeBars} bars: < 0.9 reverting, > ${p.trendVr} trending (no fades).`)}${k('VR', f2(r.vr), '', '1 = random walk')}${k('Half-life', Number.isFinite(r.halfLife) ? `${r.halfLife.toFixed(1)} bars` : '—', '', 'Bars for a stretch to shrink by half (AR(1) of the distance from fair).')}</div>`;

    // Plan card.
    const { m, sd } = residBand(r.resid, p.N);
    const zoneHi = r.last.fair + m + p.entryZ * sd;
    const zoneLo = r.last.fair + m - p.entryZ * sd;
    const open = r.pools.filter((q) => q.sweptAt === undefined);
    const above = open.filter((q) => q.price > lp).sort((a, b) => a.price - b.price);
    const below = open.filter((q) => q.price < lp).sort((a, b) => b.price - a.price);
    const against = !!(r.signal && htf && alignOf(htf.td.bias, r.signal.side) === 'against');
    if (r.signal && against && S.htfOnly)
      h += `<div class="ss-plan"><div class="ss-pt">${r.signal.side > 0 ? 'BUY' : 'SELL'} ${r.signal.kind} skipped: against the ${htf!.td.bias} higher-timeframe bias</div><div class="ss-mut">Untick “Only setups with the bias” to see it.</div></div>`;
    else if (r.signal) {
      const s = r.signal;
      const long = s.side > 0;
      const rr = Math.abs(s.target1 - s.entry) / Math.max(1e-12, Math.abs(s.entry - s.stop));
      h += `<div class="ss-plan ${long ? 'ss-plan-up' : 'ss-plan-dn'}"><div class="ss-pt">${long ? '▲ BUY' : '▼ SELL'} setup · ${s.kind === 'trap' ? 'Sweep trap' : 'Stretch fade'} — enter at the next bar's open</div>
        <div>${esc(s.why)}.</div>
        <div class="ss-pg"><span>Entry ≈ <b>${px(s.entry)}</b></span><span>Stop <b>${px(s.stop)}</b></span><span>Target 1 ${s.kind === 'trap' ? `(${p.trapRR}R)` : '(fair)'} <b>${px(s.target1)}</b></span>${s.target2 !== undefined ? `<span>Target 2 <b>${px(s.target2)}</b></span>` : ''}<span>Reward : risk to T1 <b>${f2(rr, 1)}</b></span></div>
        <div class="ss-mut">Record of this signal type here: ${s.stats.n} trades · ${pct(s.stats.hit)} won · ${f2(s.stats.avgBps, 1)} bp average after ${p.costBps} bp costs.${s.stats.n < 20 ? ' Few trades: treat the record as weak.' : s.stats.avgBps <= 0 ? ' This signal has lost money here: skip it or change the settings.' : ''}</div></div>`;
    } else {
      h += `<div class="ss-plan"><div class="ss-pt">No setup on the last closed bar</div>
        <div class="ss-pg"><span>Fade zone: sell above <b>${px(zoneHi)}</b> · buy below <b>${px(zoneLo)}</b>${r.regime === 'trending' ? ' <span class="ss-gold">(paused: trending)</span>' : ''}</span>
        <span>Next buy-side pool <b>${above[0] ? px(above[0].price) : '—'}</b>${above[0] ? ` (${above[0].touches} touches)` : ''}</span>
        <span>Next sell-side pool <b>${below[0] ? px(below[0].price) : '—'}</b>${below[0] ? ` (${below[0].touches} touches)` : ''}</span></div>
        <div class="ss-mut">A trap fires when a pool is swept and the bar closes back inside it; a fade fires when z crosses ±${p.entryZ} outside a trend.</div></div>`;
    }

    if (htf) h += htfCardHtml({ ctx: htf, split, biasTfs, side: r.signal?.side, unit: 'bp', fmt: px, levelsKey: 'htfLevels', levelsOn: S.htfLevels, onlyKey: 'htfOnly', onlyOn: S.htfOnly, title: '1D → 5m' });
    if (star && sv) h += starCardHtml(sv);
    // Levels.
    const rows: Array<[string, number | undefined, string]> = [
      ['Fair price (Kalman)', r.last.fair, 'Where price returns to after a stretch'],
      ['Session VWAP', r.vwap[L], 'Volume-weighted average of today (UTC)'],
      ['VWAP +2σ', r.vwap[L] + 2 * r.vwapSd[L], 'Stretched high'],
      ['VWAP −2σ', r.vwap[L] - 2 * r.vwapSd[L], 'Stretched low'],
      ['POC', r.poc, `Most-traded price, last ${p.profileBars} bars`],
      ['Value area high', r.vah, '70 % of volume traded below'],
      ['Value area low', r.val, '70 % of volume traded above'],
    ];
    for (const q of above.slice(0, 3)) rows.push([`Buy-side pool ×${q.touches}`, q.price, 'Stops above equal highs: price is drawn to it, then often reverses']);
    for (const q of below.slice(0, 3)) rows.push([`Sell-side pool ×${q.touches}`, q.price, 'Stops below equal lows']);
    for (const a of r.absorption.slice(-4).reverse()) rows.push([`Absorption · ${a.defender} defended`, a.price, `${new Date(a.t).toLocaleString()} · heavy volume, small range`]);
    for (const l of htf?.levels ?? []) rows.push([`${l.tf} swing ${l.kind}`, l.price, 'Higher-timeframe swing: liquidity rests beyond it; a target or invalidation']);
    for (const w of r.walls.slice(0, 4)) rows.push([`Book wall · ${w.side} ×${w.mult.toFixed(1)}`, w.price, 'Live resting size vs the book median']);
    h += `<table class="ss-t"><thead><tr><th>Level</th><th>Price</th><th>Distance</th><th class="ss-wide">What it is</th></tr></thead><tbody>${rows
      .filter(([, v]) => v !== undefined && Number.isFinite(v))
      .map(([l, v, w]) => `<tr><td>${esc(l)}</td><td>${px(v)}</td><td class="${v! > lp ? 'ss-up' : 'ss-dn'}">${(((v! - lp) / lp) * 100).toFixed(2)}%</td><td class="ss-wide ss-mut">${esc(w)}</td></tr>`)
      .join('')}</tbody></table>`;
    h += `<div class="ss-mut">Pools like these were swept within ${p.sweepBars} bars ${r.poolSweepRate === undefined ? '— (too few pools yet)' : `<b>${pct(r.poolSweepRate)}</b> of the time`} on this chart.</div>`;

    // Record.
    h += `<table class="ss-t"><thead><tr><th>Signal record (walk-forward)</th><th>Trades</th><th>Won</th><th>Avg bp</th><th>PF</th><th>Bars</th></tr></thead><tbody>${statRow('Stretch fade', r.stats.fade)}${statRow('Sweep trap', r.stats.trap)}${statRow('All', r.stats.all)}</tbody></table>`;
    h += `<div class="ss-mut">Entry at the next bar's open. Fades exit at fair (|z| ≤ ${p.exitZ}) or stop at |z| ${p.stopZ}; traps exit at ${p.trapRR}R or stop beyond the sweep wick; ${p.maxHold}-bar time stop, ${p.costBps} bp round-trip cost. Past results on this chart's bars only.</div>`;

    // Data quality and settings.
    h += `<div class="ss-mut">${approx ? 'Delta and absorption sides are estimated (venue candles, no tick data). ' : ''}${hasBook ? 'Book walls: live order book.' : 'No live order book on this feed: resting orders are read from volume and absorption only.'}</div>`;
    h += `<details class="ss-set"><summary>Settings</summary><div class="ss-grid">
      <span>z window ${num('N', p.N, '1')}</span><span>Entry |z| ${num('entryZ', p.entryZ, '0.1')}</span><span>Exit |z| ${num('exitZ', p.exitZ, '0.05')}</span><span>Stop |z| ${num('stopZ', p.stopZ, '0.1')}</span>
      <span>Max hold ${num('maxHold', p.maxHold, '1')}</span><span>Trap R ${num('trapRR', p.trapRR, '0.5', 48)}</span><span>Cost bp ${num('costBps', p.costBps, '0.5')}</span><span>Kalman q ${num('q', p.q, '0.01')}</span><span>Trend VR ${num('trendVr', p.trendVr, '0.05')}</span>
      <span>Pivot ${num('pivot', p.pivot, '1', 44)}</span><span>Pool tol ATR ${num('poolTolAtr', p.poolTolAtr, '0.05')}</span><span>Regime bars ${num('regimeBars', p.regimeBars, '10')}</span><span>Profile bars ${num('profileBars', p.profileBars, '10')}</span>
      <button data-act="defaults">Defaults</button></div></details>`;
    h += `<div class="ss-mut">Statistics for research and paper tracking, not financial advice. Nothing is sent to a broker.</div></div>`;
    return h;
  };

  const render = () => {
    for (const b of bodies) {
      const open = b.querySelector<HTMLDetailsElement>('details.ss-set')?.open;
      const sc = b.scrollTop;
      b.innerHTML = html();
      if (open) b.querySelector('details.ss-set')?.setAttribute('open', '');
      b.scrollTop = sc;
    }
  };

  const onChange = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.k;
    if (!k) return;
    if (k === 'view') {
      S.view = (el as unknown as HTMLSelectElement).value === 'classic' ? 'classic' : 'mtf';
      save();
      app.dirty = true;
      compute(true);
      return;
    }
    if (k === 'htfLevels' || k === 'htfOnly') {
      S[k] = el.checked;
      save();
      app.dirty = true;
      render();
      return;
    }
    if (k === 'onChart') {
      S.onChart = el.checked;
      save();
      app.dirty = true;
      return;
    }
    const v = Number(el.value);
    if (!Number.isFinite(v) || !(k in SOLO_DEFAULTS)) return;
    (S.p as Record<string, number>)[k] = v;
    save();
    compute(true);
  };
  const onClick = (e: Event) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
    if (act === 'refresh') compute(true);
    if (act === 'defaults') {
      S.p = {};
      save();
      compute(true);
    }
  };

  const st = document.createElement('style');
  st.textContent = `${HTF_CSS}${STAR_CSS}
.ss-win{font-size:12px;display:flex;flex-direction:column;gap:6px;padding:2px}
.ss-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.ss-kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:4px}
.ss-k{background:rgba(255,255,255,.04);border-radius:5px;padding:4px 7px}.ss-kl{font-size:10px;color:var(--muted,#8a93a6)}.ss-kv{font-weight:600}
.ss-plan{border-left:3px solid #5d6373;background:rgba(255,255,255,.035);border-radius:5px;padding:6px 10px;display:flex;flex-direction:column;gap:3px}
.ss-plan-up{border-left-color:${UP}}.ss-plan-dn{border-left-color:${DN}}.ss-pt{font-weight:700}
.ss-pg{display:flex;flex-wrap:wrap;gap:2px 16px}
.ss-t{width:100%;border-collapse:collapse;font-size:11.5px}.ss-t th,.ss-t td{padding:2px 6px;border-bottom:1px solid rgba(255,255,255,.06);text-align:left}
.ss-grid{display:flex;flex-wrap:wrap;gap:6px 12px;padding:6px 0}
.ss-note{padding:10px;color:var(--muted,#8a93a6)}
.ss-up{color:${UP}}.ss-dn{color:${DN}}.ss-gold{color:${GOLD}}.ss-mut{color:var(--muted,#8a93a6);font-size:11px}
@media (max-width:600px){.ss-wide{display:none}}`;
  document.head.append(st);

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: MK,
        title: star ? 'Stat Solo* — single asset + extra models' : 'Stat Solo — single-asset statistics',
        build: (body: HTMLElement) => {
          bodies.add(body);
          body.addEventListener('change', onChange);
          body.addEventListener('click', onClick);
          compute(true);
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onChange);
            body.removeEventListener('click', onClick);
          };
        },
      },
    }),
  );
  const open = () => {
    document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: MK } }));
    compute(true);
  };
  document.addEventListener(star ? 'trademax:stat-solo-star-open' : 'trademax:stat-solo-open', open);
  // Bar closes, symbol and feed changes: checked every 2 s while the window or the chart drawing is on.
  setInterval(() => {
    if (bodies.size || S.onChart || (S.view === 'mtf' && S.htfLevels)) compute();
  }, 2000);

  // Ribbon button on the Indicators tab (present anywhere counts: the ribbon fit may move it into ⋯ More).
  const ensure = () => {
    const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
    if (!pane || document.querySelector(star ? '[data-ss-btn="star"]' : '[data-ss-btn=""]')) return;
    const g = document.createElement('div');
    g.className = 'rgroup';
    g.innerHTML = `<div class="rrow"><button class="rbig" data-ss-btn="${star ? 'star' : ''}" title="${star ? 'Stat Solo* = Stat Solo plus regime auto-switch, calculated bands, ML filter and session drift. ' : ''}Stat Solo: statistics on the chart's own market — fair price, stretch z, regime, stop pools, absorption, traps, with a walk-forward record."><span>◎</span>Stat Solo${star ? '*' : ''}</button></div><div class="rcap">Single asset</div>`;
    g.querySelector('button')!.addEventListener('click', open);
    pane.append(g);
  };
  ensure();
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) new MutationObserver(ensure).observe(pane, { childList: true });

  // ── Main chart ──
  if (!chart) return;
  const tag = (g: CanvasRenderingContext2D, x: number, y: number, text: string, bg: string, fg = '#fff') => {
    g.font = '10px sans-serif';
    const w = g.measureText(text).width + 8;
    g.fillStyle = bg;
    g.fillRect(x, y - 7, w, 14);
    g.fillStyle = fg;
    g.fillText(text, x + 4, y + 3.5);
    return w;
  };

  const drawOnChart = (g: CanvasRenderingContext2D, tr: ChartTransform, r: SoloResult) => {
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const R = tr.plotRight;
    const t0 = tr.xToTs(0);
    const half = Math.max(3, (tr.barW ?? 8) / 2);
    const inY = (y: number) => y >= top && y <= bottom;
    const p = P();
    g.save();
    // Fair price over the visible bars.
    g.strokeStyle = 'rgba(245,179,1,.9)';
    g.lineWidth = 1.5;
    g.beginPath();
    let started = false;
    for (let i = 0; i < r.n; i++) {
      if (bars[i].t < t0) continue;
      const x = tr.tsToX(bars[i].t);
      if (x > R) break;
      const y = tr.pToY(r.fair[i]);
      if (!started) g.moveTo(x, y);
      else g.lineTo(x, y);
      started = true;
    }
    g.stroke();
    g.lineWidth = 1;
    // Fade zone at the right edge.
    const { m, sd } = residBand(r.resid, p.N);
    for (const z of [p.entryZ, -p.entryZ]) {
      const y = tr.pToY(r.last.fair + m + z * sd);
      if (!inY(y)) continue;
      g.strokeStyle = z > 0 ? DN : UP;
      g.globalAlpha = 0.7;
      g.setLineDash([2, 4]);
      g.beginPath();
      g.moveTo(R - 170, y);
      g.lineTo(R, y);
      g.stroke();
      g.setLineDash([]);
      g.globalAlpha = 1;
      tag(g, R - 170, y + (z > 0 ? -9 : 9), z > 0 ? `fade sell +${z.toFixed(1)}σ` : `fade buy ${z.toFixed(1)}σ`, z > 0 ? 'rgba(239,83,80,.8)' : 'rgba(38,166,154,.8)');
    }
    // Stop pools: from the last touch to the sweep (or the right edge).
    for (const q of r.pools) {
      const x0 = Math.max(0, tr.tsToX(bars[q.last].t));
      const x1 = q.sweptAt !== undefined ? tr.tsToX(bars[q.sweptAt].t) : R;
      if (x1 < 0 || x0 > R) continue;
      const y = tr.pToY(q.price);
      if (!inY(y)) continue;
      const buy = q.side === 'buy-side';
      const col = buy ? 'rgba(239,83,80,.75)' : 'rgba(38,166,154,.75)';
      g.strokeStyle = col;
      g.setLineDash(q.sweptAt !== undefined ? [1, 3] : [5, 3]);
      g.beginPath();
      g.moveTo(x0, y);
      g.lineTo(Math.min(x1, R), y);
      g.stroke();
      g.setLineDash([]);
      if (q.sweptAt === undefined) tag(g, Math.min(R - 220, Math.max(x0, 4)), y + (buy ? -9 : 9), `${buy ? 'BSL' : 'SSL'} ×${q.touches}`, col);
    }
    // Absorption diamonds.
    for (const a of r.absorption) {
      const x = tr.tsToX(a.t);
      const y = tr.pToY(a.price);
      if (x < 0 || x > R || !inY(y)) continue;
      g.fillStyle = a.defender === 'buyers' ? UP : DN;
      g.beginPath();
      g.moveTo(x, y - 5);
      g.lineTo(x + 4, y);
      g.lineTo(x, y + 5);
      g.lineTo(x - 4, y);
      g.closePath();
      g.fill();
    }
    // Past signals: entry arrow, path to the exit, net result.
    const tf = app.fp?.timeframeMs ?? 60_000;
    g.font = '10px sans-serif';
    for (const t of r.trades) {
      const x0 = tr.tsToX(t.t + tf);
      const x1 = tr.tsToX(t.exitT);
      if (x1 < 0 || x0 > R) continue;
      const long = t.side > 0;
      const y0 = tr.pToY(t.entry);
      const y1 = tr.pToY(t.exit);
      g.fillStyle = long ? UP : DN;
      g.beginPath();
      g.moveTo(x0, y0);
      g.lineTo(x0 - half, y0 + (long ? 9 : -9));
      g.lineTo(x0 + half, y0 + (long ? 9 : -9));
      g.fill();
      g.strokeStyle = t.netBps >= 0 ? UP : DN;
      g.setLineDash([3, 3]);
      g.beginPath();
      g.moveTo(x0, y0);
      g.lineTo(x1, y1);
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = t.netBps >= 0 ? UP : DN;
      g.fillText(`${t.kind === 'trap' ? 'TRAP ' : ''}${t.netBps >= 0 ? '+' : '−'}${Math.abs(t.netBps).toFixed(0)}bp`, x1 + 5, y1 + 3);
    }
    // Live setup: pulsing tag, stop and target lines.
    const s = r.signal;
    if (s) {
      const y = tr.pToY(s.entry);
      g.globalAlpha = 0.6 + 0.4 * Math.sin(Date.now() / 300);
      tag(g, R - 250, y + (s.side > 0 ? 14 : -14), `${s.side > 0 ? '▲ BUY' : '▼ SELL'} ${s.kind === 'trap' ? 'trap' : 'fade'} · stop ${px(s.stop)} · T1 ${px(s.target1)}`, s.side > 0 ? UP : DN);
      g.globalAlpha = 1;
      for (const [v, c] of [
        [s.stop, DN],
        [s.target1, GOLD],
      ] as Array<[number, string]>) {
        const yy = tr.pToY(v);
        if (!inY(yy)) continue;
        g.strokeStyle = c;
        g.beginPath();
        g.moveTo(R - 250, yy);
        g.lineTo(R, yy);
        g.stroke();
      }
      app.dirty = true;
    }
    // Legend.
    const txt = `Stat Solo · ━ fair (Kalman) · ┄ BSL / SSL stop pools · ◆ absorption · ▲▼ past signals, net bp · regime ${r.regime}`;
    const w = g.measureText(txt).width + 12;
    g.fillStyle = 'rgba(20,23,31,.85)';
    g.fillRect(6, top + 46, w, 17);
    g.fillStyle = '#b2b5be';
    g.fillText(txt, 12, top + 58);
    g.restore();
  };

  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (S.view === 'mtf' && S.htfLevels && htf && res) drawHtfLevels(g, tr, htf.levels, (v) => px(v));
    if (S.onChart && res && !tr.priceBased) drawOnChart(g, tr, res);
  };
  registerChartLayer(MK, {
    label: star ? 'Stat Solo*' : 'Stat Solo',
    isOn: () => S.onChart,
    off: () => {
      S.onChart = false;
      save();
      app.dirty = true;
      render();
    },
  });
}
