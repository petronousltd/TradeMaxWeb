/**
 * Indicators → Models → "🎯 Reversal Radar": extreme points, confirmed reversals and points of interest (POI) on the
 * chart, from the Stats statistics (z-score, VWAP ± 2σ, Hurst, daily σ, session levels) and the Pro platforms
 * oscillators (WaveTrend, DeMarker, Laguerre RSI, Inverse Fisher RSI, Williams VIX Fix, Z-Score) plus order-flow
 * delta. Also opened from Stats → Functions → Radar. Detection: src/indicators/reversalRadar.ts. Signals only.
 *
 * Usage (main.ts): mountReversalRadar({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { RADAR_DEFAULTS, runRadar, type RadarOptions, type RadarResult, type RrBar } from '../indicators/reversalRadar';
import { liveSignals, type LiveSignalState, RECENT_BARS, signalLine } from '../notify/rules';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { panelPos } from './panelDrag';

const STORAGE_KEY = 'trademax.reversalRadar.v1';
const MAX_BARS = 5000;

interface Settings {
  on: boolean;
  extremes: boolean;
  reversals: boolean;
  pois: boolean;
  card: boolean;
  alerts: boolean;
  minExtreme: number;
  piv: number;
  win: number;
  maxPois: number;
  minGrade: number;
}
const DEFAULTS: Settings = { on: false, extremes: true, reversals: true, pois: true, card: true, alerts: true, minExtreme: RADAR_DEFAULTS.minExtreme, piv: RADAR_DEFAULTS.piv, win: RADAR_DEFAULTS.win, maxPois: 8, minGrade: 0 };
const NUMS: Record<'minExtreme' | 'piv' | 'win' | 'maxPois' | 'minGrade', [number, number, number, string, string]> = {
  minExtreme: [20, 100, 5, 'Extreme score to mark', 'Share of the Stats / Pro votes (0–100) a swing needs to be an extreme point'],
  piv: [1, 10, 1, 'Swing strength (bars)', 'Bars each side of a swing high / low (it is confirmed this many bars later)'],
  win: [1, 50, 1, 'Reversal window (bars)', 'Bars after the extreme to wait for the reversal close'],
  maxPois: [0, 30, 1, 'Points of interest shown', 'The strongest zones nearest to price'],
  minGrade: [0, 100, 5, 'Hide reversals below grade', 'Grade 0–100 (A ≥ 70, B ≥ 50)'],
};

export function mountReversalRadar(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
  const { app, chart } = ctx;
  let s: Settings = { ...DEFAULTS };
  try {
    s = { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<Settings>) };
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
  const opts = (): Partial<RadarOptions> => ({ minExtreme: s.minExtreme, piv: s.piv, win: s.win });
  const sym = () => app.feed?.symbol ?? '';
  const sigState: LiveSignalState = {};
  const fmtP = (p: number) => {
    const a = Math.abs(p);
    return p.toFixed(a >= 1000 ? 1 : a >= 10 ? 2 : a >= 1 ? 4 : 6);
  };

  type Calc = { key: string; bars: RrBar[]; r: RadarResult };
  let cache: Calc | undefined;
  const latest = (): Calc | undefined => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    const closed = all.slice(Math.max(0, all.length - 1 - MAX_BARS), -1);
    if (closed.length < 60) return undefined;
    const last = closed[closed.length - 1];
    const key = `${JSON.stringify(opts())}|${closed.length}|${closed[0].start}|${last.start}|${last.close}`;
    if (cache?.key !== key) {
      const bars: RrBar[] = closed.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, delta: b.delta }));
      const r = runRadar(bars, opts());
      cache = { key, bars, r };
      if (s.alerts) {
        const items = r.reversals
          .filter((x) => x.i >= bars.length - RECENT_BARS && x.grade >= s.minGrade)
          .map((x) => ({ key: `${x.t}|${x.dir}`, text: signalLine(`Reversal ${x.letter}`, sym(), x.dir, x.price, x.stop, x.t1, `extreme ${x.extreme.side} ${x.extreme.score}/100${x.extreme.divergence ? ', divergence' : ''}`) }));
        liveSignals(sigState, items, !app.replaying && app.status?.state === 'live', (text) => app.pushEvent({ ts: Date.now(), level: 'signal', text }));
      }
    }
    return cache;
  };

  const topPois = (c: Calc) => {
    const px = c.bars[c.bars.length - 1].c;
    return [...c.r.pois]
      .sort((a, b) => b.score / (1 + Math.abs(b.mid - px) / px * 50) - a.score / (1 + Math.abs(a.mid - px) / px * 50))
      .slice(0, s.maxPois);
  };

  // ── Chart ──
  const prev = chart.overlay;
  chart.overlay = (g, tr) => {
    prev?.(g, tr);
    if (!s.on || tr.priceBased) return;
    const c = latest();
    if (!c) return;
    const top = tr.priceTop ?? 0;
    const bottom = tr.priceBottom;
    const right = tr.plotRight;
    const tf = app.cfg.timeframeMs || 60_000;
    g.save();
    g.beginPath();
    g.rect(0, top, right, bottom - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';
    // POIs: bands across the chart with their tags at the right.
    if (s.pois) {
      for (const z of topPois(c)) {
        const y0 = tr.pToY(z.hi);
        const y1 = tr.pToY(z.lo);
        if (y1 < top || y0 > bottom) continue;
        const strong = z.score >= 3;
        g.fillStyle = z.side === 'above' ? `rgba(239,83,80,${strong ? 0.16 : 0.08})` : `rgba(38,166,154,${strong ? 0.16 : 0.08})`;
        g.fillRect(0, y0, right, Math.max(2, y1 - y0));
        g.fillStyle = z.side === 'above' ? '#ef9a9a' : '#80cbc4';
        g.textAlign = 'right';
        g.textBaseline = 'middle';
        g.fillText(`POI ${z.score.toFixed(1)} · ${z.tags.join(' · ')}`, right - 70, (y0 + y1) / 2);
      }
    }
    const t0 = tr.xToTs(0);
    const t1 = tr.xToTs(right);
    if (s.extremes) {
      for (const e of c.r.extremes) {
        if (e.t < t0 - tf || e.t > t1) continue;
        const x = tr.tsToX(e.t + tf / 2);
        const hi = e.side === 'high';
        const y = tr.pToY(e.price) + (hi ? -12 : 12);
        const r = 3 + (e.score / 100) * 4;
        g.fillStyle = hi ? 'rgba(255,82,82,0.9)' : 'rgba(0,230,118,0.9)';
        g.beginPath();
        g.arc(x, y, r, 0, Math.PI * 2);
        g.fill();
        if (e.brokenI === undefined) {
          g.strokeStyle = '#fff';
          g.lineWidth = 1;
          g.stroke();
        }
        g.fillStyle = hi ? '#ff8a80' : '#69f0ae';
        g.textAlign = 'center';
        g.textBaseline = hi ? 'bottom' : 'top';
        g.fillText(`${e.score}${e.divergence ? ' div' : ''}`, x, y + (hi ? -r - 1 : r + 1));
      }
    }
    if (s.reversals) {
      for (const v of c.r.reversals) {
        if (v.grade < s.minGrade || v.t < t0 - tf || v.t > t1) continue;
        const x = tr.tsToX(v.t + tf / 2);
        const bar = c.bars[v.i];
        const up = v.dir === 1;
        const y = tr.pToY(up ? bar.l : bar.h) + (up ? 8 : -8);
        const col = up ? '#00e676' : '#ff1744';
        g.fillStyle = col;
        g.beginPath();
        g.moveTo(x, y);
        g.lineTo(x - 7, y + (up ? 12 : -12));
        g.lineTo(x + 7, y + (up ? 12 : -12));
        g.closePath();
        g.fill();
        g.font = 'bold 10px Inter, system-ui, sans-serif';
        g.textAlign = 'center';
        g.textBaseline = up ? 'top' : 'bottom';
        g.fillText(`${v.letter} ${up ? 'REV ↑' : 'REV ↓'}`, x, y + (up ? 14 : -14));
        g.font = '10px Inter, system-ui, sans-serif';
        // Stop and first target for the latest reversals (short ticks to the right).
        const len = 60;
        for (const [p, cl] of [
          [v.stop, 'rgba(255,82,82,0.8)'],
          [v.t1, 'rgba(105,240,174,0.8)'],
        ] as const) {
          const yy = Math.round(tr.pToY(p)) + 0.5;
          g.strokeStyle = cl;
          g.setLineDash([3, 2]);
          g.beginPath();
          g.moveTo(x, yy);
          g.lineTo(Math.min(right, x + len), yy);
          g.stroke();
        }
        g.setLineDash([]);
      }
    }
    g.restore();
    if (!s.card) return;
    const n = c.bars.length;
    const sc = c.r.score[n - 1];
    const px = c.bars[n - 1].c;
    const lines: string[] = [];
    const side = sc > 0 ? 'stretched UP' : sc < 0 ? 'stretched DOWN' : 'neutral';
    const voted = c.r.lastVotes.filter((v) => (sc > 0 ? v.vote > 0 : sc < 0 ? v.vote < 0 : false)).map((v) => v.name.replace(/ \(Stats\)/, ''));
    lines.push(`🎯 Extreme score ${sc > 0 ? '+' : ''}${sc} · ${side}${voted.length ? ` (${voted.slice(0, 3).join(', ')}${voted.length > 3 ? '…' : ''})` : ''}`);
    const above = c.r.pois.filter((z) => z.side === 'above').sort((a, b) => a.mid - b.mid)[0];
    const below = c.r.pois.filter((z) => z.side === 'below').sort((a, b) => b.mid - a.mid)[0];
    const pct = (p: number) => `${(((p - px) / px) * 100).toFixed(2)}%`;
    lines.push(`POI above ${above ? `${fmtP(above.mid)} (${pct(above.mid)}, ${above.tags[0]})` : '—'} · below ${below ? `${fmtP(below.mid)} (${pct(below.mid)}, ${below.tags[0]})` : '—'}`);
    const lr = c.r.reversals[c.r.reversals.length - 1];
    const H = c.r.hurst[n - 1];
    lines.push(`${lr ? `Last reversal ${lr.letter} ${lr.dir === 1 ? '↑' : '↓'} ${n - 1 - lr.i} bars ago @ ${fmtP(lr.price)}` : 'No reversal yet'} · Hurst ${Number.isFinite(H) ? H.toFixed(2) : '—'} ${Number.isFinite(H) ? (H < 0.5 ? '(reverting)' : '(trending)') : ''}`);
    g.save();
    g.font = '11px Inter, system-ui, sans-serif';
    const wCard = Math.max(...lines.map((l) => g.measureText(l).width)) + 14;
    const hCard = lines.length * 15 + 8;
    const { x: xC, y: yC } = panelPos('reversalRadarMount:card', Math.max(8, right - wCard - 8), top + 30, wCard, hCard);
    g.fillStyle = 'rgba(12,16,24,0.85)';
    g.fillRect(xC, yC, wCard, hCard);
    g.strokeStyle = 'rgba(255,202,40,0.6)';
    g.strokeRect(xC + 0.5, yC + 0.5, wCard - 1, hCard - 1);
    g.fillStyle = '#fff8e1';
    g.textAlign = 'left';
    g.textBaseline = 'top';
    lines.forEach((l, k) => g.fillText(l, xC + 7, yC + 5 + k * 15));
    g.restore();
  };

  // ── Settings window ──
  const bodies = new Set<HTMLElement>();
  const esc = (x: string) => x.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
  const fmtT = (t: number) => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const html = () => {
    const c = latest();
    const chk = (k: keyof Settings, label: string, tip = '') => `<label title="${esc(tip)}" style="display:block;margin:3px 0"><input type="checkbox" data-rr="${k}"${s[k] ? ' checked' : ''}> ${label}</label>`;
    const num = (k: keyof typeof NUMS) => {
      const [lo, hi, step, label, tip] = NUMS[k];
      return `<label title="${esc(tip)}" style="display:flex;justify-content:space-between;gap:8px;margin:3px 0">${label}<input type="number" data-rr="${k}" value="${s[k]}" min="${lo}" max="${hi}" step="${step}" style="width:70px"></label>`;
    };
    let body = '<p style="margin:6px 0">Start a feed to run the radar.</p>';
    if (c) {
      const n = c.bars.length;
      const votes = c.r.lastVotes.map((v) => `<span style="color:${v.vote > 0 ? '#ef9a9a' : v.vote < 0 ? '#80cbc4' : 'var(--muted)'}">${esc(v.name)} ${v.vote > 0 ? '▲' : v.vote < 0 ? '▼' : '·'}</span>`).join(' · ');
      const revs = c.r.reversals
        .slice(-8)
        .reverse()
        .map((v) => `<tr title="${esc(v.why.join(' · '))}"><td>${fmtT(v.t)}</td><td style="color:${v.dir === 1 ? '#69f0ae' : '#ff8a80'}">${v.dir === 1 ? 'BUY ↑' : 'SELL ↓'}</td><td>${v.letter} ${v.grade}</td><td>${fmtP(v.price)}</td><td>${fmtP(v.stop)}</td><td>${fmtP(v.t1)}</td></tr>`)
        .join('');
      const px = c.bars[n - 1].c;
      const pois = topPois(c)
        .sort((a, b) => b.mid - a.mid)
        .map((z) => `<tr><td style="color:${z.side === 'above' ? '#ef9a9a' : '#80cbc4'}">${fmtP(z.mid)}</td><td>${(((z.mid - px) / px) * 100).toFixed(2)}%</td><td>${z.score.toFixed(1)}</td><td>${esc(z.tags.join(', '))}</td></tr>`)
        .join('');
      body = `<p style="margin:6px 0">Extreme score now <b>${c.r.score[n - 1]}</b> · ${c.r.extremes.length} extreme points, ${c.r.reversals.length} reversals in the last ${n} bars.<br>${votes}</p>
<b>Points of interest</b><table style="width:100%;border-collapse:collapse;font-size:11px"><thead><tr style="text-align:left;color:var(--muted)"><th>Price</th><th>From here</th><th>Score</th><th>What meets there</th></tr></thead><tbody>${pois || '<tr><td colspan="4">None</td></tr>'}</tbody></table>
<b>Recent reversals</b> <span style="color:var(--muted)">(hover a row for the reasons)</span><table style="width:100%;border-collapse:collapse;font-size:11px"><thead><tr style="text-align:left;color:var(--muted)"><th>Time</th><th>Side</th><th>Grade</th><th>Entry</th><th>Stop</th><th>Target</th></tr></thead><tbody>${revs || '<tr><td colspan="6">None yet</td></tr>'}</tbody></table>`;
    }
    return `<div style="font-size:12px;line-height:1.45">
${chk('on', '<b>Show on chart</b>')}
${body}
<div style="display:grid;grid-template-columns:1fr 1fr;gap:0 12px;margin-top:6px">
${chk('extremes', 'Extreme points ●', 'Swing highs / lows with a high extreme score (white ring = still unbroken)')}${chk('reversals', 'Reversals ▲▼', 'Close back through the extreme candle with WaveTrend turning; graded A / B / C')}
${chk('pois', 'Points of interest', 'Unbroken extremes, previous session high / low / POC / VAH / VAL, VWAP ± 2σ and the daily ± 1σ / 2σ range')}${chk('card', 'Radar card', 'Extreme score now, nearest POIs and the last reversal (top-right)')}
${chk('alerts', 'Alerts', 'New reversals go to the event list (and Telegram / WhatsApp rules) while live')}
</div>
${num('minExtreme')}${num('piv')}${num('win')}${num('maxPois')}${num('minGrade')}
<p style="margin:6px 0 0;color:var(--muted)">Votes: Stats — z-score ±2, VWAP ±2σ · Pro platforms — WaveTrend ±60, DeMarker 0.7/0.3, Laguerre RSI 0.8/0.2, Inverse Fisher RSI ±0.5, Williams VIX Fix spike · Flow — delta against a new high / low. Grade adds divergence and the Stats regime (Hurst &lt; 0.5 helps, efficiency &gt; 0.5 = strong trend hurts). No tool can promise a reversal: treat grades as odds, not certainty. Signals only.</p></div>`;
  };
  const render = () => {
    for (const b of bodies) if (!b.contains(b.ownerDocument.activeElement)) b.innerHTML = html();
  };
  const onPanel = (e: Event) => {
    const t = e.target as HTMLInputElement;
    const k = t.dataset?.rr as keyof Settings | undefined;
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
        key: 'reversal-radar',
        title: '🎯 Reversal Radar',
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
    lab.title = 'Extreme points, confirmed reversals and points of interest from the Stats statistics and the Pro platforms oscillators';
    lab.innerHTML = `<input type="checkbox"${s.on ? ' checked' : ''}> 🎯 Reversal Radar`;
    onBox = lab.querySelector('input')!;
    onBox.addEventListener('change', (e) => {
      s.on = (e.target as HTMLInputElement).checked;
      save();
      app.dirty = true;
      render();
    });
    const btn = document.createElement('button');
    btn.textContent = '🎯 Radar settings';
    btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'reversal-radar' } })));
    col.append(lab, btn);
  }
  registerChartLayer('reversal-radar', {
    label: 'Reversal Radar',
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
