/** Regression tests for the December 2026 audit: trading keys, workspaces, wallet signing, coin trade rules. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { refusedByRights, ALL_RIGHTS } from '../server/userRegistry';
import { StateStore } from '../server/state';
import { inheritable, LayeredState, noteWorkspaceEmail, createWorkspace, readWorkspaceInfo, workspaceAccess } from '../server/workspaces';
import { claimBrowser, pullState, syncable } from '../src/web/stateSync';
import { buildEip1559, bytesToHex, signEip1559, solSignatureOf, type EvmRpc } from '../src/coin/hotWallet';
import { liqOf, parseDexPairs } from '../src/coin/parsers';
import { refusedByNode } from '../src/coin/swap';
import * as R from '../src/coin/tradeRules';
import { monitorRows, PROPOSAL_TTL_MS, type Entry } from '../src/coin/pipeline';
import { DEFAULT_CONFIG, dayCount, emptyState, recordProposal } from '../src/coin/autoEntry';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tm-audit-'));
const PERPS = 'trademax.perps.trade.v1';

class MemStorage {
  m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  key = (i: number) => [...this.m.keys()][i] ?? null;
  getItem = (k: string) => this.m.get(k) ?? null;
  setItem = (k: string, v: string) => void this.m.set(k, v);
  removeItem = (k: string) => void this.m.delete(k);
}

describe('trading keys stay in the browser that made them', () => {
  it('the perps trade key is neither mirrored nor inherited, and old copies leave the file', () => {
    expect(syncable(PERPS)).toBe(false);
    for (const k of [PERPS, 'trademax.alpacaKey', 'trademax.alpacaSecret', 'trademax.options.pos.v1', 'trademax.brokerHedge.v1', 'trademax.vestPass.v1']) expect(inheritable(k)).toBe(false);
    const f = path.join(tmp(), 'state.json');
    fs.writeFileSync(f, JSON.stringify({ rev: 3, items: { [PERPS]: '{"agents":{"x":{"priv":"k"}}}', 'trademax.layout': 'A' } }));
    const s = new StateStore(f, 1);
    expect(Object.keys(s.items)).toEqual(['trademax.layout']);
    s.flush();
    expect(fs.readFileSync(f, 'utf8')).not.toContain('priv');
  });
  it('broker keys copied into a workspace by an older version are removed once; the user’s own stay', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'own-settings.json'), '{}');
    fs.writeFileSync(path.join(d, 'u.json'), JSON.stringify({ rev: 1, items: { 'trademax.alpacaKey': 'ADMIN', 'trademax.alpacaSecret': 'MINE' } }));
    const admin = new StateStore(path.join(d, 'admin.json'), 1);
    admin.apply({ set: { 'trademax.alpacaKey': 'ADMIN', 'trademax.alpacaSecret': 'S' } });
    const w = new LayeredState(new StateStore(path.join(d, 'u.json'), 1), admin, path.join(d, 'removed.json'));
    expect(w.snapshot().items).toEqual({ 'trademax.alpacaSecret': 'MINE' });
  });
  it('another account on the same browser never finds the first one’s keys', () => {
    const s = new MemStorage();
    s.setItem(PERPS, 'key');
    claimBrowser(s as unknown as Storage, 'alice');
    expect(s.getItem(PERPS)).toBeNull(); // once after the update
    s.setItem(PERPS, 'alice-key');
    claimBrowser(s as unknown as Storage, 'alice');
    expect(s.getItem(PERPS)).toBe('alice-key');
    claimBrowser(s as unknown as Storage, 'bob');
    expect(s.getItem(PERPS)).toBeNull();
  });
});

describe('edits made just before a reload', () => {
  const sync = async (putOk: boolean) => {
    const s = new MemStorage();
    s.setItem('trademax.alerts', 'NEW');
    s.setItem('trademax.web.unsent', JSON.stringify(['trademax.alerts']));
    const server: Record<string, string> = { 'trademax.alerts': 'OLD' };
    const fetchFn = (async (_u: string, i?: RequestInit) => {
      if (i?.method === 'PUT') {
        if (!putOk) return new Response('', { status: 500 });
        Object.assign(server, (JSON.parse(String(i.body)) as { set: object }).set);
        return new Response('{}');
      }
      return new Response(JSON.stringify({ rev: 2, items: server }));
    }) as typeof fetch;
    await pullState({ storage: s as unknown as Storage, fetchFn, base: '/' });
    return { s, server };
  };
  it('are sent before the older server copy is pulled', async () => {
    const { s, server } = await sync(true);
    expect(server['trademax.alerts']).toBe('NEW');
    expect(s.getItem('trademax.alerts')).toBe('NEW');
    expect(s.getItem('trademax.web.unsent')).toBeNull();
  });
  it('survive when the server cannot store them yet', async () => {
    const { s } = await sync(false);
    expect(s.getItem('trademax.alerts')).toBe('NEW');
    expect(s.getItem('trademax.web.unsent')).not.toBeNull();
  });
});

describe('Users page', () => {
  it('blocking a user by username also blocks the e-mail the settings allow; never the owner', () => {
    const cfg = { allowed: ['alice@x.com'], admins: ['boss'], disabled: ['alice', 'boss'] };
    const never = () => undefined;
    expect(workspaceAccess({ username: 'alice', email: 'alice@x.com' }, false, cfg, never, never)).toMatch(/blocked/);
    expect(workspaceAccess({ username: 'boss' }, false, cfg, never, never)).toBeUndefined();
  });
  it('options data from keyed sources needs the keyed-feeds right', () => {
    const r = { ...ALL_RIGHTS, premiumFeeds: false };
    expect(refusedByRights('options-feed', r, ['tradier'])).toBe('premiumFeeds');
    expect(refusedByRights('options-feed', r, ['cboe'])).toBeUndefined();
  });
  it('remembers the owner’s e-mail; a deleted workspace is not written again', () => {
    const d = path.join(tmp(), 'bob');
    createWorkspace(d, 'Desk', 'bob');
    noteWorkspaceEmail(d, 'bob@x.com');
    expect(readWorkspaceInfo(d)).toMatchObject({ name: 'Desk', username: 'bob', email: 'bob@x.com' });
    const f = path.join(d, 'state.json');
    const s = new StateStore(f, 1);
    s.apply({ set: { a: '1' } });
    s.dispose();
    s.flush();
    expect(fs.existsSync(f)).toBe(false);
  });
});

describe('hot wallet signing', () => {
  const tx = (nonce: bigint) => ({ chainId: 1n, nonce, maxPriorityFeePerGas: 1n, maxFeePerGas: 2n, gasLimit: 21000n, to: `0x${'11'.repeat(20)}`, value: 0n, data: '0x' });
  it('r and s are canonical RLP integers (no leading zero byte)', () => {
    const priv = `0x${'01'.repeat(32)}`;
    let short = 0;
    for (let n = 0n; n < 600n; n++) {
      const raw = signEip1559(tx(n) as never, priv).raw;
      // the payload ends …[r][s]; a padded 32-byte integer would read a0 00…
      const tail = raw.slice(-132);
      if (/^a0/.test(tail) && !/^a000/.test(tail) && /^a0/.test(tail.slice(66)) && !/^a000/.test(tail.slice(66))) continue;
      expect(tail).not.toMatch(/^a000/);
      expect(raw.slice(-66)).not.toMatch(/^a000/);
      short++;
    }
    expect(short).toBeGreaterThan(0); // the case really occurred
  });
  it('a call the node says will revert is not sent; no answer falls back', async () => {
    const rpc = (err: string): EvmRpc =>
      (async (m: string) => {
        if (m === 'eth_estimateGas') throw new Error(err);
        if (m === 'eth_getBlockByNumber') return { baseFeePerGas: '0x1' };
        return '0x1';
      }) as unknown as EvmRpc;
    const o = { chainId: 1, from: `0x${'22'.repeat(20)}`, to: `0x${'11'.repeat(20)}`, data: '0x', value: 0n };
    await expect(buildEip1559({ ...o, rpc: rpc('execution reverted: TRANSFER_FAILED') })).rejects.toThrow(/reverted/);
    expect((await buildEip1559({ ...o, rpc: rpc('fetch failed') })).gasLimit).toBe(300_000n);
  });
  it('reads a Solana transaction id from the signed bytes; tells a refusal from a lost answer', () => {
    const b = new Uint8Array(65 + 10);
    b[0] = 1;
    b.fill(1, 1, 65);
    expect(solSignatureOf(b).length).toBeGreaterThan(80);
    expect(bytesToHex(b.slice(1, 2))).toMatch(/01$/);
    expect(refusedByNode(new Error('insufficient funds for gas'))).toBe(true);
    expect(refusedByNode(new Error('already known'))).toBe(false);
    expect(refusedByNode(new Error('The operation timed out'))).toBe(false);
  });
});

describe('coin rules', () => {
  it('a pair without a liquidity figure is unknown, not drained', () => {
    const raw = { chainId: 'bsc', pairAddress: '0xp', dexId: 'd', url: 'u', baseToken: { address: '0xt', symbol: 'T', name: 'T' }, quoteToken: { address: '0xq', symbol: 'Q' }, priceUsd: '1' };
    const [p] = parseDexPairs([raw]);
    expect(liqOf(p)).toBeNaN();
    expect(liqOf(parseDexPairs([{ ...raw, liquidity: { usd: 0 } }])[0])).toBe(0);
    const pos = { id: 'p', chainId: 'bsc', address: '0xt', symbol: 'T', owner: 'o', decimals: 6, qtyRaw: '1', soldRaw: '0', entryUsd: 1, costUsd: 1, openedAt: 0, highUsd: 1, highLiqUsd: 100_000, rules: { ...R.cloneRules(R.DEFAULT_RULES), rug: { liqDropPct: 50 } }, done: [], status: 'open', origin: 'trade' } as R.Position;
    expect(R.evaluate(pos, { priceUsd: 1, liquidityUsd: NaN, now: 1 })).toBeUndefined();
    expect(R.evaluate(pos, { priceUsd: 1, liquidityUsd: 0, now: 1 })?.kind).toBe('rug');
  });
  it('alerts say what happened', () => {
    const pos = { symbol: 'T', entryUsd: 1 } as R.Position;
    const t = { sellPct: 50, reason: 'x', keys: [] } as unknown as R.Trigger;
    const s = { priceUsd: 1, liquidityUsd: 1, now: 1 };
    expect(R.alertMessage(pos, t, s, 'BNB').body).toMatch(/Nothing was sold/);
    expect(R.alertMessage(pos, t, s, 'BNB', 'sold').body).not.toMatch(/Nothing was sold/);
  });
  it('a real proposal nobody signs frees its place after an hour', () => {
    const e = { key: 'k', chainId: 'bsc', address: '0xt', symbol: 'T', mode: 'real', usd: 5, at: 0, rank: 1, status: 'proposed', auto: false, note: '', rules: { tp: [] } } as unknown as Entry;
    const ctx = { trips: [], paper: {}, prices: {} };
    expect(monitorRows([e], ctx, PROPOSAL_TTL_MS - 1)[0].state).toBe('awaiting fill');
    expect(monitorRows([e], ctx, PROPOSAL_TTL_MS + 1)[0].state).toBe('closed');
  });
  it('blocked proposals do not use up the daily count', () => {
    const st = emptyState();
    const now = Date.now();
    const base = { key: 'a', chainId: 'bsc', address: '0x', symbol: 'T', at: now, mode: 'paper' as const, usd: 5, earlyScore: 1, reasons: [] };
    recordProposal(st, { ...base, note: 'blocked: no cash' });
    expect(dayCount(st, now)).toBe(0);
    recordProposal(st, { ...base, key: 'b', note: 'paper-fill $5' });
    expect(dayCount(st, now)).toBe(1);
    expect(DEFAULT_CONFIG.perTradeUsd).toBeGreaterThan(0);
  });
});
