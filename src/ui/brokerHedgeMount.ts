/**
 * Trade tab → ⚖️ Broker Hedge: a copy of Vest Pass for retail broker accounts on Deriv, Weltrade and Exness — two
 * accounts per broker from $100, one long and one short, planned on each broker's live bid / ask (src/exec/brokerHedge.ts).
 *
 *  1. Live spread board — bid, ask, spread and the round-trip cost of one lot per broker, with where each price comes
 *     from (MT5 spec = your own account's conditions; Weltrade / Deriv public quotes; typed).
 *  2. Pair plans — per pair: safe lot size for the move you want to survive, the cost of the hedge (spread, commission,
 *     swap), the price where each account would be stopped out, which goes first, and the basis risk across brokers.
 *  3. Live equity — both accounts and the pair's net, animated on every quote: the two lines mirror each other and the
 *     net sits at −costs.
 *  4. Recovery calculator — martingale / grid sizing with its exact expected value and ruin odds.
 *
 * Planning only: nothing is sent to any broker.
 */
import type { OrderflowApp } from '../app';
import { ensureWeltradeSpecs, weltradeSpec } from '../feeds/weltrade';
import { brokerOfMt5, derivQuotes, mt5Available, pollMt5Spec, weltradeQuotes, type LiveQuote, type QuoteSocket } from '../feeds/brokerQuotes';
import type { Mt5Spec } from '../feeds/mt5Data';
import { BROKER_HEDGE_KEY, BROKERS, HEDGE_MARKETS, hedgePlan, markPair, MIN_BALANCE, midOf, recoveryOdds, roundTripPerLot, spreadOf, usdQuoted, type BrokerId, type BrokerSpec, type HedgeAcct, type HedgePlan } from '../exec/brokerHedge';

interface Manual {
  comm: number;
  swapLong: number;
  swapShort: number;
  leverage: number;
  soPct: number;
  /** 0 = the market's typical contract size. */
  contract: number;
  mt5Sym: string;
  useMt5: boolean;
  /** Typed quote (Exness without MT5). */
  bid: number;
  ask: number;
}
interface Store {
  market: string;
  accts: HedgeAcct[];
  pairs: Array<{ long: string; short: string }>;
  sel: number;
  lots: number;
  nights: number;
  survive: number;
  man: Record<BrokerId, Manual>;
  rec: { broker: BrokerId; lot0: number; mult: number; step: number };
}
const man0 = (mt5Sym: string, useMt5: boolean): Manual => ({ comm: 0, swapLong: 0, swapShort: 0, leverage: 100, soPct: 50, contract: 0, mt5Sym, useMt5, bid: 0, ask: 0 });
const DEF = (): Store => ({
  market: 'XAUUSD',
  accts: BROKERS.flatMap((b) => [1, 2].map((k) => ({ id: `${b.id}${k}`, name: `${b.name} ${k}`, broker: b.id, balance: 100 }))),
  pairs: BROKERS.map((b) => ({ long: `${b.id}1`, short: `${b.id}2` })),
  sel: 0,
  lots: 0,
  nights: 0,
  survive: 2,
  man: { deriv: man0('XAUUSD', false), weltrade: man0('XAUUSD', false), exness: man0('XAUUSDm', true) },
  rec: { broker: 'weltrade', lot0: 0.01, mult: 2, step: 5 },
});
function load(): Store {
  try {
    const raw = JSON.parse(localStorage.getItem(BROKER_HEDGE_KEY) ?? 'null') as Partial<Store> | null;
    if (!raw) return DEF();
    const d = DEF();
    return { ...d, ...raw, man: { ...d.man, ...(raw.man ?? {}) }, rec: { ...d.rec, ...(raw.rec ?? {}) }, accts: raw.accts?.length ? raw.accts : d.accts, pairs: raw.pairs?.length ? raw.pairs : d.pairs };
  } catch {
    return DEF();
  }
}
let S = load();
const save = () => {
  try {
    localStorage.setItem(BROKER_HEDGE_KEY, JSON.stringify(S));
  } catch {
    /* storage full */
  }
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const money = (x: number) => `${x < 0 ? '−' : ''}$${Math.abs(x).toFixed(2)}`;
const px = (x: number) => (Number.isFinite(x) ? Number(x.toPrecision(7)).toString() : '—');
const mkt = () => HEDGE_MARKETS.find((m) => m.id === S.market) ?? HEDGE_MARKETS[0];
const nameOf = (b: BrokerId) => BROKERS.find((x) => x.id === b)!.name;
const symOf = (b: BrokerId) => (b === 'deriv' ? mkt().deriv : b === 'weltrade' ? mkt().weltrade : S.man.exness.mt5Sym || mkt().exness);

// ── Live data ──
const quotes: Partial<Record<BrokerId, LiveQuote>> = {};
const mt5: Partial<Record<BrokerId, Mt5Spec>> = {};
const errs: Partial<Record<BrokerId, string>> = {};
const lastTick: Partial<Record<BrokerId, number>> = {};
let sockets: { deriv?: QuoteSocket; weltrade?: QuoteSocket } = {};
const mt5Stops: Partial<Record<BrokerId, () => void>> = {};
let wSpecs = false;

function onQuote(b: BrokerId, q: LiveQuote): void {
  quotes[b] = q;
  lastTick[b] = performance.now();
  if (q.src === 'mt5' || !S.man[b].useMt5) delete errs[b];
  pushHist();
}
function startFeeds(): void {
  sockets.deriv ??= derivQuotes((q) => onQuote('deriv', q));
  sockets.weltrade ??= weltradeQuotes((q) => onQuote('weltrade', q));
  sockets.deriv.set(mkt().deriv);
  sockets.weltrade.set(mkt().weltrade);
  if (!wSpecs) void ensureWeltradeSpecs().then((ok) => (wSpecs = ok));
  for (const b of BROKERS.map((x) => x.id)) {
    mt5Stops[b]?.();
    delete mt5Stops[b];
    delete mt5[b];
    delete errs[b];
    const m = S.man[b];
    if (!m.useMt5) continue;
    if (!mt5Available()) {
      errs[b] = b === 'exness' ? 'Exness publishes no public prices: use the TradeMax desktop app with the MT5 bridge on your Exness terminal, or type the bid / ask under Broker conditions.' : 'MT5 needs the desktop app — using the public quote.';
      continue;
    }
    mt5Stops[b] = pollMt5Spec(
      m.mt5Sym || symOf(b),
      (s) => {
        const who = brokerOfMt5(s);
        if (who && who !== b) {
          errs[b] = `The connected MT5 terminal is ${s.company || s.server}, not ${nameOf(b)}: attach the bridge to your ${nameOf(b)} terminal.`;
          delete mt5[b];
          return;
        }
        mt5[b] = s;
        onQuote(b, { bid: s.bid, ask: s.ask, ts: s.ts, src: 'mt5' });
      },
      (e) => (errs[b] = e),
    );
  }
}
function stopFeeds(): void {
  sockets.deriv?.close();
  sockets.weltrade?.close();
  sockets = {};
  for (const k of Object.keys(mt5Stops) as BrokerId[]) mt5Stops[k]?.();
}

/** The broker's conditions now (undefined until it has a price). */
function specOf(b: BrokerId): BrokerSpec | undefined {
  const m = S.man[b];
  const mk = mkt();
  const ms = mt5[b];
  if (ms) {
    const vpp = ms.tickSize > 0 ? ms.tickValue / ms.tickSize : ms.contractSize;
    return {
      broker: b, symbol: ms.symbol, bid: ms.bid, ask: ms.ask, ts: ms.ts, source: 'mt5', vpp, contractSize: ms.contractSize, volMin: ms.volMin || 0.01, volStep: ms.volStep || 0.01,
      comm: ms.commPerLotSide ?? m.comm, swapLong: ms.swapLongMoney, swapShort: ms.swapShortMoney, marginPerLot: Math.max(ms.marginBuy, ms.marginSell), leverage: ms.leverage,
      soPct: ms.soMode === 'percent' ? ms.soStop : m.soPct, currency: ms.currency || 'USD',
      notes: [`MT5 ${ms.company || ms.server} · ${ms.demo ? 'demo' : 'real'} #${ms.login}`, ms.commPerLotSide === null ? 'no deals on this symbol yet: commission as typed' : `commission from ${ms.commDeals} of your deals`],
    };
  }
  const notes: string[] = [];
  let q = quotes[b];
  let source: BrokerSpec['source'] = 'public';
  if (!q && m.bid > 0 && m.ask >= m.bid) {
    q = { bid: m.bid, ask: m.ask, ts: Date.now(), src: 'public' };
    source = 'manual';
  }
  if (!q) return undefined;
  const ws = b === 'weltrade' ? weltradeSpec(mk.weltrade) : undefined;
  const contract = m.contract > 0 ? m.contract : ws?.contractSize || mk.contract;
  const mid = (q.bid + q.ask) / 2;
  const vpp = usdQuoted(mk.id) ? contract : contract / mid;
  notes.push(source === 'manual' ? 'typed quote' : b === 'deriv' ? 'Deriv public quote (Deriv MT5 accounts can differ — tick Read MT5)' : 'Weltrade RAW_SPREAD live quote');
  if (!usdQuoted(mk.id)) notes.push('profit is in the quote currency: money per point converted at the live price');
  if (!m.comm && b === 'weltrade' && source !== 'manual') notes.push('RAW_SPREAD charges a commission: type yours under Broker conditions');
  notes.push(`contract ${contract}${m.contract > 0 ? ' (typed)' : ws ? ' (Weltrade spec)' : ' (typical)'} · leverage 1:${m.leverage} · stop-out ${m.soPct} % (typed)`);
  return { broker: b, symbol: symOf(b), bid: q.bid, ask: q.ask, ts: q.ts, source, vpp, contractSize: contract, volMin: 0.01, volStep: 0.01, comm: m.comm, swapLong: m.swapLong, swapShort: m.swapShort, marginPerLot: 0, leverage: m.leverage, soPct: m.soPct, currency: 'USD', notes };
}

function plans(): Array<{ i: number; plan?: HedgePlan; why?: string }> {
  return S.pairs.map((p, i) => {
    const la = S.accts.find((a) => a.id === p.long);
    const sa = S.accts.find((a) => a.id === p.short);
    if (!la || !sa) return { i, why: 'pick two accounts' };
    const ls = specOf(la.broker);
    const ss = specOf(sa.broker);
    if (!ls || !ss) return { i, why: `waiting for ${nameOf(!ls ? la.broker : sa.broker)} prices` };
    return { i, plan: hedgePlan({ long: { acct: la, spec: ls }, short: { acct: sa, spec: ss }, lots: S.lots, nights: S.nights, surviveMovePct: S.survive }) };
  });
}

// ── Live equity history for the selected pair (animated canvas) ──
interface Pt {
  a: number;
  b: number;
  n: number;
}
let hist: Pt[] = [];
let histKey = '';
let lastPush = 0;
let anchor: HedgePlan | undefined;
function pushHist(): void {
  const now = performance.now();
  if (now - lastPush < 200) return;
  lastPush = now;
  if (!histKey) anchor = undefined;
  if (!anchor) {
    const r = plans()[S.sel];
    if (!r?.plan) return;
    // The plan's fill is "now": the lines start where both accounts are right after opening the pair.
    anchor = r.plan;
    histKey = 'on';
    hist = [];
  }
  const lq = specOf(anchor.legs[0].spec.broker);
  const sq = specOf(anchor.legs[1].spec.broker);
  if (!lq || !sq) return;
  const m = markPair(anchor, lq, sq);
  hist.push({ a: m.long, b: m.short, n: m.net });
  if (hist.length > 600) hist.shift();
}

function drawCanvas(cv: HTMLCanvasElement, phase: number): void {
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth;
  const h = cv.clientHeight;
  if (!w || !h) return;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
  }
  const g = cv.getContext('2d');
  if (!g) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  // Moving grid.
  g.strokeStyle = 'rgba(255,255,255,.05)';
  g.lineWidth = 1;
  const off = (phase * 12) % 24;
  for (let x = -off; x < w; x += 24) {
    g.beginPath();
    g.moveTo(x, 0);
    g.lineTo(x, h);
    g.stroke();
  }
  const pl = anchor;
  if (!pl || hist.length < 2) {
    g.fillStyle = 'rgba(255,255,255,.6)';
    g.font = '12px system-ui';
    g.fillText(pl ? 'Waiting for live quotes…' : 'Pick a pair with live prices (📈)', 14, h / 2);
    // Balance scale swinging while it waits.
    const cx = w - 50;
    const cy = h / 2 - 10;
    const a = 0.25 * Math.sin(phase * 2);
    g.strokeStyle = '#f5b301';
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(cx, cy - 18);
    g.lineTo(cx, cy + 26);
    g.moveTo(cx - 28 * Math.cos(a), cy - 18 - 28 * Math.sin(a));
    g.lineTo(cx + 28 * Math.cos(a), cy - 18 + 28 * Math.sin(a));
    g.stroke();
    for (const s of [-1, 1]) {
      g.beginPath();
      g.arc(cx + s * 28 * Math.cos(a), cy - 8 + s * 28 * Math.sin(a), 8, 0, Math.PI);
      g.stroke();
    }
    return;
  }
  const [lg, sg] = pl.legs;
  const floors = [(lg.spec.soPct / 100) * lg.margin, (sg.spec.soPct / 100) * sg.margin];
  const vals = hist.flatMap((p) => [p.a, p.b]).concat(floors);
  let lo = Math.min(...vals);
  let hi = Math.max(...vals);
  const pad = (hi - lo) * 0.08 || 1;
  lo -= pad;
  hi += pad;
  const top = 14;
  const bot = h - 46;
  const y = (v: number) => top + ((hi - v) / (hi - lo)) * (bot - top);
  const x = (i: number) => 8 + (i / Math.max(1, hist.length - 1)) * (w - 150);
  g.setLineDash([4, 4]);
  g.font = '10px system-ui';
  for (const [f, c, t] of [
    [floors[0], 'rgba(38,166,154,.6)', `${lg.acct.name} stop-out`],
    [floors[1], 'rgba(239,83,80,.6)', `${sg.acct.name} stop-out`],
  ] as const) {
    g.strokeStyle = c;
    g.beginPath();
    g.moveTo(8, y(f));
    g.lineTo(w - 142, y(f));
    g.stroke();
    g.fillStyle = c;
    g.fillText(t, 10, y(f) - 3);
  }
  g.setLineDash([]);
  const line = (k: 'a' | 'b', col: string) => {
    g.strokeStyle = col;
    g.lineWidth = 2;
    g.beginPath();
    hist.forEach((p, i) => (i ? g.lineTo(x(i), y(p[k])) : g.moveTo(x(i), y(p[k]))));
    g.stroke();
    const last = hist[hist.length - 1];
    g.fillStyle = col;
    g.globalAlpha = 0.35;
    g.beginPath();
    g.arc(x(hist.length - 1), y(last[k]), 6 + 3 * Math.sin(phase * 4), 0, Math.PI * 2);
    g.fill();
    g.globalAlpha = 1;
    g.beginPath();
    g.arc(x(hist.length - 1), y(last[k]), 3, 0, Math.PI * 2);
    g.fill();
  };
  line('a', '#26a69a');
  line('b', '#ef5350');
  const last = hist[hist.length - 1];
  g.font = '11px system-ui';
  g.fillStyle = '#26a69a';
  g.fillText(`${lg.acct.name} long ${money(last.a)}`, w - 138, y(last.a) + 4);
  g.fillStyle = '#ef5350';
  g.fillText(`${sg.acct.name} short ${money(last.b)}`, w - 138, y(last.b) + 4);
  // Net strip: the pair's result if both close now (sits at −costs on one broker).
  const nb = h - 34;
  g.fillStyle = 'rgba(255,255,255,.06)';
  g.fillRect(8, nb, w - 16, 24);
  const span = Math.max(Math.abs(pl.net) * 2, ...hist.map((p) => Math.abs(p.n)), 0.01);
  const nw = ((w - 16) / 2) * Math.min(1, Math.abs(last.n) / span);
  g.fillStyle = last.n < 0 ? 'rgba(239,83,80,.85)' : 'rgba(38,166,154,.85)';
  g.fillRect(last.n < 0 ? w / 2 - nw : w / 2, nb + 4, nw, 16);
  g.fillStyle = 'rgba(245,179,1,.9)';
  g.fillRect(w / 2 - 1, nb, 2, 24);
  g.fillStyle = '#e0e0e0';
  g.fillText(`Pair if both close now: ${money(last.n)} · planned cost ${money(pl.net)}`, 14, nb + 16);
}

// ── Render ──
const bodies = new Set<HTMLElement>();
const canvases = new Set<HTMLCanvasElement>();
function boardHtml(): string {
  const specs = BROKERS.map((b) => specOf(b.id));
  const maxRt = Math.max(1e-9, ...specs.map((s) => (s ? roundTripPerLot(s) : 0)));
  const rows = BROKERS.map((b, k) => {
    const s = specs[k];
    const m = S.man[b.id];
    const age = lastTick[b.id] ? Math.round((performance.now() - lastTick[b.id]!) / 1000) : undefined;
    const fresh = age !== undefined && age < 30;
    const rt = s ? roundTripPerLot(s) : NaN;
    return `<tr><td><b>${b.name}</b><div class="bh-mut">${esc(s?.symbol ?? symOf(b.id))}</div></td>
<td><span class="bh-pill ${s ? (fresh || s.source === 'manual' ? 'bh-live' : 'bh-stale') : ''}">${s ? (s.source === 'mt5' ? 'MT5 spec' : s.source === 'manual' ? 'typed' : 'public') : 'no price'}</span>${age !== undefined ? `<div class="bh-mut">${age}s ago</div>` : ''}</td>
<td>${s ? px(s.bid) : '—'}</td><td>${s ? px(s.ask) : '—'}</td><td><b>${s ? px(spreadOf(s)) : '—'}</b></td>
<td><div class="bh-bar"><i style="width:${s ? Math.round((rt / maxRt) * 100) : 0}%"></i></div>${s ? money(rt) : '—'}<span class="bh-mut"> / lot</span></td>
<td><label class="bh-ck"><input type="checkbox" data-m="${b.id}.useMt5" ${m.useMt5 ? 'checked' : ''}> Read MT5</label></td></tr>
${errs[b.id] ? `<tr><td colspan="7" class="bh-err">${esc(errs[b.id]!)}</td></tr>` : ''}${s ? `<tr><td colspan="7" class="bh-note">${s.notes.map(esc).join(' · ')}</td></tr>` : ''}`;
  }).join('');
  return `<table class="bh-t"><tr><th>Broker</th><th>Source</th><th>Bid</th><th>Ask</th><th>Spread</th><th>Round trip</th><th></th></tr>${rows}</table>`;
}
function plansHtml(): string {
  return plans()
    .map(({ i, plan, why }) => {
      const p = S.pairs[i];
      const opt = (sel: string) => S.accts.map((a) => `<option value="${a.id}" ${a.id === sel ? 'selected' : ''}>${esc(a.name)}</option>`).join('');
      const head = `<div class="bh-ph"><button class="bh-sel ${S.sel === i ? 'on' : ''}" data-sel="${i}" title="Show this pair on the live equity chart">📈</button>
<span class="bh-up">Long</span><select data-pl="${i}">${opt(p.long)}</select><span class="bh-dn">Short</span><select data-ps="${i}">${opt(p.short)}</select></div>`;
      if (!plan) return `<div class="bh-card">${head}<div class="bh-mut">${esc(why ?? '')}</div></div>`;
      const [lg, sg] = plan.legs;
      const legRow = (l: typeof lg) =>
        `<tr><td class="${l.side === 'long' ? 'bh-up' : 'bh-dn'}">${l.side === 'long' ? 'Long' : 'Short'} · ${esc(l.acct.name)}</td><td>${px(l.entry)}</td><td>${money(l.margin)}</td><td>${Number.isFinite(l.marginLevel) ? `${Math.round(l.marginLevel)} %` : '—'}</td><td>${px(l.stopPrice)}</td><td>${((l.stopMove / midOf(l.spec)) * 100).toFixed(2)} %</td></tr>`;
      return `<div class="bh-card ${S.sel === i ? 'bh-cur' : ''}">${head}
<div class="bh-kpis">
<div class="bh-kpi"><div class="bh-kl">Lots each</div><div class="bh-kv">${plan.lots}${S.lots ? '' : ' <span class="bh-mut">(safe)</span>'}</div></div>
<div class="bh-kpi"><div class="bh-kl">Spreads</div><div class="bh-kv bh-dn">${money(-plan.spreadCost)}</div></div>
<div class="bh-kpi"><div class="bh-kl">Commission</div><div class="bh-kv ${plan.commission ? 'bh-dn' : ''}">${money(-plan.commission)}</div></div>
<div class="bh-kpi"><div class="bh-kl">Swap (${S.nights} nights)</div><div class="bh-kv ${plan.swap < 0 ? 'bh-dn' : ''}">${money(plan.swap)}</div></div>
<div class="bh-kpi"><div class="bh-kl">Pair result</div><div class="bh-kv ${plan.net < 0 ? 'bh-dn' : 'bh-up'}">${money(plan.net)} <span class="bh-mut">${plan.netPctOfBalances.toFixed(2)} %</span></div></div>
<div class="bh-kpi"><div class="bh-kl">First stop-out</div><div class="bh-kv">${plan.firstStop.side} after ${plan.firstStop.movePct.toFixed(2)} %</div></div>
${plan.basis ? `<div class="bh-kpi"><div class="bh-kl">Broker price gap</div><div class="bh-kv">${px(plan.basis.gap)} <span class="bh-mut">${money(plan.basis.perUnit)} per 1.0</span></div></div>` : ''}
</div>
<table class="bh-t"><tr><th>Leg</th><th>Fill</th><th>Margin</th><th>Margin level</th><th>Stop-out at</th><th>Move</th></tr>${legRow(lg)}${legRow(sg)}</table>
<ul class="bh-msgs">${plan.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>`;
    })
    .join('');
}
function recHtml(): string {
  const live = [S.rec.broker, ...BROKERS.map((b) => b.id)].find((b) => specOf(b));
  const s = live ? specOf(live) : undefined;
  if (!live || !s) return `<div class="bh-mut">Waiting for broker prices.</div>`;
  const fallback = live !== S.rec.broker ? `<div class="bh-note">No ${nameOf(S.rec.broker)} price yet — using ${nameOf(live)}.</div>` : '';
  const bals = S.accts.filter((a) => a.broker === live).map((a) => a.balance);
  const bal = bals.length ? Math.min(...bals) : MIN_BALANCE;
  const r = recoveryOdds({ balance: bal, lot0: S.rec.lot0, mult: S.rec.mult, step: S.rec.step, spread: spreadOf(s), vpp: s.vpp, comm: s.comm, volStep: s.volStep });
  const ruinPct = r.ruinPerCycle * 100;
  const wipe = (1 - r.survive100) * 100;
  return `${fallback}<div class="bh-kpis">
<div class="bh-kpi"><div class="bh-kl">P(win) per trade</div><div class="bh-kv">${(r.pWin * 100).toFixed(1)} %</div></div>
<div class="bh-kpi"><div class="bh-kl">Losses it can pay</div><div class="bh-kv">${r.levels} in a row</div></div>
<div class="bh-kpi"><div class="bh-kl">Win per cycle</div><div class="bh-kv bh-up">${money(r.winProfit)}</div></div>
<div class="bh-kpi"><div class="bh-kl">Ruin per cycle</div><div class="bh-kv bh-dn">${ruinPct < 0.01 ? ruinPct.toExponential(1) : ruinPct.toFixed(2)} % → ${money(-r.ruinLoss)}</div></div>
<div class="bh-kpi"><div class="bh-kl">Expected value / cycle</div><div class="bh-kv ${r.ev < 0 ? 'bh-dn' : ''}">${money(r.ev)}</div></div>
<div class="bh-kpi"><div class="bh-kl">Cycles before ruin (avg)</div><div class="bh-kv">${Number.isFinite(r.cyclesToRuin) ? Math.round(r.cyclesToRuin).toLocaleString() : '∞'}</div></div>
<div class="bh-kpi"><div class="bh-kl">Survive 100 / 1000 cycles</div><div class="bh-kv">${(r.survive100 * 100).toFixed(1)} % / ${(r.survive1000 * 100).toFixed(1)} %</div></div>
</div>
<div class="bh-ruin"><i style="width:${Math.max(2, Math.round(wipe))}%"></i><span>Chance the $${bal} account is wiped out within 100 cycles: ${wipe.toFixed(1)} %</span></div>
<div class="bh-note">Lots by level: ${r.lots.map((l) => l.toFixed(2)).join(' → ') || 'the first lot is already too big for this balance'}. The expected value is ≤ 0 for every multiplier: recovery sizing trades many small wins for one large loss — it does not remove the loss.</div>`;
}
function render(): void {
  const m = mkt();
  const accts = S.accts
    .map(
      (a) => `<div class="bh-acc"><input data-an="${a.id}" value="${esc(a.name)}" style="width:110px"> <span class="bh-mut">${nameOf(a.broker)}</span>
<label>$<input type="number" min="${MIN_BALANCE}" step="10" data-ab="${a.id}" value="${a.balance}" style="width:80px"></label>${a.balance < MIN_BALANCE ? '<span class="bh-err">min $100</span>' : ''}</div>`,
    )
    .join('');
  const manRows = BROKERS.map((b) => {
    const v = S.man[b.id];
    const f = (k: keyof Manual, label: string, step: number | 'any' = 0.01, w = 64) => `<label>${label}<input type="number" step="${step}" data-m="${b.id}.${k}" value="${v[k] as number}" style="width:${w}px"></label>`;
    return `<div class="bh-man"><b>${b.name}</b>${f('comm', 'Commission $/lot/side')}${f('swapLong', 'Swap long $/lot/night')}${f('swapShort', 'Swap short $/lot/night')}${f('leverage', 'Leverage 1:', 1, 60)}${f('soPct', 'Stop-out %', 1, 50)}${f('contract', 'Contract (0 = typical)', 1, 80)}
<label>MT5 symbol<input data-m="${b.id}.mt5Sym" value="${esc(v.mt5Sym)}" style="width:90px"></label>${b.id === 'exness' ? `${f('bid', 'Typed bid', 'any', 90)}${f('ask', 'Typed ask', 'any', 90)}` : ''}</div>`;
  }).join('');
  const html = `<div class="bh-win">
<div class="bh-top"><span class="bh-logo">⚖️</span><b>Broker Hedge</b><span class="bh-mut">Deriv · Weltrade · Exness — two accounts each, planning only</span><span class="bh-sp"></span>
<label>Market <select data-k="market">${HEDGE_MARKETS.map((x) => `<option value="${x.id}" ${x.id === m.id ? 'selected' : ''}>${x.name} (${x.id})</option>`).join('')}</select></label></div>
<div class="bh-truth">A long on one account and a short on another cancel out: one account gains what the other loses, and the pair pays the spread, commission and swap on both. Before costs the pair nets exactly 0 whatever the price does; after costs it is always below 0. This window shows that cost exactly, sizes the legs so neither is stopped out, and prices any “recovery” sizing honestly.</div>
<div class="bh-h">Live spreads</div><div data-live="board">${boardHtml()}</div>
<div class="bh-h">Accounts (two per broker, from $${MIN_BALANCE})</div><div class="bh-accs">${accts}</div>
<div class="bh-h">Hedge pairs
<label>Lots <input type="number" min="0" step="0.01" data-k="lots" value="${S.lots}" style="width:64px" title="0 = the safe size"></label>
<label>Survive a move of <input type="number" min="0.1" max="50" step="0.1" data-k="survive" value="${S.survive}" style="width:56px"> %</label>
<label>Nights held <input type="number" min="0" max="365" step="1" data-k="nights" value="${S.nights}" style="width:52px"></label>
<button data-addpair>+ pair</button>${S.pairs.length > 1 ? '<button data-delpair>− pair</button>' : ''}</div>
<div data-live="plans" class="bh-cards">${plansHtml()}</div>
<div class="bh-h">Live equity of the selected pair</div><canvas class="bh-cv" data-cv></canvas>
<div class="bh-h">Recovery calculator (martingale / grid)
<label>Broker <select data-r="broker">${BROKERS.map((b) => `<option value="${b.id}" ${b.id === S.rec.broker ? 'selected' : ''}>${b.name}</option>`).join('')}</select></label>
<label>First lot <input type="number" min="0.01" step="0.01" data-r="lot0" value="${S.rec.lot0}" style="width:60px"></label>
<label>× after a loss <input type="number" min="1" max="5" step="0.1" data-r="mult" value="${S.rec.mult}" style="width:52px"></label>
<label>TP = SL distance (price) <input type="number" min="0" step="any" data-r="step" value="${S.rec.step}" style="width:80px"></label></div>
<div data-live="rec">${recHtml()}</div>
<details class="bh-det"><summary>Broker conditions (used when MT5 is not connected)</summary>${manRows}
<div class="bh-note">With Read MT5 ticked, the MT5 bridge reads your own account: bid / ask, contract, swap, margin, stop-out, and the commission your deals really paid. Without it, type your account’s values from the broker’s contract specification.</div></details>
</div>`;
  for (const b of bodies) {
    b.innerHTML = html;
    const cv = b.querySelector<HTMLCanvasElement>('[data-cv]');
    if (cv) canvases.add(cv);
  }
}
function renderLive(): void {
  for (const b of bodies) {
    const ae = document.activeElement;
    if (ae && b.contains(ae) && (ae.tagName === 'INPUT' || ae.tagName === 'SELECT')) continue;
    for (const [k, f] of [['board', boardHtml], ['plans', plansHtml], ['rec', recHtml]] as const) {
      const el = b.querySelector<HTMLElement>(`[data-live="${k}"]`);
      if (el) el.innerHTML = f();
    }
  }
}

function onChange(e: Event): void {
  const t = e.target as HTMLInputElement | HTMLSelectElement;
  const num = Number(t.value);
  const d = t.dataset;
  if (d.k === 'market') {
    S.market = t.value;
    S.man.exness.mt5Sym = mkt().exness;
    for (const b of ['deriv', 'weltrade'] as const) S.man[b].mt5Sym = mkt().id;
    for (const k of Object.keys(quotes) as BrokerId[]) delete quotes[k];
    startFeeds();
  } else if (d.k === 'lots' || d.k === 'survive' || d.k === 'nights') S[d.k] = Math.max(0, Number.isFinite(num) ? num : 0);
  else if (d.ab) {
    const a = S.accts.find((x) => x.id === d.ab);
    if (a) a.balance = Math.max(0, num || 0);
  } else if (d.an) {
    const a = S.accts.find((x) => x.id === d.an);
    if (a) a.name = t.value.slice(0, 30) || a.name;
  } else if (d.pl !== undefined) S.pairs[Number(d.pl)].long = t.value;
  else if (d.ps !== undefined) S.pairs[Number(d.ps)].short = t.value;
  else if (d.r) {
    if (d.r === 'broker') S.rec.broker = t.value as BrokerId;
    else (S.rec as unknown as Record<string, number>)[d.r] = Math.max(0, num || 0);
  } else if (d.m) {
    const [b, k] = d.m.split('.') as [BrokerId, keyof Manual];
    const mm = S.man[b] as unknown as Record<string, unknown>;
    mm[k] = t.type === 'checkbox' ? (t as HTMLInputElement).checked : t.type === 'number' ? (Number.isFinite(num) ? num : 0) : t.value.trim();
    if (k === 'useMt5' || k === 'mt5Sym') startFeeds();
  } else return;
  save();
  histKey = '';
  render();
}
function onClick(e: Event): void {
  const t = (e.target as HTMLElement).closest<HTMLElement>('button');
  if (!t) return;
  if (t.dataset.sel !== undefined) S.sel = Number(t.dataset.sel);
  else if (t.hasAttribute('data-addpair')) S.pairs.push({ long: S.accts[0].id, short: S.accts[S.accts.length - 1].id });
  else if (t.hasAttribute('data-delpair')) {
    S.pairs.pop();
    S.sel = Math.min(S.sel, S.pairs.length - 1);
  } else return;
  save();
  histKey = '';
  render();
}

export function mountBrokerHedge(_ctx: { app: OrderflowApp }): void {
  const st = document.createElement('style');
  st.textContent = `.bh-win{display:flex;flex-direction:column;gap:7px;font-size:12px;padding:8px;min-width:0}
.bh-top{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.bh-sp{flex:1}
.bh-logo{font-size:18px;display:inline-block;animation:bhTilt 3s ease-in-out infinite}
@keyframes bhTilt{0%,100%{transform:rotate(-8deg)}50%{transform:rotate(8deg)}}
.bh-truth{border:1px solid rgba(245,179,1,.35);background:linear-gradient(90deg,rgba(245,179,1,.08),rgba(245,179,1,.02),rgba(245,179,1,.08));background-size:200% 100%;animation:bhShine 6s linear infinite;border-radius:10px;padding:7px 9px;font-size:11.5px}
@keyframes bhShine{0%{background-position:0 0}100%{background-position:200% 0}}
.bh-h{font-weight:700;font-size:11.5px;letter-spacing:.4px;color:#f5b301;display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:4px}
.bh-h label{font-weight:400;color:var(--muted,#8a93a6)}
.bh-t{width:100%;border-collapse:collapse;font-size:11px}.bh-t th{text-align:left;color:var(--muted,#8a93a6);font-weight:600;padding:3px 5px;border-bottom:1px solid rgba(255,255,255,.08)}.bh-t td{padding:3px 5px;border-bottom:1px solid rgba(255,255,255,.04)}
.bh-pill{padding:1px 8px;border-radius:999px;border:1px solid rgba(255,255,255,.15);font-size:10.5px}
.bh-live{border-color:#26a69a;color:#26a69a;animation:bhPulse 1.6s ease-in-out infinite}.bh-stale{border-color:#f5b301;color:#f5b301}
@keyframes bhPulse{0%,100%{box-shadow:0 0 0 0 rgba(38,166,154,.45)}50%{box-shadow:0 0 0 4px rgba(38,166,154,0)}}
.bh-bar{height:5px;border-radius:3px;background:rgba(255,255,255,.06);overflow:hidden;margin-bottom:2px}.bh-bar i{display:block;height:100%;background:linear-gradient(90deg,#26a69a,#f5b301,#ef5350);transition:width .6s}
.bh-accs{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:4px}.bh-acc{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:4px 6px;border-radius:8px;background:rgba(255,255,255,.03)}
.bh-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(330px,1fr));gap:6px}
.bh-card{border:1px solid rgba(255,255,255,.1);border-radius:10px;padding:7px;background:rgba(255,255,255,.025);display:flex;flex-direction:column;gap:5px;transition:border-color .3s}
.bh-cur{border-color:rgba(245,179,1,.6)}
.bh-ph{display:flex;gap:6px;align-items:center;flex-wrap:wrap}.bh-sel.on{border-color:#f5b301}
.bh-kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:4px}
.bh-kpi{padding:5px 7px;border-radius:8px;background:rgba(255,255,255,.04)}.bh-kl{font-size:10px;color:var(--muted,#8a93a6)}.bh-kv{font-weight:700;font-size:12.5px}
.bh-msgs{margin:0;padding-left:16px;font-size:11px;color:var(--muted,#8a93a6)}
.bh-cv{width:100%;height:220px;border-radius:10px;background:radial-gradient(ellipse at top,rgba(41,98,255,.08),rgba(0,0,0,0))}
.bh-ruin{position:relative;height:20px;border-radius:6px;background:rgba(38,166,154,.15);overflow:hidden}.bh-ruin i{position:absolute;inset:0 auto 0 0;background:repeating-linear-gradient(45deg,rgba(239,83,80,.75) 0 8px,rgba(239,83,80,.55) 8px 16px);background-size:22px 22px;animation:bhStripe 1s linear infinite;transition:width .6s}
@keyframes bhStripe{0%{background-position:0 0}100%{background-position:22px 0}}
.bh-ruin span{position:relative;font-size:11px;padding:2px 8px;line-height:20px}
.bh-man{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:4px 0;border-bottom:1px solid rgba(255,255,255,.05)}.bh-man label{color:var(--muted,#8a93a6);display:flex;gap:3px;align-items:center}
.bh-up{color:#26a69a}.bh-dn{color:#ef5350}.bh-mut{color:var(--muted,#8a93a6)}.bh-err{color:#ef5350;font-size:11px}.bh-note{font-size:10.5px;color:var(--muted,#8a93a6)}
.bh-win input,.bh-win select{max-width:100%}
@media (max-width:600px){.bh-kpis{grid-template-columns:repeat(2,1fr)}.bh-t{display:block;overflow-x:auto}.bh-cards{grid-template-columns:1fr}}`;
  document.head.append(st);

  let raf = 0;
  const loop = (t: number) => {
    for (const cv of [...canvases]) {
      if (!cv.isConnected) canvases.delete(cv);
      else drawCanvas(cv, t / 1000);
    }
    raf = bodies.size ? requestAnimationFrame(loop) : 0;
  };
  let liveTimer: ReturnType<typeof setInterval> | undefined;
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'broker-hedge',
        title: 'Broker Hedge — Deriv · Weltrade · Exness, two accounts each (live spreads, planning only)',
        build: (body: HTMLElement) => {
          bodies.add(body);
          body.addEventListener('change', onChange);
          body.addEventListener('click', onClick);
          if (bodies.size === 1) startFeeds();
          render();
          liveTimer ??= setInterval(() => {
            pushHist();
            renderLive();
          }, 1000);
          if (!raf) raf = requestAnimationFrame(loop);
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onChange);
            body.removeEventListener('click', onClick);
            if (!bodies.size) {
              stopFeeds();
              clearInterval(liveTimer);
              liveTimer = undefined;
            }
          };
        },
      },
    }),
  );
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'broker-hedge' } }));
  document.addEventListener('trademax:broker-hedge-open', open);
  window.addEventListener('trademax:state', (e) => {
    if (((e as CustomEvent<{ keys?: string[] }>).detail?.keys ?? []).includes(BROKER_HEDGE_KEY)) {
      S = load();
      if (bodies.size) render();
    }
  });

  // Ribbon: Trade tab, right after Vest Pass.
  const ensure = () => {
    const pane = document.querySelector<HTMLElement>('[data-rpane="tradeR"]');
    if (!pane || document.querySelector('[data-bh-btn]')) return;
    const g = document.createElement('div');
    g.className = 'rgroup';
    g.innerHTML = `<div class="rrow"><button class="rbig" data-bh-btn title="Broker Hedge: two accounts each on Deriv, Weltrade and Exness from $100 — live spreads, the exact cost of a hedge pair, stop-out prices, safe size and honest recovery odds. Planning only."><span>⚖️</span>Broker Hedge</button></div><div class="rcap">Deriv · Weltrade · Exness</div>`;
    g.querySelector('[data-bh-btn]')!.addEventListener('click', open);
    const vest = pane.querySelector('[data-vp-btn]')?.closest('.rgroup');
    if (vest) vest.after(g);
    else pane.append(g);
  };
  ensure();
  const pane = document.querySelector<HTMLElement>('[data-rpane="tradeR"]');
  if (pane) new MutationObserver(ensure).observe(pane, { childList: true });
}
