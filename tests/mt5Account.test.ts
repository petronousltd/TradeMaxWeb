import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const acct = require('../electron/mt5Account.cjs') as {
  buildStartupIni(o: Record<string, unknown>): string;
  periodFor(tfMs: number): string;
};

const base = { login: '123456', server: 'Broker-Demo', symbol: 'EURUSD', period: 'M5', expert: 'TradeMax\\TradeMaxBridge' };

describe('MT5 account login (terminal startup file)', () => {
  it('logs in to the account and attaches the bridge to a chart', () => {
    const ini = acct.buildStartupIni({ ...base, password: 'pw', keepPassword: false });
    const lines = ini.split('\r\n');
    expect(lines).toEqual(
      expect.arrayContaining(['[Common]', 'Login=123456', 'Password=pw', 'Server=Broker-Demo', 'KeepPrivate=0', '[Experts]', 'AllowLiveTrading=0', 'AllowDllImport=0', '[StartUp]', 'Expert=TradeMax\\TradeMaxBridge', 'Symbol=EURUSD', 'Period=M5']),
    );
    expect(ini).not.toMatch(/ExpertParameters/);
  });

  it('no password → MT5 uses the one it remembers; orders need the explicit preset + Algo Trading', () => {
    const ini = acct.buildStartupIni({ ...base, allowAlgo: true, preset: 'TradeMaxBridge-orders.set', keepPassword: true });
    expect(ini).not.toMatch(/Password=/);
    expect(ini).toMatch(/AllowLiveTrading=1/);
    expect(ini).toMatch(/ExpertParameters=TradeMaxBridge-orders\.set/);
    expect(ini).toMatch(/KeepPrivate=1/);
  });

  it('rejects anything that could inject settings or is not an MT5 account', () => {
    expect(() => acct.buildStartupIni({ ...base, password: 'pw\r\n[StartUp]\r\nExpert=evil' })).toThrow(/line breaks/);
    expect(() => acct.buildStartupIni({ ...base, login: '12a' })).toThrow(/digits only/);
    expect(() => acct.buildStartupIni({ ...base, server: 'x\n[Common]' })).toThrow(/Server/);
    expect(() => acct.buildStartupIni({ ...base, symbol: 'EUR USD\n' })).toThrow(/Symbol/);
  });

  it('maps the TradeMax timeframe to an MT5 chart period', () => {
    expect(acct.periodFor(1000)).toBe('M1');
    expect(acct.periodFor(300_000)).toBe('M5');
    expect(acct.periodFor(600_000)).toBe('M5');
    expect(acct.periodFor(3_600_000)).toBe('H1');
    expect(acct.periodFor(86_400_000)).toBe('D1');
  });
});
