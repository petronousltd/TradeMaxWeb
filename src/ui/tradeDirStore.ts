/**
 * The trade direction picked per strategy (With / Opposite / Mirror, src/indicators/tradeDir.ts), keyed by its
 * performance-panel id and remembered in localStorage `trademax.tradeDir.v1`. It changes what the chart shows (boxes,
 * performance panel, alerts). Auto-trade never reads it.
 */
import { isTradeDirection, type TradeDirection } from '../indicators/tradeDir';

const KEY = 'trademax.tradeDir.v1';
let dirs: Record<string, TradeDirection> | undefined;

const load = (): Record<string, TradeDirection> => {
  if (dirs) return dirs;
  dirs = {};
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as unknown;
    if (raw && typeof raw === 'object') for (const [k, v] of Object.entries(raw)) if (isTradeDirection(v)) dirs[k] = v;
  } catch {
    /* corrupt or unavailable storage: every strategy trades its own way */
  }
  return dirs;
};

export const dirOf = (id: string): TradeDirection => load()[id] ?? 'with';
/** True while the strategy is shown on the other side: its window then leaves its own position boxes out. */
export const dirFlipped = (id: string): boolean => dirOf(id) !== 'with';
export function storeDir(id: string, d: TradeDirection): void {
  const all = load();
  if (d === 'with') delete all[id];
  else all[id] = d;
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    /* lasts for this session */
  }
}

/** Test hook. */
export function _resetTradeDirForTests(): void {
  dirs = undefined;
}
