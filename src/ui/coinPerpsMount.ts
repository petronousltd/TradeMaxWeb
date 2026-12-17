/**
 * 📉 Perps window (key 'coin-perps'), docs/perps/DESIGN.md phases 1–2: market checks + trading on your own Hyperliquid
 * account (trade panel: src/ui/perpsTradeMount.ts; testnet by default).
 * Lists Hyperliquid perpetual markets with every eligibility check and its reason (src/perps/eligibility.ts):
 * listed · max leverage · 24 h volume · order-book depth within 1 % · mark vs an independent median of exchange spot
 * prices (Binance / Gate / HTX / Bybit / OKX, whichever answer). Re-checks every 60 s while open and logs status
 * changes (e.g. eligible → suspended when the mark drifts from the independent prices).
 * Also matches the Coin tab's discovered tokens (src/coin/universe.ts) to perp markets by symbol + price.
 * Move watch (src/perps/pumpWatch.ts): 🚀 pumping / 🔥 preparing to pump / 📉 dumping / ⚠ preparing to fall from 1 h candles (volume surge, range squeeze, 24 h
 * breakout), open-interest build-up between refreshes and funding; markets that pass the volume rule only.
 * Rule settings: localStorage 'trademax.coin.perps.v1' = { minDayVolUsd, minDepth1PctUsd, maxDeviation }.
 * Usage: mountCoinPerps(); then 'trademax:mini-open' {key:'coin-perps'}.
 */
import { universe } from '../coin/universe';
import { mountPerpsTrade, PERPS_TRADE_CSS } from './perpsTradeMount';
import { fetchBook, fetchCandles, fetchMarkets, fetchSpot, quotesFor, type SpotSources } from '../perps/data';
import { newTally, pumpSignal, replay, trackRecord, type Candle, type TrackRecord, type OiPoint, type PumpSignal } from '../perps/pumpWatch';
import { depthWithin, eligibility, fundingView, matchDiscovered, oracleCheck, pct, perpBase, RULES, usd, type Eligibility, type OracleState, type PerpMarket, type Rules, type Status } from '../perps/eligibility';

const RKEY = 'trademax.coin.perps.v1';
const REFRESH_MS = 60_000;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const px = (v: number) => (!Number.isFinite(v) ? '–' : v >= 1000 ? v.toLocaleString(undefined, { maximumFractionDigits: 0 }) : v >= 1 ? v.toFixed(3) : v.toPrecision(4));

function loadRules(): Rules {
  try {
    const j = JSON.parse(localStorage.getItem(RKEY) ?? '{}') as Partial<Rules>;
    const n = (x: unknown, d: number) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : d);
    return { ...RULES, minDayVolUsd: n(j.minDayVolUsd, RULES.minDayVolUsd), minDepth1PctUsd: n(j.minDepth1PctUsd, RULES.minDepth1PctUsd), maxDeviation: n(j.maxDeviation, RULES.maxDeviation) };
  } catch {
    return { ...RULES };
  }
}
function saveRules(r: Rules): void {
  try {
    localStorage.setItem(RKEY, JSON.stringify({ minDayVolUsd: r.minDayVolUsd, minDepth1PctUsd: r.minDepth1PctUsd, maxDeviation: r.maxDeviation }));
  } catch {
    /* storage full / blocked: rules stay for this session */
  }
}

interface Row {
  m: PerpMarket;
  depth?: number;
  oracle?: OracleState;
  e: Eligibility;
  pump?: PumpSignal;
}
const PUMP: Record<PumpSignal['label'], string> = { pumping: '🚀 Pump', preparing: '🔥 Pre-pump', dumping: '📉 Dump', weakening: '⚠ Pre-fall', none: '·' };
const CANDLE_TTL = 10 * 60_000;

const CHIP: Record<Status, string> = { eligible: '✅ OK', suspended: '⏸ Paused', unsupported: '⛔ No', pending: '…' };

/** Runs `fn` over `xs` with at most `n` in flight. */
async function pool<T>(xs: readonly T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, async () => {
    while (i < xs.length) await fn(xs[i++]);
  }));
}

/** Sorts a table body by column (numeric data-v when present, else text) and marks the header. */
function applySort(t: HTMLTableElement, s: { col: number; dir: 1 | -1 } | undefined): void {
  t.querySelectorAll('th').forEach((h, i) => (h.dataset.sort = s && i === s.col ? (s.dir > 0 ? '▲' : '▼') : ''));
  const tb = t.tBodies[0];
  if (!s || !tb) return;
  const key = (r: HTMLTableRowElement) => {
    const c = r.cells[s.col];
    const v = c?.dataset.v;
    return v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : (c?.textContent ?? '').trim().toLowerCase();
  };
  const rows = [...tb.rows].map((r) => [key(r), r] as const);
  rows.sort(([a], [b]) => (typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b))) * s.dir);
  tb.append(...rows.map(([, r]) => r));
}

function trackHtml(T: TrackRecord, markets: number): string {
  const rowsH = (['pumping', 'preparing', 'dumping', 'weakening'] as const)
    .map((l) => {
      const r = T.labels[l];
      const up = l === 'pumping' || l === 'preparing';
      const baseHit = up ? T.base.up : 1 - T.base.up;
      const edge = r.hit - baseHit;
      return `<tr><td class="cpp-p-${l}">${PUMP[l]}</td><td data-v="${r.n}">${r.n}</td><td data-v="${r.hit}">${pct(r.hit, 0)}</td><td data-v="${baseHit}">${pct(baseHit, 0)}</td><td data-v="${edge}" class="${r.n < 20 ? '' : edge > 0.03 ? 'cpp-pos' : edge < -0.03 ? 'cpp-neg' : ''}">${r.n ? `${edge >= 0 ? '+' : ''}${(edge * 100).toFixed(0)} pts` : '–'}</td><td data-v="${r.avgFwd}" class="${r.avgFwd < 0 ? 'cpp-neg' : 'cpp-pos'}">${pct(r.avgFwd, 2)}</td><td class="cpp-why">${r.n < 20 ? 'too few' : edge > 0.03 ? 'beats chance' : edge < -0.03 ? `usually fades: ${pct(1 - r.hit, 0)} went the other way` : '≈ chance'}</td></tr>`;
    })
    .join('');
  return `<div class="cpp-wrap cpp-wrap-s"><table class="cpp-t" data-tk="track"><thead><tr><th>Label</th><th>Signals</th><th title="Moved the label's way over the next ${T.fwd} h">Right after ${T.fwd} h</th><th title="Share of ALL hours that moved that way: the no-skill baseline">Baseline</th><th>Edge</th><th>Avg next ${T.fwd} h</th><th>Read</th></tr></thead><tbody>${rowsH}</tbody></table></div>
    <div class="cpp-dim">${markets} markets · ${T.base.n.toLocaleString()} h replayed, past data only (no OI history). Past ≠ future.</div>`;
}

function build(body: HTMLElement): () => void {
  let R = loadRules();
  body.classList.add('cpp');
  body.innerHTML = `<div class="cpp-bar"><b>Perps</b> · Hyperliquid <span class="cpp-ro">your own account</span>
      <button data-act="run">Refresh</button><span class="cpp-st"></span></div>
    <div class="cpp-trade"></div>
    <div class="cpp-form">
      <label title="Minimum 24 h traded notional on the venue">Min vol $ <input data-r="minDayVolUsd" type="number" min="0" step="100000" value="${R.minDayVolUsd}"></label>
      <label title="Minimum USD resting within 1 % of mid, on the thinner side of the book">Min depth $ <input data-r="minDepth1PctUsd" type="number" min="0" step="5000" value="${R.minDepth1PctUsd}"></label>
      <label title="Largest allowed gap between the venue's mark price and the median of independent exchange spot prices">Max gap % <input data-r="maxDeviation" type="number" min="0.1" step="0.1" value="${(R.maxDeviation * 100).toFixed(1)}"></label>
      <label><input data-f="ok" type="checkbox"> eligible</label>
      <label title="Only markets with an up or down signal">Signals <select data-f="pump"><option value="">all</option><option value="any">any signal</option><option value="up">🚀🔥 up</option><option value="down">📉⚠ down</option></select></label>
      <label>Find <input data-f="q" type="search" placeholder="WIF, PEPE…" style="width:90px"></label>
    </div>
    <div class="cpp-sum"></div><div class="cpp-pumps"></div>
    <div class="cpp-wrap"><table class="cpp-t cpp-main" data-tk="main"><thead><tr><th>Market</th><th>Status</th><th title="🚀 pumping / 📉 dumping: 24 h high / low broken on heavy volume. 🔥 preparing to pump / ⚠ preparing to fall: two or more of range squeeze, rising volume, open interest building while price is flat, funding fuel, AND price leaning that way. Signals, not predictions.">Move</th><th>Mark</th><th>24 h</th><th>24 h vol</th><th>OI</th><th title="Per 8 h / per year. Positive: longs pay shorts">Funding</th><th>Lev</th><th title="USD within ±1 % of mid, thinner side">Depth</th><th title="Median of independent spot prices, in the market's unit">Gap</th><th>Why</th></tr></thead><tbody></tbody></table></div>
    <h4>Track record <small class="cpp-dim">3 weeks, 1 h</small></h4><div class="cpp-track"><span class="cpp-dim">Loading…</span></div>
    <h4>Your coins</h4><div class="cpp-disc"></div>
    <h4>Changes</h4><div class="cpp-log"></div>
    <div class="cpp-note">⛔ No: fails volume, depth or listing · ⏸ Paused: price disagrees with ${R.minIndependent}+ exchanges · Hover a cell for why · Signals, not promises · Orders go from your browser to Hyperliquid only.</div>`;
  const $ = <T extends HTMLElement>(s: string) => body.querySelector(s) as T;
  const st = $('.cpp-st');
  let rows: Row[] = [];
  const stopTrade = mountPerpsTrade($('.cpp-trade'), (coin) => rows.find((r) => r.m.name === coin)?.e.status);
  let spot: SpotSources = { tables: [], failed: [] };
  const last = new Map<string, Status>();
  const lastPump = new Map<string, PumpSignal['label']>();
  const oiHist = new Map<string, OiPoint[]>();
  const candles = new Map<string, { at: number; bars: Candle[] }>();
  const log: string[] = [];
  const sortBy = new Map<string, { col: number; dir: 1 | -1 }>();
  let track: { rec: TrackRecord; markets: number; at: number } | undefined;
  let alive = true;
  let busy = false;

  const render = () => {
    const onlyOk = $<HTMLInputElement>('[data-f="ok"]').checked;
    const q = $<HTMLInputElement>('[data-f="q"]').value.trim().toUpperCase();
    const sigF = $<HTMLSelectElement>('[data-f="pump"]').value;
    const UP = ['pumping', 'preparing'];
    const want = (l: string | undefined) => !sigF || (l !== undefined && l !== 'none' && (sigF === 'any' || (sigF === 'up') === UP.includes(l)));
    const shown = rows.filter((r) => (!onlyOk || r.e.status === 'eligible') && want(r.pump?.label) && (!q || r.m.name.toUpperCase().includes(q)));
    const count = (s: Status) => rows.filter((r) => r.e.status === s).length;
    $('.cpp-sum').innerHTML = `${rows.length} markets · <b>${count('eligible')}</b> eligible · ${count('suspended')} suspended · ${count('unsupported')} unsupported${count('pending') ? ` · ${count('pending')} pending` : ''}
      · independent prices: ${spot.tables.map((t) => esc(t.source)).join(', ') || 'none'}${spot.failed.length ? ` <span class="cpp-dim">(unreachable: ${spot.failed.map((f) => esc(f.source)).join(', ')})</span>` : ''}`;
    /** The label's measured 12 h hit rate (track record), so every chip shows how it has actually done. */
    const histTag = (l: PumpSignal['label']) => {
      const r = l !== 'none' && track ? track.rec.labels[l] : undefined;
      if (!r || r.n < 20) return '';
      const up = l === 'pumping' || l === 'preparing';
      const edge = r.hit - (up ? track!.rec.base.up : 1 - track!.rec.base.up);
      return ` <small class="${edge > 0.03 ? 'cpp-pos' : edge < -0.03 ? 'cpp-neg' : 'cpp-dim'}" title="Past 12 h hit rate of this label (track record)">${edge < -0.03 ? `fades ${pct(1 - r.hit, 0)}` : `hit ${pct(r.hit, 0)}`}</small>`;
    };
    const sig = rows.filter((r) => r.pump && r.pump.label !== 'none').sort((a, b) => b.pump!.score - a.pump!.score);
    $('.cpp-pumps').innerHTML = sig.length
      ? sig.map((r) => `<span class="cpp-pchip cpp-p-${r.pump!.label}" title="${esc(r.pump!.reasons.join(' · '))}">${PUMP[r.pump!.label]} ${esc(r.m.name)} <small>${r.pump!.score}</small>${histTag(r.pump!.label)}${r.e.status === 'eligible' ? '' : ' <small>(' + r.e.status + ')</small>'}</span>`).join('')
      : '<span class="cpp-dim">No signals now.</span>';
    $('.cpp-t tbody').innerHTML = shown
      .map(({ m, depth, oracle, e, pump }) => {
        const chg = m.prevDayPx > 0 ? (m.markPx - m.prevDayPx) / m.prevDayPx : NaN;
        const f = fundingView(m.fundingH);
        return `<tr class="cpp-${e.status}" title="${esc(e.checks.map((c) => `${c.ok === true ? '✔' : c.ok === false ? '✘' : '…'} ${c.text}`).join('\n'))}">
          <td>${esc(m.name)}${perpBase(m.name).unit !== 1 ? ' <small>(1,000 units)</small>' : ''}</td><td data-v="${['eligible', 'pending', 'suspended', 'unsupported'].indexOf(e.status)}">${CHIP[e.status]}</td><td data-v="${pump ? (pump.label === 'dumping' || pump.label === 'weakening' ? -pump.score : pump.score) : -999}" class="cpp-p-${pump?.label ?? 'none'}" title="${esc(pump ? pump.reasons.join('\n') || 'no signal' : 'not scanned (fails the volume rule)')}">${pump ? `${PUMP[pump.label]}${pump.label !== 'none' ? ` <small>${pump.score}</small>` : ''}` : '–'}</td><td data-v="${m.markPx}">${px(m.markPx)}</td>
          <td data-v="${chg}" class="${chg < 0 ? 'cpp-neg' : 'cpp-pos'}">${pct(chg, 1)}</td><td data-v="${m.dayVolUsd}">${usd(m.dayVolUsd)}</td><td data-v="${m.oiUsd}">${usd(m.oiUsd)}</td>
          <td data-v="${m.fundingH}" class="${m.fundingH < 0 ? 'cpp-neg' : ''}">${pct(f.h8, 4)} / ${pct(f.apr, 1)}</td><td data-v="${m.maxLeverage}">${m.maxLeverage || '–'}×</td>
          <td data-v="${depth ?? -1}">${depth === undefined ? '–' : usd(depth)}</td><td data-v="${oracle && Number.isFinite(oracle.deviation) ? Math.abs(oracle.deviation) : 999}">${oracle && Number.isFinite(oracle.index) ? `${px(oracle.index)} · ${pct(oracle.deviation)}` : '–'}</td>
          <td class="cpp-why">${esc(e.reason)}</td></tr>`;
      })
      .join('');
    const coins = universe().filter((c) => c.symbol);
    const hits = matchDiscovered(coins, rows.map((r) => r.m)).filter((x) => x.perp);
    const same = hits.filter((h) => h.sameCoin);
    $('.cpp-disc').innerHTML = !coins.length
      ? '<span class="cpp-dim">Run a Coin scan first.</span>'
      : `${coins.length} coins · <b>${same.length}</b> with a perp · ${hits.length - same.length} name only · ${coins.length - hits.length} spot only
        ${hits.length ? `<table class="cpp-t" data-tk="disc"><thead><tr><th>Coin</th><th>Chain</th><th>DEX price</th><th>Perp</th><th>Match</th></tr></thead><tbody>${hits
          .sort((a, b) => Number(b.sameCoin) - Number(a.sameCoin) || b.coin.liq - a.coin.liq)
          .slice(0, 40)
          .map((h) => `<tr class="${h.sameCoin ? '' : 'cpp-dimrow'}"><td>${esc(h.coin.symbol)} <small>${esc(h.coin.name)}</small></td><td>${esc(h.coin.chainId)}</td><td data-v="${h.coin.priceUsd}">${px(h.coin.priceUsd)}</td><td>${esc(h.perp ?? '')}</td><td class="cpp-why">${esc(h.note)}</td></tr>`)
          .join('')}</tbody></table>` : ''}`;
    $('.cpp-track').innerHTML = track ? trackHtml(track.rec, track.markets) : $('.cpp-track').innerHTML;
    body.querySelectorAll<HTMLTableElement>('table[data-tk]').forEach((t) => applySort(t, sortBy.get(t.dataset.tk!)));
    $('.cpp-log').innerHTML = log.length ? log.slice(-30).reverse().map((l) => `<div>${esc(l)}</div>`).join('') : '<span class="cpp-dim">None yet.</span>';
  };

  const run = async () => {
    if (busy || !alive) return;
    busy = true;
    st.textContent = 'Loading markets…';
    try {
      const [markets, sp] = await Promise.all([fetchMarkets(), fetchSpot()]);
      if (!alive) return;
      spot = sp;
      const listed = markets.filter((m) => !m.delisted);
      const now = Date.now();
      const depth = new Map<string, number>();
      // Only markets that already pass the volume rule need a book (the rest are unsupported either way).
      const need = listed.filter((m) => m.dayVolUsd >= R.minDayVolUsd);
      let done = 0;
      let fresh = false;
      await pool(need, 4, async (m) => {
        try {
          const b = await fetchBook(m.name);
          depth.set(m.name, depthWithin(b.bids, b.asks, 0.01).min);
        } catch {
          /* depth stays unmeasured → pending */
        }
        const c = candles.get(m.name);
        if (!c || Date.now() - c.at > CANDLE_TTL)
          try {
            candles.set(m.name, { at: Date.now(), bars: await fetchCandles(m.name, 21 * 24) }), (fresh = true);
          } catch {
            /* no candles → no pump signal this round */
          }
        if (alive) st.textContent = `${++done}/${need.length}…`;
      });
      if (!alive) return;
      rows = listed
        .map((m) => {
          const oracle = oracleCheck(m.markPx, quotesFor(m.name, spot), now, R);
          const d = depth.get(m.name);
          let pump: PumpSignal | undefined;
          if (m.dayVolUsd >= R.minDayVolUsd) {
            const h = oiHist.get(m.name) ?? [];
            h.push({ at: now, oi: m.oiUsd / (m.markPx || 1) }); // contracts, so price moves do not count as OI growth
            while (h.length > 1 && now - h[0].at > 4 * 3_600_000) h.shift();
            oiHist.set(m.name, h);
            const bars = candles.get(m.name)?.bars;
            if (bars?.length) pump = pumpSignal(bars.slice(-96), h, m.fundingH);
          }
          return { m, depth: d, oracle, e: eligibility(m, d, oracle, R), pump };
        })
        .sort((a, b) => b.m.dayVolUsd - a.m.dayVolUsd);
      const t = new Date().toLocaleTimeString();
      for (const r of rows) {
        const prev = last.get(r.m.name);
        if (prev && prev !== r.e.status) log.push(`${t} ${r.m.name}: ${prev} → ${r.e.status} (${r.e.reason})`);
        last.set(r.m.name, r.e.status);
        const pl = r.pump?.label ?? 'none';
        const pp = lastPump.get(r.m.name);
        if (pp !== undefined && pp !== pl && pl !== 'none') log.push(`${t} ${r.m.name}: ${PUMP[pl]} (${r.pump!.reasons.join(', ')})`);
        lastPump.set(r.m.name, pl);
      }
      render();
      st.textContent = `${t} · every ${REFRESH_MS / 1000} s`;
      if (fresh || !track) void computeTrack(need);
    } catch (e) {
      st.textContent = `⚠ ${e instanceof Error ? e.message : String(e)}`;
    } finally {
      busy = false;
    }
  };

  /** Replays the move-watch rules over every scanned market's candles, yielding between markets to keep the UI live. */
  const computeTrack = async (ms: readonly PerpMarket[]) => {
    const tally = newTally();
    let k = 0;
    for (const m of ms) {
      const bars = candles.get(m.name)?.bars;
      if (!alive) return;
      if (!bars || bars.length < 120) continue;
      replay(bars, 12, m.fundingH, tally);
      k++;
      await new Promise((r) => setTimeout(r, 0));
    }
    if (!alive || !k) return;
    track = { rec: trackRecord(tally, 12), markets: k, at: Date.now() };
    render();
  };

  const onChange = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.r as keyof Rules | undefined;
    if (k) {
      const v = Number(el.value);
      if (!Number.isFinite(v) || v < 0) return;
      R = { ...R, [k]: k === 'maxDeviation' ? v / 100 : v };
      saveRules(R);
      last.clear();
      void run();
      return;
    }
    if (el.dataset.f) render();
  };
  const onInput = (e: Event) => {
    if ((e.target as HTMLElement).dataset.f === 'q') render();
  };
  const onClick = (e: Event) => {
    const el = e.target as HTMLElement;
    if (el.closest('[data-act="run"]')) return void run();
    const th = el.closest('th');
    const t = th?.closest<HTMLTableElement>('table[data-tk]');
    if (!th || !t) return;
    const col = th.cellIndex;
    const cur = sortBy.get(t.dataset.tk!);
    const next = { col, dir: (cur?.col === col ? -cur.dir : col === 0 ? 1 : -1) as 1 | -1 };
    sortBy.set(t.dataset.tk!, next);
    applySort(t, next);
  };
  body.addEventListener('change', onChange);
  body.addEventListener('input', onInput);
  body.addEventListener('click', onClick);
  const timer = setInterval(() => void run(), REFRESH_MS);
  void run();
  return () => {
    alive = false;
    stopTrade();
    clearInterval(timer);
    body.removeEventListener('change', onChange);
    body.removeEventListener('input', onInput);
    body.removeEventListener('click', onClick);
  };
}

const CSS = `.cpp{container-type:inline-size;display:flex;flex-direction:column;gap:6px;padding:6px;font-size:12px;overflow:auto}
.cpp-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.cpp-bar button{padding:3px 10px;border:1px solid var(--border);border-radius:4px;background:#1d2a2c;color:var(--text);cursor:pointer}
.cpp-ro{color:#26a69a;font-size:11px}
.cpp-st,.cpp-dim{opacity:.7;font-size:11px}
.cpp-form{display:flex;flex-wrap:wrap;gap:6px 12px}
.cpp-form label{display:flex;align-items:center;gap:4px;font-size:11px}
.cpp-form input[type=number]{width:84px}
.cpp h4{margin:6px 0 2px;font-size:12px}
.cpp-wrap{overflow:auto;max-height:52vh}
.cpp-t{border-collapse:collapse;font-size:11px}
.cpp-t th,.cpp-t td{padding:2px 6px;border-bottom:1px solid var(--border);text-align:right;white-space:nowrap}
.cpp-t td:first-child,.cpp-t th:first-child,.cpp-t td:nth-child(2){text-align:left}
.cpp-t th{position:sticky;top:0;background:var(--panel,#111)}
.cpp-why{text-align:left!important;white-space:normal!important;min-width:180px;opacity:.85}
.cpp-eligible td:nth-child(2){color:#26a69a;font-weight:600}
.cpp-suspended td:nth-child(2){color:#ffa726;font-weight:600}
.cpp-unsupported{opacity:.6}
.cpp-neg{color:#ef5350}.cpp-pos{color:#26a69a}
.cpp-dimrow{opacity:.55}
.cpp-pumps{display:flex;flex-wrap:wrap;gap:4px}
.cpp-pchip{border:1px solid var(--border);border-radius:10px;padding:1px 8px;font-size:11px;cursor:help}
.cpp-p-pumping{color:#26a69a;font-weight:600}.cpp-p-preparing{color:#9ccc65;font-weight:600}.cpp-p-dumping{color:#ef5350;font-weight:600}.cpp-p-weakening{color:#ffa726;font-weight:600}
.cpp-t th{cursor:pointer;user-select:none}.cpp-t th[data-sort]:not([data-sort=''])::after{content:' ' attr(data-sort);opacity:.8}
.cpp-main td:first-child,.cpp-main th:first-child{position:sticky;left:0;z-index:1;background:var(--panel,#111)}
.cpp-wrap-s{max-height:none}
@container (max-width:760px){.cpp-main th:nth-child(7),.cpp-main td:nth-child(7),.cpp-main th:nth-child(9),.cpp-main td:nth-child(9),.cpp-main th:nth-child(11),.cpp-main td:nth-child(11){display:none}.cpp-form input[type=number]{width:70px}}
@container (max-width:520px){.cpp-main th:nth-child(4),.cpp-main td:nth-child(4),.cpp-main th:nth-child(8),.cpp-main td:nth-child(8),.cpp-main th:nth-child(10),.cpp-main td:nth-child(10){display:none}.cpp-why{min-width:120px}.cpp-form label{flex:1 1 45%}}
.cpp-log{font-size:11px;max-height:120px;overflow:auto}
.cpp-note{opacity:.75;font-size:11px;line-height:1.45}`;

let mounted = false;
export function mountCoinPerps(): void {
  if (mounted || typeof document === 'undefined') return;
  mounted = true;
  const st = document.createElement('style');
  st.textContent = CSS + PERPS_TRADE_CSS;
  document.head.append(st);
  document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key: 'coin-perps', title: '📉 Perps — long / short markets and trading', build } }));
}
