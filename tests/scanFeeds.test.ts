// Strategy scanners on every market of the ticked feeds: market lists, auto / continuous scheduling, alert routing
// to the strategy's notification checkbox, and alerts that are never sent twice (stable key + server memory).
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { autoScanDue, autoText, CONTINUOUS, CONTINUOUS_PAUSE_MS, marketKey, marketUniverse, scanFeedsOf, shortName, splitMarketKey, toggleFeed } from '../src/ui/scanFeeds';
import { strategyOfText } from '../src/notify/rules';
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
