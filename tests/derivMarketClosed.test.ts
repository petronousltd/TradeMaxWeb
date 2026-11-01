import { describe, expect, it } from 'vitest';
import { combineStatus } from '../src/feeds/aggregate';
import { derivErrorCode, derivReopenAt } from '../src/feeds/deriv';

describe('Deriv market closed', () => {
  // Recorded from the public gateway on 2026-10-31 (Saturday) for frxUSDJPY.
  const closed = { echo_req: { ticks_history: 'frxUSDJPY', subscribe: 1 }, error: { code: 'MarketIsClosed', message: 'This market is presently closed. Market will open at 2026-11-02 00:00:00.' } };

  it('recognises MarketIsClosed and reads the reopen time as UTC', () => {
    expect(derivErrorCode(closed)).toBe('MarketIsClosed');
    expect(derivReopenAt(closed.error.message)).toBe(Date.UTC(2026, 10, 2, 0, 0, 0));
    expect(derivReopenAt('This market is presently closed.')).toBeUndefined();
    expect(derivErrorCode({ msg_type: 'history' })).toBeUndefined();
  });

  it('a closed venue is reported as closed (not error) in combined feeds', () => {
    expect(combineStatus([{ venue: 'deriv', status: 'closed' }]).status).toBe('closed');
    expect(combineStatus([{ venue: 'a', status: 'closed' }, { venue: 'b', status: 'error' }]).status).toBe('closed');
    expect(combineStatus([{ venue: 'a', status: 'closed' }, { venue: 'b', status: 'live' }]).status).toBe('live');
  });
});
