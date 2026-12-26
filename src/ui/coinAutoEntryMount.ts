/**
 * Coin tab → "Auto" ribbon group: an early-entry scanner for freshly-launched pump candidates.
 *
 * It continuously scans GeckoTerminal new_pools on the chosen chains, and for the freshest strong candidates runs the
 * deep security scan (src/coin/api.deepScan + scoring.safetyScore), the buy/sell test (src/coin/sellTest), the pump
 * model (src/coin/pumpModel) and — the hard gate — the on-chain contract verification via the explorer scan
 * (src/coin/explorers.scanExplorer → ExplorerReport). A token is proposed ONLY when its contract is 100% verified on
 * its own chain and it passes every configurable gate. Verified+passing candidates, when auto-entry is ARMED, are
 * routed either as a real buy TICKET (dispatch 'trademax:coin-trade' — the existing Trade window runs checkLimits /
 * guardBuy and the USER approves the swap in their own wallet; nothing is auto-signed) or, for a paper target, as a
 * fill in the paper wallet. Everything else is listed under "Skipped" with the reason.
 *
 * Decision logic + persistence live in src/coin/autoEntry.ts. This file is the window, the ribbon group and the scan
 * loop (the only I/O). Nothing here signs, broadcasts or connects a wallet, and nothing is a guarantee. Extremely
 * high-risk. Not financial advice.
 *
 * Usage (main.ts): mountCoinAutoEntry();
 */
import { deepScan, gtPools } from '../coin/api';
import {
  ageHours,
  canPropose,
  dayCount,
  earlyScore,
  effectiveChains,
  evaluateGates,
  fmtAge,
  interpretVerification,
  isEvmVerifiable,
  loadState,
  proposalUsd,
  recordProposal,
  recordSkip,
  saveState,
  tokenKey,
  type AutoState,
  type VerifyResult,
} from '../coin/autoEntry';
import { CHAINS, chainOf, isSolanaAddress } from '../coin/chains';
import { bestPairs, type Security, type TokenPair } from '../coin/parsers';
import { pumpScore, type PumpScore } from '../coin/pumpModel';
import { safetyScore, type SafetyResult } from '../coin/scoring';
import { scanExplorer } from '../coin/explorers';
import { sellTest, EVM, type SellReport } from '../coin/sellTest';
import { isUnattendedActive } from '../coin/hotWallet';
import { loadState as loadTradeState } from '../coin/tradeRules';
import { buy as paperBuy, emitCoinTrade, loadWallet, paperTradeDetail } from '../coin/paperWallet';
import { notifyOut } from '../notify/outbox';

const PAPER_KEY = 'trademax.coin.paper.v1';
const esc = (s: string) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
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
const usd0 = (x: number) => `$${Math.round(x).toLocaleString('en-US')}`;
const lpFeeOf = (chainId: string) => EVM[chainId]?.lpFee ?? (chainId === 'solana' ? 0.25 : 0.3);

// ── State ─────────────────────────────────────────────────────────────────────

let state: AutoState = loadState();
const save = () => saveState(state);

interface Candidate {
  pair: TokenPair;
  ageH: number;
  earlyScore: number;
  verify: VerifyResult;
  pump?: PumpScore;
  safety?: SafetyResult;
  sell?: SellReport;
  sellAvailable: boolean;
  sec?: Security;
  pass: boolean;
  reasons: string[];
  failed: string[];
  skippedUnverified: boolean;
}

let candidates: Candidate[] = [];
let scanStatus = 'Idle — scanning is off.';
let scanningNow = false;
let lastScanAt = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

const drawers = new Set<() => void>();
const rerender = () => drawers.forEach((d) => d());

// ── Scan loop ──────────────────────────────────────────────────────────────────

function schedule(): void {
  if (timer) clearTimeout(timer);
  timer = undefined;
  if (!state.config.scanning) return;
  timer = setTimeout(() => void sweep(), Math.max(20, state.config.pollSec) * 1000);
}

function startScan(): void {
  state.config.scanning = true;
  save();
  rerender();
  void sweep();
}
function stopScan(): void {
  state.config.scanning = false;
  if (timer) clearTimeout(timer);
  timer = undefined;
  save();
  scanStatus = 'Idle — scanning is off.';
  rerender();
}

async function sweep(): Promise<void> {
  if (scanningNow) return;
  const chains = effectiveChains(state.config, loadTradeState().limits);
  if (!chains.length) {
    scanStatus = state.config.target === 'real' ? 'No scan chains that are also in your real-trading allowed chains. Add chains in Settings.' : 'Select at least one chain in Settings.';
    rerender();
    schedule();
    return;
  }
  scanningNow = true;
  scanStatus = 'Scanning new pools…';
  rerender();
  try {
    const now = Date.now();
    const cfg = state.config;
    let pools: TokenPair[] = [];
    for (const ch of chains.slice(0, 6)) {
      try {
        pools.push(...(await gtPools('new', ch)));
      } catch {
        /* chain may be rate-limited this tick; next sweep retries */
      }
    }
    pools = bestPairs(pools);
    const prelim = pools.filter((p) => {
      const a = ageHours(p, now);
      return Number.isFinite(a) && a <= cfg.maxAgeH && a * 60 >= cfg.minAgeMin && p.liquidityUsd >= cfg.minLiqUsd && p.liquidityUsd <= cfg.maxLiqUsd;
    });
    const ranked = prelim
      .map((p) => ({ p, es: earlyScore(p, pumpScore(p, [], undefined, [], now).score, cfg.maxAgeH, now) }))
      .sort((a, b) => b.es - a.es)
      .slice(0, Math.max(1, cfg.maxEvalPerScan));
    scanStatus = `Evaluating ${ranked.length} of ${prelim.length} fresh pools (${pools.length} scanned)…`;
    rerender();
    const out: Candidate[] = [];
    let routed = 0;
    for (const { p } of ranked) {
      const evm = isEvmVerifiable(p.chainId, p.address);
      const sellAvailable = evm || (p.chainId === 'solana' && isSolanaAddress(p.address));
      const [scan, rep, sell] = await Promise.all([
        deepScan(p).catch(() => undefined),
        scanExplorer(p.address, { chainId: p.chainId }).catch(() => undefined),
        sellAvailable ? sellTest(p.chainId, p.address).catch(() => undefined) : Promise.resolve(undefined),
      ]);
      const sec = scan?.security;
      const safety = safetyScore({ pair: p, sec, code: scan?.code, evm });
      const pump = pumpScore(p, [], sec, safety.gates, now);
      const verify: VerifyResult = rep ? interpretVerification(rep) : { verified: false, reason: 'Explorer scan did not complete', chainKind: 'other' };
      const gate = evaluateGates({ pair: p, config: cfg, verify, pump, safety, sellTest: sell?.verdict, sellTestAvailable: sellAvailable, sec, now });
      const cand: Candidate = { pair: p, ageH: ageHours(p, now), earlyScore: earlyScore(p, pump.score, cfg.maxAgeH, now), verify, pump, safety, sell, sellAvailable, sec, pass: gate.pass, reasons: gate.reasons, failed: gate.failed, skippedUnverified: gate.skippedUnverified };
      out.push(cand);
      const key = tokenKey(p.chainId, p.address);
      if (gate.pass) {
        if (cfg.armed && routed < cfg.maxPerScan) {
          const done = route(cand, false);
          if (done) routed++;
        }
      } else {
        recordSkip(state, { key, chainId: p.chainId, address: p.address, symbol: p.symbol, at: now, kind: gate.skippedUnverified ? 'unverified' : 'gate', reason: gate.failed[0] ?? 'did not qualify' });
      }
    }
    out.sort((a, b) => Number(b.pass) - Number(a.pass) || b.earlyScore - a.earlyScore);
    candidates = out;
    lastScanAt = Date.now();
    scanStatus = `Last scan ${new Date(lastScanAt).toLocaleTimeString()} · ${out.filter((c) => c.pass).length} qualify of ${out.length} evaluated (${prelim.length} fresh).`;
    save();
  } finally {
    scanningNow = false;
    rerender();
    schedule();
  }
}

// ── Routing (semi-auto: real = a ticket the user approves; paper = a sim fill) ──

/** Returns true when a proposal was actually routed (false when de-duped / capped / blocked). */
function route(cand: Candidate, manual: boolean): boolean {
  const p = cand.pair;
  const key = tokenKey(p.chainId, p.address);
  const now = Date.now();
  if (!manual) {
    const c = canPropose(state, key, now);
    if (!c.ok) return false;
  }
  const usd = proposalUsd(state.config, loadTradeState().limits);
  const mode = state.config.target;
  let note = '';
  // Armed unattended mode may sign the scanner's own proposals: do not claim that nothing is sent.
  const mayAuto = mode === 'real' && !manual && loadTradeState().armed && isUnattendedActive();
  if (mode === 'real') {
    // Hand off to the existing Trade window: it runs checkLimits + guardBuy and the user signs in their own wallet.
    // usd lets the unattended hot-wallet path (coinTradeMount) size the auto-buy; the approve-each path ignores it.
    // auto: only a proposal the scanner made by itself may be auto-signed; a Buy click always opens the ticket.
    document.dispatchEvent(new CustomEvent('trademax:coin-trade', { detail: { chainId: p.chainId, address: p.address, side: 'buy', usd, auto: !manual } }));
    note = mayAuto ? 'real buy handed to the unattended hot wallet — see Trade log' : 'real buy ticket opened — approve in your wallet';
  } else {
    const w = loadWallet(lsGet(PAPER_KEY));
    const taxPct = cand.sell?.buyTax ?? 0;
    const r = paperBuy(w, { chainId: p.chainId, address: p.address, symbol: p.symbol, pairAddress: p.pairAddress }, usd, { price: p.priceUsd, liquidityUsd: p.liquidityUsd }, { feePct: lpFeeOf(p.chainId), taxPct }, now);
    if (r.ok) {
      lsSet(PAPER_KEY, JSON.stringify(r.wallet));
      emitCoinTrade(paperTradeDetail(r.trade, p.pairAddress));
      note = `paper-fill ${usd0(usd)}`;
    } else {
      note = `blocked: ${r.error}`;
    }
  }
  recordProposal(state, { key, chainId: p.chainId, address: p.address, symbol: p.symbol, at: now, mode, usd, earlyScore: cand.earlyScore, reasons: cand.reasons, note });
  const title = `${p.symbol} (${chainOf(p.chainId).label}) — ${mode === 'real' ? 'early-entry buy ticket' : 'paper early entry'}`;
  const body = [`Verified contract. ${cand.reasons.slice(0, 4).join(' · ')}`, mayAuto ? 'Unattended mode is on: your hot wallet buys this by itself if the safety checks and limits pass. See Coin → Trade log.' : mode === 'real' ? 'Nothing was sent: open Coin → Trade and approve the swap in your wallet.' : `Paper fill ${usd0(usd)} at live price.`, 'Extremely high risk. Not financial advice.'].join('\n');
  notifyOut({ kind: 'strategy', source: 'Auto early entry', title, body, status: mayAuto ? 'AUTO BUY' : mode === 'real' ? 'APPROVE BUY' : 'PAPER', symbol: p.symbol, ts: now, dedupeKey: `autoentry|${key}|${new Date(now).toISOString().slice(0, 13)}` });
  toast(`${note.startsWith('blocked') ? '⚠' : '🚀'} ${p.symbol}: ${note}`);
  save();
  rerender();
  return !note.startsWith('blocked');
}

// ── Toast ──────────────────────────────────────────────────────────────────────

function toast(msg: string): void {
  if (typeof document === 'undefined') return;
  const t = document.createElement('div');
  t.className = 'ae-toast';
  t.textContent = msg;
  document.body.append(t);
  setTimeout(() => t.classList.add('in'), 10);
  const kill = () => {
    t.classList.remove('in');
    setTimeout(() => t.remove(), 250);
  };
  t.addEventListener('click', kill);
  setTimeout(kill, 6000);
}

// ── Rendering ───────────────────────────────────────────────────────────────────

const BANNER = 'Proposes early entries into freshly-launched tokens — extremely high risk. Verified contract only. Every real buy needs your wallet approval. Not financial advice.';

function verifyCell(v: VerifyResult): string {
  return v.verified ? `<span class="ae-ok" title="${esc(v.reason)}">✓ verified</span>` : `<span class="ae-bad" title="${esc(v.reason)}">✗ unverified</span>`;
}
function sellCell(c: Candidate): string {
  if (!c.sellAvailable) return '<span class="ae-mut" title="No buy/sell test for this chain yet">n/a</span>';
  const v = c.sell?.verdict ?? '…';
  const cls = v === 'PASS' ? 'ae-ok' : v === 'FAIL' ? 'ae-bad' : 'ae-warnc';
  return `<span class="${cls}" title="${esc((c.sell?.reasons ?? []).map((r) => r.text).slice(0, 4).join(' · ') || 'Buy/sell simulation')}">${v}</span>`;
}

function candTable(): string {
  if (!candidates.length) return `<div class="ae-empty">${state.config.scanning ? 'Scanning… fresh candidates will appear here.' : 'Scanning is off. Turn it on to discover freshly-launched candidates.'}</div>`;
  const rows = candidates
    .map((c) => {
      const p = c.pair;
      const lp = c.sec?.lpLockedPct;
      const why = c.pass ? c.reasons.join(' · ') : (c.failed[0] ?? '');
      const buyBtn = c.pass ? `<button class="ae-buy" data-buy="${esc(tokenKey(p.chainId, p.address))}" title="Route this now through the approval flow (${state.config.target === 'real' ? 'opens a buy ticket you approve in your wallet' : 'paper fill'})">Buy</button>` : '';
      return `<tr class="${c.pass ? 'ae-q' : ''}">
        <td><a href="#" data-open="${esc(tokenKey(p.chainId, p.address))}" title="Open in the scanner">${esc(p.symbol)}</a></td>
        <td title="${esc(chainOf(p.chainId).label)}">${esc(chainOf(p.chainId).label)}</td>
        <td title="Pool age (younger than ${state.config.maxAgeH} h to qualify)">${esc(fmtAge(c.ageH))}</td>
        <td title="pumpModel 3X potential score 0–100${c.pump?.band ? ` (${c.pump.band})` : ''}">${c.pump?.score ?? '—'}</td>
        <td title="Early rank: freshness + pump + buy pressure">${c.earlyScore}</td>
        <td>${verifyCell(c.verify)}</td>
        <td>${sellCell(c)}</td>
        <td title="Pool liquidity (USD)">${usd0(p.liquidityUsd)}</td>
        <td title="LP locked or burned (percent)">${lp === undefined ? '<span class="ae-mut">?</span>' : `${Math.round(lp)}%`}</td>
        <td class="ae-why" title="${esc(why)}">${esc(why)}</td>
        <td>${buyBtn}</td>
      </tr>`;
    })
    .join('');
  return `<table class="ae-tbl"><thead><tr>
    <th title="Token symbol">Token</th><th>Chain</th><th title="Pool age">Age</th><th title="pumpModel score">Pump</th>
    <th title="Early rank">Early</th><th title="Contract verified on its chain's explorer">Verified</th><th title="Buy/sell test verdict">Sell-test</th>
    <th title="Liquidity (USD)">Liq</th><th title="LP locked/burned %">LP</th><th title="Why it qualifies / was skipped">Why</th><th></th>
  </tr></thead><tbody>${rows}</tbody></table>`;
}

function skipList(): string {
  if (!state.skipped.length) return '<div class="ae-mut ae-pad">No skips yet.</div>';
  return state.skipped
    .slice(0, 40)
    .map((s) => `<div class="ae-skip"><span class="${s.kind === 'unverified' ? 'ae-bad' : 'ae-warnc'}">${s.kind === 'unverified' ? '✗ unverified' : 'gate'}</span> <a href="#" data-open="${esc(s.key)}">${esc(s.symbol || s.address.slice(0, 6))}</a> <small class="ae-mut">${esc(chainOf(s.chainId).label)}</small> — ${esc(s.reason)}</div>`)
    .join('');
}

function logList(): string {
  if (!state.proposals.length) return '<div class="ae-mut ae-pad">No proposals yet.</div>';
  return state.proposals
    .slice(0, 40)
    .map((p) => `<div class="ae-log"><small class="ae-mut">${new Date(p.at).toLocaleString()}</small> <b>${esc(p.symbol)}</b> <small class="ae-mut">${esc(chainOf(p.chainId).label)}</small> <span class="ae-pill ${p.mode}">${p.mode}</span> ${usd0(p.usd)} — ${esc(p.note)}</div>`)
    .join('');
}

function buildAuto(body: HTMLElement): () => void {
  const draw = () => {
    const cfg = state.config;
    const tradeArmed = loadTradeState().armed;
    const realWarn = cfg.target === 'real' && cfg.armed && !tradeArmed;
    body.innerHTML = `<div class="ae-root">
      <div class="ae-banner">${esc(BANNER)}</div>
      <div class="ae-bar">
        <label class="ae-sw" title="Start/stop scanning freshly-launched pools (read-only: no trades)"><input type="checkbox" data-k="scanning" ${cfg.scanning ? 'checked' : ''}/> Scan</label>
        <label class="ae-sw ae-arm" title="When ON, verified+passing candidates are routed automatically (paper fill, or a real buy ticket you approve)"><input type="checkbox" data-k="armed" ${cfg.armed ? 'checked' : ''}/> Arm</label>
        <span class="ae-seg" title="Where armed proposals go">
          <button data-tg="paper" class="${cfg.target === 'paper' ? 'on' : ''}">Paper</button>
          <button data-tg="real" class="${cfg.target === 'real' ? 'on' : ''}">Real</button>
        </span>
        <span class="ae-mut" title="Proposal size per entry">${usd0(proposalUsd(cfg, loadTradeState().limits))}/entry</span>
        <button class="ae-mini" data-act="settings" title="Chains & thresholds">⚙ Settings</button>
        <button class="ae-mini" data-act="scannow" title="Run one scan now" ${scanningNow ? 'disabled' : ''}>↻ Scan now</button>
      </div>
      ${cfg.armed ? `<div class="ae-armed ${cfg.target}">ARMED → ${cfg.target === 'real' ? 'real buy tickets (you approve each swap in your wallet)' : 'paper wallet fills'}. ${dayCount(state)}/${cfg.maxPerDay} proposals today.</div>` : '<div class="ae-mut ae-pad">Not armed — discovering & ranking only. Arm to route proposals.</div>'}
      ${realWarn ? '<div class="ae-warn">Real target is armed but real trading is OFF in Coin → Trade → Auto rules. Buy tickets will open but stay blocked until you arm real trading there.</div>' : ''}
      <div class="ae-status" title="Scanner status">${esc(scanStatus)}${scanningNow ? ' <span class="ae-spin">⏳</span>' : ''}</div>
      <div class="ae-sec"><div class="ae-h">Candidates <small>verified + passing highlighted</small></div>${candTable()}</div>
      <div class="ae-cols">
        <div class="ae-sec"><div class="ae-h">Skipped (unverified / failed gate)</div><div class="ae-scroll">${skipList()}</div></div>
        <div class="ae-sec"><div class="ae-h">Proposals log</div><div class="ae-scroll">${logList()}</div></div>
      </div>
      <div class="ae-foot">Screening heuristics on extremely high-risk tokens. Verified contract is required but is not safety. Not financial advice.</div>
    </div>`;
  };
  const onClick = (e: Event) => {
    const t = e.target as HTMLElement;
    const open = t.closest<HTMLElement>('[data-open]');
    if (open) {
      e.preventDefault();
      const [chainId, ...rest] = open.dataset.open!.split(':');
      document.dispatchEvent(new CustomEvent('trademax:coin-open', { detail: { chainId, address: rest.join(':') } }));
      return;
    }
    const buy = t.closest<HTMLElement>('[data-buy]');
    if (buy) {
      const cand = candidates.find((c) => tokenKey(c.pair.chainId, c.pair.address) === buy.dataset.buy);
      if (cand) route(cand, true);
      return;
    }
    const tg = t.closest<HTMLElement>('[data-tg]');
    if (tg) {
      state.config.target = tg.dataset.tg as 'paper' | 'real';
      save();
      rerender();
      return;
    }
    const act = t.closest<HTMLElement>('[data-act]')?.dataset.act;
    if (act === 'settings') document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'coin-auto-settings' } }));
    else if (act === 'scannow') void sweep();
  };
  const onChange = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.k;
    if (k === 'scanning') return el.checked ? startScan() : stopScan();
    if (k === 'armed') {
      if (el.checked && state.config.target === 'real' && typeof confirm === 'function' && !confirm('Arm REAL auto early entry?\n\nQualifying verified candidates will open a buy ticket in the Trade window. You still approve every swap in your own wallet — nothing is auto-signed. Continue?')) {
        el.checked = false;
        return;
      }
      state.config.armed = el.checked;
      save();
      rerender();
    }
  };
  body.addEventListener('click', onClick);
  body.addEventListener('change', onChange);
  drawers.add(draw);
  draw();
  return () => {
    body.removeEventListener('click', onClick);
    body.removeEventListener('change', onChange);
    drawers.delete(draw);
  };
}

// ── Settings window ──────────────────────────────────────────────────────────

interface NumField {
  k: keyof typeof state.config;
  label: string;
  title: string;
  step?: number;
}
const NUM_FIELDS: NumField[] = [
  { k: 'perTradeUsd', label: 'Per entry (USD)', title: 'Proposal size; real proposals are also capped by your Trade limits' },
  { k: 'maxAgeH', label: 'Max age (h)', title: 'EARLY window: only pools younger than this qualify', step: 0.5 },
  { k: 'minAgeMin', label: 'Min age (min)', title: 'Ignore the first minutes (no data / instant-rug window)' },
  { k: 'minLiqUsd', label: 'Min liquidity (USD)', title: 'Too thin = easy to manipulate / exit', step: 1000 },
  { k: 'maxLiqUsd', label: 'Max liquidity (USD)', title: 'Above this the token is past the early phase', step: 10000 },
  { k: 'minPumpScore', label: 'Min pump score', title: 'pumpModel 3X-potential floor (0–100)' },
  { k: 'minLpLockedPct', label: 'Min LP locked %', title: 'LP locked/burned floor (known values only)' },
  { k: 'maxTop10Pct', label: 'Max top-10 %', title: 'Holder-concentration cap (known values only)' },
  { k: 'minBuyShare', label: 'Min buy share', title: 'Fraction of recent trades that are buys (0–1)', step: 0.01 },
  { k: 'cooldownMin', label: 'Re-propose cooldown (min)', title: 'Same token is not re-proposed within this window' },
  { k: 'maxPerScan', label: 'Max per scan', title: 'Proposals routed per sweep' },
  { k: 'maxPerDay', label: 'Max per day', title: 'Proposals routed per rolling 24 h' },
  { k: 'maxEvalPerScan', label: 'Evaluate per scan', title: 'Candidates fully verified per sweep (rate-limit guard)' },
  { k: 'pollSec', label: 'Scan interval (s)', title: 'Seconds between sweeps', step: 10 },
];

function buildSettings(body: HTMLElement): () => void {
  const draw = () => {
    const cfg = state.config;
    const chains = CHAINS.filter((c) => c.gt)
      .map((c) => `<label class="ae-chip ${cfg.chains.includes(c.id) ? 'on' : ''}" title="${esc(c.label)}"><input type="checkbox" data-chain="${esc(c.id)}" ${cfg.chains.includes(c.id) ? 'checked' : ''}/> ${esc(c.label)}</label>`)
      .join('');
    const fields = NUM_FIELDS.map((f) => `<label class="ae-field" title="${esc(f.title)}"><span>${esc(f.label)}</span><input type="number" data-n="${String(f.k)}" step="${f.step ?? 1}" value="${esc(String(cfg[f.k]))}"/></label>`).join('');
    body.innerHTML = `<div class="ae-root">
      <div class="ae-banner">${esc(BANNER)}</div>
      <div class="ae-sec"><div class="ae-h">Chains to scan <small>GeckoTerminal new pools</small></div><div class="ae-chips">${chains}</div></div>
      <div class="ae-sec"><div class="ae-h">Thresholds <small>verified contract is always required and cannot be disabled</small></div><div class="ae-fields">${fields}</div></div>
      <div class="ae-foot">Changes apply to the next scan. Not financial advice.</div>
    </div>`;
  };
  const onChange = (e: Event) => {
    const el = e.target as HTMLInputElement;
    if (el.dataset.chain) {
      const id = el.dataset.chain;
      const set = new Set(state.config.chains);
      if (el.checked) set.add(id);
      else set.delete(id);
      state.config.chains = CHAINS.filter((c) => set.has(c.id)).map((c) => c.id);
      save();
      rerender();
      return;
    }
    if (el.dataset.n) {
      const k = el.dataset.n as keyof AutoState['config'];
      const v = Number(el.value);
      if (Number.isFinite(v)) {
        (state.config as unknown as Record<string, number>)[k] = v;
        save();
        if (k === 'pollSec') schedule();
        rerender();
      }
    }
  };
  body.addEventListener('change', onChange);
  drawers.add(draw);
  draw();
  return () => {
    body.removeEventListener('change', onChange);
    drawers.delete(draw);
  };
}

// ── Mount ───────────────────────────────────────────────────────────────────────

let mounted = false;

export function mountCoinAutoEntry(): void {
  if (mounted) return;
  mounted = true;
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  const reg = (key: string, title: string, build: (b: HTMLElement) => () => void) => document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key, title, build } }));
  reg('coin-auto', '🚀 Auto early entry — verified-only early buys (semi-auto, you approve)', buildAuto);
  reg('coin-auto-settings', '⚙ Auto early entry — chains & thresholds', buildSettings);

  const pane = document.querySelector<HTMLElement>('[data-rpane="coin"]');
  if (pane) {
    const open = (key: string) => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key } }));
    const ensure = () => {
      if (pane.querySelector('#aeGroup')) return;
      const grp = document.createElement('div');
      grp.className = 'rgroup';
      grp.id = 'aeGroup';
      grp.innerHTML = `<div class="rrow">
        <button class="rbig" data-ae="coin-auto" title="Scan freshly-launched pools and propose verified-only early entries (you approve every real buy)"><span>🚀</span>Auto entry</button>
        <button class="rbig" data-ae="coin-auto-settings" title="Chains, age window, liquidity, pump score, LP lock, concentration, caps"><span>⚙</span>Settings</button>
      </div><div class="rcap" id="aeCap">Auto</div>`;
      grp.addEventListener('click', (e) => {
        const b = (e.target as HTMLElement).closest<HTMLElement>('[data-ae]');
        if (b?.dataset.ae) open(b.dataset.ae);
      });
      pane.append(grp);
    };
    ensure();
    new MutationObserver(ensure).observe(pane, { childList: true });
    const capDraw = () => {
      const cap = pane.querySelector('#aeCap');
      if (cap) cap.textContent = `Auto${state.config.scanning ? ' · scanning' : ''}${state.config.armed ? ` · armed(${state.config.target})` : ''}`;
    };
    drawers.add(capDraw);
    capDraw();
  }
  // Resume scanning if it was on last session.
  if (state.config.scanning) schedule();
}

const CSS = `
.ae-root{display:flex;flex-direction:column;gap:7px;height:100%;min-height:0;overflow:auto;font:12px/1.4 system-ui,-apple-system,Segoe UI,sans-serif;color:var(--text,#e6e6e6);padding:7px;box-sizing:border-box}
.ae-banner{font-size:11px;color:#ffcc80;background:rgba(255,152,0,.1);border:1px solid rgba(255,152,0,.3);border-radius:9px;padding:6px 9px}
.ae-bar{display:flex;gap:9px;align-items:center;flex-wrap:wrap;padding:6px 8px;border-radius:10px;background:linear-gradient(135deg,rgba(255,255,255,.055),rgba(255,255,255,.02));border:1px solid rgba(255,255,255,.09);backdrop-filter:blur(10px)}
.ae-sw{display:inline-flex;gap:5px;align-items:center;font-weight:600;cursor:pointer}
.ae-arm{color:#ffb74d}
.ae-seg{display:inline-flex;border:1px solid rgba(255,255,255,.13);border-radius:8px;overflow:hidden}
.ae-seg button{background:transparent;border:0;color:inherit;padding:4px 12px;cursor:pointer;font:inherit;font-weight:600;opacity:.65}
.ae-seg button.on{background:rgba(38,166,154,.3);opacity:1}.ae-seg button.on[data-tg=real]{background:rgba(239,83,80,.3)}
.ae-mini{background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.13);color:inherit;border-radius:6px;padding:3px 9px;cursor:pointer;font:inherit}
.ae-mini:disabled{opacity:.4;cursor:wait}
.ae-armed{font-size:11.5px;border-radius:9px;padding:5px 9px;background:rgba(38,166,154,.12);border:1px solid rgba(38,166,154,.3)}
.ae-armed.real{background:rgba(239,83,80,.12);border-color:rgba(239,83,80,.35);color:#ffcdd2}
.ae-warn{font-size:11.5px;color:#ffcc80;background:rgba(255,183,77,.1);border:1px solid rgba(255,183,77,.28);border-radius:9px;padding:6px 9px}
.ae-status{font-size:11.5px;color:#90caf9;background:rgba(66,165,245,.08);border:1px solid rgba(66,165,245,.2);border-radius:8px;padding:4px 8px}
.ae-spin{opacity:.8}
.ae-sec{border-radius:11px;background:linear-gradient(135deg,rgba(255,255,255,.05),rgba(255,255,255,.018));border:1px solid rgba(255,255,255,.08);padding:7px 9px;display:flex;flex-direction:column;gap:5px;backdrop-filter:blur(10px)}
.ae-h{font-weight:650;font-size:12px;display:flex;gap:8px;align-items:center}.ae-h small{opacity:.55;font-weight:400}
.ae-cols{display:grid;grid-template-columns:1fr 1fr;gap:7px}
@media (max-width:620px){.ae-cols{grid-template-columns:1fr}}
.ae-scroll{max-height:150px;overflow:auto;display:flex;flex-direction:column;gap:3px}
.ae-empty,.ae-pad{opacity:.6;padding:8px;font-size:11.5px}
.ae-tbl{width:100%;border-collapse:collapse;font-size:11px}
.ae-tbl th,.ae-tbl td{text-align:left;padding:3px 5px;border-bottom:1px solid rgba(255,255,255,.05);white-space:nowrap}
.ae-tbl th{opacity:.6;font-weight:600;cursor:help}
.ae-tbl td a{color:#80cbc4;text-decoration:none}
.ae-tbl tr.ae-q{background:rgba(38,166,154,.1)}
.ae-why{max-width:220px;overflow:hidden;text-overflow:ellipsis;opacity:.8}
.ae-buy{background:linear-gradient(135deg,#26a69a,#00897b);border:0;color:#fff;border-radius:6px;padding:2px 10px;font-weight:700;cursor:pointer}
.ae-ok{color:#4db6ac}.ae-bad{color:#ef5350}.ae-warnc{color:#ffb300}.ae-mut{opacity:.6}
.ae-skip,.ae-log{font-size:11px;padding:2px 2px;border-bottom:1px solid rgba(255,255,255,.04)}
.ae-skip a,.ae-log a{color:#80cbc4;text-decoration:none}
.ae-pill{border-radius:5px;padding:0 6px;font-size:10px;font-weight:700}.ae-pill.paper{background:rgba(66,165,245,.25)}.ae-pill.real{background:rgba(239,83,80,.25)}
.ae-chips,.ae-fields{display:flex;flex-wrap:wrap;gap:6px}
.ae-chip{display:inline-flex;gap:4px;align-items:center;border:1px solid rgba(255,255,255,.13);border-radius:7px;padding:3px 8px;cursor:pointer;font-size:11px;opacity:.7}
.ae-chip.on{background:rgba(38,166,154,.2);opacity:1}
.ae-field{display:flex;flex-direction:column;gap:2px;font-size:10.5px;opacity:.9}
.ae-field input{background:rgba(0,0,0,.28);color:inherit;border:1px solid rgba(255,255,255,.13);border-radius:7px;padding:4px 7px;font:inherit;width:120px}
.ae-foot{font-size:10.5px;opacity:.5;text-align:right}
.ae-toast{position:fixed;right:18px;bottom:18px;z-index:99999;max-width:340px;background:rgba(20,24,30,.96);color:#e6e6e6;border:1px solid rgba(255,255,255,.14);border-radius:10px;padding:9px 12px;font:12px/1.4 system-ui;box-shadow:0 8px 28px rgba(0,0,0,.5);opacity:0;transform:translateY(8px);transition:.2s;cursor:pointer}
.ae-toast.in{opacity:1;transform:none}
`;
