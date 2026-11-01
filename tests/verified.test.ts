import { describe, expect, it } from 'vitest';
import { isVerified, tfToMs, VERIFIED, verifiedFor } from '../src/setups/verified';

describe('verified strategies (backtest study)', () => {
  it('every row meets the study rule (≥ 30 trades, ≥ 70 % win rate)', () => {
    expect(VERIFIED.rows.length).toBeGreaterThan(0);
    for (const r of VERIFIED.rows) {
      expect(r.trades).toBeGreaterThanOrEqual(VERIFIED.rule.minTrades);
      expect(r.winRate).toBeGreaterThanOrEqual(0.7);
      expect(tfToMs(r.tf)).toBeGreaterThan(0);
    }
  });

  it('matches venue + symbol (case-insensitive) + timeframe; trading also needs a positive average', () => {
    expect(verifiedFor('deriv', 'boom1000', 300_000).some((r) => r.id === 'pa_star')).toBe(true);
    expect(isVerified('pa_star', 'deriv', 'BOOM1000', 300_000, true)).toBe(true);
    expect(isVerified('pa_star', 'deriv', 'BOOM1000', 60_000)).toBe(false); // a timeframe the study did not cover (1m)
    expect(isVerified('pa_star', 'kraken', 'BOOM1000', 300_000)).toBe(false); // a venue the study did not cover
    const losing = VERIFIED.rows.find((r) => r.avgR <= 0);
    if (losing) {
      expect(isVerified(losing.id, losing.venue, losing.symbol, tfToMs(losing.tf))).toBe(true);
      expect(isVerified(losing.id, losing.venue, losing.symbol, tfToMs(losing.tf), true)).toBe(false);
    }
  });
});
