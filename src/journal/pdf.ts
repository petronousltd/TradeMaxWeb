/**
 * Minimal vector PDF writer (PDF 1.4, no dependencies): pages, text in Helvetica / Helvetica-Bold (WinAnsi), filled /
 * stroked rectangles, lines and polylines, with a top-left coordinate system in points. Used for the journal report.
 */

export type RGB = [number, number, number];
export const hex = (h: string): RGB => {
  const s = h.replace('#', '');
  const n = parseInt(s.length === 3 ? s.split('').map((c) => c + c).join('') : s, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

// Helvetica and Helvetica-Bold advance widths (1/1000 em) for ASCII 32–126 (Adobe AFM).
const W_REG = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const W_BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];

// Unicode → WinAnsi for the common typographic characters; anything else outside Latin-1 becomes "?".
const WIN: Record<string, number> = { '€': 0x80, '‚': 0x82, '„': 0x84, '…': 0x85, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '™': 0x99, '−': 0x2d, '×': 0xd7, '·': 0xb7, '≥': 0x3e, '≤': 0x3c, '→': 0x3e };
export function winAnsi(s: string): number[] {
  const out: number[] = [];
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (WIN[ch] !== undefined) out.push(WIN[ch]);
    else if (c >= 32 && c <= 126) out.push(c);
    else if (c >= 160 && c <= 255) out.push(c);
    else if (c === 9) out.push(32);
    else if (c >= 32) out.push(63);
  }
  return out;
}

export interface TextOpts {
  size?: number;
  bold?: boolean;
  color?: string;
  align?: 'left' | 'right' | 'center';
}

export class PdfDoc {
  readonly W: number;
  readonly H: number;
  private pages: string[] = [];
  private cur: string[] = [];

  constructor(width = 842, height = 595) {
    this.W = width;
    this.H = height;
  }

  get pageCount(): number {
    return this.pages.length + (this.cur.length ? 1 : 0);
  }

  newPage(): void {
    if (this.cur.length) this.pages.push(this.cur.join('\n'));
    this.cur = ['% page'];
  }

  measure(s: string, size = 10, bold = false): number {
    const w = bold ? W_BOLD : W_REG;
    let t = 0;
    for (const c of winAnsi(s)) t += c >= 32 && c <= 126 ? w[c - 32] : 556;
    return (t * size) / 1000;
  }

  /** Text whose BASELINE is at y (top-left coordinates); truncated with "…" when maxWidth is given. */
  text(x: number, y: number, s: string, o: TextOpts & { maxWidth?: number } = {}): void {
    if (!this.cur.length) this.newPage();
    const size = o.size ?? 10;
    let str = s;
    if (o.maxWidth && this.measure(str, size, o.bold) > o.maxWidth) {
      while (str.length > 1 && this.measure(str + '…', size, o.bold) > o.maxWidth) str = str.slice(0, -1);
      str += '…';
    }
    const w = this.measure(str, size, o.bold);
    const x0 = o.align === 'right' ? x - w : o.align === 'center' ? x - w / 2 : x;
    const [r, g, b] = hex(o.color ?? '#111827');
    const bytes = winAnsi(str)
      .map((c) => (c === 40 || c === 41 || c === 92 ? '\\' + String.fromCharCode(c) : c < 32 || c > 126 ? '\\' + c.toString(8).padStart(3, '0') : String.fromCharCode(c)))
      .join('');
    this.cur.push(`BT ${f(r)} ${f(g)} ${f(b)} rg /${o.bold ? 'F2' : 'F1'} ${f(size)} Tf ${f(x0)} ${f(this.H - y)} Td (${bytes}) Tj ET`);
  }

  rect(x: number, y: number, w: number, h: number, o: { fill?: string; stroke?: string; lineWidth?: number } = {}): void {
    if (!this.cur.length) this.newPage();
    const ops: string[] = ['q'];
    if (o.fill) ops.push(`${hex(o.fill).map(f).join(' ')} rg`);
    if (o.stroke) ops.push(`${hex(o.stroke).map(f).join(' ')} RG ${f(o.lineWidth ?? 0.5)} w`);
    ops.push(`${f(x)} ${f(this.H - y - h)} ${f(w)} ${f(h)} re ${o.fill && o.stroke ? 'B' : o.fill ? 'f' : 'S'}`, 'Q');
    this.cur.push(ops.join(' '));
  }

  line(x1: number, y1: number, x2: number, y2: number, o: { color?: string; width?: number; dash?: number[] } = {}): void {
    this.polyline(
      [
        [x1, y1],
        [x2, y2],
      ],
      o,
    );
  }

  polyline(pts: Array<[number, number]>, o: { color?: string; width?: number; dash?: number[]; fill?: string } = {}): void {
    if (pts.length < 2) return;
    if (!this.cur.length) this.newPage();
    const ops = ['q', `${hex(o.color ?? '#111827').map(f).join(' ')} RG`, `${f(o.width ?? 1)} w`, o.dash ? `[${o.dash.map(f).join(' ')}] 0 d` : '[] 0 d', '1 j'];
    if (o.fill) ops.push(`${hex(o.fill).map(f).join(' ')} rg`);
    ops.push(`${f(pts[0][0])} ${f(this.H - pts[0][1])} m`);
    for (const [x, y] of pts.slice(1)) ops.push(`${f(x)} ${f(this.H - y)} l`);
    ops.push(o.fill ? 'h f' : 'S', 'Q');
    this.cur.push(ops.join(' '));
  }

  /** The finished file. */
  toBytes(info: { title?: string } = {}): Uint8Array {
    const pages = [...this.pages, ...(this.cur.length ? [this.cur.join('\n')] : [])];
    if (!pages.length) pages.push('% empty');
    const objs: string[] = [];
    // 1 catalog, 2 pages, 3 font regular, 4 font bold, 5 info, then per page: page + contents.
    const pageIds = pages.map((_, i) => 6 + i * 2);
    objs[1] = `<< /Type /Catalog /Pages 2 0 R >>`;
    objs[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
    objs[3] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>`;
    objs[4] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>`;
    objs[5] = `<< /Producer (TradeMax) /Title (${(info.title ?? 'Report').replace(/[^\x20-\x7e]/g, '').replace(/[()\\]/g, '')}) >>`;
    const streams: Record<number, string> = {};
    pages.forEach((content, i) => {
      const pid = pageIds[i];
      objs[pid] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f(this.W)} ${f(this.H)}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pid + 1} 0 R >>`;
      streams[pid + 1] = content;
    });
    // Content streams are pure ASCII (non-ASCII text is octal-escaped), so string length = byte length.
    let out = '%PDF-1.4\n%âãÏÓ\n';
    const offsets: number[] = [];
    const n = 6 + pages.length * 2;
    for (let id = 1; id < n; id++) {
      offsets[id] = out.length;
      if (streams[id] !== undefined) {
        const s = streams[id];
        out += `${id} 0 obj\n<< /Length ${s.length} >>\nstream\n${s}\nendstream\nendobj\n`;
      } else out += `${id} 0 obj\n${objs[id]}\nendobj\n`;
    }
    const xref = out.length;
    out += `xref\n0 ${n}\n0000000000 65535 f \n`;
    for (let id = 1; id < n; id++) out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
    out += `trailer\n<< /Size ${n} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    const bytes = new Uint8Array(out.length);
    for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 0xff;
    return bytes;
  }
}

function f(x: number): string {
  return Number.isFinite(x) ? (Math.round(x * 100) / 100).toString() : '0';
}
