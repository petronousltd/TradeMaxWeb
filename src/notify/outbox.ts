/**
 * Notification outbox for Telegram / WhatsApp (Tools → Notifications): every trigger in the app (Setup monitor
 * signals, indicator / strategy alerts, drawing alerts, IDE script alerts, "Send" on a long / short box) calls
 * emit(); the outbox applies the user's filters (which strategies, which feeds, which symbols, event types, quiet
 * hours), de-duplicates, rate-limits, attaches a PNG of the chart when it shows that market, formats the trade plan
 * per channel and hands the payload to the desktop app's main process (electron/notifyOut.cjs), which holds the
 * credentials. It keeps a send log with retry. Notifications only: nothing here can place or change an order.
 */
import type { EngineEvent } from '../setups/engine';
import { inQuietHours, RateLimiter } from '../setups/notify';
import { formatFor, logLine, NotifyChannel, NotifyEvent, NotifyKind } from './message';
import { DEFAULT_STRATEGY_EVENTS } from './rules';

export type { NotifyChannel, NotifyEvent } from './message';
export type FilterKind = Exclude<NotifyKind, 'manual' | 'test'>;
export type ImageMode = 'entries' | 'always' | 'never';

export interface OutEvent extends NotifyEvent {
  /** Setup monitor event type (forming, triggered, tp, won …) for the event-type filter. */
  stage?: string;
  /** "Check a real alert" sample (Log tab): the user's own test, never left to the web server's alert engine. */
  check?: boolean;
  /** A multi-asset scanner's alert: the feeds ticked in the scanner are its feeds (the "Feeds to notify" filter is for
   *  chart alerts). */
  scanned?: boolean;
  /** Draws this alert's own chart (a scanner market the chart does not show): base64 PNG from the alert text. */
  render?: (text: string) => Promise<string | undefined>;
}

export interface OutboxSettings {
  channels: Record<NotifyChannel, boolean>;
  kinds: Record<FilterKind, boolean>;
  /** Strategy / source names to forward (all = every one, also ones added later). */
  strategies: { all: boolean; list: string[] };
  /** Feed keys to forward (#feed values / setup venues). */
  feeds: { all: boolean; list: string[] };
  /** Comma-separated symbols ('' = all). */
  symbols: string;
  /** Setup monitor event types to forward. */
  setupEvents: Record<string, boolean>;
  /** Per chart strategy: the stages to forward (e.g. POI·CISD → ['cisd']); a strategy not listed sends every alert. */
  strategyEvents: Record<string, string[]>;
  image: ImageMode;
  quiet: { on: boolean; start: string; end: string };
  /** Max events per minute (all channels together). 0 = no limit (the main process still caps 30 / min / channel). */
  perMinute: number;
  /** Same alert again within this many seconds is sent once. */
  dedupeSec: number;
}

export const SETUP_EVENTS: Array<[string, string]> = [
  ['forming', 'Forming'],
  ['triggered', 'Triggered (entry)'],
  ['filled', 'Filled'],
  ['tp', 'Target hit'],
  ['be', 'Stop → breakeven'],
  ['won', 'Won'],
  ['lost', 'Stopped'],
  ['closed', 'Closed'],
  ['invalidated', 'Invalidated'],
  ['expired', 'Expired'],
];

export const DEFAULT_OUTBOX: OutboxSettings = {
  channels: { telegram: false, whatsapp: false, email: false },
  kinds: { setup: true, strategy: true, drawing: true, ide: true },
  strategies: { all: true, list: [] },
  feeds: { all: true, list: [] },
  symbols: '',
  strategyEvents: { ...DEFAULT_STRATEGY_EVENTS },
  setupEvents: { forming: false, triggered: true, filled: true, tp: true, be: false, won: true, lost: true, closed: false, invalidated: false, expired: false },
  image: 'entries',
  quiet: { on: false, start: '22:00', end: '07:00' },
  perMinute: 6,
  dedupeSec: 60,
};

/** IPC payload for electron/notifyOut.cjs ('notify-send'). */
export interface SendPayload {
  channel: NotifyChannel;
  text: string;
  caption: string;
  /** Base64 PNG (no data: prefix). */
  image?: string;
  /** Automatic alerts: the alert's stable identity (no time), so a server can refuse to send it twice. */
  key?: string;
}
export interface SendResult {
  ok: boolean;
  error?: string;
  retryable?: boolean;
  imageSent?: boolean;
  /** The server had already sent this alert (same key): not sent again. */
  duplicate?: boolean;
}
export interface ChannelStatus {
  configured: boolean;
  mode?: 'cloud' | 'callmebot';
  hint?: string;
  host?: string;
  stored?: 'encrypted' | 'session' | 'none';
}
export interface NotifyStatus {
  desktop: boolean;
  telegram: ChannelStatus;
  whatsapp: ChannelStatus;
  email?: ChannelStatus;
  error?: string;
}
export interface Transport {
  status(): Promise<NotifyStatus>;
  send(p: SendPayload): Promise<SendResult>;
}

export interface LogEntry {
  id: string;
  ts: number;
  channel: NotifyChannel;
  source: string;
  line: string;
  status: 'sending' | 'sent' | 'failed' | 'held';
  error?: string;
  attempts: number;
  image: boolean;
}

/** What the chart shows now (the image is attached only when the event is about this market). */
export interface ChartContext {
  symbol?: string;
  feed?: string;
  feedLabel?: string;
  tfMs?: number;
}

interface KV {
  get(k: string): string | null;
  set(k: string, v: string): void;
}

const K_SETTINGS = 'trademax.notifyOut.v1';
const K_LOG = 'trademax.notifyOut.log.v1';
const LOG_MAX = 200;
const PAYLOAD_KEEP = 30;
const AUTO_RETRY_MS = 15_000;
const CHANNELS: NotifyChannel[] = ['telegram', 'whatsapp', 'email'];
export const CHANNEL_NAME: Record<NotifyChannel, string> = { telegram: 'Telegram', whatsapp: 'WhatsApp', email: 'Email' };

const B64_PREFIX = /^data:image\/png;base64,/;

/** Builds the IPC payload for one channel (exported for tests). */
export function buildPayload(channel: NotifyChannel, e: NotifyEvent, image?: string): SendPayload {
  const f = formatFor(channel, e);
  const img = image ? image.replace(B64_PREFIX, '') : undefined;
  return img ? { channel, caption: f.caption, text: f.text, image: img } : { channel, caption: f.caption, text: f.text };
}

/** "BTC-USDT", "btc/usdt", "BTCUSDT" → "BTCUSDT". */
export const normSym = (s: string) => s.toUpperCase().replace(/[^A-Z0-9:]/g, '');

/** Why an event is not forwarded (undefined = forward). Manual sends and tests skip the filters. */
export function filterReason(e: OutEvent, s: OutboxSettings, now = new Date()): string | undefined {
  if (e.kind === 'manual' || e.kind === 'test') return undefined;
  if (!s.kinds[e.kind]) return `${e.kind} alerts are off`;
  if (e.kind === 'setup' && e.stage && s.setupEvents[e.stage] === false) return `“${e.stage}” events are off`;
  const only = e.kind === 'strategy' ? s.strategyEvents?.[e.source] : undefined;
  if (only && e.stage !== undefined && !only.includes(e.stage)) return `${e.source}: “${e.stage}” alerts are off (only ${only.join(', ') || 'none'})`;
  if (!s.strategies.all && !s.strategies.list.includes(e.source)) return `strategy “${e.source}” not selected`;
  if (!s.feeds.all && !e.scanned && !(e.feed && s.feeds.list.includes(e.feed))) return `feed “${e.feed ?? '?'}” not selected`;
  const syms = s.symbols.split(',').map(normSym).filter(Boolean);
  if (syms.length && !(e.symbol && syms.includes(normSym(e.symbol)))) return `symbol ${e.symbol ?? '?'} not selected`;
  if (inQuietHours(s.quiet, now)) return 'quiet hours';
  return undefined;
}

/** Setup monitor event → notification (with the setup's trade plan). */
export function fromSetupEvent(e: EngineEvent): OutEvent {
  const t = e.setup;
  const s = t.signal;
  const status: Record<string, string> = { forming: 'FORMING', triggered: 'TRIGGERED', filled: 'FILLED', tp: `TP${(e.index ?? 0) + 1} HIT`, be: 'STOP → BREAKEVEN', won: 'WON', lost: 'STOPPED', closed: 'CLOSED', invalidated: 'INVALIDATED', expired: 'EXPIRED' };
  const body =
    e.type === 'forming'
      ? `Waiting for ${s.waitingFor?.length ? s.waitingFor.join(', ') : 'the trigger'}. Invalidates: ${s.invalidation}`
      : e.type === 'triggered'
        ? [s.how && `How: ${s.how}`, s.management && `Manage: ${s.management}`, s.invalidation && `Invalidates: ${s.invalidation}`].filter(Boolean).join('\n')
        : e.type === 'won' || e.type === 'lost' || e.type === 'closed'
          ? `Result ${(t.resultR ?? 0) >= 0 ? '+' : '−'}${Math.abs(t.resultR ?? 0).toFixed(2)}R${t.note ? ` (${t.note})` : ''}`
          : t.note;
  const entryStage = e.type === 'forming' || e.type === 'triggered';
  return {
    kind: 'setup',
    stage: e.type,
    source: t.name,
    title: `${t.name}${t.approx ? ' (approx. history bars)' : ''}`,
    status: status[e.type] ?? e.type.toUpperCase(),
    body: body || undefined,
    symbol: t.symbol,
    feed: t.venue,
    tfMs: t.tfMs,
    ts: e.ts,
    entry: entryStage,
    dedupeKey: `setup|${t.id}|${e.type}|${e.index ?? ''}`,
    plan: {
      side: s.dir,
      entry: s.entry.price,
      stop: s.stop,
      targets: t.plan.targets.map((g) => g.price),
      rr: t.plan.targets[0]?.r,
      riskUsd: t.plan.qty > 0 ? t.plan.riskUsd : undefined,
      size: t.plan.qty > 0 ? `size ${+t.plan.qty.toPrecision(4)}` : t.plan.note ? `size 0: ${t.plan.note}` : undefined,
      tick: t.tick,
      entryType: s.entry.type === 'market' ? 'market' : `${s.entry.type} order`,
    },
  };
}

const browserKV = (): KV | undefined => {
  try {
    const ls = globalThis.localStorage;
    return ls ? { get: (k) => ls.getItem(k), set: (k, v) => ls.setItem(k, v) } : undefined;
  } catch {
    return undefined;
  }
};

const desktopTransport = (): Transport | undefined => {
  const d = (globalThis as { trademaxNotify?: Partial<Transport> }).trademaxNotify;
  return d && typeof d.send === 'function' && typeof d.status === 'function' ? (d as Transport) : undefined;
};

export class Outbox {
  settings: OutboxSettings;
  log: LogEntry[] = [];
  status?: NotifyStatus;
  /** Strategy / source names the panel lists (registered by the mounts, plus every one seen). */
  readonly known = new Map<string, string>();
  /** Last filtered-out reason (shown in the panel). */
  lastSkip?: { ts: number; source: string; reason: string };
  /** The last alerts the rules held back (newest first; Log tab). */
  skipped: Array<{ ts: number; source: string; line: string; reason: string }> = [];
  /** PNG of the chart for this event (base64); the event lets it draw the plan's entry / SL / TP lines. */
  snapshot?: (e?: NotifyEvent) => Promise<string | undefined>;
  context?: () => ChartContext;
  /** Chart context added to messages that carry the chart image (Top-down MTF read …). */
  readonly contexts = new Set<() => { head: string; lines: string[] } | undefined>();
  /** Feed key → readable name (the #feed list). */
  feedLabelOf?: (feed: string) => string | undefined;
  /** Web build: a reason to leave automatic alerts to the server's 24/7 alert engine (undefined = send them here). */
  autoGate?: () => string | undefined;
  private readonly limiter: RateLimiter;
  /** Automatic alerts over the per-minute limit, sent in turn as the limit allows (oldest first). */
  private readonly queue: OutEvent[] = [];
  private drainTimer?: ReturnType<typeof setTimeout>;
  private readonly recent = new Map<string, number>();
  private readonly payloads = new Map<string, SendPayload>();
  private readonly listeners = new Set<() => void>();
  private seq = 0;

  constructor(
    private readonly transport: Transport | undefined = desktopTransport(),
    private readonly kv: KV | undefined = browserKV(),
    private readonly now: () => number = () => Date.now(),
  ) {
    this.settings = readSettings(kv);
    this.limiter = new RateLimiter(this.settings.perMinute);
    try {
      const l = JSON.parse(kv?.get(K_LOG) ?? '[]') as LogEntry[];
      if (Array.isArray(l)) this.log = l.slice(0, LOG_MAX).map((x) => (x.status === 'sending' ? { ...x, status: 'failed', error: 'interrupted (app closed)' } : x));
    } catch {
      /* ignore */
    }
  }

  get desktop(): boolean {
    return !!this.transport;
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private changed(): void {
    for (const f of this.listeners) {
      try {
        f();
      } catch {
        /* a broken listener must not stop sending */
      }
    }
  }

  save(): void {
    this.limiter.perMinute = this.settings.perMinute;
    this.kv?.set(K_SETTINGS, JSON.stringify(this.settings));
    this.changed();
  }
  private saveLog(): void {
    try {
      this.kv?.set(K_LOG, JSON.stringify(this.log.slice(0, LOG_MAX)));
    } catch {
      /* storage full */
    }
  }

  async refreshStatus(): Promise<NotifyStatus | undefined> {
    if (!this.transport) return undefined;
    try {
      this.status = await this.transport.status();
    } catch {
      /* keep the last one */
    }
    this.changed();
    return this.status;
  }

  /** Channels that are switched on and connected. */
  activeChannels(): NotifyChannel[] {
    return CHANNELS.filter((c) => this.settings.channels[c] && (this.status ? this.status[c]?.configured : true));
  }

  /** True when this outbox sends Telegram (the older Setup-monitor Telegram webhook then stays quiet). */
  ownsTelegram(): boolean {
    return this.desktop && this.settings.channels.telegram && !!this.status?.telegram.configured;
  }

  register(names: Array<string | { name: string; group?: string }>, group = 'Other'): void {
    let added = false;
    for (const n of names) {
      const name = typeof n === 'string' ? n : n.name;
      const g = typeof n === 'string' ? group : (n.group ?? group);
      if (name && !this.known.has(name)) {
        this.known.set(name, g);
        added = true;
      }
    }
    if (added) this.changed();
  }

  /** Forwards an event to the active channels (filters, de-dup and rate limit first). Never throws. */
  async emit(e: OutEvent, fromQueue = false): Promise<LogEntry[]> {
    try {
      if (!this.transport) return [];
      this.register([{ name: e.source, group: e.kind === 'setup' ? 'Setup monitor' : e.kind === 'drawing' ? 'Drawing alerts' : e.kind === 'ide' ? 'IDE scripts' : 'Indicators & strategies' }]);
      const ctx = this.context?.() ?? {};
      const ev = this.withContext(e, ctx);
      const channels = this.activeChannels();
      const why = channels.length ? filterReason(ev, this.settings, new Date(this.now())) : 'no channel is connected and switched on';
      const held = why ?? (ev.kind !== 'manual' && ev.kind !== 'test' && !ev.check ? this.autoGate?.() : undefined);
      if (held) {
        this.skip(ev, held);
        return [];
      }
      const t = this.now();
      if (ev.dedupeKey && ev.kind !== 'manual' && ev.kind !== 'test') {
        for (const [k, at] of this.recent) if (t - at > this.settings.dedupeSec * 1000) this.recent.delete(k);
        if (this.recent.has(ev.dedupeKey)) {
          this.skip(ev, `same alert already sent in the last ${this.settings.dedupeSec} s`);
          return [];
        }
        this.recent.set(ev.dedupeKey, t);
      }
      // Alerts already waiting go first (order kept), as far as the limit allows now.
      if (!fromQueue && this.queue.length && ev.kind !== 'manual' && ev.kind !== 'test') this.drain();
      if (ev.kind !== 'manual' && ev.kind !== 'test' && ((!fromQueue && this.queue.length > 0) || !this.limiter.take(t))) {
        // Over the per-minute limit (or others already waiting): queued and sent in turn — never dropped.
        if (ev.dedupeKey) this.recent.delete(ev.dedupeKey);
        if (this.queue.length >= QUEUE_MAX) {
          const old = this.queue.shift()!;
          this.skip(old, `alert queue full (${QUEUE_MAX} waiting over the per-minute limit) — oldest dropped`);
        }
        this.queue.push(ev); // with the chart it was raised on, not the one open when it is sent
        this.scheduleDrain();
        return channels.map((c) => this.addLog({ channel: c, source: ev.source, line: logLine(ev), status: 'held', error: `over ${this.settings.perMinute} alerts a minute — queued, sends in turn (${this.queue.length} waiting)`, image: false }));
      }
      const image = await this.imageFor(ev, ctx);
      if (!image.png && image.note) ev.body = [ev.body, image.note].filter(Boolean).join('\n');
      if (image.png) ev.context ??= this.chartContext();
      const key = ev.dedupeKey && ev.kind !== 'manual' && ev.kind !== 'test' && !ev.check ? ev.dedupeKey : undefined;
      return await Promise.all(channels.map((c) => this.deliver(key ? { ...buildPayload(c, ev, image.png), key } : buildPayload(c, ev, image.png), ev)));
    } catch (err) {
      console.warn('notify outbox:', err instanceof Error ? err.message : err);
      return [];
    }
  }

  /** Gap kept between two sends on one channel (the app's outbox: the desktop / server allow one a second). */
  sendGapMs = 0;
  private readonly chanTail = new Map<string, Promise<void>>();
  /** One send at a time per channel, `sendGapMs` apart (a burst would be refused as "sending too fast"). */
  private async spaced<T>(ch: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chanTail.get(ch) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    this.chanTail.set(ch, prev.then(() => mine));
    await prev;
    try {
      return await fn();
    } finally {
      if (this.sendGapMs > 0) setTimeout(release, this.sendGapMs);
      else release();
    }
  }

  /** Re-reads the saved settings (changed in another tab / device / by the Notifications panel elsewhere). */
  reloadSettings(): void {
    this.settings = readSettings(this.kv);
    this.limiter.perMinute = this.settings.perMinute;
    this.changed();
  }

  /** Alerts waiting for the per-minute limit. */
  get queued(): number {
    return this.queue.length;
  }

  private scheduleDrain(): void {
    if (this.drainTimer) return;
    this.drainTimer = setTimeout(() => {
      this.drainTimer = undefined;
      this.drain();
    }, QUEUE_TICK_MS);
  }

  /** Sends as many queued alerts as the limit allows now (each goes through every rule again). */
  drain(): void {
    let room = this.limiter.room(this.now());
    while (this.queue.length && room-- > 0) void this.emit(this.queue.shift()!, true);
    if (this.queue.length) this.scheduleDrain();
  }

  /** Sends to one channel (or both) regardless of the filters — the "Send" action and the panel's test button. */
  async sendNow(e: OutEvent, only?: NotifyChannel): Promise<LogEntry[]> {
    if (!this.transport) return [];
    const channels = only ? [only] : this.activeChannels();
    const ctx = this.context?.() ?? {};
    const ev = this.withContext(e, ctx);
    const image = this.settings.image === 'never' && e.kind !== 'manual' ? {} : await this.imageFor({ ...ev, entry: true }, ctx, true);
    if (image.png) ev.context ??= this.chartContext();
    return Promise.all(channels.map((c) => this.deliver(buildPayload(c, ev, image.png), ev)));
  }

  async retry(id: string): Promise<LogEntry | undefined> {
    const entry = this.log.find((x) => x.id === id);
    const p = this.payloads.get(id);
    if (!entry || !p || entry.status === 'sending' || entry.status === 'sent') return entry;
    await this.attempt(entry, p);
    return entry;
  }
  canRetry(id: string): boolean {
    const e = this.log.find((x) => x.id === id);
    return !!e && e.status !== 'sent' && e.status !== 'sending' && this.payloads.has(id);
  }

  clearLog(): void {
    this.log = [];
    this.payloads.clear();
    this.saveLog();
    this.changed();
  }

  private chartContext(): { head: string; lines: string[] } | undefined {
    for (const f of this.contexts) {
      try {
        const c = f();
        if (c?.lines.length) return c;
      } catch {
        /* skip a broken provider */
      }
    }
    return undefined;
  }

  private skip(e: NotifyEvent, reason: string): void {
    this.lastSkip = { ts: this.now(), source: e.source, reason };
    this.skipped.unshift({ ts: this.now(), source: e.source, line: logLine(e).slice(0, 160), reason });
    if (this.skipped.length > 30) this.skipped.length = 30;
    this.changed();
  }

  /**
   * A sample alert for `source` sent through emit() — the same rules a real alert meets (channel, alert type, strategy,
   * feed, symbol, quiet hours, limit). Resolves with what happened: sent / held / failed, or the rule that blocked it.
   */
  async checkRealPath(source: string, kind: 'setup' | 'strategy' | 'drawing' | 'ide'): Promise<{ ok: boolean; text: string }> {
    const before = this.lastSkip;
    const res = await this.emit({ kind, stage: kind === 'setup' ? 'triggered' : undefined, source, title: `${source} — rules check (sample, not a real signal)`, status: 'RULES CHECK', body: 'Sent through the same rules as a real alert from this strategy: if you got this, its real alerts reach you too.', ts: this.now(), entry: true, check: true, dedupeKey: `check|${source}|${this.now()}|${this.seq}` });
    if (res.length) {
      const bad = res.filter((x) => x.status !== 'sent');
      return bad.length ? { ok: false, text: bad.map((x) => `${x.channel}: ${x.status}${x.error ? ` — ${x.error}` : ''}`).join(' · ') } : { ok: true, text: `Sent to ${res.map((x) => CHANNEL_NAME[x.channel]).join(' + ')} — real alerts from ${source} will reach you.` };
    }
    const why = this.lastSkip !== before ? this.lastSkip?.reason : undefined;
    return { ok: false, text: `Blocked: ${why ?? 'not sent'} — real alerts from ${source} would be held back the same way.` };
  }

  /** Fills symbol / feed / timeframe from the chart when the trigger did not give them; feed keys get their name. */
  private withContext(e: OutEvent, ctx: ChartContext): OutEvent {
    const feed = e.feed ?? ctx.feed;
    const feedLabel = e.feedLabel ?? (feed ? this.feedLabelOf?.(feed) : undefined) ?? (feed === ctx.feed ? ctx.feedLabel : undefined);
    return { ...e, feed, feedLabel, symbol: e.symbol ?? ctx.symbol, tfMs: e.tfMs ?? (e.symbol && ctx.symbol && normSym(e.symbol) !== normSym(ctx.symbol) ? undefined : ctx.tfMs) };
  }

  private async imageFor(e: OutEvent, ctx: ChartContext, force = false): Promise<{ png?: string; note?: string }> {
    const mode = this.settings.image;
    if (!force && (mode === 'never' || (mode === 'entries' && !e.entry))) return {};
    // A scanner alert draws its own market's chart (candles, the setup's levels, 1D / 4H / 1H swings).
    if (e.render) {
      try {
        const png = await e.render([e.title, e.body].filter(Boolean).join(' · '));
        if (png) return { png };
      } catch {
        /* fall back to the rules below */
      }
    }
    if (!this.snapshot) return {};
    // A chart image of another market would be misleading: only attach it when the chart shows this one.
    const symOk = !e.symbol || !ctx.symbol || normSym(e.symbol) === normSym(ctx.symbol);
    const feedOk = !e.feed || !ctx.feed || e.feed === ctx.feed;
    if (!symOk || !feedOk) return { note: `(no chart image: the chart shows ${ctx.symbol ?? 'another market'}, not this one)` };
    try {
      const png = await this.snapshot(e);
      return png ? { png } : {};
    } catch {
      return {};
    }
  }

  private addLog(x: Omit<LogEntry, 'id' | 'ts' | 'attempts'>): LogEntry {
    const entry: LogEntry = { id: `n${this.now().toString(36)}${(this.seq++).toString(36)}`, ts: this.now(), attempts: 0, ...x };
    this.log.unshift(entry);
    if (this.log.length > LOG_MAX) this.log.length = LOG_MAX;
    this.saveLog();
    this.changed();
    return entry;
  }

  private async deliver(p: SendPayload, e: NotifyEvent): Promise<LogEntry> {
    const entry = this.addLog({ channel: p.channel, source: e.source, line: logLine(e), status: 'sending', image: !!p.image });
    this.payloads.set(entry.id, p);
    while (this.payloads.size > PAYLOAD_KEEP) this.payloads.delete(this.payloads.keys().next().value!);
    await this.attempt(entry, p, true);
    return entry;
  }

  private async attempt(entry: LogEntry, p: SendPayload, auto = false): Promise<void> {
    entry.status = 'sending';
    entry.attempts++;
    this.changed();
    let r: SendResult;
    try {
      r = await this.spaced(p.channel, () => this.transport!.send(p));
    } catch (err) {
      r = { ok: false, error: err instanceof Error ? err.message : String(err), retryable: true };
    }
    entry.status = r.ok ? (r.duplicate ? 'held' : 'sent') : 'failed';
    entry.error = r.ok ? (r.duplicate ? 'same alert already sent — not repeated' : p.image && r.imageSent === false ? 'sent as text (CallMeBot cannot send images)' : undefined) : (r.error ?? 'failed');
    if (r.ok) this.payloads.delete(entry.id);
    this.saveLog();
    this.changed();
    // One automatic retry for network / rate-limit failures.
    if (!r.ok && r.retryable && auto && entry.attempts < 2) setTimeout(() => void this.attempt(entry, p), AUTO_RETRY_MS);
  }
}

let shared: Outbox | undefined;
/** The app's outbox (created on first use, so modules can import this without load-order issues). */
/** Most automatic alerts waiting for the per-minute limit; how often the queue is retried. */
export const QUEUE_MAX = 200;
export const QUEUE_TICK_MS = 5_000;

export function getOutbox(): Outbox {
  if (!shared) {
    shared = new Outbox();
    shared.sendGapMs = 1100;
    // Settings changed in another tab / device (or the alert engine's copy): applied live, no reload needed.
    if (typeof window !== 'undefined') {
      const box = shared;
      window.addEventListener('trademax:state', (e) => (e as CustomEvent<{ keys?: string[] }>).detail?.keys?.includes(K_SETTINGS) && box.reloadSettings());
      window.addEventListener('storage', (e) => e.key === K_SETTINGS && box.reloadSettings());
    }
  }
  return shared;
}

/** Saved settings merged over the defaults. */
function readSettings(kv: KV | undefined): OutboxSettings {
  let saved: Partial<OutboxSettings> = {};
  try {
    saved = JSON.parse(kv?.get(K_SETTINGS) ?? '{}') as Partial<OutboxSettings>;
  } catch {
    /* ignore */
  }
  const d = DEFAULT_OUTBOX;
  return {
    ...d,
    ...saved,
    channels: { ...d.channels, ...saved.channels },
    kinds: { ...d.kinds, ...saved.kinds },
    strategies: { ...d.strategies, ...saved.strategies, list: [...(saved.strategies?.list ?? [])] },
    feeds: { ...d.feeds, ...saved.feeds, list: [...(saved.feeds?.list ?? [])] },
    setupEvents: { ...d.setupEvents, ...saved.setupEvents },
    strategyEvents: { ...d.strategyEvents, ...saved.strategyEvents },
    quiet: { ...d.quiet, ...saved.quiet },
  };
}
/** Fire-and-forget emit for the triggers. */
export function notifyOut(e: OutEvent): void {
  void getOutbox().emit(e);
}
