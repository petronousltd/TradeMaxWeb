import { fetchOnchain, FetchOnchainOptions, OnchainSnapshot } from '../analysis/onchain';

/**
 * Sidebar panel for free BTC network metrics (mempool.space). Mount: `new OnchainPanel(document.getElementById('onchainRoot')!)`.
 * Refreshes every 60 s (only while the root is visible, i.e. its tab is open); each metric keeps its last good
 * value if a refresh of that endpoint fails. Call `dispose()` to stop the timer.
 */
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const n = (x: number, d = 0) => x.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
const sgn = (x: number | undefined, d = 2) => (x === undefined || !Number.isFinite(x) ? '–' : `<span class="${x >= 0 ? 'pos' : 'neg'}">${x >= 0 ? '+' : ''}${x.toFixed(d)}%</span>`);
const dur = (ms: number) => {
  const h = ms / 3_600_000;
  return h >= 48 ? `${(h / 24).toFixed(1)} d` : `${h.toFixed(1)} h`;
};

export class OnchainPanel {
  private last: Omit<OnchainSnapshot, 'errors' | 'at'> & { at?: number } = {};
  private errors: string[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;

  constructor(
    private readonly root: HTMLElement,
    private readonly opts: FetchOnchainOptions & { intervalMs?: number } = {},
  ) {
    root.innerHTML = `<div class="crowd">
      <div class="btnrow"><button data-oc="refresh">Refresh</button><span class="muted" data-oc="status">Loading…</span></div>
      <div data-oc="body"></div>
      <div class="muted" style="margin-top:6px">Source: mempool.space public API (free). Network health only — true exchange
      in/out-flows, reserves and wallet labels are paid data (Glassnode, CryptoQuant…) and are <b>not</b> included.
      "Large txs" is a heuristic over the last 10 mempool transactions: unlabelled, direction unknown.</div></div>`;
    root.querySelector<HTMLButtonElement>('[data-oc="refresh"]')!.addEventListener('click', () => void this.refresh());
    void this.refresh();
    this.timer = setInterval(() => {
      if (this.root.offsetParent !== null) void this.refresh();
    }, opts.intervalMs ?? 60_000);
  }

  dispose(): void {
    clearInterval(this.timer);
  }

  async refresh(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const s = await fetchOnchain(this.opts);
      for (const k of ['fees', 'mempool', 'hashrate', 'difficulty', 'height', 'priceUsd', 'largeTxs'] as const) if (s[k] !== undefined) (this.last as Record<string, unknown>)[k] = s[k];
      if (s.errors.length < 7) this.last.at = s.at;
      this.errors = s.errors;
    } catch (e) {
      this.errors = [String(e)];
    } finally {
      this.busy = false;
    }
    this.render();
  }

  private render(): void {
    const L = this.last;
    const status = this.root.querySelector('[data-oc="status"]')!;
    status.innerHTML = `${L.at ? `Updated ${new Date(L.at).toLocaleTimeString()}` : 'No data yet'}${this.errors.length ? ` · <span class="neg">${this.errors.length} error(s)</span>` : ''}`;
    const rows: string[] = [];
    const row = (k: string, v: string) => rows.push(`<tr><td>${k}</td><td>${v}</td></tr>`);
    if (L.priceUsd !== undefined) row('BTC price', `$${n(L.priceUsd)}`);
    if (L.height !== undefined) row('Block height', n(L.height));
    if (L.fees) {
      row('Fee fast / 30m / 1h', `${L.fees.fastest} / ${L.fees.halfHour} / ${L.fees.hour} sat/vB`);
      row('Fee economy / min', `${L.fees.economy} / ${L.fees.minimum} sat/vB`);
    }
    if (L.mempool) {
      row('Mempool txs', n(L.mempool.count));
      row('Mempool size', `${(L.mempool.vsize / 1e6).toFixed(2)} MvB (~${L.mempool.blocksToClear.toFixed(1)} blocks)`);
      row('Pending fees', `${L.mempool.totalFeeBtc.toFixed(4)} BTC`);
    }
    if (L.hashrate) {
      row('Hashrate', `${n(L.hashrate.currentEhs, 1)} EH/s`);
      row('Hashrate 3d', sgn(L.hashrate.changePct, 1));
      row('Difficulty', `${(L.hashrate.currentDifficulty / 1e12).toFixed(2)} T`);
    }
    if (L.difficulty) {
      const d = L.difficulty;
      row('Epoch progress', `${d.progressPct.toFixed(1)}% · ${n(d.remainingBlocks)} blocks left`);
      row('Next retarget (est.)', `${sgn(d.estChangePct)} in ~${dur(d.remainingTimeMs)}`);
      row('Previous retarget', sgn(d.previousChangePct));
      row('Avg block time', `${(d.avgBlockSec / 60).toFixed(2)} min`);
    }
    let txs = '';
    if (L.largeTxs) {
      txs = L.largeTxs.length
        ? `<table><tr><th>Large recent tx (≥${this.opts.largeTxBtc ?? 1} BTC)</th><th>BTC</th><th>sat/vB</th></tr>${L.largeTxs
            .slice(0, 5)
            .map(
              (t) =>
                `<tr><td><a href="https://mempool.space/tx/${encodeURIComponent(t.txid)}" target="_blank" rel="noopener noreferrer">${esc(t.txid.slice(0, 10))}…</a></td><td>${t.valueBtc.toFixed(2)}</td><td>${t.feeRate.toFixed(1)}</td></tr>`,
            )
            .join('')}</table>`
        : `<div class="muted">No ≥${this.opts.largeTxBtc ?? 1} BTC tx among the last 10 mempool entries.</div>`;
    }
    const errs = this.errors.length ? `<div class="muted">${esc(this.errors.join('; '))}</div>` : '';
    this.root.querySelector('[data-oc="body"]')!.innerHTML = (rows.length ? `<table>${rows.join('')}</table>` : '') + txs + errs;
  }
}
