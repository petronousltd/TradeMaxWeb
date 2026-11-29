// Economic calendar actuals (Nasdaq) + stock / ETF options (yfinance via the OpenBB sidecar).
// Rows are trimmed from real responses (Nasdaq calendar/economicevents, ForexFactory this week, OpenBB SPY chain;
// 29 Nov 2026).
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { blackoutWindows, type CalendarEvent, impactFromName, mergeCalendars, nasdaqQueryDate, nasdaqRows, parseCalendar, parseNasdaqDay, sameNumber, titleSimilarity } from '../src/analysis/calendar';
import { mmLevels, oiWalls, atmIv } from '../src/analysis/ivWalls';
import { parseObbChain, type RawObbOption } from '../src/analysis/options';
import { optionsSource } from '../src/ui/ivWallsMount';

const require = createRequire(import.meta.url);
const sidecar = require('../electron/openbb.cjs') as {
  createOpenbb: (o: Record<string, unknown>) => { optionChain(s: string): Promise<string>; status(): Promise<Record<string, unknown>>; ensure(): Promise<void> };
  nasdaqCalendarDay: (d: string, f?: typeof fetch) => Promise<string>;
  validTicker: (s: string) => boolean;
  validDate: (s: string) => boolean;
  findLauncher: (dir: string, env: Record<string, string | undefined>, home?: string) => string | undefined;
};

const Z = (s: string) => Date.parse(s);

describe('Nasdaq calendar parser', () => {
  it('asks for the next day (Nasdaq answers date=D with day D − 1), across month / year ends', () => {
    expect(nasdaqQueryDate('2026-12-04')).toBe('2026-12-05');
    expect(nasdaqQueryDate('2026-11-30')).toBe('2026-12-01');
    expect(nasdaqQueryDate('2026-12-31')).toBe('2027-01-01');
  });

  // date=2026-12-05 → Friday 4 Dec's releases.
  const fri = [
    { gmt: '08:30', country: 'United States', eventName: 'Nonfarm Payrolls', actual: '&nbsp;', consensus: '92K', previous: '165K' },
    { gmt: '08:30', country: 'United States', eventName: 'Average Hourly Earnings (YoY)', actual: '&nbsp;', consensus: '&nbsp;', previous: '3.8%' },
    { gmt: '09:45', country: 'United States', eventName: 'S&amp;P Global Composite PMI', actual: '&nbsp;', consensus: '54.6', previous: '54.6' },
    { gmt: 'All Day', country: 'Euro Zone', eventName: 'Eurogroup Meeting', actual: '&nbsp;', consensus: ' ', previous: '-' },
    { gmt: '04:00', country: 'Atlantis', eventName: 'Trade Balance', actual: '1', consensus: '', previous: '' },
  ];

  it('reads US Eastern wall-clock times, decodes entities, empties placeholders, drops unknown countries', () => {
    const ev = parseNasdaqDay('2026-12-04', fri);
    expect(ev).toHaveLength(4);
    const nfp = ev.find((e) => e.title === 'Nonfarm Payrolls')!;
    expect(nfp.ts).toBe(Z('2026-12-04T13:30:00Z')); // 08:30 EST
    expect(nfp).toMatchObject({ currency: 'USD', forecast: '92K', previous: '165K', impact: 'High', source: 'nasdaq' });
    expect(nfp.actual).toBeUndefined();
    expect(ev.find((e) => e.title.startsWith('S&P Global'))?.title).toBe('S&P Global Composite PMI');
    const allDay = ev.find((e) => e.title === 'Eurogroup Meeting')!;
    expect(allDay).toMatchObject({ tentative: true, currency: 'EUR', forecast: '', previous: '' });
    expect(allDay.ts).toBe(Z('2026-12-04T05:00:00Z')); // 00:00 New York
  });

  it('uses daylight saving time in summer and keeps released actuals', () => {
    const [e] = parseNasdaqDay('2026-07-02', [{ gmt: '08:30', country: 'United States', eventName: 'Initial Jobless Claims', actual: '203K', consensus: '210K', previous: '215K' }]);
    expect(e.ts).toBe(Z('2026-07-02T12:30:00Z')); // 08:30 EDT
    expect(e.actual).toBe('203K');
  });

  it('reads the response envelope (rows may be null on empty days)', () => {
    expect(nasdaqRows(JSON.stringify({ data: { asOf: 'x', headers: {}, rows: fri } }))).toHaveLength(5);
    expect(nasdaqRows(JSON.stringify({ data: { rows: null } }))).toEqual([]);
    expect(nasdaqRows(JSON.stringify({ data: null, status: { rCode: 400 } }))).toEqual([]);
  });

  it('rates impact by name', () => {
    expect(impactFromName('Nonfarm Payrolls')).toBe('High');
    expect(impactFromName('ISM Manufacturing PMI')).toBe('High');
    expect(impactFromName('Fed Interest Rate Decision')).toBe('High');
    expect(impactFromName('Initial Jobless Claims')).toBe('Medium');
    expect(impactFromName('MBA Mortgage Applications')).toBe('Low');
  });
});

describe('merging ForexFactory with Nasdaq actuals', () => {
  // ForexFactory this week (times with offset) and the Nasdaq rows for the same releases.
  const ff = parseCalendar([
    { title: 'ISM Manufacturing PMI', country: 'USD', date: '2026-12-01T10:00:00-05:00', impact: 'Medium', forecast: '55.2', previous: '55.5' },
    { title: 'JOLTS Job Openings', country: 'USD', date: '2026-12-01T10:00:00-05:00', impact: 'Medium', forecast: '7.49M', previous: '7.52M' },
    { title: 'Unemployment Claims', country: 'USD', date: '2026-12-03T08:30:00-05:00', impact: 'High', forecast: '188K', previous: '189K' },
    { title: 'Non-Farm Employment Change', country: 'USD', date: '2026-12-04T08:30:00-05:00', impact: 'High', forecast: '92K', previous: '165K' },
    { title: 'Average Hourly Earnings m/m', country: 'USD', date: '2026-12-04T08:30:00-05:00', impact: 'High', forecast: '0.3%', previous: '0.4%' },
    { title: 'CPI Flash Estimate y/y', country: 'EUR', date: '2026-12-01T05:00:00-05:00', impact: 'Medium', forecast: '3.8%', previous: '4.0%' },
    { title: 'Prelim UoM Consumer Sentiment', country: 'USD', date: '2026-12-04T10:00:00-05:00', impact: 'Medium', forecast: '53.1', previous: '51.0' },
  ]);
  const nq: CalendarEvent[] = [
    ...parseNasdaqDay('2026-12-01', [
      { gmt: '10:00', country: 'United States', eventName: 'ISM Manufacturing Employment', actual: '51.0', consensus: ' ', previous: '52.4' },
      { gmt: '10:00', country: 'United States', eventName: 'ISM Manufacturing PMI', actual: '54.8', consensus: '55.2', previous: '55.5' },
      { gmt: '10:00', country: 'United States', eventName: 'JOLTS Job Openings', actual: '7.61M', consensus: '7.490M', previous: '7.523M' },
      { gmt: '10:00', country: 'United States', eventName: 'Construction Spending', actual: '0.5%', consensus: '0.8%', previous: '-1.9%' },
      // Two rows named "CPI": month-on-month and year-on-year; the previous values tell them apart.
      { gmt: '05:00', country: 'Euro Zone', eventName: 'CPI', actual: '-0.3%', consensus: '-0.4%', previous: '0.5%' },
      { gmt: '05:00', country: 'Euro Zone', eventName: 'CPI', actual: '3.7%', consensus: '3.8%', previous: '4.0%' },
    ]),
    ...parseNasdaqDay('2026-12-03', [
      { gmt: '08:30', country: 'United States', eventName: 'Continuing Jobless Claims', actual: '1,702K', consensus: ' ', previous: '1,697K' },
      { gmt: '08:30', country: 'United States', eventName: 'Initial Jobless Claims', actual: '192K', consensus: '188K', previous: '189K' },
    ]),
    ...parseNasdaqDay('2026-12-04', [
      { gmt: '08:30', country: 'United States', eventName: 'Average Hourly Earnings (YoY)', actual: '3.7%', consensus: ' ', previous: '3.8%' },
      { gmt: '08:30', country: 'United States', eventName: 'Average Hourly Earnings', actual: '0.2%', consensus: '0.3%', previous: '0.4%' },
      { gmt: '08:30', country: 'United States', eventName: 'Nonfarm Payrolls', actual: '120K', consensus: '92K', previous: '165K' },
      { gmt: '10:00', country: 'United States', eventName: 'Michigan Consumer Sentiment', actual: '52.0', consensus: '53.1', previous: '51.0' },
    ]),
  ];
  const merged = mergeCalendars(ff, nq);
  const by = (t: string) => merged.filter((e) => e.title === t);

  it('puts each actual on the ForexFactory event (its title, impact and id stay)', () => {
    expect(by('ISM Manufacturing PMI')).toEqual([expect.objectContaining({ actual: '54.8', impact: 'Medium', source: 'ff' })]);
    expect(by('JOLTS Job Openings')[0].actual).toBe('7.61M');
    expect(by('Non-Farm Employment Change')[0]).toMatchObject({ actual: '120K', impact: 'High' });
    expect(by('Unemployment Claims')[0].actual).toBe('192K'); // initial, not continuing claims
    expect(by('Prelim UoM Consumer Sentiment')[0].actual).toBe('52.0');
  });

  it('tells same-named releases apart by their numbers', () => {
    expect(by('CPI Flash Estimate y/y')[0].actual).toBe('3.7%');
    expect(by('Average Hourly Earnings m/m')[0].actual).toBe('0.2%');
  });

  it('keeps the Nasdaq-only releases, each once, with a name-based impact', () => {
    expect(by('Construction Spending')).toEqual([expect.objectContaining({ source: 'nasdaq', impact: 'Low', actual: '0.5%' })]);
    expect(by('Continuing Jobless Claims')).toHaveLength(1);
    expect(by('Nonfarm Payrolls')).toHaveLength(0); // merged into the FF event
    expect(merged).toHaveLength(nq.length); // every FF event here has a Nasdaq twin
    expect(merged.map((e) => e.ts)).toEqual([...merged.map((e) => e.ts)].sort((a, b) => a - b));
  });

  it('falls back to either source alone', () => {
    expect(mergeCalendars(ff, [])).toHaveLength(ff.length);
    expect(mergeCalendars([], nq)).toHaveLength(nq.length);
  });

  it('never matches across currencies or times', () => {
    const ism = nq.find((e) => e.title === 'ISM Manufacturing PMI')!;
    const other = mergeCalendars(ff, [{ ...ism, currency: 'CAD' }, { ...ism, ts: ism.ts + 3_600_000 }]);
    expect(other.find((e) => e.title === 'ISM Manufacturing PMI' && e.source === 'ff')?.actual).toBeUndefined();
  });

  it('compares titles and numbers loosely', () => {
    expect(titleSimilarity('Non-Farm Employment Change', 'Nonfarm Payrolls')).toBe(1);
    expect(titleSimilarity('ISM Services PMI', 'ISM Non-Manufacturing PMI')).toBe(1);
    expect(titleSimilarity('ISM Manufacturing PMI', 'Construction Spending')).toBe(0);
    expect(sameNumber('7.49M', '7.490M')).toBe(true);
    expect(sameNumber('1,697K', '1697K')).toBe(true);
    expect(sameNumber('0.4%', '0.4')).toBe(false);
    expect(sameNumber('', '')).toBe(false);
  });

  it('leaves releases without a time out of strategy blackouts', () => {
    const ev = parseNasdaqDay('2026-12-04', [
      { gmt: 'Tentative', country: 'United States', eventName: 'Fed Chair Powell Speaks', actual: '', consensus: '', previous: '' },
      { gmt: '08:30', country: 'United States', eventName: 'Nonfarm Payrolls', actual: '', consensus: '', previous: '' },
    ]);
    expect(blackoutWindows(ev, 5, 5).map((w) => w.title)).toEqual(['USD Nonfarm Payrolls']);
  });
});

describe('fetchCalendar sources (desktop / web IPC)', () => {
  const ffJson = JSON.stringify([{ title: 'Non-Farm Employment Change', country: 'USD', date: '2026-12-04T08:30:00-05:00', impact: 'High', forecast: '92K', previous: '165K' }]);
  const nqJson = (date: string) =>
    JSON.stringify({ data: { rows: date === '2026-12-05' ? [{ gmt: '08:30', country: 'United States', eventName: 'Nonfarm Payrolls', actual: '120K', consensus: '92K', previous: '165K' }] : [] } });
  afterEach(() => {
    delete (globalThis as { trademaxDesktop?: unknown }).trademaxDesktop;
    vi.useRealTimers();
    vi.resetModules();
  });

  it('merges both when Nasdaq answers', async () => {
    vi.useFakeTimers({ now: Z('2026-12-04T15:00:00Z'), toFake: ['Date'] });
    const asked: string[] = [];
    (globalThis as { trademaxDesktop?: unknown }).trademaxDesktop = {
      calendar: async () => ffJson,
      nasdaqCalendarDay: async (d: string) => (asked.push(d), nqJson(d)),
    };
    const cal = await import('../src/analysis/calendar');
    const ev = await cal.fetchCalendar(true);
    expect(ev).toEqual([expect.objectContaining({ title: 'Non-Farm Employment Change', actual: '120K' })]);
    expect(asked).toContain('2026-12-05');
    expect(asked).toHaveLength(15);
    expect(cal.calendarSourceText()).toBe('ForexFactory + Nasdaq (actual values)');
  });

  it('is ForexFactory only when Nasdaq fails, and Nasdaq only when ForexFactory fails', async () => {
    (globalThis as { trademaxDesktop?: unknown }).trademaxDesktop = {
      calendar: async () => ffJson,
      nasdaqCalendarDay: async () => {
        throw new Error('Nasdaq calendar HTTP 403');
      },
    };
    let cal = await import('../src/analysis/calendar');
    expect(await cal.fetchCalendar(true)).toEqual([expect.objectContaining({ title: 'Non-Farm Employment Change', source: 'ff' })]);
    expect(cal.calendarSourceText()).toMatch(/^ForexFactory only — no actual values \(Nasdaq: Nasdaq calendar HTTP 403\)/);

    vi.resetModules();
    vi.useFakeTimers({ now: Z('2026-12-04T15:00:00Z'), toFake: ['Date'] });
    (globalThis as { trademaxDesktop?: unknown }).trademaxDesktop = {
      calendar: async () => {
        throw new Error('calendar HTTP 429');
      },
      nasdaqCalendarDay: async (d: string) => nqJson(d),
    };
    cal = await import('../src/analysis/calendar');
    expect(await cal.fetchCalendar(true)).toEqual([expect.objectContaining({ title: 'Nonfarm Payrolls', actual: '120K', source: 'nasdaq' })]);
  });

  it('throws when both fail', async () => {
    (globalThis as { trademaxDesktop?: unknown }).trademaxDesktop = {
      calendar: async () => {
        throw new Error('calendar HTTP 500');
      },
      nasdaqCalendarDay: async () => {
        throw new Error('offline');
      },
    };
    const cal = await import('../src/analysis/calendar');
    await expect(cal.fetchCalendar(true)).rejects.toThrow('calendar HTTP 500');
  });
});

describe('stock options chain (yfinance via OpenBB)', () => {
  // SPY, 1 Dec 2026 expiry around the 731.30 spot, plus junk-IV rows yfinance returns.
  const rows: RawObbOption[] = (
    [
      [700, 'call', 401, 28.38, 29.55, 0.35694], [700, 'put', 1740, 0.58, 0.62, 0.29932], [720, 'call', 928, 11.25, 11.5, 0.2486], [720, 'put', 2218, 3.04, 3.11, 0.24561],
      [730, 'call', 2168, 4.83, 4.91, 0.21656], [730, 'put', 567, 6.46, 6.63, 0.21809], [735, 'call', 847, 2.61, 2.67, 0.20258], [735, 'put', 157, 8.93, 9.53, 0.21027],
      [740, 'call', 1647, 1.18, 1.23, 0.1908], [740, 'put', 74, 12.46, 13.12, 0.20264], [750, 'call', 2182, 0.14, 0.16, 0.17725], [760, 'call', 2048, 0.02, 0.03, 0.19141],
    ] as Array<[number, string, number, number, number, number]>
  ).map(([strike, option_type, open_interest, bid, ask, implied_volatility]) => ({ underlying_price: 731.3, expiration: '2026-12-01', strike, option_type, open_interest, bid, ask, implied_volatility, volume: 10 }));
  const junk: RawObbOption[] = [
    { underlying_price: 731.3, expiration: '2026-11-30', strike: 475, option_type: 'call', open_interest: 7, bid: 251.01, ask: 255.35, implied_volatility: 3.2217 },
    { underlying_price: 731.3, expiration: '2026-11-30', strike: 814, option_type: 'put', open_interest: 0, bid: 45.2, ask: 48.03, implied_volatility: 1e-5 },
    { underlying_price: 731.3, expiration: 'soon', strike: 700, option_type: 'call', implied_volatility: 0.2 },
  ];
  const chain = parseObbChain('spy', [...rows, ...junk], 1);

  it('maps rows to the shared chain shape (100-share contracts, 16:00 New York expiry, mid marks)', () => {
    expect(chain).toMatchObject({ currency: 'SPY', spot: 731.3, at: 1 });
    expect(chain.options).toHaveLength(rows.length);
    const c730 = chain.options.find((o) => o.strike === 730 && o.type === 'call')!;
    expect(c730).toMatchObject({ multiplier: 100, oi: 2168, underlying: 731.3, iv: 0.21656, expiry: Z('2026-12-01T21:00:00Z') });
    expect(c730.markUsd).toBeCloseTo(4.87, 6);
    expect(c730.markBtc).toBeCloseTo(4.87 / 731.3, 9);
  });

  it('gives IV walls, gamma walls and open-interest walls', () => {
    const now = Z('2026-11-29T18:00:00Z');
    expect(atmIv(chain.options, now)?.iv).toBeCloseTo((0.21656 + 0.21809) / 2, 6);
    expect(oiWalls(chain.options, 731.3)).toEqual({ callOiWall: 750, putOiWall: 720 });
    // A huge far-away hedge does not become the wall.
    const hedge = { ...chain.options.find((o) => o.strike === 700 && o.type === 'put')!, strike: 400, oi: 99_999 };
    expect(oiWalls([...chain.options, hedge], 731.3).putOiWall).toBe(720);
    const mm = mmLevels(chain.options, chain.spot, now);
    expect(mm).toMatchObject({ callOiWall: 750, putOiWall: 720 });
    // Naive gamma walls peak at the money (the largest call / put gamma × OI), unlike the OI walls.
    expect(mm.ceiling).toBe(730);
    expect(mm.floor).toBe(720);
  });
});

describe('which market gets which options', () => {
  it('maps BTC / ETH to Deribit, stocks feeds and cash indices to yfinance, nothing else', () => {
    expect(optionsSource('BTCUSDT')).toEqual({ kind: 'deribit', ccy: 'BTC' });
    expect(optionsSource('AAPL', 'Stocks (free key)')).toEqual({ kind: 'stock', ticker: 'AAPL' });
    expect(optionsSource('NASDAQ:MSFT', 'Stocks (free key)')).toEqual({ kind: 'stock', ticker: 'MSFT' });
    expect(optionsSource('TSLA-USD-PERP', 'Vest Markets (stocks · gold · oil · FX · crypto perps)')).toEqual({ kind: 'stock', ticker: 'TSLA' });
    expect(optionsSource('US500', 'Forex · metals · indices')).toEqual({ kind: 'stock', ticker: '^SPX' });
    expect(optionsSource('NAS100')).toEqual({ kind: 'stock', ticker: '^NDX' });
    expect(optionsSource('EURUSD', 'Forex')).toBeUndefined();
    expect(optionsSource('ESZ6', 'Your licensed data')).toBeUndefined();
    expect(optionsSource('ESZ6', 'Your licensed data', 'spy')).toEqual({ kind: 'stock', ticker: 'SPY' });
  });
});

describe('electron/openbb.cjs sidecar module', () => {
  const ok = (body: string, status = 200) => ({ ok: status < 400, status, text: async () => body }) as unknown as Response;

  it('validates tickers and dates', () => {
    expect(['SPY', 'brk-b', '^SPX', 'RDS.A'].every(sidecar.validTicker)).toBe(true);
    expect(['', 'SPY&x=1', '../a', 'A'.repeat(14), 'SPY SPX'].some(sidecar.validTicker)).toBe(false);
    expect(sidecar.validDate('2026-12-05')).toBe(true);
    expect(sidecar.validDate('2026-13-45')).toBe(false);
    expect(sidecar.validDate('2026-12-05&x')).toBe(false);
  });

  it('answers "sidecar not running" when nothing listens and nothing can be launched', async () => {
    const f = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const ob = sidecar.createOpenbb({ baseUrl: 'http://openbb:6900', fetch: f });
    await expect(ob.optionChain('SPY')).rejects.toThrow(/^OpenBB sidecar not running/);
    expect(await ob.status()).toMatchObject({ running: false, canLaunch: false, url: 'http://openbb:6900' });
    await expect(ob.optionChain('SPY;rm')).rejects.toThrow('bad ticker');
  });

  it('fetches the chain from a running server on a fixed path', async () => {
    const urls: string[] = [];
    const f = vi.fn(async (u: string) => (urls.push(u), ok(u.endsWith('/docs') ? '<html>' : '{"results":[]}')));
    const ob = sidecar.createOpenbb({ baseUrl: 'http://127.0.0.1:6900/', fetch: f });
    expect(await ob.optionChain('^spx')).toBe('{"results":[]}');
    expect(urls.at(-1)).toBe('http://127.0.0.1:6900/api/v1/derivatives/options/chains?provider=yfinance&symbol=%5ESPX');
  });

  it('passes OpenBB errors through with their detail', async () => {
    const f = vi.fn(async (u: string) => (u.endsWith('/docs') ? ok('<html>') : ok('{"detail":"No data found for ZZZZ"}', 400)));
    await expect(sidecar.createOpenbb({ fetch: f }).optionChain('ZZZZ')).rejects.toThrow('OpenBB HTTP 400: No data found for ZZZZ');
  });

  it('reports a launcher that cannot start', async () => {
    const f = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const ob = sidecar.createOpenbb({ fetch: f, launcher: `${process.execPath}.definitely-missing`, port: 6999 });
    await expect(ob.ensure()).rejects.toThrow(/OpenBB sidecar not running \((could not start|exited)/);
  });

  it('finds the launcher only where one exists', () => {
    expect(sidecar.findLauncher('/no/such/app', {}, '/no/such/home')).toBeUndefined();
    expect(sidecar.findLauncher('/no/such/app', { TRADEMAX_OPENBB_API: process.execPath })).toBe(process.execPath);
  });

  it('registers on the web server ipcMain shim and answers "not running" without the compose service', async () => {
    const { createIpcMain } = await import('../server/electronShim');
    const ipc = createIpcMain();
    const { registerOpenbb } = require('../electron/openbb.cjs') as { registerOpenbb: (i: unknown, o: unknown) => unknown };
    registerOpenbb(ipc, { baseUrl: 'http://127.0.0.1:9', fetch: async () => Promise.reject(new Error('ECONNREFUSED')) });
    expect([...ipc.handlers.keys()].sort()).toEqual(['openbb-options', 'openbb-status']);
    await expect(Promise.resolve(ipc.handlers.get('openbb-options')!({}, 'SPY'))).rejects.toThrow(/OpenBB sidecar not running/);
  });

  it('asks Nasdaq for one validated date', async () => {
    const urls: string[] = [];
    const f = vi.fn(async (u: string) => (urls.push(u), ok('{"data":{"rows":[]}}')));
    expect(await sidecar.nasdaqCalendarDay('2026-12-05', f as unknown as typeof fetch)).toBe('{"data":{"rows":[]}}');
    expect(urls).toEqual(['https://api.nasdaq.com/api/calendar/economicevents?date=2026-12-05']);
    await expect(sidecar.nasdaqCalendarDay('2026-12-05&x=1', f as unknown as typeof fetch)).rejects.toThrow('bad calendar date');
    await expect(sidecar.nasdaqCalendarDay('2026-12-05', (async () => ok('', 403)) as unknown as typeof fetch)).rejects.toThrow('Nasdaq calendar HTTP 403');
  });
});
