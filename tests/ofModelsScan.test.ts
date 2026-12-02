import { describe, expect, it } from 'vitest';
import { eventOfText, planFromText, strategyOfText } from '../src/notify/rules';
import { OF_DEFAULTS, type OfBar } from '../src/indicators/orderflowModels';
import { condPasses, ofScanAlertText, ofScanBars, ofScanShows, ofStageAlerts, type OfAlertFilter, type OfScanHit } from '../src/indicators/ofModelsScan';
import { vpSessionSpec, VWAP_PROFILE_DEFAULTS } from '../src/indicators/vwapProfile';
import { loadOfScanSettings, OF_SCAN_DEFAULTS } from '../src/ui/ofModelsScanMount';
import { loadOfModelsUi } from '../src/ui/ofModelsMount';

const T0 = Date.UTC(2026, 10, 2);
const M = 60_000;
const spec = vpSessionSpec('utc', { tz: 'UTC', sessionStart: '00:00' }, { tz: 'UTC', start: '00:00', hours: 24 });
const balance = { kind: 'balance' as const, sessions: 3, text: 'Balance (3 sessions)' };
const trend = { kind: 'trendUp' as const, sessions: 3, text: 'Trend ↑ (value higher 3 sessions)' };
const hit = (o: Partial<OfScanHit>): OfScanHit => ({
  stage: 'pending',
  model: 'm3',
  dir: -1,
  text: 'closed above +2σ',
  condition: balance,
  price: 100,
  key: 'pending|m3|-1|1000',
  marks: [],
  record: { trades: 0, wins: 0, netR: 0 },
  approx: true,
  ...o,
});
const all: OfAlertFilter = { stages: 'all', models: { m1: true, m2: true, m3: true }, condition: 'any' };

function walk(n: number, seed: number): OfBar[] {
  let x = seed;
  const rnd = () => (x = (x * 48271) % 2147483647) / 2147483647;
  let px = 4100;
  const bars: OfBar[] = [];
  for (let i = 0; i < n; i++) {
    const o = px;
    let h = o;
    let l = o;
    for (let k = 0; k < 6; k++) {
      px += (rnd() - 0.5) * 3;
      h = Math.max(h, px);
      l = Math.min(l, px);
    }
    bars.push({ start: T0 + i * 5 * M, open: o, high: h, low: l, close: px, volume: 1 + rnd() * 50, approx: true });
  }
  return bars;
}

describe('OF Models scan rows', () => {
  it('a live setup keeps the same key while it is open (one alert per setup per stage)', () => {
    const bars = walk(2500, 7);
    const o = { vp: VWAP_PROFILE_DEFAULTS, of: { ...OF_DEFAULTS, gate: false } };
    let checked = 0;
    for (let k = 600; k < bars.length - 1 && checked < 5; k++) {
      const a = ofScanBars(bars.slice(0, k), spec, o);
      if (a.stage !== 'live') continue;
      const b = ofScanBars(bars.slice(0, k + 1), spec, o);
      if (b.stage === 'live' && b.setup?.i === a.setup?.i) {
        expect(b.key).toBe(a.key);
        expect(a.key).toMatch(/^live\|m[123]\|-?1\|\d+$/);
        expect(a.marks.some((m) => m.label === 'Entry' && m.t !== undefined)).toBe(true);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it('every row has the condition, a key and the VWAP / band marks', () => {
    const h = ofScanBars(walk(1500, 3), spec, { vp: VWAP_PROFILE_DEFAULTS, of: OF_DEFAULTS });
    expect(h.key).toBeTruthy();
    expect(['balance', 'trendUp', 'trendDown', 'mixed', 'unknown']).toContain(h.condition.kind);
    expect(h.marks.map((m) => m.label)).toEqual(expect.arrayContaining(['VWAP', '+1σ', '−1σ', '+2σ', '−2σ', 'pVAH', 'pVAL', 'pPOC']));
    expect(h.approx).toBe(true);
  });
});

describe('OF Models scan alerts: one per setup per stage, never repeated', () => {
  it('first sighting only records; a new stage alerts once; the same key never again', () => {
    const seen = new Map<string, string>();
    const alerted = new Set<string>();
    const run = (h: OfScanHit) => ofStageAlerts(seen, alerted, [{ symbol: 'deriv|frxXAUUSD', hit: h }], all).length;
    expect(run(hit({ stage: 'none', key: 'none' }))).toBe(0); // first sighting
    expect(run(hit({}))).toBe(1); // forming → alert
    expect(run(hit({}))).toBe(0); // same scan result
    expect(run(hit({ stage: 'none', key: 'none' }))).toBe(0);
    expect(run(hit({}))).toBe(0); // flips back to the same forming setup: no repeat
    expect(run(hit({ stage: 'live', key: 'live|m3|-1|2000' }))).toBe(1); // entry → its own alert
    expect(run(hit({ stage: 'done', key: 'done|m3|2000|win' }))).toBe(0); // finished: never alerts
  });

  it('the web engine seeds first sightings so its first pass alerts', () => {
    const seen = new Map<string, string>([['deriv|R_75', '']]);
    expect(ofStageAlerts(seen, new Set(), [{ symbol: 'deriv|R_75', hit: hit({}) }], all)).toHaveLength(1);
  });

  it('filters by stage ("only setups not in trade yet"), model and condition', () => {
    const go = (h: OfScanHit, f: Partial<OfAlertFilter>) => {
      const seen = new Map<string, string>([['x', '']]);
      return ofStageAlerts(seen, new Set(), [{ symbol: 'x', hit: h }], { ...all, ...f }).length;
    };
    const live = hit({ stage: 'live', key: 'live|m3|-1|5' });
    expect(go(hit({}), { stages: 'pending' })).toBe(1);
    expect(go(live, { stages: 'pending' })).toBe(0);
    expect(go(live, { stages: 'live' })).toBe(1);
    expect(go(hit({}), { models: { m1: true, m2: true, m3: false } })).toBe(0);
    expect(go(hit({}), { condition: 'trend' })).toBe(0);
    expect(go(hit({ condition: trend }), { condition: 'trend' })).toBe(1);
  });

  it('display filters and condition matching', () => {
    expect(ofScanShows(hit({}), 'active')).toBe(true);
    expect(ofScanShows(hit({ stage: 'done' }), 'active')).toBe(false);
    expect(ofScanShows(hit({}), 'balance')).toBe(true);
    expect(ofScanShows(undefined, 'all')).toBe(true);
    expect(condPasses(trend, 'balance')).toBe(false);
  });
});

describe('OF Models alerts in the notification rules', () => {
  const setup = {
    model: 'm1' as const,
    dir: 1 as const,
    i: 10,
    entry: 4100.5,
    stop: 4095,
    target: 4110,
    levels: ['M1 Failed auction'],
    end: 10,
    outcome: 'open' as const,
    rWin: 1.73,
    note: 'pVAL 4098 poke 4094',
  };
  const liveText = ofScanAlertText('frxXAUUSD', '15m', hit({ stage: 'live', model: 'm1', dir: 1, setup, key: 'live|m1|1|1' }));
  const pendingText = ofScanAlertText('frxXAUUSD', '15m', hit({}));

  it('scanner and chart alerts both count as the "OF Models" strategy', () => {
    expect(strategyOfText(liveText)).toBe('OF Models');
    expect(strategyOfText(pendingText)).toBe('OF Models');
    expect(strategyOfText('OF Models · frxXAUUSD · BUY @ 4100.5 · SL 4095 · TP 4110 · M1 Failed auction')).toBe('OF Models');
  });

  it('stage filter: entries vs setups not in trade yet', () => {
    expect(eventOfText('OF Models', liveText)).toBe('live');
    expect(eventOfText('OF Models', pendingText)).toBe('pending');
  });

  it('the plan (side / entry / stop / target) is read from an entry alert', () => {
    expect(planFromText(liveText)).toEqual({ side: 'long', entry: 4100.5, stop: 4095, target: 4110 });
    expect(pendingText).toMatch(/PENDING · SHORT setup forming/);
  });
});

describe('settings round-trip', () => {
  it('scanner settings: saved values back, unknown choices repaired, new fields filled', () => {
    const saved = { ...OF_SCAN_DEFAULTS, tf: 5 * M, feeds: ['deriv', 'okx'], alertStages: 'pending', models: { m1: true, m2: false, m3: true }, condition: 'balance', show: 'live' };
    expect(loadOfScanSettings(JSON.stringify(saved))).toEqual(saved);
    const odd = loadOfScanSettings(JSON.stringify({ alertStages: 'weird', condition: 'x', show: 'y', models: { m2: false } }));
    expect([odd.alertStages, odd.condition, odd.show]).toEqual(['all', 'any', 'active']);
    expect(odd.models).toEqual({ m1: true, m2: false, m3: true });
    expect(loadOfScanSettings('not json')).toEqual(OF_SCAN_DEFAULTS);
  });

  it('indicator settings: every model parameter survives a save / load', () => {
    const g = globalThis as unknown as { localStorage?: unknown };
    const prev = g.localStorage;
    let store = '';
    g.localStorage = { getItem: () => store || null, setItem: (_k: string, v: string) => (store = v) };
    try {
      const s = loadOfModelsUi();
      s.of = { ...s.of, m2: false, conditionSessions: 4, m1MinRR: 1.5, m2StopAtr: 0.3, m3StopPct: 30, m3Sd: 2.5, psychStep: 50, pivot: 4, tolRows: 1, m1Stop: 'aggressive' };
      s.session = 'cme';
      s.p = { ...s.p, valueAreaPct: 68, rowsPerBin: 2 };
      store = JSON.stringify(s);
      const back = loadOfModelsUi();
      expect(back.of).toEqual(s.of);
      expect(back.session).toBe('cme');
      expect(back.p).toEqual(s.p);
    } finally {
      g.localStorage = prev;
    }
  });
});
