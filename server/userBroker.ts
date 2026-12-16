/**
 * Each web user's OWN broker trading account (Alpaca), kept apart from everyone else's and from the server's data keys.
 *
 * The server-wide connections (Tools → Connections, set by the admin) stay market-data only: an order must never
 * reach the admin's account from a member's page. Instead every user saves their own Alpaca keys here — PAPER keys
 * and LIVE (real-money) keys in separate slots — and only that user's pages can use them (the handlers sit on the
 * user's own workspace ipc, see registerPersonalModules).
 *
 * Same safety model as Alpaca's own CLI (github.com/alpacahq/cli): paper is the default; real money needs an explicit
 * opt-in (there ALPACA_LIVE_TRADE=true, here "Allow real-money orders" confirmed by typing REAL MONEY); paper and live
 * keys are separate profiles. On top: a paper slot refuses a live key id (AK…) and the live slot a paper one (PK…),
 * and every request is checked against the Alpaca module's path allow-list (electron/brokers/alpaca.cjs).
 *
 * File: <userData>/broker-accounts.json
 *   { alpaca: { active: 'paper' | 'live', liveEnabled: boolean, updatedAt: string,
 *               paper?: { keyId: <b64 encrypted>, secretKey: <b64 encrypted> }, live?: { … } } }
 * Secrets are encrypted with the server's key (safeStorage shim, AES-256-GCM) and never sent back to a page.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { IpcMainShim, SafeStorageShim } from './electronShim';

export type Env = 'paper' | 'live';
export const LIVE_CONFIRM = 'REAL MONEY';
export const ALPACA_HOSTS: Record<Env, string> = { paper: 'paper-api.alpaca.markets', live: 'api.alpaca.markets' };

interface Slot {
  keyId: string;
  secretKey: string;
}
interface AlpacaAccount {
  active: Env;
  liveEnabled: boolean;
  updatedAt: string;
  paper?: Slot;
  live?: Slot;
}

/** Built by electron/brokers/alpaca.cjs: req → { url, method, headers, body? } (throws to refuse). */
export type BuildRequest = (req: unknown, ctx: { fields: Record<string, unknown>; secret(name: string): string | undefined }) => { url: string; method: string; headers: Record<string, string>; body?: string };
export type Fetcher = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

export interface UserBrokerDeps {
  ipc: IpcMainShim;
  safe: SafeStorageShim;
  userData: string;
  buildRequest: BuildRequest;
  fetch?: Fetcher;
  log?: (line: string) => void;
}

/** What a page may see: which slots are set (last 4 of the key id), never a secret. `has*` = the ACTIVE slot's keys. */
export interface UserBrokerView {
  broker: 'alpaca';
  environment: Env;
  liveEnabled: boolean;
  hasKeyId: boolean;
  hasSecretKey: boolean;
  paper: { set: boolean; hint?: string };
  live: { set: boolean; hint?: string };
}

const KEY_RE = /^[A-Za-z0-9]{10,128}$/;

/** Why `keyId` / `secretKey` cannot go into the `env` slot (undefined = they can). */
export function slotProblem(env: Env, keyId: string, secretKey: string): string | undefined {
  if (!KEY_RE.test(keyId)) return 'the API key id should be 10–128 letters and digits (Alpaca dashboard → API keys)';
  if (!KEY_RE.test(secretKey)) return 'the secret key should be 10–128 letters and digits';
  const id = keyId.toUpperCase();
  // Alpaca key ids: PK… = paper account, AK… = live account.
  if (env === 'paper' && id.startsWith('AK')) return 'this is a LIVE key id (starts with AK) — save it in the Real money slot, not Paper';
  if (env === 'live' && id.startsWith('PK')) return 'this is a PAPER key id (starts with PK) — save it in the Paper slot, not Real money';
  return undefined;
}

export interface UserBrokerStore {
  view(): UserBrokerView;
  /** Applies a patch (see 'user-broker-save'); throws a readable reason to refuse. */
  save(patch: unknown, by?: string): UserBrokerView;
  /** Active environment + its decrypted keys (server-side only, never sent to a page). */
  keys(): { env: Env; liveEnabled: boolean; keyId?: string; secretKey?: string };
}

/**
 * One user's key store. Used by that user's own pages (registerUserBroker) and by the admin's Users page, which may
 * set a user's keys for them (server/main.ts /api/admin/users/<id>/broker) — the same checks apply to both.
 */
export function createUserBrokerStore(d: { safe: SafeStorageShim; userData: string; log?: (line: string) => void }): UserBrokerStore {
  const file = path.join(d.userData, 'broker-accounts.json');
  const log = d.log ?? ((l: string) => console.log(l));

  const read = (): AlpacaAccount => {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { alpaca?: Partial<AlpacaAccount> };
      const a = j.alpaca ?? {};
      const slot = (s: unknown): Slot | undefined => (s && typeof s === 'object' && typeof (s as Slot).keyId === 'string' && typeof (s as Slot).secretKey === 'string' ? (s as Slot) : undefined);
      return { active: a.active === 'live' ? 'live' : 'paper', liveEnabled: a.liveEnabled === true, updatedAt: String(a.updatedAt ?? ''), paper: slot(a.paper), live: slot(a.live) };
    } catch {
      return { active: 'paper', liveEnabled: false, updatedAt: '' };
    }
  };
  const write = (a: AlpacaAccount) => {
    fs.mkdirSync(d.userData, { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ alpaca: { ...a, updatedAt: new Date().toISOString() } }, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  const enc = (s: string) => d.safe.encryptString(s).toString('base64');
  const dec = (s: string | undefined): string | undefined => {
    if (!s) return undefined;
    try {
      return d.safe.decryptString(Buffer.from(s, 'base64'));
    } catch {
      return undefined;
    }
  };
  const hint = (s?: Slot) => {
    const k = dec(s?.keyId);
    return k ? `${k.slice(0, 2)}…${k.slice(-4)}` : undefined;
  };

  const view = (): UserBrokerView => {
    const a = read();
    const cur = a[a.active];
    return {
      broker: 'alpaca',
      environment: a.active,
      liveEnabled: a.liveEnabled,
      hasKeyId: !!cur && !!dec(cur.keyId),
      hasSecretKey: !!cur && !!dec(cur.secretKey),
      paper: { set: !!a.paper, hint: hint(a.paper) },
      live: { set: !!a.live, hint: hint(a.live) },
    };
  };

  /**
   * patch: { paper?: {keyId, secretKey} | null, live?: {keyId, secretKey} | null, active?: 'paper'|'live',
   *          liveEnabled?: boolean, confirm?: 'REAL MONEY' }   (null removes a slot)
   */
  const save = (patch: unknown, by = 'user'): UserBrokerView => {
    const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>;
    const a = read();
    for (const env of ['paper', 'live'] as const) {
      if (!(env in p)) continue;
      const v = p[env];
      if (v === null) {
        delete a[env];
        continue;
      }
      const s = (v && typeof v === 'object' ? v : {}) as { keyId?: unknown; secretKey?: unknown };
      const keyId = String(s.keyId ?? '').trim();
      const secretKey = String(s.secretKey ?? '').trim();
      const why = slotProblem(env, keyId, secretKey);
      if (why) throw new Error(why);
      a[env] = { keyId: enc(keyId), secretKey: enc(secretKey) };
    }
    if (p.liveEnabled === true && !a.liveEnabled) {
      if (p.confirm !== LIVE_CONFIRM) throw new Error(`type ${LIVE_CONFIRM} to allow real-money orders`);
      a.liveEnabled = true;
    } else if (p.liveEnabled === false) a.liveEnabled = false;
    if (p.active === 'paper' || p.active === 'live') a.active = p.active;
    // Real money only with live keys AND the opt-in; otherwise the account falls back to paper.
    if (a.active === 'live' && (!a.liveEnabled || !a.live)) {
      if (p.active === 'live') throw new Error(!a.live ? 'save your real-money (live) keys first' : `allow real-money orders first (type ${LIVE_CONFIRM})`);
      a.active = 'paper';
    }
    write(a);
    log(`[user-broker] alpaca saved by ${by}: active ${a.active}, live ${a.liveEnabled ? 'allowed' : 'off'}, paper keys ${a.paper ? 'set' : 'none'}, live keys ${a.live ? 'set' : 'none'}`);
    return view();
  };

  const keys = () => {
    const a = read();
    const s = a[a.active];
    return { env: a.active, liveEnabled: a.liveEnabled, keyId: dec(s?.keyId), secretKey: dec(s?.secretKey) };
  };
  return { view, save, keys };
}

export function registerUserBroker(d: UserBrokerDeps): UserBrokerStore {
  const store = createUserBrokerStore({ safe: d.safe, userData: d.userData, log: d.log });
  const doFetch: Fetcher = d.fetch ?? ((url, init) => fetch(url, init));
  const log = d.log ?? ((l: string) => console.log(l));
  const onlyAlpaca = (broker: unknown) => {
    if (String(broker) !== 'alpaca') throw new Error('only Alpaca can be traded with your own account in the web version');
  };

  d.ipc.handle('user-broker-settings', (_e, broker) => {
    onlyAlpaca(broker);
    return store.view();
  });
  d.ipc.handle('user-broker-save', (_e, broker, patch) => {
    onlyAlpaca(broker);
    return store.save(patch);
  });

  d.ipc.handle('user-broker-request', async (_e, broker, r) => {
    onlyAlpaca(broker);
    const k = store.keys();
    const env = k.env;
    if (env === 'live' && !k.liveEnabled) return { status: 0, body: `real-money orders are not allowed on your account (type ${LIVE_CONFIRM} in Trade → Your Alpaca account)` };
    const keys = { keyId: k.keyId, secretKey: k.secretKey };
    let spec: ReturnType<BuildRequest>;
    try {
      spec = d.buildRequest(r && typeof r === 'object' ? r : {}, { fields: { environment: env }, secret: (n) => (n === 'keyId' ? keys.keyId : n === 'secretKey' ? keys.secretKey : undefined) });
    } catch (e) {
      return { status: 0, body: String((e as Error)?.message ?? e) };
    }
    let host = '';
    try {
      host = new URL(spec.url).hostname;
    } catch {
      /* refused below */
    }
    if (host !== ALPACA_HOSTS[env]) return { status: 0, body: 'refused: not the Alpaca host of your active account' };
    if (spec.method !== 'GET') log(`[user-broker] alpaca ${env} ${spec.method} ${new URL(spec.url).pathname}`);
    try {
      const res = await doFetch(spec.url, { method: spec.method, headers: { 'User-Agent': 'TradeMax', ...spec.headers }, body: spec.body, signal: AbortSignal.timeout(20_000) });
      const body = await res.text();
      return { status: res.status, body: body.length > 10_000_000 ? body.slice(0, 10_000_000) : body };
    } catch (e) {
      const c = (e as { cause?: { code?: string } })?.cause?.code;
      return { status: 0, body: c ?? ((e as Error)?.name === 'TimeoutError' ? 'timeout' : 'network error') };
    }
  });

  return store;
}
