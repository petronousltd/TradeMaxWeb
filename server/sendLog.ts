/**
 * Server send log around the desktop module's `notify-send` (electron/notifyOut.cjs keeps its own 1 s gap,
 * 30 / min / channel cap, host allow-list and token scrubbing). Every Telegram / email / WhatsApp send through this
 * server — from the alert engine or a browser tab — is recorded in `<data>/send-log.jsonl` (newest kept, bounded),
 * and nothing is resent here: the app's outbox already retries once, as in the desktop app, and resending a Telegram
 * alert whose photo went out but whose text failed would repeat the photo.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Handler, IpcMainShim } from './electronShim';

export interface SendRecord {
  ts: number;
  channel: string;
  ok: boolean;
  error?: string;
  attempts: number;
  /** Who asked: the server's alert engine or a browser tab. */
  from: string;
  image: boolean;
  /** First words of the message (plain text). */
  preview: string;
  /** Hash of the alert's stable key (automatic alerts): the server's memory of what it has sent. */
  key?: string;
  /** Not sent: the same alert was already delivered on this channel within DEDUPE_MS. */
  duplicate?: boolean;
}

/** How long the server remembers a delivered alert: the same alert on the same channel is not sent again meanwhile. */
export const DEDUPE_MS = 12 * 3600_000;
export const keyHash = (channel: string, key: string): string => crypto.createHash('sha256').update(`${channel}|${key}`).digest('base64url').slice(0, 22);

export class SendLog {
  private items: SendRecord[] = [];
  private appended = 0;

  constructor(
    private readonly file: string,
    private readonly max = 2000,
  ) {
    try {
      this.items = fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as SendRecord)
        .slice(-max);
    } catch {
      /* first start */
    }
  }

  add(r: SendRecord): void {
    this.items.push(r);
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // Append; rewrite the file now and then so it stays bounded.
      if (++this.appended >= 200) {
        this.appended = 0;
        fs.writeFileSync(this.file, this.items.map((x) => JSON.stringify(x)).join('\n') + '\n', { mode: 0o600 });
      } else fs.appendFileSync(this.file, JSON.stringify(r) + '\n', { mode: 0o600 });
    } catch (e) {
      console.error('send log:', e instanceof Error ? e.message : e);
    }
  }

  /** Delivered alerts by key hash → time (rebuilt from the log at start; not limited by the log's size). */
  private readonly delivered = new Map<string, number>();
  /** Alerts being sent right now (a second copy arriving meanwhile is a duplicate). */
  private readonly inFlight = new Set<string>();

  /** When this alert was last delivered on this channel (survives restarts: rebuilt from the log). */
  lastDelivered(hash: string): number | undefined {
    if (!this.delivered.size) for (const r of this.items) if (r.key && r.ok && !r.duplicate) this.delivered.set(r.key, Math.max(r.ts, this.delivered.get(r.key) ?? 0));
    return this.delivered.get(hash);
  }
  /** Claims `hash` for one send; false = it is being sent already. */
  reserve(hash: string): boolean {
    if (this.inFlight.has(hash)) return false;
    this.inFlight.add(hash);
    return true;
  }
  release(hash: string, delivered: boolean, at: number): void {
    this.inFlight.delete(hash);
    if (!delivered) return;
    this.delivered.set(hash, at);
    if (this.delivered.size > 20_000) for (const [k, t] of this.delivered) if (at - t > DEDUPE_MS) this.delivered.delete(k);
  }

  /** Newest first. */
  list(limit = 200): SendRecord[] {
    return this.items.slice(-Math.max(1, Math.min(limit, this.max))).reverse();
  }
}

export const plainPreview = (s: unknown, n = 140): string =>
  String(s ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&[a-z]+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n);

export interface WrapOpts {
  now?: () => number;
}

/** Replaces the registered `notify-send` handler with a logging one. */
export function wrapNotifySend(ipc: IpcMainShim, log: SendLog, o: WrapOpts = {}): void {
  const inner = ipc.handlers.get('notify-send');
  if (!inner) throw new Error('notify-send is not registered');
  const now = o.now ?? (() => Date.now());
  const wrapped: Handler = async (event, payload) => {
    const p = (payload ?? {}) as { channel?: string; text?: string; caption?: string; image?: string; key?: unknown };
    const role = (event as { sender?: { role?: string } })?.sender?.role;
    const hash = typeof p.key === 'string' && p.key ? keyHash(String(p.channel ?? ''), p.key.slice(0, 500)) : undefined;
    const base = { channel: String(p.channel ?? ''), from: role === 'worker' ? 'alert engine' : 'browser', image: !!p.image, preview: plainPreview(p.caption || p.text), key: hash };
    // An automatic alert this server already delivered (any page, before any restart): never sent twice.
    if (hash) {
      const at = log.lastDelivered(hash);
      // Repeats are refused (and shown in the Log once per alert, not once per repeat).
      if ((at !== undefined && now() - at < DEDUPE_MS) || !log.reserve(hash)) {
        if (!log.list(1).some((x) => x.key === hash && x.duplicate)) log.add({ ts: now(), ok: true, attempts: 0, duplicate: true, ...base });
        return { ok: true, duplicate: true };
      }
    }
    let r: { ok?: boolean; error?: string; retryable?: boolean };
    try {
      r = (await inner(event, payload)) as typeof r;
    } finally {
      if (hash) log.release(hash, false, now());
    }
    if (hash && r?.ok) log.release(hash, true, now());
    const attempts = 1;
    log.add({
      ts: now(),
      channel: String(p.channel ?? ''),
      ok: !!r?.ok,
      error: r?.ok ? undefined : String(r?.error ?? 'failed'),
      attempts,
      from: base.from,
      image: base.image,
      preview: base.preview,
      key: hash,
    });
    return r;
  };
  ipc.handlers.set('notify-send', wrapped);
}
