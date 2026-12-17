/**
 * The Top-down MTF card and chart levels shared by Stat Arb and Stat Solo (`indicators/htfContext.ts`):
 * 1D → 5m trend / score / structure / range position, the bias and alignment, the record split by the bias at each
 * signal (with / against / neutral), and the 1D / 4H / 1H swing levels drawn on the chart.
 */
import type { ChartTransform } from './chart';
import { alignOf, type Align, type AlignStats, type HtfContext, type HtfLevel } from '../indicators/htfContext';

export const HTF_COLOR: Record<string, string> = { '1D': '#ce93d8', '4H': '#90caf9', '1H': '#a5d6a7' };

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const pc = (v: number) => (Number.isFinite(v) ? `${(v * 100).toFixed(0)}%` : '—');

export const HTF_CSS = `.htf-c{border-left:3px solid #7e57c2;background:rgba(255,255,255,.035);border-radius:5px;padding:6px 10px;display:flex;flex-direction:column;gap:4px;font-size:12px}
.htf-c table{width:100%;border-collapse:collapse;font-size:11.5px}.htf-c th,.htf-c td{padding:1px 6px;text-align:left;border-bottom:1px solid rgba(255,255,255,.05)}
.htf-up{color:#26a69a}.htf-dn{color:#ef5350}.htf-mut{color:var(--muted,#8a93a6);font-size:11px}.htf-warn{color:#f5b301}`;

/**
 * The card. `side` = the live setup's direction (1 / −1), if any; `unit` labels the average (e.g. 'bp', '$');
 * `biasTfs` = the timeframes the backtest bias used.
 */
export function htfCardHtml(o: {
  ctx: HtfContext;
  split?: Record<Align, AlignStats>;
  biasTfs: string[];
  side?: number;
  unit: string;
  fmt: (p: number | undefined) => string;
  levelsKey: string;
  levelsOn: boolean;
  onlyKey?: string;
  onlyOn?: boolean;
  title?: string;
}): string {
  const { ctx, split } = o;
  const td = ctx.td;
  const arrow = (t: string) => (t === 'up' ? '<b class="htf-up">▲ up</b>' : t === 'down' ? '<b class="htf-dn">▼ down</b>' : '◆ range');
  let h = `<div class="htf-c"><div><b>Top-down ${esc(o.title ?? '')}</b> · bias <b class="${td.bias === 'bullish' ? 'htf-up' : td.bias === 'bearish' ? 'htf-dn' : ''}">${td.bias}</b> · alignment ${(td.alignment * 100).toFixed(0)} %`;
  if (o.side) {
    const a = alignOf(td.bias, o.side);
    h += ` · live setup is <b class="${a === 'with' ? 'htf-up' : a === 'against' ? 'htf-warn' : ''}">${a === 'with' ? 'WITH the bias' : a === 'against' ? 'AGAINST the bias' : 'neutral to it'}</b>`;
  }
  h += `</div>`;
  if (ctx.reads.length)
    h += `<table><tr><th>TF</th><th>Trend</th><th>Score</th><th>Structure</th><th>Range pos.</th><th>Last BOS</th><th>RSI</th></tr>${ctx.reads
      .map(
        (r) =>
          `<tr><td>${r.tf}</td><td>${arrow(r.trend)}</td><td>${r.score > 0 ? '+' : ''}${r.score}</td><td>${r.structure}</td><td>${r.position !== undefined ? `${(r.position * 100).toFixed(0)} % ${r.position >= 0.5 ? 'prem.' : 'disc.'}` : '—'}</td><td>${r.bos ? `${r.bos.dir > 0 ? '↑' : '↓'} ${o.fmt(r.bos.level)} · ${r.bos.barsAgo} ago` : '—'}</td><td>${r.rsi.toFixed(0)}</td></tr>`,
      )
      .join('')}</table>`;
  if (ctx.missing.length) h += `<div class="htf-mut">Not enough candles for ${ctx.missing.join(', ')}.</div>`;
  if (td.bias !== 'neutral') {
    const long = td.bias === 'bullish';
    h += `<div>Invalidation ${long ? 'below' : 'above'} <b>${o.fmt(td.invalidation)}</b> · targets ${td.targets.length ? [...new Set(td.targets.map((t) => o.fmt(t)))].map((t) => `<b>${t}</b>`).join(', ') : '—'}</div>`;
  }
  if (split) {
    const row = (l: string, s: AlignStats) => `<tr><td>${l}</td><td>${s.n}</td><td>${pc(s.hit)}</td><td class="${s.avg > 0 ? 'htf-up' : s.avg < 0 ? 'htf-dn' : ''}">${Number.isFinite(s.avg) ? s.avg.toFixed(1) : '—'}</td></tr>`;
    h += `<table><tr><th>Past signals vs the bias${o.biasTfs.length === 2 ? ` (${o.biasTfs.join(' + ')})` : ''}</th><th>Trades</th><th>Won</th><th>Avg ${esc(o.unit)}</th></tr>${row('With the bias', split.with)}${row('Against the bias', split.against)}${row('No bias', split.neutral)}</table>`;
    if (o.biasTfs.length < 2) h += `<div class="htf-mut">Too little history for a past bias (needs 40+ candles of two of 1D / 4H / 1H): every past signal counts as “no bias”.</div>`;
    else {
      const w = split.with;
      const a = split.against;
      h += `<div class="htf-mut">${w.n >= 15 && a.n >= 15 ? (w.avg > a.avg ? (w.avg > 0 ? 'Here, signals with the bias did better than those against it.' : 'Here, signals with the bias lost less than those against it, but still lost money.') : 'Here, following the bias did not improve the signals.') : 'Too few trades per group to judge whether the bias helps.'} On the gold study markets an aligned 1D / 4H / 1H bias was right about half the time over 24 h: use it for location, invalidation and targets, not as a forecast.</div>`;
    }
  }
  h += `<div><label title="1D / 4H / 1H swing highs and lows on the main chart"><input type="checkbox" data-k="${o.levelsKey}"${o.levelsOn ? ' checked' : ''}> Show 1D / 4H / 1H swing levels on the chart</label>${o.onlyKey ? ` <label title="Hide live setups that go against the higher-timeframe bias"><input type="checkbox" data-k="${o.onlyKey}"${o.onlyOn ? ' checked' : ''}> Only setups with the bias</label>` : ''}</div></div>`;
  return h;
}

/** 1D / 4H / 1H swing levels across the chart, labelled at the right edge. */
export function drawHtfLevels(g: CanvasRenderingContext2D, tr: ChartTransform, levels: readonly HtfLevel[], fmt: (p: number) => string): void {
  const top = tr.priceTop ?? 0;
  const bottom = tr.priceBottom;
  const R = tr.plotRight;
  g.save();
  g.font = '10px sans-serif';
  g.lineWidth = 1;
  for (const l of levels) {
    const y = tr.pToY(l.price);
    if (y < top || y > bottom) continue;
    const c = HTF_COLOR[l.tf] ?? '#b2b5be';
    g.strokeStyle = c;
    g.globalAlpha = 0.8;
    g.setLineDash(l.tf === '1D' ? [] : l.tf === '4H' ? [6, 3] : [2, 3]);
    g.beginPath();
    g.moveTo(0, y);
    g.lineTo(R, y);
    g.stroke();
    g.setLineDash([]);
    g.globalAlpha = 1;
    const t = `${l.tf} swing ${l.kind} ${fmt(l.price)}`;
    const w = g.measureText(t).width + 8;
    g.fillStyle = 'rgba(20,23,31,.85)';
    g.fillRect(R - w - 4, y - 7, w, 14);
    g.fillStyle = c;
    g.fillText(t, R - w, y + 3.5);
  }
  g.restore();
}
