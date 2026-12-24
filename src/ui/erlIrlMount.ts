/**
 * ERL/IRL versions of the indicators: Indicators & Strategies → ERL/IRL ▾. Each entry runs that indicator's own engine
 * (with its saved settings) through an adapter (src/ui/erlIrl/adapters/*.ts) and the shared ERL/IRL layer
 * (src/indicators/erlIrl.ts): every signal graded A+ / A / — against higher-timeframe liquidity; the version takes the
 * graded signals with the indicator's own target (filter only, the default) or re-targeted to the opposite liquidity. Chart: the HTF ERL lines and IRL boxes, each signal with its grade, the ERL/IRL trades as
 * position boxes; one performance panel (ERL/IRL trades of the active versions, with original → ERL/IRL R per
 * indicator). Results window: settings, Compare all (original vs ERL/IRL for every indicator on this chart) and the
 * active versions' recent signals with the reasoning. Alerts (live only): EI_SIGNAL on new A / A+ signals.
 * The original indicators are untouched. Signals only.
 */
import type { OrderflowApp } from '../app';
import { DAY, HOUR, TF_WEEK } from '../core/timeframes';
import type { FootprintBar } from '../core/types';
import { EI_DEFAULTS, eiAutoHtf, EiBar, eiHtf, EiHtf, EiItem, EiParams, EiResult, runErlIrl } from '../indicators/erlIrl';
import { perfStats } from '../indicators/perfStats';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { EI_ADAPTERS } from './erlIrl/registry';
import type { EiAdapter } from './erlIrl/types';
import { dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';

const KEY = 'trademax.erlIrl.v1';
export interface ErlIrlUi {
  /** Adapter ids shown on the chart. */
  on: string[];
  alerts: boolean;
  showErl: boolean;
  showIrl: boolean;
  /** Also mark signals with no context (faint). */
  showNone: boolean;
  showTrades: boolean;
  showLabels: boolean;
  /** Signals drawn per indicator. */
  maxItems: number;
  /** The target was picked in the window (else the default applies: filter only). */
  targetChosen?: boolean;
  p: EiParams;
}
const DEF: ErlIrlUi = { on: [], alerts: true, showErl: true, showIrl: true, showNone: false, showTrades: true, showLabels: true, maxItems: 25, p: { ...EI_DEFAULTS } };
export const EI_HTFS: Array<[number, string]> = [
  [0, 'Auto'],
  [HOUR, '1H'],
  [4 * HOUR, '4H'],
  [DAY, '1D'],
  [TF_WEEK, '1W'],
];

const BULL = '#26a69a';
const BEAR = '#ef5350';
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0x888888;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const fR = (v: number | undefined) => (v !== undefined && Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}R` : '–');
const tfS = (ms: number) => (ms >= TF_WEEK ? '1W' : ms >= DAY ? `${Math.round(ms / DAY)}D` : ms >= HOUR ? `${Math.round(ms / HOUR)}H` : ms >= 60_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 1000)}s`);

export function loadErlIrlUi(): ErlIrlUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<ErlIrlUi>;
    const p = { ...EI_DEFAULTS, ...(raw.p ?? {}) };
    // Saved before filter-only became the default (and never picked in the window): follow the new default.
    if (!raw.targetChosen) p.targetMode = EI_DEFAULTS.targetMode;
    return { ...DEF, ...raw, on: Array.isArray(raw.on) ? raw.on : [], p };
  } catch {
    return { ...DEF, p: { ...EI_DEFAULTS } };
  }
}

/** Short tag on the chart: "IFVG A+ ▲". */
export function eiTag(a: EiAdapter, x: EiItem): string {
  return `${x.sig.label ?? a.name} ${x.ctx.grade} ${x.sig.dir === 1 ? '▲' : '▼'}`;
}

export function mountErlIrl(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: ErlIrlUi = loadErlIrlUi();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const byId = new Map(EI_ADAPTERS.map((a) => [a.id, a]));

  interface Base {
    key: string;
    bars: EiBar[];
    fp: FootprintBar[];
    barMs: number;
    map: EiHtf;
    dec: number;
  }
  let base: Base | undefined;
  /** Per adapter: its result on the current bars (or the error). */
  const runs = new Map<string, { key: string; r?: EiResult; err?: string; ms: number }>();
  let compareKey = '';
  let alerted = new Set<string>();
  let seeded = new Set<string>();

  const baseNow = (): Base | undefined => {
    const fp = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1).slice(-3000);
    if (fp.length < 40) return undefined;
    const last = fp[fp.length - 1];
    const barMs = fp[fp.length - 1].start - fp[fp.length - 2].start;
    const key = `${app.feed?.symbol ?? ''}|${fp.length}|${fp[0].start}|${last.start}|${last.close}|${S.p.htf}|${S.p.htfPivot}|${S.p.fvgMinAtr}`;
    if (base?.key === key) return base;
    const bars = fp.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume }));
    const tf = S.p.htf > 0 ? S.p.htf : eiAutoHtf(barMs);
    let dec = 0;
    for (const b of fp.slice(-200)) {
      const s = String(+b.close.toFixed(5));
      dec = Math.max(dec, s.includes('.') ? s.length - s.indexOf('.') - 1 : 0);
    }
    base = { key, bars, fp, barMs, map: eiHtf(bars, tf, S.p), dec: Math.min(5, dec) };
    return base;
  };
  const runOf = (a: EiAdapter) => {
    const b = baseNow();
    if (!b) return undefined;
    const key = `${b.key}|${JSON.stringify(S.p)}`;
    const cur = runs.get(a.id);
    if (cur?.key === key) return cur;
    const t0 = performance.now();
    let out: { key: string; r?: EiResult; err?: string; ms: number };
    try {
      if (b.bars.length < (a.minBars ?? 40)) throw new Error(`needs ${a.minBars ?? 40} bars`);
      const sigs = a.signals({ bars: b.bars, fp: b.fp, symbol: app.feed?.symbol ?? '', barMs: b.barMs, app });
      out = { key, r: runErlIrl(b.bars, sigs, b.barMs, S.p, b.map), ms: performance.now() - t0 };
    } catch (e) {
      out = { key, err: String((e as Error)?.message ?? e).slice(0, 80), ms: performance.now() - t0 };
    }
    runs.set(a.id, out);
    if (S.on.includes(a.id) && out.r) fireAlerts(a, out.r);
    queueMicrotask(render);
    return out;
  };

  /** New A / A+ signals on the newest bars (live only); the first run of an indicator only records. */
  const fireAlerts = (a: EiAdapter, r: EiResult) => {
    const b = base;
    if (!b) return;
    const li = b.bars.length - 1;
    const live = S.alerts && !app.replaying && app.status.state === 'live';
    const first = !seeded.has(a.id);
    seeded.add(a.id);
    const sym = app.feed?.symbol ?? '';
    const tf = tfS(b.barMs);
    const f = (x: number) => x.toFixed(b.dec);
    for (const x of r.items.slice(-10)) {
      const id = `${a.id}|${x.sig.key}`;
      if (alerted.has(id)) continue;
      alerted.add(id);
      if (first || !live || x.ctx.grade === '—' || x.sig.i < li - 1) continue;
      const target = x.next?.target ?? x.sig.target;
      app.pushEvent({
        ts: Date.now(),
        level: 'signal',
        text: `ERL/IRL · ${a.name} · ${sym} ${tf} · ${x.sig.dir === 1 ? 'BUY' : 'SELL'} ${x.ctx.grade} · entry ${f(x.sig.entry)} · SL ${f(x.sig.stop)} · TP ${f(target)} · ${JSON.stringify({
          event: 'EI_SIGNAL',
          indicator: a.id,
          symbol: sym,
          tf,
          time: new Date(b.bars[x.sig.i].t).toISOString(),
          side: x.sig.dir === 1 ? 'buy' : 'sell',
          grade: x.ctx.grade,
          entry: x.sig.entry,
          stop: x.sig.stop,
          target,
          why: x.ctx.why,
        })}`,
      });
    }
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.on.length || tr.priceBased) return;
    const b = baseNow();
    if (b) draw(g, tr, b);
  };
  const hline = (g: CanvasRenderingContext2D, x0: number, x1: number, y: number, col: string, dash: number[] = [], w = 1) => {
    g.strokeStyle = col;
    g.lineWidth = w;
    g.setLineDash(dash);
    g.beginPath();
    g.moveTo(x0, y);
    g.lineTo(x1, y);
    g.stroke();
    g.setLineDash([]);
    g.lineWidth = 1;
  };
  const tag = (g: CanvasRenderingContext2D, txt: string, x: number, y: number, bg: string) => {
    const w = g.measureText(txt).width + 8;
    g.fillStyle = bg;
    g.beginPath();
    g.roundRect?.(x, y - 10, w, 14, 3);
    g.fill();
    g.fillStyle = '#fff';
    g.fillText(txt, x + 4, y);
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, b: Base) => {
    const top = tr.priceTop ?? 0;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const step = Math.max(4, tr.barW ?? 8);
    const right = tr.plotRight;
    const li = b.bars.length - 1;
    const xI = (i: number) => tr.tsToX(b.bars[Math.min(i, li)].t);
    const xT = (t: number) => tr.tsToX(t);
    const f = (x: number) => x.toFixed(b.dec);
    const m = b.map;
    const htfName = tfS(m.tf);
    g.save();
    g.beginPath();
    g.rect(0, top, right, tr.priceBottom - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';
    // IRL: unfilled HTF fair value gaps.
    if (S.showIrl) {
      for (const v of m.fvgs.slice(-30)) {
        if (v.jFilled !== undefined || v.jInvalid !== undefined) continue;
        const x0 = xT(v.t);
        if (x0 > right) continue;
        const col = v.dir === 1 ? BULL : BEAR;
        const yT = tr.pToY(v.top);
        const yB = tr.pToY(v.bot);
        g.fillStyle = rgba(col, 0.1);
        g.fillRect(x0, yT, right - x0, Math.max(1, yB - yT));
        g.strokeStyle = rgba(col, 0.5);
        g.strokeRect(x0, yT, right - x0, Math.max(1, yB - yT));
        if (S.showLabels && yB - yT >= 8) {
          g.fillStyle = rgba(col, 0.85);
          g.fillText(`IRL ${htfName}`, Math.max(x0 + 3, 3), (yT + yB) / 2 + 3);
        }
      }
    }
    // ERL: untaken HTF swings.
    if (S.showErl) {
      for (const s of m.swings.filter((x) => x.jTaken === undefined).slice(-14)) {
        const x0 = xT(s.t);
        if (x0 > right) continue;
        const col = s.kind === 'high' ? BEAR : BULL;
        const y = tr.pToY(s.price);
        hline(g, x0, right, y, rgba(col, 0.6), [6, 3]);
        if (S.showLabels) {
          g.fillStyle = rgba(col, 0.85);
          g.fillText(`$$ ERL ${htfName}`, x0 + 3, s.kind === 'high' ? y - 3 : y + 11);
        }
      }
    }
    // Each active version's signals and trades.
    for (const id of S.on) {
      const a = byId.get(id);
      if (!a) continue;
      const run = runOf(a);
      if (!run?.r) continue;
      const items = run.r.items.filter((x) => S.showNone || x.ctx.grade !== '—').slice(-Math.max(1, S.maxItems));
      for (const x of items) {
        const d = x.sig.dir;
        const col = d === 1 ? BULL : BEAR;
        const plain = x.ctx.grade === '—';
        const xs = xI(x.sig.i);
        if (xs < -40 || xs > right + 10) continue;
        const ys = tr.pToY(d === 1 ? b.bars[x.sig.i].l : b.bars[x.sig.i].h);
        g.fillStyle = rgba(col, plain ? 0.35 : 0.95);
        g.beginPath();
        if (d === 1) {
          g.moveTo(xs, ys + 4);
          g.lineTo(xs - 4, ys + 11);
          g.lineTo(xs + 4, ys + 11);
        } else {
          g.moveTo(xs, ys - 4);
          g.lineTo(xs - 4, ys - 11);
          g.lineTo(xs + 4, ys - 11);
        }
        g.closePath();
        g.fill();
        if (S.showLabels) {
          if (plain) {
            g.fillStyle = 'rgba(160,168,184,.55)';
            g.fillText(eiTag(a, x), xs + 5, d === 1 ? ys + 21 : ys - 13);
          } else tag(g, eiTag(a, x), xs + 5, d === 1 ? ys + 24 : ys - 13, rgba(col, x.ctx.grade === 'A+' ? 0.95 : 0.7));
        }
        // The ERL/IRL trade.
        const n = x.next;
        if (dirFlipped('erl-irl') || !S.showTrades || !n || n.status === 'invalid') continue;
        const a0 = xI(n.iFill ?? x.sig.i) - half;
        const a1 = n.iExit !== undefined ? xI(n.iExit) + half : n.status === 'open' || n.status === 'pending' ? Math.min(right, Math.max(xI(li) + step, a0 + 6 * step)) : a0 + 4 * step;
        const ye = tr.pToY(x.sig.entry);
        const yst = tr.pToY(x.sig.stop);
        const ytp = tr.pToY(n.target);
        const w = Math.max(6, a1 - a0);
        const faded = n.status === 'expired' || n.status === 'missed';
        g.fillStyle = `rgba(242,54,69,${faded ? 0.06 : 0.2})`;
        g.fillRect(a0, Math.min(ye, yst), w, Math.abs(yst - ye));
        g.fillStyle = `rgba(8,153,129,${faded ? 0.06 : 0.2})`;
        g.fillRect(a0, Math.min(ye, ytp), w, Math.abs(ytp - ye));
        hline(g, a0, a0 + w, ye, faded ? 'rgba(160,168,184,.5)' : '#d1d4dc', n.status === 'pending' ? [5, 3] : []);
        if (x.sig.target !== n.target) hline(g, a0, a0 + w, tr.pToY(x.sig.target), 'rgba(160,168,184,.6)', [1, 3]);
        if (S.showLabels && n.status === 'closed')
          tag(g, `${n.how === 'tp' ? (x.ctx.draw && n.target === x.ctx.draw.price ? `TP ${x.ctx.draw.kind.toUpperCase()}` : 'TP') : n.how === 'sl' ? 'SL' : 'Time'} ${fR(n.r)}`, a0 + w + 3, ye + 4, (n.r ?? 0) > 0 ? '#1b7a70' : '#a83a38');
        else if (S.showLabels && (n.status === 'open' || n.status === 'pending')) tag(g, `${n.status === 'open' ? 'open' : 'limit'} ${f(x.sig.entry)} → ${f(n.target)}`, a0 + w + 3, ye + 4, 'rgba(40,46,60,.92)');
      }
    }
    g.restore();
    const nexts: Array<{ dir: 1 | -1; r?: number }> = [];
    const extra: Array<[string, string]> = [['HTF', `${htfName}${S.p.htf ? '' : ' (auto)'} · min grade ${S.p.minGrade}`]];
    for (const id of S.on) {
      const a = byId.get(id);
      const r = a ? runs.get(id)?.r : undefined;
      if (!a || !r) continue;
      for (const x of r.items) if (x.next?.status === 'closed') nexts.push({ dir: x.sig.dir, r: x.next.r });
      extra.push([a.name.toUpperCase().slice(0, 22), `${fR(r.stats.orig.totalR)} → ${fR(r.stats.next.totalR)}`]);
    }
    drawPerfPanel(g, tr, 'erl-irl', 'ERL/IRL VERSIONS', perfStats(nexts), { dir: { bars: app.fp?.bars, t: b.bars, trades: () => S.on.flatMap((id) => (byId.get(id) ? (runs.get(id)?.r?.items ?? []) : [])).map((x) => x.next && dirTrade(x.sig.dir, x.next.iFill, x.sig.entry, x.sig.stop, x.next.target, x.next.iExit, x.next.how === 'timeout')) }, visible: () => S.on.length > 0, empty: 'No closed ERL/IRL trades yet', extra });
  };

  // ── Results / settings window ──
  const bodies = new Set<HTMLElement>();
  let compareRows: Array<{ a: EiAdapter; r?: EiResult; err?: string; ms: number }> = [];
  const render = () => {
    if (!bodies.size) return;
    const b = base;
    const p = S.p;
    const num = (k: keyof EiParams, label: string) => `<label class="ei-row"><span>${esc(label)}</span><input type="number" step="any" data-ei="p.${k}" value="${p[k]}"></label>`;
    const chk = (k: keyof ErlIrlUi, label: string) => `<label><input type="checkbox" data-ei="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const perfCell = (x: { trades: number; winRate: number; totalR: number }) => (x.trades ? `${x.trades} · ${x.winRate.toFixed(0)}% · ${fR(x.totalR)}` : '–');
    const cmp = compareRows
      .map(({ a, r, err, ms }) => {
        if (!r) return `<tr><td>${esc(a.name)}</td><td colspan="6" class="ei-muted">${esc(err ?? '…')}</td></tr>`;
        const s = r.stats;
        const dR = s.next.totalR - s.orig.totalR;
        return `<tr><td><label><input type="checkbox" data-ei-on="${a.id}" ${S.on.includes(a.id) ? 'checked' : ''}> ${esc(a.name)}</label></td><td>${s.signals}</td><td>${s.aPlus} / ${s.a} / ${s.none}</td><td>${perfCell(s.orig)}</td><td>${perfCell(s.next)}</td><td class="${dR > 0 ? 'ei-up' : dR < 0 ? 'ei-dn' : ''}">${s.orig.trades || s.next.trades ? fR(dR) : '–'}</td><td class="ei-muted">${ms.toFixed(0)} ms</td></tr>`;
      })
      .join('');
    const fx = (x: number) => (b ? x.toFixed(b.dec) : String(x));
    const details = S.on
      .map((id) => {
        const a = byId.get(id);
        const r = runs.get(id)?.r;
        if (!a || !r) return '';
        const rows = r.items
          .filter((x) => S.showNone || x.ctx.grade !== '—')
          .slice(-10)
          .reverse()
          .map((x) => {
            const n = x.next;
            const res = (o: typeof x.orig | undefined) => (!o ? 'not taken' : o.status === 'closed' ? `${(o.how ?? '').toUpperCase()} ${fR(o.r)}` : o.status);
            return `<tr><td>${b ? esc(new Date(b.bars[x.sig.i].t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })) : ''}</td><td class="${x.sig.dir === 1 ? 'ei-up' : 'ei-dn'}">${x.sig.dir === 1 ? 'Buy' : 'Sell'}</td><td>${x.ctx.grade}</td><td>${fx(x.sig.entry)} / ${fx(x.sig.stop)}</td><td>${fx(x.sig.target)} → ${n ? fx(n.target) : '–'}</td><td>${esc(res(x.orig))}</td><td>${esc(res(n))}</td></tr><tr class="ei-why"><td colspan="7">${x.ctx.why.map(esc).join(' · ')}</td></tr>`;
          })
          .join('');
        return `<div class="ei-h">${esc(a.name.toUpperCase())} · ERL/IRL VERSION</div><div class="ei-note">${esc(a.note)}</div><table class="ei-t"><tr><th>Signal</th><th>Side</th><th>Grade</th><th>Entry / stop</th><th>Target: original → ERL/IRL</th><th>Original</th><th>ERL/IRL</th></tr>${rows || '<tr><td colspan="7" class="ei-muted">No signals with context on this chart.</td></tr>'}</table>`;
      })
      .join('');
    const grades: Array<[string, string]> = [
      ['A+', 'A+ only'],
      ['A', 'A and A+'],
      ['all', 'Every signal (targets only)'],
    ];
    const html = `<div class="ei-win">
${perfPanelSettingsHtml('erl-irl')}
<div class="ei-note">ERL/IRL versions run each indicator unchanged (with its own saved settings), then grade every signal against higher-timeframe liquidity as of that bar: A = at an unmitigated fair value gap (IRL) or right after a sweep of a swing high / low (ERL); A+ = also with the structure bias (or both). The ERL/IRL version takes only signals at or above the minimum grade and, by default, keeps the indicator's own target (filter only: on the first comparison this beat moving the target). Optionally it targets the opposite liquidity instead (after an ERL sweep → the opposite IRL; at IRL → the next ERL, capped at an opposing IRL in the way). Both versions are simulated the same way here, so the comparison is fair.</div>
<div class="ei-h">SETTINGS</div>
<label class="ei-row"><span>Liquidity timeframe</span><select data-ei="p.htf">${EI_HTFS.map(([v, l]) => `<option value="${v}" ${p.htf === v ? 'selected' : ''}>${l}${v === 0 && b ? ` (${tfS(eiAutoHtf(b.barMs))})` : ''}</option>`).join('')}</select></label>
<label class="ei-row"><span>Minimum grade traded</span><select data-ei="p.minGrade">${grades.map(([v, l]) => `<option value="${v}" ${p.minGrade === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
<label class="ei-row"><span>Target</span><select data-ei="p.targetMode"><option value="orig" ${p.targetMode === 'orig' ? 'selected' : ''}>The indicator's own target (filter only, default)</option><option value="draw" ${p.targetMode === 'draw' ? 'selected' : ''}>The opposite liquidity (ERL ↔ IRL)</option></select></label>
${num('minRR', 'Use the liquidity target only from (R)')}${num('lookbackHtf', 'Context window (liquidity candles)')}${num('htfPivot', 'Swing length (candles each side)')}${num('fvgMinAtr', 'FVG at least (× ATR)')}${num('entryBars', 'Limit valid for (bars)')}${num('maxHold', 'Max bars in trade')}
<div class="ei-row ei-chips">${chk('showErl', 'ERL lines')}${chk('showIrl', 'IRL boxes')}${chk('showTrades', 'Trades')}${chk('showLabels', 'Labels')}${chk('showNone', 'Signals without context (faint)')}${chk('alerts', 'Alerts')}</div>
<div class="ei-h">COMPARE ALL · ${b ? `${b.bars.length} bars · ${esc(tfS(b.barMs))} · liquidity ${esc(tfS(b.map.tf))}` : 'no chart'}</div>
<div class="ei-row"><button data-ei-act="compare" class="ei-go">${compareRows.length ? 'Re-run' : 'Run'} every indicator on this chart</button><span class="ei-muted">ticks = on the chart</span></div>
${compareRows.length ? `<table class="ei-t"><tr><th>Indicator</th><th>Signals</th><th>A+ / A / —</th><th>Original: trades · win · R</th><th>ERL/IRL: trades · win · R</th><th>Δ R</th><th></th></tr>${cmp}</table>` : ''}
${details}
<div class="ei-note">Context and targets use only bars up to each signal, so nothing repaints. A bar touching the stop and the target counts the stop. Results are gross, on the bars loaded. Signals only; the original indicators are unchanged.</div></div>`;
    for (const el of bodies) el.innerHTML = html;
  };
  const runCompare = () => {
    const b = baseNow();
    if (!b) return;
    compareKey = `${b.key}|${JSON.stringify(S.p)}`;
    compareRows = EI_ADAPTERS.map((a) => ({ a, ms: 0 }));
    render();
    let k = 0;
    const next = () => {
      if (k >= EI_ADAPTERS.length) return;
      const a = EI_ADAPTERS[k];
      const r = runOf(a);
      compareRows[k] = { a, r: r?.r, err: r?.err, ms: r?.ms ?? 0 };
      k++;
      render();
      setTimeout(next, 0);
    };
    setTimeout(next, 0);
  };
  const toggle = (id: string, on: boolean) => {
    S.on = on ? [...new Set([...S.on, id])] : S.on.filter((x) => x !== id);
    save();
    btn?.classList.toggle('ei-on', S.on.length > 0);
    app.dirty = true;
    renderMenu();
    render();
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement;
    if (e.type === 'click') {
      if ((el.closest('[data-ei-act]') as HTMLElement | null)?.dataset.eiAct === 'compare') runCompare();
      return;
    }
    const onId = el.dataset.eiOn;
    if (onId) {
      toggle(onId, el.checked);
      return;
    }
    const k = el.dataset.ei;
    if (!k) return;
    if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof EiParams;
      const P = S.p as unknown as Record<string, unknown>;
      if (typeof S.p[pk] === 'number') {
        const v = Number(el.value);
        if (!(Number.isFinite(v) && v >= 0)) return;
        if ((pk === 'htfPivot' || pk === 'lookbackHtf' || pk === 'entryBars' || pk === 'maxHold') && v < 1) return;
        P[pk] = v;
      } else P[pk] = el.value;
      if (pk === 'targetMode') S.targetChosen = true;
    } else if (el.type === 'checkbox') (S as unknown as Record<string, unknown>)[k] = el.checked;
    save();
    base = undefined;
    runs.clear();
    compareRows = [];
    alerted = new Set();
    seeded = new Set();
    app.dirty = true;
    render();
  };
  setInterval(() => {
    // Keep Compare all fresh while the window is open and the bars move on.
    if (!bodies.size || !compareRows.length) return;
    const b = baseNow();
    if (b && `${b.key}|${JSON.stringify(S.p)}` !== compareKey) runCompare();
  }, 30_000);

  if (!document.getElementById('ei-style')) {
    const stl = document.createElement('style');
    stl.id = 'ei-style';
    stl.textContent = `.ei-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:380px;max-width:820px}
.ei-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.ei-row input[type=number]{width:90px}
.ei-chips{justify-content:flex-start}
.ei-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.ei-note{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}.ei-muted{color:var(--muted,#8a93a6);font-size:11px}
.ei-go{background:#ff9800;color:#111;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.ei-t{border-collapse:collapse;width:100%;font-size:11px}
.ei-t th,.ei-t td{padding:2px 5px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.ei-t th:first-child,.ei-t td:first-child{text-align:left}
.ei-t tr.ei-why td{text-align:left;white-space:normal;color:var(--muted,#8a93a6);font-size:10.5px;padding-bottom:5px}
.ei-up{color:#26a69a}.ei-dn{color:#ef5350}
.ei-on{background:#ff9800 !important;color:#111 !important;border-radius:4px}
.ei-menu{position:fixed;z-index:9999;background:#151a26;border:1px solid rgba(255,255,255,.12);border-radius:8px;box-shadow:0 8px 28px rgba(0,0,0,.5);padding:6px;min-width:250px;max-height:70vh;overflow:auto;font-size:12px;color:#d1d4dc}
.ei-menu .ei-g{font-size:10.5px;font-weight:700;letter-spacing:.04em;color:#8a93a6;margin:6px 6px 2px}
.ei-menu label{display:flex;gap:6px;align-items:center;padding:3px 6px;border-radius:4px;cursor:pointer}
.ei-menu label:hover,.ei-menu button:hover{background:rgba(255,255,255,.06)}
.ei-menu button{display:block;width:100%;text-align:left;background:none;border:0;color:inherit;padding:5px 6px;border-radius:4px;cursor:pointer;font:inherit}
.ei-menu hr{border:0;border-top:1px solid rgba(255,255,255,.08);margin:5px 0}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'erl-irl',
        title: 'ERL/IRL versions — every indicator graded and re-targeted with higher-timeframe liquidity',
        build: (body: HTMLElement) => {
          bodies.add(body);
          baseNow();
          render();
          body.addEventListener('change', onWin);
          body.addEventListener('click', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onWin);
            body.removeEventListener('click', onWin);
          };
        },
      },
    }),
  );
  const openWin = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'erl-irl' } }));

  // ── Ribbon: ERL/IRL ▾ dropdown ──
  let btn: HTMLButtonElement | null = null;
  let menu: HTMLDivElement | null = null;
  const renderMenu = () => {
    if (!menu) return;
    const groups = [...new Set(EI_ADAPTERS.map((a) => a.group))];
    menu.innerHTML =
      groups
        .map(
          (g) =>
            `<div class="ei-g">${esc(g.toUpperCase())}</div>${EI_ADAPTERS.filter((a) => a.group === g)
              .map((a) => `<label title="${esc(a.note)}"><input type="checkbox" data-ei-menu="${a.id}" ${S.on.includes(a.id) ? 'checked' : ''}> ${esc(a.name)} · ERL/IRL</label>`)
              .join('')}`,
        )
        .join('') + `<hr><button data-ei-menu-act="win">⚙ Results, compare all &amp; settings…</button>${S.on.length ? '<button data-ei-menu-act="none">Remove all ERL/IRL versions</button>' : ''}`;
  };
  const outside = (e: MouseEvent) => {
    if (menu && !menu.contains(e.target as Node) && !btn?.contains(e.target as Node)) closeMenu();
  };
  const closeMenu = () => {
    menu?.remove();
    menu = null;
    document.removeEventListener('mousedown', outside, true);
  };
  const openMenu = () => {
    if (menu) return closeMenu();
    menu = document.createElement('div');
    menu.className = 'ei-menu';
    renderMenu();
    document.body.append(menu);
    const r = btn!.getBoundingClientRect();
    menu.style.left = `${Math.max(4, Math.min(window.innerWidth - menu.offsetWidth - 4, r.left))}px`;
    menu.style.top = `${r.bottom + 4}px`;
    menu.addEventListener('change', (e) => {
      const el = e.target as HTMLInputElement;
      if (el.dataset.eiMenu) toggle(el.dataset.eiMenu, el.checked);
    });
    menu.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>('[data-ei-menu-act]')?.dataset.eiMenuAct;
      if (act === 'win') {
        closeMenu();
        openWin();
      } else if (act === 'none') {
        S.on = [];
        save();
        btn?.classList.remove('ei-on');
        app.dirty = true;
        closeMenu();
        render();
      }
    });
    setTimeout(() => document.addEventListener('mousedown', outside, true), 0);
  };
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="erlIrlBtn" title="Grade indicator signals against higher-timeframe liquidity. Right-click: results and settings."><span>💧</span>ERL/IRL ▾</button></div>' +
      '<div class="rcap">ERL/IRL versions</div>';
    pane.append(group);
    btn = group.querySelector('#erlIrlBtn');
    btn?.addEventListener('click', openMenu);
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openWin();
    });
    btn?.classList.toggle('ei-on', S.on.length > 0);
  }
  registerPerfPanel('erl-irl', { label: 'ERL/IRL versions', defPos: 'Bottom Left', redraw: () => (app.dirty = true) });
  registerChartLayer('erl-irl', {
    label: 'ERL/IRL versions',
    isOn: () => S.on.length > 0,
    off: () => {
      S.on = [];
      save();
      btn?.classList.remove('ei-on');
      app.dirty = true;
      render();
    },
  });
}
