/**
 * One workspace per signed-in user on the web server, with the admin's settings as everyone's defaults.
 *
 *  - The admin's workspace is the server's original one (<data>/state.json, <data>/userData): nothing moves on upgrade.
 *    The admin also sets up the market-data feeds (API keys, data-vendor connections) for everybody.
 *  - Every other user creates their workspace on first sign-in: <data>/users/<id>/ with their own mirrored settings,
 *    notification channels, AI key, recordings, send log and alert engine.
 *  - A user's settings view = the admin's settings, overlaid with what that user changed (LayeredState). A user's
 *    change only touches their own layer. Look, layout and market-data setup (FOLLOW_ADMIN_KEYS) keep following the
 *    admin where the user has not changed them; indicator and strategy settings are copied from the admin once, when
 *    the workspace first opens, and after that only the user's own changes apply.
 *  - Personal data (alerts, drawings, journal, notification rules, IDE scripts, paper trades…) is never inherited:
 *    the admin's alerts must not fire into other people's channels, and nobody sees another user's journal.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StateStore, type StatePatch } from './state';

/** Keys that are a user's own data, never taken from the admin's workspace. */
export const PERSONAL_KEYS: RegExp[] = [
  /^trademax\.alerts/,
  /^trademax\.drawalerts/,
  /^trademax\.drawings\.(?!templates|prefs|defaults)/,
  /^trademax\.journal/,
  /^trademax\.coin\./, // Coin tab: watchlist, paper wallet, real-trade positions and rules, journal (per user)
  /^trademax\.notifyOut/,
  /^trademax\.setups\.(history|notify|muted|watchlist|prop)/,
  /^trademax\.paperLedger/,
  /^trademax\.simTrades/,
  /^trademax\.stats\.log/,
  /^trademax\.report\.saved/,
  /^trademax\.ide\./,
  /^trademax\.ruleStrategies/,
  /^trademax\.liveStrategy/,
  /^trademax\.tvWebhook/,
  /^trademax\.firstRun/,
  /^trademax\.lessons/,
  /^trademax\.news\.archive/,
  /^trademax\.replay\.raw/,
  /^trademax\.bookrec/,
  /^trademax\.diskRec/,
  /^trademax\.propCalc\.v1$/,
  /^trademax\.tradeCalc\.v1$/,
  /^trademax\.kumoPlan/,
  /^trademax\.quant\.forwardSince/,
  /^trademax\.bridgeHello/,
  /^trademax\.mt5\./,
  // Broker keys (they can trade and read the account) and the user's own trading records.
  /^trademax\.alpaca(Key|Secret)$/,
  /^trademax\.finnhubKey$/, // the server connects with it for everyone (server/finnhub.ts)
  /^trademax\.perps\./,
  /^trademax\.options\.(pos|pdfplans)\./,
  /^trademax\.brokerHedge/,
  /^trademax\.vestPass/,
];
/** Personal keys that earlier versions copied from the admin into every new workspace (see dropCopiedOnce). */
const ONCE_COPIED = /^trademax\.(alpaca(Key|Secret)$|perps\.|options\.(pos|pdfplans)\.|brokerHedge|vestPass)/;
/** Never kept in a member's workspace (an earlier version copied the admin's key there). */
const NOT_FOR_MEMBERS = /^trademax\.finnhubKey$/;
export const inheritable = (key: string): boolean => !PERSONAL_KEYS.some((r) => r.test(key));

/**
 * Settings that keep following the admin after a user's workspace exists: the app's look and layout and the market
 * data setup. Every other inherited key is an indicator, strategy, scanner or tool setting: a user gets the admin's
 * value once (when their workspace first opens) and from then on only their own changes count, so the admin tuning
 * an indicator or strategy never changes it under someone else.
 */
export const FOLLOW_ADMIN_KEYS: RegExp[] = [
  /^trademax\.(layout|panes|views|theme|sideLayout|siPane|sectionWin|miniScreens|infoDock|drawDock|workspaces)\b/,
  /^trademax\.ribbon/,
  /^trademax\.chart(Density|Display|Engine)\b/,
  /^trademax\.heatmap\b/,
  /^trademax\.scanShow\./,
  /^trademax\.drawings\.(templates|prefs|defaults)/,
  /^trademax\.(symbols|recentFeeds|savedConnections|autoConnect|weltrade|dexpool|news|webcam|web)\./,
  /^trademax\.(recentFeeds|savedConnections|autoConnect)\b/,
  /^trademax\.tour\./,
];
export const followsAdmin = (key: string): boolean => FOLLOW_ADMIN_KEYS.some((r) => r.test(key));

/** A safe folder name for a user (their Keycloak username, lower-cased; anything odd is hashed). */
export function userKey(username: string): string {
  const u = username.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._@-]{0,63}$/.test(u) && !u.includes('..') ? u : `u-${crypto.createHash('sha256').update(u).digest('hex').slice(0, 24)}`;
}

export interface WorkspaceState {
  readonly rev: number;
  snapshot(): { rev: number; items: Record<string, string> };
  apply(p: StatePatch, from?: number): { rev: number; rejected: string[] };
  onChange(cb: (keys: string[], from?: number) => void): () => void;
  get(k: string): string | undefined;
  flush(): void;
  /** Stops saving (the workspace is being deleted). */
  dispose(): void;
}

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** A user's settings: the admin's (base) overlaid with their own changes; deletions of inherited keys are remembered. */
export class LayeredState implements WorkspaceState {
  private readonly removed = new Set<string>();
  private readonly listeners = new Set<(keys: string[], from?: number) => void>();

  constructor(
    readonly own: StateStore,
    private readonly base: StateStore,
    private readonly removedFile: string,
  ) {
    try {
      const j = JSON.parse(fs.readFileSync(removedFile, 'utf8')) as unknown;
      if (Array.isArray(j)) for (const k of j) if (typeof k === 'string') this.removed.add(k);
    } catch {
      /* none yet */
    }
    this.copyOwnSettingsOnce();
    this.dropCopiedOnce();
    const shared = Object.keys(this.own.items).filter((k) => NOT_FOR_MEMBERS.test(k));
    if (shared.length) this.own.apply({ del: shared });
    own.onChange((keys, from) => this.emit(keys, from));
    // An admin change reaches this user only where they still use the admin's value.
    base.onChange((keys) => {
      const mine = keys.filter((k) => this.inherits(k));
      if (mine.length) this.emit(mine);
    });
  }

  get rev(): number {
    return this.own.rev + this.base.rev;
  }

  /** True when this key's value comes from the admin's workspace (only look, layout and data setup do, live). */
  private inherits(k: string): boolean {
    return inheritable(k) && followsAdmin(k) && !has(this.own.items, k) && !this.removed.has(k);
  }

  /**
   * Indicator and strategy settings: the admin's values at this moment become the user's own, once per workspace
   * (marker file next to removed.json), so later admin changes do not reach them. A workspace made before this
   * existed gets the admin's current values on its next open, then the same.
   */
  private copyOwnSettingsOnce(): void {
    const marker = path.join(path.dirname(this.removedFile), 'own-settings.json');
    if (fs.existsSync(marker)) return;
    const set: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.base.items))
      if (inheritable(k) && !followsAdmin(k) && !has(this.own.items, k) && !this.removed.has(k)) set[k] = v;
    if (Object.keys(set).length) this.own.apply({ set });
    this.own.flush();
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ copiedAt: new Date().toISOString(), keys: Object.keys(set).length }));
  }

  /** Once per workspace: the admin's broker keys and trading records copied by an earlier version are removed again. */
  private dropCopiedOnce(): void {
    const marker = path.join(path.dirname(this.removedFile), 'personal-clean.json');
    if (fs.existsSync(marker)) return;
    const del = Object.keys(this.own.items).filter((k) => ONCE_COPIED.test(k) && this.own.items[k] === this.base.items[k]);
    if (del.length) this.own.apply({ del });
    this.own.flush();
    fs.writeFileSync(marker, JSON.stringify({ at: new Date().toISOString(), removed: del }));
  }

  get(k: string): string | undefined {
    if (has(this.own.items, k)) return this.own.items[k];
    return this.inherits(k) && has(this.base.items, k) ? this.base.items[k] : undefined;
  }

  snapshot(): { rev: number; items: Record<string, string> } {
    const items: Record<string, string> = Object.create(null);
    for (const [k, v] of Object.entries(this.base.items)) if (this.inherits(k)) items[k] = v;
    for (const [k, v] of Object.entries(this.own.items)) items[k] = v;
    return { rev: this.rev, items };
  }

  apply(p: StatePatch, from?: number): { rev: number; rejected: string[] } {
    const set: Record<string, string> = {};
    const del: string[] = [];
    const removedNow: string[] = [];
    const refused: string[] = [];
    let removedChanged = false;
    for (const raw of Array.isArray(p.del) ? p.del : []) {
      const k = String(raw);
      if (has(this.own.items, k)) del.push(k);
      if (inheritable(k) && has(this.base.items, k) && !this.removed.has(k)) {
        this.removed.add(k);
        removedChanged = true;
        if (!has(this.own.items, k)) removedNow.push(k);
      }
    }
    for (const [k, raw] of Object.entries(p.set && typeof p.set === 'object' ? p.set : {})) {
      if (NOT_FOR_MEMBERS.test(k)) {
        refused.push(k);
        continue;
      }
      const v = typeof raw === 'string' ? raw : String(raw);
      // The page re-saving the admin's value is not a change of its own (it keeps following the admin).
      if (this.inherits(k) && has(this.base.items, k) && this.base.items[k] === v) continue;
      if (this.removed.delete(k)) removedChanged = true;
      set[k] = v;
    }
    if (removedChanged) this.saveRemoved();
    const r = this.own.apply({ set, del }, from);
    if (removedNow.length) this.emit(removedNow, from);
    return { rev: this.rev, rejected: [...refused, ...r.rejected] };
  }

  onChange(cb: (keys: string[], from?: number) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  flush(): void {
    this.own.flush();
  }
  dispose(): void {
    this.own.dispose();
  }

  private emit(keys: string[], from?: number): void {
    for (const l of this.listeners) l(keys, from);
  }

  private saveRemoved(): void {
    fs.mkdirSync(path.dirname(this.removedFile), { recursive: true });
    const tmp = `${this.removedFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...this.removed]));
    fs.renameSync(tmp, this.removedFile);
  }
}

/** The admin's own workspace: their store, with the same interface. */
export class OwnState implements WorkspaceState {
  constructor(readonly own: StateStore) {}
  get rev(): number {
    return this.own.rev;
  }
  get(k: string): string | undefined {
    return has(this.own.items, k) ? this.own.items[k] : undefined;
  }
  snapshot() {
    return this.own.snapshot();
  }
  apply(p: StatePatch, from?: number) {
    return this.own.apply(p, from);
  }
  onChange(cb: (keys: string[], from?: number) => void): () => void {
    return this.own.onChange(cb);
  }
  flush(): void {
    this.own.flush();
  }
  dispose(): void {
    this.own.dispose();
  }
}

/** A user's workspace record (<data>/users/<id>/workspace.json), written when they create it on first sign-in. */
export interface WorkspaceInfo {
  name: string;
  username: string;
  createdAt: string;
  /** The owner's verified e-mail (from their last sign-in): settings and the Users page may list them by it. */
  email?: string;
}
export function readWorkspaceInfo(dir: string): WorkspaceInfo | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'workspace.json'), 'utf8')) as Partial<WorkspaceInfo>;
    return typeof j.name === 'string' && j.name ? { name: j.name, username: String(j.username ?? ''), createdAt: String(j.createdAt ?? ''), ...(typeof j.email === 'string' && j.email && (j as { emailVerified?: unknown }).emailVerified === true ? { email: j.email } : {}) } : undefined;
  } catch {
    return undefined;
  }
}
export function cleanWorkspaceName(raw: unknown): string | undefined {
  const s = String(raw ?? '')
    .replace(/[\u0000-\u001f<>]/g, '')
    .trim()
    .slice(0, 60);
  return s.length >= 2 ? s : undefined;
}
export function createWorkspace(dir: string, name: string, username: string): WorkspaceInfo {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = { name, username, createdAt: new Date().toISOString() };
  fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify(info), { mode: 0o600 });
  return info;
}

/**
 * The folder (under <data>/users) that holds this listed user's workspace: the one they opened with this username, or
 * else the only one whose owner's verified e-mail it is, or else the folder their first sign-in would use.
 */
export function workspaceKeyFor(usersDir: string, id: string): string {
  const want = id.toLowerCase();
  const byName: string[] = [];
  const byEmail: string[] = [];
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(usersDir);
  } catch {
    /* no users yet */
  }
  for (const d of dirs) {
    const i = readWorkspaceInfo(path.join(usersDir, d));
    if (i?.username.toLowerCase() === want) byName.push(d);
    else if (i?.email?.toLowerCase() === want) byEmail.push(d);
  }
  return byName.length === 1 ? byName[0] : !byName.length && byEmail.length === 1 ? byEmail[0] : userKey(id);
}

/** Remembers the owner's (verified) e-mail in an existing workspace record. */
export function noteWorkspaceEmail(dir: string, email: string): void {
  const info = readWorkspaceInfo(dir);
  if (!info || info.email === email) return;
  try {
    fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify({ ...info, email, emailVerified: true }), { mode: 0o600 });
  } catch {
    /* read-only: asked again at the next sign-in */
  }
}

export interface AccessConfig {
  /** Accounts blocked on the Users page (username or e-mail): they lose access whichever name lists them. */
  disabled?: string[];
  /** TRADEMAX_ALLOWED_USERS (lower-case usernames or e-mails). */
  allowed: string[];
  /** TRADEMAX_ADMIN_USERS (lower-case); the first one owns the admin workspace. Empty: the first sign-in claims it. */
  admins: string[];
}
export interface AccessUser {
  username: string;
  /** Verified (server/sso.ts withVerifiedEmail). */
  email?: string;
  unverifiedEmail?: string;
  unprovenName?: boolean;
}
const lower = (l: Array<string | undefined>) => l.filter((s): s is string => !!s).map((s) => s.toLowerCase());
/** The names that may give this account access: a username that is somebody's address counts only when it is proved. */
const idsOf = (u: AccessUser) => lower([u.unprovenName ? undefined : u.username, u.email]);
/** Everything the account calls itself: for refusing, and for saying why. */
const claimsOf = (u: AccessUser) => lower([u.username, u.email, u.unverifiedEmail]);
/** The owner is remembered by the exact account name that claimed the server. */
const isOwner = (u: AccessUser, o: string | undefined) => !!o && (u.username.toLowerCase() === o || idsOf(u).includes(o));

/** True for the primary admin: the account whose workspace holds everyone's default settings and the feed keys. */
export function isPrimaryAdmin(u: AccessUser, cfg: AccessConfig, owner: () => string | undefined): boolean {
  return cfg.admins.length ? idsOf(u).includes(cfg.admins[0]) : isOwner(u, owner());
}

export function isAdmin(u: AccessUser, cfg: AccessConfig, owner: () => string | undefined): boolean {
  const ids = idsOf(u);
  if (cfg.admins.length) return ids.some((i) => cfg.admins.includes(i));
  return isOwner(u, owner());
}

/**
 * Who may sign in: admins, and the accounts in the allowed list. With no admin named, the first allowed account to
 * sign in (interactively, `claim`) becomes the admin; with no allowed list either, only that admin may sign in.
 * Returns why not, or undefined.
 */
export function workspaceAccess(user: AccessUser, claim: boolean, cfg: AccessConfig, owner: () => string | undefined, setOwner: (u: AccessUser) => void): string | undefined {
  const ids = idsOf(user);
  if (claimsOf(user).some((i) => cfg.disabled?.includes(i)) && !isPrimaryAdmin(user, cfg, owner)) return 'Your account is blocked on this TradeMax server. Ask its admin.';
  if (ids.some((i) => cfg.admins.includes(i))) return undefined;
  const listed = ids.some((i) => cfg.allowed.includes(i));
  const unproven = claimsOf(user).some((i) => cfg.admins.includes(i) || cfg.allowed.includes(i));
  const notListed = unproven
    ? 'Your e-mail address is on this TradeMax server’s list, but it is not verified in Petronous SSO. Verify it there and sign in again, or ask the admin to list your username instead.'
    : 'This TradeMax server is private: your account is not on its list of allowed users.';
  if (cfg.admins.length) return listed ? undefined : notListed;
  const o = owner();
  if (o) return isOwner(user, o) || listed ? undefined : cfg.allowed.length ? notListed : 'This TradeMax server is private to the account that set it up.';
  if (cfg.allowed.length && !listed) return notListed;
  if (!claim) return listed ? undefined : 'This TradeMax server has no admin yet: sign in again to claim it.';
  setOwner(user);
  return undefined;
}
