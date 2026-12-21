/**
 * Indicators & Strategies → Indicators → "👥 Community" (opens the Indicators dialog on the Community category: the
 * agenticks.ca community indicators and strategies, src/indicators/communityPack.ts + communityStrategies.ts) and
 * "🔎 Community scan": the chosen Community indicator or strategy on every market of the feeds you tick — live trade
 * (entry / stop / target), signal age and the market's own record from the same trade engine. If the indicator is on the
 * chart, the scan uses that instance's settings; otherwise its defaults. 📈 opens the market with the indicator added.
 *
 * Usage (main.ts, after mountIndicators): mountCommunityScan({ app, manager });
 */
import type { OrderflowApp } from '../app';
import { HOUR } from '../core/timeframes';
import type { IndicatorManager } from '../indicators/manager';
import { COMMUNITY_ALL, communityScanHit } from '../indicators/communityScan';
import { openIndicatorsDialog } from './indicatorDialog';
import { mountIndicatorScan } from './indicatorScanMount';

const M = 60_000;
const PICK_KEY = 'trademax.communityScan.pick.v1';
const pick = (): string => {
  const v = localStorage.getItem(PICK_KEY) ?? '';
  return COMMUNITY_ALL.some((d) => d.id === v) ? v : 'cs_orb';
};

export function mountCommunityScan(ctx: { app: OrderflowApp; manager: IndicatorManager }): void {
  const { app, manager } = ctx;
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const first = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup .rrow') ?? [])[0];
  if (!first) return;
  // A real click opens the dialog on Community; the scanner's 📈 (a script click) adds the scanned indicator instead.
  const btn = document.createElement('button');
  btn.className = 'rbig';
  btn.id = 'communityBtn';
  btn.title = 'Community indicators and strategies (agenticks.ca builds) — chart, settings and scanner';
  btn.innerHTML = '<span>👥</span>Community';
  btn.addEventListener('click', (e) => {
    if (e.isTrusted) return openIndicatorsDialog(manager, 'Community');
    const id = pick();
    if (!manager.instances.some((i) => i.indicatorId === id)) manager.add(id);
  });
  first.append(btn);

  const chartInputs = () => manager.instances.find((i) => i.indicatorId === pick())?.inputs;
  mountIndicatorScan({
    app,
    key: 'community-scan',
    storeKey: 'trademax.communityScan.v1',
    title: '🔎 Community scan — any community indicator or strategy on every market',
    anchorBtnId: 'communityBtn',
    btnId: 'communityScanBtn',
    btnLabel: 'Community scan',
    btnTitle: 'Scan ticked feeds with any Community indicator or strategy',
    onClass: 'cm-on',
    defaultTf: 15 * M,
    bars: 1500,
    alertName: 'Community scan',
    tfOk: (tf) => tf >= M && tf <= 24 * HOUR * 31,
    option: {
      label: 'Indicator / strategy',
      choices: () => [...COMMUNITY_ALL].sort((a, b) => a.name.localeCompare(b.name)).map((d) => [d.id, `${d.id.startsWith('cs_') ? 'Strategy' : 'Indicator'} · ${d.name}`]),
      get: pick,
      set: (v) => localStorage.setItem(PICK_KEY, v),
    },
    shows: () => [
      ['now', 'Signal on the last closed bar', (h) => h.rank >= 6],
      ['open', 'In a trade now', (h) => h.rank >= 4],
      ['long', 'Long (signal or open trade)', (h) => h.dir === 1 && h.rank >= 4],
      ['short', 'Short (signal or open trade)', (h) => h.dir === -1 && h.rank >= 4],
      ['edge', 'Record: profit factor > 1.2 (10+ trades)', (h) => !!h.tags?.includes('edge')],
    ],
    note: () => {
      const d = COMMUNITY_ALL.find((x) => x.id === pick());
      const src = chartInputs() ? 'the settings of the copy on your chart' : 'its default settings (add it to the chart to scan with your own)';
      return `${d?.name ?? ''} with ${src}. Record = every trade its own rules took on these bars (stop first when a bar hits both; no costs). Session times use the New York clock unless changed. Alerts once per signal; nothing is traded.`;
    },
    run: (bars) => communityScanHit(COMMUNITY_ALL.find((x) => x.id === pick())!, bars, { inputs: chartInputs() }),
  });
}
