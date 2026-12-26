/**
 * 🔎 Tool scan — the five book tools on every asset of the chart's market, on one timeframe (OPTION TACTICS →
 * 🔎 Scan and BOOK PATTERNS → 🔎 Scan open it): Pristine (Velez), Elliott options, 7 Patterns (Floyd), Harmonics and
 * GUNNER24, with each tool's saved settings. Per asset and tool: the newest setup (direction, headline, plan prices,
 * state) and a mini long / short box. "Show" lists the assets with a fresh setup from any tool, from a group, or
 * from one tool; sorted by freshness. 📈 opens the chart with that tool on. Math: src/indicators/toolScan.ts.
 * GUNNER24 here sizes its square with 1 ATR per bar (the chart uses its screen scale). Nothing is traded.
 * Feeds / All markets / Auto refresh / Alerts (src/ui/scanRuntime.ts): each tool's setup alerts once per stage
 * (setup → in trade → TP / SL) as "Pristine scan · …", "Harmonics scan · …" … (Notifications → Strategies → Option
 * tactics / Book patterns), with the "Long + short" choice applied. Signals only.
 *
 * Usage (main.ts, after mountOptionTactics and mountBookPatterns): mountToolScan({ app });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { PriceGrid } from '../core/types';
import { createFeed } from '../feeds/registry';
import type { SymbolInfo } from '../feeds/symbols';
import { TOOL_PREFIX, toolAlert, toolScanItems } from '../indicators/scanAlertsC';
import type { ScanAlertMemory } from './scanRuntime';
import { alertItemOf, createScanRuntime, planRR } from './scanRuntime';
import { fetchBarsT, marketKey, selectChartFeed } from './scanFeeds';
import type { SpPattern } from '../indicators/sevenPatterns';
import { scanTools, TOOL_IDS, TOOL_NAMES, ToolId, ToolScanOpts, ToolSummary } from '../indicators/toolScan';
import { TIMEFRAMES } from '../core/timeframes';
import { TOOL_SCAN_STAGES, toolScanStageShows } from './scanShowSets';

const KEY = 'trademax.toolScan.v1';
const M = 60_000;
const H = 3_600_000;
const TFS = TIMEFRAMES; // every timeframe, 1s … 1M (core/timeframes)
type Show = 'any' | 'opt' | 'book' | ToolId;
const SHOWS: Array<[Show, string]> = [
  ['any', 'Fresh setups — any of the 5 tools'],
  ['opt', 'Fresh — OPTION TACTICS (Pristine + Elliott)'],
  ['book', 'Fresh — BOOK PATTERNS (7 Patterns + Harmonics + GUNNER24 + BS Trading)'],
  ...TOOL_IDS.map((t) => [t, `Fresh — ${TOOL_NAMES[t]} only`] as [Show, string]),
];
const toolsOf = (s: Show): ToolId[] => (s === 'any' ? TOOL_IDS : s === 'opt' ? ['pristine', 'elliott'] : s === 'book' ? ['seven', 'harm', 'g24', 'bs'] : [s]);
const BTN: Record<ToolId, string> = { pristine: 'otPristineBtn', elliott: 'otElliottBtn', seven: 'bpSevenBtn', harm: 'bpHarmBtn', g24: 'bpG24Btn', bs: 'bpBsBtn' };
const ON_CLASS: Record<ToolId, string> = { pristine: 'ot-on', elliott: 'ot-on', seven: 'bp-on', harm: 'bp-on', g24: 'bp-on', bs: 'bp-on' };

interface ScanSettings {
  tf: number;
  recent: number;
  show: Show;
  dir: 'both' | 'long' | 'short';
  max: number;
  showAll: boolean;
  /** Display filter: how far down its rules a listed tool's setup has got ('any' = every fresh setup). */
  stage: string;
}
const DEFAULTS: ScanSettings = { tf: H, recent: 3, show: 'any', dir: 'both', max: 80, showAll: false, stage: 'any' };

interface Row {
  kind: string;
  info: SymbolInfo;
  fp?: readonly FootprintBar[];
  /** Start time of each closed candle scanned (event time = times[last - age]). */
  times?: number[];
  price?: number;
  res?: Partial<Record<ToolId, ToolSummary>>;
  err?: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Number(v.toPrecision(6)).toString());
const tfLabel = (ms: number) => TFS.find(([v]) => v === ms)?.[1] ?? `${ms / M}m`;
const readJson = (k: string): Record<string, unknown> => {
  try {
    return JSON.parse(localStorage.getItem(k) ?? '{}') as Record<string, unknown>;
  } catch {
    return {};
  }
};

export function mountToolScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  const S: ScanSettings = { ...DEFAULTS, ...(readJson(KEY) as Partial<ScanSettings>) };
  if (!TOOL_SCAN_STAGES.some(([k]) => k === S.stage)) S.stage = 'any';
  if (!SHOWS.some(([k]) => k === S.show)) S.show = 'any';
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  let rows: Row[] = [];
  let scanKind = '';
  let running: AbortController | undefined;
  let progress = '';
  const bodies = new Set<HTMLElement>();
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'deriv';
  /** Each tool's own alert memory (a market can have a setup from several tools). */
  const toolMem = new Map<string, ScanAlertMemory>();
  const rt = createScanRuntime({
    app,
    key: 'tool-scan',
    title: '🔎 Tool scan',
    strategy: 'Option tactics / Book patterns',
    storeKey: 'trademax.toolScan.run.v1',
    alertName: 'Tool scan',
    legacyMax: S.max,
    chartKind: kindNow,
    scan: (auto) => void scan(auto),
    stop: () => {
      running?.abort();
      running = undefined;
    },
    running: () => !!running,
    progress: () => progress,
    changed: () => render(),
  });

  /** The tools' own saved settings (the chart tools' settings windows). */
  const optsOf = (tf: number): ToolScanOpts => {
    const ot = readJson('trademax.optionTactics.v1');
    const bp = readJson('trademax.bookPatterns.v1');
    const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
    return {
      tfMs: tf,
      recent: S.recent,
      pristine: { htfMult: num(ot.htfMult, 5), strikeStep: num(ot.strikeStep, 0) },
      elliott: { swingK: num(ot.swingK, 2), strikeStep: num(ot.strikeStep, 0) },
      seven: { enabled: bp.sp as Record<SpPattern, boolean> | undefined, trendFilter: bp.spTrend === true },
      harmSwing: num(bp.hbSwing, 2),
      g24Swing: num(bp.g24Swing, 3),
    };
  };

  const dirOk = (x?: ToolSummary) => !!x && (S.dir === 'both' || (S.dir === 'long' ? x.dir === 1 : x.dir === -1));
  const freshTools = (r: Row) => toolsOf(S.show).filter((t) => r.res?.[t]?.fresh && dirOk(r.res[t]));
  const rankOf = (r: Row) => {
    const ft = freshTools(r);
    return Math.min(...ft.map((t) => r.res![t]!.age), 1e9) - ft.length * 0.5;
  };

  const boxSvg = (b: NonNullable<ToolSummary['box']>, dir: number) => {
    const up = Math.abs(b.target - b.entry), dn = Math.abs(b.entry - b.stop);
    const Hh = 34, W = 40, tot = Math.max(1e-12, up + dn);
    const tH = Math.max(4, Math.round((up / tot) * Hh)), sH = Math.max(4, Hh - tH);
    const long = dir === 1;
    const [topH, topC, botH, botC] = long ? [tH, '38,166,154', sH, '239,68,68'] : [sH, '239,68,68', tH, '38,166,154'];
    return `<svg class="tsc-box" width="${W}" height="${topH + botH}" viewBox="0 0 ${W} ${topH + botH}"><rect x="0" y="0" width="${W}" height="${topH}" fill="rgba(${topC},0.35)" stroke="rgb(${topC})"/><rect x="0" y="${topH}" width="${W}" height="${botH}" fill="rgba(${botC},0.35)" stroke="rgb(${botC})"/><line x1="0" x2="${W}" y1="${topH}" y2="${topH}" stroke="#f2b705" stroke-width="2"${b.live ? '' : ' stroke-dasharray="3 2"'}/></svg>`;
  };
  const cell = (r: Row, t: ToolId) => {
    if (r.err) return `<span class="tsc-muted">${esc(r.err)}</span>`;
    const x = r.res?.[t];
    if (!x) return '<span class="tsc-muted">…</span>';
    if (!x.dir && !x.lines.length) return `<span class="tsc-muted">${esc(x.head)}</span>`;
    const cls = x.dir === 1 ? 'tsc-buy' : x.dir === -1 ? 'tsc-sell' : '';
    const fresh = x.fresh && dirOk(x);
    const rr = x.box && x.dir ? planRR(x.dir > 0 ? 1 : -1, x.box.entry, x.box.stop, x.box.target) : undefined;
    const plan = x.box ? `<div class="tsc-muted">entry ${fmtP(x.box.entry)} · SL ${fmtP(x.box.stop)} · TP ${fmtP(x.box.target)}${rr !== undefined ? ` · R:R ${rr.toFixed(1)}` : ''}</div>` : '';
    return `<div class="tsc-cell${fresh ? '' : ' tsc-stale'}">${x.box ? boxSvg(x.box, x.dir) : ''}<div><b class="${cls}">${esc(x.head)}</b>${x.state ? ` · <span class="tsc-state">${esc(x.state)}</span>` : ''}${plan}${x.lines.map((l) => `<div class="tsc-muted">${esc(l)}</div>`).join('')}</div></div>`;
  };

  const render = () => {
    const done = rows.filter((r) => r.res);
    const tools = toolsOf(S.show);
    const staged = S.stage !== 'any';
    const shown = (staged ? done.filter((r) => toolScanStageShows(freshTools(r).map((t) => r.res?.[t]), S.stage)) : S.showAll ? [...done] : done.filter((r) => freshTools(r).length > 0)).sort((a, b) => rankOf(a) - rankOf(b));
    if (S.showAll && !staged) shown.push(...rows.filter((r) => r.err));
    const counts = tools.map((t) => `${TOOL_NAMES[t]} ${done.filter((r) => r.res?.[t]?.fresh && dirOk(r.res[t])).length}`).join(' · ');
    const multi = new Set(rows.map((r) => r.kind)).size > 1;
    const html = `<div class="tsc-win">
      <div class="tsc-bar">
        ${rt.barHtml()}
        <select data-tsc="tf">${TFS.map(([v, l]) => `<option value="${v}"${v === S.tf ? ' selected' : ''}>${l}</option>`).join('')}</select>
        <label>Show <select data-tsc="show">${SHOWS.map(([v, l]) => `<option value="${v}"${v === S.show ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
        <label title="Display filter: how far down its rules a listed tool's newest setup has got (no rescan)">Stage <select data-tsc="stage"><option value="any"${S.stage === 'any' ? ' selected' : ''}>Every fresh setup</option>${TOOL_SCAN_STAGES.map(([v, l]) => `<option value="${v}"${v === S.stage ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
        <select data-tsc="dir"><option value="both"${S.dir === 'both' ? ' selected' : ''}>Long + short</option><option value="long"${S.dir === 'long' ? ' selected' : ''}>Long / bullish only</option><option value="short"${S.dir === 'short' ? ' selected' : ''}>Short / bearish only</option></select>
        <select data-tsc="recent">${[1, 3, 5, 10].map((v) => `<option value="${v}"${v === S.recent ? ' selected' : ''}>fresh = last ${v} bar${v > 1 ? 's' : ''}</option>`).join('')}</select>
        ${running ? '<button data-tsc="stop">■ Stop</button>' : '<button data-tsc="scan" class="tsc-go">Scan</button>'}
        <label class="tsc-chk"><input type="checkbox" data-tsc="all"${S.showAll ? ' checked' : ''}> All</label>
      </div>
      <div class="tsc-sum">${esc(progress)}${done.length && !running ? ` · fresh: ${esc(counts)} · ${shown.length} shown${rt.autoNote()}` : ''}</div>
      <div class="tsc-note">Each tool with its own saved settings (the chart tools' settings windows). Fresh = a setup within the fresh window, an open or waiting trade; Elliott = a valid wave count now; Harmonics = a pattern forming (PRZ ahead) or a fresh PRZ entry; GUNNER24 = a fresh signal, a time line now, or price in the 3rd / 5th double arc (its square here = 1 ATR per bar; the chart uses the screen scale). Box: target green, stop red, entry gold (dashed until filled). Closed candles only; nothing is traded.</div>
      <table class="tsc-table"><thead><tr><th>Asset</th><th>Price</th>${tools.map((t) => `<th>${esc(TOOL_NAMES[t])}</th>`).join('')}<th></th></tr></thead><tbody>
      ${
        shown.length
          ? shown
              .map((r) => {
                const ft = freshTools(r);
                const tool = ft[0] ?? tools[0];
                return `<tr><td><b>${esc(r.info.symbol)}</b>${r.info.name ? `<div class="tsc-muted">${esc(r.info.name)}</div>` : ''}${multi ? `<div class="tsc-muted">${esc(rt.feedName(r.kind))}</div>` : ''}</td><td>${fmtP(r.price)}</td>${tools.map((t) => `<td>${cell(r, t)}</td>`).join('')}<td><button data-tsc="view" data-kind="${esc(r.kind)}" data-sym="${esc(r.info.symbol)}" data-tool="${tool}" title="Open the chart with ${esc(TOOL_NAMES[tool])} on">📈</button></td></tr>`;
              })
              .join('')
          : `<tr><td colspan="${tools.length + 3}" class="tsc-muted">${rows.length ? (running ? 'Scanning…' : S.stage !== 'any' ? 'No asset matches — pick another Stage / Show.' : 'Nothing fresh — change Show / the fresh window, or tick All.') : 'Press Scan.'}</td></tr>`
      }
      </tbody></table>
    </div>`;
    for (const b of bodies) b.innerHTML = html;
  };

  const scan = async (auto = false) => {
    running?.abort();
    const ac = new AbortController();
    running = ac;
    rt.started();
    scanKind = rt.kinds().join(', ');
    const prev = new Map(rows.map((r) => [marketKey(r.kind, r.info.symbol), r]));
    if (!auto) rows = [];
    progress = auto ? 'Refreshing…' : 'Loading…';
    render();
    try {
      const uni = await rt.universe();
      if (ac.signal.aborted) {
        if (running === ac) running = undefined;
        if (!running && /^(Loading|Refreshing)/.test(progress)) progress = 'Stopped.';
        render();
        return;
      }
      rows = uni.markets.map(({ kind, info }) => (auto ? (prev.get(marketKey(kind, info.symbol)) ?? { kind, info }) : { kind, info }));
      let done = 0;
      let next = 0;
      const grid = new PriceGrid(1);
      const tf = S.tf;
      const opts = optsOf(tf);
      const worker = async () => {
        while (!ac.signal.aborted && next < rows.length) {
          const idx = next++;
          const r: Row = { kind: rows[idx].kind, info: rows[idx].info };
          try {
            const feed = createFeed(r.kind, r.info.symbol);
            if (!feed) throw new Error('not available');
            const fp = await fetchBarsT(feed, tf, grid, 700, ac.signal);
            const bars = (fp.slice(0, -1) as FootprintBar[]).map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
            if (bars.length < 80) throw new Error('not enough history');
            r.res = scanTools(bars, opts);
            r.price = fp[fp.length - 1]?.close ?? bars[bars.length - 1].c;
            r.fp = fp;
            r.times = bars.map((b) => b.t);
          } catch (e) {
            if (ac.signal.aborted) return;
            r.err = String((e as Error)?.message ?? e).slice(0, 60);
          }
          if (ac.signal.aborted) return;
          rows[idx] = r;
          rt.tick();
          done++;
          progress = `${done}/${rows.length}`;
          render();
          await new Promise((res) => setTimeout(res, 120)); // gentle on public rate limits
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      if (!ac.signal.aborted) {
        // One item per tool setup (the "Long + short" choice applies); each tool has its own memory.
        const perMarket = rows
          .filter((r) => r.res && r.times)
          .map((r) => {
            const market = marketKey(r.kind, r.info.symbol);
            const items = TOOL_IDS.flatMap((tool) => {
              const x = r.res?.[tool];
              if (!x || !dirOk(x)) return [];
              const t = r.times![r.times!.length - 1 - Math.min(x.age, r.times!.length - 1)];
              const core = toolAlert(tool, x, x.age < r.times!.length ? t : undefined);
              if (!core) return [];
              return [{ ...alertItemOf(`${TOOL_PREFIX[tool]} scan`, market, r.info.symbol, tf, tfLabel(tf), core, r.fp), tool }];
            });
            return { market, items };
          });
        rt.finished(toolScanItems(toolMem, perMarket));
      }
      // Stopped by a newer pass or a settings change: the text and the rows are theirs now.
      if (ac.signal.aborted && running !== ac && (running || !rows.length)) return;
      const failed = rows.filter((r) => r.err).length;
      const bad = uni.failed.length ? ` · no symbol list: ${uni.failed.map((f) => rt.feedName(f.kind)).join(', ')}` : '';
      const nf = rt.kinds().length;
      progress = ac.signal.aborted ? `Stopped ${done}/${rows.length}` : `${rows.length} assets${nf > 1 ? ` on ${nf} feeds` : ''} · ${tfLabel(tf)}${failed ? ` · ${failed} without data` : ''}${bad}`;
    } catch (e) {
      progress = `Failed: ${String((e as Error)?.message ?? e).slice(0, 60)}`;
    }
    if (running === ac) running = undefined;
    render();
  };

  const view = (kind: string, symbol: string, tool: ToolId) => {
    selectChartFeed(kind);
    const tfSel = document.getElementById('tf') as HTMLSelectElement | null;
    if (tfSel) {
      if (!Array.from(tfSel.options).some((o) => Number(o.value) === S.tf)) {
        const o = document.createElement('option');
        o.value = String(S.tf);
        o.textContent = tfLabel(S.tf);
        tfSel.appendChild(o);
      }
      tfSel.value = String(S.tf);
    }
    const btn = document.getElementById(BTN[tool]);
    if (btn && !btn.classList.contains(ON_CLASS[tool])) btn.click();
    const s = document.getElementById('symbol') as HTMLInputElement | null;
    if (!s) return;
    s.value = symbol;
    s.dispatchEvent(new Event('change', { bubbles: true }));
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };

  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    if (rt.handle(e)) {
      S.max = rt.S.max;
      save();
      render();
      return;
    }
    const act = t.closest<HTMLElement>('[data-tsc]')?.dataset.tsc;
    if (e.type === 'change') {
      const v = (t as HTMLSelectElement).value;
      if (act === 'tf') {
        S.tf = Number(v);
        running?.abort();
        running = undefined;
        rows = [];
        progress = 'Timeframe changed — press Scan.';
      } else if (act === 'show') S.show = v as Show;
      else if (act === 'dir') S.dir = v as ScanSettings['dir'];
      else if (act === 'stage') S.stage = TOOL_SCAN_STAGES.some(([k]) => k === v) ? v : 'any';
      else if (act === 'recent') {
        S.recent = Number(v) || 3;
        running?.abort();
        running = undefined;
        rows = [];
        progress = 'Fresh window changed — press Scan.';
      } else if (act === 'all') S.showAll = (t as HTMLInputElement).checked;
      else return;
      save();
      render();
      return;
    }
    if (act === 'scan') void scan(false);
    else if (act === 'stop') {
      running?.abort();
      running = undefined;
      render();
    } else if (act === 'view') {
      const el = t.closest<HTMLElement>('[data-sym]')!;
      view(el.dataset.kind || kindNow(), el.dataset.sym!, el.dataset.tool as ToolId);
    }
  };

  if (!document.getElementById('tsc-style')) {
    const st = document.createElement('style');
    st.id = 'tsc-style';
    st.textContent = `.tsc-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.tsc-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.tsc-bar label{display:flex;gap:4px;align-items:center}
.tsc-go{background:#f2b705;color:#000;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.tsc-sum,.tsc-note{color:var(--muted,#a8957d)}.tsc-note{font-size:11px;line-height:1.35}
.tsc-table{width:100%;border-collapse:collapse}.tsc-table th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.tsc-table td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}.tsc-table td:last-child{width:1%}.tsc-table button{cursor:pointer;padding:2px 6px}
.tsc-cell{display:flex;gap:6px;align-items:flex-start}.tsc-box{flex:none;margin-top:2px}.tsc-stale{opacity:.45}
.tsc-buy{color:#26a69a}.tsc-sell{color:#ef5350}.tsc-state{color:#f2b705;font-weight:600}.tsc-muted{color:var(--muted,#a8957d);font-size:11px}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'tool-scan',
        title: '🔎 Tool scan — Pristine · Elliott · 7 Patterns · Harmonics · GUNNER24',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('click', onWin);
          body.addEventListener('change', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onWin);
            body.removeEventListener('change', onWin);
          };
        },
      },
    }),
  );
  // Follow the chart's market while idle.
  let shownKind = kindNow();
  setInterval(() => {
    const k = kindNow();
    if (!running && k !== shownKind && !rt.S.feeds?.length) {
      shownKind = k;
      if (k !== scanKind) {
        scanKind = '';
        rows = [];
        progress = '';
      }
      render();
    }
  }, 1000);

  // ── Ribbon: a 🔎 Scan button in OPTION TACTICS and in BOOK PATTERNS (each opens the scan on its own tools) ──
  const addBtn = (beforeId: string, id: string, show: Show, title: string) => {
    const before = document.getElementById(beforeId);
    if (!before?.parentElement) return;
    const b = document.createElement('button');
    b.className = 'rbig';
    b.id = id;
    b.title = title;
    b.innerHTML = '<span>🔎</span>Scan';
    b.addEventListener('click', () => {
      S.show = show;
      save();
      render();
      document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'tool-scan' } }));
    });
    before.parentElement.insertBefore(b, before);
  };
  addBtn('otSettingsBtn', 'otScanBtn', 'opt', 'Scan every asset of the market for Pristine (Velez) and Elliott option setups');
  addBtn('bpSettingsBtn', 'bpScanBtn', 'book', 'Scan every asset of the market for 7 Patterns, Harmonics and GUNNER24 setups');
}
