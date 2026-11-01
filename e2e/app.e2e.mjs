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
  check(qf === 13, `Quantum Flow: ${qf} indicators in Institutional`);
  await win.evaluate(() => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'quantum-flow' } })));
  check(!!(await win.waitForSelector('.qf-win', { timeout: 5000 })), 'Quantum Flow panel opens');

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
