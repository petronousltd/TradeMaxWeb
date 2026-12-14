/**
 * Browser-wallet bridge for the Coin tab's real trading. The user's key NEVER enters TradeMax: we only talk to an
 * injected wallet extension, and every transaction is shown and signed by the user in the wallet's own popup.
 *
 *  EVM     EIP-6963 discovery (MetaMask, Rabby, Coinbase Wallet, … each announces itself), falling back to
 *          window.ethereum. EIP-1193 requests: eth_requestAccounts, eth_chainId, wallet_switchEthereumChain,
 *          eth_sendTransaction (the wallet estimates gas and asks the user).
 *  Solana  Wallet Standard (Phantom, Solflare, Backpack …): 'standard:connect' + 'solana:signAndSendTransaction' take
 *          the raw serialized transaction bytes, so no @solana/web3.js is needed. Fallback: Phantom's legacy
 *          provider.request({ method: 'signAndSendTransaction', params: { message: base58(tx) } }).
 *
 * Also: base58 / base64 helpers, the runtime check (desktop app has no wallet extensions; the server's alert
 * engine page has no wallet either) and a detector that refuses pasted private keys / seed phrases.
 * No WalletConnect (it needs a project key): a possible later addition for the desktop app.
 */

// ── Encoding helpers ────────────────────────────────────────────────────────

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function b58encode(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let s = '';
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = '1' + s;
  }
  return s;
}

export function b58decode(s: string): Uint8Array {
  let n = 0n;
  for (const ch of s) {
    const i = B58.indexOf(ch);
    if (i < 0) throw new Error('not base58');
    n = n * 58n + BigInt(i);
  }
  const out: number[] = [];
  while (n > 0n) {
    out.unshift(Number(n & 255n));
    n >>= 8n;
  }
  for (const ch of s) {
    if (ch !== '1') break;
    out.unshift(0);
  }
  return new Uint8Array(out);
}

export function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ── Secret detector ─────────────────────────────────────────────────────────

/**
 * Detects text that looks like a private key or a recovery phrase. TradeMax never needs either: the caller clears
 * the field and warns. Returns a short description of what it looks like, or undefined.
 */
export function detectSecret(text: string): string | undefined {
  const t = text.trim();
  if (!t) return undefined;
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(t)) return 'an EVM private key (64 hex characters)';
  if (/^\[\s*\d{1,3}(\s*,\s*\d{1,3}){63}\s*\]$/.test(t)) return 'a Solana secret key (64-byte array)';
  if (/^[1-9A-HJ-NP-Za-km-z]{85,90}$/.test(t)) {
    try {
      if (b58decode(t).length === 64) return 'a Solana secret key (base58)';
    } catch {
      /* not base58 */
    }
  }
  if (/^xprv[1-9A-HJ-NP-Za-km-z]{100,}$/.test(t)) return 'an extended private key (xprv)';
  const words = t.toLowerCase().split(/[\s,]+/).filter(Boolean);
  if ([12, 15, 18, 21, 24].includes(words.length) && words.every((w) => /^[a-z]{3,8}$/.test(w))) return `a ${words.length}-word recovery phrase`;
  return undefined;
}

export const SECRET_WARNING = 'Looks like a private key or recovery phrase. TradeMax never asks for it — it was cleared and not stored. Never paste it anywhere; anyone with it can take your funds.';

// ── Runtime ─────────────────────────────────────────────────────────────────

export type Runtime = 'web' | 'desktop' | 'worker';

export function runtime(win: unknown = globalThis): Runtime {
  const w = win as { trademaxWeb?: { status(): { role: string } }; trademaxDesktop?: unknown };
  if (w.trademaxWeb) return w.trademaxWeb.status().role === 'worker' ? 'worker' : 'web';
  if (w.trademaxDesktop) return 'desktop';
  return 'web';
}

// ── EVM (EIP-1193 / EIP-6963) ───────────────────────────────────────────────

export interface Eip1193 {
  request(a: { method: string; params?: unknown[] | Record<string, unknown> }): Promise<unknown>;
  on?(ev: string, cb: (...a: unknown[]) => void): unknown;
  removeListener?(ev: string, cb: (...a: unknown[]) => void): unknown;
  isMetaMask?: boolean;
  isRabby?: boolean;
  isCoinbaseWallet?: boolean;
}

export interface EvmWallet {
  kind: 'evm';
  id: string;
  name: string;
  icon?: string;
  provider: Eip1193;
}

type Win = Pick<Window, 'addEventListener' | 'removeEventListener' | 'dispatchEvent'> & Record<string, unknown>;

/** Every injected EVM wallet (EIP-6963 announcements, else window.ethereum). */
export function discoverEvm(win: Win = window as unknown as Win, waitMs = 350): Promise<EvmWallet[]> {
  return new Promise((resolve) => {
    const found = new Map<string, EvmWallet>();
    const on = (e: Event) => {
      const d = (e as CustomEvent).detail as { info?: { uuid?: string; name?: string; icon?: string; rdns?: string }; provider?: Eip1193 } | undefined;
      if (!d?.provider || typeof d.provider.request !== 'function') return;
      const id = d.info?.rdns || d.info?.uuid || d.info?.name || `evm${found.size}`;
      found.set(id, { kind: 'evm', id, name: d.info?.name || id, icon: d.info?.icon, provider: d.provider });
    };
    win.addEventListener('eip6963:announceProvider', on);
    win.dispatchEvent(new Event('eip6963:requestProvider'));
    setTimeout(() => {
      win.removeEventListener('eip6963:announceProvider', on);
      const eth = win.ethereum as Eip1193 | undefined;
      if (!found.size && eth && typeof eth.request === 'function') {
        const name = eth.isRabby ? 'Rabby' : eth.isCoinbaseWallet ? 'Coinbase Wallet' : eth.isMetaMask ? 'MetaMask' : 'Browser wallet';
        found.set('injected', { kind: 'evm', id: 'injected', name, provider: eth });
      }
      resolve([...found.values()]);
    }, waitMs);
  });
}

export const hexChain = (evmId: number) => `0x${evmId.toString(16)}`;

/** wallet_addEthereumChain parameters for the trade chains (used when the wallet does not know the chain yet). */
export const ADD_CHAIN: Record<number, { chainName: string; nativeCurrency: { name: string; symbol: string; decimals: number }; rpcUrls: string[]; blockExplorerUrls: string[] }> = {
  1: { chainName: 'Ethereum', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: ['https://ethereum-rpc.publicnode.com'], blockExplorerUrls: ['https://etherscan.io'] },
  56: { chainName: 'BNB Smart Chain', nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 }, rpcUrls: ['https://bsc-dataseed.bnbchain.org'], blockExplorerUrls: ['https://bscscan.com'] },
  8453: { chainName: 'Base', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: ['https://mainnet.base.org'], blockExplorerUrls: ['https://basescan.org'] },
  137: { chainName: 'Polygon', nativeCurrency: { name: 'POL', symbol: 'POL', decimals: 18 }, rpcUrls: ['https://polygon-rpc.com'], blockExplorerUrls: ['https://polygonscan.com'] },
  42161: { chainName: 'Arbitrum One', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: ['https://arb1.arbitrum.io/rpc'], blockExplorerUrls: ['https://arbiscan.io'] },
  10: { chainName: 'OP Mainnet', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: ['https://mainnet.optimism.io'], blockExplorerUrls: ['https://optimistic.etherscan.io'] },
  59144: { chainName: 'Linea', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: ['https://rpc.linea.build'], blockExplorerUrls: ['https://lineascan.build'] },
};

export async function evmConnect(w: EvmWallet): Promise<{ address: string; chainId: number }> {
  const acc = (await w.provider.request({ method: 'eth_requestAccounts' })) as string[];
  if (!Array.isArray(acc) || !acc[0]) throw new Error('The wallet returned no account');
  return { address: acc[0], chainId: await evmChainId(w) };
}

export async function evmChainId(w: EvmWallet): Promise<number> {
  return Number.parseInt(String(await w.provider.request({ method: 'eth_chainId' })), 16);
}

/** Asks the wallet to switch to `evmId` (adds the chain when the wallet does not know it). */
export async function evmEnsureChain(w: EvmWallet, evmId: number): Promise<void> {
  if ((await evmChainId(w)) === evmId) return;
  try {
    await w.provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: hexChain(evmId) }] });
  } catch (e) {
    const code = (e as { code?: number }).code;
    const add = ADD_CHAIN[evmId];
    if (code !== 4902 || !add) throw e;
    await w.provider.request({ method: 'wallet_addEthereumChain', params: [{ chainId: hexChain(evmId), ...add }] });
  }
  if ((await evmChainId(w)) !== evmId) throw new Error('The wallet is on another network — switch it and retry');
}

export interface EvmTx {
  from: string;
  to: string;
  data: string;
  value?: bigint;
}

/** Opens the wallet's confirmation popup; resolves with the tx hash once the USER signed (rejects if declined). */
export async function evmSend(w: EvmWallet, tx: EvmTx): Promise<string> {
  const h = await w.provider.request({ method: 'eth_sendTransaction', params: [{ from: tx.from, to: tx.to, data: tx.data, value: `0x${(tx.value ?? 0n).toString(16)}` }] });
  if (typeof h !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(h)) throw new Error('The wallet returned no transaction hash');
  return h;
}

// ── Solana (Wallet Standard, Phantom legacy fallback) ───────────────────────

interface StdAccount {
  address: string;
  chains?: readonly string[];
}
interface StdWallet {
  name: string;
  icon?: string;
  chains: readonly string[];
  accounts: readonly StdAccount[];
  features: Record<string, unknown>;
}
interface LegacySol {
  connect(): Promise<{ publicKey?: { toString(): string } } | void>;
  publicKey?: { toString(): string } | null;
  request?(a: { method: string; params?: unknown }): Promise<unknown>;
  disconnect?(): Promise<void>;
  isPhantom?: boolean;
}

export interface SolWallet {
  kind: 'sol';
  id: string;
  name: string;
  icon?: string;
  std?: StdWallet;
  legacy?: LegacySol;
  account?: StdAccount;
}

export const SOL_CHAIN = 'solana:mainnet';

/** Wallet Standard wallets that can sign-and-send on Solana mainnet, else Phantom / Solflare legacy providers. */
export function discoverSol(win: Win = window as unknown as Win, waitMs = 350): Promise<SolWallet[]> {
  return new Promise((resolve) => {
    const std: StdWallet[] = [];
    const api = {
      register: (...ws: StdWallet[]) => {
        for (const w of ws) if (w && !std.includes(w)) std.push(w);
        return () => undefined;
      },
    };
    const onReg = (e: Event) => {
      const cb = (e as CustomEvent).detail;
      if (typeof cb === 'function') {
        try {
          cb(api);
        } catch {
          /* misbehaving wallet */
        }
      }
    };
    win.addEventListener('wallet-standard:register-wallet', onReg);
    try {
      win.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: api }));
    } catch {
      /* no CustomEvent */
    }
    setTimeout(() => {
      win.removeEventListener('wallet-standard:register-wallet', onReg);
      const out: SolWallet[] = [];
      for (const w of std) {
        const okChain = (w.chains ?? []).some((c) => c === SOL_CHAIN || c === 'solana:mainnet-beta');
        if (okChain && w.features?.['standard:connect'] && w.features?.['solana:signAndSendTransaction']) out.push({ kind: 'sol', id: `std:${w.name}`, name: w.name, icon: w.icon, std: w });
      }
      const ph = (win.phantom as { solana?: LegacySol } | undefined)?.solana;
      if (ph && !out.some((w) => /phantom/i.test(w.name))) out.push({ kind: 'sol', id: 'phantom', name: 'Phantom', legacy: ph });
      const sf = win.solflare as LegacySol | undefined;
      if (sf && !out.some((w) => /solflare/i.test(w.name))) out.push({ kind: 'sol', id: 'solflare', name: 'Solflare', legacy: sf });
      resolve(out);
    }, waitMs);
  });
}

export async function solConnect(w: SolWallet): Promise<{ address: string }> {
  if (w.std) {
    const f = w.std.features['standard:connect'] as { connect(o?: unknown): Promise<{ accounts: readonly StdAccount[] }> };
    const r = await f.connect();
    const acc = r?.accounts?.[0] ?? w.std.accounts?.[0];
    if (!acc) throw new Error('The wallet returned no account');
    w.account = acc;
    return { address: acc.address };
  }
  if (w.legacy) {
    const r = await w.legacy.connect();
    const pk = (r && 'publicKey' in r ? r.publicKey : undefined) ?? w.legacy.publicKey;
    if (!pk) throw new Error('The wallet returned no account');
    return { address: pk.toString() };
  }
  throw new Error('No Solana wallet');
}

/** The wallet shows the transaction, the user signs, the wallet broadcasts. Resolves with the signature (base58). */
export async function solSignAndSend(w: SolWallet, tx: Uint8Array): Promise<string> {
  if (w.std) {
    if (!w.account) throw new Error('Connect the wallet first');
    const f = w.std.features['solana:signAndSendTransaction'] as { signAndSendTransaction(...i: unknown[]): Promise<Array<{ signature: Uint8Array }>> };
    const [r] = await f.signAndSendTransaction({ account: w.account, transaction: tx, chain: SOL_CHAIN });
    if (!r?.signature) throw new Error('The wallet returned no signature');
    return b58encode(r.signature);
  }
  if (w.legacy?.request) {
    const r = (await w.legacy.request({ method: 'signAndSendTransaction', params: { message: b58encode(tx) } })) as { signature?: string } | undefined;
    if (!r?.signature) throw new Error('The wallet returned no signature');
    return r.signature;
  }
  throw new Error(`${w.name} needs a Wallet-Standard-capable version — update the extension`);
}

export async function solDisconnect(w: SolWallet): Promise<void> {
  try {
    const f = w.std?.features['standard:disconnect'] as { disconnect?(): Promise<void> } | undefined;
    if (f?.disconnect) await f.disconnect();
    else await w.legacy?.disconnect?.();
  } catch {
    /* ignore */
  }
  w.account = undefined;
}

/** Same address (EVM case-insensitive). */
export const sameAddr = (a?: string, b?: string) => !!a && !!b && (a.startsWith('0x') ? a.toLowerCase() === b.toLowerCase() : a === b);
