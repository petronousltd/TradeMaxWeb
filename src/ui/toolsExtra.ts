import { MarketFeed } from '../feeds/feed';
import { SpreadFeed } from '../feeds/spread';
import { BRACKET_PRESETS, BracketTemplate, validateTemplate } from '../workflow/brackets';
import { DiskRecorder } from '../workflow/diskRecorder';
import { parseRecording, RecordingFeed } from '../workflow/recorder';

/**
 * Extra tools UI: continuous disk-recording library (replay/delete), custom spread/synthetic instrument
 * builder, and the ATM bracket template editor (custom templates join BRACKET_PRESETS, persisted locally).
 */
export interface ToolsExtraContext {
  makeFeed(kind: string, symbol: string): MarketFeed | undefined;
  startFeed(feed: MarketFeed): void;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const TPL_KEY = 'trademax.bracketTemplates';

export class ToolsExtra {
  readonly disk = new DiskRecorder();

  constructor(private readonly ctx: ToolsExtraContext) {
    this.mountRecorderLibrary();
    this.mountSpreadBuilder();
    this.mountBracketEditor();
  }

  /** Call after every main-feed start. */
  onConnect(feed: MarketFeed, rowSize: number): void {
    // Never record a replay back to disk.
    if (feed instanceof RecordingFeed) void this.disk.stop();
    else void this.disk.attach(feed, rowSize).then(() => this.renderLibrary());
  }

  onStop(): void {
    void this.disk.stop().then(() => this.renderLibrary());
  }

  // ── Recording library ───────────────────────────────────────────────────
  private mountRecorderLibrary(): void {
    if (!this.disk.available) {
      $('recLib').innerHTML = '<span class="muted">Continuous recording to disk needs the TradeMax desktop app.</span>';
      $<HTMLInputElement>('diskRecOn').disabled = true;
      return;
    }
    const on = $<HTMLInputElement>('diskRecOn');
    try {
      on.checked = localStorage.getItem('trademax.diskRec') === '1';
    } catch {
      /* ignore */
    }
    this.disk.enabled = on.checked;
    on.addEventListener('change', () => {
      this.disk.enabled = on.checked;
      try {
        localStorage.setItem('trademax.diskRec', on.checked ? '1' : '0');
      } catch {
        /* ignore */
      }
      if (!on.checked) this.onStop();
    });
    $('recLibRefresh').addEventListener('click', () => void this.renderLibrary());
    $('recLibOpen').addEventListener('click', () => this.disk.reveal());
    $('recLib').addEventListener('click', async (e) => {
      const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-act]');
      if (!b) return;
      const id = b.dataset.id!;
      if (b.dataset.act === 'del') {
        if (!confirm(`Delete recording ${id}?`)) return;
        await this.disk.remove(id);
        return this.renderLibrary();
      }
      b.textContent = '…';
      const rec = await parseRecording(await this.disk.read(id));
      this.ctx.startFeed(new RecordingFeed(rec, { speed: Number($<HTMLSelectElement>('recSpeed').value), symbol: rec.header?.symbol, rowSizeHint: rec.header?.rowSizeHint }));
    });
    setInterval(() => {
      $('diskRecInfo').textContent = this.disk.file
        ? `recording ${this.disk.trades.toLocaleString()} trades · ${this.disk.books.toLocaleString()} books → ${this.disk.file.split(/[\\/]/).slice(-2).join('/')}`
        : this.disk.enabled
          ? 'armed — starts with the next live feed'
          : 'off';
    }, 1000);
    void this.renderLibrary();
  }

  private async renderLibrary(): Promise<void> {
    if (!this.disk.available) return;
    const { files, root } = await this.disk.list();
    $('recLib').innerHTML = files.length
      ? `<table>${files
          .slice(0, 50)
          .map(
            (f) => `<tr><td title="${esc(f.id)}">${esc(f.symbol)}<br><span class="muted">${esc(f.file.replace('.ndjson.gz', ''))}</span></td>
            <td>${(f.bytes / 1e6).toFixed(1)} MB</td>
            <td><button data-act="play" data-id="${esc(f.id)}">Replay</button><button data-act="del" data-id="${esc(f.id)}">✕</button></td></tr>`,
          )
          .join('')}</table><div class="muted">${esc(root)}</div>`
      : `<span class="muted">No recordings yet. Folder: ${esc(root)}</span>`;
  }

  // ── Spread / synthetic builder ──────────────────────────────────────────
  private mountSpreadBuilder(): void {
    $('spGo').addEventListener('click', () => {
      const a = this.ctx.makeFeed($<HTMLSelectElement>('spAKind').value, $<HTMLInputElement>('spASym').value);
      const b = this.ctx.makeFeed($<HTMLSelectElement>('spBKind').value, $<HTMLInputElement>('spBSym').value);
      if (!a || !b) return alert('Could not build both legs.');
      const mode = $<HTMLSelectElement>('spMode').value as 'difference' | 'ratio';
      const k = Number($<HTMLInputElement>('spK').value) || 1;
      const symbol = mode === 'ratio' ? `${a.symbol}/${b.symbol}` : `${a.symbol}-${k}x${b.symbol}`;
      const row = Number($<HTMLInputElement>('spRow').value) || (mode === 'ratio' ? 0.0001 : 1);
      this.ctx.startFeed(new SpreadFeed(a, b, { mode, k, symbol, name: `Spread ${symbol}`, rowSizeHint: row }));
    });
  }

  // ── Bracket template editor ─────────────────────────────────────────────
  private mountBracketEditor(): void {
    for (const t of this.loadTemplates()) BRACKET_PRESETS[keyOf(t)] = t;
    this.refreshTemplateSelect();
    $('btSaveTpl').addEventListener('click', () => {
      const targets = $<HTMLInputElement>('btTargets')
        .value.split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => {
          const [ticks, frac] = s.split(':').map(Number);
          return { ticks, qtyFraction: frac };
        });
      const num = (id: string) => ($<HTMLInputElement>(id).value.trim() === '' ? undefined : Number($<HTMLInputElement>(id).value));
      const trailStart = num('btTrailStart');
      const trailDist = num('btTrailDist');
      const t: BracketTemplate = {
        name: $<HTMLInputElement>('btName').value.trim() || 'Custom',
        stopTicks: num('btStop') ?? 0,
        targets,
        breakevenAtTicks: num('btBeAt'),
        breakevenOffsetTicks: num('btBeOff') ?? 0,
        trail: trailStart !== undefined && trailDist !== undefined ? { startTicks: trailStart, distanceTicks: trailDist } : undefined,
      };
      const problems = validateTemplate(t);
      if (problems.length) return void ($('btTplMsg').innerHTML = `<span class="neg">${esc(problems.join('; '))}</span>`);
      BRACKET_PRESETS[keyOf(t)] = t;
      this.saveTemplates([...this.loadTemplates().filter((x) => x.name !== t.name), t]);
      this.refreshTemplateSelect(keyOf(t));
      $('btTplMsg').innerHTML = `<span class="pos">Saved "${esc(t.name!)}"</span>`;
    });
    $('btDelTpl').addEventListener('click', () => {
      const key = $<HTMLSelectElement>('atmTemplate').value;
      if (!key.startsWith('custom:')) return void ($('btTplMsg').textContent = 'Built-in templates cannot be deleted.');
      const name = BRACKET_PRESETS[key]?.name;
      delete BRACKET_PRESETS[key];
      this.saveTemplates(this.loadTemplates().filter((x) => x.name !== name));
      this.refreshTemplateSelect();
    });
    $('atmTemplate').addEventListener('change', () => this.fillEditor(BRACKET_PRESETS[$<HTMLSelectElement>('atmTemplate').value]));
    this.fillEditor(BRACKET_PRESETS[$<HTMLSelectElement>('atmTemplate').value]);
  }

  private fillEditor(t: BracketTemplate | undefined): void {
    if (!t) return;
    const set = (id: string, v: number | string | undefined) => ($<HTMLInputElement>(id).value = v === undefined ? '' : String(v));
    set('btName', t.name);
    set('btStop', t.stopTicks);
    set('btTargets', t.targets.map((x) => `${x.ticks}:${x.qtyFraction}`).join(', '));
    set('btBeAt', t.breakevenAtTicks);
    set('btBeOff', t.breakevenOffsetTicks);
    set('btTrailStart', t.trail?.startTicks);
    set('btTrailDist', t.trail?.distanceTicks);
  }

  private refreshTemplateSelect(select?: string): void {
    const sel = $<HTMLSelectElement>('atmTemplate');
    const cur = select ?? sel.value;
    sel.innerHTML = Object.keys(BRACKET_PRESETS)
      .map((k) => `<option value="${esc(k)}">${esc(BRACKET_PRESETS[k].name ?? k)}${k.startsWith('custom:') ? ' ★' : ''}</option>`)
      .join('');
    if (cur in BRACKET_PRESETS) sel.value = cur;
  }

  private loadTemplates(): BracketTemplate[] {
    try {
      const v: unknown = JSON.parse(localStorage.getItem(TPL_KEY) ?? '[]');
      return Array.isArray(v) ? (v.filter((t) => t && typeof t === 'object') as BracketTemplate[]) : []; // hand-edited / old shape
    } catch {
      return [];
    }
  }

  private saveTemplates(list: BracketTemplate[]): void {
    try {
      localStorage.setItem(TPL_KEY, JSON.stringify(list));
    } catch {
      /* ignore */
    }
  }
}

function keyOf(t: BracketTemplate): string {
  return `custom:${t.name}`;
}
