/**
 * TMScript (language B, Pine-like) and the Pine Script importer (language C): both compile to the
 * JavaScript body the runtime (./runtime.ts) runs once per bar.
 *
 * TMScript in one breath: indentation blocks (4 spaces), `x = expr` declares, `x := expr` reassigns,
 * `var x = init` keeps its value across bars, `x[1]` is the previous bar's value, `f(a, b) => expr`
 * defines a function, `[a, b] = ta.macd(...)` unpacks, named arguments `plot(x, color=color.red)`,
 * `and` / `or` / `not`, `if / else if / else`, `for i = 0 to n by s`, `while`, `switch`.
 *
 * The compiler resolves every name (undeclared → error with "did you mean"), gives each stateful built-in
 * call a stable site id (__c), turns history references into look-ahead-free reads, instruments every
 * statement for line breakpoints (__f.hit) and snapshots top-level variables for the debugger (__f.dbg).
 * A JS line → source line map comes back so runtime errors point at the right line.
 */
import { API, API_BY_NAME, memberExists, NAMESPACES, suggest } from './api';
import { PARAMS, syntaxLine, type Lang } from './runtime';
import { usesDynamicImport } from '../sandbox/sandboxCore';

export interface Diag {
  line: number;
  col?: number;
  severity: 'error' | 'warning' | 'info';
  msg: string;
}
export interface CompileOut {
  js: string;
  /** JS body line → source line (1-based); undefined for JavaScript scripts (lines already match). */
  lineMap?: number[];
  diags: Diag[];
  /** Top-level variables (the debugger's watch list). */
  vars: string[];
  /** For language C: the TMScript the Pine source was converted to. */
  converted?: string;
}

interface Tok {
  t: 'num' | 'str' | 'id' | 'op' | 'color';
  v: string;
  line: number;
  col: number;
}
interface LLine {
  indent: number;
  toks: Tok[];
  line: number;
}

const OPS = [':=', '==', '!=', '<=', '>=', '=>', '+=', '-=', '*=', '/=', '%=', '?', ':', '(', ')', '[', ']', ',', '.', '+', '-', '*', '/', '%', '<', '>', '='];
const KEYWORDS = new Set(['if', 'else', 'for', 'to', 'by', 'while', 'var', 'varip', 'and', 'or', 'not', 'true', 'false', 'na', 'break', 'continue', 'switch', 'in']);
const TYPES = new Set(['int', 'float', 'bool', 'string', 'color', 'series', 'simple', 'const', 'label', 'line', 'box', 'table', 'array', 'matrix', 'map']);
const CONT_END = new Set(['+', '-', '*', '/', '%', 'and', 'or', '?', ':', ',', '==', '!=', '<', '>', '<=', '>=', '(', '[', 'not', '=', ':=']);
const CONT_START = new Set(['and', 'or', '?', ':', '+', '*', '/', ')', ']', '.']);
const JS_RESERVED = new Set(
  'break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public await arguments eval undefined NaN Infinity Math JSON Object Array Number String Boolean Date'.split(' '),
);
const SOURCES = new Set(['open', 'high', 'low', 'close', 'volume', 'delta', 'hl2', 'hlc3', 'ohlc4', 'hlcc4', 'time']);
const TIME_FNS = new Set(['hour', 'minute', 'dayofweek', 'dayofmonth', 'month', 'year']);
/** Built-in functions callable without a namespace. */
const GLOBAL_FNS = new Set(['indicator', 'strategy', 'study', 'plot', 'plotshape', 'plotchar', 'hline', 'fill', 'bgcolor', 'barcolor', 'alert', 'alertcondition', 'nz', 'na', 'isna', 'fixnan', 'print', 'watch', 'input', 'bar', 'ref', 'iff', ...TIME_FNS]);
/** Built-ins whose calls keep state per call site (warned about when called conditionally). */
const STATEFUL = (full: string) => full.startsWith('ta.') || full === 'math.sum' || full === 'fixnan' || full === '[history]';
const OUTPUT_FNS = new Set(['plot', 'plotshape', 'plotchar', 'hline', 'fill']);

// ── Tokenizer + logical lines ──
function tokenizeLine(text: string, line: number, diags: Diag[]): Tok[] {
  const toks: Tok[] = [];
  let k = 0;
  while (k < text.length) {
    const c = text[k];
    if (c === ' ' || c === '\t' || c === '\r') {
      k++;
      continue;
    }
    if (c === '/' && text[k + 1] === '/') break;
    const col = k + 1;
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(text[k + 1] ?? ''))) {
      const m = /^(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)/.exec(text.slice(k))!;
      toks.push({ t: 'num', v: m[1], line, col });
      k += m[1].length;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(k))!;
      toks.push({ t: 'id', v: m[0], line, col });
      k += m[0].length;
      continue;
    }
    if (c === '#') {
      const m = /^#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/.exec(text.slice(k));
      if (m) {
        toks.push({ t: 'color', v: m[0], line, col });
        k += m[0].length;
        continue;
      }
    }
    if (c === '"' || c === "'") {
      let j = k + 1;
      let s = '';
      while (j < text.length && text[j] !== c) {
        if (text[j] === '\\' && j + 1 < text.length) {
          const e = text[j + 1];
          s += e === 'n' ? '\n' : e === 't' ? '\t' : e;
          j += 2;
        } else s += text[j++];
      }
      if (j >= text.length) diags.push({ line, col, severity: 'error', msg: 'Text is not closed — add the closing quote' });
      toks.push({ t: 'str', v: s, line, col });
      k = j + 1;
      continue;
    }
    const op = OPS.find((o) => text.startsWith(o, k));
    if (op) {
      toks.push({ t: 'op', v: op, line, col });
      k += op.length;
      continue;
    }
    diags.push({ line, col, severity: 'error', msg: `Unexpected character "${c}"` });
    k++;
  }
  return toks;
}
function logicalLines(src: string, diags: Diag[]): LLine[] {
  const phys = src.replace(/\r\n?/g, '\n').split('\n');
  const rows: LLine[] = [];
  for (let l = 0; l < phys.length; l++) {
    const raw = phys[l];
    let indent = 0;
    for (const ch of raw) {
      if (ch === ' ') indent++;
      else if (ch === '\t') indent += 4;
      else break;
    }
    const toks = tokenizeLine(raw, l + 1, diags);
    if (toks.length) rows.push({ indent, toks, line: l + 1 });
  }
  const out: LLine[] = [];
  for (let r = 0; r < rows.length; r++) {
    const cur: LLine = { indent: rows[r].indent, toks: [...rows[r].toks], line: rows[r].line };
    const depth = () => cur.toks.reduce((d, t) => d + (t.t === 'op' && (t.v === '(' || t.v === '[') ? 1 : t.t === 'op' && (t.v === ')' || t.v === ']') ? -1 : 0), 0);
    while (r + 1 < rows.length) {
      const last = cur.toks[cur.toks.length - 1];
      const next = rows[r + 1];
      const lastCont = (last.t === 'op' || last.t === 'id') && CONT_END.has(last.v);
      const wrapped = next.indent > cur.indent && next.indent % 4 !== 0;
      const startsCont = next.indent > cur.indent && next.toks[0].t !== 'str' && CONT_START.has(next.toks[0].v);
      if (depth() > 0 || lastCont || wrapped || startsCont) {
        cur.toks.push(...next.toks);
        r++;
      } else break;
    }
    out.push(cur);
  }
  return out;
}

// ── AST ──
type Expr =
  | { k: 'num'; v: string }
  | { k: 'str'; v: string }
  | { k: 'color'; v: string }
  | { k: 'bool'; v: boolean }
  | { k: 'na' }
  | { k: 'id'; name: string; tok: Tok }
  | { k: 'member'; obj: Expr; name: string; tok: Tok }
  | { k: 'call'; callee: Expr; args: Expr[]; named: Array<[string, Expr]>; tok: Tok }
  | { k: 'index'; e: Expr; idx: Expr; tok: Tok }
  | { k: 'un'; op: string; e: Expr }
  | { k: 'bin'; op: string; a: Expr; b: Expr }
  | { k: 'tern'; c: Expr; a: Expr; b: Expr }
  | { k: 'tuple'; items: Expr[] };
interface Case {
  when?: Expr;
  body: Stmt[];
  line: number;
}
type Stmt =
  | { k: 'expr'; e: Expr; line: number }
  | { k: 'decl'; name: string; isVar: boolean; e?: Expr; block?: Stmt; line: number; tok: Tok }
  | { k: 'tuple'; names: string[]; e: Expr; line: number; toks: Tok[] }
  | { k: 'assign'; name: string; op: string; e?: Expr; block?: Stmt; line: number; tok: Tok }
  | { k: 'if'; branches: Array<{ c?: Expr; body: Stmt[]; line: number }>; line: number }
  | { k: 'for'; v: string; from: Expr; to: Expr; by?: Expr; body: Stmt[]; line: number; tok: Tok }
  | { k: 'while'; c: Expr; body: Stmt[]; line: number }
  | { k: 'switch'; subject?: Expr; cases: Case[]; line: number }
  | { k: 'jump'; v: 'break' | 'continue'; line: number }
  | { k: 'func'; name: string; params: Array<{ name: string; def?: Expr }>; body: Stmt[]; line: number; tok: Tok };

class ParseError extends Error {
  constructor(
    msg: string,
    public line: number,
    public col?: number,
  ) {
    super(msg);
  }
}

class Parser {
  li = 0;
  toks: Tok[] = [];
  ti = 0;
  line = 0;
  constructor(
    private lines: LLine[],
    private diags: Diag[],
  ) {}
  peek(o = 0): Tok | undefined {
    return this.toks[this.ti + o];
  }
  is(v: string, o = 0): boolean {
    const t = this.peek(o);
    return !!t && (t.t === 'op' || t.t === 'id') && t.v === v;
  }
  next(): Tok {
    const t = this.toks[this.ti++];
    if (!t) throw new ParseError('Line ends too early — something is missing here', this.line, (this.toks[this.toks.length - 1]?.col ?? 0) + 1);
    return t;
  }
  expect(v: string, what = v): Tok {
    const t = this.peek();
    if (!t || t.v !== v) throw new ParseError(`Expected "${what}"${t ? ` but found "${t.v}"` : ' at the end of the line'}`, this.line, t?.col);
    return this.next();
  }
  ident(): Tok {
    const t = this.next();
    if (t.t !== 'id' || KEYWORDS.has(t.v)) throw new ParseError(`Expected a name but found "${t.v}"`, t.line, t.col);
    return t;
  }
  program(): Stmt[] {
    if (this.lines.length && this.lines[0].indent !== 0) this.diags.push({ line: this.lines[0].line, severity: 'error', msg: 'The first statement must not be indented' });
    return this.block(this.lines[0]?.indent ?? 0);
  }
  block(indent: number): Stmt[] {
    const out: Stmt[] = [];
    while (this.li < this.lines.length) {
      const L = this.lines[this.li];
      if (L.indent < indent) break;
      if (L.indent > indent) {
        this.diags.push({ line: L.line, severity: 'error', msg: `Unexpected indentation (${L.indent} spaces, expected ${indent}) — blocks go under if / for / while / => lines, with 4 more spaces` });
        this.li++;
        continue;
      }
      try {
        out.push(this.statement());
      } catch (e) {
        if (!(e instanceof ParseError)) throw e;
        this.diags.push({ line: e.line, col: e.col, severity: 'error', msg: e.message });
        // Skip the rest of a broken compound statement.
        while (this.li < this.lines.length && this.lines[this.li].indent > indent) this.li++;
      }
    }
    return out;
  }
  child(parent: number, headerLine: number): Stmt[] {
    const L = this.lines[this.li];
    if (!L || L.indent <= parent) throw new ParseError('Expected an indented block on the next line (4 more spaces)', headerLine);
    return this.block(L.indent);
  }
  load(): LLine {
    const L = this.lines[this.li++];
    this.toks = L.toks;
    this.ti = 0;
    this.line = L.line;
    return L;
  }
  endLine(): void {
    const t = this.peek();
    if (t) throw new ParseError(`Unexpected "${t.v}" — one statement per line`, t.line, t.col);
  }
  statement(): Stmt {
    return this.stmtFrom(this.load());
  }
  stmtFrom(L: LLine): Stmt {
    const t = this.peek()!;
    const line = L.line;
    if (t.t === 'id') {
      switch (t.v) {
        case 'if':
          return this.ifStmt(L);
        case 'for':
          return this.forStmt(L);
        case 'while': {
          this.next();
          const c = this.expr();
          this.endLine();
          return { k: 'while', c, body: this.child(L.indent, line), line };
        }
        case 'switch':
          return this.switchStmt(L);
        case 'break':
        case 'continue':
          this.next();
          this.endLine();
          return { k: 'jump', v: t.v, line };
        case 'type':
        case 'method':
        case 'import':
        case 'export':
          if (this.peek(1)?.t === 'id') throw new ParseError(`"${t.v}" (user types / methods / libraries) is not supported in TradeMax scripts`, line, t.col);
          break;
        case 'var':
        case 'varip': {
          this.next();
          if (this.peek()?.t === 'id' && TYPES.has(this.peek()!.v) && this.peek(1)?.t === 'id') this.next();
          if (this.is('[')) throw new ParseError('var cannot unpack a tuple', line, t.col);
          const nt = this.ident();
          this.expect('=');
          return this.declRest(nt, true, L);
        }
      }
      // typed declaration: float x = …
      if (TYPES.has(t.v) && this.peek(1)?.t === 'id' && (this.is('=', 2) || (this.peek(1)!.t === 'id' && TYPES.has(this.peek(1)!.v) && this.is('=', 3)))) {
        this.next();
        if (TYPES.has(this.peek()!.v) && this.is('=', 2)) this.next();
        const nt = this.ident();
        this.expect('=');
        return this.declRest(nt, false, L);
      }
      // function definition: name(params) =>
      if (this.is('(', 1)) {
        let depth = 0;
        let j = this.ti + 1;
        for (; j < this.toks.length; j++) {
          if (this.toks[j].v === '(') depth++;
          else if (this.toks[j].v === ')' && --depth === 0) break;
        }
        if (this.toks[j + 1]?.v === '=>') return this.funcDef(L);
      }
      if (this.is('=', 1)) {
        const nt = this.next();
        if (KEYWORDS.has(nt.v)) throw new ParseError(`"${nt.v}" is a keyword and cannot be a variable name`, line, nt.col);
        this.next();
        return this.declRest(nt, false, L);
      }
      if (this.peek(1) && [':=', '+=', '-=', '*=', '/=', '%='].includes(this.peek(1)!.v)) {
        const nt = this.next();
        const op = this.next().v;
        if (op === ':=' && (this.is('if') || this.is('switch'))) {
          const block = this.is('if') ? this.ifStmt(L) : this.switchStmt(L);
          return { k: 'assign', name: nt.v, op, block, line, tok: nt };
        }
        const e = this.expr();
        this.endLine();
        return { k: 'assign', name: nt.v, op, e, line, tok: nt };
      }
    }
    if (t.t === 'op' && t.v === '[') {
      // [a, b] = expr
      let j = this.ti;
      let depth = 0;
      for (; j < this.toks.length; j++) {
        if (this.toks[j].v === '[') depth++;
        else if (this.toks[j].v === ']' && --depth === 0) break;
      }
      if (this.toks[j + 1]?.v === '=' || this.toks[j + 1]?.v === ':=') {
        this.next();
        const names: string[] = [];
        const toks: Tok[] = [];
        while (!this.is(']')) {
          const nt = this.ident();
          names.push(nt.v);
          toks.push(nt);
          if (!this.is(']')) this.expect(',');
        }
        this.next();
        this.next();
        const e = this.expr();
        this.endLine();
        return { k: 'tuple', names, e, line, toks };
      }
    }
    const e = this.expr();
    this.endLine();
    return { k: 'expr', e, line };
  }
  declRest(nt: Tok, isVar: boolean, L: LLine): Stmt {
    if (this.is('if') || this.is('switch')) {
      const block = this.is('if') ? this.ifStmt(L) : this.switchStmt(L);
      return { k: 'decl', name: nt.v, isVar, block, line: L.line, tok: nt };
    }
    const e = this.expr();
    this.endLine();
    return { k: 'decl', name: nt.v, isVar, e, line: L.line, tok: nt };
  }
  ifStmt(L: LLine): Stmt {
    this.expect('if');
    const c = this.expr();
    this.endLine();
    const branches: Array<{ c?: Expr; body: Stmt[]; line: number }> = [{ c, body: this.child(L.indent, L.line), line: L.line }];
    while (this.li < this.lines.length && this.lines[this.li].indent === L.indent && this.lines[this.li].toks[0].v === 'else') {
      const E = this.load();
      this.next();
      if (this.is('if')) {
        this.next();
        const c2 = this.expr();
        this.endLine();
        branches.push({ c: c2, body: this.child(E.indent, E.line), line: E.line });
      } else {
        this.endLine();
        branches.push({ body: this.child(E.indent, E.line), line: E.line });
        break;
      }
    }
    return { k: 'if', branches, line: L.line };
  }
  forStmt(L: LLine): Stmt {
    this.expect('for');
    if (this.is('[')) throw new ParseError('for … in (arrays) is not supported — use for i = 0 to n', L.line);
    const v = this.ident();
    if (this.is('in')) throw new ParseError('for … in (arrays) is not supported — use for i = 0 to n', L.line);
    this.expect('=');
    const from = this.expr();
    this.expect('to');
    const to = this.expr();
    let by: Expr | undefined;
    if (this.is('by')) {
      this.next();
      by = this.expr();
    }
    this.endLine();
    return { k: 'for', v: v.v, from, to, by, body: this.child(L.indent, L.line), line: L.line, tok: v };
  }
  switchStmt(L: LLine): Stmt {
    this.expect('switch');
    const subject = this.peek() ? this.expr() : undefined;
    this.endLine();
    const cases: Case[] = [];
    const first = this.lines[this.li];
    if (!first || first.indent <= L.indent) throw new ParseError('switch needs indented cases: value => result', L.line);
    const ind = first.indent;
    while (this.li < this.lines.length && this.lines[this.li].indent === ind) {
      const C = this.load();
      let when: Expr | undefined;
      if (!this.is('=>')) when = this.expr();
      this.expect('=>');
      let body: Stmt[];
      if (this.peek()) body = [this.stmtFrom({ ...C, toks: this.toks.slice(this.ti), indent: C.indent })];
      else body = this.child(C.indent, C.line);
      cases.push({ when, body, line: C.line });
    }
    return { k: 'switch', subject, cases, line: L.line };
  }
  funcDef(L: LLine): Stmt {
    const nt = this.ident();
    this.expect('(');
    const params: Array<{ name: string; def?: Expr }> = [];
    while (!this.is(')')) {
      while (this.peek()?.t === 'id' && TYPES.has(this.peek()!.v) && this.peek(1)?.t === 'id') this.next();
      const p = this.ident();
      let def: Expr | undefined;
      if (this.is('=')) {
        this.next();
        def = this.expr();
      }
      params.push({ name: p.v, def });
      if (!this.is(')')) this.expect(',');
    }
    this.next();
    this.expect('=>');
    let body: Stmt[];
    if (this.peek()) {
      const e = this.expr();
      this.endLine();
      body = [{ k: 'expr', e, line: L.line }];
    } else body = this.child(L.indent, L.line);
    return { k: 'func', name: nt.v, params, body, line: L.line, tok: nt };
  }
  // ── Expressions ──
  expr(): Expr {
    const c = this.or();
    if (this.is('?')) {
      this.next();
      const a = this.expr();
      this.expect(':');
      const b = this.expr();
      return { k: 'tern', c, a, b };
    }
    return c;
  }
  or(): Expr {
    let a = this.and();
    while (this.is('or')) {
      this.next();
      a = { k: 'bin', op: '||', a, b: this.and() };
    }
    return a;
  }
  and(): Expr {
    let a = this.eq();
    while (this.is('and')) {
      this.next();
      a = { k: 'bin', op: '&&', a, b: this.eq() };
    }
    return a;
  }
  eq(): Expr {
    let a = this.cmp();
    while (this.is('==') || this.is('!=')) {
      const op = this.next().v === '==' ? '===' : '!==';
      a = { k: 'bin', op, a, b: this.cmp() };
    }
    return a;
  }
  cmp(): Expr {
    let a = this.add();
    while (this.is('<') || this.is('>') || this.is('<=') || this.is('>=')) {
      const op = this.next().v;
      a = { k: 'bin', op, a, b: this.add() };
    }
    return a;
  }
  add(): Expr {
    let a = this.mul();
    while (this.is('+') || this.is('-')) {
      const op = this.next().v;
      a = { k: 'bin', op, a, b: this.mul() };
    }
    return a;
  }
  mul(): Expr {
    let a = this.unary();
    while (this.is('*') || this.is('/') || this.is('%')) {
      const op = this.next().v;
      a = { k: 'bin', op, a, b: this.unary() };
    }
    return a;
  }
  unary(): Expr {
    if (this.is('not')) {
      this.next();
      return { k: 'un', op: '!', e: this.unary() };
    }
    if (this.is('-') || this.is('+')) {
      const op = this.next().v;
      return { k: 'un', op, e: this.unary() };
    }
    return this.postfix();
  }
  postfix(): Expr {
    let e = this.primary();
    for (;;) {
      if (this.is('(')) {
        const tok = this.next();
        const args: Expr[] = [];
        const named: Array<[string, Expr]> = [];
        while (!this.is(')')) {
          if (this.peek()?.t === 'id' && this.is('=', 1)) {
            const nm = this.next().v;
            this.next();
            named.push([nm, this.expr()]);
          } else {
            if (named.length) throw new ParseError('Positional arguments must come before named ones (name=value)', this.line, this.peek()?.col);
            args.push(this.expr());
          }
          if (!this.is(')')) this.expect(',', ', or )');
        }
        this.next();
        e = { k: 'call', callee: e, args, named, tok };
      } else if (this.is('[')) {
        const tok = this.next();
        const idx = this.expr();
        this.expect(']');
        e = { k: 'index', e, idx, tok };
      } else if (this.is('.')) {
        this.next();
        const nt = this.next();
        if (nt.t !== 'id') throw new ParseError(`Expected a name after "." but found "${nt.v}"`, nt.line, nt.col);
        e = { k: 'member', obj: e, name: nt.v, tok: nt };
      } else break;
    }
    return e;
  }
  primary(): Expr {
    const t = this.next();
    if (t.t === 'num') return { k: 'num', v: t.v };
    if (t.t === 'str') return { k: 'str', v: t.v };
    if (t.t === 'color') return { k: 'color', v: t.v };
    if (t.t === 'id') {
      if (t.v === 'true' || t.v === 'false') return { k: 'bool', v: t.v === 'true' };
      if (t.v === 'na' && !this.is('(')) return { k: 'na' };
      if (KEYWORDS.has(t.v) && t.v !== 'na') throw new ParseError(`"${t.v}" cannot be used here`, t.line, t.col);
      return { k: 'id', name: t.v, tok: t };
    }
    if (t.v === '(') {
      const e = this.expr();
      this.expect(')');
      return e;
    }
    if (t.v === '[') {
      const items: Expr[] = [];
      while (!this.is(']')) {
        items.push(this.expr());
        if (!this.is(']')) this.expect(',');
      }
      this.next();
      return { k: 'tuple', items };
    }
    throw new ParseError(`Unexpected "${t.v}"`, t.line, t.col);
  }
}

// ── Code generation ──
interface Sym {
  name: string;
  js: string;
  kind: 'let' | 'var' | 'param' | 'func' | 'loop';
  line: number;
  used: boolean;
  top: boolean;
  params?: string[];
}
const qname = (e: Expr): string | undefined => (e.k === 'id' ? e.name : e.k === 'member' ? (qname(e.obj) ? `${qname(e.obj)}.${e.name}` : undefined) : undefined);
const BUILTIN_NAMES = new Set<string>([...PARAMS, 'na', 'iff', 'study', ...TIME_FNS]);

class Gen {
  out: Array<[string, number]> = [];
  scopes: Array<Map<string, Sym>> = [new Map()];
  funcs = new Map<string, Sym>();
  site = 0;
  cond = 0;
  inFunc = 0;
  histVars = new Set<string>();
  tmp = 0;
  usedNames = new Set<string>();
  warnedLines = new Set<string>();
  hasStrategy = false;
  hasDecl = false;
  hasExit = false;
  constructor(private diags: Diag[]) {}
  err(line: number, msg: string, col?: number) {
    this.diags.push({ line, col, severity: 'error', msg });
  }
  warn(line: number, msg: string, severity: 'warning' | 'info' = 'warning') {
    const k = `${line}|${msg}`;
    if (this.warnedLines.has(k)) return;
    this.warnedLines.add(k);
    this.diags.push({ line, severity, msg });
  }
  emit(text: string, line: number, depth: number) {
    this.out.push([`${'  '.repeat(depth)}${text}`, line]);
  }
  lookup(name: string): Sym | undefined {
    for (let k = this.scopes.length - 1; k >= 0; k--) {
      const s = this.scopes[k].get(name);
      if (s) return s;
    }
    return this.funcs.get(name);
  }
  declare(name: string, kind: Sym['kind'], line: number, col?: number): Sym {
    const scope = this.scopes[this.scopes.length - 1];
    if (scope.has(name) && kind !== 'func') this.err(line, `"${name}" is already declared on line ${scope.get(name)!.line} — use := to give it a new value`, col);
    if (BUILTIN_NAMES.has(name) && kind !== 'param') this.warn(line, `"${name}" hides the built-in of the same name in this scope`);
    const safe = JS_RESERVED.has(name) || BUILTIN_NAMES.has(name) || name.startsWith('__') ? `$${name}` : name;
    const top = this.scopes.length === 1 && this.inFunc === 0;
    const s: Sym = { name, js: kind === 'var' ? `__v[${JSON.stringify(`${name}@${line}`)}]` : safe, kind, line, used: false, top };
    if (kind === 'func') this.funcs.set(name, s);
    else scope.set(name, s);
    return s;
  }
  push() {
    this.scopes.push(new Map());
  }
  pop() {
    const s = this.scopes.pop()!;
    this.unused(s);
  }
  unused(s: Map<string, Sym>) {
    for (const v of s.values()) if (!v.used && v.kind !== 'param' && v.kind !== 'loop' && !v.name.startsWith('_')) this.warn(v.line, `"${v.name}" is declared but never used`, 'info');
  }
  // ── Statements ──
  stmts(list: Stmt[], depth: number, valueTo?: string) {
    list.forEach((s, k) => this.stmt(s, depth, k === list.length - 1 ? valueTo : undefined));
  }
  stmt(s: Stmt, depth: number, valueTo?: string): void {
    const hit = `__f.hit(${s.line}); `;
    switch (s.k) {
      case 'expr': {
        const js = this.expr(s.e, s.line, true);
        if (valueTo) this.emit(`${hit}${valueTo} = ${js};`, s.line, depth);
        else this.emit(`${hit}${js};`, s.line, depth);
        return;
      }
      case 'decl': {
        if (s.block) {
          const sym = this.declare(s.name, s.isVar ? 'var' : 'let', s.line, s.tok.col);
          if (s.isVar) {
            const t = `__t${++this.tmp}`;
            this.emit(`${hit}if (!(${JSON.stringify(`${s.name}@${s.line}`)} in __v)) { let ${t} = NaN;`, s.line, depth);
            this.stmt(s.block, depth + 1, t);
            this.emit(`${sym.js} = ${t}; }`, s.line, depth);
          } else {
            this.emit(`${hit}let ${sym.js} = NaN;`, s.line, depth);
            this.stmt(s.block, depth, sym.js);
          }
          if (valueTo) this.emit(`${valueTo} = ${sym.js};`, s.line, depth);
          return;
        }
        const js = this.expr(s.e!, s.line);
        const sym = this.declare(s.name, s.isVar ? 'var' : 'let', s.line, s.tok.col);
        if (s.isVar) this.emit(`${hit}if (!(${JSON.stringify(`${s.name}@${s.line}`)} in __v)) ${sym.js} = ${js};`, s.line, depth);
        else this.emit(`${hit}let ${sym.js} = ${js};`, s.line, depth);
        if (valueTo) this.emit(`${valueTo} = ${sym.js};`, s.line, depth);
        return;
      }
      case 'tuple': {
        const js = this.expr(s.e, s.line);
        const syms = s.names.map((nm, k) => (nm === '_' ? undefined : this.declare(nm, 'let', s.line, s.toks[k].col)));
        this.emit(`${hit}let [${syms.map((x) => x?.js ?? '').join(', ')}] = ${js};`, s.line, depth);
        return;
      }
      case 'assign': {
        const sym = this.lookup(s.name);
        if (!sym || sym.kind === 'func') {
          this.err(s.line, `"${s.name}" is not declared — declare it first with ${s.name} = … (or var ${s.name} = … to keep it between bars)`, s.tok.col);
          return;
        }
        if (sym.kind === 'loop') this.err(s.line, `The loop counter "${s.name}" cannot be reassigned`, s.tok.col);
        sym.used = true;
        const op = s.op === ':=' ? '=' : s.op;
        if (s.block) {
          const t = `__t${++this.tmp}`;
          this.emit(`${hit}let ${t} = NaN;`, s.line, depth);
          this.stmt(s.block, depth, t);
          this.emit(`${sym.js} ${op} ${t};`, s.line, depth);
        } else this.emit(`${hit}${sym.js} ${op} ${this.expr(s.e!, s.line)};`, s.line, depth);
        if (valueTo) this.emit(`${valueTo} = ${sym.js};`, s.line, depth);
        return;
      }
      case 'if': {
        // The first condition runs on every bar; later conditions and the bodies only on some.
        const first = s.branches[0].c ? this.expr(s.branches[0].c, s.line) : 'true';
        this.cond++;
        s.branches.forEach((b, k) => {
          const head = b.c ? `${k ? '} else ' : `${hit}`}if (${k ? this.expr(b.c, b.line) : first}) {` : '} else {';
          this.emit(head, b.line, depth);
          this.push();
          this.stmts(b.body, depth + 1, valueTo);
          this.pop();
        });
        this.emit('}', s.line, depth);
        this.cond--;
        return;
      }
      case 'for': {
        const k = ++this.tmp;
        const from = this.expr(s.from, s.line);
        const to = this.expr(s.to, s.line);
        const by = s.by ? this.expr(s.by, s.line) : undefined;
        this.cond++;
        this.push();
        const v = this.declare(s.v, 'loop', s.line, s.tok.col);
        v.used = true;
        this.emit(`${hit}for (let ${v.js} = ${from}, __e${k} = ${to}, __s${k} = ${by ?? `(${from} <= __e${k} ? 1 : -1)`}; __s${k} > 0 ? ${v.js} <= __e${k} : ${v.js} >= __e${k}; ${v.js} += __s${k}) {`, s.line, depth);
        this.stmts(s.body, depth + 1);
        this.pop();
        this.emit('}', s.line, depth);
        this.cond--;
        return;
      }
      case 'while': {
        this.cond++;
        this.emit(`${hit}while (${this.expr(s.c, s.line)}) {`, s.line, depth);
        this.push();
        this.stmts(s.body, depth + 1);
        this.pop();
        this.emit('}', s.line, depth);
        this.cond--;
        return;
      }
      case 'jump':
        this.emit(`${hit}${s.v};`, s.line, depth);
        return;
      case 'switch': {
        this.cond++;
        const subj = s.subject ? `__w${++this.tmp}` : undefined;
        if (subj) this.emit(`${hit}const ${subj} = ${this.expr(s.subject!, s.line)};`, s.line, depth);
        s.cases.forEach((c, k) => {
          const test = c.when ? (subj ? `${subj} === ${this.expr(c.when, c.line)}` : this.expr(c.when, c.line)) : undefined;
          const head = test ? `${k ? '} else ' : subj ? '' : hit}if (${test}) {` : k ? '} else {' : `${subj ? '' : hit}{`;
          this.emit(head, c.line, depth);
          this.push();
          this.stmts(c.body, depth + 1, valueTo);
          this.pop();
        });
        if (s.cases.length) this.emit('}', s.line, depth);
        this.cond--;
        return;
      }
      case 'func': {
        if (this.scopes.length > 1 || this.inFunc) this.err(s.line, 'Functions can only be defined at the top level (no indentation)');
        const sym = this.declare(s.name, 'func', s.line, s.tok.col);
        sym.params = s.params.map((p) => p.name);
        this.push();
        this.inFunc++;
        const ps = s.params.map((p) => {
          const ps2 = this.declare(p.name, 'param', s.line);
          return p.def ? `${ps2.js} = ${this.expr(p.def, s.line)}` : ps2.js;
        });
        this.emit(`function ${sym.js}(${ps.join(', ')}) {`, s.line, depth);
        const t = `__r${++this.tmp}`;
        this.emit(`let ${t} = NaN;`, s.line, depth + 1);
        this.stmts(s.body, depth + 1, t);
        this.emit(`return ${t};`, s.line, depth + 1);
        this.emit('}', s.line, depth);
        this.inFunc--;
        this.pop();
        return;
      }
    }
  }
  // ── Expressions ──
  expr(e: Expr, line: number, stmtLevel = false): string {
    switch (e.k) {
      case 'num':
        return e.v;
      case 'str':
        return JSON.stringify(e.v);
      case 'color':
        return JSON.stringify(e.v.length === 4 ? `#${e.v[1]}${e.v[1]}${e.v[2]}${e.v[2]}${e.v[3]}${e.v[3]}` : e.v);
      case 'bool':
        return String(e.v);
      case 'na':
        return 'NaN';
      case 'tuple':
        return `[${e.items.map((x) => this.expr(x, line)).join(', ')}]`;
      case 'un':
        return `${e.op}(${this.expr(e.e, line)})`;
      case 'bin':
        return `(${this.expr(e.a, line)} ${e.op} ${this.expr(e.b, line)})`;
      case 'tern': {
        const c = this.expr(e.c, line);
        this.cond++;
        const a = this.expr(e.a, line);
        const b = this.expr(e.b, line);
        this.cond--;
        return `(${c} ? ${a} : ${b})`;
      }
      case 'id': {
        const sym = this.lookup(e.name);
        if (sym) {
          sym.used = true;
          this.usedNames.add(e.name);
          if (sym.kind === 'func') this.err(line, `"${e.name}" is a function — call it: ${e.name}(…)`, e.tok.col);
          return sym.js;
        }
        if (BUILTIN_NAMES.has(e.name) && !GLOBAL_FNS.has(e.name)) return e.name;
        if (NAMESPACES.includes(e.name)) return e.name;
        if (GLOBAL_FNS.has(e.name)) {
          this.err(line, `"${e.name}" is a function — call it: ${e.name}(…)`, e.tok.col);
          return 'undefined';
        }
        const pool = [...this.allVisible(), ...BUILTIN_NAMES, ...GLOBAL_FNS].filter((x) => !x.startsWith('__'));
        const sug = suggest(e.name, pool);
        this.err(line, `"${e.name}" is not declared${sug.length ? ` — did you mean ${sug.map((x) => `"${x}"`).join(' or ')}?` : ''}`, e.tok.col);
        return 'undefined';
      }
      case 'member': {
        const full = qname(e);
        const root = full?.split('.')[0];
        if (full && root && NAMESPACES.includes(root) && !this.lookup(root)) {
          if (!memberExists(full)) {
            const pool = API.filter((a) => a.name.startsWith(`${root}.`)).map((a) => a.name);
            const sug = suggest(full, pool);
            this.err(line, `"${full}" does not exist${sug.length ? ` — did you mean ${sug.map((x) => `"${x}"`).join(' or ')}?` : ''}`, e.tok.col);
          }
          if (full === 'strategy.exit' || full === 'strategy.close' || full === 'strategy.close_all') this.hasExit = true;
          return full;
        }
        return `${this.expr(e.obj, line)}.${e.name}`;
      }
      case 'index': {
        const name = e.e.k === 'id' ? e.e.name : undefined;
        const kjs = this.expr(e.idx, line);
        if (e.idx.k === 'un' && e.idx.op === '-') this.err(line, 'A negative history offset would read the future — use 0 or more', e.tok.col);
        if (name && SOURCES.has(name) && !this.lookup(name)) return e.idx.k === 'num' && +e.idx.v === 0 ? name : `__f.src(${JSON.stringify(name)}, ${kjs})`;
        const sym = name ? this.lookup(name) : undefined;
        if (sym && sym.top && (sym.kind === 'let' || sym.kind === 'var')) {
          sym.used = true;
          this.histVars.add(name!);
          return e.idx.k === 'num' && +e.idx.v === 0 ? sym.js : `__f.get(${JSON.stringify(sym.js)}, ${kjs}, ${sym.js})`;
        }
        if (this.cond && !this.inFunc) this.warn(line, 'History [k] of an expression inside if / loop / ?: only records the bars where it runs — compute it on every bar first');
        return `__c(${++this.site}, __f.hist, ${this.expr(e.e, line)}, ${kjs})`;
      }
      case 'call':
        return this.call(e, line, stmtLevel);
    }
  }
  allVisible(): string[] {
    return [...this.scopes.flatMap((s) => [...s.keys()]), ...this.funcs.keys()];
  }
  call(e: Extract<Expr, { k: 'call' }>, line: number, stmtLevel: boolean): string {
    const full = qname(e.callee);
    const args = () => e.args.map((a) => this.expr(a, line));
    const named = () => (e.named.length ? `{ ${e.named.map(([k, v]) => `${JSON.stringify(k)}: ${this.expr(v, line)}`).join(', ')} }` : '');
    const all = () => [...args(), named()].filter((x) => x !== '');
    // User function
    if (full && !full.includes('.')) {
      const f = this.lookup(full);
      if (f && f.kind === 'func') {
        f.used = true;
        const ps = f.params ?? [];
        const pos = args();
        for (const [k, v] of e.named) {
          const at = ps.indexOf(k);
          if (at < 0) {
            this.err(line, `${full}() has no parameter "${k}" (it takes ${ps.join(', ') || 'none'})`, e.tok.col);
            continue;
          }
          while (pos.length < at) pos.push('undefined');
          pos[at] = this.expr(v, line);
        }
        if (pos.length > ps.length) this.err(line, `${full}() takes ${ps.length} argument${ps.length === 1 ? '' : 's'} but got ${pos.length}`, e.tok.col);
        return `${f.js}(${pos.join(', ')})`;
      }
      if (f && f.kind !== 'func') this.err(line, `"${full}" is a variable, not a function`, e.tok.col);
    }
    if (!full) return `${this.expr(e.callee, line)}(${all().join(', ')})`;
    const root = full.split('.')[0];
    if (this.lookup(root) && full.includes('.')) return `${this.expr(e.callee, line)}(${all().join(', ')})`;
    // Special forms
    if (full === 'na' || full === 'isna') return `isna(${all().join(', ')})`;
    if (full === 'iff') {
      const a = args();
      if (a.length !== 3) this.err(line, 'iff(condition, a, b) takes 3 arguments');
      return `(${a[0]} ? ${a[1]} : ${a[2]})`;
    }
    if (TIME_FNS.has(full)) return `__f.time.${full}(${all().join(', ')})`;
    if (full === 'study') this.err(line, 'study() is Pine v4 — use indicator()', e.tok.col);
    if (full === 'indicator' || full === 'strategy') {
      this.hasDecl = true;
      if (full === 'strategy') this.hasStrategy = true;
      if (!stmtLevel || this.cond || this.inFunc) this.err(line, `${full}() must be a statement at the top level`);
    }
    if (full.startsWith('request.') || full === 'security') this.err(line, `${full}() (other symbols / timeframes) is not supported yet — build the script on the chart's own symbol and timeframe`, e.tok.col);
    else if (/^(array|matrix|map|table|box|polyline|chart|ticker|runtime)\./.test(full)) this.err(line, `${full}() is not supported in TradeMax scripts (no ${root} objects)`, e.tok.col);
    else if (full.includes('.')) {
      if (NAMESPACES.includes(root) && !memberExists(full)) {
        const pool = API.filter((a) => a.name.startsWith(`${root}.`) && a.kind === 'fn').map((a) => a.name);
        const sug = suggest(full, pool);
        this.err(line, `"${full}" does not exist${sug.length ? ` — did you mean ${sug.map((x) => `"${x}"`).join(' or ')}?` : ''}`, e.tok.col);
      } else if (!NAMESPACES.includes(root)) this.err(line, `Unknown function "${full}"`, e.tok.col);
    } else if (!GLOBAL_FNS.has(full)) {
      const sug = suggest(full, [...GLOBAL_FNS, ...this.funcs.keys(), ...API.filter((a) => a.kind === 'fn').map((a) => a.name)]);
      this.err(line, `Unknown function "${full}"${sug.length ? ` — did you mean ${sug.map((x) => `"${x}"`).join(' or ')}?` : ''}`, e.tok.col);
      return 'undefined';
    }
    if (full === 'strategy.exit' || full === 'strategy.close' || full === 'strategy.close_all') this.hasExit = true;
    if (OUTPUT_FNS.has(full) && (this.cond || this.inFunc)) this.warn(line, `${full}() inside if / loop / function: Pine requires it at the top level; here the bars where it does not run stay empty`);
    if (STATEFUL(full) && this.cond && !this.inFunc) this.warn(line, `${full}() inside if / loop / ?: keeps history only for the bars where it runs (as in Pine) — compute it on every bar above the if`);
    // Renames
    let fn = full;
    if (full === 'ta.vwap') fn = 'ta.vwapOf';
    else if (full === 'ta.tr') fn = 'ta.trOf';
    // Sources passed to inputs are names, not values.
    const a = args();
    if ((full === 'input' || full === 'input.source') && e.args[0]?.k === 'id' && SOURCES.has(e.args[0].name) && !this.lookup(e.args[0].name)) {
      fn = 'input.source';
      a[0] = JSON.stringify(e.args[0].name);
    }
    const n = named();
    return `__c(${++this.site}, ${fn}${[...a, n].filter((x) => x !== '').map((x) => `, ${x}`).join('')})`;
  }
}

/** Compiles TMScript (or Pine converted by importPine) to a runtime body. */
export function compileTms(src: string): CompileOut {
  const diags: Diag[] = [];
  const lines = logicalLines(src, diags);
  const ast = new Parser(lines, diags).program();
  const g = new Gen(diags);
  try {
    g.stmts(ast, 0);
  } catch (e) {
    diags.push({ line: 1, severity: 'error', msg: `Compiler error: ${(e as Error).message}` });
  }
  const top = [...g.scopes[0].values()].filter((s) => s.kind === 'let' || s.kind === 'var');
  g.unused(g.scopes[0]);
  if (!g.hasDecl && ast.length) diags.push({ line: 1, severity: 'warning', msg: 'Start the script with indicator("Name") or strategy("Name") — it is shown as an indicator meanwhile' });
  if (g.hasStrategy && !g.hasExit) diags.push({ line: 1, severity: 'info', msg: 'No strategy.exit / strategy.close: positions only end on a reversal. A stop (strategy.exit stop=…) also gives R-multiples in the Tester.' });
  // End of bar: history of top-level variables, then the debugger snapshot.
  const end = ast.length ? ast[ast.length - 1].line : 1;
  for (const s of top) if (g.histVars.has(s.name)) g.emit(`__f.push(${JSON.stringify(s.js)}, ${s.js});`, end, 0);
  if (top.length) g.emit(`__f.dbg({ ${top.map((s) => `${JSON.stringify(s.name)}: ${s.js}`).join(', ')} });`, end, 0);
  const lineMap = [0, ...g.out.map(([, l]) => l)];
  diags.sort((a, b) => a.line - b.line || (a.severity === 'error' ? -1 : 1));
  return { js: g.out.map(([t]) => t).join('\n'), lineMap, diags, vars: top.map((s) => s.name) };
}

// ── Language C: Pine Script importer ──
const V4_TA = 'sma ema rma wma vwma hma alma swma rsi macd bb bbw kc atr tr stdev variance dev highest lowest highestbars lowestbars change mom roc crossover crossunder cross rising falling stoch cci mfi wpr obv vwap supertrend dmi sar pivothigh pivotlow barssince valuewhen cum linreg correlation percentrank median'.split(' ');
const V4_MATH = 'abs max min round floor ceil sqrt pow log log10 exp sign avg sum sin cos tan atan todegrees toradians'.split(' ');
const V4_INPUT: Record<string, string> = { integer: 'int', float: 'float', bool: 'bool', source: 'source', string: 'string', color: 'color', resolution: 'timeframe', session: 'string', symbol: 'string', time: 'int' };
const UNSUPPORTED: Array<[RegExp, string]> = [
  [/\b(request\.security|security)\s*\(/, 'request.security (other symbols / timeframes) is not supported — the script runs on the chart symbol and timeframe'],
  [/\brequest\.\w+\s*\(/, 'request.* data calls are not supported'],
  [/\b(array|matrix|map)\.\w+/, 'arrays / matrices / maps are not supported'],
  [/\b(table|box|polyline)\.\w+/, 'tables / boxes / polylines are not supported (use label.new / line.new)'],
  [/^\s*(type|method)\s+\w+/, 'user-defined types and methods are not supported'],
  [/^\s*(import|export)\s+/, 'libraries (import / export) are not supported'],
  [/\bstrategy\.risk\./, 'strategy.risk.* rules are not supported'],
  [/\bticker\.\w+/, 'ticker.* (modified symbols) is not supported'],
];

/** Converts Pine Script (v4 or v5) to TMScript, line for line, and lists what cannot run. */
export function importPine(src: string): { code: string; notes: string[]; diags: Diag[]; version: number } {
  const notes: string[] = [];
  const diags: Diag[] = [];
  const vm = /\/\/\s*@version\s*=\s*(\d+)/.exec(src);
  const version = vm ? +vm[1] : 4;
  if (!vm) notes.push('No //@version line: treated as Pine v4 (function names are upgraded to v5).');
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const out = lines.map((raw, k) => {
    const ln = k + 1;
    // Strip comments for the checks, keep them in the output.
    const ci = raw.indexOf('//');
    let code = ci >= 0 ? raw.slice(0, ci) : raw;
    const comment = ci >= 0 ? raw.slice(ci) : '';
    for (const [re, msg] of UNSUPPORTED) if (re.test(code)) diags.push({ line: ln, severity: 'error', msg });
    if (/\bvarip\b/.test(code)) {
      code = code.replace(/\bvarip\b/g, 'var');
      notes.push(`Line ${ln}: varip treated as var (history is bar-by-bar here).`);
    }
    if (version < 5) {
      code = code.replace(/\bstudy\s*\(/g, 'indicator(');
      code = code.replace(new RegExp(`(^|[^.\\w])(${V4_TA.join('|')})\\s*\\(`, 'g'), (_m, p, f) => `${p}ta.${f}(`);
      code = code.replace(new RegExp(`(^|[^.\\w])(${V4_MATH.join('|')})\\s*\\(`, 'g'), (_m, p, f) => `${p}math.${f}(`);
      code = code.replace(/(^|[^.\w])tostring\s*\(/g, '$1str.tostring(');
      code = code.replace(/(^|[^.\w])(obv|vwap)\b(?!\s*\()/g, '$1ta.$2');
      const ti = /type\s*=\s*input\.(\w+)/.exec(code);
      if (ti && /\binput\s*\(/.test(code)) {
        code = code.replace(/\binput\s*\(/, `input.${V4_INPUT[ti[1]] ?? 'float'}(`).replace(/,\s*type\s*=\s*input\.\w+/, '');
      }
      if (/\bsecurity\s*\(/.test(code)) diags.push({ line: ln, severity: 'error', msg: 'security() is not supported' });
    }
    // transp= on plots / fills / bgcolor → color.new
    const tm = /,\s*transp\s*=\s*(\d+)/.exec(code);
    if (tm) {
      const cm = /color\s*=\s*([\w.#]+)/.exec(code);
      code = code.replace(/,\s*transp\s*=\s*\d+/, '');
      if (cm) code = code.replace(cm[0], `color=color.new(${cm[1]}, ${tm[1]})`);
      notes.push(`Line ${ln}: transp= moved into color.new().`);
    }
    // Pine v5 names that differ.
    code = code.replace(/\bta\.vwap\b(?!\s*\()/g, 'ta.vwap');
    if (/\b(timestamp|time_close|session\.|syminfo\.session|dividends\.|earnings\.|splits\.)/.test(code)) diags.push({ line: ln, severity: 'warning', msg: 'session / time-close / corporate-event values are not available' });
    if (/\bmax_bars_back\s*\(/.test(code)) code = code.replace(/^\s*max_bars_back\s*\(.*\)\s*$/, '');
    return code + comment;
  });
  return { code: out.join('\n'), notes, diags, version };
}

/** Compile any of the three languages to a runtime body + problems. */
export function compileSource(lang: Lang, src: string): CompileOut {
  if (lang === 'js') {
    const diags: Diag[] = [];
    const bad = syntaxLine(src);
    if (bad) diags.push({ line: bad, severity: 'error', msg: 'Brackets or quotes do not balance around here' });
    // Same rule as the indicator sandbox: no module loading from user code.
    if (usesDynamicImport(src)) diags.push({ line: Math.max(1, src.split('\n').findIndex((l) => /\bimport\b/.test(l)) + 1), severity: 'error', msg: 'import() / import.meta are not available to custom code' });
    if (!/\b(indicator|strategy)\s*\(/.test(src)) diags.push({ line: 1, severity: 'warning', msg: "Start the script with indicator('Name') or strategy('Name')" });
    const vars = [...src.matchAll(/watch\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    // Common slips from Pine habits.
    src.split('\n').forEach((l, k) => {
      const s = l.replace(/\/\/.*$/, '');
      if (/\b(close|open|high|low|volume)\s*\[\s*\d+\s*\]/.test(s)) diags.push({ line: k + 1, severity: 'error', msg: 'close[1] is TMScript / Pine syntax — in JavaScript use ref(close, 1) or bar(1).close' });
      if (/(^|[^=!<>:])=>|\band\b|\bor\b/.test(s) && /\b(and|or)\b/.test(s)) diags.push({ line: k + 1, severity: 'warning', msg: 'and / or are TMScript words — JavaScript uses && and ||' });
      if (/:=/.test(s)) diags.push({ line: k + 1, severity: 'error', msg: ':= is TMScript / Pine — JavaScript reassigns with =' });
    });
    return { js: src, diags, vars };
  }
  if (lang === 'pine') {
    const imp = importPine(src);
    const out = compileTms(imp.code);
    const diags = [...imp.diags, ...out.diags, ...imp.notes.map((m) => ({ line: Number(/Line (\d+)/.exec(m)?.[1] ?? 1), severity: 'info' as const, msg: m }))];
    diags.sort((a, b) => a.line - b.line);
    return { ...out, diags, converted: imp.code };
  }
  return compileTms(src);
}

export { API_BY_NAME };
