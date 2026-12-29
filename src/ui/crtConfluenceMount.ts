/**
 * CRT Confluence on the chart — Indicators & Strategies → ICT / SMC → CRT. Draws src/indicators/crtConfluence.ts: the
 * C1 range box of each setup, the sweep, the entry / stop / targets, a 0–100 score tag and a dashboard. It reads the
 * reference-timeframe candle through the chart's higher-candle mechanism; the chart's candles time the entry and track
 * the trade.
 *
 * Usage (main.ts): mountCrtConfluence({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { CRTC_DEFAULTS, type CrtConfParams, type CrtConfResult, type CrtConfSetup, runCrtConfluence } from '../indicators/crtConfluence';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { chartTool, closedBars, cross, drawNotice, drawTable, hLine, HTF_OPTIONS, inPlot, note, pick, tag, toolCache, type ToolGroups, tradePanel, viewOf, zone } from './chartTool';
import { dirFlipped, dirOf } from './perfPanel';
import { higherCandles } from './sourceCandles';

const ID = 'crt-confluence', NAME = 'CRT Confluence';

export type CrtcUi = CrtConfParams & { enabled: boolean; past: number } & Record<'box' | 'levels' | 'sweep' | 'scoreTag' | 'rejects' | 'table' | 'aSignal', boolean> &
  Record<'cBull' | 'cBear' | 'cOff' | 'cKey', string>;

export const CRTC_UI: CrtcUi = {
  ...CRTC_DEFAULTS, enabled: false, past: 6, box: true, levels: true, sweep: true, scoreTag: true, rejects: false, table: true, aSignal: true,
  cBull: '#2ee6c8', cBear: '#ff4d7d', cOff: '#808692', cKey: '#f4c04d',
};

export const CRTC_GROUPS: ToolGroups<CrtcUi> = [
  ['Candle Range Theory', [
    { k: 'refTf', label: 'Reference timeframe', options: HTF_OPTIONS },
    { k: 'useQuality', label: 'Quality filter on', type: 'check' },
    { k: 'minRangeAtr', label: 'Min C1 range (× ATR)', num: [0, 10, 'any'] },
    { k: 'maxSweep', label: 'Max sweep depth (× range)', num: [0.05, 3, 'any'] },
    { k: 'minCloseBack', label: 'Min close back inside (× range)', num: [0, 1, 'any'] },
    { k: 'slBufAtr', label: 'Stop beyond the sweep (× ATR)', num: [0, 5, 'any'] },
    { k: 'tp2Lvl', label: 'TP2 (× range)', num: [0.5, 1, 'any'] },
  ]],
  ['Wyckoff-phase bias', [
    { k: 'useBias', label: 'Bias gate on', type: 'check' },
    { k: 'biasFast', label: 'Fast EMA (reference)', num: [1, 200, 1] },
    { k: 'biasSlow', label: 'Slow EMA (reference)', num: [2, 400, 1] },
  ]],
  ['Killzones', [
    { k: 'useKill', label: 'Killzone scoring on', type: 'check' },
    { k: 'killStrict', label: 'Strict: only inside a killzone', type: 'check' },
    { k: 'cetOffset', label: 'Killzone clock offset from UTC (min)', num: [-720, 720, 1] },
  ]],
  ['Key levels', [
    { k: 'useKey', label: 'Key-level scoring on', type: 'check' },
    { k: 'keyStrict', label: 'Strict: only at a key level', type: 'check' },
    { k: 'keyTolAtr', label: 'At a level within (× ATR)', num: [0.05, 5, 'any'] },
    { k: 'keyPivot', label: 'Swing pivot length (reference)', num: [2, 50, 1] },
  ]],
  ['Trade & score', [
    { k: 'side', label: 'Direction', options: [['both', 'Both'], ['long', 'Long only'], ['short', 'Short only']] },
    { k: 'minRr', label: 'Min reward : risk (to CRH/CRL)', num: [0.5, 20, 'any'] },
    { k: 'minScore', label: 'Min score', num: [0, 100, 'any'] },
    { k: 'wRange', label: 'Weight: range quality', num: [0, 100, 'any'] },
    { k: 'wSweep', label: 'Weight: sweep cleanliness', num: [0, 100, 'any'] },
    { k: 'wBias', label: 'Weight: Wyckoff agreement', num: [0, 100, 'any'] },
    { k: 'wKill', label: 'Weight: in killzone', num: [0, 100, 'any'] },
    { k: 'wKey', label: 'Weight: at key level', num: [0, 100, 'any'] },
  ]],
  ['Alerts', [{ k: 'aSignal', label: 'New confirmed setup', type: 'check' }]],
  ['Show', [
    { k: 'box', label: 'Range boxes', type: 'check' },
    { k: 'levels', label: 'Entry, stop and targets', type: 'check' },
    { k: 'sweep', label: 'Sweep marker', type: 'check' },
    { k: 'scoreTag', label: 'Score tag', type: 'check' },
    { k: 'rejects', label: 'Setups filtered out', type: 'check' },
    { k: 'table', label: 'Dashboard', type: 'check' },
    { k: 'past', label: 'Setups shown', num: [1, 40, 1] },
    { k: 'cBull', label: 'Long', type: 'color' },
    { k: 'cBear', label: 'Short', type: 'color' },
    { k: 'cOff', label: 'Filtered out', type: 'color' },
    { k: 'cKey', label: 'Key level', type: 'color' },
  ]],
];

const confWords = (s: CrtConfSetup): string => {
  const bits = [s.biasOk ? 'bias' : '', s.inKill ? 'killzone' : '', s.atKey ? 'key level' : ''].filter(Boolean);
  return bits.length ? bits.join(' + ') : 'no confluence';
};
export const crtcEntryText = (s: CrtConfSetup, sym: string, f: (v: number) => string): string =>
  `${NAME} · ${s.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(s.entry)} · SL ${f(s.stop)} · TP ${f(s.tp1)} / ${f(s.tp2)} / ${f(s.tp3)} · score ${s.score.toFixed(0)}, ${confWords(s)}`;

const biasWord = (d: 1 | -1 | 0) => (d === 1 ? '▲ Bullish' : d === -1 ? '▼ Bearish' : 'Neutral');

export function mountCrtConfluence(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<CrtcUi>({
    app, id: ID, name: NAME, icon: '🎯', defaults: CRTC_UI, groups: CRTC_GROUPS, perf: true,
    tip: 'finds Candle Range Theory setups and scores them by Wyckoff phase, killzone and key-level confluence.',
    note: 'A CRT is a three-candle model on the reference timeframe: the mother candle C1 is the range (CRH / CRL); the next candle C2 sweeps one extreme and closes back inside; that close confirms a long (low swept) or short (high swept). The stop sits beyond the sweep and the primary target is the opposite extreme, with targets at 50 % and 90 % of the range. Each setup is scored 0–100 on range quality, how cleanly C2 closed back, agreement with a Wyckoff-phase EMA cloud, whether the sweep fell in a session killzone, and whether it landed at a key level (prior day / week high-low or a reference swing); the bias gate takes longs only in a bullish context and shorts only in a bearish one. The trade is entered at C2\'s close and followed on the chart\'s candles. A clean-room build of the taught method; no vendor code or name. Closed bars only; the record uses the primary target and carries no spread or commission. Not advice.',
  });
  const higher = higherCandles(app, 3000), run = toolCache<CrtConfResult>(app);
  let fmtP = String as (v: number) => string;

  const read = (tr: ChartTransform) => {
    if (!S.enabled || tr.priceBased) return undefined;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cb = closedBars(app), tf = app.cfg.timeframeMs || 60_000;
    if (!cb) return undefined;
    const p = pick<CrtConfParams>(S, CRTC_DEFAULTS), sym = app.feed?.symbol ?? '', c = cb.bars();
    if (p.refTf <= tf) return { note: 'the reference timeframe must be above the chart\'s' };
    if (!c.length) return undefined;
    const old = higher(p.refTf, c[c.length - 1].t + tf);
    if (old === '…') return { note: 'loading the reference-timeframe candles…' };
    const ref = old === 'n/a' ? [] : old;
    const got = run(`${JSON.stringify(p)}|${ref.length}@${ref[ref.length - 1]?.t}|${cb.key}`, () => c, (b) => runCrtConfluence(b, p, tf, ref), (r, _b, li) => {
      if (!S.aSignal) return;
      const s = r.setups[r.setups.length - 1];
      if (s && s.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: crtcEntryText(s, sym, fmtP) + dirSuffix(dirOf(ID), { dir: s.dir, entry: s.entry, stop: s.stop, target: s.tp3 }) });
    });
    return { note: ref.length < p.biasSlow ? `the reference cloud needs ${p.biasSlow} candles, this feed has ${ref.length}` : '', p, tf, ...got };
  };

  const prevU = chart.underlay;
  chart.underlay = (g, tr) => {
    prevU?.(g, tr);
    const d = read(tr);
    if (!d || !('bars' in d)) return;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, d.bars), L = (i: number) => w.X(i) - w.bw / 2, R = (i: number) => w.X(i) + w.bw / 2;
      if (!S.box) return;
      const shown: CrtConfSetup[] = [...d.res.setups.slice(-S.past), ...(S.rejects ? d.res.rejected.slice(-S.past) : [])];
      for (const s of shown) {
        const end = s.exitI ?? d.bars.length - 1;
        if (R(end) < 0 || L(s.iC1) > tr.plotRight) continue;
        const passed = d.res.setups.includes(s);
        const col = !passed ? S.cOff : s.dir === 1 ? S.cBull : S.cBear;
        zone(g, tr, L(s.iC1), R(s.i), s.crh, s.crl, col, passed ? 0.1 : 0.04, 0.5);
      }
    });
  };

  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    const d = read(tr);
    if (!d) return;
    if (d.note) drawNotice(g, tr, ID, `${NAME}: ${d.note}`);
    if (!('bars' in d)) return;
    const { bars, res } = d, flipped = dirFlipped(ID);
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      const setups = res.setups.slice(-S.past);
      for (const s of setups) {
        if (!w.inView(s.i) && !(s.exitI !== undefined && w.inView(s.exitI))) continue;
        const c = s.dir === 1 ? S.cBull : S.cBear;
        if (S.sweep && w.inView(s.i)) {
          const sy = tr.pToY(s.sweep);
          note(g, '✕ sweep', w.X(s.i), sy, S.cOff, 'center', s.dir === 1 ? -1 : 1);
          if (s.atKey && Number.isFinite(s.keyLevel)) hLine(g, tr, w.X(s.iC1), w.X(s.i) + 6 * w.bw, s.keyLevel!, S.cKey, 1, [2, 3]);
        }
        if (S.scoreTag && w.inView(s.i)) tag(g, w.X(s.i), tr.pToY(s.dir === 1 ? bars[s.i].l : bars[s.i].h) + s.dir * 14, `${s.dir === 1 ? '▲' : '▼'} ${s.score.toFixed(0)}`, c);
        if (S.levels && !flipped && w.inView(s.i)) {
          const end = w.X(s.i) + 12 * w.bw;
          const rows: Array<[number, string, string]> = [[s.entry, 'ENTRY', '#9aa3b5'], [s.stop, 'STOP', S.cBear], [s.tp1, 'TP1', c], [s.tp2, 'TP2', c], [s.tp3, 'TP3', c]];
          for (const [price, name2, col] of rows) {
            hLine(g, tr, w.X(s.i), end, price, col, name2 === 'ENTRY' || name2 === 'STOP' ? 1.4 : 1, name2.startsWith('TP') ? [5, 4] : []);
            note(g, `${name2} ${fmtP(price)}`, end + 3, tr.pToY(price), col, 'left');
          }
          if (s.exitI !== undefined && w.inView(s.exitI)) {
            cross(g, w.X(s.exitI), tr.pToY(s.win ? s.tp3 : s.stop), s.win ? S.cBull : S.cBear);
            note(g, `${s.r! >= 0 ? '+' : ''}${s.r!.toFixed(1)}R`, w.X(s.exitI) + 7, tr.pToY(s.win ? s.tp3 : s.stop), s.win ? S.cBull : S.cBear, 'left');
          }
        }
      }
    });
    if (S.table) {
      const last = res.last, closed = res.wins + res.losses;
      const kw = (s?: CrtConfSetup) => (!s ? '–' : `score ${s.score.toFixed(0)} · ${s.biasOk ? 'bias ✓' : 'bias ✗'} · ${s.inKill ? 'KZ ✓' : 'KZ ✗'} · ${s.atKey ? 'key ✓' : 'key ✗'}`);
      drawTable(g, tr, ID, 'CRT CONFLUENCE', [
        ['Reference TF', d.p.refTf >= 3_600_000 ? `${d.p.refTf / 3_600_000}h` : `${d.p.refTf / 60_000}m`, '#ffffff'],
        ['Wyckoff bias', biasWord(res.biasNow), res.biasNow === 1 ? S.cBull : res.biasNow === -1 ? S.cBear : S.cOff],
        ['Last setup', !last ? '–' : `${last.dir === 1 ? '▲ LONG' : '▼ SHORT'}${res.setups.includes(last) ? '' : ' (filtered)'}`, !last ? S.cOff : res.setups.includes(last) ? (last.dir === 1 ? S.cBull : S.cBear) : S.cOff],
        ['Confluence', kw(last), last && res.setups.includes(last) ? (last.dir === 1 ? S.cBull : S.cBear) : '#ffffff'],
        ['Taken', `${res.setups.length} · ${res.rejected.length} filtered`, '#ffffff'],
        ['Target before stop', closed === 0 ? '–' : `${((100 * res.wins) / closed).toFixed(0)}% of ${closed}`, '#ffffff'],
      ]);
    }
    tradePanel(g, tr, app, ID, 'CRT CONFLUENCE', res, bars, res.setups.map((s) => ({ i: s.i, dir: s.dir, entry: s.entry, stop: s.stop, target: s.tp3, exitI: s.exitI, win: s.win, r: s.r })), () => S.enabled);
  };
}
