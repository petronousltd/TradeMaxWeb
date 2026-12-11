import { maxOf, minOf } from '../core/arrayStats';
/**
 * CFTC Commitments of Traders — who holds the futures, by trader class (weekly, free, public).
 *
 * Traders in Financial Futures (TFF) report — the closest public view of banks vs institutions vs hedge funds vs retail:
 *   Dealer/Intermediary  → banks & swap dealers (sell-side)
 *   Asset Manager/Inst.  → pension funds, insurers, mutual funds (real money)
 *   Leveraged Funds      → hedge funds & CTAs
 *   Other Reportables    → corporates, other large traders
 *   Non-reportable       → small traders (retail proxy)
 * Legacy report: Commercials (hedgers), Non-commercials (large speculators), Non-reportable (small traders).
 *
 * Get the file (free) from cftc.gov → Market Reports → Commitments of Traders → historical "Traders in Financial
 * Futures; Futures Only" (text, comma-delimited, with header), or the Socrata CSV export at publicreporting.cftc.gov.
 * Columns are matched by name (case/underscore-insensitive), so both sources work.
 */

export type CotGroup = 'dealer' | 'assetMgr' | 'levFunds' | 'otherRept' | 'nonRept' | 'commercial' | 'nonCommercial';

export const GROUP_LABEL: Record<CotGroup, string> = {
  dealer: 'Dealers / banks',
  assetMgr: 'Asset managers / institutions',
  levFunds: 'Leveraged funds / hedge funds',
  otherRept: 'Other reportables',
  nonRept: 'Small traders (retail)',
  commercial: 'Commercials (hedgers)',
  nonCommercial: 'Large speculators',
};

const COLUMNS: Record<CotGroup, [string, string]> = {
  dealer: ['dealerpositionslongall', 'dealerpositionsshortall'],
  assetMgr: ['assetmgrpositionslongall', 'assetmgrpositionsshortall'],
  levFunds: ['levmoneypositionslongall', 'levmoneypositionsshortall'],
  otherRept: ['otherreptpositionslongall', 'otherreptpositionsshortall'],
  nonRept: ['nonreptpositionslongall', 'nonreptpositionsshortall'],
  commercial: ['commpositionslongall', 'commpositionsshortall'],
  nonCommercial: ['noncommpositionslongall', 'noncommpositionsshortall'],
};

export interface CotRow {
  market: string;
  date: string; // YYYY-MM-DD
  openInterest: number;
  /** Net position (long − short) per group present in the file. */
  net: Partial<Record<CotGroup, number>>;
}

export interface CotGroupStat {
  group: CotGroup;
  net: number;
  /** Net as % of open interest. */
  netPctOi: number;
  weeklyChange: number;
  /** 0–100: where today's net sits in its lookback range (100 = most long in the window). */
  cotIndex: number;
}

export interface CotSummary {
  market: string;
  date: string;
  report: 'TFF' | 'Legacy';
  stats: CotGroupStat[];
  notes: string[];
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** RFC-4180-ish CSV line splitter (quoted fields, doubled quotes). */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

export function parseCot(text: string): CotRow[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new Error('COT file is empty');
  const header = splitCsvLine(lines[0]).map(norm);
  const col = (name: string) => header.indexOf(name);
  const iMarket = col('marketandexchangenames');
  const iDate = col('reportdateasyyyymmdd') >= 0 ? col('reportdateasyyyymmdd') : col('asofdateinformyymmdd');
  const iOi = col('openinterestall');
  if (iMarket < 0 || iDate < 0 || iOi < 0)
    throw new Error('Not a COT file with headers (need Market_and_Exchange_Names, Report_Date_as_YYYY-MM-DD, Open_Interest_All).');
  // The legacy text files spell the columns out ("Noncommercial Positions-Long (All)"): map them to the API names.
  const ALIAS: Record<string, string> = { noncommpositionslongall: 'noncommercialpositionslongall', noncommpositionsshortall: 'noncommercialpositionsshortall', commpositionslongall: 'commercialpositionslongall', commpositionsshortall: 'commercialpositionsshortall', nonreptpositionslongall: 'nonreportablepositionslongall', nonreptpositionsshortall: 'nonreportablepositionsshortall' };
  const colA = (name: string) => (col(name) >= 0 ? col(name) : ALIAS[name] ? col(ALIAS[name]) : -1);
  const groups = (Object.keys(COLUMNS) as CotGroup[]).filter((g) => colA(COLUMNS[g][0]) >= 0 && colA(COLUMNS[g][1]) >= 0);
  if (!groups.length) throw new Error('No trader-group position columns found.');

  return lines.slice(1).map((line) => {
    const c = splitCsvLine(line);
    const net: Partial<Record<CotGroup, number>> = {};
    for (const g of groups) net[g] = Number(c[colA(COLUMNS[g][0])]) - Number(c[colA(COLUMNS[g][1])]);
    return { market: c[iMarket], date: normDate(c[iDate]), openInterest: Number(c[iOi]), net };
  });
}

function normDate(s: string): string {
  if (/^\d{6}$/.test(s)) return `20${s.slice(0, 2)}-${s.slice(2, 4)}-${s.slice(4, 6)}`; // YYMMDD
  return s.slice(0, 10);
}

export function cotMarkets(rows: CotRow[]): string[] {
  return [...new Set(rows.map((r) => r.market))].sort();
}

/** Latest-week stats for one market with a COT index over `lookbackWeeks` (default 3 years). */
export function summarizeCot(rows: CotRow[], market: string, lookbackWeeks = 156): CotSummary | undefined {
  const hist = rows.filter((r) => r.market === market).sort((a, b) => a.date.localeCompare(b.date));
  const last = hist.at(-1);
  if (!last) return undefined;
  const prev = hist.at(-2);
  const window = hist.slice(-lookbackWeeks);
  const groups = Object.keys(last.net) as CotGroup[];
  const stats: CotGroupStat[] = groups.map((g) => {
    const net = last.net[g]!;
    const series = window.map((r) => r.net[g]!);
    const lo = minOf(series);
    const hi = maxOf(series);
    return {
      group: g,
      net,
      netPctOi: last.openInterest > 0 ? (net / last.openInterest) * 100 : 0,
      weeklyChange: prev ? net - prev.net[g]! : 0,
      cotIndex: hi > lo ? ((net - lo) / (hi - lo)) * 100 : 50,
    };
  });
  const report = groups.includes('dealer') || groups.includes('levFunds') ? 'TFF' : 'Legacy';
  return { market, date: last.date, report, stats, notes: cotNotes(stats) };
}

/** Classic COT reads: extremes (index ≤ 10 / ≥ 90) and smart-vs-dumb-money divergence. */
export function cotNotes(stats: CotGroupStat[]): string[] {
  const by = Object.fromEntries(stats.map((s) => [s.group, s])) as Partial<Record<CotGroup, CotGroupStat>>;
  const n: string[] = [];
  for (const s of stats) {
    if (s.cotIndex >= 90) n.push(`${GROUP_LABEL[s.group]} at a ${Math.round(s.cotIndex)} COT index — near their most net-long in the lookback.`);
    if (s.cotIndex <= 10) n.push(`${GROUP_LABEL[s.group]} at a ${Math.round(s.cotIndex)} COT index — near their most net-short in the lookback.`);
  }
  const smart = by.assetMgr ?? by.commercial;
  const retail = by.nonRept;
  if (smart && retail && Math.sign(smart.weeklyChange) !== Math.sign(retail.weeklyChange) && smart.weeklyChange !== 0)
    n.push(`${GROUP_LABEL[smart.group]} ${smart.weeklyChange > 0 ? 'added' : 'cut'} net longs while small traders did the opposite this week.`);
  if (by.levFunds && Math.abs(by.levFunds.netPctOi) >= 20)
    n.push(`Hedge funds hold ${by.levFunds.netPctOi.toFixed(0)}% of OI net — crowded positioning, squeeze-prone.`);
  if (!n.length) n.push('No COT extremes this week.');
  return n;
}

// ── History files: cftc.gov/files/dea/history (one zip per year) ──

/** Text of the first file in a zip (stored or deflate), using the browser's DecompressionStream. */
export async function unzipFirst(bytes: Uint8Array): Promise<string> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // End of central directory → first central entry → its local header (sizes are reliable there).
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip file');
  const cd = dv.getUint32(eocd + 16, true);
  if (dv.getUint32(cd, true) !== 0x02014b50) throw new Error('bad zip directory');
  const method = dv.getUint16(cd + 10, true);
  const csize = dv.getUint32(cd + 20, true);
  const lho = dv.getUint32(cd + 42, true);
  const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
  const data = bytes.subarray(start, start + csize);
  if (method === 0) return new TextDecoder().decode(data);
  if (method !== 8) throw new Error(`zip method ${method} not supported`);
  const out = new Blob([new Uint8Array(data)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Response(out).text();
}

/** Header line plus only the lines that mention `query` (the yearly files hold every market). */
export function filterCotText(text: string, query: string): string {
  const q = query.toUpperCase();
  const nl = text.indexOf('\n');
  const out = [text.slice(0, nl)];
  for (const line of text.slice(nl + 1).split('\n')) if (line.toUpperCase().includes(q)) out.push(line);
  return out.join('\n');
}

/** Yearly history file URL: TFF (financial futures) or legacy, futures only. */
export function cotHistoryUrl(ds: 'tff' | 'legacy', year: number): string {
  return ds === 'tff' ? `https://www.cftc.gov/files/dea/history/fut_fin_txt_${year}.zip` : `https://www.cftc.gov/files/dea/history/deacot${year}.zip`;
}
