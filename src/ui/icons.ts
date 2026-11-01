/**
 * Ribbon command icons: replaces the emoji / symbol glyph of every `.rbig` command with an Icons8 Fluency
 * icon (public/icons/*.png, fetched by scripts/fetch-icons.py; free licence → icons8.com is credited in
 * Help → About). Matching is by the command's label, so modules that add ribbon buttons need no changes;
 * buttons added later (dropdown menus, late mounts) are picked up by a MutationObserver.
 *
 * Usage (after every ribbon mount, including mountRibbonDropdowns):
 *   import { mountCommandIcons } from './ui/icons';
 *   mountCommandIcons();
 */

/** Command label → icon file key. Pane-qualified keys ("pane|Label") win over plain labels. */
const BY_LABEL: Record<string, string> = {
  // File
  'Save workspace': 'save', 'Load workspace': 'open', 'Export file': 'export', 'Import file': 'import',
  'Save recording': 'record', 'Export journal': 'journal', 'Chart snapshot': 'camera',
  'Templates…': 'objects',
  // Home
  Start: 'start', Stop: 'stop', Setups: 'setups', Rank: 'rank', Risk: 'risk',
  // Chart
  Footprint: 'footprint', Candles: 'candles', 'Zoom in': 'zoom-in', 'Zoom out': 'zoom-out', 'Reset view': 'reset',
  Add: 'add', Clear: 'clear', Replay: 'replay', Exit: 'exit', Realtime: 'realtime', Reset: 'reset', 'Copy image': 'copy',
  // Indicators
  Indicators: 'indicators', Favourites: 'favourites', 'Reversal engines': 'reversal', Upload: 'upload', 'My indicators': 'code', Templates: 'objects', 'Save template': 'save', 'Order flow': 'orderflow', Institutional: 'institutional',
  Models: 'models', 'Order-flow suite': 'suite', 'Levels & sessions': 'levels', 'Flow & structure': 'structure',
  'indicators|Risk': 'shield', 'Profiles & VWAP': 'profiles', 'Structure & sessions': 'sessions', 'Delta & pressure': 'delta',
  'Cross-market': 'correlation', 'Trade manager': 'trade-manager',
  'Open range': 'range', 'Init. balance': 'sessions', 'Key levels': 'levels', 'Multi VWAP': 'vwap', 'Reaction zones': 'zones',
  'Session gaps': 'gap', 'Flow control': 'control', 'CVD VWAP': 'vwap', 'Wick POC': 'poc', 'Vol ladders': 'ladder',
  Auctions: 'auction', 'Equal H/L': 'equal', Structure: 'structure', 'Vol spikes': 'spikes', 'Δ reversal': 'reversal',
  'Position size': 'size', 'Session VP': 'profiles', 'Swing profile': 'swing', 'VWAP trend': 'vwap', 'HTF candles': 'htf',
  'Darvas box': 'darvas', 'Range fib': 'rangefib', 'Failed auct.': 'failed', 'Untested lvls': 'untested',
  'CVD div': 'delta', 'Δ analysis': 'delta', 'Abs candle': 'candles', Pressure: 'pressure', 'Vol setups': 'volsetup',
  Correlation: 'correlation', 'Vol table': 'volatility', 'ATR risk': 'size', 'Trade mgr': 'trade-manager',
  // Drawing
  Lines: 'lines', 'Fib & Gann': 'fib', Patterns: 'patterns', Projection: 'projection', Shapes: 'shapes', Annotation: 'annotation',
  Brushes: 'brush', Magnet: 'magnet', Keep: 'keep', 'Lock all': 'lock', 'Hide all': 'hide', Undo: 'undo', Redo: 'redo',
  'Remove all': 'trash', Objects: 'objects', 'Gann fan': 'gann-fan', 'Gann box': 'gann-box', Square: 'square9', 'Square 9': 'square9',
  Cycles: 'cycles', 'Clear Gann': 'trash', 'Clear all': 'trash', 'H-line': 'lines', Trend: 'lines', Zone: 'shapes', Fib: 'fib',
  AVWAP: 'vwap', Note: 'annotation',
  // Trade
  'Buy market': 'buy', 'Sell market': 'sell', Flatten: 'flatten', Brackets: 'brackets', Strategy: 'strategy', Journal: 'journal',
  Alerts: 'alerts', 'Time & Sales': 'tape', 'Depth & Sales': 'depth', 'Auction Vista': 'vista', Liquidity: 'liquidity',
  // Analysis
  Backtest: 'backtest', 'Strategy builder': 'builder', Scanner: 'scanner', 'Options / GEX': 'options', Positioning: 'positioning',
  Calendar: 'calendar', 'On-chain': 'onchain', 'Quant lab': 'quant', 'Arb & Vol': 'arb', Funding: 'funding',
  'Options & vol': 'volatility', 'Exec algos': 'algo',
  // Tools
  Recorder: 'recorder', Plugins: 'plugins', Python: 'python', 'DTC server': 'dtc', 'Secure DNS': 'dns', 'Check feeds': 'network',
  // View
  'Full screen': 'fullscreen', 'Side panel': 'sidebar', 'DOM 2D / 3D': 'cube', '1': 'layout1', '2': 'layout2', '3': 'layout3',
  '4': 'layout4', 'Pop out': 'popout', Quote: 'quote', DOM: 'dom', Signals: 'signals', Cascade: 'cascade', 'Min all': 'minimize',
  'Dock all': 'dock',
  // Help
  Lessons: 'lessons', Shortcuts: 'shortcuts', About: 'about',
};

/** The command's visible label without its glyph, dropdown caret, count badge or state suffix ("Secure DNS: On"). */
export function commandLabel(btn: HTMLElement): string {
  const glyph = btn.querySelector(':scope > span');
  let text = '';
  for (const n of Array.from(btn.childNodes)) {
    if (n === glyph) continue;
    if (n instanceof HTMLElement && (n.classList.contains('rdd-count') || n.classList.contains('mps-gear'))) continue;
    text += n.textContent ?? '';
  }
  return text.replace(/[▾▸]/g, '').replace(/:\s*(On|Off)$/i, '').replace(/\s*\(\d+\)\s*$/, '').replace(/\s+/g, ' ').trim();
}

export function iconKeyFor(btn: HTMLElement): string | undefined {
  const label = commandLabel(btn);
  const pane = btn.closest<HTMLElement>('[data-rpane]')?.dataset.rpane;
  return (pane && BY_LABEL[`${pane}|${label}`]) ?? BY_LABEL[label];
}

function apply(btn: HTMLElement): void {
  const glyph = btn.querySelector<HTMLElement>(':scope > span');
  if (!glyph || glyph.querySelector('img.rico')) return;
  const key = iconKeyFor(btn);
  if (!key) return;
  const img = document.createElement('img');
  img.className = 'rico';
  img.alt = '';
  img.draggable = false;
  img.src = `./icons/${key}.png`;
  // Keep the old glyph if the file is ever missing.
  const fallback = glyph.textContent ?? '';
  img.onerror = () => {
    glyph.textContent = fallback;
  };
  glyph.textContent = '';
  glyph.classList.add('rico-wrap');
  glyph.append(img);
}

export function mountCommandIcons(): void {
  if (!document.getElementById('rico-style')) {
    const st = document.createElement('style');
    st.id = 'rico-style';
    st.textContent =
      '.rbig > span.rico-wrap{display:inline-flex;align-items:center;justify-content:center;height:24px;line-height:0}' +
      '.rbig img.rico{width:24px;height:24px;object-fit:contain;pointer-events:none}' +
      '.rdd-menu .rbig img.rico,.mps-item .rbig img.rico{width:20px;height:20px}' +
      '.rbig:disabled img.rico,.rbig[disabled] img.rico{opacity:.45;filter:grayscale(1)}';
    document.head.append(st);
  }
  const scan = () => document.querySelectorAll<HTMLElement>('.rbig').forEach(apply);
  scan();
  // Late mounts, dropdown menus and relabelled buttons (e.g. "Secure DNS: On").
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      scan();
    });
  }).observe(document.body, { childList: true, subtree: true });
}
