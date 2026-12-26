/**
 * The admin's user list (Users page): who may sign in, who is an admin, and what each user may use.
 * Stored in <data>/users.json. Works together with the server settings (TRADEMAX_ALLOWED_USERS / TRADEMAX_ADMIN_USERS):
 * a user is allowed when either lists them, and a disabled entry here locks the account out even if the settings
 * list it. Rights are enforced by the server (refused calls), not only hidden in the page.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AccessConfig } from './workspaces';

export const RIGHTS = {
  alerts: '24/7 alerts on the server',
  notify: 'Send alerts to Telegram / WhatsApp / e-mail',
  ai: 'AI tools (Kumo AI)',
  premiumFeeds: 'Keyed data feeds (Finnhub, Alpaca, data vendors)',
  reports: 'PDF reports',
  trading: 'Trade with their own Alpaca account (paper / real money)',
} as const;
export type Right = keyof typeof RIGHTS;
export type Rights = Record<Right, boolean>;
export const RIGHT_KEYS = Object.keys(RIGHTS) as Right[];
export const ALL_RIGHTS: Rights = { alerts: true, notify: true, ai: true, premiumFeeds: true, reports: true, trading: true };

/** Which desktop channels each right covers (a user without the right gets a refusal). */
export const RIGHT_CHANNELS: Record<Right, string[]> = {
  alerts: [],
  notify: ['notify-send', 'notify-status'],
  ai: ['ai-kumo', 'ai-forecast', 'ai-models'],
  premiumFeeds: ['secret-get', 'vendor-open', 'vendor-request', 'vendor-broker-request', 'vendor-write'],
  reports: ['report-pdf'],
  trading: ['user-broker-save', 'user-broker-request'],
};

export type Role = 'admin' | 'member';
export interface UserEntry {
  /** Keycloak username or e-mail, lower-case. */
  id: string;
  role: Role;
  enabled: boolean;
  rights: Rights;
  note: string;
  createdAt: string;
  updatedAt: string;
}

const ID_RE = /^[a-z0-9][a-z0-9._@+-]{1,119}$/;

export function cleanId(raw: unknown): string | undefined {
  const s = String(raw ?? '')
    .trim()
    .toLowerCase();
  return ID_RE.test(s) && !s.includes('..') ? s : undefined;
}

export function cleanRights(raw: unknown, base: Rights = ALL_RIGHTS): Rights {
  const out = { ...base };
  if (raw && typeof raw === 'object') for (const k of RIGHT_KEYS) if (typeof (raw as Record<string, unknown>)[k] === 'boolean') out[k] = (raw as Record<string, boolean>)[k];
  return out;
}

export class UserRegistry {
  private users = new Map<string, UserEntry>();

  constructor(
    private readonly file: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { users?: unknown };
      for (const raw of Array.isArray(j.users) ? j.users : []) {
        const r = raw as Partial<UserEntry>;
        const id = cleanId(r.id);
        if (!id) continue;
        this.users.set(id, {
          id,
          role: r.role === 'admin' ? 'admin' : 'member',
          enabled: r.enabled !== false,
          rights: cleanRights(r.rights),
          note: String(r.note ?? '').slice(0, 200),
          createdAt: String(r.createdAt ?? ''),
          updatedAt: String(r.updatedAt ?? ''),
        });
      }
    } catch {
      /* none yet */
    }
  }

  list(): UserEntry[] {
    return [...this.users.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  get(id: string): UserEntry | undefined {
    return this.users.get(id.toLowerCase());
  }

  /** The entry for a signed-in user (by username, then e-mail). */
  find(u: { username: string; email?: string }): UserEntry | undefined {
    return this.get(u.username) ?? (u.email ? this.get(u.email) : undefined);
  }

  /** Creates or replaces an entry; returns why not, or the entry. */
  upsert(input: { id: unknown; role?: unknown; enabled?: unknown; rights?: unknown; note?: unknown }, create: boolean): UserEntry | string {
    const id = cleanId(input.id);
    if (!id) return 'Enter the Keycloak username or e-mail (letters, digits, . _ @ + -).';
    const had = this.users.get(id);
    if (create && had) return 'That user is already on the list.';
    if (!create && !had) return 'No such user.';
    const t = this.now().toISOString();
    const e: UserEntry = {
      id,
      role: input.role === undefined ? (had?.role ?? 'member') : input.role === 'admin' ? 'admin' : 'member',
      enabled: input.enabled === undefined ? (had?.enabled ?? true) : input.enabled !== false,
      rights: cleanRights(input.rights, had?.rights ?? ALL_RIGHTS),
      note: input.note === undefined ? (had?.note ?? '') : String(input.note).replace(/[\u0000-\u001f]/g, ' ').slice(0, 200),
      createdAt: had?.createdAt || t,
      updatedAt: t,
    };
    this.users.set(id, e);
    this.save();
    return e;
  }

  remove(id: string): boolean {
    const ok = this.users.delete(id.toLowerCase());
    if (ok) this.save();
    return ok;
  }

  /**
   * The server settings plus this list: who may sign in. The settings' admins keep their meaning (the first one owns
   * the admin workspace); admins added here are extra admins (isListedAdmin), never the workspace owner.
   */
  access(env: AccessConfig): AccessConfig & { disabled: string[] } {
    const disabled = this.list()
      .filter((u) => !u.enabled)
      .map((u) => u.id);
    const on = this.list().filter((u) => u.enabled).map((u) => u.id);
    return {
      allowed: [...new Set([...env.allowed, ...on])].filter((i) => !disabled.includes(i)),
      admins: env.admins.filter((i) => !disabled.includes(i)),
      disabled,
    };
  }

  /** An admin added on the Users page. */
  isListedAdmin(u: { username: string; email?: string }): boolean {
    const e = this.find(u);
    return !!e && e.enabled && e.role === 'admin';
  }

  /** What a user may use (no entry: everything). */
  rightsOf(u: { username: string; email?: string }): Rights {
    return this.find(u)?.rights ?? ALL_RIGHTS;
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ users: this.list() }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

/** The right that refuses this channel for these rights, or undefined. */
export function refusedByRights(ch: string, rights: Rights, args: readonly unknown[] = []): Right | undefined {
  // Options data: Cboe and Yahoo are public, every other source uses the admin's own keys.
  if (ch === 'options-feed' && !rights.premiumFeeds && !['cboe', 'yahoo'].includes(String(args[0]))) return 'premiumFeeds';
  for (const k of RIGHT_KEYS) if (!rights[k] && RIGHT_CHANNELS[k].includes(ch)) return k;
  return undefined;
}
