/**
 * Indicators → Institutional ▾ → "☁ Trend Cloud" (engine: src/indicators/trendCloud.ts).
 * Green cloud under price in an uptrend / red over price in a downtrend (fast EMA ↔ ATR trailing stop), a dot on
 * the stop for each bar the trend holds, a signal marker where it flips, and a bias strip (close vs slow EMA) along
 * the bottom of the chart. Signals only.
 *
 * Usage (main.ts): mountTrendCloud({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { DEFAULT_TC, DEFAULT_TC_SIG, trendCloud, trendSignals, type TCSignal, type TCSignalParams, type TrendCloudOut, type TrendCloudParams } from '../indicators/trendCloud';

const STORAGE_KEY = 'trademax.trendCloud.v1';
type Settings = TrendCloudParams & TCSignalParams & { weakFlips: boolean; entries: boolean; levels: boolean; on: boolean; dots: boolean; strip: boolean; cloud: boolean; lines: boolean; flips: boolean; ups: boolean; downs: boolean };
const DEFAULTS: Settings = { ...DEFAULT_TC, ...DEFAULT_TC_SIG, weakFlips: true, entries: true, levels: true, on: false, dots: true, strip: true, cloud: true, lines: true, flips: true, ups: true, downs: true };

export function mountTrendCloud(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
  const { app, chart } = ctx;
  let s: Settings = { ...DEFAULTS };
  try {
    s = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') };
  } catch {
    /* defaults */
  }
  const save = () => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
    } catch {
      /* storage unavailable */
    }
  };
  let cache: { sig: string; out: TrendCloudOut; signals: TCSignal[]; weak: number[] } | undefined;

  const prev = chart.overlay;
  chart.overlay = (g, tr) => {
    prev?.(g, tr);
    const series = tr.series;
    if (!s.on || !series?.length) return;
    const last = series[series.length - 1];
    const sig = `${series.length}|${series[0].start}|${last.start}|${last.close}|${s.atrLen}|${s.mult}|${s.fast}|${s.slow}|${s.candle}|${s.erLen}|${s.erMin}|${s.bias}|${s.pullbacks}|${s.maxEntries}|${s.targetR}|${s.horizon}`;
    if (cache?.sig !== sig) {
      const out = trendCloud(series, s);
      cache = { sig, out, ...trendSignals(series, out, s) };
    }
    const o = cache.out;
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const i0 = Math.max(1, tr.first);
    const i1 = Math.min(series.length - 1, tr.last);
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, bottom - top);
    g.clip();
    // Cloud: one quad per bar pair, coloured by the trend of the right-hand bar.
    const want = (d: number) => (d === 1 ? s.ups : d === -1 ? s.downs : false);
    for (let i = i0; i <= i1 && s.cloud; i++) {
      if (!o.dir[i] || !o.dir[i - 1] || o.dir[i] !== o.dir[i - 1] || !want(o.dir[i])) continue;
      const xa = tr.barIndexToX(i - 1);
      const xb = tr.barIndexToX(i);
      const up = o.dir[i] === 1;
      const grad = g.createLinearGradient(0, tr.pToY(o.fast[i]), 0, tr.pToY(o.stop[i]));
      grad.addColorStop(0, up ? 'rgba(46,204,64,0.55)' : 'rgba(239,83,80,0.55)');
      grad.addColorStop(1, up ? 'rgba(20,110,40,0.25)' : 'rgba(130,20,20,0.25)');
      g.fillStyle = grad;
      g.beginPath();
      g.moveTo(xa, tr.pToY(o.fast[i - 1]));
      g.lineTo(xb, tr.pToY(o.fast[i]));
      g.lineTo(xb, tr.pToY(o.stop[i]));
      g.lineTo(xa, tr.pToY(o.stop[i - 1]));
      g.closePath();
      g.fill();
    }
    // Edges: the stop line (bright) and the fast EMA (thin).
    for (const [arr, w] of [
      [o.stop, 2],
      [o.fast, 1],
    ] as const) {
      g.lineWidth = w;
      for (let i = i0; i <= i1 && s.lines; i++) {
        if (!o.dir[i] || o.dir[i] !== o.dir[i - 1] || !want(o.dir[i])) continue;
        g.strokeStyle = o.dir[i] === 1 ? 'rgba(80,255,120,0.95)' : 'rgba(255,90,90,0.95)';
        g.beginPath();
        g.moveTo(tr.barIndexToX(i - 1), tr.pToY(arr[i - 1]));
        g.lineTo(tr.barIndexToX(i), tr.pToY(arr[i]));
        g.stroke();
      }
    }
    const bw = Math.max(2, Math.min(6, (tr.barW ?? 6) * 0.35));
    if (s.dots) {
      for (let i = i0; i <= i1; i++) {
        if (!o.dir[i] || !want(o.dir[i])) continue;
        g.fillStyle = o.dir[i] === 1 ? '#7dff9a' : '#ff8a80';
        g.beginPath();
        g.arc(tr.barIndexToX(i), tr.pToY(o.stop[i]), bw * 0.6, 0, Math.PI * 2);
        g.fill();
      }
    }
    // Weak flips (range / against the bias): small grey dots, no label.
    if (s.weakFlips && s.flips) {
      g.fillStyle = 'rgba(180,180,180,0.7)';
      for (const i of cache.weak) {
        if (i < i0 || i > i1 || !want(o.dir[i])) continue;
        g.beginPath();
        g.arc(tr.barIndexToX(i), tr.pToY(o.stop[i]), bw * 0.7, 0, Math.PI * 2);
        g.fill();
      }
    }
    // Real signals: BUY / SELL (trend start that passed the filter) and ENTRY (pullback into the cloud).
    g.font = 'bold 10px Inter, system-ui, sans-serif';
    g.textAlign = 'center';
    for (const sg of cache.signals) {
      if (sg.i < i0 || sg.i > i1 || !want(sg.side)) continue;
      if (sg.kind === 'flip' ? !s.flips : !s.entries) continue;
      const x = tr.barIndexToX(sg.i);
      const b = series[sg.i];
      const y = sg.side === 1 ? tr.pToY(b.low) + 10 : tr.pToY(b.high) - 10;
      const col = sg.side === 1 ? '#00e676' : '#ff5252';
      if (sg.kind === 'flip') {
        g.fillStyle = '#ffb300';
        g.strokeStyle = '#fff';
        g.lineWidth = 1.5;
        g.beginPath();
        g.arc(x, y, bw + 3, 0, Math.PI * 2);
        g.fill();
        g.stroke();
      } else {
        g.fillStyle = col;
        g.beginPath();
        const k = bw + 4;
        if (sg.side === 1) {
          g.moveTo(x, y - k);
          g.lineTo(x - k, y + k * 0.6);
          g.lineTo(x + k, y + k * 0.6);
        } else {
          g.moveTo(x, y + k);
          g.lineTo(x - k, y - k * 0.6);
          g.lineTo(x + k, y - k * 0.6);
        }
        g.closePath();
        g.fill();
      }
      g.fillStyle = sg.kind === 'flip' ? '#fff' : col;
      g.textBaseline = sg.side === 1 ? 'top' : 'bottom';
      const txt = sg.kind === 'flip' ? (sg.side === 1 ? 'BUY' : 'SELL') : 'ENTRY';
      g.fillText(sg.outcome === 'win' ? `${txt} ✓` : sg.outcome === 'loss' ? `${txt} ✗` : txt, x, sg.side === 1 ? y + bw + 6 : y - bw - 6);
    }
    // Stop / target of the latest signal while it is open.
    const lastSig = cache.signals[cache.signals.length - 1];
    if (s.levels && lastSig && lastSig.outcome === 'open' && lastSig.i >= i0) {
      const x0 = tr.barIndexToX(lastSig.i);
      for (const [p, c, t] of [
        [lastSig.entry, 'rgba(255,255,255,0.8)', 'entry'],
        [lastSig.stop, '#ff5252', 'SL'],
        [lastSig.target, '#00e676', `TP ${s.targetR}R`],
      ] as const) {
        const y = tr.pToY(p);
        g.strokeStyle = c;
        g.lineWidth = 1;
        g.setLineDash([5, 3]);
        g.beginPath();
        g.moveTo(x0, y);
        g.lineTo(tr.plotRight, y);
        g.stroke();
        g.setLineDash([]);
        g.fillStyle = c;
        g.textAlign = 'right';
        g.textBaseline = 'bottom';
        g.fillText(`${t} ${p.toPrecision(6)}`, tr.plotRight - 4, y - 2);
      }
    }
    // Bias strip.
    if (s.strip) {
      const h = 6;
      for (let i = i0; i <= i1; i++) {
        const x = tr.barIndexToX(i);
        g.fillStyle = series[i].close >= o.slow[i] ? '#2962ff' : '#e53935';
        g.fillRect(x - bw / 2, bottom - h - 3, bw, h);
      }
    }
    g.restore();
  };

  // ── Panel ──
  const bodies = new Set<HTMLElement>();
  const html = () => {
    const num = (k: keyof TrendCloudParams, label: string, step: number, min: number, title: string) =>
      `<label title="${title}" style="display:flex;justify-content:space-between;gap:8px;margin:3px 0">${label}<input type="number" data-tc="${k}" value="${s[k]}" step="${step}" min="${min}" style="width:70px"></label>`;
    const o = cache?.out;
    const i = o ? o.dir.length - 1 : -1;
    const sigs = cache?.signals ?? [];
    const done = sigs.filter((x) => x.outcome === 'win' || x.outcome === 'loss' || x.outcome === 'expired');
    const wins = done.filter((x) => x.outcome === 'win').length;
    const avgR = done.length ? done.reduce((a, x) => a + x.r, 0) / done.length : 0;
    const byKind = (k: TCSignal['kind']) => {
      const d = done.filter((x) => x.kind === k);
      return d.length ? `${d.length} · ${Math.round((100 * d.filter((x) => x.outcome === 'win').length) / d.length)} % hit ${s.targetR}R · avg ${(d.reduce((a, x) => a + x.r, 0) / d.length).toFixed(2)}R` : 'none yet';
    };
    const record = done.length
      ? `<p style="margin:6px 0"><b>Tested on the loaded bars</b> (target ${s.targetR}R before the trailing stop, ${s.horizon} bars max): ${done.length} signals, <b>${Math.round((100 * wins) / done.length)} %</b> hit target, average <b style="color:${avgR >= 0 ? '#26a69a' : '#ef5350'}">${avgR >= 0 ? '+' : ''}${avgR.toFixed(2)}R</b>.<br>Trend starts: ${byKind('flip')}<br>Pullback entries: ${byKind('pullback')}<br>Range flips filtered out: ${cache?.weak.length ?? 0}</p>`
      : '<p style="margin:6px 0;color:var(--muted)">No finished signals on the loaded bars yet.</p>';
    const now = o && i >= 0 && o.dir[i] ? `Trend now: <b style="color:${o.dir[i] === 1 ? '#26a69a' : '#ef5350'}">${o.dir[i] === 1 ? 'UP' : 'DOWN'}</b> · stop ${o.stop[i].toPrecision(6)} · last flip ${o.flips.length ? `${i - o.flips[o.flips.length - 1]} bars ago` : '—'}` : 'Switch the layer on.';
    const sn = (k: keyof TCSignalParams, label: string, step: number, min: number, title: string) =>
      `<label title="${title}" style="display:flex;justify-content:space-between;gap:8px;margin:3px 0">${label}<input type="number" data-tc="${k}" value="${s[k]}" step="${step}" min="${min}" style="width:70px"></label>`;
    const ck = (k: 'bias' | 'pullbacks' | 'candle' | 'weakFlips' | 'entries' | 'levels', label: string) => `<label style="display:block;margin:3px 0"><input type="checkbox" data-tc="${k}"${s[k] ? ' checked' : ''}> ${label}</label>`;
    return `<div style="font-size:12px;line-height:1.45"><p style="margin:0 0 6px">${now}</p>${record}
<p style="margin:8px 0 2px"><b>Signal filter</b></p>
${sn('erMin', 'Min trend strength (ER 0–1)', 0.05, 0, 'Efficiency ratio at the flip: 0.3 filters most range flips; higher = fewer, cleaner signals')}
${sn('erLen', 'Trend strength length', 1, 5, 'Bars for the efficiency ratio')}
${ck('bias', 'Only with the slow-EMA bias')}
${ck('pullbacks', 'Pullback entries (dip into the cloud, close back out)')}
${ck('candle', 'Pullback entry needs a candlestick confirmation')}
${sn('maxEntries', 'Pullback entries per trend', 1, 0, '')}
${sn('targetR', 'Target (R)', 0.5, 0.5, 'Risk = distance to the trailing stop')}
${sn('horizon', 'Bars to reach the target', 5, 5, 'After this the trade counts as expired at the close')}
<p style="margin:8px 0 2px"><b>Show</b></p>${ck('entries', 'ENTRY triangles')}${ck('weakFlips', 'Range flips (grey dots)')}${ck('levels', 'Entry / SL / TP of the open signal')}
${num('atrLen', 'ATR length', 1, 2, 'Bars in the ATR')}
${num('mult', 'ATR multiple (stop distance)', 0.1, 0.5, 'Larger = fewer, later flips')}
${num('fast', 'Fast EMA (cloud edge)', 1, 2, 'The cloud is drawn between this EMA and the stop')}
${num('slow', 'Slow EMA (bias strip)', 1, 5, 'Strip blue when the close is above it, red below')}
<label title="Master switch" style="display:block;margin:3px 0"><input type="checkbox" data-tc="on"${s.on ? ' checked' : ''}> <b>Show on chart</b></label><label title="Between the fast EMA and the stop" style="display:block;margin:3px 0"><input type="checkbox" data-tc="cloud"${s.cloud ? ' checked' : ''}> Cloud fill</label><label title="The cloud edges" style="display:block;margin:3px 0"><input type="checkbox" data-tc="lines"${s.lines ? ' checked' : ''}> Stop + EMA lines</label><label title="Where the trend flips" style="display:block;margin:3px 0"><input type="checkbox" data-tc="flips"${s.flips ? ' checked' : ''}> BUY / SELL flip markers</label><label title="" style="display:block;margin:3px 0"><input type="checkbox" data-tc="ups"${s.ups ? ' checked' : ''}> Uptrend parts (green)</label><label title="" style="display:block;margin:3px 0"><input type="checkbox" data-tc="downs"${s.downs ? ' checked' : ''}> Downtrend parts (red)</label><label style="display:block;margin:3px 0"><input type="checkbox" data-tc="dots"${s.dots ? ' checked' : ''}> Stop dots</label>
<label style="display:block;margin:3px 0"><input type="checkbox" data-tc="strip"${s.strip ? ' checked' : ''}> Bias strip</label>
<p style="margin:6px 0 0;color:var(--muted)">Signals only. A flip is a close through the trailing stop; it can whipsaw in ranges.</p></div>`;
  };
  const render = () => {
    for (const b of bodies) if (!b.contains(b.ownerDocument.activeElement)) b.innerHTML = html();
  };
  const onPanelChange = (e: Event) => {
    const t = e.target as HTMLInputElement;
    const k = t.dataset?.tc;
    if (!k) return;
    if (t.type === 'checkbox') {
      (s as unknown as Record<string, boolean>)[k] = t.checked;
      if (k === 'on' && onBox) onBox.checked = t.checked;
    }
    else {
      const v = Number(t.value);
      if (!(v >= 0) || (v === 0 && k !== 'erMin' && k !== 'maxEntries')) return;
      (s as unknown as Record<string, number>)[k] = k === 'mult' || k === 'erMin' || k === 'targetR' ? v : Math.round(v);
    }
    save();
    app.dirty = true;
    t.blur();
    render();
  };
  let panelTimer: ReturnType<typeof setInterval> | undefined;
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'trend-cloud',
        title: '☁ Trend Cloud',
        build: (body: HTMLElement) => {
          bodies.add(body);
          body.addEventListener('change', onPanelChange);
          body.innerHTML = html();
          panelTimer ??= setInterval(render, 2000);
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onPanelChange);
            if (!bodies.size) {
              clearInterval(panelTimer);
              panelTimer = undefined;
            }
          };
        },
      },
    }),
  );

  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const group = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup') ?? []).find((g) => g.querySelector('.rcap')?.textContent?.trim() === 'Institutional');
  const col = group?.querySelector<HTMLElement>('.rcol2');
  let onBox: HTMLInputElement | undefined;
  if (col) {
    const lab = document.createElement('label');
    lab.title = 'Green cloud under price in an uptrend, red over price in a downtrend (fast EMA ↔ ATR trailing stop), stop dots, BUY / SELL flip markers and a bias strip';
    lab.innerHTML = `<input type="checkbox" data-tcon="1"${s.on ? ' checked' : ''}> ☁ Trend Cloud`;
    onBox = lab.querySelector('input')!;
    onBox.addEventListener('change', (e) => {
      s.on = (e.target as HTMLInputElement).checked;
      save();
      app.dirty = true;
    });
    const btn = document.createElement('button');
    btn.textContent = '☁ Trend Cloud settings';
    btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'trend-cloud' } })));
    col.append(lab, btn);
  }
  registerChartLayer('trend-cloud', {
    label: 'Trend Cloud',
    isOn: () => s.on,
    off: () => {
      s.on = false;
      save();
      if (onBox) onBox.checked = false;
      app.dirty = true;
    },
  });
  return { destroy: () => clearInterval(panelTimer) };
}
