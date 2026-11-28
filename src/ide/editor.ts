/**
 * Code editor for the IDE (no external dependency): a transparent <textarea> over a syntax-highlighted
 * <pre>, in one scroll box with a sticky gutter.
 *
 * Features: highlighting for TMScript / Pine / JavaScript, autocomplete (API, keywords, the script's own
 * names) with docs, signature help inside calls, hover docs, error / warning squiggles and gutter marks,
 * breakpoints (click a line number or F9), line hit counts (profiler), the debugger's "lines that ran on
 * this bar" trace, the current debug line, find / replace, auto-indent, bracket and quote closing,
 * Tab / Shift+Tab indent, Ctrl+/ comment, Ctrl+D duplicate, Alt+↑/↓ move line, Ctrl+Space suggest,
 * Ctrl+Enter run, Ctrl+S save, Ctrl+F find, F5 debug. Edits go through execCommand so Undo / Redo work.
 */
import { API, API_BY_NAME, type ApiDoc } from './api';
import type { Lang } from './runtime';
import type { Diag } from './tms';

const TMS_KW = new Set(['if', 'else', 'for', 'to', 'by', 'while', 'var', 'varip', 'and', 'or', 'not', 'true', 'false', 'na', 'break', 'continue', 'switch', 'int', 'float', 'bool', 'string', 'color', 'series', 'simple', 'const']);
const JS_KW = new Set(['const', 'let', 'var', 'if', 'else', 'for', 'while', 'do', 'return', 'function', 'true', 'false', 'null', 'undefined', 'new', 'of', 'in', 'break', 'continue', 'switch', 'case', 'default', 'typeof', 'NaN', 'Math']);
const NS = new Set(['ta', 'math', 'str', 'color', 'input', 'strategy', 'label', 'line', 'barstate', 'syminfo', 'timeframe', 'log', 'shape', 'location', 'size', 'extend', 'yloc', 'display', 'plot', 'hline']);
const VARS = new Set(['open', 'high', 'low', 'close', 'volume', 'delta', 'time', 'bar_index', 'last_bar_index', 'hl2', 'hlc3', 'ohlc4', 'hlcc4', 'hour', 'minute', 'dayofweek', 'dayofmonth', 'month', 'year']);

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function highlight(src: string, lang: Lang): string {
  const kw = lang === 'js' ? JS_KW : TMS_KW;
  const re = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|`(?:[^`\\]|\\.)*`?)|(#[0-9a-fA-F]{3,8}\b)|(\b\d+\.?\d*(?:[eE][+-]?\d+)?\b)|([A-Za-z_][A-Za-z0-9_]*)|(:=|=>|==|!=|<=|>=|&&|\|\||[+\-*/%<>=!?:])/g;
  let out = '';
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    out += esc(src.slice(last, m.index));
    last = re.lastIndex;
    const t = m[0];
    if (m[1]) out += `<span class="tk-c">${esc(t)}</span>`;
    else if (m[2]) out += `<span class="tk-s">${esc(t)}</span>`;
    else if (m[3]) out += `<span class="tk-n" style="text-decoration:underline ${esc(t)} 2px">${esc(t)}</span>`;
    else if (m[4]) out += `<span class="tk-n">${t}</span>`;
    else if (m[5]) {
      const next = src[re.lastIndex];
      const prev = src[m.index - 1];
      if (kw.has(t)) out += `<span class="tk-k">${t}</span>`;
      else if (prev !== '.' && NS.has(t) && next === '.') out += `<span class="tk-ns">${t}</span>`;
      else if (prev === '.' || next === '(') out += `<span class="tk-f">${t}</span>`;
      else if (VARS.has(t)) out += `<span class="tk-v">${t}</span>`;
      else out += t;
    } else out += `<span class="tk-o">${esc(t)}</span>`;
  }
  out += esc(src.slice(last));
  return out;
}

export interface EditorOpts {
  onChange?: (code: string) => void;
  onRun?: () => void;
  onDebug?: () => void;
  onSave?: () => void;
  onCursor?: (line: number, col: number) => void;
  onBreakpoints?: (lines: number[]) => void;
}
interface Suggestion {
  label: string;
  insert: string;
  detail: string;
  doc?: ApiDoc;
  kind: string;
}

export class CodeEditor {
  readonly el: HTMLDivElement;
  private ta: HTMLTextAreaElement;
  private pre: HTMLPreElement;
  private gutter: HTMLDivElement;
  private scroller: HTMLDivElement;
  private marks: HTMLDivElement;
  private pop: HTMLDivElement;
  private tip: HTMLDivElement;
  private sig: HTMLDivElement;
  private find: HTMLDivElement;
  private lang: Lang = 'tms';
  private diags: Diag[] = [];
  private hits: Record<number, number> = {};
  private trace = new Set<number>();
  private bps = new Set<number>();
  private debugLine = 0;
  private sugg: Suggestion[] = [];
  private sel = 0;
  private lh = 19;
  private cw = 7.8;
  private readonly pad = 8;

  constructor(
    host: HTMLElement,
    private o: EditorOpts = {},
  ) {
    this.el = document.createElement('div');
    this.el.className = 'ide-ed';
    this.el.innerHTML = `<div class="ide-ed-find" hidden><input data-f="q" placeholder="Find" spellcheck="false"><input data-f="r" placeholder="Replace" spellcheck="false"><button data-f="prev" title="Previous (Shift+Enter)">↑</button><button data-f="next" title="Next (Enter)">↓</button><button data-f="one">Replace</button><button data-f="all">All</button><label><input type="checkbox" data-f="case">Aa</label><span data-f="n"></span><button data-f="x" title="Close (Esc)">✕</button></div>
<div class="ide-ed-scroll"><div class="ide-ed-gutter"></div><div class="ide-ed-body"><div class="ide-ed-marks"></div><pre class="ide-ed-pre" aria-hidden="true"></pre><textarea class="ide-ed-ta" spellcheck="false" autocapitalize="off" autocomplete="off" wrap="off" aria-label="Script editor"></textarea></div></div>
<div class="ide-ed-pop" hidden></div><div class="ide-ed-tip" hidden></div><div class="ide-ed-sig" hidden></div>`;
    host.append(this.el);
    this.ta = this.el.querySelector('textarea')!;
    this.pre = this.el.querySelector('pre')!;
    this.gutter = this.el.querySelector('.ide-ed-gutter')!;
    this.scroller = this.el.querySelector('.ide-ed-scroll')!;
    this.marks = this.el.querySelector('.ide-ed-marks')!;
    this.pop = this.el.querySelector('.ide-ed-pop')!;
    this.tip = this.el.querySelector('.ide-ed-tip')!;
    this.sig = this.el.querySelector('.ide-ed-sig')!;
    this.find = this.el.querySelector('.ide-ed-find')!;
    this.measure();
    this.ta.addEventListener('input', () => {
      this.render();
      this.o.onChange?.(this.ta.value);
      this.suggest(false);
      this.signature();
    });
    this.ta.addEventListener('keydown', (e) => this.keys(e));
    const cursor = () => {
      const { line, col } = this.pos();
      this.o.onCursor?.(line, col);
      this.signature();
    };
    this.ta.addEventListener('keyup', cursor);
    this.ta.addEventListener('click', () => {
      cursor();
      this.closePop();
    });
    this.ta.addEventListener('blur', () => setTimeout(() => this.closePop(), 150));
    this.ta.addEventListener('mousemove', (e) => this.hover(e));
    this.ta.addEventListener('mouseleave', () => (this.tip.hidden = true));
    this.gutter.addEventListener('click', (e) => {
      const ln = Number((e.target as HTMLElement).closest<HTMLElement>('[data-ln]')?.dataset.ln);
      if (ln) this.toggleBp(ln);
    });
    this.pop.addEventListener('mousedown', (e) => {
      const k = Number((e.target as HTMLElement).closest<HTMLElement>('[data-k]')?.dataset.k);
      if (Number.isFinite(k)) {
        e.preventDefault();
        this.sel = k;
        this.accept();
      }
    });
    this.find.addEventListener('click', (e) => this.findAct((e.target as HTMLElement).dataset.f));
    this.find.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.toggleFind(false);
      if (e.key === 'Enter') this.findAct(e.shiftKey ? 'prev' : 'next');
    });
    this.find.addEventListener('input', () => this.findCount());
    new ResizeObserver(() => this.layout()).observe(this.el);
    this.render();
  }

  private measure() {
    const p = document.createElement('span');
    p.className = 'ide-ed-pre';
    p.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
    p.textContent = 'x'.repeat(100);
    this.el.append(p);
    const r = p.getBoundingClientRect();
    if (r.width) this.cw = r.width / 100;
    p.remove();
    this.lh = 19;
  }
  get value(): string {
    return this.ta.value;
  }
  setValue(v: string): void {
    this.ta.value = v;
    this.ta.setSelectionRange(0, 0);
    this.scroller.scrollTop = 0;
    this.render();
  }
  setLang(l: Lang): void {
    this.lang = l;
    this.render();
  }
  setDiags(d: Diag[]): void {
    this.diags = d;
    this.render();
  }
  /** Profiler: times each line ran (gutter heat). */
  setHits(h: Record<number, number>): void {
    this.hits = h;
    this.render();
  }
  /** Debugger: lines that ran on the selected bar, and the line to point at. */
  setTrace(lines: Iterable<number>, current = 0): void {
    this.trace = new Set(lines);
    this.debugLine = current;
    this.render();
    if (current) this.reveal(current);
  }
  get breakpoints(): number[] {
    return [...this.bps].sort((a, b) => a - b);
  }
  setBreakpoints(lines: number[]): void {
    this.bps = new Set(lines);
    this.render();
  }
  toggleBp(line: number): void {
    if (this.bps.has(line)) this.bps.delete(line);
    else this.bps.add(line);
    this.render();
    this.o.onBreakpoints?.(this.breakpoints);
  }
  focus(): void {
    this.ta.focus();
  }
  goto(line: number, col = 1): void {
    const lines = this.ta.value.split('\n');
    let off = 0;
    for (let k = 0; k < Math.min(line - 1, lines.length); k++) off += lines[k].length + 1;
    off += Math.max(0, col - 1);
    this.ta.focus();
    this.ta.setSelectionRange(off, off);
    this.reveal(line);
    this.o.onCursor?.(line, col);
  }
  private reveal(line: number) {
    const y = (line - 1) * this.lh;
    const s = this.scroller;
    if (y < s.scrollTop || y > s.scrollTop + s.clientHeight - this.lh * 2) s.scrollTop = Math.max(0, y - s.clientHeight / 3);
  }
  /** Replace the selection (keeps Undo working). */
  insert(text: string): void {
    this.ta.focus();
    if (!document.execCommand('insertText', false, text)) {
      const a = this.ta.selectionStart;
      this.ta.setRangeText(text, a, this.ta.selectionEnd, 'end');
      this.ta.dispatchEvent(new Event('input'));
    }
  }
  /** Replace the whole text as one undoable step. */
  replaceAll(text: string): void {
    this.ta.focus();
    this.ta.select();
    this.insert(text);
    this.ta.setSelectionRange(0, 0);
  }
  pos(): { line: number; col: number } {
    const before = this.ta.value.slice(0, this.ta.selectionStart);
    const line = before.split('\n').length;
    return { line, col: before.length - before.lastIndexOf('\n') };
  }
  selectedText(): string {
    return this.ta.value.slice(this.ta.selectionStart, this.ta.selectionEnd);
  }

  // ── Rendering ──
  private layout() {
    const lines = this.ta.value.split('\n');
    const maxLen = lines.reduce((m, l) => Math.max(m, l.length), 0);
    const h = Math.max(this.scroller.clientHeight - 2, lines.length * this.lh + this.pad * 2 + this.lh * 4);
    const w = Math.max(this.scroller.clientWidth - 60, maxLen * this.cw + 80);
    this.ta.style.height = this.pre.style.height = `${h}px`;
    this.ta.style.width = this.pre.style.width = `${w}px`;
    this.gutter.style.height = `${h}px`;
  }
  private render() {
    const src = this.ta.value;
    this.pre.innerHTML = `${highlight(src, this.lang)}\n`;
    const n = src.split('\n').length;
    const byLine = new Map<number, Diag['severity']>();
    for (const d of this.diags) {
      const cur = byLine.get(d.line);
      if (!cur || (d.severity === 'error' && cur !== 'error') || (d.severity === 'warning' && cur === 'info')) byLine.set(d.line, d.severity);
    }
    const maxHit = Math.max(1, ...Object.values(this.hits));
    let g = '';
    for (let k = 1; k <= n; k++) {
      const sev = byLine.get(k);
      const h = this.hits[k];
      const heat = h ? `background:linear-gradient(90deg,rgba(242,183,5,${(0.12 + (0.5 * h) / maxHit).toFixed(2)}) 0 4px,transparent 4px)` : '';
      g += `<div data-ln="${k}" class="${this.bps.has(k) ? 'bp ' : ''}${sev ? `g-${sev} ` : ''}${this.debugLine === k ? 'g-cur' : ''}" style="${heat}" title="${h ? `ran ${h.toLocaleString()}× · ` : ''}click: breakpoint">${k}</div>`;
    }
    this.gutter.innerHTML = g;
    // Squiggles, trace and debug line.
    let m = '';
    for (const d of this.diags) {
      if (d.line < 1 || d.line > n) continue;
      const text = src.split('\n')[d.line - 1] ?? '';
      const start = d.col ? d.col - 1 : text.length - text.trimStart().length;
      const word = d.col ? (/^[\w.]+|^./.exec(text.slice(start))?.[0].length ?? 1) : Math.max(1, text.trimEnd().length - start);
      m += `<div class="sq sq-${d.severity}" style="top:${this.pad + (d.line - 1) * this.lh + this.lh - 4}px;left:${this.pad + start * this.cw}px;width:${Math.max(6, word * this.cw)}px"></div>`;
    }
    for (const l of this.trace) m += `<div class="tr-line" style="top:${this.pad + (l - 1) * this.lh}px;height:${this.lh}px"></div>`;
    if (this.debugLine) m += `<div class="dbg-line" style="top:${this.pad + (this.debugLine - 1) * this.lh}px;height:${this.lh}px"></div>`;
    for (const l of this.bps) m += `<div class="bp-line" style="top:${this.pad + (l - 1) * this.lh}px;height:${this.lh}px"></div>`;
    this.marks.innerHTML = m;
    this.layout();
  }

  // ── Keys ──
  private lineBounds(): { start: number; end: number; text: string } {
    const v = this.ta.value;
    const a = this.ta.selectionStart;
    const start = v.lastIndexOf('\n', a - 1) + 1;
    let end = v.indexOf('\n', a);
    if (end < 0) end = v.length;
    return { start, end, text: v.slice(start, end) };
  }
  private selLines(): { from: number; to: number } {
    const v = this.ta.value;
    const from = v.lastIndexOf('\n', this.ta.selectionStart - 1) + 1;
    let to = v.indexOf('\n', Math.max(this.ta.selectionStart, this.ta.selectionEnd - 1));
    if (to < 0) to = v.length;
    return { from, to };
  }
  private editLines(fn: (lines: string[]) => string[]) {
    const { from, to } = this.selLines();
    const block = this.ta.value.slice(from, to);
    const next = fn(block.split('\n')).join('\n');
    this.ta.setSelectionRange(from, to);
    this.insert(next);
    this.ta.setSelectionRange(from, from + next.length);
  }
  private keys(e: KeyboardEvent) {
    const mod = e.ctrlKey || e.metaKey;
    if (!this.pop.hidden) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        this.sel = (this.sel + (e.key === 'ArrowDown' ? 1 : -1) + this.sugg.length) % this.sugg.length;
        this.drawPop();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        this.accept();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        this.closePop();
        return;
      }
    }
    if (mod && e.key === 'Enter') {
      e.preventDefault();
      this.o.onRun?.();
      return;
    }
    if (e.key === 'F5') {
      e.preventDefault();
      this.o.onDebug?.();
      return;
    }
    if (e.key === 'F9') {
      e.preventDefault();
      this.toggleBp(this.pos().line);
      return;
    }
    if (mod && (e.key === 's' || e.key === 'S')) {
      e.preventDefault();
      this.o.onSave?.();
      return;
    }
    if (mod && (e.key === 'f' || e.key === 'h')) {
      e.preventDefault();
      this.toggleFind(true);
      return;
    }
    if (mod && e.key === ' ') {
      e.preventDefault();
      this.suggest(true);
      return;
    }
    if (mod && e.key === '/') {
      e.preventDefault();
      this.editLines((ls) => {
        const all = ls.filter((l) => l.trim()).every((l) => /^\s*\/\//.test(l));
        return ls.map((l) => (!l.trim() ? l : all ? l.replace(/^(\s*)\/\/ ?/, '$1') : l.replace(/^(\s*)/, '$1// ')));
      });
      return;
    }
    if (mod && (e.key === 'd' || e.key === 'D')) {
      e.preventDefault();
      const { end, text } = this.lineBounds();
      this.ta.setSelectionRange(end, end);
      this.insert(`\n${text}`);
      return;
    }
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      const v = this.ta.value;
      const { from, to } = this.selLines();
      if (e.key === 'ArrowUp' && from === 0) return;
      if (e.key === 'ArrowDown' && to >= v.length) return;
      const block = v.slice(from, to);
      if (e.key === 'ArrowUp') {
        const ps = v.lastIndexOf('\n', from - 2) + 1;
        const prev = v.slice(ps, from - 1);
        this.ta.setSelectionRange(ps, to);
        this.insert(`${block}\n${prev}`);
        this.ta.setSelectionRange(ps, ps + block.length);
      } else {
        let ne = v.indexOf('\n', to + 1);
        if (ne < 0) ne = v.length;
        const next = v.slice(to + 1, ne);
        this.ta.setSelectionRange(from, ne);
        this.insert(`${next}\n${block}`);
        this.ta.setSelectionRange(from + next.length + 1, from + next.length + 1 + block.length);
      }
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      if (this.ta.selectionStart !== this.ta.selectionEnd || e.shiftKey) this.editLines((ls) => ls.map((l) => (e.shiftKey ? l.replace(/^ {1,4}/, '') : `    ${l}`)));
      else this.insert('    ');
      return;
    }
    if (e.key === 'Enter' && !mod) {
      e.preventDefault();
      const v = this.ta.value;
      const a = this.ta.selectionStart;
      const ls = v.lastIndexOf('\n', a - 1) + 1;
      const before = v.slice(ls, a);
      const ind = /^\s*/.exec(before)![0];
      const t = before.replace(/\/\/.*$/, '').trimEnd();
      let more = '';
      if (this.lang === 'js') {
        if (/[{([]$/.test(t)) more = '    ';
      } else if (/^\s*(if|else|for|while|switch)\b/.test(t) || /=>$/.test(t) || /^\s*\w+\s*\([^)]*\)\s*=>\s*$/.test(t)) more = '    ';
      const after = v[a];
      if (this.lang === 'js' && more && after && '})]'.includes(after)) {
        this.insert(`\n${ind}${more}\n${ind}`);
        const p = a + 1 + ind.length + more.length;
        this.ta.setSelectionRange(p, p);
      } else this.insert(`\n${ind}${more}`);
      return;
    }
    if (e.key === 'Backspace' && this.ta.selectionStart === this.ta.selectionEnd) {
      const v = this.ta.value;
      const a = this.ta.selectionStart;
      const ls = v.lastIndexOf('\n', a - 1) + 1;
      const before = v.slice(ls, a);
      if (before.length && /^ +$/.test(before) && before.length % 4 === 0) {
        e.preventDefault();
        this.ta.setSelectionRange(a - 4, a);
        this.insert('');
        return;
      }
      const pair: Record<string, string> = { '(': ')', '[': ']', '{': '}', '"': '"', "'": "'" };
      if (pair[v[a - 1]] && v[a] === pair[v[a - 1]]) {
        e.preventDefault();
        this.ta.setSelectionRange(a - 1, a + 1);
        this.insert('');
        return;
      }
    }
    const close: Record<string, string> = { '(': ')', '[': ']', '{': '}', '"': '"', "'": "'" };
    if (close[e.key] && !mod) {
      const v = this.ta.value;
      const a = this.ta.selectionStart;
      const selTxt = this.selectedText();
      if ((e.key === '"' || e.key === "'") && v[a] === e.key) {
        e.preventDefault();
        this.ta.setSelectionRange(a + 1, a + 1);
        return;
      }
      if (selTxt || !v[a] || /[\s)\]},]/.test(v[a])) {
        e.preventDefault();
        this.insert(`${e.key}${selTxt}${close[e.key]}`);
        const p = a + 1 + selTxt.length;
        this.ta.setSelectionRange(p, p);
      }
      return;
    }
    if ((e.key === ')' || e.key === ']' || e.key === '}') && this.ta.value[this.ta.selectionStart] === e.key) {
      e.preventDefault();
      const p = this.ta.selectionStart + 1;
      this.ta.setSelectionRange(p, p);
    }
  }

  // ── Autocomplete ──
  private wordBefore(): string {
    const v = this.ta.value;
    const a = this.ta.selectionStart;
    return /[A-Za-z_][\w.]*$/.exec(v.slice(Math.max(0, a - 60), a))?.[0] ?? '';
  }
  private docNames(): string[] {
    const set = new Set<string>();
    for (const m of this.ta.value.matchAll(/^\s*(?:var\s+|const\s+|let\s+|(?:float|int|bool|string|color)\s+)?([A-Za-z_]\w*)\s*(?:=|:=|\()/gm)) set.add(m[1]);
    for (const m of this.ta.value.matchAll(/\[([\w\s,]+)\]\s*=/g)) for (const n of m[1].split(',')) if (n.trim()) set.add(n.trim());
    return [...set];
  }
  private suggest(force: boolean) {
    const w = this.wordBefore();
    if (!force && w.length < 2 && !w.endsWith('.')) {
      this.closePop();
      return;
    }
    const low = w.toLowerCase();
    const kw = this.lang === 'js' ? JS_KW : TMS_KW;
    const out: Suggestion[] = [];
    const seen = new Set<string>();
    const add = (s: Suggestion) => {
      if (seen.has(s.label) || out.length > 60) return;
      seen.add(s.label);
      out.push(s);
    };
    const jsName = (a: ApiDoc) => (this.lang === 'js' && a.name === 'isna' ? 'isna' : a.name);
    for (const a of API) {
      const nm = jsName(a);
      if (nm.toLowerCase().startsWith(low) && nm !== w) add({ label: nm, insert: a.kind === 'fn' ? `${nm}(` : nm, detail: a.sig, doc: a, kind: a.kind });
    }
    if (!w.includes('.')) {
      for (const d of this.docNames()) if (d.toLowerCase().startsWith(low) && d !== w) add({ label: d, insert: d, detail: 'your variable / function', kind: 'var' });
      for (const k of kw) if (k.startsWith(low) && k !== w) add({ label: k, insert: k, detail: 'keyword', kind: 'kw' });
      if (low.length >= 2) for (const a of API) if (jsName(a).toLowerCase().includes(`.${low}`)) add({ label: jsName(a), insert: a.kind === 'fn' ? `${jsName(a)}(` : jsName(a), detail: a.sig, doc: a, kind: a.kind });
    }
    if (!out.length) {
      this.closePop();
      return;
    }
    this.sugg = out.slice(0, 40);
    this.sel = 0;
    this.drawPop();
  }
  private caretXY(): { x: number; y: number } {
    const { line, col } = this.pos();
    const r = this.scroller.getBoundingClientRect();
    const er = this.el.getBoundingClientRect();
    return { x: r.left - er.left + this.gutter.offsetWidth + this.pad + (col - 1) * this.cw - this.scroller.scrollLeft, y: r.top - er.top + this.pad + line * this.lh - this.scroller.scrollTop };
  }
  private drawPop() {
    const { x, y } = this.caretXY();
    const cur = this.sugg[this.sel];
    this.pop.innerHTML = `<div class="pl">${this.sugg.map((s, k) => `<div data-k="${k}" class="${k === this.sel ? 'on' : ''}"><i class="ki ki-${s.kind}">${s.kind === 'fn' ? 'ƒ' : s.kind === 'kw' ? 'k' : s.kind === 'const' ? 'c' : 'v'}</i><b>${esc(s.label)}</b><small>${esc(s.detail.length > 60 ? `${s.detail.slice(0, 58)}…` : s.detail)}</small></div>`).join('')}</div>${cur?.doc ? `<div class="pd"><code>${esc(cur.doc.sig)}</code><p>${esc(cur.doc.desc)}</p>${cur.doc.ex ? `<pre>${esc(cur.doc.ex)}</pre>` : ''}</div>` : ''}`;
    this.pop.style.left = `${Math.max(4, Math.min(x, this.el.clientWidth - 520))}px`;
    this.pop.style.top = `${y + 4}px`;
    this.pop.hidden = false;
    this.pop.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  }
  private closePop() {
    this.pop.hidden = true;
  }
  private accept() {
    const s = this.sugg[this.sel];
    if (!s) return;
    const w = this.wordBefore();
    const a = this.ta.selectionStart;
    this.ta.setSelectionRange(a - w.length, a);
    const after = this.ta.value[a];
    this.insert(after === '(' && s.insert.endsWith('(') ? s.insert.slice(0, -1) : s.insert);
    this.closePop();
    this.signature();
  }

  // ── Signature help and hover ──
  private signature() {
    const v = this.ta.value;
    const a = this.ta.selectionStart;
    let depth = 0;
    let commas = 0;
    for (let k = a - 1; k >= Math.max(0, a - 400); k--) {
      const c = v[k];
      if (c === '\n' && depth === 0 && k < a - 1 && !/[(,]\s*$/.test(v.slice(Math.max(0, k - 40), k))) break;
      if (c === ')' || c === ']') depth++;
      else if (c === '(' || c === '[') {
        if (depth === 0) {
          if (c === '[') break;
          const name = /[A-Za-z_][\w.]*$/.exec(v.slice(Math.max(0, k - 60), k))?.[0];
          const doc = name ? API_BY_NAME.get(name) : undefined;
          if (doc && doc.kind === 'fn') {
            const m = /\(([^)]*)\)/.exec(doc.sig);
            const params = m ? m[1].split(',').map((p) => p.trim()) : [];
            this.sig.innerHTML = `<code>${esc(doc.name)}(${params.map((p, i) => (i === commas ? `<b>${esc(p)}</b>` : esc(p))).join(', ')})${esc(doc.sig.slice(doc.sig.indexOf(')') + 1))}</code> <span>${esc(doc.desc)}</span>`;
            this.sig.hidden = false;
            return;
          }
          break;
        }
        depth--;
      } else if (c === ',' && depth === 0) commas++;
    }
    this.sig.hidden = true;
  }
  private hover(e: MouseEvent) {
    const r = this.ta.getBoundingClientRect();
    const line = Math.floor((e.clientY - r.top - this.pad) / this.lh) + 1;
    const col = Math.floor((e.clientX - r.left - this.pad) / this.cw);
    const text = this.ta.value.split('\n')[line - 1];
    if (text === undefined || col < 0) {
      this.tip.hidden = true;
      return;
    }
    const ds = this.diags.filter((d) => d.line === line);
    let word = '';
    for (const m of text.matchAll(/[A-Za-z_][\w.]*/g)) if (m.index! <= col && col < m.index! + m[0].length) word = m[0];
    // a.b.c → the longest known prefix up to the hovered part.
    let doc: ApiDoc | undefined;
    if (word) {
      const parts = word.split('.');
      for (let k = parts.length; k > 0 && !doc; k--) doc = API_BY_NAME.get(parts.slice(0, k).join('.'));
    }
    if (!doc && !ds.length) {
      this.tip.hidden = true;
      return;
    }
    this.tip.innerHTML = `${ds.map((d) => `<div class="tip-${d.severity}">${d.severity === 'error' ? '⛔' : d.severity === 'warning' ? '⚠' : 'ℹ'} ${esc(d.msg)}</div>`).join('')}${doc ? `<code>${esc(doc.sig)}</code><p>${esc(doc.desc)}</p>${doc.ex ? `<pre>${esc(doc.ex)}</pre>` : ''}` : ''}`;
    const er = this.el.getBoundingClientRect();
    this.tip.style.left = `${Math.min(e.clientX - er.left + 12, this.el.clientWidth - 430)}px`;
    this.tip.style.top = `${e.clientY - er.top + 16}px`;
    this.tip.hidden = false;
  }

  // ── Find / replace ──
  toggleFind(on: boolean): void {
    this.find.hidden = !on;
    const q = this.find.querySelector<HTMLInputElement>('[data-f="q"]')!;
    if (on) {
      const s = this.selectedText();
      if (s && !s.includes('\n')) q.value = s;
      q.focus();
      q.select();
      this.findCount();
    } else this.ta.focus();
  }
  private findRe(): RegExp | undefined {
    const q = this.find.querySelector<HTMLInputElement>('[data-f="q"]')!.value;
    if (!q) return undefined;
    const cs = this.find.querySelector<HTMLInputElement>('[data-f="case"]')!.checked;
    return new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), cs ? 'g' : 'gi');
  }
  private findCount() {
    const re = this.findRe();
    const n = re ? [...this.ta.value.matchAll(re)].length : 0;
    this.find.querySelector<HTMLElement>('[data-f="n"]')!.textContent = re ? `${n} found` : '';
  }
  private findAct(a?: string) {
    if (!a) return;
    if (a === 'x') return this.toggleFind(false);
    const re = this.findRe();
    if (!re) return;
    const v = this.ta.value;
    const hits = [...v.matchAll(re)].map((m) => [m.index!, m[0].length] as const);
    const rep = this.find.querySelector<HTMLInputElement>('[data-f="r"]')!.value;
    if (a === 'all') {
      if (!hits.length) return;
      this.replaceAll(v.replace(re, rep));
      this.findCount();
      return;
    }
    if (a === 'one') {
      const s = this.ta.selectionStart;
      const h = hits.find(([i, l]) => i === s && l === this.ta.selectionEnd - s);
      if (h) {
        this.insert(rep);
        this.findCount();
      }
      a = 'next';
    }
    if (!hits.length) return;
    const cur = this.ta.selectionStart + (a === 'next' ? 1 : -1);
    const h = a === 'next' ? (hits.find(([i]) => i >= cur) ?? hits[0]) : ([...hits].reverse().find(([i]) => i <= cur - 1) ?? hits[hits.length - 1]);
    this.ta.focus();
    this.ta.setSelectionRange(h[0], h[0] + h[1]);
    this.reveal(v.slice(0, h[0]).split('\n').length);
    this.find.querySelector<HTMLInputElement>('[data-f="q"]')!.focus();
  }
}

/** Editor styles (injected once by the IDE). */
export const EDITOR_CSS = `.ide-ed{position:relative;flex:1;min-height:0;display:flex;flex-direction:column;background:#0f1218;font:12.5px/19px "JetBrains Mono","Cascadia Code",Consolas,monospace}
.ide-ed-scroll{flex:1;overflow:auto;display:flex;position:relative}
.ide-ed-gutter{position:sticky;left:0;z-index:2;min-width:46px;padding:8px 0;background:#0b0e13;color:#5d6675;text-align:right;user-select:none;border-right:1px solid #1d2330;flex:none}
.ide-ed-gutter div{height:19px;padding:0 8px 0 14px;cursor:pointer;position:relative}.ide-ed-gutter div:hover{color:#c9d1d9}
.ide-ed-gutter .bp::before{content:'';position:absolute;left:4px;top:5px;width:9px;height:9px;border-radius:50%;background:#ef5350}
.ide-ed-gutter .g-error{color:#ff6b6b;font-weight:700}.ide-ed-gutter .g-warning{color:#f2b705}.ide-ed-gutter .g-info{color:#58a6ff}.ide-ed-gutter .g-cur{background:#f2b70533!important;color:#fff}
.ide-ed-body{position:relative;flex:none}
.ide-ed-pre,.ide-ed-ta{margin:0;padding:8px;font:inherit;white-space:pre;tab-size:4;border:0;box-sizing:border-box;letter-spacing:0}
.ide-ed-pre{position:absolute;inset:0 auto auto 0;color:#d6deeb;pointer-events:none;z-index:1}
.ide-ed-ta{position:relative;z-index:2;display:block;background:transparent;color:transparent;caret-color:#f2b705;resize:none;outline:0;overflow:hidden}
.ide-ed-ta::selection{background:#264f78aa;color:transparent}
.ide-ed-marks{position:absolute;inset:0;pointer-events:none;z-index:0}
.sq{position:absolute;height:3px;background-repeat:repeat-x;background-size:6px 3px}
.sq-error{background-image:linear-gradient(135deg,transparent 33%,#ff5c5c 33% 66%,transparent 66%)}.sq-warning{background-image:linear-gradient(135deg,transparent 33%,#f2b705 33% 66%,transparent 66%)}.sq-info{background-image:linear-gradient(135deg,transparent 33%,#58a6ff88 33% 66%,transparent 66%)}
.tr-line{position:absolute;left:0;right:0;background:rgba(38,166,154,.13)}.dbg-line{position:absolute;left:0;right:0;background:rgba(242,183,5,.22);border-left:3px solid #f2b705}.bp-line{position:absolute;left:0;right:0;background:rgba(239,83,80,.08)}
.tk-c{color:#6a7f99;font-style:italic}.tk-s{color:#a5d6a7}.tk-n{color:#f78c6c}.tk-k{color:#c792ea;font-weight:600}.tk-ns{color:#82aaff}.tk-f{color:#ffcb6b}.tk-v{color:#89ddff}.tk-o{color:#89ddff}
.ide-ed-pop{position:absolute;z-index:20;display:flex;max-width:540px;background:#161b24;border:1px solid #2c3546;border-radius:6px;box-shadow:0 8px 28px #0009;font-size:12px}
.ide-ed-pop .pl{max-height:240px;overflow:auto;min-width:230px}.ide-ed-pop .pl div{display:flex;gap:6px;align-items:center;padding:2px 8px;cursor:pointer;white-space:nowrap}.ide-ed-pop .pl div.on{background:#264f78}
.ide-ed-pop small{color:#7d8898;overflow:hidden;text-overflow:ellipsis;max-width:180px}.ide-ed-pop .pd{width:260px;padding:6px 10px;border-left:1px solid #2c3546;font-family:Inter,system-ui,sans-serif;white-space:normal}.ide-ed-pop .pd p{margin:4px 0;color:#c9d1d9}.ide-ed-pop pre{margin:4px 0;color:#a5d6a7;white-space:pre-wrap}
.ki{font-style:normal;width:14px;height:14px;border-radius:3px;display:inline-grid;place-items:center;font-size:10px;background:#30363d;color:#fff}.ki-fn{background:#7c4dff}.ki-var{background:#00897b}.ki-kw{background:#8e24aa}.ki-const{background:#1565c0}
.ide-ed-tip{position:absolute;z-index:21;max-width:420px;background:#161b24;border:1px solid #2c3546;border-radius:6px;padding:7px 10px;font:12px/1.45 Inter,system-ui,sans-serif;color:#c9d1d9;box-shadow:0 8px 24px #0009;pointer-events:none}
.ide-ed-tip code{color:#ffcb6b}.ide-ed-tip p{margin:4px 0}.ide-ed-tip pre{margin:2px 0;color:#a5d6a7;white-space:pre-wrap}.tip-error{color:#ff8a80}.tip-warning{color:#ffd54f}.tip-info{color:#90caf9}
.ide-ed-sig{position:absolute;left:52px;right:10px;bottom:6px;z-index:15;background:#161b24ee;border:1px solid #2c3546;border-radius:5px;padding:4px 9px;font:12px Inter,system-ui,sans-serif;color:#9aa6b8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.ide-ed-sig code{color:#d6deeb}.ide-ed-sig b{color:#f2b705}
.ide-ed-find{display:flex;gap:5px;align-items:center;padding:4px 8px;background:#161b24;border-bottom:1px solid #2c3546;font:12px Inter,system-ui,sans-serif}.ide-ed-find input[data-f="q"],.ide-ed-find input[data-f="r"]{width:150px}.ide-ed-find span{color:#7d8898}`;
