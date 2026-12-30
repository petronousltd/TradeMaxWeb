/**
 * Chart strategies (the strategy ribbon: DRT, Double RSI, ICC, CDX, CRT, MSNR …) for Telegram / WhatsApp:
 *   - STRATEGIES: each strategy's name and the prefix of the alerts it writes to the event list, so the Notifications
 *     panel can list them as checkboxes and forward only the ticked ones (src/ui/notifyMount.ts);
 *   - the rules checker board: strategies with a rules checker (the ✓ / … / ✗ panel top right) publish it here when it
 *     is drawn, and the message carries it as the strategy's rules;
 *   - planFromText: side / entry / stop / target read from an alert line, for the trade-plan block;
 *   - liveSignals: new-signal alerts for strategies that only draw their trades (first run is seeded, so the history
 *     on screen does not alert).
 * Pure apart from the in-memory board.
 */
import type { TradePlan } from './message';

export interface StrategySource {
  /** Name as on the strategy ribbon (the checkbox label and the filter key). */
  name: string;
  /** Matches the alert text this strategy writes to the event list. */
  match: RegExp;
}

/**
 * Order matters: the more specific prefixes (CRT·IRL, CRT·Loc) come before CRT. Each strategy also matches its
 * multi-asset scanner's alerts ("ICC scan ·", "Sniper scan ·" …), so scanner hits reach Telegram / email / WhatsApp.
 */
export const STRATEGIES: StrategySource[] = [
  { name: 'DRT', match: /^DRT ·/ },
  { name: 'Double RSI', match: /^Double RSI ·/ },
  { name: 'Option tactics', match: /^(Pristine|Elliott options) ·/ },
  { name: 'Book patterns', match: /^(7 Patterns|Harmonics|GUNNER24|BS Trading) ·/ },
  { name: 'ICC', match: /^ICC (scan )?·/ },
  { name: 'CDX', match: /^CDX ((LONG|SHORT)\b|scan ·)/ },
  { name: 'CDX Mage', match: /^CDX Mage ·/ },
  { name: 'OF Sniper HVN', match: /^OF Sniper HVN ·/ },
  { name: 'ATS Sniper', match: /^ATS Sniper ·/ },
  { name: 'Quantum Flow Scanner', match: /^Quantum Flow Scanner ·/ },
  { name: 'Heavy Absorption', match: /^Heavy Absorption ·/ },
  { name: 'Orochi Levels', match: /^Orochi Levels ·/ },
  { name: 'CRT Blueprint', match: /^CRT Blueprint ·/ },
  { name: 'CRT Core', match: /^CRT Core ·/ },
  { name: 'CRT Confluence', match: /^CRT Confluence ·/ },
  { name: 'CRT Gold', match: /^CRT Gold ·/ },
  { name: 'Volatility Regime', match: /^Volatility Regime ·/ },
  { name: 'Neural Kernel Bands', match: /^Neural Kernel Bands ·/ },
  { name: 'Prime Indicator', match: /^Prime Indicator ·/ },
  { name: 'Pro Scalper', match: /^Pro Scalper ·/ },
  { name: 'Structure OS', match: /^Structure OS ·/ },
  { name: 'Structure Edge', match: /^Structure Edge ·/ },
  { name: 'Volume Drift', match: /^Volume Drift ·/ },
  { name: 'iFVG Ultimate+', match: /^iFVG Ultimate\+ ·/ },
  { name: 'QuantORB', match: /^QuantORB ·/ },
  { name: 'ADX ORB', match: /^ADX ORB ·/ },
  { name: 'Intraday ORB', match: /^Intraday ORB ·/ },
  { name: 'VWAP ORB', match: /^VWAP ORB ·/ },
  { name: 'EMA ORB', match: /^EMA ORB ·/ },
  { name: 'ORB 2R', match: /^ORB 2R ·/ },
  { name: 'Inflection Ladder', match: /^Inflection Ladder ·/ },
  { name: 'Opening Range Profile', match: /^Opening Range Profile ·/ },
  { name: 'Flow Proxy Map', match: /^Flow Proxy Map ·/ },
  { name: 'Auction Model', match: /^Auction Model ·/ },
  { name: 'Profile Map', match: /^Profile Map ·/ },
  { name: 'AMD Model', match: /^AMD Model ·/ },
  { name: 'Unicorn Model', match: /^Unicorn Model ·/ },
  { name: 'Smart Breakout', match: /^Smart Breakout ·/ },
  { name: 'Squeeze Gate Breakout', match: /^Squeeze Gate Breakout ·/ },
  { name: 'Liquidity & Zone Master', match: /^Liquidity & Zone Master ·/ },
  { name: 'Order Block Retest', match: /^Order Block Retest ·/ },
  { name: 'Smart Money Trap', match: /^Smart Money Trap ·/ },
  { name: 'Auction PoC', match: /^Auction PoC ·/ },
  { name: 'Absorption Zones', match: /^Absorption Zones ·/ },
  { name: 'IFVG Score', match: /^IFVG Score ·/ },
  { name: 'Trend Compass', match: /^Trend Compass ·/ },
  { name: 'Wyckoff Accumulation', match: /^Wyckoff Accumulation ·/ },
  { name: 'OTE StdDev', match: /^OTE StdDev ·/ },
  { name: 'Coin Flip', match: /^Coin Flip ·/ },
  { name: 'Overnight Long', match: /^Overnight Long ·/ },
  { name: 'Weak Close Bounce', match: /^Weak Close Bounce ·/ },
  { name: 'Night Long', match: /^Night Long ·/ },
  { name: 'EMA Cross Swing', match: /^EMA Cross Swing ·/ },
  { name: 'Always Long', match: /^Always Long ·/ },
  { name: 'VWAP Deviation', match: /^VWAP Deviation ·/ },
  { name: 'TradeAxis DOL', match: /^TradeAxis DOL ·/ },
  { name: 'DOL Scoring', match: /^DOL Scoring ·/ },
  { name: 'Confluence Suite', match: /^Confluence Suite ·/ },
  { name: 'Precision Pulse', match: /^Precision Pulse ·/ },
  { name: 'Directional Dots', match: /^Directional Dots ·/ },
  { name: 'RECOIL', match: /^RECOIL ·/ },
  { name: 'SMC Suite', match: /^SMC Suite ·/ },
  { name: 'SMC Sniper Pro', match: /^SMC Sniper Pro ·/ },
  { name: 'Five Forces Score', match: /^Five Forces Score ·/ },
  { name: 'Five Forces', match: /^Five Forces ·/ },
  { name: 'IB 25/75', match: /^IB 25\/75 ·/ },
  { name: 'Supply Demand Zones', match: /^Supply Demand Zones ·/ },
  { name: 'OTE Sweep Reversal', match: /^OTE Sweep Reversal ·/ },
  { name: 'CRT·IRL', match: /^CRT·IRL (scan )?·/ },
  { name: 'CRT lessons', match: /^CRT·Loc (scan )?·/ },
  { name: 'CRT', match: /^[^\w\s]{0,3}\s*(TradeMax )?CRT\b(?!·| Blueprint| Core| Confluence| Gold)/ },
  { name: 'MSNR', match: /^MSNR ·/ },
  { name: 'FLIP', match: /^\W{0,3}\s*FLIP (opportunity|auto) ·/ },
  { name: 'APA', match: /^APA ·/ },
  { name: 'NY 9AM FVG scalp', match: /^NY 9AM FVG ·/ },
  { name: '9.30 Opening Range', match: /^9:30 ORB ·/ },
  { name: '5-Step OTE', match: /^5-Step OTE ·/ },
  { name: 'Session Liquidity IFVG', match: /^Session IFVG ·/ },
  { name: '1m HA Doji Scalper', match: /^HA Doji ·/ },
  { name: 'Sniper 50%', match: /^Sniper (50%|scan) ·/ },
  { name: 'Spike Sniper', match: /^Spike (Sniper|scan) ·/ },
  { name: 'Engulfing Bar', match: /^EB (Play|scan) ·/ },
  { name: 'Sweeps & IFVGs', match: /^(Sweeps \+ IFVG|IFVG scan) ·/ },
  { name: 'Key Levels', match: /^Key Levels ·/ },
  { name: 'VWAP + VP', match: /^VWAP \+ VP ·/ },
  { name: 'OF Models', match: /^OF Models (scan )?·/ },
  { name: 'DOL Model', match: /^DOL (Model|scan) ·/ },
  { name: 'SZS Model', match: /^SZS (Model|scan) ·/ },
  { name: 'CLC Model', match: /^CLC (Model|scan) ·/ },
  { name: 'Drift VWAP', match: /^Drift VWAP (scan )?·/ },
  { name: 'AMT Grade', match: /^AMT Grade (scan )?·/ },
  { name: 'Hurst Rotation', match: /^Hurst Rotation (scan )?·/ },
  { name: 'PbD Ranges', match: /^PbD Ranges (scan )?·/ },
  { name: 'Reopen Scalp', match: /^Reopen Scalp (scan )?·/ },
  { name: 'Step NR4', match: /^Step NR4 (scan )?·/ },
  { name: 'OF Fib Entry', match: /^OF Fib Entry (scan )?·/ },
  { name: 'Kumo Plan', match: /^Kumo Plan ·/ },
  { name: 'AMD Cycle', match: /^AMD Cycle ·/ },
  { name: 'POI·CISD', match: /^POI·CISD (scan )?·/ },
  { name: 'BOE scalp', match: /^BOE (scan )?·/ },
  { name: 'AMD Fractal', match: /^AMD Fractal (scan )?·/ },
  { name: 'ERL/IRL versions', match: /^ERL\/IRL ·/ },
  { name: 'Alchemy', match: /^Alchem(y|ist) ·/ },
  { name: 'TradMax', match: /^\W{0,3}\s*TRADMAX ·/i },
  // Scanners with their own window (src/ui/scanRuntime.ts) whose strategy has no chart alerts of its own.
  { name: 'Reversal', match: /^Reversal scan ·/ },
  { name: 'Conf. entry', match: /^Conf\. entry scan ·/ },
  { name: 'Liquidity', match: /^Liquidity scan ·/ },
  { name: 'TM scanners', match: /^TM (Confluence|VP Suite|Structure) scan ·/ },
  { name: 'DRT × CDX', match: /^DRT × CDX scan ·/ },
];

/**
 * "<Strategy> scan · …" — a multi-asset scanner's alert counts as its strategy's (e.g. "MSNR scan ·" → MSNR,
 * "Key Levels scan ·" → Key Levels) when no rule above names the scanner itself.
 */
const scanAlias = (t: string): string => t.replace(/^(\W{0,3}\s*[^·]+?) scan ·/, '$1 ·');

/** Stages of the scanner alert lines "<Name> scan · SYMBOL TF · [LONG |SHORT ]<stage> · entry … · SL … · TP …". */
const scanStage = (words: string) => new RegExp(`^[^·]*·[^·]*· (?:LONG |SHORT )?(?:${words})\\b`, 'i');
export const SCAN_STAGES: StrategyEventDef[] = [
  { id: 'setup', label: 'Setup / waiting for the entry', match: scanStage('setup|forming|waiting|watch|armed|plan|signal|limit|confirmed|unconfirmed|fresh|retest|rejection|break|swept') },
  { id: 'entry', label: 'Entry / in trade', match: scanStage('in trade|entry hit|entry|triggered|filled|open|active|now') },
  { id: 'exit', label: 'TP / SL', match: scanStage('TP\\d?(?: hit)?|SL(?: hit)?|target hit|stopped|won|lost') },
];

export interface StrategyEventDef {
  id: string;
  label: string;
  match: RegExp;
}
/** Strategies whose alerts have stages the user can pick (Monitor tab chips under the strategy). */
export const STRATEGY_EVENTS: Record<string, StrategyEventDef[]> = {
  'OF Models': [
    { id: 'pending', label: 'Setup forming (not in trade yet)', match: /· PENDING ·/ },
    { id: 'live', label: 'Entry triggered', match: /· (BUY|SELL) @ / },
  ],
  'POI·CISD': [
    { id: 'leg', label: 'HTF break of structure', match: /"event":"PC_LEG"/ },
    { id: 'mit', label: 'POI mitigated', match: /"event":"PC_MITIGATED"/ },
    { id: 'sweep', label: 'Sweep', match: /"event":"PC_SWEEP"/ },
    { id: 'cisd', label: 'CISD', match: /"event":"PC_CISD"|·\s+(LONG |SHORT )?CISD\b/ },
    { id: 'fill', label: 'Filled', match: /"event":"PC_FILLED"/ },
    { id: 'exit', label: 'TP / SL', match: /"event":"PC_(TP|SL)"/ },
  ],
};
/** Strategies whose scanner writes the stage words of SCAN_STAGES (Notifications: pick setup / entry / TP-SL). */
export const SCAN_STAGED = ['Reversal', 'Conf. entry', 'Liquidity', 'TM scanners', 'DRT × CDX', 'CRT', 'MSNR', 'Option tactics', 'Book patterns', 'Key Levels', 'VWAP + VP', 'AMD Cycle', 'Double RSI', 'CDX', 'DRT', 'NY 9AM FVG scalp', '9.30 Opening Range', '5-Step OTE', 'Session Liquidity IFVG', '1m HA Doji Scalper', 'ERL/IRL versions', 'Alchemy', 'APA', 'SZS Model', 'CLC Model', 'Drift VWAP', 'DOL Model', 'AMT Grade', 'Hurst Rotation', 'PbD Ranges', 'Reopen Scalp', 'Step NR4', 'OF Fib Entry',
  'Auction Model', 'Profile Map', 'AMD Model', 'Unicorn Model', 'Smart Breakout', 'Squeeze Gate Breakout', 'CRT Confluence', 'CRT Gold', 'Volatility Regime', 'Wyckoff Accumulation', 'Liquidity & Zone Master', 'Order Block Retest', 'Smart Money Trap', 'Auction PoC', 'Absorption Zones', 'IFVG Score', 'Trend Compass', 'CDX Mage', 'OF Sniper HVN', 'ATS Sniper', 'Quantum Flow Scanner', 'Heavy Absorption', 'Orochi Levels', 'CRT Blueprint', 'CRT Core', 'Neural Kernel Bands', 'Prime Indicator', 'Pro Scalper', 'Structure OS', 'Structure Edge', 'Volume Drift', 'iFVG Ultimate+', 'TradeAxis DOL', 'DOL Scoring', 'QuantORB', 'ADX ORB', 'Intraday ORB', 'VWAP ORB', 'Overnight Long', 'Weak Close Bounce', 'Night Long', 'EMA Cross Swing', 'Always Long', 'EMA ORB', 'ORB 2R', 'Inflection Ladder', 'Opening Range Profile', 'Flow Proxy Map', 'OTE StdDev', 'Coin Flip', 'VWAP Deviation', 'Confluence Suite', 'Precision Pulse', 'Directional Dots', 'RECOIL', 'SMC Suite', 'SMC Sniper Pro', 'Five Forces', 'Five Forces Score', 'IB 25/75', 'Supply Demand Zones', 'OTE Sweep Reversal'];
for (const n of SCAN_STAGED) STRATEGY_EVENTS[n] ??= SCAN_STAGES;
/** Default stages per strategy (POI·CISD: only when the CISD shows). */
export const DEFAULT_STRATEGY_EVENTS: Record<string, string[]> = { 'POI·CISD': ['cisd'] };
/** Which of the strategy's stages this alert text is (undefined = no stages for this strategy, or none matched). */
export function eventOfText(strategy: string, text: string): string | undefined {
  return STRATEGY_EVENTS[strategy]?.find((e) => e.match.test(text))?.id;
}

/** The ribbon strategy that wrote this event text (undefined = not a chart strategy alert). */
export function strategyOfText(text: string): string | undefined {
  const t = text.trimStart();
  const a = scanAlias(t);
  return (STRATEGIES.find((s) => s.match.test(t)) ?? (a !== t ? STRATEGIES.find((s) => s.match.test(a)) : undefined))?.name;
}

// ── Rules checker board ──
export interface RulesSnapshot {
  head: string;
  lines: string[];
  at: number;
}
const board = new Map<string, RulesSnapshot>();
/** Rules older than this are not attached (the strategy is no longer drawn). */
export const RULES_FRESH_MS = 10 * 60_000;

/** Called where a strategy draws its rules checker. Cheap: only stores the strings. */
export function publishRules(strategy: string, head: string, lines: readonly string[], now = Date.now()): void {
  board.set(strategy, { head, lines: lines.slice(0, 14).map((l) => l.slice(0, 220)), at: now });
}
/** Every strategy whose rules checker was drawn recently (what is active on the chart), newest first. */
export function activeRules(now = Date.now()): Array<{ strategy: string } & RulesSnapshot> {
  return [...board.entries()]
    .filter(([, r]) => now - r.at <= RULES_FRESH_MS)
    .sort((a, b) => b[1].at - a[1].at)
    .map(([strategy, r]) => ({ strategy, ...r }));
}
/** The strategy's rules checker as last drawn (undefined when it is not drawn or too old). */
export function rulesFor(strategy: string, now = Date.now()): RulesSnapshot | undefined {
  const r = board.get(strategy);
  return r && now - r.at <= RULES_FRESH_MS ? r : undefined;
}

// ── Plan from an alert line ──
const NUM = '(-?\\d[\\d,]*(?:\\.\\d+)?(?:e-?\\d+)?)';
const num = (s?: string) => (s === undefined ? undefined : Number(s.replace(/,/g, '')));
const grab = (text: string, re: RegExp) => num(text.match(re)?.[1]);

/** Side, entry, stop and target written in an alert ("BUY … entry 1.0850 · SL 1.0820 · TP 1.0910"); undefined when incomplete or inconsistent. */
export function planFromText(full: string): TradePlan | undefined {
  // A flipped alert (src/notify/dirAlert.ts) carries the plan to trade after its ⇄.
  const text = full.slice(full.indexOf('⇄') + 1);
  const up = /\b(BUY|LONG|BULL)\b/i.test(text);
  const down = /\b(SELL|SHORT|BEAR)\b/i.test(text);
  const side = up && !down ? 'long' : down && !up ? 'short' : undefined;
  if (!side) return undefined;
  const entry = grab(text, new RegExp(`(?:entry|LIMIT:?|@|(?:BUY|SELL|LONG|SHORT)\\s+(?:limit\\s+|stop\\s+)?(?:at\\s+)?)\\s*≈?${NUM}`, 'i'));
  const stop = grab(text, new RegExp(`(?:\\bSL|\\bstop(?:\\s+loss)?)\\s*:?\\s*${NUM}`, 'i'));
  const target = grab(text, new RegExp(`(?:\\bTP1?|\\btarget)\\s*(?:\\(\\d+%\\))?\\s*:?\\s*${NUM}`, 'i'));
  if (entry === undefined || stop === undefined || !Number.isFinite(entry) || !Number.isFinite(stop)) return undefined;
  const d = side === 'long' ? 1 : -1;
  if ((entry - stop) * d <= 0) return undefined;
  const okT = target !== undefined && Number.isFinite(target) && (target - entry) * d > 0;
  return { side, entry, stop, target: okT ? target : undefined };
}

// ── New-signal alerts for strategies that only draw their trades ──
export interface LiveSignalState {
  seen?: Set<string>;
}
/**
 * Calls `push(text)` once for each item whose key was not there before. The first call only remembers the keys
 * (trades already on the chart are history, not alerts); `live` = false (replay, history load) also only remembers.
 */
export function liveSignals(state: LiveSignalState, items: ReadonlyArray<{ key: string; text: string }>, live: boolean, push: (text: string) => void): number {
  const first = !state.seen;
  state.seen ??= new Set();
  let n = 0;
  for (const it of items) {
    if (state.seen.has(it.key)) continue;
    state.seen.add(it.key);
    if (!first && live) {
      push(it.text);
      n++;
    }
  }
  if (state.seen.size > 5000) state.seen = new Set([...state.seen].slice(-2000));
  return n;
}

const px = (v: number) => String(Number(v.toPrecision(8)));
/** "NAME · SYMBOL · BUY @ 1.085 · SL 1.082 · TP 1.091 · note" — the alert line the strategies above write. */
export function signalLine(prefix: string, symbol: string, dir: 1 | -1, entry: number, stop: number, target?: number, note?: string): string {
  return `${prefix} · ${symbol} · ${dir === 1 ? 'BUY' : 'SELL'} @ ${px(entry)} · SL ${px(stop)}${target !== undefined && Number.isFinite(target) ? ` · TP ${px(target)}` : ''}${note ? ` · ${note}` : ''}`;
}
/** Only signals on the last `recent` closed bars alert (a settings change that redraws old trades does not). */
export const RECENT_BARS = 3;
