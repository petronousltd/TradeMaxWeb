import { clearSymbolCache, fetchSymbols, searchSymbols, SymbolInfo, SymbolList } from '../feeds/symbols';

/**
 * Searchable symbol dropdown bound to the existing #symbol input. The list is loaded from the selected
 * feed's venue (sorted by 24h volume) whenever the feed changes; typing filters it, ↑/↓/Enter/Esc navigate.
 */
export class SymbolPicker {
  private list?: SymbolList;
  private shown: SymbolInfo[] = [];
  private active = 0;
  private kind = '';
  private loading?: Promise<void>;
  /** Category tab (the list's `market`, e.g. Vest: stocks / forex / crypto / commodities / indices / etfs); '' = all. */
  private cat = '';
  private lastAll = false;

  constructor(
    private readonly input: HTMLInputElement,
    button: HTMLButtonElement,
    private readonly panel: HTMLDivElement,
    private readonly onPick: (symbol: string) => void,
  ) {
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.addEventListener('focus', () => {
      input.select();
      void this.open(true);
    });
    input.addEventListener('input', () => void this.open());
    input.addEventListener('keydown', (e) => this.onKey(e));
    button.addEventListener('mousedown', (e) => {
      e.preventDefault();
      if (this.panel.hidden) {
        input.focus();
        void this.open(true);
      } else this.close();
    });
    panel.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const t = e.target as HTMLElement;
      if (t.dataset.cat !== undefined) {
        this.cat = t.dataset.cat;
        void this.open(this.lastAll);
        return;
      }
      if (t.dataset.act === 'refresh') {
        clearSymbolCache(this.kind);
        this.list = undefined;
        void this.open(true);
        return;
      }
      const row = t.closest<HTMLElement>('[data-i]');
      if (row) this.pick(this.shown[Number(row.dataset.i)]);
    });
    input.addEventListener('blur', () => setTimeout(() => this.close(), 120));
  }

  /** Feed kind changed: reload the venue's instrument list in the background. */
  setVenue(kind: string): void {
    if (kind === this.kind) return;
    this.kind = kind;
    this.list = undefined;
    this.cat = '';
    this.close();
    this.loading = this.load();
  }

  private async load(): Promise<void> {
    const kind = this.kind;
    const list = await fetchSymbols(kind);
    if (kind === this.kind) this.list = list;
  }

  private async open(all = false): Promise<void> {
    if (!this.list) {
      this.panel.innerHTML = '<div class="symNote">Loading symbols…</div>';
      this.place();
      this.panel.hidden = false;
      this.loading ??= this.load();
      await this.loading;
      this.loading = undefined;
      if (!this.list) return;
    }
    this.lastAll = all;
    const pool = this.cat ? this.list.symbols.filter((s) => s.market === this.cat) : this.list.symbols;
    this.shown = searchSymbols(pool, all ? '' : this.input.value, 120);
    this.active = 0;
    this.render();
  }

  private render(): void {
    const l = this.list!;
    const note = l.fallback
      ? `<div class="symNote warn">Live list unavailable (${esc(l.error ?? '')}) — showing popular symbols. <a data-act="refresh">retry</a></div>`
      : `<div class="symNote">${l.symbols.length.toLocaleString()} live symbols · sorted by 24h volume · <a data-act="refresh">refresh</a></div>`;
    // Category tabs when the venue tags its markets (Vest: Stocks · Forex · Crypto · Commodities · Indices · ETFs).
    // Fixed tab order: Vest-style (Stocks · Forex · Crypto …) or futures (Indices · Micros · Currencies … · Crypto).
    const seen = [...new Set(l.symbols.map((s) => s.market).filter((m): m is string => !!m))];
    const order = seen.includes('micros') ? FUT_ORDER : CAT_ORDER;
    const rank = (c: string) => order.indexOf(c) + 1 || 99;
    const cats = seen.sort((a, b) => rank(a) - rank(b));
    const tabs =
      cats.length >= 2 && cats.length <= 10
        ? `<div class="symCats"><a data-cat=""${this.cat ? '' : ' class="on"'}>All</a>${cats.map((c) => `<a data-cat="${esc(c)}"${c === this.cat ? ' class="on"' : ''}>${esc(catLabel(c))}</a>`).join('')}</div>`
        : '';
    this.panel.innerHTML =
      note +
      tabs +
      (this.shown.length
        ? this.shown
            .map(
              (s, i) => `<div class="symRow${i === this.active ? ' active' : ''}" data-i="${i}">
                <b>${esc(s.symbol)}${s.name ? `<small>${esc(s.name)}</small>` : ''}</b><span>${s.last !== undefined ? fmtPrice(s.last) : ''}</span><span class="muted">${s.quoteVolume !== undefined ? '$' + compact(s.quoteVolume) : ''}</span></div>`,
            )
            .join('')
        : '<div class="symNote">No match — press Enter to use the typed symbol.</div>');
    this.place();
    this.panel.hidden = false;
  }

  /** Fixed positioning under the input, so scrolling/clipping ribbon containers can't cut the list off. */
  private place(): void {
    const r = this.input.getBoundingClientRect();
    const width = 320;
    this.panel.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - width - 4))}px`;
    this.panel.style.top = `${r.bottom + 2}px`;
    this.panel.style.maxHeight = `${Math.max(160, Math.min(380, window.innerHeight - r.bottom - 12))}px`;
  }

  private onKey(e: KeyboardEvent): void {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (this.panel.hidden) return void this.open();
      this.active = Math.max(0, Math.min(this.shown.length - 1, this.active + (e.key === 'ArrowDown' ? 1 : -1)));
      this.render();
      this.panel.querySelector('.symRow.active')?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const s = !this.panel.hidden && this.input.value.trim() ? this.shown[this.active] : undefined;
      if (s) this.pick(s);
      else {
        this.close();
        this.onPick(this.input.value.trim().toUpperCase());
      }
    } else if (e.key === 'Escape') this.close();
  }

  private pick(s: SymbolInfo | undefined): void {
    if (!s) return;
    this.input.value = s.symbol;
    this.close();
    this.input.blur();
    this.onPick(s.symbol);
  }

  private close(): void {
    this.panel.hidden = true;
  }
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

const CAT_ORDER = ['stocks', 'forex', 'crypto', 'cryptocurrency', 'commodities', 'indices', 'etfs'];
const FUT_ORDER = ['indices', 'micros', 'currencies', 'energy', 'metals', 'grains', 'meats', 'crypto'];
function catLabel(c: string): string {
  if (c === 'etfs') return 'ETFs';
  if (c === 'crypto' || c === 'cryptocurrency') return 'Crypto';
  return c.replace(/_/g, ' ').replace(/^./, (x) => x.toUpperCase());
}

function compact(v: number): string {
  return v >= 1e9 ? `${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(0)}k` : v.toFixed(0);
}

function fmtPrice(p: number): string {
  return p >= 1000 ? p.toFixed(1) : p >= 1 ? p.toFixed(3) : p.toPrecision(4);
}
