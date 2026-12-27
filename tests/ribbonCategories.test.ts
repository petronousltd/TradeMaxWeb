import { expect, it } from 'vitest';
import { takesItem } from '../src/ui/ribbonCategories';

it('a tool with its own menu keeps its switch', () => {
  expect(takesItem('Profile Map', 'Profile')).toBe(false);
  expect(takesItem('📊 Profile Map 5m–1h', 'Profile')).toBe(false);
  expect(takesItem('Volume profile', 'Volume profile')).toBe(true);
  expect(takesItem('Profile', 'Profile')).toBe(true);
  expect(takesItem('HVN / LVN 15m', 'HVN / LVN')).toBe(true);
});
