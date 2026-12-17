import { describe, expect, it } from 'vitest';
import { isBusyText } from '../src/ui/loadingFx';

describe('animated loading everywhere', () => {
  it('matches busy texts with progress after the ellipsis and hourglass status lines', () => {
    for (const s of [
      'Loading 1-minute bars for the lead-lag path · DXY (2/2)… · 30 s',
      'Refreshing…',
      'Measuring this market’s history…',
      'Loading daily history for 12 peer assets… 3/12',
      'Scanning 40 markets ⏳',
      'Loading history 3/10 (GeckoTerminal, ~2 s each)…',
    ])
      expect(isBusyText(s), s).toBe(true);
    for (const s of ['⏳', 'Loaded 40 symbols', 'Running', 'Refresh', '⏳ Plans off', 'No release matches the filters.', `Loading${'x'.repeat(300)}…`])
      expect(isBusyText(s), s).toBe(false);
  });

});
