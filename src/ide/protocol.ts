/** Messages between the IDE and its worker (src/ide/ide.worker.ts). */
import type { IdeChecks } from './checks';
import type { IdeBars, IdeResult, Lang, RunOpts, StrategyStats } from './runtime';
import type { Diag } from './tms';

export interface IdeRequest {
  id: number;
  op: 'run' | 'scan';
  lang: Lang;
  src: string;
  bars?: IdeBars;
  sets?: Array<{ symbol: string; bars: IdeBars }>;
  opts: RunOpts;
  checks?: boolean;
  noiseRuns?: number;
}
export interface ScanRow {
  symbol: string;
  error?: string;
  kind: string;
  plots: Array<{ title: string; value: number }>;
  alerts: string[];
  marks: string[];
  position: number;
  stats?: StrategyStats;
}
export interface IdeReply {
  id: number;
  compile?: { js: string; diags: Diag[]; vars: string[]; converted?: string; lineMap?: number[] };
  result?: IdeResult;
  checks?: IdeChecks;
  scan?: ScanRow[];
  error?: string;
}
