import { ATAS_PORT, ATAS_SETUP, AtasBridgeFeed } from './atasBridge';

/**
 * ATAS-routed presets: licensed data connections TradeMax cannot open natively (their APIs are not public or need
 * a vendor certification), listed in the feed menu so the user can pick them by name. Every preset opens the same
 * ATAS bridge feed (ws://127.0.0.1:8768, TradeMax Bridge indicator in ATAS) — the user selects that connection in
 * ATAS, and ATAS forwards its trades with the exchange aggressor side, depth and footprint history.
 * Deliberately absent: Plus500 (no public API) and MOEX / QUIK / Transaq connectors (sanctions).
 */
export interface AtasPreset {
  /** Feed-select value. */
  kind: string;
  /** Connection name as ATAS lists it. */
  connection: string;
  label: string;
}

export const ATAS_PRESETS: AtasPreset[] = [
  { kind: 'atas:rithmic', connection: 'Rithmic', label: 'Rithmic (via ATAS)' },
  { kind: 'atas:rithmic-ext', connection: 'Rithmic (extended)', label: 'Rithmic extended (via ATAS)' },
  { kind: 'atas:cqg', connection: 'CQG', label: 'CQG (via ATAS)' },
  { kind: 'atas:amp-cqg', connection: 'AMP/CQG', label: 'AMP/CQG (via ATAS)' },
  { kind: 'atas:stonex-cqg', connection: 'StoneX-CQG', label: 'StoneX-CQG (via ATAS)' },
  { kind: 'atas:cts', connection: 'CTS', label: 'CTS (via ATAS)' },
  { kind: 'atas:taipan', connection: 'TAI-PAN', label: 'TAI-PAN (via ATAS)' },
];

export function atasPreset(kind: string): AtasPreset | undefined {
  return ATAS_PRESETS.find((p) => p.kind === kind);
}

export function isAtasPreset(kind: string): boolean {
  return atasPreset(kind) !== undefined;
}

/** Setup note for a preset (shown in the status line and the catalog). */
export function atasPresetSetup(p: AtasPreset): string {
  return `In ATAS open Settings → Connections, add / select "${p.connection}" and connect it with your ${p.connection} login; then ${ATAS_SETUP.replace(/^ATAS setup: /, '')}`;
}

/** Same AtasBridgeFeed as the plain 'atas' kind, labelled for the preset. feedKind stays 'atas'. */
export function createAtasPresetFeed(kind: string, symbol = 'ATAS', rowSizeHint = 0.25): AtasBridgeFeed | undefined {
  const p = atasPreset(kind);
  return p ? new AtasBridgeFeed(symbol, rowSizeHint, ATAS_PORT, { connection: p.connection, label: p.label }) : undefined;
}
