/**
 * Live health check of every feed kind.
 *   npx vite-node scripts/feedHealth.ts                 # all checkable kinds, 20 s each (run in parallel)
 *   npx vite-node scripts/feedHealth.ts -- okx deriv    # only these kinds
 *   npx vite-node scripts/feedHealth.ts -- --ms 10000 --json
 * Keyed feeds read credentials from env vars FINNHUB_KEY, ALPACA_KEY, ALPACA_SECRET (never printed).
 * Reports: verdict (OK / NO DATA / DNS-BLOCKED / ERROR), trades/s, books/s, first trade, aggressor sanity,
 * status sequence and errors. Requires Node ≥ 22 (global WebSocket + fetch).
 */
import { checkFeed, FEED_CATALOG, FeedHealth } from '../src/feeds/health';
import { createFeed, DEFAULT_SYMBOL } from '../src/feeds/registry';

const args = process.argv.slice(2).filter((a) => a !== '--');
const json = args.includes('--json');
const msIdx = args.indexOf('--ms');
const ms = msIdx >= 0 ? Number(args[msIdx + 1]) : 20_000;
const only = args.filter((a, i) => !a.startsWith('--') && (msIdx < 0 || i !== msIdx + 1));

const keys = { finnhubKey: process.env.FINNHUB_KEY, alpacaKey: process.env.ALPACA_KEY, alpacaSecret: process.env.ALPACA_SECRET };
const entries = FEED_CATALOG.filter((e) => e.checkable && (!only.length || only.includes(e.kind)));
const skipped = FEED_CATALOG.filter((e) => !e.checkable && (!only.length || only.includes(e.kind)));

console.log(`Checking ${entries.length} feeds for ${ms / 1000}s each (in parallel)…`);
const results = await Promise.all(
  entries.map(async (e): Promise<{ kind: string; h?: FeedHealth; err?: string }> => {
    const feed = createFeed(e.kind, DEFAULT_SYMBOL[e.kind] ?? '', { keys, speed: 60 });
    if (!feed) return { kind: e.kind, err: 'no factory' };
    try {
      return { kind: e.kind, h: await checkFeed(feed, ms, { hosts: e.hosts, anyHost: e.anyHost }) };
    } catch (err) {
      return { kind: e.kind, err: String(err) };
    }
  }),
);

if (json) {
  console.log(JSON.stringify(results, null, 1));
  process.exit(0);
}

const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : '–');
const rows = results.map(({ kind, h, err }) => {
  if (!h) return [kind, 'ERROR', '', '', '', '', err ?? ''];
  const a = h.aggressor;
  const ft = h.firstTrade ? `${h.firstTrade.side} ${h.firstTrade.size}@${h.firstTrade.price}` : '';
  return [
    kind,
    h.verdict,
    h.tradesPerSec.toFixed(2),
    h.booksPerSec.toFixed(2),
    (h.tickAgreement !== undefined ? `tick-agree ${pct(h.tickAgreement * 100, 100)} · ` : '') +
    (a ? `buy@ask ${pct(a.buyAtAsk, a.buysChecked)} (@bid ${pct(a.buyAtBid, a.buysChecked)}) · sell@bid ${pct(a.sellAtBid, a.sellsChecked)} (@ask ${pct(a.sellAtAsk, a.sellsChecked)})` : h.buyShare !== undefined ? `no book; buys ${pct(h.buyShare * 100, 100)}` : ''),
    ft,
    h.note ?? h.errors.join('; '),
  ];
});
const head = ['feed', 'verdict', 'trades/s', 'books/s', 'aggressor sanity', 'first trade', 'notes'];
const w = head.map((x, i) => Math.min(70, Math.max(x.length, ...rows.map((r) => String(r[i]).length))));
const line = (r: string[]) => '| ' + r.map((c, i) => String(c).slice(0, 70).padEnd(w[i])).join(' | ') + ' |';
console.log('\n' + line(head));
console.log('|' + w.map((x) => '-'.repeat(x + 2)).join('|') + '|');
for (const r of rows) console.log(line(r as string[]));
for (const s of skipped) console.log(line([s.kind, 'SKIPPED', '', '', '', '', 'needs a local bridge / your file']));

console.log('\nStatus sequences:');
for (const { kind, h } of results) {
  if (!h) continue;
  // Compact: consecutive same-state entries collapse to "state×n"; first detail kept.
  const parts: Array<{ s: string; n: number; t: number; d?: string }> = [];
  for (const x of h.statuses) {
    const last = parts[parts.length - 1];
    if (last && last.s === x.s) last.n++;
    else parts.push({ s: x.s, n: 1, t: x.t, d: x.detail });
  }
  const fmtP = (p: (typeof parts)[number]) => `${p.s}${p.n > 1 ? `×${p.n}` : ''}${p.d ? ` (${p.d.slice(0, 50)})` : ''} @${(p.t / 1000).toFixed(1)}s`;
  let seq = parts.map(fmtP).join(' → ');
  if (parts.length > 6) {
    const mid = parts.slice(3, -1);
    const counts: Record<string, number> = {};
    for (const p of mid) counts[p.s] = (counts[p.s] ?? 0) + p.n;
    seq = [...parts.slice(0, 3).map(fmtP), `…(${Object.entries(counts).map(([k, v]) => `${k}×${v}`).join(', ')})`, fmtP(parts[parts.length - 1])].join(' → ');
  }
  console.log(`  ${kind.padEnd(12)} ${seq || '(none)'}`);
  if (h.probes?.length) console.log(`  ${''.padEnd(12)} probes: ${h.probes.map((p) => `${p.host}=${p.ok ? 'ok' : p.code ?? p.error}`).join(', ')}`);
}
process.exit(0);
