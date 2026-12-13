/**
 * Side column (DOM, Signals & Trades): drag its left edge to resize it (220 px – 60 % of the window), double-click the
 * edge for the default 340 px. Its width and whether it is shown (View → toggle side panel) are remembered, and
 * templates / layouts carry both. Narrow screens (≤ 900 px) keep the stacked layout.
 *
 * Usage (main.ts, after the ribbon is mounted): mountSidePanelLayout({ markDirty });
 */
import { registerTemplatePart } from './templateRegistry';

const KEY = 'trademax.sideLayout.v1';
const DEFAULT_W = 340;
const MIN_W = 220;

interface SideLayout {
  w: number;
  hidden: boolean;
}

export function clampSideWidth(w: number, viewport: number): number {
  return Math.round(Math.max(MIN_W, Math.min(Math.max(MIN_W, viewport * 0.6), Number.isFinite(w) ? w : DEFAULT_W)));
}

export function mountSidePanelLayout(ctx: { markDirty: () => void }): void {
  const layout = document.querySelector<HTMLElement>('.layout');
  const side = layout?.querySelector<HTMLElement>('.side');
  if (!layout || !side) return;
  let st: SideLayout = { w: DEFAULT_W, hidden: false };
  try {
    st = { ...st, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<SideLayout>) };
  } catch {
    /* defaults */
  }
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(st));
    } catch {
      /* storage unavailable */
    }
  };
  const apply = () => {
    layout.style.setProperty('--side-w', `${clampSideWidth(st.w, window.innerWidth)}px`);
    layout.classList.toggle('noside', st.hidden);
    ctx.markDirty();
  };
  apply();
  // The View toggle flips the class: remember it.
  new MutationObserver(() => {
    const h = layout.classList.contains('noside');
    if (h !== st.hidden) {
      st.hidden = h;
      save();
    }
  }).observe(layout, { attributes: true, attributeFilter: ['class'] });

  const grip = document.createElement('div');
  grip.className = 'sideGrip';
  grip.title = 'Drag to resize the side panel · double-click for the default width';
  side.prepend(grip);
  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const x0 = e.clientX;
    const w0 = side.getBoundingClientRect().width;
    grip.classList.add('on');
    const move = (ev: PointerEvent) => {
      st.w = clampSideWidth(w0 + (x0 - ev.clientX), window.innerWidth);
      apply();
    };
    const up = () => {
      grip.classList.remove('on');
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      save();
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
  });
  grip.addEventListener('dblclick', () => {
    st.w = DEFAULT_W;
    apply();
    save();
  });
  window.addEventListener('resize', () => apply());

  registerTemplatePart('sideLayout', {
    label: 'Side panel',
    kind: 'display',
    get: () => ({ ...st }),
    apply: (v) => {
      const x = (v && typeof v === 'object' ? v : {}) as Partial<SideLayout>;
      if (typeof x.w === 'number') st.w = x.w;
      if (typeof x.hidden === 'boolean') st.hidden = x.hidden;
      apply();
      save();
    },
  });
}
