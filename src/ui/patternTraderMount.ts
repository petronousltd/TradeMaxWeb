/**
 * Indicators → Institutional ▾ → "📐 Pattern Trader" (engine: src/indicators/patternTrader.ts).
 * Chart patterns find the opportunity, a candlestick pattern confirms the entry, the target is a fixed 1:2 or 1:3.
 * On the chart: pattern outlines with their breakout line, each trade as a position box (green = target, red = stop)
 * from entry to exit with ✓ / ✗, and the open trade's entry / SL / TP. The settings window shows the tested record per
 * pattern (hit rate with a 95 % interval vs the break-even hit rate) and switches for every pattern, candle and layer.
 * Signals only: nothing places orders.
 *
 * Usage (main.ts): mountPatternTrader({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { dirFlipped, dirTrade, drawPerfPanel, perfOf, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { ALL_CANDLES, CANDLE_LABEL, type CandleName } from '../indicators/candlePatterns';
import { ALL_PATTERNS, DEFAULT_PT, PATTERN_LABEL, patternTrader, type PatternName, type PTParams, type PTResult } from '../indicators/patternTrader';

const STORAGE_KEY = 'trademax.patternTrader.v1';
type Settings = PTParams & { on: boolean; outlines: 'all' | 'traded' | 'off'; boxes: boolean; labels: boolean; openLevels: boolean };
const DEFAULTS: Settings = { ...DEFAULT_PT, on: false, outlines: 'traded', boxes: true, labels: true, openLevels: true };

export function mountPatternTrader(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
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
  let cache: { sig: string; r: PTResult } | undefined;
  const paramsSig = () => JSON.stringify([s.stopMode, s.minHeightAtr, s.breakVol, s.strongBreak, s.swingK, s.atrLen, s.targetR, s.entry, s.maxWait, s.retestBars, s.maxRiskAtr, s.needRoom, s.trendFilter, s.trendLen, s.provenOnly, s.minN, s.horizon, s.patterns, s.candles]);

  const prev = chart.overlay;
  chart.overlay = (g, tr) => {
    prev?.(g, tr);
    const series = tr.series;
    if (!s.on || !series?.length || tr.priceBased) return;
    const last = series[series.length - 1];
    const sig = `${series.length}|${series[0].start}|${last.start}|${paramsSig()}`;
    // Only closed bars are used: the forming bar would repaint signals.
    if (cache?.sig !== sig) cache = { sig, r: patternTrader(series.slice(0, -1), s) };
    const r = cache.r;
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const i0 = Math.max(0, tr.first);
    const i1 = Math.min(series.length - 1, tr.last);
    const X = (i: number) => tr.barIndexToX(i);
    const Y = (p: number) => tr.pToY(p);
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, bottom - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';
    // Pattern outlines.
    if (s.outlines !== 'off') {
      for (const pt of r.patterns) {
        if (s.outlines === 'traded' && pt.state !== 'traded') continue;
        const a = pt.pts[0].i;
        if (pt.end < i0 || a > i1) continue;
        const col = pt.dir === 1 ? '38,166,154' : pt.dir === -1 ? '239,83,80' : '255,193,7';
        const alpha = pt.state === 'traded' ? 0.95 : 0.45;
        g.strokeStyle = `rgba(${col},${alpha})`;
        g.lineWidth = pt.state === 'traded' ? 1.8 : 1;
        g.beginPath();
        pt.pts.forEach((q, k) => (k ? g.lineTo(X(q.i), Y(q.p)) : g.moveTo(X(q.i), Y(q.p))));
        g.stroke();
        g.setLineDash([5, 4]);
        for (const L of [pt.up, pt.dn]) {
          if (!L) continue;
          g.beginPath();
          g.moveTo(X(a), Y(L(a)));
          g.lineTo(X(pt.end), Y(L(pt.end)));
          g.stroke();
        }
        g.setLineDash([]);
        if (s.labels) {
          // Label above the highest outline point for tops / shorts, below the lowest for bottoms / longs.
          const ext = pt.dir === 1 ? pt.pts.reduce((m, q) => (q.p < m.p ? q : m)) : pt.pts.reduce((m, q) => (q.p > m.p ? q : m));
          g.fillStyle = `rgba(${col},${alpha})`;
          g.textAlign = 'center';
          g.textBaseline = pt.dir === 1 ? 'top' : 'bottom';
          g.fillText(PATTERN_LABEL[pt.name], X(ext.i), Y(ext.p) + (pt.dir === 1 ? 6 : -6));
        }
      }
    }
    // Trades: position boxes from entry to exit.
    for (const t of r.trades) {
      if (t.exitAt < i0 || t.i > i1) continue;
      const xa = X(t.i);
      const xb = t.outcome === 'open' ? tr.plotRight : X(t.exitAt);
      const w = Math.max(4, xb - xa);
      if (s.boxes && !dirFlipped('pattern-trader')) {
        g.fillStyle = 'rgba(38,166,154,0.18)';
        g.fillRect(xa, Math.min(Y(t.entry), Y(t.target)), w, Math.abs(Y(t.target) - Y(t.entry)));
        g.fillStyle = 'rgba(239,83,80,0.18)';
        g.fillRect(xa, Math.min(Y(t.entry), Y(t.stop)), w, Math.abs(Y(t.stop) - Y(t.entry)));
        g.strokeStyle = 'rgba(255,255,255,0.6)';
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(xa, Y(t.entry));
        g.lineTo(xa + w, Y(t.entry));
        g.stroke();
      }
      const b = series[t.i];
      const y = t.side === 1 ? Y(b.low) + 12 : Y(b.high) - 12;
      g.fillStyle = t.side === 1 ? '#00e676' : '#ff5252';
      g.beginPath();
      if (t.side === 1) {
        g.moveTo(xa, y - 7);
        g.lineTo(xa - 6, y + 4);
        g.lineTo(xa + 6, y + 4);
      } else {
        g.moveTo(xa, y + 7);
        g.lineTo(xa - 6, y - 4);
        g.lineTo(xa + 6, y - 4);
      }
      g.closePath();
      g.fill();
      if (s.labels) {
        g.textAlign = 'center';
        g.textBaseline = t.side === 1 ? 'top' : 'bottom';
        g.fillText(`${t.side === 1 ? 'BUY' : 'SELL'} · ${CANDLE_LABEL[t.candle][t.side === 1 ? 0 : 1]}`, xa, t.side === 1 ? y + 6 : y - 6);
      }
      if ((t.outcome === 'win' || t.outcome === 'loss') && !dirFlipped('pattern-trader')) {
        g.fillStyle = t.outcome === 'win' ? '#00e676' : '#ff5252';
        g.font = 'bold 12px Inter, system-ui, sans-serif';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        const yy = Y(t.outcome === 'win' ? t.target : t.stop);
        const up = (t.outcome === 'win') === (t.side === 1);
        g.fillText(t.outcome === 'win' ? `✓ +${s.targetR}R` : '✗ −1R', X(t.exitAt), yy + (up ? -10 : 10));
        g.font = '10px Inter, system-ui, sans-serif';
      }
    }
    // Open trade levels.
    const open = r.trades.find((t) => t.outcome === 'open');
    if (s.openLevels && open && !dirFlipped('pattern-trader')) {
      for (const [p, c, t] of [
        [open.entry, 'rgba(255,255,255,0.85)', 'Entry'],
        [open.stop, '#ff5252', 'SL'],
        [open.target, '#00e676', `TP 1:${s.targetR}`],
      ] as const) {
        g.strokeStyle = c;
        g.setLineDash([6, 3]);
        g.beginPath();
        g.moveTo(X(open.i), Y(p));
        g.lineTo(tr.plotRight, Y(p));
        g.stroke();
        g.setLineDash([]);
        g.fillStyle = c;
        g.textAlign = 'right';
        g.textBaseline = 'bottom';
        g.fillText(`${t} ${p.toPrecision(6)}`, tr.plotRight - 4, Y(p) - 2);
      }
    }
    g.restore();
    drawPerfPanel(g, tr, 'pattern-trader', 'PATTERN TRADER', perfOf(r, () => r.trades.filter((x) => x.outcome !== 'open').map((x) => ({ dir: x.side, r: x.r }))), {
      dir: { bars: series, t: series, trades: () => r.trades.map((x) => dirTrade(x.side, x.i, x.entry, x.stop, x.target, x.outcome === 'open' ? undefined : x.exitAt, x.outcome === 'expired')) },
      visible: () => s.on,
    });
  };

  // ── Settings window ──
  const bodies = new Set<HTMLElement>();
  const pc = (x: number) => `${Math.round(x * 100)} %`;
  const html = () => {
    const r = cache?.r;
    const all = r?.stats.find((x) => x.name === 'all');
    const be = 1 / (1 + s.targetR);
    const verdict = !all || !all.n
      ? 'No finished trades on the loaded bars yet (load more history or loosen the filters).'
      : all.lo > be
        ? `<b style="color:#26a69a">Edge on this history:</b> even the low end of the 95 % interval (${pc(all.lo)}) beats break-even (${pc(be)}).`
        : all.hi < be
          ? `<b style="color:#ef5350">Losing on this history:</b> even the high end of the interval (${pc(all.hi)}) is under break-even (${pc(be)}).`
          : `<b style="color:#ffb300">Not proven yet:</b> break-even (${pc(be)}) is inside the 95 % interval ${pc(all.lo)}–${pc(all.hi)}; more trades are needed to tell.`;
    const rows = (r?.stats ?? [])
      .map(
        (x) =>
          `<tr><td>${x.name === 'all' ? '<b>All patterns</b>' : PATTERN_LABEL[x.name]}</td><td style="text-align:center">${x.n}</td><td style="text-align:center;color:${x.hit >= be ? '#26a69a' : '#ef5350'}">${pc(x.hit)}</td><td style="text-align:center">${pc(x.lo)}–${pc(x.hi)}</td><td style="text-align:center;color:${x.avgR >= 0 ? '#26a69a' : '#ef5350'}">${x.avgR >= 0 ? '+' : ''}${x.avgR.toFixed(2)}R</td></tr>`,
      )
      .join('');
    const open = r?.trades.find((t) => t.outcome === 'open');
    const num = (k: keyof PTParams, label: string, step: number, min: number, title: string) =>
      `<label title="${title}" style="display:flex;justify-content:space-between;gap:8px;margin:3px 0">${label}<input type="number" data-pt="${k}" value="${s[k] as number}" step="${step}" min="${min}" style="width:70px"></label>`;
    const ck = (k: 'strongBreak' | 'trendFilter' | 'needRoom' | 'provenOnly' | 'boxes' | 'labels' | 'openLevels' | 'on', label: string, title = '') => `<label title="${title}" style="display:block;margin:3px 0"><input type="checkbox" data-pt="${k}"${s[k] ? ' checked' : ''}> ${label}</label>`;
    const pats = ALL_PATTERNS.map((p) => `<label style="display:inline-block;width:49%;margin:1px 0"><input type="checkbox" data-ptp="${p}"${s.patterns.includes(p) ? ' checked' : ''}> ${PATTERN_LABEL[p]}</label>`).join('');
    const cds = ALL_CANDLES.map((c) => `<label style="display:inline-block;width:49%;margin:1px 0"><input type="checkbox" data-ptc="${c}"${s.candles.includes(c) ? ' checked' : ''}> ${CANDLE_LABEL[c][0]} / ${CANDLE_LABEL[c][1].split(' ').slice(-1)[0]}</label>`).join('');
    const opt = (k: 'targetR' | 'entry' | 'outlines' | 'stopMode', label: string, items: Array<[string, string]>) =>
      `<label style="display:flex;justify-content:space-between;margin:3px 0">${label}<select data-pt="${k}">${items.map(([v, t]) => `<option value="${v}"${String(s[k]) === v ? ' selected' : ''}>${t}</option>`).join('')}</select></label>`;
    return `<div style="font-size:12px;line-height:1.45">
${ck('on', '<b>Show on chart</b>')}
<p style="margin:4px 0">${open ? `Open: <b style="color:${open.side === 1 ? '#26a69a' : '#ef5350'}">${open.side === 1 ? 'BUY' : 'SELL'}</b> ${PATTERN_LABEL[open.pattern]} + ${CANDLE_LABEL[open.candle][open.side === 1 ? 0 : 1]} · entry ${open.entry.toPrecision(6)} · SL ${open.stop.toPrecision(6)} · TP ${open.target.toPrecision(6)}` : 'No open trade.'}</p>
<p style="margin:4px 0">${verdict}</p>
${rows ? `<table style="width:100%;border-collapse:collapse;margin:4px 0"><thead><tr><th style="text-align:left">Pattern</th><th>Trades</th><th>Hit 1:${s.targetR}</th><th>95 % interval</th><th>Avg</th></tr></thead><tbody>${rows}</tbody></table>` : ''}
<p style="margin:2px 0;color:var(--muted)">Scored on the loaded closed bars, each trade only on the bars after it, one trade at a time. Break-even hit rate at 1:${s.targetR} = ${pc(be)}. Past results do not guarantee future ones.</p>
<p style="margin:8px 0 2px"><b>Trade</b></p>
${opt('targetR', 'Reward : risk', [['2', '1 : 2'], ['3', '1 : 3'], ['1.5', '1 : 1.5']])}
${opt('stopMode', 'Stop', [['structure', 'Beyond the broken line (wider, safer)'], ['candle', 'Beyond the candle (tighter)']])}
${num('minHeightAtr', 'Min pattern height (ATR)', 0.5, 0.5, 'Smaller patterns are ignored')}
${num('breakVol', 'Breakout volume ≥ × average (0 = off)', 0.1, 0, 'Needs volume data')}
${ck('strongBreak', 'Firm breakout (body ≥ 50 %, close 0.1 ATR past the line)')}
${opt('entry', 'Entry', [['both', 'Breakout or retest'], ['breakout', 'Breakout candle only'], ['retest', 'Retest only']])}
${ck('trendFilter', 'Trend filter (EMA) for continuation / two-way patterns')}
${num('trendLen', 'Trend EMA length', 1, 5, '')}
${ck('needRoom', 'Measured move must reach the target', 'Skips trades whose pattern height is too small for the R target')}
${ck('provenOnly', 'Only patterns with a positive record so far (walk-forward)', 'A pattern is traded only after its own earlier trades average > 0R')}
${num('minN', 'Trades before a pattern counts as proven', 1, 1, '')}
${num('maxRiskAtr', 'Max stop distance (ATR)', 0.25, 0.5, 'Wider candles are skipped')}
${num('maxWait', 'Bars to wait for the breakout', 1, 3, '')}
${num('retestBars', 'Bars to wait for the retest', 1, 1, '')}
${num('swingK', 'Swing strength (bars each side)', 1, 2, 'Larger = bigger, fewer patterns')}
${num('horizon', 'Bars allowed to reach the target', 5, 10, 'Then the trade counts as expired at the close')}
<p style="margin:8px 0 2px"><b>Chart patterns</b></p>${pats}
<p style="margin:8px 0 2px"><b>Candle confirmations</b></p>${cds}
<p style="margin:8px 0 2px"><b>Show</b></p>
${opt('outlines', 'Pattern outlines', [['traded', 'Traded only'], ['all', 'All detected'], ['off', 'Off']])}
${ck('boxes', 'Position boxes (target / stop)')}${ck('labels', 'Labels')}${ck('openLevels', 'Entry / SL / TP of the open trade')}
${perfPanelSettingsHtml('pattern-trader')}</div>`;
  };
  const render = () => {
    for (const b of bodies) if (!b.contains(b.ownerDocument.activeElement)) b.innerHTML = html();
  };
  let onBox: HTMLInputElement | undefined;
  const onPanel = (e: Event) => {
    const t = e.target as HTMLInputElement;
    const pk = t.dataset?.ptp as PatternName | undefined;
    const cn = t.dataset?.ptc as CandleName | undefined;
    const k = t.dataset?.pt;
    if (pk) s.patterns = t.checked ? [...new Set([...s.patterns, pk])] : s.patterns.filter((x) => x !== pk);
    else if (cn) s.candles = t.checked ? [...new Set([...s.candles, cn])] : s.candles.filter((x) => x !== cn);
    else if (!k) return;
    else if (t.type === 'checkbox') {
      (s as unknown as Record<string, boolean>)[k] = t.checked;
      if (k === 'on' && onBox) onBox.checked = t.checked;
    } else if (k === 'entry' || k === 'outlines' || k === 'stopMode') (s as unknown as Record<string, string>)[k] = t.value;
    else {
      const v = Number(t.value);
      if (!(v >= 0) || (v === 0 && k !== 'breakVol')) return;
      (s as unknown as Record<string, number>)[k] = k === 'targetR' || k === 'maxRiskAtr' || k === 'minHeightAtr' || k === 'breakVol' ? v : Math.round(v);
    }
    save();
    app.dirty = true;
    t.blur();
    setTimeout(render, 300);
  };
  let panelTimer: ReturnType<typeof setInterval> | undefined;
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'pattern-trader',
        title: '📐 Pattern Trader',
        build: (body: HTMLElement) => {
          bodies.add(body);
          body.addEventListener('change', onPanel);
          body.innerHTML = html();
          panelTimer ??= setInterval(render, 3000);
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onPanel);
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
  if (col) {
    const lab = document.createElement('label');
    lab.title = 'Chart patterns find the trade, a candlestick pattern confirms the entry, 1:2 or 1:3 target, with the tested record per pattern';
    lab.innerHTML = `<input type="checkbox" data-pton="1"${s.on ? ' checked' : ''}> 📐 Pattern Trader`;
    onBox = lab.querySelector('input')!;
    onBox.addEventListener('change', (e) => {
      s.on = (e.target as HTMLInputElement).checked;
      save();
      app.dirty = true;
    });
    const btn = document.createElement('button');
    btn.textContent = '📐 Pattern Trader settings';
    btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'pattern-trader' } })));
    col.append(lab, btn);
  }
  registerPerfPanel('pattern-trader', { label: 'Pattern Trader', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  registerChartLayer('pattern-trader', {
    label: 'Pattern Trader',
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
