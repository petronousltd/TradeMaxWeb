/**
 * Spike Sniper on the chart: Indicators & Strategies → Spike Sniper. Synthetic markets only (Deriv Boom / Crash /
 * Jump / Step / Volatility, Weltrade SyntX). Engine: src/indicators/spikeSniper.ts.
 * Draws: the past spikes (▲ / ▼ with their size), the key levels where spikes started or ended repeatedly (solid =
 * valid, faint = not yet), the NEXT SPIKE zone(s) — the nearest valid levels price can return to, with the expected
 * spike size (points) and the mean volume of the spike bars there — the signals (entry at the next open, SL, TP) and
 * the shared performance panel. Settings: localStorage 'trademax.spikeSniper.v1'; by default the walk-forward tuned
 * settings of the symbol's group (src/indicators/spikeSniperStudy.json) with their out-of-sample verdict. Signals only.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { perfStats } from '../indicators/perfStats';
import { fetchHistoryBars, hasHistory } from '../feeds/history';
import { barMsOf, htfSwingLevels, HtfSwings, htfTfsFor, runSpikeSniper, spikePrep, SPIKE_DEFAULTS, SPIKE_STUDY, spikeForecast, SpikeForecast, spikeGroup, SpikeParams, spikeParamsFor, SpikeResult, walkForwardTune, TuneResult } from '../indicators/spikeSniper';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { onSettingsChanged } from './settingsBus';

const KEY = 'trademax.spikeSniper.v1';
interface SpikeUi {
  on: boolean;
  /** Use the tuned settings of the symbol's group (else p). */
  tested: boolean;
  alerts: boolean;
  spikes: boolean;
  weak: boolean;
  /** Draw the Top-down MTF 1H / 4H / 1D swing levels. */
  htfLines: boolean;
  p: SpikeParams;
}
const DEF: SpikeUi = { on: false, tested: true, alerts: true, spikes: true, weak: false, htfLines: true, p: { ...SPIKE_DEFAULTS } };
const HTF_NAME: Record<number, string> = { 3_600_000: '1H', 14_400_000: '4H', 86_400_000: '1D' };

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const fR = (v: number | undefined) => (v !== undefined && Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}R` : '–');
const f1 = (v: number | undefined, d = 1) => (v !== undefined && Number.isFinite(v) ? v.toFixed(d) : '–');
/** Decimals for a price of this size. */
const decOf = (p: number) => (Math.abs(p) >= 1000 ? 2 : Math.abs(p) >= 10 ? 3 : 5);

type Cache = { key: string; t: number[]; r: SpikeResult; p: SpikeParams; fc: SpikeForecast[]; sym: string; htf?: HtfSwings };

export function mountSpikeSniper(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const load = (): SpikeUi => {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<SpikeUi>;
      return { ...DEF, ...raw, p: { ...SPIKE_DEFAULTS, ...(raw.p ?? {}) } };
    } catch {
      return { ...DEF, p: { ...SPIKE_DEFAULTS } };
    }
  };
  const S: SpikeUi = load();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  let cache: Cache | undefined;
  let lastAlert = '';
  let tuned: { sym: string; res?: TuneResult; msg?: string } | undefined;
  let btn: HTMLButtonElement | null = null;
  const bodies = new Set<HTMLElement>();
  const reset = () => {
    cache = undefined;
    app.dirty = true;
    btn?.classList.toggle('spk-on', S.on);
    render();
  };
  // The Report tab's ⚙ Inputs rewrote the saved settings: reload them and redraw.
  onSettingsChanged(KEY, () => {
    Object.assign(S, load());
    reset();
  });

  const symbol = () => app.feed?.symbol ?? '';

  // ── Real 1H / 4H / 1D history (as the Top-down MTF panel loads it): the chart holds ~1,200 bars, too few for 4H /
  // 1D swings to confirm. Loaded in the background per feed · symbol, refreshed every 10 min; closed candles only. ──
  const HTF_COUNT: Record<number, number> = { 3_600_000: 300, 14_400_000: 200, 86_400_000: 150 };
  let htfHist: { key: string; at: number; c: Record<number, Array<{ t: number; o: number; h: number; l: number; c: number }>> } | undefined;
  let htfBusy = '';
  const loadHtf = (tfs: number[]) => {
    const feed = app.feed;
    const grid = app.grid;
    if (!feed || !grid || !hasHistory(feed)) return;
    const key = `${feed.feedKind}|${feed.symbol}|${tfs.join(',')}`;
    if (htfBusy === key || (htfHist?.key === key && Date.now() - htfHist.at < 600_000)) return;
    htfBusy = key;
    void (async () => {
      const c: Record<number, Array<{ t: number; o: number; h: number; l: number; c: number }>> = {};
      for (const tf of tfs) {
        try {
          const now = Date.now();
          c[tf] = (await fetchHistoryBars(feed, tf, grid, HTF_COUNT[tf] ?? 200)).filter((b) => b.start + tf <= now).map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
        } catch {
          c[tf] = [];
        }
        // The user switched market while it loaded: drop it.
        if (app.feed !== feed) {
          htfBusy = '';
          return;
        }
      }
      htfHist = { key, at: Date.now(), c };
      htfBusy = '';
      cache = undefined;
      app.dirty = true;
      render();
    })();
  };

  const result = (): Cache | undefined => {
    const sym = symbol();
    const g = spikeGroup(sym);
    if (!g) return undefined;
    const fp = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1).slice(-4000);
    if (fp.length < 150) return undefined;
    const last = fp[fp.length - 1];
    const p = spikeParamsFor(g.key, { p: S.p, tested: S.tested });
    const needHtf = S.htfLines || p.htfEntry !== 'off' || p.htfExit !== 'off';
    const tfs = htfTfsFor(fp.length > 1 ? fp[fp.length - 1].start - fp[fp.length - 2].start : 60_000);
    if (needHtf && tfs.length) loadHtf(tfs);
    const key = `${JSON.stringify(p)}|${S.htfLines}|${htfHist?.key ?? ''}|${htfHist?.at ?? 0}|${sym}|${fp.length}|${fp[0].start}|${last.start}|${last.close}`;
    if (cache?.key === key) return cache;
    const bars = fp.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
    const prep = spikePrep(bars, p.win);
    if (needHtf) {
      const ext = htfHist && htfHist.key.startsWith(`${app.feed?.feedKind}|${sym}|`) ? htfHist.c : undefined;
      prep.htf = htfSwingLevels(bars, htfTfsFor(barMsOf(bars)), 3, ext);
    }
    const r = runSpikeSniper(bars, p, g.family, prep);
    const fc = spikeForecast(
      bars,
      r,
      p,
      fp.map((b) => b.volume),
    );
    cache = { key, t: bars.map((b) => b.t), r, p, fc, sym, htf: S.htfLines ? prep.htf : undefined };
    alertNew(cache);
    queueMicrotask(render);
    return cache;
  };
  /** Alert once per new signal on the newest closed bar (live only). */
  const alertNew = (c: Cache) => {
    const pend = c.r.trades.find((t) => t.status === 'pending');
    if (!pend || !S.alerts || app.replaying || app.status.state !== 'live') return;
    const id = `${c.sym}|${c.t[pend.i]}|${pend.dir}`;
    if (id === lastAlert) return;
    lastAlert = id;
    const d = decOf(pend.entry);
    app.pushEvent({
      ts: Date.now(),
      level: 'signal',
      text: `Spike Sniper · ${c.sym} · ${pend.dir === 1 ? 'BUY' : 'SELL'} at the next open (≈${pend.entry.toFixed(d)}) · level ${pend.level.toFixed(d)} ×${pend.touches} spikes · SL ${pend.stop.toFixed(d)} · TP ${pend.target.toFixed(d)} · signal only`,
    });
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.on || tr.priceBased) return;
    const sym = symbol();
    if (!spikeGroup(sym)) {
      g.save();
      g.font = '11px Inter, system-ui, sans-serif';
      g.fillStyle = 'rgba(242,169,59,.9)';
      g.fillText(`Spike Sniper: synthetic markets only (Deriv synthetics, Weltrade SyntX) — ${sym || 'no symbol'} is not one`, 12, (tr.priceTop ?? 0) + 18);
      g.restore();
      return;
    }
    const c = result();
    if (c) draw(g, tr, c);
  };
  const line = (g: CanvasRenderingContext2D, x0: number, x1: number, y: number, col: string, dash: number[] = [], w = 1) => {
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
  const tag = (g: CanvasRenderingContext2D, txt: string, x: number, y: number, bg: string, fg = '#fff') => {
    const w = g.measureText(txt).width + 8;
    g.fillStyle = bg;
    g.beginPath();
    g.roundRect?.(x, y - 10, w, 14, 3);
    g.fill();
    g.fillStyle = fg;
    g.fillText(txt, x + 4, y);
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, c: Cache) => {
    const { t, r } = c;
    const top = tr.priceTop ?? 0;
    const bw = tr.barW ?? 8;
    const xOf = (i: number) => tr.tsToX(t[Math.max(0, Math.min(t.length - 1, i))]) + bw / 2;
    const ref = r.spikes[r.spikes.length - 1]?.to ?? r.levels[0]?.p ?? 1;
    const d = decOf(ref);
    const xR = tr.plotRight;
    g.save();
    g.beginPath();
    g.rect(0, top, xR, tr.priceBottom - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';
    // Top-down MTF swing levels (1H / 4H / 1D) known at the last closed bar: what the HTF entry / exit use.
    if (c.htf) {
      const li = t.length - 1;
      c.htf.tfs.forEach((tf, q) => {
        for (const [v, hi] of [
          [c.htf!.hi[q][li], true],
          [c.htf!.lo[q][li], false],
        ] as Array<[number, boolean]>) {
          if (!Number.isFinite(v)) continue;
          const y = tr.pToY(v);
          const col = hi ? 'rgba(239,83,80,.75)' : 'rgba(38,166,154,.75)';
          line(g, 0, xR, y, col, [8, 4]);
          g.fillStyle = col;
          g.fillText(`${HTF_NAME[tf] ?? `${tf / 3_600_000}H`} swing ${hi ? 'high' : 'low'} ${v.toFixed(d)}`, 6 + q * 4, y + (hi ? -3 : 11));
        }
      });
    }
    // Key levels: where spikes started / ended repeatedly.
    for (const L of r.levels) {
      if (!L.valid && !S.weak) continue;
      const y = tr.pToY(L.p);
      const up = L.dirSum > 0;
      const col = L.valid ? (up ? '#26a69a' : '#ef5350') : 'rgba(160,168,184,.45)';
      const x0 = Math.max(0, xOf(L.born));
      line(g, x0, xR, y, col, L.valid ? [] : [3, 3], L.valid ? 1.5 : 1);
      if (L.valid) {
        g.fillStyle = col;
        g.fillText(`${up ? '▲' : '▼'} spike level ${L.p.toFixed(d)} · ×${L.touches} spikes · held ${L.held}/${L.tests}`, Math.max(4, Math.min(xR - 270, x0 + 4)), y - 3);
      }
    }
    // Past spikes.
    if (S.spikes)
      for (const s of r.spikes.slice(-150)) {
        const x = xOf(s.i);
        if (x < -10 || x > xR + 10) continue;
        const y = tr.pToY(s.to);
        g.fillStyle = s.dir === 1 ? '#2ea8ff' : '#ff7043';
        g.beginPath();
        const k = s.dir === 1 ? -1 : 1;
        g.moveTo(x, y + 12 * k);
        g.lineTo(x - 4, y + 5 * k);
        g.lineTo(x + 4, y + 5 * k);
        g.closePath();
        g.fill();
        if (bw >= 3) g.fillText(`${s.dir === 1 ? '+' : '−'}${Math.abs(s.to - s.from).toFixed(Math.min(d, 2))}`, x - 10, s.dir === 1 ? y - 15 : y + 22);
      }
    // Signals (last 8): entry / SL / TP from the fill to the exit.
    for (const T of r.trades.slice(-8)) {
      if (dirFlipped('spikeSniper')) break;
      if (T.status === 'pending') continue;
      const x0 = xOf(T.iFill) - bw / 2;
      const x1 = T.iExit !== undefined ? xOf(T.iExit) + bw / 2 : xR;
      if (x1 < 0 || x0 > xR) continue;
      const ye = tr.pToY(T.entry);
      const ys = tr.pToY(T.stop);
      const yt = tr.pToY(T.target);
      const w = Math.max(3, x1 - x0);
      g.fillStyle = 'rgba(239,83,80,.18)';
      g.fillRect(x0, Math.min(ye, ys), w, Math.abs(ys - ye));
      g.fillStyle = 'rgba(38,166,154,.18)';
      g.fillRect(x0, Math.min(ye, yt), w, Math.abs(yt - ye));
      line(g, x0, x1, ye, T.dir === 1 ? '#26a69a' : '#ef5350');
      const res = T.status === 'open' ? `Open ${fR(T.r)}` : `${T.status === 'win' ? 'TP' : T.status === 'loss' ? 'SL' : 'Time'} ${fR(T.r)}${T.spikeHit ? ' · spike came' : ''}`;
      tag(g, res, x0, T.dir === 1 ? Math.min(ye, yt) - 4 : Math.max(ye, yt) + 14, T.status === 'win' ? '#1b7a70' : T.status === 'loss' ? '#a83a38' : 'rgba(40,46,60,.92)');
    }
    // Next spike zones (the nearest valid levels) with the expected size and the spike bars' volume.
    const xl = xOf(t.length - 1) + bw / 2;
    c.fc.forEach((f, k) => {
      const yH = tr.pToY(f.hi);
      const yL = tr.pToY(f.lo);
      const h = Math.max(6, Math.abs(yL - yH));
      const y0 = (yH + yL) / 2 - h / 2;
      const x0 = Math.max(0, xl - 40 * bw);
      g.fillStyle = f.dir === 1 ? `rgba(46,168,255,${k ? 0.14 : 0.3})` : `rgba(255,112,67,${k ? 0.14 : 0.3})`;
      g.fillRect(x0, y0, xR - x0, h);
      const txt = `${k ? '' : 'NEXT '}${f.dir === 1 ? 'SPIKE ▲' : 'CRASH ▼'} zone ${f.p.toFixed(d)} · size ≈ ${f.size.toFixed(Math.min(d, 2))} pts${f.volume !== undefined ? ` · vol ≈ ${f.volume.toFixed(0)}` : ''} · ×${f.touches}${f.hitRate !== undefined ? ` · came ${f1(f.hitRate, 0)}% of ${f.signals}` : ''}`;
      tag(g, txt, Math.max(4, xR - g.measureText(txt).width - 14), f.dir === 1 ? y0 + h + 13 : y0 - 4, f.dir === 1 ? (k ? 'rgba(46,168,255,.55)' : '#1f7fc4') : k ? 'rgba(255,112,67,.55)' : '#c4501f');
    });
    // A signal on the newest closed bar.
    const pend = r.trades.find((x) => x.status === 'pending');
    if (pend) tag(g, `${pend.dir === 1 ? 'BUY' : 'SELL'} next open · SL ${pend.stop.toFixed(d)} · TP ${pend.target.toFixed(d)}`, Math.max(4, xl - 220), tr.pToY(pend.entry) + (pend.dir === 1 ? 18 : -10), pend.dir === 1 ? '#26a69a' : '#ef5350');
    g.restore();
    const grp = spikeGroup(c.sym);
    const row = grp ? SPIKE_STUDY.groups?.[grp.key] : undefined;
    const st = r.stats;
    drawPerfPanel(
      g,
      tr,
      'spikeSniper',
      'SPIKE SNIPER',
      perfStats(r.trades.filter((x) => x.status === 'win' || x.status === 'loss' || x.status === 'timeout').map((x) => ({ dir: x.dir, r: x.r }))),
      {
        dir: { bars: app.fp?.bars, t: t, trades: () => r.trades.map((x) => (x.status === 'pending' ? undefined : dirTrade(x.dir, x.iFill, x.entry, x.stop, x.target, x.iExit, x.status === 'timeout'))) },
        visible: () => S.on,
        extra: [
          ['SPIKES · LEVELS', `${st.spikes} · ${st.levels} valid`],
          ['SPIKE CAME', `${f1(st.predHit, 0)}% vs ${f1(st.baseHit, 0)}% any bar`],
          ['OOS (STUDY)', row ? `${row.verdict} · ${f1(row.test.winRate, 0)}% · ${fR(row.test.avgR)}` : 'not tuned'],
        ],
      },
    );
  };

  // ── Window ──
  const statRow = (label: string, s: TuneResult['test']) =>
    `<tr><td>${label}</td><td>${s.trades}</td><td>${f1(s.winRate)}% <span class="spk-m">[${f1(s.winLo, 0)}–${f1(s.winHi, 0)}]</span></td><td>${fR(s.avgR)}</td><td>${f1(s.t, 2)}</td><td>${f1(s.pf, 2)}</td><td>${f1(s.predHit, 0)}% / ${f1(s.baseHit, 0)}%</td></tr>`;
  function render(): void {
    if (!bodies.size) return;
    const sym = symbol();
    const g = spikeGroup(sym);
    const c = S.on && g ? result() : undefined;
    const p = S.p;
    const num = (k: keyof SpikeParams, label: string) => `<label class="spk-row"><span>${esc(label)}</span><input type="number" step="any" data-spk="${k}" value="${p[k]}"></label>`;
    const sel = (k: keyof SpikeParams, opts: Array<[string, string]>) => `<select data-spk="${k}">${opts.map(([v, l]) => `<option value="${v}" ${String(p[k]) === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
    const groups = Object.entries(SPIKE_STUDY.groups ?? {});
    const studyHtml = groups.length
      ? `<table class="spk-t"><tr><th>Group (unseen test, net)</th><th>Verdict</th><th>Trades</th><th>Win</th><th>R / trade</th><th>t</th><th>Spike came / any bar</th></tr>${groups
          .map(
            ([k, row]) =>
              `<tr${g?.key === k ? ' class="spk-cur"' : ''}><td>${esc(row.label)}</td><td>${esc(row.verdict)}${row.topDownKept ? ' · TD' : ''}${row.htfKept ? ` · HTF ${esc(row.params.htfEntry)}/${esc(row.params.htfExit)}` : ''}</td><td>${row.test.trades}</td><td>${f1(row.test.winRate)}%</td><td>${fR(row.test.avgR)}</td><td>${f1(row.test.t, 2)}</td><td>${f1(row.test.predHit, 0)}% / ${f1(row.test.baseHit, 0)}%</td></tr>`,
          )
          .join('')}</table><div class="spk-note">Walk-forward study ${esc(String(SPIKE_STUDY.generated ?? '').slice(0, 10))}, 1m: tuned on the oldest 50 %, validated on the next 20 %, tested once on the newest 30 %. Cost: ${f1((SPIKE_STUDY.costScale ?? 0.1) * 100, 0)} % of a median bar range per trade. TD = top-down filter kept; HTF = 1H / 4H / 1D swing entry / exit kept (each only when it improved validation).</div>`
      : '<div class="spk-note">No walk-forward study yet (scripts/spikeSniperStudy.ts).</div>';
    const fcHtml = c?.fc.length
      ? c.fc
          .map(
            (f, k) =>
              `<div class="spk-fc ${f.dir === 1 ? 'spk-up' : 'spk-dn'}">${k ? '' : '<b>Next</b> '}${f.dir === 1 ? 'spike ▲' : 'crash ▼'} zone <b>${f.p.toFixed(decOf(f.p))}</b> (${f.lo.toFixed(decOf(f.p))}–${f.hi.toFixed(decOf(f.p))}) · ${f1(Math.abs(f.away), 1)}× range away · expected size <b>${f.size.toFixed(2)}</b> pts · spike-bar volume ${f.volume !== undefined ? `<b>${f.volume.toFixed(0)}</b>` : 'n/a (no real volume on this feed)'} · ×${f.touches} spikes${f.hitRate !== undefined ? ` · came after ${f1(f.hitRate, 0)}% of ${f.signals} returns` : ''}</div>`,
          )
          .join('')
      : `<div class="spk-note">${c ? 'No valid spike level near price right now.' : g ? 'Tick “Show on the chart” (needs 150 closed bars).' : ''}</div>`;
    const tuneHtml =
      tuned && tuned.sym === sym
        ? tuned.res
          ? `<div class="spk-h">Walk-forward on this chart (${esc(tuned.sym)})</div><div class="spk-note">${esc(tuned.res.note)}</div><table class="spk-t"><tr><th></th><th>Trades</th><th>Win</th><th>R</th><th>t</th><th>PF</th><th>Spike came / any</th></tr>${statRow('Tune', tuned.res.tune)}${statRow('Validate', tuned.res.validate)}${statRow('<b>Test (unseen)</b>', tuned.res.test)}</table>${tuned.res.passed ? '<button data-spk-act="apply">Use these settings</button>' : ''}`
          : `<div class="spk-note">${esc(tuned.msg ?? '')}</div>`
        : '';
    const html = `<div class="spk-win">
<div class="spk-row"><label><input type="checkbox" data-spk="on" ${S.on ? 'checked' : ''}> Show on the chart</label><label><input type="checkbox" data-spk="tested" ${S.tested ? 'checked' : ''}> Tuned settings for the group</label><label><input type="checkbox" data-spk="alerts" ${S.alerts ? 'checked' : ''}> Alerts</label><label><input type="checkbox" data-spk="spikes" ${S.spikes ? 'checked' : ''}> Past spikes</label><label><input type="checkbox" data-spk="weak" ${S.weak ? 'checked' : ''}> Levels not yet valid</label><label><input type="checkbox" data-spk="htfLines" ${S.htfLines ? 'checked' : ''}> 1H / 4H / 1D swing levels</label></div>
${perfPanelSettingsHtml('spikeSniper')}
<div class="spk-note">${g ? `${esc(sym)} → <b>${esc(g.label)}</b>.` : `<b>${esc(sym || 'No symbol')}</b> is not a synthetic market: Spike Sniper runs on Deriv synthetics (Boom, Crash, Jump, Step, Volatility) and Weltrade SyntX (GainX, PainX, SFX-Vol, BreakX, SwitchX, TrendX, FX-Vol, FlipX) only.`} A key level is a price where spikes started or ended at least ${(c?.p ?? p).minTouches} times and that has held; a return to it flags the next spike (entry at the next bar's open, stop beyond the level).</div>
<div class="spk-h">Where the next spike is expected</div>${fcHtml}
${c ? `<div class="spk-h">On this chart (${c.t.length} closed bars, in-sample)</div><div class="spk-grid"><span>Spikes</span><b>${c.r.stats.spikes}</b><span>Valid levels</span><b>${c.r.stats.levels}</b><span>Signals</span><b>${c.r.stats.trades}</b><span>Win rate</span><b>${f1(c.r.stats.winRate)}%</b><span>Avg</span><b>${fR(c.r.stats.avgR)}</b><span>Spike came</span><b>${f1(c.r.stats.predHit, 0)}% vs ${f1(c.r.stats.baseHit, 0)}%</b></div>` : ''}
<div class="spk-h">Out-of-sample results per synthetic family</div>${studyHtml}
<div class="spk-row"><button data-spk-act="tune" ${g ? '' : 'disabled'}>Walk-forward tune on this chart</button><span class="spk-note">tune 50 % · validate 20 % · test 30 %, loops until validation passes (3 rounds max)</span></div>${tuneHtml}
<details><summary class="spk-h">Settings (used when “Tuned settings” is off or the group has no study)</summary>
<label class="spk-row"><span>Spike measure</span>${sel('measure', [
      ['atr', 'Move ÷ median bar range'],
      ['z', 'Robust z-score of the return'],
    ])}</label>
${num('spikeK', 'Spike threshold (× range or z)')}${num('win', 'Scale window (bars)')}${num('tolK', 'Level tolerance (× range)')}${num('minTouches', 'Spikes at a level to be valid (≥ 2)')}${num('minHold', 'Min hold ratio of retests')}${num('breakK', 'Break: close beyond by (× range)')}${num('stopK', 'Stop beyond the level (× range)')}
<label class="spk-row"><span>Target</span>${sel('tpMode', [
      ['r', 'R multiple'],
      ['spike', 'Share of the level’s median spike'],
    ])}</label>
${num('tpR', 'Target, R')}${num('tpSpike', 'Target, share of the spike')}${num('maxHold', 'Max bars in trade')}${num('cooldown', 'Bars between trades at a level')}${num('topDown', 'Top-down HTF (× chart bar, 0 = off)')}${num('tdLen', 'Top-down mean length (HTF closes)')}
<label class="spk-row"><span>Entry by 1H / 4H / 1D swings</span>${sel('htfEntry', [
      ['off', 'Off'],
      ['discount', 'Long in the 1H discount, short in the premium'],
      ['confluence', 'Spike level at an HTF swing level'],
    ])}</label>
<label class="spk-row"><span>Exit by 1H / 4H / 1D swings</span>${sel('htfExit', [
      ['off', 'Off'],
      ['target', 'Target the next HTF swing level'],
      ['stopTarget', 'Stop beyond the 1H swing + next HTF swing target'],
    ])}</label>
${num('htfTolK', 'HTF confluence distance (× range)')}${num('htfMinRR', 'HTF target at least (R)')}${num('htfMaxRisk', 'HTF stop at most (× range)')}</details>
<div class="spk-note">Synthetic indices are generated by a random number generator: spike timing has no memory, so levels (or any model) may not predict it — the study above says whether anything survived on unseen data. Chart results are gross; the study is net of the stated cost. Signals only; nothing is traded.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  }
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.spk;
    if (!k) return;
    if (k === 'on' || k === 'tested' || k === 'alerts' || k === 'spikes' || k === 'weak' || k === 'htfLines') (S as unknown as Record<string, boolean>)[k] = el.checked;
    else {
      const cur = (S.p as unknown as Record<string, unknown>)[k];
      const v = typeof cur === 'number' ? Number(el.value) : el.value;
      if (typeof v === 'number' && !(Number.isFinite(v) && v >= 0)) return;
      (S.p as unknown as Record<string, unknown>)[k] = v;
    }
    save();
    reset();
  };
  const onClick = (e: Event) => {
    const el = e.target as HTMLElement;
    const act = el.dataset?.spkAct;
    if (!act) return;
    const sym = symbol();
    const g = spikeGroup(sym);
    if (!g) return;
    if (act === 'tune') {
      const bars = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1).map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
      if (bars.length < 1500) {
        tuned = { sym, msg: `Walk-forward needs at least 1,500 closed bars on the chart (it has ${bars.length}).` };
        render();
        return;
      }
      el.textContent = 'Tuning…';
      setTimeout(() => {
        tuned = { sym, res: walkForwardTune([bars], g.family, { costScale: SPIKE_STUDY.costScale ?? 0.1, minTrades: 20 }) };
        render();
      }, 20);
    } else if (act === 'apply' && tuned?.res?.passed) {
      S.p = { ...tuned.res.params };
      S.tested = false;
      save();
      reset();
    }
  };
  if (!document.getElementById('spk-style')) {
    const stl = document.createElement('style');
    stl.id = 'spk-style';
    stl.textContent = `.spk-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:380px;max-width:720px}
.spk-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.spk-row input[type=number]{width:90px}
.spk-h{font-weight:700;margin-top:6px;cursor:pointer}
.spk-note,.spk-m{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.spk-grid{display:grid;grid-template-columns:auto auto auto auto;gap:2px 10px}
.spk-grid span{color:var(--muted,#8a93a6)}
.spk-fc{padding:3px 6px;border-radius:4px;font-size:11px}
.spk-fc.spk-up{background:rgba(46,168,255,.14)}.spk-fc.spk-dn{background:rgba(255,112,67,.14)}
.spk-t{border-collapse:collapse;width:100%;font-size:11px}
.spk-t th,.spk-t td{padding:2px 5px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06)}
.spk-t th:first-child,.spk-t td:first-child{text-align:left}
.spk-cur td{background:rgba(46,168,255,.12)}
.spk-on{background:#2ea8ff !important;color:#000 !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'spikeSniper',
        title: 'Spike Sniper — key levels where spikes repeat (synthetics only)',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('change', onWin);
          body.addEventListener('click', onClick);
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onWin);
            body.removeEventListener('click', onClick);
          };
        },
      },
    }),
  );
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'spikeSniper' } }));

  // ── Ribbon: Indicators & Strategies → Spike Sniper (click = on + window, again = off; right-click = window) ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="spikeSniperBtn" title="Spike zones for synthetic markets. Right-click: window."><span>⚡</span>Spike Sniper</button></div>' +
      '<div class="rcap">Spike Sniper</div>';
    pane.append(group);
    btn = group.querySelector('#spikeSniperBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      reset();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('spk-on', S.on);
  }
  registerPerfPanel('spikeSniper', { label: 'Spike Sniper', defPos: 'Top Left', redraw: () => (app.dirty = true) });
  registerChartLayer('spikeSniper', {
    label: 'Spike Sniper',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      reset();
    },
  });
}
