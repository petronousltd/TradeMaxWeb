/**
 * AI parts of the Report tab (pure; src/ui/reportMount.ts does the calls):
 *  - kumoTag(): whether a TM Kumo AI forecast made before a trade's entry (same market, still inside its horizon)
 *    pointed the trade's way ('agree'), the other way ('disagree'), sideways ('range') or there was none ('none').
 *  - reportInsights(): plain-language findings computed from the numbers (no AI call): where the profit comes from,
 *    concentration, sides, sessions, costs, luck vs edge.
 *  - analystPrompt(): the system + user prompt for the NVIDIA chat model (window.trademaxAi.forecast), built from a
 *    compact JSON summary of the report so the model works only from these numbers.
 *  - mdLite(): renders the model's answer (headings, bullets, bold) as escaped HTML.
 */
import type { KumoRecord } from '../ai/kumo';
import type { Advice } from './advice';
import type { BtTrade, Kpis, MonteCarlo } from './metrics';

export type KumoTag = 'agree' | 'disagree' | 'range' | 'none';
export const KUMO_TAG_NAMES: Record<KumoTag, string> = { agree: 'Kumo agreed', disagree: 'Kumo disagreed', range: 'Kumo said range', none: 'No Kumo forecast' };

/** The latest forecast on the trade's market made at or before its entry and still inside its horizon. */
export function kumoTag(t: Pick<BtTrade, 'symbol' | 'dir' | 'tFill'>, recs: readonly KumoRecord[]): KumoTag {
  const sym = t.symbol.toLowerCase();
  let best: KumoRecord | undefined;
  for (const r of recs) {
    if (r.symbol.toLowerCase() !== sym || r.at > t.tFill || t.tFill > r.at + r.horizonBars * r.tfMs) continue;
    if (!best || r.at > best.at) best = r;
  }
  if (!best) return 'none';
  if (best.dir === 'range') return 'range';
  return (best.dir === 'up') === (t.dir === 1) ? 'agree' : 'disagree';
}

const f1 = (n: number) => (Number.isFinite(n) ? n.toFixed(1) : '–');
const f2 = (n: number) => (Number.isFinite(n) ? n.toFixed(2) : '–');

/** Findings from the numbers alone, most useful first. */
export function reportInsights(k: Kpis, ad: Advice | undefined): string[] {
  const out: string[] = [];
  if (!k.trades) return out;
  const grossR = k.bySymbol.filter((g) => g.r > 0).reduce((s, g) => s + g.r, 0);
  const top3 = k.bySymbol.slice(0, 3).reduce((s, g) => s + Math.max(0, g.r), 0);
  if (k.bySymbol.length >= 6 && grossR > 0 && top3 / grossR > 0.5)
    out.push(`Profit is concentrated: the top 3 markets (${k.bySymbol.slice(0, 3).map((g) => g.key.split('|')[1]).join(', ')}) made ${f1((top3 / grossR) * 100)} % of all winning R. Without them the result would look very different.`);
  const [L, S] = [k.byDir.find((g) => g.key === 'Long'), k.byDir.find((g) => g.key === 'Short')];
  if (L && S && L.n >= 5 && S.n >= 5 && Math.sign(L.r) !== Math.sign(S.r)) out.push(`${L.r > S.r ? 'Longs' : 'Shorts'} carried the result (${f1(Math.max(L.r, S.r))}R) while ${L.r > S.r ? 'shorts' : 'longs'} lost ${f1(Math.min(L.r, S.r))}R. Consider trading only the profitable side, or test whether that was this period's trend.`);
  if (k.byStrategy.length > 1) {
    const b = k.byStrategy[0];
    const w = k.byStrategy[k.byStrategy.length - 1];
    if (b.r > 0 && w.r < 0) out.push(`Strategy ${b.key} made ${f1(b.r)}R; ${w.key} lost ${f1(w.r)}R in the same period. See Compare.`);
  }
  if (k.byVenue.length > 1) {
    const b = k.byVenue[0];
    const w = k.byVenue[k.byVenue.length - 1];
    if (b.r > 0 && w.r < 0) out.push(`It worked on ${b.key} (${f1(b.r)}R) but not on ${w.key} (${f1(w.r)}R).`);
  }
  if (ad?.bestWindow && ad.bestWindow.r > 0) {
    const rest = k.expectancyR * k.trades - ad.bestWindow.r;
    out.push(`Trades entered ${ad.bestWindow.name} made ${f1(ad.bestWindow.r)}R (${f2(ad.bestWindow.avgR)}R each); all other hours together made ${f1(rest)}R.`);
  }
  if (k.costs > 0 && k.grossProfit > 0) out.push(`Costs took ${f1((k.costs / (k.grossProfit + k.costs)) * 100)} % of the gross winnings (${'$'}${k.costs.toFixed(0)}).`);
  if (k.winRate < 35 && k.payoff > 2) out.push(`A low win rate (${f1(k.winRate)} %) is normal here: winners average ${f2(k.payoff)}× the losers. Expect long losing runs (up to ${ad?.streak95 ?? k.maxLossStreak}) and size for them.`);
  // At the same mean and spread, t grows with √N, so t ≈ 2 needs N × (2 / t)² trades.
  if (k.trades >= 20 && k.pValue >= 0.05)
    out.push(
      k.tStat > 0
        ? `With ${k.trades} trades the result could still be luck (p = ${f2(k.pValue)}). At this edge about ${Math.ceil(k.trades * (2 / k.tStat) ** 2)} trades would make it convincing.`
        : `With ${k.trades} trades there is no sign of an edge (p = ${f2(k.pValue)}).`,
    );
  if (k.pValue < 0.05 && k.expectancyR > 0) out.push(`The edge is statistically significant (p = ${k.pValue.toFixed(3)}, SQN ${f2(k.sqn)}).`);
  if (k.maxLossStreak > (k.expectedLossStreak || 0) * 1.5 && k.maxLossStreak >= 6) out.push(`The longest losing run (${k.maxLossStreak}) is longer than chance predicts (≈ ${f1(k.expectedLossStreak)}): losses clustered, which often means the market regime changed mid-period.`);
  if (k.liquidations) out.push(`${k.liquidations} losing trades were liquidated: at this leverage the liquidation price came before the stop, so each lost the whole margin instead of 1R.`);
  if (k.ruinAt) out.push('The account ran out of money during the test: the risk per trade was too large for the balance (see Suggestions).');
  return out;
}

export interface AnalystInput {
  label: string;
  period: [number, number];
  account: { balance: number; sizing: string; risk: number; costPerTrade: number; maxOpen: number };
  filter: Record<string, string | undefined>;
  k: Kpis;
  mc: MonteCarlo;
  advice?: Advice;
  kumo?: Array<{ tag: string; n: number; winRate: number; r: number }>;
  strategyNames: Record<string, string>;
}

/** System + user prompt for the chat model; the user part is compact JSON of this report. */
export function analystPrompt(x: AnalystInput): { system: string; user: string } {
  const k = x.k;
  const g = (a: Array<{ key: string; n: number; winRate: number; r: number; pnl: number }>, n = 12) => a.slice(0, n).map((q) => ({ k: q.key, n: q.n, win: +q.winRate.toFixed(1), R: +q.r.toFixed(2), usd: Math.round(q.pnl) }));
  const data = {
    report: x.label,
    period_utc: x.period.map((t) => new Date(t).toISOString().slice(0, 10)),
    account: x.account,
    drill_down_filter: x.filter,
    kpis: {
      trades: k.trades,
      win_rate: +k.winRate.toFixed(1),
      win_rate_95ci: k.winCi.map((v) => +v.toFixed(1)),
      profit_factor: +k.profitFactor.toFixed(2),
      expectancy_R: +k.expectancyR.toFixed(3),
      payoff: +k.payoff.toFixed(2),
      net_usd: Math.round(k.net),
      return_pct: +k.returnPct.toFixed(1),
      max_dd_pct: +k.maxDdPct.toFixed(1),
      max_dd_days: +k.maxDdDays.toFixed(1),
      sharpe: +k.sharpe.toFixed(2),
      sortino: +k.sortino.toFixed(2),
      sqn: +k.sqn.toFixed(2),
      t_stat: +k.tStat.toFixed(2),
      p_value: +k.pValue.toFixed(4),
      kelly_pct: +k.kellyPct.toFixed(1),
      max_loss_streak: k.maxLossStreak,
      exposure_pct: +k.exposurePct.toFixed(1),
      max_open: k.maxOpen,
      ran_out_of_money: !!k.ruinAt,
    },
    monte_carlo: { profit_pct: +x.mc.profitPct.toFixed(1), ruin_pct: +x.mc.ruinPct.toFixed(1), end_p5_median_p95: [x.mc.end[0], x.mc.end[2], x.mc.end[4]].map(Math.round), dd_median_p95: x.mc.ddPct.map((v) => +v.toFixed(1)) },
    by_strategy: g(k.byStrategy).map((q) => ({ ...q, k: x.strategyNames[q.k] ?? q.k })),
    by_feed: g(k.byVenue),
    by_side: g(k.byDir),
    by_month: g(k.byMonth, 14),
    by_weekday: g(k.byWeekday),
    by_hour_utc: g(k.byHour, 24),
    best_markets: g(k.bySymbol, 10),
    worst_markets: g(k.bySymbol.slice(-10).reverse(), 10),
    sessions_utc: x.advice?.sessions.map((s) => ({ name: s.name, utc: `${s.from}-${s.to}`, n: s.n, win: +s.winRate.toFixed(1), R: +s.r.toFixed(2) })),
    risk_ladder: x.advice?.ladder.map((s) => ({ risk_pct: s.pct, ruin_pct: +s.ruinPct.toFixed(1), dd95_pct: +s.dd95.toFixed(1), median_end: Math.round(s.medianEnd) })),
    rule_based_suggested_risk_pct: x.advice?.riskPct,
    losing_streak_95pct: x.advice?.streak95,
    kumo_ai_agreement: x.kumo,
  };
  const system = [
    'You are a senior trading-performance analyst reviewing a backtest report from the TradeMax app.',
    'Use ONLY the numbers in the JSON. Do not invent data, prices or events. Say when a sample is too small to conclude.',
    'Write for a retail trader in plain English, concise, with these sections as markdown headings:',
    '## Verdict (2-3 sentences: does this strategy have an edge, how sure, how risky)',
    '## Key insights (4-7 bullets, each citing the numbers that support it)',
    '## Recommendations (numbered, concrete changes to settings, markets, sides, sessions or filters, most impactful first)',
    '## Risk plan (risk per trade in % and $ for this balance, the balance needed for the chosen $ risk, daily stop, max open trades, what losing streak to expect, when to stop trading it)',
    '## Best time to trade (sessions / UTC hours, and which to avoid)',
    '## What to test next (2-4 bullets)',
    'Never promise profits. This is analysis of past results, not financial advice. Keep it under 450 words.',
  ].join('\n');
  return { system, user: `Backtest report data (JSON):\n${JSON.stringify(data)}` };
}

const escH = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** Minimal markdown → HTML (escaped): ## headings, - / * / 1. lists, **bold**, paragraphs. */
export function mdLite(text: string): string {
  const out: string[] = [];
  let list: 'ul' | 'ol' | '' = '';
  const close = () => {
    if (list) out.push(`</${list}>`);
    list = '';
  };
  const inline = (s: string) => escH(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>');
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      close();
      continue;
    }
    const h = /^#{1,4}\s+(.*)$/.exec(line);
    const ul = /^[-*•]\s+(.*)$/.exec(line);
    const ol = /^\d+[.)]\s+(.*)$/.exec(line);
    if (h) {
      close();
      out.push(`<h4>${inline(h[1])}</h4>`);
    } else if (ul || ol) {
      const kind = ul ? 'ul' : 'ol';
      if (list !== kind) {
        close();
        out.push(`<${kind}>`);
        list = kind;
      }
      out.push(`<li>${inline((ul ?? ol)![1])}</li>`);
    } else {
      close();
      out.push(`<p>${inline(line)}</p>`);
    }
  }
  close();
  return out.join('');
}
