/**
 * 🛡 Coin risk desk window (key 'coin-risk'): institutional-style risk on the paper wallet's open tokens — 24 h
 * historical and EWMA VaR / ES, Euler component VaR, correlation, liquidity-adjusted VaR (pool impact + fee + sell
 * tax), concentration, stress scenarios, vol-target sizing and limits.
 * Reads (never writes) the paper wallet `trademax.coin.paper.v1` and sell-test reports `trademax.coin.selltest.v1`;
 * hourly pool candles come from GeckoTerminal (`gtOhlcv`). Limits: `trademax.coin.risk.v1`.
 * Usage: mountCoinRisk(); then 'trademax:mini-open' {key:'coin-risk'}.
 */
import { gtOhlcv } from '../coin/api';
import { chainOf } from '../coin/chains';
import { loadWallet, valueOf } from '../coin/paperWallet';
import { coinRisk, DEFAULT_COIN_LIMITS, MIN_HOURS, type CoinLimits, type RiskToken } from '../coin/riskDesk';
import { tokenKey } from '../coin/sellTest';

const WKEY = 'trademax.coin.paper.v1';
const SKEY = 'trademax.coin.selltest.v1';
const LKEY = 'trademax.coin.risk.v1';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const usd = (v: number) => (Number.isFinite(v) ? `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString(undefined, { maximumFractionDigits: Math.abs(v) < 100 ? 2 : 0 })}` : '—');
const pct = (v: number, d = 1) => (Number.isFinite(v) ? `${v.toFixed(d)} %` : '—');
const ls = (k: string): string | null => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};

function loadLimits(): CoinLimits {
  try {
    const j = JSON.parse(ls(LKEY) ?? '{}') as Partial<CoinLimits>;
    const out = { ...DEFAULT_COIN_LIMITS };
    for (const k of Object.keys(out) as Array<keyof CoinLimits>) if (Number.isFinite(j[k]) && (j[k] as number) > 0) out[k] = j[k] as number;
    return out;
  } catch {
    return { ...DEFAULT_COIN_LIMITS };
  }
}

interface SellRep {
  canSell?: boolean;
  sellTax?: number;
  transferTax?: number;
}
function sellReports(): Record<string, SellRep> {
  try {
    return (JSON.parse(ls(SKEY) ?? '{}') as { reports?: Record<string, SellRep> }).reports ?? {};
  } catch {
    return {};
  }
}

const tile = (k: string, v: string, title = '') => `<div class="crk-tile"${title ? ` title="${esc(title)}"` : ''}><small>${esc(k)}</small><b>${v}</b></div>`;

function build(body: HTMLElement): () => void {
  const L = loadLimits();
  body.classList.add('crk');
  body.innerHTML = `<div class="crk-bar"><b>Coin risk desk</b> · paper wallet<button data-act="run">Refresh risk</button><span class="crk-st"></span></div>
    <div class="crk-form">
      <label title="Max one token as % of equity">Max position % <input data-l="maxPosPct" type="number" min="0.5" step="0.5" value="${L.maxPosPct}"></label>
      <label title="Max liquidity-adjusted 24 h VaR 99 as % of equity">Max LVaR % <input data-l="maxVarPct" type="number" min="0.5" step="0.5" value="${L.maxVarPct}"></label>
      <label title="Max position as % of the pool's liquidity">Max % of pool <input data-l="maxPoolPct" type="number" min="0.1" step="0.1" value="${L.maxPoolPct}"></label>
      <label title="Vol-target sizing: 24 h VaR 99 budget per position, % of equity">Risk budget % <input data-l="budgetPct" type="number" min="0.1" step="0.1" value="${L.budgetPct}"></label>
    </div>
    <div class="crk-out"><div class="crk-note">Press <b>Refresh risk</b>: hourly pool candles are loaded for every open paper position.</div></div>`;
  const out = body.querySelector<HTMLElement>('.crk-out')!;
  const st = body.querySelector<HTMLElement>('.crk-st')!;
  let alive = true;
  let busy = false;
  const onChange = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.l as keyof CoinLimits | undefined;
    const v = Number(el.value);
    if (!k || !Number.isFinite(v) || v <= 0) return;
    L[k] = v;
    try {
      localStorage.setItem(LKEY, JSON.stringify(L));
    } catch {
      /* storage full / blocked */
    }
  };
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      const w = loadWallet(ls(WKEY));
      const pos = Object.values(w.positions).filter((p) => p.qty > 0);
      if (!pos.length) {
        out.innerHTML = '<div class="crk-note">No open paper positions. Buy something in Coin → Paper wallet first.</div>';
        st.textContent = '';
        return;
      }
      const reps = sellReports();
      const toks: RiskToken[] = [];
      const skipped: string[] = [];
      let i = 0;
      for (const p of pos) {
        st.textContent = `Loading candles ${++i}/${pos.length}…`;
        let bars: Array<{ t: number; close: number }> = [];
        if (p.pairAddress)
          try {
            bars = (await gtOhlcv(p.chainId, p.pairAddress, 'hour', 1, 200)).map((c) => ({ t: c.t, close: c.c }));
          } catch {
            bars = [];
          }
        if (!alive) return;
        if (bars.length <= MIN_HOURS) skipped.push(p.symbol);
        const r = reps[tokenKey(p.chainId, p.address)];
        toks.push({
          key: `${p.chainId}:${p.address}`,
          symbol: `${p.symbol} · ${chainOf(p.chainId).label}`,
          value: valueOf(p),
          liq: p.lastLiq,
          bars,
          cannotSell: r?.canSell === false,
          taxPct: (r?.sellTax ?? 0) + (p.chainId === 'solana' ? (r?.transferTax ?? 0) : 0),
        });
      }
      const R = coinRisk(toks, w.cash, L);
      const eq = R.equity;
      const pe = (x: number) => (eq > 0 ? pct((100 * x) / eq) : '—');
      const nm = (s: string) => esc(s.split(' · ')[0]);
      const corr =
        R.corr.symbols.length > 1
          ? `<h4>Correlation (hourly returns, EWMA)</h4><div class="crk-wrap"><table class="crk-t"><thead><tr><th></th>${R.corr.symbols.map((s) => `<th>${nm(s)}</th>`).join('')}</tr></thead><tbody>${R.corr.m
              .map((row, a) => `<tr><th>${nm(R.corr.symbols[a])}</th>${row.map((v) => `<td style="background:rgba(${v >= 0 ? '239,83,80' : '38,166,154'},${(Math.abs(v) * 0.55).toFixed(2)})">${v.toFixed(2)}</td>`).join('')}</tr>`)
              .join('')}</tbody></table></div>`
          : '';
      out.innerHTML = `
        <div class="crk-tiles">${[
          tile('Equity', usd(eq)),
          tile('Invested', `${usd(R.invested)} (${pe(R.invested)})`),
          tile('VaR 95 % 24h', usd(R.hist.var95), `Historical simulation, ${R.hist.windows} overlapping 24 h windows of common hours`),
          tile('VaR 99 % 24h', usd(R.hist.var99)),
          tile('ES 97.5 % 24h', usd(R.hist.es975), 'Expected Shortfall: mean loss in the worst 2.5 % of 24 h windows'),
          tile('EWMA VaR 99', usd(R.paramVar99), 'Normal VaR on the EWMA (λ 0.94) covariance, scaled to 24 h'),
          tile('Exit cost now', usd(R.exitCost), 'Pool price impact + LP fee + sell tax if you sold everything now'),
          tile('Liquidity-adj. VaR 99', `${usd(R.lvar99)} (${pe(R.lvar99)})`, 'max(historical, EWMA) VaR 99 + exit cost'),
          tile('Largest weight', pct(R.maxWeight * 100)),
          tile('HHI', R.hhi.toFixed(2), 'Herfindahl concentration of positions: 1 = everything in one token; 1/N = equal weights'),
        ].join('')}</div>
        <h4>Limits</h4>
        <table class="crk-t crk-lim"><tbody>${R.limits.map((l) => `<tr class="${l.ok ? '' : 'crk-bad'}"><td>${l.ok ? '✓' : '⚠'} ${esc(l.name)}</td><td>${pct(l.value, 2)}</td><td>limit ${l.limit} %</td></tr>`).join('')}</tbody></table>
        <h4>Positions</h4>
        <div class="crk-wrap"><table class="crk-t"><thead><tr><th>Token</th><th>Value</th><th>Weight</th><th>24h vol</th><th title="Standalone 24 h VaR 99">VaR 99</th><th title="Share of portfolio EWMA VaR 99 (Euler); negative = it hedges">Component VaR</th><th>Exit cost</th><th>% of pool</th><th title="Notional whose 24 h VaR 99 equals your risk budget">Vol-target size</th><th>Hours</th></tr></thead><tbody>${R.tokens
          .map(
            (t) =>
              `<tr><td>${esc(t.symbol)}</td><td>${usd(t.value)}</td><td>${pct(t.weight * 100)}</td><td>${pct(t.vol24 * 100, 0)}</td><td>${usd(t.var99)}</td><td>${usd(t.component)}</td><td>${usd(t.exitCost)}</td><td class="${t.poolPct > L.maxPoolPct ? 'crk-neg' : ''}">${pct(t.poolPct, 2)}</td><td class="${t.targetNotional > 0 && t.value > t.targetNotional ? 'crk-neg' : ''}">${usd(t.targetNotional)}</td><td>${t.hours}</td></tr>`,
          )
          .join('')}</tbody></table></div>
        ${corr}
        <h4>Stress scenarios</h4>
        <div class="crk-wrap"><table class="crk-t"><thead><tr><th>Scenario</th><th>P&amp;L</th><th>% equity</th></tr></thead><tbody>${R.stress.map((s) => `<tr title="${esc(s.note)}"><td>${esc(s.name)}</td><td class="crk-neg">${usd(s.pnl)}</td><td>${pe(s.pnl)}</td></tr>`).join('')}</tbody></table></div>
        <div class="crk-note">Marks are the paper wallet's last prices. VaR uses up to 200 hourly candles (≈ 8 days) per pool, so it reflects recent conditions only, and meme tokens can lose everything in minutes: treat every figure as a floor, not a bound. A red vol-target size means the position is bigger than your risk budget allows.${skipped.length ? ` Under ${MIN_HOURS} h of candles (standalone VaR only, no diversification credit): ${esc(skipped.join(', '))}.` : ''}</div>`;
      st.textContent = `Updated ${new Date().toLocaleTimeString()} · ${toks.length} positions`;
    } catch (e) {
      st.textContent = `⚠ ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      busy = false;
    }
  };
  const onClick = (e: Event) => {
    if ((e.target as HTMLElement).closest('[data-act="run"]')) void run();
  };
  body.addEventListener('change', onChange);
  body.addEventListener('click', onClick);
  void run();
  return () => {
    alive = false;
    body.removeEventListener('change', onChange);
    body.removeEventListener('click', onClick);
  };
}

const CSS = `.crk{display:flex;flex-direction:column;gap:6px;padding:6px;font-size:12px;overflow:auto}
.crk-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.crk-bar button{padding:3px 10px;border:1px solid var(--border);border-radius:4px;background:#2c1d14;color:var(--text);cursor:pointer}
.crk-st{opacity:.75;font-size:11px}
.crk-form{display:flex;flex-wrap:wrap;gap:6px 12px}
.crk-form label{display:flex;align-items:center;gap:4px;font-size:11px}
.crk-form input{width:64px}
.crk-tiles{display:flex;flex-wrap:wrap;gap:4px}
.crk-tile{border:1px solid var(--border);border-radius:5px;padding:3px 7px;min-width:92px}
.crk-tile small{display:block;opacity:.7;font-size:10px}
.crk h4{margin:6px 0 2px;font-size:12px}
.crk-wrap{overflow:auto}
.crk-t{border-collapse:collapse;font-size:11px}
.crk-t th,.crk-t td{padding:2px 6px;border-bottom:1px solid var(--border);text-align:right;white-space:nowrap}
.crk-t td:first-child,.crk-t th:first-child{text-align:left}
.crk-bad td,.crk-neg{color:#ef5350;font-weight:600}
.crk-note{opacity:.75;font-size:11px;line-height:1.45}`;

let mounted = false;
export function mountCoinRisk(): void {
  if (mounted || typeof document === 'undefined') return;
  mounted = true;
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key: 'coin-risk', title: '🛡 Coin risk desk — VaR / ES, liquidity, stress, limits', build } }));
}
