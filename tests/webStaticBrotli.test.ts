// The web server sends the build's pre-compressed Brotli copies (vite.config.ts → brotliAssets) to browsers that take br.
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import zlib from 'node:zlib';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { acceptsBrotli, serveStatic } from '../server/http';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const site = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-br-'));
  dirs.push(root);
  fs.mkdirSync(path.join(root, 'assets'));
  return root;
};
const req = (url: string, ae?: string, method = 'GET') => ({ url, method, headers: ae === undefined ? {} : { 'accept-encoding': ae } }) as unknown as IncomingMessage;

/** Runs serveStatic and collects the status, headers and body bytes. */
function serve(root: string, r: IncomingMessage): Promise<{ handled: boolean; status?: number; headers: Record<string, string>; body: Buffer }> {
  return new Promise((resolve) => {
    const sink = new PassThrough();
    const chunks: Buffer[] = [];
    let status: number | undefined;
    let headers: Record<string, string> = {};
    const res = Object.assign(sink, {
      writeHead(s: number, h: Record<string, string>) {
        status = s;
        headers = h;
        return res;
      },
    }) as unknown as ServerResponse;
    sink.on('data', (c: Buffer) => chunks.push(c));
    sink.on('finish', () => resolve({ handled: true, status, headers, body: Buffer.concat(chunks) }));
    const handled = serveStatic(root, r, res);
    if (!handled) resolve({ handled, headers, body: Buffer.alloc(0) });
  });
}

describe('pre-compressed static files', () => {
  it('reads Accept-Encoding: br listed with a non-zero q', () => {
    expect(acceptsBrotli(req('/', 'gzip, deflate, br, zstd'))).toBe(true);
    expect(acceptsBrotli(req('/', 'br;q=0.5'))).toBe(true);
    expect(acceptsBrotli(req('/', 'gzip, br;q=0'))).toBe(false);
    expect(acceptsBrotli(req('/', 'gzip'))).toBe(false);
    expect(acceptsBrotli(req('/', 'brotli'))).toBe(false);
    expect(acceptsBrotli(req('/'))).toBe(false);
  });

  it('sends the .br copy with Content-Encoding to a br browser, the plain file to others', async () => {
    const root = site();
    const js = 'export const x = ' + JSON.stringify('a'.repeat(5000)) + ';\n';
    fs.writeFileSync(path.join(root, 'assets', 'app-1.js'), js);
    fs.writeFileSync(path.join(root, 'assets', 'app-1.js.br'), zlib.brotliCompressSync(js));

    const br = await serve(root, req('/assets/app-1.js', 'gzip, br'));
    expect(br.headers['Content-Encoding']).toBe('br');
    expect(br.headers.Vary).toBe('Accept-Encoding');
    expect(br.headers['Content-Type']).toMatch(/javascript/);
    expect(Number(br.headers['Content-Length'])).toBe(br.body.length);
    expect(br.body.length).toBeLessThan(js.length);
    expect(zlib.brotliDecompressSync(br.body).toString()).toBe(js);
    expect(br.headers['Cache-Control']).toMatch(/immutable/);

    const plain = await serve(root, req('/assets/app-1.js', 'gzip'));
    expect(plain.headers['Content-Encoding']).toBeUndefined();
    expect(plain.headers.Vary).toBe('Accept-Encoding');
    expect(plain.body.toString()).toBe(js);
  });

  it('falls back to the plain file when there is no .br copy, or it is older than the file', async () => {
    const root = site();
    const f = path.join(root, 'assets', 'b.css');
    fs.writeFileSync(f, 'body{}'.repeat(400));
    let r = await serve(root, req('/assets/b.css', 'br'));
    expect(r.headers['Content-Encoding']).toBeUndefined();
    expect(r.body.toString()).toBe('body{}'.repeat(400));

    fs.writeFileSync(`${f}.br`, zlib.brotliCompressSync('stale'));
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(`${f}.br`, old, old);
    r = await serve(root, req('/assets/b.css', 'br'));
    expect(r.headers['Content-Encoding']).toBeUndefined();
  });

  it('HEAD sends the encoded headers and no body; images are never encoded', async () => {
    const root = site();
    fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html>' + 'x'.repeat(3000));
    fs.writeFileSync(path.join(root, 'index.html.br'), zlib.brotliCompressSync('<!doctype html>' + 'x'.repeat(3000)));
    const h = await serve(root, req('/', 'br', 'HEAD'));
    expect(h.headers['Content-Encoding']).toBe('br');
    expect(h.body.length).toBe(0);

    fs.writeFileSync(path.join(root, 'logo.png'), Buffer.alloc(2000, 1));
    fs.writeFileSync(path.join(root, 'logo.png.br'), zlib.brotliCompressSync(Buffer.alloc(2000, 1)));
    const png = await serve(root, req('/logo.png', 'br'));
    expect(png.headers['Content-Encoding']).toBeUndefined();
    expect(png.headers.Vary).toBeUndefined();
    expect(png.body.length).toBe(2000);
  });
});
