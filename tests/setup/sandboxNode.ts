/**
 * Vitest setup: runs the real sandbox worker (src/sandbox/sandbox.worker.ts, bundled with esbuild) in a
 * node worker thread, so custom indicators and plugins execute isolated from the test's own globals
 * exactly as they do in a browser Web Worker. A small shim maps `self.postMessage` /
 * `self.addEventListener('message')` onto the thread's parentPort.
 */
import { buildSync } from 'esbuild';
import { Worker } from 'node:worker_threads';
import { SandboxPort, setSandboxFactory } from '../../src/sandbox/client';

const SHIM = `
const { parentPort } = require('node:worker_threads');
globalThis.self = globalThis;
globalThis.postMessage = (m, t) => parentPort.postMessage(m, t);
globalThis.addEventListener = (type, cb) => { if (type === 'message') parentPort.on('message', (data) => cb({ data })); };
`;

let code: string | undefined;
function bundle(): string {
  code ??=
    SHIM +
    buildSync({ entryPoints: ['src/sandbox/sandbox.worker.ts'], bundle: true, format: 'cjs', platform: 'neutral', target: 'es2022', write: false }).outputFiles[0].text;
  return code;
}

export function nodeSandboxPort(): SandboxPort {
  const w = new Worker(bundle(), { eval: true });
  w.unref();
  let alive = true;
  return {
    post: (m, t) => w.postMessage(m, t as never),
    listen(onMessage, onError) {
      w.on('message', onMessage);
      w.on('error', (e) => onError(e.message));
      w.on('exit', () => alive && onError('worker exited'));
    },
    terminate() {
      alive = false;
      void w.terminate();
    },
  };
}

setSandboxFactory(nodeSandboxPort);
