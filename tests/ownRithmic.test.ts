import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createIpcMain } from '../server/electronShim';
import { registerPersonalModules } from '../server/modules';

// A web user's Rithmic login is their own: saved in their workspace, never mixed with the admin's shared one.
describe('own Rithmic login per web user', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmownrith-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const safe = {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(Buffer.from(s, 'utf8').map((b) => b ^ 0x5a)),
    decryptString: (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)).toString('utf8'),
  };

  it('Rithmic settings, saves and connections use the user’s own store; other vendors go to the shared modules', async () => {
    const shared = createIpcMain();
    const calls: string[] = [];
    shared.handle('vendor-config-get', () => ({ rithmic: { gateway: 'shared', hasUser: true }, dxfeed: { endpoint: 'x' } }));
    shared.handle('vendor-config-save', (_e: unknown, v: unknown) => (calls.push(`save:${String(v)}`), { ok: true }));
    shared.handle('vendor-open', (_e: unknown, id: unknown, v: unknown) => (calls.push(`open:${String(v)}:${String(id)}`), { ok: true }));
    shared.on('vendor-write', (_e: unknown, id: unknown) => calls.push(`write:${String(id)}`));
    const own = createIpcMain();
    const mods = registerPersonalModules({ ipc: own, safe, appDir: resolve('.'), userData: join(dir, 'u1'), documents: join(dir, 'docs'), shared, ownRithmic: true });
    const sender = { id: 1, send: () => undefined, isDestroyed: () => false, once: () => undefined };
    const e = { sender };
    const h = (ch: string, ...a: unknown[]) => own.handlers.get(ch)!(e, ...a);

    const view = (await h('vendor-config-get')) as Record<string, Record<string, unknown>>;
    expect(view.dxfeed).toEqual({ endpoint: 'x' });
    expect(view.rithmic.hasUser).toBe(false); // not the admin's login
    expect(view.rithmic.ownLogin).toBe(true);

    expect(((await h('vendor-config-save', 'rithmic', { gateway: 'wss://127.0.0.1:8080' })) as { ok: boolean }).ok).toBe(false);
    expect(((await h('vendor-config-save', 'rithmic', { user: 'me1', password: 'pw-SECRET' })) as { ok: boolean }).ok).toBe(true);
    expect(((await h('vendor-config-get')) as Record<string, Record<string, unknown>>).rithmic).toMatchObject({ hasUser: true, hasPassword: true });
    expect(readFileSync(join(dir, 'u1', 'vendor-connections.json'), 'utf8')).not.toContain('pw-SECRET');
    await h('vendor-config-save', 'dxfeed', { endpoint: 'y' });
    expect(calls).toEqual(['save:dxfeed']);

    await h('vendor-open', 'd1', 'dxfeed', 'ws', {});
    for (const fn of own.listeners.get('vendor-write')!) fn(e, 'd1', 'x');
    expect(calls).toEqual(['save:dxfeed', 'open:dxfeed:d1', 'write:d1']);
    mods.stop();
  });
});
