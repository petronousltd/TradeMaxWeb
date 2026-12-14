/**
 * Coin tab "Analysis" ribbon group: Pump analysis (3X+ potential score with evidence + historical base rate),
 * Exit planner (stop, take-profit ladder, trailing / time stop, liquidity-based size cap, drawn on a candle chart),
 * LP monitor (watched pairs, liquidity history, price-adjusted drop / add detection, lock / burn status, LP Mint /
 * Burn logs, alerts) and the New pools feed. Estimates are labelled as estimates; not financial advice.
 *
 * Events: listens to 'trademax:coin-analyze' {chainId, address?, pairAddress?, mode?: 'pump' | 'exit'} to open a
 * token here; dispatches 'trademax:coin-open' {chainId, address} (open in the Coin drawer) and
 * 'trademax:coin-lp-alert' {alert} for every LP alert (also forwarded to the app's notification outbox).
 */
import { dexSearch, deepScan, getJson, gtOhlcv, gtPools } from '../coin/api';
import { chainOf, CHAINS, explorerUrl, dexscreenerUrl } from '../coin/chains';
import { coinKey, dextoolsKey } from '../coin/keys';
import { bestPairs, parseGtPools, type Candle, type TokenPair } from '../coin/parsers';
import { safetyScore } from '../coin/scoring';
import { exitPlan, featuresNow, impactPct, pumpScore, setupStudy, studyCaption, ATR_BUCKETS, DD_BUCKETS, DEFAULT_LADDER, RET_BUCKETS, SURGE_BUCKETS, bucketsOf, type ExitPlan, type PumpScore, type StudyResult, type TpStep } from '../coin/pumpModel';
import { adjustedChangePct, clampPoll, fetchLpLogs, lockStatus, lpWatcher, newPoolRows, pairKey, type LockStatus, type LpAlert, type LpLog, type NewPoolRow } from '../coin/lpWatch';
import { notifyOut } from '../notify/outbox';

// ── Formatting ────────────────────────────────────────────────────────────────────────────────────────────────

const esc = (s: unknown) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' })[c] as string);
function usd(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '—';
  const a = Math.abs(n);
  if (a >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
}
function price(n: number): string {
  if (!(n > 0) || !Number.isFinite(n)) return '—';
  if (n >= 1) return `$${n.toLocaleString(undefined, { maximumFractionDigits: n >= 1000 ? 0 : 4 })}`;
  const z = Math.floor(-Math.log10(n));
  if (z >= 4) return `$0.0<sub>${z}</sub>${(n * 10 ** (z + 3)).toFixed(0)}`;
  return `$${n.toPrecision(4)}`;
}
const priceTxt = (n: number) => price(n).replace(/<sub>(\d+)<\/sub>/, '{$1}');
const pct = (n: number, d = 1) => (Number.isFinite(n) ? `<span class="${n > 0 ? 'cp-up' : n < 0 ? 'cp-dn' : ''}">${n > 0 ? '+' : ''}${n.toFixed(d)}%</span>` : '—');
const fr = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(0)}%` : '—');
const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
function ago(t: number): string {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return `${Math.round(s)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
function ageTxt(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  const m = ms / 60_000;
  if (m < 60) return `${Math.max(1, Math.round(m))}m`;
  if (m < 1440) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
}
const isAddr = (q: string) => /^0x[0-9a-fA-F]{40}$/.test(q) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(q);
const openInDrawer = (chainId: string, address: string) => document.dispatchEvent(new CustomEvent('trademax:coin-open', { detail: { chainId, address } }));
const NFA = '<span class="cp-nfa" title="Scores and base rates describe the past and current data; they cannot predict a specific token. Do your own research.">Estimates only · not financial advice</span>';

// ── Shared toast / sound / outbox sink ─────────────────────────────────────────────────────────────────────────

let toastBox: HTMLElement | undefined;
function toast(text: string, level: 'danger' | 'warn' | 'info' = 'info'): void {
  if (!toastBox || !toastBox.isConnected) {
    toastBox = document.createElement('div');
    toastBox.className = 'cp-toasts';
    document.body.append(toastBox);
  }
  const t = document.createElement('div');
  t.className = `cp-toast cp-t-${level}`;
  t.textContent = text;
  t.addEventListener('click', () => t.remove());
  toastBox.prepend(t);
  while (toastBox.children.length > 4) toastBox.lastElementChild?.remove();
  setTimeout(() => t.remove(), level === 'danger' ? 20_000 : 8_000);
}

let audio: AudioContext | undefined;
function beep(level: 'danger' | 'warn' | 'info'): void {
  try {
    audio ??= new AudioContext();
    const tones = level === 'danger' ? [880, 660, 880, 660] : level === 'warn' ? [740, 560] : [620];
    tones.forEach((f, i) => {
      const o = audio!.createOscillator();
      const g = audio!.createGain();
      o.frequency.value = f;
      o.type = level === 'danger' ? 'square' : 'sine';
      const t0 = audio!.currentTime + i * 0.16;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.15, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.14);
      o.connect(g).connect(audio!.destination);
      o.start(t0);
      o.stop(t0 + 0.15);
    });
  } catch {
    /* audio not available */
  }
}

/** The alert sink the app's notification system uses: toast + optional sound + outbox (Telegram / WhatsApp / email filters apply) + DOM event. */
export function coinLpNotify(a: LpAlert): void {
  toast(a.text, a.level);
  if (lpWatcher().state.cfg.sound && a.level !== 'info') beep(a.level);
  try {
    notifyOut({ kind: 'strategy', source: 'Coin LP monitor', title: `LP ${a.kind.toUpperCase()} · ${a.symbol}`, body: a.text, status: a.level === 'danger' ? 'ALERT' : a.kind.toUpperCase(), symbol: a.symbol, ts: a.t, dedupeKey: a.id });
  } catch {
    /* outbox not available (tests / web build without desktop) */
  }
  document.dispatchEvent(new CustomEvent('trademax:coin-lp-alert', { detail: { alert: a } }));
}

// ── Token picker ────────────────────────────────────────────────────────────────────────────────────────────

function pickerHtml(placeholder: string): string {
  return `<div class="cp-bar"><input type="search" class="cp-q" placeholder="${esc(placeholder)}" title="Token name, symbol, token address or pair address (any chain DexScreener lists)"><button class="cp-go" data-a="search">Search</button><span class="cp-status"></span></div><div class="cp-results"></div>`;
}

async function searchPairs(q: string): Promise<TokenPair[]> {
  const res = await dexSearch(q);
  const low = q.toLowerCase();
  const exact = res.filter((p) => p.address.toLowerCase() === low || p.pairAddress.toLowerCase() === low);
  if (exact.length) {
    const byPair = exact.find((p) => p.pairAddress.toLowerCase() === low);
    return byPair ? [byPair] : [...exact].sort((a, b) => b.liquidityUsd - a.liquidityUsd);
  }
  return bestPairs(res)
    .sort((a, b) => b.liquidityUsd - a.liquidityUsd)
    .slice(0, 10);
}

function resultsHtml(list: TokenPair[]): string {
  if (!list.length) return '<div class="cp-mut cp-pad">No pairs found.</div>';
  return `<div class="cp-list">${list
    .map(
      (p, i) =>
        `<button class="cp-li" data-pick="${i}" title="${esc(`${p.name} · ${p.dexId} · pair ${p.pairAddress}`)}">${p.imageUrl ? `<img src="${esc(p.imageUrl)}" width="16" height="16" class="cp-ico" alt="">` : ''}<b>${esc(p.symbol)}</b><small>/${esc(p.quoteSymbol)}</small><span class="cp-chain">${esc(chainOf(p.chainId).label)}</span><span class="cp-mut">${esc(p.dexId)}</span><span class="cp-r">${price(p.priceUsd)} · liq ${usd(p.liquidityUsd)} · cap ${usd(p.mcap || p.fdv)}</span></button>`,
    )
    .join('')}</div>`;
}

// ── Historical study (cached per chain) ─────────────────────────────────────────────────────────────────────────

const seriesCache = new Map<string, { at: number; series: Candle[][]; pools: number }>();

async function studySeries(chainId: string, exclude: string, onProgress: (txt: string) => void): Promise<Candle[][]> {
  const hit = seriesCache.get(chainId);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.series;
  const net = chainOf(chainId).gt;
  if (!net) return [];
  onProgress('Listing pools…');
  const [trend, top] = await Promise.all([gtPools('trending', chainId).catch(() => [] as TokenPair[]), getJson(`https://api.geckoterminal.com/api/v2/networks/${net}/pools?include=base_token&page=1`, 30 * 60_000).then(parseGtPools).catch(() => [] as TokenPair[])]);
  // Mix trending (selected for recent moves) with top-volume pools to dilute the selection bias.
  const seen = new Set<string>([exclude.toLowerCase()]);
  const pools: TokenPair[] = [];
  for (let i = 0; i < Math.max(trend.length, top.length) && pools.length < 14; i++) {
    for (const p of [trend[i], top[i]]) {
      if (!p || seen.has(p.pairAddress.toLowerCase()) || seen.has(p.address.toLowerCase())) continue;
      seen.add(p.pairAddress.toLowerCase());
      seen.add(p.address.toLowerCase());
      pools.push(p);
    }
  }
  const series: Candle[][] = [];
  let k = 0;
  for (const p of pools) {
    onProgress(`Loading history ${++k}/${pools.length} (GeckoTerminal, ~2 s each)…`);
    // One retry: a 429 makes the request queue back off the host, so the retry waits its turn.
    const c = await gtOhlcv(chainId, p.pairAddress, 'hour', 1, 1000).catch(() => gtOhlcv(chainId, p.pairAddress, 'hour', 1, 1000).catch(() => [] as Candle[]));
    if (c.length >= 200) series.push(c);
  }
  seriesCache.set(chainId, { at: Date.now(), series, pools: pools.length });
  return series;
}

// ── Chart (candles + plan levels, log scale) ──────────────────────────────────────────────────────────────────

function drawPlan(cv: HTMLCanvasElement | null, candles: readonly Candle[], plan?: ExitPlan): void {
  if (!cv) return;
  const c = candles.slice(-180);
  const W = Math.max(320, (cv.parentElement?.clientWidth ?? 640) - 2);
  const H = 300;
  const dpr = window.devicePixelRatio || 1;
  cv.width = W * dpr;
  cv.height = H * dpr;
  cv.style.width = `${W}px`;
  cv.style.height = `${H}px`;
  const g = cv.getContext('2d');
  if (!g) return;
  g.scale(dpr, dpr);
  g.clearRect(0, 0, W, H);
  g.font = '10px system-ui,sans-serif';
  if (c.length < 2) {
    g.fillStyle = '#999';
    g.fillText('No candle history from GeckoTerminal for this pool.', 10, 20);
    return;
  }
  const levels = plan ? [plan.stop, plan.entry, ...plan.targets.map((t) => t.price)] : [];
  let lo = Math.min(...c.map((x) => x.l), ...levels.filter((x) => x > 0));
  let hi = Math.max(...c.map((x) => x.h), ...levels);
  lo = Math.max(lo * 0.97, 1e-30);
  hi *= 1.03;
  const padR = 78;
  const padT = 8;
  const mainH = H - 52;
  const y = (v: number) => padT + (1 - (Math.log(v) - Math.log(lo)) / (Math.log(hi) - Math.log(lo))) * (mainH - padT);
  const bw = (W - padR) / c.length;
  // Volume
  const vmax = Math.max(...c.map((x) => x.v)) || 1;
  for (let i = 0; i < c.length; i++) {
    const x = c[i];
    const vh = (x.v / vmax) * 40;
    g.fillStyle = x.c >= x.o ? 'rgba(38,166,154,.35)' : 'rgba(239,83,80,.35)';
    g.fillRect(i * bw + 1, H - vh - 2, Math.max(1, bw - 2), vh);
  }
  for (let i = 0; i < c.length; i++) {
    const x = c[i];
    const up = x.c >= x.o;
    g.strokeStyle = g.fillStyle = up ? '#26a69a' : '#ef5350';
    const cx = i * bw + bw / 2;
    g.beginPath();
    g.moveTo(cx, y(x.h));
    g.lineTo(cx, y(x.l));
    g.stroke();
    const top = y(Math.max(x.o, x.c));
    g.fillRect(i * bw + 1, top, Math.max(1, bw - 2), Math.max(1, y(Math.min(x.o, x.c)) - top));
  }
  const line = (v: number, color: string, label: string, dash: number[] = []) => {
    if (!(v > 0)) return;
    const yy = y(v);
    g.setLineDash(dash);
    g.strokeStyle = color;
    g.beginPath();
    g.moveTo(0, yy);
    g.lineTo(W - padR, yy);
    g.stroke();
    g.setLineDash([]);
    g.fillStyle = color;
    g.fillRect(W - padR + 2, yy - 7, padR - 4, 14);
    g.fillStyle = '#0d1117';
    g.fillText(label, W - padR + 5, yy + 3.5);
  };
  if (plan) {
    line(plan.stop, '#ef5350', `SL ${priceTxt(plan.stop)}`, [4, 3]);
    line(plan.entry, '#e0e0e0', `IN ${priceTxt(plan.entry)}`);
    const greens = ['#81c784', '#4caf50', '#2e7d32', '#1b5e20'];
    plan.targets.forEach((t, i) => line(t.price, greens[i % greens.length], `${t.mult}× ${t.sellPct}%`, [6, 3]));
  }
  // Price axis ticks
  g.fillStyle = '#8b949e';
  for (let k = 0; k <= 4; k++) {
    const v = Math.exp(Math.log(lo) + ((Math.log(hi) - Math.log(lo)) * k) / 4);
    g.fillText(priceTxt(v), 4, y(v) - 2);
  }
  g.fillText(`Hourly · log scale · last ${c.length} bars`, 4, H - 44);
}

// ── Pump analysis / Exit planner window ───────────────────────────────────────────────────────────────────────

interface Analysis {
  pair: TokenPair;
  candles: Candle[];
  score?: PumpScore;
  gates: string[];
  sellTax?: number;
  lock?: LockStatus;
  study?: StudyResult;
  studying?: string;
  scanErr?: string;
}

interface PlanCfg {
  entry?: number;
  ladder: TpStep[];
  atrMult: number;
  maxImpact: number;
  horizon: number;
}

const views = new Set<{ mode: 'pump' | 'exit'; load: (chainId: string, addr: string) => void }>();

function buildAnalysis(body: HTMLElement, mode: 'pump' | 'exit'): () => void {
  body.classList.add('cp-root');
  body.innerHTML = `${pickerHtml(mode === 'pump' ? 'Search a token or paste an address to analyse its 3X+ potential…' : 'Search a token or paste an address to plan the exit…')}<div class="cp-out"></div>`;
  const q = body.querySelector<HTMLInputElement>('.cp-q')!;
  const st = body.querySelector<HTMLElement>('.cp-status')!;
  const res = body.querySelector<HTMLElement>('.cp-results')!;
  const out = body.querySelector<HTMLElement>('.cp-out')!;
  let list: TokenPair[] = [];
  let cur: Analysis | undefined;
  let alive = true;
  const pc: PlanCfg = { ladder: DEFAULT_LADDER.map((s) => ({ ...s })), atrMult: 2.5, maxImpact: 2, horizon: 7 };

  const plan = (): ExitPlan | undefined => {
    if (!cur || !(cur.pair.priceUsd > 0)) return undefined;
    return exitPlan({ entry: pc.entry ?? cur.pair.priceUsd, candles: cur.candles, liquidityUsd: cur.pair.liquidityUsd, ladder: pc.ladder, atrMult: pc.atrMult, maxImpactPct: pc.maxImpact, medianDays: cur.study?.medianDaysToPeak, fallbackDays: Math.min(3, pc.horizon), sellTax: cur.sellTax });
  };

  const render = () => {
    if (!alive) return;
    if (!cur) {
      out.innerHTML = '';
      return;
    }
    const a = cur;
    const p = a.pair;
    const pl = plan();
    const head = `<div class="cp-head"><div class="cp-title">${p.imageUrl ? `<img src="${esc(p.imageUrl)}" width="22" height="22" class="cp-ico" alt="">` : ''}<b>${esc(p.symbol)}</b><small>/${esc(p.quoteSymbol)} · ${esc(chainOf(p.chainId).label)} · ${esc(p.dexId)}</small></div><div class="cp-px" title="Current price (DexScreener)">${price(p.priceUsd)} ${pct(p.chg.h24)}</div>
<div class="cp-acts"><button class="cp-mini" data-a="drawer" title="Open this token in the Coin scanner drawer">Open in scanner</button><button class="cp-mini" data-a="watch" title="Track this pair's liquidity in the LP monitor">${lpWatcher().isWatched(p.chainId, p.pairAddress) ? '✓ LP watched' : '💧 Watch LP'}</button><a class="cp-mini" href="${esc(dexscreenerUrl(p.chainId, p.pairAddress))}" target="_blank" rel="noopener noreferrer">DexScreener ↗</a>${explorerUrl(p.chainId, p.address) ? `<a class="cp-mini" href="${esc(explorerUrl(p.chainId, p.address))}" target="_blank" rel="noopener noreferrer">Explorer ↗</a>` : ''}<button class="cp-mini" data-a="refresh" title="Reload pair, candles and security data">↻</button></div></div>`;
    out.innerHTML = `${head}${mode === 'pump' ? scoreHtml(a) + studyHtml(a, pc) : ''}${planHtml(a, pl, pc, mode)}<div class="cp-foot">${NFA}</div>`;
    drawPlan(out.querySelector<HTMLCanvasElement>('.cp-chart'), a.candles, pl);
  };

  const load = async (p: TokenPair) => {
    res.innerHTML = '';
    pc.entry = undefined;
    cur = { pair: p, candles: [], gates: [] };
    st.innerHTML = '<i class="cp-spin"></i> Loading candles and security…';
    render();
    const a = cur;
    const [candles, scan] = await Promise.all([
      gtOhlcv(p.chainId, p.pairAddress, 'hour', 1, 1000).catch(() => [] as Candle[]),
      deepScan(p, { code: false, dextoolsKey: dextoolsKey(), birdeyeKey: coinKey('birdeyeKey'), bitqueryKey: coinKey('bitqueryKey') }).catch((e: unknown) => {
        a.scanErr = e instanceof Error ? e.message : String(e);
        return undefined;
      }),
    ]);
    if (cur !== a) return;
    a.candles = candles;
    const sec = scan?.security;
    a.gates = scan ? safetyScore({ pair: p, sec, code: scan.code, evm: !!chainOf(p.chainId).evm }).gates : [];
    a.sellTax = sec?.sellTax;
    a.lock = lockStatus(sec);
    a.score = pumpScore(p, candles, sec, a.gates);
    st.textContent = `${candles.length} hourly candles · security: ${scan?.answered.join(', ') || 'none'}`;
    render();
  };

  const runStudy = async () => {
    const a = cur;
    if (!a) return;
    a.studying = 'Starting…';
    render();
    try {
      const series = await studySeries(a.pair.chainId, a.pair.pairAddress, (t) => {
        a.studying = t;
        if (cur === a) render();
      });
      a.study = setupStudy(series, a.candles.length >= 96 ? featuresNow(a.candles) : undefined, { target: 3, horizonBars: pc.horizon * 24 });
    } catch (e) {
      st.textContent = `Study failed: ${e instanceof Error ? e.message : String(e)}`;
    }
    a.studying = undefined;
    if (cur === a) render();
  };

  const doSearch = async () => {
    const v = q.value.trim();
    if (!v) return;
    st.innerHTML = '<i class="cp-spin"></i> Searching DexScreener…';
    try {
      list = await searchPairs(v);
      st.textContent = `${list.length} pair${list.length === 1 ? '' : 's'}`;
      if (list.length === 1 && isAddr(v)) void load(list[0]);
      else res.innerHTML = resultsHtml(list);
    } catch (e) {
      st.textContent = `Search failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  };

  body.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const pick = t.closest<HTMLElement>('[data-pick]');
    if (pick) return void load(list[Number(pick.dataset.pick)]);
    const b = t.closest<HTMLElement>('[data-a]');
    if (!b) return;
    const act = b.dataset.a;
    if (act === 'search') void doSearch();
    else if (act === 'study') void runStudy();
    else if (act === 'refresh' && cur) void load(cur.pair);
    else if (act === 'drawer' && cur) openInDrawer(cur.pair.chainId, cur.pair.address);
    else if (act === 'watch' && cur) {
      lpWatcher().watch(cur.pair);
      lpWatcher().start();
      toast(`Watching ${cur.pair.symbol} liquidity (LP monitor)`);
      render();
    } else if (act === 'addtp') {
      const last = pc.ladder[pc.ladder.length - 1];
      pc.ladder.push({ mult: last ? last.mult * 2 : 2, sellPct: 10 });
      render();
    } else if (act === 'deltp') {
      pc.ladder.splice(Number(b.dataset.i), 1);
      render();
    } else if (act === 'reset') {
      pc.ladder = DEFAULT_LADDER.map((s) => ({ ...s }));
      pc.entry = undefined;
      pc.atrMult = 2.5;
      pc.maxImpact = 2;
      render();
    }
  });
  body.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement;
    const n = Number(t.value);
    const k = t.dataset.p;
    if (!k) return;
    if (k === 'entry') pc.entry = n > 0 ? n : undefined;
    else if (k === 'atr' && n > 0) pc.atrMult = n;
    else if (k === 'imp' && n > 0) pc.maxImpact = n;
    else if (k === 'hz' && n > 0) {
      pc.horizon = n;
      if (cur) cur.study = undefined;
    } else if (k === 'mult' && n > 1) pc.ladder[Number(t.dataset.i)].mult = n;
    else if (k === 'sell' && n >= 0) pc.ladder[Number(t.dataset.i)].sellPct = n;
    render();
  });
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void doSearch();
  });
  const ro = new ResizeObserver(() => cur && drawPlan(out.querySelector<HTMLCanvasElement>('.cp-chart'), cur.candles, plan()));
  ro.observe(body);
  const v = {
    mode,
    load: (chainId: string, addr: string) => {
      q.value = addr;
      void searchPairs(addr).then((l) => {
        const m = l.find((x) => x.chainId === chainId) ?? l[0];
        if (m) void load(m);
      });
    },
  };
  views.add(v);
  setTimeout(() => q.focus(), 50);
  return () => {
    alive = false;
    ro.disconnect();
    views.delete(v);
  };
}

const tip = (t: string) => `title="${esc(t)}"`;

function scoreHtml(a: Analysis): string {
  const s = a.score;
  if (!s) return '<div class="cp-card cp-mut"><i class="cp-spin"></i> Scoring…</div>';
  const f = s.features;
  const col = s.score >= 75 ? '#26a69a' : s.score >= 55 ? '#9ccc65' : s.score >= 35 ? '#ffca28' : '#ef5350';
  const stat = (k: string, v: string, t: string) => `<div class="cp-stat" ${tip(t)}><small>${k}</small><b>${v}</b></div>`;
  const cf = f.candles;
  const bs = (w: 'm5' | 'h1' | 'h6' | 'h24') => (Number.isFinite(f.buyShare[w]) ? `${Math.round(f.buyShare[w] * 100)}%` : '—');
  return `<div class="cp-card"><div class="cp-scorehead"><div class="cp-gauge" style="--v:${s.score};--c:${col}" ${tip('Heuristic 3X+ potential score, 0–100: the sum of the signed parts below on a base of 35. It ranks setups; it is not a probability. See the historical base rate for an empirical frequency.')}><b>${s.score}</b><small>/100</small></div>
<div><div class="cp-band" style="color:${col}">${s.band.toUpperCase()} 3X+ potential <small class="cp-mut">(heuristic)</small></div>${s.blocks.length ? `<div class="cp-block">✖ Blocked: ${s.blocks.map(esc).join(' · ')} — score capped at 5.</div>` : ''}<div class="cp-mut">Nobody can know a 3× in advance. This shows what the data says, with its evidence.</div></div></div>
<div class="cp-stats">${stat('Age', Number.isFinite(f.ageH) ? ageTxt(f.ageH * 3_600_000) : '—', 'Time since the pair was created')}${stat('Liquidity', usd(f.liq), 'USD value of the pool (both sides)')}${stat('Cap / FDV', `${usd(f.mcap)} / ${usd(f.fdv)}`, 'Market cap and fully diluted valuation')}${stat('Cap ÷ liq', Number.isFinite(f.mcapLiq) ? `${f.mcapLiq.toFixed(1)}×` : '—', 'Market cap (or FDV) divided by liquidity: high = the cap could not be sold into the pool')}${stat('Turnover 24h', Number.isFinite(f.turnover) ? `${f.turnover.toFixed(2)}×` : '—', '24h volume divided by liquidity')}${stat('Buy share', `${bs('m5')} · ${bs('h1')} · ${bs('h6')} · ${bs('h24')}`, 'Share of transactions that were buys, 5m · 1h · 6h · 24h (transaction counts, not unique wallets)')}${stat('Accel 5m→1h', pct(f.accelShort), '5m change × 12 minus 1h change: positive = the last minutes run faster than the hour')}${stat('Accel 1h→6h', pct(f.accelLong), '1h change × 6 minus 6h change: positive = the last hour runs faster than the 6h pace')}${stat('Vol surge', cf ? `${cf.surge.toFixed(2)}×` : '—', 'Last 24 h volume ÷ average daily volume of the 3 days before (hourly candles)')}${stat('ATR', cf ? `${cf.atrPct.toFixed(1)}%` : '—', 'Average true range (14 hourly bars) as % of price')}${stat('From 3d high', cf ? `−${cf.dd.toFixed(0)}%` : '—', 'Drop from the highest high of the last 72 hourly bars')}${stat('From first price', f.fromLaunch !== undefined ? `${f.fromLaunch.toFixed(2)}×` : '—', 'Last close ÷ first open in the available candle history (up to 1000 hours)')}${stat('Top 10 holders', f.top10Pct !== undefined ? `${f.top10Pct.toFixed(0)}%` : '—', 'Share of supply held by the 10 largest holders, excluding burn, locked and LP addresses (GoPlus / RugCheck)')}${stat('LP lock', a.lock?.known ? `${a.lock.safePct.toFixed(0)}%` : '—', a.lock?.text ?? 'LP locked or burned (GoPlus lp_holders)')}</div>
<details open><summary>Evidence (${s.parts.length} parts)</summary><table class="cp-parts">${s.parts.map((x) => `<tr><td>${esc(x.label)}</td><td class="${x.pts > 0 ? 'cp-up' : x.pts < 0 ? 'cp-dn' : 'cp-mut'}">${x.pts > 0 ? '+' : ''}${x.pts}</td><td class="cp-mut">${esc(x.why)}</td></tr>`).join('')}</table></details></div>`;
}

function studyHtml(a: Analysis, pc: PlanCfg): string {
  const s = a.study;
  const cf = a.candles.length >= 96 ? featuresNow(a.candles) : undefined;
  const bk = cf ? bucketsOf(cf) : undefined;
  const setup = bk ? `<div class="cp-mut cp-small">This setup: 24h return ${RET_BUCKETS[bk.ret]} · volume ${SURGE_BUCKETS[bk.surge]} · ATR ${ATR_BUCKETS[bk.atr]} · from high ${DD_BUCKETS[bk.dd]}</div>` : '<div class="cp-mut cp-small">Needs ≥ 4 days of hourly candles on this pool to define the setup.</div>';
  const ctl = `<label ${tip('Look-ahead window: did the price reach 3× within this many days of the setup?')}>Horizon <select data-p="hz">${[3, 7, 14].map((d) => `<option value="${d}"${d === pc.horizon ? ' selected' : ''}>${d} d</option>`).join('')}</select></label><button class="cp-go" data-a="study" ${a.studying ? 'disabled' : ''} title="Downloads up to 1000 hourly candles of ~14 listed pools on this chain (trending + top volume) from GeckoTerminal and measures how often similar setups reached ≥ 3× (takes ~30 s; cached 30 min)">${s ? 'Re-run study' : 'Run historical study'}</button>`;
  let bodyH = '';
  if (a.studying) bodyH = `<div class="cp-mut"><i class="cp-spin"></i> ${esc(a.studying)}</div>`;
  else if (s) {
    const stat = (k: string, v: string, t: string) => `<div class="cp-stat" ${tip(t)}><small>${k}</small><b>${v}</b></div>`;
    bodyH = `<div class="cp-stats">${stat('Sample (N)', `${s.n}${s.n < 30 ? ' ⚠' : ''}`, `Similar past setups found (${s.match} match). Below 30 the rate is very uncertain.`)}${stat(`Hit rate ≥ ${s.target}×`, fr(s.hitRate), `Share of those setups whose high reached ${s.target}× the setup close within ${s.horizonDays} days`)}${stat('95% interval', s.n ? `${fr(s.ci.lo)}–${fr(s.ci.hi)}` : '—', 'Wilson score interval: where the true rate plausibly lies given N')}${stat('All setups', fr(s.base.hitRate), `Hit rate over all ${s.base.n} samples, any features: the baseline to compare with`)}${stat('Median days to peak', Number.isFinite(s.medianDaysToPeak) ? s.medianDaysToPeak.toFixed(1) : '—', `For the hits only: days from the setup until ${s.target}× was first touched`)}${stat('Median best', Number.isFinite(s.medianPeak) ? `${s.medianPeak.toFixed(2)}×` : '—', 'Median highest multiple reached within the horizon, all matched setups')}${stat('Median drawdown first', Number.isFinite(s.medianMaxDd) ? `−${s.medianMaxDd.toFixed(0)}%` : '—', 'Median worst drop below the setup close before the target was hit (or within the horizon)')}</div><div class="cp-caption">${esc(studyCaption(s))}</div><div class="cp-mut cp-small">Caveats: pools still listed today are survivors (dead rugs drop out), trending pools are picked for recent moves, samples are one per day per pool and still overlap. Estimate, not a forecast.</div>`;
  }
  return `<div class="cp-card"><div class="cp-cardh"><b>Historical base rate</b> <small class="cp-mut">estimate from past candles</small><span class="cp-sp"></span>${ctl}</div>${setup}${bodyH}</div>`;
}

function planHtml(a: Analysis, pl: ExitPlan | undefined, pc: PlanCfg, mode: 'pump' | 'exit'): string {
  if (!pl) return '<div class="cp-card cp-mut">No price: exit plan unavailable.</div>';
  const p = a.pair;
  const inp = (k: string, v: number | string, t: string, w = 70, extra = '') => `<input type="number" data-p="${k}" value="${v}" style="width:${w}px" step="any" ${extra} ${tip(t)}>`;
  const ctrl =
    mode === 'exit'
      ? `<div class="cp-ctl"><label>Entry $ ${inp('entry', pc.entry ?? p.priceUsd, 'Your entry price (defaults to the current price)', 120)}</label><label>Stop ATR × ${inp('atr', pc.atrMult, 'ATR multiple for the volatility stop', 55)}</label><label>Max impact % ${inp('imp', pc.maxImpact, 'Largest acceptable entry price impact for the size cap', 55)}</label><button class="cp-mini" data-a="addtp">+ target</button><button class="cp-mini" data-a="reset">Reset</button></div>`
      : '<div class="cp-mut cp-small">Open the Exit planner to edit entry, stop and ladder.</div>';
  const rows = pl.targets
    .map(
      (t, i) =>
        `<tr><td>${mode === 'exit' ? `${inp('mult', t.mult, 'Target multiple of entry', 55, `data-i="${i}"`)}×` : `${t.mult}×`}</td><td>${price(t.price)}</td><td>${mode === 'exit' ? `${inp('sell', pc.ladder[i]?.sellPct ?? t.sellPct, 'Percent of the original position to sell here', 55, `data-i="${i}"`)}%` : `${t.sellPct}%`}</td><td ${tip('Reward ÷ risk to the stop')}>${Number.isFinite(t.rMultiple) ? `${t.rMultiple.toFixed(1)}R` : '—'}</td><td ${tip('Estimated price impact of selling this slice of the max-size position at the current liquidity')}>${(impactPct((pl.maxSizeUsd * t.sellPct * t.mult) / 100, p.liquidityUsd)).toFixed(1)}%</td>${mode === 'exit' ? `<td><button class="cp-x" data-a="deltp" data-i="${i}" title="Remove">✕</button></td>` : ''}</tr>`,
    )
    .join('');
  const t2 = a.study && Number.isFinite(a.study.medianDaysToPeak) ? '' : ' <small class="cp-mut">(run the historical study to base it on the median time to peak)</small>';
  return `<div class="cp-card"><div class="cp-cardh"><b>Exit plan</b> <small class="cp-mut">levels drawn on the chart</small></div>${ctrl}
<div class="cp-chartwrap"><canvas class="cp-chart"></canvas></div>
<div class="cp-grid2"><div><table class="cp-t"><tr><th ${tip('Price levels')}>Level</th><th>Price</th><th>Sell</th><th>R</th><th>Exit impact</th>${mode === 'exit' ? '<th></th>' : ''}</tr>
<tr><td>Entry</td><td>${price(pl.entry)}</td><td></td><td></td><td></td>${mode === 'exit' ? '<td></td>' : ''}</tr>
<tr class="cp-dn"><td ${tip(pl.stopWhy)}>Stop</td><td>${price(pl.stop)}</td><td>100%</td><td>−1R</td><td>${pct(pl.stopPct)}</td>${mode === 'exit' ? '<td></td>' : ''}</tr>${rows}
${pl.runnerPct > 0 ? `<tr><td ${tip('Remaining position, exited by the trailing stop')}>Runner</td><td>trail</td><td>${pl.runnerPct}%</td><td></td><td></td>${mode === 'exit' ? '<td></td>' : ''}</tr>` : ''}</table>
<div class="cp-mut cp-small">${esc(pl.stopWhy)} ATR ${price(pl.atr)} (${pl.atrPct.toFixed(1)}%).</div></div>
<div><div class="cp-sub">Trailing</div><ul class="cp-ul">${pl.trailing.map((x) => `<li>${esc(x)}</li>`).join('')}</ul><div class="cp-sub">Time stop</div><div>${esc(pl.timeStopRule)}${t2}</div>
<div class="cp-sub" ${tip('Price impact ≈ size ÷ (liquidity ÷ 2) for a constant-product pool')}>Max position (liquidity ${usd(p.liquidityUsd)})</div><div class="cp-sizes">${pl.sizeFor.map((s) => `<span ${tip(`A buy of this size moves the price about ${s.impactPct}%`)}>${s.impactPct}% impact ≈ <b>${usd(s.usd)}</b></span>`).join('')}</div><div>Suggested cap at ${pc.maxImpact}% impact: <b>${usd(pl.maxSizeUsd)}</b></div>
${pl.notes.map((n) => `<div class="cp-mut cp-small">• ${esc(n)}</div>`).join('')}</div></div></div>`;
}

// ── LP monitor & new pools ────────────────────────────────────────────────────────────────────────────────────

const lockCache = new Map<string, { at: number; lock: LockStatus }>();
const logCache = new Map<string, { at: number; logs: LpLog[]; note?: string }>();

async function lockFor(chainId: string, address: string): Promise<LockStatus> {
  const k = `${chainId}:${address.toLowerCase()}`;
  const h = lockCache.get(k);
  if (h && Date.now() - h.at < 10 * 60_000) return h.lock;
  const scan = await deepScan({ chainId, address }, { code: false });
  const lock = lockStatus(scan.security);
  lockCache.set(k, { at: Date.now(), lock });
  return lock;
}

function spark(pts: ReadonlyArray<{ t: number; liq: number }>, w = 110, h = 26): string {
  const p = pts.slice(-120);
  if (p.length < 2) return '<span class="cp-mut cp-small">collecting…</span>';
  const lo = Math.min(...p.map((x) => x.liq));
  const hi = Math.max(...p.map((x) => x.liq));
  const t0 = p[0].t;
  const t1 = p[p.length - 1].t || t0 + 1;
  const xy = p.map((x) => `${(((x.t - t0) / Math.max(1, t1 - t0)) * w).toFixed(1)},${(h - 2 - ((x.liq - lo) / Math.max(1e-9, hi - lo)) * (h - 4)).toFixed(1)}`).join(' ');
  const down = p[p.length - 1].liq < p[0].liq;
  return `<svg width="${w}" height="${h}" class="cp-spark"><polyline fill="none" stroke="${down ? '#ef5350' : '#26a69a'}" stroke-width="1.4" points="${xy}"/></svg>`;
}

const lockBadge = (l?: LockStatus) =>
  !l ? '<span class="cp-mut">…</span>' : !l.known ? `<span class="cp-badge cp-b-unk" ${tip(l.text)}>unknown</span>` : `<span class="cp-badge cp-b-${l.verdict}" ${tip(l.text)}>${l.safePct.toFixed(0)}% ${l.verdict === 'locked' ? 'locked' : l.verdict === 'partial' ? 'partial' : 'UNLOCKED'}</span>`;

function newPoolsHtml(rows: NewPoolRow[], chainId: string, loading: boolean, err?: string): string {
  const sel = `<select data-np="chain" title="Network for the GeckoTerminal new-pools feed">${CHAINS.filter((c) => c.gt)
    .map((c) => `<option value="${c.id}"${c.id === chainId ? ' selected' : ''}>${esc(c.label)}</option>`)
    .join('')}</select><button class="cp-mini" data-np="reload">↻ Reload</button>${loading ? ' <i class="cp-spin"></i>' : ''}${err ? ` <span class="cp-dn">${esc(err)}</span>` : ''}`;
  return `<div class="cp-bar">${sel}<span class="cp-mut cp-small">GeckoTerminal new pools · initial liquidity · LP lock (GoPlus, first 8)</span></div><div class="cp-tablewrap"><table class="cp-t cp-tl"><tr><th>Token</th><th ${tip('Time since the pool was created')}>Age</th><th ${tip('Current pool liquidity (close to the initial liquidity for fresh pools)')}>Liquidity</th><th>Cap</th><th ${tip('Price change since … (1h window)')}>1h</th><th ${tip('Buys / sells in the last hour')}>Txns 1h</th><th ${tip('LP locked or burned (GoPlus lp_holders)')}>LP lock</th><th></th></tr>${rows
    .map((r, i) => {
      const p = r.pair;
      const lf = r.liqFlag === 'tiny' ? `<span class="cp-dn" ${tip('Under $5k: trivially manipulable, high rug risk')}>⚠ ${usd(p.liquidityUsd)}</span>` : r.liqFlag === 'low' ? `<span class="cp-warn" ${tip('Under $25k: thin')}>${usd(p.liquidityUsd)}</span>` : usd(p.liquidityUsd);
      return `<tr><td><b>${esc(p.symbol)}</b><small class="cp-mut">/${esc(p.quoteSymbol)} · ${esc(p.dexId)}</small></td><td>${ageTxt(r.ageMin * 60_000)}</td><td>${lf}</td><td>${usd(p.mcap || p.fdv)}</td><td>${pct(p.chg.h1)}</td><td><span class="cp-up">${p.buys.h1}</span>/<span class="cp-dn">${p.sells.h1}</span></td><td>${chainOf(p.chainId).goplus ? lockBadge(r.lock) : '<span class="cp-mut" title="GoPlus does not cover this chain">n/a</span>'}</td><td class="cp-nowrap"><button class="cp-mini" data-np="watch" data-i="${i}" title="Track liquidity in the LP monitor">💧</button><button class="cp-mini" data-np="pump" data-i="${i}" title="Pump analysis">📈</button></td></tr>`;
    })
    .join('')}</table>${rows.length ? '' : loading ? '' : '<div class="cp-mut cp-pad">No new pools returned.</div>'}</div>`;
}

function mountNewPools(host: HTMLElement): () => void {
  let chainId = localStorage.getItem('trademax.coin.np.chain') || 'solana';
  let rows: NewPoolRow[] = [];
  let loading = false;
  let err: string | undefined;
  let alive = true;
  const render = () => alive && (host.innerHTML = newPoolsHtml(rows, chainId, loading, err));
  const reload = async () => {
    loading = true;
    err = undefined;
    render();
    try {
      rows = newPoolRows(await gtPools('new', chainId));
    } catch (e) {
      err = e instanceof Error ? e.message : String(e);
    }
    loading = false;
    render();
    if (chainOf(chainId).goplus) {
      for (const r of rows.slice(0, 8)) {
        if (!alive) return;
        r.lock = await lockFor(r.pair.chainId, r.pair.address).catch(() => lockStatus(undefined));
        render();
      }
    }
  };
  const onClick = (e: Event) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-np]');
    if (!b) return;
    const r = rows[Number(b.dataset.i)];
    if (b.dataset.np === 'reload') void reload();
    else if (b.dataset.np === 'watch' && r) {
      lpWatcher().watch(r.pair);
      lpWatcher().start();
      toast(`Watching ${r.pair.symbol} liquidity`);
    } else if (b.dataset.np === 'pump' && r) analyze(r.pair.chainId, r.pair.pairAddress, 'pump');
  };
  const onChange = (e: Event) => {
    const t = e.target as HTMLSelectElement;
    if (t.dataset.np !== 'chain') return;
    chainId = t.value;
    localStorage.setItem('trademax.coin.np.chain', chainId);
    void reload();
  };
  host.addEventListener('click', onClick);
  host.addEventListener('change', onChange);
  void reload();
  const iv = setInterval(() => void reload(), 120_000);
  return () => {
    alive = false;
    clearInterval(iv);
    host.removeEventListener('click', onClick);
    host.removeEventListener('change', onChange);
  };
}

function buildNewPools(body: HTMLElement): () => void {
  body.classList.add('cp-root');
  body.innerHTML = `<div class="cp-np"></div><div class="cp-foot">${NFA}</div>`;
  return mountNewPools(body.querySelector<HTMLElement>('.cp-np')!);
}

function buildLp(body: HTMLElement): () => void {
  const w = lpWatcher();
  w.start();
  body.classList.add('cp-root');
  let tab: 'pairs' | 'alerts' | 'new' = 'pairs';
  let list: TokenPair[] = [];
  let npCleanup: (() => void) | undefined;
  let alive = true;
  body.innerHTML = `${pickerHtml('Add a pair to watch: token / pair address or name…')}<div class="cp-tabs"><button data-tab="pairs" class="on">Watched pairs</button><button data-tab="alerts">Alerts log</button><button data-tab="new">New pools</button><span class="cp-sp"></span><span class="cp-mut cp-small cp-poll"></span></div><div class="cp-lpbody"></div><div class="cp-foot">${NFA}</div>`;
  const q = body.querySelector<HTMLInputElement>('.cp-q')!;
  const st = body.querySelector<HTMLElement>('.cp-status')!;
  const res = body.querySelector<HTMLElement>('.cp-results')!;
  const lb = body.querySelector<HTMLElement>('.cp-lpbody')!;
  const poll = body.querySelector<HTMLElement>('.cp-poll')!;
  const locks = new Map<string, LockStatus>();

  const refreshLocks = async () => {
    for (const p of w.state.pairs) {
      if (!alive) return;
      if (!chainOf(p.chainId).goplus) continue;
      const k = pairKey(p.chainId, p.pairAddress);
      const had = locks.get(k);
      const l = await lockFor(p.chainId, p.address).catch(() => undefined);
      if (!l) continue;
      locks.set(k, l);
      if (!had && l.known && l.verdict === 'unlocked' && !w.state.alerts.some((a) => a.key === k && a.kind === 'unlocked')) w.raise({ kind: 'unlocked', level: 'warn', key: k, symbol: p.symbol, text: `LP mostly unlocked · ${p.symbol}: ${l.text}` });
      render();
    }
  };

  const cfgHtml = () => {
    const c = w.state.cfg;
    const n = (k: string, v: number, t: string, wd = 48) => `<input type="number" data-cfg="${k}" value="${v}" style="width:${wd}px" ${tip(t)}>`;
    return `<div class="cp-ctl cp-small">Alert if liquidity (price-adjusted) drops ≥ ${n('dropPct', c.dropPct, 'Drop percent that raises a warning')}% · rug ≥ ${n('rugPct', c.rugPct, 'Drop percent treated as LP removal / rug')}% · add ≥ ${n('addPct', c.addPct, 'Rise percent treated as LP added')}% within ${n('windowMin', c.windowMin, 'Look-back window in minutes')} min · poll ${n('pollSec', c.pollSec, 'Seconds between DexScreener polls (30–60)')} s · <label><input type="checkbox" data-cfg="sound"${c.sound ? ' checked' : ''}> sound</label></div>`;
  };

  const pairsHtml = () => {
    const rows = w.state.pairs.map((p) => {
      const k = pairKey(p.chainId, p.pairAddress);
      const h = w.state.hist[k] ?? [];
      const last = h[h.length - 1];
      const ref = [...h].reverse().find((x) => last && last.t - x.t >= w.state.cfg.windowMin * 60_000) ?? h[0];
      const adj = last && ref && ref !== last ? adjustedChangePct(ref, last) : NaN;
      const lastAlert = w.state.alerts.find((a) => a.key === k);
      const logs = logCache.get(k);
      return `<tr data-key="${esc(k)}"><td><b>${esc(p.symbol)}</b><small class="cp-mut">/${esc(p.quoteSymbol)}</small> <span class="cp-chain">${esc(chainOf(p.chainId).label)}</span><br><small class="cp-mut" title="${esc(p.pairAddress)}">${esc(p.dexId)} · ${esc(short(p.pairAddress))}</small></td><td ${tip('Current pool liquidity (DexScreener)')}>${last ? usd(last.liq) : '—'}</td><td>${spark(h)}</td><td ${tip(`Liquidity change over ~${w.state.cfg.windowMin} min after removing the price effect (pool value moves with √price from trading alone)`)}>${pct(adj)}</td><td>${chainOf(p.chainId).goplus ? lockBadge(locks.get(k)) : '<span class="cp-mut" title="GoPlus does not cover this chain">n/a</span>'}</td><td class="cp-small">${lastAlert ? `<span class="cp-a-${lastAlert.level}" ${tip(lastAlert.text)}>${esc(lastAlert.kind)} · ${ago(lastAlert.t)}</span>` : last ? `<span class="cp-mut">steady · ${ago(last.t)}</span>` : '—'}</td><td class="cp-small" ${tip(logs?.note ?? 'LP Mint / Burn events from Blockscout logs (Ethereum, Optimism and other Blockscout chains)')}>${logs ? (logs.logs.length ? logs.logs.slice(0, 3).map((l) => `<span class="${l.kind === 'burn' ? 'cp-dn' : 'cp-up'}">${l.kind}</span> ${ago(l.t)}`).join('<br>') : `<span class="cp-mut">${logs.note ? 'n/a' : 'none recent'}</span>`) : `<button class="cp-mini" data-lp="logs" title="Load LP Mint / Burn events">load</button>`}</td><td class="cp-nowrap"><button class="cp-mini" data-lp="pump" title="Pump analysis">📈</button><button class="cp-mini" data-lp="exit" title="Exit planner">🎯</button><button class="cp-x" data-lp="rm" title="Stop watching">✕</button></td></tr>`;
    });
    return `${cfgHtml()}<div class="cp-tablewrap"><table class="cp-t cp-tl"><tr><th>Pair</th><th>Liquidity</th><th ${tip('Liquidity history (last ~120 polls)')}>History</th><th ${tip('Price-adjusted liquidity change in the alert window')}>Δ adj.</th><th ${tip('LP locked / burned share (GoPlus lp_holders)')}>LP lock</th><th>Last change</th><th ${tip('LP Mint / Burn events (Blockscout)')}>Mint / Burn</th><th></th></tr>${rows.join('')}</table>${w.state.pairs.length ? '' : '<div class="cp-mut cp-pad">No pairs watched yet. Search above, or use 💧 in Pump analysis / New pools.</div>'}</div>`;
  };

  const alertsHtml = () =>
    `<div class="cp-bar"><button class="cp-mini" data-lp="clear">Clear log</button><button class="cp-mini" data-lp="test" title="Raise a sample alert to check toast, sound and notifications">Test alert</button></div><div class="cp-tablewrap"><table class="cp-t cp-tl"><tr><th>When</th><th>Kind</th><th>Pair</th><th>Detail</th></tr>${w.state.alerts.map((a) => `<tr class="cp-a-${a.level}"><td title="${esc(new Date(a.t).toLocaleString())}">${ago(a.t)}</td><td><b>${esc(a.kind)}</b></td><td>${esc(a.symbol)}</td><td class="cp-wrap">${esc(a.text)}</td></tr>`).join('')}</table>${w.state.alerts.length ? '' : '<div class="cp-mut cp-pad">No alerts yet.</div>'}</div>`;

  const render = () => {
    if (!alive) return;
    poll.textContent = w.lastPoll ? `last poll ${ago(w.lastPoll)} · every ${clampPoll(w.state.cfg.pollSec)} s${w.lastError ? ` · ${w.lastError}` : ''}` : 'waiting for first poll…';
    body.querySelectorAll<HTMLElement>('[data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
    if (tab === 'new') {
      if (!npCleanup) {
        lb.innerHTML = '';
        npCleanup = mountNewPools(lb);
      }
      return;
    }
    npCleanup?.();
    npCleanup = undefined;
    lb.innerHTML = tab === 'pairs' ? pairsHtml() : alertsHtml();
  };

  const doSearch = async () => {
    const v = q.value.trim();
    if (!v) return;
    st.innerHTML = '<i class="cp-spin"></i>';
    try {
      list = await searchPairs(v);
      st.textContent = `${list.length} pair${list.length === 1 ? '' : 's'} — click to watch`;
      res.innerHTML = resultsHtml(list);
    } catch (e) {
      st.textContent = `Search failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  };

  body.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const tb = t.closest<HTMLElement>('[data-tab]');
    if (tb) {
      tab = tb.dataset.tab as typeof tab;
      return render();
    }
    const pick = t.closest<HTMLElement>('[data-pick]');
    if (pick) {
      const p = list[Number(pick.dataset.pick)];
      w.watch(p);
      res.innerHTML = '';
      st.textContent = `Watching ${p.symbol}`;
      void refreshLocks();
      return render();
    }
    if (t.closest('[data-a="search"]')) return void doSearch();
    const b = t.closest<HTMLElement>('[data-lp]');
    if (!b) return;
    const k = b.closest<HTMLElement>('[data-key]')?.dataset.key;
    const wp = w.state.pairs.find((p) => pairKey(p.chainId, p.pairAddress) === k);
    const act = b.dataset.lp;
    if (act === 'rm' && wp) w.unwatch(wp.chainId, wp.pairAddress);
    else if (act === 'pump' && wp) analyze(wp.chainId, wp.pairAddress, 'pump');
    else if (act === 'exit' && wp) analyze(wp.chainId, wp.pairAddress, 'exit');
    else if (act === 'logs' && wp && k) {
      b.textContent = '…';
      void fetchLpLogs(wp.chainId, wp.pairAddress).then((r) => {
        logCache.set(k, { at: Date.now(), logs: r.logs, note: r.error });
        if (!r.error) w.ingestLogs(wp, r.logs);
        render();
      });
    } else if (act === 'clear') {
      w.state.alerts = [];
      w.persist();
    } else if (act === 'test') coinLpNotify({ id: `test|${Date.now()}`, t: Date.now(), kind: 'drop', level: 'warn', key: 'test', symbol: 'TEST', text: 'Test alert · TEST: $50.0k → $30.0k in 5 min (−40% after removing the price effect).' });
    render();
  });
  body.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement;
    const k = t.dataset.cfg as keyof typeof w.state.cfg | undefined;
    if (!k) return;
    if (k === 'sound') w.state.cfg.sound = t.checked;
    else if (Number(t.value) > 0) (w.state.cfg as unknown as Record<string, number>)[k] = k === 'pollSec' ? clampPoll(Number(t.value)) : Number(t.value);
    w.persist();
  });
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void doSearch();
  });
  const offChange = w.onChange(() => tab !== 'new' && render());
  const iv = setInterval(() => tab !== 'new' && !body.contains(document.activeElement) && render(), 15_000);
  render();
  void refreshLocks();
  return () => {
    alive = false;
    offChange();
    clearInterval(iv);
    npCleanup?.();
  };
}

// ── Mount ─────────────────────────────────────────────────────────────────────────────────────────────────────

const open = (key: string) => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key } }));

/** Opens a token in Pump analysis or the Exit planner (address = token or pair address). */
function analyze(chainId: string, address: string, mode: 'pump' | 'exit' = 'pump'): void {
  open(mode === 'exit' ? 'coin-exit' : 'coin-pump');
  // The window builds on open: give it a frame, then load into every live view of that kind.
  setTimeout(() => {
    for (const v of views) if (v.mode === mode) v.load(chainId, address);
  }, 120);
}

let mounted = false;

export function mountCoinPump(): void {
  if (mounted) return;
  mounted = true;
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  const reg = (key: string, title: string, build: (b: HTMLElement) => () => void) => document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key, title, build } }));
  const modeView = (mode: 'pump' | 'exit') => (b: HTMLElement) => buildAnalysis(b, mode);
  reg('coin-pump', '📈 Pump analysis — 3X+ potential (heuristic score, historical base rate, exit plan)', modeView('pump'));
  reg('coin-exit', '🎯 Exit planner — stop, take-profit ladder, trailing / time stop, size cap', modeView('exit'));
  reg('coin-lp', '💧 LP monitor — liquidity tracking, rug / LP-removal alerts, lock status', buildLp);
  reg('coin-newpools', '✨ New pools — GeckoTerminal feed with initial liquidity and LP lock', buildNewPools);

  const w = lpWatcher();
  w.onAlert(coinLpNotify);
  if (w.state.pairs.length) w.start();

  document.addEventListener('trademax:coin-analyze', (e) => {
    const d = (e as CustomEvent<{ chainId: string; address?: string; pairAddress?: string; mode?: 'pump' | 'exit' }>).detail;
    const a = d?.pairAddress || d?.address;
    if (d?.chainId && a) analyze(d.chainId, a, d.mode ?? 'pump');
  });

  const pane = document.querySelector<HTMLElement>('[data-rpane="coin"]');
  if (!pane) return;
  const ensure = () => {
    if (pane.querySelector('#cpGroup')) return;
    const grp = document.createElement('div');
    grp.className = 'rgroup';
    grp.id = 'cpGroup';
    grp.innerHTML = `<div class="rrow">
<button class="rbig" data-cp="coin-pump" title="3X+ potential: heuristic score with evidence, historical base rate of similar setups, exit plan (estimates, not advice)"><span>📈</span>Pump analysis</button>
<button class="rbig" data-cp="coin-exit" title="Stop, take-profit ladder, trailing and time stop, liquidity-based max size — drawn on the chart"><span>🎯</span>Exit planner</button>
<button class="rbig" data-cp="coin-lp" title="Watch pairs' liquidity: rug / LP-removal and LP-add alerts, lock / burn status, Mint / Burn logs"><span>💧</span>LP monitor</button>
<button class="rbig" data-cp="coin-newpools" title="Newest pools per network with initial liquidity and LP lock status"><span>✨</span>New pools</button>
</div><div class="rcap">Analysis</div>`;
    grp.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-cp]');
      if (b?.dataset.cp) open(b.dataset.cp);
    });
    pane.append(grp);
  };
  ensure();
  new MutationObserver(ensure).observe(pane, { childList: true });
}

const CSS = `
.cp-root{display:flex;flex-direction:column;gap:6px;height:100%;min-height:0;overflow:auto;font:12px/1.4 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--text,#e6e6e6);padding:6px;box-sizing:border-box}
.cp-bar,.cp-ctl{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:6px;border-radius:10px;background:linear-gradient(135deg,rgba(255,255,255,.06),rgba(255,255,255,.02));border:1px solid rgba(255,255,255,.08);backdrop-filter:blur(10px)}
.cp-root input,.cp-root select{background:rgba(0,0,0,.25);color:inherit;border:1px solid rgba(255,255,255,.12);border-radius:7px;padding:3px 6px;font:inherit}
.cp-q{flex:1;min-width:200px}
.cp-go{background:linear-gradient(135deg,#26a69a,#00897b);border:0;color:#fff;border-radius:8px;padding:5px 12px;font-weight:600;cursor:pointer}.cp-go[disabled]{opacity:.5;cursor:default}
.cp-mini{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12);color:inherit;border-radius:6px;padding:2px 8px;cursor:pointer;font:inherit;text-decoration:none;display:inline-block}
.cp-mini:hover{background:rgba(255,255,255,.12)}
.cp-x{background:none;border:0;color:#ef5350;cursor:pointer}
.cp-status{font-size:11px;opacity:.8}
.cp-list{display:flex;flex-direction:column;gap:2px;max-height:240px;overflow:auto;border-radius:10px;border:1px solid rgba(255,255,255,.07);background:rgba(0,0,0,.12);padding:3px}
.cp-li{display:flex;gap:6px;align-items:center;background:transparent;border:0;color:inherit;text-align:left;padding:4px 6px;border-radius:6px;cursor:pointer;font:inherit}
.cp-li:hover{background:rgba(255,255,255,.06)}.cp-li .cp-r{margin-left:auto;opacity:.75}
.cp-ico{border-radius:50%;object-fit:cover;flex:none}
.cp-chain{font-size:10px;padding:0 5px;border-radius:6px;background:rgba(66,165,245,.15);color:#90caf9}
.cp-mut{opacity:.62}.cp-small{font-size:11px}.cp-up{color:#26a69a}.cp-dn{color:#ef5350}.cp-warn{color:#ffb300}.cp-pad{padding:8px}.cp-sp{flex:1}.cp-nowrap{white-space:nowrap}.cp-wrap{white-space:normal}
.cp-head{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:8px;border-radius:10px;background:linear-gradient(160deg,rgba(30,36,44,.9),rgba(18,22,28,.9));border:1px solid rgba(255,255,255,.1)}
.cp-title{display:flex;gap:6px;align-items:center;font-size:14px;flex:1;min-width:180px}.cp-title small{font-size:11px;opacity:.65}
.cp-px{font-size:14px;font-weight:600}.cp-acts{display:flex;gap:4px;flex-wrap:wrap}
.cp-card{border-radius:10px;background:rgba(255,255,255,.035);border:1px solid rgba(255,255,255,.08);padding:8px;display:flex;flex-direction:column;gap:6px}
.cp-cardh{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.cp-scorehead{display:flex;gap:12px;align-items:center}
.cp-gauge{--v:0;--c:#26a69a;width:68px;height:68px;border-radius:50%;flex:none;display:flex;flex-direction:column;align-items:center;justify-content:center;background:radial-gradient(closest-side,rgba(18,22,28,.95) 76%,transparent 78% 100%),conic-gradient(var(--c) calc(var(--v)*1%),rgba(255,255,255,.08) 0)}
.cp-gauge b{font-size:20px;line-height:1}.cp-gauge small{font-size:9px;opacity:.6}
.cp-band{font-weight:700;font-size:13px}
.cp-block{color:#ef5350;font-weight:600}
.cp-stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(118px,1fr));gap:5px}
.cp-stat{background:rgba(0,0,0,.18);border:1px solid rgba(255,255,255,.06);border-radius:8px;padding:4px 6px;display:flex;flex-direction:column;cursor:help}
.cp-stat small{opacity:.6;font-size:10px}.cp-stat b{font-weight:600}
.cp-parts{width:100%;border-collapse:collapse}.cp-parts td{padding:2px 5px;border-bottom:1px solid rgba(255,255,255,.04);vertical-align:top}.cp-parts td:nth-child(2){text-align:right;font-weight:600;width:34px}
.cp-caption{background:rgba(66,165,245,.08);border:1px solid rgba(66,165,245,.25);border-radius:8px;padding:5px 8px}
.cp-chartwrap{width:100%;border-radius:8px;background:rgba(0,0,0,.2);border:1px solid rgba(255,255,255,.06)}
.cp-grid2{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1fr);gap:10px}
@media (max-width:720px){.cp-grid2{grid-template-columns:1fr}}
.cp-t{width:100%;border-collapse:collapse;white-space:nowrap}
.cp-t th{text-align:right;padding:4px 6px;font-weight:600;font-size:11px;border-bottom:1px solid rgba(255,255,255,.1);position:sticky;top:0;background:rgba(22,26,32,.96)}
.cp-t td{padding:3px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.045)}
.cp-t td:first-child,.cp-t th:first-child{text-align:left}
.cp-tl td:nth-child(n){vertical-align:middle}
.cp-tablewrap{overflow:auto;border-radius:10px;border:1px solid rgba(255,255,255,.07);background:rgba(0,0,0,.12);min-height:60px}
.cp-sub{font-weight:600;margin-top:6px;font-size:11.5px;opacity:.9}
.cp-ul{margin:2px 0;padding-left:16px}
.cp-sizes{display:flex;flex-wrap:wrap;gap:6px}.cp-sizes span{background:rgba(0,0,0,.2);border-radius:6px;padding:2px 6px}
.cp-tabs{display:flex;gap:4px;align-items:center}
.cp-tabs button{background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.1);color:inherit;border-radius:8px;padding:4px 10px;cursor:pointer;font:inherit;opacity:.8}
.cp-tabs button.on{background:rgba(38,166,154,.28);opacity:1;font-weight:600}
.cp-badge{display:inline-block;padding:1px 7px;border-radius:10px;font-size:10.5px;font-weight:600;cursor:help}
.cp-b-locked{background:rgba(38,166,154,.18);color:#4db6ac}.cp-b-partial{background:rgba(255,179,0,.15);color:#ffca28}.cp-b-unlocked{background:rgba(239,83,80,.18);color:#ef5350}.cp-b-unk{background:rgba(255,255,255,.06);color:#aaa}
.cp-a-danger{color:#ef5350}.cp-a-warn{color:#ffb300}.cp-a-info{color:#90caf9}
tr.cp-a-danger td{background:rgba(239,83,80,.07)}
.cp-spark{display:block}
.cp-foot{margin-top:auto;text-align:right}
.cp-nfa{font-size:10.5px;opacity:.6;cursor:help}
.cp-spin{display:inline-block;width:10px;height:10px;border:2px solid rgba(255,255,255,.25);border-top-color:#26a69a;border-radius:50%;animation:cpspin .8s linear infinite;vertical-align:-1px}
@keyframes cpspin{to{transform:rotate(360deg)}}
.cp-toasts{position:fixed;right:16px;bottom:16px;z-index:10000;display:flex;flex-direction:column;gap:6px;max-width:min(400px,calc(100vw - 32px))}
.cp-toast{background:rgba(20,28,38,.96);color:#e6edf3;border:1px solid rgba(255,255,255,.12);border-left:4px solid #42a5f5;border-radius:8px;padding:8px 10px;font:12px system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.45);backdrop-filter:blur(10px);cursor:pointer}
.cp-t-danger{border-left-color:#ef5350;background:rgba(60,18,18,.96)}.cp-t-warn{border-left-color:#ffb300}
`;
