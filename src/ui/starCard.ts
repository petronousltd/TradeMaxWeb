/**
 * The "★ Extra models" card of Stat Arb* and Stat Solo*: one row per model with its live read, its walk-forward record
 * (bp after costs) and a plain verdict. Pure HTML; the models live in indicators/statStar.ts.
 */
import type { AutoSwitch, Bands, CopulaRes, CorrBreak, LeadLag, Meta, RatioRes, Rec, Regime } from '../indicators/statStar';

export interface StarView {
  /** Names of the two legs (target first); one name for a single asset. */
  names: string[];
  regime?: { now: Regime; z: number; sw: AutoSwitch; fade: string; brk: string };
  lead?: LeadLag;
  bands?: { b: Bands; unit: string };
  meta?: { m: Meta; what: string; live: boolean };
  corr?: CorrBreak;
  copula?: CopulaRes;
  ratio?: RatioRes;
  session?: Array<{ hour: number; n: number; mean: number; tstat: number }>;
  /** Models left out, with why. */
  notes?: string[];
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const n1 = (v: number, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : '—');
const sgn = (v: number, d = 1) => (Number.isFinite(v) ? `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(d)}` : '—');
const recTxt = (r: Rec) => (r.n ? `${r.n} · ${(r.hit * 100).toFixed(0)}% won · ${sgn(r.avg)} bp` : 'no trades');
function verdict(r: Rec, min = 15): string {
  if (r.n < min) return '<span class="st-mut">Too few trades</span>';
  return r.avg > 0 ? `<span class="st-up">Edge so far</span>` : `<span class="st-dn">No edge</span>`;
}
const sideTxt = (side: number, long: string, short: string) => (side > 0 ? `<span class="st-up">${long}</span>` : side < 0 ? `<span class="st-dn">${short}</span>` : '<span class="st-mut">no signal</span>');

export function starCardHtml(v: StarView): string {
  const [A, B] = v.names.map(esc);
  const pair = B !== undefined;
  const rows: string[] = [];
  const row = (model: string, now: string, record: string, verd: string, tip: string) =>
    rows.push(`<tr title="${esc(tip)}"><td><b>${model}</b></td><td>${now}</td><td>${record}</td><td>${verd}</td></tr>`);

  if (v.regime) {
    const g = v.regime;
    const cls = g.now === 'revert' ? 'st-up' : g.now === 'trend' ? 'st-gold' : 'st-mut';
    const use = g.now === 'revert' ? g.fade : g.now === 'trend' ? g.brk : 'stand aside';
    row(
      'Regime auto-switch',
      `<span class="${cls}">${g.now}</span> (VR z ${sgn(g.z, 2)}) → ${esc(use)}`,
      `auto ${recTxt(g.sw.auto)}<br><span class="st-mut">${esc(g.fade)} always ${recTxt(g.sw.fade)} · ${esc(g.brk)} always ${recTxt(g.sw.brk)}</span>`,
      g.sw.auto.n >= 15 && g.sw.auto.avg > Math.max(g.sw.fade.avg, g.sw.brk.avg) ? '<span class="st-up">Switch helps</span>' : verdict(g.sw.auto),
      'Variance ratio of the spread / price changes: below 1 they undo each other (fade), above 1 they build (breakout). Only trades the mode that fits the regime.',
    );
  }
  if (v.lead) {
    const l = v.lead;
    if (l.leader === 'none') row('Lead–lag', '<span class="st-mut">no reliable lead (≤ 8 bars)</span>', `same-bar corr ${n1(l.corr0, 2)}`, '<span class="st-mut">—</span>', 'Cross-correlation of bar returns at lags 1–8, chosen on the first 60 % and tested on the rest.');
    else {
      const lead = l.leader === 'b' ? B : A;
      const fol = l.leader === 'b' ? A : B;
      const live = l.live && l.live.side ? `→ ${sideTxt(l.live.side, `BUY ${fol}`, `SELL ${fol}`)}` : `${lead} move ${sgn(l.live?.move ?? 0)} bp (big ≥ ${n1(l.live?.thr ?? 0)})`;
      row(
        'Lead–lag',
        `${lead} leads ${fol} by <b>${l.lag}</b> bar${l.lag > 1 ? 's' : ''} (corr ${n1(l.corr, 2)}, stable ${(l.stability * 100).toFixed(0)}%) ${live}`,
        `out of sample ${recTxt(l.test)}`,
        verdict(l.test),
        'After a big leader move (top 20 %), trade the follower for the same number of bars. Lag chosen on the first 60 % of the data; the record is the unseen 40 %.',
      );
    }
  }
  if (v.bands) {
    const b = v.bands.b;
    row(
      'Calculated bands',
      `enter |z| ≥ <b>${n1(b.entry, 2)}</b>, exit at z ${sgn(b.exit, 2)} · now z ${sgn(b.z, 2)} ${b.side ? '→ ' + sideTxt(b.side, pair ? `BUY ${A} / SELL ${B}` : `BUY ${A}`, pair ? `SELL ${A} / BUY ${B}` : `SELL ${A}`) : ''}`,
      `chosen on ${recTxt(b.ins)}<br>unseen ${recTxt(b.oos)}`,
      verdict(b.oos, 8),
      `Entry / exit z picked on the first 70 % of the ${v.bands.unit} (best average × √trades), then run unchanged on the last 30 %. Only the unseen record counts.`,
    );
  }
  if (v.meta) {
    const m = v.meta.m;
    const better = m.taken.n >= 10 && m.taken.avg > m.all.avg;
    row(
      'ML filter (meta-label)',
      !v.meta.live ? `<span class="st-mut">no live signal · the next ${esc(v.meta.what)} is rated when it fires</span>` : m.p === undefined ? '<span class="st-mut">needs ≥ 30 past signals</span>' : `live signal: <b>${(m.p * 100).toFixed(0)}%</b> win odds → ${m.p >= 0.5 ? '<span class="st-up">take</span>' : '<span class="st-dn">skip</span>'}`,
      `take ${recTxt(m.taken)}<br><span class="st-mut">skip ${recTxt(m.skipped)} · all ${recTxt(m.all)}</span>`,
      m.rated < 20 ? '<span class="st-mut">Too few trades</span>' : better && m.taken.avg > 0 ? '<span class="st-up">Filter helps</span>' : better ? '<span class="st-gold">Loses less</span>' : '<span class="st-dn">No help</span>',
      `Logistic regression on each ${v.meta.what}'s context (z, regime, session hour, …), retrained every 10 signals on earlier signals only.`,
    );
  }
  if (v.corr) {
    const c = v.corr;
    const ratio = c.after.normal > 0 ? c.after.brk / c.after.normal : NaN;
    row(
      'Correlation break',
      `${c.breaking ? '<span class="st-dn">BREAKING</span>' : '<span class="st-up">normal</span>'} · corr ${n1(c.short, 2)} (30 bars) vs ${n1(c.long, 2)} (300) · z ${sgn(c.z, 2)}`,
      `${c.events} breaks · spread moved ${n1(c.after.brk)} bp in ${c.horizon} bars after them vs ${n1(c.after.normal)} normally`,
      c.events < 5 ? '<span class="st-mut">Too few breaks</span>' : ratio > 1.3 ? '<span class="st-gold">Breaks = big moves</span>' : '<span class="st-mut">No clear effect</span>',
      'Short-window correlation far below its long-window level (Fisher z ≤ −2): the pair stopped moving together, usually around news. Fades are risky then.',
    );
  }
  if (v.copula) {
    const c = v.copula;
    row(
      'Copula pairs',
      `ρ ${n1(c.rho, 2)} · mispricing ${sgn(c.mi, 2)} (trade at ±${n1(c.open, 1)}) ${c.side ? '→ ' + sideTxt(c.side, `BUY ${A} / SELL ${B}`, `SELL ${A} / BUY ${B}`) : ''}`,
      recTxt(c.rec),
      verdict(c.rec),
      "Gaussian copula on the ranks of each bar's returns: adds up how unusually one leg moved given the other; trades the build-up, exits when it unwinds.",
    );
  }
  if (v.ratio) {
    const r = v.ratio;
    row(
      'Ratio extremes',
      `${A}/${B} ${Number.isFinite(r.ratio) ? r.ratio.toPrecision(5) : '—'} · ${(r.pct * 100).toFixed(0)}th percentile of ${r.look} bars ${r.side ? '→ ' + sideTxt(r.side, `BUY ${A} / SELL ${B}`, `SELL ${A} / BUY ${B}`) : ''}`,
      recTxt(r.rec),
      verdict(r.rec, 8),
      'Ratio above its 95th / below its 5th percentile: trade it back to the median. Slow: best on 1H and above.',
    );
  }
  let sess = '';
  if (v.session) {
    const s = v.session.filter((x) => x.n >= 20);
    const top = [...s].sort((a, b) => Math.abs(b.tstat) - Math.abs(a.tstat)).slice(0, 3);
    if (top.length)
      sess = `<div class="st-sess"><b>Session drift</b> (UTC hour, average ${pair ? 'spread' : 'bar'} move): ${top
        .map((x) => `<span class="${Math.abs(x.tstat) >= 2 ? (x.mean > 0 ? 'st-up' : 'st-dn') : 'st-mut'}">${String(x.hour).padStart(2, '0')}:00 ${sgn(x.mean, 2)} bp (t ${n1(x.tstat, 1)})</span>`)
        .join(' · ')} <span class="st-mut">· |t| ≥ 2 is the bar for "real"</span></div>`;
  }
  const notes = v.notes?.length ? `<div class="st-mut st-n">${v.notes.map(esc).join(' · ')}</div>` : '';
  return `<div class="st-c"><div class="st-h">★ EXTRA MODELS <span class="st-mut">· every record is walk-forward, bp after costs</span></div>
    <table class="st-t"><thead><tr><th>Model</th><th>Now</th><th>Record</th><th>Verdict</th></tr></thead><tbody>${rows.join('')}</tbody></table>${sess}${notes}
    <div class="st-mut st-n">Past records are no promise. Use these as filters and checks, not as a reason to trade on their own.</div></div>`;
}

export const STAR_CSS = `
.st-c{margin:8px 0;padding:8px 10px;border:1px solid rgba(245,179,1,.35);border-radius:10px;background:rgba(245,179,1,.04)}
.st-h{font-weight:700;font-size:11.5px;letter-spacing:.4px;margin-bottom:6px;color:#f5b301}
.st-t{width:100%;border-collapse:collapse;font-size:11px}
.st-t th{text-align:left;color:var(--muted,#8a93a6);font-weight:600;padding:3px 6px;border-bottom:1px solid rgba(255,255,255,.08)}
.st-t td{padding:4px 6px;vertical-align:top;border-bottom:1px solid rgba(255,255,255,.05)}
.st-sess{font-size:11px;margin-top:6px}.st-n{font-size:10.5px;margin-top:5px}
.st-up{color:#26a69a}.st-dn{color:#ef5350}.st-gold{color:#f5b301}.st-mut{color:var(--muted,#8a93a6)}
@media (max-width:640px){.st-t thead{display:none}.st-t tr{display:block;padding:4px 0;border-bottom:1px solid rgba(255,255,255,.08)}.st-t td{display:block;border:0;padding:1px 4px}}`;
