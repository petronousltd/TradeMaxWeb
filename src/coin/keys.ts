/**
 * The Coin tab's optional API keys (DEXTools, Birdeye, Bitquery), stored like the feed keys (src/feeds/keyStore.ts):
 * desktop app → the OS-keychain-encrypted vault (electron/secretVault.cjs, names 'dextoolsKey', 'birdeyeKey',
 * 'bitqueryKey'); browser build → localStorage (the settings are shown to the admin only). Never logged.
 * Each provider is used only when its key is set.
 */
export type CoinKeyName = 'dextoolsKey' | 'birdeyeKey' | 'bitqueryKey' | 'etherscanKey' | 'solscanKey';
export const COIN_KEYS: readonly CoinKeyName[] = ['dextoolsKey', 'birdeyeKey', 'bitqueryKey', 'etherscanKey', 'solscanKey'];

interface Vault {
  secretGet(name: string): Promise<string>;
  secretSet(name: string, value: string): Promise<{ ok: boolean }>;
}
const vault = (): Vault | undefined => {
  const d = (globalThis as { trademaxDesktop?: Partial<Vault> }).trademaxDesktop;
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

// DEXTools shorthands (older call sites).
export const dextoolsKey = (): string => mem.dextoolsKey;
export const loadDextoolsKey = (): Promise<string> => loadCoinKeys().then(() => mem.dextoolsKey);
export const setDextoolsKey = (v: string): Promise<void> => setCoinKey('dextoolsKey', v);
