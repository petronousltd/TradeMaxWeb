import { mkdtempSync, readFileSync, existsSync } from 'fs';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { registerSecretVault } = require('../electron/secretVault.cjs') as {
  registerSecretVault: (d: { ipcMain: unknown; safeStorage: unknown; userData: string }) => void;
};

function setup(encrypt: boolean) {
  const handlers = new Map<string, (e: unknown, ...a: unknown[]) => unknown>();
  const ipcMain = { handle: (ch: string, fn: (e: unknown, ...a: unknown[]) => unknown) => handlers.set(ch, fn) };
  // Fake keychain: reversible but NOT plain text (base64 of the reversed string, prefixed).
  const safeStorage = {
    isEncryptionAvailable: () => encrypt,
    encryptString: (s: string) => Buffer.from('ENC:' + [...s].reverse().join('')),
    decryptString: (b: Buffer) => [...b.toString().slice(4)].reverse().join(''),
  };
  const dir = mkdtempSync(join(tmpdir(), 'tm-vault-'));
  registerSecretVault({ ipcMain, safeStorage, userData: dir });
  const call = (ch: string, ...a: unknown[]) => handlers.get(ch)!({}, ...a);
  return { call, file: join(dir, 'secrets.json') };
}

describe('secret vault (feed API keys, audit fix)', () => {
  it('stores keys encrypted, never in plain text, and reads them back', () => {
    const { call, file } = setup(true);
    expect(call('secret-set', 'alpacaKey', 'PKTESTKEY123')).toMatchObject({ ok: true, stored: 'encrypted' });
    expect(call('secret-get', 'alpacaKey')).toBe('PKTESTKEY123');
    const disk = readFileSync(file, 'utf8');
    expect(disk).not.toContain('PKTESTKEY123');
    // Empty value deletes.
    expect(call('secret-set', 'alpacaKey', '')).toMatchObject({ ok: true, stored: 'none' });
    expect(call('secret-get', 'alpacaKey')).toBe('');
  });

  it('refuses unknown names and keeps keys in memory only when the OS cannot encrypt', () => {
    const { call, file } = setup(false);
    expect(call('secret-set', 'mt5Password', 'x')).toMatchObject({ ok: false });
    expect(call('secret-get', 'mt5Password')).toBe('');
    expect(call('secret-set', 'finnhubKey', 'FINNHUBTOKEN')).toMatchObject({ ok: true, stored: 'session' });
    expect(call('secret-get', 'finnhubKey')).toBe('FINNHUBTOKEN');
    expect(existsSync(file) ? readFileSync(file, 'utf8') : '').not.toContain('FINNHUBTOKEN');
  });
});
