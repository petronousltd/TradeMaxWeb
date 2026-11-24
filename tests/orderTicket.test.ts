import { describe, expect, it } from 'vitest';
import { orderTicket, ticketLines } from '../src/exec/orderTicket';

const base = { entry: 100, stop: 98, target: 106, accountValue: 1000, leverage: 10, feePct: 0.01, mmPct: 0.5 } as const;

describe('order ticket (prop long / short)', () => {
  it('% of trading power: order value, qty, margin, fees, P&L', () => {
    const t = orderTicket({ ...base, side: 'long', mode: 'pct', pct: 50 });
    expect(t.tradingPower).toBe(10_000);
    expect(t.orderValue).toBe(5000);
    expect(t.qty).toBe(50);
    expect(t.margin).toBe(500);
    expect(t.fee).toBeCloseTo(0.5, 10);
    // +6 × 50 = 300, minus entry fee 0.5 and exit fee 0.01 % of 5,300 = 0.53.
    expect(t.pnlTarget).toBeCloseTo(300 - 0.5 - 0.53, 10);
    expect(t.pnlStop).toBeCloseTo(-100 - 0.5 - 0.49, 10);
    // Liquidation: 10× → 10 % − 0.5 % = 9.5 % below the entry.
    expect(t.liq).toBeCloseTo(90.5, 10);
    expect(t.liqBeforeStop).toBe(false);
  });

  it('short with high leverage: liquidation before the stop loses the margin', () => {
    const t = orderTicket({ ...base, side: 'short', entry: 100, stop: 103, target: 94, leverage: 50, mode: 'usd', amountUsd: 2000 });
    // 50× → 2 % − 0.5 % = 1.5 % above: 101.5, before the 103 stop.
    expect(t.liq).toBeCloseTo(101.5, 10);
    expect(t.liqBeforeStop).toBe(true);
    expect(t.pnlStop).toBeCloseTo(-40 - 0.2, 10); // margin 2,000 / 50 = 40, plus the entry fee
    expect(t.warnings.join(' ')).toMatch(/before your stop/);
  });

  it('prop risk size, unrealized P&L and margin ratio; lines render', () => {
    const t = orderTicket({ ...base, side: 'long', mode: 'risk', riskQty: 3, price: 101 });
    expect(t.orderValue).toBe(300);
    expect(t.upnl).toBeCloseTo(3, 10);
    expect(t.maintMargin).toBeCloseTo(1.5, 10);
    expect(t.marginRatio).toBeCloseTo((1.5 / 1003) * 100, 10);
    const lines = ticketLines(t, { side: 'long', leverage: 10, mode: 'risk', feePct: 0.01 }, (p) => p.toFixed(2));
    expect(lines).toHaveLength(4);
    expect(lines[1]).toContain('Liq. price (Long) 90.50');
  });
});
