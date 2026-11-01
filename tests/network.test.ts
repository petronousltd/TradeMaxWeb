import { describe, expect, it } from 'vitest';
import { EXCHANGE_CHECKS, RESOLVER_PRESETS, verdictOf } from '../src/ui/networkMount';

describe('network check', () => {
  it('classifies probe results', () => {
    expect(verdictOf({ ok: true, restricted: false })).toBe('ok');
    expect(verdictOf({ ok: false, restricted: false, dns: true })).toBe('dns');
    expect(verdictOf({ ok: false, restricted: false, dns: false })).toBe('down');
    // An exchange refusing the region is never reported as fixable.
    expect(verdictOf({ ok: false, restricted: true, dns: false })).toBe('restricted');
  });

  it('checks each exchange on its own https host and offers only https resolvers', () => {
    expect(new Set(EXCHANGE_CHECKS.map((c) => c.kind)).size).toBe(EXCHANGE_CHECKS.length);
    for (const c of EXCHANGE_CHECKS) expect(c.url.startsWith('https://')).toBe(true);
    for (const [, u] of RESOLVER_PRESETS) expect(u).toMatch(/^https:\/\/[^/]+\/dns-query$/);
  });
});
