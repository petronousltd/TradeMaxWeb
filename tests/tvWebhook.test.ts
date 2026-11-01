import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TV_ALERT_TEMPLATE, TvBroker, TvSignal, TvSignalSource, tvSymbolKey } from '../src/exec/tvSignals';

interface HookStatus {
  enabled: boolean;
  listening: boolean;
  host: string;
  port: number;
  accepted: number;
  rejected: number;
  error?: string;
  audit: Array<{ ts: number; kind: string; text: string }>;
}
interface Hook {
  config(): { enabled: boolean; port: number; hasPassphrase: boolean; restrictToTvIps: boolean };
  setConfig(p: Record<string, unknown>): Promise<ReturnType<Hook['config']>>;
  start(): Promise<HookStatus>;
  stop(): Promise<HookStatus>;
  status(): HookStatus;
  revealPassphrase(): string;
}
const require = createRequire(import.meta.url);
const mod = require('../electron/tvSignalHook.cjs') as {
  createTvWebhook(o: { file: string; safeStorage?: unknown; send(ch: string, p: unknown): void; listenPort?: number; now?: () => number }): Hook;
  TV_IPS: string[];
};

/** Fake safeStorage: reversible, but the sealed form never contains the plain text. */
const fakeSafe = {
  isEncryptionAvailable: () => true,
  encryptString: (s: string) => Buffer.from(s, 'utf8').map((b) => b ^ 0x5a),
  decryptString: (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)).toString('utf8'),
};

function post(port: number, body: string, headers: Record<string, string> = { 'Content-Type': 'application/json' }, path = '/tv') {
  return new Promise<{ status: number; body: string }>((resolve) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { ...headers, 'Content-Length': String(Buffer.byteLength(body)) } }, (res) => {
      let t = '';
      res.on('data', (c) => (t += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: t }));
    });
    req.on('error', (e) => resolve({ status: 0, body: String(e.message) }));
    req.end(body);
  });
}
const tick = () => new Promise((r) => setTimeout(r, 20));

describe('TradingView webhook receiver (electron/tvSignalHook.cjs)', () => {
  let dir: string;
  let hook: Hook;
  let sent: Array<[string, unknown]>;
  let port: number;
  let pass: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'tvhook-'));
    sent = [];
    hook = mod.createTvWebhook({ file: join(dir, 'tv.json'), safeStorage: fakeSafe, send: (ch, p) => sent.push([ch, p]), listenPort: 0 });
  });
  afterEach(async () => {
    await hook.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  async function up() {
    const st = await hook.start();
    expect(st.listening).toBe(true);
    port = st.port;
    pass = hook.revealPassphrase();
  }
  const signals = () => sent.filter(([ch]) => ch === 'tv-signal').map(([, p]) => p as TvSignal);

  it('is disabled by default and listens only on 127.0.0.1', async () => {
    expect(hook.config().enabled).toBe(false);
    expect(hook.config().port).toBe(8790);
    expect(hook.status().listening).toBe(false);
    await up();
    expect(hook.status().host).toBe('127.0.0.1');
    expect(pass.length).toBeGreaterThanOrEqual(24);
    // stored sealed, never in plain text
    expect(readFileSync(join(dir, 'tv.json'), 'utf8')).not.toContain(pass);
  });

  it('accepts a JSON alert with strategy placeholders resolved', async () => {
    await up();
    const r = await post(port, JSON.stringify({ passphrase: pass, symbol: 'CME_MINI:ES1!', action: 'buy', qty: '2', price: '5012.25', sl: '5000', comment: 'go' }));
    expect(r.status).toBe(200);
    await tick();
    const [s] = signals();
    expect(s).toMatchObject({ symbol: 'CME_MINI:ES1!', action: 'buy', qty: 2, price: 5012.25, sl: 5000, comment: 'go' });
    expect(typeof s.id).toBe('string');
    expect(typeof s.ts).toBe('number');
  });

  it('accepts a text/plain key=value alert and market_position flat → close', async () => {
    await up();
    const r = await post(port, `passphrase=${pass} ticker=NQ1! action=sell market_position=flat`, { 'Content-Type': 'text/plain; charset=utf-8' });
    expect(r.status).toBe(200);
    await tick();
    expect(signals()[0]).toMatchObject({ symbol: 'NQ1!', action: 'close' });
  });

  it('treats unsubstituted placeholders as missing and rejects an unknown action', async () => {
    await up();
    const r = await post(port, JSON.stringify({ passphrase: pass, action: '{{strategy.order.action}}', qty: '{{strategy.order.contracts}}' }));
    expect(r.status).toBe(400);
    const ok = await post(port, JSON.stringify({ passphrase: pass, action: 'long', qty: '{{strategy.order.contracts}}', id: '{{strategy.order.id}}-x' }));
    expect(ok.status).toBe(200);
    await tick();
    expect(signals()[0].qty).toBeUndefined();
    expect(signals()[0].id.startsWith('h:')).toBe(true);
  });

  it('rejects a wrong or missing passphrase with 401 and audits without the passphrase', async () => {
    await up();
    const bad = await post(port, JSON.stringify({ passphrase: 'not-the-secret-xyz', action: 'buy' }));
    expect(bad.status).toBe(401);
    const none = await post(port, JSON.stringify({ action: 'buy' }));
    expect(none.status).toBe(401);
    expect(signals()).toHaveLength(0);
    const st = hook.status();
    expect(st.rejected).toBe(2);
    expect(st.audit.some((e) => /passphrase/.test(e.text))).toBe(true);
    expect(JSON.stringify(st)).not.toContain('not-the-secret-xyz');
  });

  it('never leaks the passphrase into sent events, responses or status', async () => {
    await up();
    const r1 = await post(port, JSON.stringify({ passphrase: pass, action: 'buy', comment: 'x' }));
    const r2 = await post(port, `garbage passphrase=${pass}`, { 'Content-Type': 'text/plain' });
    await tick();
    expect(r2.status).toBe(400);
    for (const s of [JSON.stringify(sent), r1.body, r2.body, JSON.stringify(hook.status()), JSON.stringify(hook.config())]) expect(s).not.toContain(pass);
  });

  it('refuses oversized bodies (413), wrong content-type (415), browser origins (403), other paths (404)', async () => {
    await up();
    const big = await post(port, JSON.stringify({ passphrase: pass, action: 'buy', comment: 'x'.repeat(17 * 1024) }));
    expect(big.status).toBe(413);
    expect((await post(port, '{}', { 'Content-Type': 'application/x-www-form-urlencoded' })).status).toBe(415);
    expect((await post(port, JSON.stringify({ passphrase: pass, action: 'buy' }), { 'Content-Type': 'text/plain', Origin: 'https://evil.example' })).status).toBe(403);
    expect((await post(port, '{}', { 'Content-Type': 'application/json' }, '/other')).status).toBe(404);
    await tick();
    expect(signals()).toHaveLength(0);
  });

  it('rate-limits to 30 requests per minute (429)', async () => {
    await up();
    const codes: number[] = [];
    for (let i = 0; i < 32; i++) codes.push((await post(port, JSON.stringify({ passphrase: pass, action: 'buy', id: `a${i}` }))).status);
    expect(codes.slice(0, 30).every((c) => c === 200)).toBe(true);
    expect(codes[30]).toBe(429);
    expect(codes[31]).toBe(429);
  });

  it('drops duplicate alert ids without forwarding them twice', async () => {
    await up();
    const body = JSON.stringify({ passphrase: pass, action: 'buy', id: 'L-1' });
    expect((await post(port, body)).status).toBe(200);
    const again = await post(port, body);
    expect(again.status).toBe(200);
    expect(JSON.parse(again.body).duplicate).toBe(true);
    await tick();
    expect(signals()).toHaveLength(1);
  });

  it('restricts to TradingView IPs via the tunnel header when enabled', async () => {
    await up();
    await hook.setConfig({ restrictToTvIps: true, enabled: true });
    port = hook.status().port;
    const body = JSON.stringify({ passphrase: pass, action: 'buy', id: 'ip1' });
    expect((await post(port, body)).status).toBe(403);
    expect((await post(port, body, { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' })).status).toBe(403);
    expect((await post(port, body, { 'Content-Type': 'application/json', 'CF-Connecting-IP': mod.TV_IPS[0] })).status).toBe(200);
  });

  it('validates the port and persists config', async () => {
    await expect(hook.setConfig({ port: 80 })).rejects.toThrow();
    await hook.setConfig({ port: 8791 });
    expect(hook.config().port).toBe(8791);
    expect(hook.status().listening).toBe(false); // still disabled
    const again = mod.createTvWebhook({ file: join(dir, 'tv.json'), safeStorage: fakeSafe, send: () => undefined });
    expect(again.config().port).toBe(8791);
    expect(again.config().enabled).toBe(false);
  });
});

describe('TvSignalSource', () => {
  function setup(o: { price?: number; tick?: number; stopTicks?: number; stopPct?: number; qty?: number; position?: { side: string } } = {}) {
    const calls: Array<{ op: string; args: unknown[] }> = [];
    const notes: string[] = [];
    const broker: TvBroker & { position?: unknown } = {
      enterChecked: (...args) => (calls.push({ op: 'enter', args }), undefined),
      flatten: (...args) => void calls.push({ op: 'flatten', args }),
      position: o.position,
    };
    const sources: string[] = [];
    const src = new TvSignalSource({
      router: {
        for: (s) => {
          sources.push(s);
          return broker;
        },
      },
      chartSymbol: () => 'ES1!',
      lastPrice: () => o.price,
      tickSize: () => o.tick,
      defaults: { qty: o.qty ?? 1, stopTicks: o.stopTicks, stopPct: o.stopPct },
      notify: (t) => void notes.push(t),
    });
    return { src, calls, notes, sources };
  }
  const sig = (x: Partial<TvSignal>): TvSignal => ({ id: Math.random().toString(36), ts: 0, action: 'buy', ...x });

  it('routes through the tv source with the default qty and a stop from stopTicks', () => {
    const { src, calls, sources } = setup({ price: 5000, tick: 0.25, stopTicks: 8 });
    const r = src.handle(sig({ action: 'buy' }));
    expect(r).toMatchObject({ status: 'entered', side: 'long', qty: 1, stop: 4998 });
    expect(sources).toEqual(['tv']);
    expect(calls[0]).toEqual({ op: 'enter', args: ['long', 1, 4998, undefined, 'tv'] });
  });

  it('computes a percent stop for shorts, rounded to the tick away from the entry', () => {
    const { src, calls } = setup({ price: 101, tick: 0.25, stopPct: 1 });
    expect(src.handle(sig({ action: 'sell', qty: 3 }))).toMatchObject({ status: 'entered', side: 'short', qty: 3 });
    expect(calls[0].args[2]).toBe(102.25); // 102.01 → ceil to tick
  });

  it('uses the alert sl / tp and the alert price when no last price', () => {
    const { src, calls } = setup({ stopPct: 1 });
    src.handle(sig({ action: 'buy', sl: 90, tp: 120, price: 100 }));
    expect(calls[0].args).toEqual(['long', 1, 90, 120, 'tv']);
  });

  it('rejects an entry when no stop can be computed, and a stop on the wrong side', () => {
    const { src, calls, notes } = setup({ price: 100 });
    expect(src.handle(sig({ action: 'buy' })).status).toBe('rejected');
    expect(notes[0]).toMatch(/without a stop/);
    const p = setup({}); // no price, no sl
    expect(p.src.handle(sig({ action: 'sell' })).status).toBe('rejected');
    expect(src.handle(sig({ action: 'buy', sl: 101 })).status).toBe('rejected');
    expect(calls).toHaveLength(0);
  });

  it('ignores duplicates by id', () => {
    const { src, calls } = setup({ price: 100, stopPct: 1 });
    expect(src.handle(sig({ id: 'x' })).status).toBe('entered');
    expect(src.handle(sig({ id: 'x' })).status).toBe('duplicate');
    expect(calls).toHaveLength(1);
  });

  it('filters by chart symbol, ignoring the exchange prefix and case', () => {
    expect(tvSymbolKey('CME_MINI:es1!')).toBe('ES1!');
    const { src, calls } = setup({ price: 100, stopPct: 1 });
    expect(src.handle(sig({ symbol: 'CME_MINI:es1!' })).status).toBe('entered');
    expect(src.handle(sig({ symbol: 'NQ1!' })).status).toBe('ignored');
    expect(calls).toHaveLength(1);
  });

  it('close / flat flatten; an opposite signal while in a position only flattens', () => {
    const a = setup({ price: 100, stopPct: 1 });
    expect(a.src.handle(sig({ action: 'close' })).status).toBe('flattened');
    expect(a.src.handle(sig({ action: 'flat' })).status).toBe('flattened');
    expect(a.calls.map((c) => c.op)).toEqual(['flatten', 'flatten']);
    const b = setup({ price: 100, stopPct: 1, position: { side: 'long' } });
    expect(b.src.handle(sig({ action: 'sell' })).status).toBe('flattened');
    expect(b.src.handle(sig({ action: 'buy' })).status).toBe('ignored');
    expect(b.calls.map((c) => c.op)).toEqual(['flatten']);
  });

  it('reports a refusal from the live gate and rejects malformed input', () => {
    const notes: string[] = [];
    const src = new TvSignalSource({
      router: () => ({ for: () => ({ enterChecked: () => 'daily loss limit', flatten: () => undefined }) }),
      chartSymbol: () => 'ES1!',
      lastPrice: () => 100,
      defaults: { qty: 1, stopPct: 1 },
      notify: (t) => void notes.push(t),
    });
    expect(src.handle(sig({}))).toMatchObject({ status: 'rejected', reason: 'daily loss limit' });
    expect(src.handle({ action: 'nuke', id: 'q' }).status).toBe('rejected');
    expect(notes.length).toBe(2);
  });

  it('ships a JSON alert template with the passphrase placeholder', () => {
    expect(() => JSON.parse(TV_ALERT_TEMPLATE)).not.toThrow();
    expect(TV_ALERT_TEMPLATE).toContain('PASTE_PASSPHRASE_HERE');
    expect(TV_ALERT_TEMPLATE).toContain('{{strategy.order.action}}');
  });
});
