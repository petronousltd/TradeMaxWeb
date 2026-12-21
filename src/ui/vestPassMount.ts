/**
 * Trade tab → 🎯 Vest Pass: pass a Vest Capital evaluation on live Vest Markets prices (exec/vestPass.ts).
 *
 *  1. Pass planner — risk per trade from the room left above the static equity floor, quantity at an ATR stop from
 *     Vest's own candles, leverage vs Vest's cap, the price that breaches the floor, wins needed, and Monte Carlo pass
 *     odds from your Sim trades' R results (or a win-rate model).
 *  2. Live rule guard — each account's equity (open position marked on the live Vest price) against its floor, your
 *     soft daily limit, a daily profit lock, target reached and a news window; it can also block new Sim trades.
 *  3. One signal, all accounts — the same side on every account, each sized to its own room.
 *  4. Hedge pair — two evaluation accounts, one long and one short, each take-profit at the other's stop: the levels,
 *     the move needed, what each ends with, and whether the loser would breach first. Vest's terms allow offsetting
 *     positions but prohibit exploiting the Program with them and ban self-matching: the clause is shown with it.
 *
 * Planning only: nothing is sent to Vest.
 */
import type { OrderflowApp } from '../app';
import { fetchVestKlines, parseVestExchangeInfo, VEST_REST, vestSymbol, type VestMarket } from '../feeds/vest';
import { publicFetch } from '../feeds/publicRest';
import { IS_WEB } from '../web/flags';
import { SIM_KEY } from '../exec/simTrades';
import { simCue } from './simSound';
import { atrOf, VEST_HEDGE_CLAUSE, vestHedgePlan, vestTicket, newVestAcct, parseNewsTimes, rollDay, VEST_DDS, VEST_PASS_KEY, VEST_SIZES, VEST_TARGETS, vestGuard, vestPassOdds, vestPlan, vestRules, vestTwinPlan, type GuardLevel, type VestAcct } from '../exec/vestPass';

const TFS = [60_000, 300_000, 900_000, 3_600_000];
const lbl = (ms: number) => (ms >= 3_600_000 ? `${ms / 3_600_000}h` : `${ms / 60_000}m`);

interface Store {
  accts: VestAcct[];
  active: string;
  market: string;
  tf: number;
  side: 'long' | 'short';
  stopAtr: number;
  rr: number;
  divisor: number;
  feePct: number;
  /** 0 = automatic from the price. */
  step: number;
  winRate: number;
  useSim: boolean;
  news: string;
  newsMin: number;
  newsBlock: boolean;
  linkSim: boolean;
  sound: boolean;
  /** Hedge pair: the long and short account ids, leverage, $ kept above the loser's floor. */
  hedgeLong: string;
  hedgeShort: string;
  hedgeLev: number;
  hedgeBuf: number;
  /** Leverage you set on Vest's ticket (0 = the lowest that fits). */
  tickLev: number;
  lastPrice?: number;
}

const DEF = (): Store => ({
  accts: [newVestAcct('a', 'Account 1'), newVestAcct('b', 'Account 2')],
  active: 'a',
  market: 'GC-PERP',
  tf: 300_000,
  side: 'long',
  stopAtr: 1.5,
  rr: 2,
  divisor: 5,
  feePct: 0.01,
  step: 0,
  winRate: 0.5,
  useSim: true,
  news: '',
  newsMin: 15,
  newsBlock: false,
  linkSim: false,
  sound: true,
  hedgeLong: 'a',
  hedgeShort: 'b',
  hedgeLev: 1,
  hedgeBuf: 3,
  tickLev: 0,
});

function load(): Store {
  try {
    const v = JSON.parse(localStorage.getItem(VEST_PASS_KEY) ?? 'null') as Partial<Store> | null;
    const d = DEF();
    if (!v) return d;
    const accts = Array.isArray(v.accts) && v.accts.length ? v.accts.filter((a) => a && typeof a.id === 'string').map((a) => ({ ...newVestAcct(a.id, a.name ?? a.id), ...a })) : d.accts;
    return { ...d, ...v, accts: accts.length ? accts : d.accts, tf: TFS.includes(Number(v.tf)) ? Number(v.tf) : d.tf };
  } catch {
    return DEF();
  }
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const usd = (v: number) => (Number.isFinite(v) ? `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—');
const pc = (v: number, d = 0) => (Number.isFinite(v) ? `${(v * 100).toFixed(d)}%` : '—');
const autoStep = (p: number) => (p >= 1000 ? 0.001 : p >= 10 ? 0.01 : 1);
const pxd = (p: number) => (!Number.isFinite(p) || p >= 1000 ? 2 : p >= 10 ? 3 : 5);
const qf = (q: number) => String(Number(q.toPrecision(8)));
const LEVEL_TXT: Record<GuardLevel, string> = { good: 'OK', watch: 'WATCH', danger: 'DANGER', locked: 'LOCKED', breached: 'BREACHED', passed: 'PASSED' };

const vfetch: typeof fetch = (...a) => (IS_WEB ? publicFetch(String(a[0]), a[1]) : fetch(...a));

export function mountVestPass(ctx: { app: OrderflowApp }): void {
  void ctx;
  let S = load();
  const save = () => {
    try {
      localStorage.setItem(VEST_PASS_KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const bodies = new Set<HTMLElement>();
  let markets: VestMarket[] = [];
  let price = NaN;
  let atr = NaN;
  let status = 'Loading Vest…';
  let loadedAt = 0;
  let busy = false;
  const levels = new Map<string, GuardLevel>();

  const mkt = () => markets.find((m) => m.symbol === S.market);
  const step = () => (S.step > 0 ? S.step : autoStep(price));
  const maxLev = () => mkt()?.maxLev ?? 0;
  const common = () => ({ divisor: S.divisor, step: step(), maxLev: maxLev(), feePct: S.feePct });
  const guardOpts = () => ({ news: parseNewsTimes(S.news), newsMin: S.newsMin, newsBlock: S.newsBlock });
  const simRs = (): number[] => {
    try {
      const v = JSON.parse(localStorage.getItem(SIM_KEY) ?? '{}') as { trades?: Array<{ closedAt?: number; r?: number; pending?: boolean }> };
      return (v.trades ?? []).filter((t) => t.closedAt !== undefined && !t.pending && Number.isFinite(t.r)).map((t) => t.r!);
    } catch {
      return [];
    }
  };

  const reload = async () => {
    if (busy) return;
    busy = true;
    try {
      if (!markets.length) {
        const r = await vfetch(`${VEST_REST}/v3/exchangeInfo`);
        if (r.ok) markets = parseVestExchangeInfo(await r.json()).filter((m) => m.trading);
      }
      const bars = await fetchVestKlines(S.market, S.tf);
      if (bars.length) {
        price = bars[bars.length - 1].c;
        atr = atrOf(bars, 14);
        S.lastPrice = price;
        save();
        status = '';
        loadedAt = Date.now();
      } else status = `No Vest candles for ${S.market}.`;
    } catch (e) {
      status = `Vest: ${(e as Error).message}`;
    } finally {
      busy = false;
      render();
    }
  };

  const kpi = (l: string, v: string, cls = '') => `<div class="vp-kpi"><div class="vp-kl">${l}</div><div class="vp-kv ${cls}">${v}</div></div>`;

  const accRow = (a: VestAcct) => {
    const R = vestRules(a);
    const g = vestGuard({ acct: a, price, newRisk: 0, ...guardOpts() });
    const pctRoom = Math.max(0, Math.min(1, g.roomPct));
    const id = esc(a.id);
    const sel = (f: string, opts: readonly (number | string)[], v: number | string, fmt: (o: number | string) => string) =>
      `<select data-a="${id}" data-f="${f}">${opts.map((o) => `<option value="${o}"${String(o) === String(v) ? ' selected' : ''}>${fmt(o)}</option>`).join('')}</select>`;
    const num = (f: string, v: number | undefined, w = 70) => `<input type="number" step="any" data-a="${id}" data-f="${f}" value="${v === undefined || !Number.isFinite(v) ? '' : v}" style="width:${w}px">`;
    return `<div class="vp-acc vp-${g.level}">
      <div class="vp-acc-h"><input type="radio" name="vp-active" data-act="active" value="${id}"${S.active === a.id ? ' checked' : ''} title="The account the planner and the Sim trades link use">
        <input data-a="${id}" data-f="name" value="${esc(a.name)}" style="width:110px">
        <span class="vp-pill vp-p-${g.level}">${LEVEL_TXT[g.level]}</span><span class="vp-sp"></span>
        ${S.accts.length > 1 ? `<button data-act="del" data-a="${id}" title="Remove this account">✕</button>` : ''}</div>
      <div class="vp-row">
        <span>Type ${sel('type', ['1-step', 'instant'], a.type, (o) => (o === 'instant' ? 'Instant' : '1-Step'))}</span>
        <span>Size ${sel('size', VEST_SIZES, a.size, (o) => `$${Number(o).toLocaleString('en-US')}`)}</span>
        ${a.type === 'instant' ? `<span>Drawdown % ${num('ddPct', a.ddPct, 50)}</span>` : `<span>Target ${sel('targetPct', VEST_TARGETS, a.targetPct, (o) => `${o}%`)}</span><span>Drawdown ${sel('ddPct', VEST_DDS, a.ddPct, (o) => `${o}%`)}</span>`}
        <span>Balance $ ${num('balance', a.balance, 80)}</span>
        <span title="Your own soft daily loss limit, % of the size (0 = off). Resets 6 PM New York.">Daily loss % ${num('softDailyPct', a.softDailyPct, 45)}</span>
        <span title="Stop for the day after this much profit, % of the size (0 = off).">Day goal % ${num('dayGoalPct', a.dayGoalPct, 45)}</span>
        ${a.type === 'instant' ? '' : `<label title="Passed and live: profits are paid out by Vest"><input type="checkbox" data-a="${id}" data-f="funded"${a.funded ? ' checked' : ''}> Funded</label>`}
      </div>
      <div class="vp-row"><span>Open position ${sel('posSide', ['', 'long', 'short'], a.pos?.side ?? '', (o) => (o === '' ? 'none' : o === 'long' ? 'Long' : 'Short'))}</span>
        ${a.pos ? `<span>qty ${num('posQty', a.pos.qty, 70)}</span><span>entry ${num('posEntry', a.pos.entry, 90)}</span>` : ''}
        <span class="vp-sp"></span><span>Closed trade P&amp;L $ <input type="number" step="any" data-log="${id}" style="width:80px" placeholder="+12.5"></span><button data-act="log" data-a="${id}" title="Add a closed trade's result to the balance (and clear the open position)">Log</button></div>
      <div class="vp-kpis">
        ${kpi('Equity', usd(g.equity), g.equity >= a.size ? 'vp-up' : 'vp-dn')}
        ${kpi('Floor (closes the account)', usd(R.floor))}
        ${kpi('Room to floor', `${usd(g.room)} · ${pc(g.roomPct)}`, g.level === 'danger' || g.level === 'breached' ? 'vp-dn' : '')}
        ${kpi('Target', Number.isFinite(R.goal) ? `${usd(R.goal)} · ${usd(R.goal - g.equity)} to go` : 'none (Instant)')}
        ${kpi('Today (since 6 PM NY)', usd(g.todayPnl), g.todayPnl >= 0 ? 'vp-up' : 'vp-dn')}
      </div>
      <div class="vp-bar" title="Room left above the floor"><i style="width:${(pctRoom * 100).toFixed(1)}%"></i></div>
      ${g.messages.length ? `<ul class="vp-msgs">${g.messages.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>` : '<div class="vp-mut">Within the rules.</div>'}
    </div>`;
  };

  /** Vest's Market order form, filled in: what to type for this side, size and TP / SL on the selected asset. */
  const tickets = new Map<string, string>();
  const ticketHtml = (key: string, title: string, side: 'long' | 'short', qty: number, equity: number, tp: number, sl: number, d: number) => {
    if (!(qty > 0) || !Number.isFinite(price)) return '';
    const t = vestTicket({ side, qty, price, equity, tp, sl, maxLev: maxLev(), mmPct: mkt()?.mmPct ?? 0, feePct: S.feePct, leverage: S.tickLev });
    const sym = mkt()?.display ?? S.market;
    const px = (v: number) => (Number.isFinite(v) ? v.toFixed(d) : 'N/A');
    const sgn = (v: number) => (v >= 0 ? '+' : '') + usd(v);
    const lines = [
      `Vest · ${sym} · Market · ${side === 'long' ? 'LONG' : 'SHORT'}`,
      `Leverage: ${t.leverage}x`,
      `Amount (USD): ${t.amountUsd.toFixed(2)}  (= ${qf(t.units)} ${sym})`,
      `Slider: ${pc(t.pctOfPower, 1)} of trading power ${usd(t.tradingPower)}`,
      `TP/SL: on · TIF IOC · Reduce Only off`,
      `Take Profit: at price ${px(t.tp.price)} · in $ ${t.tp.usd.toFixed(2)} · in % ${(t.tp.pct * 100).toFixed(2)}`,
      `Stop Loss: at price ${px(t.sl.price)} · in $ ${t.sl.usd.toFixed(2)} · in % ${(t.sl.pct * 100).toFixed(2)}`,
    ];
    tickets.set(key, lines.join('\n'));
    return `<div class="vp-tk"><div class="vp-tk-h"><b class="${side === 'long' ? 'vp-up' : 'vp-dn'}">${esc(title)}</b><span class="vp-sp"></span><button data-act="copy" data-k="${esc(key)}" title="Copy these values">Copy</button></div>
      <div class="vp-tk-g">
        <span>Leverage</span><b>${t.leverage}x${t.overCap ? ' <span class="vp-dn">over the cap</span>' : ''}</b>
        <span>Amount (USD)</span><b>${t.amountUsd.toFixed(2)} <span class="vp-mut">⇅ ${qf(t.units)} ${esc(sym)}</span></b>
        <span>Slider</span><b>${pc(t.pctOfPower, 1)} <span class="vp-mut">of ${usd(t.tradingPower)} trading power</span></b>
        <span>Side</span><b class="${side === 'long' ? 'vp-up' : 'vp-dn'}">${side === 'long' ? 'Long / Buy' : 'Short / Sell'}</b>
        <span>Take Profit</span><b class="vp-up">${px(t.tp.price)} <span class="vp-mut">· ${sgn(t.tp.usd)} · ${(t.tp.pct * 100).toFixed(2)}%</span></b>
        <span>Stop Loss</span><b class="vp-dn">${px(t.sl.price)} <span class="vp-mut">· ${sgn(t.sl.usd)} · ${(t.sl.pct * 100).toFixed(2)}%</span></b>
        <span>TIF · Reduce Only</span><b>IOC · off</b>
        <span>Fee</span><b>${usd(t.fee)} / ${S.feePct}%</b>
        <span>Order Value</span><b>${usd(t.amountUsd)} <span class="vp-mut">· margin ${usd(t.margin)}</span></b>
        <span>Est. Liq. Price</span><b>${px(t.liq)}</b>
      </div></div>`;
  };

  const hedgeHtml = (d: number) => {
    const L = S.accts.find((a) => a.id === S.hedgeLong) ?? S.accts[0];
    const Sh = S.accts.find((a) => a.id === S.hedgeShort) ?? S.accts.find((a) => a.id !== L.id) ?? S.accts[0];
    const hp = vestHedgePlan({ long: L, short: Sh, price, leverage: S.hedgeLev, step: step(), maxLev: maxLev(), feePct: S.feePct, buffer: S.hedgeBuf });
    const pick = (k: string, v: string) => `<select data-g="${k}">${S.accts.map((a) => `<option value="${esc(a.id)}"${a.id === v ? ' selected' : ''}>${esc(a.name)}</option>`).join('')}</select>`;
    const px = (v: number) => (Number.isFinite(v) ? v.toFixed(d) : '—');
    const oc = (o: typeof hp.up, dir: string) => `<tr><td>${dir} ${pc(o.movePct, 2)} → ${px(o.price)}</td><td class="vp-up">${esc(o.winner)} ends ${usd(o.winnerEnd)} ${o.winnerPasses ? '<b>PASSES</b>' : '<span class="vp-dn">short of target</span>'}</td><td class="${o.loserRoom > 0 ? '' : 'vp-dn'}">${esc(o.loser)} ends ${usd(o.loserEnd)} · room ${usd(o.loserRoom)}</td></tr>`;
    return `<div class="vp-h">4 · HEDGE PAIR — one long, one short, each take-profit at the other's stop</div>
      <div class="vp-row"><span>Long on ${pick('hedgeLong', L.id)}</span><span>Short on ${pick('hedgeShort', Sh.id)}</span>
        <span title="Notional ÷ balance on each account. The video used 1× (fewer bad fills, a bigger move needed).">Leverage <input type="number" step="0.5" data-g="hedgeLev" value="${S.hedgeLev}" style="width:50px">×</span>
        <span title="$ the losing account must keep above its floor after the stop, for slippage">Keep above floor $ <input type="number" step="any" data-g="hedgeBuf" value="${S.hedgeBuf}" style="width:50px"></span>
        <span class="vp-mut">on ${esc(mkt()?.display ?? S.market)} (pick BTC above for 24/7)</span></div>
      ${hp.errors.length ? `<ul class="vp-msgs vp-err">${hp.errors.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>` : ''}
      ${hp.qty > 0 ? `<div class="vp-kpis">${kpi('Quantity (each account)', `<b>${qf(hp.qty)}</b>`)}${kpi('Notional each', usd(hp.notional))}${kpi(`${esc(L.name)} LONG · TP / SL`, `<span class="vp-up">${px(hp.longTp)}</span> / <span class="vp-dn">${px(hp.longSl)}</span>`)}${kpi(`${esc(Sh.name)} SHORT · TP / SL`, `<span class="vp-up">${px(hp.shortTp)}</span> / <span class="vp-dn">${px(hp.shortSl)}</span>`)}${kpi('Fees (both, round trip)', usd(hp.fees))}</div>
      <table class="vp-t"><thead><tr><th>If price moves</th><th>Winner</th><th>Loser</th></tr></thead><tbody>${oc(hp.up, 'Up')}${oc(hp.down, 'Down')}</tbody></table>
      <div class="vp-tks">${ticketHtml('hL', `${L.name} · LONG ticket`, 'long', hp.qty, L.balance, hp.longTp, hp.longSl, d)}${ticketHtml('hS', `${Sh.name} · SHORT ticket`, 'short', hp.qty, Sh.balance, hp.shortTp, hp.shortSl, d)}</div>` : ''}
      ${hp.warnings.length ? `<ul class="vp-msgs">${hp.warnings.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>` : ''}
      <div class="vp-note">${esc(VEST_HEDGE_CLAUSE)} Payouts on a funded account that came from a pair can be reviewed under that clause.</div>`;
  };

  const html = () => {
    const d = pxd(price);
    const a = S.accts.find((x) => x.id === S.active) ?? S.accts[0];
    const list = markets.length ? markets : [{ symbol: S.market, display: S.market } as VestMarket];
    const opts = (list.some((m) => m.symbol === S.market) ? list : [{ symbol: S.market, display: S.market } as VestMarket, ...list]).map((m) => `<option value="${esc(m.symbol)}"${m.symbol === S.market ? ' selected' : ''}>${esc(m.display)} · ${esc(m.symbol)}</option>`).join('');
    const age = loadedAt ? Math.round((Date.now() - loadedAt) / 1000) : NaN;
    const g = (f: string, v: number, w = 55, st = 'any', title = '') => `<input type="number" step="${st}" data-g="${f}" value="${v}" style="width:${w}px"${title ? ` title="${esc(title)}"` : ''}>`;
    let h = `<div class="vp-win">
      <div class="vp-top"><span class="vp-pill ${status ? '' : 'vp-live'}">${status ? esc(status) : `● LIVE · Vest ${esc(mkt()?.display ?? S.market)} ${price.toFixed(d)}`}</span>
        <span>Market <select data-g="market">${opts}</select></span><span>or type <input data-g="marketTyped" placeholder="gc, nq, btc…" style="width:80px"></span>
        <span>ATR TF <select data-g="tf">${TFS.map((t) => `<option value="${t}"${t === S.tf ? ' selected' : ''}>${lbl(t)}</option>`).join('')}</select></span>
        <span class="vp-mut">ATR(14) ${Number.isFinite(atr) ? atr.toFixed(d) : '—'} · Vest leverage cap ${maxLev() ? `${maxLev()}×` : '—'}${Number.isFinite(age) ? ` · ${age}s ago` : ''}</span>
        <span class="vp-sp"></span><label><input type="checkbox" data-g="sound"${S.sound ? ' checked' : ''}> sound</label><button data-act="reload" title="Reload Vest prices">↻</button></div>`;

    // 1 · Planner
    const pl = vestPlan({ acct: a, price, atr, stopAtr: S.stopAtr, rr: S.rr, side: S.side, ...common() });
    const rs = S.useSim ? simRs() : [];
    const od = vestPassOdds({ acct: rollDay(a), rs, winRate: S.winRate, rr: S.rr, divisor: S.divisor });
    h += `<div class="vp-h">1 · PASS PLANNER — ${esc(a.name)}
        <button data-act="side" data-v="long" class="${S.side === 'long' ? 'on' : ''}">Long</button><button data-act="side" data-v="short" class="${S.side === 'short' ? 'on' : ''}">Short</button></div>
      <div class="vp-row"><span>Stop × ATR ${g('stopAtr', S.stopAtr, 50, '0.1')}</span><span>Reward : risk ${g('rr', S.rr, 50, '0.1')}</span>
        <span title="Risk per trade = room to the floor ÷ N. Bigger N = smaller risk, more losses survived.">Room ÷ N ${g('divisor', S.divisor, 45, '1')}</span>
        <span>Fee % / side ${g('feePct', S.feePct, 55, '0.001')}</span><span title="0 = automatic from the price">Qty step ${g('step', S.step, 65)}</span>
        <span title="The leverage you set on Vest's ticket. 0 = the lowest whole number that fits the order (Vest's cap for this asset: ${maxLev() || '—'}×).">Ticket leverage ${g('tickLev', S.tickLev, 45, '1')}×</span></div>`;
    if (pl.error) h += `<div class="vp-err">${esc(pl.error)}</div>`;
    else {
      h += `<div class="vp-kpis">
        ${kpi('Risk this trade', `${usd(pl.lossAtStop)} <span class="vp-mut">(budget ${usd(pl.risk)})</span>`)}
        ${kpi('Quantity', `<b>${qf(pl.qty)}</b> ${esc(mkt()?.display ?? '')}`)}
        ${kpi('Entry ≈', price.toFixed(d))}
        ${kpi('Stop', pl.stop.toFixed(d), 'vp-dn')}
        ${kpi('Target', pl.target.toFixed(d), 'vp-up')}
        ${kpi('Win at target', usd(pl.winAtTarget), 'vp-up')}
        ${kpi('Notional · leverage', `${usd(pl.notional)} · ${pl.leverage.toFixed(1)}×${pl.levCapped ? ' <span class="vp-dn">capped</span>' : ''}`)}
        ${kpi('Floor breached at', Number.isFinite(pl.breachPrice) ? pl.breachPrice.toFixed(d) : '—', 'vp-dn')}
        ${kpi('Wins to target', Number.isFinite(pl.winsToTarget) ? String(pl.winsToTarget) : '—')}
        ${kpi('Losses in a row survived', String(pl.lossesToFail))}
      </div>
      <div class="vp-tks">${ticketHtml('plan', `${a.name} · ${S.side === 'long' ? 'LONG' : 'SHORT'} ticket`, S.side, pl.qty, pl.equity, pl.target, pl.stop, d)}</div>`;
    }
    h += `<div class="vp-row"><span>Pass odds from ${od.source === 'sim' ? `your <b>${od.n}</b> closed Sim trades` : '<b>the win-rate model</b>'}</span>
        <label><input type="checkbox" data-g="useSim"${S.useSim ? ' checked' : ''}> use Sim trades (10+ needed)</label>
        ${od.source === 'model' ? `<span>Win rate % ${g('winRatePct', Math.round(S.winRate * 100), 50, '1')}</span>` : ''}</div>
      <div class="vp-kpis">${kpi('Pass', pc(od.pass, 1), od.pass >= 0.5 ? 'vp-up' : 'vp-dn')}${kpi('Fail (floor hit)', pc(od.fail, 1), od.fail > 0.3 ? 'vp-dn' : '')}${kpi('Unfinished in 200 trades', pc(od.unfinished, 1))}${kpi('Median trades to pass', Number.isFinite(od.medTrades) ? String(od.medTrades) : '—')}${kpi('Expectancy', `${od.expectancyR.toFixed(2)} R`, od.expectancyR > 0 ? 'vp-up' : 'vp-dn')}</div>
      ${od.expectancyR <= 0 ? '<div class="vp-err">The expectancy is zero or negative: no sizing rule makes this pass more often than it fails. Improve the strategy first.</div>' : ''}`;

    // 2 · Guard
    h += `<div class="vp-h">2 · LIVE RULE GUARD ${S.accts.length < 6 ? '<button data-act="add">+ Account</button>' : ''}</div>
      <div class="vp-row"><span title="New York time, today, e.g. 08:30, 14:00">News times (NY) <input data-g="news" value="${esc(S.news)}" placeholder="08:30, 14:00" style="width:110px"></span>
        <span>± min ${g('newsMin', S.newsMin, 45, '1')}</span>
        <label><input type="checkbox" data-g="newsBlock"${S.newsBlock ? ' checked' : ''}> block new trades in the window</label>
        <label title="While the selected account is locked, breached or passed, Sim trades refuses new sims."><input type="checkbox" data-g="linkSim"${S.linkSim ? ' checked' : ''}> also block Sim trades (selected account)</label></div>
      ${S.accts.map(accRow).join('')}`;

    // 3 · All accounts, same side
    const rows = vestTwinPlan(S.accts, { side: S.side, price, atr, stopAtr: S.stopAtr, rr: S.rr }, common(), guardOpts());
    h += `<div class="vp-h">3 · ONE SIGNAL, ALL ACCOUNTS — same side: <b class="${S.side === 'long' ? 'vp-up' : 'vp-dn'}">${S.side === 'long' ? 'LONG' : 'SHORT'}</b> at ${Number.isFinite(price) ? price.toFixed(d) : '—'} · stop ${Number.isFinite(pl.stop) && pl.stopDist > 0 ? pl.stop.toFixed(d) : '—'} · target ${Number.isFinite(pl.target) && pl.stopDist > 0 ? pl.target.toFixed(d) : '—'}</div>
      <table class="vp-t"><thead><tr><th>Account</th><th>Side</th><th>Qty</th><th>$ at stop</th><th>$ at target</th><th>Room after a stop</th><th></th></tr></thead><tbody>
      ${rows.map((r) => `<tr class="${r.blocked ? 'vp-blk' : ''}"><td>${esc(r.name)}</td><td class="${r.side === 'long' ? 'vp-up' : 'vp-dn'}">${r.side === 'long' ? 'Long' : 'Short'}</td><td><b>${r.blocked ? '—' : qf(r.qty)}</b></td><td class="vp-dn">${r.blocked ? '—' : usd(-r.lossAtStop)}</td><td class="vp-up">${r.blocked ? '—' : usd(r.winAtTarget)}</td><td>${usd(r.roomAfterStop)}</td><td class="vp-mut">${r.note ? esc(r.note) : ''}</td></tr>`).join('')}
      </tbody></table>
      <div class="vp-note">Every account takes the same side, sized to its own room (Vest allows trading across your own accounts; each keeps its own rules and drawdown).</div>
${hedgeHtml(d)}
      <div class="vp-note">Rules modelled: Vest Capital 1-Step (target 5–20 %, static drawdown 6–8 % checked on equity in real time) and Instant (no target). Enter your balances from Vest yourself: this window cannot see or trade your Vest account. Odds come from past or modelled results and are no promise. Not financial advice.</div>
    </div>`;
    return h;
  };

  const render = () => {
    for (const b of bodies) b.innerHTML = html();
    // Sound + voice once when an account's state gets worse (or passes).
    for (const a of S.accts) {
      const lv = vestGuard({ acct: a, price, newRisk: 0, ...guardOpts() }).level;
      const prev = levels.get(a.id);
      if (prev && prev !== lv && S.sound && (lv === 'danger' || lv === 'breached' || lv === 'locked' || lv === 'passed')) {
        simCue(lv === 'passed' ? 'win' : 'warn', { sound: true, voice: true, vol: 0.7 }, `${a.name}: ${LEVEL_TXT[lv].toLowerCase()}`);
      }
      levels.set(a.id, lv);
    }
  };

  const setAcct = (id: string, f: string, raw: string) => {
    S.accts = S.accts.map((a) => {
      if (a.id !== id) return a;
      const v = Number(raw);
      const ok = raw.trim() !== '' && Number.isFinite(v);
      const n: VestAcct = { ...a };
      if (f === 'name') n.name = raw.slice(0, 40) || a.name;
      else if (f === 'type') {
        n.type = raw === 'instant' ? 'instant' : '1-step';
        n.ddPct = n.type === 'instant' ? 2 : 6;
      } else if (f === 'size' && ok) {
        n.size = v;
        n.balance = v;
        n.dayStart = v;
        n.pos = undefined;
      } else if (f === 'targetPct' && ok) n.targetPct = v;
      else if (f === 'ddPct' && ok) n.ddPct = Math.max(0.1, Math.min(50, v));
      else if (f === 'balance' && ok) n.balance = v;
      else if (f === 'softDailyPct') n.softDailyPct = ok ? Math.max(0, v) : 0;
      else if (f === 'dayGoalPct') n.dayGoalPct = ok ? Math.max(0, v) : 0;
      else if (f === 'funded') n.funded = raw === 'true';
      else if (f === 'posSide') n.pos = raw === 'long' || raw === 'short' ? { side: raw, qty: a.pos?.qty ?? 0, entry: a.pos?.entry ?? (Number.isFinite(price) ? price : 0) } : undefined;
      else if (f === 'posQty' && n.pos) n.pos = { ...n.pos, qty: ok ? Math.max(0, v) : 0 };
      else if (f === 'posEntry' && n.pos && ok) n.pos = { ...n.pos, entry: v };
      return rollDay(n);
    });
  };

  const onChange = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    if (el.dataset.log !== undefined) return;
    const aId = el.dataset.a;
    const f = el.dataset.f;
    if (aId && f) setAcct(aId, f, el instanceof HTMLInputElement && el.type === 'checkbox' ? String(el.checked) : el.value);
    const gk = el.dataset.g;
    if (gk) {
      const v = Number(el.value);
      const chk = (el as HTMLInputElement).checked;
      if (gk === 'market') S.market = el.value;
      else if (gk === 'marketTyped' && el.value.trim()) S.market = vestSymbol(el.value);
      else if (gk === 'tf') S.tf = TFS.includes(v) ? v : S.tf;
      else if (gk === 'stopAtr' && v > 0) S.stopAtr = v;
      else if (gk === 'rr' && v > 0) S.rr = v;
      else if (gk === 'divisor' && v > 0) S.divisor = Math.max(3, Math.min(15, Math.round(v)));
      else if (gk === 'feePct' && v >= 0) S.feePct = v;
      else if (gk === 'step' && v >= 0) S.step = v;
      else if (gk === 'winRatePct' && v >= 0 && v <= 100) S.winRate = v / 100;
      else if (gk === 'useSim') S.useSim = chk;
      else if (gk === 'news') S.news = el.value.slice(0, 200);
      else if (gk === 'newsMin' && v >= 0) S.newsMin = Math.min(240, v);
      else if (gk === 'newsBlock') S.newsBlock = chk;
      else if (gk === 'linkSim') S.linkSim = chk;
      else if (gk === 'sound') S.sound = chk;
      else if (gk === 'hedgeLong') S.hedgeLong = el.value;
      else if (gk === 'hedgeShort') S.hedgeShort = el.value;
      else if (gk === 'hedgeLev' && v > 0) S.hedgeLev = Math.min(100, v);
      else if (gk === 'hedgeBuf' && v >= 0) S.hedgeBuf = v;
      else if (gk === 'tickLev' && v >= 0) S.tickLev = Math.round(v);
      if (gk === 'market' || gk === 'marketTyped' || gk === 'tf') {
        price = NaN;
        atr = NaN;
        status = 'Loading Vest…';
        save();
        render();
        void reload();
        return;
      }
    }
    if (el.dataset.act === 'active') S.active = el.value;
    save();
    render();
  };

  const onClick = (e: Event) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
    if (!b || b.tagName === 'INPUT') return;
    const act = b.dataset.act;
    if (act === 'reload') return void reload();
    if (act === 'copy') {
      const txt = tickets.get(b.dataset.k ?? '');
      if (txt) void navigator.clipboard?.writeText(txt).then(() => (b.textContent = 'Copied'), () => (b.textContent = 'Copy failed'));
      return;
    }
    if (act === 'side') S.side = b.dataset.v === 'short' ? 'short' : 'long';
    else if (act === 'add' && S.accts.length < 6) {
      let i = S.accts.length + 1;
      while (S.accts.some((a) => a.id === `x${i}`)) i++;
      S.accts.push(newVestAcct(`x${i}`, `Account ${S.accts.length + 1}`));
    } else if (act === 'del' && S.accts.length > 1) {
      S.accts = S.accts.filter((a) => a.id !== b.dataset.a);
      if (!S.accts.some((a) => a.id === S.active)) S.active = S.accts[0].id;
    } else if (act === 'log') {
      const id = b.dataset.a ?? '';
      const inp = b.closest('.vp-acc')?.querySelector<HTMLInputElement>('[data-log]');
      const v = Number(inp?.value);
      if (!inp || inp.value.trim() === '' || !Number.isFinite(v)) return;
      S.accts = S.accts.map((a) => (a.id === id ? { ...rollDay(a), balance: a.balance + v, pos: undefined } : a));
    } else return;
    save();
    render();
  };

  const st = document.createElement('style');
  st.textContent = `.vp-win{display:flex;flex-direction:column;gap:7px;font-size:12px;padding:8px;min-width:0}
.vp-top,.vp-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.vp-sp{flex:1}
.vp-pill{padding:3px 10px;border-radius:999px;border:1px solid rgba(255,255,255,.15);font-weight:700}
.vp-live{border-color:#26a69a;color:#26a69a}
.vp-h{font-weight:700;font-size:11.5px;letter-spacing:.4px;color:#f5b301;display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:4px}
.vp-h button.on{border-color:#f5b301;color:#f5b301}
.vp-kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:4px}
.vp-kpi{padding:5px 7px;border-radius:8px;background:rgba(255,255,255,.04)}
.vp-kl{font-size:10px;color:var(--muted,#8a93a6)}.vp-kv{font-weight:700;font-size:12.5px}
.vp-acc{border:1px solid rgba(255,255,255,.08);border-radius:10px;padding:7px;display:flex;flex-direction:column;gap:5px}
.vp-acc-h{display:flex;gap:8px;align-items:center}
.vp-watch{border-color:rgba(245,179,1,.45)}.vp-danger,.vp-breached{border-color:rgba(239,83,80,.6)}.vp-locked{border-color:rgba(138,147,166,.6)}.vp-passed{border-color:rgba(38,166,154,.7)}
.vp-p-good,.vp-p-passed{color:#26a69a;border-color:#26a69a}.vp-p-watch{color:#f5b301;border-color:#f5b301}.vp-p-danger,.vp-p-breached{color:#ef5350;border-color:#ef5350}.vp-p-locked{color:#8a93a6}
.vp-bar{height:6px;border-radius:3px;background:rgba(239,83,80,.25);overflow:hidden}.vp-bar i{display:block;height:100%;background:linear-gradient(90deg,#f5b301,#26a69a);transition:width .4s}
.vp-msgs{margin:0;padding-left:16px;font-size:11px}
.vp-t{width:100%;border-collapse:collapse;font-size:11px}.vp-t th{text-align:left;color:var(--muted,#8a93a6);font-weight:600;padding:3px 5px;border-bottom:1px solid rgba(255,255,255,.08)}.vp-t td{padding:3px 5px;border-bottom:1px solid rgba(255,255,255,.04)}
.vp-blk{opacity:.6}
.vp-tks{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:6px}
.vp-tk{border:1px solid rgba(255,255,255,.1);border-radius:10px;padding:7px;background:rgba(255,255,255,.025)}
.vp-tk-h{display:flex;align-items:center;gap:6px;margin-bottom:4px}
.vp-tk-g{display:grid;grid-template-columns:auto 1fr;gap:2px 10px;font-size:11.5px}.vp-tk-g>span{color:var(--muted,#8a93a6)}
.vp-up{color:#26a69a}.vp-dn{color:#ef5350}.vp-mut{color:var(--muted,#8a93a6)}.vp-err{color:#ef5350}.vp-note{font-size:10.5px;color:var(--muted,#8a93a6)}
.vp-win input,.vp-win select{max-width:100%}
@media (max-width:600px){.vp-kpis{grid-template-columns:repeat(2,1fr)}.vp-t{display:block;overflow-x:auto}}`;
  document.head.append(st);

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'vest-pass',
        title: 'Vest Pass — evaluation planner · rule guard · 2 accounts (live Vest prices)',
        build: (body: HTMLElement) => {
          bodies.add(body);
          body.addEventListener('change', onChange);
          body.addEventListener('click', onClick);
          render();
          if (!loadedAt) void reload();
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onChange);
            body.removeEventListener('click', onClick);
          };
        },
      },
    }),
  );
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'vest-pass' } }));
  document.addEventListener('trademax:vest-pass-open', open);
  // Live: Vest candles every 15 s while open; no re-render while you are typing in the window.
  setInterval(() => {
    if (!bodies.size) return;
    const ae = document.activeElement;
    const typing = !!ae && [...bodies].some((b) => b.contains(ae)) && (ae.tagName === 'INPUT' || ae.tagName === 'SELECT');
    if (!typing) void reload();
  }, 15_000);
  // Sim trades closed a trade (another window / the server sync): refresh the odds.
  window.addEventListener('storage', (e) => {
    if (e.key === SIM_KEY && bodies.size) render();
  });
  window.addEventListener('trademax:state', (e) => {
    const keys = (e as CustomEvent<{ keys?: string[] }>).detail?.keys ?? [];
    if (keys.includes(VEST_PASS_KEY)) {
      S = load();
      render();
    } else if (keys.includes(SIM_KEY) && bodies.size) render();
  });

  // Ribbon: Trade tab.
  const ensure = () => {
    const pane = document.querySelector<HTMLElement>('[data-rpane="tradeR"]');
    if (!pane || document.querySelector('[data-vp-btn]')) return;
    const g = document.createElement('div');
    g.className = 'rgroup';
    g.innerHTML = `<div class="rrow"><button class="rbig" data-vp-btn title="Vest Pass: plan a Vest Capital evaluation on live Vest prices — safe risk per trade, pass odds from your Sim trades, a live drawdown guard and one signal sized for all your accounts (same side). Planning only."><span>🎯</span>Vest Pass</button></div><div class="rcap">Vest eval</div>`;
    g.querySelector('[data-vp-btn]')!.addEventListener('click', open);
    pane.append(g);
  };
  ensure();
  const pane = document.querySelector<HTMLElement>('[data-rpane="tradeR"]');
  if (pane) new MutationObserver(ensure).observe(pane, { childList: true });
}
