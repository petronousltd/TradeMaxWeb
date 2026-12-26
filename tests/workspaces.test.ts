import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { StateStore } from '../server/state';
import { cleanWorkspaceName, createWorkspace, inheritable, isAdmin, isPrimaryAdmin, LayeredState, readWorkspaceInfo, userKey, workspaceAccess } from '../server/workspaces';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tmws-'));
const u = (username: string, email?: string) => ({ username, email });

describe('per-user workspaces: admin settings as defaults', () => {
  const setup = () => {
    const d = tmp();
    const admin = new StateStore(path.join(d, 'admin.json'), 10);
    const mine = new StateStore(path.join(d, 'u', 'state.json'), 10);
    return { d, admin, mine, user: new LayeredState(mine, admin, path.join(d, 'u', 'removed.json')) };
  };

  it("a user sees the admin's settings, never the admin's personal data", () => {
    const { admin, user } = setup();
    admin.apply({ set: { 'trademax.heatmap.v2': 'A', 'trademax.alerts': '[admin alert]', 'trademax.journal.ui.v1': 'J' } });
    expect(user.snapshot().items).toEqual({ 'trademax.heatmap.v2': 'A' });
    expect(inheritable('trademax.drawings.v2.BTCUSDT')).toBe(false);
    expect(inheritable('trademax.drawings.templates.v1')).toBe(true);
    // Coin tab positions, paper wallet and journal are per user: never inherited from the admin.
    expect(inheritable('trademax.coin.trade.v1')).toBe(false);
    expect(inheritable('trademax.coin.watch.v1')).toBe(false);
  });

  it("a user's change stays theirs; admin changes reach users who did not change that key", () => {
    const { admin, mine, user } = setup();
    admin.apply({ set: { 'trademax.layout': 'L1', 'trademax.heatmap.v2': 'H1' } });
    const heard: string[][] = [];
    user.onChange((k) => heard.push(k));
    user.apply({ set: { 'trademax.layout': 'mine' } });
    expect(admin.items['trademax.layout']).toBe('L1');
    admin.apply({ set: { 'trademax.layout': 'L2', 'trademax.heatmap.v2': 'H2' } });
    expect(user.get('trademax.layout')).toBe('mine');
    expect(user.get('trademax.heatmap.v2')).toBe('H2');
    expect(heard).toEqual([['trademax.layout'], ['trademax.heatmap.v2']]);
    expect(Object.keys(mine.items)).toEqual(['trademax.layout']);
  });

  it("re-saving the admin's value is not an override; deleting an inherited key is remembered", () => {
    const { d, admin, mine, user } = setup();
    admin.apply({ set: { 'trademax.theme': 'dark' } });
    user.apply({ set: { 'trademax.theme': 'dark' } });
    expect(mine.items['trademax.theme']).toBeUndefined();
    user.apply({ del: ['trademax.theme'] });
    expect(user.get('trademax.theme')).toBeUndefined();
    // Survives a restart.
    const again = new LayeredState(new StateStore(path.join(d, 'u', 'state.json')), admin, path.join(d, 'u', 'removed.json'));
    expect(again.snapshot().items['trademax.theme']).toBeUndefined();
    again.apply({ set: { 'trademax.theme': 'light' } });
    expect(again.get('trademax.theme')).toBe('light');
  });

  it('two users never see each other', () => {
    const d = tmp();
    const admin = new StateStore(path.join(d, 'admin.json'), 10);
    const a = new LayeredState(new StateStore(path.join(d, 'a.json'), 10), admin, path.join(d, 'a-rm.json'));
    const b = new LayeredState(new StateStore(path.join(d, 'b.json'), 10), admin, path.join(d, 'b-rm.json'));
    a.apply({ set: { 'trademax.alerts': '[a]', 'trademax.layout': 'A' } });
    expect(b.snapshot().items).toEqual({});
    expect(admin.items).toEqual({});
  });
});

describe('workspace records', () => {
  it('safe folder names, names cleaned, created once', () => {
    expect(userKey('Alice')).toBe('alice');
    expect(userKey('../etc')).toMatch(/^u-[0-9a-f]{24}$/);
    expect(cleanWorkspaceName(' <b>My desk</b> ')).toBe('bMy desk/b');
    expect(cleanWorkspaceName('x')).toBeUndefined();
    const dir = path.join(tmp(), 'users', 'alice');
    expect(readWorkspaceInfo(dir)).toBeUndefined();
    createWorkspace(dir, 'My desk', 'Alice');
    expect(readWorkspaceInfo(dir)?.name).toBe('My desk');
  });
});

describe('who may sign in, and who is admin', () => {
  const noOwner = () => undefined;
  const never = () => {
    throw new Error('must not claim');
  };
  it('named admins and listed users only', () => {
    const cfg = { allowed: ['bob', 'carol@x.com'], admins: ['alice'] };
    expect(workspaceAccess(u('Alice'), true, cfg, noOwner, never)).toBeUndefined();
    expect(workspaceAccess(u('bob'), true, cfg, noOwner, never)).toBeUndefined();
    expect(workspaceAccess(u('c', 'Carol@X.com'), false, cfg, noOwner, never)).toBeUndefined();
    expect(workspaceAccess(u('mallory'), true, cfg, noOwner, never)).toMatch(/not on its list/);
    expect(isAdmin(u('alice'), cfg, noOwner)).toBe(true);
    expect(isAdmin(u('bob'), cfg, noOwner)).toBe(false);
    expect(isPrimaryAdmin(u('alice'), cfg, noOwner)).toBe(true);
  });
  it('no admin named: the first listed user to sign in becomes admin', () => {
    const cfg = { allowed: ['alice', 'bob'], admins: [] };
    let o: string | undefined;
    const owner = () => o;
    const set = (x: { username: string }) => void (o = x.username.toLowerCase());
    expect(workspaceAccess(u('mallory'), true, cfg, owner, set)).toMatch(/not on its list/);
    expect(o).toBeUndefined();
    expect(workspaceAccess(u('bob'), false, cfg, owner, set)).toBeUndefined(); // a re-check never claims
    expect(o).toBeUndefined();
    expect(workspaceAccess(u('Bob'), true, cfg, owner, set)).toBeUndefined();
    expect(o).toBe('bob');
    expect(isAdmin(u('bob'), cfg, owner)).toBe(true);
    expect(workspaceAccess(u('alice'), true, cfg, owner, set)).toBeUndefined();
    expect(isAdmin(u('alice'), cfg, owner)).toBe(false);
  });
  it('no list at all: only the first account to sign in', () => {
    const cfg = { allowed: [], admins: [] };
    let o: string | undefined;
    const owner = () => o;
    const set = (x: { username: string }) => void (o = x.username.toLowerCase());
    expect(workspaceAccess(u('alice'), false, cfg, owner, set)).toMatch(/no admin yet/);
    expect(workspaceAccess(u('alice'), true, cfg, owner, set)).toBeUndefined();
    expect(workspaceAccess(u('bob'), true, cfg, owner, set)).toMatch(/private/);
  });
});

describe('Users page registry', () => {
  it('add, edit, remove; rights enforced on channels; disabled locks out', async () => {
    const { UserRegistry, refusedByRights, ALL_RIGHTS } = await import('../server/userRegistry');
    const file = path.join(tmp(), 'users.json');
    const r = new UserRegistry(file);
    expect(r.upsert({ id: 'Bob@X.com', role: 'member' }, true)).toMatchObject({ id: 'bob@x.com', enabled: true });
    expect(r.upsert({ id: 'bob@x.com' }, true)).toMatch(/already/);
    expect(r.upsert({ id: '../x' }, true)).toMatch(/username/);
    r.upsert({ id: 'bob@x.com', rights: { ai: false, notify: false } }, false);
    expect(new UserRegistry(file).get('bob@x.com')?.rights).toEqual({ ...ALL_RIGHTS, ai: false, notify: false });
    const rights = r.rightsOf({ username: 'bob', email: 'bob@x.com' });
    expect(refusedByRights('ai-kumo', rights)).toBe('ai');
    expect(refusedByRights('notify-send', rights)).toBe('notify');
    expect(refusedByRights('secret-get', rights)).toBeUndefined();
    // Listed users may sign in; a disabled entry blocks even a .env-listed account.
    const env = { allowed: ['carol'], admins: ['alice'] };
    expect(r.access(env).allowed).toEqual(['carol', 'bob@x.com']);
    r.upsert({ id: 'carol', enabled: false }, true);
    expect(r.access(env).allowed).toEqual(['bob@x.com']);
    expect(workspaceAccess(u('carol'), true, r.access(env), () => undefined, () => undefined)).toMatch(/not on its list|blocked/);
    // List admins are extra admins; the settings' first admin keeps the admin workspace.
    r.upsert({ id: 'dave', role: 'admin' }, true);
    expect(r.isListedAdmin(u('dave'))).toBe(true);
    expect(r.access(env).admins).toEqual(['alice']);
    expect(r.remove('dave')).toBe(true);
    expect(r.get('dave')).toBeUndefined();
  });
});

describe('indicator and strategy settings: copied from the admin once, then the user\'s own', () => {
  const setup = () => {
    const d = tmp();
    const admin = new StateStore(path.join(d, 'admin.json'), 10);
    return { d, admin, open: () => new LayeredState(new StateStore(path.join(d, 'u', 'state.json'), 10), admin, path.join(d, 'u', 'removed.json')) };
  };

  it("a new user starts from the admin's indicator values; later admin changes do not reach them", () => {
    const { admin, open } = setup();
    admin.apply({ set: { 'trademax.statArb.v1': '{"z":2}', 'trademax.setups.params.v1': 'P1', 'trademax.layout': 'L1' } });
    const user = open();
    expect(user.get('trademax.statArb.v1')).toBe('{"z":2}');
    const heard: string[][] = [];
    user.onChange((k) => heard.push(k));
    admin.apply({ set: { 'trademax.statArb.v1': '{"z":3}', 'trademax.setups.params.v1': 'P2', 'trademax.layout': 'L2', 'trademax.crt.v1': 'new' } });
    expect(user.get('trademax.statArb.v1')).toBe('{"z":2}');
    expect(user.get('trademax.setups.params.v1')).toBe('P1');
    expect(user.get('trademax.crt.v1')).toBeUndefined(); // an indicator the admin set up later: app defaults for the user
    expect(user.get('trademax.layout')).toBe('L2'); // the layout still follows the admin
    expect(heard).toEqual([['trademax.layout']]);
  });

  it('the copy happens once: a restart does not take the admin\'s newer values', () => {
    const { admin, open } = setup();
    admin.apply({ set: { 'trademax.cdx.v1': 'A' } });
    open().flush();
    admin.apply({ set: { 'trademax.cdx.v1': 'B', 'trademax.msnr.v1': 'M' } });
    const again = open();
    expect(again.get('trademax.cdx.v1')).toBe('A');
    expect(again.get('trademax.msnr.v1')).toBeUndefined();
  });

  it("a user's own change, and re-saving the copied value, stay the user's", () => {
    const { admin, open } = setup();
    admin.apply({ set: { 'trademax.icc.v1': 'A' } });
    const user = open();
    user.apply({ set: { 'trademax.icc.v1': 'mine' } });
    admin.apply({ set: { 'trademax.icc.v1': 'B' } });
    expect(user.get('trademax.icc.v1')).toBe('mine');
    expect(admin.items['trademax.icc.v1']).toBe('B');
  });
});
