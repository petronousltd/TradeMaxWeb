/**
 * Alerts of a strategy whose trade direction is flipped on the chart (Opposite / Mirror) also carry the flipped plan:
 *   "ICC · XAUUSD · BUY … SL … TP …" → "… · ⇄ OPPOSITE: SELL @ … · SL … · TP …"
 * The strategy's own line stays in front, so filters and stages keep matching; planFromText reads the part after ⇄.
 * Scanner alerts are about other markets and stay as they are.
 */
import { DIRECTION_LABEL, type DirLevels, flipLevels, type TradeDirection } from '../indicators/tradeDir';
import { planFromText } from './rules';

/** Alert prefix → the strategy's performance-panel id (which holds its trade direction). */
const PANELS: Array<[RegExp, string]> = [
  [/^DRT ·/, 'drt'],
  [/^ICC ·/, 'icc'],
  [/^CRT·IRL ·/, 'crt-irl'],
  [/^CRT·Loc ·/, 'crt-loc'],
  [/^NY 9AM FVG ·/, 'ny-orb-fvg'],
  [/^9:30 ORB ·/, 'orb930'],
  [/^5-Step OTE ·/, 'ote5'],
  [/^Session IFVG ·/, 'sli'],
  [/^HA Doji ·/, 'hadoji'],
  [/^Sniper 50% ·/, 'sniper'],
  [/^Spike Sniper ·/, 'spikeSniper'],
  [/^EB Play ·/, 'engulf'],
  [/^Sweeps \+ IFVG ·/, 'sweeps-ifvg'],
  [/^VWAP \+ VP ·/, 'vwap-profile'],
  [/^OF Models ·/, 'of-models'],
  [/^DOL Model ·/, 'dol-model'],
  [/^SZS Model ·/, 'szs-model'],
  [/^CLC Model ·/, 'clc-model'],
  [/^Drift VWAP ·/, 'drift-vwap'],
  [/^AMT Grade ·/, 'amt-grade'],
  [/^Hurst Rotation ·/, 'hurst-rotation'],
  [/^PbD Ranges ·/, 'pbd-ranges'],
  [/^Reopen Scalp ·/, 'reopen-scalp'],
  [/^Step NR4 ·/, 'step-nr4'],
  [/^OF Fib Entry ·/, 'of-fib'],
  [/^POI·CISD ·/, 'poi-cisd'],
  [/^BOE ·/, 'boe'],
  [/^AMD Fractal ·/, 'amd-fractal'],
  [/^ERL\/IRL ·/, 'erl-irl'],
  [/^Alchemy ·/, 'alchemyStrategies'],
  [/^Alchemist ·/, 'alchemistSmc'],
  [/^Gold XAG·DXY ·/, 'gold-im'],
  [/^TM Structure\b/, 'tm-structure'],
  [/^\W{0,3}\s*TRADMAX ·/i, 'tradmax'],
];
const px = (v: number) => String(Number(v.toPrecision(8)));

/** " · ⇄ OPPOSITE: SELL @ … · SL … · TP …" for a plan whose direction is flipped; empty for With. */
export function dirSuffix(d: TradeDirection, plan: DirLevels | undefined): string {
  const f = d !== 'with' && plan ? flipLevels(plan, d) : undefined;
  return f ? ` · ⇄ ${DIRECTION_LABEL[d].toUpperCase()}: ${f.dir === 1 ? 'BUY' : 'SELL'} @ ${px(f.entry)} · SL ${px(f.stop)} · TP ${px(f.target)}` : '';
}

export function flippedAlert(text: string, dirOf: (id: string) => TradeDirection): string {
  if (text.includes('⇄')) return text;
  const id = PANELS.find(([re]) => re.test(text.trimStart()))?.[1];
  const d = id ? dirOf(id) : 'with';
  if (d === 'with') return text;
  const p = planFromText(text);
  const add = dirSuffix(d, p && p.stop !== undefined ? { dir: p.side === 'long' ? 1 : -1, entry: p.entry, stop: p.stop, target: p.target } : undefined);
  if (!add) return text;
  // Alerts that end in their JSON keep it at the end.
  const j = text.indexOf(' · {"');
  return j > 0 ? text.slice(0, j) + add + text.slice(j) : text + add;
}
