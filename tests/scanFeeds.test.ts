// Strategy scanners on every market of the ticked feeds: market lists, auto / continuous scheduling, alert routing
// to the strategy's notification checkbox, and alerts that are never sent twice (stable key + server memory).
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { autoScanDue, autoText, CONTINUOUS, CONTINUOUS_PAUSE_MS, marketKey, marketUniverse, scanFeedsOf, seedFirstSightings, shortName, splitMarketKey, toggleFeed, withTimeout } from '../src/ui/scanFeeds';
import { scanStageAlerts } from '../src/indicators/poiCisdScan';
import { applyRemoteState } from '../src/web/stateSync';
import type { ScanHit } from '../src/indicators/crtIrlScan';
import { strategyOfText } from '../src/notify/rules';
import { chartMarks, planMarks, priceRange } from '../src/notify/scanChart';
import { Outbox, type SendPayload, type Transport } from '../src/notify/outbox';
import { createIpcMain } from '../server/electronShim';
import { createSender, routeMessage } from '../server/ipcRouter';
import { DEDUPE_MS, SendLog, wrapNotifySend } from '../server/sendLog';
import type { SymbolInfo } from '../src/feeds/symbols';

const sym = (s: string): SymbolInfo => ({ symbol: s, base: s, quote: 'USD' });

describe('markets to scan', () => {
  const lists: Record<string, SymbolInfo[]> = {
    vest: ['BTC-PERP', 'GC-PERP', 'NVDA-USD-PERP', 'EUR-USD-PERP'].map(sym),
    binance: Array.from({ length: 500 }, (_, i) => sym(`C${i}USDT`)),
  };
  const fetchSymbolsFn = async (k: string) => {
    if (!lists[k]) throw new Error('HTTP 451');
    return { symbols: lists[k] };
  };

  it('every market of every ticked feed ("All markets"), or the top N of each', async () => {
    const all = await marketUniverse({ feeds: ['vest', 'binance'], max: 0, source: 'market', list: '', fetchSymbolsFn });
    expect(all.markets).toHaveLength(504);
    expect(all.markets[0]).toEqual({ kind: 'vest', info: lists.vest[0] });
    const top = await marketUniverse({ feeds: ['vest', 'binance'], max: 30, source: 'market', list: '', fetchSymbolsFn });
    expect(top.markets.filter((m) => m.kind === 'binance')).toHaveLength(30);
    expect(top.markets.filter((m) => m.kind === 'vest')).toHaveLength(4);
  });

  it('a feed without a symbol list is reported, the others are scanned', async () => {
    const r = await marketUniverse({ feeds: ['vest', 'blocked'], max: 0, source: 'market', list: '', fetchSymbolsFn });
    expect(r.markets).toHaveLength(4);
    expect(r.failed).toEqual([{ kind: 'blocked', error: 'HTTP 451' }]);
    await expect(marketUniverse({ feeds: ['blocked'], max: 0, source: 'market', list: '', fetchSymbolsFn })).rejects.toThrow(/no symbol list/);
  });

  it('"My watchlist" keeps its own symbols on the first feed', async () => {
    const r = await marketUniverse({ feeds: ['vest'], max: 0, source: 'list', list: 'gc-perp, XYZ', fetchSymbolsFn });
    expect(r.markets.map((m) => [m.kind, m.info.symbol])).toEqual([
      ['vest', 'GC-PERP'],
      ['vest', 'XYZ'],
    ]);
  });

  it('no feed ticked = the chart feed; ticking / unticking; market keys', () => {
    expect(scanFeedsOf(undefined, 'deriv')).toEqual(['deriv']);
    expect(scanFeedsOf([], 'deriv')).toEqual(['deriv']);
    expect(scanFeedsOf(['vest', 'vest', 'okx'], 'deriv')).toEqual(['vest', 'okx']);
    expect(toggleFeed(toggleFeed(['vest'], 'okx', true), 'vest', false)).toEqual(['okx']);
    expect(splitMarketKey(marketKey('hyperliquid', 'xyz:GOLD'))).toEqual({ kind: 'hyperliquid', symbol: 'xyz:GOLD' });
    expect(shortName('Vest Markets — GC-PERP gold, CL oil, NVDA')).toBe('Vest Markets');
    expect(shortName('Kraken F')).toBe('Kraken F');
  });
});

describe('automatic scans', () => {
  it('start on their own, then every N minutes or continuously; off stays off', () => {
    const t0 = 1_000_000;
    expect(autoScanDue(0, 0, t0, t0 + 3_600_000)).toBe(false);
    expect(autoScanDue(15, 0, t0, t0 + 10_000)).toBe(false);
    expect(autoScanDue(15, 0, t0, t0 + 20_000)).toBe(true); // first scan without pressing Scan
    expect(autoScanDue(15, t0, t0, t0 + 14 * 60_000)).toBe(false);
    expect(autoScanDue(15, t0, t0, t0 + 15 * 60_000)).toBe(true);
    expect(autoScanDue(CONTINUOUS, t0, t0, t0 + CONTINUOUS_PAUSE_MS - 1)).toBe(false);
    expect(autoScanDue(CONTINUOUS, t0, t0, t0 + CONTINUOUS_PAUSE_MS)).toBe(true);
    expect(autoText(CONTINUOUS)).toBe('scanning continuously');
    expect(autoText(5)).toBe('next refresh in 5 min');
  });
});

describe('scanner alerts reach the strategy checkbox in Notifications', () => {
  it.each([
    ['ICC scan · BTCUSDT 15m · LONG ready · entry 1', 'ICC'],
    ['ICC · BTCUSDT LONG', 'ICC'],
    ['POI·CISD scan · GC-PERP 15m · LONG CISD · limit 1', 'POI·CISD'],
    ['CRT·IRL scan · ETH 1h · SHORT ready', 'CRT·IRL'],
    ['CRT·Loc scan · NQ 15m · LONG', 'CRT lessons'],
    ['AMD Fractal scan · EURUSD 15m · manipulation', 'AMD Fractal'],
    ['BOE scan · XAUUSD 1m · LONG', 'BOE scalp'],
    ['BOE · XAUUSD LONG', 'BOE scalp'],
    ['Sniper scan · BTC-PERP 5m · LONG limit waiting · entry 1 · SL 0.9 · TP 1.2', 'Sniper 50%'],
    ['Sniper 50% · BTC LONG', 'Sniper 50%'],
    ['Spike scan · BOOM1000 · BUY next open ≈1 · signal only', 'Spike Sniper'],
    ['EB scan · NVDA 15m · BULL EB limit waiting', 'Engulfing Bar'],
    ['EB Play · NVDA BULL', 'Engulfing Bar'],
    ['IFVG scan · ES 5m · LONG ready', 'Sweeps & IFVGs'],
    ['Sweeps + IFVG · ES LONG', 'Sweeps & IFVGs'],
  ])('%s → %s', (text, name) => {
    expect(strategyOfText(text)).toBe(name);
  });
});

describe('never the same alert twice', () => {
  const status = { telegram: { configured: true }, whatsapp: { configured: false }, email: { configured: false } };

  it('automatic alerts carry a stable key (no time); manual sends and rules checks do not', async () => {
    const sent: SendPayload[] = [];
    const tr = { status: async () => status, send: async (p: SendPayload) => (sent.push(p), { ok: true }) } as unknown as Transport;
    const box = new Outbox(tr, undefined, () => Date.UTC(2026, 10, 2, 12));
    box.status = status as never;
    box.settings.channels.telegram = true;
    box.settings.image = 'never';
    await box.emit({ kind: 'strategy', source: 'ICC', title: 'ICC', ts: 1, entry: true, symbol: 'BTC-PERP', feed: 'vest', dedupeKey: 'ICC|vest|ICC scan · BTC-PERP 15m · LONG ready' });
    await box.sendNow({ kind: 'manual', source: 'x', title: 'Plan', ts: 2 });
    await box.checkRealPath('ICC', 'strategy');
    expect(sent.map((p) => p.key)).toEqual(['ICC|vest|ICC scan · BTC-PERP 15m · LONG ready', undefined, undefined]);
  });

  it('a duplicate the server refuses shows as held, not sent', async () => {
    const tr = { status: async () => status, send: async () => ({ ok: true, duplicate: true }) } as unknown as Transport;
    const box = new Outbox(tr, undefined, () => 0);
    box.status = status as never;
    box.settings.channels.telegram = true;
    box.settings.image = 'never';
    const [e] = await box.emit({ kind: 'strategy', source: 'ICC', title: 'ICC', ts: 1, entry: true, dedupeKey: 'k1' });
    expect(e).toMatchObject({ status: 'held', error: 'same alert already sent — not repeated' });
  });

  it('the server remembers delivered alerts for 12 h, also after a restart, per channel', async () => {
    let t = Date.UTC(2026, 10, 29, 8);
    let sends = 0;
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tmdup-')), 'send-log.jsonl');
    const server = () => {
      const ipc = createIpcMain();
      ipc.handle('notify-send', () => (sends++, { ok: true }));
      wrapNotifySend(ipc, new SendLog(file), { now: () => t });
      return ipc;
    };
    const engine = createSender(1, 'worker', () => undefined);
    const send = (ipc: ReturnType<typeof createIpcMain>, channel: string, key?: string) =>
      routeMessage(ipc, engine, { t: 'invoke', id: 1, ch: 'notify-send', args: [{ channel, text: 'ICC scan · BTC', caption: 'ICC', key }] }).then((r) => (r as { value: unknown }).value);

    let ipc = server();
    expect(await send(ipc, 'telegram', 'ICC|vest|BTC ready')).toEqual({ ok: true });
    expect(await send(ipc, 'telegram', 'ICC|vest|BTC ready')).toEqual({ ok: true, duplicate: true });
    expect(await send(ipc, 'email', 'ICC|vest|BTC ready')).toEqual({ ok: true }); // other channel: its own memory
    ipc = server(); // restart: memory comes back from the send log
    t += 60_000;
    expect(await send(ipc, 'telegram', 'ICC|vest|BTC ready')).toEqual({ ok: true, duplicate: true });
    expect(await send(ipc, 'telegram')).toEqual({ ok: true }); // no key (manual / test): always sent
    expect(await send(ipc, 'telegram')).toEqual({ ok: true });
    t += DEDUPE_MS;
    expect(await send(ipc, 'telegram', 'ICC|vest|BTC ready')).toEqual({ ok: true }); // 12 h later it may alert again
    expect(sends).toBe(5);
    expect(fs.readFileSync(file, 'utf8')).not.toContain('BTC ready'); // only a hash of the key is stored
  });
});

describe('alerts over the per-minute limit are queued, not dropped', () => {
  it('sends in turn as the limit allows, oldest first; manual sends are never queued', async () => {
    let t = Date.UTC(2026, 10, 29, 9);
    const sent: string[] = [];
    const status = { telegram: { configured: true }, whatsapp: { configured: false }, email: { configured: false } };
    const tr = { status: async () => status, send: async (p: SendPayload) => (sent.push(p.key ?? 'manual'), { ok: true }) } as unknown as Transport;
    const box = new Outbox(tr, undefined, () => t);
    box.status = status as never;
    box.settings.channels.telegram = true;
    box.settings.image = 'never';
    box.settings.perMinute = 2;
    box.save();
    const ev = (i: number) => ({ kind: 'strategy' as const, source: 'ICC', title: 'ICC', ts: t, entry: true, dedupeKey: `ICC|m${i}` });
    const held = [];
    for (let i = 1; i <= 5; i++) held.push(...(await box.emit(ev(i))));
    expect(sent).toEqual(['ICC|m1', 'ICC|m2']);
    expect(held.filter((x) => x.status === 'held').map((x) => x.error)).toEqual([
      'over 2 alerts a minute — queued, sends in turn (1 waiting)',
      'over 2 alerts a minute — queued, sends in turn (2 waiting)',
      'over 2 alerts a minute — queued, sends in turn (3 waiting)',
    ]);
    await box.sendNow({ kind: 'manual', source: 'x', title: 'Plan', ts: t });
    expect(sent).toHaveLength(3); // manual: not limited, not queued
    t += 60_001;
    box.drain();
    await new Promise((r) => setTimeout(r, 0));
    expect(sent.slice(3)).toEqual(['ICC|m3', 'ICC|m4']);
    expect(box.queued).toBe(1);
    t += 60_001;
    box.drain();
    await new Promise((r) => setTimeout(r, 0));
    expect(sent.slice(5)).toEqual(['ICC|m5']);
    expect(box.queued).toBe(0);
  });
});

describe('first sightings (web) and live settings', () => {
  const hit = (rank: number, key: string): ScanHit => ({ price: 1, stage: 'x', rank, lines: [], key, record: '', recordSub: '' });

  it('web: a setup already live when first seen alerts; desktop: only recorded', () => {
    const found = [
      { symbol: 'vest|BTC-PERP', hit: hit(6, 'a') },
      { symbol: 'vest|GC-PERP', hit: hit(2, 'b') },
    ];
    const web = new Map<string, string>();
    seedFirstSightings(web, found, true);
    expect(scanStageAlerts(web, found).map((x) => x.symbol)).toEqual(['vest|BTC-PERP']); // live only
    expect(scanStageAlerts(web, found)).toEqual([]); // nothing new on the next pass
    const desk = new Map<string, string>();
    seedFirstSightings(desk, found, false);
    expect(scanStageAlerts(desk, found)).toEqual([]);
  });

  it('changes from another page are written and announced; excluded and unchanged keys are not', () => {
    const m = new Map<string, string>([['trademax.poiCisdScan.v1', '{"auto":0}']]);
    const storage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) } as unknown as Storage;
    const told: string[][] = [];
    const changed = applyRemoteState(storage, { set: { 'trademax.poiCisdScan.v1': '{"auto":-1}', 'trademax.live.lock.v1': 'x', 'trademax.same': 'y' }, del: ['trademax.gone'] }, Date.now(), (k) => told.push(k));
    expect(changed).toEqual(['trademax.poiCisdScan.v1', 'trademax.same']);
    expect(m.get('trademax.poiCisdScan.v1')).toBe('{"auto":-1}');
    expect(m.has('trademax.live.lock.v1')).toBe(false);
    expect(told).toEqual([['trademax.poiCisdScan.v1', 'trademax.same']]);
    expect(applyRemoteState(storage, { set: { 'trademax.same': 'y' } }, Date.now(), (k) => told.push(k))).toEqual([]);
  });
});

describe('a feed that never answers cannot freeze a pass', () => {
  it('times out a stuck market, passes results and errors through', async () => {
    await expect(withTimeout(new Promise(() => undefined), 20, 'no answer from the feed')).rejects.toThrow('no answer from the feed');
    await expect(withTimeout(Promise.resolve(7), 1000)).resolves.toBe(7);
    await expect(withTimeout(Promise.reject(new Error('HTTP 429')), 1000)).rejects.toThrow('HTTP 429');
  });
});

describe('chart image of a scanner alert', () => {
  const bars = Array.from({ length: 50 }, (_, i) => ({ t: i * 60_000, o: 100 + i * 0.1, h: 101 + i * 0.1, l: 99 + i * 0.1, c: 100.5 + i * 0.1 }));

  it('levels: the setup first, swing highs / lows dashed, no duplicates', () => {
    const marks = chartMarks({
      marks: [{ price: 103, label: 'Entry', color: '#fff' }, { price: 103, label: 'Entry', color: '#fff' }],
      swings: [{ tf: '1D', high: 140, low: 80 }, { tf: '4H', high: 106 }, { tf: '1H', low: 99.2 }],
    });
    expect(marks.map((m) => m.label)).toEqual(['Entry', '1D swing H', '1D swing L', '4H swing H', '1H swing L']);
    expect(marks.filter((m) => m.dash)).toHaveLength(4);
  });

  it('price range: stretched for levels near the candles, far ones left for edge tags', () => {
    const { lo, hi } = priceRange(bars, [
      { price: 107.5, label: 'TP', color: '' },
      { price: 140, label: '1D swing H', color: '' },
    ]);
    expect(hi).toBeGreaterThanOrEqual(107.5);
    expect(hi).toBeLessThan(140);
    expect(lo).toBeLessThan(99);
  });

  it('entry / SL / TP read from the alert text', () => {
    expect(planMarks('Sniper scan · BTC-PERP 5m · LONG limit waiting · entry 100 · SL 98 · TP 106').map((m) => [m.label, m.price])).toEqual([
      ['Entry', 100],
      ['SL', 98],
      ['TP', 106],
    ]);
    expect(planMarks('POI·CISD scan · X 5m · Waiting for the POI')).toEqual([]);
  });

  it('the outbox uses the scanner market own picture, even when the chart shows another market', async () => {
    const sent: SendPayload[] = [];
    const status = { telegram: { configured: true }, whatsapp: { configured: false }, email: { configured: false } };
    const tr = { status: async () => status, send: async (p: SendPayload) => (sent.push(p), { ok: true }) } as unknown as Transport;
    const box = new Outbox(tr, undefined, () => 1);
    box.status = status as never;
    box.settings.channels.telegram = true;
    box.context = () => ({ symbol: 'BTCUSDT', feed: 'binance' });
    box.snapshot = async () => 'CHART';
    const PNG = 'iVBORw0KGgo';
    let text = '';
    await box.emit({ kind: 'strategy', source: 'POI·CISD', title: 'POI·CISD', body: 'POI·CISD scan · GC-PERP 5m · LONG', ts: 1, entry: true, symbol: 'GC-PERP', feed: 'vest', render: async (t) => ((text = t), PNG) });
    expect(sent[0].image).toBe(PNG);
    expect(text).toContain('GC-PERP');
  });
});

describe('sending', () => {
  it('one send at a time per channel, spaced apart (no "sending too fast")', async () => {
    const at: number[] = [];
    const status = { telegram: { configured: true }, whatsapp: { configured: false }, email: { configured: false } };
    const tr = { status: async () => status, send: async () => (at.push(Date.now()), { ok: true }) } as unknown as Transport;
    const box = new Outbox(tr, undefined);
    box.status = status as never;
    box.settings.channels.telegram = true;
    box.settings.image = 'never';
    box.sendGapMs = 120;
    await Promise.all([1, 2, 3].map((i) => box.emit({ kind: 'strategy', source: 'ICC', title: `a${i}`, ts: i, entry: true, dedupeKey: `k${i}` })));
    expect(at).toHaveLength(3);
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(110);
    expect(at[2] - at[1]).toBeGreaterThanOrEqual(110);
  });

  it('settings changed elsewhere are re-read live', () => {
    const kv = new Map<string, string>();
    const box = new Outbox(undefined, { get: (k: string) => kv.get(k) ?? null, set: (k: string, v: string) => void kv.set(k, v) });
    expect(box.settings.perMinute).toBe(6);
    kv.set('trademax.notifyOut.v1', JSON.stringify({ perMinute: 20, channels: { telegram: true } }));
    box.reloadSettings();
    expect(box.settings.perMinute).toBe(20);
    expect(box.settings.channels.telegram).toBe(true);
  });
});
