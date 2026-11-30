// Scanner alerts and the Notifications rules: a scanner's own feeds count as chosen, and one setup at one stage is
// one alert whatever moves in its text (distance to a zone, live price…).
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_OUTBOX, filterReason, Outbox, type OutboxSettings, type SendPayload, type Transport } from '../src/notify/outbox';
import { marketUniverse, scannableFeed } from '../src/ui/scanFeeds';
import { createIpcMain } from '../server/electronShim';
import { createSender, routeMessage } from '../server/ipcRouter';
import { SendLog, wrapNotifySend } from '../server/sendLog';

describe('scanner alerts and the rules', () => {
  const settings = (): OutboxSettings => ({ ...DEFAULT_OUTBOX, strategies: { all: false, list: ['POI·CISD'] }, feeds: { all: false, list: ['vest'] } });

  it("a scanner's own feeds count as chosen; chart alerts still need Feeds to notify", () => {
    const s = settings();
    const base = { kind: 'strategy' as const, source: 'POI·CISD', title: 'x', ts: 0, feed: 'deriv', symbol: 'CRASH150N' };
    expect(filterReason(base, s)).toBe('feed “deriv” not selected');
    expect(filterReason({ ...base, scanned: true }, s)).toBeUndefined();
    expect(filterReason({ ...base, scanned: true, source: 'ICC' }, s)).toBe('strategy “ICC” not selected'); // other rules still apply
  });

  it('the same setup at the same stage is one alert, whatever moves in its text', async () => {
    const sent: string[] = [];
    const status = { telegram: { configured: true }, whatsapp: { configured: false }, email: { configured: false } };
    const tr = { status: async () => status, send: async (p: SendPayload) => (sent.push(p.key ?? ''), { ok: true }) } as unknown as Transport;
    const box = new Outbox(tr, undefined, () => 1);
    box.status = status as never;
    box.settings.channels.telegram = true;
    box.settings.image = 'never';
    const key = 'POI·CISD|POI·CISD scan|binance|PEOPLEUSDT|900000|1700000000000|wait-cisd|pending';
    await box.emit({ kind: 'strategy', source: 'POI·CISD', title: 'a', body: 'Extreme OB valid · 1.23 % away', ts: 1, entry: true, dedupeKey: key, scanned: true });
    await box.emit({ kind: 'strategy', source: 'POI·CISD', title: 'a', body: 'Extreme OB valid · 1.31 % away', ts: 2, entry: true, dedupeKey: key, scanned: true });
    // One send; the server's 12 h memory receives the same key, so reloads and restarts do not repeat it either.
    expect(sent).toEqual([key]);
  });
});

describe('feeds a scanner can scan', () => {
  it('bridges, multi-feed views, FIX venues and login-only vendors are not offered', () => {
    for (const k of ['mt5', 'ninja', 'apex', 'atas:es', 'fx-lmax', 'dxfeed:x', 'databento:mbo', 'multi', 'rithmic', 'finnhub', 'csv']) expect(scannableFeed(k)).toBe(false);
    for (const k of ['binance', 'vest', 'deriv', 'weltrade', 'hyperliquid', 'cx-mexc', 'bitstamp']) expect(scannableFeed(k)).toBe(true);
  });

  it('a failed symbol list (short built-in fallback) is reported, not scanned', async () => {
    const r = await marketUniverse({
      feeds: ['coinbase', 'vest'],
      max: 0,
      source: 'market',
      list: '',
      fetchSymbolsFn: async (k) => (k === 'coinbase' ? { symbols: [{ symbol: 'BTC-USD', base: 'BTC', quote: 'USD' }], fallback: true, error: 'HTTP 503' } : { symbols: [{ symbol: 'BTC-PERP', base: 'BTC', quote: 'USD' }] }),
    });
    expect(r.markets.map((m) => m.kind)).toEqual(['vest']);
    expect(r.failed[0]).toMatchObject({ kind: 'coinbase' });
    expect(r.failed[0].error).toMatch(/symbol list unavailable/);
  });
});

describe('server memory of sent alerts', () => {
  it('two copies of one alert at the same moment: one is sent, the other refused', async () => {
    let sends = 0;
    const ipc = createIpcMain();
    ipc.handle('notify-send', async () => (sends++, await new Promise((r) => setTimeout(r, 20)), { ok: true }));
    wrapNotifySend(ipc, new SendLog(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tmrace-')), 'send-log.jsonl')));
    const page = createSender(1, 'worker', () => undefined);
    const send = () => routeMessage(ipc, page, { t: 'invoke', id: 1, ch: 'notify-send', args: [{ channel: 'telegram', text: 'x', caption: 'x', key: 'POI·CISD|k1' }] });
    const [a, b] = await Promise.all([send(), send()]);
    expect(sends).toBe(1);
    expect([a, b].map((x) => (x as { value: { duplicate?: boolean } }).value.duplicate ?? false).sort()).toEqual([false, true]);
  });
});
