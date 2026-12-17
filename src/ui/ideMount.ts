/**
 * IDE ribbon tab: write, test, debug and chart your own indicators and strategies.
 *
 * Languages: TMScript (B, Pine-like), JavaScript with a Pine-style API (A), Pine Script import (C) —
 * all compile to the bar-by-bar runtime in src/ide (no look-ahead, run in a locked-down worker).
 *
 * The IDE view docks right / bottom / full over the chart and holds: the scripts library (versions,
 * import / export), the editor (src/ide/editor.ts), Learn (coding lessons with checked tasks), App tour
 * (interactive tours of TradeMax's features), Reference, and the bottom panels Problems · Console ·
 * Tester (with honesty checks) · Debugger (time travel, breakpoints, watches, conditions, profiler) ·
 * Settings · Scanner · Compiled. Scripts can be put on the main chart (live, with alerts). Kumo AI
 * (NVIDIA, the key set in the Kumo AI panel) explains, writes, fixes, converts and reviews code; its
 * code is compiled here before it is offered.
 */
import type { OrderflowApp } from '../app';
import { getOutbox, notifyOut } from '../notify/outbox';
import type { FootprintBar } from '../core/types';
import { fetchSymbols } from '../feeds/symbols';
import { API, apiCheatSheet, type ApiDoc } from '../ide/api';
import type { IdeChecks } from '../ide/checks';
import { IdeClient } from '../ide/client';
import { CodeEditor, EDITOR_CSS } from '../ide/editor';
import { CHEAT_SHEET, LESSONS, TEMPLATES, type Lesson } from '../ide/lessons';
import type { ScanRow } from '../ide/protocol';
import type { IdeBars, IdeResult, Lang, StrategyStats } from '../ide/runtime';
import { compileSource, type Diag } from '../ide/tms';
import { offerTourOnce, runAppTour, runTour, TOUR_CSS, TOURS, toursDone, mountTabTours } from '../ide/tours';
import { loadRange } from '../report/data';
import type { ChartView } from './chart';

interface Version {
  at: number;
  code: string;
  note: string;
}
interface Script {
  id: string;
  name: string;
  lang: Lang;
  code: string;
  inputs: Record<string, unknown>;
  versions: Version[];
  created: number;
  updated: number;
  bps: number[];
  alerts: boolean;
}
type Side = 'scripts' | 'learn' | 'tour' | 'ref';
type Panel = 'problems' | 'console' | 'tester' | 'debugger' | 'settings' | 'scanner' | 'compiled';
interface Store {
  scripts: Script[];
  openId?: string;
  onChart: string[];
  side: Side;
  panel: Panel;
  ai: boolean;
  dock: 'right' | 'bottom' | 'full';
  lessonsDone: string[];
  lesson?: string;
  scanSyms: string;
  scanBars: number;
}
const KEY = 'trademax.ide.v1';
const LANG_NAME: Record<Lang, string> = { tms: 'TMScript', js: 'JavaScript', pine: 'Pine (import)' };
const LANG_EXT: Record<Lang, string> = { tms: 'tms', js: 'js', pine: 'pine' };
const uid = () => `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const esc = (s: unknown) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
const fmt = (x: number | undefined | null, d = 2): string => {
  if (x === undefined || x === null || !Number.isFinite(x)) return x === Infinity ? '∞' : '—';
  const a = Math.abs(x);
  if (a >= 1e6) return `${(x / 1e6).toFixed(2)}M`;
  if (a >= 1000) return x.toLocaleString(undefined, { maximumFractionDigits: d });
  if (a >= 1) return x.toFixed(d);
  return x === 0 ? '0' : x.toPrecision(4);
};
const pct = (x: number | undefined) => (x === undefined || !Number.isFinite(x) ? '—' : `${x >= 0 ? '+' : ''}${x.toFixed(2)}%`);
const when = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
const tfLabel = (ms: number) => (ms >= 86_400_000 ? `${ms / 86_400_000}D` : ms >= 3_600_000 ? `${ms / 3_600_000}h` : ms >= 60_000 ? `${ms / 60_000}m` : `${ms / 1000}s`);

function load(): Store {
  const def: Store = { scripts: [], onChart: [], side: 'learn', panel: 'problems', ai: true, dock: 'right', lessonsDone: [], scanSyms: '', scanBars: 1000 };
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Store> | null;
    return s ? { ...def, ...s, scripts: (s.scripts ?? []).map((x) => ({ ...x, inputs: x.inputs ?? {}, versions: x.versions ?? [], bps: x.bps ?? [], alerts: !!x.alerts })) } : def;
  } catch {
    return def;
  }
}
function guessLang(name: string, code: string): Lang {
  if (/\.js$/i.test(name)) return 'js';
  if (/\.pine$/i.test(name) || /\/\/\s*@version/.test(code)) return 'pine';
  if (/\.tms$/i.test(name)) return 'tms';
  return /\b(const|let)\s+\w+\s*=|;\s*$/m.test(code) ? 'js' : 'tms';
}

/** Debugger condition evaluator — tiny and safe: numbers, names, arithmetic, comparisons, and / or / not. */
export function condFn(src: string): ((env: (n: string) => number) => boolean) | string {
  const toks = src.match(/\d+\.?\d*|[A-Za-z_][\w.]*|&&|\|\||==|!=|<=|>=|[-+*/()<>!]/g) ?? [];
  if (!toks.length) return 'empty condition';
  let k = 0;
  type N = (e: (n: string) => number) => number;
  const peek = () => toks[k];
  const eat = () => toks[k++];
  const prim = (): N => {
    const t = eat();
    if (t === undefined) throw new Error('incomplete condition');
    if (t === '(') {
      const e = or();
      if (eat() !== ')') throw new Error('missing )');
      return e;
    }
    if (t === '-') {
      const e = prim();
      return (en) => -e(en);
    }
    if (t === 'not' || t === '!') {
      const e = prim();
      return (en) => (e(en) ? 0 : 1);
    }
    if (/^\d/.test(t)) return () => +t;
    if (t === 'true') return () => 1;
    if (t === 'false') return () => 0;
    if (/^[A-Za-z_]/.test(t)) return (en) => en(t);
    throw new Error(`unexpected "${t}"`);
  };
  const mul = (): N => {
    let a = prim();
    while (peek() === '*' || peek() === '/') {
      const op = eat();
      const b = prim();
      const x = a;
      a = op === '*' ? (en) => x(en) * b(en) : (en) => x(en) / b(en);
    }
    return a;
  };
  const add = (): N => {
    let a = mul();
    while (peek() === '+' || peek() === '-') {
      const op = eat();
      const b = mul();
      const x = a;
      a = op === '+' ? (en) => x(en) + b(en) : (en) => x(en) - b(en);
    }
    return a;
  };
  const cmp = (): N => {
    const a = add();
    const op = peek();
    if (['<', '>', '<=', '>=', '==', '!='].includes(op)) {
      eat();
      const b = add();
      return (en) => {
        const x = a(en);
        const y = b(en);
        return +(op === '<' ? x < y : op === '>' ? x > y : op === '<=' ? x <= y : op === '>=' ? x >= y : op === '==' ? x === y : x !== y);
      };
    }
    return a;
  };
  const and = (): N => {
    let a = cmp();
    while (peek() === 'and' || peek() === '&&') {
      eat();
      const b = cmp();
      const x = a;
      a = (en) => +(!!x(en) && !!b(en));
    }
    return a;
  };
  const or = (): N => {
    let a = and();
    while (peek() === 'or' || peek() === '||') {
      eat();
      const b = and();
      const x = a;
      a = (en) => +(!!x(en) || !!b(en));
    }
    return a;
  };
  try {
    const f = or();
    if (k < toks.length) return `unexpected "${toks[k]}"`;
    return (en) => !!f(en);
  } catch (e) {
    return (e as Error).message;
  }
}

/** Line diff (LCS) for the versions view. */
export function lineDiff(a: string, b: string): Array<[' ' | '+' | '-', string]> {
  const A = a.split('\n');
  const B = b.split('\n');
  if (A.length * B.length > 640_000) return [['-', `(${A.length} lines)`], ['+', `(${B.length} lines)`]];
  const dp = Array.from({ length: A.length + 1 }, () => new Uint16Array(B.length + 1));
  for (let i = A.length - 1; i >= 0; i--) for (let j = B.length - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: Array<[' ' | '+' | '-', string]> = [];
  let i = 0;
  let j = 0;
  while (i < A.length && j < B.length) {
    if (A[i] === B[j]) {
      out.push([' ', A[i]]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) out.push(['-', A[i++]]);
    else out.push(['+', B[j++]]);
  }
  while (i < A.length) out.push(['-', A[i++]]);
  while (j < B.length) out.push(['+', B[j++]]);
  return out;
}

interface AiApi {
  status(): Promise<{ hasKey?: boolean; model?: string } & Record<string, unknown>>;
  setKey(k: string): Promise<unknown>;
  forecast(req: { system: string; user: string; maxTokens?: number }): Promise<{ text?: string; model?: string; error?: string }>;
}

export function mountIde(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = load();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage full */
    }
  };
  const blank = (name: string, lang: Lang, code: string): Script => ({ id: uid(), name, lang, code, inputs: {}, versions: [], created: Date.now(), updated: Date.now(), bps: [], alerts: false });
  if (!S.scripts.length) S.scripts.push(blank('My first script', TEMPLATES[0].lang, TEMPLATES[0].code));
  if (!S.openId || !S.scripts.some((s) => s.id === S.openId)) S.openId = S.scripts[0].id;
  const cur = (): Script => S.scripts.find((s) => s.id === S.openId) ?? S.scripts[0];

  // ── Chart data ──
  const chartTf = () => app.cfg.timeframeMs || 60_000;
  const chartSym = () => (document.getElementById('symbol') as HTMLInputElement | null)?.value ?? '';
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'binance';
  const fpBars = () => (app.fp?.bars ?? []) as FootprintBar[];
  const chartBars = (): IdeBars => {
    const fb = fpBars();
    return { time: fb.map((b) => b.start), open: fb.map((b) => b.open), high: fb.map((b) => b.high), low: fb.map((b) => b.low), close: fb.map((b) => b.close), volume: fb.map((b) => b.volume), delta: fb.map((b) => b.delta ?? 0) };
  };
  const mintickOf = (b: IdeBars) => {
    let dec = 0;
    for (const c of b.close.slice(-50)) {
      const s = String(c);
      dec = Math.max(dec, Math.min(8, s.includes('.') ? s.split('.')[1].length : 0));
    }
    return 10 ** -dec;
  };

  // ── Run state ──
  const client = new IdeClient();
  const chartClient = new IdeClient();
  interface Last {
    res?: IdeResult;
    checks?: IdeChecks;
    diags: Diag[];
    js: string;
    converted?: string;
    vars: string[];
    bars?: IdeBars;
    mode: string;
    error?: string;
  }
  let last: Last = { diags: [], js: '', vars: [], mode: '' };
  let running = '';
  let dbgBar = -1;
  let dbgWatch = '';
  let consoleFilter = 'all';
  let consoleQ = '';
  let scanRows: ScanRow[] = [];
  let scanStatus = '';
  let scanAbort: AbortController | undefined;
  let refSel: ApiDoc | undefined;
  let refQ = '';
  let scriptQ = '';
  let lessonMsg = '';
  let showCheat = false;
  let cursorTxt = 'Ln 1, Col 1';

  // ── View ──
  const view = document.createElement('div');
  view.id = 'ideView';
  view.hidden = true;
  document.body.append(view);
  const SIDE_NAMES: Record<Side, string> = { scripts: 'Scripts', learn: 'Learn', tour: 'App tour', ref: 'Reference' };
  const PANEL_NAMES: Record<Panel, string> = { problems: 'Problems', console: 'Console', tester: 'Tester', debugger: 'Debugger', settings: 'Settings', scanner: 'Scanner', compiled: 'Compiled' };
  view.innerHTML = `<div class="ide-head">
    <b class="ide-logo">⌨ IDE</b>
    <input class="ide-name" data-i="name" spellcheck="false" title="Script name">
    <select data-i="lang" title="Language: TMScript (Pine-like), JavaScript, or Pine Script import"><option value="tms">TMScript</option><option value="js">JavaScript</option><option value="pine">Pine (import)</option></select>
    <select data-i="new" title="New script from a template"><option value="">＋ New…</option>${TEMPLATES.map((t) => `<option value="${t.id}">${esc(t.name)} · ${LANG_NAME[t.lang]}</option>`).join('')}</select>
    <button data-a="save" title="Save (Ctrl+S) — keeps a version">💾 Save</button>
    <button data-a="import" title="Open a .tms / .js / .pine / .txt file">📂</button>
    <button data-a="export" title="Download the script">⤓</button>
    <span class="ide-sep"></span>
    <button data-a="run" class="ide-go" title="Run on the chart's bars (Ctrl+Enter)">▶ Run</button>
    <button data-a="debug" title="Run and record every bar for the debugger (F5)">🐞 Debug</button>
    <button data-a="test" title="Strategy test with honesty checks (repaint, out-of-sample, noise, costs)">🧪 Test</button>
    <button data-a="stop" title="Stop a long run">■</button>
    <span class="ide-sep"></span>
    <button data-a="chart" title="Put this script on the main chart (live)">📈 On chart</button>
    <button data-a="alerts" title="Notify when the script's alerts fire on the live bar">🔔 Alerts</button>
    <span class="ide-sep"></span>
    <button data-a="find" title="Find / replace (Ctrl+F)">🔍</button>
    <button data-a="ai" title="Kumo AI assistant">✨ Kumo AI</button>
    <select data-i="dock" title="Where the IDE sits"><option value="right">Dock right</option><option value="bottom">Dock bottom</option><option value="full">Full screen</option></select>
    <button data-a="close" title="Close the IDE">✕</button>
  </div>
  <div class="ide-main">
    <div class="ide-side"><div class="ide-stabs">${(Object.keys(SIDE_NAMES) as Side[]).map((k) => `<button data-side="${k}">${SIDE_NAMES[k]}</button>`).join('')}</div><div class="ide-sbody"></div></div>
    <div class="ide-center">
      <div class="ide-edhost"></div>
      <div class="ide-ptabs">${(Object.keys(PANEL_NAMES) as Panel[]).map((k) => `<button data-panel="${k}">${PANEL_NAMES[k]}<i></i></button>`).join('')}</div>
      <div class="ide-pbody"></div>
      <div class="ide-status"></div>
    </div>
    <div class="ide-ai"></div>
  </div>
  <input type="file" data-i="file" accept=".tms,.js,.pine,.txt" hidden>`;
  const $ = <T extends HTMLElement = HTMLElement>(sel: string) => view.querySelector<T>(sel)!;
  const sideBody = $('.ide-sbody');
  const pBody = $('.ide-pbody');
  const status = $('.ide-status');
  const aiBox = $('.ide-ai');

  let saveT: ReturnType<typeof setTimeout> | undefined;
  const saveSoon = () => {
    clearTimeout(saveT);
    saveT = setTimeout(save, 600);
  };
  let lintT: ReturnType<typeof setTimeout> | undefined;
  const lintSoon = () => {
    clearTimeout(lintT);
    lintT = setTimeout(lint, 350);
  };
  const editor = new CodeEditor($('.ide-edhost'), {
    onChange: (code) => {
      const s = cur();
      s.code = code;
      s.updated = Date.now();
      saveSoon();
      lintSoon();
    },
    onRun: () => void run('run'),
    onDebug: () => void run('debug'),
    onSave: () => saveVersion(),
    onCursor: (l, c) => {
      cursorTxt = `Ln ${l}, Col ${c}`;
      drawStatus();
    },
    onBreakpoints: (b) => {
      cur().bps = b;
      save();
      if (S.panel === 'debugger') drawPanel();
    },
  });
  const allDiags = (): Diag[] => {
    const d = [...last.diags];
    const e = last.res?.error;
    if (e && e.line) d.push({ line: e.line, col: e.col, severity: 'error', msg: `Runtime (bar ${e.bar}): ${e.msg}` });
    return d;
  };
  function lint() {
    const s = cur();
    try {
      const c = compileSource(s.lang, s.code);
      last.diags = c.diags;
      last.js = c.js;
      last.converted = c.converted;
      last.vars = c.vars;
    } catch (e) {
      last.diags = [{ line: 1, severity: 'error', msg: `Compiler crashed: ${(e as Error).message}` }];
    }
    editor.setDiags(allDiags());
    drawTabsBadges();
    if (S.panel === 'problems' || S.panel === 'compiled') drawPanel();
    drawStatus();
  }

  const openScript = (id: string) => {
    S.openId = id;
    const s = cur();
    editor.setValue(s.code);
    editor.setLang(s.lang);
    editor.setBreakpoints(s.bps);
    editor.setHits({});
    editor.setTrace([], 0);
    last = { diags: [], js: '', vars: [], mode: '' };
    dbgBar = -1;
    save();
    lint();
    drawAll();
  };
  const newScript = (name: string, lang: Lang, code: string) => {
    const s = blank(name, lang, code);
    S.scripts.unshift(s);
    openScript(s.id);
    return s;
  };
  function saveVersion(note = '') {
    const s = cur();
    const prev = s.versions[0];
    if (!prev || prev.code !== s.code) {
      s.versions.unshift({ at: Date.now(), code: s.code, note: note || `Saved · ${s.code.split('\n').length} lines` });
      s.versions = s.versions.slice(0, 40);
    }
    save();
    toast(`Saved “${s.name}” (${s.versions.length} version${s.versions.length === 1 ? '' : 's'})`);
    if (S.side === 'scripts') drawSide();
  }

  // ── Running ──
  async function run(mode: 'run' | 'debug' | 'test') {
    const s = cur();
    const bars = chartBars();
    if (bars.close.length < 2) {
      last.error = 'No chart data yet — start a feed (Home → Start) or open a symbol, then run again.';
      S.panel = 'console';
      drawAll();
      return;
    }
    running = mode;
    drawStatus();
    try {
      const reply = await client.run({ op: 'run', lang: s.lang, src: s.code, bars, opts: { inputs: s.inputs, symbol: chartSym(), tfMs: chartTf(), mintick: mintickOf(bars), debug: mode === 'debug' }, checks: mode === 'test', noiseRuns: 20 }, mode === 'test' ? 60_000 : 10_000);
      if (reply.error) throw new Error(reply.error);
      last = { res: reply.result, checks: reply.checks, diags: reply.compile?.diags ?? [], js: reply.compile?.js ?? '', converted: reply.compile?.converted, vars: reply.compile?.vars ?? [], bars, mode };
      const errs = last.diags.filter((d) => d.severity === 'error');
      if (errs.length) {
        S.panel = 'problems';
        editor.goto(errs[0].line, errs[0].col ?? 1);
      } else if (last.res?.error) {
        S.panel = 'console';
        if (last.res.error.line) editor.goto(last.res.error.line);
      } else if (mode === 'debug') {
        S.panel = 'debugger';
        dbgBar = bars.close.length - 1;
        const bp = s.bps.find((l) => last.res?.debug?.hitBars[l]?.length);
        if (bp) dbgBar = last.res!.debug!.hitBars[bp][0];
      } else if (mode === 'test' || (last.res?.meta.kind === 'strategy' && S.panel === 'problems')) S.panel = 'tester';
      editor.setHits(mode === 'debug' ? (last.res?.debug?.hits ?? {}) : {});
      if (mode !== 'debug') editor.setTrace([], 0);
      if (S.onChart.includes(s.id)) void refreshChart(true);
      checkLesson();
    } catch (e) {
      last.error = (e as Error).message;
      S.panel = 'console';
    } finally {
      running = '';
    }
    editor.setDiags(allDiags());
    drawAll();
  }

  // ── Lessons ──
  const lessonById = (id?: string) => LESSONS.find((l) => l.id === id);
  function checkLesson() {
    const l = lessonById(S.lesson);
    const r = last.res;
    if (!l || !r || r.error || last.diags.some((d) => d.severity === 'error')) return;
    const s = cur();
    const ok = l.check(r, s.code, s.lang);
    if (ok === true) {
      if (!S.lessonsDone.includes(l.id)) {
        S.lessonsDone.push(l.id);
        save();
        toast(`✓ Lesson complete: ${l.title}`);
      }
      lessonMsg = '✓ Task done — well done. Pick the next lesson.';
    } else lessonMsg = `Not yet: ${ok}`;
  }
  const startLesson = (l: Lesson) => {
    S.lesson = l.id;
    lessonMsg = '';
    const name = `Lesson · ${l.title.replace(/^\d+ · /, '')}`;
    const ex = S.scripts.find((s) => s.name === name);
    if (ex) openScript(ex.id);
    else newScript(name, l.lang, l.code);
    S.side = 'learn';
    drawSide();
  };

  // ── Scripts on the chart ──
  const onChart = new Map<string, { key: string; res: IdeResult; time: number[] }>();
  const alerted = new Set<string>();
  let chartBusy = false;
  async function refreshChart(force = false) {
    if (chartBusy || !S.onChart.length) return;
    const bars = chartBars();
    const n = bars.close.length;
    if (n < 2) return;
    chartBusy = true;
    try {
      for (const id of [...S.onChart]) {
        const s = S.scripts.find((x) => x.id === id);
        if (!s) {
          S.onChart = S.onChart.filter((x) => x !== id);
          continue;
        }
        const key = `${s.updated}|${JSON.stringify(s.inputs)}|${n}|${bars.time[n - 1]}|${bars.close[n - 1]}|${chartTf()}`;
        if (!force && onChart.get(id)?.key === key) continue;
        const r = await chartClient.run({ op: 'run', lang: s.lang, src: s.code, bars, opts: { inputs: s.inputs, symbol: chartSym(), tfMs: chartTf(), mintick: mintickOf(bars) } }, 8000).catch(() => undefined);
        if (!r?.result) continue;
        onChart.set(id, { key, res: r.result, time: bars.time });
        if (s.alerts) {
          getOutbox().register([s.name], 'IDE scripts');
          for (const a of r.result.alerts.filter((x) => x.i >= n - 1)) {
            const k = `${id}|${a.t}|${a.title}`;
            if (alerted.has(k)) continue;
            alerted.add(k);
            notify(`${s.name}: ${a.title}`, a.msg || a.title);
            // Telegram / WhatsApp (Tools → Notifications filters by script name).
            notifyOut({ kind: 'ide', source: s.name, title: `${s.name}: ${a.title}`, status: 'ALERT', body: a.msg && a.msg !== a.title ? a.msg : undefined, ts: Date.now(), entry: true, dedupeKey: `ide|${k}` });
          }
        }
      }
      app.dirty = true;
    } finally {
      chartBusy = false;
    }
  }
  setInterval(() => void refreshChart(), 1500);
  const notify = (title: string, body: string) => {
    toast(`🔔 ${title}${body && body !== title ? ` — ${body}` : ''}`, 8000);
    try {
      if ('Notification' in window && Notification.permission === 'granted') new Notification(title, { body });
    } catch {
      /* notifications unavailable */
    }
  };
  const toggleChart = (id = cur().id) => {
    if (S.onChart.includes(id)) {
      S.onChart = S.onChart.filter((x) => x !== id);
      onChart.delete(id);
    } else S.onChart.push(id);
    save();
    app.dirty = true;
    void refreshChart(true);
    drawHead();
    syncRibbon();
    if (S.side === 'scripts') drawSide();
  };

  const barAt = (i: number, time: number[]) => {
    const fb = fpBars();
    return fb[i]?.start === time[i] ? fb[i] : fb.find((x) => x.start === time[i]);
  };
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (tr.priceBased) return;
    const top = tr.priceTop ?? 0;
    const bot = tr.priceBottom;
    const bw = tr.barW ?? 6;
    const items: Array<{ s: Script; res: IdeResult; time: number[] }> = [];
    for (const id of S.onChart) {
      const e = onChart.get(id);
      const s = S.scripts.find((x) => x.id === id);
      if (e && s) items.push({ s, res: e.res, time: e.time });
    }
    const dbgT = last.res?.debug && last.bars && dbgBar >= 0 && S.panel === 'debugger' && !view.hidden ? last.bars.time[dbgBar] : undefined;
    if (!items.length && dbgT === undefined) return;
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, bot - top);
    g.clip();
    const insetH = Math.max(60, (bot - top) * 0.2);
    let inset = 0;
    for (const { s, res, time } of items) {
      const n = time.length;
      const X = (i: number) => tr.tsToX(time[i]) + bw / 2;
      let i0 = 0;
      let i1 = n - 1;
      while (i0 < n - 1 && X(i0) < -bw) i0++;
      while (i1 > 0 && X(i1) > tr.plotRight + bw) i1--;
      if (i1 < i0) continue;
      const overlay = res.meta.overlay;
      let Y = tr.pToY;
      let y0 = top;
      let y1 = bot;
      if (!overlay) {
        y1 = bot - inset;
        y0 = y1 - insetH;
        inset += insetH + 4;
        let lo = Infinity;
        let hi = -Infinity;
        for (const p of res.plots)
          for (let i = i0; i <= i1; i++) {
            const v = p.values[i];
            if (Number.isFinite(v)) {
              lo = Math.min(lo, v);
              hi = Math.max(hi, v);
            }
          }
        for (const h of res.hlines) {
          lo = Math.min(lo, h.price);
          hi = Math.max(hi, h.price);
        }
        if (!Number.isFinite(lo)) continue;
        if (hi === lo) hi = lo + 1;
        const pad = (hi - lo) * 0.08;
        const L = lo - pad;
        const H = hi + pad;
        const a0 = y0;
        const a1 = y1;
        Y = (v: number) => a1 - ((v - L) / (H - L)) * (a1 - a0);
        g.fillStyle = 'rgba(12,15,21,0.86)';
        g.fillRect(0, y0, tr.plotRight, y1 - y0);
        g.strokeStyle = '#2a3242';
        g.strokeRect(0.5, y0 + 0.5, tr.plotRight - 1, y1 - y0 - 1);
        g.fillStyle = '#8b98a9';
        g.font = '10px Inter, system-ui, sans-serif';
        g.fillText(`${s.name}  ${res.plots
          .slice(0, 4)
          .map((p) => `${p.title} ${fmt(p.values[n - 1])}`)
          .join('  ')}`, 6, y0 + 12);
        g.fillText(fmt(hi), tr.plotRight - 48, y0 + 12);
        g.fillText(fmt(lo), tr.plotRight - 48, y1 - 4);
      }
      for (let i = i0; i <= i1; i++) {
        const c = res.bg[i];
        if (c) {
          g.fillStyle = c;
          g.fillRect(X(i) - bw / 2, y0, bw + 0.5, y1 - y0);
        }
      }
      if (overlay)
        for (let i = i0; i <= i1; i++) {
          const c = res.barColors[i];
          const b = c ? barAt(i, time) : undefined;
          if (!b) continue;
          g.fillStyle = c!;
          const ya = tr.pToY(Math.max(b.open, b.close));
          const yb = tr.pToY(Math.min(b.open, b.close));
          g.fillRect(X(i) - bw * 0.35, ya, bw * 0.7, Math.max(1, yb - ya));
        }
      for (const h of res.hlines) {
        g.strokeStyle = h.color;
        g.lineWidth = 1;
        g.setLineDash(h.style === 'solid' ? [] : h.style === 'dotted' ? [1, 3] : [5, 4]);
        g.beginPath();
        g.moveTo(0, Y(h.price));
        g.lineTo(tr.plotRight, Y(h.price));
        g.stroke();
      }
      g.setLineDash([]);
      for (const f of res.fills) {
        const a = res.plots.find((p) => p.id === f.a);
        const b = res.plots.find((p) => p.id === f.b);
        const ha = res.hlines.find((h) => h.id === f.a);
        const hb = res.hlines.find((h) => h.id === f.b);
        g.fillStyle = f.color;
        if (ha && hb) {
          g.fillRect(0, Math.min(Y(ha.price), Y(hb.price)), tr.plotRight, Math.abs(Y(ha.price) - Y(hb.price)));
          continue;
        }
        if (!a || !b) continue;
        let seg: number[] = [];
        const flush = () => {
          if (seg.length > 1) {
            g.beginPath();
            seg.forEach((i, k) => (k ? g.lineTo(X(i), Y(a.values[i])) : g.moveTo(X(i), Y(a.values[i]))));
            for (let k = seg.length - 1; k >= 0; k--) g.lineTo(X(seg[k]), Y(b.values[seg[k]]));
            g.closePath();
            g.fill();
          }
          seg = [];
        };
        for (let i = i0; i <= i1; i++) {
          if (Number.isFinite(a.values[i]) && Number.isFinite(b.values[i])) seg.push(i);
          else flush();
        }
        flush();
      }
      for (const p of res.plots) {
        g.lineWidth = p.width;
        const st = p.style;
        if (st === 'histogram' || st === 'columns') {
          const yb = overlay ? bot : Math.min(y1, Math.max(y0, Y(0)));
          const w = st === 'columns' ? Math.max(1, bw * 0.7) : Math.max(1, p.width);
          for (let i = i0; i <= i1; i++) {
            const v = p.values[i];
            if (!Number.isFinite(v)) continue;
            g.fillStyle = p.colors[i] ?? p.color;
            const yv = Y(v);
            g.fillRect(X(i) - w / 2, Math.min(yv, yb), w, Math.abs(yb - yv) || 1);
          }
          continue;
        }
        if (st === 'circles' || st === 'cross') {
          for (let i = i0; i <= i1; i++) {
            const v = p.values[i];
            if (!Number.isFinite(v)) continue;
            g.fillStyle = g.strokeStyle = p.colors[i] ?? p.color;
            g.beginPath();
            if (st === 'circles') {
              g.arc(X(i), Y(v), 1.5 + p.width, 0, Math.PI * 2);
              g.fill();
            } else {
              g.moveTo(X(i) - 3, Y(v));
              g.lineTo(X(i) + 3, Y(v));
              g.moveTo(X(i), Y(v) - 3);
              g.lineTo(X(i), Y(v) + 3);
              g.stroke();
            }
          }
          continue;
        }
        let prev = -1;
        for (let i = i0; i <= i1; i++) {
          const v = p.values[i];
          if (!Number.isFinite(v)) {
            prev = -1;
            continue;
          }
          if (prev >= 0) {
            const col = p.colors[i] ?? p.color;
            g.strokeStyle = col;
            const px = X(prev);
            const py = Y(p.values[prev]);
            g.beginPath();
            g.moveTo(px, py);
            if (st === 'stepline') {
              g.lineTo(X(i), py);
              g.lineTo(X(i), Y(v));
            } else g.lineTo(X(i), Y(v));
            g.stroke();
            if (st === 'area') {
              g.fillStyle = col.startsWith('#') ? `${col.slice(0, 7)}22` : 'rgba(41,98,255,0.12)';
              g.beginPath();
              g.moveTo(px, py);
              g.lineTo(X(i), Y(v));
              g.lineTo(X(i), y1);
              g.lineTo(px, y1);
              g.fill();
            }
          }
          prev = i;
        }
      }
      for (const l of res.lines) {
        g.strokeStyle = l.color;
        g.lineWidth = l.width;
        g.setLineDash(l.style === 'dashed' ? [5, 4] : l.style === 'dotted' ? [1, 3] : []);
        const xa = X(Math.max(0, Math.min(n - 1, l.x1)));
        const xb = X(Math.max(0, Math.min(n - 1, l.x2)));
        const ya = Y(l.y1);
        const yb = Y(l.y2);
        const slope = xb !== xa ? (yb - ya) / (xb - xa) : 0;
        let xs = xa;
        let ys = ya;
        let xe = xb;
        let ye = yb;
        if (l.extend === 'right' || l.extend === 'both') {
          xe = tr.plotRight;
          ye = ya + slope * (xe - xa);
        }
        if (l.extend === 'left' || l.extend === 'both') {
          xs = 0;
          ys = ya - slope * xa;
        }
        g.beginPath();
        g.moveTo(xs, ys);
        g.lineTo(xe, ye);
        g.stroke();
      }
      g.setLineDash([]);
      g.font = '10px Inter, system-ui, sans-serif';
      for (const m of res.marks) {
        if (m.i < i0 || m.i > i1) continue;
        const x = X(m.i);
        const b = overlay ? barAt(m.i, time) : undefined;
        const hiY = b ? tr.pToY(b.high) : y0 + 14;
        const loY = b ? tr.pToY(b.low) : y1 - 14;
        let y = m.location === 'belowbar' ? loY + 10 : m.location === 'abovebar' ? hiY - 10 : m.location === 'top' ? y0 + 10 : m.location === 'bottom' ? y1 - 10 : m.price !== undefined && Number.isFinite(m.price) ? Y(m.price) : hiY - 10;
        g.fillStyle = m.color;
        g.strokeStyle = m.color;
        if (m.kind === 'label') {
          const t = m.text || ' ';
          const w = g.measureText(t).width + 8;
          const down = m.shape !== 'label_up';
          const by = down ? y - 19 : y + 4;
          g.fillRect(x - w / 2, by, w, 15);
          g.beginPath();
          g.moveTo(x - 4, down ? by + 15 : by);
          g.lineTo(x + 4, down ? by + 15 : by);
          g.lineTo(x, down ? by + 19 : by - 4);
          g.fill();
          g.fillStyle = m.textColor ?? '#fff';
          g.fillText(t, x - w / 2 + 4, by + 11);
          continue;
        }
        const up = /up/.test(m.shape) || (m.location === 'belowbar' && !/down/.test(m.shape));
        g.beginPath();
        if (m.shape.startsWith('char:')) g.fillText(m.shape.slice(5), x - 4, y + 4);
        else if (/triangle|arrow|label|flag/.test(m.shape)) {
          const d = up ? 1 : -1;
          g.moveTo(x, y - d * 5);
          g.lineTo(x - 5, y + d * 4);
          g.lineTo(x + 5, y + d * 4);
          g.closePath();
          g.fill();
        } else if (m.shape === 'cross' || m.shape === 'xcross') {
          g.moveTo(x - 4, y - 4);
          g.lineTo(x + 4, y + 4);
          g.moveTo(x + 4, y - 4);
          g.lineTo(x - 4, y + 4);
          g.stroke();
        } else if (m.shape === 'square' || m.shape === 'diamond') g.fillRect(x - 4, y - 4, 8, 8);
        else {
          g.arc(x, y, 4, 0, Math.PI * 2);
          g.fill();
        }
        if (m.text) {
          g.fillStyle = m.textColor ?? m.color;
          y = up ? y + 16 : y - 9;
          g.fillText(m.text, x - g.measureText(m.text).width / 2, y);
        }
      }
      for (const t of res.trades) {
        if (t.exitI < i0 || t.entryI > i1) continue;
        const win = t.pnl > 0;
        g.strokeStyle = t.open ? '#9aa6b8' : win ? '#26a69a' : '#ef5350';
        g.lineWidth = 1;
        g.setLineDash([3, 3]);
        g.beginPath();
        g.moveTo(X(t.entryI), tr.pToY(t.entry));
        g.lineTo(X(t.exitI), tr.pToY(t.exit));
        g.stroke();
        g.setLineDash([]);
        g.fillStyle = t.dir === 1 ? '#26a69a' : '#ef5350';
        const ex = X(t.entryI);
        const ey = tr.pToY(t.entry);
        g.beginPath();
        g.moveTo(ex, ey + (t.dir === 1 ? 2 : -2));
        g.lineTo(ex - 6, ey + (t.dir === 1 ? 12 : -12));
        g.lineTo(ex + 6, ey + (t.dir === 1 ? 12 : -12));
        g.fill();
        if (!t.open) {
          g.fillStyle = win ? '#26a69a' : '#ef5350';
          g.fillRect(X(t.exitI) - 3, tr.pToY(t.exit) - 3, 6, 6);
        }
      }
    }
    if (dbgT !== undefined) {
      const x = tr.tsToX(dbgT) + bw / 2;
      g.strokeStyle = '#f2b705';
      g.setLineDash([4, 3]);
      g.beginPath();
      g.moveTo(x, top);
      g.lineTo(x, bot);
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = '#f2b705';
      g.font = 'bold 10px Inter, system-ui, sans-serif';
      g.fillText(`🐞 bar ${dbgBar}`, x + 4, top + 12);
    }
    g.restore();
  };

  // ── Toasts ──
  const toastBox = document.createElement('div');
  toastBox.className = 'ide-toasts';
  document.body.append(toastBox);
  function toast(msg: string, ms = 3500) {
    const d = document.createElement('div');
    d.textContent = msg;
    toastBox.append(d);
    setTimeout(() => d.remove(), ms);
  }

  // ── Drawing ──
  function drawHead() {
    const s = cur();
    const nameEl = $<HTMLInputElement>('[data-i="name"]');
    if (document.activeElement !== nameEl) nameEl.value = s.name;
    $<HTMLSelectElement>('[data-i="lang"]').value = s.lang;
    $<HTMLSelectElement>('[data-i="dock"]').value = S.dock;
    $('[data-a="chart"]').classList.toggle('ide-on', S.onChart.includes(s.id));
    $('[data-a="alerts"]').classList.toggle('ide-on', s.alerts);
    $('[data-a="ai"]').classList.toggle('ide-on', S.ai);
    view.dataset.dock = S.dock;
    aiBox.hidden = !S.ai;
    for (const b of view.querySelectorAll<HTMLElement>('[data-side]')) b.classList.toggle('ide-on', b.dataset.side === S.side);
    for (const b of view.querySelectorAll<HTMLElement>('[data-panel]')) b.classList.toggle('ide-on', b.dataset.panel === S.panel);
  }
  function drawTabsBadges() {
    const d = allDiags();
    const ne = d.filter((x) => x.severity === 'error').length;
    const nw = d.filter((x) => x.severity === 'warning').length;
    const set = (p: Panel, txt: string, cls = '') => {
      const i = view.querySelector<HTMLElement>(`[data-panel="${p}"] i`);
      if (i) {
        i.textContent = txt;
        i.className = cls;
      }
    };
    set('problems', ne || nw ? [ne, nw].filter(Boolean).join('·') : '', ne ? 'b-err' : nw ? 'b-warn' : '');
    set('console', last.res ? String(last.res.logs.length + last.res.alerts.length || '') : '');
    set('tester', last.res?.stats ? String(last.res.stats.trades) : '');
  }
  function drawStatus() {
    const s = cur();
    const d = allDiags();
    const r = last.res;
    const ne = d.filter((x) => x.severity === 'error').length;
    status.innerHTML = `<span>${LANG_NAME[s.lang]}</span><span>${cursorTxt}</span><span class="${ne ? 'st-err' : ''}">⛔ ${ne} ⚠ ${d.filter((x) => x.severity === 'warning').length}</span>${running ? `<span class="st-run">⏳ ${running}…</span>` : r ? `<span>${r.error ? '✕ stopped on an error' : '✓'} ${r.bars.toLocaleString()} bars · ${r.ms} ms (${((r.ms * 1000) / Math.max(1, r.bars)).toFixed(0)} µs/bar)</span>` : ''}<span class="st-r">${esc(chartSym())} · ${tfLabel(chartTf())} · ${S.onChart.length} on chart</span>`;
  }

  function drawSide() {
    drawHead();
    if (S.side === 'scripts') {
      const s = cur();
      const list = S.scripts.filter((x) => !scriptQ || x.name.toLowerCase().includes(scriptQ.toLowerCase()));
      sideBody.innerHTML = `<input class="ide-q" data-i="scriptQ" placeholder="Search scripts" value="${esc(scriptQ)}">
        <div class="ide-list">${list.map((x) => `<div class="ide-li ${x.id === s.id ? 'ide-sel' : ''}" data-open="${x.id}"><b>${esc(x.name)}</b><small>${LANG_NAME[x.lang]} · ${new Date(x.updated).toLocaleDateString()}${S.onChart.includes(x.id) ? ' · 📈' : ''}${x.alerts ? ' · 🔔' : ''}</small><span class="ide-li-a"><button data-dup="${x.id}" title="Duplicate">⧉</button><button data-del="${x.id}" title="Delete">🗑</button></span></div>`).join('') || '<p class="ide-m">No script matches.</p>'}</div>
        <h4>Versions of “${esc(s.name)}”</h4>
        <div class="ide-row"><input class="ide-q" data-i="vnote" placeholder="Note for this version" style="flex:1;min-width:0"><button data-a="saveNote">Save</button></div>
        <div class="ide-list">${s.versions.map((v, k) => `<div class="ide-li"><b>${esc(v.note)}</b><small>${new Date(v.at).toLocaleString()}</small><span class="ide-li-a"><button data-vdiff="${k}" title="Compare with the editor">±</button><button data-vrest="${k}" title="Restore">↺</button></span></div>`).join('') || '<p class="ide-m">Save (Ctrl+S) to keep versions. The 40 latest are kept.</p>'}</div>`;
    } else if (S.side === 'learn') {
      const l = lessonById(S.lesson);
      const done = new Set(S.lessonsDone);
      const levels = ['Basics', 'Core', 'Strategies', 'Pro'] as const;
      sideBody.innerHTML = `${
        l
          ? `<div class="ide-lesson"><div class="ide-row"><b>${esc(l.title)}</b><span style="flex:1"></span><button data-a="lessonClose" title="Close the lesson">✕</button></div>${l.body}<div class="ide-task"><b>Your task</b><p>${esc(l.task)}</p></div><div class="ide-row"><button data-a="lessonLoad" title="Put the example back in the editor">Reset example</button><button data-a="lessonCheck" class="ide-go">Run &amp; check</button></div>${lessonMsg ? `<p class="${lessonMsg.startsWith('✓') ? 'ide-ok' : 'ide-warn'}">${esc(lessonMsg)}</p>` : ''}</div>`
          : `<div class="ide-intro"><b>Learn to code scripts</b><p>16 short lessons. Each loads a working example, explains it, and gives you a task that is checked when you run it. Progress: ${done.size} / ${LESSONS.length}.</p><div class="ide-prog"><i style="width:${(100 * done.size) / LESSONS.length}%"></i></div><p class="ide-m">New to TradeMax itself? See the <a class="ide-click" data-side="tour">App tour</a>.</p></div>`
      }
        <div class="ide-row"><button data-a="cheat">${showCheat ? 'Hide' : 'Show'} syntax cheat sheet</button></div>${showCheat ? CHEAT_SHEET : ''}
        ${levels.map((lv) => `<h4>${lv}</h4><div class="ide-list">${LESSONS.filter((x) => x.level === lv).map((x) => `<div class="ide-li ${x.id === S.lesson ? 'ide-sel' : ''}" data-lesson="${x.id}"><b>${done.has(x.id) ? '✓ ' : ''}${esc(x.title)}</b><small>${LANG_NAME[x.lang]}</small></div>`).join('')}</div>`).join('')}`;
    } else if (S.side === 'tour') {
      const done = new Set(toursDone());
      sideBody.innerHTML = `<div class="ide-intro"><b>App tours</b><p>Interactive walk-throughs of TradeMax itself: each step opens the right tab, highlights the real control and waits for you to try it. Esc ends a tour; ← → step.</p><p>Done: ${TOURS.filter((t) => done.has(t.id)).length} / ${TOURS.length}</p><div class="ide-prog"><i style="width:${(100 * TOURS.filter((t) => done.has(t.id)).length) / TOURS.length}%"></i></div></div>
        <div class="ide-list">${TOURS.map((t) => `<div class="ide-li" data-tour="${t.id}"><b>${done.has(t.id) ? '✓ ' : '▶ '}${esc(t.title)}</b><small>${esc(t.desc)} · ${t.steps.length} steps</small></div>`).join('')}</div>`;
    } else {
      const q = refQ.toLowerCase();
      const hits = API.filter((a) => !q || a.name.toLowerCase().includes(q) || a.desc.toLowerCase().includes(q));
      const groups = [...new Set(hits.map((a) => a.group))];
      sideBody.innerHTML = `<input class="ide-q" data-i="refQ" placeholder="Search ${API.length} built-ins (rsi, cross, exit…)" value="${esc(refQ)}">
        ${refSel ? `<div class="ide-doc"><code>${esc(refSel.sig)}</code><p>${esc(refSel.desc)}</p>${refSel.ex ? `<pre>${esc(refSel.ex)}</pre>` : ''}<div class="ide-row"><button data-a="refInsert">Insert ${refSel.ex ? 'example' : 'name'}</button></div></div>` : ''}
        ${groups.map((gr) => `<h4>${esc(gr)}</h4><div class="ide-refs">${hits.filter((a) => a.group === gr).map((a) => `<button data-ref="${esc(a.name)}" class="${refSel?.name === a.name ? 'ide-on' : ''}" title="${esc(a.desc)}">${esc(a.name)}</button>`).join('')}</div>`).join('')}`;
    }
  }

  const kpi = (label: string, value: string, cls = '') => `<div class="ide-k ${cls}"><small>${label}</small><b>${value}</b></div>`;
  const statsRow = (label: string, s?: StrategyStats) => (s ? `<tr><td>${label}</td><td>${s.trades}</td><td class="${s.net >= 0 ? 'pos' : 'neg'}">${pct(s.netPct)}</td><td>${s.trades ? `${(s.winRate * 100).toFixed(0)}%` : '—'}</td><td>${fmt(s.profitFactor)}</td><td>${s.expectancyR !== undefined ? `${fmt(s.expectancyR)}R` : '—'}</td><td>${fmt(s.tStat)}</td></tr>` : '');
  const equitySvg = (eq: number[], trades: IdeResult['trades']) => {
    if (eq.length < 2) return '';
    const W = 720;
    const H = 150;
    const lo = Math.min(...eq);
    const hi = Math.max(...eq);
    const x = (i: number) => (i / (eq.length - 1)) * W;
    const y = (v: number) => H - 6 - ((v - lo) / (hi - lo || 1)) * (H - 12);
    let peak = -Infinity;
    const dd = eq.map((v) => {
      peak = Math.max(peak, v);
      return v - peak;
    });
    const ddLo = Math.min(...dd);
    const yd = (v: number) => H + 4 + (ddLo ? (v / ddLo) * 40 : 0);
    const path = eq.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
    const ddp = `M0,${H + 4}${dd.map((v, i) => `L${x(i).toFixed(1)},${yd(v).toFixed(1)}`).join('')}L${W},${H + 4}Z`;
    const dots = trades
      .filter((t) => !t.open)
      .map((t) => `<circle cx="${x(t.exitI).toFixed(1)}" cy="${y(eq[t.exitI] ?? eq[eq.length - 1]).toFixed(1)}" r="2.4" fill="${t.pnl > 0 ? '#26a69a' : '#ef5350'}" data-bar="${t.exitI}" class="ide-click"><title>${esc(t.id)} ${t.dir > 0 ? 'long' : 'short'} ${fmt(t.pnl)} (${esc(t.exitReason)})</title></circle>`)
      .join('');
    return `<svg viewBox="0 0 ${W} ${H + 48}" class="ide-eq"><path d="${ddp}" fill="rgba(239,83,80,.25)"/><path d="${path}" fill="none" stroke="#f2b705" stroke-width="1.6"/>${dots}<text x="4" y="12" class="ide-ax">${fmt(hi)}</text><text x="4" y="${H - 2}" class="ide-ax">${fmt(lo)}</text><text x="4" y="${H + 46}" class="ide-ax">drawdown ${fmt(ddLo)}</text></svg>`;
  };

  function drawPanel() {
    drawHead();
    drawTabsBadges();
    drawStatus();
    const r = last.res;
    const s = cur();
    if (S.panel !== 'debugger') editor.setTrace([], 0);
    if (S.panel === 'problems') {
      const d = allDiags();
      pBody.innerHTML = d.length ? `<table class="ide-t">${d.map((x) => `<tr class="ide-click" data-goto="${x.line}" data-col="${x.col ?? 1}"><td>${x.severity === 'error' ? '⛔' : x.severity === 'warning' ? '⚠' : 'ℹ'}</td><td>Ln ${x.line}${x.col ? `:${x.col}` : ''}</td><td style="white-space:normal">${esc(x.msg)}</td></tr>`).join('')}</table>` : '<p class="ide-ok">✓ No problems. Press ▶ Run (Ctrl+Enter).</p>';
    } else if (S.panel === 'console') {
      const rows: Array<{ i: number; level: string; msg: string }> = [];
      if (last.error) rows.push({ i: -1, level: 'error', msg: last.error });
      if (r?.error) rows.push({ i: r.error.bar ?? -1, level: 'error', msg: `${r.error.msg}${r.error.line ? ` (line ${r.error.line})` : ''}` });
      for (const l of r?.logs ?? []) rows.push({ i: l.i, level: l.level, msg: l.msg });
      for (const a of r?.alerts ?? []) rows.push({ i: a.i, level: 'alert', msg: `${a.title}${a.msg && a.msg !== a.title ? ` — ${a.msg}` : ''}` });
      rows.sort((a, b) => a.i - b.i);
      const q = consoleQ.toLowerCase();
      const shown = rows.filter((x) => (consoleFilter === 'all' || x.level === consoleFilter) && (!q || x.msg.toLowerCase().includes(q))).slice(-1500);
      pBody.innerHTML = `<div class="ide-row"><span class="ide-seg">${['all', 'info', 'warn', 'error', 'alert'].map((f) => `<button data-cf="${f}" class="${consoleFilter === f ? 'ide-on' : ''}">${f}</button>`).join('')}</span><input class="ide-q" data-i="consoleQ" placeholder="Filter" value="${esc(consoleQ)}" style="width:180px"><span class="ide-m">${rows.length} lines${(r?.logs.length ?? 0) >= 500 ? ' (log capped at 500)' : ''} · click a line to open that bar in the debugger</span></div>
        <div class="ide-con">${shown.map((x) => `<div class="ide-cl ide-${x.level} ${x.i >= 0 ? 'ide-click' : ''}" data-bar="${x.i}"><span>${x.i >= 0 && last.bars?.time[x.i] !== undefined ? `#${x.i} ${when(last.bars.time[x.i])}` : ''}</span>${esc(x.msg)}</div>`).join('') || '<p class="ide-m">Nothing logged. Use log.info("label", value) or print(…) in the script.</p>'}</div>`;
    } else if (S.panel === 'tester') {
      const st = r?.stats;
      if (!r || r.meta.kind !== 'strategy' || !st) {
        pBody.innerHTML = `<p class="ide-m">The Tester shows strategy results. Declare the script with <code>strategy("Name")</code>, place orders with <code>strategy.entry</code>, then press ▶ Run, or 🧪 Test for the honesty checks too.</p>`;
        return;
      }
      const c = last.checks;
      const nz = c?.noise;
      const verdict = nz
        ? nz.verdict === 'edge'
          ? ['ide-ok', `Beats ${(nz.beaten * 100).toFixed(0)}% of ${nz.runs} noise runs — evidence of an edge on this sample. Confirm on other markets and dates before trusting it.`]
          : nz.verdict === 'weak'
            ? ['ide-warn', `Beats ${(nz.beaten * 100).toFixed(0)}% of noise runs — weak: this could be luck.`]
            : ['ide-bad', st.trades < 10 ? `Only ${st.trades} trades — too few to say anything.` : `Beats only ${(nz.beaten * 100).toFixed(0)}% of noise runs — no evidence of edge: random markets give results like this.`]
        : undefined;
      pBody.innerHTML = `<div class="ide-kpis">${kpi('Net profit', `${fmt(st.net)} <small>${pct(st.netPct)}</small>`, st.net >= 0 ? 'pos' : 'neg')}${kpi('Trades', `${st.trades}${r.trades.some((t) => t.open) ? ' +1 open' : ''}`)}${kpi('Win rate', `${(st.winRate * 100).toFixed(1)}%`)}${kpi('Profit factor', fmt(st.profitFactor))}${kpi('Max drawdown', `${fmt(st.maxDD)} <small>${st.maxDDPct.toFixed(1)}%</small>`, 'neg')}${kpi('Expectancy', st.expectancyR !== undefined ? `${fmt(st.expectancyR)} R` : '— (no stops)')}${kpi('Avg trade', fmt(st.avgTrade))}${kpi('Avg bars held', st.avgBars.toFixed(1))}${kpi('t-stat', fmt(st.tStat))}${kpi('Long / short', `${fmt(st.longNet)} / ${fmt(st.shortNet)}`)}${kpi('Commission', fmt(st.commission))}</div>
        <div class="ide-grid2"><div>${equitySvg(r.equity, r.trades)}<p class="ide-m">Fills: market orders at the next bar's open${r.meta.onClose ? ' (this script: at the close)' : ''}; stops before targets inside a bar; gaps at the open. Capital ${fmt(r.meta.initialCapital)}, size ${r.meta.qtyValue} ${r.meta.qtyType.replace(/_/g, ' ')}, commission ${r.meta.commissionPct}% per side. Gross of funding and spread.</p></div>
        <div>${
          c
            ? `<h4>Honesty checks <small class="ide-m">${c.ms} ms</small></h4>
          <p class="${c.repaint.ok ? 'ide-ok' : 'ide-bad'}">${c.repaint.ok ? '✓ No repainting: removing the last 20 / 40 % of bars changed nothing before the cut.' : `✕ Repaint / look-ahead: ${c.repaint.mismatches.length} differences when the future is removed (first: ${esc(c.repaint.mismatches[0]?.what)} at bar ${c.repaint.mismatches[0]?.bar}).`}</p>
          ${verdict ? `<p class="${verdict[0]}">${verdict[1]}</p>` : ''}
          <table class="ide-t"><tr><th>Sample</th><th>Trades</th><th>Net</th><th>Win</th><th>PF</th><th>Exp.</th><th>t</th></tr>${statsRow('All', st)}${statsRow('In-sample (first 70%)', c.split?.is)}${statsRow('Out-of-sample (last 30%)', c.split?.oos)}${(c.thirds ?? []).map((t, k) => statsRow(`Period ${k + 1} / 3`, t)).join('')}${c.costs ? statsRow(`With ${c.costs.commissionPct}% commission`, c.costs.stats) : ''}</table>
          ${nz ? `<p class="ide-m">Noise runs (net %): ${[...nz.noise]
            .sort((a, b) => a - b)
            .map((x) => x.toFixed(1))
            .join(' · ')} — real: <b>${nz.realNetPct.toFixed(1)}</b></p>` : ''}`
            : '<p class="ide-m">Press 🧪 Test for the honesty checks: repaint, in-sample vs out-of-sample, walk-forward thirds, noise test (20 shuffled versions of this market) and costs.</p>'
        }</div></div>
        <h4>Trades <small class="ide-m">click a trade to open its bar in the debugger</small></h4><div class="ide-tw"><table class="ide-t"><tr><th>#</th><th>Side</th><th>Entry</th><th>Price</th><th>Exit</th><th>Price</th><th>Reason</th><th>P&amp;L</th><th>%</th><th>R</th><th>Bars</th></tr>${r.trades.map((t, k) => `<tr class="ide-click" data-bar="${t.entryI}"><td>${k + 1}</td><td class="${t.dir > 0 ? 'pos' : 'neg'}">${t.dir > 0 ? 'Long' : 'Short'} ${esc(t.id)}</td><td>${when(t.entryT)}</td><td>${fmt(t.entry, 5)}</td><td>${t.open ? 'open' : when(t.exitT)}</td><td>${fmt(t.exit, 5)}</td><td>${esc(t.exitReason)}</td><td class="${t.pnl >= 0 ? 'pos' : 'neg'}">${fmt(t.pnl)}</td><td>${pct(t.pnlPct)}</td><td>${t.r !== undefined ? fmt(t.r) : '—'}</td><td>${t.bars}</td></tr>`).join('')}</table></div>`;
    } else if (S.panel === 'debugger') {
      drawDebugger();
    } else if (S.panel === 'settings') {
      const ins = r?.inputs ?? [];
      pBody.innerHTML = ins.length
        ? `<div class="ide-row"><b>${esc(r?.meta.title)}</b><span class="ide-m">${r?.meta.kind} · ${r?.meta.overlay ? 'on the price chart' : 'own pane'}</span><span style="flex:1"></span><button data-a="resetInputs">Reset to defaults</button></div><div class="ide-inputs">${ins
            .map((d) => {
              const val = s.inputs[d.id] ?? d.def;
              const id = esc(d.id);
              let ctl: string;
              if (d.type === 'bool') ctl = `<input type="checkbox" data-input="${id}" ${val === true || val === 'true' ? 'checked' : ''}>`;
              else if (d.options) ctl = `<select data-input="${id}">${d.options.map((o) => `<option ${String(o) === String(val) ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
              else if (d.type === 'source') ctl = `<select data-input="${id}">${['close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4', 'hlcc4', 'volume', 'delta'].map((o) => `<option ${o === val ? 'selected' : ''}>${o}</option>`).join('')}</select>`;
              else if (d.type === 'color') ctl = `<input type="color" data-input="${id}" value="${esc(/^#[0-9a-f]{6}/i.test(String(val)) ? String(val).slice(0, 7) : '#2962ff')}">`;
              else if (d.type === 'int' || d.type === 'float') ctl = `<input type="number" data-input="${id}" value="${esc(val)}" ${d.min !== undefined ? `min="${d.min}"` : ''} ${d.max !== undefined ? `max="${d.max}"` : ''} step="${d.step ?? (d.type === 'int' ? 1 : 'any')}">`;
              else ctl = `<input data-input="${id}" value="${esc(val)}">`;
              return `<label title="${esc(d.tooltip ?? '')}">${d.group ? `<small>${esc(d.group)}</small>` : ''}<span>${esc(d.title)}</span>${ctl}</label>`;
            })
            .join('')}</div><p class="ide-m">Changes re-run the script (and its copy on the chart). Values are saved with the script.</p>`
        : '<p class="ide-m">No inputs yet. Add settings with input.int / input.float / input.bool / input.source / input.string / input.color, then Run.</p>';
    } else if (S.panel === 'scanner') {
      pBody.innerHTML = `<div class="ide-row"><span>Symbols (${esc(kindNow())})</span><input class="ide-q" data-i="scanSyms" value="${esc(S.scanSyms)}" placeholder="comma separated, e.g. BTCUSDT, ETHUSDT" style="flex:1;min-width:200px"><button data-a="scanTop">Top 10 of the feed</button><label>Bars <select data-i="scanBars">${[300, 1000, 2000, 5000].map((x) => `<option ${S.scanBars === x ? 'selected' : ''}>${x}</option>`).join('')}</select></label><button data-a="scan" class="ide-go">Scan</button>${scanAbort ? '<button data-a="scanStop">Stop</button>' : ''}</div>
        <p class="ide-m">${esc(scanStatus || `Runs this script on each symbol at the chart timeframe (${tfLabel(chartTf())}) and lists the last bar: plot values, alerts and shapes on the last bar, the open position and the strategy result.`)}</p>
        ${scanRows.length ? `<div class="ide-tw"><table class="ide-t"><tr><th>Symbol</th><th>Last-bar values</th><th>Alerts / marks now</th><th>Position</th><th>Trades</th><th>Net</th><th>Win</th><th>PF</th><th>Max DD</th></tr>${scanRows.map((x) => `<tr><td><b>${esc(x.symbol)}</b></td><td>${x.error ? `<span class="neg">${esc(x.error)}</span>` : x.plots.map((p) => `${esc(p.title)} ${fmt(p.value)}`).join(' · ')}</td><td>${[...x.alerts, ...x.marks].map((a) => `<span class="ide-chip">${esc(a)}</span>`).join('')}</td><td class="${x.position > 0 ? 'pos' : x.position < 0 ? 'neg' : ''}">${x.position > 0 ? 'Long' : x.position < 0 ? 'Short' : '—'}</td><td>${x.stats?.trades ?? ''}</td><td class="${(x.stats?.net ?? 0) >= 0 ? 'pos' : 'neg'}">${x.stats ? pct(x.stats.netPct) : ''}</td><td>${x.stats?.trades ? `${(x.stats.winRate * 100).toFixed(0)}%` : ''}</td><td>${x.stats ? fmt(x.stats.profitFactor) : ''}</td><td>${x.stats ? `${x.stats.maxDDPct.toFixed(1)}%` : ''}</td></tr>`).join('')}</table></div>` : ''}`;
    } else {
      pBody.innerHTML = `${s.lang === 'pine' && last.converted ? `<div class="ide-row"><b>Converted to TMScript</b><span style="flex:1"></span><button data-a="convert">Open as a TMScript script</button></div><pre class="ide-code">${esc(last.converted)}</pre>` : ''}<div class="ide-row"><b>Compiled JavaScript</b><span class="ide-m">what the runtime executes once per bar (__c = a call site with its own history, __f.hit = breakpoint marker, __f.dbg = debugger snapshot)</span></div><pre class="ide-code">${esc(last.js || '(compile the script)')}</pre>`;
    }
  }

  function drawDebugger() {
    const r = last.res;
    const s = cur();
    const dbg = r?.debug;
    if (!r || !dbg || !last.bars) {
      pBody.innerHTML = `<p class="ide-m">Press 🐞 Debug (F5): the script runs once and records every variable on every bar, which lines ran on which bar, and the position — then you can travel through time here, bar by bar.</p><p class="ide-m">Breakpoints: click a line number in the editor (or F9). The debugger then jumps between the bars where those lines ran. Conditions: type e.g. <code>r &lt; 30 and close &gt; open</code> and press Find.</p>`;
      return;
    }
    const n = last.bars.close.length;
    if (dbgBar < 0 || dbgBar >= n) dbgBar = n - 1;
    const i = dbgBar;
    const names = Object.keys(dbg.watches);
    if (!dbgWatch || !names.includes(dbgWatch)) dbgWatch = names[0] ?? '';
    const ran = Object.keys(dbg.hitBars)
      .map(Number)
      .filter((l) => dbg.hitBars[l].includes(i));
    const curLine = ran.filter((l) => s.bps.includes(l)).pop() ?? 0;
    editor.setTrace(ran, curLine);
    const hot = Object.entries(dbg.hits)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6);
    const b = last.bars;
    const v = (x: unknown) => (typeof x === 'number' ? fmt(x, 5) : x === null ? 'na' : esc(String(x)));
    const spark = (() => {
      const arr = dbg.watches[dbgWatch];
      if (!arr) return '';
      const a = Math.max(0, i - 60);
      const z = Math.min(n - 1, i + 20);
      const vals = arr.slice(a, z + 1).map((x) => (typeof x === 'number' ? x : typeof x === 'boolean' ? +x : NaN));
      const fin = vals.filter(Number.isFinite);
      if (fin.length < 2) return '';
      const lo = Math.min(...fin);
      const hi = Math.max(...fin);
      const W = 300;
      const H = 60;
      const X = (k: number) => (k / Math.max(1, vals.length - 1)) * W;
      const Y = (x: number) => H - 4 - ((x - lo) / (hi - lo || 1)) * (H - 8);
      let d = '';
      vals.forEach((x, k) => {
        if (Number.isFinite(x)) d += `${k && Number.isFinite(vals[k - 1]) ? 'L' : 'M'}${X(k).toFixed(1)},${Y(x).toFixed(1)}`;
      });
      return `<svg viewBox="0 0 ${W} ${H}" class="ide-spark"><path d="${d}" fill="none" stroke="#82aaff" stroke-width="1.4"/><line x1="${X(i - a)}" x2="${X(i - a)}" y1="0" y2="${H}" stroke="#f2b705" stroke-dasharray="3 2"/><text x="2" y="10" class="ide-ax">${esc(dbgWatch)} ${fmt(hi)}</text><text x="2" y="${H - 2}" class="ide-ax">${fmt(lo)}</text></svg>`;
    })();
    const condVal = view.querySelector<HTMLInputElement>('[data-i="cond"]')?.value ?? '';
    pBody.innerHTML = `<div class="ide-dbg-bar"><button data-step="first" title="First bar">⏮</button><button data-step="-1" title="Previous bar (←)">◀</button><input type="range" min="0" max="${n - 1}" value="${i}" data-i="dbgBar"><button data-step="1" title="Next bar (→)">▶</button><button data-step="last" title="Last bar">⏭</button>
      <b>bar ${i}</b><span class="ide-m">${when(b.time[i])}</span>
      <span class="ide-sep"></span>Next: <button data-jump="-bp" title="Previous bar where a breakpoint line ran">◀●</button><button data-jump="bp" title="Next bar where a breakpoint line ran">● breakpoint</button><button data-jump="trade">trade</button><button data-jump="alert">alert</button><button data-jump="log">log</button><button data-jump="change" title="Next bar where the selected variable changes">Δ ${esc(dbgWatch)}</button>
      <input class="ide-q" data-i="cond" placeholder="condition, e.g. r < 30 and close > open" value="${esc(condVal)}" style="width:230px"><button data-jump="cond">Find ▶</button><span class="ide-m" data-i="condMsg"></span></div>
      <div class="ide-dbg">
        <div><h4>Variables on bar ${i}</h4><table class="ide-t"><tr><th>Name</th><th>Value</th><th>Previous bar</th></tr>${
          names
            .map((nm) => {
              const a = dbg.watches[nm];
              const changed = i > 0 && a[i] !== a[i - 1];
              return `<tr class="ide-click ${nm === dbgWatch ? 'ide-sel' : ''}" data-watch="${esc(nm)}"><td>${esc(nm)}</td><td class="${changed ? 'ide-chg' : ''}">${v(a[i])}</td><td>${i > 0 ? v(a[i - 1]) : ''}</td></tr>`;
            })
            .join('') || '<tr><td colspan="3" class="ide-m">No variables recorded (JavaScript: watch("name", value)).</td></tr>'
        }</table>${spark}</div>
        <div><h4>Data window</h4><table class="ide-t"><tr><td>Open / High</td><td>${fmt(b.open[i], 5)} / ${fmt(b.high[i], 5)}</td></tr><tr><td>Low / Close</td><td>${fmt(b.low[i], 5)} / ${fmt(b.close[i], 5)}</td></tr><tr><td>Volume / Delta</td><td>${fmt(b.volume[i])} / ${fmt(b.delta?.[i] ?? 0)}</td></tr>${r.plots.map((p) => `<tr><td><i class="ide-sw" style="background:${esc(p.colors[i] ?? p.color)}"></i>${esc(p.title)}</td><td>${fmt(p.values[i], 5)}</td></tr>`).join('')}${r.meta.kind === 'strategy' ? `<tr><td>Position</td><td>${fmt(dbg.posSize[i])}</td></tr><tr><td>Equity</td><td>${fmt(r.equity[i])}</td></tr>` : ''}</table>
        ${[
          ...r.logs.filter((l) => l.i === i).map((l) => `<p class="ide-${l.level}">📝 ${esc(l.msg)}</p>`),
          ...r.alerts.filter((a) => a.i === i).map((a) => `<p class="ide-alert">🔔 ${esc(a.title)}</p>`),
          ...r.trades.filter((t) => t.entryI === i || t.exitI === i).map((t) => `<p class="${t.pnl >= 0 ? 'pos' : 'neg'}">${t.entryI === i ? '▶ entry' : '■ exit'} ${esc(t.id)} ${t.entryI === i ? fmt(t.entry, 5) : `${fmt(t.exit, 5)} (${esc(t.exitReason)}) ${fmt(t.pnl)}`}</p>`),
        ].join('')}</div>
        <div><h4>Lines that ran on this bar</h4><p class="ide-m">${ran.length ? ran.map((l) => `<a class="ide-click" data-goto="${l}">${l}</a>`).join(' · ') : '—'}</p><p class="ide-m">Shown in green in the editor${curLine ? `; breakpoint line ${curLine} in yellow` : ''}. The path through if / else on this bar is visible at a glance.</p>
          <h4>Breakpoints</h4><p class="ide-m">${s.bps.length ? s.bps.map((l) => `<a class="ide-click" data-goto="${l}">line ${l}</a> (${(dbg.hitBars[l] ?? []).length} bars)`).join(' · ') : 'Click a line number in the editor (or F9) to add one.'}</p>
          <h4>Profiler</h4><p class="ide-m">${r.ms} ms for ${n.toLocaleString()} bars · ${((r.ms * 1000) / n).toFixed(0)} µs per bar. Busiest lines: ${hot.map(([l, c]) => `<a class="ide-click" data-goto="${l}">${l}</a> ×${c.toLocaleString()}`).join(', ')}. The gutter shading shows how often each line ran.</p></div>
      </div>`;
  }
  function drawAll() {
    drawHead();
    drawSide();
    drawPanel();
    drawAi();
  }

  // ── Kumo AI assistant ──
  const aiApi = (): AiApi | undefined => (window as unknown as { trademaxAi?: AiApi }).trademaxAi;
  const chat: Array<{ who: 'you' | 'kumo' | 'sys'; text: string }> = [];
  let aiBusy = false;
  let aiStatus = '';
  const systemPrompt = (lang: Lang) => `You are Kumo, the coding assistant inside the TradeMax IDE. Scripts run in TradeMax's own bar-by-bar runtime (not TradingView).
Languages: A = JavaScript with a Pine-style API; B = TMScript (Pine v5-like syntax, 4-space indentation blocks, x = declare, x := reassign, var keeps a value across bars, x[1] history, f(a) => expr functions, [a, b] = tuple); C = Pine Script v5 subset (imported and converted to TMScript).
The user's current language: ${LANG_NAME[lang]}. Answer in that language unless asked to convert.
Rules:
- Use ONLY the built-ins listed below. Not available: request.security / other symbols or timeframes, arrays, matrices, maps, tables, boxes, user types, methods, imports.
- TMScript / Pine: history with x[k]; JavaScript: ref(x, k) or bar(k).close; never negative offsets (no future).
- JavaScript: inputs are input.int('Title', default, { minval: 1 }); named arguments go in a trailing object: plot(x, 'T', { color: color.red }); persist({...}) keeps state; watch('name', v) sends values to the debugger; && || ! instead of and / or / not.
- Compute ta.* values on every bar at the top level, then use them inside if blocks.
- Strategy market orders fill at the next bar's open; strategy.exit(id, from_entry, stop=, limit=) checks stops before targets.
- Put the complete script in ONE fenced code block (\`\`\`tmscript, \`\`\`pine or \`\`\`javascript), starting with indicator(...) or strategy(...).
- Be brief. Be honest about trading: never promise profit; point to the Tester's out-of-sample and noise checks as the evidence, and warn about overfitting when tuning parameters.
Built-ins:
${apiCheatSheet()}`;
  const context = () => {
    const s = cur();
    const d = allDiags()
      .slice(0, 15)
      .map((x) => `line ${x.line}: ${x.severity}: ${x.msg}`)
      .join('\n');
    const r = last.res;
    const res = r
      ? `Last run: ${r.meta.kind} "${r.meta.title}", ${r.bars} bars${r.error ? `, runtime error: ${r.error.msg} (line ${r.error.line ?? '?'})` : ''}${r.stats ? `, ${r.stats.trades} trades, net ${r.stats.netPct.toFixed(2)}%, win ${(r.stats.winRate * 100).toFixed(0)}%, PF ${fmt(r.stats.profitFactor)}, max DD ${r.stats.maxDDPct.toFixed(1)}%` : ''}${last.checks?.noise ? `, noise test beats ${(last.checks.noise.beaten * 100).toFixed(0)}%, out-of-sample net ${last.checks.split?.oos.netPct.toFixed(2)}%` : ''}.`
      : 'Not run yet.';
    return `Current script "${s.name}" (${LANG_NAME[s.lang]}), chart ${chartSym()} ${tfLabel(chartTf())}:\n\`\`\`\n${s.code.slice(0, 30_000)}\n\`\`\`\nProblems:\n${d || 'none'}\n${res}`;
  };
  const ACTIONS: Record<string, string> = {
    explain: 'Explain this script step by step for a learner: what each part does, how it decides, and any pitfalls.',
    fix: 'Fix every problem and runtime error listed. Return the complete corrected script and list what you changed.',
    comment: 'Add clear comments to this script (keep the code identical otherwise). Return the complete script.',
    strategy: 'Turn this into a strategy: entries on its signals, an ATR stop and a 2R target with strategy.exit, commission_value=0.05. Return the complete script.',
    review: 'Review this script like a senior quant: look-ahead or repaint risks, conditional ta.* calls, overfitting (too many parameters, magic numbers), unrealistic fills, missing stops. Give concrete fixes.',
    optimise: 'Make this more robust (not more fitted): fewer parameters, a regime filter, volatility-scaled stops, and say how to validate it with the Tester checks. Return the improved script.',
    tojs: 'Convert this script to language A (JavaScript with the Pine-style API). Return the complete script.',
    totms: 'Convert this script to language B (TMScript). Return the complete script.',
  };
  async function ask(prompt: string, show = prompt) {
    const api = aiApi();
    if (!S.ai) {
      S.ai = true;
      save();
      drawHead();
    }
    if (!api) {
      chat.push({ who: 'sys', text: 'Kumo AI runs in the TradeMax desktop app (it is not available in a plain browser preview).' });
      drawAi();
      return;
    }
    if (aiBusy) return;
    aiBusy = true;
    chat.push({ who: 'you', text: show });
    drawAi();
    try {
      const st = await api.status().catch(() => undefined);
      if (st && st.hasKey === false) {
        chat.push({ who: 'sys', text: 'Add your NVIDIA API key first (below, or in the Kumo AI panel).' });
        return;
      }
      const history = chat
        .filter((m) => m.who !== 'sys')
        .slice(-7, -1)
        .map((m) => `${m.who === 'you' ? 'User' : 'Kumo'}: ${m.text.slice(0, 3000)}`)
        .join('\n\n');
      const res = await api.forecast({ system: systemPrompt(cur().lang), user: `${context()}\n\n${history ? `Earlier in this conversation:\n${history}\n\n` : ''}Request: ${prompt}`, maxTokens: 4000 });
      if (res.error) chat.push({ who: 'sys', text: res.error });
      else {
        chat.push({ who: 'kumo', text: res.text ?? '' });
        aiStatus = res.model ? `model ${res.model}` : '';
      }
    } catch (e) {
      chat.push({ who: 'sys', text: (e as Error).message });
    } finally {
      aiBusy = false;
      drawAi();
    }
  }
  const codeBlocks = (text: string) => [...text.matchAll(/```(\w+)?[^\n]*\n([\s\S]*?)```/g)].map((m) => ({ tag: (m[1] ?? '').toLowerCase(), code: m[2].replace(/\n$/, '') }));
  const tagLang = (tag: string, fallback: Lang): Lang => (/^(js|javascript|ts|typescript)$/.test(tag) ? 'js' : /^pine/.test(tag) ? 'pine' : /^(tms|tmscript)$/.test(tag) ? 'tms' : fallback);
  const mdLite = (t: string) =>
    esc(t)
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/\n/g, '<br>');
  const allBlocks = () => chat.filter((m) => m.who === 'kumo').flatMap((m) => codeBlocks(m.text));
  function drawAi() {
    if (!S.ai) return;
    const has = !!aiApi();
    let block = 0;
    const msgs = chat
      .map((m) => {
        if (m.who !== 'kumo') return `<div class="ai-m ai-${m.who}">${mdLite(m.text)}</div>`;
        const parts = m.text.split(/```\w*[^\n]*\n[\s\S]*?```/g);
        const blocks = codeBlocks(m.text);
        return `<div class="ai-m ai-kumo">${parts
          .map((p, k) => {
            let html = mdLite(p.trim());
            const b = blocks[k];
            if (b) {
              const L = tagLang(b.tag, cur().lang);
              let ne: Diag[] = [];
              try {
                ne = compileSource(L, b.code).diags.filter((x) => x.severity === 'error');
              } catch {
                ne = [{ line: 1, severity: 'error', msg: 'does not compile' }];
              }
              const id = block++;
              html += `<div class="ai-code"><div class="ai-code-h">${LANG_NAME[L]} · ${ne.length ? `<span class="neg">${ne.length} compile error${ne.length > 1 ? 's' : ''}: ${esc(ne[0].msg)} (line ${ne[0].line})</span>` : '<span class="pos">✓ compiles</span>'}</div><pre>${esc(b.code)}</pre><div class="ide-row"><button data-ai-use="replace" data-b="${id}">Replace editor</button><button data-ai-use="insert" data-b="${id}">Insert at cursor</button><button data-ai-use="new" data-b="${id}">New script</button>${ne.length ? `<button data-ai-use="fix" data-b="${id}">Ask Kumo to fix</button>` : ''}</div></div>`;
            }
            return html;
          })
          .join('')}</div>`;
      })
      .join('');
    const conv = cur().lang === 'js' ? ['totms', '→ TMScript'] : ['tojs', '→ JavaScript'];
    aiBox.innerHTML = `<div class="ai-head"><b>✨ Kumo AI</b><span class="ide-m">${esc(aiStatus)}</span><span style="flex:1"></span><button data-a="aiClear" title="Clear the conversation">🧹</button><button data-a="ai" title="Hide">✕</button></div>
      <div class="ai-acts">${[
        ['explain', 'Explain'],
        ['fix', 'Fix problems'],
        ['comment', 'Add comments'],
        ['review', 'Review'],
        ['strategy', 'Make strategy'],
        ['optimise', 'Make robust'],
        conv,
      ]
        .map(([k, l]) => `<button data-ai="${k}">${l}</button>`)
        .join('')}<button data-ai="sel" title="Explain the selected code">Explain selection</button></div>
      <div class="ai-log">${msgs || `<div class="ai-m ai-sys">${has ? 'Ask for a script in plain words (“RSI divergence with alerts”, “breakout strategy with an ATR stop”), or use the buttons. Kumo sees your code, its problems and the last results. Code it writes is compiled here before you use it.' : 'Kumo AI is available in the TradeMax desktop app.'}</div>`}${aiBusy ? '<div class="ai-m ai-sys">Kumo is thinking…</div>' : ''}</div>
      <div class="ai-in"><textarea data-i="aiQ" rows="3" placeholder="Describe what to build or ask anything… (Ctrl+Enter to send)"></textarea><button data-a="aiSend" class="ide-go" ${aiBusy ? 'disabled' : ''}>Send</button></div>
      <details class="ai-key"><summary>NVIDIA API key</summary><p class="ide-m">Kumo uses the key set in the Kumo AI panel. You can also paste it here; the desktop app stores it encrypted.</p><div class="ide-row"><input type="password" class="ide-q" data-i="aiKey" placeholder="nvapi-…" style="flex:1"><button data-a="aiKeySave">Save key</button></div></details>`;
    const log = aiBox.querySelector('.ai-log');
    if (log) log.scrollTop = log.scrollHeight;
  }

  // ── Scanner ──
  async function scan() {
    const syms = S.scanSyms
      .split(/[,\s]+/)
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 30);
    if (!syms.length) {
      scanStatus = 'Add symbols first (or press “Top 10 of the feed”).';
      drawPanel();
      return;
    }
    scanAbort?.abort();
    const ac = new AbortController();
    scanAbort = ac;
    const tf = chartTf();
    const kind = kindNow();
    const sets: Array<{ symbol: string; bars: IdeBars }> = [];
    const failed: string[] = [];
    try {
      for (const [k, sym] of syms.entries()) {
        scanStatus = `Loading ${sym} (${k + 1} / ${syms.length})…`;
        drawPanel();
        try {
          const now = Date.now();
          const rb = await loadRange(kind, sym, tf, now - tf * (S.scanBars + 5), now, ac.signal);
          const bs = rb.bars.slice(-S.scanBars);
          if (bs.length > 20) sets.push({ symbol: sym, bars: { time: bs.map((x) => x.t), open: bs.map((x) => x.o), high: bs.map((x) => x.h), low: bs.map((x) => x.l), close: bs.map((x) => x.c), volume: bs.map((x) => x.v) } });
          else failed.push(sym);
        } catch (e) {
          if (ac.signal.aborted) throw e;
          failed.push(sym);
        }
      }
      scanStatus = `Running the script on ${sets.length} symbols…`;
      drawPanel();
      const s = cur();
      const reply = await client.run({ op: 'scan', lang: s.lang, src: s.code, sets, opts: { inputs: s.inputs, tfMs: tf } }, 60_000);
      if (reply.compile?.diags.some((d) => d.severity === 'error')) {
        scanStatus = 'The script has compile errors — see Problems.';
        last.diags = reply.compile.diags;
      } else {
        scanRows = reply.scan ?? [];
        scanStatus = `${scanRows.length} symbols · ${tfLabel(tf)} · ${S.scanBars} bars · ${new Date().toLocaleTimeString()}${failed.length ? ` · no data: ${failed.join(', ')}` : ''}`;
      }
    } catch (e) {
      scanStatus = ac.signal.aborted ? 'Stopped.' : `Scan failed: ${(e as Error).message}`;
    } finally {
      if (scanAbort === ac) scanAbort = undefined;
      drawPanel();
    }
  }

  // ── Debugger jumps ──
  function doJump(jump: string) {
    const r = last.res!;
    const dbg = r.debug!;
    const n = last.bars!.close.length;
    const i = dbgBar;
    let target = -1;
    const after = (arr: number[]) => arr.filter((x) => x > i).sort((a, b) => a - b)[0] ?? -1;
    const s = cur();
    if (jump === 'bp' || jump === '-bp') {
      if (!s.bps.length) {
        toast('No breakpoints: click a line number in the editor first.');
        return;
      }
      const all = [...new Set(s.bps.flatMap((l) => dbg.hitBars[l] ?? []))].sort((a, b) => a - b);
      target = jump === 'bp' ? (all.find((x) => x > i) ?? -1) : ([...all].reverse().find((x) => x < i) ?? -1);
    } else if (jump === 'trade') target = after(r.trades.flatMap((t) => [t.entryI, t.exitI]));
    else if (jump === 'alert') target = after(r.alerts.map((a) => a.i));
    else if (jump === 'log') target = after(r.logs.map((l) => l.i));
    else if (jump === 'change') {
      const a = dbg.watches[dbgWatch];
      if (a)
        for (let k = i + 1; k < n; k++)
          if (a[k] !== a[k - 1]) {
            target = k;
            break;
          }
    } else if (jump === 'cond') {
      const src = view.querySelector<HTMLInputElement>('[data-i="cond"]')?.value ?? '';
      const f = condFn(src);
      const msg = view.querySelector<HTMLElement>('[data-i="condMsg"]');
      if (typeof f === 'string') {
        if (msg) msg.textContent = `✕ ${f}`;
        return;
      }
      const b = last.bars!;
      for (let k = i + 1; k < n && target < 0; k++) {
        const env = (nm: string): number => {
          const w = dbg.watches[nm];
          if (w) {
            const x = w[k];
            return typeof x === 'number' ? x : typeof x === 'boolean' ? +x : NaN;
          }
          switch (nm) {
            case 'open':
              return b.open[k];
            case 'high':
              return b.high[k];
            case 'low':
              return b.low[k];
            case 'close':
              return b.close[k];
            case 'volume':
              return b.volume[k];
            case 'bar_index':
              return k;
            case 'position':
              return dbg.posSize[k];
          }
          const p = r.plots.find((x) => x.title === nm);
          return p ? p.values[k] : NaN;
        };
        if (f(env)) target = k;
      }
      if (target < 0) {
        if (msg) msg.textContent = 'not found after this bar';
        return;
      }
    }
    if (target >= 0) {
      dbgBar = target;
      app.dirty = true;
      drawPanel();
    } else toast('Nothing further after this bar.');
  }
  const showDiff = (a: string, b: string, title: string) => {
    const d = lineDiff(a, b);
    const add = d.filter((x) => x[0] === '+').length;
    const rem = d.filter((x) => x[0] === '-').length;
    S.panel = 'compiled';
    drawHead();
    pBody.innerHTML = `<div class="ide-row"><b>Compare: ${esc(title)}</b><span class="pos">+${add}</span><span class="neg">−${rem}</span><span style="flex:1"></span><button data-a="diffClose">Close</button></div><pre class="ide-code ide-diff">${d.map(([k, l]) => `<div class="df-${k === '+' ? 'add' : k === '-' ? 'rem' : 'eq'}">${k} ${esc(l)}</div>`).join('')}</pre>`;
  };

  // ── Events ──
  view.addEventListener('click', (e) => {
    const t = e.target as HTMLElement;
    const el = (sel: string) => t.closest<HTMLElement>(sel);
    const s = cur();
    const a = el('[data-a]')?.dataset.a;
    if (a) {
      switch (a) {
        case 'save':
          return saveVersion();
        case 'saveNote':
          return saveVersion(view.querySelector<HTMLInputElement>('[data-i="vnote"]')?.value.trim() ?? '');
        case 'import':
          return $<HTMLInputElement>('[data-i="file"]').click();
        case 'export': {
          const blob = new Blob([s.code], { type: 'text/plain' });
          const link = document.createElement('a');
          link.href = URL.createObjectURL(blob);
          link.download = `${s.name.replace(/[^\w\- ]+/g, '_')}.${LANG_EXT[s.lang]}`;
          link.click();
          setTimeout(() => URL.revokeObjectURL(link.href), 2000);
          return;
        }
        case 'run':
          return void run('run');
        case 'debug':
          return void run('debug');
        case 'test':
          return void run('test');
        case 'stop':
          client.stop();
          return;
        case 'chart':
          return toggleChart();
        case 'alerts':
          s.alerts = !s.alerts;
          if (s.alerts && 'Notification' in window && Notification.permission === 'default') void Notification.requestPermission();
          if (s.alerts && !S.onChart.includes(s.id)) toggleChart(s.id);
          save();
          toast(s.alerts ? 'Alerts on: you are notified when this script fires on the live bar (it stays on the chart).' : 'Alerts off.');
          return drawHead();
        case 'find':
          return editor.toggleFind(true);
        case 'ai':
          S.ai = !S.ai;
          save();
          drawHead();
          return drawAi();
        case 'close':
          view.hidden = true;
          syncRibbon();
          app.dirty = true;
          return;
        case 'lessonClose':
          S.lesson = undefined;
          return drawSide();
        case 'lessonLoad': {
          const l = lessonById(S.lesson);
          if (l) editor.replaceAll(l.code);
          return;
        }
        case 'lessonCheck':
          return void run('run').then(drawSide);
        case 'cheat':
          showCheat = !showCheat;
          return drawSide();
        case 'refInsert':
          if (refSel) editor.insert(refSel.ex ?? refSel.name);
          return;
        case 'resetInputs':
          s.inputs = {};
          s.updated = Date.now();
          save();
          return void run('run');
        case 'scanTop':
          void fetchSymbols(kindNow())
            .then((l) => {
              S.scanSyms = l.symbols
                .slice(0, 10)
                .map((x) => x.symbol)
                .join(', ');
              save();
              drawPanel();
            })
            .catch((err) => {
              scanStatus = `Symbol list unavailable: ${(err as Error).message}`;
              drawPanel();
            });
          return;
        case 'scan':
          return void scan();
        case 'scanStop':
          scanAbort?.abort();
          return;
        case 'convert':
          if (last.converted) newScript(`${s.name} (TMScript)`, 'tms', last.converted);
          return;
        case 'aiClear':
          chat.length = 0;
          return drawAi();
        case 'aiSend': {
          const q = view.querySelector<HTMLTextAreaElement>('[data-i="aiQ"]')?.value.trim();
          if (q) void ask(q);
          return;
        }
        case 'aiKeySave': {
          const k = view.querySelector<HTMLInputElement>('[data-i="aiKey"]')?.value.trim();
          const api = aiApi();
          if (k && api)
            void api
              .setKey(k)
              .then(() => toast('Key saved.'))
              .catch((err) => toast(`Key not saved: ${(err as Error).message}`));
          return;
        }
        case 'diffClose':
          return drawPanel();
      }
      return;
    }
    const side = el('[data-side]')?.dataset.side as Side | undefined;
    if (side) {
      S.side = side;
      save();
      return drawSide();
    }
    const panel = el('[data-panel]')?.dataset.panel as Panel | undefined;
    if (panel) {
      S.panel = panel;
      save();
      app.dirty = true;
      return drawPanel();
    }
    const dup = el('[data-dup]')?.dataset.dup;
    if (dup) {
      const src = S.scripts.find((x) => x.id === dup);
      if (src) newScript(`${src.name} copy`, src.lang, src.code);
      return;
    }
    const del = el('[data-del]')?.dataset.del;
    if (del) {
      const x = S.scripts.find((y) => y.id === del);
      if (x && confirm(`Delete the script “${x.name}” and its ${x.versions.length} saved versions? This cannot be undone (export it first to keep a copy).`)) {
        S.scripts = S.scripts.filter((y) => y.id !== del);
        S.onChart = S.onChart.filter((y) => y !== del);
        onChart.delete(del);
        if (!S.scripts.length) S.scripts.push(blank('Untitled', 'tms', TEMPLATES[0].code));
        if (S.openId === del) openScript(S.scripts[0].id);
        save();
        drawSide();
        app.dirty = true;
      }
      return;
    }
    const open = el('[data-open]');
    if (open) return openScript(open.dataset.open!);
    const vrest = el('[data-vrest]')?.dataset.vrest;
    if (vrest !== undefined) {
      const v = s.versions[+vrest];
      if (v) {
        saveVersion('Before restoring an older version');
        editor.replaceAll(v.code);
        toast(`Restored the version of ${new Date(v.at).toLocaleString()}`);
      }
      return;
    }
    const vdiff = el('[data-vdiff]')?.dataset.vdiff;
    if (vdiff !== undefined) {
      const v = s.versions[+vdiff];
      if (v) showDiff(v.code, s.code, `${new Date(v.at).toLocaleString()} → editor`);
      return;
    }
    const lesson = el('[data-lesson]')?.dataset.lesson;
    if (lesson) {
      const l = lessonById(lesson);
      if (l) startLesson(l);
      return;
    }
    const tour = el('[data-tour]')?.dataset.tour;
    if (tour) {
      const tt = TOURS.find((x) => x.id === tour);
      if (tt) {
        view.hidden = true;
        syncRibbon();
        runTour(tt, () => {
          openView();
          drawSide();
        });
      }
      return;
    }
    const ref = el('[data-ref]')?.dataset.ref;
    if (ref) {
      refSel = API.find((x) => x.name === ref);
      return drawSide();
    }
    const go = el('[data-goto]');
    if (go) return editor.goto(Number(go.dataset.goto), Number(go.dataset.col ?? 1));
    const bar = el('[data-bar]')?.dataset.bar;
    if (bar !== undefined && Number(bar) >= 0) {
      dbgBar = Number(bar);
      if (last.res?.debug) S.panel = 'debugger';
      else toast('Run 🐞 Debug to inspect this bar in the debugger.');
      app.dirty = true;
      return drawPanel();
    }
    const cf = el('[data-cf]')?.dataset.cf;
    if (cf) {
      consoleFilter = cf;
      return drawPanel();
    }
    const step = el('[data-step]')?.dataset.step;
    if (step && last.bars) {
      const n = last.bars.close.length;
      dbgBar = step === 'first' ? 0 : step === 'last' ? n - 1 : Math.max(0, Math.min(n - 1, dbgBar + Number(step)));
      app.dirty = true;
      return drawPanel();
    }
    const watch = el('[data-watch]')?.dataset.watch;
    if (watch) {
      dbgWatch = watch;
      return drawPanel();
    }
    const jump = el('[data-jump]')?.dataset.jump;
    if (jump && last.res?.debug && last.bars) return doJump(jump);
    const aiAct = el('[data-ai]')?.dataset.ai;
    if (aiAct) {
      if (aiAct === 'sel') {
        const sel = editor.selectedText();
        void ask(sel ? `Explain this part of the script:\n\`\`\`\n${sel}\n\`\`\`` : ACTIONS.explain, sel ? 'Explain the selected code' : 'Explain');
      } else void ask(ACTIONS[aiAct], (el('[data-ai]')?.textContent ?? aiAct).trim());
      return;
    }
    const use = el('[data-ai-use]');
    if (use) {
      const b = allBlocks()[Number(use.dataset.b)];
      if (!b) return;
      const L = tagLang(b.tag, s.lang);
      const how = use.dataset.aiUse;
      if (how === 'replace') {
        saveVersion('Before Kumo AI change');
        if (L !== s.lang) {
          s.lang = L;
          editor.setLang(L);
        }
        editor.replaceAll(b.code);
        drawHead();
      } else if (how === 'insert') editor.insert(b.code);
      else if (how === 'new') newScript(`Kumo · ${/(?:indicator|strategy)\(\s*["']([^"']+)/.exec(b.code)?.[1] ?? 'script'}`, L, b.code);
      else if (how === 'fix') {
        const c = compileSource(L, b.code);
        void ask(
          `Your code does not compile:\n${c.diags
            .filter((d) => d.severity === 'error')
            .map((d) => `line ${d.line}: ${d.msg}`)
            .join('\n')}\nFix it and return the complete script.\n\`\`\`\n${b.code}\n\`\`\``,
          'Fix the compile errors in your code',
        );
      }
    }
  });
  const keepFocus = (sel: string, host: HTMLElement) => {
    const q = host.querySelector<HTMLInputElement>(sel);
    q?.focus();
    q?.setSelectionRange(q.value.length, q.value.length);
  };
  view.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement;
    const i = t.dataset.i;
    if (i === 'scriptQ') {
      scriptQ = t.value;
      drawSide();
      keepFocus('[data-i="scriptQ"]', sideBody);
    } else if (i === 'refQ') {
      refQ = t.value;
      drawSide();
      keepFocus('[data-i="refQ"]', sideBody);
    } else if (i === 'consoleQ') {
      consoleQ = t.value;
      drawPanel();
      keepFocus('[data-i="consoleQ"]', pBody);
    } else if (i === 'dbgBar') {
      dbgBar = Number(t.value);
      app.dirty = true;
      drawPanel();
      pBody.querySelector<HTMLInputElement>('[data-i="dbgBar"]')?.focus();
    } else if (i === 'scanSyms') {
      S.scanSyms = t.value;
      saveSoon();
    }
  });
  view.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement;
    const s = cur();
    const i = t.dataset.i;
    if (i === 'name') {
      s.name = t.value.trim() || 'Untitled';
      save();
      drawSide();
    } else if (i === 'lang') {
      s.lang = t.value as Lang;
      editor.setLang(s.lang);
      save();
      lint();
      drawAi();
    } else if (i === 'new') {
      const tp = TEMPLATES.find((x) => x.id === t.value);
      t.value = '';
      if (tp) newScript(tp.name, tp.lang, tp.code);
    } else if (i === 'dock') {
      S.dock = t.value as Store['dock'];
      save();
      place();
      drawHead();
    } else if (i === 'scanBars') {
      S.scanBars = Number(t.value);
      save();
    } else if (i === 'file') {
      const f = t.files?.[0];
      if (f)
        void f.text().then((code) => {
          newScript(f.name.replace(/\.[^.]+$/, ''), guessLang(f.name, code), code);
          toast(`Imported ${f.name}`);
        });
      t.value = '';
    } else if (t.dataset.input) {
      const d = last.res?.inputs.find((x) => x.id === t.dataset.input);
      if (!d) return;
      s.inputs[d.id] = d.type === 'bool' ? t.checked : d.type === 'int' || d.type === 'float' ? Number(t.value) : t.value;
      s.updated = Date.now();
      save();
      void run('run');
    }
  });
  view.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement;
    if (t.dataset.i === 'aiQ' && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      const q = (t as HTMLTextAreaElement).value.trim();
      if (q) void ask(q);
      return;
    }
    if (t.dataset.i === 'cond' && e.key === 'Enter') {
      e.preventDefault();
      if (last.res?.debug && last.bars) doJump('cond');
      return;
    }
    if (S.panel === 'debugger' && last.bars && t.tagName !== 'TEXTAREA' && !(t.tagName === 'INPUT' && t.dataset.i !== 'dbgBar') && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      dbgBar = Math.max(0, Math.min(last.bars.close.length - 1, dbgBar + (e.key === 'ArrowRight' ? 1 : -1)));
      app.dirty = true;
      drawPanel();
    }
  });

  // ── Placement ──
  function place() {
    const rb = document.getElementById('ribbon')?.getBoundingClientRect();
    const top = Math.max(0, rb ? rb.bottom : 0);
    view.style.top = `${S.dock === 'bottom' ? Math.max(top, Math.round(innerHeight * 0.42)) : top}px`;
    view.style.left = `${S.dock === 'right' ? Math.round(innerWidth * 0.4) : 0}px`;
  }
  addEventListener('resize', () => !view.hidden && place());
  function openView() {
    place();
    view.hidden = false;
    lint();
    drawAll();
    syncRibbon();
    setTimeout(() => editor.focus(), 50);
  }

  // ── Styles ──
  if (!document.getElementById('ide-style')) {
    const st = document.createElement('style');
    st.id = 'ide-style';
    st.textContent = `${EDITOR_CSS}
${TOUR_CSS}
#ideView{position:fixed;right:0;bottom:0;z-index:9001;background:var(--bg,#0d1117);color:var(--text,#e6edf3);display:flex;flex-direction:column;border-left:1px solid var(--border,#30363d);border-top:1px solid var(--border,#30363d);font:12px Inter,system-ui,sans-serif;box-shadow:-8px 0 30px #0007}
#ideView[hidden]{display:none}
.ide-head{display:flex;align-items:center;gap:5px;padding:6px 10px;background:var(--panel,#161b22);border-bottom:1px solid var(--border,#30363d);flex-wrap:wrap}
.ide-head button,.ide-head select,.ide-row button,.ai-acts button,.ide-dbg-bar button,.ide-li-a button,.ide-seg button{background:transparent;border:1px solid var(--border,#30363d);color:inherit;border-radius:5px;padding:3px 8px;cursor:pointer;font-size:12px}
.ide-head select{background:var(--bg,#0d1117)}
.ide-head button:hover,.ide-row button:hover,.ai-acts button:hover,.ide-dbg-bar button:hover{border-color:var(--accent,#f2b705)}
.ide-logo{font-size:14px;margin-right:4px}.ide-name{width:170px;font-weight:600;background:var(--bg,#0d1117);border:1px solid var(--border,#30363d);color:inherit;border-radius:5px;padding:3px 6px}.ide-sep{width:1px;height:20px;background:var(--border,#30363d);margin:0 3px}
.ide-go{background:var(--accent,#f2b705)!important;color:#1a1205!important;border:0!important;font-weight:700}.ide-on{outline:1px solid var(--accent,#f2b705);color:var(--accent,#f2b705)!important}
.ide-main{flex:1;display:flex;min-height:0}
.ide-side{width:265px;flex:none;display:flex;flex-direction:column;border-right:1px solid var(--border,#30363d);min-height:0}
#ideView[data-dock="right"] .ide-side{width:225px}
.ide-stabs,.ide-ptabs{display:flex;border-bottom:1px solid var(--border,#30363d);background:var(--panel,#161b22);overflow-x:auto}
.ide-stabs button,.ide-ptabs button{flex:1;background:transparent;border:0;border-bottom:2px solid transparent;color:var(--muted,#8b949e);padding:6px 4px;cursor:pointer;font-size:12px;white-space:nowrap}
.ide-ptabs button{flex:none;padding:5px 11px}.ide-stabs .ide-on,.ide-ptabs .ide-on{outline:0;color:var(--text,#e6edf3)!important;border-bottom-color:var(--accent,#f2b705)}
.ide-ptabs i{font-style:normal;margin-left:4px;font-size:10px;color:var(--muted,#8b949e)}.ide-ptabs i.b-err{color:#ff6b6b}.ide-ptabs i.b-warn{color:#f2b705}
.ide-sbody{flex:1;overflow:auto;padding:8px;display:flex;flex-direction:column;gap:6px}.ide-sbody h4{margin:8px 0 2px;font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted,#8b949e)}
.ide-q{background:var(--bg,#0d1117);border:1px solid var(--border,#30363d);color:inherit;border-radius:5px;padding:4px 7px}
.ide-list{display:flex;flex-direction:column;gap:2px}.ide-li{position:relative;padding:5px 7px;border-radius:5px;cursor:pointer;display:flex;flex-direction:column}.ide-li:hover{background:rgba(255,255,255,.04)}.ide-li small{color:var(--muted,#8b949e)}
.ide-sel{background:rgba(242,183,5,.12)!important}.ide-li-a{position:absolute;right:4px;top:4px;display:none;gap:2px}.ide-li:hover .ide-li-a{display:flex}.ide-li-a button{padding:0 5px;background:var(--bg,#0d1117)}
.ide-center{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0}.ide-edhost{flex:1.25;display:flex;min-height:140px}
.ide-pbody{flex:1;overflow:auto;padding:8px 10px;min-height:120px}
.ide-status{display:flex;gap:14px;padding:3px 10px;background:var(--panel,#161b22);border-top:1px solid var(--border,#30363d);color:var(--muted,#8b949e);font-size:11px;white-space:nowrap;overflow:hidden}.ide-status .st-r{margin-left:auto}.st-err{color:#ff6b6b}.st-run{color:var(--accent,#f2b705)}
.ide-ai{width:340px;flex:none;border-left:1px solid var(--border,#30363d);display:flex;flex-direction:column;min-height:0}.ide-ai[hidden]{display:none}
#ideView[data-dock="right"] .ide-ai{width:290px}
.ai-head{display:flex;gap:6px;align-items:center;padding:6px 8px;border-bottom:1px solid var(--border,#30363d)}.ai-head button{background:transparent;border:0;color:inherit;cursor:pointer}
.ai-acts{display:flex;flex-wrap:wrap;gap:4px;padding:6px 8px;border-bottom:1px solid var(--border,#30363d)}.ai-acts button{padding:2px 7px;font-size:11px}
.ai-log{flex:1;overflow:auto;padding:8px;display:flex;flex-direction:column;gap:8px}.ai-m{padding:7px 9px;border-radius:8px;line-height:1.45;overflow-wrap:anywhere}.ai-you{background:#1f2a3a;align-self:flex-end;max-width:90%}.ai-kumo{background:var(--panel,#161b22);border:1px solid var(--border,#30363d)}.ai-sys{color:var(--muted,#8b949e);font-size:11px}
.ai-code{margin:6px 0;border:1px solid var(--border,#30363d);border-radius:6px;overflow:hidden}.ai-code-h{padding:3px 7px;background:#0b0e13;font-size:11px}.ai-code pre{margin:0;padding:6px 8px;max-height:240px;overflow:auto;background:#0f1218;font:11.5px/1.45 Consolas,monospace;white-space:pre}.ai-code .ide-row{padding:4px 6px}
.ai-in{display:flex;gap:6px;padding:6px 8px;border-top:1px solid var(--border,#30363d)}.ai-in textarea{flex:1;background:var(--bg,#0d1117);border:1px solid var(--border,#30363d);color:inherit;border-radius:6px;padding:5px;resize:vertical;font:inherit}
.ai-key{padding:4px 8px 8px;font-size:11px}
.ide-row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}.ide-m{color:var(--muted,#8b949e);font-size:11px}.ide-ok{color:#26a69a}.ide-warn{color:#f2b705}.ide-bad{color:#ef5350}
.pos{color:#26a69a}.neg{color:#ef5350}.ide-click{cursor:pointer}.ide-click:hover{filter:brightness(1.3)}a.ide-click{color:#82aaff}
.ide-t{border-collapse:collapse;width:100%}.ide-t td,.ide-t th{border-bottom:1px solid var(--border,#30363d);padding:3px 6px;text-align:left;font-variant-numeric:tabular-nums;white-space:nowrap}.ide-t th{color:var(--muted,#8b949e);font-weight:500;position:sticky;top:0;background:var(--bg,#0d1117)}
.ide-tw{max-height:300px;overflow:auto}.ide-con{font:11.5px/1.5 Consolas,monospace}.ide-cl{padding:1px 4px;border-bottom:1px solid rgba(255,255,255,.03)}.ide-cl span{color:var(--muted,#8b949e);margin-right:8px;display:inline-block;min-width:170px}
.ide-error{color:#ff8a80}.ide-alert{color:#ffb74d}
.ide-kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:6px;margin-bottom:8px}.ide-k{background:var(--panel,#161b22);border:1px solid var(--border,#30363d);border-radius:8px;padding:6px 9px}.ide-k small{display:block;color:var(--muted,#8b949e);font-size:10px;text-transform:uppercase}.ide-k b{font-size:15px}.ide-k b small{display:inline;font-size:11px;text-transform:none}
.ide-k.pos b{color:#26a69a}.ide-k.neg b{color:#ef5350}
.ide-grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px}.ide-eq{width:100%;height:auto;background:var(--panel,#161b22);border-radius:8px}.ide-ax{font-size:9px;fill:#8b949e}
.ide-dbg-bar{display:flex;gap:5px;align-items:center;flex-wrap:wrap;margin-bottom:6px}.ide-dbg-bar input[type=range]{width:200px}
.ide-dbg{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:12px}.ide-dbg h4{margin:4px 0}.ide-chg{color:#f2b705;font-weight:600}.ide-spark{width:100%;max-width:340px;height:auto;margin-top:6px}
.ide-sw{display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:5px}
.ide-inputs{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:8px;margin:8px 0}.ide-inputs label{display:flex;flex-direction:column;gap:3px;background:var(--panel,#161b22);border:1px solid var(--border,#30363d);border-radius:7px;padding:6px 8px}.ide-inputs small{color:var(--muted,#8b949e)}
.ide-code{background:#0f1218;border:1px solid var(--border,#30363d);border-radius:6px;padding:8px;font:11.5px/1.5 Consolas,monospace;overflow:auto;max-height:420px;white-space:pre}
.ide-diff div{white-space:pre}.df-add{background:rgba(38,166,154,.18)}.df-rem{background:rgba(239,83,80,.18)}
.ide-seg{display:inline-flex;border:1px solid var(--border,#30363d);border-radius:5px;overflow:hidden}.ide-seg button{border:0!important;border-radius:0!important}
.ide-chip{background:rgba(242,183,5,.15);border-radius:999px;padding:0 7px;margin-right:3px}
.ide-lesson{background:var(--panel,#161b22);border:1px solid var(--accent,#f2b705);border-radius:8px;padding:8px 10px;line-height:1.5}.ide-lesson pre{background:#0f1218;padding:6px;border-radius:5px;overflow:auto}.ide-lesson code,.ide-cheat code{background:#0f1218;padding:0 4px;border-radius:3px}.ide-lesson ul{padding-left:18px;margin:4px 0}
.ide-task{background:rgba(242,183,5,.08);border-radius:6px;padding:5px 8px;margin:6px 0}.ide-task p{margin:2px 0}
.ide-intro{background:var(--panel,#161b22);border-radius:8px;padding:8px 10px;line-height:1.45}.ide-intro p{margin:4px 0}.ide-prog{height:5px;background:#30363d;border-radius:3px;overflow:hidden}.ide-prog i{display:block;height:100%;background:var(--accent,#f2b705)}
.ide-cheat{border-collapse:collapse;font-size:11px}.ide-cheat td,.ide-cheat th{border-bottom:1px solid var(--border,#30363d);padding:3px 4px;vertical-align:top;text-align:left}
.ide-refs{display:flex;flex-wrap:wrap;gap:3px}.ide-refs button{background:transparent;border:1px solid var(--border,#30363d);color:inherit;border-radius:4px;padding:1px 6px;font:11px Consolas,monospace;cursor:pointer}
.ide-doc{background:var(--panel,#161b22);border:1px solid var(--border,#30363d);border-radius:8px;padding:7px 9px}.ide-doc code{color:#ffcb6b}.ide-doc pre{background:#0f1218;padding:5px;border-radius:4px;white-space:pre-wrap}
.ide-toasts{position:fixed;right:16px;bottom:16px;z-index:12001;display:flex;flex-direction:column;gap:6px}.ide-toasts div{background:#161b22;border:1px solid #f2b705;color:#e6edf3;border-radius:8px;padding:8px 12px;max-width:420px;box-shadow:0 8px 24px #0008;font:12px Inter,system-ui,sans-serif}
.ide-rib-on{outline:1px solid var(--accent,#f2b705)}`;
    document.head.append(st);
  }

  // ── Ribbon tab ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="ide"]');
  function syncRibbon() {
    document.getElementById('ideOpenBtn')?.classList.toggle('ide-rib-on', !view.hidden);
    document.getElementById('ideChartBtn')?.classList.toggle('ide-rib-on', S.onChart.includes(cur().id));
  }
  if (pane) {
    pane.innerHTML = `<div class="rgroup"><div class="rrow"><button class="rbig" id="ideOpenBtn" title="Open the IDE: editor, tester, debugger, console and Kumo AI"><span>⌨</span>Editor</button><button class="rbig" id="ideRunBtn" title="Run the open script on the chart's bars"><span>▶</span>Run</button><button class="rbig" id="ideChartBtn" title="Put the open script on the main chart (live)"><span>📈</span>On chart</button></div><div class="rcap">Script</div></div>
      <div class="rgroup"><div class="rrow"><button class="rbig" id="ideLearnBtn" title="16 interactive coding lessons with checked tasks"><span>🎓</span>Learn</button><button class="rbig" id="ideTourBtn" title="Animated quick tour of TradeMax (topic tours at its end)"><span>🧭</span>App tour</button><button class="rbig" id="ideRefBtn" title="Every built-in function with examples"><span>📖</span>Reference</button></div><div class="rcap">Tutorials</div></div>
      <div class="rgroup"><div class="rrow"><button class="rbig" id="ideAiBtn" title="Kumo AI coding assistant"><span>✨</span>Kumo AI</button></div><div class="rcap">Assistant</div></div>`;
    pane.querySelector('#ideOpenBtn')?.addEventListener('click', () => {
      if (view.hidden) openView();
      else {
        view.hidden = true;
        syncRibbon();
      }
    });
    pane.querySelector('#ideRunBtn')?.addEventListener('click', () => {
      if (view.hidden) openView();
      void run('run');
    });
    pane.querySelector('#ideChartBtn')?.addEventListener('click', () => toggleChart());
    const sideOpen = (k: Side) => () => {
      S.side = k;
      save();
      openView();
    };
    pane.querySelector('#ideLearnBtn')?.addEventListener('click', sideOpen('learn'));
    // App tour: the animated quick tour of the whole app; its last step links to the topic tours (IDE → App tour).
    const appTour = () => {
      if (!view.hidden) {
        view.hidden = true;
        syncRibbon();
      }
      runAppTour(undefined, { onMore: sideOpen('tour') });
    };
    pane.querySelector('#ideTourBtn')?.addEventListener('click', appTour);
    offerTourOnce(appTour);
    // Every ribbon tab gets its own generated tour (🧭 Tour this tab, beside the ribbon tabs).
    mountTabTours();
    // App tour lives on the Home tab (a Help group at its end), where new users look first.
    const tourBtn = pane.querySelector<HTMLElement>('#ideTourBtn');
    const home = document.querySelector<HTMLElement>('[data-rpane="home"]');
    if (tourBtn && home) {
      const g = document.createElement('div');
      g.className = 'rgroup';
      g.innerHTML = '<div class="rrow"></div><div class="rcap">Help</div>';
      g.firstElementChild?.append(tourBtn);
      home.append(g);
    }
    pane.querySelector('#ideRefBtn')?.addEventListener('click', sideOpen('ref'));
    pane.querySelector('#ideAiBtn')?.addEventListener('click', () => {
      S.ai = true;
      save();
      openView();
    });
  }

  // Initial state.
  const s0 = cur();
  editor.setValue(s0.code);
  editor.setLang(s0.lang);
  editor.setBreakpoints(s0.bps);
  syncRibbon();
  if (S.onChart.length) setTimeout(() => void refreshChart(true), 3000);
}
