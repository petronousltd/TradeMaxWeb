/**
 * Scam autopsy for the Coin tab ("Scam autopsy"): a plain-language, READ-ONLY forensic report of how a token contract
 * works and how it traps buyers, meant to expose and avoid a scam — a write-up a victim could hand to an exchange or
 * to law enforcement.
 *
 * It only reads public data through the existing read-only layers: src/coin/explorers.ts (verified source, bytecode
 * selectors, owner, deployer, holders, transfers), src/coin/api.ts deepScan (GoPlus / honeypot.is / RugCheck / Sourcify
 * code scan) and DexScreener pairs for liquidity and trade counts. It NEVER signs, sends, moves, drains, hides or
 * deletes anything: there is no transaction here at all. The "where the money went" trail is purely observational
 * labelling of outflow destinations from public explorer transactions — a trace for an investigator, not a plan to
 * move funds. Every number that is not read straight from chain is labelled an estimate.
 */
import { dexTokenPairs, deepScan, cachedScan, type DeepScan } from './api';
import { chainOf, isEvmAddress } from './chains';
import type { Finding } from './contractScan';
import {
  esCall,
  isDeadOwner,
  parseEsTxs,
  reportLinks,
  scanExplorer,
  type ExplorerOpts,
  type ExplorerReport,
  type SelectorHit,
} from './explorers';
import type { Security, TokenPair } from './parsers';

const MIN = 60_000;
const DAY = 86_400_000;

// ── Known public addresses (observational labels only) ──────────────────────
// Well-known, public hot-wallet / mixer / bridge addresses so an outflow can be labelled. Lower-case.
const KNOWN: Record<string, { label: string; kind: MoveKind }> = {
  '0xf977814e90da44bfa03b6295a0616a897441acec': { label: 'Binance', kind: 'cex' },
  '0x28c6c06298d514db089934071355e5743bf21d60': { label: 'Binance 14', kind: 'cex' },
  '0x21a31ee1afc51d94c2efccaa2092ad1028285549': { label: 'Binance 15', kind: 'cex' },
  '0xdfd5293d8e347dfe59e90efd55b2956a1343963d': { label: 'Binance 16', kind: 'cex' },
  '0xbe0eb53f46cd790cd13851d5eff43d12404d33e8': { label: 'Binance 7', kind: 'cex' },
  '0x71660c4005ba85c37ccec55d0c4493e66fe775d3': { label: 'Coinbase 1', kind: 'cex' },
  '0x503828976d22510aad0201ac7ec88293211d23da': { label: 'Coinbase 2', kind: 'cex' },
  '0x6cc5f688a315f3dc28a7781717a9a798a59fda7b': { label: 'OKX', kind: 'cex' },
  '0x0d0707963952f2fba59dd06f2b425ace40b492fe': { label: 'Gate.io', kind: 'cex' },
  '0xf89d7b9c864f589bbf53a82105107622b35eaa40': { label: 'Bybit', kind: 'cex' },
  // Tornado Cash router / pools (OFAC-sanctioned mixer) — public, well documented.
  '0x12d66f87a04a9e220743712ce6d9bb1b5616b8fc': { label: 'Tornado Cash 0.1 ETH', kind: 'mixer' },
  '0x910cbd523d972eb0a6f4cae4618ad62622b39dbf': { label: 'Tornado Cash 10 ETH', kind: 'mixer' },
  '0xa160cdab225685da1d56aa342ad8841c3b53f291': { label: 'Tornado Cash 100 ETH', kind: 'mixer' },
  '0x722122df12d4e14e13ac3b6895a86e84145b6967': { label: 'Tornado Cash router', kind: 'mixer' },
};
const CEX_TAG = /binance|coinbase|okx|okex|kraken|bybit|kucoin|gate|bitget|huobi|htx|mexc|crypto\.com|bitfinex|upbit|exchange|cex/i;
const BRIDGE_TAG = /bridge|wormhole|stargate|synapse|celer|hop|across|layerzero|axelar|multichain|anyswap/i;
const MIXER_TAG = /tornado|mixer|railgun|aztec|blender/i;

// ── Model ───────────────────────────────────────────────────────────────────

export type Level = 'high' | 'medium' | 'low' | 'info';

/** One mechanism explained in a buyer's terms, tied to the evidence where we can. */
export interface Mechanism {
  level: Level;
  /** Buyer-facing one-liner, e.g. "The owner can raise the sell tax to 100%". */
  title: string;
  /** Why it hurts the buyer. */
  detail: string;
  /** Where it comes from: function/line, selector, or provider. */
  source: string;
}

export type MoveKind = 'cex' | 'bridge' | 'mixer' | 'contract' | 'wallet' | 'unknown';
export interface MoneyMove {
  from: string;
  to: string;
  /** Native-coin value moved, when known. */
  valueNative?: number;
  at?: number;
  hash: string;
  label: string;
  kind: MoveKind;
}

export interface TrappedValue {
  liquidityUsd?: number;
  holders?: number;
  buys24h?: number;
  sells24h?: number;
  vol24hUsd?: number;
  /** Clearly-labelled ESTIMATE of buyer money with no matching exit (undefined when we can't tell). */
  estBuyerUsdStuck?: number;
  /** How the estimate was reached, and its limits. */
  basis: string;
}

export interface DeployerFingerprint {
  address: string;
  creationTx?: string;
  creationAt?: number;
  walletAgeDaysAtLaunch?: number;
  /** Other contracts this wallet deployed. */
  otherTokens: Array<{ address: string; at: number; looksHoneypot?: boolean; checked: boolean }>;
  serial: boolean;
  note: string;
}

export interface AutopsyReport {
  input: string;
  chainId: string;
  address: string;
  at: number;
  report: ExplorerReport;
  scan?: DeepScan;
  pair?: TokenPair;
  mechanisms: Mechanism[];
  honeypot: { detected: boolean; how: string; evidence: string };
  trapped: TrappedValue;
  deployer?: DeployerFingerprint;
  /** Observational outflow trail from owner / deployer (read-only trace). */
  moneyTrail: MoneyMove[];
  verdict: { level: Level; headline: string; summary: string };
  links: Array<{ label: string; url: string }>;
  errors: Record<string, string>;
}

export interface AutopsyOpts extends ExplorerOpts {
  /** Deep-scan security providers. Default true. */
  security?: boolean;
  /** Sample-check the deployer's other tokens for honeypots (bounded). Default true. */
  checkOtherTokens?: boolean;
  /** Trace owner/deployer outflows (observational). Default true. */
  trace?: boolean;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const lc = (a: string | undefined) => (a ?? '').toLowerCase();

// ── Buyer-term mechanism explanations (pure) ────────────────────────────────

/** Verified-source finding → buyer-facing mechanism. */
export function explainFinding(f: Finding): Mechanism {
  const where = `${f.file.split('/').pop()}:${f.line}`;
  const lvl: Level = f.severity === 'high' ? 'high' : f.severity === 'medium' ? 'medium' : f.severity === 'low' ? 'low' : 'info';
  const map: Record<string, { title: string; detail: string }> = {
    blacklist: { title: 'Any wallet can be blocked from selling (blacklist)', detail: 'After you buy, the owner can add your address to a blacklist so your transfers and sells revert — your tokens are stuck.' },
    feeSetterUncapped: { title: 'The owner can raise the sell tax with no cap (up to 100%)', detail: 'When you sell, almost the entire sale can be taken as "tax". There is no require() limiting it in the code.' },
    feeSetterCapped: { title: 'The owner can change the tax (a cap is present)', detail: 'Buy/sell tax can be moved; a require() bounds it. Read the bound to see the worst case.' },
    ownerMint: { title: 'The owner can mint unlimited new tokens', detail: 'New supply can be printed and dumped into the pool, crashing the price and draining the liquidity you bought into.' },
    balanceEdit: { title: 'The owner can rewrite balances directly', detail: 'Your balance can be reduced or zeroed, or the owner’s inflated, without a normal transfer.' },
    maxTxSetter: { title: 'Sell limits can be set so low nobody can sell', detail: 'The max transaction / wallet size can be dropped to near zero, freezing sells while buys still work.' },
    pause: { title: 'Trading can be paused or switched off', detail: 'The owner can stop all transfers, locking buyers in until (or unless) they re-enable it.' },
    cooldown: { title: 'Transfers can be time-locked per wallet', detail: 'A per-wallet cooldown can delay or block your sell.' },
    fakeRenounce: { title: 'A renounce that keeps control (fake renounce)', detail: 'renounceOwnership() does not clear the owner, so "ownership renounced" is a lie — the owner keeps every power.' },
    ownerReset: { title: 'Ownership can be taken back', detail: 'The owner can be re-set outside the standard functions, so a renounce can be undone.' },
    upgradeable: { title: 'The contract logic can be replaced', detail: 'Today’s safe code says nothing about tomorrow: the owner can upgrade to code that blocks sells or seizes tokens.' },
    delegatecall: { title: 'Runs code from another address (delegatecall)', detail: 'Behaviour can be swapped by changing the target contract.' },
    selfdestruct: { title: 'The contract can delete itself', detail: 'selfdestruct can wipe balances and logic.' },
    txorigin: { title: 'tx.origin used to treat buyers differently', detail: 'A common trick to let routers/bots through while ordinary buyers are blocked.' },
    externalCallInTransfer: { title: 'Every transfer calls out to another contract', detail: 'That external contract can make your sell fail or behave differently from a buy.' },
    externalCall: { title: 'Transfers call out to another contract', detail: 'An external call inside transfer can gate or block sells.' },
    assembly: { title: 'Low-level assembly in the code', detail: 'Harder to audit; read it carefully for hidden conditions.' },
    feeExempt: { title: 'Some wallets are exempt from fees/limits', detail: 'Insiders can trade tax- and limit-free while you cannot (normal for team/router — check who).' },
  };
  const m = map[f.id] ?? { title: f.title, detail: f.why };
  return { level: lvl, title: m.title, detail: m.detail, source: `verified source ${where}` };
}

/** Bytecode selector hit → buyer-facing mechanism (used when source is not verified). */
export function explainSelector(s: SelectorHit): Mechanism {
  const lvl: Level = s.severity === 'high' ? 'high' : s.severity === 'medium' ? 'medium' : 'low';
  const byGroup: Record<string, { title: string; detail: string }> = {
    Mint: { title: 'The contract can mint new tokens', detail: 'New supply can be created and dumped, crashing the price.' },
    Blacklist: { title: 'Wallets can be blacklisted / frozen', detail: 'Your address can be blocked from selling after you buy.' },
    Fees: { title: 'Taxes can be changed after launch', detail: 'The sell tax can be raised — up to 100% unless the code caps it.' },
    Limits: { title: 'Transaction / wallet limits can be changed', detail: 'Limits can be set so low that selling is impossible.' },
    Trading: { title: 'Trading can be toggled or redirected', detail: 'Trading can be switched off, or the router changed to redirect sells.' },
    Upgrade: { title: 'The logic can be upgraded', detail: 'The code that runs can be replaced by whoever controls the upgrade.' },
    Funds: { title: 'The contract holds a funds-withdrawal function', detail: 'The owner can pull native coin or tokens held by the contract.' },
    Destroy: { title: 'The contract can be destroyed', detail: 'selfdestruct / kill can wipe the contract.' },
    Ownership: { title: 'Ownership controls present', detail: 'Check whether ownership is genuinely renounced.' },
  };
  const m = byGroup[s.group] ?? { title: s.sig, detail: s.why };
  return { level: s.group === 'Ownership' ? 'info' : lvl, title: m.title, detail: m.detail, source: `bytecode selector 0x${s.sel} (${s.sig})` };
}

/** Security-provider flags (GoPlus / honeypot.is / RugCheck) → buyer-facing mechanisms. */
export function explainSecurity(sec: Security): Mechanism[] {
  const out: Mechanism[] = [];
  const src = `security providers (${sec.sources.join(', ') || 'none'})`;
  const push = (level: Level, title: string, detail: string) => out.push({ level, title, detail, source: src });
  if (sec.isHoneypot || sec.cannotSell) push('high', 'Simulated sells fail — this is a honeypot', 'An automated buy-then-sell test could not sell: you can buy but not sell.');
  if (sec.cannotBuy) push('medium', 'Buys are blocked', 'The simulation could not even buy on the open market.');
  if (sec.sellTax !== undefined && sec.sellTax >= 50) push('high', `Sell tax is ${sec.sellTax}%`, 'Over half of any sale is taken by the token.');
  else if (sec.sellTax !== undefined && sec.sellTax >= 10) push('medium', `High sell tax (${sec.sellTax}%)`, 'A large slice of each sale is taken.');
  if (sec.taxModifiable) push('medium', 'The tax can be changed after launch', 'Even a low tax now can be raised later.');
  if (sec.mintable) push('high', 'Supply can be minted', 'New tokens can be printed and dumped on holders.');
  if (sec.blacklist) push('high', 'Wallets can be blacklisted', 'Your wallet can be blocked from selling.');
  if (sec.whitelist) push('medium', 'A whitelist gates trading', 'Only listed wallets may be able to trade.');
  if (sec.transferPausable) push('medium', 'Transfers can be paused', 'The owner can freeze all trading.');
  if (sec.ownerChangeBalance) push('high', 'The owner can change balances', 'Your balance can be edited directly.');
  if (sec.hiddenOwner) push('high', 'Hidden owner', 'A concealed owner keeps control even if ownership looks renounced.');
  if (sec.canTakeBackOwnership) push('medium', 'Ownership can be reclaimed', 'A renounce can be reversed.');
  if (sec.externalCall) push('medium', 'Transfers make external calls', 'An outside contract can gate your sell.');
  if (sec.selfdestruct) push('high', 'The contract can self-destruct', 'It can delete itself and its balances.');
  if (sec.freezeAuthority) push('high', 'A freeze authority is set (Solana)', 'Your token account can be frozen so you cannot sell.');
  if (sec.transferHook) push('high', 'A transfer hook runs on every transfer (Solana)', 'The hook program can block your sell.');
  if (sec.closable) push('medium', 'The token can be closed (Solana)', 'The mint account can be closed.');
  return out;
}

/** All mechanisms, worst first, de-duplicated by title. */
export function buyerMechanisms(report: ExplorerReport, scan?: DeepScan): Mechanism[] {
  const out: Mechanism[] = [];
  for (const f of report.code?.findings ?? []) out.push(explainFinding(f));
  // Bytecode selectors matter most when there is no verified source to read.
  if (!report.contract?.verified) {
    for (const s of report.bytecode?.selectors ?? []) if (s.found && s.severity !== 'info') out.push(explainSelector(s));
  }
  if (report.solana?.kind === 'mint') {
    const s = report.solana;
    if (s.mintAuthority) out.push({ level: 'high', title: 'Mint authority is active', detail: 'Unlimited new supply can be printed and dumped.', source: 'Solana mint account' });
    if (s.freezeAuthority) out.push({ level: 'high', title: 'Freeze authority is active', detail: 'Any holder can be frozen so they cannot sell.', source: 'Solana mint account' });
    for (const e of s.extensions) if (e.risky) out.push({ level: 'medium', title: `Token-2022: ${e.name}`, detail: e.detail ? `${e.detail}.` : 'A risky Token-2022 extension that can gate transfers.', source: 'Solana mint account' });
  }
  if (scan?.security) out.push(...explainSecurity(scan.security));
  const rank: Record<Level, number> = { high: 0, medium: 1, low: 2, info: 3 };
  const seen = new Set<string>();
  return out
    .sort((a, b) => rank[a.level] - rank[b.level])
    .filter((m) => (seen.has(m.title) ? false : (seen.add(m.title), true)));
}

// ── Honeypot mechanism (pure) ───────────────────────────────────────────────

/** The specific honeypot mechanism, tied to the exact lever where detectable. */
export function detectHoneypot(report: ExplorerReport, scan?: DeepScan): AutopsyReport['honeypot'] {
  const sec = scan?.security;
  if (sec?.isHoneypot || sec?.cannotSell) {
    const why = sec.cannotSell && !sec.isHoneypot ? 'the sell simulation reverted' : 'the token was flagged as a honeypot';
    return { detected: true, how: 'You can buy but you cannot sell', evidence: `Automated buy/sell simulation: ${why} (${sec.sources.join(', ') || 'provider'}).` };
  }
  const finding = report.code?.findings.find((f) => f.id === 'blacklist' || f.id === 'fakeRenounce' || f.id === 'externalCallInTransfer' || f.id === 'pause' || f.id === 'feeSetterUncapped');
  if (finding) {
    const where = `${finding.file.split('/').pop()}:${finding.line}`;
    const how =
      finding.id === 'blacklist' ? 'Buyers can be blacklisted, blocking their sells'
        : finding.id === 'feeSetterUncapped' ? 'The sell tax can be raised to 100%, so a sale returns nothing'
          : finding.id === 'externalCallInTransfer' ? 'A call inside transfer can make sells (but not buys) fail'
            : finding.id === 'pause' ? 'Trading can be paused to trap holders'
              : 'A fake renounce keeps every owner power';
    return { detected: true, how, evidence: `${finding.title} at ${where}.` };
  }
  if (report.solana?.freezeAuthority) return { detected: true, how: 'The freeze authority can freeze holders so they cannot sell', evidence: `Freeze authority ${report.solana.freezeAuthority} is still set on the mint.` };
  if (sec && sec.sellTax !== undefined && sec.sellTax >= 90) return { detected: true, how: `Sell tax of ${sec.sellTax}% takes almost the whole sale`, evidence: `Sell tax ${sec.sellTax}% (${sec.sources.join(', ')}).` };
  return { detected: false, how: 'No outright honeypot mechanism was detected by the simulation or code scan.', evidence: 'Absence of a detected trap is not a guarantee it is safe — owner powers below can still be used later.' };
}

// ── Trapped value estimate (pure) ───────────────────────────────────────────

export function estimateTrapped(pair: TokenPair | undefined, scan: DeepScan | undefined, honeypot: boolean): TrappedValue {
  const holders = scan?.security.holderCount;
  if (!pair) return { holders, basis: 'No DexScreener pair found: liquidity and trade history unavailable.' };
  const buys24h = pair.buys?.h24;
  const sells24h = pair.sells?.h24;
  const vol = pair.vol?.h24;
  // Rough floor of buyer money with no exit: if sells are ~absent while buys happen, 24h buy volume is money that went
  // in and did not come out. This is a very rough, 24h-only estimate, not a total of all victim losses.
  let estBuyerUsdStuck: number | undefined;
  let basis = 'Current pool liquidity and 24h trade counts from DexScreener. The "buyer money stuck" figure is a rough estimate from the 24h window only, not a total of all losses.';
  if (vol && buys24h !== undefined && sells24h !== undefined && buys24h + sells24h > 0) {
    const sellShare = sells24h / (buys24h + sells24h);
    if (honeypot || sellShare < 0.1) {
      // Volume split by trade-count share, buy side only: an approximation of inflow that found no exit.
      estBuyerUsdStuck = Math.round(vol * (buys24h / (buys24h + sells24h)));
      basis += honeypot ? ' Sells are blocked, so essentially all buyer inflow is trapped; the pool liquidity is the realistic ceiling on what could be recovered by anyone.' : ' Almost no sells vs many buys in 24h: the buy-side volume is treated as inflow with no exit.';
    }
  }
  return { liquidityUsd: pair.liquidityUsd || undefined, holders, buys24h, sells24h, vol24hUsd: vol, estBuyerUsdStuck, basis };
}

// ── Deployer fingerprint + money trail ──────────────────────────────────────

async function fingerprint(report: ExplorerReport, opt: AutopsyOpts, errors: Record<string, string>): Promise<DeployerFingerprint | undefined> {
  const d = report.deployer;
  if (!d?.address) return undefined;
  const others = d.deploys.filter((x) => lc(x.address) !== lc(report.address));
  const sample: DeployerFingerprint['otherTokens'] = others.slice(-6).reverse().map((x) => ({ address: x.address, at: x.at, checked: false }));
  if (opt.checkOtherTokens !== false && report.chainId && isEvmAddress(report.address)) {
    // Bounded: sample-check up to 3 of the deployer's other contracts for honeypot flags (read-only security scan).
    await Promise.all(
      sample.slice(0, 3).map(async (t) => {
        try {
          const s = await deepScan({ chainId: report.chainId, address: t.address }, { code: false });
          t.looksHoneypot = !!(s.security.isHoneypot || s.security.cannotSell || (s.security.sellTax !== undefined && s.security.sellTax >= 50));
          t.checked = true;
        } catch (e) {
          errors[`other ${t.address.slice(0, 8)}`] = errText(e);
        }
      }),
    );
  }
  const n = d.deploys.length;
  const serial = n >= 3;
  const honeyOthers = sample.filter((t) => t.looksHoneypot).length;
  const note = serial
    ? `This wallet deployed ${n}${d.txLoaded >= d.cap ? '+' : ''} contracts${honeyOthers ? `; ${honeyOthers} of the ${sample.filter((t) => t.checked).length} checked also look like honeypots` : ''} — a serial-deployer fingerprint common to launch-and-rug operators.`
    : `This wallet deployed ${n} contract${n === 1 ? '' : 's'} in the transactions loaded.`;
  const ageDays = d.firstTxAt && report.creation?.at ? (report.creation.at - d.firstTxAt) / DAY : undefined;
  return { address: d.address, creationTx: report.creation?.txHash, creationAt: report.creation?.at, walletAgeDaysAtLaunch: ageDays, otherTokens: sample, serial, note };
}

function labelOf(to: string, tag: string | undefined): { label: string; kind: MoveKind } {
  const known = KNOWN[lc(to)];
  if (known) return known;
  if (tag) {
    if (MIXER_TAG.test(tag)) return { label: tag, kind: 'mixer' };
    if (CEX_TAG.test(tag)) return { label: tag, kind: 'cex' };
    if (BRIDGE_TAG.test(tag)) return { label: tag, kind: 'bridge' };
    return { label: tag, kind: 'unknown' };
  }
  return { label: '', kind: 'unknown' };
}

/** Observational outflow trace: recent outgoing txs of an address, destinations labelled. Read-only. */
export async function traceOutflows(chainId: string, address: string, key: string, errors: Record<string, string>): Promise<MoneyMove[]> {
  if (!isEvmAddress(address)) return [];
  try {
    const { raw } = await esCall(chainId, { module: 'account', action: 'txlist', address, startblock: '0', endblock: '99999999', page: '1', offset: '50', sort: 'desc' }, key, 5 * MIN);
    const low = lc(address);
    return parseEsTxs(raw)
      .filter((t) => lc(t.from) === low && lc(t.to) !== low && t.to && !t.failed)
      .slice(0, 25)
      .map((t) => {
        const { label, kind } = labelOf(t.to, undefined);
        return { from: t.from, to: t.to, at: t.at, hash: t.hash, label, kind };
      });
  } catch (e) {
    errors['outflow trace'] = errText(e);
    return [];
  }
}

// ── Verdict (pure) ──────────────────────────────────────────────────────────

export function buildVerdict(report: ExplorerReport, honeypot: AutopsyReport['honeypot'], mechanisms: Mechanism[], fp?: DeployerFingerprint): AutopsyReport['verdict'] {
  const highs = mechanisms.filter((m) => m.level === 'high').length;
  if (honeypot.detected) return { level: 'high', headline: 'Honeypot — do not buy', summary: `${honeypot.how}. ${report.contract?.verified ? '' : 'Source is unverified. '}${fp?.serial ? 'Deployed by a serial-deployer wallet. ' : ''}This report lists the exact mechanism and the on-chain evidence.` };
  if (highs >= 1) return { level: 'high', headline: `High-risk token — ${highs} owner power${highs > 1 ? 's' : ''} that can trap buyers`, summary: `No outright honeypot was simulated, but the owner holds powers (listed below) that can block sells, raise taxes or mint supply at any time.${report.owner?.renounced ? ' Ownership looks renounced — verify that is genuine.' : ''}` };
  const meds = mechanisms.filter((m) => m.level === 'medium').length;
  if (meds) return { level: 'medium', headline: `Caution — ${meds} changeable risk${meds > 1 ? 's' : ''}`, summary: 'Changeable settings exist that could be turned against buyers. Read each mechanism below.' };
  return { level: 'info', headline: 'No trap mechanism detected in public data', summary: 'This heuristic screen found no honeypot and no high-risk owner power. That is not a guarantee: always size positions so a total loss is survivable. Not financial advice.' };
}

// ── Entry ───────────────────────────────────────────────────────────────────

/** Run the full read-only autopsy on a token / contract address. */
export async function autopsy(input: string, opt: AutopsyOpts = {}): Promise<AutopsyReport> {
  const errors: Record<string, string> = {};
  const report = await scanExplorer(input, opt);
  const chainId = report.chainId;
  const address = report.address;

  const wantSec = opt.security !== false && !!address && (isEvmAddress(address) || report.chainId === 'solana' || report.chainId === 'tron');
  const [scan, pairs] = await Promise.all([
    wantSec
      ? deepScan({ chainId, address }, { dextoolsKey: undefined }).catch((e) => {
          errors.deepScan = errText(e);
          return undefined;
        })
      : Promise.resolve(cachedScan(chainId, address)),
    address && chainId
      ? dexTokenPairs(chainId, address).catch((e) => {
          errors.dexscreener = errText(e);
          return [] as TokenPair[];
        })
      : Promise.resolve([] as TokenPair[]),
  ]);

  const pair = pairs.filter((p) => lc(p.address) === lc(address)).sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0] ?? pairs.sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0];
  const mechanisms = buyerMechanisms(report, scan);
  const honeypot = detectHoneypot(report, scan);
  const trapped = estimateTrapped(pair, scan, honeypot.detected);
  const fp = await fingerprint(report, opt, errors);
  const verdict = buildVerdict(report, honeypot, mechanisms, fp);

  let moneyTrail: MoneyMove[] = [];
  if (opt.trace !== false && isEvmAddress(address)) {
    const key = opt.etherscanKey ?? '';
    const addrs = [...new Set([report.owner?.address, report.deployer?.address].filter((a): a is string => !!a && !isDeadOwner(a)))];
    const traces = await Promise.all(addrs.map((a) => traceOutflows(chainId, a, key, errors)));
    moneyTrail = traces.flat().sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).slice(0, 30);
  }

  return { input, chainId, address, at: Date.now(), report, scan, pair, mechanisms, honeypot, trapped, deployer: fp, moneyTrail, verdict, links: reportLinks(report), errors };
}

// ── Shareable export (pure) ─────────────────────────────────────────────────

const fmtUsd = (n: number | undefined) => (n === undefined ? 'unknown' : `$${Math.round(n).toLocaleString()}`);
const fmtDate = (t: number | undefined) => (t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'unknown');

/** A plain-text report a victim could hand to an exchange or to law enforcement. */
export function autopsyShareText(a: AutopsyReport): string {
  const L: string[] = [];
  const t = a.report.token;
  L.push('SCAM AUTOPSY — read-only forensic report (TradeMax)');
  L.push('This report is assembled from public block-explorer and security-API data. Nothing here moves funds.');
  L.push('');
  L.push(`Token:    ${t?.name ?? a.report.contract?.name ?? 'unknown'} ${t?.symbol ? `(${t.symbol})` : ''}`.trim());
  L.push(`Chain:    ${chainOf(a.chainId).label}`);
  L.push(`Address:  ${a.address}`);
  L.push(`Verdict:  ${a.verdict.headline.toUpperCase()}`);
  L.push(`          ${a.verdict.summary}`);
  L.push(`Scanned:  ${fmtDate(a.at)}`);
  L.push('');
  L.push(`HONEYPOT: ${a.honeypot.detected ? 'YES' : 'not detected'} — ${a.honeypot.how}`);
  L.push(`          Evidence: ${a.honeypot.evidence}`);
  L.push('');
  L.push('HOW IT TRAPS BUYERS:');
  if (a.mechanisms.length) for (const m of a.mechanisms) L.push(`  [${m.level.toUpperCase()}] ${m.title} — ${m.detail} (${m.source})`);
  else L.push('  No trap mechanism found in public data.');
  L.push('');
  L.push('TRAPPED VALUE (estimates):');
  L.push(`  Liquidity now:        ${fmtUsd(a.trapped.liquidityUsd)}`);
  L.push(`  Holders:              ${a.trapped.holders ?? 'unknown'}`);
  L.push(`  24h buys / sells:     ${a.trapped.buys24h ?? '?'} / ${a.trapped.sells24h ?? '?'}`);
  L.push(`  Est. buyer $ stuck:   ${fmtUsd(a.trapped.estBuyerUsdStuck)} (ESTIMATE — ${a.trapped.basis})`);
  L.push('');
  if (a.deployer) {
    L.push('DEPLOYER:');
    L.push(`  Address:       ${a.deployer.address}`);
    L.push(`  Creation tx:   ${a.deployer.creationTx ?? 'unknown'}`);
    L.push(`  Created:       ${fmtDate(a.deployer.creationAt)}`);
    if (a.deployer.walletAgeDaysAtLaunch !== undefined) L.push(`  Wallet age at launch: ${a.deployer.walletAgeDaysAtLaunch.toFixed(1)} days`);
    L.push(`  ${a.deployer.note}`);
    for (const o of a.deployer.otherTokens) L.push(`    - other token ${o.address}${o.checked ? (o.looksHoneypot ? ' [also looks like a honeypot]' : ' [checked, no honeypot flag]') : ''}`);
    L.push('');
  }
  if (a.moneyTrail.length) {
    L.push('WHERE THE MONEY WENT (observational, from public explorer transactions):');
    for (const m of a.moneyTrail.slice(0, 20)) L.push(`  ${fmtDate(m.at)}  ${m.from.slice(0, 10)}… -> ${m.to}${m.label ? ` [${m.label}]` : ''}${m.kind !== 'unknown' ? ` (${m.kind})` : ''}  tx ${m.hash}`);
    L.push('  NOTE: This is an observational trace of outflow destinations, not proof of wrongdoing.');
    L.push('');
  }
  L.push('EXPLORER LINKS:');
  for (const l of a.links) L.push(`  ${l.label}: ${l.url}`);
  L.push('');
  L.push('Heuristic screening, not an audit and not financial advice. TradeMax never moves or hides funds.');
  return L.join('\n');
}

/** CSV of the key facts (one row per mechanism), for a spreadsheet / case file. */
export function autopsyCsv(a: AutopsyReport): string {
  const q = (s: unknown) => `"${String(s ?? '').replace(/"/g, '""')}"`;
  const rows: string[][] = [['section', 'level', 'title', 'detail', 'source']];
  rows.push(['verdict', a.verdict.level, a.verdict.headline, a.verdict.summary, 'TradeMax autopsy']);
  rows.push(['honeypot', a.honeypot.detected ? 'high' : 'info', a.honeypot.detected ? 'Honeypot detected' : 'No honeypot detected', a.honeypot.how, a.honeypot.evidence]);
  for (const m of a.mechanisms) rows.push(['mechanism', m.level, m.title, m.detail, m.source]);
  rows.push(['trapped', 'info', 'Liquidity USD', String(a.trapped.liquidityUsd ?? ''), 'DexScreener']);
  rows.push(['trapped', 'info', 'Est buyer USD stuck (estimate)', String(a.trapped.estBuyerUsdStuck ?? ''), a.trapped.basis]);
  if (a.deployer) rows.push(['deployer', a.deployer.serial ? 'high' : 'info', a.deployer.address, a.deployer.note, a.deployer.creationTx ?? '']);
  for (const m of a.moneyTrail) rows.push(['outflow', m.kind === 'mixer' ? 'high' : 'info', `${m.from} -> ${m.to}`, `${m.label ? `${m.label} ` : ''}(${m.kind})`, m.hash]);
  return rows.map((r) => r.map(q).join(',')).join('\r\n');
}
