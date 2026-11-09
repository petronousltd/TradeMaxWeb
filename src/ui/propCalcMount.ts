/**
 * 🏦 Prop calc — "Drawdown ÷ 7" prop-firm risk sizer (Trade ribbon → Trade manager (paper), and Indicators → Trade
 * manager): before every trade, risk = remaining drawdown ÷ 7 (math in src/exec/propCalc.ts).
 *  - Account: size, max loss, trailing intraday / end-of-day / static, the trailing lock, divisor 3–15.
 *  - Balance from the trade log (peak, floor and remaining are recomputed after every trade) or typed in.
 *  - Instrument from the chart (point value for futures, commission, micro contract), stop in points / ticks / price /
 *    ATR × k; contracts, actual risk, the target at R, what the next trade risks after a loss, losses until the
 *    budget is below one contract; warnings (below 1 contract → micro suggestion, under 25 % room, daily limit).
 *  - Cash-stack bar (green = remaining, dashed = max, red line = the floor), the straight-loss ladder, the trade log
 *    (CSV export) and a Monte-Carlo of ÷N vs a fixed $ risk. Nothing is traded.
 *
 * Usage (main.ts, after mountTradeCalc, before mountRibbonDropdowns): mountPropCalc({ app });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { futuresPointValue, futuresRoot, futuresTick } from '../feeds/futuresSpecs';
import { DrawdownType, LogTrade, lossLadder, MICRO_OF, PROP_CALC_NOTE, propSize, replayLog, simulate } from '../exec/propCalc';

const KEY = 'trademax.propCalc.v1';
type StopMode = 'points' | 'ticks' | 'price' | 'atr';
interface State {
  startBalance: number;
  maxDD: number;
  type: DrawdownType;
  lock: boolean;
  divisor: number;
  /** Balance / peak from the trade log (when it has trades) instead of typed in. */
  useLog: boolean;
  balance: number;
  peak: number;
  autoInst: boolean;
  pointValue: number;
  tick: number;
  commission: number;
  stopMode: StopMode;
  stop: number;
  atrK: number;
  dailyLimit: number;
  todayPnl: number;
  rewardR: number;
  log: LogTrade[];
  sim: { trades: number; sims: number; winPct: number; rewardR: number; fixedRisk: number };
}
const PRESETS: Array<[number, number]> = [
  [25_000, 1_500],
  [50_000, 2_000],
  [100_000, 3_000],
  [150_000, 4_500],
];
const DEFAULTS: State = {
  startBalance: 50_000,
  maxDD: 2_000,
  type: 'trailing-intraday',
  lock: true,
  divisor: 7,
  useLog: true,
  balance: 50_000,
  peak: 50_000,
  autoInst: true,
  pointValue: 2,
  tick: 0.25,
  commission: 1.24,
  stopMode: 'points',
  stop: 18,
  atrK: 1.5,
  dailyLimit: 0,
  todayPnl: 0,
  rewardR: 2,
  log: [],
  sim: { trades: 60, sims: 2000, winPct: 45, rewardR: 1.5, fixedRisk: 0 },
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const usd = (v: number) => `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const num = (v: string, d: number) => {
  const x = Number(v);
  return v.trim() !== '' && Number.isFinite(x) ? x : d;
};

export function mountPropCalc(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  const s: State = (() => {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<State>;
      return { ...DEFAULTS, ...v, sim: { ...DEFAULTS.sim, ...(v.sim ?? {}) }, log: Array.isArray(v.log) ? v.log.filter((x) => Number.isFinite(x?.pnl)) : [] };
    } catch {
      return { ...DEFAULTS, log: [] };
    }
  })();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(s));
    } catch {
      /* storage unavailable */
    }
  };
  const bodies = new Set<HTMLElement>();
  let simOut = '';

  // ── Chart context ──
  const symbol = () => app.feed?.symbol ?? (document.getElementById('symbol') as HTMLInputElement | null)?.value ?? '';
  const bars = (): FootprintBar[] => (app.fp?.bars ?? []) as FootprintBar[];
  const lastPrice = () => app.lastTrade?.price ?? bars()[bars().length - 1]?.close;
  const atr = (): number => {
    const b = bars().slice(-15);
    if (b.length < 15) return NaN;
    let sum = 0;
    for (let i = 1; i < b.length; i++) sum += Math.max(b[i].high - b[i].low, Math.abs(b[i].high - b[i - 1].close), Math.abs(b[i].low - b[i - 1].close));
    return sum / (b.length - 1);
  };
  const inst = () => {
    const sym = symbol();
    const root = futuresRoot(sym);
    const pv = s.autoInst ? (futuresPointValue(sym) ?? s.pointValue) : s.pointValue;
    const tk = s.autoInst ? (futuresTick(sym) ?? s.tick) : s.tick;
    return { sym, root, pv, tk, micro: root ? MICRO_OF[root] : undefined };
  };
  const stopPoints = (tk: number): number => {
    if (s.stopMode === 'points') return s.stop;
    if (s.stopMode === 'ticks') return s.stop * tk;
    if (s.stopMode === 'price') {
      const lp = lastPrice();
      return lp !== undefined ? Math.abs(lp - s.stop) : NaN;
    }
    return atr() * s.atrK;
  };

  // ── Render ──
  const field = (label: string, html: string, title = '') => `<label class="pc-f"${title ? ` title="${esc(title)}"` : ''}><span>${label}</span>${html}</label>`;
  const inp = (k: string, v: number, step = 'any', extra = '') => `<input data-k="${k}" type="number" step="${step}" value="${v}"${extra}>`;

  const render = () => {
    const I = inst();
    const rows = replayLog(s, s.log);
    const lastRow = rows[rows.length - 1];
    const fromLog = s.useLog && rows.length > 0;
    const balance = fromLog ? lastRow.balance : s.balance;
    const peak = fromLog ? lastRow.peak : Math.max(s.peak, s.balance);
    const sp = stopPoints(I.tk);
    const r = propSize({ ...s, balance, peak, stopPoints: Number.isFinite(sp) ? sp : 0, pointValue: I.pv, commission: s.commission, dailyLimit: s.dailyLimit, todayPnl: s.todayPnl, rewardR: s.rewardR });
    const n = Math.max(3, Math.min(15, Math.round(s.divisor)));
    const fill = Math.max(0, Math.min(1, r.remaining / Math.max(1, s.maxDD)));
    const microTip = r.contracts === 0 && I.micro ? ` Try the micro: <b>${esc(I.micro)}</b> (1/10 the size).` : '';
    const ladder = lossLadder(Math.max(0, r.remaining), n, 7);
    const logRows = rows.slice(-12);
    const html = `<div class="pc">
      <div class="pc-cols">
        <div class="pc-form">
          <div class="pc-h">Account</div>
          ${field('Preset', `<select data-k="preset"><option value="">—</option>${PRESETS.map(([a, d]) => `<option value="${a}:${d}">${a / 1000}k · ${usd(d)} max loss</option>`).join('')}</select>`)}
          ${field('Account size $', inp('startBalance', s.startBalance, '1000'))}
          ${field('Max loss (drawdown) $', inp('maxDD', s.maxDD, '100'))}
          ${field('Drawdown type', `<select data-k="type"><option value="trailing-intraday"${s.type === 'trailing-intraday' ? ' selected' : ''}>Trailing (intraday)</option><option value="trailing-eod"${s.type === 'trailing-eod' ? ' selected' : ''}>Trailing (end of day)</option><option value="static"${s.type === 'static' ? ' selected' : ''}>Static</option></select>`)}
          ${field('Trailing lock', `<input data-k="lock" type="checkbox"${s.lock ? ' checked' : ''}>`, 'The limit stops trailing once it reaches the starting balance (the usual prop rule).')}
          ${field('Divide by', inp('divisor', s.divisor, '1', ' min="3" max="15"'))}
          <div class="pc-h">Balance</div>
          ${field('From the trade log', `<input data-k="useLog" type="checkbox"${s.useLog ? ' checked' : ''}>`)}
          ${fromLog ? `<div class="pc-muted">Balance ${usd(balance)} · peak ${usd(peak)} (from ${rows.length} logged trades)</div>` : `${field('Current balance $', inp('balance', s.balance, '50'))}${field('Peak balance $', inp('peak', s.peak, '50'), 'Highest balance so far (the trailing limit follows it).')}`}
          <div class="pc-h">Trade</div>
          ${field('Instrument from chart', `<input data-k="autoInst" type="checkbox"${s.autoInst ? ' checked' : ''}>`)}
          <div class="pc-muted">${esc(I.sym || '—')}${I.root ? ` · ${esc(I.root)} · $${I.pv}/point · tick ${I.tk}` : s.autoInst ? ' · not a known future: set $/point below' : ''}</div>
          ${s.autoInst && I.root ? '' : `${field('$ per point / contract', inp('pointValue', s.pointValue))}${field('Tick size', inp('tick', s.tick))}`}
          ${field('Commission (round turn) $', inp('commission', s.commission, '0.01'))}
          ${field('Stop', `<select data-k="stopMode"><option value="points"${s.stopMode === 'points' ? ' selected' : ''}>points</option><option value="ticks"${s.stopMode === 'ticks' ? ' selected' : ''}>ticks</option><option value="price"${s.stopMode === 'price' ? ' selected' : ''}>price level</option><option value="atr"${s.stopMode === 'atr' ? ' selected' : ''}>ATR(14) × k</option></select>${s.stopMode === 'atr' ? inp('atrK', s.atrK, '0.1') : inp('stop', s.stop)}`)}
          ${field('Daily loss limit $ (0 = off)', inp('dailyLimit', s.dailyLimit, '50'))}
          ${s.dailyLimit > 0 ? field("Today's P&L $", inp('todayPnl', s.todayPnl, '10')) : ''}
          ${field('Target (R)', inp('rewardR', s.rewardR, '0.5'))}
        </div>
        <div class="pc-out">
          <div class="pc-stack" title="Green = remaining drawdown · dashed = max drawdown · red = the max-loss floor">
            <div class="pc-max"><div class="pc-cash" style="height:${(fill * 100).toFixed(1)}%"></div></div>
            <div class="pc-floor"></div>
            <div class="pc-stack-l">${usd(Math.max(0, r.remaining))}<br><span>of ${usd(s.maxDD)}</span></div>
          </div>
          <div class="pc-big">${usd(Math.max(0, r.remaining))} ÷ ${n} = <b>${usd(r.budget)}</b><div class="pc-muted">risk on the next trade</div></div>
          <table class="pc-t">
            <tr><td>Floor (max-loss level)</td><td>${usd(r.floor)}</td></tr>
            <tr><td>Stop</td><td>${Number.isFinite(sp) ? `${+sp.toFixed(4)} pts (${usd(r.perContract)} / contract incl. fees)` : '<span class="pc-muted">needs chart bars / a price</span>'}</td></tr>
            <tr><td>Contracts</td><td><b class="${r.contracts ? 'pc-g' : 'pc-r'}">${r.contracts}</b>${I.root ? ` ${esc(I.root)}` : ''} · actual risk ${usd(r.actualRisk)}</td></tr>
            <tr><td>Target ${s.rewardR}R</td><td class="pc-g">+${usd(Math.max(0, r.targetProfit))}</td></tr>
            <tr><td>Next if this loses</td><td>${usd(r.nextRemaining)} → ${usd(r.nextBudget)}</td></tr>
            <tr><td>Losses to the minimum</td><td>${r.perContract > 0 && r.contracts > 0 ? `${r.lossesToMin} straight losses until the budget is below 1 contract` : '—'}</td></tr>
          </table>
          ${r.warnings.map((w) => `<div class="pc-warn">⚠ ${esc(w)}${w.includes('below 1 contract') ? microTip : ''}</div>`).join('')}
          <details class="pc-d"><summary>Straight-loss ladder</summary><table class="pc-t">${ladder.map((l) => `<tr><td>${l.losses} loss${l.losses === 1 ? '' : 'es'}</td><td>${usd(l.remaining)}</td><td>→ risk ${usd(l.risk)}</td></tr>`).join('')}</table><div class="pc-muted">After 7 straight losses about ${Math.round(Math.pow((n - 1) / n, 7) * 100)} % of the room is left — a flat ${usd(Math.max(0, r.remaining) / n)} per trade would have used it all.</div></details>
        </div>
      </div>
      <div class="pc-h">Trade log</div>
      <div class="pc-row"><input data-k="logPnl" type="number" step="any" placeholder="P&L of a closed trade, e.g. -285 or 600"><button data-a="add">Add</button><button data-a="undo"${s.log.length ? '' : ' disabled'}>Undo</button><button data-a="clear"${s.log.length ? '' : ' disabled'}>Clear</button><button data-a="csv"${s.log.length ? '' : ' disabled'}>CSV</button></div>
      ${logRows.length ? `<table class="pc-t pc-log"><tr><th>#</th><th>P&L</th><th>Balance</th><th>Floor</th><th>Room</th><th>Next risk</th></tr>${logRows.map((x, i) => `<tr${x.breached ? ' class="pc-r"' : ''}><td>${rows.length - logRows.length + i + 1}</td><td class="${x.pnl >= 0 ? 'pc-g' : 'pc-r'}">${usd(x.pnl)}</td><td>${usd(x.balance)}</td><td>${usd(x.floor)}</td><td>${usd(x.remaining)}</td><td>${x.breached ? 'breached' : usd(x.nextRisk)}</td></tr>`).join('')}</table>` : '<div class="pc-muted">No trades logged. Add each closed trade to track the trailing limit and the next risk.</div>'}
      <details class="pc-d"><summary>Simulation: ÷${n} vs a fixed $ risk</summary>
        <div class="pc-row">${field('Trades', inp('sim.trades', s.sim.trades, '10'))}${field('Runs', inp('sim.sims', s.sim.sims, '500'))}${field('Win rate %', inp('sim.winPct', s.sim.winPct, '1'))}${field('Win = R', inp('sim.rewardR', s.sim.rewardR, '0.1'))}${field('Fixed risk $ (0 = max ÷ N)', inp('sim.fixedRisk', s.sim.fixedRisk, '10'))}<button data-a="sim">Run</button></div>
        ${simOut}
      </details>
      <div class="pc-note">${esc(PROP_CALC_NOTE)}</div>
    </div>`;
    for (const b of bodies) {
      const open = Array.from(b.querySelectorAll<HTMLDetailsElement>('details')).map((d) => d.open);
      b.innerHTML = html;
      b.querySelectorAll<HTMLDetailsElement>('details').forEach((d, i) => (d.open = open[i] ?? false));
    }
  };

  const runSim = () => {
    const res = simulate({ ...s, trades: Math.max(1, Math.round(s.sim.trades)), sims: Math.max(50, Math.min(20_000, Math.round(s.sim.sims))), winRate: Math.max(0, Math.min(1, s.sim.winPct / 100)), rewardR: Math.max(0.1, s.sim.rewardR), fixedRisk: Math.max(0, s.sim.fixedRisk), seed: 12345 });
    const pct = (x: number) => `${(x * 100).toFixed(1)} %`;
    const ev = (s.sim.winPct / 100) * s.sim.rewardR - (1 - s.sim.winPct / 100);
    simOut = `<table class="pc-t"><tr><th></th><th>÷${Math.round(s.divisor)}</th><th>Fixed ${usd(res.fixedRisk)}</th></tr>
      <tr><td>Hit the max-loss limit</td><td>${pct(res.divided.ruin)}</td><td>${pct(res.fixed.ruin)}</td></tr>
      <tr><td>Median room left</td><td>${usd(res.divided.medianRemaining)}</td><td>${usd(res.fixed.medianRemaining)}</td></tr>
      <tr><td>Median ending balance</td><td>${usd(res.divided.medianBalance)}</td><td>${usd(res.fixed.medianBalance)}</td></tr></table>
      <div class="pc-muted">Same win / loss sequences for both. Expectancy per trade: ${ev >= 0 ? '+' : ''}${ev.toFixed(2)}R${ev < 0 ? ' — negative: sizing only slows the loss' : ''}.</div>`;
  };

  // Fields commit on change (blur / Enter / select), so typing is never interrupted by a re-render.
  const onChange = (e: Event) => {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    const k = t.dataset.k;
    if (!k || k === 'logPnl') return;
    const v = t.value;
    const chk = (t as HTMLInputElement).checked;
    if (k === 'preset') {
      if (!v) return;
      const [a, d] = v.split(':').map(Number);
      s.startBalance = a;
      s.maxDD = d;
      s.balance = a;
      s.peak = a;
    } else if (k.startsWith('sim.')) (s.sim as Record<string, number>)[k.slice(4)] = num(v, (DEFAULTS.sim as Record<string, number>)[k.slice(4)]);
    else if (k === 'type') s.type = v as DrawdownType;
    else if (k === 'stopMode') s.stopMode = v as StopMode;
    else if (k === 'lock' || k === 'useLog' || k === 'autoInst') s[k] = chk;
    else if (k in s) (s as unknown as Record<string, number>)[k] = num(v, (DEFAULTS as unknown as Record<string, number>)[k]);
    save();
    render();
  };

  const onClick = (e: Event) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>('[data-a]')?.dataset.a;
    if (!a) return;
    const body = (e.target as HTMLElement).closest('.pc');
    if (a === 'add') {
      const el = body?.querySelector<HTMLInputElement>('[data-k="logPnl"]');
      const v = Number(el?.value);
      if (!el || el.value.trim() === '' || !Number.isFinite(v)) return;
      s.log.push({ pnl: v, t: Date.now() });
      s.useLog = true;
    } else if (a === 'undo') s.log.pop();
    else if (a === 'clear') {
      if (!confirm(`Clear all ${s.log.length} logged trades?`)) return;
      s.log = [];
    } else if (a === 'csv') {
      const rows = replayLog(s, s.log);
      const csv = ['n,time,pnl,balance,peak,floor,remaining,next_risk,breached', ...rows.map((x, i) => [i + 1, new Date(s.log[i].t ?? 0).toISOString(), x.pnl, x.balance.toFixed(2), x.peak.toFixed(2), x.floor.toFixed(2), x.remaining.toFixed(2), x.nextRisk.toFixed(2), x.breached].join(','))].join('\n');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
      link.download = `prop-calc-log-${new Date().toISOString().slice(0, 10)}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 5000);
      return;
    } else if (a === 'sim') runSim();
    else return;
    save();
    render();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && (e.target as HTMLElement).dataset.k === 'logPnl') {
      e.preventDefault();
      (e.target as HTMLElement).closest('.pc')?.querySelector<HTMLButtonElement>('[data-a="add"]')?.click();
    }
  };

  if (!document.getElementById('pc-style')) {
    const st = document.createElement('style');
    st.id = 'pc-style';
    st.textContent = `
.pc{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.pc-cols{display:flex;gap:12px;flex-wrap:wrap}
.pc-form{flex:1 1 230px;display:flex;flex-direction:column;gap:3px;min-width:0}
.pc-out{flex:1 1 260px;display:flex;flex-direction:column;gap:6px;min-width:0}
.pc-h{color:var(--accent,#f2b705);font-weight:600;margin-top:6px}
.pc-f{display:flex;justify-content:space-between;align-items:center;gap:6px}
.pc-f>span{color:var(--muted,#a8957d)}
.pc-f input[type=number],.pc-f select{width:120px}
.pc-f select+input{width:64px}
.pc-muted{color:var(--muted,#a8957d);font-size:11px}
.pc-stack{position:relative;height:120px;display:flex;align-items:flex-end;gap:10px;padding:0 4px}
.pc-max{position:relative;width:70px;height:100%;border:1px dashed #6b5a4a;box-sizing:border-box;display:flex;align-items:flex-end}
.pc-cash{width:100%;background:repeating-linear-gradient(0deg,#1f8f5f 0 6px,#23a06a 6px 7px);box-shadow:inset 0 0 0 1px #2fbf7f}
.pc-floor{position:absolute;left:0;bottom:-2px;width:86px;height:3px;background:#ff4d5e}
.pc-stack-l{font-size:15px;font-weight:700;color:#2fbf7f}.pc-stack-l span{font-size:11px;font-weight:400;color:var(--muted,#a8957d)}
.pc-big{font-size:14px}.pc-big b{font-size:18px;color:#2fbf7f}
.pc-t{width:100%;border-collapse:collapse}
.pc-t td,.pc-t th{border-bottom:1px solid #2c1d14;padding:3px 5px;text-align:left}
.pc-t th{color:var(--muted,#a8957d);font-weight:500}
.pc-log td{font-variant-numeric:tabular-nums}
.pc-g{color:#2fbf7f}.pc-r{color:#ff4d5e}
.pc-warn{background:rgba(255,77,94,.12);border:1px solid #ff4d5e;color:#ffb3ba;border-radius:4px;padding:4px 6px}
.pc-row{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.pc-row input[data-k="logPnl"]{flex:1 1 180px}
.pc-d summary{cursor:pointer;color:var(--accent,#f2b705)}
.pc-note{color:var(--muted,#a8957d);font-size:11px;border-top:1px solid #2c1d14;padding-top:5px}`;
    document.head.append(st);
  }

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'prop-calc',
        title: '🏦 Prop firm calc — drawdown ÷ 7',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('change', onChange);
          body.addEventListener('click', onClick);
          body.addEventListener('keydown', onKey);
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onChange);
            body.removeEventListener('click', onClick);
            body.removeEventListener('keydown', onKey);
          };
        },
      },
    }),
  );

  // Follow the chart (instrument, ATR / price stops) while the window is open — not while a field is being edited.
  let lastKey = '';
  setInterval(() => {
    if (!bodies.size) return;
    const active = document.activeElement as HTMLElement | null;
    if (active && [...bodies].some((b) => b.contains(active)) && active.tagName === 'INPUT') return;
    const k = `${symbol()}|${bars().length}|${s.stopMode === 'price' || s.stopMode === 'atr' ? lastPrice() : ''}`;
    if (k !== lastKey) {
      lastKey = k;
      render();
    }
  }, 1500);

  // ── Ribbon buttons: Trade → Trade manager (paper) and Indicators → Trade manager ──
  const openWin = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'prop-calc' } }));
  const button = () => {
    const w = document.createElement('span');
    w.className = 'fpk-item';
    w.innerHTML = '<button class="rbig" title="Prop firm calc — risk = remaining drawdown ÷ 7, recalculated before every trade: contracts, trailing limit, trade log, simulation"><span>🏦</span>Prop calc</button>';
    w.querySelector('button')!.addEventListener('click', openWin);
    return w;
  };
  const groupRow = (paneSel: string, caption: string) => {
    const pane = document.querySelector<HTMLElement>(paneSel);
    for (const g of Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup') ?? [])) if (g.querySelector('.rcap')?.textContent?.trim() === caption) return g.querySelector<HTMLElement>('.rrow');
    return null;
  };
  groupRow('[data-rpane="tradeR"]', 'Trade manager (paper)')?.append(button());
  groupRow('[data-rpane="indicators"]', 'Trade manager')?.append(button());
}
