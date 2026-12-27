import { expect, it } from 'vitest';
import { isNewTool, takesItem } from '../src/ui/ribbonCategories';

it('a tool with its own menu keeps its switch', () => {
  expect(takesItem('Profile Map', 'Profile')).toBe(false);
  expect(takesItem('📊 Profile Map 5m–1h', 'Profile')).toBe(false);
  expect(takesItem('Volume profile', 'Volume profile')).toBe(true);
  expect(takesItem('Profile', 'Profile')).toBe(true);
  expect(takesItem('HVN / LVN 15m', 'HVN / LVN')).toBe(true);
});

it('flags the latest tools as new, by their visible name', () => {
  for (const n of ['Smart Breakout', 'Wyckoff Accumulation', 'Liquidity & Zone Master', 'Order Block Retest', 'Smart Money Trap', 'Auction PoC', 'Absorption Zones', 'IFVG Score', 'Trend Compass']) expect(isNewTool(n), n).toBe(true);
  expect(isNewTool('📊 Smart Breakout')).toBe(true);
  for (const n of ['Profile Map', 'CDX Mage', 'Unicorn Model', 'AMD Model']) expect(isNewTool(n), n).toBe(false);
});
