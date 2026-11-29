import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CAPTION_MAX, fmtPx, formatFor, planRR, priceDecimals, type NotifyEvent } from '../src/notify/message';
import { buildPayload, DEFAULT_OUTBOX, filterReason, Outbox, type OutboxSettings, type SendPayload, type Transport } from '../src/notify/outbox';

const require = createRequire(import.meta.url);
const main = require('../electron/notifyOut.cjs') as {
  registerNotifyOut: (d: unknown) => void;
  checkTelegram: (c: unknown) => { value?: unknown; error?: string };
  checkWhatsApp: (c: unknown) => { value?: { to: string; phoneId?: string }; error?: string };
  checkEmail: (c: unknown) => { value?: Record<string, unknown>; error?: string };
  checkSend: (p: unknown) => { value?: { image?: Buffer; caption: string }; error?: string };
  multipart: (f: Record<string, string | undefined>, file?: { field: string; name: string; type: string; data: Buffer }) => { body: Buffer; type: string };
};

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)]).toString('base64');
const TOKEN = '123456789:AAEhBP0av18KZ9v2b1example_token_abcdEF';

const plan: NotifyEvent = {
  kind: 'manual',
  source: 'Prop long / short',
  title: 'Prop long',
  status: 'TRADE PLAN',
  symbol: 'BTCUSDT',
  feed: 'binance',
  feedLabel: 'Binance USD-M futures',
  tfMs: 300_000,
  ts: Date.UTC(2026, 10, 28, 14, 5),
  plan: { side: 'long', entry: 67250, stop: 66980, target: 67900, riskUsd: 50, profitUsd: 120.37, stake: { notional: 12453.7, stake: 622.69, lev: 20, qty: 0.1852, unitName: 'BTC', liq: 64100 } },
};

describe('message formatting', () => {
  it('Telegram HTML: plan, R:R, $ risk / target, stake & leverage, source', () => {
    const { caption, text } = formatFor('telegram', plan);
    expect(caption).toBe(text);
    expect(text).toContain('🟢 <b>LONG · BTCUSDT · 5m</b> — TRADE PLAN');
    expect(text).toContain('Entry <code>67,250.00</code>');
    expect(text).toContain('Stop <code>66,980.00</code> (−0.40%)');
    expect(text).toContain('Target <code>67,900.00</code> (+0.97%)');
    expect(text).toContain('R:R <b>2.41</b>');
    expect(text).toContain('risk <b>$50.00</b>');
    expect(text).toContain('target <b>$120.37</b>');
    expect(text).toContain('stake <b>$622.69</b> @ <b>20×</b>');
    expect(text).toContain('Binance USD-M futures');
    expect(text).toContain('2026-11-28 14:05 UTC');
    expect(text).toContain('notification only, not an order');
  });

  it('WhatsApp uses *bold* and neutralises markup in free text', () => {
    const { text } = formatFor('whatsapp', { ...plan, body: 'note *x* _y_' });
    expect(text).toContain('*LONG · BTCUSDT · 5m*');
    expect(text).not.toContain('<b>');
    expect(text).toContain('*​x*​');
  });

  it('escapes HTML from alert text', () => {
    const { text } = formatFor('telegram', { kind: 'ide', source: 'My <script>', title: 'a < b & c', ts: 0 });
    expect(text).toContain('a &lt; b &amp; c');
    expect(text).not.toContain('<script>');
  });

  it('long text: caption ≤ 1024 with balanced tags, full text in the second message', () => {
    const e = { ...plan, body: 'x'.repeat(1400) };
    const { caption, text } = formatFor('telegram', e);
    expect(caption.length).toBeLessThanOrEqual(CAPTION_MAX);
    expect(text.length).toBeGreaterThan(CAPTION_MAX);
    expect(caption).toContain('Entry');
    expect((caption.match(/<b>/g) ?? []).length).toBe((caption.match(/<\/b>/g) ?? []).length);
  });

  it('price R:R first, the net R:R after spread & fees beside it', () => {
    const { text } = formatFor('telegram', { ...plan, plan: { ...plan.plan!, rr: 2, rrNet: 0.72 } });
    expect(text).toContain('R:R <b>2.00</b> (0.72 after spread & fees)');
  });

  it('flags a box with the stop on the wrong side', () => {
    const { text } = formatFor('telegram', { ...plan, plan: { side: 'short', entry: 100, stop: 90, target: 80 } });
    expect(text).toContain('wrong side');
  });

  it('decimals follow the price and the tick', () => {
    expect(priceDecimals(1.08523, 0.00001)).toBe(5);
    expect(priceDecimals(67250, 10)).toBe(2);
    expect(fmtPx(0.000123)).toBe('0.00012300');
    expect(planRR({ side: 'long', entry: 10, stop: 9, target: 13 })).toBe(3);
  });
});

describe('filters (strategy / feed multi-select)', () => {
  const s = (p: Partial<OutboxSettings>): OutboxSettings => ({ ...DEFAULT_OUTBOX, ...p });
  const ev: NotifyEvent & { stage?: string } = { kind: 'setup', stage: 'triggered', source: 'ICC', title: 'ICC', symbol: 'BTC', feed: 'hyperliquid', ts: 0 };
  it('passes with the defaults (all strategies, all feeds)', () => expect(filterReason(ev, s({}))).toBeUndefined());
  it('only the ticked strategies', () => {
    expect(filterReason(ev, s({ strategies: { all: false, list: ['ICC', 'CRT'] } }))).toBeUndefined();
    expect(filterReason(ev, s({ strategies: { all: false, list: ['CRT'] } }))).toMatch(/strategy/);
  });
  it('only the ticked feeds (several at once)', () => {
    const f = { all: false, list: ['okx', 'hyperliquid'] };
    expect(filterReason(ev, s({ feeds: f }))).toBeUndefined();
    expect(filterReason({ ...ev, feed: 'okx' }, s({ feeds: f }))).toBeUndefined();
    expect(filterReason({ ...ev, feed: 'binance' }, s({ feeds: f }))).toMatch(/feed/);
  });
  it('symbols, event types, kinds, quiet hours; manual sends skip filters', () => {
    expect(filterReason(ev, s({ symbols: 'eth, btc' }))).toBeUndefined();
    expect(filterReason(ev, s({ symbols: 'ETH' }))).toMatch(/symbol/);
    expect(filterReason({ ...ev, stage: 'forming' }, s({}))).toMatch(/forming/);
    expect(filterReason(ev, s({ kinds: { ...DEFAULT_OUTBOX.kinds, setup: false } }))).toMatch(/off/);
    const night = new Date(2026, 0, 1, 23, 30);
    expect(filterReason(ev, s({ quiet: { on: true, start: '22:00', end: '07:00' } }), night)).toBe('quiet hours');
    expect(filterReason({ ...ev, kind: 'manual' }, s({ strategies: { all: false, list: [] } }))).toBeUndefined();
  });
});

const memKV = () => {
  const m = new Map<string, string>();
  return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v) };
};
const fakeTransport = (fail = false) => {
  const sent: SendPayload[] = [];
  const t: Transport = {
    status: async () => ({ desktop: true, telegram: { configured: true }, whatsapp: { configured: true, mode: 'cloud' } }),
    send: async (p) => {
      sent.push(p);
      return fail ? { ok: false, error: 'boom', retryable: false } : { ok: true, imageSent: !!p.image };
    },
  };
  return { t, sent };
};

describe('outbox: rate limit, de-dup, image, log', () => {
  it('rate limit holds the extra alerts, queues them and sends them first once the limit allows', async () => {
    const { t, sent } = fakeTransport();
    let now = 1_000_000;
    const ob = new Outbox(t, memKV(), () => now);
    ob.settings.channels.telegram = true;
    ob.settings.perMinute = 2;
    ob.save();
    await ob.refreshStatus();
    for (let i = 0; i < 3; i++) await ob.emit({ kind: 'strategy', source: 'Flow pack', title: `a${i}`, ts: now });
    expect(sent).toHaveLength(2);
    expect(ob.log[0].status).toBe('held');
    expect(ob.queued).toBe(1);
    now += 61_000;
    await ob.emit({ kind: 'strategy', source: 'Flow pack', title: 'later', ts: now });
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveLength(4); // the held a2 first, then "later"
    expect(ob.queued).toBe(0);
  });

  it('same dedupe key is sent once inside the window', async () => {
    const { t, sent } = fakeTransport();
    const ob = new Outbox(t, memKV(), () => 5);
    ob.settings.channels.whatsapp = true;
    await ob.refreshStatus();
    await ob.emit({ kind: 'drawing', source: 'Drawing alerts', title: 'x', ts: 0, dedupeKey: 'k' });
    await ob.emit({ kind: 'drawing', source: 'Drawing alerts', title: 'x', ts: 0, dedupeKey: 'k' });
    expect(sent).toHaveLength(1);
  });

  it('attaches the chart only when the chart shows that market', async () => {
    const { t, sent } = fakeTransport();
    const ob = new Outbox(t, memKV(), () => 0);
    ob.settings.channels.telegram = true;
    await ob.refreshStatus();
    ob.snapshot = async () => PNG;
    ob.context = () => ({ symbol: 'BTCUSDT', feed: 'binance' });
    await ob.emit({ kind: 'setup', source: 'ICC', title: 'ICC', symbol: 'BTC-USDT', feed: 'binance', ts: 0, entry: true });
    await ob.emit({ kind: 'setup', source: 'ICC', title: 'ICC', symbol: 'ETH', feed: 'okx', ts: 1, entry: true });
    expect(sent[0].image).toBe(PNG);
    expect(sent[1].image).toBeUndefined();
    expect(sent[1].text).toContain('no chart image');
  });

  it('failed sends stay in the log with retry; nothing is sent without a channel on', async () => {
    const { t, sent } = fakeTransport(true);
    const ob = new Outbox(t, memKV(), () => 0);
    await ob.refreshStatus();
    await ob.emit({ kind: 'ide', source: 'x', title: 'y', ts: 0 });
    expect(sent).toHaveLength(0);
    ob.settings.channels.telegram = true;
    const [e] = await ob.emit({ kind: 'ide', source: 'x', title: 'y', ts: 0 });
    expect(e.status).toBe('failed');
    expect(ob.canRetry(e.id)).toBe(true);
    await ob.retry(e.id);
    expect(e.attempts).toBe(2);
    expect(JSON.stringify(ob.log)).not.toContain(PNG);
  });
});

describe('IPC payload', () => {
  it('buildPayload strips the data: prefix and keeps caption + text', () => {
    const p = buildPayload('telegram', plan, `data:image/png;base64,${PNG}`);
    expect(p.channel).toBe('telegram');
    expect(p.image).toBe(PNG);
    expect(p.caption.length).toBeLessThanOrEqual(1024);
    expect(Object.keys(p).sort()).toEqual(['caption', 'channel', 'image', 'text']);
    expect(buildPayload('whatsapp', plan)).not.toHaveProperty('image');
  });

  it('main process accepts the payload and rejects bad ones', () => {
    const ok = main.checkSend(buildPayload('telegram', plan, PNG));
    expect(ok.error).toBeUndefined();
    expect(ok.value!.image!.readUInt32BE(0)).toBe(0x89504e47);
    expect(main.checkSend({ channel: 'sms', text: 'x' }).error).toMatch(/channel/);
    expect(main.checkSend({ channel: 'telegram', image: Buffer.from('GIF89a....').toString('base64') }).error).toMatch(/PNG/);
    expect(main.checkSend({ channel: 'telegram' }).error).toMatch(/Nothing/);
  });

  it('credential checks', () => {
    expect(main.checkTelegram({ token: TOKEN, chatId: '-1001234567' }).error).toBeUndefined();
    expect(main.checkTelegram({ token: 'nope', chatId: '1' }).error).toMatch(/token/);
    expect(main.checkWhatsApp({ mode: 'cloud', token: 'EAAG'.padEnd(40, 'x'), phoneId: '1234567890', to: '+234 801 234 5678' }).value?.to).toBe('2348012345678');
    expect(main.checkWhatsApp({ mode: 'callmebot', apiKey: '123456', to: '12' }).error).toMatch(/international/);
  });

  it('multipart body carries the fields and the PNG', () => {
    const mp = main.multipart({ chat_id: '42', caption: 'hi' }, { field: 'photo', name: 'chart.png', type: 'image/png', data: Buffer.from(PNG, 'base64') });
    const b = mp.body.toString('latin1');
    const boundary = mp.type.split('boundary=')[1];
    expect(b).toContain(`--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n42\r\n`);
    expect(b).toContain('name="photo"; filename="chart.png"\r\nContent-Type: image/png');
    expect(b.endsWith(`--${boundary}--\r\n`)).toBe(true);
  });
});

describe('main process sender (mocked network)', () => {
  const setup = (respond: (url: string, init: RequestInit) => { status: number; body: unknown }) => {
    const handlers = new Map<string, (...a: unknown[]) => unknown>();
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmnotify-'));
    let t = 0;
    main.registerNotifyOut({
      ipcMain: { handle: (n: string, f: (...a: unknown[]) => unknown) => handlers.set(n, f) },
      net: {
        fetch: vi.fn(async (url: string, init: RequestInit) => {
          calls.push({ url, init });
          const r = respond(url, init);
          return { status: r.status, ok: r.status < 300, text: async () => JSON.stringify(r.body) };
        }),
      },
      safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(`enc:${s}`), decryptString: (b: Buffer) => b.toString().slice(4) },
      userData: dir,
      now: () => (t += 5000),
    });
    const call = (n: string, ...a: unknown[]) => handlers.get(n)!({}, ...a) as Promise<Record<string, unknown>>;
    return { call, calls, dir };
  };

  it('Telegram: sendPhoto then sendMessage; status never returns the token; errors are scrubbed', async () => {
    const { call, calls } = setup((url) => (url.includes('sendMessage') ? { status: 400, body: { ok: false, description: `bad bot${TOKEN}` } } : { status: 200, body: { ok: true } }));
    const st = await call('notify-set', 'telegram', { token: TOKEN, chatId: '123456789' });
    expect(JSON.stringify(st)).not.toContain(TOKEN);
    const long = buildPayload('telegram', { ...plan, body: 'y'.repeat(1500) }, PNG);
    const r = await call('notify-send', long);
    expect(calls[0].url).toMatch(/^https:\/\/api\.telegram\.org\/bot.+\/sendPhoto$/);
    expect(calls[1].url).toMatch(/sendMessage$/);
    expect(r.ok).toBe(false);
    expect(String(r.error)).not.toContain(TOKEN);
  });

  it('WhatsApp Cloud: uploads the PNG, sends the image by media id; 24 h window error explained', async () => {
    const { call, calls } = setup((url, init) =>
      url.endsWith('/media') ? { status: 200, body: { id: 'MEDIA1' } } : String(init.body).includes('"type":"text"') ? { status: 400, body: { error: { code: 131047, message: 're-engagement' } } } : { status: 200, body: { messages: [{ id: 'x' }] } },
    );
    await call('notify-set', 'whatsapp', { mode: 'cloud', token: 'EAAG'.padEnd(60, 'z'), phoneId: '1234567890', to: '+2348012345678' });
    const ok = await call('notify-send', buildPayload('whatsapp', plan, PNG));
    expect(ok.ok).toBe(true);
    expect(calls[0].url).toBe('https://graph.facebook.com/v21.0/1234567890/media');
    expect(JSON.parse(String(calls[1].init.body))).toMatchObject({ to: '2348012345678', type: 'image', image: { id: 'MEDIA1' } });
    expect((calls[1].init.headers as Record<string, string>).Authorization).toMatch(/^Bearer /);
    const bad = await call('notify-send', buildPayload('whatsapp', { ...plan, body: 'z'.repeat(1500) }, PNG));
    expect(String(bad.error)).toMatch(/24 h/);
  });

  it('refuses to send before a channel is connected', async () => {
    const { call, calls } = setup(() => ({ status: 200, body: {} }));
    const r = await call('notify-send', { channel: 'telegram', text: 'hi' });
    expect(r.error).toMatch(/Connect Telegram/);
    expect(calls).toHaveLength(0);
  });
});

import { liveSignals, planFromText, publishRules, rulesFor, signalLine, STRATEGIES, strategyOfText } from '../src/notify/rules';

describe('chart strategies: names, plan from the alert, rules checker', () => {
  it('maps each strategy alert prefix to its ribbon name', () => {
    const cases: Array<[string, string]> = [
      ['ICC · EURUSD · Continuation BUY 1.08500 · stop 1.08200 · half off 1.087 · target 1.09100', 'ICC'],
      ['CDX LONG on BTCUSDT 5m', 'CDX'],
      ['📢 TradeMax CRT 4H BULL 🟢 | BTC\n⚖️ TP1 (50%): 1', 'CRT'],
      ['CRT·IRL · BTC 5m · BUY', 'CRT·IRL'],
      ['CRT·IRL scan · BTC 5m · LONG', 'CRT·IRL'],
      ['CRT·Loc · BTC 5m · x', 'CRT lessons'],
      ['MSNR · BTC', 'MSNR'],
      ['🎯 FLIP opportunity · A · BUY BTC @ 1', 'FLIP'],
      ['EB Play · BTC 5m · TP', 'Engulfing Bar'],
      ['Sweeps + IFVG · BTC 1m · x', 'Sweeps & IFVGs'],
      ['Harmonics · bullish Gartley · BTC', 'Book patterns'],
      ['Elliott options · BTC · x', 'Option tactics'],
      ['Alchemist · BUY · BTC', 'Alchemy'],
      ['ERL/IRL · v2 · BTC 5m · BUY', 'ERL/IRL versions'],
      [signalLine('9:30 ORB', 'NQ', 1, 100, 99, 102), '9.30 Opening Range'],
      [signalLine('HA Doji', 'NQ', -1, 100, 101), '1m HA Doji Scalper'],
      [signalLine('Session IFVG', 'NQ', 1, 100, 99), 'Session Liquidity IFVG'],
      [signalLine('5-Step OTE', 'NQ', 1, 100, 99), '5-Step OTE'],
      [signalLine('NY 9AM FVG', 'NQ', 1, 100, 99), 'NY 9AM FVG scalp'],
      [signalLine('DRT', 'NQ', 1, 100, 99), 'DRT'],
    ];
    for (const [t, n] of cases) expect(strategyOfText(t), t).toBe(n);
    expect(strategyOfText('[Setups] 🟢 TRIGGERED — x')).toBeUndefined();
    expect(strategyOfText('iceberg bid ×3 refills @ 19793')).toBeUndefined();
    expect(new Set(STRATEGIES.map((s) => s.name)).size).toBe(STRATEGIES.length);
  });

  it('reads the plan written in an alert', () => {
    expect(planFromText('ICC · EURUSD · Continuation BUY 1.08500 · stop 1.08200 · half off 1.08700 · target 1.09100')).toEqual({ side: 'long', entry: 1.085, stop: 1.082, target: 1.091 });
    expect(planFromText('📍 CRT 4H BTC (Model 1)\n🔹 SELL LIMIT: 67,250.5\n🔴 SL: 67,900\n🎯 TP1: 66,100')).toEqual({ side: 'short', entry: 67250.5, stop: 67900, target: 66100 });
    expect(planFromText(signalLine('HA Doji', 'NQ', -1, 100, 101, 98))).toEqual({ side: 'short', entry: 100, stop: 101, target: 98 });
    expect(planFromText('MSNR · BTC · level touched')).toBeUndefined();
    expect(planFromText('BUY @ 100 · SL 105')).toBeUndefined(); // stop on the wrong side
  });

  it('the rules checker goes into the message', () => {
    publishRules('5-Step OTE', '5-STEP OTE · bullish', ['✓ 1 HTF bias bullish', '… 4 waiting for the break of structure', '✗ 5 no fill'], 1000);
    const r = rulesFor('5-Step OTE', 2000)!;
    expect(rulesFor('5-Step OTE', 1000 + 11 * 60_000)).toBeUndefined();
    const { text } = formatFor('telegram', { kind: 'strategy', source: '5-Step OTE', title: '5-Step OTE', ts: 0, rules: r, plan: { side: 'long', entry: 100, stop: 99, target: 103 } });
    expect(text).toContain('📋 <b>Rules — 5-STEP OTE · bullish</b>');
    expect(text).toContain('✓ 1 HTF bias bullish');
    expect(text).toContain('… 4 waiting for the break of structure');
  });

  it('new-signal alerts: the first run and replays only remember', () => {
    const st = {};
    const out: string[] = [];
    liveSignals(st, [{ key: 'a', text: 'A' }], true, (t) => out.push(t));
    liveSignals(st, [{ key: 'a', text: 'A' }, { key: 'b', text: 'B' }], false, (t) => out.push(t));
    liveSignals(st, [{ key: 'a', text: 'A' }, { key: 'b', text: 'B' }, { key: 'c', text: 'C' }], true, (t) => out.push(t));
    expect(out).toEqual(['C']);
  });

  it('strategy filter: only the ticked chart strategies go out', () => {
    const s = { ...DEFAULT_OUTBOX, strategies: { all: false, list: ['ICC', 'CRT'] } };
    expect(filterReason({ kind: 'strategy', source: 'ICC', title: 'ICC', ts: 0 }, s)).toBeUndefined();
    expect(filterReason({ kind: 'strategy', source: 'MSNR', title: 'MSNR', ts: 0 }, s)).toMatch(/not selected/);
  });
});

import { eventOfText } from '../src/notify/rules';

describe('POI·CISD: only when the CISD shows', () => {
  const line = (ev: string, words: string) => `POI·CISD · GC-PERP 15m · ${words} · {"event":"${ev}","symbol":"GC-PERP"}`;
  it('reads the stage of each POI·CISD alert', () => {
    expect(eventOfText('POI·CISD', line('PC_CISD', 'CISD · BUY limit 3680 · SL 3670 · TP 3710'))).toBe('cisd');
    expect(eventOfText('POI·CISD', line('PC_SWEEP', 'Mitigation low swept 3675 · waiting for the CISD'))).toBe('sweep');
    expect(eventOfText('POI·CISD', line('PC_LEG', '1h bullish BOS 3700'))).toBe('leg');
    expect(eventOfText('POI·CISD', 'POI·CISD scan · GC 15m · LONG CISD · x')).toBe('cisd');
    expect(eventOfText('ICC', 'ICC · x')).toBeUndefined();
  });
  it('default: the CISD goes out, the other stages are held back', () => {
    const s = DEFAULT_OUTBOX;
    expect(s.strategyEvents['POI·CISD']).toEqual(['cisd']);
    expect(filterReason({ kind: 'strategy', stage: 'cisd', source: 'POI·CISD', title: 'x', ts: 0 } as never, s)).toBeUndefined();
    expect(filterReason({ kind: 'strategy', stage: 'sweep', source: 'POI·CISD', title: 'x', ts: 0 } as never, s)).toMatch(/sweep/);
    expect(filterReason({ kind: 'strategy', stage: 'fill', source: 'ICC', title: 'x', ts: 0 } as never, s)).toBeUndefined();
  });
});

describe('check a real alert (full rules path)', () => {
  it('says sent, or names the rule that blocks it, and lists held-back alerts', async () => {
    const { t, sent } = fakeTransport();
    const ob = new Outbox(t, memKV(), () => Date.UTC(2026, 10, 28, 12));
    ob.context = () => ({ symbol: 'GC-PERP', feed: 'vest' });
    await ob.refreshStatus();
    expect((await ob.checkRealPath('ICC', 'strategy')).text).toMatch(/no channel/);
    ob.settings.channels.telegram = true;
    ob.settings.feeds = { all: false, list: ['deriv', 'vest'] };
    const ok = await ob.checkRealPath('ICC', 'strategy');
    expect(ok.ok).toBe(true);
    expect(sent[0].text).toContain('rules check');
    ob.settings.feeds = { all: false, list: ['deriv'] };
    const bad = await ob.checkRealPath('ICC', 'strategy');
    expect(bad.ok).toBe(false);
    expect(bad.text).toMatch(/feed “vest” not selected/);
    expect(ob.skipped[0].reason).toMatch(/feed/);
  });
});

describe('POI·CISD prefix is not a CISD', () => {
  it('fill and TP lines keep their own stage', () => {
    expect(eventOfText('POI·CISD', 'POI·CISD · GC 15m · BUY filled 3680 · {"event":"PC_FILLED"}')).toBe('fill');
    expect(eventOfText('POI·CISD', 'POI·CISD · GC 15m · TP +2R · {"event":"PC_TP"}')).toBe('exit');
  });
});

import net from 'node:net';
const mail = require('../electron/notifyEmail.cjs') as {
  buildMime: (o: { from: string; to: string; subject: string; html: string; png?: Buffer; now?: Date; id?: string }) => string;
  smtpSend: (o: Record<string, unknown>) => Promise<boolean>;
};

describe('email alerts', () => {
  it('subject and HTML body carry the plan and the inline chart', () => {
    const { caption, text } = formatFor('email', plan);
    expect(caption).toBe('[TradeMax] LONG BTCUSDT · Prop long — TRADE PLAN');
    expect(text).toContain('<img src="cid:chart"');
    expect(text).toContain('Entry <code>67,250.00</code>');
    expect(text).toContain('stake <b>$622.69</b>');
  });

  it('MIME: encoded subject, HTML + text parts, the PNG inline as cid:chart', () => {
    const m = mail.buildMime({ from: 'me@gmail.com', to: 'me@gmail.com', subject: '[TradeMax] LONG · ICC — SIGNAL', html: '<b>Entry</b> 1', png: Buffer.from(PNG, 'base64'), id: 'x1', now: new Date(Date.UTC(2026, 10, 28)) });
    expect(m).toContain('Subject: =?UTF-8?B?');
    expect(m).toContain('Content-Type: multipart/related; boundary="rel_x1"');
    expect(m).toContain('Content-Type: text/html; charset=UTF-8');
    expect(m).toContain('Content-ID: <chart>');
    expect(m.split('\r\n').every((l) => l.length <= 998 && !l.startsWith('.'))).toBe(true);
    expect(Buffer.from(m.split('Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n')[1].split('\r\n--')[0].replace(/\r\n/g, ''), 'base64').toString()).toBe('Entry 1');
  });

  it('SMTP conversation: EHLO, AUTH PLAIN, MAIL, RCPT, DATA', async () => {
    const seen: string[] = [];
    const server = net.createServer((c) => {
      let data = false;
      let buf = '';
      c.write('220 test ESMTP\r\n');
      c.on('data', (d) => {
        buf += d.toString();
        let i;
        while ((i = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (data) {
            if (line === '.') {
              data = false;
              c.write('250 queued\r\n');
            }
            continue;
          }
          seen.push(line.split(' ')[0]);
          if (line.startsWith('EHLO')) c.write('250-test\r\n250 AUTH PLAIN\r\n');
          else if (line.startsWith('AUTH PLAIN')) c.write(Buffer.from(line.slice(11), 'base64').toString() === '\0me@x.com\0pw12' ? '235 ok\r\n' : '535 bad\r\n');
          else if (line.startsWith('MAIL') || line.startsWith('RCPT')) c.write('250 ok\r\n');
          else if (line === 'DATA') {
            data = true;
            c.write('354 go\r\n');
          } else if (line === 'QUIT') c.end('221 bye\r\n');
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as net.AddressInfo).port;
    const connect = () => net.connect({ host: '127.0.0.1', port });
    const mime = mail.buildMime({ from: 'me@x.com', to: 'me@x.com', subject: 's', html: 'h' });
    await expect(mail.smtpSend({ host: 'x', port: 465, user: 'me@x.com', pass: 'pw12', from: 'me@x.com', to: 'me@x.com', mime, connect })).resolves.toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toEqual(['EHLO', 'AUTH', 'MAIL', 'RCPT', 'DATA', 'QUIT']);
    await expect(mail.smtpSend({ host: 'x', port: 465, user: 'me@x.com', pass: 'wrong', from: 'me@x.com', to: 'me@x.com', mime, connect })).rejects.toThrow(/app password/);
    server.close();
  });

  it('main process: email settings checked, password encrypted and never returned', async () => {
    expect(main.checkEmail({ host: 'smtp.gmail.com', port: 465, user: 'me@gmail.com', pass: 'abcd efgh ijkl mnop', to: '' }).value).toMatchObject({ to: 'me@gmail.com', from: 'me@gmail.com', pass: 'abcdefghijklmnop' });
    expect(main.checkEmail({ host: 'smtp.gmail.com', port: 25, user: 'a', pass: 'abcd', to: 'a@b.co' }).error).toMatch(/465/);
    const handlers = new Map<string, (...a: unknown[]) => unknown>();
    const sentMail: Array<Record<string, unknown>> = [];
    main.registerNotifyOut({
      ipcMain: { handle: (n: string, f: (...a: unknown[]) => unknown) => handlers.set(n, f) },
      net: { fetch: vi.fn() },
      safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(`enc:${s}`), decryptString: (b: Buffer) => b.toString().slice(4) },
      userData: fs.mkdtempSync(path.join(os.tmpdir(), 'tmmail-')),
      smtp: async (o: Record<string, unknown>) => (sentMail.push(o), true),
    });
    const call = (n: string, ...a: unknown[]) => handlers.get(n)!({}, ...a) as Promise<Record<string, unknown>>;
    const st = await call('notify-set', 'email', { host: 'smtp.gmail.com', port: 465, user: 'me@gmail.com', pass: 'secretapppass', to: 'me@gmail.com' });
    expect(JSON.stringify(st)).not.toContain('secretapppass');
    expect((st.email as { configured: boolean }).configured).toBe(true);
    const r = await call('notify-send', buildPayload('email', plan, PNG));
    expect(r.ok).toBe(true);
    expect(String(sentMail[0].mime)).toContain('Content-ID: <chart>');
    expect(sentMail[0]).toMatchObject({ host: 'smtp.gmail.com', port: 465, to: 'me@gmail.com' });
  });
});
