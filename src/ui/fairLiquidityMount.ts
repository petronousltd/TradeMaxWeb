/**
 * Indicators → Models → "🏦 Next Liquidity & Fair Price": the institutional fair price (weighted median of session /
 * weekly VWAP, previous POC, the half-life mean and the Pro McGinley / LSMA) with its band and premium / discount, the
 * liquidity map (buy-side / sell-side stop pools, unfilled FVGs, fair price) and the next liquidity target with the
 * reasons. Also opened from Stats → Functions → Fair & Liq. Logic: src/indicators/fairLiquidity.ts. Signals only.
 *
 * Usage (main.ts): mountFairLiquidity({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { FAIR_DEFAULTS, runFairLiquidity, type FairOptions, type FairResult, type FlBar, type LiqLevel } from '../indicators/fairLiquidity';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { panelPos } from './panelDrag';

const STORAGE_KEY = 'trademax.fairLiquidity.v1';
const MAX_BARS = 5000;

interface Settings {
  on: boolean;
  fair: boolean;
  levels: boolean;
  target: boolean;
  card: boolean;
  perSide: number;
  farAtr: number;
}
const DEFAULTS: Settings = { on: false, fair: true, levels: true, target: true, card: true, perSide: 4, farAtr: FAIR_DEFAULTS.farAtr };
const NUMS: Record<'perSide' | 'farAtr', [number, number, number, string, string]> = {
  perSide: [1, 20, 1, 'Liquidity levels per side', 'Best-ranked levels shown above and below price (strength ÷ distance)'],
  farAtr: [0.25, 10, 0.25, 'Fair price as target from (ATR)', 'The fair price joins the liquidity map when price is this far from it'],
};

export function mountFairLiquidity(ctx: { app: OrderflowApp; chart: ChartView }): { destroy(): void } {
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
  const opts = (): Partial<FairOptions> => ({ farAtr: s.farAtr });
  const fmtP = (p: number) => {
    const a = Math.abs(p);
    return p.toFixed(a >= 1000 ? 1 : a >= 10 ? 2 : a >= 1 ? 4 : 6);
  };

  type Calc = { key: string; bars: FlBar[]; r: FairResult };
  let cache: Calc | undefined;
  const latest = (): Calc | undefined => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    const closed = all.slice(Math.max(0, all.length - 1 - MAX_BARS), -1);
    if (closed.length < 60) return undefined;
    const last = closed[closed.length - 1];
    const key = `${JSON.stringify(opts())}|${closed.length}|${closed[0].start}|${last.start}|${last.close}`;
    if (cache?.key !== key) {
      const bars: FlBar[] = closed.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume, delta: b.delta }));
      cache = { key, bars, r: runFairLiquidity(bars, app.flowSignals, opts(), app.cfg.timeframeMs || 60_000) };
    }
    return cache;
  };
  const shown = (c: Calc): LiqLevel[] => {
    const rank = (x: LiqLevel) => x.strength / (1 + 0.35 * x.distAtr);
    const side = (sd: 'above' | 'below') => c.r.liquidity.filter((x) => x.side === sd).sort((p, q) => rank(q) - rank(p)).slice(0, s.perSide);
    const out = [...side('above'), ...side('below')];
    const nx = c.r.next?.level;
    if (nx && !out.includes(nx)) out.push(nx);
    return out;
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
    if (s.fair) {
      const i0 = Math.max(0, c.bars.findIndex((b) => b.t >= t0) - 1);
      const pts: Array<[number, number, number, number]> = [];
      for (let i = i0; i < c.bars.length && c.bars[i].t <= t1; i++) {
        if (!Number.isFinite(c.r.fair[i])) continue;
        pts.push([tr.tsToX(c.bars[i].t + tf / 2), tr.pToY(c.r.fair[i]), tr.pToY(c.r.fairHi[i]), tr.pToY(c.r.fairLo[i])]);
      }
      if (pts.length > 1) {
        g.fillStyle = 'rgba(206,147,216,0.10)';
        g.beginPath();
        pts.forEach(([x, , yh], k) => (k ? g.lineTo(x, yh) : g.moveTo(x, yh)));
        for (let k = pts.length - 1; k >= 0; k--) g.lineTo(pts[k][0], pts[k][3]);
        g.closePath();
        g.fill();
        g.strokeStyle = '#ce93d8';
        g.lineWidth = 1.6;
        g.beginPath();
        pts.forEach(([x, y], k) => (k ? g.lineTo(x, y) : g.moveTo(x, y)));
        g.stroke();
        g.lineWidth = 1;
        const [xl, yl] = pts[pts.length - 1];
        g.fillStyle = '#e1bee7';
        g.textAlign = 'left';
        g.textBaseline = 'middle';
        const z = c.r.zone;
        g.fillText(`FAIR ${fmtP(c.r.fair[c.bars.length - 1])} · ${z === 'premium' ? 'price at PREMIUM' : z === 'discount' ? 'price at DISCOUNT' : 'price at fair value'}`, Math.min(right - 190, xl + 6), yl);
      }
    }
    if (s.levels) {
      for (const l of shown(c)) {
        const y = Math.round(tr.pToY(l.price)) + 0.5;
        if (y < top || y > bottom) continue;
        const x0 = Math.max(0, tr.tsToX(l.fromT));
        const col = l.kind === 'fvg' ? 'rgba(255,213,79,' : l.kind === 'fair' ? 'rgba(206,147,216,' : l.side === 'above' ? 'rgba(255,138,101,' : 'rgba(77,208,225,';
        if (l.kind === 'fvg' && l.lo !== undefined && l.hi !== undefined) {
          const yh = tr.pToY(l.hi);
          g.fillStyle = `${col}0.12)`;
          g.fillRect(x0, yh, right - x0, Math.max(2, tr.pToY(l.lo) - yh));
        }
        g.strokeStyle = `${col}0.85)`;
        g.setLineDash(l.kind === 'stops' ? [] : [4, 3]);
        g.beginPath();
        g.moveTo(x0, y);
        g.lineTo(right, y);
        g.stroke();
        g.setLineDash([]);
        g.fillStyle = `${col}1)`;
        g.textAlign = 'right';
        g.textBaseline = 'bottom';
        const short = l.kind === 'stops' ? (l.side === 'above' ? 'BSL' : 'SSL') : l.kind === 'fvg' ? 'FVG' : 'FAIR';
        g.fillText(`${short} ${fmtP(l.price)} · ${l.strength.toFixed(1)}`, right - 70, y - 2);
      }
    }
    if (s.target && c.r.next) {
      const nx = c.r.next;
      const L = c.bars.length - 1;
      const x = Math.min(right - 30, tr.tsToX(c.bars[L].t + tf) + 10);
      const y0 = tr.pToY(c.bars[L].c);
      const y1 = Math.max(top + 10, Math.min(bottom - 10, tr.pToY(nx.level.price)));
      const col = nx.dir === 1 ? '#69f0ae' : '#ff8a80';
      g.strokeStyle = col;
      g.fillStyle = col;
      g.lineWidth = 2;
      g.setLineDash([5, 3]);
      g.beginPath();
      g.moveTo(x, y0);
      g.lineTo(x, y1);
      g.stroke();
      g.setLineDash([]);
      g.beginPath();
      g.moveTo(x, y1);
      g.lineTo(x - 6, y1 + (nx.dir === 1 ? 10 : -10));
      g.lineTo(x + 6, y1 + (nx.dir === 1 ? 10 : -10));
      g.closePath();
      g.fill();
      g.lineWidth = 1;
      g.font = 'bold 10px Inter, system-ui, sans-serif';
      g.textAlign = 'right';
      g.textBaseline = nx.dir === 1 ? 'bottom' : 'top';
      g.fillText(`NEXT LIQ ${nx.dir === 1 ? '↑' : '↓'} ${fmtP(nx.level.price)} (${nx.score})`, x - 8, y1 + (nx.dir === 1 ? -4 : 4));
    }
    g.restore();
    if (!s.card) return;
    const r = c.r;
    const lines = [
      `🏦 Fair ${Number.isFinite(r.fair[c.bars.length - 1]) ? fmtP(r.fair[c.bars.length - 1]) : '—'} · ${r.zone.toUpperCase()} ${Number.isFinite(r.premiumAtr) ? `${r.premiumAtr >= 0 ? '+' : ''}${r.premiumAtr.toFixed(1)} ATR` : ''}`,
      r.next ? `Next liquidity ${r.next.dir === 1 ? '↑' : '↓'} ${fmtP(r.next.level.price)} · ${r.next.level.label} · score ${r.next.score}` : r.note ? r.note.slice(0, 90) : 'No liquidity target',
    ];
    if (r.next?.then) lines.push(`Then ${fmtP(r.next.then.price)} · ${r.next.then.label}`);
    g.save();
    g.font = '11px Inter, system-ui, sans-serif';
    const wCard = Math.max(...lines.map((l) => g.measureText(l).width)) + 14;
    const hCard = lines.length * 15 + 8;
    const { x: xC, y: yC } = panelPos('fairLiquidityMount:card', Math.max(8, right - wCard - 8), top + 92, wCard, hCard);
    g.fillStyle = 'rgba(12,16,24,0.85)';
    g.fillRect(xC, yC, wCard, hCard);
    g.strokeStyle = 'rgba(206,147,216,0.6)';
    g.strokeRect(xC + 0.5, yC + 0.5, wCard - 1, hCard - 1);
    g.fillStyle = '#f3e5f5';
    g.textAlign = 'left';
    g.textBaseline = 'top';
    lines.forEach((l, k) => g.fillText(l, xC + 7, yC + 5 + k * 15));
    g.restore();
  };

  // ── Settings window ──
  const bodies = new Set<HTMLElement>();
  const esc = (x: string) => x.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
  const html = () => {
    const c = latest();
    const chk = (k: keyof Settings, label: string, tip = '') => `<label title="${esc(tip)}" style="display:block;margin:3px 0"><input type="checkbox" data-fl="${k}"${s[k] ? ' checked' : ''}> ${label}</label>`;
    const num = (k: keyof typeof NUMS) => {
      const [lo, hi, step, label, tip] = NUMS[k];
      return `<label title="${esc(tip)}" style="display:flex;justify-content:space-between;gap:8px;margin:3px 0">${label}<input type="number" data-fl="${k}" value="${s[k]}" min="${lo}" max="${hi}" step="${step}" style="width:70px"></label>`;
    };
    let body = '<p style="margin:6px 0">Start a feed to compute the fair price.</p>';
    if (c) {
      const r = c.r;
      const L = c.bars.length - 1;
      const px = c.bars[L].c;
      const comps = r.components.map((x) => `<tr><td>${esc(x.name)}</td><td>${fmtP(x.value)}</td><td>${x.weight}</td></tr>`).join('');
      const lv = shown(c)
        .sort((a, b) => b.price - a.price)
        .map((l) => `<tr${l === r.next?.level ? ' style="font-weight:700"' : ''}><td>${fmtP(l.price)}</td><td>${(((l.price - px) / px) * 100).toFixed(2)}%</td><td>${l.distAtr.toFixed(1)}</td><td>${l.strength.toFixed(1)}</td><td>${esc(l.label)}</td></tr>`)
        .join('');
      body = `<p style="margin:6px 0"><b>Fair price ${fmtP(r.fair[L])}</b> (band ${fmtP(r.fairLo[L])} – ${fmtP(r.fairHi[L])}) · price ${fmtP(px)} is at <b>${r.zone}</b> (${r.premiumAtr >= 0 ? '+' : ''}${r.premiumAtr.toFixed(2)} ATR)</p>
<table style="width:100%;border-collapse:collapse;font-size:11px"><thead><tr style="text-align:left;color:var(--muted)"><th>Benchmark</th><th>Value</th><th>Weight</th></tr></thead><tbody>${comps}</tbody></table>
<p style="margin:6px 0">${r.next ? `<b>Next liquidity ${r.next.dir === 1 ? '↑ above' : '↓ below'}: ${fmtP(r.next.level.price)}</b> (score ${r.next.score}/100) — ${esc(r.next.why.join(' · '))}${r.next.then ? `<br>Then ${fmtP(r.next.then.price)} (${esc(r.next.then.label)})` : ''}` : esc(r.note ?? 'No liquidity target')}<br><span style="color:var(--muted)">Votes: ${r.votes.map((v) => `${esc(v.name)} ${v.vote > 0 ? '▲' : '▼'}`).join(' · ') || 'none'}</span></p>
<b>Liquidity map</b><table style="width:100%;border-collapse:collapse;font-size:11px"><thead><tr style="text-align:left;color:var(--muted)"><th>Price</th><th>From here</th><th>ATR</th><th>Str.</th><th>What</th></tr></thead><tbody>${lv || '<tr><td colspan="5">None</td></tr>'}</tbody></table>`;
    }
    return `<div style="font-size:12px;line-height:1.45">
${chk('on', '<b>Show on chart</b>')}
${body}
<div style="display:grid;grid-template-columns:1fr 1fr;gap:0 12px;margin-top:6px">
${chk('fair', 'Fair price + band', 'Weighted median of the institutional benchmarks, with their spread')}${chk('levels', 'Liquidity levels', 'BSL / SSL stop pools, unfilled FVGs and the fair price when far')}
${chk('target', 'Next liquidity arrow', 'From the last close to the target')}${chk('card', 'Card', 'Fair price, zone and next liquidity (top-right)')}
</div>
${num('perSide')}${num('farAtr')}
<p style="margin:6px 0 0;color:var(--muted)">Fair price = weighted median of session VWAP (2), weekly VWAP (1.5), previous POC (1.5), the half-life mean (1) — Stats — and McGinley 50 (1), LSMA 100 (1) — Pro platforms. "Where institutions want to go" is an estimate from public price, volume and delta, not their orders. Signals only.</p></div>`;
  };
  const render = () => {
    for (const b of bodies) if (!b.contains(b.ownerDocument.activeElement)) b.innerHTML = html();
  };
  const onPanel = (e: Event) => {
    const t = e.target as HTMLInputElement;
    const k = t.dataset?.fl as keyof Settings | undefined;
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
        key: 'fair-liquidity',
        title: '🏦 Next Liquidity & Fair Price',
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
    lab.title = 'Institutional fair price (VWAPs, POC, half-life mean, McGinley, LSMA), premium / discount, the liquidity map and the next liquidity target';
    lab.innerHTML = `<input type="checkbox"${s.on ? ' checked' : ''}> 🏦 Next Liquidity & Fair Price`;
    onBox = lab.querySelector('input')!;
    onBox.addEventListener('change', (e) => {
      s.on = (e.target as HTMLInputElement).checked;
      save();
      app.dirty = true;
      render();
    });
    const btn = document.createElement('button');
    btn.textContent = '🏦 Fair & liquidity settings';
    btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'fair-liquidity' } })));
    col.append(lab, btn);
  }
  registerChartLayer('fair-liquidity', {
    label: 'Next Liquidity & Fair Price',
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
