import { BookLevel, BookSnapshot, Trade } from '../core/types';
import { FeedBase } from './feed';

/** Deterministic PRNG (mulberry32) so demos and tests are reproducible. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Mode =
  | { kind: 'drift'; until: number; bias: number }
  | { kind: 'flush'; until: number; dir: 1 | -1 }
  | { kind: 'absorb'; until: number; dir: 1 | -1; level: number }
  | { kind: 'rip'; until: number; dir: 1 | -1 };

export interface SyntheticOptions {
  seed?: number;
  /** Simulated start time (ms). Default: a Monday 08:00 New York, so the 09:30 window comes up quickly. */
  startTs?: number;
  /** Simulated seconds per real second. */
  speed?: number;
  tick?: number;
  startPrice?: number;
  symbol?: string;
  /** Simulated seconds generated instantly (in UI-friendly chunks) before real-time playback. */
  backfillSeconds?: number;
}

/**
 * Synthetic futures-like market with planted order-flow events:
 * drift → (flush → absorption at a level with a refilling passive wall → rip the other way) → drift …
 * Not real data — it exists so every tool and the strategy can be exercised offline and in tests.
 */
export class SyntheticFeed extends FeedBase {
  readonly name = 'Synthetic (offline demo)';
  readonly hasDepth = true;
  readonly symbol: string;
  readonly rowSizeHint: number;

  private readonly rand: () => number;
  private readonly tick: number;
  private readonly speed: number;
  private now: number;
  private price: number;
  private mode: Mode;
  private walls = new Map<number, number>();
  private lastBook = 0;
  private timer?: ReturnType<typeof setInterval>;
  private readonly backfillSeconds: number;
  private stopped = false;

  constructor(opts: SyntheticOptions = {}) {
    super();
    this.rand = rng(opts.seed ?? 42);
    this.tick = opts.tick ?? 0.25;
    this.speed = opts.speed ?? 120;
    this.now = opts.startTs ?? Date.UTC(2026, 0, 5, 13, 0, 0);
    this.price = opts.startPrice ?? 20000;
    this.symbol = opts.symbol ?? 'SIM-NQ';
    this.rowSizeHint = this.tick * 2;
    this.mode = { kind: 'drift', until: this.now + 120_000, bias: 0 };
    this.backfillSeconds = opts.backfillSeconds ?? 0;
  }

  start(): void {
    this.stopped = false;
    let remaining = this.backfillSeconds;
    const total = remaining;
    const chunk = 900; // 15 simulated minutes per macrotask keeps the UI responsive
    const backfill = () => {
      if (this.stopped) return;
      if (remaining > 0) {
        const s = Math.min(chunk, remaining);
        this.advance(s);
        remaining -= s;
        this.emitStatus('connecting', `backfilling ${Math.round((1 - remaining / total) * 100)}%`);
        setTimeout(backfill, 0);
        return;
      }
      this.emitStatus('live', `${this.speed}× simulated time`);
      const realMs = 50;
      this.timer = setInterval(() => this.advance((realMs * this.speed) / 1000), realMs);
    };
    backfill();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.emitStatus('stopped');
  }

  /** Generate `seconds` of simulated market synchronously (used by tests and backfill). */
  generate(seconds: number): { trades: Trade[]; books: BookSnapshot[] } {
    const trades: Trade[] = [];
    const books: BookSnapshot[] = [];
    this.step(seconds, (t) => trades.push(t), (b) => books.push(b));
    return { trades, books };
  }

  private advance(seconds: number): void {
    this.step(seconds, (t) => this.emitTrade(t), (b) => this.emitBook(b));
  }

  private step(seconds: number, onTrade: (t: Trade) => void, onBook: (b: BookSnapshot) => void): void {
    const end = this.now + seconds * 1000;
    while (this.now < end) {
      this.nextMode();
      const rate = this.rate();
      this.now += Math.max(1, Math.round((-Math.log(1 - this.rand()) / rate) * 1000));
      onTrade(this.nextTrade());
      if (this.now - this.lastBook >= 1000) {
        this.lastBook = this.now;
        onBook(this.book());
      }
    }
  }

  /** Trades per simulated second. */
  private rate(): number {
    const m = this.mode.kind;
    return m === 'drift' ? 18 : m === 'absorb' ? 45 : 35;
  }

  private nextMode(): void {
    if (this.now < this.mode.until) return;
    const r = this.rand();
    const sec = (lo: number, hi: number) => this.now + (lo + this.rand() * (hi - lo)) * 1000;
    switch (this.mode.kind) {
      case 'drift':
        this.mode =
          r < 0.45
            ? { kind: 'flush', until: sec(40, 90), dir: this.rand() < 0.5 ? -1 : 1 }
            : { kind: 'drift', until: sec(60, 240), bias: (this.rand() - 0.5) * 0.06 };
        break;
      case 'flush': {
        const level = this.price + this.mode.dir * this.tick * 2;
        this.mode = { kind: 'absorb', until: sec(30, 60), dir: this.mode.dir, level };
        this.walls.set(round(level, this.tick), 400);
        break;
      }
      case 'absorb':
        this.walls.delete(round(this.mode.level, this.tick));
        this.mode = { kind: 'rip', until: sec(60, 150), dir: (-this.mode.dir) as 1 | -1 };
        break;
      case 'rip':
        this.mode = { kind: 'drift', until: sec(60, 180), bias: 0 };
        break;
    }
  }

  private nextTrade(): Trade {
    const m = this.mode;
    let pBuy = 0.5;
    let pMove = 0.15;
    let moveDir = 0;
    let sizeMul = 1;
    switch (m.kind) {
      case 'drift':
        pBuy = 0.5 + m.bias;
        break;
      case 'flush':
      case 'rip':
        pBuy = m.dir > 0 ? 0.75 : 0.25;
        pMove = 0.14;
        moveDir = m.dir;
        break;
      case 'absorb':
        // Aggressors keep pushing into the wall but cannot get through it.
        pBuy = m.dir > 0 ? 0.78 : 0.22;
        pMove = 0.12;
        sizeMul = 2;
        break;
    }
    const side = this.rand() < pBuy ? 'buy' : 'sell';
    if (this.rand() < pMove) {
      const dir = moveDir !== 0 && this.rand() < 0.6 ? moveDir : side === 'buy' ? 1 : -1;
      let next = this.price + dir * this.tick;
      if (m.kind === 'absorb' && (next - m.level) * m.dir > 0) next = this.price - dir * this.tick; // wall holds
      this.price = round(next, this.tick);
    }
    const size = Math.max(1, Math.round((1 + -Math.log(1 - this.rand()) * 2.5) * sizeMul));
    return { ts: this.now, price: this.price, size, side };
  }

  private book(): BookSnapshot {
    const bids: BookLevel[] = [];
    const asks: BookLevel[] = [];
    const bestBid = round(this.price - this.tick, this.tick);
    const bestAsk = round(this.price, this.tick) === bestBid ? bestBid + this.tick : round(this.price, this.tick);
    for (let i = 0; i < 20; i++) {
      const bp = round(bestBid - i * this.tick, this.tick);
      const ap = round(bestAsk + i * this.tick, this.tick);
      bids.push([bp, Math.round(5 + this.rand() * 35 + (this.walls.get(bp) ?? 0))]);
      asks.push([ap, Math.round(5 + this.rand() * 35 + (this.walls.get(ap) ?? 0))]);
    }
    return { ts: this.now, bids, asks };
  }
}

function round(x: number, step: number): number {
  return Number((Math.round(x / step) * step).toFixed(10));
}
