/**
 * LIST A §8 breakout & momentum (range breakout, Darvas box, Turtle 20/55, gap-and-go, N-bar / 52-week high)
 * and LIST A §9 range trading (detect a range regime, fade its edges).
 */
import { Detector, Dir } from '../../types';
import { regimeSeries } from './filters';
import { isNum } from './math';
import { Series } from './series';
import { argExt, beyond, Cand, Family, fp, f1, make, mgmt, nParam, num, pxView, rvol, sg, side, swingStop } from './frame';

const BM: Family = 'Breakout & momentum';
const L = (d: Dir) => d === 'long';
const DIRS: Dir[] = ['long', 'short'];

// ── Range breakout ───────────────────────────────────────────────────────────

interface Rng {
  top: number;
  bot: number;
  h: number;
  topIdx: number;
  botIdx: number;
}

function rangeAt(s: Series, end: number, len: number, maxH: number, minTouch: number): Rng | null {
  if (end - len + 1 < 0) return null;
  const a = s.atr(14)[end];
  const top = s.hh(len)[end];
  const bot = s.ll(len)[end];
  const h = top - bot;
  if (!(a > 0) || !isNum(h) || h > maxH * a || h < a) return null;
  let tt = 0;
  let tb = 0;
  let topIdx = end;
  let botIdx = end;
  for (let j = end - len + 1; j <= end; j++) {
    if (s.h[j] >= top - 0.25 * a) tt++;
    if (s.l[j] <= bot + 0.25 * a) tb++;
    if (s.h[j] === top) topIdx = j;
    if (s.l[j] === bot) botIdx = j;
  }
  if (tt < minTouch || tb < minTouch) return null;
  return { top, bot, h, topIdx, botIdx };
}

const rangeBreakout = make({
  id: 'range-breakout',
  name: 'Range breakout',
  family: BM,
  summary: 'A 20-bar range no taller than 4×ATR with ≥2 touches of each edge; long on a close above the top (short below the bottom). Stop at the range midpoint, measured-move target.',
  style: ['day', 'swing'],
  minBars: 40,
  kind: 'breakout',
  params: [nParam('len', 'Range length', 20, 5, 200), nParam('maxH', 'Max range height (ATR)', 4, 1, 20, 0.5), nParam('touches', 'Min touches per edge', 2, 1, 6), nParam('vol', 'Breakout volume (× avg)', 1.3, 1, 5, 0.1)],
  prep: () => null,
  at: (_c, s, i, p) => {
    const len = num(p, 'len');
    const a = s.atr(14)[i];
    const r = rangeAt(s, i - 1, len, num(p, 'maxH'), num(p, 'touches'));
    const rv = rvol(s, i);
    if (r) {
      for (const dir of DIRS) {
        const g = sg(dir);
        const edge = L(dir) ? r.top : r.bot;
        if (g * (s.c[i] - edge) > 0.05 * a) {
          const mid = (r.top + r.bot) / 2;
          return {
            dir,
            state: 'triggered',
            stop: mid - g * 0.1 * a,
            targets: [edge + g * r.h, edge + g * 2 * r.h],
            reasons: [`Close ${L(dir) ? 'above' : 'below'} the ${len}-bar range ${fp(r.bot)}–${fp(r.top)} (${f1(r.h / a)}×ATR tall)`],
            checks: [[`Breakout volume ${f1(rv)}× ≥ ${num(p, 'vol')}×`, isNum(rv) ? rv >= num(p, 'vol') : null]],
            how: `${side(dir)} at market on the breakout close (or on a retest of ${fp(edge)}).`,
            invalidation: `A close back inside the range beyond the midpoint ${fp(mid)}.`,
            management: mgmt(`${L(dir) ? 'under' : 'over'} the breakout level, then each new swing`, `Measured move = range height (${fp(r.h)}).`),
            meta: { rangeTop: r.top, rangeBottom: r.bot },
          };
        }
      }
    }
    const rn = rangeAt(s, i, len, num(p, 'maxH'), num(p, 'touches'));
    if (!rn) return null;
    for (const dir of DIRS) {
      const g = sg(dir);
      const edge = L(dir) ? rn.top : rn.bot;
      if (g * (edge - s.c[i]) >= 0 && g * (edge - s.c[i]) < 0.5 * a)
        return {
          dir,
          state: 'forming',
          entryType: 'stop',
          entry: edge + g * 0.05 * a,
          anchor: L(dir) ? rn.topIdx : rn.botIdx,
          stop: (rn.top + rn.bot) / 2 - g * 0.1 * a,
          targets: [edge + g * rn.h],
          reasons: [`Price pressing the range ${L(dir) ? 'top' : 'bottom'} ${fp(edge)} (${len}-bar range, ${f1(rn.h / a)}×ATR)`],
          waitingFor: [`A close ${L(dir) ? 'above' : 'below'} ${fp(edge)}`, `Volume ≥ ${num(p, 'vol')}× average on the break`],
          how: `Place a ${L(dir) ? 'buy' : 'sell'} stop just beyond the edge; keep it only if the bar closes outside.`,
          invalidation: 'Price rotates back to the opposite half of the range.',
          management: mgmt('under the breakout level'),
        };
    }
    return null;
  },
});

// ── Darvas box (long) ────────────────────────────────────────────────────────

interface DarvasState {
  phase: Int8Array;
  top: Float64Array;
  bot: Float64Array;
  topIdx: Int32Array;
  brk: Uint8Array;
  brkTop: Float64Array;
  brkBot: Float64Array;
}

function darvas(s: Series, newHighLen: number, confirm: number): DarvasState {
  const n = s.n;
  const hh = s.hh(newHighLen);
  const st: DarvasState = { phase: new Int8Array(n), top: new Float64Array(n).fill(NaN), bot: new Float64Array(n).fill(NaN), topIdx: new Int32Array(n).fill(-1), brk: new Uint8Array(n), brkTop: new Float64Array(n).fill(NaN), brkBot: new Float64Array(n).fill(NaN) };
  let phase = 0;
  let top = NaN;
  let topIdx = -1;
  let bot = NaN;
  let botIdx = -1;
  for (let i = 0; i < n; i++) {
    const h = s.h[i];
    const l = s.l[i];
    if (phase === 3) {
      if (s.c[i] > top) {
        st.brk[i] = 1;
        st.brkTop[i] = top;
        st.brkBot[i] = bot;
        phase = 1;
        top = h;
        topIdx = i;
      } else if (s.c[i] < bot) phase = 0;
    } else if (phase === 2) {
      if (h > top) {
        phase = 1;
        top = h;
        topIdx = i;
      } else if (l < bot) {
        bot = l;
        botIdx = i;
      } else if (i - botIdx >= confirm) phase = 3;
    } else if (phase === 1) {
      if (h > top) {
        top = h;
        topIdx = i;
      } else if (i - topIdx >= confirm) {
        phase = 2;
        bot = Infinity;
        for (let j = topIdx + 1; j <= i; j++)
          if (s.l[j] < bot) {
            bot = s.l[j];
            botIdx = j;
          }
      }
    }
    if (phase === 0 && isNum(hh[i]) && h >= hh[i]) {
      phase = 1;
      top = h;
      topIdx = i;
    }
    st.phase[i] = phase;
    st.top[i] = top;
    st.bot[i] = bot;
    st.topIdx[i] = topIdx;
  }
  return st;
}

const darvasBox = make({
  id: 'darvas-box',
  name: 'Darvas box breakout',
  family: BM,
  summary: 'Nicolas Darvas: a new 50-bar high sets the box top once 3 bars fail to exceed it; the lowest low after it becomes the bottom once 3 bars hold above it. Buy the first close above the top; stop under the box bottom (long only).',
  style: ['swing', 'position'],
  minBars: 70,
  kind: 'breakout',
  params: [nParam('newHigh', 'New-high lookback', 50, 10, 300), nParam('confirm', 'Confirmation bars', 3, 1, 10)],
  prep: (s, p) => s.get(`darvas:${num(p, 'newHigh')}:${num(p, 'confirm')}`, () => darvas(s, num(p, 'newHigh'), num(p, 'confirm'))),
  at: (d, s, i) => {
    const a = s.atr(14)[i];
    if (d.brk[i]) {
      const top = d.brkTop[i];
      const bot = d.brkBot[i];
      return {
        dir: 'long',
        state: 'triggered',
        stop: beyond(s, i, 'long', bot),
        targets: [top + (top - bot)],
        reasons: [`Close above the Darvas box top ${fp(top)} (box ${fp(bot)}–${fp(top)})`],
        how: 'Buy at market on the breakout close (Darvas used a buy-stop just above the box top).',
        invalidation: `A close back below the box top ${fp(top)} within 2 bars (failed breakout) — or the stop under ${fp(bot)}.`,
        management: mgmt('just under the bottom of each new, higher Darvas box as it completes', 'Never lower the stop.'),
        meta: { boxTop: top, boxBottom: bot },
      };
    }
    if (d.phase[i] === 3 && s.c[i] >= d.bot[i] + 0.5 * (d.top[i] - d.bot[i]) && d.top[i] - s.c[i] < 2 * a)
      return {
        dir: 'long',
        state: 'forming',
        entryType: 'stop',
        entry: d.top[i],
        anchor: d.topIdx[i],
        stop: beyond(s, i, 'long', d.bot[i]),
        targets: [d.top[i] + (d.top[i] - d.bot[i])],
        reasons: [`Darvas box complete: ${fp(d.bot[i])}–${fp(d.top[i])}`, 'Price in the upper half of the box'],
        waitingFor: [`A close above the box top ${fp(d.top[i])}`],
        how: `Buy stop at ${fp(d.top[i])}.`,
        invalidation: `A close below the box bottom ${fp(d.bot[i])} dissolves the box.`,
        management: mgmt('under the bottom of each new box'),
        expires: 30,
      };
    return null;
  },
});

// ── Turtle (Donchian) ────────────────────────────────────────────────────────

function turtle(id: string, name: string, entryLen: number, exitLen: number): Detector {
  return make({
    id,
    name,
    family: BM,
    summary: `Richard Dennis' Turtles: enter on a close beyond the prior ${entryLen}-bar high/low; initial stop 2N (N = ATR20); exit on a ${exitLen}-bar opposite breakout.`,
    style: ['swing', 'position'],
    minBars: entryLen + 25,
    kind: 'breakout',
    maxRiskAtr: 8,
    params: [nParam('entry', 'Entry breakout length', entryLen, 5, 300), nParam('exit', 'Exit breakout length', exitLen, 2, 200), nParam('nMult', 'Stop (× N)', 2, 0.5, 5, 0.5)],
    prep: (s, p) => ({ hi: s.hh(num(p, 'entry')), lo: s.ll(num(p, 'entry')), xhi: s.hh(num(p, 'exit')), xlo: s.ll(num(p, 'exit')), n: s.atr(20) }),
    at: (c, s, i, p) => {
      const N = c.n[i];
      if (!(N > 0) || i < 2) return null;
      for (const dir of DIRS) {
        const g = sg(dir);
        const ch = L(dir) ? c.hi : c.lo;
        const xch = L(dir) ? c.xlo : c.xhi;
        const base = {
          dir,
          invalidation: `No breakout yet — a move back to the middle of the ${num(p, 'entry')}-bar channel cancels the alert.`,
          management: `Turtle exit: close the position on a ${num(p, 'exit')}-bar ${L(dir) ? 'low' : 'high'} (now ${fp(xch[i])}); TP levels are optional partials. Pyramid up to 4 units every ½N (${fp(N / 2)}) in your favour, moving every stop to 2N beyond the newest unit. Risk 1% per unit.`,
          meta: { N: Number(N.toPrecision(6)), channel: ch[i - 1] },
        };
        // Turtles hold until the exit channel is hit: no new entry while the last breakout is still "open".
        const fresh = (j: number) => g * (s.c[j] - ch[j - 1]) > 0 && g * (s.c[j - 1] - ch[j - 2]) <= 0;
        let inTrade = false;
        for (let b = i - 1; b >= Math.max(2, i - 300); b--) {
          if (g * (s.c[b] - xch[b - 1]) < 0) break; // an exit happened after any earlier breakout
          if (fresh(b)) {
            inTrade = true;
            break;
          }
        }
        if (inTrade) continue;
        if (fresh(i))
          return { ...base, state: 'triggered', stop: s.c[i] - g * num(p, 'nMult') * N, reasons: [`Close beyond the prior ${num(p, 'entry')}-bar ${L(dir) ? 'high' : 'low'} ${fp(ch[i - 1])}`], how: `${side(dir)} at market (Turtles used a stop order at the channel).` };
        if (g * (ch[i] - s.c[i]) >= 0 && g * (ch[i] - s.c[i]) < 0.5 * N)
          return {
            ...base,
            state: 'forming',
            entryType: 'stop',
            entry: ch[i],
            anchor: argExt(s, i, num(p, 'entry'), dir),
            stop: ch[i] - g * num(p, 'nMult') * N,
            reasons: [`Price within ½N of the ${num(p, 'entry')}-bar ${L(dir) ? 'high' : 'low'} ${fp(ch[i])}`],
            waitingFor: [`Price to break ${fp(ch[i])} (close-confirmed)`],
            how: `Place a ${L(dir) ? 'buy' : 'sell'} stop at ${fp(ch[i])}.`,
          };
      }
      return null;
    },
  });
}

// ── Gap-and-go / relative-volume momentum ────────────────────────────────────

const gapAndGo = make({
  id: 'gap-and-go',
  name: 'Gap-and-go (high relative volume)',
  family: BM,
  summary: 'A bar that opens beyond the prior high (low) by ≥ 0.5×ATR and ≥ 2% on ≥ 2× relative volume; buy the first close above the gap bar\'s high while the gap stays open (6-bar window). Mirror for gap-down shorts.',
  style: ['scalp', 'day'],
  risk: 'elevated',
  minBars: 30,
  kind: 'breakout',
  params: [nParam('gapAtr', 'Min gap (ATR)', 0.5, 0, 10, 0.1), nParam('gapPct', 'Min gap (%)', 2, 0, 50, 0.5), nParam('rvol', 'Min relative volume', 2, 1, 20, 0.5), nParam('window', 'Trigger window (bars)', 6, 1, 30)],
  prep: () => null,
  at: (_c, s, i, p) => {
    const at = s.atr(14);
    for (const dir of DIRS) {
      const v = pxView(s, dir);
      const isGap = (k: number) => {
        if (k < 1) return false;
        const gap = v.o[k] - v.c[k - 1];
        if (!(v.o[k] > v.h[k - 1])) return false;
        if (gap < num(p, 'gapAtr') * at[k - 1] || gap < (num(p, 'gapPct') / 100) * Math.abs(v.c[k - 1])) return false;
        const rv = rvol(s, k);
        return isNum(rv) ? rv >= num(p, 'rvol') : true;
      };
      let gk = -1;
      for (let k = i; k >= Math.max(1, i - num(p, 'window')); k--)
        if (isGap(k)) {
          gk = k;
          break;
        }
      if (gk < 0) continue;
      let filled = false;
      let low = Infinity;
      for (let j = gk; j <= i; j++) {
        low = Math.min(low, v.l[j]);
        if (v.l[j] <= v.c[gk - 1]) filled = true;
      }
      if (filled) continue;
      let first = -1;
      for (let j = gk + 1; j <= i; j++)
        if (v.c[j] > v.h[gk]) {
          first = j;
          break;
        }
      const g = v.g;
      const gapPct = (100 * (v.o[gk] - v.c[gk - 1])) / Math.abs(v.c[gk - 1]);
      const rv = rvol(s, gk);
      const base = {
        dir,
        stop: g * low - g * 0.1 * at[i],
        reasons: [`Gap ${L(dir) ? 'up' : 'down'} ${gapPct.toFixed(1)}% on ${isNum(rv) ? rv.toFixed(1) + '× relative volume' : 'n/a volume'}`, 'Gap still open'],
        invalidation: `The gap fills (price trades back to ${fp(g * v.c[gk - 1])}).`,
        management: mgmt(`${L(dir) ? 'under' : 'over'} each prior bar / the 9 EMA`, 'Momentum fades fast: exit on the first close beyond the 9 EMA.', 10),
        meta: { gapPct: Number(gapPct.toFixed(2)), rvol: isNum(rv) ? Number(rv.toFixed(2)) : 'n/a' },
      };
      if (first === i) return { ...base, state: 'triggered', reasons: [...base.reasons, `Close beyond the gap bar's ${L(dir) ? 'high' : 'low'} ${fp(g * v.h[gk])}`], how: `${side(dir)} at market: first close through the opening bar's ${L(dir) ? 'high' : 'low'}.` } as Cand;
      if (first < 0)
        return { ...base, state: 'forming', entryType: 'stop', entry: g * v.h[gk], anchor: gk, waitingFor: [`A close beyond the gap bar's ${L(dir) ? 'high' : 'low'} ${fp(g * v.h[gk])}`], how: `${side(dir)} stop at the opening bar's ${L(dir) ? 'high' : 'low'}.`, expires: num(p, 'window') } as Cand;
    }
    return null;
  },
});

// ── N-bar (52-week) high / low breakout ──────────────────────────────────────

const nBarHigh = make({
  id: 'n-bar-high-breakout',
  name: '52-week (N-bar) high breakout',
  family: BM,
  summary: 'First close above the highest high of the prior 252 bars (52 weeks on daily) with volume; mirror for N-bar lows. Forming within 2% of the level.',
  style: ['swing', 'position'],
  minBars: 260,
  kind: 'breakout',
  params: [nParam('len', 'Lookback bars', 252, 20, 600), nParam('near', 'Forming distance (%)', 2, 0.1, 10, 0.1), nParam('vol', 'Breakout volume (× avg)', 1.5, 1, 5, 0.1), nParam('reset', 'Bars without a new extreme before re-alerting', 20, 1, 200)],
  prep: (s, p) => ({ hi: s.hh(num(p, 'len')), lo: s.ll(num(p, 'len')) }),
  at: (c, s, i, p) => {
    if (i < 2) return null;
    const rv = rvol(s, i);
    for (const dir of DIRS) {
      const g = sg(dir);
      const ch = L(dir) ? c.hi : c.lo;
      if (!isNum(ch[i - 1]) || !isNum(ch[i - 2])) continue;
      let recent = false;
      for (let q = Math.max(1, i - num(p, 'reset')); q < i; q++) if (g * (s.c[q] - ch[q - 1]) > 0) recent = true;
      if (recent) continue;
      const base = {
        dir,
        stop: swingStop(s, i, dir, 10),
        invalidation: `A close back ${L(dir) ? 'below' : 'above'} the old ${num(p, 'len')}-bar extreme within 3 bars.`,
        management: mgmt(`${L(dir) ? 'under' : 'over'} the 20 EMA`, 'No overhead supply at new highs — let the runner work.'),
      };
      if (g * (s.c[i] - ch[i - 1]) > 0 && g * (s.c[i - 1] - ch[i - 2]) <= 0)
        return { ...base, state: 'triggered', reasons: [`Close beyond the prior ${num(p, 'len')}-bar ${L(dir) ? 'high' : 'low'} ${fp(ch[i - 1])}`], checks: [[`Volume ${f1(rv)}× ≥ ${num(p, 'vol')}×`, isNum(rv) ? rv >= num(p, 'vol') : null]], how: `${side(dir)} at market on the breakout close.` };
      const dist = (g * (ch[i] - s.c[i])) / Math.abs(s.c[i]);
      if (dist >= 0 && dist * 100 <= num(p, 'near'))
        return { ...base, state: 'forming', entryType: 'stop', entry: ch[i], anchor: argExt(s, i, num(p, 'len'), dir), reasons: [`Price ${(dist * 100).toFixed(2)}% from the ${num(p, 'len')}-bar ${L(dir) ? 'high' : 'low'} ${fp(ch[i])}`], waitingFor: [`A close beyond ${fp(ch[i])} on rising volume`], how: `Stop order at ${fp(ch[i])}.` };
    }
    return null;
  },
});

// ── Range trading (fade the edges in a range regime) ─────────────────────────

const rangeFade = make({
  id: 'range-fade',
  name: 'Range trading (fade the edges)',
  family: 'Mean reversion',
  summary: 'Only when the regime classifier says RANGE (ADX/ER/choppiness): buy a bullish rejection in the bottom 20% of the 30-bar range, sell a bearish rejection in the top 20%. Targets: midpoint, then the opposite edge.',
  style: ['day', 'swing'],
  minBars: 60,
  kind: 'reversion',
  params: [nParam('len', 'Range length', 30, 10, 200), nParam('edge', 'Edge zone (fraction of range)', 0.2, 0.05, 0.45, 0.05), nParam('minH', 'Min range height (ATR)', 2, 0.5, 10, 0.5), nParam('maxH', 'Max range height (ATR)', 8, 2, 30, 0.5)],
  prep: (s) => regimeSeries(s),
  at: (rg, s, i, p) => {
    const len = num(p, 'len');
    const a = s.atr(14)[i];
    if (rg.code[i] !== 0 || i < len + 1) return null;
    const top = s.hh(len)[i - 1];
    const bot = s.ll(len)[i - 1];
    const h = top - bot;
    if (!(h >= num(p, 'minH') * a && h <= num(p, 'maxH') * a)) return null;
    const ez = num(p, 'edge') * h;
    const mid = (top + bot) / 2;
    const out: Cand[] = [];
    for (const dir of DIRS) {
      const g = sg(dir);
      const edge = L(dir) ? bot : top;
      const inZone = (j: number) => (L(dir) ? s.l[j] <= bot + ez : s.h[j] >= top - ez);
      const trig = (j: number) => inZone(j) && g * (s.c[j] - s.o[j]) > 0 && g * (s.c[j] - s.c[j - 1]) > 0 && g * (s.c[j] - edge) >= 0;
      const ext = L(dir) ? Math.min(s.l[i], bot) : Math.max(s.h[i], top);
      const base = {
        dir,
        stop: ext - g * 0.3 * a,
        targets: [mid, (L(dir) ? top : bot) - g * 0.1 * h],
        noAutoTargets: true,
        reasons: [`Range regime (ADX ${f1(rg.adx[i])}, ER ${rg.er[i].toFixed(2)}, CHOP ${f1(rg.chop[i])})`, `${len}-bar range ${fp(bot)}–${fp(top)}`],
        invalidation: `A close outside the range beyond ${fp(edge)} (breakout → regime change).`,
        management: `Take 50% at the range midpoint ${fp(mid)} and move the stop to breakeven; exit the rest just inside the opposite edge. Exit at once on a close outside the range. Time stop: ${len} bars.`,
      };
      if (trig(i) && !trig(i - 1)) out.push({ ...base, state: 'triggered', reasons: [...base.reasons, `${L(dir) ? 'Bullish' : 'Bearish'} rejection in the ${L(dir) ? 'bottom' : 'top'} ${Math.round(num(p, 'edge') * 100)}% of the range`], how: `${side(dir)} at market on the rejection close.` });
      else if (inZone(i) && !trig(i))
        out.push({ ...base, state: 'forming', entryType: 'stop', entry: L(dir) ? s.h[i] : s.l[i], waitingFor: [`A ${L(dir) ? 'bullish' : 'bearish'} rejection close in the edge zone`], how: `${side(dir)} stop beyond this bar once a rejection prints.` });
    }
    return out;
  },
});

export const BREAKOUT_DETECTORS: Detector[] = [rangeBreakout, darvasBox, turtle('turtle-20', 'Turtle System 1 (20/10 Donchian)', 20, 10), turtle('turtle-55', 'Turtle System 2 (55/20 Donchian)', 55, 20), gapAndGo, nBarHigh, rangeFade];
