/**
 * Confirmation Entry scan — Indicators & Strategies → CONF ENTRY → 🔎 Conf. entry scan: src/indicators/confEntry.ts on
 * every asset of the chart's market, on 1m / 3m / 5m / 15m / 30m / 1H / 4H / 1D candles, with the saved Confirmation
 * Entry settings. Per asset: trend, where price is in the Fib leg (premium / discount), the newest valid order block and
 * its state (waiting / touched / in trade / closed), its plan (entry, stop, target, RR) and the distance to the entry,
 * and the asset's last 20 setups. 📈 opens the chart with the indicator on. Nothing is traded.
 *
 * Usage (main.ts, after mountConfEntry): mountConfEntryScan({ app });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { PriceGrid } from '../core/types';
import { fetchHistoryBars } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import { fetchSymbols, SymbolInfo } from '../feeds/symbols';
import { CeBar, CeLeg, ceLegPos, CeOB, runConfEntry } from '../indicators/confEntry';
import { ApaAol, ApaLe, runApa } from '../indicators/apa';
import { apaBiasTf, apaParamsOf, ceParamsOf, loadConfEntrySettings } from './confEntryMount';

const KEY = 'trademax.confEntryScan.v1';
const M = 60_000;
const H = 3_600_000;
const TFS: Array<[number, string]> = [
  [M, '1m'],
  [3 * M, '3m'],
  [5 * M, '5m'],
  [15 * M, '15m'],
  [30 * M, '30m'],
  [H, '1H'],
  [4 * H, '4H'],
  [24 * H, '1D'],
];
type Filter = 'any' | 'waiting' | 'near' | 'touched' | 'zone' | 'aol' | 'le' | 'leNear' | 'leNew' | 'leIn';
const FILTERS: Array<[Filter, string]> = [
  ['any', 'Anything in play (an APA setup waiting or in trade)'],
  ['waiting', 'APA setup waiting for the touch'],
  ['near', 'Price near an APA setup entry'],
  ['aol', 'Price near a fresh area of liquidity (with the HTF)'],
  ['le', 'LE (liquidity engineering): waiting for the return to the level'],
  ['leNear', 'LE: price near the level (entry)'],
  ['leNew', 'LE: new — CHoCH in the fresh window'],
  ['leIn', 'LE: touched → in trade (stop beyond the FMD)'],
  ['touched', 'Touched (entry) in the fresh window'],
  ['zone', 'Price in the premium (bearish) / discount (bullish)'],
];

interface ScanSettings {
  tf: number;
  /** "Near" = within this many ATR of the entry. */
  near: number;
  /** Fresh window (candles) for "touched". */
  recent: number;
  filter: Filter;
  max: number;
  showAll: boolean;
}
const DEFAULTS: ScanSettings = { tf: 15 * M, near: 1, recent: 3, filter: 'any', max: 80, showAll: false };

interface Row {
  info: SymbolInfo;
  price?: number;
  atr?: number;
  trend?: number;
  leg?: CeLeg;
  pos?: number;
  ob?: CeOB;
  /** The higher timeframe's structure (1 / −1 / 0) and its timeframe. */
  htf?: number;
  htfTf?: number;
  /** The nearest fresh / tapped AOL and its distance in ATR. */
  aol?: ApaAol;
  aolDist?: number;
  /** Liquidity engineering: the newest live LE setup, its level / thrust / FMD / CHoCH, ATR to the level, bars since the CHoCH / the touch. */
  le?: CeOB;
  leInfo?: ApaLe;
  leDist?: number;
  leAgo?: number;
  leTouchedAgo?: number;
  /** Candles since the OB was touched (entered). */
  touchedAgo?: number;
  /** ATR from the price to the waiting OB's entry. */
  dist?: number;
  stats?: { n: number; win: number; avg: number };
  rank?: number;
  err?: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Number(v.toPrecision(6)).toString());
const tfLabel = (ms: number) => TFS.find(([v]) => v === ms)?.[1] ?? `${ms / M}m`;

export function mountConfEntryScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  const S: ScanSettings = (() => {
    try {
      return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<ScanSettings>) };
    } catch {
      return { ...DEFAULTS };
    }
  })();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  let rows: Row[] = [];
  let scanKind = '';
  let running: AbortController | undefined;
  let progress = '';
  const bodies = new Set<HTMLElement>();
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'deriv';
  const toBars = (bs: readonly FootprintBar[]): CeBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));

  /** LE filters show the row's LE setup; the others its newest APA setup. */
  const leMode = () => S.filter.startsWith('le');
  const sel = (r: Row) => (leMode() ? r.le : r.ob);
  const distOf = (r: Row) => (leMode() ? r.leDist : r.dist);
  const touchedOf = (r: Row) => (leMode() ? r.leTouchedAgo : r.touchedAgo);
  const inTrade = (r: Row) => { const o = sel(r); return !!o && o.state === 'entered' && !o.outcome; };
  const waiting = (r: Row) => sel(r)?.state === 'waiting';
  const inZone = (r: Row) => r.pos !== undefined && !!r.leg && (r.leg.dir === -1 ? r.pos >= 0.5 : r.pos <= 0.5);
  const pass = (r: Row): boolean => {
    if (S.filter === 'waiting') return waiting(r);
    if (S.filter === 'near') return waiting(r) && (r.dist ?? 99) <= S.near;
    if (S.filter === 'touched') return r.touchedAgo !== undefined && r.touchedAgo <= S.recent;
    if (S.filter === 'zone') return inZone(r);
    if (S.filter === 'aol') return !!r.aol && (r.aolDist ?? 99) <= S.near && (!r.htf || r.htf === r.aol.dir);
    if (S.filter === 'le') return waiting(r);
    if (S.filter === 'leNear') return waiting(r) && (r.leDist ?? 99) <= S.near;
    if (S.filter === 'leNew') return r.leAgo !== undefined && r.leAgo <= S.recent;
    if (S.filter === 'leIn') return inTrade(r);
    return waiting(r) || inTrade(r);
  };

  const trendCell = (r: Row) => {
    if (r.err) return `<span class="ces-muted">${esc(r.err)}</span>`;
    if (r.price === undefined) return '<span class="ces-muted">…</span>';
    const t = r.trend === -1 ? '<b class="ces-sell">BEARISH</b>' : r.trend === 1 ? '<b class="ces-buy">BULLISH</b>' : '<span class="ces-muted">none</span>';
    const z = r.pos !== undefined && r.leg ? `<div class="ces-muted">price at ${Math.round(r.pos * 100)}% · <span class="${inZone(r) ? 'ces-near' : ''}">${r.pos >= 0.5 ? 'premium' : 'discount'}</span></div>` : '';
    const h = r.htfTf ? `<div class="ces-muted">HTF ${tfLabel(r.htfTf)}: ${r.htf === 1 ? '<b class="ces-buy">bullish</b>' : r.htf === -1 ? '<b class="ces-sell">bearish</b>' : '—'}</div>` : '';
    const a = r.aol ? `<div class="ces-muted">AOL ${r.aol.type} ${r.aol.dir === 1 ? 'demand' : 'supply'} ${fmtP(r.aol.bot)}–${fmtP(r.aol.top)} · ${r.aol.state}${r.aolDist !== undefined ? ` · ${r.aolDist.toFixed(2)} ATR` : ''}</div>` : '';
    return t + z + h + a;
  };
  const fibCell = (r: Row) => (r.leg ? `${fmtP(r.leg.dir === -1 ? r.leg.hi : r.leg.lo)} → ${fmtP(r.leg.dir === -1 ? r.leg.lo : r.leg.hi)}<div class="ces-muted">0.5 = ${fmtP((r.leg.hi + r.leg.lo) / 2)}</div>` : '<span class="ces-muted">—</span>');
  const obCell = (r: Row) => {
    const o = sel(r);
    if (!o) return `<span class="ces-muted">${leMode() ? 'no liquidity engineering' : 'no APA setup'}</span>`;
    const dist = distOf(r), ago = touchedOf(r);
    const nm = (o.module ?? 'OB') === 'OB' ? 'OB' : esc(o.tag ?? o.module ?? '');
    const side = o.dir === -1 ? `<b class="ces-sell">▼ SELL ${nm}</b>` : `<b class="ces-buy">▲ BUY ${nm}</b>`;
    const st =
      o.state === 'waiting'
        ? `<b class="ces-near">waiting</b>${dist !== undefined ? ` · ${dist.toFixed(2)} ATR away` : ''}`
        : o.state === 'entered'
          ? o.outcome
            ? `closed ${o.outcome.r >= 0 ? '+' : ''}${o.outcome.r.toFixed(2)}R (${o.outcome.how === 'tp2' ? 'target' : o.outcome.how === 'sl' ? 'stop' : o.outcome.how === 'be' ? 'TP1 + BE' : 'time'})`
            : `<b class="ces-near">in trade</b> · touched ${ago} bar${ago === 1 ? '' : 's'} ago`
          : esc(`${o.state}${o.reason ? ` (${o.reason})` : ''}`);
    const L = o.module === 'LE' && r.le === o ? r.leInfo : undefined;
    if (L) return `${side} at the level ${fmtP(L.level)}<div class="ces-muted">thrust → FMD ${fmtP(L.fmd)} · CHoCH ${fmtP(L.chochPrice)}${r.leAgo !== undefined ? ` (${r.leAgo} bar${r.leAgo === 1 ? '' : 's'} ago)` : ''}</div><div class="ces-muted">${st}</div>`;
    return `${side} ${fmtP(o.bot)}–${fmtP(o.top)}<div class="ces-muted">${(o.module ?? 'OB') === 'OB' ? '✓FVG ✓BOS ✓ENG · ' : ''}${st}</div>`;
  };
  /** A small TradingView-style long / short position box: target green, stop red, entry gold (to scale). */
  const boxSvg = (o: CeOB) => {
    const entry = o.fill ?? o.entry;
    const up = Math.abs(o.tp2 - entry), dn = Math.abs(entry - o.stop);
    const H = 44, W = 54, tot = Math.max(1e-12, up + dn);
    const tH = Math.max(4, Math.round((up / tot) * H)), sH = Math.max(4, H - tH);
    const long = o.dir === 1;
    const [topH, topC, botH, botC] = long ? [tH, '38,166,154', sH, '239,68,68'] : [sH, '239,68,68', tH, '38,166,154'];
    const live = o.state === 'entered' && !o.outcome;
    return `<svg class="ces-box" width="${W}" height="${topH + botH}" viewBox="0 0 ${W} ${topH + botH}"><rect x="0" y="0" width="${W}" height="${topH}" fill="rgba(${topC},0.35)" stroke="rgb(${topC})"/><rect x="0" y="${topH}" width="${W}" height="${botH}" fill="rgba(${botC},0.35)" stroke="rgb(${botC})"/><line x1="0" x2="${W}" y1="${topH}" y2="${topH}" stroke="#f2b705" stroke-width="2"${live ? '' : ' stroke-dasharray="3 2"'}/><text x="${W / 2}" y="${topH + (long ? -3 : 10)}" text-anchor="middle" font-size="9" font-weight="700" fill="#fff">${long ? 'LONG' : 'SHORT'}</text></svg>`;
  };
  const planCell = (r: Row) => {
    const o = sel(r);
    if (!o) return '<span class="ces-muted">—</span>';
    return `<div class="ces-plan">${boxSvg(o)}<div>${o.dir === 1 ? '<b class="ces-buy">LONG</b>' : '<b class="ces-sell">SHORT</b>'} in ${fmtP(o.fill ?? o.entry)} · SL ${fmtP(o.stop)}<div class="ces-muted">TP ${fmtP(o.tp2)}${o.tp1 !== undefined ? ` (TP1 ${fmtP(o.tp1)})` : ''} · RR ${o.rr.toFixed(2)}</div></div></div>`;
  };
  const statCell = (r: Row) => (r.stats && r.stats.n ? `${r.stats.n} · ${Math.round(r.stats.win * 100)}%<div class="ces-muted">avg ${r.stats.avg >= 0 ? '+' : ''}${r.stats.avg.toFixed(2)}R</div>` : '<span class="ces-muted">—</span>');

  const render = () => {
    const done = rows.filter((r) => r.price !== undefined);
    const leRank = (r: Row) => (inTrade(r) ? (r.leTouchedAgo ?? 0) : waiting(r) ? 100 + (r.leDist ?? 50) : r.leAgo !== undefined ? 1000 + r.leAgo : 1e9);
    const rk = (r: Row) => (leMode() ? leRank(r) : (r.rank ?? 1e9));
    const shown = (S.showAll ? [...done] : done.filter(pass)).sort((a, b) => rk(a) - rk(b));
    if (S.showAll) shown.push(...rows.filter((r) => r.err));
    const nW = done.filter(waiting).length, nT = done.filter(inTrade).length, nN = done.filter((r) => waiting(r) && (distOf(r) ?? 99) <= S.near).length;
    const html = `<div class="ces-win">
      <div class="ces-bar">
        <b>${esc(scanKind || kindNow())}</b>
        <select data-ces="tf">${TFS.map(([v, l]) => `<option value="${v}"${v === S.tf ? ' selected' : ''}>${l}</option>`).join('')}</select>
        <label>Show <select data-ces="filter">${FILTERS.map(([v, l]) => `<option value="${v}"${v === S.filter ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        <select data-ces="near">${[0.5, 1, 2].map((v) => `<option value="${v}"${v === S.near ? ' selected' : ''}>near = ≤ ${v} ATR</option>`).join('')}</select>
        <select data-ces="recent">${[1, 3, 5, 10].map((v) => `<option value="${v}"${v === S.recent ? ' selected' : ''}>touched in the last ${v} bar${v > 1 ? 's' : ''}</option>`).join('')}</select>
        <select data-ces="max">${[30, 80, 150, 400].map((v) => `<option value="${v}"${v === S.max ? ' selected' : ''}>${v === 400 ? 'All' : `Top ${v}`}</option>`).join('')}</select>
        ${running ? '<button data-ces="stop">■ Stop</button>' : '<button data-ces="scan" class="ces-go">Scan</button>'}
        <label class="ces-chk"><input type="checkbox" data-ces="all"${S.showAll ? ' checked' : ''}> All</label>
      </div>
      <div class="ces-sum">${esc(progress)}${done.length && !running ? ` · ${nW} ${leMode() ? 'LE setups' : 'setups'} waiting (${nN} near the entry) · ${nT} in trade · ${shown.length} shown` : ''}</div>
      <div class="ces-note">Your APA settings: the modules you ticked (OB shift entry in the premium / discount, areas of liquidity types 1–3, liquidity engineering), gated by the higher timeframe when coordination is on; entry on the return, stop beyond the zone / FMD, target Fib 0. "Last 20" = the asset's own past setups on this timeframe (before costs). Closed candles only; nothing is traded.</div>
      <table class="ces-table"><thead><tr><th>Asset</th><th>Price</th><th>Trend · in the leg</th><th>Fib</th><th>Newest APA setup</th><th>Plan</th><th>Last 20</th><th></th></tr></thead><tbody>
      ${
        shown.length
          ? shown
              .map((r) => `<tr><td><b>${esc(r.info.symbol)}</b>${r.info.name ? `<div class="ces-muted">${esc(r.info.name)}</div>` : ''}</td><td>${fmtP(r.price)}</td><td>${trendCell(r)}</td><td>${fibCell(r)}</td><td>${obCell(r)}</td><td>${planCell(r)}</td><td>${statCell(r)}</td><td><button data-ces="view" data-sym="${esc(r.info.symbol)}" title="Open the chart with APA on">📈</button></td></tr>`)
              .join('')
          : `<tr><td colspan="8" class="ces-muted">${rows.length ? (running ? 'Scanning…' : 'Nothing matches — change the filter or tick All.') : 'Press Scan.'}</td></tr>`
      }
      </tbody></table>
    </div>`;
    for (const b of bodies) b.innerHTML = html;
  };

  const scan = async () => {
    running?.abort();
    const ac = new AbortController();
    running = ac;
    scanKind = kindNow();
    rows = [];
    progress = 'Loading…';
    render();
    try {
      const list = await fetchSymbols(scanKind);
      rows = list.symbols.slice(0, S.max).map((info) => ({ info }));
      let done = 0;
      let next = 0;
      const grid = new PriceGrid(1);
      const cs = loadConfEntrySettings();
      const p = ceParamsOf(cs);
      // The chart's "LE / FMD on chart" view does not narrow the scan (the scan has its own LE filters).
      const ap = apaParamsOf({ ...cs, leOnly: false });
      const tf = S.tf;
      const worker = async () => {
        while (!ac.signal.aborted && next < rows.length) {
          const r = rows[next++];
          try {
            const feed = createFeed(scanKind, r.info.symbol);
            if (!feed) throw new Error('not available');
            const fp = await fetchHistoryBars(feed, tf, grid, 800, ac.signal);
            const bars = toBars(fp.slice(0, -1));
            if (bars.length < 80) throw new Error('not enough history');
            // Timeframe coordination: the higher timeframe's structure from its closed candles.
            let htfAt: ((t: number) => number) | undefined;
            if (ap.coordination) {
              const htfTf = apaBiasTf(cs, tf);
              const hb = toBars((await fetchHistoryBars(feed, htfTf, grid, 300, ac.signal).catch(() => [] as FootprintBar[])).slice(0, -1));
              if (hb.length >= 30) {
                const ht = runConfEntry(hb, p).trend;
                htfAt = (t: number) => {
                  let k = -1;
                  for (let j = hb.length - 1; j >= 0; j--) if (hb[j].t + htfTf <= t) {
                    k = j;
                    break;
                  }
                  return k >= 0 ? ht[k] : 0;
                };
                r.htfTf = htfTf;
                r.htf = ht[hb.length - 1];
              }
            }
            const res = runApa(bars, p, ap, { htfBiasAt: htfAt });
            const li = bars.length - 1;
            const price = fp[fp.length - 1]?.close ?? bars[li].c;
            const atr = res.atr[li] || 0;
            r.price = price;
            r.atr = atr;
            r.trend = res.trend[li];
            r.leg = res.legAt(li);
            r.pos = r.leg ? ceLegPos(r.leg, price) : undefined;
            const valid = res.setups.filter((o) => o.valid);
            const live = valid.filter((o) => o.state === 'waiting' || (o.state === 'entered' && !o.outcome));
            r.ob = live[live.length - 1] ?? valid[valid.length - 1];
            for (const a of res.aols) {
              if (a.state !== 'fresh' && a.state !== 'tapped') continue;
              const d = atr > 0 ? (price > a.top ? price - a.top : price < a.bot ? a.bot - price : 0) / atr : undefined;
              if (d !== undefined && (r.aolDist === undefined || d < r.aolDist)) {
                r.aol = a;
                r.aolDist = d;
              }
            }
            if (r.ob?.entryI !== undefined) r.touchedAgo = li - r.ob.entryI;
            if (r.ob?.state === 'waiting') r.dist = atr > 0 ? Math.abs(price - r.ob.entry) / atr : undefined;
            const les = valid.filter((o) => o.module === 'LE');
            const leLive = les.filter((o) => o.state === 'waiting' || (o.state === 'entered' && !o.outcome));
            r.le = leLive[leLive.length - 1] ?? les[les.length - 1];
            if (r.le) {
              const le = r.le;
              r.leInfo = res.les.find((x) => x.chochI === le.vI && x.level === le.entry);
              r.leAgo = li - le.vI;
              if (le.entryI !== undefined) r.leTouchedAgo = li - le.entryI;
              if (le.state === 'waiting') r.leDist = atr > 0 ? Math.abs(price - le.entry) / atr : undefined;
            }
            const outs = res.setups.filter((o) => o.outcome).slice(-20).map((o) => o.outcome!.r);
            r.stats = { n: outs.length, win: outs.length ? outs.filter((x) => x > 0).length / outs.length : 0, avg: outs.length ? outs.reduce((s, x) => s + x, 0) / outs.length : 0 };
            r.rank = inTrade(r) ? (r.touchedAgo ?? 0) : waiting(r) ? 100 + (r.dist ?? 50) : 1000 + (r.pos !== undefined ? Math.abs(0.5 - r.pos) : 1);
          } catch (e) {
            if (ac.signal.aborted) return;
            r.err = String((e as Error)?.message ?? e).slice(0, 60);
          }
          done++;
          progress = `${done}/${rows.length}`;
          render();
          await new Promise((res) => setTimeout(res, 120)); // gentle on public rate limits
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      const failed = rows.filter((r) => r.err).length;
      progress = ac.signal.aborted ? `Stopped ${done}/${rows.length}` : `${rows.length} assets · ${tfLabel(tf)}${failed ? ` · ${failed} without data` : ''}`;
    } catch (e) {
      progress = `Failed: ${String((e as Error)?.message ?? e).slice(0, 60)}`;
    }
    if (running === ac) running = undefined;
    render();
  };

  const view = (symbol: string) => {
    const fs = document.getElementById('feed') as HTMLSelectElement | null;
    if (fs && scanKind && fs.value !== scanKind) {
      fs.value = scanKind;
      fs.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const tfSel = document.getElementById('tf') as HTMLSelectElement | null;
    if (tfSel) {
      if (!Array.from(tfSel.options).some((o) => Number(o.value) === S.tf)) {
        const o = document.createElement('option');
        o.value = String(S.tf);
        o.textContent = tfLabel(S.tf);
        tfSel.appendChild(o);
      }
      tfSel.value = String(S.tf);
    }
    const btn = document.getElementById('ceChartBtn');
    if (btn && !btn.classList.contains('ce-on')) btn.click();
    const s = document.getElementById('symbol') as HTMLInputElement | null;
    if (!s) return;
    s.value = symbol;
    s.dispatchEvent(new Event('change', { bubbles: true }));
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };

  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-ces]')?.dataset.ces;
    if (e.type === 'change') {
      const v = (t as HTMLSelectElement).value;
      if (act === 'tf') S.tf = Number(v);
      else if (act === 'filter') S.filter = v as Filter;
      else if (act === 'near') S.near = Number(v) || 1;
      else if (act === 'recent') S.recent = Number(v) || 3;
      else if (act === 'max') S.max = Number(v);
      else if (act === 'all') S.showAll = (t as HTMLInputElement).checked;
      else return;
      if (act === 'tf') {
        rows = [];
        progress = 'Timeframe changed — press Scan.';
      }
      save();
      render();
      return;
    }
    if (act === 'scan') void scan();
    else if (act === 'stop') {
      running?.abort();
      running = undefined;
      render();
    } else if (act === 'view') view(t.closest<HTMLElement>('[data-sym]')!.dataset.sym!);
  };

  if (!document.getElementById('ces-style')) {
    const st = document.createElement('style');
    st.id = 'ces-style';
    st.textContent = `.ces-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.ces-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.ces-bar label{display:flex;gap:4px;align-items:center}
.ces-go{background:#f2b705;color:#000;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.ces-sum,.ces-note{color:var(--muted,#a8957d)}.ces-note{font-size:11px;line-height:1.35}
.ces-table{width:100%;border-collapse:collapse}.ces-table th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.ces-table td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}.ces-table td:last-child{width:1%}.ces-table button{cursor:pointer;padding:2px 6px}
.ces-plan{display:flex;gap:8px;align-items:center}.ces-box{flex:none}.ces-buy{color:#3b82f6}.ces-sell{color:#ef4444}.ces-near{color:#f2b705;font-weight:600}.ces-muted{color:var(--muted,#a8957d);font-size:11px}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'conf-entry-scan',
        title: '🔎 APA scan',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('click', onWin);
          body.addEventListener('change', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onWin);
            body.removeEventListener('change', onWin);
          };
        },
      },
    }),
  );
  // Follow the chart's market while idle.
  let shownKind = kindNow();
  setInterval(() => {
    const k = kindNow();
    if (!running && k !== shownKind) {
      shownKind = k;
      if (k !== scanKind) {
        scanKind = '';
        rows = [];
        progress = '';
      }
      render();
    }
  }, 1000);

  // ── Ribbon: the scan button in the CONF ENTRY group (mountConfEntry made it) ──
  const settingsBtn = document.getElementById('ceSettingsBtn');
  if (settingsBtn) {
    const b = document.createElement('button');
    b.className = 'rbig';
    b.id = 'ceScanBtn';
    b.title = 'Scan every asset of the market for APA setups (1m … 1D, incl. 3m)';
    b.innerHTML = '<span>🔎</span>APA scan';
    b.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'conf-entry-scan' } })));
    settingsBtn.before(b);
    const le = document.createElement('button');
    le.className = 'rbig';
    le.id = 'ceLeScanBtn';
    le.title = 'Scan for liquidity engineering: level → thrust beyond it (FMD) → back inside → CHoCH; entry on the return to the level, stop beyond the FMD';
    le.innerHTML = '<span>🎣</span>LE / FMD scan';
    le.addEventListener('click', () => {
      if (!leMode()) {
        S.filter = 'le';
        save();
        render();
      }
      document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'conf-entry-scan' } }));
    });
    settingsBtn.before(le);
  }
}
