import { BookSnapshot, PriceGrid, Side, Trade } from './types';

/**
 * Order-flow signatures (Bookmap "Stops & Icebergs" / Quantower "Power Trades" style), fed by onTrade/onBook:
 *  - IcebergDetector  : a level keeps refilling while trading more than it ever displayed
 *  - StopRunDetector  : a one-sided sweep right after a recent swing high/low breaks (stops triggered)
 *  - PowerTradeDetector: short time-window clusters of one-sided aggressive volume
 * All clocks are exchange timestamps, so they behave identically live and in replay.
 */

// ── Icebergs ──────────────────────────────────────────────────────────────────

export interface IcebergSignal {
  ts: number;
  /** Side of the passive iceberg: 'bid' (hidden buyer, bullish) or 'ask' (hidden seller, bearish). */
  side: 'bid' | 'ask';
  price: number;
  /** Aggressive volume executed into the level during the episode. */
  executed: number;
  /** Largest size ever displayed at the level during the episode. */
  maxDisplayed: number;
  refills: number;
  /** executed − maxDisplayed: volume that can only have come from hidden / reloaded size. */
  hiddenEstimate: number;
  /** Mean size added per refill (the iceberg's visible "tranche"). */
  avgRefill: number;
}

export interface IcebergOptions {
  /** Top levels per side tracked. */
  depthLevels?: number;
  /** Minimum refills (displayed size went back up after being traded into). */
  minRefills?: number;
  /** executed ≥ ratio × maxDisplayed. */
  executedRatio?: number;
  minExecuted?: number;
}

interface IceLevel {
  displayed: number;
  maxDisplayed: number;
  executed: number;
  /** Executed since the previous book update at this level. */
  tradedSinceBook: number;
  refills: number;
  refillSize: number;
  fired: boolean;
}

/**
 * Per visible price level: executed = Σ aggressive volume printing at that price against that side;
 * a refill = on a book update the level shows more than (previous displayed − volume traded there since),
 * i.e. size was reloaded after being hit.
 * Iceberg ⇔ refills ≥ minRefills AND executed ≥ executedRatio × maxDisplayed AND executed ≥ minExecuted.
 * The episode ends when the level leaves the tracked top-N (traded through or pulled). Fires once per episode.
 */
export class IcebergDetector {
  private readonly levels = { bid: new Map<number, IceLevel>(), ask: new Map<number, IceLevel>() };

  constructor(
    private readonly grid: PriceGrid,
    private readonly opts: IcebergOptions = {},
  ) {}

  onBook(b: BookSnapshot): IcebergSignal | undefined {
    const n = this.opts.depthLevels ?? 10;
    let out: IcebergSignal | undefined;
    for (const side of ['bid', 'ask'] as const) {
      const m = this.levels[side];
      // Several prices can share a row: the row shows their total.
      const rows = new Map<number, number>();
      let last = 0, lastPrices = 0, more = false;
      for (const [price, size] of side === 'bid' ? b.bids : b.asks) {
        const row = this.grid.row(price);
        if (!rows.has(row)) {
          if (rows.size === n) {
            more = true;
            break;
          }
          lastPrices = 0;
        }
        rows.set(row, (rows.get(row) ?? 0) + size);
        last = row;
        lastPrices++;
      }
      // The book ends inside a wide row: prices sliding into view would look like reloads.
      if (!more && lastPrices > 1) rows.delete(last);
      for (const [row, size] of rows) {
        const l = m.get(row);
        if (!l) {
          m.set(row, { displayed: size, maxDisplayed: size, executed: 0, tradedSinceBook: 0, refills: 0, refillSize: 0, fired: false });
          continue;
        }
        // Without a reload the level would show displayed − traded; anything above that was refilled.
        const expected = Math.max(0, l.displayed - l.tradedSinceBook);
        if (l.tradedSinceBook > 0 && size > expected + 1e-12) {
          l.refills++;
          l.refillSize += size - expected;
        }
        l.tradedSinceBook = 0;
        l.displayed = size;
        l.maxDisplayed = Math.max(l.maxDisplayed, size);
        out ??= this.check(side, row, l, b.ts);
      }
      for (const row of m.keys()) if (!rows.has(row)) m.delete(row);
    }
    return out;
  }

  /** Sell aggressors hit bid levels, buy aggressors lift ask levels. */
  onTrade(t: Trade): IcebergSignal | undefined {
    const side = t.side === 'sell' ? 'bid' : 'ask';
    const row = this.grid.row(t.price);
    const l = this.levels[side].get(row);
    if (!l) return undefined;
    l.executed += t.size;
    l.tradedSinceBook += t.size;
    return this.check(side, row, l, t.ts);
  }

  private check(side: 'bid' | 'ask', row: number, l: IceLevel, ts: number): IcebergSignal | undefined {
    const { minRefills = 3, executedRatio = 2, minExecuted = 0 } = this.opts;
    if (l.fired || l.refills < minRefills || l.executed < minExecuted || l.executed < executedRatio * l.maxDisplayed) return undefined;
    l.fired = true;
    return {
      ts,
      side,
      price: this.grid.price(row),
      executed: l.executed,
      maxDisplayed: l.maxDisplayed,
      refills: l.refills,
      hiddenEstimate: Math.max(0, l.executed - l.maxDisplayed),
      avgRefill: l.refillSize / l.refills,
    };
  }
}

// ── Stop runs ─────────────────────────────────────────────────────────────────

export interface StopRunSignal {
  ts: number;
  /** 'up' = buy stops above a swing high triggered; 'down' = sell stops below a swing low. */
  direction: 'up' | 'down';
  side: Side;
  /** The swing level that broke. */
  swingPrice: number;
  /** Distinct price rows swept by the burst (including the breaking print). */
  levels: number;
  volume: number;
  /** Furthest price reached by the burst. */
  extreme: number;
}

export interface StopRunOptions {
  /** Swing = max high / min low over this look-back … */
  lookbackMs?: number;
  /** … excluding the most recent `minAgeMs` (the level must be established). */
  minAgeMs?: number;
  /** Burst window that starts at the breaking print. */
  burstMs?: number;
  /** Minimum distinct rows swept. */
  minLevels?: number;
  minVolume?: number;
}

/**
 * Swing high H = max price over [now − lookbackMs, now − minAgeMs] (1-second buckets); swing low L likewise.
 * A buy print above H opens an "up" episode; same-side (buy) prints within `burstMs` of the break are summed.
 * Stop run ⇔ distinct rows ≥ minLevels AND volume ≥ minVolume within the burst. Fires once per episode;
 * a swing level that already broke is not reused.
 */
export class StopRunDetector {
  private readonly secs: Array<{ sec: number; hi: number; lo: number }> = [];
  private ep?: { dir: 'up' | 'down'; side: Side; swing: number; start: number; rows: Set<number>; vol: number; extreme: number; fired: boolean };
  private usedHigh?: number;
  private usedLow?: number;

  constructor(
    private readonly grid: PriceGrid,
    private readonly opts: StopRunOptions = {},
  ) {}

  onTrade(t: Trade): StopRunSignal | undefined {
    const { lookbackMs = 300_000, minAgeMs = 5_000, burstMs = 1_000 } = this.opts;
    let out: StopRunSignal | undefined;

    if (this.ep && t.ts - this.ep.start > burstMs) this.ep = undefined;
    if (this.ep && t.side === this.ep.side) {
      this.ep.rows.add(this.grid.row(t.price));
      this.ep.vol += t.size;
      this.ep.extreme = this.ep.side === 'buy' ? Math.max(this.ep.extreme, t.price) : Math.min(this.ep.extreme, t.price);
      out = this.check(t.ts);
    } else if (!this.ep) {
      const from = Math.floor((t.ts - lookbackMs) / 1000);
      const to = Math.floor((t.ts - minAgeMs) / 1000);
      let hi = -Infinity;
      let lo = Infinity;
      for (const b of this.secs)
        if (b.sec >= from && b.sec <= to) {
          hi = Math.max(hi, b.hi);
          lo = Math.min(lo, b.lo);
        }
      const up = t.side === 'buy' && Number.isFinite(hi) && t.price > hi && hi !== this.usedHigh;
      const down = t.side === 'sell' && Number.isFinite(lo) && t.price < lo && lo !== this.usedLow;
      if (up || down) {
        if (up) this.usedHigh = hi;
        else this.usedLow = lo;
        this.ep = { dir: up ? 'up' : 'down', side: t.side, swing: up ? hi : lo, start: t.ts, rows: new Set([this.grid.row(t.price)]), vol: t.size, extreme: t.price, fired: false };
        out = this.check(t.ts);
      }
    }

    // Record the print into its 1-second bucket and prune beyond the look-back.
    const sec = Math.floor(t.ts / 1000);
    const last = this.secs[this.secs.length - 1];
    if (last && last.sec >= sec) {
      last.hi = Math.max(last.hi, t.price);
      last.lo = Math.min(last.lo, t.price);
    } else this.secs.push({ sec, hi: t.price, lo: t.price });
    const cutoff = Math.floor((t.ts - lookbackMs) / 1000);
    while (this.secs.length && this.secs[0].sec < cutoff) this.secs.shift();
    return out;
  }

  private check(ts: number): StopRunSignal | undefined {
    const { minLevels = 3, minVolume = 0 } = this.opts;
    const e = this.ep!;
    if (e.fired || e.rows.size < minLevels || e.vol < minVolume) return undefined;
    e.fired = true;
    return { ts, direction: e.dir, side: e.side, swingPrice: e.swing, levels: e.rows.size, volume: e.vol, extreme: e.extreme };
  }
}

// ── Power trades ──────────────────────────────────────────────────────────────

export interface PowerTrade {
  /** First and last print of the cluster. */
  start: number;
  end: number;
  side: Side;
  buy: number;
  sell: number;
  /** Dominant-side volume. */
  volume: number;
  /** (dominant − other) / (buy + sell). */
  deltaShare: number;
  priceLow: number;
  priceHigh: number;
  vwap: number;
  trades: number;
  /** Dominant-side volume / baseline window volume. */
  multiple: number;
}

export interface PowerTradeOptions {
  /** Cluster window, e.g. 1000 or 3000 ms. */
  windowMs?: number;
  /** Dominant-side volume ≥ multiple × baseline (EMA of total volume per window-sized bucket). */
  multiple?: number;
  /** One-sidedness: (dominant − other)/(buy + sell) ≥ this. */
  minDeltaShare?: number;
  minVolume?: number;
  /** EMA α for the baseline. */
  emaAlpha?: number;
  /** Completed buckets needed before signals (warm-up). */
  warmupBuckets?: number;
}

/**
 * Quantower-style power trades. Rolling window W over the trade stream; baseline = EMA of total volume in
 * consecutive W-sized buckets (empty buckets count as 0). A cluster fires when, in the last W ms,
 *   dominantVolume ≥ multiple × baseline  AND  deltaShare ≥ minDeltaShare  AND  dominantVolume ≥ minVolume.
 * After firing, the window is cleared so the same prints never fire twice.
 */
export class PowerTradeDetector {
  private readonly win: Trade[] = [];
  private bucket?: number;
  private bucketVol = 0;
  private ema = 0;
  private buckets = 0;

  constructor(private readonly opts: PowerTradeOptions = {}) {}

  onTrade(t: Trade): PowerTrade | undefined {
    const { windowMs = 1000, multiple = 5, minDeltaShare = 0.6, minVolume = 0, emaAlpha = 0.05, warmupBuckets = 10 } = this.opts;

    // Baseline over fixed buckets.
    const b = Math.floor(t.ts / windowMs);
    if (this.bucket === undefined) this.bucket = b;
    if (b > this.bucket) {
      const gaps = Math.min(b - this.bucket, 1000);
      for (let i = 0; i < gaps; i++) {
        const v = i === 0 ? this.bucketVol : 0;
        this.ema = this.buckets === 0 ? v : this.ema + emaAlpha * (v - this.ema);
        this.buckets++;
      }
      this.bucket = b;
      this.bucketVol = 0;
    }
    this.bucketVol += t.size;

    // Rolling window.
    this.win.push(t);
    while (this.win.length && t.ts - this.win[0].ts >= windowMs) this.win.shift();
    if (this.buckets < warmupBuckets || !(this.ema > 0)) return undefined;

    let buy = 0;
    let sell = 0;
    let pv = 0;
    let lo = Infinity;
    let hi = -Infinity;
    for (const x of this.win) {
      if (x.side === 'buy') buy += x.size;
      else sell += x.size;
      pv += x.price * x.size;
      lo = Math.min(lo, x.price);
      hi = Math.max(hi, x.price);
    }
    const side: Side = buy >= sell ? 'buy' : 'sell';
    const dom = Math.max(buy, sell);
    const total = buy + sell;
    const share = total > 0 ? (dom - Math.min(buy, sell)) / total : 0;
    if (dom < multiple * this.ema || share < minDeltaShare || dom < minVolume) return undefined;
    const p: PowerTrade = {
      start: this.win[0].ts,
      end: t.ts,
      side,
      buy,
      sell,
      volume: dom,
      deltaShare: share,
      priceLow: lo,
      priceHigh: hi,
      vwap: pv / total,
      trades: this.win.length,
      multiple: dom / this.ema,
    };
    this.win.length = 0;
    return p;
  }

  /** Current baseline (EMA of volume per window). */
  baseline(): number {
    return this.ema;
  }
}
