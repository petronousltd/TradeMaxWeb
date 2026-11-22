import { isCalendarTf, tfLabel as coreTfLabel } from '../core/timeframes';
/**
 * Trading context for the journal's auto-fill: what is on the chart right now (symbol, price, timeframe), the open
 * paper position, the most recent Long / Short position drawing, the account mode and the point value.
 * The main window builds it from the live app (`collectContext`) and publishes a copy (localStorage
 * `trademax.journal.ctx.v1` + BroadcastChannel "trademax-journal") so a detached journal window can use it too; the
 * detached window asks the main window for a chart snapshot over the same channel.
 */

export interface JournalContext {
  at: number;
  symbol?: string;
  /** Human name of the instrument when the venue has one ("Boom 1000 Index"). */
  symbolName?: string;
  price?: number;
  tfMs?: number;
  pointValue?: number;
  account?: string;
  position?: { side: 'long' | 'short'; qty: number; entry: number; stop?: number; target?: number; openedAt: number };
  /** The newest Long / Short position drawing on this symbol. */
  plan?: { side: 'long' | 'short'; entry: number; stop: number; target: number; qty?: number; ts: number };
}

export const CTX_KEY = 'trademax.journal.ctx.v1';
export const CHANNEL = 'trademax-journal';

interface AppLike {
  feed?: { symbol?: string; name?: string };
  fp?: { bars?: ReadonlyArray<{ start: number; close: number }> };
  cfg?: { timeframeMs?: number; risk?: { pointValue?: number } };
  broker?: { position?: { side: 'long' | 'short'; qty: number; entry: number; stop: number; target?: number; openedAt: number } };
  router?: { armed?: boolean };
  lastTrade?: { price: number };
}
interface DrawingsLike {
  objs: ReadonlyArray<{ kind: string; pts: ReadonlyArray<{ t: number; p: number }>; pos?: { qty?: number }; id?: string }>;
  symbol?: string;
}

const ok = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** Builds the context from the live app (main window only). */
export function collectContext(app: AppLike, drawings?: DrawingsLike, now = Date.now()): JournalContext {
  const bars = app.fp?.bars ?? [];
  const last = bars[bars.length - 1];
  const price = ok(app.lastTrade?.price) ? app.lastTrade!.price : last?.close;
  const ctx: JournalContext = { at: now };
  const sym = app.feed?.symbol;
  if (sym) ctx.symbol = cleanSymbol(sym);
  const name = app.feed?.name;
  if (name && !/^(Deriv|Binance|Bybit|OKX|Coinbase|Kraken)\b.*·/i.test(name) && name.length <= 60) ctx.symbolName = name;
  if (ok(price)) ctx.price = price;
  if (ok(app.cfg?.timeframeMs)) ctx.tfMs = app.cfg!.timeframeMs;
  if (ok(app.cfg?.risk?.pointValue) && app.cfg!.risk!.pointValue! > 0) ctx.pointValue = app.cfg!.risk!.pointValue;
  ctx.account = app.router?.armed ? 'Live' : 'Paper';
  const p = app.broker?.position;
  if (p && ok(p.entry) && ok(p.qty) && p.qty > 0) ctx.position = { side: p.side, qty: p.qty, entry: p.entry, stop: ok(p.stop) ? p.stop : undefined, target: ok(p.target) ? p.target : undefined, openedAt: p.openedAt };
  // The newest Long / Short drawing (points: 0 = entry, 1 = target, 2 = stop).
  if (drawings && (!drawings.symbol || !sym || drawings.symbol === sym)) {
    for (let i = drawings.objs.length - 1; i >= 0; i--) {
      const d = drawings.objs[i];
      if (!/^(prop)?(long|short)$/.test(d.kind) || d.pts.length < 3) continue;
      const [e, t, s] = d.pts;
      if (![e.p, t.p, s.p].every(ok)) continue;
      ctx.plan = { side: d.kind.endsWith('long') ? 'long' : 'short', entry: e.p, target: t.p, stop: s.p, qty: ok(d.pos?.qty) && d.pos!.qty! > 0 ? d.pos!.qty : undefined, ts: e.t };
      break;
    }
  }
  return ctx;
}

/** "frxXAUUSD" → "XAUUSD", "BINANCE:BTCUSDT" → "BTCUSDT". */
export function cleanSymbol(s: string): string {
  return s.replace(/^[A-Z]+:/, '').replace(/^frx/i, '').trim();
}

/** Timeframe → the journal's default Timeframe options. */
export function tfLabel(ms?: number): string | undefined {
  if (!ok(ms)) return undefined;
  if (isCalendarTf(ms)) return coreTfLabel(ms);
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.round(m / 60)}H`;
  return `${Math.round(m / 1440)}D`;
}

export interface Prefill {
  symbol?: string;
  side?: 'long' | 'short';
  qty?: number;
  entry?: number;
  exit?: number;
  stop?: number;
  target?: number;
  ts?: number;
  exitTs?: number;
  account?: string;
  pointValue?: number;
  timeframe?: string;
  /** Where the trade details came from, shown to the user. */
  source?: 'position' | 'drawing' | 'chart';
}

/**
 * What a new journal entry should start with:
 *  - an open paper position → its side / qty / entry / stop / target / open time, exit = the current price;
 *  - else the newest Long / Short drawing → side / entry / stop / target (/ qty), exit = the current price;
 *  - else the chart → entry = the current price.
 * Context older than `maxAgeMs` (a detached window whose main window is gone) is ignored except for the symbol.
 */
export function prefillFrom(ctx: JournalContext | undefined, now = Date.now(), maxAgeMs = 10 * 60_000): Prefill {
  if (!ctx) return {};
  const fresh = now - ctx.at <= maxAgeMs;
  const out: Prefill = { symbol: ctx.symbol, account: ctx.account, pointValue: ctx.pointValue, timeframe: tfLabel(ctx.tfMs) };
  if (!fresh) return { symbol: ctx.symbol, timeframe: out.timeframe };
  if (ctx.position) {
    const p = ctx.position;
    return { ...out, side: p.side, qty: p.qty, entry: p.entry, stop: p.stop, target: p.target, ts: p.openedAt, exit: ctx.price, exitTs: now, source: 'position' };
  }
  if (ctx.plan) {
    const p = ctx.plan;
    return { ...out, side: p.side, qty: p.qty, entry: p.entry, stop: p.stop, target: p.target, ts: Math.min(now, p.ts), exit: ctx.price, exitTs: now, source: 'drawing' };
  }
  return { ...out, entry: ctx.price, source: ctx.price !== undefined ? 'chart' : undefined };
}

/** Main window: publish the context (when it changed) and answer snapshot requests from detached journal windows. */
export function publishContext(getCtx: () => JournalContext, snapshot: () => string | undefined): () => void {
  let last = '';
  let lastAt = 0;
  const bc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(CHANNEL) : undefined;
  const push = (force = false) => {
    const ctx = getCtx();
    const sig = JSON.stringify({ ...ctx, at: 0 });
    // Publish on change, and at least every 30 s so a detached window knows the main window is alive.
    if (!force && sig === last && ctx.at - lastAt < 30_000) return;
    last = sig;
    lastAt = ctx.at;
    try {
      localStorage.setItem(CTX_KEY, JSON.stringify(ctx));
    } catch {
      /* storage unavailable */
    }
  };
  const timer = setInterval(() => push(), 2_000);
  push(true);
  if (bc)
    bc.onmessage = (ev: MessageEvent) => {
      const m = ev.data as { type?: string; id?: string };
      if (m?.type === 'snapshot-req' && typeof m.id === 'string') bc.postMessage({ type: 'snapshot', id: m.id, data: snapshot() ?? null });
      if (m?.type === 'ctx-req') push(true);
    };
  return () => {
    clearInterval(timer);
    bc?.close();
  };
}

/** Detached window: the latest published context. */
export function readContext(): JournalContext | undefined {
  try {
    const c = JSON.parse(localStorage.getItem(CTX_KEY) ?? 'null') as JournalContext | null;
    return c && typeof c === 'object' && typeof c.at === 'number' ? c : undefined;
  } catch {
    return undefined;
  }
}

/** Detached window: ask the main window for a chart snapshot (resolves undefined after `timeoutMs`). */
export function requestSnapshot(timeoutMs = 1500): Promise<string | undefined> {
  if (typeof BroadcastChannel === 'undefined') return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const bc = new BroadcastChannel(CHANNEL);
    const id = Math.random().toString(36).slice(2);
    const done = (v: string | undefined) => {
      clearTimeout(t);
      bc.close();
      resolve(v);
    };
    const t = setTimeout(() => done(undefined), timeoutMs);
    bc.onmessage = (ev: MessageEvent) => {
      const m = ev.data as { type?: string; id?: string; data?: string | null };
      if (m?.type === 'snapshot' && m.id === id) done(typeof m.data === 'string' && m.data.startsWith('data:image/') ? m.data : undefined);
    };
    bc.postMessage({ type: 'snapshot-req', id });
  });
}

/** JPEG snapshot of a canvas, at most `maxW` px wide. */
export function canvasSnapshot(c: HTMLCanvasElement | null | undefined, maxW = 1600): string | undefined {
  if (!c || !c.width || !c.height) return undefined;
  try {
    const s = Math.min(1, maxW / c.width);
    const o = document.createElement('canvas');
    o.width = Math.round(c.width * s);
    o.height = Math.round(c.height * s);
    const g = o.getContext('2d')!;
    g.fillStyle = '#0a0c13';
    g.fillRect(0, 0, o.width, o.height);
    g.drawImage(c, 0, 0, o.width, o.height);
    return o.toDataURL('image/jpeg', 0.8);
  } catch {
    return undefined;
  }
}
