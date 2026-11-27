/**
 * CRT scan "Show" filter (pure, display only) for the CRT Pro scanner (src/ui/crtScanMount.ts): which assets are listed,
 * by how far the asset's CRT has got through the rules — 1 the candle swept the previous CRT candle's high / low and is
 * back inside (Unconfirmed while it forms) · 2 it closed back inside (Confirmed) · 3 an entry zone filled (Entry hit) ·
 * 4 TP1 / TP2 reached, still running — cumulative ("rules passed so far", still live); by the entry model of a zone
 * still waiting for its fill; or by side (bullish CRT = long). Never changes what is scanned or how rows are ranked.
 */
import type { CrtEntry, CrtModel, CrtState } from './crt';

/** The part of a CRT scan row the filter reads. */
export interface CrtScanShowRow {
  state?: CrtState;
  setup?: { dir: 1 | -1 };
  /** Entry zones still waiting for their fill, nearest first, with the distance from price in ATR. */
  zones?: ReadonlyArray<{ e: Pick<CrtEntry, 'model'>; distAtr: number }>;
  /** CRT candles since the confirmation close (0 = the last closed candle). */
  confAgo?: number;
}

export type CrtScanShow = 'any' | 'live' | 'confirmed' | 'fresh' | 'near' | 'entry' | 'tp' | 'unconfirmed' | 'long' | 'short' | CrtModel;
export const CRT_SCAN_SHOW: Array<[CrtScanShow, string]> = [
  ['any', 'Every asset'],
  ['live', 'Swept + back inside (rule 1) · all live setups'],
  ['confirmed', 'Confirmed CRT (rules 1–2) · or later'],
  ['fresh', 'New confirmations only (last candle)'],
  ['near', 'Confirmed, entry zone within 1 ATR'],
  ['entry', 'Entry hit (rules 1–3) · or at TP1 / TP2'],
  ['tp', 'TP1 / TP2 reached · still running'],
  ['unconfirmed', 'Unconfirmed only'],
  ['long', 'Long setups (bullish CRT, live)'],
  ['short', 'Short setups (bearish CRT, live)'],
  ['fibo', 'Entry zone waiting: CRT Fibo'],
  ['ifvg', 'Entry zone waiting: iFVG'],
  ['demand', 'Entry zone waiting: Demand / Supply'],
  ['golden', 'Entry zone waiting: Golden Zone'],
];
/** Lower = further along; above TP2 the setup is finished (TP3 / SL) or there is none (Waiting). */
const RANK: Record<CrtState, number> = { Unconfirmed: 0, Confirmed: 1, 'Entry hit': 2, TP1: 3, TP2: 4, TP3: 6, SL: 7, Waiting: 9 };

/** A stored choice, or 'any' (Every asset) when it is unknown. */
export function crtScanShowOf(v: unknown): CrtScanShow {
  return CRT_SCAN_SHOW.some(([k]) => k === v) ? (v as CrtScanShow) : 'any';
}

/** Whether a scanned row (with a state) is listed under `show`. Rows without a state (failed / not scanned) never are. */
export function crtScanShows(r: CrtScanShowRow, show: CrtScanShow): boolean {
  if (!r.state) return false;
  if (show === 'any') return true;
  const rank = RANK[r.state];
  const live = rank <= RANK.TP2;
  const confirmed = live && r.state !== 'Unconfirmed';
  switch (show) {
    case 'live':
      return live;
    case 'confirmed':
      return confirmed;
    case 'fresh':
      return confirmed && r.confAgo === 0;
    case 'near':
      return confirmed && (r.zones?.[0]?.distAtr ?? Infinity) <= 1;
    case 'entry':
      return live && rank >= RANK['Entry hit'];
    case 'tp':
      return live && rank >= RANK.TP1;
    case 'unconfirmed':
      return r.state === 'Unconfirmed';
    case 'long':
    case 'short':
      return live && r.setup?.dir === (show === 'long' ? 1 : -1);
    default:
      return live && (r.zones ?? []).some((z) => z.e.model === show);
  }
}
