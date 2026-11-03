/**
 * Command palette (Ctrl+K or "/"): type to find and run anything — every ribbon command, every panel, every
 * indicator (toggle), every feed, every timeframe — or change the chart symbol to what you typed.
 * ↑ / ↓ choose, Enter runs, Esc closes. Results are ranked: all words must match; label matches beat context matches.
 *
 * Usage (main.ts, last — after the ribbon is organised): mountCommandPalette({ app, indicators });
 */
import type { OrderflowApp } from '../app';
import type { IndicatorManager } from '../indicators/manager';

interface Item {
  label: string;
  ctx: string;
  kind: 'Command' | 'Panel' | 'Indicator' | 'Feed' | 'Timeframe' | 'Symbol';
  run(): void;
  on?: boolean;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Score `item` for `query` (0 = no match). Every word must appear in label or context; label hits and prefixes rank higher. */
export function scoreItem(label: string, ctx: string, query: string): number {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return 1;
  const l = label.toLowerCase();
  const c = ctx.toLowerCase();
  let s = 0;
  for (const w of words) {
    const li = l.indexOf(w);
    if (li === 0) s += 6;
    else if (li > 0) s += l[li - 1] === ' ' ? 4 : 3;
    else if (c.includes(w)) s += 1;
    else return 0;
  }
  return s + (l === query.toLowerCase() ? 10 : 0);
}

const CSS = `
.cp-back{position:fixed;inset:0;z-index:3000;background:rgba(0,0,0,.35);display:flex;justify-content:center;align-items:flex-start;padding-top:12vh}
.cp-back[hidden]{display:none}
.cp{width:min(620px,94vw);background:var(--panel);border:1px solid var(--border);border-top:2px solid var(--accent);border-radius:8px;box-shadow:0 18px 50px rgba(0,0,0,.6);overflow:hidden}
.cp input{width:100%;box-sizing:border-box;border:0;border-bottom:1px solid var(--border);background:#0e0a09;color:var(--text);font-size:15px;padding:12px 14px;outline:none}
.cp ul{list-style:none;margin:0;padding:4px;max-height:55vh;overflow:auto}
.cp li{display:flex;align-items:center;gap:10px;padding:6px 10px;border-radius:5px;cursor:pointer}
.cp li.sel{background:rgba(242,183,5,.14)}
.cp li .k{flex:none;width:74px;font-size:10px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
.cp li .l{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cp li .c{color:var(--muted);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:45%}
.cp li .on{color:var(--accent)}
.cp .cp-foot{border-top:1px solid var(--border);padding:5px 12px;color:var(--muted);font-size:11px}
`;

export function mountCommandPalette(ctx: { app: OrderflowApp; indicators?: IndicatorManager }): { open(q?: string): void; destroy(): void } {
  const { app } = ctx;
  if (!document.getElementById('cp-style')) {
    const st = document.createElement('style');
    st.id = 'cp-style';
    st.textContent = CSS;
    document.head.append(st);
  }
  const back = document.createElement('div');
  back.className = 'cp-back';
  back.hidden = true;
  back.innerHTML = `<div class="cp" role="dialog" aria-label="Command palette"><input placeholder="Search commands, panels, indicators, feeds, timeframes — or type a symbol" spellcheck="false" autocomplete="off"><ul></ul><div class="cp-foot">↑ ↓ choose · Enter run · Esc close · Ctrl+K or / opens</div></div>`;
  document.body.append(back);
  const input = back.querySelector('input')!;
  const list = back.querySelector('ul')!;
  let items: Item[] = [];
  let shown: Item[] = [];
  let sel = 0;

  const feedSel = () => document.getElementById('feed') as HTMLSelectElement | null;
  const restartIfRunning = () => {
    if (!app.feed) return;
    document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };

  const collect = (): Item[] => {
    const out: Item[] = [];
    // Ribbon commands (visible tabs only), in tab order.
    for (const tab of Array.from(document.querySelectorAll<HTMLButtonElement>('nav.rtabs .rtab:not([hidden])'))) {
      const pane = document.querySelector<HTMLElement>(`[data-rpane="${tab.dataset.rtab}"]`);
      if (!pane) continue;
      for (const g of Array.from(pane.querySelectorAll<HTMLElement>(':scope > .rgroup'))) {
        const cap = g.querySelector(':scope > .rcap')?.textContent?.trim() ?? '';
        for (const el of Array.from(g.querySelectorAll<HTMLElement>('button, label'))) {
          if (el.tagName === 'LABEL' && !el.querySelector('input[type=checkbox], input[type=radio]')) continue;
          if (el.closest('label') && el.tagName !== 'LABEL') continue;
          const text = (el.textContent ?? '').replace(/[▾▸]/g, '').replace(/\s+/g, ' ').trim();
          if (!text || text.length > 40) continue;
          const box = el.querySelector<HTMLInputElement>('input');
          out.push({
            label: text,
            ctx: `${tab.textContent?.trim()} › ${cap}`,
            kind: 'Command',
            on: box ? box.checked : el.classList.contains('active'),
            run: () => {
              tab.click();
              // Dropdown buttons place their menu under the button: let the tab show first.
              requestAnimationFrame(() => (box ? box.click() : el.click()));
            },
          });
        }
      }
    }
    // Panels.
    for (const t of Array.from(document.querySelectorAll<HTMLButtonElement>('nav.tabs .tab'))) {
      const id = t.dataset.tab;
      if (id) out.push({ label: t.textContent?.trim() ?? id, ctx: 'Panel (pops out)', kind: 'Panel', on: t.classList.contains('floated'), run: () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: `tab:${id}` } })) });
    }
    // Indicators.
    const mgr = ctx.indicators;
    if (mgr) {
      const active = new Set(mgr.instances.map((i) => i.indicatorId));
      for (const d of mgr.allDefs())
        out.push({
          label: d.name,
          ctx: `Indicator › ${d.category} · ${d.short}`,
          kind: 'Indicator',
          on: active.has(d.id),
          run: () => {
            if (mgr.instances.some((x) => x.indicatorId === d.id)) mgr.removeIndicator(d.id);
            else mgr.add(d.id);
            app.dirty = true;
          },
        });
    }
    // Feeds and timeframes.
    const fs = feedSel();
    for (const o of Array.from(fs?.options ?? [])) {
      if (o.disabled) continue;
      out.push({
        label: o.textContent?.trim() ?? o.value,
        ctx: `Feed › ${(o.parentElement as HTMLOptGroupElement | null)?.label ?? ''}`,
        kind: 'Feed',
        on: fs!.value === o.value && !!app.feed,
        run: () => {
          if (app.feed) document.getElementById('stop')?.click();
          fs!.value = o.value;
          fs!.dispatchEvent(new Event('change', { bubbles: true }));
          document.getElementById('start')?.click();
        },
      });
    }
    const tf = document.getElementById('tf') as HTMLSelectElement | null;
    for (const o of Array.from(tf?.options ?? []))
      out.push({
        label: `Timeframe ${o.textContent?.trim()}`,
        ctx: 'Chart setup',
        kind: 'Timeframe',
        on: tf!.value === o.value,
        run: () => {
          tf!.value = o.value;
          tf!.dispatchEvent(new Event('change', { bubbles: true }));
        },
      });
    return out;
  };

  const render = () => {
    const q = input.value.trim();
    const scored = items
      .map((it) => ({ it, s: scoreItem(it.label, it.ctx, q) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s);
    shown = scored.slice(0, 60).map((x) => x.it);
    // A typed symbol: offer to put it on the chart (top when nothing else matches well).
    if (q && /^[\w.:/\-^=]{1,30}$/.test(q)) {
      const sym: Item = {
        label: `Symbol → ${q.toUpperCase()}`,
        ctx: `on ${feedSel()?.selectedOptions[0]?.textContent?.trim() ?? 'the current feed'}`,
        kind: 'Symbol',
        run: () => {
          const s = document.getElementById('symbol') as HTMLInputElement | null;
          if (!s) return;
          s.value = q.toUpperCase();
          s.dispatchEvent(new Event('change', { bubbles: true }));
          restartIfRunning();
        },
      };
      if ((scored[0]?.s ?? 0) < 6) shown.unshift(sym);
      else shown.splice(Math.min(3, shown.length), 0, sym);
    }
    sel = Math.min(sel, Math.max(0, shown.length - 1));
    list.innerHTML =
      shown
        .map(
          (it, i) =>
            `<li data-i="${i}" class="${i === sel ? 'sel' : ''}"><span class="k">${esc(String(it.kind))}</span><span class="l${it.on ? ' on' : ''}">${it.on ? '● ' : ''}${esc(it.label)}</span><span class="c">${esc(it.ctx)}</span></li>`,
        )
        .join('') || '<li><span class="l">Nothing found</span></li>';
    list.querySelector('li.sel')?.scrollIntoView({ block: 'nearest' });
  };
  const open = (q = '') => {
    items = collect();
    input.value = q;
    sel = 0;
    back.hidden = false;
    render();
    input.focus();
  };
  const close = () => {
    back.hidden = true;
  };
  const runSel = () => {
    const it = shown[sel];
    if (!it) return;
    close();
    it.run();
  };
  input.addEventListener('input', () => {
    sel = 0;
    render();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      sel = Math.max(0, Math.min(shown.length - 1, sel + (e.key === 'ArrowDown' ? 1 : -1)));
      render();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      runSel();
    } else if (e.key === 'Escape') close();
    e.stopPropagation();
  });
  list.addEventListener('mousemove', (e) => {
    const li = (e.target as HTMLElement).closest<HTMLElement>('li[data-i]');
    if (li && Number(li.dataset.i) !== sel) {
      sel = Number(li.dataset.i);
      list.querySelectorAll('li').forEach((x) => x.classList.toggle('sel', x === li));
    }
  });
  list.addEventListener('click', (e) => {
    const li = (e.target as HTMLElement).closest<HTMLElement>('li[data-i]');
    if (!li) return;
    sel = Number(li.dataset.i);
    runSel();
  });
  back.addEventListener('mousedown', (e) => {
    if (e.target === back) close();
  });
  const onKey = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement | null;
    const typing = !!t && (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || t.isContentEditable);
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (back.hidden) open();
      else close();
    } else if (e.key === '/' && !typing && back.hidden) {
      e.preventDefault();
      open();
    }
  };
  window.addEventListener('keydown', onKey);

  return {
    open,
    destroy() {
      window.removeEventListener('keydown', onKey);
      back.remove();
    },
  };
}
