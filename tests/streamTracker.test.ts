import { describe, expect, it } from 'vitest';
import { createStreamTracker } from '../src/web/streamTracker';

describe('streamTracker: re-open streams after a reconnect instead of reloading', () => {
  it('tracks opens and forgets closes for every stateful channel', () => {
    const s = createStreamTracker();
    s.invoked('ccxt-start', [{ sid: 'cx1', exchange: 'gate', symbol: 'BTC/USDT:USDT' }]);
    s.invoked('ccxt-start', [{ sid: 'cx2', exchange: 'mexc', symbol: 'ETH/USDT:USDT' }]);
    s.invoked('vendor-open', ['v1', 'iqfeed', 'trades', {}]);
    s.invoked('rec-open', ['BTCUSDT', { v: 1 }]);
    s.invoked('ccxt-stop', [{ sid: 'cx1' }]);
    s.sent('vendor-close', ['v1']);
    expect(s.open()).toEqual([
      ['ccxt-start', [{ sid: 'cx2', exchange: 'mexc', symbol: 'ETH/USDT:USDT' }]],
      ['rec-open', ['BTCUSDT', { v: 1 }]],
    ]);
    s.invoked('rec-close', []);
    expect(s.open().map(([ch]) => ch)).toEqual(['ccxt-start']);
  });

  it('ignores non-stateful calls and a ccxt-start without a sid', () => {
    const s = createStreamTracker();
    s.invoked('coin-scan', [1, 2]);
    s.invoked('ccxt-start', [{}]);
    s.sent('notify', ['x']);
    expect(s.open()).toEqual([]);
  });

  it('re-opening the same id replaces it (no duplicate replay)', () => {
    const s = createStreamTracker();
    s.invoked('vendor-open', ['v1', 'iqfeed', 'trades', {}]);
    s.invoked('vendor-open', ['v1', 'iqfeed', 'book', {}]);
    expect(s.open()).toEqual([['vendor-open', ['v1', 'iqfeed', 'book', {}]]]);
  });
});
