import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BookSnapshot, Trade } from '../src/core/types';
import { FeedStatus } from '../src/feeds/feed';
import { isBridgeFeed, parseHello } from '../src/feeds/bridgeProtocol';
import { DXFEED_BRIDGE_PORT, DxFeedBridgeFeed } from '../src/feeds/dxfeedBridge';
import { autoRowSize, createFeed } from '../src/feeds/registry';
import { catalogEntry } from '../src/feeds/health';
import { feedTradeQuality, qualityFor } from '../src/ui/dataQuality';

const ROOT = join(__dirname, '..');

const DX_HELLO = { t: 'hello', v: 2, src: 'dxfeed', symbol: '/ESH26:XCME', tickSize: 0.25, mode: 'trade', hbMs: 5000, orders: { allowed: false } };

describe('dxFeed bridge feed', () => {
  it('ws://127.0.0.1:8769, dxfeed link, emits live trades, setup steps in the status', () => {
    const f = new DxFeedBridgeFeed();
    expect(DXFEED_BRIDGE_PORT).toBe(8769);
    expect((f as unknown as { url(): string }).url()).toBe('ws://127.0.0.1:8769');
    expect(f.bridge.kind).toBe('dxfeed');
    expect(f.feedKind).toBe('dxfeed-bridge');
    expect(f.symbol).toBe('dxFeed');
    expect(f.hasDepth).toBe(false);
    expect(isBridgeFeed(f)).toBe(true);

    const trades: Trade[] = [];
    const books: BookSnapshot[] = [];
    const st: Array<[FeedStatus, string | undefined]> = [];
    f.onTrade((t) => trades.push(t));
    f.onBook((b) => books.push(b));
    f.onStatus((s, d) => st.push([s, d]));
    const recv = (m: unknown) => (f as unknown as { onMessage(m: unknown): void }).onMessage(m);
    recv(DX_HELLO);
    recv({ t: 'trade', ts: 10, p: 5123.25, s: 3, side: 'buy' });
    expect(trades).toEqual([{ ts: 10, price: 5123.25, size: 3, side: 'buy' }]);
    expect(books).toEqual([]);
    expect(f.bridge.hello?.ordersAllowed).toBe(false);

    (f as unknown as { emitStatus(s: FeedStatus, d?: string): void }).emitStatus('connecting');
    expect(st[st.length - 1][1]).toMatch(/bridges\/dxfeed/);
    (f as unknown as { emitStatus(s: FeedStatus, d?: string): void }).emitStatus('live');
    expect(st[st.length - 1][1]).toBe('dxFeed bridge · /ESH26:XCME');
    f.stop();
  });

  it('a dxfeed hello parses like any bridge hello', () => {
    const h = parseHello(DX_HELLO)!;
    expect(h.src).toBe('dxfeed');
    expect(h.symbol).toBe('/ESH26:XCME');
    expect(h.ordersAllowed).toBe(false);
  });

  it('registry, catalog (group local), Feed menu option and futures row sizes', () => {
    const f = createFeed('dxfeed-bridge', '');
    expect(f).toBeInstanceOf(DxFeedBridgeFeed);
    expect(f!.feedKind).toBe('dxfeed-bridge');
    expect(f!.symbol).toBe('dxFeed');
    expect(createFeed('dxfeed-bridge', 'ES')!.rowSizeHint).toBe(0.25);
    expect(autoRowSize('dxfeed-bridge', 'NQZ6')).toBe(0.25);
    expect(autoRowSize('dxfeed-bridge', 'CL')).toBe(0.01);
    expect(catalogEntry('dxfeed-bridge')).toMatchObject({ group: 'local', depth: false, checkable: false });
    expect(catalogEntry('dxfeed-bridge')!.label).toMatch(/^dxFeed bridge/);
    const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
    const opt = /<optgroup label="Your licensed data">([\s\S]*?)<\/optgroup>/.exec(html)![1];
    expect(opt).toMatch(/<option value="dxfeed-bridge">dxFeed bridge/);
  });

  it('data-quality badges count the dxFeed bridge as real trade data (exchange aggressor side)', () => {
    expect(feedTradeQuality('dxfeed-bridge')).toBe('real');
    expect(qualityFor('trades', { kind: 'dxfeed-bridge', hasDepth: false, exactBars: 100, totalBars: 100 }).level).toBe('real');
  });

  it('the .NET bridge sources exist and ship with the desktop build', () => {
    for (const f of ['Program.cs', 'TradeMaxDxFeedBridge.csproj', 'dxfeed-bridge.config.example.json', 'README.md']) expect(existsSync(join(ROOT, 'bridges', 'dxfeed', f)), f).toBe(true);
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { build: { extraResources: Array<{ from: string; filter: string[] }> } };
    const br = pkg.build.extraResources.find((r) => r.from === 'bridges')!;
    expect(br.filter).toEqual(expect.arrayContaining(['dxfeed/*.cs', 'dxfeed/*.csproj']));
  });
});
