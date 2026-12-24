/**
 * Indicators → Models → "🛑 Stop Tracker Pro": estimated resting stop pools (above swing highs / equal highs /
 * the previous session high, below the lows), the pools already run (HUNT = taken then rejected, RUN = taken and
 * followed through), longs' / shorts' trailing-stop bands (Chandelier) and the nearest pool on each side in ATR and
 * daily σ. Grades use the Pro platforms tools (Relative Volume, Williams VIX Fix, Z-Score) and Stats volatility, and
 * live stop-run signals confirm. Also opened from Stats → Functions → Stops Pro.
 * The original Stops Tracker (stopsTrackerMount.ts) is separate and unchanged. Detection: src/indicators/stopTrackerPro.ts.
 * Signals only.
 *
 * Usage (main.ts): mountStopTrackerPro({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { runStopPro, STOP_PRO_DEFAULTS, type SpBar, type StopProOptions, type StopProResult } from '../indicators/stopTrackerPro';
import { liveSignals, type LiveSignalState, RECENT_BARS, signalLine } from '../notify/rules';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { panelPos } from './panelDrag';

const STORAGE_KEY = 'trademax.stopTrackerPro.v1';
const MAX_BARS = 5000;

interface Settings {
  on: boolean;
  pools: boolean;
  hits: boolean;
  trail: boolean;
  card: boolean;
  alerts: boolean;
  maxPools: number;
  minStrength: number;
  minGrade: number;
  piv: number;
  bufAtr: number;
}
const DEFAULTS: Settings = { on: false, pools: true, hits: true, trail: true, card: true, alerts: true, maxPools: 6, minStrength: 1, minGrade: 40, piv: STOP_PRO_DEFAULTS.piv, bufAtr: STOP_PRO_DEFAULTS.bufAtr };
const NUMS: Record<'maxPools' | 'minStrength' | 'minGrade' | 'piv' | 'bufAtr', [number, number, number, string, string]> = {
  maxPools: [1, 30, 1, 'Live pools per side', 'Nearest live stop pools shown above and below price'],
  minStrength: [0, 10, 0.5, 'Min pool strength', 'Hide weaker pools (1 per swing, +1 per equal touch, +1.5 session extreme, × Relative Volume)'],
  minGrade: [0, 100, 5, 'Show hits from grade', 'Hide hunts / runs graded below this (0–100)'],
  piv: [1, 10, 1, 'Swing strength (bars)', 'Bars each side of a swing high / low'],
  bufAtr: [0, 1, 0.05, 'Stops beyond swing (× ATR)', 'How far past the swing the stops are assumed to sit'],
};

export function mountStopTrackerPro(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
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
  const opts = (): Partial<StopProOptions> => ({ piv: s.piv, bufAtr: s.bufAtr });
  const sym = () => app.feed?.symbol ?? '';
  const sigState: LiveSignalState = {};
  const fmtP = (p: number) => {
    const a = Math.abs(p);
    return p.toFixed(a >= 1000 ? 1 : a >= 10 ? 2 : a >= 1 ? 4 : 6);
  };

  type Calc = { key: string; bars: SpBar[]; r: StopProResult; flowLen: number };
  let cache: Calc | undefined;
  const latest = (): Calc | undefined => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    const closed = all.slice(Math.max(0, all.length - 1 - MAX_BARS), -1);
    if (closed.length < 40) return undefined;
    const last = closed[closed.length - 1];
    const key = `${JSON.stringify(opts())}|${closed.length}|${closed[0].start}|${last.start}|${last.close}`;
    if (cache?.key !== key) {
      const bars: SpBar[] = closed.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume }));
      const r = runStopPro(bars, app.flowSignals, opts(), app.cfg.timeframeMs || 60_000);
      cache = { key, bars, r, flowLen: app.flowSignals.length };
      if (s.alerts) {
        const items = r.events
          .filter((e) => e.i >= bars.length - RECENT_BARS && e.grade >= Math.max(50, s.minGrade))
          .map((e) => {
            // Hunt of buy stops → sell (reversal down); run of buy stops → buy (breakout up). Mirror for sell stops.
            const dir: 1 | -1 = e.kind === 'hunt' ? (e.side === 'buy' ? -1 : 1) : e.side === 'buy' ? 1 : -1;
            const b = bars[e.i];
            const stop = dir === -1 ? b.h : b.l;
            return { key: `${e.t}|${e.side}|${e.kind}`, text: signalLine(`Stop ${e.kind === 'hunt' ? 'hunt' : 'run'} ${e.grade}`, sym(), dir, b.c, stop, undefined, `${e.side} stops @ ${fmtP(e.price)} (${e.pool.tags.join(' + ')})`) };
          });
        liveSignals(sigState, items, !app.replaying && app.status?.state === 'live', (text) => app.pushEvent({ ts: Date.now(), level: 'signal', text }));
      }
    }
    // New live stop-run signals: refresh only the flow confirmation of recent hits (the full pass runs per closed bar).
    if (cache.flowLen !== app.flowSignals.length) {
      cache.flowLen = app.flowSignals.length;
      const tf = app.cfg.timeframeMs || 60_000;
      const sig = app.flowSignals;
      const from = sig.length ? sig[0].ts : Infinity;
      for (const e of cache.r.events) {
        if (e.t + tf < from) continue;
        const n = sig.filter((x) => x.kind === 'stop' && x.ts >= e.t && x.ts < e.t + tf && (e.side === 'buy' ? x.v > 0 : x.v < 0)).length;
        if (!!n !== !!e.flow) {
          e.grade = Math.max(0, Math.min(100, e.grade + (n ? 15 : -15)));
          e.why = e.why.filter((w) => !w.includes('flow-confirmed'));
          if (n) e.why.splice(e.why.length - 1, 0, `${n} live stop-run signal${n > 1 ? 's' : ''} in the bar (flow-confirmed)`);
        }
        e.flow = n;
      }
    }
    return cache;
  };
  let lastLen = -1;
  const timer = setInterval(() => {
    if (s.on && app.flowSignals.length !== lastLen) {
      lastLen = app.flowSignals.length;
      app.dirty = true;
    }
  }, 1500);

  const livePools = (c: Calc) => {
    const px = c.bars[c.bars.length - 1].c;
    const live = c.r.pools.filter((p) => p.hitI === undefined && p.strength >= s.minStrength);
    const above = live.filter((p) => p.side === 'buy' && p.price >= px).sort((a, b) => a.price - b.price).slice(0, s.maxPools);
    const below = live.filter((p) => p.side === 'sell' && p.price <= px).sort((a, b) => b.price - a.price).slice(0, s.maxPools);
    return [...above, ...below];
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
    const t0 = tr.xToTs(0);
    const t1 = tr.xToTs(right);
    g.save();
    g.beginPath();
    g.rect(0, top, right, bottom - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';
    // Trailing-stop bands (Chandelier): longs' stops in an uptrend, shorts' in a downtrend.
    if (s.trail) {
      const i0 = Math.max(0, c.bars.findIndex((b) => b.t >= t0) - 1);
      for (const [arr, want, col] of [
        [c.r.longStops, 1, 'rgba(38,166,154,0.75)'],
        [c.r.shortStops, -1, 'rgba(239,83,80,0.75)'],
      ] as const) {
        g.strokeStyle = col;
        g.setLineDash([2, 3]);
        g.lineWidth = 1.2;
        g.beginPath();
        let pen = false;
        for (let i = i0; i < c.bars.length; i++) {
          if (c.bars[i].t > t1) break;
          const v = arr[i];
          if (c.r.trendDir[i] !== want || !Number.isFinite(v)) {
            pen = false;
            continue;
          }
          const x = tr.tsToX(c.bars[i].t + tf / 2);
          const y = tr.pToY(v);
          if (pen) g.lineTo(x, y);
          else g.moveTo(x, y);
          pen = true;
        }
        g.stroke();
      }
      g.setLineDash([]);
      g.lineWidth = 1;
    }
    // Run / hunted pools: faded line to the hit, then a marker.
    if (s.hits) {
      for (const e of c.r.events) {
        if (e.grade < s.minGrade || e.t < t0 - tf || e.pool.fromT > t1) continue;
        const xa = tr.tsToX(e.pool.fromT);
        const xb = tr.tsToX(e.t + tf / 2);
        const y = Math.round(tr.pToY(e.price)) + 0.5;
        g.strokeStyle = e.side === 'buy' ? 'rgba(255,138,101,0.35)' : 'rgba(77,182,172,0.35)';
        g.beginPath();
        g.moveTo(xa, y);
        g.lineTo(xb, y);
        g.stroke();
        const hunt = e.kind === 'hunt';
        g.fillStyle = hunt ? '#ffca28' : e.side === 'buy' ? '#66bb6a' : '#ef5350';
        g.font = 'bold 10px Inter, system-ui, sans-serif';
        g.textAlign = 'center';
        g.textBaseline = e.side === 'buy' ? 'bottom' : 'top';
        g.fillText(`${hunt ? '✕ HUNT' : e.side === 'buy' ? '⇧ RUN' : '⇩ RUN'} ${e.grade}`, xb, y + (e.side === 'buy' ? -3 : 3));
        g.font = '10px Inter, system-ui, sans-serif';
      }
    }
    // Live pools: from where they formed to the right edge.
    if (s.pools) {
      for (const p of livePools(c)) {
        const y = Math.round(tr.pToY(p.price)) + 0.5;
        if (y < top || y > bottom) continue;
        const x0 = Math.max(0, tr.tsToX(p.fromT));
        const buy = p.side === 'buy';
        g.strokeStyle = buy ? 'rgba(255,112,67,0.9)' : 'rgba(38,198,218,0.9)';
        g.lineWidth = Math.min(4, 1 + p.strength / 2);
        g.setLineDash([6, 3]);
        g.beginPath();
        g.moveTo(x0, y);
        g.lineTo(right, y);
        g.stroke();
        g.setLineDash([]);
        g.lineWidth = 1;
        g.fillStyle = buy ? '#ffab91' : '#80deea';
        g.textAlign = 'right';
        g.textBaseline = buy ? 'bottom' : 'top';
        g.fillText(`${buy ? 'BUY STOPS' : 'SELL STOPS'} ${fmtP(p.price)} · ${p.strength.toFixed(1)} · ${p.tags.join(' + ')}`, right - 70, y + (buy ? -2 : 2));
      }
    }
    g.restore();
    if (!s.card) return;
    const m = c.r.magnet;
    const fmtD = (x?: { atr: number; sigma: number }) => (x ? `${x.atr.toFixed(1)} ATR${Number.isFinite(x.sigma) ? `, ${x.sigma.toFixed(2)}σ day` : ''}` : '');
    const lines = [
      `🛑 Buy stops ${m.above ? `${fmtP(m.above.pool.price)} (${fmtD(m.above)}) str ${m.above.pool.strength.toFixed(1)}` : '— none above'}`,
      `🛑 Sell stops ${m.below ? `${fmtP(m.below.pool.price)} (${fmtD(m.below)}) str ${m.below.pool.strength.toFixed(1)}` : '— none below'}`,
    ];
    const le = [...c.r.events].reverse().find((e) => e.grade >= s.minGrade);
    if (le) lines.push(`Last: ${le.kind.toUpperCase()} of ${le.side} stops ${le.grade}/100, ${c.bars.length - 1 - le.i} bars ago${le.flow ? ' · flow-confirmed' : ''}`);
    g.save();
    g.font = '11px Inter, system-ui, sans-serif';
    const wCard = Math.max(...lines.map((l) => g.measureText(l).width)) + 14;
    const hCard = lines.length * 15 + 8;
    const { x: xC, y: yC } = panelPos('stopTrackerProMount:card', Math.max(8, right - wCard - 8), bottom - hCard - 8, wCard, hCard);
    g.fillStyle = 'rgba(12,16,24,0.85)';
    g.fillRect(xC, yC, wCard, hCard);
    g.strokeStyle = 'rgba(255,112,67,0.6)';
    g.strokeRect(xC + 0.5, yC + 0.5, wCard - 1, hCard - 1);
    g.fillStyle = '#fbe9e7';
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
    const chk = (k: keyof Settings, label: string, tip = '') => `<label title="${esc(tip)}" style="display:block;margin:3px 0"><input type="checkbox" data-sp="${k}"${s[k] ? ' checked' : ''}> ${label}</label>`;
    const num = (k: keyof typeof NUMS) => {
      const [lo, hi, step, label, tip] = NUMS[k];
      return `<label title="${esc(tip)}" style="display:flex;justify-content:space-between;gap:8px;margin:3px 0">${label}<input type="number" data-sp="${k}" value="${s[k]}" min="${lo}" max="${hi}" step="${step}" style="width:70px"></label>`;
    };
    let body = '<p style="margin:6px 0">Start a feed to track stops.</p>';
    if (c) {
      const px = c.bars[c.bars.length - 1].c;
      const pools = livePools(c)
        .sort((a, b) => b.price - a.price)
        .map((p) => `<tr><td style="color:${p.side === 'buy' ? '#ffab91' : '#80deea'}">${p.side === 'buy' ? 'Buy stops' : 'Sell stops'}</td><td>${fmtP(p.price)}</td><td>${(((p.price - px) / px) * 100).toFixed(2)}%</td><td>${p.strength.toFixed(1)}</td><td>${esc(p.tags.join(', '))}</td></tr>`)
        .join('');
      const evs = c.r.events
        .filter((e) => e.grade >= s.minGrade)
        .slice(-10)
        .reverse()
        .map((e) => `<tr title="${esc(e.why.join(' · '))}"><td>${fmtT(e.t)}</td><td style="color:${e.kind === 'hunt' ? '#ffca28' : '#90caf9'}">${e.kind.toUpperCase()}</td><td>${e.side}</td><td>${fmtP(e.price)}</td><td>${e.grade}</td><td>${Number.isFinite(e.rvol) ? `${e.rvol.toFixed(1)}×` : '—'}</td><td>${e.flow ? '✓' : ''}</td></tr>`)
        .join('');
      const hunts = c.r.events.filter((e) => e.kind === 'hunt').length;
      body = `<p style="margin:6px 0">${c.r.pools.length} stop pools found, ${c.r.events.length} hit (${hunts} hunts, ${c.r.events.length - hunts} runs) in the last ${c.bars.length} bars.</p>
<b>Live stop pools</b><table style="width:100%;border-collapse:collapse;font-size:11px"><thead><tr style="text-align:left;color:var(--muted)"><th>Side</th><th>Price</th><th>From here</th><th>Str.</th><th>Where</th></tr></thead><tbody>${pools || '<tr><td colspan="5">None</td></tr>'}</tbody></table>
<b>Recent hunts / runs</b> <span style="color:var(--muted)">(hover for the reasons)</span><table style="width:100%;border-collapse:collapse;font-size:11px"><thead><tr style="text-align:left;color:var(--muted)"><th>Time</th><th>What</th><th>Stops</th><th>Price</th><th>Grade</th><th>RVOL</th><th title="Live stop-run signal in the bar">Flow</th></tr></thead><tbody>${evs || '<tr><td colspan="7">None yet</td></tr>'}</tbody></table>`;
    }
    return `<div style="font-size:12px;line-height:1.45">
${chk('on', '<b>Show on chart</b>')}
${body}
<div style="display:grid;grid-template-columns:1fr 1fr;gap:0 12px;margin-top:6px">
${chk('pools', 'Live stop pools', 'Estimated resting stops above highs / below lows')}${chk('hits', 'Hunts / runs', 'Pools already taken: ✕ HUNT = closed back inside, ⇧⇩ RUN = followed through')}
${chk('trail', 'Trailing-stop bands', 'Chandelier exit (22, 3 ATR): where longs (teal) / shorts (red) trail their stops')}${chk('card', 'Stops card', 'Nearest pools in ATR and daily σ, and the last hit (bottom-right)')}
${chk('alerts', 'Alerts', 'Hunts / runs graded 50+ go to the event list (and Telegram / WhatsApp rules) while live')}
</div>
${num('maxPools')}${num('minStrength')}${num('minGrade')}${num('piv')}${num('bufAtr')}
<p style="margin:6px 0 0;color:var(--muted)">Pools are estimates from price structure — nobody can see other traders' stop orders. Grades use Relative Volume, Williams VIX Fix and Z-Score (Pro platforms), the range in ATRs and daily σ (Stats), and live stop-run signals. The original Stops Tracker (MBO / tape) is unchanged. Signals only.</p></div>`;
  };
  const render = () => {
    for (const b of bodies) if (!b.contains(b.ownerDocument.activeElement)) b.innerHTML = html();
  };
  const onPanel = (e: Event) => {
    const t = e.target as HTMLInputElement;
    const k = t.dataset?.sp as keyof Settings | undefined;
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
        key: 'stop-tracker-pro',
        title: '🛑 Stop Tracker Pro',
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
    lab.title = 'Estimated resting stop pools, hunts / runs, trailing-stop bands and the nearest pools (Stats + Pro platforms tools). The original Stops Tracker is separate';
    lab.innerHTML = `<input type="checkbox"${s.on ? ' checked' : ''}> 🛑 Stop Tracker Pro`;
    onBox = lab.querySelector('input')!;
    onBox.addEventListener('change', (e) => {
      s.on = (e.target as HTMLInputElement).checked;
      save();
      app.dirty = true;
      render();
    });
    const btn = document.createElement('button');
    btn.textContent = '🛑 Stops Pro settings';
    btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'stop-tracker-pro' } })));
    col.append(lab, btn);
  }
  registerChartLayer('stop-tracker-pro', {
    label: 'Stop Tracker Pro',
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
