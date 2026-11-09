// Casper SMC "1 Minute Scalping Strategy" (TikTok @rashysk) — RESEARCH ONLY, not used by the app.
// Rules from the video: at 9:00 New York, mark the high / low of the 9:00 5-minute candle. On the 1-minute, wait for
// a break of the range that leaves a FAIR VALUE GAP outside the range (wicks alone don't count). Entry at the close of
// the FVG's third candle; stop at the candle that closed outside the range; target 2R.
// "Bounce rule": instead, wait for price to tap the FVG, then an engulfing candle away from it; entry at its close,
// stop just below (above) it, target 2R. One trade per day; entries until 11:00 NY, flat by 16:00 NY.
// Data: 1-minute klines from Binance's public market-data API (cached). Costs: taker fee + slippage per side.
//   npx vite-node scripts/casperStudy.ts
import fs from 'node:fs';

const SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'PAXGUSDT'];
const DAYS = 120;
const FEE_SIDE = 0.0005; // 0.05 % taker per side
const SLIP_SIDE = 0.0001; // 0.01 % slippage per side
type B = { t: number; o: number; h: number; l: number; c: number };

async function load(sym: string): Promise<B[]> {
  const dir = 'research-data/klines1m';
  const file = `${dir}/${sym}.json`;
  if (fs.existsSync(file)) {
    const cached = JSON.parse(fs.readFileSync(file, 'utf8')) as B[];
    if (cached.length && Date.now() - cached[cached.length - 1].t < 2 * 86_400_000) return cached;
  }
  fs.mkdirSync(dir, { recursive: true });
  const out: B[] = [];
  let start = Date.now() - DAYS * 86_400_000;
  while (start < Date.now() - 60_000) {
    const url = `https://data-api.binance.vision/api/v3/klines?symbol=${sym}&interval=1m&startTime=${start}&limit=1000`;
    let rows: unknown[][] = [];
    for (let a = 0; a < 4; a++) {
      try {
        const r = await fetch(url);
        if (r.ok) {
          rows = (await r.json()) as unknown[][];
          break;
        }
      } catch {
        /* retry */
      }
      await new Promise((res) => setTimeout(res, 1500));
    }
    if (!rows.length) break;
    for (const k of rows) out.push({ t: Number(k[0]), o: +String(k[1]), h: +String(k[2]), l: +String(k[3]), c: +String(k[4]) });
    start = Number(rows[rows.length - 1][0]) + 60_000;
    await new Promise((res) => setTimeout(res, 120));
  }
  fs.writeFileSync(file, JSON.stringify(out));
  return out;
}

// New York wall-clock minutes of the day and date key for a UTC ms time (DST-correct).
const nyFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
function ny(t: number): { day: string; min: number } {
  const p = Object.fromEntries(nyFmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, min: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}

type Trade = { day: string; dir: 1 | -1; entry: number; stop: number; r: number; costR: number; how: string };

function simulate(bars: B[], from: number, dir: 1 | -1, entry: number, stop: number, endIdx: number): { r: number; how: string } {
  const risk = Math.abs(entry - stop);
  const tp = entry + dir * 2 * risk;
  for (let i = from; i <= endIdx; i++) {
    const b = bars[i];
    const hitStop = dir === 1 ? b.l <= stop : b.h >= stop;
    const hitTp = dir === 1 ? b.h >= tp : b.l <= tp;
    if (hitStop) return { r: -1, how: 'stop' }; // a bar touching both counts as a loss
    if (hitTp) return { r: 2, how: 'target' };
  }
  return { r: ((bars[endIdx].c - entry) * dir) / risk, how: 'time' };
}

function runDay(bars: B[], idx: number[], mins: number[], bounce: boolean, day: string): Trade | null {
  // 9:00 5-minute candle = the 1-minute bars 9:00–9:04.
  const first = idx.filter((i) => mins[i] >= 540 && mins[i] < 545);
  if (first.length < 5) return null;
  const hi = Math.max(...first.map((i) => bars[i].h));
  const lo = Math.min(...first.map((i) => bars[i].l));
  const scan = idx.filter((i) => mins[i] >= 545 && mins[i] < 660);
  const endIdx = idx.filter((i) => mins[i] < 960).pop()!;
  for (let n = 2; n < scan.length; n++) {
    const i3 = scan[n];
    const c1 = bars[scan[n - 2]];
    const c3 = bars[i3];
    for (const dir of [1, -1] as const) {
      // FVG outside the range: the whole gap beyond the range edge.
      const gap = dir === 1 ? c3.l > c1.h && c1.h >= hi : c3.h < c1.l && c1.l <= lo;
      if (!gap) continue;
      // The candle that closed outside the range (first close beyond the edge up to the 3rd candle).
      let outside = -1;
      for (let m = 0; m <= n; m++)
        if (dir === 1 ? bars[scan[m]].c > hi : bars[scan[m]].c < lo) {
          outside = scan[m];
          break;
        }
      if (outside < 0) continue;
      if (!bounce) {
        const entry = c3.c;
        const stop = dir === 1 ? bars[outside].l : bars[outside].h;
        if ((entry - stop) * dir <= 0) return null;
        const s = simulate(bars, i3 + 1, dir, entry, stop, endIdx);
        return { day, dir, entry, stop, r: s.r, costR: (entry * (FEE_SIDE + SLIP_SIDE) * 2) / Math.abs(entry - stop), how: s.how };
      }
      // Bounce rule: tap of the FVG, then an engulfing candle away from it.
      const gTop = dir === 1 ? c3.l : c1.l;
      const gBot = dir === 1 ? c1.h : c3.h;
      let tapped = false;
      for (let m = n + 1; m < scan.length; m++) {
        const b = bars[scan[m]];
        const p = bars[scan[m - 1]];
        if (dir === 1 ? b.c < gBot : b.c > gTop) return null; // the gap failed
        if (!tapped) {
          tapped = dir === 1 ? b.l <= gTop : b.h >= gBot;
          continue;
        }
        const engulf = dir === 1 ? b.c > b.o && b.c > Math.max(p.o, p.c) : b.c < b.o && b.c < Math.min(p.o, p.c);
        if (engulf) {
          const entry = b.c;
          const stop = dir === 1 ? b.l : b.h;
          if ((entry - stop) * dir <= 0) return null;
          const s = simulate(bars, scan[m] + 1, dir, entry, stop, endIdx);
          return { day, dir, entry, stop, r: s.r, costR: (entry * (FEE_SIDE + SLIP_SIDE) * 2) / Math.abs(entry - stop), how: s.how };
        }
      }
      return null;
    }
  }
  return null;
}

const stat = (ts: Trade[], net: boolean) => {
  const n = ts.length;
  if (!n) return { n: 0 };
  const rs = ts.map((t) => t.r - (net ? t.costR : 0));
  const m = rs.reduce((a, x) => a + x, 0) / n;
  const sd = Math.sqrt(rs.reduce((a, x) => a + (x - m) ** 2, 0) / Math.max(1, n - 1));
  return { n, win: +(rs.filter((x) => x > 0).length / n).toFixed(3), avgR: +m.toFixed(3), t: sd > 0 ? +((m / sd) * Math.sqrt(n)).toFixed(1) : null };
};

(async () => {
  const out: Record<string, unknown> = {};
  const all: Record<string, Trade[]> = { basic: [], bounce: [] };
  for (const sym of SYMBOLS) {
    const bars = await load(sym);
    const mins = bars.map((b) => ny(b.t).min);
    const days = new Map<string, number[]>();
    bars.forEach((b, i) => {
      const d = ny(b.t).day;
      const a = days.get(d) ?? [];
      a.push(i);
      days.set(d, a);
    });
    const keys = [...days.keys()];
    const cut = Math.floor(keys.length * 0.7);
    const res: Record<string, unknown> = { bars: bars.length, days: keys.length };
    for (const v of ['basic', 'bounce'] as const) {
      const ts: Array<Trade & { test: boolean }> = [];
      keys.forEach((d, k) => {
        const t = runDay(bars, days.get(d)!, mins, v === 'bounce', d);
        if (t) ts.push({ ...t, test: k >= cut });
      });
      all[v].push(...ts);
      res[v] = { gross: stat(ts, false), net: stat(ts, true), netNewest30: stat(ts.filter((x) => x.test), true), medianCostR: ts.length ? +ts.map((t) => t.costR).sort((a, b) => a - b)[Math.floor(ts.length / 2)].toFixed(3) : null };
    }
    out[sym] = res;
    console.log(sym, JSON.stringify(res));
  }
  for (const v of ['basic', 'bounce'] as const) console.log(`ALL ${v}: gross ${JSON.stringify(stat(all[v], false))} | net ${JSON.stringify(stat(all[v], true))}`);
  fs.writeFileSync('research-data/casperStudy.json', JSON.stringify({ generated: new Date().toISOString().slice(0, 10), days: DAYS, costs: { feeSide: FEE_SIDE, slipSide: SLIP_SIDE }, results: out }, null, 2));
})();
