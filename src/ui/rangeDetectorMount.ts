/**
 * Indicators → Models → "📦 Range Detector": draws every trading range on the chart with its START and END point,
 * the box (high / middle / low), the top and bottom edge zones, range-fade and sweep markers, the breakout at the
 * end point, and the Icebergs & Stops confluence (stops absorbed at an edge). A card shows the running range with
 * the statistics behind it (ADX, efficiency ratio, Choppiness, VHF votes; Hurst, ADF and half-life from the Stats
 * tab; and the Stats tab's market-state read). Also opened from Stats → Functions → Range.
 * Detection: src/indicators/rangeDetector.ts. Signals only — nothing here places an order.
 *
 * Usage (main.ts): mountRangeDetector({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { detectRanges, edgeFlow, RANGE_DEFAULTS, type EdgeFlowMark, type RangeBox, type RangeOptions, type RdBar } from '../indicators/rangeDetector';
import { liveSignals, type LiveSignalState, RECENT_BARS, signalLine } from '../notify/rules';
import { MARKET_LABEL, marketState } from '../stats/microlab';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { panelPos } from './panelDrag';

const STORAGE_KEY = 'trademax.rangeDetector.v1';
/** Bars analysed (the most recent ones). */
const MAX_BARS = 5000;

interface Settings {
  on: boolean;
  zones: boolean;
  fades: boolean;
  sweeps: boolean;
  breaks: boolean;
  flow: boolean;
  card: boolean;
  alerts: boolean;
  /** Hide ranges graded below this (0–100). */
  minQuality: number;
  minBars: number;
  minVotes: number;
  maxWidthAtr: number;
  breakAtr: number;
  /** Edge zone, % of the box height. */
  edgePct: number;
}
const DEFAULTS: Settings = {
  on: false,
  zones: true,
  fades: true,
  sweeps: true,
  breaks: true,
  flow: true,
  card: true,
  alerts: true,
  minQuality: 0,
  minBars: RANGE_DEFAULTS.minBars,
  minVotes: RANGE_DEFAULTS.minVotes,
  maxWidthAtr: RANGE_DEFAULTS.maxWidthAtr,
  breakAtr: RANGE_DEFAULTS.breakAtr,
  edgePct: RANGE_DEFAULTS.edgePct * 100,
};
const NUMS: Record<'minQuality' | 'minBars' | 'minVotes' | 'maxWidthAtr' | 'breakAtr' | 'edgePct', [number, number, number, string, string]> = {
  minBars: [5, 200, 1, 'Bars to confirm a range', 'How many bars must vote "range" (and fit in the box) before a range is confirmed'],
  minVotes: [1, 4, 1, 'Votes per bar (of 4)', 'Range votes a bar needs: ADX < 20, efficiency ratio < 0.2, Choppiness ≥ 58, VHF < 0.35'],
  maxWidthAtr: [1, 50, 0.5, 'Widest box (× ATR)', 'A box taller than this many ATRs is not a range'],
  breakAtr: [0, 5, 0.05, 'Breakout close (× ATR)', 'One close this far beyond an edge ends the range (or 2 closes in a row beyond it)'],
  edgePct: [5, 45, 1, 'Edge zone (% of box)', 'Top / bottom share of the box where fades and stop absorption count'],
  minQuality: [0, 100, 5, 'Hide below quality', 'Hide ranges graded below this (0–100)'],
};
const BOX = 'rgba(66,165,245,';
const TOP = 'rgba(239,83,80,';
const BOT = 'rgba(38,166,154,';

export function mountRangeDetector(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
  const { app, chart } = ctx;
  let s: Settings = { ...DEFAULTS };
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<Settings>;
    s = { ...DEFAULTS, ...raw };
    for (const k of Object.keys(NUMS) as Array<keyof typeof NUMS>) {
      const [lo, hi] = NUMS[k];
      const v = Number(s[k]);
      s[k] = Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : DEFAULTS[k];
    }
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
  const opts = (): Partial<RangeOptions> => ({ minBars: s.minBars, minVotes: s.minVotes, maxWidthAtr: s.maxWidthAtr, breakAtr: s.breakAtr, edgePct: s.edgePct / 100 });
  const sym = () => app.feed?.symbol ?? '';
  const sigState: LiveSignalState = {};

  // ── Detection (cached per closed bar) ──
  type Calc = { key: string; bars: RdBar[]; boxes: RangeBox[]; flow: Map<RangeBox, EdgeFlowMark[]>; flowLen: number };
  let cache: Calc | undefined;
  const latest = (): Calc | undefined => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    const closed = all.slice(Math.max(0, all.length - 1 - MAX_BARS), -1);
    if (closed.length < 40) return undefined;
    const last = closed[closed.length - 1];
    const key = `${JSON.stringify(opts())}|${closed.length}|${closed[0].start}|${last.start}|${last.close}`;
    if (cache?.key !== key) {
      const bars = closed.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
      const boxes = detectRanges(bars, opts()).boxes;
      cache = { key, bars, boxes, flow: new Map(), flowLen: -1 };
      const items = boxes.flatMap((b) =>
        b.signals.flatMap((g) => {
          if (g.i < bars.length - RECENT_BARS || g.stop === undefined) return [];
          const dir = g.kind === 'fadeLong' || g.kind === 'breakUp' ? 1 : g.kind === 'fadeShort' || g.kind === 'breakDown' ? -1 : 0;
          if (!dir) return [];
          const name = g.kind.startsWith('fade') ? 'Range fade' : 'Range breakout';
          return [{ key: `${g.t}|${g.kind}`, text: signalLine(name, sym(), dir, g.price, g.stop, g.t1, `range ${fmtP(b.lo)}–${fmtP(b.hi)}, Q${b.quality}`) }];
        }),
      );
      if (s.alerts) liveSignals(sigState, items, !app.replaying && app.status?.state === 'live', (text) => app.pushEvent({ ts: Date.now(), level: 'signal', text }));
    }
    if (cache.flowLen !== app.flowSignals.length) {
      cache.flowLen = app.flowSignals.length;
      const tf = app.cfg.timeframeMs || 60_000;
      cache.flow = new Map(cache.boxes.map((b) => [b, edgeFlow(b, app.flowSignals, s.edgePct / 100, Math.max(120_000, 2 * tf), tf)]));
    }
    return cache;
  };

  let lastLen = -1;
  const timer = setInterval(() => {
    if (s.on && s.flow && app.flowSignals.length !== lastLen) {
      lastLen = app.flowSignals.length;
      app.dirty = true;
    }
  }, 1000);

  const fmtP = (p: number) => {
    const a = Math.abs(p);
    return p.toFixed(a >= 1000 ? 1 : a >= 10 ? 2 : a >= 1 ? 4 : 6);
  };
  const fmtT = (t: number) => {
    const d = new Date(t);
    const today = new Date().toDateString() === d.toDateString();
    return `${today ? '' : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} `}${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  };
  const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : '—');

  // ── Chart ──
  const prev = chart.overlay;
  chart.overlay = (g, tr) => {
    prev?.(g, tr);
    if (!s.on || tr.priceBased) return;
    const c = latest();
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const right = tr.plotRight;
    if (!c) return;
    const tf = app.cfg.timeframeMs || 60_000;
    const t0 = tr.xToTs(0);
    const t1 = tr.xToTs(right);
    g.save();
    g.beginPath();
    g.rect(0, top, right, bottom - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';
    for (const b of c.boxes) {
      if (b.quality < s.minQuality) continue;
      const endT = b.active ? t1 : c.bars[b.endI].t + tf;
      if (endT < t0 || b.startT > t1) continue;
      const x0 = tr.tsToX(b.startT);
      const x1 = b.active ? right : tr.tsToX(endT);
      const yH = Math.round(tr.pToY(b.hi)) + 0.5;
      const yL = Math.round(tr.pToY(b.lo)) + 0.5;
      const yM = Math.round(tr.pToY(b.mid)) + 0.5;
      const w = Math.max(1, x1 - x0);
      const a = 0.05 + (b.quality / 100) * 0.07;
      g.fillStyle = `${BOX}${a})`;
      g.fillRect(x0, yH, w, yL - yH);
      if (s.zones) {
        const zh = ((yL - yH) * s.edgePct) / 100;
        g.fillStyle = `${TOP}0.10)`;
        g.fillRect(x0, yH, w, zh);
        g.fillStyle = `${BOT}0.10)`;
        g.fillRect(x0, yL - zh, w, zh);
      }
      g.lineWidth = 1;
      g.strokeStyle = `${BOX}0.85)`;
      g.beginPath();
      g.moveTo(x0, yH);
      g.lineTo(x1, yH);
      g.moveTo(x0, yL);
      g.lineTo(x1, yL);
      g.stroke();
      g.setLineDash([4, 3]);
      g.strokeStyle = `${BOX}0.6)`;
      g.beginPath();
      g.moveTo(x0, yM);
      g.lineTo(x1, yM);
      g.stroke();
      // Start / end points.
      const yTop = Math.max(top + 2, yH - 16);
      g.strokeStyle = 'rgba(255,255,255,0.55)';
      g.beginPath();
      g.moveTo(x0 + 0.5, yTop);
      g.lineTo(x0 + 0.5, yL + 6);
      if (!b.active) {
        g.moveTo(x1 + 0.5, yTop);
        g.lineTo(x1 + 0.5, yL + 6);
      }
      g.stroke();
      g.setLineDash([]);
      g.textBaseline = 'bottom';
      g.textAlign = 'left';
      g.fillStyle = '#e3f2fd';
      // Start label above the box; end label under it, so neighbouring ranges never print on top of each other.
      const long = w > 170;
      g.fillText(long ? `▶ START ${fmtT(b.startT)}` : '▶ START', x0 + 3, yH - 2);
      if (!b.active) {
        const up = b.end === 'breakUp';
        const txt = long ? `END ${fmtT(c.bars[b.endI].t)} ${up ? '↑ breakout' : '↓ breakdown'}` : `END ${up ? '↑' : '↓'}`;
        g.fillStyle = up ? '#66bb6a' : '#ef5350';
        g.textAlign = 'right';
        g.textBaseline = 'top';
        g.fillText(txt, x1 - 3, yL + 2);
      }
      // Stats label inside the box (bottom-left).
      if (w > 260 && yL - yH > 14) {
        g.textAlign = 'left';
        g.textBaseline = 'top';
        g.fillStyle = 'rgba(227,242,253,0.8)';
        const n = b.endI - b.startI + 1;
        g.fillText(`Range Q${b.quality} · ${n} bars${Number.isFinite(b.stats.hurst) ? ` · H ${f2(b.stats.hurst)}` : ''}${Number.isFinite(b.stats.adfP) ? ` · ADF p ${f2(b.stats.adfP)}` : ''}`, x0 + 3, yL + 2);
      }
      // Signals.
      const bw = Math.max(3, Math.min(8, (tr.barW ?? 6) * 0.6));
      for (const sg of b.signals) {
        const x = tr.tsToX(sg.t + tf / 2);
        if (x < -10 || x > right + 10) continue;
        if ((sg.kind === 'fadeLong' || sg.kind === 'fadeShort') && s.fades) {
          const long = sg.kind === 'fadeLong';
          const bar = c.bars[sg.i];
          const y = tr.pToY(long ? bar.l : bar.h) + (long ? 6 : -6);
          g.fillStyle = long ? '#26a69a' : '#ef5350';
          g.beginPath();
          g.moveTo(x, y);
          g.lineTo(x - bw, y + (long ? bw * 1.6 : -bw * 1.6));
          g.lineTo(x + bw, y + (long ? bw * 1.6 : -bw * 1.6));
          g.closePath();
          g.fill();
        } else if ((sg.kind === 'sweepHigh' || sg.kind === 'sweepLow') && s.sweeps) {
          const y = tr.pToY(sg.price);
          g.strokeStyle = '#ffca28';
          g.lineWidth = 1.5;
          g.beginPath();
          g.moveTo(x - 4, y - 4);
          g.lineTo(x + 4, y + 4);
          g.moveTo(x + 4, y - 4);
          g.lineTo(x - 4, y + 4);
          g.stroke();
          g.lineWidth = 1;
        } else if ((sg.kind === 'breakUp' || sg.kind === 'breakDown') && s.breaks) {
          const up = sg.kind === 'breakUp';
          const bar = c.bars[sg.i];
          const y = tr.pToY(up ? bar.l : bar.h) + (up ? 10 : -10);
          g.fillStyle = up ? '#66bb6a' : '#ef5350';
          g.textAlign = 'center';
          g.textBaseline = up ? 'top' : 'bottom';
          g.font = 'bold 13px Inter, system-ui, sans-serif';
          g.fillText(up ? '⇧' : '⇩', x, y);
          g.font = '10px Inter, system-ui, sans-serif';
          if (sg.t1 !== undefined) {
            const yt = Math.round(tr.pToY(sg.t1)) + 0.5;
            g.setLineDash([2, 3]);
            g.strokeStyle = up ? 'rgba(102,187,106,0.6)' : 'rgba(239,83,80,0.6)';
            g.beginPath();
            g.moveTo(x, yt);
            g.lineTo(Math.min(right, x + 80), yt);
            g.stroke();
            g.setLineDash([]);
            g.textAlign = 'left';
            g.textBaseline = 'middle';
            g.fillText('MM target', Math.min(right - 50, x + 82), yt);
          }
        }
      }
      if (s.flow) {
        for (const m of c.flow.get(b) ?? []) {
          const x = tr.tsToX(m.ts);
          if (x < -10 || x > right + 10) continue;
          const y = tr.pToY(m.price);
          g.fillStyle = m.absorbed ? '#ffeb3b' : 'rgba(255,112,67,0.8)';
          g.beginPath();
          g.moveTo(x, y - 5);
          g.lineTo(x + 5, y);
          g.lineTo(x, y + 5);
          g.lineTo(x - 5, y);
          g.closePath();
          g.fill();
          if (m.absorbed) {
            g.textAlign = 'left';
            g.textBaseline = m.side === 'top' ? 'bottom' : 'top';
            g.fillText('stops absorbed', x + 7, y + (m.side === 'top' ? -3 : 3));
          }
        }
      }
    }
    g.restore();
    // Card for the running range.
    const act = c.boxes.find((b) => b.active);
    if (s.card) {
      const px = c.bars[c.bars.length - 1].c;
      const lines: string[] = [];
      if (act) {
        const pos = ((px - act.lo) / (act.hi - act.lo)) * 100;
        lines.push(`📦 RANGE since ${fmtT(act.startT)} · ${c.bars.length - act.startI} bars · Q${act.quality}`);
        lines.push(`${fmtP(act.lo)} – ${fmtP(act.hi)} · price at ${pos.toFixed(0)}% ${pos <= s.edgePct ? '(bottom edge: look for longs)' : pos >= 100 - s.edgePct ? '(top edge: look for shorts)' : '(middle: no edge)'}`);
        lines.push(`votes ${act.stats.votes}/4 · H ${f2(act.stats.hurst)} · ADF p ${f2(act.stats.adfP)} · half-life ${Number.isFinite(act.stats.halfLife) ? act.stats.halfLife.toFixed(0) : '—'} bars`);
      } else {
        const lastB = c.boxes[c.boxes.length - 1];
        lines.push(`📦 No range now${lastB ? ` · last ended ${fmtT(c.bars[lastB.endI].t)} (${lastB.end === 'breakUp' ? '↑ breakout' : '↓ breakdown'})` : ''}`);
      }
      g.save();
      g.font = '11px Inter, system-ui, sans-serif';
      const wCard = Math.max(...lines.map((l) => g.measureText(l).width)) + 14;
      const hCard = lines.length * 15 + 8;
      const { x: xC, y: yC } = panelPos('rangeDetectorMount:card', 8, bottom - hCard - 8, wCard, hCard);
      g.fillStyle = 'rgba(12,16,24,0.85)';
      g.fillRect(xC, yC, wCard, hCard);
      g.strokeStyle = `${BOX}0.6)`;
      g.strokeRect(xC + 0.5, yC + 0.5, wCard - 1, hCard - 1);
      g.fillStyle = '#e3f2fd';
      g.textBaseline = 'top';
      g.textAlign = 'left';
      lines.forEach((l, k) => g.fillText(l, xC + 7, yC + 5 + k * 15));
      g.restore();
    }
  };

  // ── Settings window ──
  const bodies = new Set<HTMLElement>();
  const esc = (x: string) => x.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
  const html = () => {
    const c = latest();
    const chk = (k: keyof Settings, label: string, tip = '') => `<label title="${esc(tip)}" style="display:block;margin:3px 0"><input type="checkbox" data-rd="${k}"${s[k] ? ' checked' : ''}> ${label}</label>`;
    const num = (k: keyof typeof NUMS) => {
      const [lo, hi, step, label, tip] = NUMS[k];
      return `<label title="${esc(tip)}" style="display:flex;justify-content:space-between;gap:8px;margin:3px 0">${label}<input type="number" data-rd="${k}" value="${s[k]}" min="${lo}" max="${hi}" step="${step}" style="width:70px"></label>`;
    };
    let now = '<p style="margin:6px 0">Start a feed to detect ranges.</p>';
    let table = '';
    if (c) {
      const act = c.boxes.find((b) => b.active);
      const n = act ? c.bars.length - act.startI : 30;
      const st = marketState(c.bars.map((b) => b.c), c.bars.map((b) => b.h), c.bars.map((b) => b.l), Math.max(20, Math.min(120, n)));
      const statsRead = st ? `Stats tab market state (last ${st.n} bars): <b>${MARKET_LABEL[st.kind]}</b> — ${esc(st.why)}` : '';
      now = act
        ? `<p style="margin:6px 0"><b>Range running since ${fmtT(act.startT)}</b> (${n} bars, confirmed ${fmtT(c.bars[act.confirmI].t)}) · ${fmtP(act.lo)} – ${fmtP(act.hi)} · quality <b>${act.quality}</b>/100<br>
ADX ${act.stats.adx.toFixed(1)} · ER ${f2(act.stats.er)} · CHOP ${act.stats.chop.toFixed(1)} · VHF ${f2(act.stats.vhf)} (${act.stats.votes}/4 range votes)<br>
Hurst ${f2(act.stats.hurst)} · ADF p ${f2(act.stats.adfP)} · half-life ${Number.isFinite(act.stats.halfLife) ? act.stats.halfLife.toFixed(1) : '—'} bars · touches ${act.stats.touchesHigh} top / ${act.stats.touchesLow} bottom · ${act.stats.midCrosses} mid crosses<br>${statsRead}</p>`
        : `<p style="margin:6px 0">No range running now. ${statsRead}</p>`;
      const rows = c.boxes
        .slice(-10)
        .reverse()
        .map((b) => {
          const sigs = b.signals.filter((x) => x.kind.startsWith('fade')).length;
          const fl = (c.flow.get(b) ?? []).filter((m) => m.absorbed).length;
          return `<tr><td>${fmtT(b.startT)}</td><td>${b.active ? 'running' : fmtT(c.bars[b.endI].t)}</td><td>${b.endI - b.startI + 1}</td><td>${fmtP(b.lo)}–${fmtP(b.hi)}</td><td>${b.active ? '—' : b.end === 'breakUp' ? '↑' : '↓'}</td><td>${b.quality}</td><td>${sigs}</td><td>${fl}</td></tr>`;
        })
        .join('');
      table = `<table style="width:100%;border-collapse:collapse;font-size:11px;margin-top:6px"><thead><tr style="text-align:left;color:var(--muted)"><th>Start</th><th>End</th><th>Bars</th><th>Box</th><th>Break</th><th>Q</th><th title="Range-fade signals">Fades</th><th title="Stops absorbed by an iceberg at an edge">Abs.</th></tr></thead><tbody>${rows || '<tr><td colspan="8">No ranges in the loaded bars</td></tr>'}</tbody></table>`;
    }
    return `<div style="font-size:12px;line-height:1.45">
${chk('on', '<b>Show on chart</b>')}
${now}
<div style="display:grid;grid-template-columns:1fr 1fr;gap:0 12px">
${chk('zones', 'Edge zones', 'Shade the top (red) and bottom (green) edge zones')}${chk('fades', 'Range fades ▲▼', 'Rejection candle in an edge zone; target the middle, then the far edge')}
${chk('sweeps', 'Sweeps ✕', 'Wick through the edge, close back inside')}${chk('breaks', 'Breakouts ⇧⇩', 'The close that ends the range, with the measured-move target')}
${chk('flow', 'Stops absorbed ◆', 'Icebergs & Stops: stops run into an iceberg inside an edge zone (needs order-book depth for icebergs)')}${chk('card', 'Range card', 'The running range and its statistics at the bottom-left of the chart')}
${chk('alerts', 'Alerts', 'Fade and breakout signals go to the event list (and Telegram / WhatsApp rules) while live')}
</div>
${num('minBars')}${num('minVotes')}${num('maxWidthAtr')}${num('breakAtr')}${num('edgePct')}${num('minQuality')}
${table}
<p style="margin:6px 0 0;color:var(--muted)">A bar votes range on ADX &lt; 20, efficiency ratio &lt; 0.2, Choppiness ≥ 58 and VHF &lt; 0.35. START = first bar inside the box; END = last bar before the breakout close. Quality uses the votes, touches on both edges, mid crosses and the Stats tab's mean-reversion tests (Hurst &lt; 0.5, ADF p &lt; 0.1, short half-life). Signals only.</p></div>`;
  };
  const render = () => {
    for (const b of bodies) if (!b.contains(b.ownerDocument.activeElement)) b.innerHTML = html();
  };
  const onPanel = (e: Event) => {
    const t = e.target as HTMLInputElement;
    const k = t.dataset?.rd as keyof Settings | undefined;
    if (!k || e.type !== 'change') return;
    if (t.type === 'checkbox') {
      (s as unknown as Record<string, boolean>)[k] = t.checked;
      if (k === 'on' && onBox) onBox.checked = t.checked;
    } else if (k in NUMS) {
      const [lo, hi] = NUMS[k as keyof typeof NUMS];
      const v = Number(t.value);
      if (!Number.isFinite(v)) return;
      (s as unknown as Record<string, number>)[k] = Math.max(lo, Math.min(hi, v));
      t.blur();
    } else return;
    save();
    cache = undefined;
    app.dirty = true;
    render();
  };
  let panelTimer: ReturnType<typeof setInterval> | undefined;
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'range-detector',
        title: '📦 Range Detector',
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
  const group = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup') ?? []).find((gr) => gr.querySelector('.rcap')?.textContent?.trim() === 'Models');
  const col = group?.querySelector<HTMLElement>('.rcol2');
  let onBox: HTMLInputElement | undefined;
  if (col) {
    const lab = document.createElement('label');
    lab.title = 'Trading ranges with their start and end points, edge zones, range fades, sweeps, breakouts and stops absorbed at the edges (from ADX / ER / CHOP / VHF and the Stats tests)';
    lab.innerHTML = `<input type="checkbox"${s.on ? ' checked' : ''}> 📦 Range Detector`;
    onBox = lab.querySelector('input')!;
    onBox.addEventListener('change', (e) => {
      s.on = (e.target as HTMLInputElement).checked;
      save();
      app.dirty = true;
      render();
    });
    const btn = document.createElement('button');
    btn.textContent = '📦 Range settings';
    btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'range-detector' } })));
    col.append(lab, btn);
  }
  registerChartLayer('range-detector', {
    label: 'Range Detector',
    isOn: () => s.on,
    off: () => {
      s.on = false;
      save();
      if (onBox) onBox.checked = false;
      app.dirty = true;
    },
  });
  return {
    destroy: () => {
      clearInterval(timer);
      clearInterval(panelTimer);
    },
  };
}
