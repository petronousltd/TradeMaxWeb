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

/** Never mirrored: live-trading locks / limits / audit and the desktop auto-trade engine (not part of the web build). */
export const SYNC_EXCLUDE: RegExp[] = [/^trademax\.live\./, /^trademax\.autotrade/, /^trademax\.web\./, /^trademax\.coin\.hot/];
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

export async function pullState(d: SyncDeps): Promise<StateSnapshot> {
  const r = await d.fetchFn(`${d.base}api/state`, { credentials: 'same-origin', cache: 'no-store' });
  if (r.status === 401) throw new AuthRequired('sign in');
  if (!r.ok) throw new Error(`state HTTP ${r.status}`);
  const snap = (await r.json()) as StateSnapshot;
  const plan = planPull(snap, readAll(d.storage));
  for (const k of plan.del) d.storage.removeItem(k);
  for (const [k, v] of Object.entries(plan.set)) {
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
  const r = await d.fetchFn(`${d.base}api/state`, {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-TradeMax': '1' },
    body: JSON.stringify({ set, del }),
  });
  if (!r.ok) throw new Error(`state HTTP ${r.status}`);
  const j = (await r.json().catch(() => ({}))) as { rejected?: unknown };
  return Array.isArray(j.rejected) ? j.rejected.map(String) : [];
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
 * Returns a flush function (also run when the page is hidden).
 */
export function startPush(d: SyncDeps, periodMs = 1500): () => Promise<void> {
  const dirty = new Set<string>();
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
  const flush = async () => {
    if (busy || !dirty.size) return;
    busy = true;
    const keys = [...dirty];
    dirty.clear();
    const set: Record<string, string> = {};
    const del: string[] = [];
    for (const k of keys) {
      if (!k) continue;
      const v = target.getItem(k);
      if (v === null) del.push(k);
      else set[k] = v;
    }
    try {
      reportRefused(await putState(d, set, del));
    } catch {
      for (const k of keys) dirty.add(k); // offline / server error / signed out: try again next round
    } finally {
      busy = false;
    }
  };
  setInterval(() => void flush(), periodMs);
  return flush;
}
