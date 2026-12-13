import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { DERIV_BROKER, DerivBroker, derivLimitAmount } from '../src/exec/brokers/deriv';
import type { BrokerContext, BrokerRequest, BrokerTransport } from '../src/exec/brokers/types';
import type { VendorConnHandlers } from '../src/feeds/vendors/common';

/**
 * Deriv broker adapter against a fake Deriv server (no network). Message shapes follow the JSON schemas linked from
 * developers.deriv.com/llms/{proposal,buy,proposal-open-contract,contract-update,sell,portfolio,balance}.md.
 */

type Json = Record<string, unknown>;
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

class FakeDeriv {
  settingsView: Record<string, string | number | boolean | undefined> = { api: 'v1', appId: '1234', multiplier: 100, accountId: '', hasToken: true };
  accounts: Json[] = [
    { account_id: 'CR90000001', balance: 50, currency: 'USD', group: 'row', status: 'active', account_type: 'real' },
    { account_id: 'VRTC9000001', balance: 10000, currency: 'USD', group: 'row', status: 'active', account_type: 'demo' },
  ];
  otpStatus = 200;
  portfolio: Json[] = [];
  proposalError?: Json;
  buyError?: Json;
  /** Never answer buy requests (the socket drops before the reply). */
  holdBuy = false;
  authorize: Json = { loginid: 'VRTC1234', balance: 10000, currency: 'USD', scopes: ['read', 'trade'], is_virtual: 1 };
  authorizeError?: Json;
  requests: BrokerRequest[] = [];
  channels: string[] = [];
  sent: Json[] = [];
  h?: VendorConnHandlers;
  closed = 0;
  private contractSeq = 5000;

  readonly transport: BrokerTransport = {
    settings: async () => this.settingsView,
    request: async (_b, req) => {
      this.requests.push(req);
      if (req.method === 'GET' && req.path === '/trading/v1/options/accounts') return { status: 200, body: JSON.stringify({ data: this.accounts, meta: { endpoint: req.path, method: 'GET', timing: 3 } }) };
      const m = /^\/trading\/v1\/options\/accounts\/([^/]+)\/otp$/.exec(req.path);
      if (req.method === 'POST' && m) {
        if (this.otpStatus !== 200) return { status: this.otpStatus, body: JSON.stringify({ errors: [{ status: this.otpStatus, code: 'Forbidden', message: 'insufficient scope' }] }) };
        const kind = this.accounts.find((a) => a.account_id === m[1])?.account_type === 'demo' ? 'demo' : 'real';
        return { status: 200, body: JSON.stringify({ data: { url: `wss://api.derivws.com/trading/v1/options/ws/${kind}?otp=abc123` } }) };
      }
      return { status: 404, body: '' };
    },
    open: (_b, channel, h) => {
      this.channels.push(channel);
      this.h = h;
      queueMicrotask(() => {
        h.onState('open');
        if (channel === 'trade') this.reply({ authorize: '<token>', req_id: 1 }, 'authorize', this.authorizeError ? { error: this.authorizeError } : { authorize: this.authorize });
      });
      return { write: (d) => this.onWrite(String(d)), close: () => this.closed++ };
    },
  };

  push(m: Json): void {
    this.h!.onData(JSON.stringify(m));
  }

  private reply(req: Json, msgType: string, body: Json): void {
    this.push({ echo_req: req, msg_type: msgType, req_id: req.req_id, ...body });
  }

  private onWrite(text: string): void {
    const req = JSON.parse(text) as Json;
    this.sent.push(req);
    queueMicrotask(() => this.answer(req));
  }

  private answer(req: Json): void {
    if (req.balance) return this.reply(req, 'balance', { balance: { balance: 10000, currency: 'USD', loginid: 'VRTC9000001', id: 'sub-bal' }, subscription: { id: 'sub-bal' } });
    if (req.portfolio) return this.reply(req, 'portfolio', { portfolio: { contracts: this.portfolio } });
    if (req.proposal) {
      if (this.proposalError) return this.reply(req, 'proposal', { error: this.proposalError });
      return this.reply(req, 'proposal', { proposal: { id: 'c84a793b8a877999ce109b22f7ceead3', ask_price: req.amount, date_start: 1793305824, longcode: 'x', payout: 0, spot: 1000, spot_time: 1793305824 } });
    }
    if (typeof req.buy === 'string') {
      if (this.holdBuy) return;
      if (this.buyError) return this.reply(req, 'buy', { error: this.buyError });
      const id = ++this.contractSeq;
      return this.reply(req, 'buy', { buy: { balance_after: 9990, buy_price: req.price, contract_id: id, longcode: 'x', payout: 0, purchase_time: 1793305825, shortcode: 'MULTUP_R_75', start_time: 1793305825, transaction_id: 1 } });
    }
    if (req.proposal_open_contract) {
      const id = req.contract_id as number;
      const known = this.portfolio.find((p) => p.contract_id === id);
      return this.reply(req, 'proposal_open_contract', {
        proposal_open_contract: {
          contract_id: id,
          contract_type: known?.contract_type ?? 'MULTUP',
          underlying_symbol: known?.underlying_symbol ?? 'R_75',
          buy_price: String(known?.buy_price ?? 10),
          entry_spot: '1000.50',
          entry_spot_time: 1793305826,
          is_sold: 0,
          status: 'open',
          profit: '0.00',
          currency: 'USD',
        },
        subscription: { id: `poc-${id}` },
      });
    }
    if (req.contract_update) return this.reply(req, 'contract_update', { contract_update: { stop_loss: { order_amount: -5, value: '995.5' } } });
    if (req.sell !== undefined) return this.reply(req, 'sell', { sell: { contract_id: req.sell, sold_for: 9.5, balance_after: 9999, transaction_id: 2, reference_id: 1 } });
    if (req.ping) return this.reply(req, 'ping', { ping: 'pong' });
  }

  /** Server-side close of a contract (stop-loss / take-profit hit or sold). */
  sold(id: number, exit: number, profit: number, limit: Json = {}): void {
    this.push({
      msg_type: 'proposal_open_contract',
      echo_req: { proposal_open_contract: 1, contract_id: id, subscribe: 1 },
      proposal_open_contract: { contract_id: id, contract_type: 'MULTUP', underlying_symbol: 'R_75', buy_price: '10.00', entry_spot: '1000.50', entry_spot_time: 1793305826, is_sold: 1, status: 'sold', exit_spot: String(exit), exit_spot_time: 1793305900, sell_time: 1793305900, profit: String(profit), limit_order: limit },
    });
  }
}

let broker: DerivBroker | undefined;
afterEach(() => broker?.stop());

async function setup(f = new FakeDeriv(), last: number | undefined = 1000) {
  const emitted: Json[] = [];
  const statuses: Array<[string, string]> = [];
  broker = DERIV_BROKER.create() as DerivBroker;
  const ctx: BrokerContext = {
    symbol: 'R_75',
    transport: f.transport,
    emit: (m) => emitted.push(m),
    status: (l, t) => statuses.push([l, t]),
    lastPrice: () => last,
    now: () => 1_700_000_000_000,
  };
  broker.start(ctx);
  await flush();
  return { f, b: broker, emitted, statuses, of: (t: string) => emitted.filter((m) => m.t === t) };
}

const order = (o: Partial<Json> = {}) => ({ t: 'order', id: 'TM1', account: 'VRTC9000001', symbol: 'R_75', side: 'buy', qty: 10, type: 'market', sl: 990, tp: 1020, tif: 'day', tag: 'manual:x', ...o }) as never;

describe('DerivBroker (v1 API: REST OTP + websocket)', () => {
  it('connects to the DEMO account by default and reports it (demo flag, balance, orders allowed)', async () => {
    const { f, of } = await setup();
    expect(f.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /trading/v1/options/accounts', 'POST /trading/v1/options/accounts/VRTC9000001/otp']);
    expect(f.channels).toEqual(['otp:wss://api.derivws.com/trading/v1/options/ws/demo?otp=abc123']);
    expect(of('account')[0]).toMatchObject({ id: 'VRTC9000001', name: 'VRTC9000001', currency: 'USD', ordersAllowed: true, demo: true, balance: 10000 });
    expect(f.sent).toContainEqual(expect.objectContaining({ balance: 1, subscribe: 1 }));
    expect(f.sent).toContainEqual(expect.objectContaining({ portfolio: 1 }));
    expect(of('position').at(-1)).toMatchObject({ account: 'VRTC9000001', symbol: 'R_75', qty: 0 });
    // balance stream keeps the account updated
    f.push({ msg_type: 'balance', balance: { balance: 9876.5, currency: 'USD', loginid: 'VRTC9000001' }, subscription: { id: 'sub-bal' } });
    expect(of('account').at(-1)).toMatchObject({ balance: 9876.5 });
  });

  it('real account only when its ID is configured', async () => {
    const f = new FakeDeriv();
    f.settingsView.accountId = 'CR90000001';
    const { of } = await setup(f);
    expect(f.channels[0]).toContain('/ws/real?otp=');
    expect(of('account')[0]).toMatchObject({ id: 'CR90000001', demo: false });
  });

  it('market order → proposal → buy → ack → entry fill → position', async () => {
    const { f, b, of } = await setup();
    expect(b.command(order())).toBe(true);
    await flush();
    const prop = f.sent.find((m) => m.proposal);
    expect(prop).toMatchObject({ proposal: 1, amount: 10, basis: 'stake', contract_type: 'MULTUP', currency: 'USD', underlying_symbol: 'R_75', multiplier: 100, limit_order: { stop_loss: 10, take_profit: 20 } });
    expect(prop).not.toHaveProperty('duration');
    expect(prop).not.toHaveProperty('symbol');
    expect(f.sent.find((m) => typeof m.buy === 'string')).toMatchObject({ buy: 'c84a793b8a877999ce109b22f7ceead3', price: 10 });
    expect(of('order-ack')[0]).toMatchObject({ id: 'TM1', account: 'VRTC9000001', status: 'accepted', brokerId: '5001' });
    expect(f.sent).toContainEqual(expect.objectContaining({ proposal_open_contract: 1, contract_id: 5001, subscribe: 1 }));
    expect(of('fill')[0]).toMatchObject({ id: 'TM1', account: 'VRTC9000001', symbol: 'R_75', side: 'buy', qty: 10, price: 1000.5, ts: 1793305826000, role: 'entry' });
    expect(of('position').at(-1)).toMatchObject({ qty: 10, avg: 1000.5 });

    // Deriv's stop-loss closes it
    f.sold(5001, 990.4, -10.1, { stop_loss: { order_amount: -10, display_order_amount: '-10.00', value: '990.5' } });
    expect(of('fill').at(-1)).toMatchObject({ id: 'TM1', side: 'sell', qty: 10, price: 990.4, role: 'sl', ts: 1793305900000 });
    expect(of('position').at(-1)).toMatchObject({ qty: 0 });
  });

  it('sell side → MULTDOWN, negative position; take-profit exit role', async () => {
    const { f, b, of } = await setup();
    b.command(order({ id: 'TM2', side: 'sell', qty: 5, sl: 1010, tp: 980 }));
    await flush();
    expect(f.sent.find((m) => m.proposal)).toMatchObject({ contract_type: 'MULTDOWN', amount: 5, limit_order: { stop_loss: 5, take_profit: 10 } });
    expect(of('position').at(-1)).toMatchObject({ qty: -5, avg: 1000.5 });
    f.sold(5001, 980.1, 10.05, { take_profit: { order_amount: 10, value: '980.5' } });
    expect(of('fill').at(-1)).toMatchObject({ side: 'buy', role: 'tp' });
  });

  it('SL / TP price → Deriv amount conversion (stake × multiplier × |entry − price| / entry, cents, min 0.10)', () => {
    expect(derivLimitAmount(10, 100, 1000, 990)).toBe(10);
    expect(derivLimitAmount(10, 100, 1000, 1020)).toBe(20);
    expect(derivLimitAmount(25, 200, 1.0832, 1.0812)).toBeCloseTo(9.23, 2);
    expect(derivLimitAmount(1, 10, 1000, 999.99)).toBe(0.1);
    expect(derivLimitAmount(10, 100, undefined, 990)).toBeUndefined();
    expect(derivLimitAmount(10, 100, 1000, undefined)).toBeUndefined();
  });

  it('rejects with Deriv\'s error message (proposal and buy)', async () => {
    const f = new FakeDeriv();
    f.proposalError = { code: 'ContractCreationFailure', message: 'Enter an amount equal to or lower than 1000.00.' };
    const { b, of } = await setup(f);
    b.command(order());
    await flush();
    expect(of('order-reject')[0]).toMatchObject({ id: 'TM1', reason: 'Enter an amount equal to or lower than 1000.00.' });
    expect(f.sent.some((m) => m.buy !== undefined)).toBe(false);
    f.proposalError = undefined;
    f.buyError = { code: 'InsufficientBalance', message: 'Your account balance is insufficient to buy this contract.' };
    b.command(order({ id: 'TM3' }));
    await flush();
    expect(of('order-reject').at(-1)).toMatchObject({ id: 'TM3', reason: 'Your account balance is insufficient to buy this contract.' });
    expect(of('order-ack')).toHaveLength(0);
  });

  it('limit / stop orders are rejected (market only)', async () => {
    const { f, b, of } = await setup();
    expect(b.command(order({ type: 'limit', price: 995 }))).toBe(true);
    expect(b.command(order({ id: 'TM4', type: 'stop', price: 1005 }))).toBe(true);
    expect(of('order-reject').map((r) => r.reason)).toEqual(['Deriv: only market orders', 'Deriv: only market orders']);
    expect(f.sent.some((m) => m.proposal)).toBe(false);
  });

  it('modify → contract_update with amounts from the real entry spot', async () => {
    const { f, b, of } = await setup();
    b.command(order());
    await flush();
    expect(b.command({ t: 'modify', id: 'TM1', account: 'VRTC9000001', sl: 995.5 })).toBe(true);
    await flush();
    const upd = f.sent.find((m) => m.contract_update);
    // 10 × 100 × (1000.5 − 995.5) / 1000.5 = 4.9975 → 5.00
    expect(upd).toMatchObject({ contract_update: 1, contract_id: 5001, limit_order: { stop_loss: 5 } });
    expect((upd!.limit_order as Json).take_profit).toBeUndefined();
    expect(of('order-ack').at(-1)).toMatchObject({ id: 'TM1', status: 'modified' });
  });

  it('flatten sells the symbol\'s contracts; the kill switch (no symbol) sells every open contract on the account', async () => {
    const f = new FakeDeriv();
    f.portfolio = [
      { contract_id: 7001, contract_type: 'MULTUP', underlying_symbol: 'R_75', buy_price: 20, currency: 'USD' },
      { contract_id: 7002, contract_type: 'MULTDOWN', underlying_symbol: 'frxEURUSD', buy_price: 5, currency: 'USD' },
    ];
    const { b, of } = await setup(f);
    // open external position on R_75 picked up from portfolio + proposal_open_contract
    expect(of('position').at(-1)).toMatchObject({ qty: 20, avg: 1000.5 });
    b.command(order());
    await flush();
    expect(b.command({ t: 'flatten', account: 'VRTC9000001', symbol: 'R_75' })).toBe(true);
    await flush();
    const sells = () => f.sent.filter((m) => m.sell !== undefined).map((m) => m.sell);
    expect(sells().sort()).toEqual([5001, 7001]);
    expect(sells().every((s) => (f.sent.find((m) => m.sell === s) as Json).price === 0)).toBe(true);

    // closed by TradeMax → role 'exit'
    f.sold(5001, 1001, 0.5);
    expect(of('fill').at(-1)).toMatchObject({ id: 'TM1', role: 'exit', side: 'sell' });

    expect(b.command({ t: 'flatten', account: 'VRTC9000001' })).toBe(true);
    await flush();
    expect(new Set(sells())).toEqual(new Set([5001, 7001, 7002]));
  });

  it('a token without the trade scope → account with ordersAllowed false and an error status', async () => {
    const f = new FakeDeriv();
    f.otpStatus = 403;
    const { b, of, statuses } = await setup(f);
    expect(of('account')[0]).toMatchObject({ id: 'VRTC9000001', ordersAllowed: false, reason: expect.stringContaining('trade scope') });
    expect(statuses.some(([l]) => l === 'error')).toBe(true);
    expect(f.channels).toHaveLength(0);
    expect(b.command(order())).toBe(false);
  });

  it('socket drop after the buy was written: outcome UNKNOWN, not a reject; before it: reject', async () => {
    const { f, b, of, statuses } = await setup();
    f.holdBuy = true;
    b.command(order());
    await flush();
    expect(f.sent.some((m) => typeof m.buy === 'string')).toBe(true);
    f.h!.onState('closed');
    expect(of('order-reject')).toHaveLength(0);
    expect(statuses.some(([l, t]) => l === 'error' && /TM1: outcome UNKNOWN/.test(t))).toBe(true);
  });

  it('socket drop while waiting for the proposal rejects the order (no buy was sent)', async () => {
    const { f, b, of } = await setup();
    b.command(order());
    f.h!.onState('closed'); // before the proposal answer (queued microtask) arrives
    expect(of('order-reject')[0]).toMatchObject({ id: 'TM1', reason: expect.stringContaining('before the contract was bought') });
  });

  it('order before the socket is ready cannot be sent', () => {
    const b = new DerivBroker();
    expect(b.command(order())).toBe(false);
  });
});

describe('DerivBroker (legacy v3 authorize)', () => {
  it('authorize → account (VR = demo), scopes without trade → ordersAllowed false', async () => {
    const f = new FakeDeriv();
    f.settingsView.api = 'legacy';
    f.authorize = { loginid: 'VRTC1234', balance: 10000, currency: 'USD', scopes: ['read'] };
    const { b, of } = await setup(f);
    expect(f.channels).toEqual(['trade']);
    expect(f.requests).toHaveLength(0);
    expect(of('account')[0]).toMatchObject({ id: 'VRTC1234', demo: true, ordersAllowed: false });
    b.command(order({ account: 'VRTC1234' }));
    expect(of('order-reject')[0]).toMatchObject({ reason: 'Deriv token lacks the Trade scope' });
  });

  it('trade scope + real loginid', async () => {
    const f = new FakeDeriv();
    f.settingsView.api = 'legacy';
    f.authorize = { loginid: 'CR123456', balance: 50, currency: 'USD', scopes: ['read', 'trade'] };
    const { of } = await setup(f);
    expect(of('account')[0]).toMatchObject({ id: 'CR123456', demo: false, ordersAllowed: true });
  });

  it('authorize error → status error, no reconnect loop', async () => {
    const f = new FakeDeriv();
    f.settingsView.api = 'legacy';
    f.authorizeError = { code: 'InvalidToken', message: 'The token is invalid.' };
    const { of, statuses } = await setup(f);
    expect(statuses.find(([l]) => l === 'error')?.[1]).toContain('The token is invalid.');
    expect(of('account')).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 1200));
    expect(f.channels).toHaveLength(1);
  });
});

// ───────────────────────── main-process module ─────────────────────────

const require = createRequire(import.meta.url);
const mod = require('../electron/brokers/deriv.cjs') as {
  id: string;
  schema: { fields: Record<string, unknown>; secrets: string[] };
  validField(name: string, v: unknown): boolean | undefined;
  buildRequest(req: Json, ctx: Ctx): { url: string; method: string; headers: Record<string, string> };
  ws(channel: string, ctx: Ctx): { url: string; open?: string[] };
};
interface Ctx {
  fields: Record<string, unknown>;
  secret(name: string): string | undefined;
}
const TOKEN = 'a1-SECRETtokenXYZ';
const ctxOf = (fields: Record<string, unknown> = {}, token: string | null = TOKEN): Ctx => ({ fields: { ...mod.schema.fields, ...fields }, secret: (n) => (n === 'token' && token !== null ? token : undefined) });
const thrown = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return String((e as Error).message);
  }
  return '';
};

describe('electron/brokers/deriv.cjs', () => {
  it('schema: id, token secret, non-secret multiplier', () => {
    expect(mod.id).toBe('deriv');
    expect(mod.schema.secrets).toEqual(['token']);
    expect(mod.schema.fields).toMatchObject({ appId: '1089', endpoint: 'wss://ws.derivws.com/websockets/v3', multiplier: 100, api: 'v1' });
  });

  it('legacy ws("trade"): URL with app_id and an authorize frame carrying the token', () => {
    const s = mod.ws('trade', ctxOf());
    expect(s.url).toBe('wss://ws.derivws.com/websockets/v3?app_id=1089');
    expect(s.open).toEqual([JSON.stringify({ authorize: TOKEN, req_id: 1 })]);
    expect(s.url).not.toContain(TOKEN);
  });

  it('ws throws without a token (and never puts the token in an error)', () => {
    expect(thrown(() => mod.ws('trade', ctxOf({}, null)))).toMatch(/token not set/);
    for (const msg of [
      thrown(() => mod.ws('trade', ctxOf({ appId: 'abc' }))),
      thrown(() => mod.ws('trade', ctxOf({ endpoint: 'wss://evil.example.com/ws' }))),
      thrown(() => mod.ws('nope', ctxOf())),
      thrown(() => mod.ws('otp:wss://evil.example.com/trading/v1/options/ws/demo?otp=1', ctxOf())),
      thrown(() => mod.buildRequest({ method: 'POST', path: '/wallet/v1/transfers' }, ctxOf())),
      thrown(() => mod.buildRequest({ method: 'GET', path: '/trading/v1/options/accounts' }, ctxOf({}, null))),
    ]) {
      expect(msg).not.toBe('');
      expect(msg).not.toContain(TOKEN);
    }
  });

  it('v1 OTP channel: only the configured Deriv host and the demo / real gateways', () => {
    expect(mod.ws('otp:wss://api.derivws.com/trading/v1/options/ws/demo?otp=abc123', ctxOf())).toEqual({ url: 'wss://api.derivws.com/trading/v1/options/ws/demo?otp=abc123' });
    expect(mod.ws('otp:wss://api.derivws.com/trading/v1/options/ws/real?otp=Z9_-.', ctxOf()).open).toBeUndefined();
    expect(() => mod.ws('otp:wss://api.derivws.com/trading/v1/options/ws/public?otp=1', ctxOf())).toThrow();
    expect(() => mod.ws('otp:wss://api.derivws.com/trading/v1/options/ws/demo?otp=1&x=2', ctxOf())).toThrow();
    expect(() => mod.ws('otp:ws://api.derivws.com/trading/v1/options/ws/demo?otp=1', ctxOf())).toThrow();
    expect(mod.ws('otp:ws://127.0.0.1:9000/trading/v1/options/ws/demo?otp=t', ctxOf({ baseUrl: 'http://127.0.0.1:9000' })).url).toBe('ws://127.0.0.1:9000/trading/v1/options/ws/demo?otp=t');
  });

  it('buildRequest: Bearer token + Deriv-App-ID on the two allowed paths only', () => {
    const r = mod.buildRequest({ method: 'GET', path: '/trading/v1/options/accounts' }, ctxOf());
    expect(r).toMatchObject({ url: 'https://api.derivws.com/trading/v1/options/accounts', method: 'GET' });
    expect(r.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}`, 'Deriv-App-ID': '1089' });
    expect(mod.buildRequest({ method: 'POST', path: '/trading/v1/options/accounts/VRTC9000001/otp' }, ctxOf()).url).toBe('https://api.derivws.com/trading/v1/options/accounts/VRTC9000001/otp');
    expect(() => mod.buildRequest({ method: 'GET', path: '/trading/v1/options/accounts/../../wallet' }, ctxOf())).toThrow();
    expect(() => mod.buildRequest({ method: 'DELETE', path: '/trading/v1/options/accounts' }, ctxOf())).toThrow();
    expect(() => mod.buildRequest({ method: 'GET', path: '/trading/v1/options/accounts' }, ctxOf({ api: 'legacy' }))).toThrow(/websocket/);
  });

  it('validField rules', () => {
    const v = mod.validField;
    expect(v('appId', '1089')).toBe(true);
    expect(v('appId', '')).toBe(false);
    expect(v('appId', '10 89')).toBe(false);
    expect(v('endpoint', 'wss://ws.derivws.com/websockets/v3')).toBe(true);
    expect(v('endpoint', 'wss://ws.binaryws.com/websockets/v3')).toBe(true);
    expect(v('endpoint', 'wss://green.derivws.com/websockets/v3')).toBe(true);
    expect(v('endpoint', 'ws://127.0.0.1:8080/websockets/v3')).toBe(true);
    expect(v('endpoint', 'ws://ws.derivws.com/websockets/v3')).toBe(false);
    expect(v('endpoint', 'wss://derivws.com.evil.io/websockets/v3')).toBe(false);
    expect(v('endpoint', 'wss://evil.io/?x=ws.derivws.com')).toBe(false);
    expect(v('endpoint', 'https://ws.derivws.com/websockets/v3')).toBe(false);
    expect(v('baseUrl', 'https://api.derivws.com')).toBe(true);
    expect(v('baseUrl', 'https://api.example.com')).toBe(false);
    expect(v('baseUrl', 'http://api.derivws.com')).toBe(false);
    expect(v('multiplier', 100)).toBe(true);
    expect(v('multiplier', 0)).toBe(false);
    expect(v('multiplier', 2.5)).toBe(false);
    expect(v('api', 'legacy')).toBe(true);
    expect(v('api', 'x')).toBe(false);
    expect(v('accountId', '')).toBe(true);
    expect(v('accountId', 'CR 1')).toBe(false);
    expect(v('somethingElse', 'x')).toBeUndefined();
  });
});
