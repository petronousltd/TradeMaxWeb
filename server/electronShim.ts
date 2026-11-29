/**
 * The parts of Electron the desktop main-process modules (electron/*.cjs) use, for the TradeMax server:
 *  - ipcMain: handle / on registries that server/ipcRouter.ts dispatches WebSocket calls to;
 *  - safeStorage: AES-256-GCM with a key from TRADEMAX_SECRET_KEY or a 0600 key file in the data folder (instead of
 *    the OS keychain), so the modules keep storing credentials encrypted at rest;
 *  - net: Node's fetch (options only Chromium knows are dropped) and DNS lookup;
 *  - app: getPath() under the data folder; the Secure DNS setting switches the server's DNS-over-HTTPS (server/doh.ts).
 * The esbuild bundle (scripts/build-server.mjs) maps `require('electron')` in those modules to this file.
 */
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { setDohServers } from './doh';

export type Handler = (event: unknown, ...args: unknown[]) => unknown;

export interface IpcMainShim {
  handle(channel: string, fn: Handler): void;
  removeHandler(channel: string): void;
  on(channel: string, fn: Handler): void;
  readonly handlers: Map<string, Handler>;
  readonly listeners: Map<string, Handler[]>;
}

export function createIpcMain(): IpcMainShim {
  const handlers = new Map<string, Handler>();
  const listeners = new Map<string, Handler[]>();
  return {
    handlers,
    listeners,
    handle(ch, fn) {
      if (handlers.has(ch)) throw new Error(`Attempted to register a second handler for '${ch}'`);
      handlers.set(ch, fn);
    },
    removeHandler(ch) {
      handlers.delete(ch);
    },
    on(ch, fn) {
      const l = listeners.get(ch) ?? [];
      l.push(fn);
      listeners.set(ch, l);
    },
  };
}

export interface SafeStorageShim {
  isEncryptionAvailable(): boolean;
  encryptString(s: string): Buffer;
  decryptString(b: Buffer): string;
}

/** Key: 32 bytes from TRADEMAX_SECRET_KEY (64 hex chars, or any passphrase → SHA-256) or `<dataDir>/.secret-key`. */
export function loadSecretKey(dataDir: string, env: NodeJS.ProcessEnv = process.env): Buffer {
  const fromEnv = env.TRADEMAX_SECRET_KEY || (env.TRADEMAX_SECRET_KEY_FILE ? fs.readFileSync(env.TRADEMAX_SECRET_KEY_FILE, 'utf8').trim() : '');
  if (fromEnv) return /^[0-9a-f]{64}$/i.test(fromEnv) ? Buffer.from(fromEnv, 'hex') : crypto.createHash('sha256').update(fromEnv).digest();
  const file = path.join(dataDir, '.secret-key');
  try {
    const k = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
    if (k.length === 32) return k;
  } catch {
    /* first start */
  }
  const k = crypto.randomBytes(32);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(file, k.toString('hex'), { mode: 0o600 });
  return k;
}

const MAGIC = Buffer.from('TMS1');
export function createSafeStorage(key: Buffer): SafeStorageShim {
  if (key.length !== 32) throw new Error('secret key must be 32 bytes');
  return {
    isEncryptionAvailable: () => true,
    encryptString(s) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([c.update(String(s), 'utf8'), c.final()]);
      return Buffer.concat([MAGIC, iv, c.getAuthTag(), body]);
    },
    decryptString(b) {
      const buf = Buffer.from(b);
      if (buf.length < 32 || !buf.subarray(0, 4).equals(MAGIC)) throw new Error('not encrypted by this server');
      const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(4, 16));
      d.setAuthTag(buf.subarray(16, 32));
      return Buffer.concat([d.update(buf.subarray(32)), d.final()]).toString('utf8');
    },
  };
}

/** electron.net: fetch without the Chromium-only options Node's fetch rejects or ignores. */
export const net = {
  fetch(url: string | URL, init: RequestInit & Record<string, unknown> = {}): Promise<Response> {
    const { cache: _c, credentials: _cr, ...rest } = init;
    // Node says only "fetch failed": add the cause (ENOTFOUND …) so callers can tell a DNS failure, as with Chromium.
    return fetch(url, rest as RequestInit).catch((e: Error & { cause?: { code?: string; message?: string } }) => {
      const why = e?.cause?.code || e?.cause?.message;
      throw why && e?.message === 'fetch failed' ? Object.assign(new Error(`fetch failed: ${why}`), { cause: e.cause }) : e;
    });
  },
  async resolveHost(host: string): Promise<{ endpoints: Array<{ address: string; family: 'ipv4' | 'ipv6' }> }> {
    const all = await dns.promises.lookup(host, { all: true });
    return { endpoints: all.map((a) => ({ address: a.address, family: a.family === 6 ? 'ipv6' : 'ipv4' })) };
  },
};

let dataRoot = path.resolve(process.env.TRADEMAX_DATA_DIR || './data');
export function setDataDir(dir: string): void {
  dataRoot = path.resolve(dir);
}

export const app = {
  isPackaged: true,
  getVersion: () => process.env.npm_package_version || 'web',
  getPath(name: string): string {
    const p = name === 'userData' ? path.join(dataRoot, 'userData') : name === 'documents' ? path.join(dataRoot, 'documents') : name === 'temp' ? path.join(dataRoot, 'tmp') : path.join(dataRoot, name);
    fs.mkdirSync(p, { recursive: true });
    return p;
  },
  /** Tools → Network → Secure DNS (electron/secureDns.cjs): DNS-over-HTTPS for the server's connections (server/doh.ts). */
  configureHostResolver(o?: { secureDnsMode?: string; secureDnsServers?: string[] }): void {
    setDohServers(o?.secureDnsMode === 'secure' ? o.secureDnsServers : undefined);
  },
  on(): void {},
  whenReady: () => Promise.resolve(),
};

let sharedSafe: SafeStorageShim | undefined;
/** The modules that `require('electron').safeStorage` directly get the server's instance (set at start). */
export function setSafeStorage(s: SafeStorageShim): void {
  sharedSafe = s;
}
export const safeStorage: SafeStorageShim = {
  isEncryptionAvailable: () => !!sharedSafe,
  encryptString: (s) => sharedSafe!.encryptString(s),
  decryptString: (b) => sharedSafe!.decryptString(b),
};

export const shell = {
  openExternal: async () => false,
  openPath: async () => 'not available on the server',
};
