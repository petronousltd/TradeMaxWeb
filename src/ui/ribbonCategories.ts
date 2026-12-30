/**
 * Indicators & Strategies tab, arranged by what each tool analyses (the way pro platforms group their studies):
 *
 *   Indicators          Indicators · Favourites · Templates                       (unchanged)
 *   Analysis            Order Flow · Liquidity & DOM · Profile & VWAP · Structure & Levels · Quant & AI
 *   Trading models      ICT / SMC · Sessions & Scalps · Flow & Reversal
 *   Options levels      (unchanged)
 *   Risk & strategies   Risk & Trade · Strategies ▾ · On chart
 *
 * Runs after ribbonDropdowns + ribbonOrganize. It MOVES (never clones) the existing items — whole dropdown menus or
 * single checkboxes / buttons — into the category menus, under small section headings, so every id, listener,
 * settings popover and saved state keeps working. Anything it does not recognise (a tool added later) stays in its
 * own dropdown, so nothing can disappear.
 */

import { countOn } from './ribbonDropdowns';

/** A source: a whole old dropdown menu (by its title) or single items (by their visible label). */
type Src = { menu: string } | { items: string[] };
interface Section {
  title: string;
  from: Src[];
}
interface Category {
  name: string;
  icon: string;
  tip: string;
  group: string;
  sections: Section[];
}

const CATEGORIES: Category[] = [
  {
    name: 'Order Flow',
    icon: '▥',
    tip: 'Delta, footprint, tape and aggressor-flow studies',
    group: 'Analysis',
    sections: [
      {
        title: 'Delta & tape',
        from: [
          { items: ['Cumulative delta', 'Big prints / sweeps', 'Tape Bubbles', 'Tape Bubbles settings', 'Marker labels'] },
          { menu: 'Delta & pressure' },
          { items: ['Flow control', 'CVD VWAP', 'Δ reversal', 'Vol spikes'] },
        ],
      },
      { title: 'Footprint & auction', from: [{ items: ['Wick POC', 'Vol ladders', 'Auctions'] }] },
      { title: 'Order-flow suite', from: [{ menu: 'Order-flow suite' }] },
    ],
  },
  {
    name: 'Liquidity & DOM',
    icon: '💧',
    tip: 'Order-book heatmap, resting liquidity, icebergs, stops and liquidations',
    group: 'Analysis',
    sections: [
      {
        title: 'Heatmap & order book',
        from: [
          {
            items: [
              'Liquidity heatmap',
              'Bookmap view',
              'Resting Liquidity',
              'Resting Liquidity settings',
              'Liquidity Map',
              'Liquidity Map panel',
              'Book pressure (microprice)',
              'Liquidity vacuum (book)',
              'Icebergs / stop runs',
              'Icebergs & Stops',
              'Icebergs & Stops settings',
            ],
          },
        ],
      },
      {
        title: 'Stops & liquidations',
        from: [
          {
            items: [
              'Stops Tracker',
              'Stop Tracker Pro',
              'Stops Pro settings',
              'Liq levels (est.)',
              'Next Liquidity & Fair Price',
              'Fair & liquidity settings',
              'Liquidations',
              'Liquidation-cascade risk',
            ],
          },
        ],
      },
      { title: 'Venues & scans', from: [{ items: ['FX venue liquidity', 'Liquidity scan (all assets)', 'Cross-exchange lead-lag'] }] },
    ],
  },
  {
    name: 'Profile & VWAP',
    icon: '📊',
    tip: 'Volume / TPO profiles, value areas, HVN / LVN and VWAP bands',
    group: 'Analysis',
    sections: [
      { title: 'Volume profile', from: [{ items: ['Profile', 'Volume profile', 'HVN / LVN', 'Prev. value area'] }, { menu: 'Profiles & VWAP' }] },
      { title: 'VWAP', from: [{ items: ['VWAP ±σ', 'Multi VWAP'] }] },
    ],
  },
  {
    name: 'Structure & Levels',
    icon: '🏛',
    tip: 'Market structure, ranges, reversals, session levels and chart patterns',
    group: 'Analysis',
    sections: [
      {
        title: 'Market structure',
        from: [
          {
            items: [
              'Structure',
              'TM Structure Pro',
              'TM Structure scanner',
              'Equal H/L',
              'Range Detector',
              'Range settings',
              'Reversal Radar',
              'Radar settings',
              'Trend Cloud',
              'Trend Cloud settings',
            ],
          },
          { menu: 'Structure & sessions' },
          { menu: 'Structure OS' }, { menu: 'SMC Suite' }, { menu: 'Supply Demand Zones' },
          { menu: 'Structure Edge' },
        ],
      },
      {
        title: 'Sessions & key levels',
        from: [{ items: ['Open range', 'Init. balance', 'Key levels', 'Reaction zones', 'Session gaps'] }, { items: ['HTF candles', 'Top-down MTF'] }],
      },
      { title: 'Patterns', from: [{ items: ['Patterns', 'Pattern Trader', 'Pattern Trader settings'] }, { menu: 'BOOK PATTERNS' }] },
    ],
  },
  {
    name: 'Quant & AI',
    icon: '∑',
    tip: 'Microstructure statistics, forecasts, cross-market and research models',
    group: 'Analysis',
    sections: [
      {
        title: 'Microstructure',
        from: [
          {
            items: [
              'VPIN toxicity',
              'Kyle λ price impact',
              'Flow entropy',
              'Metaorder persistence',
              'Runs clustering',
              'Benford anomaly',
              'Round-lot share',
              'Trade-burst clock',
              'Flow efficiency / absorption',
              'Flow → price information',
            ],
          },
        ],
      },
      {
        title: 'Forecasts',
        from: [{ items: ['TM Quantum Flow panel', 'Q-Expansion', 'Q-Prob direction', 'TM Kumo AI forecast', 'Kumo trade plan'] }],
      },
      { title: 'Cross-market & research', from: [{ menu: 'Cross-market' }, { menu: 'RESEARCH' }, { items: ['News events'] }] },
    ],
  },
  {
    name: 'ICT / SMC',
    icon: '🎯',
    tip: 'Smart-money models: CRT, ICC, CDX, MSNR, APA, AMD, OTE, FVG / IFVG, DOL',
    group: 'Trading models',
    sections: [
      { title: 'CRT', from: [{ menu: 'CRT' }, { menu: 'CRT Confluence' }, { menu: 'CRT Gold' }, { menu: 'CRT Blueprint' }, { menu: 'CRT Core' }, { menu: 'CRT lessons' }, { menu: 'CRT·IRL' }, { menu: 'ERL/IRL versions' }] },
      { title: 'ICC · CDX · MSNR · APA', from: [{ menu: 'ICC' }, { menu: 'CDX' }, { menu: 'CDX Mage' }, { menu: 'MSNR' }, { menu: 'APA' }] },
      { title: 'AMD & draw on liquidity', from: [{ menu: 'AMD Model' }, { menu: 'Unicorn Model' }, { menu: 'AMD Cycle' }, { menu: 'AMD Fractal' }, { menu: 'DOL Model' }, { menu: 'TradeAxis DOL' }, { menu: 'DOL Scoring' }, { menu: 'POI·CISD' }] },
      {
        title: 'FVG · OTE · zones',
        from: [{ menu: 'NY 9AM FVG scalp' }, { menu: 'Session Liquidity IFVG' }, { menu: 'Sweeps & IFVGs' }, { menu: 'iFVG Ultimate+' }, { menu: '5-Step OTE' }, { menu: 'OTE Sweep Reversal' }, { menu: 'SMC Sniper Pro' }, { menu: 'SZS Model' }, { menu: 'CLC Model' }, { menu: 'Liquidity & Zone Master' }, { menu: 'Order Block Retest' }, { menu: 'Smart Money Trap' }, { menu: 'IFVG Score' }, { items: ['Strategy zone'] }],
      },
      { title: 'Alchemy', from: [{ menu: 'ALCHEMY' }] },
    ],
  },
  {
    name: 'Sessions & Scalps',
    icon: '⏱',
    tip: 'Opening-range, session and candle-pattern scalping models',
    group: 'Trading models',
    sections: [
      { title: 'Opening range & session', from: [{ menu: '9.30 Opening Range' }, { menu: 'QuantORB' }, { menu: 'ADX ORB' }, { menu: 'Intraday ORB' }, { menu: 'VWAP ORB' }, { menu: 'EMA ORB' }, { menu: 'ORB 2R' }, { menu: 'Inflection Ladder' }, { menu: 'Opening Range Profile' }, { menu: 'OTE StdDev' }, { menu: 'Overnight Long' }, { menu: 'Night Long' }, { menu: 'Weak Close Bounce' }, { menu: 'IB 25/75' }, { menu: 'RECOIL' }, { menu: 'Reopen Scalp' }, { menu: 'BOE scalp' }, { menu: 'Step NR4' }, { menu: 'Key Levels' }] },
      { title: 'Candle & sniper', from: [{ menu: '1m HA Doji Scalper' }, { menu: 'Engulfing Bar' }, { menu: 'EBP Suite' }, { menu: 'Sniper 50%' }, { menu: 'Spike Sniper' }] },
    ],
  },
  {
    name: 'Flow & Reversal',
    icon: '⚡',
    tip: 'Order-flow, VWAP / auction and reversal / momentum models, options tactics',
    group: 'Trading models',
    sections: [
      {
        title: 'Order-flow & auction models',
        from: [{ menu: 'TM CREAMER' }, { menu: 'OF Models' }, { menu: 'OF Fib Entry' }, { menu: 'OF Sniper HVN' }, { menu: 'ATS Sniper' }, { menu: 'Heavy Absorption' }, { menu: 'Flow Proxy Map' }, { menu: 'Orochi Levels' }, { menu: 'VWAP + VP' }, { menu: 'Drift VWAP' }, { menu: 'Auction Model' }, { menu: 'Auction PoC' }, { menu: 'Absorption Zones' }, { menu: 'Profile Map' }, { menu: 'Wyckoff Accumulation' }, { menu: 'AMT Grade' }, { menu: 'P·b·D Ranges' }, { menu: 'Hurst Rotation' }],
      },
      { title: 'Reversal & momentum', from: [{ menu: 'DRT' }, { menu: 'DRT × CDX' }, { menu: 'DOUBLE RSI' }, { menu: 'Quantum Flow Scanner' }, { menu: 'EMA Cross Swing' }, { menu: 'Always Long' }, { menu: 'Coin Flip' }, { menu: 'Neural Kernel Bands' }, { menu: 'Prime Indicator' }, { menu: 'Pro Scalper' }, { menu: 'Volume Drift' }, { menu: 'Smart Breakout' }, { menu: 'Squeeze Gate Breakout' }, { menu: 'Trend Compass' }, { menu: 'Confluence Suite' }, { menu: 'Precision Pulse' }, { menu: 'Directional Dots' }, { menu: 'Five Forces' }, { menu: 'Five Forces Score' }, { menu: 'VWAP Deviation' }, { menu: 'Volatility Regime' }, { menu: 'Reversal engines' }, { menu: 'Scanner' }] },
      { title: 'Options tactics', from: [{ menu: 'OPTION TACTICS' }] },
    ],
  },
  {
    name: 'Risk & Trade',
    icon: '🛡',
    tip: 'Position sizing, trade calculators and the trade manager',
    group: 'Risk & strategies',
    sections: [
      { title: 'Position sizing', from: [{ menu: 'Risk' }] },
      { title: 'Trade management', from: [{ menu: 'Trade manager' }, { menu: 'FLIP' }] },
    ],
  },
];

/** Ribbon groups, left to right; the existing "Indicators" and "Options levels" groups are reused as they are. */
const GROUPS = ['Indicators', 'Analysis', 'Trading models', 'Options levels', 'Risk & strategies'];

const CSS = `
/* Wrapping grid, scrolling down: sections never run off the right edge (CSS columns with a capped height did). */
.rcat-menu{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));column-gap:18px;align-items:start;width:min(980px,94vw);max-width:94vw;overflow-x:hidden;overflow-y:auto}
.rcat-menu > h5,.rcat-menu > .dq-legend{grid-column:1/-1}
.rcat-sec{min-width:0;margin:0 0 10px;padding:0 0 6px;border-bottom:1px solid var(--border)}
.rcat-sec > h6{margin:0 0 5px;font-size:10px;font-weight:700;letter-spacing:.4px;text-transform:uppercase;color:var(--muted)}
.rcat-sub{margin:4px 0 2px;font-size:10px;color:var(--accent);opacity:.85}
.rcat-new{display:inline-block;margin-left:5px;padding:0 4px;border-radius:3px;background:var(--accent);color:#061018;font-size:8px;font-weight:800;letter-spacing:.4px;vertical-align:middle;opacity:1;pointer-events:none}
.rcat-items{display:flex;flex-direction:column;gap:4px}
.rcat-items > label{color:var(--text)}
.rcat-sec .rrow{display:flex;flex-wrap:wrap;gap:4px}
.rcat-sec .rcol2{display:flex;flex-direction:column;gap:4px}
.rcat-sec .ofsGrid{display:grid;grid-template-columns:repeat(2,auto);gap:4px}
.rcat-sec .rbig{flex-direction:row;min-width:0;height:auto;min-height:24px;padding:2px 8px;gap:6px;justify-content:flex-start;font-size:11px;white-space:nowrap}
.rcat-sec .rbig > span{font-size:14px;line-height:1}
.rcat-sec .rbig img,.rcat-sec .rbig .rico-svg{width:16px;height:16px}
.rcat-sec .mps-item,.rcat-sec .fpk-item{display:inline-flex;align-items:center;gap:2px}
.rcat-items > button:not(.rbig){align-self:flex-start;margin-left:20px;font-size:11px}
`;

/**
 * Visible label, lower-case and single-spaced, without icons: leading symbols, the ⚙ / ▾ glyphs, and a one-letter
 * Greek icon glued to the name (σCVD VWAP, ΔΔ analysis, ϕRange fib, ρCorrelation; at startup the emoji are still text).
 */
const norm = (s: string) =>
  s
    .replace(/[⚙▾]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/^[σϕρΣΦΡ](?=[\p{L}])/u, '')
    .replace(/^([Δδ])(?=[Δδ])/u, '')
    .toLowerCase();

/** "x" matches the item label "x", "x …" (extra words, e.g. Bookmap view's Candles / COB / SVP toggles) or "x (…)". */
const matches = (label: string, want: string) => {
  const w = norm(want);
  return label === w || label.startsWith(`${w} `) || label.startsWith(`${w}(`);
};
/** Menus the categories place whole, by title. */
const WHOLE = CATEGORIES.flatMap((c) => c.sections.flatMap((s) => s.from.flatMap((x) => ('menu' in x ? [norm(x.menu)] : []))));
/** Does the listed item `want` take this one? The switch of a tool with its own menu ("Profile Map") stays there: a shorter name ("Profile") does not take it. */
export const takesItem = (label: string, want: string): boolean => {
  const l = norm(label), w = norm(want);
  return matches(l, want) && !WHOLE.some((m) => m !== w && m.startsWith(`${w} `) && matches(l, m));
};

/**
 * Tools added recently, shown with a small "NEW" pill next to their name in the category menus, so users can spot
 * them. Names here are matched by `norm`, so write them as the menu or item label reads. Clear a tool from this list
 * once it is no longer new (added 2026-12-27: the nine latest Indicators & Strategies).
 */
const NEW_TOOLS = new Set(
  ['CRT Confluence', 'CRT Gold', 'Volatility Regime', 'Smart Breakout', 'Squeeze Gate Breakout', 'Wyckoff Accumulation', 'Liquidity & Zone Master', 'Order Block Retest', 'Smart Money Trap', 'Auction PoC', 'Absorption Zones', 'IFVG Score', 'Trend Compass'].map(norm),
);
/** Is this tool (by its visible name) flagged as newly added? */
export const isNewTool = (name: string): boolean => NEW_TOOLS.has(norm(name));
const newPill = (): HTMLElement => {
  const s = document.createElement('span');
  s.className = 'rcat-new';
  s.textContent = 'NEW';
  return s;
};

export function mountRibbonCategories(): void {
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (!pane || pane.dataset.categorized) return;
  pane.dataset.categorized = '1';
  if (!document.getElementById('rcat-style')) {
    const st = document.createElement('style');
    st.id = 'rcat-style';
    st.textContent = CSS;
    document.head.append(st);
  }

  // Old dropdowns of this pane: title → { btn, menu }. ribbonDropdowns names the button "<title>: click …" and the menu's <h5>.
  const menus = new Map<string, HTMLElement>();
  for (const m of Array.from(document.querySelectorAll<HTMLElement>('.rdd-menu:not(.rdd-plain)'))) {
    const t = m.querySelector(':scope > h5')?.textContent?.trim();
    if (t && !menus.has(t)) menus.set(t, m);
  }
  const buttons = new Map<string, HTMLElement>();
  for (const b of Array.from(pane.querySelectorAll<HTMLElement>('.rdd-btn'))) buttons.set((b.title.split(':')[0] ?? '').trim(), b);
  const KEEP_MENUS = new Set(['Indicators', 'Favourites']);

  /** Movable units of a menu: the children of its item containers (labels, buttons, suite items), in order. */
  const unitsOf = (menu: HTMLElement): HTMLElement[] => {
    const out: HTMLElement[] = [];
    for (const c of Array.from(menu.children) as HTMLElement[]) {
      if (c.tagName === 'H5' || c.classList.contains('dq-legend')) continue;
      if (c.matches('.rcol2, .rrow, .ofsGrid')) out.push(...(Array.from(c.children) as HTMLElement[]));
      else out.push(c);
    }
    return out;
  };
  /** Every single item in the mixed menus and the leftover org rows, with its label. */
  const pool: { el: HTMLElement; label: string }[] = [];
  for (const [title, m] of menus) {
    if (KEEP_MENUS.has(title) || !buttons.has(title)) continue;
    for (const el of unitsOf(m)) pool.push({ el, label: norm(el.textContent ?? '') });
  }
  for (const name of ['Levels & profiles']) {
    const row = pane.querySelector<HTMLElement>(`.rgroup.org[data-org="${name}"] > .rrow`);
    for (const el of Array.from(row?.children ?? []) as HTMLElement[]) if (!el.classList.contains('rdd-btn')) pool.push({ el, label: norm(el.textContent ?? '') });
  }
  const taken = new Set<HTMLElement>();
  const usedMenus = new Set<string>();

  // Target ribbon groups.
  const groupEl = new Map<string, HTMLElement>();
  const rowOf = (name: string): HTMLElement => {
    let g = groupEl.get(name) ?? pane.querySelector<HTMLElement>(`:scope > .rgroup.org[data-org="${name}"]`) ?? undefined;
    if (!g) {
      g = document.createElement('div');
      g.className = 'rgroup org rdd-group';
      g.dataset.org = name;
      g.innerHTML = '<div class="rrow"></div><div class="rcap"></div>';
      g.querySelector('.rcap')!.textContent = name;
    }
    groupEl.set(name, g);
    return g.querySelector<HTMLElement>(':scope > .rrow')!;
  };

  let openMenu: { btn: HTMLElement; menu: HTMLElement } | undefined;
  const close = () => {
    if (!openMenu) return;
    openMenu.menu.hidden = true;
    openMenu.btn.classList.remove('open');
    openMenu = undefined;
  };

  for (const cat of CATEGORIES) {
    const menu = document.createElement('div');
    menu.className = 'rdd-menu rcat-menu';
    menu.hidden = true;
    const h = document.createElement('h5');
    h.textContent = cat.name;
    menu.append(h);

    for (const sec of cat.sections) {
      const box = document.createElement('section');
      box.className = 'rcat-sec';
      const h6 = document.createElement('h6');
      h6.textContent = sec.title;
      box.append(h6);
      for (const src of sec.from) {
        if ('menu' in src) {
          const m = menus.get(src.menu);
          if (!m || usedMenus.has(src.menu) || !buttons.has(src.menu)) continue;
          usedMenus.add(src.menu);
          const rest = unitsOf(m).filter((u) => !taken.has(u));
          if (!rest.length) continue;
          // Several models in one section: label each with its own name. A new tool always gets this header, so its NEW pill has a place.
          const isNew = NEW_TOOLS.has(norm(src.menu));
          if (isNew || sec.from.filter((x) => 'menu' in x).length > 1) {
            const sub = document.createElement('div');
            sub.className = 'rcat-sub';
            sub.textContent = src.menu;
            if (isNew) sub.append(' ', newPill());
            box.append(sub);
          }
          for (const c of Array.from(m.children) as HTMLElement[]) if (c.tagName !== 'H5' && !c.classList.contains('dq-legend')) box.append(c);
          for (const u of rest) taken.add(u);
        } else {
          const list = document.createElement('div');
          list.className = 'rcat-items';
          for (const want of src.items) {
            for (const p of pool) {
              if (taken.has(p.el) || !takesItem(p.label, want)) continue;
              taken.add(p.el);
              list.append(p.el);
              if (NEW_TOOLS.has(p.label) && !p.el.querySelector('.rcat-new')) p.el.append(' ', newPill());
              break;
            }
          }
          if (list.childElementCount) box.append(list);
        }
      }
      if (box.childElementCount > 1) menu.append(box);
    }
    if (menu.childElementCount <= 1) continue;
    document.body.append(menu);

    const btn = document.createElement('button');
    btn.className = 'rbig rdd-btn';
    btn.title = `${cat.name}: ${cat.tip}`;
    const ic = document.createElement('span');
    ic.textContent = cat.icon;
    const label = document.createElement('div');
    const caret = document.createElement('i');
    caret.className = 'rdd-caret';
    caret.textContent = '▾';
    label.append(cat.name, caret);
    const count = document.createElement('b');
    count.className = 'rdd-count';
    btn.append(ic, label, count);
    rowOf(cat.group).append(btn);

    countOn(menu, count);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const wasOpen = openMenu?.menu === menu;
      close();
      if (wasOpen) return;
      menu.hidden = false;
      const r = btn.getBoundingClientRect();
      menu.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - menu.offsetWidth - 4))}px`;
      menu.style.top = `${r.bottom + 2}px`;
      btn.classList.add('open');
      openMenu = { btn, menu };
    });
  }

  // Old dropdowns that are now empty go away; ones with items left over (tools added later) stay, in their group.
  for (const [title, btn] of buttons) {
    if (KEEP_MENUS.has(title)) continue;
    const m = menus.get(title);
    if (m && unitsOf(m).some((u) => !taken.has(u))) {
      rowOf(usedMenus.has(title) || /^(Order flow|Institutional|Flow & structure|Levels & sessions|Models)$/.test(title) ? 'Analysis' : 'Trading models').append(btn);
      continue;
    }
    btn.remove();
    m?.remove();
  }
  // Strategies dropdown + On chart join Risk & strategies.
  const strat = pane.querySelector<HTMLElement>(':scope > .rgroup.org[data-org="Strategies"] > .rrow');
  if (strat) rowOf('Risk & strategies').append(...Array.from(strat.children));

  // Lay out: GROUPS in order at the front, then drop emptied old groups.
  const ordered = GROUPS.map((name) => groupEl.get(name) ?? pane.querySelector<HTMLElement>(`:scope > .rgroup.org[data-org="${name}"]`)).filter(
    (g): g is HTMLElement => !!g?.querySelector(':scope > .rrow')?.childElementCount,
  );
  pane.prepend(...ordered);
  for (const g of Array.from(pane.querySelectorAll<HTMLElement>(':scope > .rgroup.org'))) if (!g.querySelector(':scope > .rrow')?.childElementCount) g.remove();

  document.addEventListener('mousedown', (e) => {
    const t = e.target as HTMLElement | null;
    if (!openMenu || !t) return;
    if (openMenu.menu.contains(t) || openMenu.btn.contains(t) || t.closest('.ofsPop, .mps-pop, .mini-win')) return;
    close();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });
  window.addEventListener('resize', close);
  new MutationObserver(() => {
    if (pane.hidden) close();
  }).observe(pane, { attributes: true, attributeFilter: ['hidden'] });
}
