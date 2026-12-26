/**
 * Tools → Strategies: every setup strategy in one dropdown, grouped by family, with a checkbox each.
 *
 *  - Ticking a strategy enables it in the setup engine (the same switch as the Setups panel): it runs on the live
 *    chart at every bar close and alerts through the Setups notifier.
 *  - "On chart" draws the newest live forming / triggered setups of the enabled strategies on the chart (entry, stop,
 *    targets), so ticking a strategy shows its trades on the chart without opening the panel.
 *  - Each row shows the strategy's live state (● forming / ▶ triggered). Account-killer strategies ask for
 *    confirmation; blocked (scam-pattern) ones cannot be enabled.
 *
 * Usage (main.ts, after mountSetupMonitor): mountStrategiesTools({ setups });
 */
import type { SetupEngine } from '../setups/engine';
import { timeframeBadge } from './timeframeBadges';
import { timeframeForStyles } from './timeframeGuide';

interface SetupsHandle {
  engine: SetupEngine;
  refresh(): void;
  open(section?: string): void;
  autoChart: { get(): boolean; set(on: boolean): void };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const CSS = `
.stDrop{position:fixed;z-index:60;width:440px;max-width:calc(100vw - 16px);max-height:72vh;display:flex;flex-direction:column;background:var(--panel);border:1px solid var(--border);border-radius:8px;box-shadow:0 10px 30px rgba(0,0,0,.55);font-size:12px}
.stDrop[hidden]{display:none}
.stHead{display:flex;gap:6px;align-items:center;padding:8px;border-bottom:1px solid var(--border);flex-wrap:wrap}
.stHead input[type=search]{flex:1;min-width:140px;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:4px;padding:4px 6px}
.stHead button{font-size:11px}
.stList{overflow:auto;padding:4px 0}
.stFam{border-top:1px solid var(--border)}
.stFam>summary{cursor:pointer;padding:5px 10px;color:var(--accent);font-weight:600;display:flex;justify-content:space-between;list-style:none}
.stFam>summary::-webkit-details-marker{display:none}
.stFam>summary .n{color:var(--muted);font-weight:400}
.stRow{display:grid;grid-template-columns:18px 1fr auto auto;gap:6px;align-items:center;padding:3px 10px 3px 14px;cursor:pointer}
.stRow:hover{background:rgba(242,183,5,.07)}
.stRow .nm{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.stRow .tg{color:var(--muted);font-size:10px;white-space:nowrap}
.stRow .st-f{color:#f2b705}
.stRow .st-t{color:#26a69a;font-weight:700}
.stRow.killer .nm{color:#ff8a80}
.stRow.blocked{opacity:.45;cursor:not-allowed}
.stFoot{padding:6px 10px;border-top:1px solid var(--border);color:var(--muted);font-size:11px}
#stratBtn b.cnt{margin-left:4px;color:var(--accent)}
`;

export function mountStrategiesTools(ctx: { setups: SetupsHandle }): { destroy(): void } {
  const { setups } = ctx;
  const engine = setups.engine;
  const pane = document.querySelector<HTMLElement>('[data-rpane="toolsR"]');
  if (!pane) return { destroy() {} };
  if (!document.getElementById('st-style')) {
    const st = document.createElement('style');
    st.id = 'st-style';
    st.textContent = CSS;
    document.head.append(st);
  }

  const group = document.createElement('div');
  group.className = 'rgroup';
  group.innerHTML =
    `<div class="rrow">` +
    `<button class="rbig" id="stratBtn" title="All setup strategies: tick to run them on the live chart with alerts"><span>🎯</span>Strategies ▾<b class="cnt"></b></button>` +
    `<button class="rbig" id="stratChartBtn" title="Draw the live setups (entry, stop, targets) of the enabled strategies on the chart"><span>📈</span>On chart</button>` +
    `</div><div class="rcap">Strategies</div>`;
  pane.append(group);
  const btn = group.querySelector<HTMLButtonElement>('#stratBtn')!;
  const chartBtn = group.querySelector<HTMLButtonElement>('#stratChartBtn')!;

  const drop = document.createElement('div');
  drop.className = 'stDrop';
  drop.hidden = true;
  drop.innerHTML = `
    <div class="stHead">
      <input type="search" placeholder="Search strategies…" spellcheck="false">
      <button data-act="all" title="Enable every strategy except account killers">All</button>
      <button data-act="none">None</button>
      <button data-act="expand">Expand</button>
    </div>
    <div class="stList"></div>
    <div class="stFoot"></div>`;
  document.body.append(drop);
  const search = drop.querySelector<HTMLInputElement>('input[type=search]')!;
  const list = drop.querySelector<HTMLElement>('.stList')!;
  const foot = drop.querySelector<HTMLElement>('.stFoot')!;
  const openFams = new Set<string>();

  const isKiller = (id: string) => engine.detector(id)?.risk === 'account-killer';

  /** Live state of each strategy ('triggered' wins over 'forming'). */
  const liveStates = () => {
    const m = new Map<string, 'forming' | 'triggered'>();
    for (const t of engine.tracked.values()) {
      if (t.source !== 'live') continue;
      if (t.state === 'triggered') m.set(t.detector, 'triggered');
      else if (t.state === 'forming' && !m.has(t.detector)) m.set(t.detector, 'forming');
    }
    return m;
  };

  function render(): void {
    const q = search.value.trim().toLowerCase();
    const states = liveStates();
    const fams = new Map<string, typeof engine.detectors>();
    for (const d of engine.detectors) {
      if (q && !`${d.name} ${d.family} ${d.summary}`.toLowerCase().includes(q)) continue;
      let f = fams.get(d.family);
      if (!f) fams.set(d.family, (f = []));
      f.push(d);
    }
    let html = '';
    for (const [fam, ds] of fams) {
      const on = ds.filter((d) => engine.enabled.has(d.id)).length;
      html += `<details class="stFam" data-fam="${esc(fam)}"${q || openFams.has(fam) ? ' open' : ''}><summary><span>${esc(fam)}</span><span class="n">${on}/${ds.length} on</span></summary>`;
      for (const d of ds) {
        const blocked = engine.blocked.has(d.id);
        const killer = isKiller(d.id);
        const st = states.get(d.id);
        const state = st === 'triggered' ? '<span class="st-t" title="Triggered on the live chart">▶ triggered</span>' : st === 'forming' ? '<span class="st-f" title="Forming on the live chart">● forming</span>' : '';
        html +=
          `<label class="stRow${killer ? ' killer' : ''}${blocked ? ' blocked' : ''}" title="${esc(d.summary)}${killer ? '\n⚠ Account killer: never enabled by default.' : ''}${blocked ? '\nBlocked: never a signal.' : ''}">` +
          `<input type="checkbox" data-id="${esc(d.id)}"${engine.enabled.has(d.id) ? ' checked' : ''}${blocked ? ' disabled' : ''}>` +
          `<span class="nm">${killer ? '⚠ ' : ''}${esc(d.name)}</span>` +
          `<span class="tg">${state || esc(d.style.join(' · '))}</span></label>`;
      }
      html += '</details>';
    }
    list.innerHTML = html || '<div class="stFoot">No strategy matches.</div>';
    // The timeframe each strategy's trading style is meant for.
    for (const inp of Array.from(list.querySelectorAll<HTMLInputElement>('.stRow input[data-id]'))) {
      const d = engine.detector(inp.dataset.id!);
      if (d) inp.parentElement!.append(timeframeBadge(timeframeForStyles(d.style)));
    }
    updateCounts();
  }

  function updateCounts(): void {
    const n = engine.enabled.size;
    btn.querySelector('b.cnt')!.textContent = n ? String(n) : '';
    chartBtn.classList.toggle('active', setups.autoChart.get());
    const live = [...liveStates().values()];
    foot.textContent =
      `${n} of ${engine.detectors.length} strategies on · ${live.filter((s) => s === 'triggered').length} triggered, ${live.filter((s) => s === 'forming').length} forming. ` +
      (setups.autoChart.get() ? 'Their entry / stop / targets are drawn on the chart.' : 'Turn on "On chart" to draw them.');
  }

  list.addEventListener(
    'toggle',
    (e) => {
      const f = e.target as HTMLDetailsElement;
      if (!f.classList?.contains('stFam')) return;
      if (f.open) openFams.add(f.dataset.fam!);
      else openFams.delete(f.dataset.fam!);
    },
    true,
  );

  list.addEventListener('change', (e) => {
    const el = e.target as HTMLInputElement;
    const id = el.dataset.id;
    if (!id) return;
    const d = engine.detector(id);
    if (el.checked && d && isKiller(id)) {
      if (!window.confirm(`⚠ ACCOUNT KILLER\n\n"${d.name}": this style has wiped out most retail accounts that used it.\n\nEnable it for alerts anyway?`)) {
        el.checked = false;
        return;
      }
      engine.setEnabled(id, true, { confirmKiller: true });
    } else engine.setEnabled(id, el.checked);
    setups.refresh();
    render();
  });

  drop.querySelector('.stHead')!.addEventListener('click', (e) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'all') for (const d of engine.detectors) if (!isKiller(d.id) && !engine.blocked.has(d.id)) engine.setEnabled(d.id, true);
    if (act === 'none') for (const d of engine.detectors) engine.setEnabled(d.id, false);
    if (act === 'expand') {
      const expand = openFams.size === 0;
      openFams.clear();
      if (expand) for (const d of engine.detectors) openFams.add(d.family);
    }
    setups.refresh();
    render();
  });
  search.addEventListener('input', render);

  const place = () => {
    const r = btn.getBoundingClientRect();
    drop.style.left = `${Math.max(8, Math.min(innerWidth - drop.offsetWidth - 8, r.left))}px`;
    drop.style.top = `${r.bottom + 6}px`;
  };
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    drop.hidden = !drop.hidden;
    if (drop.hidden) return;
    render();
    place();
    search.focus();
  });
  chartBtn.addEventListener('click', () => {
    setups.autoChart.set(!setups.autoChart.get());
    updateCounts();
  });
  const outside = (e: MouseEvent) => {
    if (!drop.hidden && !drop.contains(e.target as Node) && !(e.target as HTMLElement).closest('#stratBtn')) drop.hidden = true;
  };
  document.addEventListener('mousedown', outside);
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !drop.hidden) drop.hidden = true;
  };
  document.addEventListener('keydown', onKey);

  // Live states refresh while the dropdown is open (not while the user types or hovers a row); counts always.
  const timer = setInterval(() => {
    if (!drop.hidden && document.activeElement !== search && !drop.matches(':hover')) render();
    else updateCounts();
  }, 1500);
  updateCounts();

  return {
    destroy() {
      clearInterval(timer);
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', onKey);
      group.remove();
      drop.remove();
    },
  };
}
