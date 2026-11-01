// Continuous market recorder storage (Sierra-style depth history on disk).
// The renderer streams NDJSON lines (same format as src/workflow/recorder.ts) in batches; each recording
// session is written as one gzip file: <root>/<SYMBOL>/<YYYY-MM-DD>_<HHMMSS>.ndjson.gz, rolled every
// `rollMinutes` so files stay a manageable size. Pure Node (fs/zlib/path), no Electron imports.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const SAFE = /[^A-Za-z0-9._-]+/g;

function createRecorderStore({ root, rollMinutes = 60 }) {
  let stream; // { gzip, file, opened, symbol, header }

  const pad = (n) => String(n).padStart(2, '0');

  function open(symbol, header) {
    close();
    const d = new Date();
    const dir = path.join(root, String(symbol || 'feed').replace(SAFE, '_'));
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
    gzip.write(JSON.stringify(header) + '\n');
    stream = { gzip, file, opened: Date.now(), symbol, header };
    return file;
  }

  /** Appends NDJSON lines (strings without newline). Rolls to a new file after rollMinutes. */
  function append(lines) {
    if (!stream || !Array.isArray(lines) || !lines.length) return;
    if (Date.now() - stream.opened > rollMinutes * 60_000) open(stream.symbol, { ...stream.header, startedAt: Date.now() });
    stream.gzip.write(lines.join('\n') + '\n');
  }

  function close() {
    if (stream) stream.gzip.end();
    stream = undefined;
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
    if (!p.startsWith(path.resolve(root) + path.sep)) throw new Error('invalid recording id');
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
