/**
 * Dedicated Web Worker that runs one user-supplied script (a custom .js indicator or a plugin).
 * Spawned by SandboxClient as an inline (blob:) worker, so it inherits the page's CSP and works when the
 * app is loaded from file://. The reply channel is captured first; lockdown() then removes network,
 * storage, messaging and code-compiling globals before the first user script is evaluated.
 */
import { lockdown, Sandbox } from './sandboxCore';
import type { SandboxReply, SandboxRequest } from './protocol';

/** Minimal worker-scope typing (the project compiles against the DOM lib, not "webworker"). */
interface WorkerScope {
  addEventListener(type: 'message', cb: (e: MessageEvent<SandboxRequest>) => void): void;
  postMessage(msg: SandboxReply, transfer?: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;
const post = scope.postMessage.bind(scope);
const sandbox = new Sandbox();
scope.addEventListener('message', (e) => {
  const { reply, transfer } = sandbox.handle(e.data);
  post(reply, transfer);
});
lockdown(scope);
