import { describe, expect, it } from 'vitest';
import { barsToCsv, countdownText, previousDayClose } from '../src/ui/chartDisplayMount';
import { scoreItem } from '../src/ui/commandPalette';

describe('chart display helpers', () => {
  it('bar countdown: time left in the forming bar', () => {
    const start = Date.UTC(2026, 9, 30, 14, 0);
    expect(countdownText(start, 300_000, start + 61_000)).toBe('03:59');
    expect(countdownText(start, 3_600_000, start)).toBe('1:00:00');
    expect(countdownText(start, 60_000, start + 90_000)).toBe('00:00'); // never negative
  });

  it('previous day close uses the time zone’s calendar day', () => {
    // 2026-10-29 23:00 New York (EDT) = 2026-10-30 03:00 UTC: still the 29th in New York.
    const bars = [
      { start: Date.UTC(2026, 9, 29, 19, 0), close: 100 },
      { start: Date.UTC(2026, 9, 30, 3, 0), close: 101 },
      { start: Date.UTC(2026, 9, 30, 14, 0), close: 105 },
    ];
    expect(previousDayClose(bars, 'America/New_York')).toBe(101);
    expect(previousDayClose(bars, 'UTC')).toBe(100);
    expect(previousDayClose(bars.slice(2), 'UTC')).toBeUndefined();
  });

  it('CSV export: header + one ISO-timed row per bar', () => {
    const csv = barsToCsv([{ start: Date.UTC(2026, 0, 2, 3, 4), open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 }]);
    expect(csv.split('\n')).toEqual(['time,open,high,low,close,volume', '2026-01-02T03:04:00.000Z,1,2,0.5,1.5,10']);
  });
});

describe('command palette ranking', () => {
  it('every word must match; label prefixes beat context matches', () => {
    expect(scoreItem('TTM Squeeze (TradeSaber)', 'Indicator › TradeSaber', 'ttm')).toBeGreaterThan(scoreItem('Trade mgr', 'Trade › TTM tools', 'ttm'));
    expect(scoreItem('Volume profile', 'Levels & profiles', 'vol prof')).toBeGreaterThan(0);
    expect(scoreItem('Volume profile', 'Levels & profiles', 'vol rsi')).toBe(0);
    expect(scoreItem('Journal', 'Panel', 'journal')).toBeGreaterThan(scoreItem('Export journal', 'File › Export', 'journal'));
  });
});
