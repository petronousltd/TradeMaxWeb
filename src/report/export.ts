/**
 * Report exports: one ReportDoc (built by src/ui/reportMount.ts from what the report shows) written as
 *  - HTML: a self-contained, printable page (inline SVG charts, light theme);
 *  - Excel (.xlsx) and Word (.docx): Office Open XML written here (tiny zip writer, no library);
 *  - PowerPoint (.pptx): pptxgenjs (loaded on demand), with native, editable charts;
 *  - PDF: the HTML printed by the desktop app (window.trademaxDesktop.reportPdf), else the browser's print dialog.
 */

export interface DocTable {
  title: string;
  head: string[];
  rows: Array<Array<string | number>>;
}
export interface ReportDoc {
  title: string;
  subtitle: string;
  generated: string;
  verdict: string;
  /** [label, value, detail]. */
  kpis: Array<[string, string, string]>;
  equity: Array<[number, number]>;
  startBalance: number;
  from: number;
  to: number;
  monthly: Array<[string, number]>;
  insights: string[];
  steps: string[];
  ai?: string;
  tables: DocTable[];
  trades: DocTable;
  note: string;
}

// ── Zip (stored, no compression) ───────────────────────────────────────────────

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(d: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < d.length; i++) c = CRC[(c ^ d[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
/** A zip archive of the files, stored (method 0), UTF-8 names. */
export function zip(files: Array<{ name: string; data: string | Uint8Array }>): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
    const crc = crc32(data);
    const loc = new DataView(new ArrayBuffer(30));
    loc.setUint32(0, 0x04034b50, true);
    loc.setUint16(4, 20, true);
    loc.setUint16(6, 0x0800, true);
    loc.setUint16(8, 0, true);
    loc.setUint32(14, crc, true);
    loc.setUint32(18, data.length, true);
    loc.setUint32(22, data.length, true);
    loc.setUint16(26, name.length, true);
    parts.push(new Uint8Array(loc.buffer), name, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true);
    cen.setUint16(4, 20, true);
    cen.setUint16(6, 20, true);
    cen.setUint16(8, 0x0800, true);
    cen.setUint32(16, crc, true);
    cen.setUint32(20, data.length, true);
    cen.setUint32(24, data.length, true);
    cen.setUint16(28, name.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const cdSize = central.reduce((s, p) => s + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of all) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const xml = (s: string | number) =>
  String(s)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

// ── Excel ───────────────────────────────────────────────────────────────────

export interface Sheet {
  name: string;
  rows: Array<Array<string | number>>;
}
const colName = (i: number) => {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};
/** .xlsx bytes; the first row of each sheet is bold (style 1). Numbers stay numbers. */
export function xlsx(sheets: Sheet[]): Uint8Array {
  const safe = sheets.map((s, i) => ({ ...s, name: (s.name.replace(/[[\]:*?/\\]/g, ' ').slice(0, 31) || `Sheet${i + 1}`).trim() }));
  const files: Array<{ name: string; data: string }> = [
    {
      name: '[Content_Types].xml',
      data: `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${safe.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`,
    },
    { name: '_rels/.rels', data: `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    {
      name: 'xl/workbook.xml',
      data: `${XML_HEAD}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${safe.map((s, i) => `<sheet name="${xml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${safe.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${safe.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    },
    {
      name: 'xl/styles.xml',
      data: `${XML_HEAD}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf fontId="0" xfId="0"/><xf fontId="1" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
    },
  ];
  safe.forEach((s, si) => {
    const widths = s.rows[0]?.map((_, c) => Math.min(60, Math.max(8, ...s.rows.slice(0, 200).map((r) => String(r[c] ?? '').length + 2)))) ?? [];
    const rows = s.rows
      .map(
        (r, ri) =>
          `<row r="${ri + 1}">${r
            .map((v, ci) => {
              const ref = `${colName(ci)}${ri + 1}`;
              const st = ri === 0 ? ' s="1"' : '';
              return typeof v === 'number' && Number.isFinite(v) ? `<c r="${ref}"${st}><v>${v}</v></c>` : `<c r="${ref}"${st} t="inlineStr"><is><t xml:space="preserve">${xml(v ?? '')}</t></is></c>`;
            })
            .join('')}</row>`,
      )
      .join('');
    files.push({
      name: `xl/worksheets/sheet${si + 1}.xml`,
      data: `${XML_HEAD}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>${widths.length ? `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>` : ''}<sheetData>${rows}</sheetData></worksheet>`,
    });
  });
  return zip(files);
}

// ── Word ────────────────────────────────────────────────────────────────────

/** .docx bytes: title, verdict, KPI table, insights, steps, AI text, the tables (trades capped at 300 rows). */
export function docx(d: ReportDoc): Uint8Array {
  const run = (t: string, o: { b?: boolean; sz?: number; color?: string } = {}) =>
    `<w:r><w:rPr>${o.b ? '<w:b/>' : ''}${o.color ? `<w:color w:val="${o.color}"/>` : ''}<w:sz w:val="${o.sz ?? 20}"/></w:rPr><w:t xml:space="preserve">${xml(t)}</w:t></w:r>`;
  const para = (t: string, o: { b?: boolean; sz?: number; color?: string; after?: number } = {}) => `<w:p><w:pPr><w:spacing w:after="${o.after ?? 100}"/></w:pPr>${run(t, o)}</w:p>`;
  const h = (t: string) => para(t, { b: true, sz: 28, color: '0F6B5C', after: 120 });
  const bullet = (t: string) => `<w:p><w:pPr><w:ind w:left="360" w:hanging="240"/><w:spacing w:after="60"/></w:pPr>${run(`•  ${t}`)}</w:p>`;
  const table = (t: DocTable, max = 300) => {
    const cell = (v: string | number, b = false) => `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/></w:tcPr><w:p><w:pPr><w:spacing w:after="0"/></w:pPr>${run(String(v), { b, sz: 16 })}</w:p></w:tc>`;
    const border = '<w:tblBorders><w:top w:val="single" w:sz="4" w:color="CCCCCC"/><w:bottom w:val="single" w:sz="4" w:color="CCCCCC"/><w:insideH w:val="single" w:sz="2" w:color="DDDDDD"/></w:tblBorders>';
    return `${para(t.title, { b: true, sz: 22, after: 60 })}<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/>${border}</w:tblPr><w:tr>${t.head.map((x) => cell(x, true)).join('')}</w:tr>${t.rows
      .slice(0, max)
      .map((r) => `<w:tr>${r.map((v) => cell(v)).join('')}</w:tr>`)
      .join('')}</w:tbl>${t.rows.length > max ? para(`… ${t.rows.length - max} more rows in the Excel export.`, { sz: 16 }) : para('')}`;
  };
  const ai = d.ai
    ? d.ai
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .map((l) => {
          const s = l.trim().replace(/\*\*/g, '');
          return /^#{1,4}\s/.test(s) ? para(s.replace(/^#+\s*/, ''), { b: true, sz: 22, after: 60 }) : /^([-*•]|\d+[.)])\s/.test(s) ? bullet(s.replace(/^([-*•]|\d+[.)])\s+/, '')) : para(s);
        })
        .join('')
    : '';
  const body = [
    para(d.title, { b: true, sz: 40, color: '0F6B5C', after: 60 }),
    para(d.subtitle, { sz: 20, color: '555555', after: 60 }),
    para(d.generated, { sz: 16, color: '888888', after: 240 }),
    h('Verdict'),
    para(d.verdict),
    h('Key figures'),
    table({ title: '', head: ['Measure', 'Value', 'Detail'], rows: d.kpis }),
    d.insights.length ? h('Insights') + d.insights.map(bullet).join('') : '',
    d.steps.length ? h('Suggestions') + d.steps.map(bullet).join('') : '',
    ai ? h('AI analyst') + ai : '',
    h('Breakdown'),
    ...d.tables.map((t) => table(t)),
    h('Trades'),
    table(d.trades),
    para(d.note, { sz: 16, color: '888888' }),
  ].join('');
  return zip([
    {
      name: '[Content_Types].xml',
      data: `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    },
    { name: '_rels/.rels', data: `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>` },
    {
      name: 'word/document.xml',
      data: `${XML_HEAD}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1000" w:right="900" w:bottom="1000" w:left="900" w:header="500" w:footer="500" w:gutter="0"/></w:sectPr></w:body></w:document>`,
    },
  ]);
}

// ── HTML ────────────────────────────────────────────────────────────────────

const he = (s: string | number) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function svgLine(pts: Array<[number, number]>, x0: number, x1: number, base: number, color: string): string {
  if (pts.length < 2) return '';
  const W = 900;
  const H = 260;
  const L = 70;
  const R = 12;
  const T = 12;
  const B = 26;
  const ys = pts.map((p) => p[1]).concat(base);
  let lo = Math.min(...ys);
  let hi = Math.max(...ys);
  if (hi === lo) hi = lo + 1;
  const pad = (hi - lo) * 0.06;
  lo -= pad;
  hi += pad;
  const x = (t: number) => L + ((t - x0) / Math.max(1, x1 - x0)) * (W - L - R);
  const y = (v: number) => T + ((hi - v) / (hi - lo)) * (H - T - B);
  let d = `M${x(pts[0][0]).toFixed(1)},${y(pts[0][1]).toFixed(1)}`;
  for (let i = 1; i < pts.length; i++) d += ` H${x(pts[i][0]).toFixed(1)} V${y(pts[i][1]).toFixed(1)}`;
  let g = '';
  for (let k = 0; k <= 4; k++) {
    const v = lo + ((hi - lo) * k) / 4;
    g += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#e3e7e5"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end" font-size="11" fill="#5d6b64">$${Math.round(v).toLocaleString('en-US')}</text>`;
  }
  for (let k = 0; k <= 5; k++) {
    const t = x0 + ((x1 - x0) * k) / 5;
    g += `<text x="${x(t)}" y="${H - 6}" text-anchor="middle" font-size="11" fill="#5d6b64">${new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })}</text>`;
  }
  g += `<line x1="${L}" x2="${W - R}" y1="${y(base)}" y2="${y(base)}" stroke="#8a948f" stroke-dasharray="4 4"/>`;
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Account balance">${g}<path d="${d}" fill="none" stroke="${color}" stroke-width="2.2"/></svg>`;
}
function svgBars(rows: Array<[string, number]>): string {
  if (!rows.length) return '';
  const W = 900;
  const H = 200;
  const max = Math.max(...rows.map(([, v]) => Math.abs(v)), 1e-9);
  const bw = (W - 40) / rows.length;
  const mid = H / 2;
  return `<svg viewBox="0 0 ${W} ${H + 20}" width="100%" role="img" aria-label="Monthly returns"><line x1="20" x2="${W - 20}" y1="${mid}" y2="${mid}" stroke="#8a948f"/>${rows
    .map(([k, v], i) => {
      const h = (Math.abs(v) / max) * (mid - 18);
      const x = 20 + i * bw + 4;
      return `<rect x="${x}" y="${v >= 0 ? mid - h : mid}" width="${Math.max(4, bw - 8)}" height="${h}" fill="${v >= 0 ? '#12805f' : '#c2413a'}"/><text x="${x + (bw - 8) / 2}" y="${v >= 0 ? mid - h - 4 : mid + h + 12}" text-anchor="middle" font-size="11" fill="#18211d">${v >= 0 ? '+' : ''}${v.toFixed(1)}%</text><text x="${x + (bw - 8) / 2}" y="${H + 14}" text-anchor="middle" font-size="11" fill="#5d6b64">${he(k)}</text>`;
    })
    .join('')}</svg>`;
}

export function reportHtml(d: ReportDoc, mdHtml?: string): string {
  const table = (t: DocTable, max = 2000) =>
    `<h3>${he(t.title)}</h3><div class="tw"><table><thead><tr>${t.head.map((x) => `<th>${he(x)}</th>`).join('')}</tr></thead><tbody>${t.rows
      .slice(0, max)
      .map((r) => `<tr>${r.map((v) => `<td>${he(v)}</td>`).join('')}</tr>`)
      .join('')}</tbody></table></div>${t.rows.length > max ? `<p class="muted">… ${t.rows.length - max} more rows in the Excel export.</p>` : ''}`;
  const up = d.equity.length ? d.equity[d.equity.length - 1][1] >= d.startBalance : true;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${he(d.title)}</title><style>
body{margin:0;background:#f4f6f5;color:#18211d;font:14px/1.5 "Segoe UI",system-ui,sans-serif}
.wrap{max-width:1100px;margin:0 auto;padding:28px 20px 48px}
h1{font-size:26px;margin:0 0 4px;color:#0f6b5c}h2{font-size:18px;margin:28px 0 10px;color:#0f6b5c;border-bottom:2px solid #d9e0dc;padding-bottom:4px}h3{font-size:14px;margin:18px 0 6px}
.muted{color:#5d6b64;font-size:12px}.verdict{background:#fff;border:1px solid #d9e0dc;border-left:4px solid #0f6b5c;border-radius:8px;padding:12px 14px}
.kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:8px}.kpi{background:#fff;border:1px solid #d9e0dc;border-radius:8px;padding:9px 11px}.kpi span{display:block;font-size:11px;color:#5d6b64}.kpi b{font:600 18px/1.2 Consolas,monospace}.kpi small{display:block;font-size:11px;color:#5d6b64}
.card{background:#fff;border:1px solid #d9e0dc;border-radius:10px;padding:12px;margin:10px 0}
.tw{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:12px;background:#fff}th,td{padding:5px 8px;border-bottom:1px solid #e6ebe8;text-align:right;white-space:nowrap}th{background:#eef2f0;font-size:11px;text-transform:uppercase;letter-spacing:.04em}th:first-child,td:first-child{text-align:left}
ul,ol{padding-left:20px}li{margin:3px 0}.ai h4{color:#0f6b5c;margin:10px 0 4px}
@media print{body{background:#fff}.card,.kpi,.verdict{break-inside:avoid}h2{break-after:avoid}tr{break-inside:avoid}}
</style></head><body><div class="wrap">
<h1>${he(d.title)}</h1><div class="muted">${he(d.subtitle)} · ${he(d.generated)}</div>
<h2>Verdict</h2><div class="verdict">${he(d.verdict)}</div>
<h2>Key figures</h2><div class="kpis">${d.kpis.map(([l, v, s]) => `<div class="kpi"><span>${he(l)}</span><b>${he(v)}</b><small>${he(s)}</small></div>`).join('')}</div>
<h2>Account balance</h2><div class="card">${svgLine(d.equity, d.from, d.to, d.startBalance, up ? '#12805f' : '#c2413a')}</div>
${d.monthly.length ? `<h2>Monthly returns</h2><div class="card">${svgBars(d.monthly)}</div>` : ''}
${d.insights.length ? `<h2>Insights</h2><ul>${d.insights.map((x) => `<li>${he(x)}</li>`).join('')}</ul>` : ''}
${d.steps.length ? `<h2>Suggestions</h2><ol>${d.steps.map((x) => `<li>${he(x)}</li>`).join('')}</ol>` : ''}
${mdHtml ? `<h2>AI analyst</h2><div class="card ai">${mdHtml}</div>` : ''}
<h2>Breakdown</h2>${d.tables.map((t) => table(t)).join('')}
<h2>Trades</h2>${table(d.trades)}
<p class="muted">${he(d.note)}</p></div></body></html>`;
}

// ── PowerPoint ──────────────────────────────────────────────────────────────

/** .pptx Blob via pptxgenjs (16:9): title, verdict + KPIs, balance chart, monthly chart, insights, suggestions, AI, tables. */
export async function pptx(d: ReportDoc): Promise<Blob> {
  const { default: PptxGenJS } = await import('pptxgenjs');
  const p = new PptxGenJS();
  p.layout = 'LAYOUT_WIDE';
  p.title = d.title;
  const ACC = '0F6B5C';
  const title = (s: ReturnType<typeof p.addSlide>, t: string) => s.addText(t, { x: 0.5, y: 0.3, w: 12.3, h: 0.6, fontSize: 24, bold: true, color: ACC, fontFace: 'Segoe UI' });
  const s1 = p.addSlide();
  s1.background = { color: 'F4F6F5' };
  s1.addText(d.title, { x: 0.7, y: 2.2, w: 12, h: 1, fontSize: 36, bold: true, color: ACC, fontFace: 'Segoe UI' });
  s1.addText(d.subtitle, { x: 0.7, y: 3.3, w: 12, h: 0.8, fontSize: 16, color: '444444', fontFace: 'Segoe UI' });
  s1.addText(d.generated, { x: 0.7, y: 4.1, w: 12, h: 0.4, fontSize: 12, color: '888888', fontFace: 'Segoe UI' });

  const s2 = p.addSlide();
  title(s2, 'Verdict and key figures');
  s2.addText(d.verdict, { x: 0.5, y: 1.0, w: 12.3, h: 1.3, fontSize: 13, color: '18211D', fontFace: 'Segoe UI', valign: 'top' });
  d.kpis.slice(0, 12).forEach(([l, v, sub], i) => {
    const x = 0.5 + (i % 4) * 3.1;
    const y = 2.5 + Math.floor(i / 4) * 1.55;
    s2.addShape(p.ShapeType.roundRect, { x, y, w: 2.95, h: 1.4, fill: { color: 'FFFFFF' }, line: { color: 'D9E0DC' }, rectRadius: 0.08 });
    s2.addText([
      { text: l, options: { fontSize: 11, color: '5D6B64', breakLine: true } },
      { text: v, options: { fontSize: 20, bold: true, color: '18211D', breakLine: true } },
      { text: sub, options: { fontSize: 10, color: '5D6B64' } },
    ], { x: x + 0.1, y: y + 0.05, w: 2.75, h: 1.3, fontFace: 'Segoe UI', valign: 'top' });
  });

  if (d.equity.length > 1) {
    const s3 = p.addSlide();
    title(s3, 'Account balance');
    const step = Math.max(1, Math.ceil(d.equity.length / 150));
    const pts = d.equity.filter((_, i) => i % step === 0 || i === d.equity.length - 1);
    s3.addChart(p.ChartType.line, [{ name: 'Balance', labels: pts.map(([t]) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })), values: pts.map(([, v]) => Math.round(v * 100) / 100) }], {
      x: 0.5, y: 1.1, w: 12.3, h: 5.8, lineSize: 2, lineDataSymbol: 'none', chartColors: [ACC], valAxisLabelFormatCode: '$#,##0', catAxisLabelFrequency: String(Math.max(1, Math.round(pts.length / 8))), showLegend: false,
    });
  }
  if (d.monthly.length) {
    const s4 = p.addSlide();
    title(s4, 'Monthly returns (%)');
    s4.addChart(p.ChartType.bar, [{ name: 'Return %', labels: d.monthly.map(([m]) => m), values: d.monthly.map(([, v]) => Math.round(v * 100) / 100) }], {
      x: 0.5, y: 1.1, w: 12.3, h: 5.8, barDir: 'col', chartColors: [ACC], showValue: true, dataLabelFormatCode: '0.0"%"', showLegend: false, valAxisLabelFormatCode: '0"%"',
    });
  }
  const bullets = (t: string, items: string[]) => {
    if (!items.length) return;
    for (let i = 0; i < items.length; i += 7) {
      const s = p.addSlide();
      title(s, i ? `${t} (continued)` : t);
      s.addText(items.slice(i, i + 7).map((x) => ({ text: x, options: { bullet: true, breakLine: true } })), { x: 0.6, y: 1.1, w: 12.1, h: 5.9, fontSize: 15, color: '18211D', fontFace: 'Segoe UI', valign: 'top', paraSpaceAfter: 8 });
    }
  };
  bullets('Insights', d.insights);
  bullets('Suggestions', d.steps);
  if (d.ai) bullets('AI analyst', d.ai.split(/\r?\n/).map((l) => l.trim().replace(/\*\*/g, '').replace(/^#+\s*/, '').replace(/^([-*•]|\d+[.)])\s+/, '')).filter(Boolean));
  const tableSlide = (t: DocTable, maxRows = 14) => {
    for (let i = 0; i < Math.min(t.rows.length, maxRows * 2); i += maxRows) {
      const s = p.addSlide();
      title(s, i ? `${t.title} (continued)` : t.title);
      const rows = [t.head.map((h) => ({ text: h, options: { bold: true, fill: { color: 'EEF2F0' } } })), ...t.rows.slice(i, i + maxRows).map((r) => r.map((v) => ({ text: String(v) })))];
      s.addTable(rows, { x: 0.5, y: 1.1, w: 12.3, fontSize: 10, fontFace: 'Segoe UI', border: { type: 'solid', pt: 0.5, color: 'D9E0DC' }, autoPage: false });
    }
  };
  for (const t of d.tables) tableSlide(t);
  tableSlide({ ...d.trades, title: `${d.trades.title} (latest 28)`, rows: d.trades.rows.slice(0, 28) });
  const out = await p.write({ outputType: 'blob' });
  return out as Blob;
}
