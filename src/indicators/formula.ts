/**
 * Safe evaluator for JSON indicator formulas ("ta.sma(ta.sub(high, low), len)").
 *
 * JSON indicators are data, so their formulas must not be able to run code: no `new Function`, no access to
 * globals, prototypes or the desktop bridge. Supported: numbers, strings, the given variables, calls of `ta.*`
 * functions (own properties only), `x.length`, `x[i]`, arrays `[a, b]`, unary - + !, arithmetic, comparisons,
 * && || and the ternary `c ? a : b`. Anything else is a parse error.
 */

type Node =
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'var'; name: string }
  | { k: 'ta'; name: string }
  | { k: 'len'; of: Node }
  | { k: 'idx'; of: Node; at: Node }
  | { k: 'call'; fn: string; args: Node[] }
  | { k: 'arr'; items: Node[] }
  | { k: 'un'; op: string; a: Node }
  | { k: 'bin'; op: string; a: Node; b: Node }
  | { k: 'tern'; c: Node; a: Node; b: Node };

const TOKEN = /\s*(?:(\d+\.?\d*(?:e[+-]?\d+)?|\.\d+(?:e[+-]?\d+)?)|([A-Za-z_][A-Za-z0-9_]*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(===|!==|==|!=|<=|>=|&&|\|\||[-+*/%<>!?:.,()[\]]))/y;

function tokenize(src: string): string[] {
  const out: string[] = [];
  TOKEN.lastIndex = 0;
  let i = 0;
  while (i < src.length) {
    if (/^\s+$/.test(src.slice(i))) break;
    TOKEN.lastIndex = i;
    const m = TOKEN.exec(src);
    if (!m) throw new Error(`unexpected character "${src[i]}" at ${i}`);
    out.push(m[1] ?? m[2] ?? m[3] ?? m[4]);
    i = TOKEN.lastIndex;
  }
  return out;
}

const BIN: Array<string[]> = [['||'], ['&&'], ['==', '!=', '===', '!=='], ['<', '>', '<=', '>='], ['+', '-'], ['*', '/', '%']];

/** Parses a formula; `vars` are the names it may read (besides `ta`). Throws on anything unsupported. */
export function parseFormula(src: string, vars: readonly string[]): Node {
  if (src.length > 4000) throw new Error('formula too long');
  const t = tokenize(src);
  let p = 0;
  const peek = () => t[p];
  const eat = (s?: string) => {
    const x = t[p];
    if (s !== undefined && x !== s) throw new Error(`expected "${s}" but found "${x ?? 'end'}"`);
    p++;
    return x;
  };
  const known = new Set(vars);
  let depth = 0;

  const expr = (): Node => {
    if (++depth > 64) throw new Error('formula nested too deeply');
    const c = bin(0);
    let r = c;
    if (peek() === '?') {
      eat('?');
      const a = expr();
      eat(':');
      r = { k: 'tern', c, a, b: expr() };
    }
    depth--;
    return r;
  };
  const bin = (lvl: number): Node => {
    if (lvl >= BIN.length) return unary();
    let a = bin(lvl + 1);
    while (BIN[lvl].includes(peek())) {
      const op = eat();
      a = { k: 'bin', op, a, b: bin(lvl + 1) };
    }
    return a;
  };
  const unary = (): Node => {
    const x = peek();
    if (x === '-' || x === '+' || x === '!') {
      eat();
      return { k: 'un', op: x, a: unary() };
    }
    return postfix(primary());
  };
  const args = (close: string): Node[] => {
    const out: Node[] = [];
    if (peek() !== close) {
      out.push(expr());
      while (peek() === ',') {
        eat(',');
        out.push(expr());
      }
    }
    eat(close);
    return out;
  };
  const postfix = (n: Node): Node => {
    for (;;) {
      if (peek() === '.') {
        eat('.');
        const name = eat();
        if (n.k === 'var' && n.name === 'ta' && /^[A-Za-z_]\w*$/.test(name ?? '')) n = { k: 'ta', name };
        else if (name === 'length') n = { k: 'len', of: n };
        else throw new Error(`".${name}" is not allowed (only ta.<function> and .length)`);
      } else if (peek() === '(') {
        if (n.k !== 'ta') throw new Error('only ta.<function>(…) can be called');
        eat('(');
        n = { k: 'call', fn: n.name, args: args(')') };
      } else if (peek() === '[') {
        if (n.k === 'var' && n.name === 'ta') throw new Error('ta cannot be indexed — call ta.<function>(…)');
        eat('[');
        const at = expr();
        eat(']');
        n = { k: 'idx', of: n, at };
      } else return n;
    }
  };
  const primary = (): Node => {
    const x = eat();
    if (x === undefined) throw new Error('unexpected end of formula');
    if (x === '(') {
      const e = expr();
      eat(')');
      return e;
    }
    if (x === '[') return { k: 'arr', items: args(']') };
    if (/^[\d.]/.test(x)) return { k: 'num', v: Number(x) };
    if (x[0] === '"' || x[0] === "'") return { k: 'str', v: x.slice(1, -1).replace(/\\(.)/g, '$1') };
    if (x === 'true' || x === 'false') return { k: 'num', v: x === 'true' ? 1 : 0 };
    if (x === 'NaN') return { k: 'num', v: NaN };
    if (x === 'ta' || known.has(x)) return { k: 'var', name: x };
    throw new Error(`unknown name "${x}"`);
  };

  const root = expr();
  if (p < t.length) throw new Error(`unexpected "${t[p]}"`);
  return root;
}

/** Evaluates a parsed formula. `ta` is the indicator library; only its own function properties are callable. */
export function evalFormula(n: Node, env: Record<string, unknown>, ta: Record<string, unknown>): unknown {
  const ev = (x: Node): unknown => {
    switch (x.k) {
      case 'num':
      case 'str':
        return x.v;
      case 'var':
        return x.name === 'ta' ? undefined : env[x.name];
      case 'ta':
        throw new Error(`ta.${x.name} must be called`);
      case 'len': {
        const v = ev(x.of);
        return Array.isArray(v) || typeof v === 'string' ? v.length : undefined;
      }
      case 'idx': {
        const v = ev(x.of);
        const i = Number(ev(x.at));
        return Array.isArray(v) && Number.isInteger(i) ? v[i] : undefined;
      }
      case 'call': {
        const f = Object.prototype.hasOwnProperty.call(ta, x.fn) ? ta[x.fn] : undefined;
        if (typeof f !== 'function') throw new Error(`ta.${x.fn} is not a function`);
        return (f as (...a: unknown[]) => unknown)(...x.args.map(ev));
      }
      case 'arr':
        return x.items.map(ev);
      case 'un': {
        const a = ev(x.a) as number;
        return x.op === '-' ? -a : x.op === '+' ? +a : !a;
      }
      case 'tern':
        return ev(x.c) ? ev(x.a) : ev(x.b);
      case 'bin': {
        if (x.op === '&&') return ev(x.a) && ev(x.b);
        if (x.op === '||') return ev(x.a) || ev(x.b);
        const a = ev(x.a) as number;
        const b = ev(x.b) as number;
        switch (x.op) {
          case '+': return a + b;
          case '-': return a - b;
          case '*': return a * b;
          case '/': return a / b;
          case '%': return a % b;
          case '<': return a < b;
          case '>': return a > b;
          case '<=': return a <= b;
          case '>=': return a >= b;
          case '==': case '===': return a === b;
          default: return a !== b;
        }
      }
    }
  };
  return ev(n);
}
