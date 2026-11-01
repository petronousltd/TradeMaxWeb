import './arbDesk.css';
import { h, runSection, Section } from './arbDeskKit';
import { basisSection, crossSection, fundingSection } from './arbDeskMarkets';
import { volSection } from './arbDeskVol';
import { ArbApp, execSection, LiveTap, microSection, mmSection } from './arbDeskLive';
import { openSideTab } from './ribbon';

export type { ArbApp } from './arbDeskLive';

/**
 * Arb & Vol desk: a sidebar tab ("Arb & Vol") plus a ribbon group in the Analysis pane.
 * Scanners, analytics, simulations and PAPER execution only — nothing here routes a real order.
 * Market sections auto-refresh only while the tab is visible, the section is open and the window is focused/visible.
 */
export function mountArbDesk({ app }: { app: ArbApp }): { destroy(): void } {
  if (document.getElementById('arbDeskTab')) return { destroy() {} };

  // Sidebar tab button + pane, inserted beside the existing tabs/panes.
  const nav = document.querySelector<HTMLElement>('nav.tabs');
  const btn = h('button', { class: 'tab', 'data-tab': 'arbDeskTab', text: 'Arb & Vol' });
  const pane = h('div', { class: 'panel tabPane scroll', id: 'arbDeskTab' });
  pane.hidden = true;
  const panes = document.querySelectorAll<HTMLElement>('.tabPane');
  const lastPane = panes[panes.length - 1];
  if (lastPane?.parentElement) lastPane.after(pane);
  else (nav?.parentElement ?? document.body).append(pane);
  if (nav) nav.append(btn);
  // main.ts binds only tabs present at startup, so this button needs its own listener.
  btn.addEventListener('click', () => {
    for (const o of document.querySelectorAll<HTMLButtonElement>('.tab')) {
      o.classList.toggle('active', o === btn);
      const p = o.dataset.tab ? document.getElementById(o.dataset.tab) : null;
      if (p) p.hidden = o !== btn;
    }
  });

  // Ribbon group in the Analysis pane.
  const rp = document.querySelector<HTMLElement>('[data-rpane="analysis"]');
  if (rp) {
    const mk = (icon: string, label: string, sec?: () => Section) => {
      const b = h('button', { class: 'rbig', title: `Arb & Vol desk: ${label}` }, h('span', { text: icon }), label);
      b.addEventListener('click', () => {
        openSideTab('arbDeskTab');
        const s = sec?.();
        if (s) {
          s.root.open = true;
          s.root.scrollIntoView({ block: 'start', behavior: 'smooth' });
        }
      });
      return b;
    };
    rp.append(
      h(
        'div',
        { class: 'rgroup' },
        h('div', { class: 'rrow' }, mk('%', 'Funding', () => funding), mk('σ', 'Options & vol', () => vol), mk('⏱', 'Exec algos', () => exec.section)),
        h('div', { class: 'rcap', text: 'Arb & Vol' }),
      ),
    );
  }

  pane.append(h('div', { class: 'arbHead' }, h('b', { text: 'Arb & Vol desk' }), h('span', { class: 'arbPaper', text: 'scanners · analytics · paper only' })));
  const tap = new LiveTap(app);
  const funding = fundingSection(pane);
  const basis = basisSection(pane);
  const cross = crossSection(pane);
  const vol = volSection(pane);
  const exec = execSection(pane, tap);
  const micro = microSection(pane, tap);
  const mm = mmSection(pane, tap);
  const auto: Section[] = [funding, basis, cross, vol];

  const visible = () => !pane.hidden && document.visibilityState === 'visible';
  const timer = setInterval(() => {
    tap.poll();
    if (!visible()) return;
    const now = Date.now();
    for (const s of auto) if (s.root.open && s.autoMs > 0 && !s.busy && s.lastRun && now - s.lastRun >= s.autoMs) void runSection(s);
    if (exec.section.root.open) exec.tick();
    if (micro.section.root.open) micro.tick();
    if (mm.section.root.open) mm.tick();
  }, 500);
  tap.poll();

  return {
    destroy() {
      clearInterval(timer);
      btn.remove();
      pane.remove();
    },
  };
}
