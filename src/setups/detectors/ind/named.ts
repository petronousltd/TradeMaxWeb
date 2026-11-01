/**
 * LIST B §2 — mechanical named retail systems: Turtle Soup, Holy Grail, 80-20, Larry Williams volatility
 * breakout, Connors RSI-2, IBS mean reversion, Al Brooks H1/H2 · L1/L2, Adam Grimes pullback and Anti,
 * Minervini VCP, Qullamaggie breakout + episodic pivot, Ross Cameron bull flag / micro pullback,
 * Oliver Velez 20 MA and elephant bars. (Stacey Burke, Trading Hub and ICT models live elsewhere.)
 */
import { Detector, Dir } from '../../types';
import { isNum, rollMax } from './math';
import { beyond, Cand, Family, wasExtended, fp, f1, make, mgmt, negOf, nParam, bParam, bool, num, pxView, PxView, rvol, sg, side, swingStop } from './frame';

const NS: Family = 'Named system';
const L = (d: Dir) => d === 'long';
const DIRS: Dir[] = ['long', 'short'];

// ── Turtle Soup (Raschke) ────────────────────────────────────────────────────

const turtleSoup = make({
  id: 'turtle-soup',
  name: 'Turtle Soup (fade failed 20-bar breakouts)',
  family: NS,
  summary: 'Raschke/Connors: price makes a new 20-bar low whose previous low is ≥ 4 bars old, then closes back above that old low (same bar or the next — "Plus One"). Mirror for highs.',
  style: ['day', 'swing'],
  minBars: 40,
  kind: 'reversion',
  params: [nParam('len', 'Channel length', 20, 5, 100), nParam('age', 'Min age of the prior extreme (bars)', 4, 1, 20)],
  prep: () => null,
  at: (_c, s, i, p) => {
    const len = num(p, 'len');
    if (i < len + 2) return null;
    for (const dir of DIRS) {
      const v = pxView(s, dir);
      const g = v.g;
      // prior extreme (low in the long view) of the len bars before bar k, with its index
      const prior = (k: number) => {
        let m = Infinity;
        let idx = -1;
        for (let j = k - len; j < k; j++)
          if (v.l[j] <= m) {
            m = v.l[j];
            idx = j;
          }
        return { m, idx };
      };
      const setup = (k: number) => {
        const pr = prior(k);
        return v.l[k] < pr.m && k - pr.idx >= num(p, 'age') ? pr : null;
      };
      const base = (k: number, old: number) => ({
        dir,
        stop: g * v.l[k] - g * 0.2 * s.atr(14)[i],
        reasons: [`New ${len}-bar ${L(dir) ? 'low' : 'high'} ${fp(g * v.l[k])} failed back through the prior ${L(dir) ? 'low' : 'high'} ${fp(g * old)}`],
        invalidation: `A close beyond the new extreme ${fp(g * v.l[k])}.`,
        management: mgmt(`${L(dir) ? 'under' : 'over'} a 2-bar trailing ${L(dir) ? 'low' : 'high'}`, 'Raschke: if there is no follow-through within 3 bars, exit.', 5),
      });
      const s0 = setup(i);
      if (s0 && v.c[i] > s0.m) return { ...base(i, s0.m), state: 'triggered', how: `${side(dir)} at market: the breakout failed on the same bar.` } as Cand;
      const s1 = setup(i - 1);
      if (s1 && v.c[i - 1] <= s1.m && v.c[i] > s1.m) return { ...base(i - 1, s1.m), state: 'triggered', how: `${side(dir)} at market (Turtle Soup Plus One: closed back through the old extreme on the next bar).` } as Cand;
      if (s0 && v.c[i] <= s0.m) return { ...base(i, s0.m), state: 'forming', entryType: 'stop', entry: g * s0.m, anchor: i, waitingFor: [`A close back ${L(dir) ? 'above' : 'below'} ${fp(g * s0.m)}`], how: `${side(dir)} stop at the old ${L(dir) ? 'low' : 'high'} ${fp(g * s0.m)}.`, expires: 2 } as Cand;
    }
    return null;
  },
});

// ── Holy Grail (Raschke) ─────────────────────────────────────────────────────

const holyGrail = make({
  id: 'holy-grail',
  name: 'Holy Grail (ADX > 30 + pullback to the 20 EMA)',
  family: NS,
  summary: 'Raschke: ADX(14) above 30 with DI in the trend direction; the first pullback that touches the 20 EMA sets up a buy stop above that bar\'s high (sell stop below for shorts). Triggers on the first close beyond it within 3 bars.',
  style: ['day', 'swing'],
  minBars: 60,
  kind: 'trend',
  params: [nParam('adx', 'Min ADX', 30, 15, 60), nParam('ema', 'EMA', 20, 5, 100), nParam('within', 'Trigger window (bars)', 3, 1, 10)],
  prep: (s, p) => ({ e: s.ema(num(p, 'ema')), dm: s.dmi(14), hh: s.hh(20), ll: s.ll(20) }),
  at: (c, s, i, p) => {
    for (const dir of DIRS) {
      const g = sg(dir);
      const strong = (j: number) => {
        let mx = 0;
        for (let k = Math.max(0, j - 5); k <= j; k++) mx = Math.max(mx, c.dm.adx[k]);
        return mx >= num(p, 'adx') && g * (c.dm.plus[j] - c.dm.minus[j]) > 0;
      };
      const touch = (j: number) => (L(dir) ? s.l[j] <= c.e[j] : s.h[j] >= c.e[j]) && strong(j) && wasExtended(s, c.e, j, dir);
      const lvl = (j: number) => (L(dir) ? s.h[j] : s.l[j]);
      const base = (t: number) => ({
        dir,
        stop: swingStop(s, i, dir, i - t + 3),
        targets: [L(dir) ? c.hh[t] : c.ll[t]],
        reasons: [`ADX ${f1(c.dm.adx[t])} (≥ ${num(p, 'adx')} recently) with ${L(dir) ? '+DI' : '−DI'} leading`, `Pullback touched the ${num(p, 'ema')} EMA`],
        invalidation: `No trigger within ${num(p, 'within')} bars, or a close beyond the EMA by > 1×ATR.`,
        management: mgmt(`${L(dir) ? 'under' : 'over'} the ${num(p, 'ema')} EMA`, `Raschke takes profit at the recent swing ${L(dir) ? 'high' : 'low'} (TP1).`),
      });
      for (let t = i - 1; t >= Math.max(1, i - num(p, 'within')); t--) {
        if (!touch(t)) continue;
        let first = true;
        for (let j = t + 1; j < i; j++) if (g * (s.c[j] - lvl(t)) > 0) first = false;
        if (first && g * (s.c[i] - lvl(t)) > 0) return { ...base(t), state: 'triggered', how: `${side(dir)} at market: price closed through the touch bar's ${L(dir) ? 'high' : 'low'} ${fp(lvl(t))}.` } as Cand;
        break;
      }
      if (touch(i)) return { ...base(i), state: 'forming', entryType: 'stop', entry: lvl(i), waitingFor: [`Price through this bar's ${L(dir) ? 'high' : 'low'} ${fp(lvl(i))}`], how: `${side(dir)} stop at ${fp(lvl(i))}.`, expires: num(p, 'within') } as Cand;
    }
    return null;
  },
});

// ── 80-20 (Raschke) ──────────────────────────────────────────────────────────

const eightyTwenty = make({
  id: 'raschke-80-20',
  name: '80-20 reversal',
  family: NS,
  summary: 'Raschke: a wide-range bar that opened in its top 20% and closed in its bottom 20%; the next bar trades below its low and then closes back above it → buy (mirror for shorts).',
  style: ['day'],
  minBars: 30,
  kind: 'reversion',
  params: [nParam('pct', 'Open/close zone (%)', 20, 5, 40), nParam('wide', 'Min range (× ATR)', 1, 0.5, 4, 0.1)],
  prep: () => null,
  at: (_c, s, i, p) => {
    const at = s.atr(14);
    const z = num(p, 'pct') / 100;
    for (const dir of DIRS) {
      const v = pxView(s, dir);
      const setup = (k: number) => {
        const r = v.h[k] - v.l[k];
        return r > 0 && r >= num(p, 'wide') * at[k - 1] && v.o[k] >= v.h[k] - z * r && v.c[k] <= v.l[k] + z * r;
      };
      const g = v.g;
      const base = (k: number) => ({
        dir,
        reasons: [`Setup bar opened in its ${L(dir) ? 'top' : 'bottom'} ${num(p, 'pct')}% and closed in its ${L(dir) ? 'bottom' : 'top'} ${num(p, 'pct')}% (range ${f1((v.h[k] - v.l[k]) / at[k - 1])}×ATR)`],
        invalidation: `No reversal back through ${fp(g * v.l[k])} by the close of the next bar.`,
        management: mgmt(`${L(dir) ? 'under' : 'over'} each prior bar`, 'Raschke: a day-trade — flatten by the session close if targets are not hit.', 3),
      });
      if (i >= 2 && setup(i - 1) && v.l[i] < v.l[i - 1] && v.c[i] > v.l[i - 1])
        return { ...base(i - 1), state: 'triggered', stop: g * v.l[i] - g * 0.1 * at[i], reasons: [...base(i - 1).reasons, `Next bar ran the low then closed back above ${fp(g * v.l[i - 1])}`], how: `${side(dir)} at market (Raschke used a stop at the prior ${L(dir) ? 'low' : 'high'}).` } as Cand;
      if (setup(i)) return { ...base(i), state: 'forming', entryType: 'stop', entry: g * v.l[i], stop: g * v.l[i] - g * 0.5 * at[i], anchor: i, waitingFor: [`Next bar to trade ${L(dir) ? 'below' : 'above'} ${fp(g * v.l[i])} and then back through it`], how: `After the next bar breaks the ${L(dir) ? 'low' : 'high'}, ${side(dir).toLowerCase()} stop back at ${fp(g * v.l[i])}.`, expires: 1 } as Cand;
    }
    return null;
  },
});

// ── Larry Williams volatility breakout ───────────────────────────────────────

const lwBreakout = make({
  id: 'lw-volatility-breakout',
  name: 'Larry Williams volatility breakout',
  family: NS,
  summary: 'Buy stop at open + 0.6 × prior bar range (sell stop at open − 0.6 × range), with the trend filter (prior close vs SMA20). Triggered when this bar traded through the level and closed beyond it; forming after an NR4 bar with the projected level.',
  style: ['day', 'swing'],
  minBars: 30,
  kind: 'breakout',
  params: [nParam('k', 'Range multiple', 0.6, 0.1, 2, 0.05), bParam('trend', 'Require trend filter (SMA20)', true)],
  prep: (s) => s.sma(20),
  at: (m20, s, i, p) => {
    if (i < 4) return null;
    const k = num(p, 'k');
    const a = s.atr(14)[i];
    const rng = s.h[i - 1] - s.l[i - 1];
    const up = s.o[i] + k * rng;
    const dn = s.o[i] - k * rng;
    const hitUp = s.h[i] >= up;
    const hitDn = s.l[i] <= dn;
    const out: Cand[] = [];
    for (const dir of DIRS) {
      const g = sg(dir);
      const tOk = !bool(p, 'trend') || g * (s.c[i - 1] - m20[i - 1]) > 0;
      const mg = mgmt(`${L(dir) ? 'under' : 'over'} each prior bar`, 'Larry Williams: exit on the first profitable open (bail-out) or after 3 bars.', 3);
      if (tOk && (L(dir) ? hitUp && !hitDn : hitDn && !hitUp) && g * (s.c[i] - (L(dir) ? up : dn)) > 0) {
        const lvl = L(dir) ? up : dn;
        const stop = L(dir) ? Math.min(s.l[i], s.o[i]) - 0.1 * a : Math.max(s.h[i], s.o[i]) + 0.1 * a;
        if (g * (s.c[i] - stop) > 0)
          out.push({ dir, state: 'triggered', entryType: 'stop', entry: lvl, stop, reasons: [`Price traded ${L(dir) ? 'above' : 'below'} open ${L(dir) ? '+' : '−'} ${k}×range (${fp(lvl)})`], how: `The ${side(dir).toLowerCase()} stop at ${fp(lvl)} filled during this bar.`, invalidation: 'Bar closed back through the open.', management: mg });
      }
      // forming: NR4 bar → project next bar's level from this close (re-anchor at the real open)
      let nr4 = true;
      const r0 = s.h[i] - s.l[i];
      for (let j = i - 3; j < i; j++) if (s.h[j] - s.l[j] <= r0) nr4 = false;
      if (nr4 && (!bool(p, 'trend') || g * (s.c[i] - m20[i]) > 0)) {
        const lvl = s.c[i] + g * k * r0;
        out.push({ dir, state: 'forming', entryType: 'stop', entry: lvl, stop: lvl - g * Math.max(r0, 0.5 * a), anchor: i, reasons: ['NR4 bar (narrowest range of 4) — volatility expansion likely', 'Trend filter agrees'], waitingFor: [`Next bar to trade ${k}×range (${fp(k * r0)}) ${L(dir) ? 'above' : 'below'} its open — level shown uses this close as the open estimate`], how: `At the next open, place a ${side(dir).toLowerCase()} stop at open ${L(dir) ? '+' : '−'} ${fp(k * r0)}.`, invalidation: 'Next bar does not reach the level.', management: mg, expires: 1 });
      }
    }
    return out;
  },
});

// ── Connors RSI-2 ────────────────────────────────────────────────────────────

const connors = make({
  id: 'connors-rsi2',
  name: 'Connors RSI-2',
  family: NS,
  summary: 'Above the 200 SMA, buy the close when RSI(2) drops below 10; exit on a close above the 5 SMA. Mirror below the 200 SMA with RSI(2) > 90. Volatility stop 2.5×ATR (Connors tested without stops).',
  style: ['swing'],
  minBars: 210,
  kind: 'reversion',
  fallbackAtr: 2.5,
  params: [nParam('rsi', 'RSI length', 2, 2, 5), nParam('lo', 'Entry level (long)', 10, 1, 30), nParam('trend', 'Trend SMA', 200, 50, 400), nParam('exit', 'Exit SMA', 5, 2, 20)],
  prep: (s, p) => ({ r: s.rsi(num(p, 'rsi')), t: s.sma(num(p, 'trend')), x: s.sma(num(p, 'exit')) }),
  at: (c, s, i, p) => {
    const lo = num(p, 'lo');
    const a = s.atr(14)[i];
    for (const dir of DIRS) {
      const g = sg(dir);
      if (!(g * (s.c[i] - c.t[i]) > 0)) continue;
      const lvl = L(dir) ? lo : 100 - lo;
      const ext = (j: number) => (L(dir) ? c.r[j] < lvl : c.r[j] > lvl);
      const base = {
        dir,
        stop: s.c[i] - g * 2.5 * a,
        targets: [c.x[i]],
        reasons: [`Close ${L(dir) ? 'above' : 'below'} SMA${num(p, 'trend')} (trend)`],
        invalidation: `A close ${L(dir) ? 'below' : 'above'} SMA${num(p, 'trend')}.`,
        management: `Connors exit: close the whole position on the first close ${L(dir) ? 'above' : 'below'} the ${num(p, 'exit')} SMA (now ${fp(c.x[i])}); TP levels are guides. Time stop: 10 bars. Do not add to losers.`,
      };
      if (ext(i) && !ext(i - 1)) return { ...base, state: 'triggered', reasons: [...base.reasons, `RSI(${num(p, 'rsi')}) ${f1(c.r[i])} ${L(dir) ? '<' : '>'} ${lvl}`], how: `${side(dir)} at the close (market on close).` } as Cand;
      if (!ext(i) && (L(dir) ? c.r[i] < 25 : c.r[i] > 75) && g * (c.r[i] - c.r[i - 1]) < 0)
        return { ...base, state: 'forming', entryType: 'limit', entry: L(dir) ? s.l[i] : s.h[i], reasons: [...base.reasons, `RSI(${num(p, 'rsi')}) falling toward ${lvl} (${f1(c.r[i])})`], waitingFor: [`A close with RSI(${num(p, 'rsi')}) ${L(dir) ? 'below' : 'above'} ${lvl}`], how: 'Buy the close of the bar that pushes RSI(2) through the level.', expires: 3 } as Cand;
    }
    return null;
  },
});

// ── IBS mean reversion ───────────────────────────────────────────────────────

const ibs = make({
  id: 'ibs-reversion',
  name: 'IBS mean reversion',
  family: NS,
  summary: 'Internal bar strength (close − low)/(high − low) below 0.2 on a down close → buy the close; exit on a close above the prior high or IBS > 0.8. Shorts only below the 200 SMA with IBS > 0.8 on an up close.',
  style: ['swing', 'day'],
  minBars: 30,
  kind: 'reversion',
  fallbackAtr: 2,
  params: [nParam('lo', 'Long IBS below', 0.2, 0.01, 0.5, 0.01), nParam('hi', 'Short IBS above', 0.8, 0.5, 0.99, 0.01)],
  prep: (s) => s.sma(200),
  at: (m200, s, i, p) => {
    const r = s.h[i] - s.l[i];
    if (!(r > 0) || i < 1) return null;
    const v = (s.c[i] - s.l[i]) / r;
    const a = s.atr(14)[i];
    const up = isNum(m200[i]) ? s.c[i] > m200[i] : null;
    if (v < num(p, 'lo') && s.c[i] < s.c[i - 1])
      return { dir: 'long', state: 'triggered', stop: s.c[i] - 2 * a, targets: [s.h[i]], noAutoTargets: false, reasons: [`IBS ${v.toFixed(2)} < ${num(p, 'lo')} on a down close`], checks: [['Above SMA200 (bull regime)', up]], how: 'Buy at the close.', invalidation: 'n/a — close-to-close entry.', management: 'Exit the whole position on the first close above this bar\'s high or when IBS > 0.8; volatility stop 2×ATR; time stop 5 bars.', meta: { ibs: Number(v.toFixed(3)) } } as Cand;
    if (v > num(p, 'hi') && s.c[i] > s.c[i - 1] && up === false)
      return { dir: 'short', state: 'triggered', stop: s.c[i] + 2 * a, targets: [s.l[i]], reasons: [`IBS ${v.toFixed(2)} > ${num(p, 'hi')} on an up close below SMA200`], how: 'Sell at the close.', invalidation: 'n/a — close-to-close entry.', management: 'Cover on the first close below this bar\'s low or when IBS < 0.2; volatility stop 2×ATR; time stop 5 bars.', meta: { ibs: Number(v.toFixed(3)) } } as Cand;
    return null;
  },
});

// ── Al Brooks H1/H2 · L1/L2 ──────────────────────────────────────────────────

interface Brooks {
  ev: Int8Array;
  cnt: Int8Array;
  inPB: Uint8Array;
  legHi: Float64Array;
  pbLo: Float64Array;
  pbStart: Int32Array;
}

/** Bar-counting pullback state machine on a (possibly negated) price view. */
function brooksState(v: PxView, e20: number[], e50: number[], hh10: number[]): Brooks {
  const n = v.c.length;
  const st: Brooks = { ev: new Int8Array(n), cnt: new Int8Array(n), inPB: new Uint8Array(n), legHi: new Float64Array(n).fill(NaN), pbLo: new Float64Array(n).fill(NaN), pbStart: new Int32Array(n).fill(-1) };
  let inPB = false;
  let legHi = NaN;
  let pbLo = Infinity;
  let cnt = 0;
  let armed = false;
  let start = -1;
  for (let i = 6; i < n; i++) {
    const trendUp = (j: number) => e20[j] > e20[j - 5] && e20[j] > e50[j];
    if (!inPB) {
      if (v.h[i] < v.h[i - 1] && v.h[i - 1] >= hh10[i - 1] && trendUp(i - 1)) {
        inPB = true;
        legHi = v.h[i - 1];
        pbLo = v.l[i];
        cnt = 0;
        armed = true;
        start = i;
      }
    } else if (v.h[i] > legHi) inPB = false;
    else {
      pbLo = Math.min(pbLo, v.l[i]);
      if (v.h[i] > v.h[i - 1] && armed) {
        cnt++;
        st.ev[i] = cnt;
        armed = false;
      } else if (v.h[i] < v.h[i - 1]) armed = true;
      if (v.c[i] < e50[i] || cnt >= 3 || i - start > 20) inPB = false;
    }
    st.inPB[i] = inPB ? 1 : 0;
    st.cnt[i] = cnt;
    st.legHi[i] = legHi;
    st.pbLo[i] = pbLo;
    st.pbStart[i] = start;
  }
  return st;
}

const brooks = make({
  id: 'brooks-h2-l2',
  name: 'Al Brooks H1/H2 · L1/L2',
  family: NS,
  summary: 'In a trend (EMA20 rising and above EMA50) a pullback starts with a lower high; each bar that trades above the prior bar\'s high after a new push down counts H1, H2. Signal on H1/H2 (H2 scores higher); mirror L1/L2 in downtrends.',
  style: ['scalp', 'day'],
  minBars: 70,
  kind: 'trend',
  params: [bParam('h1', 'Also signal H1/L1', true)],
  prep: (s) => {
    const mk = (dir: Dir) => {
      const v = pxView(s, dir);
      return brooksState(v, negOf(s, 'ema20', s.ema(20), dir), negOf(s, 'ema50', s.ema(50), dir), s.get(`hh10:${dir}`, () => rollMax(v.h, 10)));
    };
    return { long: s.get('brooks:long', () => mk('long')), short: s.get('brooks:short', () => mk('short')) };
  },
  at: (c, s, i, p) => {
    const a = s.atr(14)[i];
    for (const dir of DIRS) {
      const b = L(dir) ? c.long : c.short;
      const g = sg(dir);
      const tag = (k: number) => (L(dir) ? `H${k}` : `L${k}`);
      if (b.ev[i] === 2 || (b.ev[i] === 1 && bool(p, 'h1'))) {
        const k = b.ev[i];
        return {
          dir,
          state: 'triggered',
          stop: g * b.pbLo[i] - g * 0.1 * a,
          targets: [g * b.legHi[i]],
          reasons: [`${tag(k)}: ${k === 2 ? 'second' : 'first'} bar to trade beyond the prior bar in the pullback`, `Pullback ${L(dir) ? 'low' : 'high'} ${fp(g * b.pbLo[i])}, leg ${L(dir) ? 'high' : 'low'} ${fp(g * b.legHi[i])}`],
          checks: [[`${tag(2)} (second entry — higher probability)`, k === 2]],
          how: `${side(dir)} at market (Brooks enters on a stop 1 tick beyond the signal bar's ${L(dir) ? 'high' : 'low'} ${fp(L(dir) ? s.h[i - 1] : s.l[i - 1])}).`,
          invalidation: `Price breaks the pullback ${L(dir) ? 'low' : 'high'} ${fp(g * b.pbLo[i])}.`,
          management: mgmt(`${L(dir) ? 'under' : 'over'} the prior bar once TP1 fills`, `Scalp target = the prior ${L(dir) ? 'high' : 'low'} (TP1); swing the rest for a measured move.`),
          meta: { count: tag(k) },
        } as Cand;
      }
      if (b.inPB[i] && b.cnt[i] === 1)
        return {
          dir,
          state: 'forming',
          entryType: 'stop',
          entry: L(dir) ? s.h[i] : s.l[i],
          anchor: b.pbStart[i],
          stop: g * b.pbLo[i] - g * 0.1 * a,
          targets: [g * b.legHi[i]],
          reasons: [`${tag(1)} done; pullback continuing in a ${L(dir) ? 'bull' : 'bear'} trend`],
          waitingFor: [`${tag(2)}: a bar trading ${L(dir) ? 'above' : 'below'} the prior bar's ${L(dir) ? 'high' : 'low'} after this push`],
          how: `Keep a ${side(dir).toLowerCase()} stop 1 tick beyond each new signal bar.`,
          invalidation: `Pullback breaks ${fp(g * b.pbLo[i])} or price closes ${L(dir) ? 'below' : 'above'} EMA50.`,
          management: mgmt('under the prior bar'),
          expires: 10,
        } as Cand;
    }
    return null;
  },
});

// ── Adam Grimes pullback and Anti ────────────────────────────────────────────

const grimesPb = make({
  id: 'grimes-pullback',
  name: 'Adam Grimes pullback',
  family: NS,
  summary: 'A momentum thrust (close outside Keltner EMA20 ± 2.25×ATR) followed by a 2+ bar pullback of ≥ 0.75×ATR that holds the opposite band; enter on the first close beyond the prior bar\'s extreme.',
  style: ['day', 'swing'],
  minBars: 60,
  kind: 'trend',
  params: [nParam('mult', 'Keltner ATR multiple', 2.25, 1, 4, 0.05), nParam('window', 'Max bars since thrust', 20, 5, 60)],
  prep: (s, p) => s.keltner(20, num(p, 'mult'), 20),
  at: (k, s, i, p) => {
    const a = s.atr(14)[i];
    for (const dir of DIRS) {
      const v = pxView(s, dir);
      const g = v.g;
      const up = negOf(s, `kcu:${num(p, 'mult')}`, L(dir) ? k.upper : k.lower, dir);
      const lo = negOf(s, `kcl:${num(p, 'mult')}`, L(dir) ? k.lower : k.upper, dir);
      let t = -1;
      for (let j = i - 2; j >= Math.max(1, i - num(p, 'window')); j--)
        if (v.c[j] > up[j]) {
          t = j;
          break;
        }
      if (t < 0) continue;
      const stateAt = (j: number) => {
        let legHi = -Infinity;
        let pbLow = Infinity;
        for (let q = t; q <= j - 1; q++) legHi = Math.max(legHi, v.h[q]);
        for (let q = t + 1; q <= j; q++) pbLow = Math.min(pbLow, v.l[q]);
        let held = true;
        for (let q = t + 1; q <= j; q++) if (v.c[q] < lo[q]) held = false;
        return { legHi, pbLow, ok: held && j - t >= 2 && legHi - pbLow >= 0.75 * a };
      };
      const trig = (j: number) => {
        const st = stateAt(j);
        return st.ok && v.c[j] > v.h[j - 1] && v.c[j] < st.legHi;
      };
      let prior = false;
      for (let j = t + 2; j < i; j++) if (trig(j)) prior = true;
      if (prior) continue;
      const st = stateAt(i);
      const base = {
        dir,
        stop: g * st.pbLow - g * 0.2 * a,
        targets: [g * st.legHi],
        reasons: [`Momentum thrust outside Keltner ${i - t} bars ago`, `Pullback of ${f1((st.legHi - st.pbLow) / a)}×ATR held the opposite band`],
        invalidation: `Pullback extends beyond ${fp(g * st.pbLow)} or closes outside the opposite Keltner band.`,
        management: mgmt(`${L(dir) ? 'under' : 'over'} the pullback extreme, then the EMA20`, 'Grimes: first target is a retest of the thrust extreme; expect failure if it stalls there.'),
      };
      if (trig(i)) return { ...base, state: 'triggered', how: `${side(dir)} at market on the first close beyond the prior bar.` } as Cand;
      if (st.ok && st.legHi - v.c[i] > 0) return { ...base, state: 'forming', entryType: 'stop', entry: g * v.h[i], anchor: t, waitingFor: [`A close beyond the prior bar's ${L(dir) ? 'high' : 'low'}`], how: 'Trail the entry stop one bar beyond each pullback bar.', expires: num(p, 'window') } as Cand;
    }
    return null;
  },
});

const grimesAnti = make({
  id: 'grimes-anti',
  name: 'Adam Grimes Anti',
  family: NS,
  summary: '3-10 oscillator with 16-SMA slow line: the slow line rising (falling) while the fast line pulls back ≥ 2 bars, then hooks back → enter with the slow line.',
  style: ['day', 'swing'],
  minBars: 50,
  kind: 'trend',
  params: [],
  prep: (s) =>
    s.get('anti', () => {
      const a = s.sma(3);
      const b = s.sma(10);
      const fast = a.map((x, i) => x - b[i]);
      let slow: number[] = [];
      // SMA(16) of fast (NaN-aware via library sma semantics)
      const n = fast.length;
      slow = new Array<number>(n).fill(NaN);
      let sum = 0;
      let cnt = 0;
      for (let i = 0; i < n; i++) {
        if (isNum(fast[i])) {
          sum += fast[i];
          cnt++;
        }
        if (i >= 16 && isNum(fast[i - 16])) {
          sum -= fast[i - 16];
          cnt--;
        }
        if (cnt === 16) slow[i] = sum / 16;
      }
      return { fast, slow };
    }),
  at: (c, s, i) => {
    if (i < 5 || !isNum(c.slow[i - 3])) return null;
    const f = c.fast;
    for (const dir of DIRS) {
      const g = sg(dir);
      const slowUp = g * (c.slow[i] - c.slow[i - 3]) > 0;
      const pulled = g * (f[i - 1] - f[i - 2]) < 0 && g * (f[i - 2] - f[i - 3]) < 0;
      const base = { dir, stop: swingStop(s, i, dir, 5), invalidation: 'The slow line turns against the trade.', management: mgmt(`${L(dir) ? 'under' : 'over'} the prior bar`, 'Grimes Anti is a short-term trade: take most of it at TP1 within ~5 bars.', 8) };
      if (slowUp && pulled && g * (f[i] - f[i - 1]) > 0) return { ...base, state: 'triggered', reasons: [`Slow line (16) ${L(dir) ? 'rising' : 'falling'}`, 'Fast 3-10 line pulled back 2+ bars and hooked back'], checks: [[`Price closed beyond the prior bar's ${L(dir) ? 'high' : 'low'}`, g * (s.c[i] - (L(dir) ? s.h[i - 1] : s.l[i - 1])) > 0]], how: `${side(dir)} at market on the hook.` } as Cand;
      if (slowUp && g * (f[i] - f[i - 1]) < 0 && g * (f[i - 1] - f[i - 2]) < 0) return { ...base, state: 'forming', entryType: 'stop', entry: L(dir) ? s.h[i] : s.l[i], reasons: ['Slow line trending, fast line pulling back'], waitingFor: ['The fast line to hook back'], how: 'Stop entry beyond this bar.' } as Cand;
    }
    return null;
  },
});

// ── Minervini VCP (long) ─────────────────────────────────────────────────────

const vcp = make({
  id: 'minervini-vcp',
  name: 'Minervini VCP (volatility contraction pattern)',
  family: NS,
  summary: 'Stage-2 uptrend (close > SMA50 > SMA200, SMA200 rising) with ≥ 2 successively smaller pullbacks inside a 60-bar base, the last ≤ 10% deep, volume drying up; buy the close above the last contraction high (pivot) on expanding volume.',
  style: ['swing', 'position'],
  minBars: 230,
  kind: 'breakout',
  params: [nParam('base', 'Base length', 60, 20, 200), nParam('n', 'Min contractions', 2, 2, 5), nParam('last', 'Max last contraction (%)', 10, 2, 30), nParam('dry', 'Dry-up volume (× 50-bar avg)', 0.8, 0.3, 1.5, 0.05), nParam('vol', 'Breakout volume (× avg)', 1.4, 1, 5, 0.1)],
  prep: (s) => ({ m50: s.sma(50), m200: s.sma(200), piv: s.pivotList(3, 3), v50: s.sma(50, 'v') }),
  at: (c, s, i, p) => {
    const pattern = (end: number) => {
      if (!(s.c[end] > c.m50[end] && c.m50[end] > c.m200[end] && c.m200[end] > c.m200[end - 20])) return null;
      const from = end - num(p, 'base');
      const hi = c.piv.hi.filter((k) => k >= from && k + 3 <= end);
      const lo = c.piv.lo.filter((k) => k >= from && k + 3 <= end);
      const depths: { h: number; l: number; hIdx: number; d: number }[] = [];
      for (const hk of hi) {
        const nextHi = hi.find((x) => x > hk) ?? end + 1;
        let lk = -1;
        for (const x of lo) if (x > hk && x < nextHi && (lk < 0 || s.l[x] < s.l[lk])) lk = x;
        if (lk >= 0) depths.push({ h: s.h[hk], l: s.l[lk], hIdx: hk, d: (s.h[hk] - s.l[lk]) / s.h[hk] });
      }
      if (depths.length < num(p, 'n')) return null;
      const tail = depths.slice(-num(p, 'n'));
      for (let k = 1; k < tail.length; k++) if (!(tail[k].d < tail[k - 1].d * 0.9)) return null;
      const last = tail[tail.length - 1];
      if (last.d * 100 > num(p, 'last')) return null;
      // the pivot must be the high of the last contraction and still unbroken
      for (let j = last.hIdx + 1; j < end; j++) if (s.c[j] > last.h) return null;
      return { last, tail };
    };
    const a = s.atr(14)[i];
    const dryUp = (end: number) => {
      if (!s.hasVolume) return null;
      let v = 0;
      for (let j = end - 4; j <= end; j++) v += s.v[j];
      return v / 5 <= num(p, 'dry') * c.v50[end];
    };
    const pv = pattern(i - 1);
    if (pv && s.c[i] > pv.last.h) {
      const rv = rvol(s, i, 50);
      return {
        dir: 'long',
        state: 'triggered',
        stop: beyond(s, i, 'long', pv.last.l),
        reasons: [`VCP: ${pv.tail.map((x) => (x.d * 100).toFixed(1) + '%').join(' → ')} contractions`, `Close above the pivot ${fp(pv.last.h)}`],
        checks: [
          [`Volume dried up before the break`, dryUp(i - 1)],
          [`Breakout volume ${f1(rv)}× ≥ ${num(p, 'vol')}×`, isNum(rv) ? rv >= num(p, 'vol') : null],
        ],
        how: 'Buy at market on the pivot breakout (Minervini buys as it clears the pivot).',
        invalidation: `A close back below the pivot ${fp(pv.last.h)} on heavy volume.`,
        management: mgmt('under the 21 EMA (the 50 SMA for position trades)', 'Minervini: never let a 2R gain turn into a loss; sell into strength at +20–25%.'),
        meta: { pivot: pv.last.h },
      } as Cand;
    }
    const pn = pattern(i);
    if (pn && s.c[i] <= pn.last.h && s.c[i] >= pn.last.h - 2 * a)
      return {
        dir: 'long',
        state: 'forming',
        entryType: 'stop',
        entry: pn.last.h,
        anchor: pn.last.hIdx,
        stop: beyond(s, i, 'long', pn.last.l),
        reasons: [`VCP forming: ${pn.tail.map((x) => (x.d * 100).toFixed(1) + '%').join(' → ')}`, 'Stage-2 trend template holds'],
        checks: [[`Volume drying up`, dryUp(i)]],
        waitingFor: [`A close above the pivot ${fp(pn.last.h)} on ≥ ${num(p, 'vol')}× volume`],
        how: `Buy stop at the pivot ${fp(pn.last.h)}.`,
        invalidation: `Price undercuts the last contraction low ${fp(pn.last.l)}.`,
        management: mgmt('under the 21 EMA'),
        expires: 20,
      } as Cand;
    return null;
  },
});

// ── Qullamaggie breakout swing (long) ────────────────────────────────────────

const qullaBreakout = make({
  id: 'qullamaggie-breakout',
  name: 'Qullamaggie breakout swing',
  family: NS,
  summary: 'A prior run of ≥ 30% (within 60 bars), then an 8–40 bar orderly consolidation that holds above the 20 EMA and tightens; buy the first close above the consolidation high with volume; stop at the breakout bar low.',
  style: ['swing'],
  minBars: 120,
  kind: 'breakout',
  params: [nParam('move', 'Prior move (%)', 30, 5, 300), nParam('minC', 'Min consolidation bars', 8, 3, 60), nParam('maxC', 'Max consolidation bars', 40, 10, 120), nParam('depth', 'Max consolidation depth (%)', 25, 3, 50), nParam('vol', 'Breakout volume (× avg)', 1.5, 1, 5, 0.1)],
  prep: (s) => ({ e20: s.ema(20), ll60: s.ll(60) }),
  at: (c, s, i, p) => {
    const a = s.atr(14)[i];
    const setupAt = (end: number) => {
      let m = -1;
      for (let j = end - num(p, 'maxC') + 1; j <= end; j++) if (j >= 0 && (m < 0 || s.h[j] >= s.h[m])) m = j;
      if (m < 0 || end - m < num(p, 'minC')) return null;
      const top = s.h[m];
      if (!(top / c.ll60[m] - 1 >= num(p, 'move') / 100)) return null;
      let lo = Infinity;
      for (let j = m; j <= end; j++) lo = Math.min(lo, s.l[j]);
      if ((top - lo) / top > num(p, 'depth') / 100) return null;
      let tightHi = -Infinity;
      let tightLo = Infinity;
      for (let j = end - 4; j <= end; j++) {
        tightHi = Math.max(tightHi, s.h[j]);
        tightLo = Math.min(tightLo, s.l[j]);
      }
      return { m, top, lo, tight: tightHi - tightLo <= 0.6 * (top - lo), above20: s.c[end] > c.e20[end] };
    };
    const st = setupAt(i - 1);
    if (st && s.c[i] > st.top) {
      const rv = rvol(s, i);
      const lod = s.l[i] - 0.1 * a;
      return {
        dir: 'long',
        state: 'triggered',
        stop: s.c[i] - lod <= 2 * a ? lod : swingStop(s, i, 'long', 5),
        reasons: [`Prior run ≥ ${num(p, 'move')}% into ${fp(st.top)}`, `${i - st.m - 1}-bar consolidation, depth ${(((st.top - st.lo) / st.top) * 100).toFixed(1)}%`, `Close above ${fp(st.top)}`],
        checks: [
          ['Consolidation tightened into the breakout', st.tight],
          ['Held above the 20 EMA', st.above20],
          [`Breakout volume ${f1(rv)}× ≥ ${num(p, 'vol')}×`, isNum(rv) ? rv >= num(p, 'vol') : null],
        ],
        how: 'Buy at market on the breakout close (Qullamaggie buys the opening-range high on the breakout day; stop = low of day).',
        invalidation: 'A close back inside the consolidation below its midpoint.',
        management: 'Sell 1/3–1/2 after 3–5 bars or at TP1 and move the stop to breakeven; trail the rest with the 10 EMA (fast movers) or 20 EMA — exit on the first close below it.',
      } as Cand;
    }
    const sn = setupAt(i);
    if (sn && sn.top - s.c[i] <= a && sn.top - s.c[i] >= 0)
      return {
        dir: 'long',
        state: 'forming',
        entryType: 'stop',
        entry: sn.top,
        anchor: sn.m,
        stop: swingStop(s, i, 'long', 5),
        reasons: [`Prior run ≥ ${num(p, 'move')}%`, `${i - sn.m}-bar consolidation near its high`],
        checks: [['Tightening', sn.tight], ['Above the 20 EMA', sn.above20]],
        waitingFor: [`A close above ${fp(sn.top)} on ≥ ${num(p, 'vol')}× volume`],
        how: `Buy stop at ${fp(sn.top)}; stop at the breakout bar's low.`,
        invalidation: 'Consolidation breaks down or closes below the 20 EMA.',
        management: 'Sell 1/3–1/2 after 3–5 bars; trail the rest with the 10/20 EMA.',
        expires: 20,
      } as Cand;
    return null;
  },
});

// ── Episodic pivot ───────────────────────────────────────────────────────────

const episodicPivot = make({
  id: 'episodic-pivot',
  name: 'Qullamaggie episodic pivot',
  family: NS,
  summary: 'A ≥ 8% gap on ≥ 3× relative volume (50-bar) without a large prior run; triggered on a strong close (upper half, above the open) or a later close above the gap bar\'s high while the gap holds; stop at the gap bar low.',
  style: ['swing', 'day'],
  risk: 'elevated',
  minBars: 70,
  kind: 'breakout',
  params: [nParam('gap', 'Min gap (%)', 8, 2, 50, 0.5), nParam('rvol', 'Min relative volume', 3, 1.5, 20, 0.5), nParam('prior', 'Max prior 60-bar run (%)', 50, 10, 300)],
  prep: () => null,
  at: (_c, s, i, p) => {
    const a = s.atr(14)[i];
    for (const dir of DIRS) {
      const v = pxView(s, dir);
      const g = v.g;
      const isEp = (k: number) => {
        if (k < 61) return false;
        const gap = (v.o[k] - v.c[k - 1]) / Math.abs(v.c[k - 1]);
        if (gap * 100 < num(p, 'gap')) return false;
        const rv = rvol(s, k, 50);
        if (isNum(rv) && rv < num(p, 'rvol')) return false;
        let lo = Infinity;
        for (let j = k - 60; j < k; j++) lo = Math.min(lo, v.l[j]);
        return (v.c[k - 1] - lo) / Math.abs(lo) <= num(p, 'prior') / 100;
      };
      const strong = (k: number) => v.c[k] > v.o[k] && v.c[k] >= (v.h[k] + v.l[k]) / 2;
      const base = (k: number) => ({
        dir,
        stop: g * v.l[k] - g * 0.1 * a,
        reasons: [`Gap ${L(dir) ? 'up' : 'down'} ${((100 * (v.o[k] - v.c[k - 1])) / Math.abs(v.c[k - 1])).toFixed(1)}% on ${f1(rvol(s, k, 50))}× volume (episodic pivot)`],
        invalidation: `Gap fills (back to ${fp(g * v.c[k - 1])}).`,
        management: 'Sell 1/3–1/2 after 3–5 bars or at TP1, move the stop to breakeven, trail the rest with the 10/20 EMA (exit on the first close beyond it).',
      });
      if (isEp(i) && strong(i)) return { ...base(i), state: 'triggered', how: `${side(dir)} at market: the gap bar closed strong.` } as Cand;
      for (let k = i - 1; k >= i - 3 && k > 0; k--) {
        if (!isEp(k)) continue;
        let held = true;
        let first = -1;
        for (let j = k + 1; j <= i; j++) {
          if (v.l[j] <= v.c[k - 1]) held = false;
          if (first < 0 && v.c[j] > v.h[k]) first = j;
        }
        if (!held || strong(k)) break;
        if (first === i) return { ...base(k), state: 'triggered', how: `${side(dir)} at market: close through the gap bar's ${L(dir) ? 'high' : 'low'}.` } as Cand;
        break;
      }
      if (isEp(i) && !strong(i)) return { ...base(i), state: 'forming', entryType: 'stop', entry: g * v.h[i], anchor: i, waitingFor: [`A close beyond the gap bar's ${L(dir) ? 'high' : 'low'} ${fp(g * v.h[i])}`], how: `${side(dir)} stop at ${fp(g * v.h[i])}.`, expires: 3 } as Cand;
    }
    return null;
  },
});

// ── Ross Cameron bull flag / micro pullback ──────────────────────────────────

const bullFlag = make({
  id: 'bull-flag',
  name: 'Ross Cameron bull flag / micro pullback',
  family: NS,
  summary: 'A pole of ≥ 3×ATR within 6 bars, then a 1–6 bar flag retracing ≤ 50% on lighter volume; buy the first close above the prior bar\'s high ("first candle to make a new high"). Mirror bear flag.',
  style: ['scalp', 'day'],
  risk: 'elevated',
  minBars: 30,
  kind: 'trend',
  params: [nParam('pole', 'Min pole (ATR)', 3, 1, 10, 0.5), nParam('poleBars', 'Max pole bars', 6, 2, 20), nParam('flagMax', 'Max flag bars', 6, 1, 20), nParam('retrace', 'Max retrace', 0.5, 0.2, 0.8, 0.05)],
  prep: () => null,
  at: (_c, s, i, p) => {
    const at = s.atr(14);
    for (const dir of DIRS) {
      const v = pxView(s, dir);
      const g = v.g;
      const flagAt = (end: number, incl: boolean) => {
        // pole top = highest high within the flag window before `end` (exclusive when incl = false)
        const last = incl ? end : end - 1;
        let pt = -1;
        for (let j = last - num(p, 'flagMax'); j < last; j++) if (j >= 1 && (pt < 0 || v.h[j] >= v.h[pt])) pt = j;
        if (pt < 0 || last - pt < 1 || v.h[last] >= v.h[pt]) return null;
        for (let j = pt + 1; j <= last; j++) if (v.h[j] >= v.h[pt]) return null;
        let ps = pt;
        for (let j = pt - num(p, 'poleBars'); j <= pt; j++) if (j >= 0 && v.l[j] < v.l[ps]) ps = j;
        const pole = v.h[pt] - v.l[ps];
        if (pole < num(p, 'pole') * at[pt]) return null;
        let fl = Infinity;
        let fh = -Infinity;
        for (let j = pt + 1; j <= last; j++) {
          fl = Math.min(fl, v.l[j]);
          fh = Math.max(fh, v.h[j]);
        }
        if ((v.h[pt] - fl) / pole > num(p, 'retrace')) return null;
        let volOk: boolean | null = null;
        if (s.hasVolume) {
          let pv = 0;
          let fv = 0;
          for (let j = ps; j <= pt; j++) pv += s.v[j];
          for (let j = pt + 1; j <= last; j++) fv += s.v[j];
          volOk = fv / (last - pt) < pv / (pt - ps + 1);
        }
        return { pt, ps, pole, fl, fh, volOk };
      };
      const f = flagAt(i, false);
      if (f && v.c[i] > v.h[i - 1]) {
        let first = true;
        for (let j = f.pt + 2; j < i; j++) if (v.c[j] > v.h[j - 1]) first = false;
        if (first)
          return {
            dir,
            state: 'triggered',
            stop: g * f.fl - g * 0.1 * at[i],
            targets: [g * v.h[f.pt], g * (v.c[i] + f.pole)],
            reasons: [`Pole ${f1(f.pole / at[f.pt])}×ATR, ${i - 1 - f.pt}-bar flag retracing ${(((v.h[f.pt] - f.fl) / f.pole) * 100).toFixed(0)}%`, `First close beyond the prior bar's ${L(dir) ? 'high' : 'low'}`],
            checks: [['Flag on lighter volume than the pole', f.volOk]],
            how: `${side(dir)} at market (Cameron buys the first candle to make a new high).`,
            invalidation: `Price breaks the flag ${L(dir) ? 'low' : 'high'} ${fp(g * f.fl)}.`,
            management: mgmt(`${L(dir) ? 'under' : 'over'} each prior 1-bar ${L(dir) ? 'low' : 'high'} / the 9 EMA`, `Cameron: sell half into the first push to the pole ${L(dir) ? 'high' : 'low'}; never let it turn red.`, 8),
          } as Cand;
      }
      const fn = flagAt(i, true);
      if (fn)
        return {
          dir,
          state: 'forming',
          entryType: 'stop',
          entry: g * v.h[i],
          anchor: fn.pt,
          stop: g * fn.fl - g * 0.1 * at[i],
          targets: [g * v.h[fn.pt]],
          reasons: [`Pole ${f1(fn.pole / at[fn.pt])}×ATR; flag pulling back ${(((v.h[fn.pt] - fn.fl) / fn.pole) * 100).toFixed(0)}%`],
          checks: [['Flag on lighter volume', fn.volOk]],
          waitingFor: [`A close beyond this bar's ${L(dir) ? 'high' : 'low'} ${fp(g * v.h[i])}`],
          how: `${side(dir)} stop 1 tick beyond the current bar; move it to each new bar while the flag continues.`,
          invalidation: `Retrace beyond ${Math.round(num(p, 'retrace') * 100)}% of the pole or below the flag ${L(dir) ? 'low' : 'high'}.`,
          management: mgmt('under each prior bar'),
          expires: num(p, 'flagMax'),
        } as Cand;
    }
    return null;
  },
});

// ── Oliver Velez 20 MA and elephant bar ──────────────────────────────────────

const velez20 = make({
  id: 'velez-20ma',
  name: 'Oliver Velez 20 MA pullback',
  family: NS,
  summary: 'Rising 20 SMA: a pullback bar tags the 20 MA and closes as a bullish reversal bar (top 40% of its range) — that is the setup; the trigger is a later close above its high (within 3 bars). Mirror for a falling 20 MA.',
  style: ['day', 'swing'],
  minBars: 40,
  kind: 'trend',
  params: [nParam('len', 'MA length', 20, 5, 100), nParam('tol', 'Tag tolerance (ATR)', 0.2, 0, 1, 0.05), nParam('within', 'Trigger window (bars)', 3, 1, 10)],
  prep: (s, p) => ({ m: s.sma(num(p, 'len')), m200: s.sma(200) }),
  at: (c, s, i, p) => {
    const at = s.atr(14);
    for (const dir of DIRS) {
      const g = sg(dir);
      const sig = (j: number) => {
        if (j < 4 || !isNum(c.m[j - 3])) return false;
        const r = s.h[j] - s.l[j];
        const tagged = L(dir) ? s.l[j] <= c.m[j] + num(p, 'tol') * at[j] && s.l[j] >= c.m[j] - at[j] : s.h[j] >= c.m[j] - num(p, 'tol') * at[j] && s.h[j] <= c.m[j] + at[j];
        const rev = r > 0 && g * (s.c[j] - s.o[j]) > 0 && (L(dir) ? (s.c[j] - s.l[j]) / r >= 0.6 : (s.h[j] - s.c[j]) / r >= 0.6);
        return g * (c.m[j] - c.m[j - 3]) >= 0.05 * at[j] && tagged && rev && g * (s.c[j] - c.m[j]) > 0 && wasExtended(s, c.m, j, dir);
      };
      const ext = (j: number) => (L(dir) ? s.h[j] : s.l[j]);
      const base = (k: number) => ({
        dir,
        stop: beyond(s, i, dir, L(dir) ? s.l[k] : s.h[k], 0.1),
        reasons: [`${num(p, 'len')} MA ${L(dir) ? 'rising' : 'falling'}; reversal bar off the MA`],
        checks: [[`Price ${L(dir) ? 'above' : 'below'} the 200 MA`, isNum(c.m200[i]) ? g * (s.c[i] - c.m200[i]) > 0 : null] as [string, boolean | null]],
        invalidation: `A close beyond the ${num(p, 'len')} MA against the trade before entry.`,
        management: mgmt(`${L(dir) ? 'under' : 'over'} the ${num(p, 'len')} MA`, 'Velez: exit when price closes on the wrong side of the 20 MA.'),
      });
      for (let k = i - 1; k >= Math.max(1, i - num(p, 'within')); k--) {
        if (!sig(k)) continue;
        let first = true;
        for (let j = k + 1; j < i; j++) if (g * (s.c[j] - ext(k)) > 0) first = false;
        if (first && g * (s.c[i] - ext(k)) > 0) return { ...base(k), state: 'triggered', how: `${side(dir)} at market: close through the reversal bar's ${L(dir) ? 'high' : 'low'} ${fp(ext(k))}.` } as Cand;
        break;
      }
      if (sig(i)) return { ...base(i), state: 'forming', entryType: 'stop', entry: ext(i), anchor: i, waitingFor: [`Price through the reversal bar's ${L(dir) ? 'high' : 'low'} ${fp(ext(i))}`], how: `${side(dir)} stop at ${fp(ext(i))}.`, expires: num(p, 'within') } as Cand;
    }
    return null;
  },
});

const elephant = make({
  id: 'elephant-bar',
  name: 'Oliver Velez elephant bar',
  family: NS,
  summary: 'An "elephant" bar: range ≥ 2× the 20-bar average, body ≥ 70% of the range, closing in its top 20% and through the 10-bar high (ignition) → enter with it; stop just beyond the bar\'s midpoint.',
  style: ['scalp', 'day'],
  minBars: 30,
  kind: 'breakout',
  params: [nParam('mult', 'Range multiple', 2, 1.2, 5, 0.1), nParam('body', 'Min body (fraction)', 0.7, 0.4, 1, 0.05), nParam('close', 'Close zone (fraction)', 0.2, 0.05, 0.5, 0.05), nParam('brk', 'Breakout lookback', 10, 2, 50)],
  prep: (s) => s.get('rangeSma20', () => {
    const r = s.h.map((h, i) => h - s.l[i]);
    const out = new Array<number>(r.length).fill(NaN);
    let sum = 0;
    for (let i = 0; i < r.length; i++) {
      sum += r[i];
      if (i >= 20) sum -= r[i - 20];
      if (i >= 19) out[i] = sum / 20;
    }
    return out;
  }),
  at: (avg, s, i, p) => {
    const r = s.h[i] - s.l[i];
    if (!(r > 0) || !isNum(avg[i - 1])) return null;
    const body = Math.abs(s.c[i] - s.o[i]);
    if (r < num(p, 'mult') * avg[i - 1] || body < num(p, 'body') * r) return null;
    const a = s.atr(14)[i];
    const brk = num(p, 'brk');
    for (const dir of DIRS) {
      const g = sg(dir);
      const zone = L(dir) ? s.c[i] >= s.h[i] - num(p, 'close') * r : s.c[i] <= s.l[i] + num(p, 'close') * r;
      const prior = L(dir) ? s.hh(brk)[i - 1] : s.ll(brk)[i - 1];
      if (g * (s.c[i] - s.o[i]) > 0 && zone && g * (s.c[i] - prior) > 0) {
        const mid = (s.h[i] + s.l[i]) / 2;
        return {
          dir,
          state: 'triggered',
          stop: mid - g * 0.1 * a,
          reasons: [`Elephant bar: range ${f1(r / avg[i - 1])}× average, body ${Math.round((100 * body) / r)}%`, `Closed through the ${brk}-bar ${L(dir) ? 'high' : 'low'} ${fp(prior)}`],
          how: `${side(dir)} at market on the close (conservative: a limit at the bar's 50% ${fp(mid)} is not used here — stop sits beyond it).`,
          invalidation: `The next bar closes back beyond the elephant bar's midpoint ${fp(mid)}.`,
          management: mgmt(`${L(dir) ? 'under' : 'over'} each prior bar`, 'Velez: no follow-through on the next bar = exit.', 5),
        } as Cand;
      }
    }
    return null;
  },
});

export const NAMED_DETECTORS: Detector[] = [turtleSoup, holyGrail, eightyTwenty, lwBreakout, connors, ibs, brooks, grimesPb, grimesAnti, vcp, qullaBreakout, episodicPivot, bullFlag, velez20, elephant];

