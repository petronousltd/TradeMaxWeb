/**
 * Indicators → Institutional ▾ → "🧭 Top-down MTF" (analysis: src/indicators/mtf.ts): reads 1D → 4H → 1H → 15m → 5m
 * for the chart's market (venue candle history; feeds without history fall back to the chart's own candles,
 * resampled), shows per timeframe the trend score, structure, position in the swing range, last break of structure
 * and RSI, then the top-down plan (bias, location, entry trigger, invalidation, targets). With "on chart" ticked the
 * 1D / 4H / 1H swing highs and lows are drawn as levels.
 *
 * Tested (scripts/mtfStudy.ts → mtfStudy.json): with 1D, 4H and 1H fully aligned, the next 24 hours went the bias way
 * 45–53 % of the time — no better than a coin flip. The panel says so; it is a planning map, not a forecast.
 *
 * Usage (main.ts, before mountRibbonDropdowns): mountMtf({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { ExpBar } from '../indicators/expansion';
import { analyzeTf, resampleBars, TfRead, topDown } from '../indicators/mtf';
import study from '../indicators/mtfStudy.json';
import { fetchHistoryBars, hasHistory } from '../feeds/history';
import { categoryOf } from '../setups/quantStudy';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { addSnapshotLayer } from '../notify/snapshot';
import { getOutbox } from '../notify/outbox';

const TFS: Array<{ tf: string; ms: number; bars: number }> = [
  { tf: '1D', ms: 86_400_000, bars: 150 },
  { tf: '4H', ms: 14_400_000, bars: 200 },
  { tf: '1H', ms: 3_600_000, bars: 200 },
  { tf: '15m', ms: 900_000, bars: 200 },
  { tf: '5m', ms: 300_000, bars: 200 },
];
const LEVEL_TFS = new Set(['1D', '4H', '1H']);

function ensureLoaderCss(): void {
  if (document.getElementById('mtfLoaderCss')) return;
  const st = document.createElement('style');
  st.id = 'mtfLoaderCss';
  st.textContent = `.mtl{display:flex;flex-direction:column;align-items:center;gap:12px;padding:22px 8px 10px}
.mtl-row{display:flex;gap:14px;align-items:flex-end}
.mtl-tf{display:flex;flex-direction:column;align-items:center;gap:5px;opacity:.55;transition:opacity .3s}
.mtl-tf b{font-size:11px;color:var(--muted,#9aa)}.mtl-tf em{font-style:normal;font-size:10px;height:12px;color:#5fd38d}
.mtl-col{display:flex;gap:2px;align-items:flex-end;height:34px}
.mtl-col i{display:block;width:5px;border-radius:2px;background:var(--accent,#f2b705);animation:mtl-bob 1.1s ease-in-out infinite;animation-delay:calc(var(--d) + var(--k,0s))}
.mtl-col i:nth-child(1){height:40%;--k:0s}.mtl-col i:nth-child(2){height:75%;--k:.15s}.mtl-col i:nth-child(3){height:55%;--k:.3s}.mtl-col i:nth-child(4){height:90%;--k:.45s}
.mtl-ok{opacity:1}.mtl-ok .mtl-col i{animation:none;background:#5fd38d;transform:none}
.mtl-bar{width:220px;max-width:90%;height:4px;border-radius:2px;background:rgba(255,255,255,.08);overflow:hidden}
.mtl-bar i{display:block;height:100%;border-radius:2px;background:linear-gradient(90deg,var(--accent,#f2b705),#5fd38d);transition:width .35s ease}
.mtl-txt{font-size:12px;color:var(--muted,#9aa)}
@keyframes mtl-bob{0%,100%{transform:scaleY(.45);transform-origin:bottom}50%{transform:scaleY(1);transform-origin:bottom}}
@media (prefers-reduced-motion:reduce){.mtl-col i{animation:none}}`;
  document.head.append(st);
}
/** A timeframe's history gets this long; then the chart's own candles stand in for it. */
const TF_TIMEOUT_MS = 20_000;
/** A read still running after this long no longer blocks a new one. */
const READ_STUCK_MS = 60_000;
const COLOR: Record<string, string> = { '1D': '#ce93d8', '4H': '#90caf9', '1H': '#a5d6a7' };
const STORAGE_KEY = 'trademax.mtf.v1';
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
type StudyRec = { aligned: { n: number; right: number }; alignedTest: { n: number; right: number }; htf: { n: number; right: number } };
const STUDY = study as unknown as { horizonHours: number; classes: Record<string, StudyRec> };

/** Set by mountMtf: shows (true) / restores (false) the swing levels for a chart capture (src/notify/chartCapture.ts). */
let captureHook: ((on: boolean) => Promise<void>) | undefined;
/** A chart capture shows the 1D / 4H / 1H swing levels of the market now on the chart (not saved), then restores. */
export function mtfLevelsFor(on: boolean): Promise<void> {
  return captureHook ? captureHook(on) : Promise.resolve();
}

export function mountMtf(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
  const { app, chart } = ctx;
  let onChart = false;
  try {
    onChart = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}').onChart === true;
  } catch {
    /* default */
  }
  const save = () => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ onChart }));
    } catch {
      /* storage unavailable */
    }
  };
  let reads: TfRead[] = [];
  let note = '';
  let busy = false;
  /** When the read in flight started, and its count of timeframes done (for the progress line). */
  let busyAt = 0;
  let done = 0;
  /** Timeframes of the read in flight whose history has come back (for the loading graphic). */
  const doneTf = new Set<string>();
  /** Each read's number: a newer one (forced, or after a stuck one) makes the older one's result void. */
  let gen = 0;
  let abortRead: AbortController | undefined;
  let lastKey = '';
  let lastAt = 0;
  const bodies = new Set<HTMLElement>();

  const toExp = (b: { start: number; open: number; high: number; low: number; close: number; volume: number }): ExpBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume });

  async function refresh(force = false): Promise<void> {
    const feed = app.feed;
    if (!feed || !app.grid) return;
    const key = `${feed.feedKind}|${feed.symbol}`;
    // One read at a time, unless it is stuck (a history request that never answers must not freeze the panel).
    if (busy && Date.now() - busyAt < READ_STUCK_MS) return;
    if (!force && !busy && key === lastKey && Date.now() - lastAt < 60_000) return;
    abortRead?.abort();
    const ac = new AbortController();
    abortRead = ac;
    const my = ++gen;
    busy = true;
    busyAt = Date.now();
    done = 0;
    doneTf.clear();
    if (key !== lastKey) reads = [];
    render();
    try {
      const now = Date.now();
      const own = (app.fp?.bars ?? []).slice(0, -1).map(toExp);
      const grid = app.grid;
      // All timeframes at once, each with its own time limit; a failed or slow one falls back to the chart's candles.
      const got = await Promise.all(
        TFS.map(async (t) => {
          let bars: ExpBar[] = [];
          if (hasHistory(feed)) {
            const one = new AbortController();
            const stop = () => one.abort();
            ac.signal.addEventListener('abort', stop);
            const limit = setTimeout(stop, TF_TIMEOUT_MS);
            try {
              bars = (
                await Promise.race([
                  fetchHistoryBars(feed, t.ms, grid, t.bars, one.signal),
                  new Promise<never>((_, rej) => one.signal.addEventListener('abort', () => rej(new Error('timeout')))),
                ])
              ).map(toExp);
            } catch {
              bars = [];
            } finally {
              clearTimeout(limit);
              ac.signal.removeEventListener('abort', stop);
            }
          }
          if (bars.length < 30 && own.length && t.ms >= app.cfg.timeframeMs) bars = resampleBars(own, t.ms);
          if (my === gen) {
            done++;
            doneTf.add(t.tf);
            render();
          }
          // Closed candles only.
          return { tf: t.tf, read: analyzeTf(t.tf, bars.filter((b) => b.t + t.ms <= now)) };
        }),
      );
      // A newer read started, or the user switched feed while history loaded: these reads belong to the old one.
      if (my !== gen || app.feed !== feed) return;
      reads = got.flatMap((g) => (g.read ? [g.read] : []));
      const missing = got.filter((g) => !g.read).map((g) => g.tf);
      note = missing.length ? `Not enough candles for ${missing.join(', ')} on this feed (or its history did not answer in time — press Refresh).` : '';
      lastKey = key;
      lastAt = Date.now();
      app.dirty = true;
    } finally {
      if (my === gen) {
        busy = false;
        abortRead = undefined;
        render();
      }
    }
  }

  const fmtP = (p: number | undefined) => {
    if (p === undefined) return '—';
    const dp = Math.min(8, Math.max(2, Math.ceil(-Math.log10(app.grid?.rowSize ?? 0.01) - 1e-9)));
    return p.toFixed(dp);
  };

  const html = (): string => {
    if (!reads.length) return `<div class="llw"><p class="mu">${busy ? loadingHtml() : esc(note || 'Connect a feed to read the timeframes.')}</p></div>`;
    const td = topDown(reads);
    const c = app.feed ? categoryOf(app.feed.feedKind ?? '', app.feed.symbol) : undefined;
    const rec = c ? STUDY.classes[c] : undefined;
    const arrow = (t: TfRead['trend']) => (t === 'up' ? '<b class="good">▲ up</b>' : t === 'down' ? '<b class="bad">▼ down</b>' : '◆ range');
    const plan = td.plan.map((p) => `<li>${esc(p.replace(/(\d+\.\d{6,})/g, (m) => fmtP(Number(m))))}</li>`).join('');
    return `<div class="llw">
<h4>${esc(app.feed?.symbol ?? '')} · top-down · bias <b class="${td.bias === 'bullish' ? 'good' : td.bias === 'bearish' ? 'bad' : ''}">${td.bias}</b> · alignment ${(td.alignment * 100).toFixed(0)} %</h4>
<table>
<tr><th>TF</th><th>Trend</th><th class="v">Score</th><th>Structure</th><th class="v">Range pos.</th><th>Last BOS</th><th class="v">RSI</th></tr>
${reads
  .map(
    (r) =>
      `<tr><td>${r.tf}</td><td>${arrow(r.trend)}</td><td class="v">${r.score > 0 ? '+' : ''}${r.score}</td><td>${r.structure}</td><td class="v">${r.position !== undefined ? `${(r.position * 100).toFixed(0)} % ${r.position >= 0.5 ? 'prem.' : 'disc.'}` : '—'}</td><td>${r.bos ? `${r.bos.dir > 0 ? '↑' : '↓'} ${fmtP(r.bos.level)} · ${r.bos.barsAgo} ago` : '—'}</td><td class="v">${r.rsi.toFixed(0)}</td></tr>`,
  )
  .join('')}
</table>
<h4>Plan</h4>
<ul>${plan}</ul>
${note ? `<p class="mu">${esc(note)}</p>` : ''}
<h4>How much to trust it</h4>
<p class="mu">${
      rec
        ? `On the ${esc(c!)} study markets, when 1D, 4H and 1H were all aligned the next ${STUDY.horizonHours} hours went the bias way ${rec.aligned.right} % of the time (${rec.aligned.n.toLocaleString()} reads; newest 30 %: ${rec.alignedTest.right} %) — a coin flip. `
        : `On the study markets, full 1D / 4H / 1H alignment called the next ${STUDY.horizonHours} hours right only 45–53 % of the time — a coin flip. `
    }Use the read for location (premium / discount), structure, invalidation and targets — not as a direction forecast.</p>
<p><label><input type="checkbox" data-mtf="chart"${onChart ? ' checked' : ''}> Show 1D / 4H / 1H swing levels on the chart</label> <button data-mtf="refresh">Refresh</button></p>
</div>`;
  };
  /** Animated loading card: one bar per timeframe, highest first; each fills and turns solid as its candles arrive. */
  function loadingHtml(): string {
    ensureLoaderCss();
    const pct = Math.round((done / TFS.length) * 100);
    const bars = TFS.map((t, i) => {
      const ok = doneTf.has(t.tf);
      return `<span class="mtl-tf${ok ? ' mtl-ok' : ''}" style="--d:${i * 0.12}s"><span class="mtl-col"><i></i><i></i><i></i><i></i></span><b>${t.tf}</b><em>${ok ? '✓' : ''}</em></span>`;
    }).join('');
    return `<span class="mtl" role="progressbar" aria-valuemin="0" aria-valuemax="${TFS.length}" aria-valuenow="${done}" aria-label="Reading the timeframes"><span class="mtl-row">${bars}</span><span class="mtl-bar"><i style="width:${Math.max(6, pct)}%"></i></span><span class="mtl-txt">Reading 1D → 5m… ${done}/${TFS.length}</span></span>`;
  }

  function render(): void {
    for (const b of bodies) b.innerHTML = html();
  }

  const onUi = (e: Event) => {
    const t = e.target as HTMLElement | null;
    if (!t || !(t as HTMLElement).dataset?.mtf) return;
    if (t.dataset.mtf === 'chart' && e.type === 'change') {
      onChart = (t as HTMLInputElement).checked;
      save();
      if (onChart) void refresh();
      app.dirty = true;
    }
    if (t.dataset.mtf === 'refresh' && e.type === 'click') void refresh(true);
  };
  document.addEventListener('change', onUi);
  document.addEventListener('click', onUi);

  let held: boolean | undefined;
  captureHook = async (on) => {
    if (on) {
      held ??= onChart;
      onChart = true;
      for (let i = 0; i < 40 && busy; i++) await new Promise((r) => setTimeout(r, 250));
      await refresh(true); // this market's levels
    } else if (held !== undefined) {
      onChart = held;
      held = undefined;
    }
    app.dirty = true;
  };

  let timer: ReturnType<typeof setInterval> | undefined;
  const ensureTimer = () => {
    timer ??= setInterval(() => {
      if (bodies.size || onChart) void refresh();
      else {
        clearInterval(timer);
        timer = undefined;
      }
    }, 15_000);
  };
  if (onChart) {
    setTimeout(() => void refresh(), 5000);
    ensureTimer();
  }

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'mtf',
        title: '🧭 Top-down MTF (1D → 5m)',
        build: (body: HTMLElement) => {
          bodies.add(body);
          body.innerHTML = html();
          void refresh();
          ensureTimer();
          return () => bodies.delete(body);
        },
      },
    }),
  );

  const prev = chart.overlay;
  let lastTr: Parameters<NonNullable<typeof chart.overlay>>[1] | undefined;
  // Telegram / WhatsApp / email image: the swing levels above or below the visible prices as edge tags (the ones
  // in view are on the chart already), and the top-down read in the message.
  addSnapshotLayer((g, _w, h) => {
    const tr = lastTr;
    if (!onChart || !reads.length || !tr) return;
    const top = (tr.priceTop ?? 0) + 4;
    const bottom = Math.min(tr.priceBottom, h) - 4;
    let up = 0;
    let down = 0;
    g.save();
    g.font = 'bold 11px Inter, system-ui, sans-serif';
    g.textBaseline = 'middle';
    for (const r of reads) {
      if (!LEVEL_TFS.has(r.tf)) continue;
      for (const [p, name] of [
        [r.swingHigh, 'H'],
        [r.swingLow, 'L'],
      ] as const) {
        if (p === undefined) continue;
        const y = tr.pToY(p);
        if (y >= top && y <= bottom) continue;
        const above = y < top;
        const text = `${above ? '▲' : '▼'} ${r.tf} swing ${name} ${fmtP(p)} (off screen)`;
        const w = g.measureText(text).width + 10;
        const yy = above ? top + 9 + up++ * 18 : bottom - 9 - down++ * 18;
        g.fillStyle = 'rgba(19,23,34,.9)';
        g.fillRect(tr.plotRight - w - 70, yy - 8, w, 16);
        g.fillStyle = COLOR[r.tf];
        g.fillText(text, tr.plotRight - w - 65, yy);
      }
    }
    g.restore();
  });
  getOutbox().contexts.add(() => {
    if (!onChart || !reads.length) return undefined;
    const td = topDown(reads);
    const lv = reads.filter((r) => LEVEL_TFS.has(r.tf)).map((r) => `${r.tf}: ${r.trend === 'up' ? '▲' : r.trend === 'down' ? '▼' : '◆'} swing H ${r.swingHigh !== undefined ? fmtP(r.swingHigh) : '—'} · L ${r.swingLow !== undefined ? fmtP(r.swingLow) : '—'}`);
    return { head: `Top-down: bias ${td.bias} · alignment ${(td.alignment * 100).toFixed(0)} %`, lines: [...lv, ...(td.invalidation !== undefined ? [`Invalidation ${fmtP(td.invalidation)}`] : []), ...(td.targets.length ? [`Targets ${td.targets.map(fmtP).join(' · ')}`] : [])] };
  });
  chart.overlay = (g, tr) => {
    prev?.(g, tr);
    lastTr = tr;
    if (!onChart || !reads.length) return;
    try {
      const top = tr.priceTop ?? 0;
      g.save();
      g.lineWidth = 1;
      g.setLineDash([8, 4]);
      for (const r of reads) {
        if (!LEVEL_TFS.has(r.tf)) continue;
        for (const [p, name] of [
          [r.swingHigh, 'H'],
          [r.swingLow, 'L'],
        ] as const) {
          if (p === undefined) continue;
          const y = Math.round(tr.pToY(p)) + 0.5;
          if (y < top || y > tr.priceBottom) continue;
          g.strokeStyle = COLOR[r.tf];
          g.beginPath();
          g.moveTo(0, y);
          g.lineTo(tr.plotRight, y);
          g.stroke();
          if (tr.labels) tr.labels.price({ price: p, text: `${r.tf} ${name}`, color: COLOR[r.tf], priority: 60 });
        }
      }
      g.restore();
    } catch (e) {
      console.error('[mtf]', e);
    }
  };

  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const group = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup') ?? []).find((x) => x.querySelector('.rcap')?.textContent?.trim() === 'Institutional');
  const col = group?.querySelector<HTMLElement>('.rcol2');
  if (col) {
    const btn = document.createElement('button');
    btn.textContent = '🧭 Top-down MTF (1D → 5m)';
    btn.title = 'Trend, structure, premium / discount and last break of structure on 1D, 4H, 1H, 15m and 5m, with the top-down plan';
    btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'mtf' } })));
    col.append(btn);
  }
  registerChartLayer('mtf', {
    label: 'Top-down MTF levels',
    isOn: () => onChart,
    off: () => {
      onChart = false;
      save();
      app.dirty = true;
      render();
    },
  });

  return {
    destroy: () => {
      clearInterval(timer);
      document.removeEventListener('change', onUi);
      document.removeEventListener('click', onUi);
    },
  };
}
