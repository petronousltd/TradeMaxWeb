/**
 * Move watch for DEX tokens (Coin scanner "Move" column): the same four labels as the perps move watch
 * (src/perps/pumpWatch.ts), from the DexScreener / GeckoTerminal windows a scanned pair carries (5 m, 1 h, 6 h, 24 h
 * price change, volume, buys / sells). Pure; no network.
 *
 *  volAccel   1 h volume ÷ average hourly volume of 24 h.   m5Accel  5 m volume × 12 ÷ 1 h volume.
 *  bp(w)      buys ÷ (buys + sells) in window w.
 *
 *  🚀 pumping    1 h ≥ +10 % on volAccel ≥ 2 and bp 1 h ≥ 0.55, or 5 m ≥ +5 % on m5Accel ≥ 2.
 *  📉 dumping    1 h ≤ −10 % on volAccel ≥ 1.5 and bp 1 h ≤ 0.45, or 5 m ≤ −5 % on m5Accel ≥ 2.
 *  🔥 preparing  |1 h| < 5 % and ≥ 2 of: volAccel ≥ 1.5 · m5Accel ≥ 1.5 · bp 5 m ≥ 0.6 (≥ 10 trades) · bp 1 h ≥ 0.58;
 *                lean up (5 m ≥ 0, bp 1 h ≥ 0.5).
 *  ⚠ weakening  |1 h| < 5 % and ≥ 2 of: bp 5 m ≤ 0.4 (≥ 10 trades) · bp 1 h ≤ 0.42 · volAccel ≥ 1.5 after 6 h ≤ −10 % ·
 *                24 h ≥ +50 % and 1 h < 0; lean down (5 m ≤ 0).
 * Under 20 trades in 1 h or $5k liquidity: no label.
 */
import type { TokenPair } from './parsers';
import type { MoveLabel } from '../perps/pumpWatch';

export interface DexMove {
  label: MoveLabel;
  score: number;
  reasons: string[];
}

const bp = (b: number, s: number) => (b + s > 0 ? b / (b + s) : 0.5);
const pc = (x: number) => `${x > 0 ? '+' : ''}${x.toFixed(1)}%`;

export function dexMove(p: Pick<TokenPair, 'vol' | 'chg' | 'buys' | 'sells' | 'liquidityUsd'>): DexMove {
  const tx1 = p.buys.h1 + p.sells.h1;
  if (tx1 < 20 || !(p.liquidityUsd >= 5000)) return { label: 'none', score: 0, reasons: ['too thin'] };
  const hourly = p.vol.h24 / 24;
  const volAccel = hourly > 0 ? p.vol.h1 / hourly : 0;
  const m5Accel = p.vol.h1 > 0 ? (p.vol.m5 * 12) / p.vol.h1 : 0;
  const bp5 = bp(p.buys.m5, p.sells.m5);
  const bp1 = bp(p.buys.h1, p.sells.h1);
  const tx5 = p.buys.m5 + p.sells.m5;
  const c5 = p.chg.m5 || 0;
  const c1 = p.chg.h1 || 0;
  const c6 = p.chg.h6 || 0;
  const c24 = p.chg.h24 || 0;
  const r: string[] = [];
  if (volAccel >= 1.5) r.push(`vol ${volAccel.toFixed(1)}×`);
  if (m5Accel >= 1.5) r.push(`5m pace ${m5Accel.toFixed(1)}×`);

  const pumping = (c1 >= 10 && volAccel >= 2 && bp1 >= 0.55) || (c5 >= 5 && m5Accel >= 2);
  const dumping = (c1 <= -10 && volAccel >= 1.5 && bp1 <= 0.45) || (c5 <= -5 && m5Accel >= 2);
  if (pumping !== dumping) {
    const up = pumping;
    const fast = Math.abs(c5) >= 5 && Math.abs(c5) >= Math.abs(c1);
    r.unshift(`${pc(fast ? c5 : c1)} ${fast ? '5m' : '1h'}`, `${Math.round((up ? bp1 : 1 - bp1) * 100)}% ${up ? 'buys' : 'sells'}`);
    return { label: up ? 'pumping' : 'dumping', score: Math.min(100, Math.round(50 + Math.min(25, Math.abs(c1)) + Math.min(25, (Math.max(volAccel, m5Accel) - 1) * 10))), reasons: r };
  }
  if (Math.abs(c1) >= 5) return { label: 'none', score: 0, reasons: r };
  const upSet = [volAccel >= 1.5, m5Accel >= 1.5, bp5 >= 0.6 && tx5 >= 10, bp1 >= 0.58];
  const dnSet = [bp5 <= 0.4 && tx5 >= 10, bp1 <= 0.42, volAccel >= 1.5 && c6 <= -10, c24 >= 50 && c1 < 0];
  const up = upSet.filter(Boolean).length;
  const dn = dnSet.filter(Boolean).length;
  if (upSet[2]) r.push(`${Math.round(bp5 * 100)}% buys 5m`);
  if (upSet[3]) r.push(`${Math.round(bp1 * 100)}% buys 1h`);
  if (dnSet[0]) r.push(`${Math.round((1 - bp5) * 100)}% sells 5m`);
  if (dnSet[1]) r.push(`${Math.round((1 - bp1) * 100)}% sells 1h`);
  if (dnSet[2]) r.push(`heavy vol after ${pc(c6)} 6h`);
  if (dnSet[3]) r.push(`rolling over after ${pc(c24)} 24h`);
  if (up >= 2 && up > dn && c5 >= 0 && bp1 >= 0.5) return { label: 'preparing', score: Math.round(up * 20 + Math.min(20, Math.max(0, volAccel - 1) * 10)), reasons: r };
  if (dn >= 2 && dn > up && c5 <= 0) return { label: 'weakening', score: Math.round(dn * 20 + Math.min(20, Math.max(0, volAccel - 1) * 10)), reasons: r };
  return { label: 'none', score: 0, reasons: r };
}
