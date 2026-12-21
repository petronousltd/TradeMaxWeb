import { FUTURES_EXCHANGE, FUTURES_POINT_VALUE, FUTURES_TICK } from '../futuresSpecs';

/**
 * CME Group futures symbology for the native vendor connectors.
 *
 *  - Interactive Brokers: Contract {symbol: 'NQ', secType: 'FUT', exchange: 'CME', currency: 'USD'}; the front month is
 *    resolved from reqContractDetails (nearest lastTradeDate that has not passed) — see ib.ts.
 *  - IQFeed: '@NQ#' (CME / CBOT Globex, '#' = front month), 'QCL#' / 'QGC#' (NYMEX / COMEX on Globex). An explicit
 *    contract is '@NQZ26'.
 *  - dxFeed: '/NQZ26:XCME' (root + month code + 2-digit year, ':' + exchange MIC: XCME, XCBT, XNYM, XCEC).
 *  - Exante: 'NQ.CME.Z2026' (root.exchange.month-code + 4-digit year).
 *  - Rithmic: 'NQZ6' + exchange 'CME' (one year digit); the front month comes from RequestFrontMonthContract.
 *
 * The front month for IQFeed ('#'), dxFeed and Exante is a calendar approximation of CME Group's roll practice
 * (equity index: 8 days before the 3rd-Friday expiry; COMEX metals: around the 24th of the month before the
 * delivery month; NYMEX crude: around the 14th of the month before). Type a specific contract (NQH27, CLF27…) to
 * override; vendor symbols typed verbatim ('@NQ#', '/NQ:XCME', 'NQ.CME.Z2026') are passed through unchanged.
 */

export const MONTH_CODES = 'FGHJKMNQUVXZ';

const QUARTERLY = new Set(['ES', 'MES', 'NQ', 'MNQ', 'YM', 'MYM', 'RTY', 'M2K', '6E', 'ZN', 'ZB', 'ZF', 'ZT']);
const METALS_GC = new Set(['GC', 'MGC']); // G J M Q V Z
const METALS_5 = new Set(['SI', 'SIL', 'HG']); // H K N U Z
const MONTHLY_ENERGY = new Set(['CL', 'MCL', 'QM', 'NG', 'QG']);

export interface FuturesContract {
  root: string;
  /** 1–12 */
  month: number;
  year: number;
  /** True when the user typed this contract (no front-month resolution). */
  explicit: boolean;
}

function thirdFriday(year: number, month: number): number {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const day = 1 + ((5 - first + 7) % 7) + 14;
  return Date.UTC(year, month - 1, day);
}

function listedMonths(root: string): number[] {
  if (QUARTERLY.has(root)) return [3, 6, 9, 12];
  if (METALS_GC.has(root)) return [2, 4, 6, 8, 10, 12];
  if (METALS_5.has(root)) return [3, 5, 7, 9, 12];
  return [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
}

/** When the front month rolls away from contract (root, month, year) — calendar approximation, UTC ms. */
export function rollDate(root: string, month: number, year: number): number {
  if (QUARTERLY.has(root)) return thirdFriday(year, month) - 8 * 86_400_000;
  const pm = month === 1 ? 12 : month - 1;
  const py = month === 1 ? year - 1 : year;
  if (MONTHLY_ENERGY.has(root)) return Date.UTC(py, pm - 1, root === 'NG' || root === 'QG' ? 20 : 14);
  return Date.UTC(py, pm - 1, 24); // metals and others: before first notice day
}

/** Calendar front month of a root at `now`. */
export function frontMonth(root: string, now = Date.now()): FuturesContract {
  const months = listedMonths(root);
  const d = new Date(now);
  for (let y = d.getUTCFullYear(); y <= d.getUTCFullYear() + 2; y++)
    for (const m of months) if (rollDate(root, m, y) > now) return { root, month: m, year: y, explicit: false };
  return { root, month: months[0], year: d.getUTCFullYear() + 1, explicit: false };
}

/**
 * Parses a user futures input: 'NQ', 'NQZ6', 'NQZ26', 'NQZ2026', 'NQ 12-26', 'NQ 202612'. Undefined when it is not
 * a known CME Group root (then the text is treated as a raw vendor symbol).
 */
export function parseFuturesInput(input: string, now = Date.now()): FuturesContract | undefined {
  const s = input.trim().toUpperCase();
  if (FUTURES_TICK[s] !== undefined && FUTURES_EXCHANGE[s]) return frontMonth(s, now);
  const year = (y: string) => {
    if (y.length === 4) return Number(y);
    const cur = new Date(now).getUTCFullYear();
    const base = Math.floor(cur / (y.length === 2 ? 100 : 10)) * (y.length === 2 ? 100 : 10);
    let v = base + Number(y);
    if (v < cur - 1) v += y.length === 2 ? 100 : 10;
    return v;
  };
  let m = /^([A-Z0-9]{1,4}?)([FGHJKMNQUVXZ])(\d{1,2}|\d{4})$/.exec(s);
  if (m && FUTURES_EXCHANGE[m[1]]) return { root: m[1], month: MONTH_CODES.indexOf(m[2]) + 1, year: year(m[3]), explicit: true };
  m = /^([A-Z0-9]{1,4})\s+(\d{2})-(\d{2})$/.exec(s);
  if (m && FUTURES_EXCHANGE[m[1]]) return { root: m[1], month: Number(m[2]), year: year(m[3]), explicit: true };
  m = /^([A-Z0-9]{1,4})\s+(\d{4})(\d{2})$/.exec(s);
  if (m && FUTURES_EXCHANGE[m[1]]) return { root: m[1], month: Number(m[3]), year: Number(m[2]), explicit: true };
  return undefined;
}

const DX_MIC: Record<string, string> = { CME: 'XCME', CBOT: 'XCBT', NYMEX: 'XNYM', COMEX: 'XCEC' };

export type VendorId = 'ib' | 'iqfeed' | 'dxfeed' | 'exante' | 'rithmic' | 'databento' | 'lse';

/** Vendor symbol for a contract. */
export function contractSymbol(vendor: VendorId, c: FuturesContract): string {
  const code = MONTH_CODES[c.month - 1];
  const exch = FUTURES_EXCHANGE[c.root] ?? 'CME';
  switch (vendor) {
    case 'iqfeed': {
      const prefix = exch === 'NYMEX' || exch === 'COMEX' ? 'Q' : '@';
      return c.explicit ? `${prefix}${c.root}${code}${String(c.year % 100).padStart(2, '0')}` : `${prefix}${c.root}#`;
    }
    case 'dxfeed':
      return `/${c.root}${code}${String(c.year % 100).padStart(2, '0')}:${DX_MIC[exch]}`;
    case 'exante':
      return `${c.root}.${exch}.${code}${c.year}`;
    case 'ib':
      return `${c.root} ${c.year}${String(c.month).padStart(2, '0')}`;
    case 'rithmic':
      return `${c.root}${code}${c.year % 10}`;
    case 'databento':
      // GLBX.MDP3 raw symbol (one year digit) for a typed contract; otherwise Databento's volume-led continuous
      // front month (resolved and rolled by Databento itself, stype_in=continuous).
      return c.explicit ? `${c.root}${code}${c.year % 10}` : `${c.root}.v.0`;
    case 'lse':
      // London Strategic Edge futures / cme folders: CME contract with one year digit (ESZ6).
      return `${c.root}${code}${c.year % 10}`;
  }
}

/**
 * Resolves what the user typed into the vendor's symbol (+ the CME root when known, for specs).
 * Raw vendor symbols ('@NQ#', '/NQ:XCME', 'NQ.CME.Z2026') pass through.
 */
export function vendorSymbol(vendor: VendorId, input: string, now = Date.now()): { symbol: string; root?: string; contract?: FuturesContract } {
  const s = input.trim();
  const c = parseFuturesInput(s, now);
  if (c) return { symbol: contractSymbol(vendor, c), root: c.root, contract: c };
  return { symbol: s, root: rootOfVendorSymbol(s) };
}

/** CME root inside a vendor symbol: '@NQ#', 'QGC#', '@NQZ26', '/NQZ26:XCME', '/NQ:XCME', 'NQ.CME.Z2026'. */
export function rootOfVendorSymbol(sym: string): string | undefined {
  let s = sym.trim().toUpperCase();
  s = s.replace(/^\//, '').replace(/:[A-Z]+$/, '').replace(/\{.*\}$/, '');
  const cont = /^([A-Z0-9]+)\.[CVN]\.\d{1,2}$/.exec(s); // Databento continuous: ES.v.0, CL.c.1, GC.n.0
  if (cont) s = cont[1];
  const dot = /^([A-Z0-9]+)\.[A-Z]+(?:\.[FGHJKMNQUVXZ]\d{4})?$/.exec(s);
  if (dot) s = dot[1];
  s = s.replace(/#C?$/, '');
  const known = (r: string) => (FUTURES_TICK[r] !== undefined ? r : undefined);
  const strip = (x: string) => known(x) ?? known(x.replace(/[FGHJKMNQUVXZ]\d{1,4}$/, ''));
  if (s.startsWith('@')) return strip(s.slice(1));
  if (s.startsWith('Q') && s.length > 2) {
    const r = strip(s.slice(1));
    if (r && (FUTURES_EXCHANGE[r] === 'NYMEX' || FUTURES_EXCHANGE[r] === 'COMEX')) return r;
  }
  return strip(s);
}

/** Tick size / point value fallback from futuresSpecs for a root. */
export function rootSpecs(root: string | undefined): { tickSize?: number; pointValue?: number } {
  if (!root) return {};
  return { tickSize: FUTURES_TICK[root], pointValue: FUTURES_POINT_VALUE[root] };
}

/** Picker presets (front month resolved at connect time) + vendor-format examples. */
export function vendorPresets(vendor: VendorId, now = Date.now()): Array<{ symbol: string; name: string }> {
  const roots = ['NQ', 'ES', 'GC', 'CL', 'MNQ', 'MES', 'YM', 'RTY'];
  const out = roots.map((r) => ({ symbol: r, name: `${r} front month → ${contractSymbol(vendor, frontMonth(r, now))}` }));
  const raw: Record<VendorId, string[]> = {
    ib: [],
    iqfeed: ['@NQ#', '@ES#', 'QGC#', 'QCL#'],
    dxfeed: ['/NQ:XCME', '/ES:XCME'],
    exante: [],
    rithmic: [],
    databento: ['ES.c.0', 'NQ.c.0', 'CL.n.0', 'GC.n.0'],
    lse: [],
  };
  for (const r of raw[vendor]) out.push({ symbol: r, name: `${r} (vendor symbol, verbatim)` });
  return out;
}
