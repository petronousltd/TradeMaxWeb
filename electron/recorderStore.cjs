// Continuous market recorder storage (Sierra-style depth history on disk).
// The renderer streams NDJSON lines (same format as src/workflow/recorder.ts) in batches; each recording
// session is written as one gzip file: <root>/<SYMBOL>/<YYYY-MM-DD>_<HHMMSS>.ndjson.gz, rolled every
// `rollMinutes` so files stay a manageable size. Pure Node (fs/zlib/path), no Electron imports.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const SAFE = /[^A-Za-z0-9._-]+/g;
const MAX_HEADER = 64 * 1024;
const MAX_BATCH_LINES = 50_000;
const MAX_BATCH_BYTES = 16 * 1024 * 1024;
const MAX_LINE = 1024 * 1024;

function createRecorderStore({ root, rollMinutes = 60 }) {
  let stream; // { gzip, file, opened, symbol, header }

  const pad = (n) => String(n).padStart(2, '0');

  function open(symbol, header) {
    close();
    const d = new Date();
    // '.'/'..' would escape the recordings folder; a header is a small metadata object.
    const sym = String(symbol || 'feed').replace(SAFE, '_').replace(/^\.+/, '_').slice(0, 64) || 'feed';
    const head = JSON.stringify(header && typeof header === 'object' ? header : {});
    if (head.length > MAX_HEADER) throw new Error('recording header too large');
    const dir = path.join(root, sym);
    fs.mkdirSync(dir, { recursive: true });
    const name = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.ndjson.gz`;
    const file = path.join(dir, name);
    const gzip = zlib.createGzip({ level: 6 });
    const out = fs.createWriteStream(file);
    // A full / locked disk must not crash the main process with an unhandled 'error': stop recording instead.
    const fail = () => {
      if (stream && stream.gzip === gzip) stream = undefined;
      try {
        gzip.destroy();
        out.destroy();
      } catch {
        /* already closed */
      }
    };
    out.on('error', fail);
    gzip.on('error', fail);
    gzip.pipe(out);
    gzip.write(head + '\n');
    // Settles once the last gzip block is on disk (or the file failed), so a quit can wait for it.
    const done = new Promise((resolve) => {
      out.on('finish', resolve);
      out.on('close', resolve);
    });
    stream = { gzip, out, done, file, opened: Date.now(), symbol: sym, header: JSON.parse(head) };
    return file;
  }

  /** Appends NDJSON lines (strings without newline). Rolls to a new file after rollMinutes. */
  function append(lines) {
    if (!stream || !Array.isArray(lines) || !lines.length || lines.length > MAX_BATCH_LINES) return;
    // Each line is one NDJSON record: strings only, no embedded newline, bounded batch size.
    let bytes = 0;
    for (const l of lines) {
      if (typeof l !== 'string' || l.length > MAX_LINE || l.includes('\n')) return;
      bytes += l.length;
    }
    if (bytes > MAX_BATCH_BYTES) return;
    if (Date.now() - stream.opened > rollMinutes * 60_000) open(stream.symbol, { ...stream.header, startedAt: Date.now() });
    stream.gzip.write(lines.join('\n') + '\n');
  }

  /** Ends the open recording; the promise resolves when its output file is fully written. */
  function close() {
    const s = stream;
    stream = undefined;
    if (!s) return Promise.resolve();
    s.gzip.end();
    return s.done;
  }

  /** All recordings, newest first. */
  function list() {
    if (!fs.existsSync(root)) return [];
    const out = [];
    for (const sym of fs.readdirSync(root, { withFileTypes: true })) {
      if (!sym.isDirectory()) continue;
      for (const f of fs.readdirSync(path.join(root, sym.name))) {
        if (!f.endsWith('.ndjson.gz')) continue;
        const st = fs.statSync(path.join(root, sym.name, f));
        out.push({ id: `${sym.name}/${f}`, symbol: sym.name, file: f, bytes: st.size, modified: st.mtimeMs });
      }
    }
    return out.sort((a, b) => b.modified - a.modified);
  }

  /** Resolves an id from list() to a path inside root (rejects traversal). */
  function resolve(id) {
    const p = path.resolve(root, String(id));
    if (!p.startsWith(path.resolve(root) + path.sep) || !p.endsWith('.ndjson.gz')) throw new Error('invalid recording id');
    return p;
  }

  const read = (id) => fs.readFileSync(resolve(id));

  function remove(id) {
    if (stream && resolve(id) === stream.file) close();
    fs.rmSync(resolve(id));
  }

  return { open, append, close, list, read, remove, root, current: () => stream?.file };
}

module.exports = { createRecorderStore };
