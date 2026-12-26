/**
 * The Coin tab's optional API keys (DEXTools, Birdeye, Bitquery), stored like the feed keys (src/feeds/keyStore.ts):
 * desktop app → the OS-keychain-encrypted vault (electron/secretVault.cjs, names 'dextoolsKey', 'birdeyeKey',
 * 'bitqueryKey'); browser build → localStorage (the settings are shown to the admin only). Never logged.
 * Each provider is used only when its key is set.
 */
export type CoinKeyName = 'dextoolsKey' | 'birdeyeKey' | 'bitqueryKey' | 'etherscanKey' | 'solscanKey';
export const COIN_KEYS: readonly CoinKeyName[] = ['dextoolsKey', 'birdeyeKey', 'bitqueryKey', 'etherscanKey', 'solscanKey'];

/**
 * Trading-only HOT-WALLET private keys for unattended auto-sign (src/coin/hotWallet.ts). Unlike the API keys above
 * they are NEVER written to localStorage — on the desktop app they live in the OS-keychain-encrypted vault
 * (electron/secretVault.cjs); in the browser build, where there is no encrypted vault, they are held in memory for
 * this session only and must be re-loaded each session. They are never logged and never mirrored to the server.
 */
export type HotKeyName = 'coinHotEvmKey' | 'coinHotSolKey';
export const HOT_KEYS: readonly HotKeyName[] = ['coinHotEvmKey', 'coinHotSolKey'];

interface Vault {
  secretGet(name: string): Promise<string>;
  secretSet(name: string, value: string): Promise<{ ok: boolean }>;
}
const vault = (): Vault | undefined => {
  // electron/preload.cjs exposes the vault under `bridges` (absent in the web build).
  const d = (globalThis as { trademaxDesktop?: { bridges?: Partial<Vault> } }).trademaxDesktop?.bridges;
  return d && typeof d.secretGet === 'function' && typeof d.secretSet === 'function' ? (d as Vault) : undefined;
};
const ls = (n: CoinKeyName) => `trademax.coin.${n}`;
const mem: Record<CoinKeyName, string> = { dextoolsKey: '', birdeyeKey: '', bitqueryKey: '', etherscanKey: '', solscanKey: '' };
let loading: Promise<void> | undefined;

async function loadOne(n: CoinKeyName): Promise<void> {
  let plain = '';
  try {
    plain = localStorage.getItem(ls(n)) ?? '';
  } catch {
    /* storage unavailable */
  }
  const v = vault();
  if (!v) {
    mem[n] = plain;
    return;
  }
  try {
    let val = await v.secretGet(n);
    if (!val && plain) {
      const r = await v.secretSet(n, plain);
      if (r?.ok) val = plain;
    }
    if (val) localStorage.removeItem(ls(n));
    mem[n] = val || plain;
  } catch {
    mem[n] = plain;
  }
}

/** Loads every Coin key once (desktop: from the vault, migrating any plain-text copy). */
export function loadCoinKeys(): Promise<void> {
  loading ??= Promise.all(COIN_KEYS.map(loadOne)).then(() => undefined);
  return loading;
}

export const coinKey = (n: CoinKeyName): string => mem[n];

export async function setCoinKey(n: CoinKeyName, value: string): Promise<void> {
  const v = value.trim();
  mem[n] = v;
  const vt = vault();
  if (vt) {
    try {
      const r = await vt.secretSet(n, v);
      if (r?.ok) {
        localStorage.removeItem(ls(n));
        return;
      }
    } catch {
      /* fall through */
    }
  }
  try {
    if (v) localStorage.setItem(ls(n), v);
    else localStorage.removeItem(ls(n));
  } catch {
    /* storage unavailable */
  }
}

// ── Hot-wallet keys (vault on desktop, memory-only on web; never localStorage) ──

/** Whether an OS-encrypted vault is available (desktop app). In the browser build hot keys are memory-only. */
export const hasSecretVault = (): boolean => !!vault();

const hotMem: Record<HotKeyName, string> = { coinHotEvmKey: '', coinHotSolKey: '' };

/** Reads a hot-wallet key (from the encrypted vault on desktop, else this session's memory). */
export async function getHotKey(n: HotKeyName): Promise<string> {
  const v = vault();
  if (v) {
    try {
      return (await v.secretGet(n)) || '';
    } catch {
      return '';
    }
  }
  return hotMem[n];
}

/** Stores a hot-wallet key: encrypted on disk when the vault is available, else in memory only. Empty clears it. */
export async function setHotKey(n: HotKeyName, value: string): Promise<'encrypted' | 'session' | 'none'> {
  const v = value.trim();
  const vt = vault();
  if (vt) {
    try {
      const r = await vt.secretSet(n, v);
      if (r?.ok) return v ? 'encrypted' : 'none';
    } catch {
      /* fall through to memory */
    }
  }
  hotMem[n] = v;
  return v ? 'session' : 'none';
}

export async function clearHotKey(n: HotKeyName): Promise<void> {
  hotMem[n] = '';
  await setHotKey(n, '');
}

// DEXTools shorthands (older call sites).
export const dextoolsKey = (): string => mem.dextoolsKey;
export const loadDextoolsKey = (): Promise<string> => loadCoinKeys().then(() => mem.dextoolsKey);
export const setDextoolsKey = (v: string): Promise<void> => setCoinKey('dextoolsKey', v);
