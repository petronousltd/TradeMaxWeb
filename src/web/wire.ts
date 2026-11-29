/**
 * Wire format between the web build and the TradeMax server (one WebSocket per page, see src/web/ipc.ts and
 * server/ipcRouter.ts): JSON, with binary values (Uint8Array / ArrayBuffer / Node Buffer) carried as
 * {"$u8": "<base64>"} so the main-process modules get the bytes they get over Electron IPC.
 * Shared by the browser and the server: no DOM and no Node APIs beyond an optional global Buffer.
 */

/** Page → server. */
export type ClientMsg = { t: 'invoke'; id: number; ch: string; args: unknown[] } | { t: 'send'; ch: string; args: unknown[] };
/** Server → page. */
export type ServerMsg =
  | { t: 'result'; id: number; ok: true; value: unknown }
  | { t: 'result'; id: number; ok: false; error: string }
  | { t: 'event'; ch: string; args: unknown[] }
  | { t: 'hello'; role: string; worker: boolean };

type B64 = { toString(enc: 'base64'): string };
const NodeBuffer = (globalThis as { Buffer?: { from(a: Uint8Array | string, enc?: 'base64'): Uint8Array & B64 } }).Buffer;

export function toB64(u8: Uint8Array): string {
  if (NodeBuffer) return NodeBuffer.from(u8).toString('base64');
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromB64(b64: string): Uint8Array {
  if (NodeBuffer) return NodeBuffer.from(b64, 'base64');
  const s = atob(b64);
  const u8 = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i);
  return u8;
}

export function encode(msg: unknown): string {
  return JSON.stringify(msg, function (this: Record<string, unknown>, key: string, v: unknown) {
    // `this[key]` is the raw value: Node Buffers have already been turned into {type:'Buffer'} by toJSON in `v`.
    const raw = this[key];
    if (raw instanceof Uint8Array) return { $u8: toB64(raw) };
    if (raw instanceof ArrayBuffer) return { $u8: toB64(new Uint8Array(raw)) };
    return v;
  });
}

export function decode<T = unknown>(text: string): T {
  return JSON.parse(text, (_k, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const o = v as Record<string, unknown>;
      if (typeof o.$u8 === 'string' && Object.keys(o).length === 1) return fromB64(o.$u8);
    }
    return v;
  }) as T;
}
