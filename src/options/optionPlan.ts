/**
 * End-to-end option trade plan for a PDF-library strategy (pure; recorded and drawn by src/ui/optionsPdfMount.ts).
 *  - Thesis: why the trade (strategy view, scanner checks that passed, market state at entry).
 *  - Plan A: entry (legs at the chain's fair mid), profit target, stop, time exit, the book's own exit rules, and the
 *    danger levels to watch (break-evens, short strikes, Catolico's 1.5 σ weekly noise band).
 *  - Plan B: the alternative move when Plan A goes wrong, as concrete legs to add — Catolico's adjustment tree for
 *    the call-adjustment family, roll-the-untested-side for two-sided premium sales, roll down / up and out for
 *    one-sided credit, ratio / butterfly conversion for debit directional trades, calendarising for long volatility,
 *    re-hedging for the GARCH delta-hedged trades, a protective option for stock / futures, and Johnson's −4 / −8
 *    ratio levels for his income trades.
 *  - evaluatePlan(): marks the plan to the chain, fires the rules that are hit (each once) for the journal, and
 *    says which plan is in force.
 * Paper planning only: nothing is sent to a broker.
 */
import type { UsChain } from './chain';
import { positionRatios, WARNING_LEVEL } from './johnson';
import type { PdfId, PdfStrategy } from './pdfLibrary';
import { nextAdjustment, sigmaMove, type AdjState } from './pdfRules';
import type { Bias, MarketState, ScanCheck } from './pdfScanner';
import { analyze, MULT, pnlAt, positionGreeks, type Env, type OptLeg } from './strategies';

const DAY = 86_400_000;

export type RuleKind = 'target' | 'stop' | 'time' | 'above' | 'below' | 'ratio' | 'delta';

export interface PlanRule {
  id: string;
  plan: 'A' | 'B';
  kind: RuleKind;
  /** $ P&L for target / stop, price for above / below, ms for time, ratio level, |delta| shares. */
  level: number;
  text: string;
}

export interface PlanBMove {
  id: string;
  /** Rule id that triggers it. */
  rule: string;
  when: string;
  action: string;
  /** Legs to add (signed; closing a leg = the opposite quantity at the same contract). */
  add: OptLeg[];
  result: string;
}

export interface JournalEntry {
  t: number;
  kind: 'created' | 'trigger' | 'planB' | 'note' | 'closed' | 'mark';
  text: string;
  spot?: number;
  pnl?: number;
}

export interface OptionPlan {
  id: string;
  created: number;
  symbol: string;
  strategyId: string;
  pdf: PdfId;
  name: string;
  bias: Bias;
  spot0: number;
  iv0: number;
  /** Rate and dividend yield the legs were priced with (marks reuse them). */
  r?: number;
  q?: number;
  legs: OptLeg[];
  /** + debit paid / − credit received, $. */
  net: number;
  maxProfit: number;
  maxLoss: number;
  breakevens: number[];
  firstExpiry: number;
  thesis: string[];
  planA: { entry: string[]; target: number; stop: number; timeExit: number; exits: string[] };
  planB: PlanBMove[];
  rules: PlanRule[];
  fired: string[];
  journal: JournalEntry[];
  status: 'open' | 'planB' | 'closed';
  closedPnl?: number;
}

const usd = (x: number) => (Math.abs(x) < 0.5 ? '$0' : `${x < 0 ? '−' : ''}${Math.abs(x).toFixed(0)}`);
const fmtK = (x: number) => String(Number(x.toFixed(2)));
const opt = (kind: 'call' | 'put', qty: number, strike: number, expiry: number, iv: number): OptLeg => ({ kind, qty, strike, expiry, price: 0, iv });
const closeOf = (l: OptLeg): OptLeg => ({ ...l, qty: -l.qty });

const ADJ_STATE: Record<string, AdjState> = { ca_long_call: 'long_call', ca_vertical: 'vertical', ca_fly: 'fly', ca_condor: 'condor', ca_ratio: 'ratio', ca_open_ratio_condor: 'open_ratio_condor' };

export interface PlanIn {
  st: Pick<PdfStrategy, 'id' | 'pdf' | 'name' | 'view' | 'exit' | 'adjust' | 'entry'>;
  legs: OptLeg[];
  symbol: string;
  ms: Pick<MarketState, 'spot' | 'atmIv' | 'step' | 'trend' | 'hv20' | 'ivRank'>;
  bias: Bias;
  env: Env;
  checks?: readonly ScanCheck[];
  now?: number;
}

/** Build the recorded plan: thesis, Plan A, Plan B moves and the rules that watch them. */
export function buildOptionPlan(x: PlanIn): OptionPlan {
  const { st, legs, ms, bias, env } = x;
  const now = x.now ?? env.now;
  const S = ms.spot;
  const step = ms.step;
  const a = analyze(legs, S, env, { points: 160, curve: false });
  const opts = legs.filter((l) => l.kind !== 'stock');
  const hasStock = legs.some((l) => l.kind === 'stock');
  const fe = opts.length ? Math.min(...opts.map((l) => l.expiry!)) : now + 30 * DAY;
  const dte = (fe - now) / DAY;
  const credit = a.net < 0;
  const iv = ms.atmIv;
  const sdWeek = 1.5 * sigmaMove(S, iv, 52);
  const sdLife = S * iv * Math.sqrt(Math.max(1, dte) / 365);
  const rules: PlanRule[] = [];
  const planB: PlanBMove[] = [];

  // ── Plan A: target, stop, time ──
  let target: number;
  let stop: number;
  if (!opts.length || (hasStock && bias.vol === 'flat')) {
    target = Math.abs(pnlAt(legs, S + (bias.dir === 'bear' ? -sdLife : sdLife), fe, env));
    stop = -Math.abs(pnlAt(legs, S + (bias.dir === 'bear' ? sdLife : -sdLife) / 2, fe, env));
  } else if (credit) {
    target = Number.isFinite(a.maxProfit) ? 0.5 * a.maxProfit : Math.abs(a.net);
    stop = a.unlimitedLoss ? 2 * a.net : Math.max(a.maxLoss * 0.8, 2 * a.net);
  } else if (a.unlimitedProfit) {
    target = a.net;
    stop = -0.5 * a.net;
  } else {
    target = 0.5 * a.maxProfit;
    stop = -0.5 * a.net;
  }
  if (st.pdf === 'johnson') {
    target = Math.min(target, 0.1 * Math.max(1, a.buyingPower));
    stop = -0.1 * Math.max(1, a.buyingPower);
  }
  let timeExit: number;
  let timeWhy: string;
  if (st.pdf === 'garch') {
    timeExit = now + DAY;
    timeWhy = 'One-day holding period (the paper re-decides daily).';
  } else if (st.id.includes('backspread') && st.pdf === 'elliott') {
    timeExit = fe - 30 * DAY;
    timeWhy = 'Unwind at least a month before expiry (time decay accelerates).';
  } else if (bias.vol === 'short' || credit) {
    timeExit = dte > 28 ? fe - 21 * DAY : fe - 2 * DAY;
    timeWhy = dte > 28 ? 'Close at 21 DTE: gamma risk rises faster than the remaining premium.' : 'Close two days before expiry (pin / assignment risk).';
  } else {
    timeExit = fe - Math.max(1, dte / 3) * DAY;
    timeWhy = 'Close with a third of the time left: theta decay accelerates against long premium.';
  }
  timeExit = Math.max(now + DAY, timeExit);
  rules.push({ id: 'A-target', plan: 'A', kind: 'target', level: target, text: `Take profit at ${usd(target)}` });
  rules.push({ id: 'A-stop', plan: 'A', kind: 'stop', level: stop, text: `Stop: P&L ${usd(stop)} → switch to Plan B or close` });
  rules.push({ id: 'A-time', plan: 'A', kind: 'time', level: timeExit, text: `Time exit ${new Date(timeExit).toISOString().slice(0, 10)} — ${timeWhy}` });

  // Danger levels.
  const shortCalls = opts.filter((l) => l.kind === 'call' && l.qty < 0).map((l) => l.strike!);
  const shortPuts = opts.filter((l) => l.kind === 'put' && l.qty < 0).map((l) => l.strike!);
  const upper = shortCalls.length ? Math.min(...shortCalls) : a.breakevens.filter((b) => b > S)[0] ?? S + sdWeek;
  const lower = shortPuts.length ? Math.max(...shortPuts) : [...a.breakevens].reverse().find((b) => b < S) ?? S - sdWeek;
  // A short strike already through the spot at entry (the PDFs' in-the-money credit spreads) is not a trigger by
  // itself: watch the 1.5 σ band beyond the entry price instead.
  const up = upper <= S ? S + Math.max(sdWeek, step) : bias.vol === 'short' || shortCalls.length ? Math.min(upper, S + Math.max(sdWeek, step)) : S + sdWeek;
  const dn = lower >= S ? S - Math.max(sdWeek, step) : bias.vol === 'short' || shortPuts.length ? Math.max(lower, S - Math.max(sdWeek, step)) : S - sdWeek;
  // For a debit directional spread the short strike on the profit side is the target zone, not a danger.
  const sellsPremium = credit || bias.vol === 'short';
  const why = (side: 'call' | 'put', has: boolean) => (!has || (side === 'call' ? upper <= S : lower >= S) ? '1.5 σ weekly band' : sellsPremium ? `short ${side} tested` : `short ${side} reached — profit zone`);
  rules.push({ id: 'B-above', plan: 'B', kind: 'above', level: up, text: `Price above ${fmtK(up)} (${why('call', shortCalls.length > 0)})` });
  rules.push({ id: 'B-below', plan: 'B', kind: 'below', level: dn, text: `Price below ${fmtK(dn)} (${why('put', shortPuts.length > 0)})` });

  // ── Plan B moves ──
  const exp = fe;
  const far = fe + 28 * DAY;
  const callsLong = opts.filter((l) => l.kind === 'call' && l.qty > 0).map((l) => l.strike!);
  const putsLong = opts.filter((l) => l.kind === 'put' && l.qty > 0).map((l) => l.strike!);
  const adjState = ADJ_STATE[st.id];
  if (adjState) {
    const ks = opts.map((l) => l.strike!);
    const K0 = adjState === 'open_ratio_condor' ? Math.min(...ks) + step : Math.min(...callsLong);
    for (const mv of ['up', 'down'] as const) {
      const s = nextAdjustment(adjState, mv);
      if (!s) {
        planB.push({ id: `B-${mv}`, rule: mv === 'up' ? 'B-above' : 'B-below', when: mv === 'up' ? 'Rally past 1.5 σ' : 'Drop past 1.5 σ', action: 'No adjustment in the book from here — close the position (or box a winning vertical).', add: opts.map(closeOf), result: 'Flat.' });
        continue;
      }
      planB.push({ id: `B-${mv}`, rule: mv === 'up' ? 'B-above' : 'B-below', when: mv === 'up' ? 'Rally past 1.5 σ' : 'Drop past 1.5 σ', action: s.text, add: s.add.map((d) => opt('call', d.qty, K0 + d.dk * step, exp, iv)), result: `→ ${s.to.replace(/_/g, ' ')}` });
    }
  } else if (st.pdf === 'garch') {
    planB.push({ id: 'B-hedge', rule: 'B-delta', when: '|Δ| drifts above 10 shares per option', action: 'Re-hedge: trade stock back to delta-neutral.', add: [], result: 'Delta-neutral again.' });
    rules.push({ id: 'B-delta', plan: 'B', kind: 'delta', level: 10 * Math.max(1, opts.reduce((s, l) => s + Math.abs(l.qty), 0)), text: 'Net |Δ| above 10 shares per option' });
    planB.push({ id: 'B-flip', rule: 'A-time', when: 'Next day: the GARCH signal flips', action: 'Close the option and the hedge (the paper re-decides every day).', add: legs.map(closeOf), result: 'Flat.' });
  } else if (shortCalls.length && shortPuts.length) {
    // Two-sided premium sale: roll the untested side toward the price.
    const putSide = opts.filter((l) => l.kind === 'put');
    const callSide = opts.filter((l) => l.kind === 'call');
    const shiftUp = Math.max(step, Math.round((upper - lower) / 2 / step) * step);
    planB.push({ id: 'B-up', rule: 'B-above', when: `Short call ${fmtK(upper)} tested`, action: `Roll the untested put side up ${fmtK(shiftUp)} for more credit (or close the call side if its loss is 2× its credit).`, add: [...putSide.map(closeOf), ...putSide.map((l) => ({ ...l, strike: l.strike! + shiftUp, price: 0 }))], result: 'Recentred, more credit, risk tilted up.' });
    planB.push({ id: 'B-down', rule: 'B-below', when: `Short put ${fmtK(lower)} tested`, action: `Roll the untested call side down ${fmtK(shiftUp)} for more credit (or close the put side if its loss is 2× its credit).`, add: [...callSide.map(closeOf), ...callSide.map((l) => ({ ...l, strike: l.strike! - shiftUp, price: 0 }))], result: 'Recentred, more credit, risk tilted down.' });
  } else if (credit && (shortPuts.length || shortCalls.length)) {
    const side = shortPuts.length ? 'put' : 'call';
    const dir = side === 'put' ? -1 : 1;
    planB.push({ id: 'B-roll', rule: side === 'put' ? 'B-below' : 'B-above', when: `Short ${side} ${fmtK(side === 'put' ? lower : upper)} tested`, action: `Roll ${side === 'put' ? 'down' : 'up'} two strikes and out one month for a net credit; if no credit is available, close.`, add: [...opts.map(closeOf), ...opts.map((l) => ({ ...l, strike: l.strike! + dir * 2 * step, expiry: far, price: 0 }))], result: 'Further from the price, more time, same width.' });
    planB.push({ id: 'B-win', rule: side === 'put' ? 'B-above' : 'B-below', when: 'Price moves away fast', action: 'Take the gain early once 50 % of the credit is in; optionally re-sell closer.', add: opts.map(closeOf), result: 'Flat with profit.' });
  } else if (bias.dir === 'bull' || bias.dir === 'bear') {
    const right = bias.dir === 'bull' ? 'call' : 'put';
    const dir = bias.dir === 'bull' ? 1 : -1;
    const longs = bias.dir === 'bull' ? callsLong : putsLong;
    const K = longs.length ? (dir > 0 ? Math.min(...longs) : Math.max(...longs)) : Math.round(S / step) * step;
    const shorts = opts.filter((l) => l.kind === right && l.qty < 0).map((l) => l.strike!);
    if (shorts.length) {
      const Ks = dir > 0 ? Math.min(...shorts) : Math.max(...shorts);
      planB.push({ id: 'B-against', rule: dir > 0 ? 'B-below' : 'B-above', when: `Move against past 1.5 σ`, action: `Convert the vertical to a butterfly: sell one more ${fmtK(Ks)} ${right}, buy the ${fmtK(Ks + dir * Math.abs(Ks - K))} ${right} — cuts the cost basis, profit zone stays near ${fmtK(Ks)}.`, add: [opt(right, -1, Ks, exp, iv), opt(right, 1, Ks + dir * Math.abs(Ks - K), exp, iv)], result: 'Butterfly: lower cost, defined risk.' });
      planB.push({ id: 'B-with', rule: dir > 0 ? 'B-above' : 'B-below', when: 'Target reached early', action: `Lock it: add the opposite ${right === 'call' ? 'put' : 'call'} spread at the same strikes (box) or close.`, add: [opt(right === 'call' ? 'put' : 'call', -1, Math.min(K, Ks), exp, iv), opt(right === 'call' ? 'put' : 'call', 1, Math.max(K, Ks), exp, iv)], result: 'Locked value = strike width.' });
    } else {
      planB.push({ id: 'B-against', rule: dir > 0 ? 'B-below' : 'B-above', when: 'Move against past 1.5 σ', action: `Sell two ${right}s one strike ${dir > 0 ? 'up' : 'down'} (1×2 ratio, Catolico): lowers the cost basis; the extra short is uncovered beyond.`, add: [opt(right, -2, K + dir * step, exp, iv)], result: '1×2 ratio spread.' });
      planB.push({ id: 'B-with', rule: dir > 0 ? 'B-above' : 'B-below', when: 'Rally in your favour past 1.5 σ', action: `Sell the next ${right} ${dir > 0 ? 'up' : 'down'} to lock part of the gain (vertical).`, add: [opt(right, -1, K + dir * step, exp, iv)], result: 'Vertical spread.' });
    }
  } else if (bias.vol === 'long') {
    const K = Math.round(S / step) * step;
    planB.push({ id: 'B-stall', rule: 'A-time', when: 'No move by the time exit', action: 'Calendarise: sell the nearer-dated straddle at the money against the long options — or close.', add: [opt('call', -1, K, Math.max(now + 7 * DAY, fe - 21 * DAY), iv), opt('put', -1, K, Math.max(now + 7 * DAY, fe - 21 * DAY), iv)], result: 'Theta turns positive.' });
  }
  if (hasStock && !st.pdf.startsWith('garch')) {
    const long = legs.filter((l) => l.kind === 'stock').reduce((s, l) => s + l.qty, 0) > 0;
    const K = Math.round(S / step) * step;
    planB.push({ id: 'B-protect', rule: long ? 'B-below' : 'B-above', when: long ? 'Drop past 1.5 σ' : 'Rally past 1.5 σ', action: long ? `Buy a ${fmtK(K - step)} put (turns the long into a synthetic call: risk capped).` : `Buy a ${fmtK(K + step)} call (caps the short).`, add: [opt(long ? 'put' : 'call', Math.max(1, Math.round(Math.abs(legs.filter((l) => l.kind === 'stock').reduce((s, l) => s + l.qty, 0)) / MULT)), long ? K - step : K + step, far, iv)], result: 'Defined risk.' });
  }
  if (st.pdf === 'johnson') {
    rules.push({ id: 'B-ratio', plan: 'B', kind: 'ratio', level: WARNING_LEVEL, text: `DTRRR or VTRRR below ${WARNING_LEVEL}` });
    rules.push({ id: 'B-exit', plan: 'B', kind: 'ratio', level: 2 * WARNING_LEVEL, text: `DTRRR or VTRRR below ${2 * WARNING_LEVEL} → exit` });
    planB.push({ id: 'B-jn', rule: 'B-ratio', when: `Ratios cross ${WARNING_LEVEL}`, action: 'Adjust: buy one long option on the tested side (cuts gamma), or roll the tested spread out; exit if the ratios reach −8.', add: [], result: 'Ratios back above the warning level.' });
  }

  const thesis = [
    `${st.name} on ${x.symbol} — ${st.view}.`,
    `Spot ${fmtK(S)}, ATM IV ${(iv * 100).toFixed(1)} %${ms.hv20 ? `, HV20 ${(ms.hv20 * 100).toFixed(1)} %` : ''}${ms.ivRank !== undefined ? `, IV rank ${Math.round(ms.ivRank * 100)}` : ''}, trend ${ms.trend ?? '—'}.`,
    `Direction ${bias.dir}, volatility ${bias.vol}.`,
    ...(x.checks ?? []).filter((c) => c.ok === true).map((c) => `✓ ${c.test}`),
    ...(x.checks ?? []).filter((c) => c.ok === false).map((c) => `✗ ${c.test} (accepted risk)`),
  ];
  const entry = [
    ...opts.map((l) => `${l.qty > 0 ? 'Buy' : 'Sell'} ${Math.abs(l.qty)} ${l.expDate ?? new Date(l.expiry!).toISOString().slice(0, 10)} ${fmtK(l.strike!)} ${l.kind} @ ${l.price.toFixed(2)}`),
    ...legs.filter((l) => l.kind === 'stock').map((l) => `${l.qty > 0 ? 'Buy' : 'Sell'} ${Math.abs(l.qty)} shares @ ${l.price.toFixed(2)}`),
    `Net ${credit ? 'credit' : 'debit'} ${usd(Math.abs(a.net))}; max profit ${a.unlimitedProfit ? 'unlimited' : usd(a.maxProfit)}, max loss ${a.unlimitedLoss ? 'unlimited' : usd(a.maxLoss)}; break-evens ${a.breakevens.map(fmtK).join(' / ') || '—'}.`,
    ...(st.entry ?? []),
  ];
  const id = `${x.symbol}-${st.id}-${now.toString(36)}`;
  return {
    id,
    created: now,
    symbol: x.symbol,
    strategyId: st.id,
    pdf: st.pdf,
    name: st.name,
    bias,
    spot0: S,
    iv0: iv,
    r: env.r,
    q: env.q,
    legs: legs.map((l) => ({ ...l })),
    net: a.net,
    maxProfit: a.unlimitedProfit ? Infinity : a.maxProfit,
    maxLoss: a.unlimitedLoss ? -Infinity : a.maxLoss,
    breakevens: a.breakevens,
    firstExpiry: fe,
    thesis,
    planA: { entry, target, stop, timeExit, exits: st.exit ?? [] },
    planB,
    rules,
    fired: [],
    journal: [{ t: now, kind: 'created', text: `Plan recorded: ${st.name}, net ${credit ? 'credit' : 'debit'} ${usd(Math.abs(a.net))}.`, spot: S, pnl: 0 }],
    status: 'open',
  };
}

export interface PlanMark {
  spot: number;
  pnl: number;
  /** P&L ÷ max risk. */
  pnlPct: number;
  dte: number;
  delta: number;
  dtrrr?: number;
  vtrrr?: number;
  hits: PlanRule[];
  /** Rules hit now that had not fired before. */
  fresh: PlanRule[];
  /** Plan B moves whose rule is hit. */
  moves: PlanBMove[];
  advice: string;
  /** Marked from the chain (true) or by Black-Scholes at the entry IV (false). */
  live: boolean;
}

/** Mark a plan: chain marks where the contracts are listed, Black-Scholes at the leg IV otherwise. */
export function evaluatePlan(p: OptionPlan, envIn: Env, chain?: UsChain, spotOverride?: number): PlanMark {
  const env: Env = { r: p.r ?? envIn.r, q: p.q ?? envIn.q, now: envIn.now };
  const live = !!chain && chain.symbol === p.symbol;
  const spot = spotOverride ?? (live ? chain!.spot : p.spot0);
  let pnl = 0;
  for (const l of p.legs) {
    if (l.kind === 'stock') {
      pnl += l.qty * (spot - l.price);
      continue;
    }
    const c = live && l.occ ? chain!.contracts.find((x) => x.occ === l.occ) : undefined;
    const v = c ? c.fair ?? c.mark : undefined;
    pnl += v !== undefined ? l.qty * MULT * (v - l.price) : pnlAt([l], spot, env.now, env);
  }
  const risk = Number.isFinite(p.maxLoss) ? Math.max(1, Math.abs(p.maxLoss)) : Math.max(1, Math.abs(p.net));
  const g = positionGreeks(p.legs, spot, env);
  const dte = (p.firstExpiry - env.now) / DAY;
  let dtrrr: number | undefined;
  let vtrrr: number | undefined;
  if (p.rules.some((r) => r.kind === 'ratio')) {
    const r = positionRatios(p.legs, spot, env, { hpd: 3, dviv: 2.57, dvrf: 0.0095, ivAt: () => p.iv0 });
    if (r.valid) {
      dtrrr = r.dtrrr;
      vtrrr = r.vtrrr;
    }
  }
  const hits = p.rules.filter((r) => {
    switch (r.kind) {
      case 'target':
        return pnl >= r.level && r.level > 0;
      case 'stop':
        return pnl <= r.level;
      case 'time':
        return env.now >= r.level;
      case 'above':
        return spot >= r.level;
      case 'below':
        return spot <= r.level;
      case 'ratio':
        return (dtrrr !== undefined && dtrrr < r.level) || (vtrrr !== undefined && vtrrr < r.level);
      case 'delta':
        return Math.abs(g.delta) > r.level;
    }
  });
  const fresh = hits.filter((r) => !p.fired.includes(r.id));
  const moves = p.planB.filter((m) => hits.some((h) => h.id === m.rule) || (m.rule === 'A-time' && hits.some((h) => h.id === 'A-time')) || (hits.some((h) => h.id === 'A-stop') && (m.rule === 'B-above' || m.rule === 'B-below') && hits.some((h) => h.id === m.rule)));
  let advice: string;
  if (p.status === 'closed') advice = `Closed at ${usd(p.closedPnl ?? pnl)}.`;
  else if (hits.some((h) => h.id === 'A-target')) advice = 'Plan A target reached — take profit.';
  else if (hits.some((h) => h.id === 'B-exit')) advice = 'Ratios beyond −8 — exit.';
  else if (moves.length) advice = `Plan A is failing — Plan B: ${moves[0].action}`;
  else if (hits.some((h) => h.id === 'A-stop')) advice = 'Stop hit with no Plan B move for this direction — close.';
  else if (hits.some((h) => h.id === 'A-time')) advice = 'Time exit reached — close.';
  else advice = 'Plan A in force — hold; nothing triggered.';
  return { spot, pnl, pnlPct: pnl / risk, dte, delta: g.delta, dtrrr, vtrrr, hits, fresh, moves, advice, live };
}

/** Record freshly fired rules in the journal (each rule once). Returns a new plan. */
export function recordMark(p: OptionPlan, m: PlanMark, now: number): OptionPlan {
  if (!m.fresh.length || p.status === 'closed') return p;
  return {
    ...p,
    fired: [...p.fired, ...m.fresh.map((r) => r.id)],
    journal: [...p.journal, ...m.fresh.map((r) => ({ t: now, kind: 'trigger' as const, text: `${r.plan === 'A' ? 'Plan A' : 'Plan B'} trigger: ${r.text}`, spot: m.spot, pnl: m.pnl }))],
  };
}

/** Apply a Plan B move: its legs (priced by the caller, e.g. via mapToChain) join the position; the journal records it. */
export function applyPlanB(p: OptionPlan, move: PlanBMove, pricedAdd: OptLeg[], now: number, spot: number, pnl: number): OptionPlan {
  // Added legs stay separate rows (a closing order is the opposite quantity at the new price), so P&L =
  // Σ qty·(mark − entry price) stays exact, realised and open together.
  const legs = [...p.legs.map((l) => ({ ...l })), ...pricedAdd.map((l) => ({ ...l }))];
  const cash = pricedAdd.reduce((s, l) => s + l.qty * (l.kind === 'stock' ? 1 : MULT) * l.price, 0);
  return { ...p, legs, net: p.net + cash, status: 'planB', journal: [...p.journal, { t: now, kind: 'planB', text: `Plan B taken: ${move.action} (${cash >= 0 ? 'debit' : 'credit'} ${usd(Math.abs(cash))}) ${move.result}`, spot, pnl }] };
}

export function closePlan(p: OptionPlan, now: number, spot: number, pnl: number, note = ''): OptionPlan {
  return { ...p, status: 'closed', closedPnl: pnl, journal: [...p.journal, { t: now, kind: 'closed', text: `Closed${note ? `: ${note}` : ''} — P&L ${usd(pnl)}`, spot, pnl }] };
}

export function addNote(p: OptionPlan, now: number, text: string): OptionPlan {
  return { ...p, journal: [...p.journal, { t: now, kind: 'note', text }] };
}
