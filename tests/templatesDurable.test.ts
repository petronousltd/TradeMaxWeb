import { describe, expect, it } from 'vitest';
import { TemplateStore } from '../src/ui/templates';

/** In-memory Storage stand-in. */
function mem(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, String(v)),
  };
}

describe('templates survive a lost localStorage write (durable file copy)', () => {
  it('every save is mirrored; a restart whose localStorage lost it restores it from the mirror', () => {
    let file: string | null = null;
    const ls1 = mem();
    const s1 = new TemplateStore(ls1, () => 1000, (json) => (file = json));
    const t = s1.create('My scalping set', { chart: { type: 'candles' } });
    s1.setDefault(t.id);
    expect(file).not.toBeNull();

    // The app was closed before Chromium flushed localStorage: the next start sees an empty store …
    const s2 = new TemplateStore(mem(), () => 2000, (json) => (file = json));
    expect(s2.list()).toHaveLength(0);
    // … and the startup merge from the file brings the template (and the default) back.
    expect(s2.mergeFrom(file)).toBe(1);
    expect(s2.get(t.id)?.name).toBe('My scalping set');
    expect(s2.defaultId).toBe(t.id);
    // Merging the same file again adds nothing.
    expect(s2.mergeFrom(file)).toBe(0);
  });

  it('a corrupt or empty file changes nothing', () => {
    const s = new TemplateStore(mem());
    s.create('Keep me', { chart: {} });
    expect(s.mergeFrom('{not json')).toBe(0);
    expect(s.mergeFrom(null)).toBe(0);
    expect(s.list().map((x) => x.name)).toEqual(['Keep me']);
  });
});
