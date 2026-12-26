/**
 * MSNR scan — Indicators & Strategies → MSNR → 🔎 MSNR scan: MSNR Levels (src/indicators/msnr.ts) on every asset of the
 * chart's market, on 15m / 1H / 4H / 1D candles, with the user's saved MSNR settings (trademax.msnr.v1). Per asset: the
 * newest signal in the fresh window (rejection ▲ / ▼, RBS / SBR retest, trendline 3rd touch, BREAK), the nearest active
 * level above and below price with its distance in ATR and state (fresh / tested), and confluence (2+ types at one
 * price) near price. Show (display only, remembered): every asset, or how far down the rules (fresh signal → A+ score → 6 / 6; QM box
 * forming → new → trade waiting → open), price at a fresh level / confluence, long / short (scanShowFilters.ts)
 * and the level type. 📈 opens the chart with MSNR on. Nothing is traded.
 * Feeds / All markets / Auto refresh / Alerts (src/ui/scanRuntime.ts): scans the ticked feeds, refreshes on its own and
 * alerts once per stage: a fresh A+ (≥ 4 / 6) signal with its plan, and the QM box trade (waiting for the retest →
 * in trade → TP2 / SL) as "MSNR scan · …" (Notifications → Strategies → MSNR).
 *
 * Usage (main.ts, after mountMsnr): mountMsnrScan({ app });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { PriceGrid } from '../core/types';
import { createFeed } from '../feeds/registry';
import type { SymbolInfo } from '../feeds/symbols';
import { msnrScanAlert } from '../indicators/scanAlertsA';
import { alertItemOf, createScanRuntime, type ScanAlertItem } from './scanRuntime';
import { fetchBarsT, marketKey, selectChartFeed } from './scanFeeds';
import { MSNR_COLORS, MSNR_NAMES, MSNR_TYPES, msnrActive, MsnrBar, msnrConfluence, msnrDirectionAt, MsnrLevel, msnrNearest, MsnrPlan, MsnrQmEarly, msnrQmEarly, MsnrQmEntry, msnrQmEntry, MsnrQmEntryMode, MsnrSignal, MsnrType, runMsnr } from '../indicators/msnr';
import { loadMsnrSettings, MsnrDirSrc, msnrOnly, msnrParamsOf, msnrSignalPlan } from './msnrMount';
import { TIMEFRAMES } from '../core/timeframes';
import { MSNR_SCAN_SHOW, msnrScanShows, MsnrScanShow, showKey } from '../indicators/scanShowFilters';

const KEY = 'trademax.msnrScan.v1';
const M = 60_000;
const H = 3_600_000;
const TFS = TIMEFRAMES; // every timeframe, 1s … 1M (core/timeframes)
/** The guide's direction timeframe for each scan timeframe. */
const HTF_OF: Record<number, number> = { [M]: 15 * M, [5 * M]: H, [15 * M]: H, [30 * M]: 4 * H, [H]: 4 * H, [4 * H]: 24 * H };
/** The "Show" field (display only): src/indicators/scanShowFilters.ts MSNR_SCAN_SHOW. */
type Filter = MsnrScanShow;
const ENTRY_MODES: Array<[MsnrQmEntryMode, string]> = [
  ['retest', 'QM entry: retest + rejection (tight stop, misses runaways)'],
  ['mss', 'QM entry: market at the MSS close (always in, wider stop)'],
  ['both', 'QM entry: both (½ at the MSS close + ½ on the QML retest)'],
];
/** A confirmed QM box is played with the entry mode for this many bars after its MSS. */
const QM_TRADE_BARS = 40;
/** A confirmed QM box counts as "new" for this many bars after its MSS (and until price returns to the QML). */
const QM_NEW_BARS = 10;

interface ScanSettings {
  tf: number;
  /** Fresh window (bars) for signals. */
  recent: number;
  /** "At a level" = within this many ATR. */
  near: number;
  filter: Filter;
  type: MsnrType | 'all';
  max: number;
  /** How a confirmed QM box is entered (scanner only). */
  entry: MsnrQmEntryMode;
}
const DEFAULTS: ScanSettings = { tf: H, recent: 3, near: 0.5, filter: 'every', type: 'all', max: 80, entry: 'retest' };

interface Row {
  kind: string;
  info: SymbolInfo;
  fp?: readonly FootprintBar[];
  /** Candle times of the newest signal and of the QM box's MSS (alert keys). */
  sigT?: number;
  qmT?: number;
  price?: number;
  atr?: number;
  sig?: { L: MsnrLevel; s: MsnrSignal; ago: number; plan?: MsnrPlan };
  /** Higher-timeframe direction now (newest QML / RBS / SBR): 1 up, −1 down, 0 none. */
  dir?: number;
  dirTf?: number;
  above?: { L: MsnrLevel; p: number; dist: number };
  below?: { L: MsnrLevel; p: number; dist: number };
  conf?: { price: number; types: MsnrType[]; dist: number };
  /** Early-stage QM boxes (newest / closest first). */
  qm?: MsnrQmEarly[];
  /** The newest confirmed QM box (MSS within QM_TRADE_BARS) and what the scan needs to play it with each entry mode. */
  qmBox?: { side: 1 | -1; qml: number; head: number; mssI: number; ago: number; atr: number; bars: MsnrBar[]; rejK: number };
  qmTrade?: Partial<Record<MsnrQmEntryMode, MsnrQmEntry>>;
  rank?: number;
  err?: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Number(v.toPrecision(6)).toString());
const tfLabel = (ms: number) => TFS.find(([v]) => v === ms)?.[1] ?? `${ms / M}m`;

export function mountMsnrScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  const S: ScanSettings = (() => {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<ScanSettings> & { showAll?: boolean };
      // The old "All" tick is the "Every asset" Show choice now; an unknown choice → Every asset.
      const filter = v.showAll ? 'every' : showKey(MSNR_SCAN_SHOW, v.filter, 'every');
      delete v.showAll;
      return { ...DEFAULTS, ...v, filter };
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
  const rt = createScanRuntime({
    app,
    key: 'msnr-scan',
    title: '🔎 MSNR scan',
    storeKey: 'trademax.msnrScan.run.v1',
    alertName: 'MSNR scan',
    indicator: { btnId: 'msnrChartBtn', onClass: 'ms-on' },
    legacyMax: S.max,
    chartKind: kindNow,
    scan: (auto) => void scan(auto),
    stop: () => {
      running?.abort();
      running = undefined;
    },
    running: () => !!running,
    progress: () => progress,
    changed: () => render(),
  });
  const toBars = (bs: readonly FootprintBar[]): MsnrBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
  const chipOf = (L: MsnrLevel) => `<b style="color:${MSNR_COLORS[L.type]}">${esc(MSNR_NAMES[L.type])}</b>`;

  /** The Show field: display only (rows are hidden, never rescanned). */
  const pass = (r: Row): boolean => msnrScanShows(r, S.filter, { recent: S.recent, near: S.near, type: S.type, trade: tradeOf(r) });
  /** The QM box played with the selected entry mode (computed once per mode). */
  function tradeOf(r: Row): MsnrQmEntry | undefined {
    const q = r.qmBox;
    if (!q) return undefined;
    r.qmTrade ??= {};
    if (!(S.entry in r.qmTrade)) r.qmTrade[S.entry] = msnrQmEntry(q.bars, q, q.atr, S.entry, 0.15, q.rejK);
    return r.qmTrade[S.entry];
  }
  /** A small long / short position box to scale: target green, stop red, entry gold (dashed until filled). */
  const boxSvg = (t: MsnrQmEntry) => {
    const up = Math.abs(t.tp2 - t.avg), dn = Math.abs(t.avg - t.stop);
    const Hh = 44, W = 54, tot = Math.max(1e-12, up + dn);
    const tH = Math.max(4, Math.round((up / tot) * Hh)), sH = Math.max(4, Hh - tH);
    const long = t.dir === 1;
    const [topH, topC, botH, botC] = long ? [tH, '38,166,154', sH, '239,68,68'] : [sH, '239,68,68', tH, '38,166,154'];
    const live = t.state === 'open';
    return `<svg class="mss-box" width="${W}" height="${topH + botH}" viewBox="0 0 ${W} ${topH + botH}"><rect x="0" y="0" width="${W}" height="${topH}" fill="rgba(${topC},0.35)" stroke="rgb(${topC})"/><rect x="0" y="${topH}" width="${W}" height="${botH}" fill="rgba(${botC},0.35)" stroke="rgb(${botC})"/><line x1="0" x2="${W}" y1="${topH}" y2="${topH}" stroke="#f2b705" stroke-width="2"${live ? '' : ' stroke-dasharray="3 2"'}/><text x="${W / 2}" y="${topH + (long ? -3 : 10)}" text-anchor="middle" font-size="9" font-weight="700" fill="#fff">${long ? 'LONG' : 'SHORT'}</text></svg>`;
  };
  const tradeCell = (r: Row): string => {
    const t = tradeOf(r);
    if (!t) return '';
    const q = r.qmBox!;
    const side = t.dir === 1 ? '<b class="mss-buy">LONG</b>' : '<b class="mss-sell">SHORT</b>';
    const m = t.legs.find((l) => l.kind === 'mss'), ql = t.legs.find((l) => l.kind === 'qml');
    const legsTxt = [
      m ? `${m.w < 1 ? '½ ' : ''}MSS close ${fmtP(m.entry)} ✓` : '',
      ql ? `${ql.w < 1 ? '½ ' : ''}${t.mode === 'retest' ? 'retest + rejection' : 'QML'} ${fmtP(ql.entry)} ${ql.fillI !== undefined ? '✓' : '(waiting)'}` : '',
    ]
      .filter(Boolean)
      .join(' + ');
    const st =
      t.state === 'waiting'
        ? '<b class="mss-near">waiting for the retest</b>'
        : t.state === 'open'
          ? `<b class="mss-near">open</b> ${t.r! >= 0 ? '+' : ''}${t.r!.toFixed(2)}R${t.tp1Hit ? ' · TP1 reached' : ''}`
          : t.state === 'tp2'
            ? `<b class="mss-buy">TP2 +${t.r!.toFixed(2)}R</b>`
            : t.state === 'sl'
              ? `<b class="mss-sell">stop ${t.r!.toFixed(2)}R</b>`
              : t.state === 'missed'
                ? '<span class="mss-muted">missed — ran to TP2 without a retest</span>'
                : '<span class="mss-muted">invalid — head taken out before a fill</span>';
    return `<div class="mss-plan">${boxSvg(t)}<div>${side} QM · MSS ${q.ago === 0 ? 'on the last close' : `${q.ago} bar${q.ago === 1 ? '' : 's'} ago`} · ${st}<div class="mss-muted">${legsTxt}</div><div class="mss-muted">avg ${fmtP(t.avg)} · SL ${fmtP(t.stop)} (beyond the head) · TP1 ${fmtP(t.tp1)} · TP2 ${fmtP(t.tp2)} · RR ${t.rr.toFixed(2)}</div></div></div>`;
  };
  const qmShown = (r: Row): MsnrQmEarly | undefined =>
    S.filter === 'qmForming' ? r.qm?.find((q) => q.stage === 'forming') : S.filter === 'qmNew' ? r.qm?.find((q) => q.stage === 'new') : r.qm?.[0];
  /** QM filters: new boxes first, then the forming ones closest to their MSS. */
  const qmRank = (r: Row) => {
    const q = qmShown(r);
    return q ? (q.stage === 'new' ? 0 : 100) + q.distAtr : 1e9;
  };
  const qmCell = (r: Row): string => {
    if (S.filter === 'qmEntry' || S.filter === 'qmOpen') return tradeCell(r) || '<span class="mss-muted">—</span>';
    const q = qmShown(r);
    if (!q) return tradeCell(r) || '<span class="mss-muted">—</span>';
    const side = q.side === -1 ? '<b class="mss-sell">▼ sell QM</b>' : '<b class="mss-buy">▲ buy QM</b>';
    const more = (r.qm?.length ?? 0) > 1 ? ` <span class="mss-muted">+${r.qm!.length - 1}</span>` : '';
    if (q.stage === 'forming')
      return `${side} <b class="mss-near">forming</b>${more}<div class="mss-muted">head ${fmtP(q.head)} in · MSS needs a close ${q.side === -1 ? 'below' : 'above'} ${fmtP(q.mss)} (${q.distAtr.toFixed(2)} ATR away) · QML ${fmtP(q.qml)}</div>`;
    if (r.qmBox && r.qmBox.mssI === q.mssI) return tradeCell(r);
    return `${side} <b class="mss-aplus">new</b> · MSS ${q.ago === 0 ? 'on the last close' : `${q.ago} bar${q.ago === 1 ? '' : 's'} ago`}${more}<div class="mss-muted">box ${fmtP(Math.min(q.qml, q.head))}–${fmtP(Math.max(q.qml, q.head))} · price ${q.distAtr.toFixed(2)} ATR from the QML ${fmtP(q.qml)}</div>`;
  };

  const sigCell = (r: Row): string => {
    if (r.err) return `<span class="mss-muted">${esc(r.err)}</span>`;
    if (r.price === undefined) return '<span class="mss-muted">…</span>';
    const g = r.sig;
    if (!g) return '<span class="mss-muted">no signal</span>';
    const side = g.s.kind === 'break' ? `<b>BREAK ${g.s.dir === 1 ? 'up' : 'down'}</b>` : g.s.dir === 1 ? '<b class="mss-buy">▲ BUY</b>' : '<b class="mss-sell">▼ SELL</b>';
    const what = g.s.kind === 'reject' ? 'rejection' : g.s.kind === 'retest' ? 'retest' : g.s.kind === 'touch3' ? '3rd touch' : 'close through';
    const age = g.ago === 0 ? 'on the last close' : `${g.ago} bar${g.ago === 1 ? '' : 's'} ago`;
    const pl = g.plan;
    const score = pl ? ` <b class="${pl.score >= 5 ? 'mss-aplus' : ''}">${pl.score}/6</b>` : '';
    const star = g.s.strong ? ' <b class="mss-aplus">★ strong</b>' : '';
    const ck = pl ? Object.entries(pl.checks).map(([k, v]) => `${v ? '✓' : '·'}${k}`).join(' ') : '';
    return `${side}${score} · ${chipOf(g.L)} ${what}${star} · ${age}<div class="mss-muted">at ${fmtP(g.s.price)}${ck ? ` · ${ck}` : ''}</div>`;
  };
  const dirCell = (r: Row) => (r.dir === undefined ? '<span class="mss-muted">—</span>' : `${r.dir === 1 ? '<b class="mss-buy">up</b>' : r.dir === -1 ? '<b class="mss-sell">down</b>' : '<span class="mss-muted">none</span>'}<div class="mss-muted">${tfLabel(r.dirTf ?? S.tf)}</div>`);
  const planCell = (r: Row) => {
    const pl = r.sig?.plan;
    if (!pl || r.sig!.s.kind === 'break') return '<span class="mss-muted">—</span>';
    const rr = (p: number) => (((p - pl.entry) * pl.dir) / pl.risk).toFixed(1);
    return `in ${fmtP(pl.entry)} · SL ${fmtP(pl.stop)}<div class="mss-muted">TP1 ${fmtP(pl.tp1)} (${rr(pl.tp1)}R) · TP2 ${fmtP(pl.tp2)} (${rr(pl.tp2)}R)</div>`;
  };
  const lvlCell = (x?: { L: MsnrLevel; p: number; dist: number }, arrow = '') =>
    x ? `${arrow} ${chipOf(x.L)} ${fmtP(x.p)}<div class="mss-muted"><span class="${x.dist <= S.near ? 'mss-near' : ''}">${x.dist.toFixed(2)} ATR</span> · ${x.L.state}</div>` : '<span class="mss-muted">—</span>';
  const confCell = (r: Row) => (r.conf ? `<b class="mss-star">★ ${esc(r.conf.types.join(' + '))}</b> ${fmtP(r.conf.price)}<div class="mss-muted">${r.conf.dist.toFixed(2)} ATR away</div>` : '<span class="mss-muted">—</span>');

  const render = () => {
    const done = rows.filter((r) => r.price !== undefined);
    const qmMode = S.filter === 'qm' || S.filter === 'qmForming' || S.filter === 'qmNew';
    const tRank = (r: Row) => {
      const t = tradeOf(r);
      return !t ? 1e9 : (t.state === 'open' ? 0 : t.state === 'waiting' ? 100 : 1000) + r.qmBox!.ago;
    };
    const shown = done.filter(pass).sort((a, b) => (S.filter === 'qmEntry' || S.filter === 'qmOpen' ? tRank(a) - tRank(b) : qmMode ? qmRank(a) - qmRank(b) : (a.rank ?? 1e9) - (b.rank ?? 1e9)));
    const trs = done.map(tradeOf).filter((t): t is MsnrQmEntry => !!t);
    const closed = trs.filter((t) => t.r !== undefined && t.state !== 'open');
    const tSum = trs.length
      ? ` · QM trades (${S.entry === 'mss' ? 'MSS close' : S.entry === 'both' ? 'both' : 'retest'}): ${trs.filter((t) => t.state === 'open').length} open, ${trs.filter((t) => t.state === 'waiting').length} waiting, ${trs.filter((t) => t.state === 'missed').length} missed${closed.length ? `, closed avg ${(closed.reduce((a, t) => a + t.r!, 0) / closed.length).toFixed(2)}R (${closed.length})` : ''}`
      : '';
    const nQf = done.filter((r) => r.qm?.some((q) => q.stage === 'forming')).length;
    const nQn = done.filter((r) => r.qm?.some((q) => q.stage === 'new')).length;
    if (S.filter === 'every') shown.push(...rows.filter((r) => r.err));
    const nSig = done.filter((r) => r.sig && r.sig.ago <= S.recent).length;
    const nA = done.filter((r) => r.sig && r.sig.ago <= S.recent && (r.sig.plan?.score ?? 0) >= 5).length;
    const nNear = done.filter((r) => [r.above, r.below].some((x) => x && x.L.state === 'fresh' && x.dist <= S.near)).length;
    const nConf = done.filter((r) => r.conf && r.conf.dist <= 1).length;
    const multi = new Set(rows.map((r) => r.kind)).size > 1;
    const html = `<div class="mss-win">
      <div class="mss-bar">
        ${rt.barHtml()}
        <select data-mss="tf">${TFS.map(([v, l]) => `<option value="${v}"${v === S.tf ? ' selected' : ''}>${l}</option>`).join('')}</select>
        <select data-mss="recent">${[1, 3, 5, 10].map((v) => `<option value="${v}"${v === S.recent ? ' selected' : ''}>fresh = last ${v} bar${v > 1 ? 's' : ''}</option>`).join('')}</select>
        <label>Show <select data-mss="filter">${MSNR_SCAN_SHOW.map(([v, l]) => `<option value="${v}"${v === S.filter ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        <label>Level <select data-mss="type"><option value="all"${S.type === 'all' ? ' selected' : ''}>All 8 types</option>${MSNR_TYPES.map((t) => `<option value="${t}"${t === S.type ? ' selected' : ''}>${esc(MSNR_NAMES[t])}</option>`).join('')}</select></label>
        <select data-mss="near">${[0.25, 0.5, 1].map((v) => `<option value="${v}"${v === S.near ? ' selected' : ''}>at a level = ≤ ${v} ATR</option>`).join('')}</select>
        <select data-mss="entry" title="How a confirmed QM box is entered in this scan">${ENTRY_MODES.map(([v, l]) => `<option value="${v}"${v === S.entry ? ' selected' : ''}>${l}</option>`).join('')}</select>
        ${running ? '<button data-mss="stop">■ Stop</button>' : '<button data-mss="scan" class="mss-go">Scan</button>'}
      </div>
      <div class="mss-sum">${esc(progress)}${done.length && !running ? ` · ${nSig} fresh signals (${nA} A+) · ${nNear} at a fresh level · ${nConf} with confluence near price · QM boxes: ${nQf} forming, ${nQn} new${tSum} · ${shown.length} shown${rt.autoNote()}` : ''}</div>
      <div class="mss-note">Your MSNR settings: exact levels from candle opens / closes (A, V, QML, RBS, SBR, OCL, trendline, CE W 50 %). Signals = a touch and a close back on the level's side (rejection body per your settings), RBS / SBR retests, trendline 3rd touch and breaks — only the types with signals on. Each signal carries the guide's A+ score out of 6 (fresh · with the higher-timeframe direction · confluence · rejection · QML / first RBS-SBR retest · room ≥ 2R; take ≥ 4, A+ = 5–6) and its plan: entry at the close, SL beyond the wick + 0.15 ATR, TP1 = next level or 2R, TP2 = the level after or 3.5R. Direction = the newest QML / RBS / SBR one timeframe up (15m→1H, 1H→4H, 4H→1D). Distances in ATR of the scanned timeframe; ★ = two or more level types at one price. QM box early stage: <b>forming</b> = high, low, higher high (or the mirror) with the head intact and no MSS yet — the box appears when a candle closes through the MSS line; <b>new</b> = the MSS came within ${QM_NEW_BARS} bars and price has not returned to the QML yet (the guide's entry is the return to the QML). QM entry mode (the newest confirmed box, MSS within ${QM_TRADE_BARS} bars): retest + rejection = a candle touches the QML and closes back with your rejection body; MSS close = market at the MSS candle's close; both = ½ at the MSS close + ½ limit at the QML. All modes: SL beyond the head + 0.15 ATR, TP1 / TP2 = 2R / 3.5R of the MSS-close entry (same prices, so the modes compare); results in R of the mode's own risk. Closed candles only; nothing is traded.</div>
      <table class="mss-table"><thead><tr><th>Asset</th><th>Price</th><th>Signal · A+ score</th><th>HTF dir</th><th>Plan</th><th>QM box</th><th>Level above</th><th>Level below</th><th>Confluence</th><th></th></tr></thead><tbody>
      ${
        shown.length
          ? shown
              .map((r) => `<tr><td><b>${esc(r.info.symbol)}</b>${r.info.name ? `<div class="mss-muted">${esc(r.info.name)}</div>` : ''}${multi ? `<div class="mss-muted">${esc(rt.feedName(r.kind))}</div>` : ''}</td><td>${fmtP(r.price)}</td><td>${sigCell(r)}</td><td>${dirCell(r)}</td><td>${planCell(r)}</td><td>${qmCell(r)}</td><td>${lvlCell(r.above, '▲')}</td><td>${lvlCell(r.below, '▼')}</td><td>${confCell(r)}</td><td><button data-mss="view" data-kind="${esc(r.kind)}" data-sym="${esc(r.info.symbol)}" title="Open the chart with MSNR on">📈</button></td></tr>`)
              .join('')
          : `<tr><td colspan="10" class="mss-muted">${rows.length ? (running ? 'Scanning…' : 'Nothing matches — pick another “Show” choice.') : 'Press Scan.'}</td></tr>`
      }
      </tbody></table>
    </div>`;
    for (const b of bodies) b.innerHTML = html;
  };

  const scan = async (auto = false) => {
    running?.abort();
    const ac = new AbortController();
    running = ac;
    rt.started();
    scanKind = rt.kinds().join(', ');
    const prev = new Map(rows.map((r) => [marketKey(r.kind, r.info.symbol), r]));
    if (!auto) rows = [];
    progress = auto ? 'Refreshing…' : 'Loading…';
    render();
    try {
      const uni = await rt.universe();
      if (ac.signal.aborted) {
        if (running === ac) running = undefined;
        if (!running && /^(Loading|Refreshing)/.test(progress)) progress = 'Stopped.';
        render();
        return;
      }
      rows = uni.markets.map(({ kind, info }) => (auto ? (prev.get(marketKey(kind, info.symbol)) ?? { kind, info }) : { kind, info }));
      let done = 0;
      let next = 0;
      const grid = new PriceGrid(1);
      const ms = loadMsnrSettings();
      const p = msnrParamsOf(ms);
      const tf = S.tf;
      const worker = async () => {
        while (!ac.signal.aborted && next < rows.length) {
          const idx = next++;
          const r: Row = { kind: rows[idx].kind, info: rows[idx].info };
          try {
            const feed = createFeed(r.kind, r.info.symbol);
            if (!feed) throw new Error('not available');
            const fp = await fetchBarsT(feed, tf, grid, 700, ac.signal);
            r.fp = fp;
            const bars = toBars(fp.slice(0, -1));
            if (bars.length < 80) throw new Error('not enough history');
            // QML always on here (the QM box columns need it; the other columns still follow the MSNR "show" settings).
            const res = runMsnr(bars, { ...p, types: { ...p.types, QML: true } });
            const li = bars.length - 1;
            r.qm = msnrQmEarly(bars, res, p, QM_NEW_BARS);
            // The newest confirmed QM box for the entry-mode plan.
            let qL: MsnrLevel | undefined;
            for (const L of res.levels) if (L.type === 'QML' && L.qm && L.iAct >= li - QM_TRADE_BARS && (!qL || L.iAct > qL.iAct)) qL = L;
            if (qL?.qm) {
              r.qmBox = { side: qL.side, qml: qL.price, head: qL.qm.head, mssI: qL.iAct, ago: li - qL.iAct, atr: res.atr[qL.iAct] || 0, bars, rejK: ms.rejectBody };
              r.qmT = bars[qL.iAct]?.t;
            }
            const atr = res.atr[li] || 0;
            const price = fp[fp.length - 1]?.close ?? bars[li].c;
            // The A+ direction: the newest QML / RBS / SBR one timeframe up (the scan timeframe's own when there is none).
            let dir: MsnrDirSrc = { res, bars, tf };
            const htf = HTF_OF[tf];
            if (htf) {
              const hfp = await fetchBarsT(feed, htf, grid, 400, ac.signal).catch(() => [] as FootprintBar[]);
              const hb = toBars(hfp.slice(0, -1));
              if (hb.length >= 30) dir = { res: runMsnr(hb, { ...p, types: msnrOnly(['QML', 'RBS', 'SBR']), lookback: hb.length }), bars: hb, tf: htf };
            }
            r.dir = msnrDirectionAt(dir.res, dir.bars, dir.tf, bars[li].t + tf);
            r.dirTf = dir.tf;
            r.price = price;
            r.atr = atr;
            // Newest signal (types with signals on; broken levels included: the signal happened), with its A+ plan.
            let best: Row['sig'];
            for (const L of res.levels)
              if (ms.show[L.type] && ms.signals[L.type]) for (const s of L.signals) if (!best || s.i > best.s.i) best = { L, s, ago: li - s.i };
            if (best && best.s.kind !== 'break') best.plan = msnrSignalPlan(res, bars, tf, best.L, best.s, dir);
            r.sig = best;
            r.sigT = best ? bars[best.s.i]?.t : undefined;
            const act = msnrActive(res.levels, ms.maxPerType, false).filter((L) => ms.show[L.type]);
            const pool = S.type === 'all' ? act : act.filter((L) => L.type === S.type);
            const near = msnrNearest(pool, li, price);
            const d = (x?: { L: MsnrLevel; p: number }) => (x ? { ...x, dist: atr > 0 ? Math.abs(x.p - price) / atr : Infinity } : undefined);
            r.above = d(near.above);
            r.below = d(near.below);
            const groups = msnrConfluence(act, li, ms.eqTol * atr).map((g) => ({ price: g.price, types: g.types, dist: atr > 0 ? Math.abs(g.price - price) / atr : Infinity }));
            r.conf = groups.sort((a, b) => a.dist - b.dist)[0];
            const nearest = Math.min(r.above?.dist ?? 99, r.below?.dist ?? 99);
            r.rank = (r.sig && r.sig.ago <= S.recent ? r.sig.ago - 20 * (r.sig.plan?.score ?? 0) : 100) * 10 + Math.min(nearest, 99) - (r.conf && r.conf.dist <= 1 ? 5 : 0);
          } catch (e) {
            if (ac.signal.aborted) return;
            r.err = String((e as Error)?.message ?? e).slice(0, 60);
          }
          if (ac.signal.aborted) return;
          rows[idx] = r;
          rt.tick();
          done++;
          progress = `${done}/${rows.length}`;
          render();
          await new Promise((res) => setTimeout(res, 120)); // gentle on public rate limits
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      if (!ac.signal.aborted) {
        const items: ScanAlertItem[] = rows
          .filter((r) => r.price !== undefined)
          .map((r) => {
            const g = r.sig;
            const t = tradeOf(r);
            const core = msnrScanAlert({
              recent: S.recent,
              sig: g && r.sigT !== undefined ? { t: r.sigT, dir: g.s.dir, kind: g.s.kind, level: MSNR_NAMES[g.L.type], price: g.s.price, ago: g.ago, plan: g.plan } : undefined,
              qm: t && r.qmT !== undefined ? { t: r.qmT, dir: t.dir, state: t.state, avg: t.avg, stop: t.stop, tp2: t.tp2 } : undefined,
            });
            return alertItemOf('MSNR scan', marketKey(r.kind, r.info.symbol), r.info.symbol, tf, tfLabel(tf), core, r.fp);
          });
        rt.finished(items);
      }
      // Stopped by a newer pass or a settings change: the text and the rows are theirs now.
      if (ac.signal.aborted && running !== ac && (running || !rows.length)) return;
      const failed = rows.filter((r) => r.err).length;
      const nf = rt.kinds().length;
      const bad = uni.failed.length ? ` · no symbol list: ${uni.failed.map((f) => rt.feedName(f.kind)).join(', ')}` : '';
      progress = ac.signal.aborted ? `Stopped ${done}/${rows.length}` : `${rows.length} assets${nf > 1 ? ` on ${nf} feeds` : ''} · MSNR ${tfLabel(tf)}${failed ? ` · ${failed} without data` : ''}${bad}`;
    } catch (e) {
      progress = `Failed: ${String((e as Error)?.message ?? e).slice(0, 60)}`;
    }
    if (running === ac) running = undefined;
    render();
  };

  const view = (kind: string, symbol: string) => {
    selectChartFeed(kind);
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
    const btn = document.getElementById('msnrChartBtn');
    if (btn && !btn.classList.contains('ms-on')) btn.click();
    const s = document.getElementById('symbol') as HTMLInputElement | null;
    if (!s) return;
    s.value = symbol;
    s.dispatchEvent(new Event('change', { bubbles: true }));
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };

  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-mss]')?.dataset.mss;
    if (rt.handle(e)) {
      S.max = rt.S.max;
      save();
      render();
      return;
    }
    if (e.type === 'change') {
      const v = (t as HTMLSelectElement).value;
      if (act === 'tf') S.tf = Number(v);
      else if (act === 'recent') S.recent = Number(v) || 3;
      else if (act === 'near') S.near = Number(v) || 0.5;
      else if (act === 'filter') S.filter = showKey(MSNR_SCAN_SHOW, v, 'every');
      else if (act === 'type') S.type = v as ScanSettings['type'];
      else if (act === 'entry') S.entry = v as MsnrQmEntryMode;
      else return;
      if (act === 'tf' || act === 'type') {
        running?.abort();
        running = undefined;
        rows = [];
        progress = act === 'tf' ? 'Timeframe changed — press Scan.' : 'Level type changed — press Scan.';
      }
      save();
      render();
      return;
    }
    if (act === 'scan') void scan(false);
    else if (act === 'stop') {
      running?.abort();
      running = undefined;
      render();
    } else if (act === 'view') {
      const b = t.closest<HTMLElement>('[data-sym]')!;
      view(b.dataset.kind || kindNow(), b.dataset.sym!);
    }
  };

  if (!document.getElementById('mss-style')) {
    const st = document.createElement('style');
    st.id = 'mss-style';
    st.textContent = `.mss-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.mss-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.mss-bar label{display:flex;gap:4px;align-items:center}
.mss-go{background:#f2b705;color:#000;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.mss-sum,.mss-note{color:var(--muted,#a8957d)}.mss-note{font-size:11px;line-height:1.35}
.mss-table{width:100%;border-collapse:collapse}.mss-table th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.mss-table td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}.mss-table td:last-child{width:1%}.mss-table button{cursor:pointer;padding:2px 6px}
.mss-plan{display:flex;gap:8px;align-items:center}.mss-box{flex:none}.mss-buy{color:#3b82f6}.mss-sell{color:#ef4444}.mss-near{color:#f2b705;font-weight:600}.mss-star{color:#fff}.mss-aplus{color:#f2b705}.mss-muted{color:var(--muted,#a8957d);font-size:11px}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'msnr-scan',
        title: '🔎 MSNR scan',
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
    if (!running && k !== shownKind && !rt.S.feeds?.length) {
      shownKind = k;
      if (k !== scanKind) {
        scanKind = '';
        rows = [];
        progress = '';
      }
      render();
    }
  }, 1000);

  // ── Ribbon: "MSNR scan" in the MSNR group (mountMsnr made it; it becomes the MSNR ▾ dropdown) ──
  const settingsBtn = document.getElementById('msnrSettingsBtn');
  const btn = document.createElement('button');
  btn.className = 'rbig';
  btn.id = 'msnrScanBtn';
  btn.title = 'MSNR on every asset of the market: fresh signals, price at a fresh level, confluence near price';
  btn.innerHTML = '<span>🔎</span>MSNR scan';
  btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'msnr-scan' } })));
  if (settingsBtn?.parentElement) settingsBtn.parentElement.insertBefore(btn, settingsBtn);
}
