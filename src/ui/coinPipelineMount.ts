/**
 * Coin tab → "Auto pipeline": an adjustable end-to-end flow FIND → SAFETY → ANALYSIS → TRADE & WALLET → MONITOR.
 *
 * Every stage reuses the existing Coin modules: discovery through coin/api + coin/sources (+ the
 * watchlist), deepScan + scoring.safetyScore, explorers.scanExplorer → autoEntry.interpretVerification,
 * launchForensics.launchCheck, sellTest, a scratch paper round trip (paperWallet), pumpModel (score + exit plan),
 * scoring momentum / hold / social, marketContext.regime, whaleTracker.smartMoney, tradeRules limits, the paper wallet,
 * the 'trademax:coin-trade' hand-off to the Trade window, the coin journal and coin alerts. The decisions (gates,
 * ranking, sizing, caps, funnel, safety contract) live in src/coin/pipeline.ts; this file is the window and the I/O.
 *
 * Nothing here signs or connects a wallet. A real proposal is a 'trademax:coin-trade' event: without auto:true the
 * Trade window opens its approve-each ticket; auto:true is sent only when this pipeline is set unattended, and the
 * Trade window then still needs its own armed unattended hot-wallet mode. Not financial advice.
 *
 * Usage: mountCoinPipeline(); then 'trademax:mini-open' {key:'coin-pipeline'}.
 */
import { cgDiscover, clankerNew, coinrankingLists, deepScan, dexCto, dexProfiles, dexTokenPairs, dexTokens, dextoolsHot, gtDexPools, gtOhlcv, gtPools, gtTokenPools, HttpError, jupTokens, resolveTokens, solUsd, zoraNew } from '../coin/api';
import { dextoolsKey } from '../coin/keys';
import { crListsOf } from '../coin/sources';
import { noteCoins } from '../coin/universe';
import { interpretVerification, isEvmVerifiable } from '../coin/autoEntry';
import { CHAINS, chainOf, isSolanaAddress } from '../coin/chains';
import { BUFFER_KEY, JOURNAL_KEY, buildTrips, mergeData, parseData } from '../coin/coinJournal';
import { scanExplorer } from '../coin/explorers';
import * as HW from '../coin/hotWallet';
import { entrySignal as keyLevelsEntrySignal, type KeyLevel } from '../coin/keyLevels';
import { launchCheck } from '../coin/launchForensics';
import { fetchMajors, fetchSectors, regime } from '../coin/marketContext';
import { bestPairs, type Candle, type TokenPair, type TokenRef } from '../coin/parsers';
import { buy as paperBuy, emitCoinTrade, loadWallet, mark, paperTradeDetail, posKey, ruleHit, sell as paperSell, setRules } from '../coin/paperWallet';
import * as P from '../coin/pipeline';
import { exitPlan, pumpScore, type ExitPlan, type PumpScore } from '../coin/pumpModel';
import { predict as pumpPredict, PRIOR_WEIGHTS, qualFromToken } from '../coin/pumpPredict';
import { phase as pumpPhase } from '../coin/pumpRadar';
import { holdScore, momentumScore, safetyScore, socialScore, technicals } from '../coin/scoring';
import { EVM, sellTest, type SellReport } from '../coin/sellTest';
import { mergeHits, noteOrigins, type SourceHit } from '../coin/sources';
import { loadState as loadTradeState, type RuleSet } from '../coin/tradeRules';
import { STATE_KEY as WHALE_STATE, smartMoney, type WhaleEvent } from '../coin/whaleTracker';
import { notifyOut } from '../notify/outbox';
import { modelFor, pumpLedger, radarScoreOf } from './coinRadarMount';

const PAPER_KEY = 'trademax.coin.paper.v1';
const WATCH_KEY = 'trademax.coin.watch.v1';
const BANNER = 'Extremely high-risk tokens. Screening estimates, not financial advice. Real buys need your wallet approval unless you arm unattended mode.';

const esc = (s: unknown) => String(s ?? '').replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' })[c] as string);
const lsGet = (k: string): string | null => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const lsSet = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* quota */
  }
};
const usd = (x: number) => (Math.abs(x) >= 1000 ? `$${Math.round(x).toLocaleString('en-US')}` : `$${x.toFixed(2)}`);
const pct = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(1)}%`;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const lpFeeOf = (chainId: string) => EVM[chainId]?.lpFee ?? (chainId === 'solana' ? 0.25 : 0.3);
const fire = (type: string, detail: unknown) => document.dispatchEvent(new CustomEvent(type, { detail }));
const openMini = (key: string) => fire('trademax:mini-open', { key });

// ── State ─────────────────────────────────────────────────────────────────────

let state: P.PipeState = P.loadPipeState();
const save = () => P.savePipeState(state);
const log = (level: P.LogLine['level'], text: string) => {
  P.addLog(state, level, text);
  save();
};

interface Extra {
  plan?: ExitPlan;
  rules?: RuleSet;
}
let cands: Array<P.CandEval & Extra> = [];
let busy = false;
/** Set by Stop: the run in progress ends before its next coin and before any buy. */
let stopRun = false;
let status = 'Idle. Run once for a dry run, or start continuous.';
let progress = '';
let lastRunAt = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let pickMsg = '';
/** Outcome per source of the last Find run. */
const srcRun = new Map<string, { ok: boolean; n: number; error?: string }>();
let monRows: P.MonitorRow[] = [];

/**
 * Entry-timing model (src/coin/keyLevels.ts entrySignal), injected so this window does not depend on it being present.
 * Until it is set the step shows "Entry timing: model not loaded" and never blocks.
 */
const zoneOf = (k: KeyLevel | undefined) => (k ? { price: k.price, lo: k.lo, hi: k.hi, strength: k.strength } : undefined);
/**
 * Candles for the compulsory pump analysis, resilient to GeckoTerminal's ~30 calls/min limit:
 *  - finds a pool when the coin has none yet (DexScreener first: higher limit; then GeckoTerminal token -> pools),
 *  - retries a refused request (getJson backs the host off ~15 s after a rate limit, so each retry waits it out),
 *  - falls back to 5-minute candles for a brand-new coin with too little hourly history.
 * `deferred` = we could not get data (not a property of the coin): the next run tries again.
 */
/** Scanner settings saved by Coin → Settings (key trademax.coin.v1): DEXTools plan, Coinranking lists. */
function savedScannerCfg(): { dextoolsPlan?: unknown; crLists?: unknown } {
  try {
    return (JSON.parse(localStorage.getItem('trademax.coin.v1') ?? '{}') ?? {}) as { dextoolsPlan?: unknown; crLists?: unknown };
  } catch {
    return {};
  }
}
function dextoolsPlanSaved(): string {
  const p = savedScannerCfg().dextoolsPlan;
  return typeof p === 'string' && p ? p : 'trial';
}

async function candlesFor(p: { chainId: string; address: string; pairAddress?: string }): Promise<{ candles: Candle[]; error?: string; deferred?: boolean; tf?: 'hour' | 'm5' }> {
  let pool = p.pairAddress || '';
  if (!pool) {
    const ds = await dexTokenPairs(p.chainId, p.address).catch(() => [] as TokenPair[]);
    pool = ds.slice().sort((a, b) => (b.liquidityUsd || 0) - (a.liquidityUsd || 0))[0]?.pairAddress ?? '';
  }
  if (!pool) {
    const gp = await gtTokenPools(p.chainId, p.address).catch(() => [] as TokenPair[]);
    pool = gp[0]?.pairAddress ?? '';
  }
  if (!pool) return { candles: [], error: 'no pool indexed yet (too new) — will retry next run', deferred: true };
  let last = '';
  for (let i = 0; i < 3; i++) {
    try {
      const h = await gtOhlcv(p.chainId, pool, 'hour', 1, 200);
      if (h.length >= 12) return { candles: h, tf: 'hour' };
      // Under 12 hours old: 5-minute bars (shape-based reads only; the hourly-trained P(≥2×) model is skipped).
      const m = await gtOhlcv(p.chainId, pool, 'minute', 5, 200);
      if (m.length) return { candles: m, tf: 'm5' };
      if (h.length) return { candles: h, tf: 'hour' };
      return { candles: [], error: 'no candles yet — will retry next run', deferred: true };
    } catch (e) {
      last = errText(e);
      if (e instanceof HttpError && e.status === 404) return { candles: [], error: 'GeckoTerminal does not know this pool' };
    }
  }
  return { candles: [], error: `market data unavailable (GeckoTerminal rate limit: ${last}) — will retry next run`, deferred: true };
}

/** Adapts keyLevels.entrySignal to the pipeline's EntrySignal (zone fallback = nearest buyer zone; accumulating = acc.state). */
const keyLevelsAdapter: P.EntrySignalFn = (candles, _trades, price) => {
  const s = keyLevelsEntrySignal(candles, undefined, price);
  const d = s.nearestDemand;
  return {
    state: s.state,
    entryZone: s.entryZone ?? (d ? { lo: d.lo, hi: d.hi } : { lo: NaN, hi: NaN }),
    fair: s.fair,
    discountPct: s.discountPct,
    stop: s.stop,
    invalidation: s.invalidation,
    nearestSupply: zoneOf(s.nearestSupply),
    nearestDemand: d ? { ...zoneOf(d)!, accumulating: d.acc?.state === 'accumulating' } : undefined,
    rrToSupply: s.rrToSupply,
    reasons: s.reasons.length ? s.reasons : [s.headline],
    confidence: s.confidenceText,
  };
};
let entrySignalFn: P.EntrySignalFn | undefined = keyLevelsAdapter;
export function setEntrySignal(fn: P.EntrySignalFn | undefined): void {
  entrySignalFn = fn;
  redrawSettings();
}

/**
 * Pump phase & probability (src/coin/pumpRadar.ts phase + src/coin/pumpPredict.ts predict), injected like the entry
 * model. Both run on the hourly candles already fetched for the pump analysis: no extra GeckoTerminal request.
 */
const predictAdapter: P.PredictFn = (candles, pair, horizonH) => {
  const model = modelFor(horizonH);
  if (!model) return undefined;
  const led = pumpLedger();
  const w = led.state.qualWeights;
  const radar = radarScoreOf(pair.chainId, pair.address);
  const pr = pumpPredict({ candles, createdAt: pair.createdAt, qual: qualFromToken(pair, { radar }), radar, now: Date.now() }, model, w ?? PRIOR_WEIGHTS, !!w);
  if (!pr) return undefined;
  // Logged to the prediction ledger, so the Radar's Model accuracy tab scores these too (deduplicated there).
  led.log({ chainId: pair.chainId, address: pair.address, pool: pair.pairAddress, symbol: pair.symbol, price: candles[candles.length - 1]?.c || pair.priceUsd }, pr);
  return { pump2x: pr.pump2x, pump3x: pr.pump3x, horizonH: pr.horizonH, baseRate: model.eval2.baseRate, confidence: { level: pr.confidence.level, note: pr.confidence.note }, topDrivers: pr.topDrivers.map((d) => ({ label: d.label, logOdds: d.logOdds })) };
};
let phaseFn: P.PhaseFn | undefined = (candles) => pumpPhase(candles);
let predictFn: P.PredictFn | undefined = predictAdapter;
export function setPhaseDeps(d: { phase?: P.PhaseFn; predict?: P.PredictFn }): void {
  phaseFn = d.phase;
  predictFn = d.predict;
  redrawSettings();
}

const views = new Set<{ settings: () => void; dyn: () => void }>();
const redrawSettings = () => views.forEach((v) => v.settings());
const redraw = () => views.forEach((v) => v.dyn());

// ── FIND ──────────────────────────────────────────────────────────────────────


function dedupeRefs(refs: TokenRef[]): TokenRef[] {
  const m = new Map<string, TokenRef>();
  for (const r of refs) if (!m.has(`${r.chainId}:${r.address.toLowerCase()}`)) m.set(`${r.chainId}:${r.address.toLowerCase()}`, r);
  return [...m.values()];
}

/** Every selected source for the selected modes and chains, in parallel, resolved through DexScreener (as the scanner). */
async function gather(f: P.FindCfg): Promise<TokenPair[]> {
  const chainOk = (c: string) => !f.chains.length || f.chains.includes(c);
  const def = (id: string) => P.FIND_SOURCES.find((d) => d.id === id)!;
  const modesOf = (id: string) => def(id).modes.filter((m) => f.modes.includes(m));
  const runs = (id: string) => !!f.sources[id] && modesOf(id).length > 0 && (!def(id).chains || def(id).chains!.some(chainOk));
  const refs: TokenRef[] = [];
  const gt: TokenPair[] = [];
  const hits: SourceHit[] = [];
  const origins = new Map<string, Set<string>>();
  const addRefs = (label: string, rs: TokenRef[]) => {
    const x = rs.filter((r) => chainOk(r.chainId));
    refs.push(...x);
    noteOrigins(origins, label, x);
    return x.length;
  };
  const addGt = (label: string, ps: TokenPair[]) => {
    const x = ps.filter((p) => chainOk(p.chainId));
    gt.push(...x);
    noteOrigins(origins, label, x);
    return x.length;
  };
  const addHits = (label: string, hs: SourceHit[]) => {
    const x = hs.filter((h) => chainOk(h.chainId));
    hits.push(...x);
    for (const h of x) noteOrigins(origins, label === 'Jupiter' && h.launchpad ? h.launchpad : label, [h]);
    noteOrigins(origins, label, x);
    return x.length;
  };
  const all = async <T,>(ps: Array<Promise<T[]>>): Promise<T[]> => {
    const r = await Promise.allSettled(ps);
    if (r.every((x) => x.status === 'rejected')) throw (r[0] as PromiseRejectedResult).reason;
    return r.flatMap((x) => (x.status === 'fulfilled' ? x.value : []));
  };
  let solPx = 0;
  const sol = solUsd().then((p) => (solPx = p), () => solPx);
  const jobs: Array<[string, () => Promise<number>]> = [];
  const m = (id: string) => modesOf(id);
  if (runs('dexscreener')) jobs.push(['dexscreener', async () => addRefs('DexScreener', await all(m('dexscreener').flatMap((md) => (md === 'trending' ? [dexProfiles('boosts-top'), dexProfiles('boosts-latest')] : [dexProfiles('profiles')]))))]);
  if (runs('geckoterminal')) {
    // GeckoTerminal ≈30 calls/min: one call per mode, per chain (at most 4 chains), queued by getJson.
    const chs = f.chains.length ? f.chains.filter((c) => chainOf(c).gt).slice(0, 4) : [undefined];
    jobs.push(['geckoterminal', async () => addGt('GeckoTerminal', await all(m('geckoterminal').flatMap((md) => chs.map((c) => gtPools(md === 'trending' ? 'trending' : 'new', c)))))]);
  }
  if (runs('dexcto')) jobs.push(['dexcto', async () => addRefs('DexScreener CTO', await dexCto())]);
  if (runs('jupiter'))
    jobs.push(['jupiter', async () => {
      const ps: Array<Promise<SourceHit[]>> = [];
      for (const md of m('jupiter')) {
        if (md === 'trending') ps.push(jupTokens('toptrending', '1h', 50), jupTokens('toporganicscore', '1h', 30), jupTokens('toptraded', '1h', 30));
        else if (md === 'new') ps.push(jupTokens('recent'));
        else ps.push(jupTokens('recent').then((hs) => hs.filter((h) => h.launchpad)), jupTokens('toptrending', '1h', 100).then((hs) => hs.filter((h) => h.launchpad)));
      }
      return addHits('Jupiter', await all(ps));
    }]);
  if (runs('coingecko')) jobs.push(['coingecko', async () => addHits('CoinGecko', await cgDiscover())]);
  if (runs('zora')) jobs.push(['zora', async () => addHits('Zora', await zoraNew())]);
  if (runs('coinranking')) jobs.push(['coinranking', async () => addHits('Coinranking', await coinrankingLists(crListsOf(savedScannerCfg().crLists)))]);
  if (runs('dextools') && dextoolsKey()) jobs.push(['dextools', async () => addHits('DEXTools', await dextoolsHot(f.chains.length ? f.chains : ['solana', 'ethereum', 'bsc', 'base'], dextoolsKey(), dextoolsPlanSaved()))]);
  if (runs('clanker')) jobs.push(['clanker', async () => addHits('Clanker', await clankerNew())]);
  if (runs('gtlaunch'))
    jobs.push(['gtlaunch', async () => {
      const ps = await gtDexPools('bsc', 'four-meme');
      gt.push(...ps);
      return addHits('four.meme', ps.map((p) => ({ chainId: p.chainId, address: p.address, origin: 'four.meme', launchpad: 'four.meme', links: [] })));
    }]);
  if (runs('watchlist'))
    jobs.push(['watchlist', async () => {
      let w: Array<{ chainId: string; address: string }> = [];
      try {
        const v = JSON.parse(lsGet(WATCH_KEY) ?? '[]') as typeof w;
        w = Array.isArray(v) ? v.filter((x) => x && typeof x.chainId === 'string' && typeof x.address === 'string') : [];
      } catch {
        /* empty */
      }
      return addRefs('Watchlist', w.map((x) => ({ chainId: x.chainId, address: x.address, links: [] })));
    }]);
  srcRun.clear();
  const res = await Promise.allSettled(jobs.map(([, run]) => run()));
  res.forEach((r, i) => srcRun.set(jobs[i][0], r.status === 'fulfilled' ? { ok: true, n: r.value } : { ok: false, n: 0, error: errText(r.reason) }));
  const hitRefs: TokenRef[] = hits.map((h) => ({ chainId: h.chainId, address: h.address, links: [] }));
  const pairs = await resolveTokens(dedupeRefs([...hitRefs, ...refs]).slice(0, 240), gt);
  return mergeHits(pairs, hits, origins, await sol);
}

// ── Context caches (regime, smart money) ───────────────────────────────────────

let regimeCache: { at: number; read: P.RegimeRead } | undefined;
async function regimeRead(): Promise<P.RegimeRead> {
  if (regimeCache && Date.now() - regimeCache.at < 10 * 60_000) return regimeCache.read;
  try {
    const [majors, sectors] = await Promise.all([fetchMajors(), fetchSectors().catch(() => [])]);
    regimeCache = { at: Date.now(), read: regime({ majors, sectors }).read };
  } catch {
    regimeCache = { at: Date.now(), read: 'unknown' };
  }
  return regimeCache.read;
}
function smartMap(): Map<string, number> {
  const m = new Map<string, number>();
  try {
    const j = JSON.parse(lsGet(WHALE_STATE) ?? 'null') as { feed?: WhaleEvent[] } | null;
    for (const s of smartMoney(Array.isArray(j?.feed) ? j.feed : [], 2, 6 * 3_600_000)) m.set(`${s.chainId}:${s.token.toLowerCase()}`, s.wallets.length);
  } catch {
    /* no whale data */
  }
  return m;
}

// ── Run ───────────────────────────────────────────────────────────────────────

const sellFacts = (r: SellReport): P.SellFacts => ({
  verdict: r.verdict,
  buyTax: r.buyTax,
  sellTax: r.sellTax,
  roundTripPct: r.roundTripPct,
  canSell: r.canSell,
  reason: (r.reasons.find((x) => x.level === 'fail') ?? r.reasons.find((x) => x.level === 'warn'))?.text,
});

async function run(dry: boolean): Promise<void> {
  if (busy) return;
  busy = true;
  stopRun = false;
  const cfg = P.sanitizeConfig(state.config);
  state.config = cfg;
  const now = Date.now();
  status = `${dry ? 'Dry run' : 'Run'}: finding candidates…`;
  progress = '';
  redraw();
  try {
    const found = bestPairs(await gather(cfg.find));
    noteCoins(found, 'Auto pipeline');
    const evals: Array<P.CandEval & Extra> = found.map((pair) => ({ key: P.tokenKey(pair.chainId, pair.address), pair, stages: P.emptyStages(), rank: P.preRank(pair, cfg.find, now), action: 'skipped', actionNote: '' }));
    for (const c of evals) {
      c.stages.find = P.findGate(c.pair, cfg.find, now);
      if (!P.passes(c.stages.find)) c.actionNote = 'rejected at Find';
    }
    const kept = evals.filter((c) => P.passes(c.stages.find)).sort((a, b) => b.rank - a.rank);
    for (const c of kept.slice(cfg.find.maxCandidates)) {
      c.stages.find = { stage: 'find', status: 'fail', ok: [], fails: [{ tag: 'candidate cap', text: `Beyond the ${cfg.find.maxCandidates} best candidates` }] };
      c.actionNote = 'over the candidate cap';
    }
    // Coins rejected in a recent run go to the back of the queue, so the next-best ones get checked.
    const heavy = P.pickHeavy(kept.slice(0, cfg.find.maxCandidates), state.rejected, Math.min(cfg.find.maxCandidates, cfg.run.maxEval), now);
    // Waiting for entry: drop expired, re-check the ones whose price entered their zone (ahead of new candidates).
    if (state.waiting.length) {
      const wp = bestPairs(await dexTokens(state.waiting.map((w) => ({ chainId: w.chainId, address: w.address }))).catch(() => [] as TokenPair[]));
      const byKey = new Map(wp.map((x) => [P.tokenKey(x.chainId, x.address), x]));
      const { due, expired } = P.waitingDue(state, Object.fromEntries([...byKey].map(([k, x]) => [k, x.priceUsd])), now);
      for (const w of expired) log('info', `${w.symbol}: waiting for entry expired (max ${cfg.analysis.entry.maxWaitH} h)`);
      for (const w of due.reverse()) {
        const pair = byKey.get(w.key);
        if (!pair || heavy.some((h) => h.key === w.key)) continue;
        const ex = evals.find((x) => x.key === w.key);
        const c: P.CandEval & Extra = ex ?? { key: w.key, pair, stages: P.emptyStages(), rank: w.rank, action: 'skipped', actionNote: '' };
        c.pair = pair;
        c.stages.find = { stage: 'find', status: 'pass', ok: ['waiting list: price entered the entry zone'], fails: [] };
        if (!ex) evals.push(c);
        heavy.unshift(c);
        log('info', `${w.symbol}: price entered its entry zone — re-checking`);
      }
      save();
    }
    for (const c of kept.slice(0, cfg.find.maxCandidates)) if (!heavy.includes(c)) c.actionNote = P.recentlyRejected(state, c.key, now) ? 'rejected in a recent run (re-checked later)' : `not evaluated (max ${cfg.run.maxEval} heavy checks per run; next run rotates)`;
    const tradeSt = loadTradeState();
    const smart = smartMap();
    const rg = cfg.analysis.enabled && cfg.analysis.regime !== 'any' ? await regimeRead() : regimeCache?.read ?? 'unknown';
    let taken = 0;
    cands = evals;
    for (const [i, c] of heavy.entries()) {
      if (stopRun) {
        c.actionNote ||= 'stopped before this check';
        continue;
      }
      const p = c.pair;
      progress = `${i + 1}/${heavy.length} · ${p.symbol}`;
      status = `${dry ? 'Dry run' : 'Run'}: ${found.length} found · ${kept.length} passed Find · checking ${progress}`;
      redraw();
      // SAFETY phase 1: deep scan (cheapest).
      const evm = isEvmVerifiable(p.chainId, p.address);
      const sellAvailable = evm || (p.chainId === 'solana' && isSolanaAddress(p.address));
      const scan = await deepScan(p).catch(() => undefined);
      const sec = scan?.security;
      const safety = safetyScore({ pair: p, sec, code: scan?.code, evm });
      const facts: P.SafetyFacts = { safety: scan ? safety : undefined, sec, sellAvailable };
      c.stages.safety = P.safetyGate(facts, cfg.safety, 'scan');
      if (!P.passes(c.stages.safety)) {
        c.actionNote = 'rejected at Safety';
        continue;
      }
      // SAFETY phase 2: explorer verification + launch forensics (only when switched on).
      if (cfg.safety.enabled && cfg.safety.requireVerified) facts.verify = await scanExplorer(p.address, { chainId: p.chainId }).then(interpretVerification, () => undefined);
      if (cfg.safety.enabled && cfg.safety.launchCheck) {
        const L = await launchCheck(p).catch(() => undefined);
        if (L) facts.launch = { score: L.score, verdict: L.verdict, devSells: L.dev.sells.length, devSoldUsd: L.dev.soldUsd, devHoldPct: L.dev.holdPct, bundles: L.bundles.length };
      }
      c.stages.safety = P.safetyGate(facts, cfg.safety, 'checks');
      if (!P.passes(c.stages.safety)) {
        c.actionNote = 'rejected at Safety';
        continue;
      }
      // SAFETY phase 3 (🔒 compulsory): sell test PASS, then the scratch paper round trip.
      const rep = sellAvailable ? await sellTest(p.chainId, p.address).catch(() => undefined) : undefined;
      if (rep) facts.sell = c.sell = sellFacts(rep);
      if (facts.sell?.verdict === 'PASS') facts.paper = c.paper = P.paperRoundTrip(p, facts.sell, { usd: cfg.safety.paperProbeUsd, feePct: lpFeeOf(p.chainId) });
      c.stages.safety = P.safetyGate(facts, cfg.safety, 'full');
      if (!P.passes(c.stages.safety)) {
        c.actionNote = 'rejected at Safety';
        continue;
      }
      // ANALYSIS (🔒 pump analysis compulsory: needs candles).
      const cd = await candlesFor(p);
      const candles: Candle[] = cd.candles;
      const pumpError: string | undefined = cd.error;
      if (cd.deferred) c.actionNote = 'retry next run (market data unavailable)';
      const pump: PumpScore | undefined = candles.length ? pumpScore(p, candles, sec, safety.gates) : undefined;
      c.pump = pump;
      const tech = candles.length ? technicals(candles) : undefined;
      const social = socialScore(p);
      let sig: P.EntrySignal | undefined;
      if (entrySignalFn && cfg.analysis.entry.enabled && candles.length)
        try {
          sig = entrySignalFn(candles, undefined, p.priceUsd);
        } catch (e) {
          log('warn', `${p.symbol}: entry model failed — ${errText(e)}`);
        }
      // Pump phase & probability: same candles as the pump analysis (no new request).
      let ph: P.PhaseRead | undefined;
      let prob: P.ProbRead | undefined;
      if (candles.length) {
        try {
          ph = phaseFn?.(candles);
        } catch (e) {
          log('warn', `${p.symbol}: phase read failed — ${errText(e)}`);
        }
        // The probability model was trained on hourly bars: 5-minute bars would turn "6 h momentum" into 30 minutes.
        if (cd.tf !== 'm5') try {
          prob = predictFn?.(candles, p, cfg.analysis.phase.horizonH);
        } catch (e) {
          log('warn', `${p.symbol}: prediction failed — ${errText(e)}`);
        }
      }
      const radarPts = radarScoreOf(p.chainId, p.address);
      const phs = P.phaseDecision(ph, prob, cfg.analysis.phase, radarPts);
      const ent = P.entryDecision(sig, cfg.analysis.entry, p.priceUsd, !!entrySignalFn, { phase: ph?.phase, radar: radarPts });
      c.phase = ph?.phase;
      c.prob = prob;
      const an = P.analysisGate(
        {
          pump,
          pumpError,
          momentum: momentumScore(p, tech).score,
          hold: holdScore(p, safety, social, sec, tech).score,
          social: social.score,
          safetyScore: safety.score,
          regime: rg,
          smartWallets: smart.get(`${p.chainId}:${p.address.toLowerCase()}`),
          ageH: p.createdAt > 0 ? (now - p.createdAt) / 3_600_000 : undefined,
          pump2x: prob?.pump2x,
          pump2xBase: prob?.baseRate,
          radar: radarPts,
        },
        cfg.analysis,
        cfg.find.maxAgeH,
        ent,
        candles.length ? phs : undefined,
      );
      c.stages.analysis = an.result;
      c.rank = an.rank;
      const reachedEntry = !an.result.fails.some((f) => f.tag !== 'entry wait' && f.tag !== 'entry avoid');
      if (reachedEntry) c.entry = ent.decision;
      if (reachedEntry && ent.decision === 'wait' && ent.signal && Number.isFinite(ent.signal.entryZone.lo) && Number.isFinite(ent.signal.entryZone.hi)) {
        const d = ent.signal.nearestDemand;
        P.upsertWaiting(state, { key: c.key, chainId: p.chainId, address: p.address, symbol: p.symbol, pairAddress: p.pairAddress, zone: ent.signal.entryZone, fair: ent.signal.fair, strength: d?.strength, accumulating: d?.accumulating, reason: ent.reason ?? 'wait', lastPrice: p.priceUsd, rank: an.rank }, cfg.analysis.entry.maxWaitH, now);
        c.actionNote = `waiting for entry: ${ent.reason ?? ''}`;
        continue;
      }
      if (reachedEntry && (ent.decision === 'avoid' || ent.decision === 'buy')) P.removeWaiting(state, c.key);
      // A waiting coin that is now late / exhausted (or below the P(≥2×) floor) leaves the waiting list.
      if (an.result.fails.some((x) => x.tag === 'phase' || x.tag === 'P(2×)')) P.removeWaiting(state, c.key);
      if (!P.passes(an.result)) {
        c.actionNote = 'rejected at Analysis';
        continue;
      }
      if (candles.length && p.priceUsd > 0) c.plan = exitPlan({ entry: p.priceUsd, candles, liquidityUsd: p.liquidityUsd, sellTax: facts.sell?.sellTax, maxImpactPct: cfg.trade.maxImpactPct || 2 });
      c.rules = P.rulesForEntry(cfg.monitor, c.plan, ent.decision === 'buy' && ent.signal ? { price: p.priceUsd, signal: ent.signal } : undefined);
      // TRADE & WALLET.
      const size = P.sizeTrade(cfg.trade, tradeSt.limits, p.liquidityUsd);
      c.stages.trade = P.tradeGate({ key: c.key, chainId: p.chainId, usd: size.usd, safetyOn: cfg.safety.enabled, runCount: taken, limits: tradeSt.limits, now }, cfg.trade, state);
      if (c.stages.trade.status === 'pass' && size.notes.length) c.stages.trade.ok.push(...size.notes);
      if (!P.passes(c.stages.trade) || c.stages.trade.status === 'off') {
        c.action = 'skipped';
        c.actionNote = c.stages.trade.status === 'off' ? 'trade stage off' : `skipped: ${c.stages.trade.fails[0]?.text ?? ''}`;
        continue;
      }
      if (stopRun) {
        c.actionNote = 'stopped: nothing was bought';
        continue;
      }
      const plan = P.planAction(cfg, p, size.usd, { dryRun: dry });
      const rules = cfg.monitor.enabled ? c.rules : { tp: [] };
      const out = P.executePlan(plan, {
        emitTrade: (ev) => fire('trademax:coin-trade', ev),
        paperBuy: (amt) => {
          const w = loadWallet(lsGet(PAPER_KEY));
          const r = paperBuy(w, { chainId: p.chainId, address: p.address, symbol: p.symbol, pairAddress: p.pairAddress }, amt, { price: p.priceUsd, liquidityUsd: p.liquidityUsd }, { feePct: lpFeeOf(p.chainId), taxPct: facts.sell?.buyTax ?? 0 });
          if (!r.ok) return r;
          const w2 = cfg.monitor.enabled ? setRules(r.wallet, posKey(p.chainId, p.address), P.toPaperRules(rules)) : r.wallet;
          lsSet(PAPER_KEY, JSON.stringify(w2));
          if (cfg.monitor.journal) emitCoinTrade(paperTradeDetail(r.trade, p.pairAddress));
          return { ok: true };
        },
      });
      if (!out) {
        c.action = 'dry';
        c.actionNote = plan.kind === 'none' ? `would ${cfg.trade.target === 'paper' ? 'paper-buy' : 'propose'} ${usd(size.usd)} (${plan.reason})` : '';
        c.stages.monitor = { stage: 'monitor', status: cfg.monitor.enabled ? 'pass' : 'off', ok: [`would attach: ${P.rulesText(rules)}`], fails: [] };
        continue;
      }
      c.action = out.status;
      c.actionNote = out.note;
      if (out.status === 'blocked') {
        c.stages.trade = { stage: 'trade', status: 'fail', ok: [], fails: [{ tag: 'paper buy', text: out.note }] };
        log('bad', `${p.symbol}: ${out.note}`);
      } else {
        taken++;
        c.stages.monitor = { stage: 'monitor', status: cfg.monitor.enabled ? 'pass' : 'off', ok: [P.rulesText(rules)], fails: [] };
        log('ok', `${p.symbol} (${chainOf(p.chainId).label}): ${out.note}`);
        onEntry(c, cfg, size.usd, rules);
      }
      P.recordEntry(state, { key: c.key, chainId: p.chainId, address: p.address, symbol: p.symbol, pairAddress: p.pairAddress, mode: cfg.trade.target, usd: size.usd, at: Date.now(), rank: c.rank, status: out.status, auto: out.auto, note: out.note, rules });
      save();
    }
    // A waiting coin that now fails Safety leaves the waiting list.
    for (const c of heavy) if (P.firstFail(c) === 'safety') P.removeWaiting(state, c.key);
    // Remember rejections so the next run rotates to unchecked candidates (dry runs too: they read the same data).
    for (const c of heavy) {
      if (c.actionNote === 'rejected at Safety') P.noteRejected(state, c.key, 'safety', now);
      else if (c.actionNote === 'rejected at Analysis') P.noteRejected(state, c.key, 'analysis', now);
    }
    save();
    cands = P.sortCands(evals);
    lastRunAt = Date.now();
    const pass = evals.filter((c) => P.STAGES.slice(0, 4).every((s) => P.passes(c.stages[s.id]))).length;
    status = `${dry ? 'Dry run' : 'Run'} ${new Date(lastRunAt).toLocaleTimeString()}: ${found.length} found · ${kept.length} passed Find · ${heavy.length} fully checked · ${pass} passed all · ${taken} entr${taken === 1 ? 'y' : 'ies'}`;
    log('info', status);
  } catch (e) {
    status = `Run failed: ${errText(e)}`;
    log('bad', status);
  } finally {
    busy = false;
    progress = '';
    redrawSettings();
    redraw();
    void refreshMonitor();
    schedule();
  }
}

function onEntry(c: P.CandEval, cfg: P.PipelineConfig, amt: number, rules: RuleSet): void {
  const p = c.pair;
  if (!cfg.monitor.enabled) return;
  if (cfg.monitor.trackWhales) fire('trademax:coin-action', { action: 'track-whales', chainId: p.chainId, address: p.address });
  if (cfg.monitor.alertEntry) {
    const real = cfg.trade.target === 'real';
    notifyOut({
      kind: 'strategy',
      source: 'Auto pipeline',
      title: `${p.symbol} (${chainOf(p.chainId).label}) — ${real ? 'real buy proposed' : 'paper entry'}`,
      body: [`Rank ${c.rank}. ${c.stages.analysis.ok.slice(0, 3).join(' · ')}`, `Size ${usd(amt)} · exits: ${P.rulesText(rules)}`, real ? 'Approve the swap in your wallet (unless unattended mode is armed in Trade → Hot wallet).' : 'Paper fill at the live price.', 'Extremely high risk. Not financial advice.'].join('\n'),
      status: real ? 'APPROVE BUY' : 'PAPER',
      symbol: p.symbol,
      ts: Date.now(),
      dedupeKey: `pipeline|${c.key}|${new Date().toISOString().slice(0, 13)}`,
    });
  }
}

function schedule(): void {
  if (timer) clearTimeout(timer);
  timer = undefined;
  if (!state.running) return;
  timer = setTimeout(() => void run(!state.config.run.act), Math.max(60, state.config.run.intervalSec) * 1000);
}
function start(): void {
  state.running = true;
  save();
  log('info', `Continuous started (${state.config.run.act ? 'executing' : 'dry run'}, every ${state.config.run.intervalSec} s)`);
  void run(!state.config.run.act);
}
function stop(): void {
  state.running = false;
  if (busy) stopRun = true;
  if (timer) clearTimeout(timer);
  timer = undefined;
  log('info', 'Continuous stopped');
  redraw();
}

// ── MONITOR ───────────────────────────────────────────────────────────────────

let monBusy = false;
let monAt = 0;
async function refreshMonitor(): Promise<void> {
  if (monBusy) return;
  monBusy = true;
  try {
    const open = state.entries.filter(P.isOpenEntry);
    const prices: Record<string, number> = {};
    const liq: Record<string, number> = {};
    if (open.length) {
      const ps = bestPairs(await dexTokens(open.map((e) => ({ chainId: e.chainId, address: e.address }))).catch(() => [] as TokenPair[]));
      for (const p of ps) {
        prices[P.tokenKey(p.chainId, p.address)] = p.priceUsd;
        liq[P.tokenKey(p.chainId, p.address)] = p.liquidityUsd;
      }
    }
    // Paper exits for the pipeline's own paper positions (the template mapped onto paper rules).
    let w = loadWallet(lsGet(PAPER_KEY));
    let sold = false;
    for (const e of open.filter((x) => x.mode === 'paper')) {
      const pos = w.positions[e.key];
      const px = prices[e.key];
      if (!pos || !(px > 0) || !state.config.monitor.enabled) continue;
      const marked = mark(pos, { price: px, liquidityUsd: liq[e.key] || pos.lastLiq });
      const hit = ruleHit(marked);
      if (!hit) continue;
      const r = paperSell({ ...w, positions: { ...w.positions, [e.key]: marked } }, e.key, 1, { price: px, liquidityUsd: marked.lastLiq }, { feePct: lpFeeOf(e.chainId) }, Date.now(), `Auto: ${hit}`);
      if (!r.ok) continue;
      w = r.wallet;
      sold = true;
      if (state.config.monitor.journal) emitCoinTrade(paperTradeDetail(r.trade, e.pairAddress));
      log('ok', `${e.symbol}: paper exit — ${hit} → ${usd(r.trade.usd)} (P/L ${usd(r.trade.pnl ?? 0)})`);
    }
    if (sold) lsSet(PAPER_KEY, JSON.stringify(w));
    const paper: Record<string, P.PaperPos> = {};
    for (const [k, p] of Object.entries(w.positions)) paper[k] = { qty: p.qty, cost: p.cost, lastPrice: p.lastPrice };
    const j = mergeData(parseData(lsGet(JOURNAL_KEY)), parseData(lsGet(BUFFER_KEY)));
    const trips = buildTrips(j.fills, j.notes);
    monRows = P.monitorRows(state.entries.slice(0, 60), { trips, paper, prices });
    for (const r of monRows) {
      if (r.state !== 'closed' || r.entry.closedAt || r.entry.status === 'blocked') continue;
      r.entry.closedAt = Date.now();
      log('info', `${r.entry.symbol}: position closed`);
      if (state.config.monitor.enabled && state.config.monitor.alertExit)
        notifyOut({ kind: 'strategy', source: 'Auto pipeline', title: `${r.entry.symbol} — ${r.entry.mode} position closed`, body: 'Exited by its rules or manually. See Coin journal. Not financial advice.', status: 'EXIT', symbol: r.entry.symbol, ts: Date.now(), dedupeKey: `pipeline-exit|${r.entry.key}|${r.entry.at}` });
    }
    save();
    monAt = Date.now();
  } finally {
    monBusy = false;
    redraw();
  }
}

// ── Rendering helpers ─────────────────────────────────────────────────────────

const getPath = (path: string): unknown => path.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), state.config);
function setPath(path: string, v: unknown): void {
  const ks = path.split('.');
  let o = state.config as unknown as Record<string, unknown>;
  for (const k of ks.slice(0, -1)) o = (o[k] ??= {}) as Record<string, unknown>;
  o[ks[ks.length - 1]] = v;
}
const num = (path: string, label: string, title: string, step = 1) => `<label class="pl-f" title="${esc(title)}"><span>${esc(label)}</span><input type="number" min="0" step="${step}" data-p="${path}" value="${esc(getPath(path) ?? '')}"/></label>`;
const ck = (path: string, label: string, title: string) => `<label class="pl-ck" title="${esc(title)}"><input type="checkbox" data-p="${path}" data-t="b" ${getPath(path) ? 'checked' : ''}/> <span>${esc(label)}</span></label>`;
const sel = (path: string, label: string, title: string, opts: Array<[string, string]>) => `<label class="pl-f" title="${esc(title)}"><span>${esc(label)}</span><select data-p="${path}" data-t="s">${opts.map(([v, l]) => `<option value="${v}" ${String(getPath(path)) === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
const lock = (label: string, title: string) => `<span class="pl-lock" title="${esc(title)}">🔒 ${esc(label)} <b>required</b></span>`;
const sw = (stage: P.StageId, title: string) => `<label class="pl-sw" title="${esc(title)}"><input type="checkbox" data-p="${stage}.enabled" data-t="b" ${(state.config[stage as keyof P.PipelineConfig] as { enabled: boolean }).enabled ? 'checked' : ''}/><span>on</span></label>`;

function card(stage: P.StageId, sub: string, body: string, swTitle: string): string {
  const s = P.STAGES.find((x) => x.id === stage)!;
  const n = P.STAGES.findIndex((x) => x.id === stage) + 1;
  return `<section class="pl-card" data-stage="${stage}"><header class="pl-ch"><span class="pl-num">${n}</span><span class="pl-ct">${s.icon} ${esc(s.label)}</span><small class="pl-sub">${esc(sub)}</small>${sw(stage, swTitle)}</header><div class="pl-cb">${body}</div></section>`;
}

function findCard(): string {
  const f = state.config.find;
  const ids = P.FIND_SOURCES.map((d) => d.id as string);
  const pickSt = P.pickState(f.sources, ids);
  const srcs = P.FIND_SOURCES.map((d) => {
    const r = srcRun.get(d.id);
    const st = !r ? '<i class="pl-mut">—</i>' : r.ok ? `<i class="pl-ok" title="Live: ${r.n} tokens last run">✓ ${r.n}</i>` : `<i class="pl-bad" title="${esc(r.error ?? 'failed')}">✗ failed</i>`;
    const chains = d.chains ? d.chains.map((c) => chainOf(c).label).join(', ') : 'all chains';
    return `<label class="pl-src ${f.sources[d.id] ? 'on' : ''}" title="${esc(`${d.desc} · modes: ${d.modes.join(', ')}`)}"><input type="checkbox" data-src="${esc(d.id)}" ${f.sources[d.id] ? 'checked' : ''}/><span class="pl-sl">${esc(d.label)}</span><small>${esc(chains)}</small>${st}</label>`;
  }).join('');
  const gtChains = CHAINS.filter((c) => c.gt);
  const chainChips = gtChains.map((c) => `<label class="pl-chip ${!f.chains.length || f.chains.includes(c.id) ? 'on' : ''}"><input type="checkbox" data-ch="${esc(c.id)}" ${!f.chains.length || f.chains.includes(c.id) ? 'checked' : ''}/> ${esc(c.label)}</label>`).join('');
  const modes = (['trending', 'new', 'launchpads'] as const).map((m) => `<label class="pl-chip ${f.modes.includes(m) ? 'on' : ''}" title="Scan mode: sources serving it run"><input type="checkbox" data-mode="${m}" ${f.modes.includes(m) ? 'checked' : ''}/> ${m}</label>`).join('');
  return card(
    'find',
    'sources, chains, bands',
    `<div class="pl-row pl-pickbar"><label class="pl-ck" title="All sources"><input type="checkbox" data-src-all data-ind="${pickSt === 'some' ? 1 : 0}" ${pickSt === 'all' ? 'checked' : ''}/> <b>All sources</b></label>
      <button class="pl-mini" data-pick="all">Select all</button><button class="pl-mini" data-pick="none">None</button><button class="pl-mini" data-pick="launchpads">Launchpads only</button><button class="pl-mini" data-pick="trending">Trending only</button></div>
    ${pickMsg ? `<div class="pl-msg">${esc(pickMsg)}</div>` : ''}
    <div class="pl-srcs">${srcs}</div>
    <div class="pl-row"><span class="pl-lbl">Modes</span>${modes}</div>
    <div class="pl-row"><span class="pl-lbl">Chains</span><label class="pl-chip ${!f.chains.length ? 'on' : ''}"><input type="checkbox" data-ch-all ${!f.chains.length ? 'checked' : ''}/> <b>All chains</b></label>${chainChips}</div>
    <div class="pl-fields">${num('find.minAgeMin', 'Min age (min)', 'Ignore the first minutes')}${num('find.maxAgeH', 'Max age (h)', '0 = no limit', 0.5)}${num('find.minLiqUsd', 'Min liquidity $', 'Pooled tokens only (bonding-curve tokens have none)', 1000)}${num('find.maxLiqUsd', 'Max liquidity $', '0 = no limit', 10000)}${num('find.minVolH24', 'Min 24h volume $', '', 1000)}${num('find.minMcap', 'Min mcap $', '', 10000)}${num('find.maxMcap', 'Max mcap $', '0 = no limit', 100000)}${sel('find.curve', 'Launchpad', 'Bonding-curve filter', [
      ['any', 'any'],
      ['on-curve', 'on curve only'],
      ['migrated', 'migrated only'],
      ['no-curve', 'exclude on-curve'],
    ])}${num('find.maxCandidates', 'Keep best', 'Candidates kept after Find')}</div>`,
    'Off = the Find filters pass everything the sources return',
  );
}

function safetyCard(): string {
  return card(
    'safety',
    'scan → checks → compulsory',
    `<div class="pl-row">${lock('Sell test PASS', 'On-chain simulated buy and sell (sellTest). WARN or FAIL rejects. Always on.')}${lock('Paper buy → sell round trip', 'Throwaway paper buy then sell on a scratch wallet with measured taxes + impact (never your paper wallet). Always on.')}</div>
    <div class="pl-fields">${num('safety.maxSellRoundTripPct', '🔒 Sell-test loss max %', `Tighten only (cap ${P.SAFE_CAPS.maxSellRoundTripPct}%)`, 0.5)}${num('safety.maxPaperRoundTripPct', '🔒 Paper RT loss max %', `Tighten only (cap ${P.SAFE_CAPS.maxPaperRoundTripPct}%)`, 0.5)}${num('safety.paperProbeUsd', '🔒 Probe size $', `Scratch paper probe (max $${P.SAFE_CAPS.paperProbeUsd})`)}${num('safety.maxBuyTaxPct', 'Max buy tax %', `Cap ${P.SAFE_CAPS.maxBuyTaxPct}%`, 0.5)}${num('safety.maxSellTaxPct', 'Max sell tax %', `Cap ${P.SAFE_CAPS.maxSellTaxPct}%`, 0.5)}</div>
    <div class="pl-sep">Optional checks <small>(stage switch)</small></div>
    <div class="pl-row">${ck('safety.blockDanger', 'Block danger / honeypot', 'Deep-scan verdict')}${ck('safety.requireVerified', 'Verified contract', 'Explorer source verification (EVM) / renounced authorities (Solana)')}${ck('safety.launchCheck', 'Launch fairness', 'Snipers, bundles, dev (launchForensics)')}${ck('safety.noDevDump', 'No dev dump', 'Dev wallet sold')}${ck('safety.strictUnknown', 'Unknown = fail', 'Unknown LP / holders / taxes / launch fail')}</div>
    <div class="pl-fields">${num('safety.minSafetyScore', 'Min safety score', '0–100')}${num('safety.minLpLockedPct', 'LP lock floor %', 'Locked or burned')}${num('safety.maxTop10Pct', 'Top-10 cap %', 'Holder concentration')}${num('safety.minLaunchScore', 'Launch score floor', '0–100')}</div>`,
    'Off = only the compulsory checks (sell test, paper round trip, tax caps) run. Real buys need it on.',
  );
}

/** "Pump phase & probability" step settings (after the pump analysis, before entry timing). */
function phaseSection(): string {
  const loaded = phaseFn && predictFn ? 'phase + P(≥2×) model' : phaseFn ? 'phase only (prediction model not loaded)' : 'model not loaded';
  return `<div class="pl-sep">Pump phase &amp; probability <small>${esc(loaded)}</small></div>
    <div class="pl-fields">${sel('analysis.phase.mode', 'Phase mode', "Rank, don't gate: only late / exhausted are rejected (already extended — don't chase); P(≥2×) feeds the rank", P.PHASE_MODES.map((m) => [m, P.PHASE_MODE_LABEL[m]] as [string, string]))}${num('analysis.phase.minPump2x', 'Min P(≥2×) (0–1)', 'Optional floor, e.g. 0.05 = 5%. 0 = off', 0.005)}${sel('analysis.phase.horizonH', 'Horizon', 'Prediction horizon', [
      ['6', '6 h'],
      ['24', '24 h'],
      ['72', '72 h'],
    ])}${num('analysis.phase.probWeight', 'w P(≥2×)', 'Rank weight of P(≥2×): 50 pts at the base rate, 100 at 4× (0 = ignore). Radar early score adds ≤ ' + P.RADAR_TIE + ' pts as a tie-breaker', 0.5)}</div>
    <div class="pl-note">History (24h, out of sample): pre-pump/early reached 2× ≈0.3% vs ≈1.6% for coins already moving (small sample). Probabilities are estimates, not promises. <button class="pl-mini" data-radar-tab="model" title="Open Coin → Radar on its Model accuracy tab">🚨 Model accuracy</button></div>`;
}

function analysisCard(): string {
  const w = ['pump', 'momentum', 'hold', 'social', 'safety', 'fresh'].map((k) => num(`analysis.weights.${k}`, `w ${k}`, 'Ranking weight (0 = ignore)', 0.5)).join('');
  return card(
    'analysis',
    'pump model, scores, regime, rank',
    `<div class="pl-row">${lock('Pump analysis', `pumpModel score + exit plan on hourly candles. Missing, blocked or below the minimum rejects. Minimum ≥ ${P.PUMP_FLOOR}.`)}</div>
    <div class="pl-fields">${num('analysis.minPump', '🔒 Min pump score', `Raise only (floor ${P.PUMP_FLOOR})`)}${num('analysis.minMomentum', 'Min momentum', '0 = off')}${num('analysis.minHold', 'Min hold score', '0 = off')}${sel('analysis.regime', 'Market regime', 'marketContext regime', [
      ['any', 'any'],
      ['skip-risk-off', 'skip risk-off'],
      ['risk-on-only', 'risk-on only'],
    ])}${num('analysis.smartBoost', 'Smart-money pts/wallet', 'Tracked whales that bought (Whale tracker)')}${num('analysis.smartMaxBoost', 'Smart boost max', '')}${num('analysis.minRank', 'Min rank', '0–100')}</div>
    <div class="pl-sep">Ranking weights</div><div class="pl-fields">${w}</div>
    ${phaseSection()}
    <div class="pl-sep">Entry timing — buyers waiting <small>${entrySignalFn ? 'key-level model' : 'Entry timing: model not loaded'}</small></div>
    <div class="pl-row">${ck('analysis.entry.enabled', 'Use entry timing', 'Last Analysis step: BUY proceeds, WAIT goes to the waiting list, AVOID rejects')}${ck('analysis.entry.requireBuy', 'Require BUY state', 'Off: WAIT also proceeds when every floor is met')}${ck('analysis.entry.requireAccumulating', 'Require accumulating zone', 'Revisit buying, repeat buyers, absorption')}${ck('analysis.entry.breakout', 'Breakout entries', 'An early / igniting coin (phase early, or pre-pump with radar ≥ 50) may enter at its highs instead of waiting for a pullback that early runners rarely give')}</div>
    <div class="pl-fields">${num('analysis.entry.minZoneStrength', 'Min buyer-zone strength', '0–100')}${num('analysis.entry.minRR', 'Min reward:risk', 'To the nearest supply zone', 0.1)}${num('analysis.entry.maxWaitH', 'Max wait (h)', 'Waiting list expiry', 1)}${num('analysis.entry.maxAboveFairPct', 'Max above fair %', '0 = entry at or below fair value', 0.5)}</div>`,
    'Off = only the compulsory pump analysis gates; rank is still computed',
  );
}

function walletStatus(): string {
  const ts = loadTradeState();
  const win = window as unknown as { ethereum?: unknown; solana?: unknown; phantom?: unknown };
  const browser = win.ethereum || win.solana || win.phantom ? 'browser wallet detected' : 'no browser wallet detected';
  const hot = HW.isUnattendedActive();
  const t = state.config.trade;
  const eff = t.target !== 'real' ? 'paper: no wallet used' : t.realSign === 'unattended' && ts.armed && ts.autoSign === 'unattended' && hot ? 'unattended: the hot wallet signs within your limits' : t.realSign === 'unattended' ? 'unattended requested, but the Trade hot wallet is not armed → approve-each ticket' : 'approve each buy in your wallet';
  return `<div class="pl-wallet"><span class="${ts.armed ? 'pl-ok' : 'pl-bad'}">real trading ${ts.armed ? 'armed' : 'off'}</span><span>${esc(browser)}</span><span class="${hot ? 'pl-warnc' : 'pl-mut'}">hot wallet ${hot ? 'loaded + unattended' : 'off'}</span><span class="pl-mut">limits $${ts.limits.perTradeUsd}/trade · $${ts.limits.dailyUsd}/day</span></div>
    <div class="pl-eff ${t.target}">→ ${esc(eff)}</div>
    <div class="pl-row"><button class="pl-mini" data-open="coin-wallet">👛 Wallet</button><button class="pl-mini" data-open="coin-trade-rules">🎯 Auto rules</button><button class="pl-mini" data-open="coin-hot-wallet">🔥 Hot wallet</button><button class="pl-mini" data-open="coin-paper">🧪 Paper wallet</button></div>`;
}

function tradeCard(): string {
  const t = state.config.trade;
  return card(
    'trade',
    'target, size, caps',
    `<div class="pl-row"><span class="pl-seg" title="Where entries go"><button data-target="paper" class="${t.target === 'paper' ? 'on' : ''}">Paper</button><button data-target="real" class="${t.target === 'real' ? 'on' : ''}">Real</button></span>
      ${t.target === 'real' ? sel('trade.realSign', 'Real signing', 'approve each (default) or unattended (only when the Trade window hot wallet is armed)', [
        ['approve', 'approve each'],
        ['unattended', 'unattended (hot wallet)'],
      ]) : ''}</div>
    <div class="pl-fields">${num('trade.sizeUsd', 'Size per trade $', 'Real: capped by Trade limits', 1)}${num('trade.maxImpactPct', 'Max impact %', 'Size cut to this price impact (0 = off)', 0.5)}${num('trade.maxOpen', 'Max open', '')}${num('trade.maxPerDay', 'Max per day', 'Rolling 24 h')}${num('trade.maxPerRun', 'Max per run', '')}${num('trade.cooldownMin', 'Cooldown (min)', 'Per token')}</div>
    ${walletStatus()}`,
    'Off = evaluate only, never enter',
  );
}

function monitorCard(): string {
  const r = state.config.monitor.rules;
  const tp = r.tp.map((s) => `${s.mult}:${s.pct}`).join(', ');
  return card(
    'monitor',
    'exit rules, whales, alerts, journal',
    `<div class="pl-fields"><label class="pl-f pl-wide" title="Take-profit ladder: multiple:percent of the original, comma separated"><span>TP ladder (× : %)</span><input type="text" data-rule="tp" value="${esc(tp)}"/></label>
      <label class="pl-f" title="0 = off"><span>Stop loss %</span><input type="number" min="0" data-rule="stopLossPct" value="${esc(r.stopLossPct ?? 0)}"/></label>
      <label class="pl-f" title="Trailing arms at this multiple"><span>Trail after ×</span><input type="number" min="0" step="0.1" data-rule="trail.activateMult" value="${esc(r.trail?.activateMult ?? 0)}"/></label>
      <label class="pl-f" title="Drop from the high (0 = off)"><span>Trail drop %</span><input type="number" min="0" data-rule="trail.dropPct" value="${esc(r.trail?.dropPct ?? 0)}"/></label>
      <label class="pl-f" title="0 = off"><span>Time stop (h)</span><input type="number" min="0" data-rule="timeStop.hours" value="${esc(r.timeStop?.hours ?? 0)}"/></label>
      <label class="pl-f" title="Exit if still below this multiple"><span>Time min ×</span><input type="number" min="0" step="0.05" data-rule="timeStop.minMult" value="${esc(r.timeStop?.minMult ?? 0)}"/></label>
      <label class="pl-f" title="Pool liquidity drop from peak (0 = off)"><span>Rug guard liq −%</span><input type="number" min="0" data-rule="rug.liqDropPct" value="${esc(r.rug?.liqDropPct ?? 0)}"/></label></div>
    <div class="pl-row">${ck('monitor.usePumpPlan', 'Pre-fill from pump exit plan', 'Stop (never looser) and TP ladder from pumpModel.exitPlan')}${ck('monitor.useEntryLevels', 'Use entry levels', "Entry model stop / invalidation (never looser), nearest supply as the first take-profit")}${ck('monitor.trackWhales', 'Track whales on entry', 'Hands the token to the Whale tracker')}${ck('monitor.alertEntry', 'Alert on entry', 'Notification outbox')}${ck('monitor.alertExit', 'Alert on exit', '')}${ck('monitor.journal', 'Journal paper fills', "'trademax:coin-trade-done'")}</div>
    <div class="pl-mut pl-small">Real positions: the Trade window's engine applies its exit rules (🎯 Auto rules). Paper positions: these rules, watched here.</div>`,
    'Off = no exit rules / alerts attached to new entries',
  );
}

function settingsHtml(): string {
  const presetOpts = [...Object.entries(P.PRESETS).map(([k, v]) => `<option value="b:${k}" title="${esc(v.desc)}">${esc(v.label)}</option>`), ...Object.keys(state.custom).map((k) => `<option value="c:${esc(k)}">★ ${esc(k)}</option>`)].join('');
  return `<div class="pl-stages">${findCard()}${safetyCard()}${analysisCard()}${tradeCard()}${monitorCard()}</div>
    <div class="pl-bar pl-presets"><span class="pl-lbl">Preset</span><select data-preset><option value="">choose…</option>${presetOpts}</select><button class="pl-mini" data-act="save-preset">Save as…</button><button class="pl-mini" data-act="del-preset" ${Object.keys(state.custom).length ? '' : 'disabled'}>Delete saved</button><button class="pl-mini" data-act="reset">Reset to defaults</button></div>`;
}

const cellOf = (r: P.StageResult) => {
  const why = P.stageWhy(r);
  const cls = r.status === 'pass' ? 'pl-ok' : r.status === 'fail' ? 'pl-bad' : 'pl-mut';
  const ic = r.status === 'pass' ? '✓' : r.status === 'fail' ? '✗' : r.status === 'off' ? '○' : '·';
  return `<td class="pl-cell" title="${esc(r.status === 'fail' ? r.fails.map((f) => f.text).join(' · ') : why)}"><span class="${cls}">${ic}</span> <span class="pl-why">${esc(r.status === 'pending' ? '' : why)}</span></td>`;
};

function funnelHtml(): string {
  if (!cands.length) return '<div class="pl-empty">No run yet. “Run once” evaluates every stage and proposes nothing.</div>';
  const rows = P.funnel(cands)
    .map((r) => {
      const s = P.STAGES.find((x) => x.id === r.stage)!;
      const w = r.entered ? Math.round((r.passed / r.entered) * 100) : 0;
      return `<div class="pl-fr"><span class="pl-fl">${s.icon} ${esc(s.label)}</span><span class="pl-fn">${r.entered} → <b>${r.passed}</b></span><span class="pl-fbar"><i style="width:${w}%"></i></span><span class="pl-ftop" title="${esc(r.top.map((t) => `${t.tag} ×${t.n}: ${t.example}`).join('\n'))}">${r.wait !== undefined ? `<b class="pl-badge ph-late" title="Rejected by the pump phase &amp; probability step">phase ${r.phase ?? 0}</b> <b class="pl-badge wait">wait ${r.wait}</b> <b class="pl-badge avoid">avoid ${r.avoid ?? 0}</b> ` : ''}${esc(r.top.map((t) => `${t.tag} ×${t.n}`).join(' · ') || '—')}</span></div>`;
    })
    .join('');
  const src = P.sourceCounts(cands)
    .map((s) => `<span class="pl-sc" title="${s.found} listed · ${s.passedFind} passed Find · ${s.passedAll} passed all">${esc(s.origin)} <b>${s.found}</b>/${s.passedFind}/${s.passedAll}</span>`)
    .join('');
  return `${rows}<div class="pl-scs"><span class="pl-lbl" title="listed / passed Find / passed all">By source</span>${src}</div>`;
}

function candTable(): string {
  if (!cands.length) return '';
  const rows = cands
    .slice(0, 80)
    .map((c) => {
      const p = c.pair;
      const sellC = c.sell ? `<span class="${c.sell.verdict === 'PASS' ? 'pl-ok' : c.sell.verdict === 'FAIL' ? 'pl-bad' : 'pl-warnc'}">${c.sell.verdict}</span>${c.sell.roundTripPct !== undefined ? ` −${c.sell.roundTripPct.toFixed(1)}%` : ''}` : '<span class="pl-mut">—</span>';
      const sellT = c.sell ? `${c.sell.verdict}${c.sell.reason ? `: ${c.sell.reason}` : ''} · buy tax ${c.sell.buyTax ?? '?'}% · sell tax ${c.sell.sellTax ?? '?'}%` : 'Not run (only for coins that passed the earlier checks)';
      const paperC = c.paper ? (c.paper.ok ? `<span class="pl-ok">✓</span> −${c.paper.roundTripPct.toFixed(1)}%` : '<span class="pl-bad">✗</span>') : '<span class="pl-mut">—</span>';
      const paperT = c.paper ? `${c.paper.ok ? '' : `${c.paper.error} · `}buy ${usd(c.paper.buyUsd)} @ ${c.paper.buyFillPrice.toPrecision(4)} → sell ${usd(c.paper.sellUsd)} @ ${c.paper.sellFillPrice ? c.paper.sellFillPrice.toPrecision(4) : '0'} · round trip −${c.paper.roundTripPct.toFixed(2)}%` : 'Not run';
      const pumpC = c.pump ? `${c.pump.score} <small>${c.pump.band}</small>` : '<span class="pl-mut">—</span>';
      const pumpT = c.pump ? [`${c.pump.score} (${c.pump.band})`, ...c.pump.blocks.map((b) => `blocked: ${b}`), ...[...c.pump.parts].sort((a, b) => Math.abs(b.pts) - Math.abs(a.pts)).slice(0, 4).map((x) => `${x.label} ${x.pts >= 0 ? '+' : ''}${x.pts}`), c.plan ? `exit plan: stop ${c.plan.stopPct.toFixed(0)}%, TP ${c.plan.targets.map((t) => `${t.mult}×`).join(' ')}` : ''].filter(Boolean).join('\n') : 'Not reached';
      const phC = c.phase ? `<b class="pl-badge ph-${c.phase}">${esc(P.PHASE_BADGE[c.phase])}</b>` : '';
      const prC = c.prob ? `<span class="pl-p2">${(c.prob.pump2x * 100).toFixed(c.prob.pump2x < 0.1 ? 1 : 0)}%</span> <small class="pl-conf ${c.prob.confidence.level}">${c.prob.confidence.level}</small>` : '';
      const drv = c.prob ? c.prob.topDrivers.slice(0, 3).map((d) => `${d.logOdds >= 0 ? '▲' : '▼'} ${d.label}`) : [];
      const phT = [c.phase ? `Phase: ${c.phase}` : 'Phase: not reached', c.prob ? `P(≥2×) ${(c.prob.pump2x * 100).toFixed(2)}% · P(≥3×) ${(c.prob.pump3x * 100).toFixed(2)}% within ${c.prob.horizonH} h · ${c.prob.confidence.level} confidence` : '', c.prob?.confidence.note ?? '', drv.length ? `Top drivers: ${drv.join(', ')}` : '', 'Estimates, not promises.'].filter(Boolean).join('\n');
      const phaseCell = c.phase || c.prob ? `<td class="pl-ph" title="${esc(phT)}">${phC}${phC && prC ? ' ' : ''}${prC}${drv.length ? `<div class="pl-drv">${esc(drv.join(' · '))}</div>` : ''}</td>` : '<td><span class="pl-mut">—</span></td>';
      const act = c.action === 'paper-bought' || c.action === 'proposed' ? 'pl-ok' : c.action === 'blocked' ? 'pl-bad' : c.action === 'dry' ? 'pl-info' : 'pl-mut';
      return `<tr><td class="pl-tok"><a href="#" data-coin="${esc(c.key)}" title="${esc(`${p.name} · ${(p.origins ?? []).join(', ')}`)}">${esc(p.symbol)}</a></td><td class="pl-chn">${esc(chainOf(p.chainId).label)}</td>${cellOf(c.stages.find)}${cellOf(c.stages.safety)}<td class="pl-num2" title="${esc(sellT)}">${sellC}</td><td class="pl-num2" title="${esc(paperT)}">${paperC}</td>${cellOf(c.stages.analysis)}<td class="pl-num2" title="${esc(pumpT)}">${pumpC}</td>${phaseCell}<td>${c.entry ? `<b class="pl-badge ${c.entry}">${c.entry === 'unavailable' ? 'n/a' : c.entry}</b>` : '<span class="pl-mut">—</span>'}</td>${cellOf(c.stages.trade)}<td class="pl-num2" title="Rank 0–100">${c.rank}</td><td class="pl-cell" title="${esc(c.actionNote)}"><span class="${act}">${esc(c.action)}</span> <span class="pl-why">${esc(c.actionNote)}</span></td></tr>`;
    })
    .join('');
  return `<div class="pl-tw"><table class="pl-tbl"><thead><tr><th>Token</th><th>Chain</th><th title="Find">🔎 Find</th><th title="Safety">🛡 Safety</th><th title="🔒 Sell test">Sell test</th><th title="🔒 Paper buy→sell round trip">Paper RT</th><th title="Analysis">📈 Analysis</th><th title="🔒 Pump score">Pump</th><th title="Pump phase · P(≥2×) within the horizon (confidence) · top drivers">Phase · P(2×)</th><th title="Entry timing: buy / wait / avoid">Entry</th><th title="Trade & wallet">💱 Trade</th><th>Rank</th><th>Action</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function monitorHtml(): string {
  if (!monRows.length) return '<div class="pl-empty">No pipeline positions yet.</div>';
  const rows = monRows
    .slice(0, 40)
    .map((r) => {
      const e = r.entry;
      const cls = r.pnlUsd > 0 ? 'pl-ok' : r.pnlUsd < 0 ? 'pl-bad' : 'pl-mut';
      return `<tr><td class="pl-tok"><a href="#" data-coin="${esc(e.key)}">${esc(e.symbol)}</a></td><td><span class="pl-pill ${e.mode}">${e.mode}</span></td><td>${esc(r.state)}</td><td class="pl-num2">${usd(r.cost)}</td><td class="pl-num2">${r.valueUsd ? usd(r.valueUsd) : '—'}</td><td class="pl-num2 ${cls}">${r.state === 'awaiting fill' ? '—' : `${usd(r.pnlUsd)} (${pct(r.pnlPct)})`}</td><td class="pl-cell" title="${esc(P.rulesText(e.rules))}"><span class="pl-why">${esc(P.rulesText(e.rules))}</span></td><td class="pl-acts"><button class="pl-mini" data-whale="${esc(e.key)}" title="Track whales for this token">🐋</button><button class="pl-mini" data-alert="${esc(e.key)}" title="Add a coin alert">🔔</button>${r.state === 'awaiting fill' ? `<button class="pl-mini" data-drop="${esc(e.key)}" title="You did not take this buy: free its place">✕</button>` : ''}</td></tr>`;
    })
    .join('');
  return `<div class="pl-tw"><table class="pl-tbl"><thead><tr><th>Token</th><th>Mode</th><th>State</th><th>Cost</th><th>Value</th><th>P/L</th><th>Exit rules</th><th></th></tr></thead><tbody>${rows}</tbody></table></div><div class="pl-mut pl-small">${monAt ? `Prices ${new Date(monAt).toLocaleTimeString()}` : ''} · real P/L from the Coin journal · paper from the paper wallet</div>`;
}

function waitingHtml(): string {
  if (!state.waiting.length) return `<div class="pl-empty">${entrySignalFn ? 'No coins waiting. WAIT signals land here with their entry zone.' : 'Entry timing: model not loaded.'}</div>`;
  const now = Date.now();
  const fx = (x: number) => (x > 0 ? x.toPrecision(4) : '—');
  const rows = state.waiting
    .map((w) => {
      const d = P.zoneDistancePct(w.lastPrice, w.zone);
      const left = Math.max(0, w.expiresAt - now) / 3_600_000;
      return `<tr><td class="pl-tok"><a href="#" data-coin="${esc(w.key)}" title="${esc(w.reason)}">${esc(w.symbol)}</a></td><td class="pl-num2">${fx(w.lastPrice)}</td><td class="pl-num2">${fx(w.zone.lo)}–${fx(w.zone.hi)}</td><td class="pl-num2 ${d === 0 ? 'pl-ok' : ''}">${Number.isFinite(d) ? pct(d) : '—'}</td><td class="pl-num2">${w.strength !== undefined ? Math.round(w.strength) : '—'}</td><td>${w.accumulating ? '<span class="pl-ok">✓</span>' : '<span class="pl-mut">—</span>'}</td><td class="pl-num2">${left >= 1 ? `${left.toFixed(1)} h` : `${Math.round(left * 60)} min`}</td><td class="pl-cell" title="${esc(w.reason)}"><span class="pl-why">${esc(w.reason)}</span></td></tr>`;
    })
    .join('');
  return `<div class="pl-tw"><table class="pl-tbl"><thead><tr><th>Token</th><th>Price</th><th>Entry zone</th><th title="+ above the zone, 0 inside">Distance</th><th>Strength</th><th title="Accumulating buyer zone">Accum.</th><th>Time left</th><th>Reason</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function logHtml(): string {
  if (!state.log.length) return '<div class="pl-empty">No activity yet.</div>';
  return state.log
    .slice(0, 60)
    .map((l) => `<div class="pl-log ${l.level}"><small>${new Date(l.at).toLocaleTimeString()}</small> ${esc(l.text)}</div>`)
    .join('');
}

function controlsHtml(): string {
  const c = state.config;
  const open = P.openEntries(state).length;
  return `<div class="pl-bar"><button class="pl-btn" data-act="dry" ${busy ? 'disabled' : ''} title="Evaluates every stage and proposes nothing">▶ Run once (dry run)</button>
    ${state.running ? '<button class="pl-btn stop" data-act="stop">■ Stop</button>' : `<button class="pl-btn go" data-act="start" ${busy ? 'disabled' : ''} title="Runs every interval">⟳ Start continuous</button>`}
    <label class="pl-ck pl-exec ${c.run.act ? 'on' : ''}" title="Continuous runs act on passing candidates (${c.trade.target === 'real' ? 'real proposals' : 'paper buys'}). Off = continuous dry run"><input type="checkbox" data-p="run.act" data-t="b" ${c.run.act ? 'checked' : ''}/> <span>Execute (${c.trade.target})</span></label>
    ${num('run.intervalSec', 'Every (s)', 'Continuous interval, min 60', 30)}${num('run.maxEval', 'Heavy checks / run', 'Sell test, deep scan, explorer, launch: at most this many per run (1–12)')}
    <span class="pl-mut pl-small">${open}/${c.trade.maxOpen} open · ${P.entriesToday(state)}/${c.trade.maxPerDay} today</span></div>
    <div class="pl-status">${esc(status)}${busy ? ' ⏳' : ''}</div>
    ${c.trade.target === 'real' && c.run.act ? `<div class="pl-armed">REAL target with Execute on → ${c.trade.realSign === 'unattended' ? 'buys are sent for unattended signing (effective only if Trade → Hot wallet is armed; otherwise each opens an approve ticket)' : 'each buy opens a ticket you approve in your wallet'}.</div>` : ''}`;
}

// ── Window ────────────────────────────────────────────────────────────────────

function build(body: HTMLElement): () => void {
  body.innerHTML = `<div class="pl-root"><div class="pl-banner">${esc(BANNER)}</div><div data-r="ctl"></div><div data-r="set"></div>
    <div class="pl-sec"><div class="pl-h">Funnel <small>entered → passed · top rejections</small></div><div data-r="fun"></div></div>
    <div class="pl-sec"><div class="pl-h">Candidates <small>per-stage ✓/✗ (hover for reasons)</small></div><div data-r="cand"></div></div>
    <div class="pl-sec"><div class="pl-h">Waiting for entry <small>buyers-waiting zones, re-checked every run</small></div><div data-r="wait"></div></div>
    <div class="pl-sec"><div class="pl-h">Monitor <small>pipeline positions, live P/L</small></div><div data-r="mon"></div></div>
    <div class="pl-sec"><div class="pl-h">Activity</div><div class="pl-scroll" data-r="log"></div></div></div>`;
  const $ = (r: string) => body.querySelector<HTMLElement>(`[data-r="${r}"]`)!;
  const settings = () => {
    const el = $('set');
    const y = body.querySelector('.pl-root')?.scrollTop ?? 0;
    el.innerHTML = settingsHtml();
    const all = el.querySelector<HTMLInputElement>('[data-src-all]');
    if (all) all.indeterminate = all.dataset.ind === '1';
    const root = body.querySelector('.pl-root');
    if (root) root.scrollTop = y;
  };
  const dyn = () => {
    const act = document.activeElement;
    if (!(act instanceof HTMLInputElement && $('ctl').contains(act))) $('ctl').innerHTML = controlsHtml();
    $('fun').innerHTML = funnelHtml();
    $('cand').innerHTML = candTable();
    $('mon').innerHTML = monitorHtml();
    $('wait').innerHTML = waitingHtml();
    $('log').innerHTML = logHtml();
  };
  const apply = (msg?: string) => {
    state.config = P.sanitizeConfig(state.config);
    pickMsg = msg ?? '';
    save();
    if (state.running) schedule();
    redrawSettings();
    redraw();
  };
  const onChange = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement;
    const f = state.config.find;
    if (el instanceof HTMLInputElement && el.dataset.src !== undefined) {
      const r = P.pickSources(f, { id: el.dataset.src, on: el.checked });
      f.sources = r.sources;
      return apply(r.message);
    }
    if (el instanceof HTMLInputElement && el.dataset.srcAll !== undefined) {
      const r = P.pickSources(f, el.checked ? 'all' : 'none');
      f.sources = r.sources;
      f.modes = r.modes;
      return apply(r.message);
    }
    if (el instanceof HTMLInputElement && el.dataset.mode) {
      const set = new Set(f.modes);
      if (el.checked) set.add(el.dataset.mode as P.FindCfg['modes'][number]);
      else set.delete(el.dataset.mode as P.FindCfg['modes'][number]);
      if (!set.size) return apply('At least one scan mode must stay selected.');
      f.modes = (['trending', 'new', 'launchpads'] as const).filter((m) => set.has(m));
      return apply();
    }
    if (el instanceof HTMLInputElement && (el.dataset.ch !== undefined || el.dataset.chAll !== undefined)) {
      const all = CHAINS.filter((c) => c.gt).map((c) => c.id);
      const r = el.dataset.chAll !== undefined ? (el.checked ? P.pickChains(f.chains, all, 'all') : { chains: f.chains, message: 'Untick single chains to narrow the scan.' }) : P.pickChains(f.chains, all, { id: el.dataset.ch!, on: (el as HTMLInputElement).checked });
      f.chains = r.chains;
      return apply(r.message);
    }
    if (el.dataset.rule) {
      const rules = state.config.monitor.rules;
      const k = el.dataset.rule;
      if (k === 'tp') {
        rules.tp = el.value
          .split(/[,;\s]+/)
          .map((x) => x.split(/[:@x×]/).map(Number))
          .filter(([m, q]) => m > 1 && q > 0)
          .map(([m, q]) => ({ mult: m, pct: q }));
      } else if (k === 'stopLossPct') rules.stopLossPct = Number(el.value) > 0 ? Number(el.value) : undefined;
      else {
        const [obj, sub] = k.split('.') as ['trail' | 'timeStop' | 'rug', string];
        const v = Number(el.value);
        const defs = { trail: { activateMult: 1.5, dropPct: 25 }, timeStop: { hours: 48, minMult: 1.1 }, rug: { liqDropPct: 40 } };
        const primary = { trail: 'dropPct', timeStop: 'hours', rug: 'liqDropPct' }[obj];
        if (sub === primary && !(v > 0)) delete rules[obj];
        else (rules as unknown as Record<string, Record<string, number>>)[obj] = { ...(rules[obj] ?? defs[obj]), [sub]: v > 0 ? v : (defs[obj] as Record<string, number>)[sub] };
      }
      return apply();
    }
    if (el instanceof HTMLSelectElement && el.dataset.preset !== undefined) {
      const v = el.value;
      if (!v) return;
      if (v.startsWith('b:')) state.config = P.presetConfig(v.slice(2) as P.PresetId, state.config);
      else {
        const c = state.custom[v.slice(2)];
        if (c) state.config = P.sanitizeConfig(JSON.parse(JSON.stringify(c)));
      }
      log('info', `Preset applied: ${v.slice(2)}`);
      return apply();
    }
    const path = el.dataset.p;
    if (!path) return;
    if (el.dataset.t === 'b') {
      const on = (el as HTMLInputElement).checked;
      setPath(path, on);
    } else if (el.dataset.t === 's') {
      if (path === 'trade.realSign' && el.value === 'unattended' && typeof confirm === 'function' && !confirm('Request UNATTENDED real buys?\n\nThe pipeline will send its real buys with auto:true. They are signed without asking ONLY if Coin → Trade → Hot wallet unattended mode is armed with a loaded throwaway key; otherwise each opens an approve ticket.\nLimits and safety guards still apply. Funds can be lost. Not financial advice.')) {
        (el as HTMLSelectElement).value = 'approve';
        return;
      }
      // Numeric selects (e.g. the prediction horizon) keep their number type.
      setPath(path, typeof getPath(path) === 'number' ? Number(el.value) : el.value);
    } else {
      const v = Number(el.value);
      if (!Number.isFinite(v)) return;
      setPath(path, v);
    }
    apply();
  };
  const onClick = (e: Event) => {
    const t = e.target as HTMLElement;
    const coin = t.closest<HTMLElement>('[data-coin]');
    if (coin) {
      e.preventDefault();
      const [chainId, ...rest] = coin.dataset.coin!.split(':');
      return fire('trademax:coin-open', { chainId, address: rest.join(':') });
    }
    const pick = t.closest<HTMLElement>('[data-pick]')?.dataset.pick as P.SourcePick | undefined;
    if (pick) {
      const r = P.pickSources(state.config.find, pick);
      state.config.find.sources = r.sources;
      state.config.find.modes = r.modes;
      return apply(r.message);
    }
    const tgt = t.closest<HTMLElement>('[data-target]')?.dataset.target as 'paper' | 'real' | undefined;
    if (tgt) {
      if (tgt === 'real' && state.config.trade.target !== 'real' && typeof confirm === 'function' && !confirm('Switch the pipeline to REAL trades?\n\nWith Execute on, passing coins open a real buy ticket in the Trade window that you approve in your wallet (approve-each by default). Extremely high risk. Not financial advice.')) return;
      state.config.trade.target = tgt;
      return apply();
    }
    const openK = t.closest<HTMLElement>('[data-open]')?.dataset.open;
    if (openK) return openMini(openK);
    const rtab = t.closest<HTMLElement>('[data-radar-tab]')?.dataset.radarTab;
    if (rtab) {
      openMini('coin-radar');
      return fire('trademax:coin-radar-tab', { tab: rtab });
    }
    const wk = t.closest<HTMLElement>('[data-whale]')?.dataset.whale ?? t.closest<HTMLElement>('[data-alert]')?.dataset.alert;
    if (wk) {
      const en = state.entries.find((x) => x.key === wk);
      if (!en) return;
      if (t.closest('[data-whale]')) {
        openMini('coin-whales');
        fire('trademax:coin-action', { action: 'track-whales', chainId: en.chainId, address: en.address });
      } else fire('trademax:coin-alert-add', { chainId: en.chainId, address: en.address, pairAddress: en.pairAddress, symbol: en.symbol });
      return;
    }
    const dk = t.closest<HTMLElement>('[data-drop]')?.dataset.drop;
    if (dk) {
      for (const en of state.entries) if (en.key === dk && en.mode === 'real' && P.isOpenEntry(en)) en.closedAt = Date.now();
      save();
      void refreshMonitor();
      return;
    }
    const act = t.closest<HTMLElement>('[data-act]')?.dataset.act;
    if (act === 'dry') void run(true);
    else if (act === 'start') {
      if (state.config.run.act && state.config.trade.target === 'real' && typeof confirm === 'function' && !confirm('Start continuous REAL proposals?\n\nEach passing coin opens a real buy ticket (or an unattended buy if you armed it). Continue?')) return;
      start();
    } else if (act === 'stop') stop();
    else if (act === 'reset') {
      if (typeof confirm === 'function' && !confirm('Reset every stage to the defaults? (Saved presets and history are kept.)')) return;
      state.config = P.defaultConfig();
      log('info', 'Settings reset to defaults');
      apply();
    } else if (act === 'save-preset') {
      const name = typeof prompt === 'function' ? prompt('Name for this preset') : null;
      if (!name) return;
      const n = P.saveCustomPreset(state, name);
      if (!n) return apply('That name is taken by a built-in preset.');
      log('info', `Preset saved: ${n}`);
      apply();
    } else if (act === 'del-preset') {
      const names = Object.keys(state.custom);
      const name = typeof prompt === 'function' ? prompt(`Delete which saved preset?\n${names.join(', ')}`, names[0]) : null;
      if (name && name in state.custom) {
        delete state.custom[name];
        apply();
      }
    }
  };
  body.addEventListener('change', onChange);
  body.addEventListener('click', onClick);
  const view = { settings, dyn };
  views.add(view);
  settings();
  dyn();
  void refreshMonitor();
  const mon = setInterval(() => {
    if (body.isConnected) void refreshMonitor();
  }, 30_000);
  return () => {
    clearInterval(mon);
    body.removeEventListener('change', onChange);
    body.removeEventListener('click', onClick);
    views.delete(view);
  };
}

let mounted = false;

export function mountCoinPipeline(): void {
  if (mounted) return;
  mounted = true;
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key: 'coin-pipeline', title: '🧭 Auto pipeline — find → safety → analysis → trade → monitor', build } }));
  // Another tab / device changed the pipeline config.
  window.addEventListener('trademax:state', (e) => {
    const keys = (e as CustomEvent).detail?.keys as string[] | undefined;
    if (!keys?.includes(P.PIPE_KEY)) return;
    const fresh = P.loadPipeState();
    if (busy) {
      // Stopped elsewhere while a run is in progress here: end the run too (it keeps its own state until then).
      if (state.running && !fresh.running) stop();
      return;
    }
    state = fresh;
    redrawSettings();
    redraw();
    schedule();
  });
  if (state.running) schedule();
}

const CSS = `
.pl-root{display:flex;flex-direction:column;gap:7px;height:100%;min-height:0;overflow:auto;font:12px/1.4 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--text,#e6e6e6);padding:7px;box-sizing:border-box}
.pl-root *{box-sizing:border-box}
.pl-banner{font-size:11px;color:#ffcc80;background:rgba(255,152,0,.1);border:1px solid rgba(255,152,0,.3);border-radius:9px;padding:6px 9px}
.pl-bar{display:flex;gap:7px;align-items:center;flex-wrap:wrap;padding:6px 8px;border-radius:10px;background:linear-gradient(135deg,rgba(255,255,255,.055),rgba(255,255,255,.02));border:1px solid rgba(255,255,255,.09);backdrop-filter:blur(10px)}
.pl-bar .pl-f{flex-direction:row;align-items:center;gap:5px}.pl-bar .pl-f input{width:70px}
.pl-btn{background:rgba(66,165,245,.22);border:1px solid rgba(66,165,245,.45);color:inherit;border-radius:7px;padding:4px 11px;font:inherit;font-weight:650;cursor:pointer;white-space:nowrap}
.pl-btn.go{background:rgba(38,166,154,.25);border-color:rgba(38,166,154,.5)}.pl-btn.stop{background:rgba(239,83,80,.25);border-color:rgba(239,83,80,.5)}
.pl-btn:disabled,.pl-mini:disabled{opacity:.45;cursor:default}
.pl-mini{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.13);color:inherit;border-radius:6px;padding:2px 8px;cursor:pointer;font:inherit;font-size:11px;white-space:nowrap}
.pl-status{font-size:11.5px;color:#90caf9;background:rgba(66,165,245,.08);border:1px solid rgba(66,165,245,.2);border-radius:8px;padding:4px 8px;overflow-wrap:anywhere}
.pl-armed{font-size:11.5px;border-radius:9px;padding:5px 9px;background:rgba(239,83,80,.12);border:1px solid rgba(239,83,80,.35);color:#ffcdd2}
.pl-stages{display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:7px}
.pl-card{border-radius:11px;background:linear-gradient(135deg,rgba(255,255,255,.055),rgba(255,255,255,.018));border:1px solid rgba(255,255,255,.09);padding:7px 9px;display:flex;flex-direction:column;gap:6px;backdrop-filter:blur(10px);min-width:0}
.pl-ch{display:flex;align-items:center;gap:7px;min-width:0}
.pl-num{width:18px;height:18px;flex:none;border-radius:50%;background:rgba(66,165,245,.3);display:inline-flex;align-items:center;justify-content:center;font-size:10.5px;font-weight:700}
.pl-ct{font-weight:700;white-space:nowrap}.pl-sub{opacity:.55;flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pl-sw{display:inline-flex;align-items:center;gap:4px;font-size:11px;flex:none;cursor:pointer}
.pl-cb{display:flex;flex-direction:column;gap:6px;min-width:0}
.pl-row{display:flex;flex-wrap:wrap;gap:5px 9px;align-items:center;min-width:0}
.pl-lbl{font-size:10.5px;opacity:.6;font-weight:600}
.pl-sep{font-size:10.5px;opacity:.65;font-weight:650;border-top:1px solid rgba(255,255,255,.07);padding-top:4px}.pl-sep small{font-weight:400;opacity:.8}
.pl-fields{display:grid;grid-template-columns:repeat(auto-fill,minmax(98px,1fr));gap:5px 7px}
.pl-f{display:flex;flex-direction:column;gap:2px;font-size:10.5px;min-width:0}
.pl-f>span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;opacity:.85}
.pl-f input,.pl-f select,.pl-presets select{background:rgba(0,0,0,.28);color:inherit;border:1px solid rgba(255,255,255,.13);border-radius:6px;padding:3px 6px;font:inherit;width:100%;min-width:0}
.pl-wide{grid-column:span 2}
.pl-ck{display:inline-flex;align-items:center;gap:4px;font-size:11px;cursor:pointer;white-space:nowrap}
.pl-exec.on{color:#ffb74d;font-weight:650}
.pl-lock{display:inline-flex;align-items:center;gap:4px;font-size:11px;border:1px solid rgba(255,213,79,.35);background:rgba(255,213,79,.1);color:#ffe082;border-radius:7px;padding:2px 7px;white-space:nowrap}
.pl-lock b{font-size:9.5px;text-transform:uppercase;letter-spacing:.04em;opacity:.85}
.pl-srcs{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:4px}
.pl-src{display:grid;grid-template-columns:auto 1fr auto;grid-template-rows:auto auto;column-gap:5px;align-items:center;border:1px solid rgba(255,255,255,.1);border-radius:7px;padding:3px 6px;cursor:pointer;opacity:.7;min-width:0}
.pl-src.on{opacity:1;background:rgba(38,166,154,.12);border-color:rgba(38,166,154,.32)}
.pl-src input{grid-row:span 2}
.pl-sl{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.pl-src small{grid-column:2;opacity:.55;font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.pl-src i{grid-column:3;grid-row:1/span 2;font-style:normal;font-size:10.5px;white-space:nowrap}
.pl-chip{display:inline-flex;gap:3px;align-items:center;border:1px solid rgba(255,255,255,.13);border-radius:7px;padding:1px 7px;cursor:pointer;font-size:10.5px;opacity:.65;white-space:nowrap}
.pl-chip.on{background:rgba(38,166,154,.2);opacity:1}
.pl-msg{font-size:11px;color:#ffcc80}
.pl-seg{display:inline-flex;border:1px solid rgba(255,255,255,.13);border-radius:8px;overflow:hidden;flex:none}
.pl-seg button{background:transparent;border:0;color:inherit;padding:3px 12px;cursor:pointer;font:inherit;font-weight:600;opacity:.65}
.pl-seg button.on{background:rgba(38,166,154,.3);opacity:1}.pl-seg button.on[data-target=real]{background:rgba(239,83,80,.3)}
.pl-wallet{display:flex;flex-wrap:wrap;gap:4px 10px;font-size:10.5px}
.pl-eff{font-size:11px;border-radius:7px;padding:3px 7px;background:rgba(66,165,245,.08);border:1px solid rgba(66,165,245,.2);overflow-wrap:anywhere}.pl-eff.real{background:rgba(239,83,80,.1);border-color:rgba(239,83,80,.3)}
.pl-sec{border-radius:11px;background:linear-gradient(135deg,rgba(255,255,255,.05),rgba(255,255,255,.018));border:1px solid rgba(255,255,255,.08);padding:7px 9px;display:flex;flex-direction:column;gap:5px;backdrop-filter:blur(10px);min-width:0}
.pl-h{font-weight:650;display:flex;gap:8px;align-items:baseline;min-width:0}.pl-h small{opacity:.55;font-weight:400;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pl-fr{display:grid;grid-template-columns:minmax(92px,auto) 64px minmax(50px,1fr) minmax(0,2fr);gap:7px;align-items:center;font-size:11px}
.pl-fl{white-space:nowrap}.pl-fn{white-space:nowrap;text-align:right}
.pl-fbar{height:6px;border-radius:3px;background:rgba(255,255,255,.08);overflow:hidden}.pl-fbar i{display:block;height:100%;background:linear-gradient(90deg,#26a69a,#66bb6a)}
.pl-ftop{opacity:.75;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.pl-scs{display:flex;flex-wrap:wrap;gap:4px 8px;align-items:center;font-size:10.5px;border-top:1px solid rgba(255,255,255,.06);padding-top:4px}
.pl-sc{white-space:nowrap;opacity:.85}
.pl-tw{overflow:auto;max-height:340px;min-width:0}
.pl-tbl{width:100%;border-collapse:collapse;font-size:11px;table-layout:auto}
.pl-tbl th,.pl-tbl td{text-align:left;padding:3px 5px;border-bottom:1px solid rgba(255,255,255,.05);white-space:nowrap}
.pl-tbl th{opacity:.6;font-weight:600;position:sticky;top:0;background:rgba(20,24,30,.92)}
.pl-tbl a{color:#80cbc4;text-decoration:none}
.pl-cell{max-width:170px;overflow:hidden;text-overflow:ellipsis}
.pl-why{opacity:.75}
.pl-num2{text-align:right}
.pl-tok{max-width:90px;overflow:hidden;text-overflow:ellipsis}.pl-chn{max-width:80px;overflow:hidden;text-overflow:ellipsis}
.pl-acts{display:flex;gap:3px}
.pl-pill{border-radius:5px;padding:0 6px;font-size:10px;font-weight:700}.pl-pill.paper{background:rgba(66,165,245,.25)}.pl-pill.real{background:rgba(239,83,80,.25)}
.pl-badge.ph-pre-pump,.pl-badge.ph-early{background:rgba(38,166,154,.3)}.pl-badge.ph-mid{background:rgba(255,183,77,.22)}.pl-badge.ph-late,.pl-badge.ph-exhausted{background:rgba(239,83,80,.28)}.pl-badge.ph-none{background:rgba(255,255,255,.08)}
.pl-ph{min-width:96px;max-width:190px}.pl-p2{font-variant-numeric:tabular-nums;font-weight:600}.pl-conf{opacity:.75}.pl-conf.low{color:#ffb74d}.pl-conf.high{color:#4db6ac}
.pl-drv{font-size:10px;opacity:.7;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:190px}
.pl-note{font-size:11px;opacity:.85;margin:4px 0 6px;line-height:1.4;overflow-wrap:anywhere}.pl-note .pl-mini{margin-left:4px}
.pl-badge{border-radius:5px;padding:0 6px;font-size:10px;font-weight:700;white-space:nowrap;background:rgba(255,255,255,.1)}.pl-badge.buy{background:rgba(38,166,154,.3)}.pl-badge.wait{background:rgba(255,183,77,.25)}.pl-badge.avoid{background:rgba(239,83,80,.3)}.pl-badge.off,.pl-badge.unavailable{opacity:.6}
.pl-ok{color:#4db6ac}.pl-bad{color:#ef5350}.pl-warnc{color:#ffb300}.pl-info{color:#90caf9}.pl-mut{opacity:.6}.pl-small{font-size:10.5px}
.pl-empty{opacity:.6;padding:6px;font-size:11.5px}
.pl-scroll{max-height:160px;overflow:auto;display:flex;flex-direction:column;gap:2px}
.pl-log{font-size:11px;border-bottom:1px solid rgba(255,255,255,.04);overflow-wrap:anywhere}.pl-log small{opacity:.55}
.pl-log.ok{color:#a5d6a7}.pl-log.bad{color:#ef9a9a}.pl-log.warn{color:#ffcc80}
@media (max-width:520px){.pl-stages{grid-template-columns:1fr}.pl-fr{grid-template-columns:minmax(80px,auto) 56px 1fr}.pl-ftop{grid-column:1/-1}}
`;
