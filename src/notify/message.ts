/**
 * Telegram / WhatsApp message text for a notification (pure): a headline, the trade plan (entry, stop, target, R:R,
 * $ risk / $ target, stake & leverage) and where it came from. Telegram gets HTML (parse_mode HTML), WhatsApp its own
 * *bold* / _italic_ markup. The caption under the chart image is capped at 1024 characters by both services: when the
 * full text is longer, the caption is the compact plan and the full text follows as a second message.
 * Used by src/notify/outbox.ts.
 */

export type NotifyChannel = 'telegram' | 'whatsapp' | 'email';
export type NotifyKind = 'setup' | 'strategy' | 'drawing' | 'ide' | 'manual' | 'test';

export interface PlanStake {
  /** Order value in USD (the "Amount (USD)" on an exchange ticket). */
  notional: number;
  /** Margin to post at `lev`. */
  stake: number;
  lev: number;
  qty?: number;
  unitName?: string;
  lots?: number;
  liq?: number;
}

export interface TradePlan {
  side: 'long' | 'short';
  entry: number;
  stop: number;
  /** First target (more in `targets`). */
  target?: number;
  targets?: number[];
  rr?: number;
  /** R:R after the spread and fees (Prop stake plan), shown next to the price R:R. */
  rrNet?: number;
  riskUsd?: number;
  profitUsd?: number;
  stake?: PlanStake;
  /** Size line, e.g. "0.42 lots (EUR/USD)". */
  size?: string;
  /** Price tick (decimals); 0 = from the price. */
  tick?: number;
  /** e.g. "market", "limit order". */
  entryType?: string;
  warnings?: string[];
}

export interface NotifyEvent {
  kind: NotifyKind;
  /** Strategy / source name (filters match on it). */
  source: string;
  title: string;
  body?: string;
  /** Status word: TRIGGERED, TP1 HIT, ALERT … */
  status?: string;
  symbol?: string;
  /** Feed key (#feed value / setup venue) and its label. */
  feed?: string;
  feedLabel?: string;
  tfMs?: number;
  ts: number;
  plan?: TradePlan;
  /** Same key within the de-duplication window = sent once. */
  dedupeKey?: string;
  /** This event is about an entry (forming / triggered / manual): the chart image is attached by default. */
  entry?: boolean;
  /** The strategy's rules checker (✓ met · … waiting · ✗ failed) at the time of the alert. */
  rules?: { head: string; lines: string[] };
  /** Chart context sent with the image (e.g. the Top-down MTF read and its swing levels). */
  context?: { head: string; lines: string[] };
}

export const CAPTION_MAX = 1024;
export const TEXT_MAX = 4096;

const escHtml = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
/** WhatsApp has no escaping: neutralise the markup characters in free text. */
const escWa = (s: string) => s.replace(/[*_~`]/g, (c) => `${c}​`);

/** Decimals for a price: enough for its magnitude, more when the tick needs them (a chart row can be coarser than the tick). */
export function priceDecimals(p: number, tick = 0): number {
  const a = Math.abs(p);
  const mag = a >= 1000 ? 2 : a >= 10 ? 3 : a >= 1 ? 4 : a >= 0.01 ? 5 : 8;
  if (!(tick > 0)) return mag;
  const s = String(tick);
  const t = s.includes('e-') ? Number(s.split('e-')[1]) : s.indexOf('.') < 0 ? 0 : s.length - s.indexOf('.') - 1;
  return Math.min(10, Math.max(mag, t));
}

export function fmtPx(p: number, tick = 0): string {
  if (!Number.isFinite(p)) return '—';
  const d = priceDecimals(p, tick);
  return p.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}

export const fmtUsd = (v: number) => `$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pctOf = (from: number, to: number) => (from ? ((to - from) / from) * 100 : 0);
const sPct = (v: number) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(2)}%`;

export function tfText(ms?: number): string {
  if (!ms || ms <= 0) return '';
  const m = Math.round(ms / 60000);
  if (m < 1) return `${Math.round(ms / 1000)}s`;
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${+(m / 60).toFixed(2)}h`;
  if (m < 10080) return `${+(m / 1440).toFixed(2)}D`;
  return m < 40000 ? `${+(m / 10080).toFixed(2)}W` : 'M';
}

const utc = (ts: number) => {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
};

/** R:R from the plan (given, or from entry / stop / first target). */
export function planRR(p: TradePlan): number | undefined {
  if (p.rr != null && Number.isFinite(p.rr)) return p.rr;
  const t = p.target ?? p.targets?.[0];
  const risk = Math.abs(p.entry - p.stop);
  return t != null && risk > 0 ? Math.abs(t - p.entry) / risk : undefined;
}

/** True when the stop and the target sit on the right sides of the entry. */
export function planValid(p: TradePlan): boolean {
  const d = p.side === 'long' ? 1 : -1;
  const t = p.target ?? p.targets?.[0];
  return Number.isFinite(p.entry) && Number.isFinite(p.stop) && (p.entry - p.stop) * d > 0 && (t == null || (t - p.entry) * d > 0);
}

interface Markup {
  b(s: string): string;
  i(s: string): string;
  code(s: string): string;
  esc(s: string): string;
}
const HTML: Markup = { b: (s) => `<b>${s}</b>`, i: (s) => `<i>${s}</i>`, code: (s) => `<code>${s}</code>`, esc: escHtml };
const WA: Markup = { b: (s) => `*${s}*`, i: (s) => `_${s}_`, code: (s) => `\`${s}\``, esc: escWa };

function planLines(p: TradePlan, m: Markup, compact: boolean): string[] {
  const px = (v: number) => m.code(fmtPx(v, p.tick));
  const out: string[] = [];
  const targets = p.targets?.length ? p.targets : p.target != null ? [p.target] : [];
  out.push(`▶️ Entry ${px(p.entry)}${p.entryType ? ` ${m.esc(`(${p.entryType})`)}` : ''}`);
  out.push(`⛔ Stop ${px(p.stop)} (${sPct(pctOf(p.entry, p.stop))})`);
  targets.slice(0, compact ? 2 : 5).forEach((t, i) => out.push(`🎯 ${targets.length > 1 ? `TP${i + 1}` : 'Target'} ${px(t)} (${sPct(pctOf(p.entry, t))})`));
  const rr = planRR(p);
  const net = p.rrNet != null && Number.isFinite(p.rrNet) && (rr == null || Math.abs(p.rrNet - rr) >= 0.01) ? ` (${p.rrNet.toFixed(2)} after spread & fees)` : '';
  const money = [rr != null ? `R:R ${m.b(rr.toFixed(2))}${net}` : '', p.riskUsd ? `risk ${m.b(fmtUsd(p.riskUsd))}` : '', p.profitUsd ? `target ${m.b(fmtUsd(p.profitUsd))}` : ''].filter(Boolean);
  if (money.length) out.push(`⚖️ ${money.join(' · ')}`);
  if (p.stake && p.stake.notional > 0) {
    const s = p.stake;
    const qty = s.qty ? ` · ${+s.qty.toPrecision(6)} ${m.esc(s.unitName ?? 'units')}${s.lots ? ` (${+s.lots.toFixed(3)} lots)` : ''}` : '';
    out.push(`💵 Order ${m.b(fmtUsd(s.notional))} · stake ${m.b(fmtUsd(s.stake))} @ ${m.b(`${s.lev}×`)}${qty}`);
    if (!compact && s.liq != null && Number.isFinite(s.liq)) out.push(`☠️ Liquidation ≈ ${px(s.liq)}`);
  }
  if (p.size) out.push(`📦 ${m.esc(p.size)}`);
  if (!compact) for (const w of (p.warnings ?? []).slice(0, 4)) out.push(`⚠️ ${m.esc(w)}`);
  return out;
}

function compose(e: NotifyEvent, m: Markup, compact: boolean): string {
  const lines: string[] = [];
  const p = e.plan;
  const icon = p ? (p.side === 'long' ? '🟢' : '🔴') : e.kind === 'test' ? '🧪' : '🔔';
  const market = [e.symbol, tfText(e.tfMs)].filter(Boolean).join(' · ');
  const head = p ? `${p.side.toUpperCase()}${market ? ` · ${market}` : ''}` : market || e.title;
  lines.push(`${icon} ${m.b(m.esc(head))}${e.status ? ` — ${m.esc(e.status)}` : ''}`);
  const sub = p || market ? e.title : '';
  if (sub && sub !== head) lines.push(m.i(m.esc(sub)));
  if (p) {
    lines.push('━━━━━━━━━━━━');
    if (!planValid(p)) lines.push(`⚠️ ${m.esc('stop / target on the wrong side of the entry — check the box')}`);
    lines.push(...planLines(p, m, compact));
  }
  if (e.rules?.lines.length) {
    lines.push('', `📋 ${m.b(m.esc(`Rules — ${e.rules.head}`))}`);
    for (const l of e.rules.lines.slice(0, compact ? 6 : 14)) lines.push(m.esc(l));
  }
  if (e.context?.lines.length) {
    lines.push('', `🧭 ${m.b(m.esc(e.context.head))}`);
    for (const l of e.context.lines.slice(0, compact ? 3 : 8)) lines.push(m.esc(l));
  }
  if (e.body && !(compact && (p || e.rules))) lines.push('', m.esc(e.body.slice(0, compact ? 300 : 1500)));
  lines.push('');
  const meta = [e.feedLabel || e.feed ? `📡 ${m.esc(e.feedLabel || e.feed || '')}` : '', `🕒 ${utc(e.ts)}`].filter(Boolean).join(' · ');
  lines.push(meta);
  lines.push(m.i(m.esc(`${e.source} · TradeMax${e.kind === 'test' ? '' : ' · notification only, not an order'}`)));
  return lines.join('\n');
}

/** Caption (≤ 1024) and full text (≤ 4096) for one channel. Text equal to the caption = one message. */
export function formatFor(channel: NotifyChannel, e: NotifyEvent): { caption: string; text: string } {
  if (channel === 'email') return { caption: emailSubject(e), text: emailHtml(e) };
  const m = channel === 'telegram' ? HTML : WA;
  const full = compose(e, m, false);
  const text = full.length > TEXT_MAX ? cut(full, TEXT_MAX, channel) : full;
  if (text.length <= CAPTION_MAX) return { caption: text, text };
  const short = compose(e, m, true);
  return { caption: short.length <= CAPTION_MAX ? short : cut(short, CAPTION_MAX, channel), text };
}

/** Cuts to `max` characters without leaving a broken HTML tag or entity behind. */
function cut(s: string, max: number, channel: NotifyChannel): string {
  let t = s.slice(0, max - 20);
  if (channel === 'telegram') {
    t = t.replace(/<[^>]*$/, '').replace(/&[a-z]*$/, '');
    // Close tags left open by the cut.
    const open: string[] = [];
    for (const mm of t.matchAll(/<(\/?)(b|i|code)>/g)) {
      if (mm[1]) open.pop();
      else open.push(mm[2]);
    }
    t += open.reverse().map((x) => `</${x}>`).join('');
  }
  return `${t}…`;
}

/** Plain one-line summary for the send log. */
export function logLine(e: NotifyEvent): string {
  const p = e.plan;
  const t = p ? (p.target ?? p.targets?.[0]) : undefined;
  return p ? `${p.side.toUpperCase()} ${e.symbol ?? ''} @ ${fmtPx(p.entry, p.tick)} SL ${fmtPx(p.stop, p.tick)}${t != null ? ` TP ${fmtPx(t, p.tick)}` : ''} — ${e.title}` : `${e.title}${e.body ? ` — ${e.body}` : ''}`;
}

/** Email subject: "[TradeMax] LONG BTCUSDT · ICC — SIGNAL". */
export function emailSubject(e: NotifyEvent): string {
  const side = e.plan ? `${e.plan.side.toUpperCase()} ` : '';
  return `[TradeMax] ${side}${e.symbol ? `${e.symbol} · ` : ''}${e.title}${e.status ? ` — ${e.status}` : ''}`.replace(/\s+/g, ' ').slice(0, 200);
}

/** Email body: the chart image (cid:chart, attached by the main process when sent) above the same plan as Telegram. */
export function emailHtml(e: NotifyEvent): string {
  const body = compose(e, HTML, false)
    .split('\n')
    .map((l) => (l ? l : '&nbsp;'))
    .join('<br>');
  return `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;line-height:1.5;color:#1b1f2a;max-width:760px">
<img src="cid:chart" alt="" style="max-width:100%;border-radius:6px;display:block;margin:0 0 12px">
<div style="background:#f6f8fb;border:1px solid #e2e6ee;border-radius:8px;padding:12px 14px">${body}</div>
<p style="color:#7a8292;font-size:12px">Sent by TradeMax on your PC. Notification only — nothing was ordered.</p></div>`;
}
