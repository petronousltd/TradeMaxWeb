/**
 * Setup notifications: in-app event log, toast stack, a distinct WebAudio sound per state, desktop notifications
 * (Web Notification API — works in Electron) and OPTIONAL user-configured outbound webhooks (Discord, Telegram,
 * generic). Outbound channels are off by default; each sends only to the exact URL / bot the user typed, and the
 * credentials stay in this browser's localStorage. Rate limiting and quiet hours apply to sound, desktop and outbound.
 */
import { EngineEvent, EngineEventType, KV, browserKV } from './engine';
import { isCalendarTf, tfLabel as coreTfLabel } from '../core/timeframes';
import { fromSetupEvent, getOutbox, notifyOut } from '../notify/outbox';

export interface NotifySettings {
  inApp: boolean;
  toasts: boolean;
  sound: boolean;
  /** 0..1 */
  volume: number;
  desktop: boolean;
  discord: { on: boolean; url: string };
  telegram: { on: boolean; token: string; chatId: string };
  webhook: { on: boolean; url: string };
  quiet: { on: boolean; start: string; end: string };
  /** Max sound/desktop/outbound notifications per minute. */
  perMinute: number;
  /** Which events notify. */
  events: Record<EngineEventType, boolean>;
}

export const DEFAULT_NOTIFY: NotifySettings = {
  inApp: true,
  toasts: true,
  sound: true,
  volume: 0.25,
  desktop: false,
  discord: { on: false, url: '' },
  telegram: { on: false, token: '', chatId: '' },
  webhook: { on: false, url: '' },
  quiet: { on: false, start: '22:00', end: '07:00' },
  perMinute: 6,
  events: { forming: true, triggered: true, filled: true, tp: true, be: true, won: true, lost: true, closed: true, invalidated: false, expired: false },
};

const K_NOTIFY = 'trademax.setups.notify.v1';

// ── Formatting ───────────────────────────────────────────────────────────────

export function decimalsFor(tick: number): number {
  if (!(tick > 0)) return 2;
  const s = String(tick);
  if (s.includes('e-')) return Number(s.split('e-')[1]);
  const i = s.indexOf('.');
  return i < 0 ? 0 : Math.min(8, s.length - i - 1);
}

export function fmtPrice(p: number, tick: number): string {
  const d = decimalsFor(tick);
  return Number.isFinite(p) ? p.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '—';
}

export function tfLabel(ms: number): string {
  if (isCalendarTf(ms)) return coreTfLabel(ms);
  const m = Math.round(ms / 60000);
  if (m < 1) return `${Math.round(ms / 1000)}s`;
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${m / 60}h`;
  return `${m / 1440}d`;
}

const fmtR = (r: number) => `${r >= 0 ? '+' : '−'}${Math.abs(r).toFixed(2)}R`;
const qtyStr = (q: number) => (q >= 100 ? q.toFixed(0) : String(Number(q.toPrecision(4))));

/** Plain-text message for an engine event (used by toasts, desktop, the event log and webhooks). */
export function formatMessage(e: EngineEvent): string {
  const t = e.setup;
  const s = t.signal;
  const tk = t.tick;
  const px = (p: number) => fmtPrice(p, tk);
  const head = `${t.symbol} ${tfLabel(t.tfMs)} ${t.name} ${s.dir.toUpperCase()}`;
  const approx = t.approx ? ' [approx history bars]' : '';
  const shadow = t.paused ? ` [shadow: ${t.pauseReason ?? 'equity < MA'}]` : '';
  const entry = `entry ${px(s.entry.price)} (${s.entry.type === 'market' ? 'market' : `${s.entry.type} order`})`;
  const risk = t.plan.qty > 0 ? `SL ${px(s.stop)} (−1R = $${t.plan.riskUsd.toFixed(2)}, size ${qtyStr(t.plan.qty)})` : `SL ${px(s.stop)} (size 0: ${t.plan.note ?? 'stop too wide'})`;
  const tps = t.plan.targets.map((g, i) => `TP${i + 1} ${px(g.price)} (${g.r.toFixed(1)}R)`).join(' ');
  switch (e.type) {
    case 'forming':
      return `🟡 FORMING — ${head} (score ${Math.round(s.score)}): waiting for ${s.waitingFor?.length ? s.waitingFor.join(', ') : 'the trigger'} | ${entry}, SL ${px(s.stop)} | invalidates: ${s.invalidation}${approx}${shadow}`;
    case 'triggered':
      return `🟢 TRIGGERED — ${head} (score ${Math.round(s.score)}): ${entry}, ${risk}, ${tps} | how: ${s.how} | manage: ${s.management} | invalidates: ${s.invalidation}${approx}${shadow}`;
    case 'filled':
      return `✅ FILLED — ${head} @ ${px(e.price ?? t.fillPrice ?? s.entry.price)} | SL ${px(s.stop)} | ${tps}${shadow}`;
    case 'tp':
      return `🎯 TP${(e.index ?? 0) + 1} HIT — ${head} @ ${px(e.price ?? 0)} (${t.plan.targets[e.index ?? 0]?.r.toFixed(1) ?? '?'}R)${shadow}`;
    case 'be':
      return `🛡 STOP → BREAKEVEN — ${head}: stop moved to ${px(e.price ?? t.fillPrice ?? 0)}${shadow}`;
    case 'won':
      return `🏁 WON — ${head}: ${fmtR(t.resultR ?? 0)} (${t.trade?.exitReason ?? 'target'})${shadow}`;
    case 'lost':
      return `🔴 STOPPED — ${head}: ${fmtR(t.resultR ?? 0)} (${t.trade?.exitReason ?? 'stop'})${shadow}`;
    case 'closed':
      return `⚪ CLOSED — ${head}: ${fmtR(t.resultR ?? 0)} (${t.note ?? 'closed'})${shadow}`;
    case 'invalidated':
      return `⚫ INVALIDATED — ${head}: ${t.note ?? s.invalidation}`;
    case 'expired':
      return `⌛ EXPIRED — ${head}: ${t.note ?? 'not triggered in time'}`;
  }
}

// ── Quiet hours / rate limit ─────────────────────────────────────────────────

/** True when local wall-clock time is inside [start, end) (wraps midnight). */
export function inQuietHours(q: NotifySettings['quiet'], now = new Date()): boolean {
  if (!q.on) return false;
  const m = now.getHours() * 60 + now.getMinutes();
  const p = (s: string) => {
    const [h, mm] = s.split(':').map(Number);
    return (h || 0) * 60 + (mm || 0);
  };
  const a = p(q.start);
  const b = p(q.end);
  return a <= b ? m >= a && m < b : m >= a || m < b;
}

export class RateLimiter {
  private readonly times: number[] = [];
  constructor(public perMinute: number) {}
  take(now: number): boolean {
    while (this.times.length && this.times[0] <= now - 60_000) this.times.shift();
    if (this.perMinute > 0 && this.times.length >= this.perMinute) return false;
    this.times.push(now);
    return true;
  }
  /** Sends allowed right now (Infinity without a limit). */
  room(now: number): number {
    while (this.times.length && this.times[0] <= now - 60_000) this.times.shift();
    return this.perMinute > 0 ? Math.max(0, this.perMinute - this.times.length) : Infinity;
  }
}

// ── Outbound (opt-in) ────────────────────────────────────────────────────────

function okUrl(u: string): boolean {
  try {
    const url = new URL(u);
    return url.protocol === 'https:' || (url.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname));
  } catch {
    return false;
  }
}

export async function sendDiscord(url: string, text: string): Promise<void> {
  if (!okUrl(url)) throw new Error('Discord webhook URL must be https');
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: text.slice(0, 1900) }) });
  if (!r.ok) throw new Error(`Discord HTTP ${r.status}`);
}

export async function sendTelegram(token: string, chatId: string, text: string): Promise<void> {
  if (!/^\d+:[\w-]+$/.test(token)) throw new Error('Telegram bot token looks wrong (123456:ABC…)');
  if (!chatId.trim()) throw new Error('Telegram chat id is empty');
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId.trim(), text: text.slice(0, 4000), disable_web_page_preview: true }),
  });
  if (!r.ok) throw new Error(`Telegram HTTP ${r.status}`);
}

export async function sendWebhook(url: string, payload: unknown): Promise<void> {
  if (!okUrl(url)) throw new Error('webhook URL must be https (or http://localhost)');
  // text/plain avoids a CORS preflight; the body is JSON.
  await fetch(url, { method: 'POST', mode: 'no-cors', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(payload) });
}

// ── Sound ────────────────────────────────────────────────────────────────────

type Tone = Array<[freq: number, ms: number]>;
const TONES: Partial<Record<EngineEventType, Tone>> = {
  forming: [[660, 120]],
  triggered: [
    [880, 110],
    [1320, 160],
  ],
  filled: [[990, 90]],
  tp: [
    [784, 90],
    [988, 90],
    [1319, 160],
  ],
  be: [[700, 80]],
  won: [
    [1047, 90],
    [1319, 90],
    [1568, 200],
  ],
  lost: [
    [330, 180],
    [220, 260],
  ],
  closed: [[520, 120]],
};

// ── Notifier ─────────────────────────────────────────────────────────────────

export interface NotifierHost {
  pushEvent(e: { ts: number; level: 'signal'; text: string }): void;
}

let sharedAudio: AudioContext | undefined;

export class Notifier {
  settings: NotifySettings;
  private readonly limiter: RateLimiter;
  private toastBox?: HTMLElement;
  /** Last outbound error (shown in Settings). */
  lastError?: string;
  onToastClick?: (setupId: string) => void;

  constructor(
    private readonly host: NotifierHost,
    private readonly kv: KV | undefined = browserKV(),
  ) {
    let saved: Partial<NotifySettings> = {};
    try {
      saved = JSON.parse(this.kv?.get(K_NOTIFY) ?? '{}') as Partial<NotifySettings>;
    } catch {
      /* ignore */
    }
    this.settings = {
      ...DEFAULT_NOTIFY,
      ...saved,
      discord: { ...DEFAULT_NOTIFY.discord, ...(saved.discord ?? {}) },
      telegram: { ...DEFAULT_NOTIFY.telegram, ...(saved.telegram ?? {}) },
      webhook: { ...DEFAULT_NOTIFY.webhook, ...(saved.webhook ?? {}) },
      quiet: { ...DEFAULT_NOTIFY.quiet, ...(saved.quiet ?? {}) },
      events: { ...DEFAULT_NOTIFY.events, ...(saved.events ?? {}) },
    };
    this.limiter = new RateLimiter(this.settings.perMinute);
  }

  save(): void {
    this.limiter.perMinute = this.settings.perMinute;
    this.kv?.set(K_NOTIFY, JSON.stringify(this.settings));
  }

  /** Asks for desktop-notification permission (call from a click). */
  async requestDesktop(): Promise<NotificationPermission | 'unsupported'> {
    if (typeof Notification === 'undefined') return 'unsupported';
    if (Notification.permission !== 'default') return Notification.permission;
    return Notification.requestPermission();
  }

  handle(e: EngineEvent): void {
    const st = this.settings;
    // Telegram / WhatsApp with the chart image and trade plan (Tools → Notifications has its own filters).
    if (!e.setup.paused) notifyOut(fromSetupEvent(e));
    if (!st.events[e.type]) return;
    const text = formatMessage(e);
    const ts = e.ts;
    if (st.inApp) this.host.pushEvent({ ts, level: 'signal', text: `[Setups] ${text}` });
    if (st.toasts) this.toast(e, text);
    // Shadow setups (equity-curve pause) only reach the log and toasts.
    if (e.setup.paused) return;
    if (inQuietHours(st.quiet)) return;
    if (!this.limiter.take(Date.now())) return;
    if (st.sound) this.beep(e.type);
    if (st.desktop) this.desktop(e, text);
    void this.outbound(e, text);
  }

  beep(type: EngineEventType): void {
    const tone = TONES[type];
    if (!tone) return;
    try {
      const Ctx = (globalThis as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext ?? (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return;
      // One context for every notifier: each alert panel has its own Notifier, and opening a context is slow
      // (browsers also cap how many a page may hold).
      sharedAudio ??= new Ctx();
      const ac = sharedAudio;
      if (ac.state === 'suspended') void ac.resume();
      let t = ac.currentTime + 0.01;
      for (const [f, ms] of tone) {
        const o = ac.createOscillator();
        const g = ac.createGain();
        o.type = type === 'lost' ? 'sawtooth' : 'sine';
        o.frequency.value = f;
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(this.settings.volume * (type === 'lost' ? 0.5 : 1), t + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, t + ms / 1000);
        o.connect(g).connect(ac.destination);
        o.start(t);
        o.stop(t + ms / 1000 + 0.02);
        t += ms / 1000 + 0.03;
      }
    } catch {
      /* audio unavailable */
    }
  }

  private desktop(e: EngineEvent, text: string): void {
    try {
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
      const n = new Notification(`TradeMax setup — ${e.type.toUpperCase()}`, { body: text.slice(0, 300), tag: e.setup.id, silent: true });
      n.onclick = () => {
        window.focus();
        this.onToastClick?.(e.setup.id);
      };
    } catch {
      /* not allowed */
    }
  }

  private async outbound(e: EngineEvent, text: string): Promise<void> {
    const st = this.settings;
    const jobs: Array<Promise<void>> = [];
    if (st.discord.on && st.discord.url) jobs.push(sendDiscord(st.discord.url, text));
    if (st.telegram.on && st.telegram.token && st.telegram.chatId && !getOutbox().ownsTelegram()) jobs.push(sendTelegram(st.telegram.token, st.telegram.chatId, text));
    if (st.webhook.on && st.webhook.url) {
      const s = e.setup;
      jobs.push(
        sendWebhook(st.webhook.url, {
          source: 'TradeMax setups',
          event: e.type,
          text,
          id: s.id,
          detector: s.detector,
          symbol: s.symbol,
          venue: s.venue,
          tfMs: s.tfMs,
          dir: s.signal.dir,
          entry: s.signal.entry,
          stop: s.signal.stop,
          targets: s.signal.targets,
          qty: s.plan.qty,
          riskUsd: s.plan.riskUsd,
          resultR: s.resultR,
          approx: s.approx,
          ts: e.ts,
        }),
      );
    }
    const res = await Promise.allSettled(jobs);
    const bad = res.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    this.lastError = bad ? String(bad.reason instanceof Error ? bad.reason.message : bad.reason) : undefined;
  }

  /**
   * Alert from another source (e.g. the Creamer strategy) through the same channels and settings:
   * toast, sound, desktop notification and the outbound webhooks. The caller logs to the event list itself.
   */
  custom(o: { type: EngineEventType; title: string; text: string; tag: string; ts: number; source: string }): void {
    const st = this.settings;
    notifyOut({ kind: 'strategy', source: o.source, title: o.title, body: o.text, status: o.type === 'triggered' ? 'SIGNAL' : o.type.toUpperCase(), ts: o.ts, dedupeKey: `${o.tag}|${o.title}|${o.text}`, entry: o.type === 'triggered' });
    if (st.toasts && typeof document !== 'undefined') {
      if (!this.toastBox || !this.toastBox.isConnected) {
        this.toastBox = document.createElement('div');
        this.toastBox.className = 'smToasts';
        document.body.appendChild(this.toastBox);
      }
      const el = document.createElement('div');
      el.className = `smToast sm-${o.type}`;
      el.textContent = `${o.title} — ${o.text}`;
      el.addEventListener('click', () => el.remove());
      this.toastBox.prepend(el);
      while (this.toastBox.children.length > 3) this.toastBox.lastElementChild?.remove();
      setTimeout(() => el.remove(), o.type === 'triggered' ? 15_000 : 8_000);
    }
    if (inQuietHours(st.quiet) || !this.limiter.take(Date.now())) return;
    if (st.sound) this.beep(o.type);
    if (st.desktop) {
      try {
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          new Notification(o.title, { body: o.text.slice(0, 300), tag: o.tag, silent: true }).onclick = () => window.focus();
        }
      } catch {
        /* not allowed */
      }
    }
    const line = `${o.title} — ${o.text}`;
    const jobs: Array<Promise<void>> = [];
    if (st.discord.on && st.discord.url) jobs.push(sendDiscord(st.discord.url, line));
    if (st.telegram.on && st.telegram.token && st.telegram.chatId && !getOutbox().ownsTelegram()) jobs.push(sendTelegram(st.telegram.token, st.telegram.chatId, line));
    if (st.webhook.on && st.webhook.url) jobs.push(sendWebhook(st.webhook.url, { source: o.source, event: o.type, text: line, ts: o.ts }));
    void Promise.allSettled(jobs).then((res) => {
      const bad = res.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (bad) this.lastError = String(bad.reason instanceof Error ? bad.reason.message : bad.reason);
    });
  }

  /** Sends a test message to the enabled outbound channels; resolves with per-channel results. */
  async test(): Promise<string> {
    const st = this.settings;
    const text = '🧪 TradeMax setup monitor — test message';
    const out: string[] = [];
    const run = async (name: string, f: () => Promise<void>) => {
      try {
        await f();
        out.push(`${name}: sent`);
      } catch (err) {
        out.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    if (st.discord.on) await run('Discord', () => sendDiscord(st.discord.url, text));
    if (st.telegram.on) await run('Telegram', () => sendTelegram(st.telegram.token, st.telegram.chatId, text));
    if (st.webhook.on) await run('Webhook', () => sendWebhook(st.webhook.url, { source: 'TradeMax setups', event: 'test', text }));
    return out.length ? out.join(' · ') : 'no outbound channel enabled';
  }

  // ── Toasts ─────────────────────────────────────────────────────────────────

  private toast(e: EngineEvent, text: string): void {
    if (typeof document === 'undefined') return;
    if (!this.toastBox || !this.toastBox.isConnected) {
      this.toastBox = document.createElement('div');
      this.toastBox.className = 'smToasts';
      document.body.appendChild(this.toastBox);
    }
    const el = document.createElement('div');
    el.className = `smToast sm-${e.type}${e.setup.risk === 'account-killer' ? ' smKillerToast' : ''}`;
    el.textContent = text;
    el.title = 'Click to show this setup';
    el.addEventListener('click', () => {
      this.onToastClick?.(e.setup.id);
      el.remove();
    });
    this.toastBox.prepend(el);
    while (this.toastBox.children.length > 3) this.toastBox.lastElementChild?.remove();
    setTimeout(() => el.remove(), e.type === 'triggered' ? 15_000 : 8_000);
  }
}
