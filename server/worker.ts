/**
 * The 24/7 alert engine: a headless Chromium on the server runs this same TradeMax web app, signed in with a worker
 * token and loaded with the user's mirrored workspace (alerts, drawings, IDE scripts, setup monitor, notification
 * rules). So every alert evaluates with the app's own engine code — indicators, strategies, drawing alerts, scripts —
 * and the chart snapshot in the message is drawn by the app's own chart, whether or not any browser is open.
 *
 * The supervisor keeps it alive: restarts on crash / disconnect with back-off, a watchdog when the page's IPC socket
 * is gone, a reload after the user changes the workspace (debounced), and a daily fresh start.
 */

export interface PageLike {
  goto(url: string, o?: { waitUntil?: 'load' | 'domcontentloaded'; timeout?: number }): Promise<unknown>;
  reload(o?: { waitUntil?: 'load' | 'domcontentloaded'; timeout?: number }): Promise<unknown>;
  on(ev: 'crash' | 'close' | 'pageerror' | 'console', cb: (x?: unknown) => void): unknown;
  close(): Promise<void>;
}
export interface ContextLike {
  addCookies(c: Array<{ name: string; value: string; url: string; httpOnly?: boolean; sameSite?: 'Strict' | 'Lax' | 'None' }>): Promise<void>;
  newPage(): Promise<PageLike>;
  close(): Promise<void>;
}
export interface BrowserLike {
  newContext(o: { viewport: { width: number; height: number }; deviceScaleFactor?: number; timezoneId?: string }): Promise<ContextLike>;
  on(ev: 'disconnected', cb: () => void): unknown;
  close(): Promise<void>;
}

export type WorkerState = 'off' | 'starting' | 'running' | 'restarting' | 'stopped';

export interface WorkerOpts {
  launch: () => Promise<BrowserLike>;
  /** The app URL on the server's own port (http://127.0.0.1:PORT/). */
  url: string;
  /** A fresh worker session cookie. */
  cookie: () => { name: string; value: string };
  /** True while the worker page's IPC socket is connected. */
  connected: () => boolean;
  now?: () => number;
  log?: (line: string) => void;
  viewport?: { width: number; height: number };
  timezoneId?: string;
  /** Workspace changes are applied after this long without further changes… */
  quietMs?: number;
  /** …and at most this often… */
  minReloadMs?: number;
  /** …but at the latest this long after the first change, even if the workspace keeps changing. */
  maxWaitMs?: number;
  /** Restart back-off starts again from the shortest wait after this long without a crash. */
  stableMs?: number;
  /** Restart when the page has had no IPC socket for this long. */
  watchdogMs?: number;
  /** Fresh browser every this long (memory hygiene). */
  freshMs?: number;
  backoffMs?: number[];
}

export class AlertWorker {
  state: WorkerState = 'off';
  restarts = 0;
  startedAt?: number;
  lastReloadAt?: number;
  lastError?: string;
  private browser?: BrowserLike;
  private page?: PageLike;
  private gen = 0;
  private fails = 0;
  private pendingSince?: number;
  private lastChange?: number;
  private noSocketSince?: number;
  private tickTimer?: ReturnType<typeof setInterval>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private readonly o: Required<Omit<WorkerOpts, 'timezoneId'>> & { timezoneId?: string };

  constructor(opts: WorkerOpts) {
    this.o = {
      now: () => Date.now(),
      log: (l) => console.log(`[alert-engine] ${l}`),
      viewport: { width: 1600, height: 900 },
      quietMs: 45_000,
      minReloadMs: 120_000,
      maxWaitMs: 300_000,
      stableMs: 120_000,
      watchdogMs: 180_000,
      freshMs: 24 * 3600_000,
      backoffMs: [5_000, 30_000, 120_000, 600_000],
      ...opts,
    };
  }

  start(): void {
    if (this.state !== 'off' && this.state !== 'stopped') return;
    this.tickTimer = setInterval(() => void this.tick(), 10_000);
    void this.boot();
  }

  async stop(): Promise<void> {
    this.state = 'stopped';
    this.gen++;
    clearInterval(this.tickTimer);
    clearTimeout(this.retryTimer);
    await this.teardown();
  }

  status(): { state: WorkerState; since?: number; restarts: number; lastError?: string; lastReloadAt?: number; connected: boolean; pendingReload: boolean } {
    return { state: this.state, since: this.startedAt, restarts: this.restarts, lastError: this.lastError, lastReloadAt: this.lastReloadAt, connected: this.o.connected(), pendingReload: this.pendingSince !== undefined };
  }

  /** The user changed the workspace (alerts, drawings, rules…): pick it up once things are quiet. */
  noteStateChange(): void {
    const t = this.o.now();
    this.pendingSince ??= t;
    this.lastChange = t;
  }

  private async teardown(): Promise<void> {
    const b = this.browser;
    this.browser = undefined;
    this.page = undefined;
    if (b) await b.close().catch(() => undefined);
  }

  private async boot(): Promise<void> {
    const gen = ++this.gen;
    this.state = this.startedAt ? 'restarting' : 'starting';
    try {
      await this.teardown();
      const browser = await this.o.launch();
      if (gen !== this.gen) return void browser.close().catch(() => undefined);
      this.browser = browser;
      browser.on('disconnected', () => gen === this.gen && this.fail('browser exited'));
      const ctx = await browser.newContext({ viewport: this.o.viewport, deviceScaleFactor: 1, timezoneId: this.o.timezoneId });
      const c = this.o.cookie();
      await ctx.addCookies([{ name: c.name, value: c.value, url: this.o.url, httpOnly: true, sameSite: 'Strict' }]);
      const page = await ctx.newPage();
      this.page = page;
      page.on('crash', () => gen === this.gen && this.fail('page crashed'));
      page.on('pageerror', (e) => this.o.log(`page error: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
      await page.goto(this.o.url, { waitUntil: 'load', timeout: 120_000 });
      if (gen !== this.gen) return;
      this.state = 'running';
      this.startedAt = this.o.now();
      this.pendingSince = undefined;
      this.noSocketSince = undefined;
      this.lastError = undefined;
      this.o.log('running');
    } catch (e) {
      if (gen === this.gen) this.fail(e instanceof Error ? e.message : String(e));
    }
  }

  private fail(reason: string): void {
    if (this.state === 'stopped') return;
    this.gen++;
    this.lastError = reason;
    this.state = 'restarting';
    this.restarts++;
    const wait = this.o.backoffMs[Math.min(this.fails, this.o.backoffMs.length - 1)];
    this.fails++;
    this.o.log(`${reason} — restarting in ${Math.round(wait / 1000)} s`);
    void this.teardown();
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => void this.boot(), wait);
  }

  /** Periodic checks (exported through `tickNow` for tests). */
  async tick(): Promise<void> {
    if (this.state !== 'running') return;
    const t = this.o.now();
    if (!this.o.connected()) {
      this.noSocketSince ??= t;
      if (t - this.noSocketSince >= this.o.watchdogMs) return this.fail('the alert page lost its server connection');
    } else this.noSocketSince = undefined;
    if (this.fails && this.startedAt !== undefined && t - this.startedAt >= this.o.stableMs) this.fails = 0;
    if (this.startedAt !== undefined && t - this.startedAt >= this.o.freshMs) {
      this.o.log('daily fresh start');
      this.restarts++;
      return void this.boot();
    }
    const settled = this.lastChange !== undefined && (t - this.lastChange >= this.o.quietMs || (this.pendingSince !== undefined && t - this.pendingSince >= this.o.maxWaitMs));
    if (this.pendingSince !== undefined && settled && t - (this.lastReloadAt ?? this.startedAt ?? 0) >= this.o.minReloadMs) {
      this.pendingSince = undefined;
      this.lastReloadAt = t;
      this.o.log('workspace changed — reloading');
      try {
        await this.page?.reload({ waitUntil: 'load', timeout: 120_000 });
      } catch (e) {
        this.fail(`reload failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
}
