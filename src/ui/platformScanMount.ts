/**
 * Indicators & Strategies → Indicators → "📊 Pro platforms" (opens the Indicators dialog on the Pro platforms
 * category) and "🔎 Pro platforms scan": any Pro platforms indicator (src/indicators/platformPack.ts) on every market of
 * the feeds you tick, with its documented signal (src/indicators/platformScan.ts), the bars since it fired, the
 * indicator's values and the asset's own record (direction right after 10 bars). Uses the generic scanner window
 * (feeds picker, All markets, Auto refresh, alerts "Pro platforms scan · …"). 📈 opens the market with the indicator
 * added. Closed bars only; signals only.
 *
 * Usage (main.ts, after mountIndicators): mountPlatformScan({ app, manager });
 */
import type { OrderflowApp } from '../app';
import { HOUR } from '../core/timeframes';
import type { IndicatorManager } from '../indicators/manager';
import { PLATFORM_PACK } from '../indicators/platformPack';
import { platformScanHit } from '../indicators/platformScan';
import { openIndicatorsDialog } from './indicatorDialog';
import { mountIndicatorScan } from './indicatorScanMount';

const M = 60_000;
const PICK_KEY = 'trademax.proPlatformScan.pick.v1';
const pick = (): string => {
  const v = localStorage.getItem(PICK_KEY) ?? '';
  return PLATFORM_PACK.some((d) => d.id === v) ? v : 'pp_wavetrend';
};

export function mountPlatformScan(ctx: { app: OrderflowApp; manager: IndicatorManager }): void {
  const { app, manager } = ctx;
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const first = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup .rrow') ?? [])[0];
  if (!first) return;
  // The ribbon button: a real click opens the dialog on Pro platforms; the scanner's 📈 (a script click) adds the
  // scanned indicator to the chart instead, unless it is already there.
  const btn = document.createElement('button');
  btn.className = 'rbig';
  btn.id = 'proPlatformsBtn';
  btn.title = 'The ATAS / Sierra Chart / Quantower indicators (Pro platforms category)';
  btn.innerHTML = '<span>📊</span>Pro platforms';
  btn.addEventListener('click', (e) => {
    if (e.isTrusted) return openIndicatorsDialog(manager, 'Pro platforms');
    const id = pick();
    if (!manager.instances.some((i) => i.indicatorId === id)) manager.add(id);
  });
  first.append(btn);

  mountIndicatorScan({
    app,
    key: 'pro-platforms-scan',
    storeKey: 'trademax.proPlatformScan.v1',
    title: '🔎 Pro platforms scan — any ATAS / Sierra Chart / Quantower indicator on every market',
    anchorBtnId: 'proPlatformsBtn',
    btnId: 'proPlatformsScanBtn',
    btnLabel: 'Pro platforms scan',
    btnTitle: 'Scan every market of the feeds you tick with any Pro platforms indicator: signals now / in the last bars, the values and each market’s record; auto refresh and alerts',
    onClass: 'pp-on',
    defaultTf: 15 * M,
    bars: 1000,
    alertName: 'Pro platforms scan',
    tfOk: (tf) => tf >= M && tf <= 24 * HOUR * 31,
    option: {
      label: 'Indicator',
      choices: () => [...PLATFORM_PACK].sort((a, b) => a.name.localeCompare(b.name)).map((d) => [d.id, d.name]),
      get: pick,
      set: (v) => localStorage.setItem(PICK_KEY, v),
    },
    shows: () => [
      ['now', 'Signal on the last closed bar', (h) => h.rank >= 6],
      ['long', 'Buy signals (last 3 bars)', (h) => h.dir === 1 && h.rank >= 4],
      ['short', 'Sell signals (last 3 bars)', (h) => h.dir === -1 && h.rank >= 4],
    ],
    note: () => {
      const d = PLATFORM_PACK.find((x) => x.id === pick());
      return `${d?.name ?? ''} with its default inputs. Signal on the last closed bar first, then the last 3 bars. Record = how often price was the signal's way 10 bars later on this market (direction only, no stop / target). Alerts once per signal; nothing is traded.`;
    },
    run: (bars) => platformScanHit(PLATFORM_PACK.find((x) => x.id === pick())!, bars),
  });
}
