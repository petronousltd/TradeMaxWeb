/**
 * Web build: the app keeps its settings, layouts, drawings, alerts, scripts and notification rules in localStorage,
 * exactly as in the desktop app. Here they are also mirrored to the TradeMax server (server/state.ts), so
 *  - the server's 24/7 alert engine (a headless copy of this app, server/worker.ts) runs with the same alerts, and
 *  - another browser / device signed in to the same server opens with the same workspace.
 * Pull once before the app starts; then every change made in this tab is pushed (last writer wins per key).
 * The alert engine's own page only reads (it never pushes).
 */

/** Storage methods before startPush hooks them (remote changes are written with these: no echo back). */
const ORIG = typeof Storage === 'undefined' ? undefined : { set: Storage.prototype.setItem, remove: Storage.prototype.removeItem };
/** Keys this page changed recently: a server broadcast never overwrites a local edit still on its way. */
const touched = new Map<string, number>();
export const LOCAL_WINS_MS = 5_000;

/**
 * Changes another page / device made (the server's broadcast after a PUT): written to this page's storage, then
 * `trademax:state` tells the app which keys changed (scanners re-read their settings). Returns the changed keys.
 */
export function applyRemoteState(storage: Storage, p: { set?: Record<string, string>; del?: string[] }, now = Date.now(), dispatch: (keys: string[]) => void = defaultDispatch): string[] {
  const changed: string[] = [];
  const fresh = (k: string) => now - (touched.get(k) ?? -Infinity) < LOCAL_WINS_MS;
  for (const [k, v] of Object.entries(p.set ?? {})) {
    if (!syncable(k) || fresh(k) || storage.getItem(k) === v) continue;
    try {
      (ORIG?.set ?? storage.setItem).call(storage, k, v);
      changed.push(k);
    } catch {
      /* quota */
    }
  }
  for (const k of p.del ?? []) {
    if (!syncable(k) || fresh(k) || storage.getItem(k) === null) continue;
    (ORIG?.remove ?? storage.removeItem).call(storage, k);
    changed.push(k);
  }
  if (changed.length) dispatch(changed);
  return changed;
}
function defaultDispatch(keys: string[]): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('trademax:state', { detail: { keys } }));
}

/** Never mirrored: trading keys (Hyperliquid trade key, hot wallets), live-trading locks / limits / audit and the desktop auto-trade engine (not part of the web build). */
export const SYNC_EXCLUDE: RegExp[] = [/^trademax\.live\./, /^trademax\.autotrade/, /^trademax\.web\./, /^trademax\.coin\.hot/, /^trademax\.perps\.(trade|audit)\b/];
export const syncable = (key: string): boolean => !SYNC_EXCLUDE.some((r) => r.test(key));

export interface StateSnapshot {
  rev: number;
  items: Record<string, string>;
  role?: 'tab' | 'worker';
}

/** What a pull does to this browser's storage (exported for tests). */
export function planPull(server: StateSnapshot, local: Record<string, string>): { set: Record<string, string>; del: string[]; upload?: Record<string, string> } {
  const mine = Object.fromEntries(Object.entries(local).filter(([k]) => syncable(k)));
  // A server that has never been written to adopts this browser's workspace.
  if (!server.rev) return { set: {}, del: [], upload: mine };
  const set: Record<string, string> = {};
  for (const [k, v] of Object.entries(server.items)) if (syncable(k) && mine[k] !== v) set[k] = v;
  const del = Object.keys(mine).filter((k) => !(k in server.items));
  return { set, del };
}

export interface SyncDeps {
  storage: Storage;
  fetchFn: typeof fetch;
  base: string;
}

const readAll = (s: Storage): Record<string, string> => {
  const out: Record<string, string> = {};
  for (let i = 0; i < s.length; i++) {
    const k = s.key(i);
    if (k !== null) out[k] = s.getItem(k) ?? '';
  }
  return out;
};

export class AuthRequired extends Error {}

/** Keys changed here that the server may not have yet (page closed / offline): sent before the next pull. */
const UNSENT = 'trademax.web.unsent';
function readUnsent(s: Storage): string[] {
  try {
    const j = JSON.parse(s.getItem(UNSENT) ?? '[]') as unknown;
    return Array.isArray(j) ? j.map(String).filter(syncable) : [];
  } catch {
    return [];
  }
}
const patchOf = (s: Storage, keys: Iterable<string>): { set: Record<string, string>; del: string[] } => {
  const set: Record<string, string> = {};
  const del: string[] = [];
  for (const k of keys) {
    if (!k) continue;
    const v = s.getItem(k);
    if (v === null) del.push(k);
    else set[k] = v;
  }
  return { set, del };
};

const LOCAL_SECRETS = /^trademax\.(perps\.(trade|audit)|coin\.hot)/;
/**
 * Browser-only data (trading keys, unsent edits) belongs to the account that made it: when another account signs in
 * on this browser it is dropped. Also once after the update that made the trade key browser-only, because older
 * versions could copy the admin's trade key into other users' browsers. The whole entry goes: key, arming and limits (they are set again when a key is approved).
 */
export function claimBrowser(storage: Storage, user: string): void {
  const WHO = 'trademax.web.keysOf';
  if (!user || storage.getItem(WHO) === user) return;
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) keys.push(storage.key(i) ?? '');
  for (const k of keys) if (LOCAL_SECRETS.test(k)) storage.removeItem(k);
  storage.removeItem(UNSENT);
  storage.setItem(WHO, user);
}

export async function pullState(d: SyncDeps): Promise<StateSnapshot> {
  const unsent = readUnsent(d.storage);
  let kept = new Set<string>();
  if (unsent.length) {
    const p = patchOf(d.storage, unsent);
    try {
      reportRefused(await putState(d, p.set, p.del));
      d.storage.removeItem(UNSENT);
    } catch {
      kept = new Set(unsent); // still not stored there: this browser's values stay
    }
  }
  const r = await d.fetchFn(`${d.base}api/state`, { credentials: 'same-origin', cache: 'no-store' });
  if (r.status === 401) throw new AuthRequired('sign in');
  if (!r.ok) throw new Error(`state HTTP ${r.status}`);
  const snap = (await r.json()) as StateSnapshot;
  const plan = planPull(snap, readAll(d.storage));
  for (const k of plan.del) if (!kept.has(k)) d.storage.removeItem(k);
  for (const [k, v] of Object.entries(plan.set)) {
    if (kept.has(k)) continue;
    try {
      d.storage.setItem(k, v);
    } catch {
      /* quota: the key keeps this browser's value */
    }
  }
  if (plan.upload && snap.role !== 'worker' && Object.keys(plan.upload).length) reportRefused(await putState(d, plan.upload, []));
  return snap;
}

/** Sends changes; throws when the server did not store them; returns the keys it refused (too large / not mirrored). */
async function putState(d: SyncDeps, set: Record<string, string>, del: string[]): Promise<string[]> {
  const body = JSON.stringify({ set, del });
  const r = await d.fetchFn(`${d.base}api/state`, {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-TradeMax': '1' },
    body,
    keepalive: body.length < 20_000, // small edits still arrive when the page is closing (browsers allow 64 KB in all)
  });
  if (!r.ok) throw new Error(`state HTTP ${r.status}`);
  const j = (await r.json().catch(() => ({}))) as { rejected?: unknown };
  return Array.isArray(j.rejected) ? j.rejected.map(String) : [];
}

/** After a dropped connection: takes over what other devices changed meanwhile (call with nothing unsent here). */
export async function repullState(d: SyncDeps): Promise<string[]> {
  const r = await d.fetchFn(`${d.base}api/state`, { credentials: 'same-origin', cache: 'no-store' });
  if (!r.ok) return [];
  const snap = (await r.json()) as StateSnapshot;
  if (!snap.rev) return [];
  const plan = planPull(snap, readAll(d.storage));
  return applyRemoteState(d.storage, { set: plan.set, del: plan.del });
}

/** Keys the server refused, reported once each (the 24/7 alert engine runs without them). */
const refusedSeen = new Set<string>();
function reportRefused(keys: string[]): void {
  const fresh = keys.filter((k) => !refusedSeen.has(k));
  if (!fresh.length) return;
  for (const k of fresh) refusedSeen.add(k);
  console.warn(`TradeMax server did not store ${fresh.join(', ')} (too large): the server alert engine runs without these changes.`);
}

/**
 * Pushes this tab's localStorage changes to the server, batched. Hooks Storage.prototype for localStorage only.
 * Returns a flush function (also run when the page is hidden); it resolves true when nothing is left to send.
 */
export function startPush(d: SyncDeps, periodMs = 1500): (closing?: boolean) => Promise<boolean> {
  const dirty = new Set<string>(readUnsent(d.storage));
  const sending = new Set<string>();
  const proto = Object.getPrototypeOf(d.storage) as Storage;
  const set0 = proto.setItem;
  const rem0 = proto.removeItem;
  const clr0 = proto.clear;
  const target = d.storage;
  proto.setItem = function (this: Storage, k: string, v: string) {
    set0.call(this, k, v);
    if (this === target && syncable(String(k))) {
      dirty.add(String(k));
      touched.set(String(k), Date.now());
    }
  };
  proto.removeItem = function (this: Storage, k: string) {
    rem0.call(this, k);
    if (this === target && syncable(String(k))) {
      dirty.add(String(k));
      touched.set(String(k), Date.now());
    }
  };
  proto.clear = function (this: Storage) {
    if (this === target) for (let i = 0; i < this.length; i++) dirty.add(this.key(i) ?? '');
    clr0.call(this);
  };
  let busy = false;
  const noteUnsent = () => {
    const keys = [...new Set([...dirty, ...sending])].filter(Boolean);
    try {
      if (keys.length) set0.call(target, UNSENT, JSON.stringify(keys));
      else if (target.getItem(UNSENT) !== null) rem0.call(target, UNSENT);
    } catch {
      /* quota */
    }
  };
  const flush = async (closing = false): Promise<boolean> => {
    if (closing) noteUnsent(); // the answer may never reach this page: the next one sends these first
    if (busy && !closing) return false;
    if (!dirty.size) return !busy;
    busy = true;
    const keys = [...dirty];
    dirty.clear();
    for (const k of keys) sending.add(k);
    const { set, del } = patchOf(target, keys);
    let ok = true;
    try {
      reportRefused(await putState(d, set, del));
    } catch {
      for (const k of keys) dirty.add(k); // offline / server error / signed out: try again next round
      ok = false;
    } finally {
      busy = false;
      for (const k of keys) sending.delete(k);
      noteUnsent();
    }
    return ok && !dirty.size;
  };
  setInterval(() => void flush(), periodMs);
  return flush;
}
