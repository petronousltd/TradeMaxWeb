/**
 * Candle history saved on this device (IndexedDB, browser storage; nothing is uploaded): one row per symbol ×
 * timeframe holding the cached run as packed numbers, so after a reload the chart's months of history come back from
 * disk and only the candles since the last save are fetched (the delta). Used by the Weltrade history cache
 * (src/feeds/weltrade.ts). Rows used least recently are dropped beyond MAX_ROWS. Swappable for tests (setCandleDisk).
 */
export interface StoredBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}
export interface StoredRun {
  bars: StoredBar[];
  /** No older history exists before this time (the venue returned nothing). */
  floor?: number;
  /** When the run's newest end was last refreshed (ms). */
  at: number;
  /** The run is complete from this time (its first candle can be later: a weekend). */
  from?: number;
}
/** What the cache needs from storage (IndexedDB in the app; a Map in tests). */
export interface CandleDisk {
  get(key: string): Promise<StoredRun | undefined>;
  put(key: string, run: StoredRun): Promise<void>;
}

/** Rows kept (each ≤ MAX_STORED_BARS candles: 3 months of 1 m candles ≈ 4 MB). */
export const MAX_ROWS = 60;
export const MAX_STORED_BARS = 140_000;
/** A run is written this long after its last change (paging back 3 months changes it many times in a row). */
export const SAVE_DELAY_MS = 3000;

const DB = 'trademax-candles';
const STORE = 'runs';
interface Row {
  key: string;
  /** t, o, h, l, c per candle. */
  data: ArrayBuffer;
  floor?: number;
  from?: number;
  at: number;
  /** Last read or write (for dropping the least recently used rows). */
  used: number;
}

let dbP: Promise<IDBDatabase> | undefined;
function db(): Promise<IDBDatabase> {
  dbP ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains(STORE)) d.createObjectStore(STORE, { keyPath: 'key' }).createIndex('used', 'used');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  dbP.catch(() => (dbP = undefined));
  return dbP;
}
const reqP = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
const txDone = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });

export function packBars(bars: readonly StoredBar[]): ArrayBuffer {
  const a = new Float64Array(bars.length * 5);
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    a[i * 5] = b.t;
    a[i * 5 + 1] = b.o;
    a[i * 5 + 2] = b.h;
    a[i * 5 + 3] = b.l;
    a[i * 5 + 4] = b.c;
  }
  return a.buffer;
}
export function unpackBars(buf: ArrayBuffer): StoredBar[] {
  const a = new Float64Array(buf);
  const out: StoredBar[] = new Array(Math.floor(a.length / 5));
  for (let i = 0; i < out.length; i++) out[i] = { t: a[i * 5], o: a[i * 5 + 1], h: a[i * 5 + 2], l: a[i * 5 + 3], c: a[i * 5 + 4] };
  return out;
}

const idbDisk: CandleDisk = {
  async get(key) {
    const d = await db();
    const tx = d.transaction(STORE, 'readwrite');
    const s = tx.objectStore(STORE);
    const row = (await reqP(s.get(key))) as Row | undefined;
    if (!row) return undefined;
    s.put({ ...row, used: Date.now() } satisfies Row);
    return { bars: unpackBars(row.data), floor: row.floor, from: row.from, at: row.at };
  },
  async put(key, run) {
    const d = await db();
    const tx = d.transaction(STORE, 'readwrite');
    const s = tx.objectStore(STORE);
    s.put({ key, data: packBars(run.bars.slice(-MAX_STORED_BARS)), floor: run.floor, from: run.from, at: run.at, used: Date.now() } satisfies Row);
    // Least recently used rows beyond MAX_ROWS go.
    const keys = (await reqP(s.index('used').getAllKeys())) as string[];
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_ROWS))) if (k !== key) s.delete(k);
    await txDone(tx);
  },
};

let disk: CandleDisk | undefined = typeof indexedDB !== 'undefined' ? idbDisk : undefined;
/** Tests: use another storage (undefined = none). */
export function setCandleDisk(d: CandleDisk | undefined): void {
  disk = d;
  timers.forEach((t) => clearTimeout(t));
  timers.clear();
}

/** The saved run, or undefined (no storage, nothing saved, or storage failed). */
export async function loadCandles(key: string): Promise<StoredRun | undefined> {
  if (!disk) return undefined;
  try {
    return await disk.get(key);
  } catch {
    return undefined;
  }
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** Save the run SAVE_DELAY_MS after its last change (`now` = write at once). `get` reads the run when it is written. */
export function saveCandlesSoon(key: string, get: () => StoredRun | undefined, now = false): Promise<void> | void {
  if (!disk) return;
  const d = disk;
  const write = async () => {
    timers.delete(key);
    const run = get();
    if (!run?.bars.length) return;
    try {
      await d.put(key, run);
    } catch {
      // Storage full or unavailable: the cache still works from memory.
    }
  };
  const t = timers.get(key);
  if (t) clearTimeout(t);
  if (now) return write();
  timers.set(key, setTimeout(() => void write(), SAVE_DELAY_MS));
}
