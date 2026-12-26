/**
 * The workspace mirror (src/web/stateSync.ts): the app's localStorage keys on the server, in `<data>/state.json`.
 * Written atomically (temp file + rename), debounced. Bounded: per key and in total.
 */
import fs from 'node:fs';
import path from 'node:path';
import { syncable } from '../src/web/stateSync';

export interface StatePatch {
  set?: Record<string, unknown>;
  del?: unknown[];
}

export const MAX_KEY_BYTES = 8 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
/** Keys that are object machinery, never a workspace key (refused even though the map has no prototype). */
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

export class StateStore {
  rev = 0;
  /** Prototype-less: a client key such as "__proto__" or "constructor" is never an inherited property. */
  items: Record<string, string> = Object.create(null);
  private total = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly listeners = new Set<(keys: string[], from?: number) => void>();

  constructor(
    private readonly file: string,
    private readonly delayMs = 1000,
  ) {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { rev?: number; items?: Record<string, string> };
      this.rev = Number(j.rev) || 0;
      let purged = false;
      if (j.items && typeof j.items === 'object')
        for (const [k, v] of Object.entries(j.items)) {
          // Stored before the key was excluded (e.g. a trading key): it leaves the file at once, not at the next change.
          if (!syncable(k)) purged = true;
          else if (typeof v === 'string' && !RESERVED_KEYS.has(k)) this.items[k] = v;
        }
      if (purged) this.schedule();
    } catch {
      /* first start */
    }
    this.total = Object.entries(this.items).reduce((n, [k, v]) => n + k.length + v.length, 0);
  }

  snapshot(): { rev: number; items: Record<string, string> } {
    return { rev: this.rev, items: this.items };
  }

  /** Applies a page's changes; returns the keys that were refused (too large / not mirrored). */
  apply(p: StatePatch, from?: number): { rev: number; rejected: string[] } {
    const rejected: string[] = [];
    const changed: string[] = [];
    for (const k of Array.isArray(p.del) ? p.del : []) {
      const key = String(k);
      if (has(this.items, key)) {
        this.total -= key.length + this.items[key].length;
        delete this.items[key];
        changed.push(key);
      }
    }
    for (const [key, raw] of Object.entries(p.set && typeof p.set === 'object' ? p.set : {})) {
      const v = typeof raw === 'string' ? raw : String(raw);
      if (RESERVED_KEYS.has(key) || !syncable(key) || key.length > 512 || v.length > MAX_KEY_BYTES) {
        rejected.push(key);
        continue;
      }
      const old = has(this.items, key) ? this.items[key] : undefined;
      if (old === v) continue;
      const next = this.total - (old === undefined ? 0 : key.length + old.length) + key.length + v.length;
      if (next > MAX_TOTAL_BYTES) {
        rejected.push(key);
        continue;
      }
      this.items[key] = v;
      this.total = next;
      changed.push(key);
    }
    if (changed.length || !this.rev) {
      this.rev++;
      this.schedule();
      if (changed.length) for (const l of this.listeners) l(changed, from);
    }
    return { rev: this.rev, rejected };
  }

  onChange(cb: (keys: string[], from?: number) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private gone = false;
  /** The workspace is deleted: nothing is written any more. */
  dispose(): void {
    this.gone = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(): void {
    if (this.timer || this.gone) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, this.delayMs);
  }

  flush(): void {
    if (this.gone) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ rev: this.rev, items: this.items }), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
