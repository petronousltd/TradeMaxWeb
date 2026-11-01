// End-to-end: launches the real Electron app (built renderer in dist/, sign-in bypassed — unpackaged builds only)
// in a throwaway profile and clicks through the Trade ribbon's winning-setup dropdowns and the CCXT feed list.
//   npm run test:e2e
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron } from 'playwright-core';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'trademax-e2e-'));
const app = await electron.launch({ args: ['.'], env: { ...process.env, TRADEMAX_SSO: 'off', TRADEMAX_USER_DATA: profile } });
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? '✓' : '✗'} ${what}`);
  if (!ok) failed++;
};
try {
  const win = await app.firstWindow();
  await win.waitForSelector('[data-rtab="tradeR"]', { timeout: 30_000 });
  check(true, 'main window loaded');

  // Trade ribbon: seven class dropdowns, each with its setups.
  await win.click('[data-rtab="tradeR"]');
  const buttons = await win.$$eval('.qc-btn', (bs) => bs.map((b) => b.textContent.trim()));
  check(buttons.length === 7, `7 class buttons (${buttons.join(' · ')})`);
  for (const cat of ['forex', 'crypto', 'gold', 'stocks', 'indices', 'synthetic', 'commodities']) {
    await win.click(`[data-qc="${cat}"]`);
    const menu = await win.waitForSelector('.qc-menu', { timeout: 5000 });
    const rows = await menu.$$('.qc-row[data-i]');
    const head = await menu.$eval('h5', (h) => h.textContent);
    check(/winning setups/i.test(head) && rows.length > 0, `${cat}: menu opens with ${rows.length} setups`);
    await win.keyboard.press('Escape');
  }

  // Class window opens from the menu.
  await win.click('[data-qc="forex"]');
  await win.click('.qc-menu [data-qa="window"]');
  const table = await win.waitForSelector('.qc-t', { timeout: 5000 });
  const cols = await table.$$eval('th', (th) => th.map((t) => t.textContent));
  check(cols.includes('Live') && cols.includes('Now'), `Forex window table (${cols.join(', ')})`);

  // Trade calculator: in the Indicators → Trade manager dropdown, opens and computes.
  await win.click('[data-rtab="indicators"]');
  const tmBtn = await win.$('button[title="Trade manager: click to show the list"]');
  if (tmBtn) await tmBtn.click();
  const calcBtn = await win.$('.rdd-menu button:has-text("Trade calc")');
  check(!!calcBtn, 'Trade calc is in the Trade manager dropdown');
  await win.evaluate(() => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'trade-calc' } })));
  await win.waitForSelector('.tc .tcRes', { timeout: 5000 });
  await win.fill('.tc [data-k="entry"]', '100');
  await win.selectOption('.tc [data-k="stop.mode"]', 'price');
  await win.fill('.tc [data-k="stop.value"]', '99');
  const size = await win.$eval('.tc .card b', (b) => b.textContent);
  check(/lots/.test(size ?? '') && !/^0 /.test(size ?? ''), `calculator sizes a trade (${size})`);

  // Quantum Flow: 13 toggles + panel in the Institutional group.
  const qf = await win.$$eval('[data-qf]', (x) => x.length);
  check(qf === 15, `Quantum Flow: ${qf} indicators in Institutional`);
  await win.evaluate(() => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'quantum-flow' } })));
  check(!!(await win.waitForSelector('.qf-win', { timeout: 5000 })), 'Quantum Flow panel opens');

  // Custom JS indicators run in a sandbox worker: upload a probe + the bundled examples on the offline synthetic feed.
  const cspErrors = [];
  win.on('console', (m) => /Content Security Policy|Refused to/i.test(m.text()) && cspErrors.push(m.text()));
  win.on('dialog', (d) => d.accept()); // "Load <file>?" confirmation
  await win.click('[data-rtab="home"]');
  await win.evaluate(() => {
    const f = document.getElementById('feed');
    f.value = 'synthetic';
    f.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('start').click();
  });
  await win.click('[data-rtab="indicators"]');
  const probe = path.join(profile, 'probe.js');
  fs.writeFileSync(
    probe,
    `return { id: 'e2e_probe', name: 'E2E Probe', placement: 'pane',
      outputs: [{ key: 'w' }, { key: 'd' }, { key: 'b' }, { key: 'n' }],
      compute(bars) {
        const one = (ok) => bars.close.map(() => (ok ? 1 : 0));
        return { w: one(typeof window === 'undefined'), d: one(typeof document === 'undefined'),
          b: one(typeof trademaxDesktop === 'undefined' && typeof self.trademaxDesktop === 'undefined'),
          n: one(typeof fetch === 'undefined' && typeof WebSocket === 'undefined' && typeof localStorage === 'undefined') };
      } };`,
  );
  // The upload button creates a hidden <input type=file> and clicks it; keep Electron's native dialog closed and
  // hand the file to that input instead.
  await win.evaluate(() => {
    const click = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function () {
      if (this.type !== 'file') click.call(this);
    };
  });
  const upload = async (file) => {
    await win.evaluate(() => document.querySelector('button[title^="Upload a custom indicator"]').click());
    await win.setInputFiles('body > input[type="file"][accept^=".js,.json,.mjs"]', file);
  };
  const legendValues = (name) =>
    win
      .waitForFunction(
        (n) => {
          // Read an older bar: the newest bars stay NaN until the next sandbox result lands (async compute).
          const cell = document.querySelector('.cell.main');
          const r = cell?.getBoundingClientRect();
          if (r) cell.dispatchEvent(new MouseEvent('mousemove', { clientX: r.left + r.width * 0.4, clientY: r.top + r.height * 0.3, bubbles: true }));
          const row = [...document.querySelectorAll('.indLegRow')].find((r) => r.querySelector('.indLegName')?.title === n);
          if (!row) return undefined;
          if (row.querySelector('.indLegErr')) return { error: row.querySelector('.indLegErr').title };
          const vals = [...row.querySelectorAll('[data-out]')].map((s) => s.textContent);
          return vals.some((v) => /\d/.test(v)) ? { vals } : undefined;
        },
        name,
        { timeout: 30_000, polling: 250 },
      )
      .then((h) => h.jsonValue())
      .catch((e) => ({ error: e.message }));
  await upload(probe);
  const pv = await legendValues('E2E Probe');
  check(pv.vals?.length === 4 && pv.vals.every((v) => Number(v) === 1), `uploaded JS cannot see window / document / trademaxDesktop / network+storage (${JSON.stringify(pv)})`);
  for (const [file, name] of [
    ['delta_strip.js', 'Delta Strip (delta, CVD, extremes)'],
    ['big_print_bars.js', 'Big Print Bars'],
    ['wyckoff_range_trading.js', 'Wyckoff Range Trading (1931)'],
  ]) {
    await upload(path.resolve('docs/custom-indicators', file));
    const added = await win.waitForFunction((n) => [...document.querySelectorAll('.indLegName')].some((e) => e.title === n), name, { timeout: 15_000 }).catch(() => undefined);
    await win.waitForTimeout(1500); // a few sandboxed computes + redraws
    const err = await win.evaluate((n) => {
      const row = [...document.querySelectorAll('.indLegRow')].find((r) => r.querySelector('.indLegName')?.title === n);
      return row?.querySelector('.indLegErr')?.title ?? (document.body.textContent.includes('is not a valid indicator') ? 'upload rejected' : '');
    }, name);
    check(!!added && !err, `example ${file} loads and draws in the sandbox${err ? ` (${err})` : ''}`);
  }
  const ds = await legendValues('Delta Strip (delta, CVD, extremes)');
  check(!!ds.vals, `delta_strip values reach the legend (${JSON.stringify(ds)})`);
  check(cspErrors.length === 0, `CSP holds for the sandbox worker (${cspErrors.length} violations${cspErrors.length ? `: ${cspErrors[0]}` : ''})`);

  // Feed list: CCXT venues and Kraken FX present.
  const feeds = await win.$$eval('#feed option', (o) => o.map((x) => x.value));
  check(feeds.includes('cx-kraken') && feeds.filter((f) => f.startsWith('cx-')).length >= 19, `feed list has Kraken FX + ${feeds.filter((f) => f.startsWith('cx-')).length} CCXT venues`);

  // The desktop bridge is there (CCXT runs in the main process).
  const bridge = await win.evaluate(() => typeof window.trademaxDesktop?.ccxt?.trades === 'function');
  check(bridge, 'desktop CCXT bridge exposed (incl. trade backfill)');
} catch (e) {
  check(false, `exception: ${e.message}`);
} finally {
  await app.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
