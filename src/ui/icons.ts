/**
 * Monochrome icon set — every colour emoji in the app becomes a clean line icon (24 × 24, 1.8 stroke, currentColor,
 * in the spirit of Lucide / Fluent) without touching the modules that use them. installIcons():
 *  - DOM: text nodes are scanned (now and whenever something renders) and each mapped emoji is swapped for an inline
 *    <svg class="tmi">; inside <option> and tooltips, where SVG cannot go, the emoji becomes a plain symbol or goes.
 *  - Canvas: fillText / strokeText / measureText map emoji to plain monochrome symbols, so chart labels stay
 *    colourless too.
 * Plain typographic symbols (arrows, ▲ ▼ ✓ ✕ ★ box lines) are already monochrome and stay as they are.
 */

/** Icon bodies (inside a 24 × 24 viewBox; stroke = currentColor, no fill unless set). */
const P: Record<string, string> = {
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/>',
  trendUp: '<path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/>',
  trendDown: '<path d="M3 7l6 6 4-4 8 8"/><path d="M15 17h6v-6"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/>',
  candle: '<path d="M8 3v3M8 16v5M16 2v5M16 15v4"/><rect x="5.5" y="6" width="5" height="10" rx="1"/><rect x="13.5" y="7" width="5" height="8" rx="1"/>',
  bell: '<path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8"/><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0"/>',
  bellOff: '<path d="M8.7 3A6 6 0 0 1 18 8c0 2.5.5 4.3 1.1 5.6M17 17H3s3-1 3-8c0-.8.1-1.5.4-2.2"/><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0M2 2l20 20"/>',
  droplet: '<path d="M12 3s6 6.4 6 11a6 6 0 0 1-12 0c0-4.6 6-11 6-11z"/>',
  setSquare: '<path d="M4 20V4l16 16H4z"/><path d="M8 16v-4l4 4H8z"/>',
  ruler: '<rect x="2" y="8" width="20" height="8" rx="1.5"/><path d="M6 8v3M10 8v4M14 8v3M18 8v4"/>',
  pin: '<path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  pushpin: '<path d="M9 3h6l-1 5 4 4H6l4-4-1-5zM12 12v9"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-2.2 3.1M6.6 6.6A17 17 0 0 0 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2M2 2l20 20"/>',
  key: '<circle cx="7.5" cy="15.5" r="4.5"/><path d="M10.7 12.3 21 2M17 6l3 3M14 9l2 2"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  unlock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.8-1.2"/>',
  compass: '<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5 5-2z"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 10v6M14 10v6"/>',
  eraser: '<path d="m7 21-4.3-4.3a1 1 0 0 1 0-1.4l10-10a1 1 0 0 1 1.4 0l5.6 5.6a1 1 0 0 1 0 1.4L11 21z"/><path d="M22 21H7M5 11l9 9"/>',
  orb: '<circle cx="12" cy="11" r="7"/><path d="M8 21h8M9 9.5a3.2 3.2 0 0 1 3-2.3"/>',
  bank: '<path d="M3 10 12 4l9 6H3zM5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 21h18"/>',
  bars: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  scale: '<path d="M12 3v18M7 21h10M5 7h14M5 7l-3 7a3 3 0 0 0 6 0L5 7zM19 7l-3 7a3 3 0 0 0 6 0l-3-7z"/>',
  calculator: '<rect x="5" y="2" width="14" height="20" rx="2"/><path d="M8 6h8v4H8zM8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01M16 18h.01"/>',
  harmonic: '<path d="M3 18 8 6l5 9 3-5 5 8"/><circle cx="3" cy="18" r="1.2" fill="currentColor"/><circle cx="8" cy="6" r="1.2" fill="currentColor"/><circle cx="13" cy="15" r="1.2" fill="currentColor"/><circle cx="16" cy="10" r="1.2" fill="currentColor"/><circle cx="21" cy="18" r="1.2" fill="currentColor"/>',
  waves: '<path d="M2 7c2 0 2-2 4-2s2 2 4 2 2-2 4-2 2 2 4 2 2-2 4-2M2 13c2 0 2-2 4-2s2 2 4 2 2-2 4-2 2 2 4 2 2-2 4-2M2 19c2 0 2-2 4-2s2 2 4 2 2-2 4-2 2 2 4 2 2-2 4-2"/>',
  shield: '<path d="M12 22s8-3.6 8-10V5l-8-3-8 3v7c0 6.4 8 10 8 10z"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14c2.2.6 3.5 2.8 3.5 6"/>',
  bubbles: '<circle cx="8" cy="15" r="5"/><circle cx="17" cy="7" r="3"/><circle cx="18" cy="17" r="2"/>',
  dot: '<circle cx="12" cy="12" r="5" fill="currentColor"/>',
  ring: '<circle cx="12" cy="12" r="5"/>',
  medal: '<circle cx="12" cy="15" r="6"/><path d="M8.5 10 6 2h4l2 5M15.5 10 18 2h-4l-2 5M12 12.5v5"/>',
  dice: '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8" cy="8" r="1.2" fill="currentColor"/><circle cx="16" cy="16" r="1.2" fill="currentColor"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/>',
  magnet: '<path d="M5 3v8a7 7 0 0 0 14 0V3h-4v8a3 3 0 0 1-6 0V3H5zM5 7h4M15 7h4"/>',
  moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
  handshake: '<path d="M2 11l4-4 4 2 3-2 5 1 4 3M6 7v8l5 4 3-2 4 1 4-4M11 13l2 2M9 15l2 2"/>',
  barrel: '<ellipse cx="12" cy="5" rx="7" ry="2.5"/><path d="M5 5v14c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5V5M5 12c0 1.4 3.1 2.5 7 2.5s7-1.1 7-2.5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  plug: '<path d="M9 2v5M15 2v5M6 7h12v4a6 6 0 0 1-12 0V7zM12 17v5"/>',
  flag: '<path d="M5 22V3M5 4h12l-2 4 2 4H5"/>',
  exchange: '<path d="M4 8h14l-3-3M20 16H6l3 3"/>',
  palette: '<path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.6-.9 1.2-1.8-.5-1-.1-2.2 1.3-2.2H17a4 4 0 0 0 4-4c0-5.5-4-10-9-10z"/><circle cx="7.5" cy="11" r="1" fill="currentColor"/><circle cx="10.5" cy="7" r="1" fill="currentColor"/><circle cx="15" cy="7.5" r="1" fill="currentColor"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  camera: '<path d="M4 7h3l2-3h6l2 3h3v13H4z"/><circle cx="12" cy="13" r="3.5"/>',
  notebook: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 3v18M3 7h4M3 12h4M3 17h4"/>',
  pen: '<path d="M4 20l1-4L16 5l3 3L8 19l-4 1zM14 7l3 3"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/>',
  folders: '<path d="M7 8a2 2 0 0 1 2-2h3l2 2h6a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V8z"/><path d="M3 11v6a3 3 0 0 0 3 3h11"/>',
  tag: '<path d="M3 12V3h9l9 9-9 9-9-9z"/><circle cx="7.5" cy="7.5" r="1.3" fill="currentColor"/>',
  flask: '<path d="M9 3h6M10 3v6L4.5 19a1.5 1.5 0 0 0 1.3 2h12.4a1.5 1.5 0 0 0 1.3-2L14 9V3M7 15h10"/>',
  sparkles: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3zM19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15z"/>',
  hook: '<path d="M12 3v11a4 4 0 0 1-8 0v-2l3 2"/>',
  restore: '<rect x="3" y="8" width="13" height="13" rx="1.5"/><path d="M8 8V4h13v13h-4"/>',
  megaphone: '<path d="M3 10v4h4l9 5V5L7 10H3zM19 9a3 3 0 0 1 0 6"/>',
  cube: '<path d="M12 2l9 5v10l-9 5-9-5V7l9-5zM3 7l9 5 9-5M12 12v10"/>',
  trophy: '<path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4zM7 6H4a3 3 0 0 0 3 4M17 6h3a3 3 0 0 1-3 4"/>',
  message: '<path d="M4 5h16v11H9l-5 4V5z"/>',
  chat: '<path d="M21 12a8 8 0 0 1-11.8 7L3 21l2-5.5A8 8 0 1 1 21 12z"/>',
  cap: '<path d="M2 9l10-5 10 5-10 5L2 9zM6 11v5c3 2.5 9 2.5 12 0v-5M22 9v6"/>',
  microscope: '<path d="M6 21h12M9 17h6M10 4l4 2-3 7-4-2 3-7zM14 10a5 5 0 0 1 1 9"/>',
  layers: '<path d="M12 3l9 5-9 5-9-5 9-5zM3 13l9 5 9-5"/>',
  telescope: '<path d="M3 13l12-6 2 4-12 6-2-4zM15 7l3-1.5 2 4-3 1.5M10 15l-3 6M12 14l3 7"/>',
  landmark: '<path d="M3 21h18M5 21V10M19 21V10M9 21V10M15 21V10M2 10h20L12 3 2 10z"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.5 3.8 5.5 3.8 9s-1.3 6.5-3.8 9c-2.5-2.5-3.8-5.5-3.8-9S9.5 5.5 12 3z"/>',
  monitor: '<rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8M12 17v4"/>',
  diamond: '<path d="M12 4l7 8-7 8-7-8 7-8z"/>',
  toolbox: '<rect x="2" y="8" width="20" height="12" rx="2"/><path d="M8 8V5h8v3M2 13h20M10 13v2h4v-2"/>',
  clipboard: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V3h6v1M9 10h6M9 14h6M9 18h4"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  books: '<path d="M4 4h4v16H4zM10 4h4v16h-4zM16 5l3.5-.8 3 15.6-3.5.8z"/>',
  signal: '<path d="M4 20v-3M9 20v-7M14 20V9M19 20V4"/>',
  receipt: '<path d="M5 3h14v18l-3-2-2 2-2-2-2 2-2-2-3 2V3zM8 8h8M8 12h8M8 16h5"/>',
  save: '<path d="M5 3h11l3 3v15H5V3z"/><path d="M8 3v5h7V3M8 21v-7h8v7"/>',
  checkSquare: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="m8 12 3 3 5-6"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01"/>',
  zap: '<path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z"/>',
  atom: '<circle cx="12" cy="12" r="1.3" fill="currentColor"/><ellipse cx="12" cy="12" rx="10" ry="4"/><ellipse cx="12" cy="12" rx="10" ry="4" transform="rotate(60 12 12)"/><ellipse cx="12" cy="12" rx="10" ry="4" transform="rotate(120 12 12)"/>',
  ban: '<circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/>',
  pencil: '<path d="M4 20l1-4L16 5l3 3L8 19l-4 1z"/>',
  timer: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2 2M9 2h6"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1.5"/>',
  playPause: '<path d="M5 5v14l8-7-8-7zM16 5v14M20 5v14"/>',
  rewind: '<path d="M11 19 2 12l9-7v14zM22 19l-9-7 9-7v14z"/>',
  hourglass: '<path d="M6 2h12M6 22h12M7 2c0 5 10 5 10 10S7 17 7 22M17 2c0 5-10 5-10 10s10 5 10 10"/>',
  arrowDown: '<path d="M12 4v16M5 13l7 7 7-7"/>',
  arrowUp: '<path d="M12 20V4M5 11l7-7 7 7"/>',
  keyboard: '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>',
  maximize: '<path d="M8 3H3v5M16 3h5v5M21 16v5h-5M3 16v5h5"/>',
  wrench: '<path d="M14.7 6.3a4 4 0 0 0 5 5L21 13l-8 8-3-3 8-8-1.3-1.3a4 4 0 0 0-5-5L14 6l-1-2 1.7 2.3z"/>',
  satellite: '<path d="M4 20a8 8 0 0 1 8-8M4 15a3 3 0 0 1 3-3M13 3l8 8-4 4-8-8 4-4z"/>',
  // Ribbon commands.
  play: '<path d="M7 4v16l13-8L7 4z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  zoomIn: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6M11 8v6M8 11h6"/>',
  zoomOut: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6M8 11h6"/>',
  rotate: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>',
  redo: '<path d="m15 14 5-5-5-5"/><path d="M20 9H10a6 6 0 0 0 0 12h3"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  toEnd: '<path d="M4 12h14M13 7l5 5-5 5M21 5v14"/>',
  copy: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
  activity: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9L12 3z"/>',
  upload: '<path d="M12 16V4M6 10l6-6 6 6M4 20h16"/>',
  download: '<path d="M12 4v12M6 10l6 6 6-6M4 20h16"/>',
  code: '<path d="m8 8-5 4 5 4M16 8l5 4-5 4M14 4l-4 16"/>',
  hlines: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  delta: '<path d="M12 4 3 20h18L12 4z"/>',
  grid: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18M15 3v18"/>',
  record: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4" fill="currentColor"/>',
  hbars: '<path d="M4 5h9M4 10h14M4 15h11M4 20h6"/>',
  wave: '<path d="M2 14c3 0 3-6 6-6s3 8 6 8 3-6 6-6h2"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/>',
  cpu: '<rect x="6" y="6" width="12" height="12" rx="1.5"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4M10 10h4v4h-4z"/>',
  percent: '<path d="M19 5 5 19"/><circle cx="7" cy="7" r="2.5"/><circle cx="17" cy="17" r="2.5"/>',
  server: '<rect x="3" y="4" width="18" height="7" rx="1.5"/><rect x="3" y="13" width="18" height="7" rx="1.5"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  wifi: '<path d="M2 9a15 15 0 0 1 20 0M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0M12 20h.01"/>',
  sidebar: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
  layout1: '<rect x="3" y="4" width="18" height="16" rx="2"/>',
  layout2: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/>',
  layout3: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16M12 12h9"/>',
  layout4: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16M3 12h18"/>',
  popout: '<path d="M14 3h7v7M21 3l-9 9M19 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  cascade: '<rect x="3" y="3" width="11" height="9" rx="1.5"/><rect x="7" y="7" width="11" height="9" rx="1.5"/><rect x="11" y="11" width="10" height="9" rx="1.5"/>',
  minimize: '<path d="M5 19h14"/>',
  dock: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 15h18"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  text: '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>',
  brush: '<path d="M18 3l3 3-9 9-3-3 9-9zM9 12c-3 0-5 2-5 5 0 1.5-1 2.5-2 3 4 1 9 0 9-5"/>',
  shapes: '<rect x="3" y="12" width="9" height="9" rx="1"/><circle cx="17" cy="7" r="4"/><path d="M14 21l3.5-6 3.5 6z"/>',
  fib: '<path d="M3 4h18M3 9h18M3 13h18M3 16h18M3 20h18"/><path d="M5 20 19 4" opacity=".6"/>',
  fan: '<path d="M3 21 21 3M3 21l18-9M3 21 12 3M3 21h18"/>',
  cycles: '<path d="M2 18c2.5-8 5-8 7.5 0s5 8 7.5 0 3-6 5-6"/>',
  buy: '<circle cx="12" cy="12" r="9"/><path d="M12 16V8M8.5 11.5 12 8l3.5 3.5"/>',
  sell: '<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8.5 12.5 12 16l3.5-3.5"/>',
  brackets: '<path d="M8 3H5v18h3M16 3h3v18h-3"/>',
  gavel: '<path d="m14 13-8 8-3-3 8-8M13 5l6 6M10 8l6-6 6 6-6 6z"/>',
  equal: '<path d="M4 9h16M4 15h16"/>',
  size: '<path d="M4 20 20 4M4 20h6M4 20v-6M20 4h-6M20 4v6"/>',
  box: '<rect x="4" y="5" width="16" height="14" rx="1"/><path d="M4 12h16" stroke-dasharray="2 2"/>',
};

/** Emoji → icon name (variation selectors stripped first). */
const MAP: Record<string, string> = {
  '🔎': 'search', '🔍': 'search', '📈': 'trendUp', '💹': 'trendUp', '📉': 'trendDown', '🎯': 'target', '🕯': 'candle',
  '🔔': 'bell', '🔕': 'bellOff', '💧': 'droplet', '📐': 'setSquare', '📏': 'ruler', '📍': 'pin', '📌': 'pushpin',
  '👁': 'eye', '🙈': 'eyeOff', '🔑': 'key', '🔒': 'lock', '🔓': 'unlock', '🧭': 'compass', '🗑': 'trash', '🧹': 'eraser','🔮': 'orb',
  '🏦': 'bank', '📊': 'bars', '⚖': 'scale', '🧮': 'calculator', '🦋': 'harmonic', '🌊': 'waves', '🛡': 'shield', '👥': 'users',
  '🫧': 'bubbles', '🔴': 'dot', '🟡': 'dot', '🟢': 'dot', '⚫': 'dot', '⚪': 'ring', '🔹': 'diamond', '🥇': 'medal',
  '🏆': 'trophy', '🎲': 'dice', '🧲': 'magnet', '🌙': 'moon', '🤝': 'handshake', '🛢': 'barrel', '🕘': 'clock',
  '🔌': 'plug', '🏁': 'flag', '💱': 'exchange', '🎨': 'palette', '🔗': 'link', '📷': 'camera', '📒': 'notebook',
  '🖍': 'pen', '📂': 'folder', '🗂': 'folders', '🏷': 'tag', '📡': 'satellite', '🧪': 'flask', '✨': 'sparkles',
  '🎣': 'hook', '🗗': 'restore', '📢': 'megaphone', '🧊': 'cube', '🗨': 'message', '💬': 'chat', '🎓': 'cap',
  '🔬': 'microscope', '🧱': 'layers', '🔭': 'telescope', '🏛': 'landmark', '🌐': 'globe', '🖥': 'monitor',
  '🧰': 'toolbox', '📋': 'clipboard', '📅': 'calendar', '📚': 'books', '📶': 'signal', '🧾': 'receipt', '💾': 'save',
  '✅': 'checkSquare', '⚙': 'gear', '⚠': 'alert', '⚡': 'zap', '⚛': 'atom', '⛔': 'ban', '✏': 'pencil', '⏱': 'timer',
  '⏲': 'timer', '⏹': 'stop', '⏯': 'playPause', '⏪': 'rewind', '⌛': 'hourglass', '⏳': 'hourglass', '⬇': 'arrowDown',
  '⬆': 'arrowUp', '⌨': 'keyboard', '⛶': 'maximize', '🔧': 'wrench', '🛠': 'wrench',
};

/** Plain monochrome stand-ins where SVG cannot go (canvas text, <option>, tooltips); '' = dropped. */
const GLYPH: Record<string, string> = {
  target: '◎', trendUp: '↗', trendDown: '↘', alert: '△', zap: 'ϟ', dot: '●', ring: '○', diamond: '◆', checkSquare: '✓',
  ban: '⊘', stop: '■', arrowDown: '↓', arrowUp: '↑', timer: '◷', clock: '◷', hourglass: '⧗', pin: '⌖', pushpin: '⌖',
  harmonic: '⋀', waves: '≈', setSquare: '◺', sparkles: '✦', flag: '⚑', exchange: '⇄', rewind: '«',
};

const EMOJI_RE = /\uD83C[\uDC00-\uDFFF]|\uD83D[\uDC00-\uDFFF]|\uD83E[\uDC00-\uDFFF]|[⌀-⏿☀-➿⬀-⯿]/g;
const QUICK = /[\uD83C-\uD83E⌀-⏿☀-➿⬀-⯿]/;
const SVG_NS = 'http://www.w3.org/2000/svg';

/** Parsed icon templates: each icon's markup is parsed once, then cloned (innerHTML parsing per icon was a startup hotspot). */
const TEMPLATES = new Map<string, SVGSVGElement>();
/** An inline SVG element for an icon name. */
export function iconSvg(name: string, cls = 'tmi'): SVGSVGElement {
  const key = P[name] ? name : 'dot';
  let tpl = TEMPLATES.get(key);
  if (!tpl) {
    tpl = document.createElementNS(SVG_NS, 'svg');
    tpl.setAttribute('viewBox', '0 0 24 24');
    tpl.setAttribute('aria-hidden', 'true');
    tpl.innerHTML = P[key];
    TEMPLATES.set(key, tpl);
  }
  const s = tpl.cloneNode(true) as SVGSVGElement;
  s.setAttribute('class', cls);
  return s;
}
/** The same icon as an HTML string (for templates). */
export function iconHtml(name: string): string {
  return `<svg class="tmi" viewBox="0 0 24 24" aria-hidden="true">${P[name] ?? P.dot}</svg>`;
}
/** The icon name used for an emoji (undefined = not a mapped emoji). */
export function iconNameOf(ch: string): string | undefined {
  return MAP[ch.replace(/️/g, '')];
}

/** Text with mapped emoji replaced by plain monochrome symbols (unmapped colour emoji removed). */
export function plainSymbols(text: string): string {
  if (!QUICK.test(text)) return text;
  return text
    .replace(/️/g, '')
    .replace(EMOJI_RE, (ch) => {
      const name = MAP[ch];
      if (name) return GLYPH[name] ?? '';
      // Monochrome text symbols (★ ✓ ✕ ✎ … in the BMP ranges) stay; surrogate-pair emoji without a mapping go.
      return ch.length > 1 ? '' : ch;
    })
    .replace(/ {2,}/g, ' ');
}

const SKIP = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'INPUT', 'CANVAS', 'CODE', 'PRE']);

function iconizeText(node: Text): void {
  const text = node.nodeValue ?? '';
  if (!QUICK.test(text)) return;
  const parent = node.parentElement;
  if (!parent || SKIP.has(parent.tagName) || parent.closest('svg, .tm-noicon')) return;
  if (parent.tagName === 'OPTION' || parent.tagName === 'TITLE') {
    const t = plainSymbols(text);
    if (t !== text) node.nodeValue = t;
    return;
  }
  const clean = text.replace(/️/g, '');
  const hits = [...clean.matchAll(EMOJI_RE)].filter((m) => MAP[m[0]]);
  if (!hits.length) {
    // Unmapped surrogate-pair emoji (still colour) go; monochrome symbols stay.
    const t = clean.replace(EMOJI_RE, (ch) => (ch.length > 1 ? '' : ch));
    if (t !== text) node.nodeValue = t;
    return;
  }
  const frag = document.createDocumentFragment();
  let last = 0;
  for (const m of hits) {
    const i = m.index ?? 0;
    if (i > last) frag.append(clean.slice(last, i));
    frag.append(iconSvg(MAP[m[0]]));
    last = i + m[0].length;
  }
  if (last < clean.length) frag.append(clean.slice(last));
  node.replaceWith(frag);
}

function iconizeAttrs(el: Element): void {
  for (const a of ['title', 'placeholder', 'aria-label']) {
    const v = el.getAttribute(a);
    if (v && QUICK.test(v)) {
      const t = plainSymbols(v).trim();
      if (t !== v) el.setAttribute(a, t);
    }
  }
}

/** Replace the emoji under `root` (text nodes and tooltip attributes). */
export function iconize(root: Node): void {
  if (root.nodeType === Node.TEXT_NODE) return iconizeText(root as Text);
  if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
  if (root.nodeType === Node.ELEMENT_NODE) {
    const el = root as Element;
    if (SKIP.has(el.tagName) || el.closest('svg')) return;
    iconizeAttrs(el);
  }
  const texts: Text[] = [];
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    if (n.nodeType === Node.TEXT_NODE) {
      if (QUICK.test(n.nodeValue ?? '')) texts.push(n as Text);
    } else iconizeAttrs(n as Element);
  }
  for (const t of texts) iconizeText(t);
}

const CSS = `
.tmi { width: 1.1em; height: 1.1em; vertical-align: -0.18em; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; flex: none; }
.rbig > span .tmi { width: 20px; height: 20px; vertical-align: middle; stroke-width: 1.6; }
.rbig > span { display: inline-flex; align-items: center; justify-content: center; min-height: 20px; }
.rdd-btn > span .tmi { width: 18px; height: 18px; }
`;

let installed = false;
/** Monochrome icons everywhere: the DOM now and as it changes, and canvas text. */
export function installIcons(): void {
  if (installed) return;
  installed = true;
  const st = document.createElement('style');
  st.id = 'tmi-style';
  st.textContent = CSS;
  document.head.append(st);

  // Canvas: emoji → plain monochrome symbols in every text call (measure the same text that is drawn).
  const C2 = CanvasRenderingContext2D.prototype;
  const fill = C2.fillText, stroke = C2.strokeText, measure = C2.measureText;
  C2.fillText = function (this: CanvasRenderingContext2D, text: string, x: number, y: number, maxWidth?: number) {
    const t = plainSymbols(String(text));
    return maxWidth === undefined ? fill.call(this, t, x, y) : fill.call(this, t, x, y, maxWidth);
  };
  C2.strokeText = function (this: CanvasRenderingContext2D, text: string, x: number, y: number, maxWidth?: number) {
    const t = plainSymbols(String(text));
    return maxWidth === undefined ? stroke.call(this, t, x, y) : stroke.call(this, t, x, y, maxWidth);
  };
  C2.measureText = function (this: CanvasRenderingContext2D, text: string) {
    return measure.call(this, plainSymbols(String(text)));
  };

  // DOM: now, and every change (batched per frame).
  iconize(document.body);
  const pending = new Set<Node>();
  let raf = 0;
  const flush = () => {
    raf = 0;
    const nodes = [...pending];
    pending.clear();
    for (const n of nodes) if (n.isConnected) iconize(n);
  };
  new MutationObserver((recs) => {
    for (const r of recs) {
      if (r.type === 'childList') for (const n of r.addedNodes) pending.add(n);
      else pending.add(r.target);
    }
    if (pending.size && !raf) raf = requestAnimationFrame(flush);
  }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['title', 'placeholder', 'aria-label'] });
}
