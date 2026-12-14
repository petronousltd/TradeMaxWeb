import { afterEach, describe, expect, it } from 'vitest';
import { clearCache, getJson, hostStatus, setFetch } from '../src/coin/api';

// GeckoTerminal sends its 429 without CORS headers, so the page only sees a network failure (status 0).
describe('getJson: GeckoTerminal rate limit seen as a network failure', () => {
  afterEach(() => {
    setFetch(globalThis.fetch);
    clearCache();
  });

  it('serves the last good answer instead of throwing, and records the failure', async () => {
    const url = 'https://api.geckoterminal.com/api/v2/networks/solana/pools/P/ohlcv/minute?x=1';
    let n = 0;
    setFetch((async () => {
      n++;
      if (n === 1) return new Response(JSON.stringify({ ok: 1 }), { status: 200 });
      throw new TypeError('Failed to fetch');
    }) as typeof fetch);
    expect(await getJson(url, 60_000)).toEqual({ ok: 1 });
    // ttl 0 forces a refetch; the CORS-less 429 must fall back to the cached answer.
    expect(await getJson(url, 0)).toEqual({ ok: 1 });
    expect(hostStatus.get('api.geckoterminal.com')?.ok).toBe(false);
  }, 15_000);

  it('still throws when there is nothing cached to fall back on', async () => {
    setFetch((async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch);
    await expect(getJson('https://api.geckoterminal.com/api/v2/networks/solana/pools/Q/trades', 0)).rejects.toThrow(/Failed to fetch/);
  }, 30_000);
});
