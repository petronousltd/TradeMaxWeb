/**
 * Report tab, "Top 5 tools and assets": runs every tool that takes trades on every chosen market (the Report's feeds,
 * markets, timeframe, period and costs) and shows the five best pairs. Ranking and luck check: src/report/top5.ts.
 * Backtests only: nothing here is sent to auto-trade.
 */
import type { SymbolInfo } from '../feeds/symbols';
import { loadRange } from '../report/data';
import { simulate, type BtTrade, type SimOpts } from '../report/metrics';
import { strategyCtx } from '../report/runCtx';
import type { ReportStrategy } from '../report/strategies';
import { LEFT_OUT, readsMinutes, REPORT_ALL } from '../report/strategiesTools';
import { type Cell, MIN_PICK, type Pick, rankTop5, type Top5, type Verdict, YARDSTICKS } from '../report/top5';

const DAY = 86_400_000;
/** Longest period for the tools that load every 1-minute candle of it. */
const MINUTE_DAYS = 35;

export interface Top5Deps {
  period(): [number, number];
  /** The Report's costs and sizing. */
  opts(): SimOpts;
  feeds(): string[];
  feedLabel(kind: string): string;
  markets(kind: string): Promise<SymbolInfo[]>;
  /** The chosen timeframe, or the tool's own; `why` when the tool cannot run. */
  tfFor(st: ReportStrategy): { tf: number; why: string };
  tfName(ms: number): string;
  direction(): string;
  redraw(): void;
  open(p: { tool: string; kind: string; symbol: string; tf: number }): void;
}

/** One R of every trade costs the same at the start and at the end: the account neither grows nor runs dry. */
export function flatOpts(o: SimOpts): SimOpts {
  const share = (o.balance * o.risk) / 100;
  return { ...o, balance: 1e12, maxOpen: 0, ...(o.sizing === 'percent' ? { sizing: 'fixed' as const, risk: share } : o.sizing === 'margin' ? { sizing: 'notional' as const, risk: share } : {}) };
}
const noCosts = (o: SimOpts) => !(o.costPerTrade > 0) && !((o.sizing === 'notional' || o.sizing === 'margin') && (o.feePct ?? 0) > 0) && !(o.sizing === 'contracts' && (o.commission ?? 0) > 0);

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fR = (v: number, d = 1) => `<span class="${v > 0 ? 'rp-pos' : v < 0 ? 'rp-neg' : ''}">${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(d)}R</span>`;
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const share = (p: number) => (p < 0.01 ? 'under 1 %' : p > 0.99 ? 'over 99 %' : `${Math.round(p * 100)} %`);
const nameOf = (id: string) => REPORT_ALL.find((s) => s.id === id)?.name ?? id;
const VERDICT: Record<Verdict, [tone: string, text: string]> = {
  held: ['rp-pos', 'Held up: it also made money in the last part, more than luck easily explains'],
  maybe: ['', 'Made money again in the last part, but few enough trades that it could still be luck'],
  failed: ['rp-neg', 'Failed the check: it lost money in the last part'],
  few: ['', 'Too few trades in the last part to check'],
};

export function createTop5(d: Top5Deps) {
  let ac: AbortController | undefined;
  let done = 0, total = 0, now = '';
  let notes: string[] = [];
  let res: { rank: Top5; from: number; to: number; free: boolean; stopped: boolean; tools: number; markets: number } | undefined;

  const start = async () => {
    if (ac) return;
    const my = (ac = new AbortController()), signal = my.signal;
    const [from, to] = d.period(), o = flatOpts(d.opts());
    done = total = 0;
    notes = [];
    res = undefined;
    now = 'markets';
    const note = (s: string) => void (notes.length < 14 && !notes.includes(s) && notes.push(s));
    const long = to - from > MINUTE_DAYS * DAY;
    const groups = new Map<number, { tf: number; strats: ReportStrategy[] }>(), skipped = new Map<string, string[]>(), slow: string[] = [];
    for (const s of REPORT_ALL) {
      if (s.secondaryOnly || s.state) continue;
      const { tf, why } = d.tfFor(s);
      const minutes = readsMinutes(s, tf);
      if (why) skipped.set(why, [...(skipped.get(why) ?? []), s.name]);
      else if (long && minutes) slow.push(s.name);
      else {
        // 1-minute candles are by far the slowest to load, so what needs them comes last.
        const rank = minutes ? -tf : tf, g = groups.get(rank);
        if (g) g.strats.push(s);
        else groups.set(rank, { tf, strats: [s] });
      }
    }
    for (const [why, list] of skipped) note(`Left out: ${list.join(', ')} (${why}).`);
    const plan = [...groups].sort((a, b) => b[0] - a[0]).map(([, g]) => g);
    if (slow.length) note(`Need every 1-minute candle, so only for periods up to ${MINUTE_DAYS} days: ${slow.join(', ')}.`);
    if (d.direction() !== 'with') note('Direction is not used here: every tool trades its own side.');
    d.redraw();
    const cells: Cell[] = [], used = new Set<string>(), failed = new Map<string, string>();
    try {
      const tasks: Array<{ kind: string; info: SymbolInfo; tf: number; strats: ReportStrategy[] }> = [];
      if (!d.feeds().length) note('Pick at least one feed on the Report tab.');
      for (const kind of d.feeds()) {
        try {
          const ms = await d.markets(kind);
          if (!ms.length) note(`${d.feedLabel(kind)}: no markets match the Markets choice.`);
          for (const info of ms) for (const g of plan) tasks.push({ kind, info, ...g });
        } catch (e) {
          note(`${d.feedLabel(kind)}: its market list did not load (${String((e as Error).message ?? e).slice(0, 80)}).`);
        }
      }
      // Every market's quick part first: stopping early still compares all markets.
      const at = new Map(plan.map((g, i) => [g.strats, i]));
      tasks.sort((a, b) => at.get(a.strats)! - at.get(b.strats)!);
      total = tasks.reduce((s, t) => s + t.strats.length, 0);
      let next = 0, drawn = 0;
      const worker = async () => {
        while (!signal.aborted && next < tasks.length) {
          const k = tasks[next++], venue = d.feedLabel(k.kind), sym = k.info.symbol;
          const start0 = from - Math.max(10 * DAY, 400 * k.tf, ...k.strats.map((s) => (s.warmDays ?? 0) * DAY));
          now = `loading ${sym} ${d.tfName(k.tf)} candles`;
          d.redraw();
          const rb = await loadRange(k.kind, sym, k.tf, start0, to, signal).catch((e: unknown) => {
            if (!signal.aborted) note(`${venue} ${sym} ${d.tfName(k.tf)}: ${String((e as Error).message ?? e).slice(0, 80)}.`);
            return undefined;
          });
          if (signal.aborted) return;
          if (!rb || rb.bars.length < 60) {
            if (rb) note(`${venue} ${sym} ${d.tfName(k.tf)}: too little history.`);
            done += k.strats.length;
            continue;
          }
          if (rb.bars[0].t > from + (to - from) / 10) note(`${venue} ${sym} ${d.tfName(k.tf)}: history starts on ${day(rb.bars[0].t)}, after the period does.`);
          used.add(`${k.kind}|${sym}`);
          for (const st of k.strats) {
            if (signal.aborted) return;
            now = `${st.name} on ${sym}`;
            if (performance.now() - drawn > 400) {
              drawn = performance.now();
              d.redraw();
            }
            // Lets the page breathe between two tools.
            await new Promise((r) => setTimeout(r, 0));
            done++;
            if (st.tfProblem(k.tf, sym)) continue;
            let all: BtTrade[];
            try {
              all = st.run(rb.bars, sym, venue, k.tf, await strategyCtx(st, k.kind, sym, k.tf, start0, to, signal, k.info.pip));
            } catch (e) {
              if (signal.aborted) return;
              failed.set(st.name, String((e as Error).message ?? e).slice(0, 80));
              continue;
            }
            const taken = simulate(all.filter((t) => !t.open && t.tFill >= from && t.tFill < to), o, from).taken;
            if (taken.length) cells.push({ tool: st.id, kind: k.kind, venue, symbol: sym, tf: k.tf, trades: taken.filter((t) => Number.isFinite(t.rNet)).map((t) => ({ tFill: t.tFill, tExit: t.tExit, dir: t.dir, r: t.rNet })) });
          }
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      const why = new Map<string, string[]>();
      for (const [n, m] of failed) why.set(m, [...(why.get(m) ?? []), n]);
      for (const [m, n] of why) note(`Could not run on every market (${m}): ${n.join(', ')}.`);
      res = { rank: rankTop5(cells, from, to), from, to, free: noCosts(d.opts()), stopped: signal.aborted, tools: plan.reduce((s, g) => s + g.strats.length, 0), markets: used.size };
    } finally {
      if (ac === my) ac = undefined;
      d.redraw();
    }
  };

  const card = (p: Pick, i: number) => {
    const [tone, text] = VERDICT[p.verdict];
    return `<div class="rp-card rp-t5"><h3>#${i + 1}</h3><b class="rp-t5n">${esc(nameOf(p.tool))}</b><div>${esc(p.symbol)} <small>${esc(p.venue)} · ${esc(d.tfName(p.tf))}</small></div>
      <table class="rp-t"><tr><th></th><th title="Result after costs, in units of the risk per trade">Net</th><th title="Average per trade">Average</th><th>Won</th><th>Trades</th></tr>
      <tr><td title="The part the pick was made on">First 70 %</td><td>${fR(p.pick.net)}</td><td>${fR(p.pick.avg, 2)}</td><td>${p.pick.win.toFixed(0)} %</td><td>${p.pick.n}</td></tr>
      <tr><td title="The part the pick has not seen">Last 30 %</td>${p.check.n ? `<td>${fR(p.check.net)}</td><td>${fR(p.check.avg, 2)}</td><td>${p.check.win.toFixed(0)} %</td><td>${p.check.n}</td>` : '<td colspan="4">no trades</td>'}</tr></table>
      <div class="${tone}">${text}.</div><small>Deepest drop ${p.pick.dd.toFixed(1)}R. Chance that luck alone gives a pick this good: ${share(p.luck)}.</small>
      <button type="button" class="rp-x" data-t5="${esc(JSON.stringify([p.tool, p.kind, p.symbol, p.tf]))}">Open in the Report</button></div>`;
  };
  const table = (T: Top5) =>
    `<div class="rp-card"><h3>Every tool with its best market</h3><div class="rp-tw"><table class="rp-t"><tr><th>Tool</th><th>Market</th><th>First 70 %</th><th>Average</th><th>Won</th><th>Trades</th><th title="Average against its spread: 2 or more is unusual for one try">Steadiness</th><th>Last 30 %</th><th>Trades</th></tr>${T.tools
      .map((p) => `<tr><td>${esc(nameOf(p.tool))}${YARDSTICKS.has(p.tool) ? ' <small title="No idea behind it: anything near or below it proves nothing">yardstick</small>' : ''}</td><td>${esc(p.symbol)} <small>${esc(p.venue)} · ${esc(d.tfName(p.tf))}</small></td><td>${fR(p.pick.net)}</td><td>${fR(p.pick.avg, 2)}</td><td>${p.pick.win.toFixed(0)} %</td><td>${p.pick.n}</td><td>${p.pick.t.toFixed(1)}</td><td>${p.check.n ? fR(p.check.net) : '–'}</td><td>${p.check.n}</td></tr>`)
      .join('')}</table></div></div>`;
  const leftOut = `<details class="rp-card"><summary>On the Indicators &amp; Strategies tab, but not testable here</summary><ul>${LEFT_OUT.map(([n, w]) => `<li><b>${esc(n)}</b>: ${esc(w)}.</li>`).join('')}</ul></details>`;

  const view = (): string => {
    const intro = '<p>Runs every tool that takes trades on every market you chose (Feeds, Markets, Timeframe, Period and Costs on the Report tab), each with your saved settings, and keeps each tool’s best market.</p>';
    const warn = notes.length ? `<div class="rp-verdict rp-warn">${notes.map(esc).join('<br>')}</div>` : '';
    const btn = (label: string) => `<button type="button" class="rp-x" data-act="t5-run">${label}</button>`;
    if (ac) return `<div class="rp-card" role="status"><h3>Top 5 tools and assets</h3><b>${done} of ${total}</b> · ${esc(now)}<div class="rp-prog"><i style="width:${total ? (done / total) * 100 : 0}%"></i></div><p><small>Loading candles takes most of the time, 1-minute ones the longest: they come last. Stop ranks what is done so far.</small></p><button type="button" class="rp-x" data-act="t5-stop">■ Stop</button></div>${warn}`;
    if (!res) return `<div class="rp-card"><h3>Top 5 tools and assets</h3>${intro}${btn('🥇 Find the top 5')}</div>${warn}${leftOut}`;
    const T = res.rank, marks = T.tools.map((p, i) => [p, i + 1] as const).filter(([p]) => YARDSTICKS.has(p.tool));
    const good = T.top.filter((p) => p.verdict === 'held').length;
    const lines = [
      `${res.tools} tools on ${res.markets} market${res.markets === 1 ? '' : 's'}, ${day(res.from)} to ${day(res.to - 1)}. ${T.ranked} of ${T.pairs} pairs had enough trades to rank (${MIN_PICK} or more in the first part). Picked on the time before ${day(T.split)}, then checked on the time after it.`,
      res.stopped ? '<b class="rp-warn">Stopped early: only what had finished is ranked.</b>' : '',
      res.free ? '<b class="rp-warn">Costs are $0, so these results are before spread and fees. Set Costs on the Report tab and run again: many tools stop earning once costs are in.</b>' : '',
      T.top.length ? (good ? `<b>${good} of the ${T.top.length} held up</b> in the last part.` : '<b>None of them clearly held up in the last part, so treat this as a list to test, not as winners.</b>') : '',
      marks.length ? `Yardstick: ${marks.map(([p, n]) => `${esc(nameOf(p.tool))} came ${n} of ${T.tools.length}`).join(', ')}.` : '',
      T.twins.length ? `Left out because they took nearly the same trades: ${T.twins.map((x) => `${esc(nameOf(x.tool))} (as ${esc(nameOf(x.of))})`).join(', ')}.` : '',
      'Past results on candles, not advice and not a promise. Try a pick in Sim first.',
    ].filter(Boolean);
    const cards = T.top.length ? `<div class="rp-t5g">${T.top.map(card).join('')}</div>` : '<div class="rp-empty">No tool made money with enough trades in the first part. Try more markets, a longer period or another timeframe.</div>';
    return `<div class="rp-verdict">${lines.join('<br>')}<br>${btn('🥇 Run again')}</div>${cards}${warn}${T.tools.length ? table(T) : ''}${leftOut}`;
  };

  return {
    view,
    start: () => void start().catch((e) => console.error('Top 5 failed', e)),
    stop: () => ac?.abort(),
    get running() {
      return !!ac;
    },
    progress: () => (total ? `${done}/${total}` : 'Top 5'),
    /** True when the click was one of this view's buttons. */
    click: (el: HTMLElement): boolean => {
      const act = el.closest<HTMLElement>('[data-act]')?.dataset.act;
      if (act === 't5-run') void start();
      else if (act === 't5-stop') ac?.abort();
      else {
        const p = el.closest<HTMLElement>('[data-t5]')?.dataset.t5;
        if (!p) return false;
        const [tool, kind, symbol, tf] = JSON.parse(p) as [string, string, string, number];
        d.open({ tool, kind, symbol, tf });
      }
      return true;
    },
  };
}
