/**
 * The user's feed API keys (Finnhub, Alpaca key / secret), held in memory for the feed adapters.
 * Desktop app: persisted encrypted with the OS keychain by the main process (electron/secretVault.cjs); any old
 * plain-text copy in localStorage is migrated there once and wiped. Browser build (no vault): localStorage as before.
 * Values are never logged.
 */
export type FeedKeyName = 'finnhubKey' | 'alpacaKey' | 'alpacaSecret';
export const FEED_KEY_NAMES: readonly FeedKeyName[] = ['finnhubKey', 'alpacaKey', 'alpacaSecret'];

interface Vault {
  secretGet(name: string): Promise<string>;
  secretSet(name: string, value: string): Promise<{ ok: boolean; stored?: string }>;
}
const vault = (): Vault | undefined => {
  // electron/preload.cjs exposes the vault under `bridges` (absent in the web build, whose server never holds these).
  const d = (globalThis as { trademaxDesktop?: { bridges?: Partial<Vault> } }).trademaxDesktop?.bridges;
  return d && typeof d.secretGet === 'function' && typeof d.secretSet === 'function' ? (d as Vault) : undefined;
};
const lsKey = (n: FeedKeyName) => `trademax.${n}`;

const mem: Record<FeedKeyName, string> = { finnhubKey: '', alpacaKey: '', alpacaSecret: '' };

/** Current value (memory; the browser build without a vault reads localStorage live, as before). */
export function feedKey(name: FeedKeyName): string {
  if (mem[name] || vault()) return mem[name];
  try {
    return localStorage.getItem(lsKey(name)) ?? '';
  } catch {
    return '';
  }
}

/** Loads the keys (desktop: from the vault, migrating + wiping plain-text localStorage copies). */
export async function loadFeedKeys(): Promise<void> {
  const v = vault();
  for (const n of FEED_KEY_NAMES) {
    let plain = '';
    try {
      plain = localStorage.getItem(lsKey(n)) ?? '';
    } catch {
      /* storage unavailable */
    }
    if (!v) {
      mem[n] = plain;
      continue;
    }
    try {
      let val = await v.secretGet(n);
      if (!val && plain) {
        const r = await v.secretSet(n, plain);
        if (r?.ok) val = plain;
      }
      mem[n] = val || plain;
      // The vault has it (encrypted or session-only): the plain-text copy goes.
      if (val) localStorage.removeItem(lsKey(n));
    } catch {
      mem[n] = plain;
    }
  }
}

/** Saves a key (desktop: encrypted vault; browser: localStorage). Empty = remove. */
export async function setFeedKey(name: FeedKeyName, value: string): Promise<void> {
  const v = value.trim();
  mem[name] = v;
  const vt = vault();
  if (vt) {
    try {
      const r = await vt.secretSet(name, v);
      if (r?.ok) {
        localStorage.removeItem(lsKey(name));
        return;
      }
    } catch {
      /* fall through to localStorage so the key is not lost */
    }
  }
  try {
    if (v) localStorage.setItem(lsKey(name), v);
    else localStorage.removeItem(lsKey(name));
  } catch {
    /* storage unavailable */
  }
}
