/**
 * The multi-asset strategy scanners, as Tools → Notifications → Monitor sees them: each scanner window registers a
 * control here, so the Notifications rules can switch its alerts, feeds, market count, auto refresh and alert filter
 * — the same settings the scanner's own window shows (one source of truth: the scanner's saved settings).
 * Which strategy a scanner's alerts count as (the strategy checkbox above) comes from its alert prefix.
 */

export interface ScannerSettings {
  alerts: boolean;
  /** Feeds to scan; none = the chart's feed (scanners with fixed markets map their own families here). */
  feeds?: string[];
  /** Markets per feed: Top N, 0 = all (undefined = the scanner has a fixed market list). */
  max?: number;
  /** Auto refresh minutes; -1 = continuous; 0 = off. */
  auto: number;
}

/** A scanner's own alert filter (POI·CISD "Show", ICC alert stages, "fills only"…). */
export interface ScannerFilter {
  label: string;
  choices: Array<[string, string]>;
  value: string;
}

export interface ScannerControl {
  /** Mini-window key (opens the scanner window). */
  key: string;
  title: string;
  /** Strategy name in Notifications → Monitor (the checkbox that lets its alerts out). */
  strategy: string;
  settings(): ScannerSettings;
  update(p: Partial<ScannerSettings>): void;
  filter?(): ScannerFilter | undefined;
  setFilter?(value: string): void;
  status(): { progress: string; lastScan: number; running: boolean };
  /** Feeds this scanner can scan ([kind, label]); scanners with fixed markets list their own families. */
  feedChoices(): Array<[string, string]>;
  scanNow(): void;
}

const reg = new Map<string, ScannerControl>();
const listeners = new Set<() => void>();

export function registerScanner(c: ScannerControl): void {
  reg.set(c.key, c);
  scannerChanged();
}

export function scanners(): ScannerControl[] {
  return [...reg.values()].sort((a, b) => a.title.localeCompare(b.title));
}

export function scanner(key: string): ScannerControl | undefined {
  return reg.get(key);
}

/** A scanner's settings or status changed (the Notifications panel redraws). */
export function scannerChanged(): void {
  for (const l of [...listeners]) l();
}

export function onScannersChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Test helper: forget every registration. */
export function clearScanners(): void {
  reg.clear();
}
