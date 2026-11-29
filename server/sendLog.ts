/**
 * Server send log + retries around the desktop module's `notify-send` (electron/notifyOut.cjs keeps its own 1 s gap,
 * 30 / min / channel cap, host allow-list and token scrubbing). Every Telegram / email / WhatsApp send through this
 * server — from the alert engine or a browser tab — is recorded in `<data>/send-log.jsonl` (newest kept, bounded),
 * and a send that failed for a transient reason (network, rate limit) is retried with back-off before answering.
 */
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
}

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
  delays?: number[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Replaces the registered `notify-send` handler with a logging, retrying one. */
export function wrapNotifySend(ipc: IpcMainShim, log: SendLog, o: WrapOpts = {}): void {
  const inner = ipc.handlers.get('notify-send');
  if (!inner) throw new Error('notify-send is not registered');
  const delays = o.delays ?? [3000, 10_000];
  const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = o.now ?? (() => Date.now());
  const wrapped: Handler = async (event, payload) => {
    const p = (payload ?? {}) as { channel?: string; text?: string; caption?: string; image?: string };
    let r = (await inner(event, payload)) as { ok?: boolean; error?: string; retryable?: boolean };
    let attempts = 1;
    while (r && !r.ok && r.retryable && attempts <= delays.length) {
      await sleep(delays[attempts - 1]);
      attempts++;
      r = (await inner(event, payload)) as typeof r;
    }
    const role = (event as { sender?: { role?: string } })?.sender?.role;
    log.add({
      ts: now(),
      channel: String(p.channel ?? ''),
      ok: !!r?.ok,
      error: r?.ok ? undefined : String(r?.error ?? 'failed'),
      attempts,
      from: role === 'worker' ? 'alert engine' : 'browser',
      image: !!p.image,
      preview: plainPreview(p.caption || p.text),
    });
    return r;
  };
  ipc.handlers.set('notify-send', wrapped);
}
