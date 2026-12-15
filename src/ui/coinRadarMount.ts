/**
 * 🚨 Pump radar window (key 'coin-radar'): early pumps (live swap-flow radar), predictions (P(≥2×) / P(≥3×) within
 * 6 / 24 / 72 h with top drivers) and model accuracy (out-of-sample walk-forward results + the live prediction
 * ledger). Probabilities, not promises — every number carries its measured out-of-sample accuracy and sample size.
 *
 * Usage: mountCoinRadar(); then 'trademax:mini-open' {key:'coin-radar'}.
 * Events out: 'trademax:coin-open' (drawer), 'trademax:coin-chart' (chart), 'trademax:coin-action' {action:'sell-test'},
 * 'trademax:coin-radar-alert' {alert}; alerts also go to the notification outbox (notifyOut).
 * Exports for the auto pipeline (inject as deps): predictToken, radarScoreOf, radarRows.
 * Never trades.
 */
import { cachedScan, dexTokenPairs, dexTokens, getJson, gtOhlcv, gtPools, solUsd } from '../coin/api';
import { chainOf } from '../coin/chains';
import { fetchPoolTrades, WATCH_KEY } from '../coin/memeFlow';
import { parseGtPools, type Candle, type TokenPair } from '../coin/parsers';
import type { SocketLike } from '../coin/pumpfun';
import {
  DEFAULT_MODELS,
  HORIZONS,
  ledgerStats,
  MODEL_KEY,
  NFA_TEXT,
  parseModel,
  predictTokenWith,
  PRIOR_WEIGHTS,
  PumpLedger,
  QUANT_FEATURES,
  REFIT_MIN_N,
  resolveDue,
  trainModel,
  type CalBin,
  type EvalReport,
  type HorizonH,
  type PumpPrediction,
  type QuantModel,
  type Series,
} from '../coin/pumpPredict';
import { entryCandidate, isEntryPhase, phase, PHASE_LABEL, PHASE_RANK, phaseStudy, PumpRadar, tapeCandles, TAPE_PHASE, type Phase, type PhaseResult, type RadarAlert, type RadarRow, type RadarTrade } from '../coin/pumpRadar';
import { notifyOut } from '../notify/outbox';

// ── Formatting ────────────────────────────────────────────────────────────────────────────────────────────────

const esc = (s: unknown) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' })[c] as string);
const fin = (x: number) => Number.isFinite(x);
const pc = (x: number, d = 0) => (fin(x) ? `${(x * 100).toFixed(d)}%` : '—');
const f2 = (x: number) => (fin(x) ? x.toFixed(2) : '—');
const f3 = (x: number) => (fin(x) ? x.toFixed(3) : '—');
function usd(n: number): string {
  if (!fin(n) || n === 0) return '—';
  const a = Math.abs(n);
  return a >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : a >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${n.toFixed(0)}`;
}
function ago(t: number): string {
  const s = Math.max(0, (Date.now() - t) / 1000);
  return s < 60 ? `${Math.round(s)}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`;
}
const fire = (name: string, detail: unknown) => document.dispatchEvent(new CustomEvent(name, { detail }));
const openMini = (key: string) => fire('trademax:mini-open', { key });
const ls = (): Storage | undefined => (typeof localStorage !== 'undefined' ? localStorage : undefined);

// ── Models (stored retrain → bundled default) ─────────────────────────────────────────────────────────────────

function storedModels(): Partial<Record<number, QuantModel>> {
  try {
    const j = JSON.parse(ls()?.getItem(MODEL_KEY) ?? 'null') as Record<string, unknown> | null;
    if (!j) return {};
    const out: Partial<Record<number, QuantModel>> = {};
    for (const h of HORIZONS) {
      const m = parseModel(JSON.stringify(j[h] ?? null));
      if (m) out[h] = m;
    }
    return out;
  } catch {
    return {};
  }
}
export function modelFor(h: number): QuantModel | undefined {
  return storedModels()[h] ?? DEFAULT_MODELS[h];
}
const modelOrigin = (h: number) => (storedModels()[h] ? 'retrained in this app' : 'bundled');

// ── Ledger ────────────────────────────────────────────────────────────────────────────────────────────────────

let ledgerInst: PumpLedger | undefined;
export function pumpLedger(): PumpLedger {
  return (ledgerInst ??= new PumpLedger(ls()));
}
const weights = () => {
  const w = pumpLedger().state.qualWeights;
  return w ? { w, validated: true } : { w: PRIOR_WEIGHTS, validated: false };
};
const hourly = (chainId: string, pool: string) => gtOhlcv(chainId, pool, 'hour', 1, 200);

// ── Radar singleton ───────────────────────────────────────────────────────────────────────────────────────────

let radarInst: PumpRadar | undefined;
const listeners = new Set<() => void>();
function radar(): PumpRadar {
  if (radarInst) return radarInst;
  radarInst = new PumpRadar({
    pools: async () => {
      const r = await Promise.allSettled([gtPools('new'), gtPools('trending')]);
      return r.flatMap((x) => (x.status === 'fulfilled' ? x.value : []));
    },
    trades: async (chainId, pool, address): Promise<RadarTrade[]> =>
      (await fetchPoolTrades({ chainId, address, poolAddress: pool, symbol: '' })).map((t) => ({ ts: t.ts, kind: t.kind, usd: t.usd, wallet: t.wallet, priceUsd: t.priceUsd, tx: t.txHash })),
    pairs: (refs) => dexTokens(refs),
    openSocket: typeof WebSocket !== 'undefined' ? (url) => new WebSocket(url) as unknown as SocketLike : undefined,
    solUsd: () => solUsd(),
    onAlert: radarNotify,
    onChange: () => listeners.forEach((f) => f()),
  });
  return radarInst;
}

/** Radar score for a token currently on the radar (undefined when not watched). Pipeline dep. */
export { entryCandidate, phase } from '../coin/pumpRadar';
export const radarScoreOf = (chainId: string, address: string): number | undefined => radarInst?.scoreOf(chainId, address);
/** Current radar rows, ranked. */
export const radarRows = (): RadarRow[] => radarInst?.rows() ?? [];
/** Live phase of a radar token from its 1-minute tape (pre-pump / early / … ). */
export function radarPhase(chainId: string, address: string): PhaseResult | undefined {
  const t = radarInst?.tapes.get(`${chainId}:${address.toLowerCase()}`);
  if (!t) return undefined;
  const now = Date.now();
  return phase(tapeCandles(t), t.trades.filter((x) => x.ts >= now - 15 * 60_000), now, TAPE_PHASE);
}
const phaseBadge = (p: PhaseResult | undefined, tf: string) =>
  p ? `<span class="cr-ph ph-${p.phase}" title="${esc(`${tf}: ${p.reasons.join(' ')}`)}">${esc(isEntryPhase(p.phase) ? PHASE_LABEL[p.phase] : p.phase === 'none' ? 'No setup' : `${p.phase} · already moving — don't chase`)}</span>` : '';

function liqChange1h(chainId: string, address: string): number | undefined {
  const t = radarInst?.tapes.get(`${chainId}:${address.toLowerCase()}`);
  const s = t?.snaps;
  if (!s || s.length < 2) return undefined;
  const a = s[0];
  const b = s[s.length - 1];
  return a.liquidityUsd > 0 ? (b.liquidityUsd / a.liquidityUsd - 1) * 100 : undefined;
}

/** Live prediction for one token (logs it to the ledger). Pipeline dep. */
export function predictToken(chainId: string, address: string, horizonH: HorizonH = 24): Promise<(PumpPrediction & { pair: TokenPair; candles: Candle[] }) | undefined> {
  return predictTokenWith(
    {
      pairs: dexTokenPairs,
      ohlcv: hourly,
      model: modelFor,
      weights,
      ledger: pumpLedger(),
      extras: (p) => {
        const sc = cachedScan(p.chainId, p.address);
        return { sec: sc?.security, verified: sc?.verified, radar: radarScoreOf(p.chainId, p.address), liqChangePct: liqChange1h(p.chainId, p.address) };
      },
    },
    chainId,
    address,
    horizonH,
  );
}

// ── Alerts ────────────────────────────────────────────────────────────────────────────────────────────────────

let toastBox: HTMLElement | undefined;
function toast(text: string, onClick?: () => void): void {
  if (typeof document === 'undefined') return;
  if (!toastBox || !toastBox.isConnected) {
    toastBox = document.createElement('div');
    toastBox.className = 'cr-toasts';
    document.body.append(toastBox);
  }
  const t = document.createElement('div');
  t.className = 'cr-toast';
  t.textContent = text;
  t.addEventListener('click', () => {
    onClick?.();
    t.remove();
  });
  toastBox.prepend(t);
  while (toastBox.children.length > 4) toastBox.lastElementChild?.remove();
  setTimeout(() => t.remove(), 12_000);
}

function radarNotify(a: RadarAlert): void {
  const why = a.reasons
    .slice(0, 3)
    .map((r) => r.label)
    .join(', ');
  const text = `🚨 Early pump? ${a.symbol} (${chainOf(a.chainId).label}) radar ${a.score}/100 — ${why}. Flow reading, not a forecast.`;
  toast(text, () => openMini('coin-radar'));
  try {
    notifyOut({ kind: 'strategy', source: 'Coin pump radar', title: `Early pump radar · ${a.symbol} ${a.score}/100`, body: `${text} First seen ${new Date(a.firstSeen).toLocaleTimeString()}.`, status: 'ALERT', symbol: a.symbol, ts: a.at, dedupeKey: `radar:${a.key}:${Math.floor(a.at / 1_800_000)}` });
  } catch {
    /* outbox unavailable */
  }
  fire('trademax:coin-radar-alert', { alert: a });
}

// ── History cache (IndexedDB, local only) + retrain ──────────────────────────────────────────────────────────

const DB = 'trademax-pump-history';
function idb(): Promise<IDBDatabase | undefined> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(undefined);
  return new Promise((res) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('series', { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => res(undefined);
  });
}
async function idbAll(): Promise<Series[]> {
  const db = await idb();
  if (!db) return [];
  return new Promise((res) => {
    const q = db.transaction('series').objectStore('series').getAll();
    q.onsuccess = () => res(q.result as Series[]);
    q.onerror = () => res([]);
  });
}
async function idbPut(s: Series): Promise<void> {
  const db = await idb();
  if (!db) return;
  await new Promise<void>((res) => {
    const tx = db.transaction('series', 'readwrite');
    tx.objectStore('series').put(s);
    tx.oncomplete = () => res();
    tx.onerror = () => res();
  });
}

const TRAIN_CHAINS = ['solana', 'base', 'bsc', 'ethereum'];
const MAJORS = /^(W?ETH|W?SOL|USDC|USDT|W?BNB|DAI|WBTC|CBBTC|BTCB|USD1|FDUSD|USDE|JITOSOL|MSOL|STETH|WSTETH)$/i;

/** Collect ≤ maxPools pools' hourly history politely (GeckoTerminal queue), merge with the cache, retrain all horizons. */
async function retrain(maxPools: number, progress: (s: string) => void): Promise<string> {
  const GT = 'https://api.geckoterminal.com/api/v2';
  const cands = new Map<string, TokenPair>();
  for (const c of TRAIN_CHAINS) {
    const net = chainOf(c).gt;
    if (!net) continue;
    for (const path of [`/networks/${net}/trending_pools?include=base_token`, `/networks/${net}/pools?include=base_token&sort=h24_tx_count_desc`]) {
      progress(`Listing pools on ${chainOf(c).label}…`);
      try {
        for (const p of parseGtPools(await getJson(GT + path, 10 * 60_000))) if (!MAJORS.test(p.symbol) && (!p.createdAt || Date.now() - p.createdAt > 3 * 86_400_000)) cands.set(`${p.chainId}:${p.pairAddress}`, p);
      } catch {
        /* skip */
      }
    }
  }
  const have = new Map((await idbAll()).map((s) => [s.id, s]));
  const pick = [...cands.entries()].sort((a, b) => Number(have.has(a[0])) - Number(have.has(b[0]))).slice(0, maxPools);
  let i = 0;
  for (const [id, p] of pick) {
    progress(`History ${++i}/${pick.length}: ${p.symbol} (${chainOf(p.chainId).label})`);
    try {
      const candles = await gtOhlcv(p.chainId, p.pairAddress, 'hour', 1, 1000);
      if (candles.length >= 40) {
        const s: Series = { id, candles, createdAt: p.createdAt };
        have.set(id, s);
        await idbPut(s);
      }
    } catch {
      /* rate limited: keep going */
    }
  }
  const series = [...have.values()];
  const out: Record<number, QuantModel> = {};
  for (const h of HORIZONS) {
    progress(`Training ${h} h model on ${series.length} pools…`);
    await new Promise((r) => setTimeout(r, 0));
    const m0 = trainModel(series, { horizonH: h, source: `GeckoTerminal hourly OHLCV, ${series.length} pools (${TRAIN_CHAINS.join(', ')}), retrained ${new Date().toISOString().slice(0, 10)}` });
    if (m0) out[h] = { ...m0, phaseStudy: phaseStudy(series, { horizonH: h, step: 6 }) };
  }
  if (!Object.keys(out).length) return `Not enough history yet (${series.length} pools cached).`;
  ls()?.setItem(MODEL_KEY, JSON.stringify(out));
  return `Retrained on ${series.length} pools. Accuracy numbers below are out-of-sample (walk-forward).`;
}

// ── Calibration chart (clip-aware labels) ─────────────────────────────────────────────────────────────────────

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
}
const charts = new Set<{ w: number; h: number; labels: Box[] }>();
const CHAR_W = 6.2;

function calChart(bins: readonly CalBin[], width: number, title: string): { svg: string; geo: { w: number; h: number; labels: Box[] } } {
  const W = Math.max(220, Math.floor(width));
  const Hh = 170;
  const m = { l: 34, r: 10, t: 18, b: 26 };
  const maxV = Math.min(1, Math.max(0.05, ...bins.map((b) => Math.max(b.meanP, b.hitRate))) * 1.1);
  const X = (v: number) => m.l + (v / maxV) * (W - m.l - m.r);
  const Y = (v: number) => Hh - m.b - (v / maxV) * (Hh - m.t - m.b);
  const labels: Box[] = [];
  const parts: string[] = [];
  const fits = (b: Box) => b.x >= 0 && b.y >= 0 && b.x + b.w <= W && b.y + b.h <= Hh && !labels.some((o) => b.x < o.x + o.w + 2 && o.x < b.x + b.w + 2 && b.y < o.y + o.h && o.y < b.y + b.h);
  const text = (x: number, y: number, s: string, anchor: 'start' | 'middle' | 'end', cls = 'cr-ax'): void => {
    const w = s.length * CHAR_W;
    const bx = anchor === 'start' ? x : anchor === 'middle' ? x - w / 2 : x - w;
    const b = { x: bx, y: y - 10, w, h: 12, text: s };
    if (!fits(b)) return; // drop rather than overlap or clip
    labels.push(b);
    parts.push(`<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${anchor}" class="${cls}">${esc(s)}</text>`);
  };
  text(m.l, 11, title, 'start', 'cr-axt');
  // Axis title first: ticks that would collide with it are dropped (never drawn overlapping).
  text(W - m.r, Hh - 1, 'predicted →', 'end');
  const step = maxV > 0.5 ? 0.25 : maxV > 0.2 ? 0.1 : maxV > 0.1 ? 0.05 : 0.02;
  for (let v = 0; v <= maxV + 1e-9; v += step) {
    parts.push(`<line x1="${X(v)}" x2="${X(v)}" y1="${m.t}" y2="${Hh - m.b}" class="cr-grid"/><line x1="${m.l}" x2="${W - m.r}" y1="${Y(v)}" y2="${Y(v)}" class="cr-grid"/>`);
    text(X(v), Hh - m.b + 13, pc(v), 'middle');
    text(m.l - 4, Y(v) + 4, pc(v), 'end');
  }
  parts.push(`<line x1="${X(0)}" y1="${Y(0)}" x2="${X(maxV)}" y2="${Y(maxV)}" class="cr-diag"/>`);
  const nMax = Math.max(1, ...bins.map((b) => b.n));
  const pts = bins.map((b) => `${X(b.meanP).toFixed(1)},${Y(b.hitRate).toFixed(1)}`).join(' ');
  if (bins.length > 1) parts.push(`<polyline points="${pts}" class="cr-line"/>`);
  for (const b of bins) parts.push(`<circle cx="${X(b.meanP).toFixed(1)}" cy="${Y(b.hitRate).toFixed(1)}" r="${(2.5 + 4 * Math.sqrt(b.n / nMax)).toFixed(1)}" class="cr-dot"><title>predicted ${pc(b.meanP, 1)} → actual ${pc(b.hitRate, 1)} (N = ${b.n})</title></circle>`);
  const geo = { w: W, h: Hh, labels };
  return { svg: `<svg class="cr-svg" width="${W}" height="${Hh}" viewBox="0 0 ${W} ${Hh}" role="img" aria-label="${esc(title)}"><g>${parts.join('')}</g></svg>`, geo };
}

// ── Window ────────────────────────────────────────────────────────────────────────────────────────────────────

type Tab = 'radar' | 'predict' | 'model';
interface PredRow {
  key: string;
  symbol: string;
  chainId: string;
  address: string;
  pr?: PumpPrediction & { pair: TokenPair };
  ph?: PhaseResult;
  err?: string;
}

const prefs = (() => {
  try {
    return { h: 24 as HorizonH, bg: false, ...(JSON.parse(ls()?.getItem('trademax.coin.radar.v1') ?? '{}') as { h?: HorizonH; bg?: boolean }) };
  } catch {
    return { h: 24 as HorizonH, bg: false };
  }
})();
const savePrefs = () => ls()?.setItem('trademax.coin.radar.v1', JSON.stringify(prefs));
const preds = new Map<string, PredRow>();
let openViews = 0;

/** Tab requested by 'trademax:coin-radar-tab' {tab} (e.g. the pipeline's Model accuracy link) before the window was built. */
let wantTab: Tab | undefined;
const tabSwitchers = new Set<(t: Tab) => void>();
/** Token handed over by 'trademax:coin-radar-predict' before the window was built (scored on build). */
let wantPredict: { chainId: string; address: string; symbol: string } | undefined;
const predictRunners = new Set<(t: { chainId: string; address: string; symbol: string }) => void>();
const isTab = (t: unknown): t is Tab => t === 'radar' || t === 'predict' || t === 'model';

function build(body: HTMLElement): () => void {
  let tab: Tab = wantTab ?? 'radar';
  wantTab = undefined;
  let busy = '';
  openViews++;
  const r = radar();
  r.start();
  body.innerHTML = `<div class="cr-root">
<div class="cr-banner" role="note">⚠️ ${esc(NFA_TEXT)}</div>
<div class="cr-bar"><div class="cr-tabs" role="tablist"><button data-tab="radar" class="on">Early pumps</button><button data-tab="predict">Predictions</button><button data-tab="model">Model accuracy</button></div>
<label class="cr-lab" title="Prediction horizon">Horizon <select class="cr-h">${HORIZONS.map((h) => `<option value="${h}"${h === prefs.h ? ' selected' : ''}>${h} h</option>`).join('')}</select></label>
<label class="cr-lab" title="Keep the radar (and its alerts) running when this window is closed"><input type="checkbox" class="cr-bg"${prefs.bg ? ' checked' : ''}> background</label>
<span class="cr-status"></span></div>
<div class="cr-body"></div></div>`;
  const view = body.querySelector<HTMLElement>('.cr-body')!;
  const status = body.querySelector<HTMLElement>('.cr-status')!;
  const myCharts: Array<{ w: number; h: number; labels: Box[] }> = [];

  const radarHtml = (): string => {
    const rows = r
      .rows()
      .slice(0, 40)
      .map((x) => ({ ...x, ph: radarPhase(x.chainId, x.address) }))
      .sort((a, b) => PHASE_RANK[a.ph?.phase ?? 'none'] - PHASE_RANK[b.ph?.phase ?? 'none'] || b.score - a.score);
    const st = r.status;
    const head = `<div class="cr-note">Watching <b>${st.pools}</b> GeckoTerminal pools (round-robin trades, ≤ ~8 req/min) and <b>${st.mints}</b> new pump.fun mints (PumpPortal socket: <b>${esc(st.socket)}</b>). Score = live flow vs the 15–60 min baseline; alerts at ≥ ${r.alerter.cfg.threshold} with a ${Math.round(r.alerter.cfg.cooldownMs / 60_000)} min cooldown per token. A fast start is not a forecast: most fade.</div>`;
    if (!rows.length) return `${head}<div class="cr-empty">Warming up — collecting swaps…</div>`;
    return `${head}<div class="cr-list">${rows
      .map(
        (x) => `<div class="cr-row">
<div class="cr-tok"><b title="${esc(x.address)}">${esc(x.symbol)}</b><span class="cr-chip">${esc(chainOf(x.chainId).label)}</span>${phaseBadge(x.ph, '1-min tape')}<span class="cr-mut cr-small">${esc(x.source)} · first seen ${ago(x.firstSeen)}</span></div>
<div class="cr-score" style="--v:${x.score}" title="${x.gated ? 'Low activity: score damped' : 'Early-pump score'}"><b>${x.score}</b><i></i></div>
<div class="cr-why">${x.reasons.length ? x.reasons.map((q) => `<span class="cr-reason${q.pts < 0 ? ' neg' : ''}" title="${esc(q.why)}">${esc(q.label)} ${q.pts > 0 ? '+' : ''}${q.pts}</span>`).join('') : '<span class="cr-mut">quiet</span>'}<span class="cr-mut cr-small">5m ${usd(x.features.usd5m)} · ${x.features.trades5m} trades</span></div>
<div class="cr-acts">${acts(x.chainId, x.address, x.pool, x.symbol)}</div></div>`,
      )
      .join('')}</div>`;
  };

  const acts = (chainId: string, address: string, pool: string | undefined, symbol: string) => {
    const d = `data-c="${esc(chainId)}" data-a="${esc(address)}" data-p="${esc(pool ?? '')}" data-s="${esc(symbol)}"`;
    return `<button class="cr-ib" data-act="drawer" ${d} title="Open in the Coin drawer">🗂</button><button class="cr-ib" data-act="safety" ${d} title="Safety: the token's security check (honeypot, taxes, owner powers, holders, LP) in the Coin drawer">🛡</button><button class="cr-ib" data-act="pump" ${d} title="Pump analysis: 3X+ potential, base rate of similar setups and an exit plan (estimates, not advice)">📈</button><button class="cr-ib" data-act="chart" ${d} title="Chart">📊</button><button class="cr-ib" data-act="sell" ${d} title="Sell test (simulated, no funds)">🧪</button><button class="cr-ib" data-act="watch" ${d} title="Add to the watchlist the Auto pipeline scans">★</button><button class="cr-ib" data-act="predict" ${d} title="Predict P(≥2×) / P(≥3×)">🎯</button>`;
  };

  const predictHtml = (): string => {
    const m = modelFor(prefs.h);
    if (!m) return '<div class="cr-empty">No model for this horizon yet — use Model accuracy → Retrain.</div>';
    const e = m.eval2;
    const rows = [...preds.values()].filter((x) => x.pr?.horizonH === prefs.h || x.err || !x.pr).sort((a, b) => PHASE_RANK[a.ph?.phase ?? 'none'] - PHASE_RANK[b.ph?.phase ?? 'none'] || (b.pr?.pump2x ?? -1) - (a.pr?.pump2x ?? -1));
    const head = `<div class="cr-note">Model (${esc(modelOrigin(prefs.h))}): out-of-sample AUC <b>${f2(e.auc)}</b> (≥2×) / <b>${f2(m.eval3.auc)}</b> (≥3×) on <b>${e.n}</b> later rows; base rate ${pc(e.baseRate, 1)} reach ≥2× within ${prefs.h} h. Qualitative adjustment: <b>${pumpLedger().state.qualWeights ? `refit from ${pumpLedger().state.refitN} ledger outcomes` : 'not yet validated'}</b>.</div>
<div class="cr-bar"><button class="cr-go" data-act="score-radar"${busy ? ' disabled' : ''}>Score radar + trending tokens</button><input class="cr-q" placeholder="chain:address (e.g. solana:Mint…)" spellcheck="false"><button class="cr-mini" data-act="score-one">Predict</button><span class="cr-mut cr-small">${esc(busy)}</span></div>`;
    if (!rows.length) return `${head}<div class="cr-empty">Nothing scored yet.</div>`;
    return `${head}<div class="cr-list">${rows
      .map((x) => {
        if (!x.pr) return `<div class="cr-row"><div class="cr-tok"><b>${esc(x.symbol)}</b><span class="cr-chip">${esc(chainOf(x.chainId).label)}</span></div><div class="cr-why cr-mut">${esc(x.err ?? 'scoring…')}</div></div>`;
        const p = x.pr;
        const b = p.confidence.bucket;
        const ec = x.ph ? entryCandidate({ phase: x.ph, pump2x: p.pump2x, earlyScore: p.earlyRadarScore }) : undefined;
        return `<div class="cr-row cr-prow">
<div class="cr-tok"><b title="${esc(x.address)}">${esc(x.symbol)}</b><span class="cr-chip">${esc(chainOf(x.chainId).label)}</span>${phaseBadge(x.ph, 'hourly')}${ec ? `<span class="cr-ec ${ec.ok ? 'ok' : ''}" title="${esc(ec.why.join(' '))}">${ec.ok ? '✓ entry candidate' : '✗ not a candidate'}</span>` : ''}<span class="cr-mut cr-small">liq ${usd(p.pair.liquidityUsd)} · cap ${usd(p.pair.mcap || p.pair.fdv)}</span></div>
<div class="cr-prob" title="Full model (quantitative + qualitative). Quantitative only: ${pc(p.base.pump2x, 1)} / ${pc(p.base.pump3x, 1)}"><span>P(≥2×) <b>${p.blocked ? '0%' : pc(p.pump2x, 1)}</b></span><span>P(≥3×) <b>${p.blocked ? '0%' : pc(p.pump3x, 1)}</b></span><span class="cr-mut cr-small">${p.horizonH} h · ${esc(p.confidence.level)} confidence</span></div>
<div class="cr-why">${p.blocked ? `<span class="cr-reason neg">${esc(p.blocked)}</span>` : ''}${p.topDrivers.map((d) => `<span class="cr-reason${d.logOdds < 0 ? ' neg' : ''}${d.kind === 'qual' && !d.validated ? ' unval' : ''}" title="${esc(d.why)}${d.kind === 'qual' && !d.validated ? ' — not yet validated' : ''}">${esc(d.label)} ${d.logOdds > 0 ? '+' : ''}${d.logOdds.toFixed(2)}</span>`).join('')}<span class="cr-mut cr-small">${b ? `Past tokens scored like this hit ≥2× ${pc(b.hitRate, 0)} of the time (N = ${b.n})` : ''}${p.earlyRadarScore !== undefined ? ` · radar ${p.earlyRadarScore}` : ''}${p.qual.length ? ` · qualitative ${p.qualLogit >= 0 ? '+' : ''}${p.qualLogit.toFixed(2)} log-odds (${p.qualValidated ? 'refit' : 'not yet validated'})` : ''}</span></div>
<div class="cr-acts">${acts(x.chainId, x.address, p.pair.pairAddress, x.symbol)}</div></div>`;
      })
      .join('')}</div>`;
  };

  const evalCard = (e: EvalReport, width: number): string => {
    const ch = calChart(e.calibration, width, `Reliability ≥${e.target}× (${e.horizonH} h, out-of-sample)`);
    myCharts.push(ch.geo);
    charts.add(ch.geo);
    return `<div class="cr-card"><div class="cr-cardh"><b>≥ ${e.target}× within ${e.horizonH} h</b><span class="cr-mut cr-small">${e.series} pools · ${new Date(e.from).toISOString().slice(0, 10)} → ${new Date(e.to).toISOString().slice(0, 10)}</span></div>
<div class="cr-stats">
<div title="Area under the ROC curve on later, unseen rows: 0.5 = coin flip, 1 = perfect ranking"><small>AUC (OOS)</small><b>${f3(e.auc)}</b></div>
<div title="Share of out-of-sample rows that reached the target"><small>Base rate</small><b>${pc(e.baseRate, 1)}</b></div>
<div title="Cross-sectional: at each time, the 10 highest-probability tokens; hit rate vs the base rate of the same snapshots"><small>Precision@10</small><b>${pc(e.p10.precision, 1)}</b><small>vs ${pc(e.p10.base, 1)} · ${e.p10.groups} snaps</small></div>
<div><small>Precision@20</small><b>${pc(e.p20.precision, 1)}</b><small>vs ${pc(e.p20.base, 1)} · ${e.p20.groups} snaps</small></div>
<div title="Highest-probability 10% of all out-of-sample rows"><small>Top decile hit</small><b>${pc(e.topDecile, 1)}</b></div>
<div title="Mean squared error of the probabilities (lower is better) vs always predicting the training base rate"><small>Brier</small><b>${f3(e.brier)}</b><small>base ${f3(e.brierBase)}</small></div>
<div title="Expected calibration error"><small>ECE</small><b>${f3(e.ece)}</b></div>
<div><small>N (OOS)</small><b>${e.n}</b><small>${e.pos} hits</small></div></div>
<div class="cr-chart">${ch.svg}</div>
<details><summary class="cr-small">Walk-forward folds</summary><div class="cr-tw"><table class="cr-t"><tr><th>Test from</th><th>Train N</th><th>Test N</th><th>Hits</th><th>AUC</th></tr>${e.folds.map((f) => `<tr><td>${new Date(f.cut).toISOString().slice(0, 13).replace('T', ' ')}h</td><td>${f.trainN}</td><td>${f.testN}</td><td>${f.testPos}</td><td>${f3(f.auc)}</td></tr>`).join('')}</table></div></details></div>`;
  };

  const phaseCard = (st: NonNullable<QuantModel['phaseStudy']>, h: number): string => {
    const ent = st.filter((r) => isEntryPhase(r.phase as Phase));
    const mov = st.filter((r) => ['mid', 'late', 'exhausted'].includes(r.phase));
    const agg = (rs: typeof st) => {
      const n = rs.reduce((s, r) => s + r.n, 0);
      return { n, rate: n ? rs.reduce((s, r) => s + r.hit2, 0) / n : NaN };
    };
    const a = agg(ent);
    const b = agg(mov);
    return `<div class="cr-card"><div class="cr-cardh"><b>Pump phase — did pre-pump / early entries reach ≥2× within ${h} h more often than chasing?</b><span class="cr-mut cr-small">rule-based, no fitting: every row is out of sample</span></div>
<div class="cr-stats"><div><small>Pre-pump + early</small><b>${pc(a.rate, 1)}</b><small>N = ${a.n}</small></div><div><small>Mid + late + exhausted</small><b>${pc(b.rate, 1)}</b><small>N = ${b.n}</small></div></div>
<div class="cr-tw"><table class="cr-t"><tr><th>Phase at t</th><th>N</th><th>≥2×</th><th>≥3×</th></tr>${st.map((r) => `<tr><td>${esc(PHASE_LABEL[r.phase as Phase] ?? r.phase)}</td><td>${r.n}</td><td>${pc(r.rate2, 1)} (${r.hit2})</td><td>${pc(r.rate3, 1)} (${r.hit3})</td></tr>`).join('')}</table></div></div>`;
  };

  const modelHtml = (): string => {
    myCharts.forEach((g) => charts.delete(g));
    myCharts.length = 0;
    const m = modelFor(prefs.h);
    const width = Math.max(220, view.clientWidth - 40);
    const L = pumpLedger();
    const s = ledgerStats(L.state.entries);
    const half = width >= 640 ? width / 2 - 12 : width;
    const ledgerChart = s.resolved >= 5 ? calChart(s.calibration2, half, 'Live ledger reliability ≥2×') : undefined;
    if (ledgerChart) {
      myCharts.push(ledgerChart.geo);
      charts.add(ledgerChart.geo);
    }
    const hz = Object.entries(s.byHorizon)
      .map(([k, v]) => `${k}: ${v.hit2}/${v.n} hit ≥2× (mean predicted ${pc(v.meanP2, 1)})`)
      .join(' · ');
    return `<div class="cr-honest">Probabilities, not promises. Most meme coins go to zero. Not financial advice.<small>Every number on this tab is out-of-sample: the model is trained on earlier periods and scored on later ones it never saw (walk-forward, purged by the horizon). In-sample fit is never shown as accuracy. Survivorship caveat: pools still listed today are biased toward survivors, so real base rates are likely lower.</small></div>
${
  m
    ? `<div class="cr-note">${esc(m.source)} · ${esc(modelOrigin(prefs.h))} · trained ${new Date(m.trainedAt).toISOString().slice(0, 10)} · features: ${QUANT_FEATURES.map((f) => esc(f.label)).join(', ')}. Labels: peak close ≥ 2× / 3× the close at t within ${m.horizonH} h, future bars only.</div><div class="cr-grid">${evalCard(m.eval2, half)}${evalCard(m.eval3, half)}</div>`
    : '<div class="cr-empty">No model for this horizon.</div>'
}
${m?.phaseStudy?.length ? phaseCard(m.phaseStudy, m.horizonH) : ''}
<div class="cr-card"><div class="cr-cardh"><b>Prediction ledger — live results (full model, qualitative included)</b><span class="cr-mut cr-small">${s.open} open · ${s.resolved} resolved</span></div>
<div class="cr-stats"><div><small>Resolved N</small><b>${s.resolved}</b></div><div><small>Hit ≥2× / ≥3×</small><b>${s.hits2} / ${s.hits3}</b></div><div><small>Base rate</small><b>${pc(s.baseRate2, 1)}</b></div><div title="Full model vs quantitative-only on the same predictions"><small>Brier full / quant</small><b>${f3(s.brier2)} / ${f3(s.brierBase2)}</b></div><div><small>AUC full / quant</small><b>${f2(s.auc2)} / ${f2(s.aucBase2)}</b></div><div><small>Precision@10 / @20</small><b>${pc(s.p10, 0)} / ${pc(s.p20, 0)}</b></div></div>
${hz ? `<div class="cr-small cr-mut">${esc(hz)}</div>` : ''}
${ledgerChart ? `<div class="cr-chart">${ledgerChart.svg}</div>` : `<div class="cr-small cr-mut">Live calibration appears after 5 resolved predictions. Every prediction is logged and checked against the real OHLCV peak once its horizon passes.</div>`}
<div class="cr-small">Qualitative weights: <b>${L.state.qualWeights ? `refit from ${L.state.refitN} outcomes on ${new Date(L.state.refitAt ?? 0).toISOString().slice(0, 10)}` : `documented priors — not yet validated (refit needs N ≥ ${REFIT_MIN_N} resolved; now N = ${s.resolved})`}</b>.</div>
<div class="cr-bar"><button class="cr-mini" data-act="resolve">Resolve due now</button><button class="cr-mini" data-act="refit"${s.resolved < REFIT_MIN_N ? ' disabled' : ''}>Refit qualitative weights</button><button class="cr-mini" data-act="retrain"${busy ? ' disabled' : ''} title="Downloads hourly history of up to 50 pools (≈ 58 GeckoTerminal requests, ~3 min at the free rate limit), cached locally">Retrain from GeckoTerminal history</button><span class="cr-mut cr-small">${esc(busy)}</span></div></div>`;
  };

  const render = () => {
    if (!body.isConnected) return;
    if (tab !== 'radar' && body.contains(document.activeElement) && (document.activeElement as HTMLElement).tagName === 'INPUT') return;
    view.innerHTML = tab === 'radar' ? radarHtml() : tab === 'predict' ? predictHtml() : modelHtml();
    status.textContent = r.status.error ? `⚠ ${r.status.error}` : r.status.lastPoll ? `updated ${ago(r.status.lastPoll)}` : '';
  };
  const onChange = () => tab === 'radar' && render();
  listeners.add(onChange);
  const switchTab = (t: Tab) => {
    tab = t;
    wantTab = undefined;
    body.querySelectorAll<HTMLElement>('[data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
    render();
  };
  tabSwitchers.add(switchTab);

  const scoreList = async (list: Array<{ chainId: string; address: string; symbol: string }>) => {
    for (const t of list) {
      const key = `${t.chainId}:${t.address.toLowerCase()}`;
      preds.set(key, { key, ...t });
    }
    render();
    let i = 0;
    for (const t of list) {
      const key = `${t.chainId}:${t.address.toLowerCase()}`;
      busy = `Scoring ${++i}/${list.length}…`;
      render();
      try {
        const pr = await predictToken(t.chainId, t.address, prefs.h);
        preds.set(key, pr ? { key, ...t, symbol: pr.pair.symbol, pr: { ...pr, candles: [] } as never, ph: phase(pr.candles) } : { key, ...t, err: 'Not enough hourly history (needs > 30 bars) or no pool.' });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        preds.set(key, { key, ...t, err: /failed to fetch|rate limited|429/i.test(msg) ? 'GeckoTerminal rate limit (free tier ~30 req/min) — try again in a minute.' : msg });
      }
      render();
    }
    busy = '';
    render();
  };

  const predictOne = (t: { chainId: string; address: string; symbol: string }) => {
    switchTab('predict');
    void scoreList([t]);
  };
  predictRunners.add(predictOne);
  if (wantPredict) {
    const t = wantPredict;
    wantPredict = undefined;
    setTimeout(() => predictOne(t), 0);
  }

  const onClick = (ev: Event) => {
    const el = (ev.target as HTMLElement).closest<HTMLElement>('[data-tab],[data-act]');
    if (!el) return;
    if (el.dataset.tab) {
      tab = el.dataset.tab as Tab;
      body.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('on', b === el));
      return render();
    }
    const d = { chainId: el.dataset.c ?? '', address: el.dataset.a ?? '' };
    switch (el.dataset.act) {
      case 'safety':
        return fire('trademax:coin-open', { ...d, tab: 'security' });
      case 'pump':
        openMini('coin-pump');
        return fire('trademax:coin-analyze', { ...d, pairAddress: el.dataset.p || undefined, mode: 'pump' });
      case 'drawer':
        return fire('trademax:coin-open', d);
      case 'chart':
        openMini('coin-chart');
        return void setTimeout(() => fire('trademax:coin-chart', { ...d, pairAddress: el.dataset.p || undefined }), 120);
      case 'sell':
        openMini('coin-selltest');
        return fire('trademax:coin-action', { action: 'sell-test', ...d });
      case 'watch': {
        try {
          const list = JSON.parse(ls()?.getItem(WATCH_KEY) ?? '[]') as Array<{ chainId: string; address: string }>;
          if (!list.some((x) => x.chainId === d.chainId && x.address.toLowerCase() === d.address.toLowerCase())) list.push({ ...d, symbol: el.dataset.s ?? '', added: Date.now() } as never);
          ls()?.setItem(WATCH_KEY, JSON.stringify(list));
          toast(`★ ${el.dataset.s ?? d.address} added to the watchlist (Auto pipeline source "Watchlist").`);
          fire('trademax:coin-watch-add', { ...d, symbol: el.dataset.s ?? '' });
        } catch {
          /* storage */
        }
        return;
      }
      case 'predict':
        tab = 'predict';
        body.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('on', (b as HTMLElement).dataset.tab === 'predict'));
        return void scoreList([{ ...d, symbol: el.dataset.s ?? d.address.slice(0, 6) }]);
      case 'score-radar': {
        const rows = r
          .rows()
          .filter((x) => chainOf(x.chainId).gt)
          .slice(0, 12);
        return void scoreList(rows.map((x) => ({ chainId: x.chainId, address: x.address, symbol: x.symbol })));
      }
      case 'score-one': {
        const q = (body.querySelector<HTMLInputElement>('.cr-q')?.value ?? '').trim();
        const m = /^([a-z0-9-]+):(.+)$/i.exec(q);
        if (!m) return toast('Enter chain:address, e.g. solana:Mint… or base:0x…');
        return void scoreList([{ chainId: m[1].toLowerCase(), address: m[2].trim(), symbol: m[2].trim().slice(0, 6) }]);
      }
      case 'resolve':
        busy = 'Resolving…';
        render();
        return void resolveDue(pumpLedger(), hourly).then((n) => {
          busy = `${n} resolved`;
          render();
        });
      case 'refit': {
        const w = pumpLedger().refit();
        toast(w ? 'Qualitative weights refit from the ledger.' : `Not enough resolved outcomes yet (need ${REFIT_MIN_N}).`);
        return render();
      }
      case 'retrain':
        busy = 'Starting…';
        render();
        return void retrain(50, (s) => {
          busy = s;
          render();
        }).then(
          (msg) => {
            busy = '';
            toast(msg);
            render();
          },
          (e) => {
            busy = '';
            toast(`Retrain failed: ${e instanceof Error ? e.message : String(e)}`);
            render();
          },
        );
    }
  };
  const onCtl = (ev: Event) => {
    const t = ev.target as HTMLElement;
    if (t.classList.contains('cr-h')) {
      prefs.h = Number((t as HTMLSelectElement).value) as HorizonH;
      savePrefs();
      render();
    } else if (t.classList.contains('cr-bg')) {
      prefs.bg = (t as HTMLInputElement).checked;
      savePrefs();
    }
  };
  body.addEventListener('click', onClick);
  body.addEventListener('change', onCtl);
  let rw = 0;
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => tab === 'model' && Math.abs(view.clientWidth - rw) > 24 && ((rw = view.clientWidth), render())) : undefined;
  ro?.observe(view);
  const iv = setInterval(() => tab === 'model' || render(), 5_000);
  render();
  if (tab !== 'radar') switchTab(tab);
  return () => {
    tabSwitchers.delete(switchTab);
    predictRunners.delete(predictOne);
    listeners.delete(onChange);
    body.removeEventListener('click', onClick);
    body.removeEventListener('change', onCtl);
    ro?.disconnect();
    clearInterval(iv);
    myCharts.forEach((g) => charts.delete(g));
    openViews--;
    if (!openViews && !prefs.bg) r.stop();
  };
}

// ── Mount ─────────────────────────────────────────────────────────────────────────────────────────────────────

let mounted = false;
export function mountCoinRadar(): void {
  if (mounted || typeof document === 'undefined') return;
  mounted = true;
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key: 'coin-radar', title: '🚨 Pump radar — early pumps & predictions', build } }));
  // Open on a given tab: 'trademax:coin-radar-tab' {tab:'radar'|'predict'|'model'} (after 'trademax:mini-open').
  document.addEventListener('trademax:coin-radar-tab', (e) => {
    const t = (e as CustomEvent<{ tab?: unknown }>).detail?.tab;
    if (!isTab(t)) return;
    if (tabSwitchers.size) tabSwitchers.forEach((f) => f(t));
    else wantTab = t;
  });
  document.addEventListener('trademax:coin-radar-predict', (e) => {
    const d = (e as CustomEvent<{ chainId?: unknown; address?: unknown; symbol?: unknown }>).detail;
    if (typeof d?.chainId !== 'string' || typeof d.address !== 'string' || !d.chainId || !d.address) return;
    const t = { chainId: d.chainId, address: d.address, symbol: typeof d.symbol === 'string' ? d.symbol : '' };
    if (predictRunners.size) predictRunners.forEach((f) => f(t));
    else wantPredict = t;
  });
  if (prefs.bg) radar().start();
  // Resolve due ledger entries every 10 min (≤ 6 GeckoTerminal calls per run).
  setInterval(() => void resolveDue(pumpLedger(), hourly), 10 * 60_000);
  setTimeout(() => void resolveDue(pumpLedger(), hourly), 30_000);
  // Live-check hook: label boxes of every visible calibration chart (placed inside their clip, without overlap).
  (window as unknown as { __coinRadarLabels?: () => Array<{ w: number; h: number; labels: Box[] }> }).__coinRadarLabels = () => [...charts];
  // Exposed for the pipeline / console.
  (window as unknown as { __coinRadar?: unknown }).__coinRadar = { predictToken, radarScoreOf, radarRows, modelFor, ledger: pumpLedger };
}

/** Test hook: candles for one ledger entry. */
export const _hourly = (chainId: string, pool: string): Promise<Candle[]> => hourly(chainId, pool);

const CSS = `
.cr-root{container-type:inline-size;display:flex;flex-direction:column;gap:6px;height:100%;min-height:0;overflow:auto;font:12px/1.4 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--text,#e6e6e6);padding:6px;box-sizing:border-box}
.cr-banner{border-radius:10px;padding:6px 10px;font-weight:600;background:linear-gradient(135deg,rgba(255,179,0,.16),rgba(239,83,80,.12));border:1px solid rgba(255,179,0,.35);color:#ffe0a3;overflow-wrap:anywhere}
.cr-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:6px;border-radius:10px;background:linear-gradient(135deg,rgba(255,255,255,.06),rgba(255,255,255,.02));border:1px solid rgba(255,255,255,.08);backdrop-filter:blur(10px);min-width:0}
.cr-root input,.cr-root select{background:rgba(0,0,0,.25);color:inherit;border:1px solid rgba(255,255,255,.12);border-radius:7px;padding:3px 6px;font:inherit;min-width:0}
.cr-q{flex:1 1 160px}
.cr-tabs{display:flex;gap:4px;flex-wrap:wrap}
.cr-tabs button,.cr-mini{background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.1);color:inherit;border-radius:8px;padding:3px 9px;cursor:pointer;font:inherit;white-space:nowrap}
.cr-tabs button.on{background:rgba(38,166,154,.28);font-weight:600}
.cr-mini[disabled],.cr-go[disabled]{opacity:.5;cursor:default}
.cr-go{background:linear-gradient(135deg,#26a69a,#00897b);border:0;color:#fff;border-radius:8px;padding:4px 10px;font-weight:600;cursor:pointer;white-space:nowrap}
.cr-lab{display:flex;gap:4px;align-items:center;white-space:nowrap}
.cr-status{margin-left:auto;font-size:11px;opacity:.7;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cr-note{font-size:11.5px;opacity:.85;padding:2px 4px;overflow-wrap:anywhere}
.cr-empty{padding:16px;text-align:center;opacity:.6}
.cr-list{display:flex;flex-direction:column;gap:4px}
.cr-row{display:grid;grid-template-columns:minmax(90px,1.1fr) 56px minmax(0,3fr) auto;gap:8px;align-items:center;padding:6px 8px;border-radius:10px;background:rgba(255,255,255,.035);border:1px solid rgba(255,255,255,.07);min-width:0}
.cr-prow{grid-template-columns:minmax(90px,1.1fr) minmax(96px,auto) minmax(0,3fr) auto}
.cr-tok{display:flex;flex-direction:column;gap:1px;min-width:0}.cr-tok b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cr-chip{align-self:flex-start;font-size:10px;padding:0 5px;border-radius:6px;background:rgba(66,165,245,.15);color:#90caf9;white-space:nowrap}
.cr-score{--v:0;position:relative;height:30px;border-radius:8px;background:rgba(0,0,0,.25);overflow:hidden;display:flex;align-items:center;justify-content:center}
.cr-score i{position:absolute;left:0;bottom:0;top:0;width:calc(var(--v)*1%);background:linear-gradient(90deg,rgba(38,166,154,.35),rgba(255,179,0,.55))}
.cr-score b{position:relative;font-size:14px}
.cr-prob{display:flex;flex-direction:column;gap:1px;white-space:nowrap}
.cr-why{display:flex;flex-wrap:wrap;gap:3px;min-width:0;align-items:center}
.cr-reason{font-size:10.5px;padding:1px 6px;border-radius:8px;background:rgba(38,166,154,.16);color:#80cbc4;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis;cursor:help}
.cr-reason.neg{background:rgba(239,83,80,.16);color:#ef9a9a}
.cr-reason.unval{border:1px dashed rgba(255,179,0,.6)}
.cr-acts{display:flex;gap:2px;flex-wrap:nowrap}
.cr-ib{background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.1);color:inherit;border-radius:6px;width:24px;height:24px;padding:0;cursor:pointer;font-size:12px;line-height:1}
.cr-ib:hover{background:rgba(255,255,255,.14)}
.cr-ph{align-self:flex-start;font-size:10px;padding:0 6px;border-radius:8px;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis;cursor:help;background:rgba(255,255,255,.08)}
.ph-pre-pump,.ph-early{background:rgba(38,166,154,.25);color:#80cbc4;font-weight:600}.ph-mid{background:rgba(255,179,0,.16);color:#ffcc80}.ph-late,.ph-exhausted{background:rgba(239,83,80,.18);color:#ef9a9a}
.cr-ec{align-self:flex-start;font-size:10px;opacity:.75;white-space:nowrap;cursor:help}.cr-ec.ok{color:#80cbc4;opacity:1;font-weight:600}
.cr-mut{opacity:.62}.cr-small{font-size:11px}
.cr-honest{border-radius:10px;padding:8px 10px;background:linear-gradient(135deg,rgba(239,83,80,.14),rgba(255,179,0,.1));border:1px solid rgba(239,83,80,.35);font-weight:700;font-size:13px;display:flex;flex-direction:column;gap:3px;overflow-wrap:anywhere}
.cr-honest small{font-weight:400;font-size:11px;opacity:.85}
.cr-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:8px}
.cr-card{border-radius:10px;background:linear-gradient(160deg,rgba(30,36,44,.75),rgba(18,22,28,.75));border:1px solid rgba(255,255,255,.09);padding:8px;display:flex;flex-direction:column;gap:6px;min-width:0;backdrop-filter:blur(8px)}
.cr-cardh{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}
.cr-stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(104px,1fr));gap:5px}
.cr-stats>div{background:rgba(0,0,0,.18);border:1px solid rgba(255,255,255,.06);border-radius:8px;padding:4px 6px;display:flex;flex-direction:column;min-width:0}
.cr-stats small{opacity:.62;font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.cr-stats b{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cr-chart{overflow:hidden;border-radius:8px;background:rgba(0,0,0,.2)}
.cr-svg{display:block;max-width:100%}
.cr-svg .cr-grid{stroke:rgba(255,255,255,.06)}.cr-svg .cr-diag{stroke:rgba(255,255,255,.35);stroke-dasharray:4 3}
.cr-svg .cr-line{fill:none;stroke:#26a69a;stroke-width:1.5}.cr-svg .cr-dot{fill:#ffb300;fill-opacity:.85;stroke:#1b1f24}
.cr-svg .cr-ax{fill:rgba(230,230,230,.6);font:10px system-ui,sans-serif}.cr-svg .cr-axt{fill:rgba(230,230,230,.85);font:600 10.5px system-ui,sans-serif}
.cr-tw{overflow:auto;max-height:180px}
.cr-t{width:100%;border-collapse:collapse;white-space:nowrap}.cr-t th,.cr-t td{padding:2px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.05)}.cr-t th:first-child,.cr-t td:first-child{text-align:left}
@container (max-width:560px){.cr-row,.cr-prow{grid-template-columns:minmax(0,1fr) auto}.cr-why{grid-column:1/-1}.cr-acts{grid-column:1/-1;justify-content:flex-end}.cr-score{width:56px}}
.cr-toasts{position:fixed;right:16px;bottom:16px;z-index:10000;display:flex;flex-direction:column;gap:6px;max-width:min(420px,calc(100vw - 32px))}
.cr-toast{background:rgba(20,28,38,.96);color:#e6edf3;border:1px solid rgba(255,255,255,.12);border-left:4px solid #ffb300;border-radius:8px;padding:8px 10px;font:12px system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.45);backdrop-filter:blur(10px);cursor:pointer;overflow-wrap:anywhere}
`;
