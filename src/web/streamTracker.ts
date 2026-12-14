/**
 * Server-side streams this page has open (CCXT feeds, vendor connectors, the tape recorder). When the web socket
 * drops, the server stops them; on reconnect the page re-opens exactly these instead of reloading itself, so open
 * windows, scroll positions and unsaved inputs survive a network blip, a laptop sleep or a proxy timeout.
 *
 * Open / close pairs (electron/preload.cjs):
 *   ccxt-start(req{sid,…})   ↔ ccxt-stop(req{sid})        key = sid (the client picks it, so replies keep matching)
 *   vendor-open(id, …)       ↔ vendor-close(id)  (send)   key = id
 *   rec-open(symbol, header) ↔ rec-close()               one recorder per page
 */

export const STATEFUL: ReadonlySet<string> = new Set(['ccxt-start', 'vendor-open', 'rec-open']);

export interface StreamTracker {
  /** Call for every invoke (opens and closes are recognised; everything else is ignored). */
  invoked(ch: string, args: readonly unknown[]): void;
  /** Call for every one-way send (vendor-close is a send). */
  sent(ch: string, args: readonly unknown[]): void;
  /** The open streams to re-open after a reconnect, in the order they were opened. */
  open(): Array<[string, unknown[]]>;
}

const sidOf = (a: unknown): string => String((a as { sid?: unknown } | undefined)?.sid ?? '');

export function createStreamTracker(): StreamTracker {
  const live = new Map<string, [string, unknown[]]>();
  const close = (ch: string, args: readonly unknown[]) => {
    if (ch === 'ccxt-stop') live.delete(`ccxt:${sidOf(args[0])}`);
    else if (ch === 'vendor-close') live.delete(`vendor:${String(args[0])}`);
    else if (ch === 'rec-close') live.delete('rec');
  };
  return {
    invoked(ch, args) {
      if (ch === 'ccxt-start') {
        const sid = sidOf(args[0]);
        if (sid) live.set(`ccxt:${sid}`, [ch, [...args]]);
      } else if (ch === 'vendor-open') live.set(`vendor:${String(args[0])}`, [ch, [...args]]);
      else if (ch === 'rec-open') live.set('rec', [ch, [...args]]);
      else close(ch, args);
    },
    sent(ch, args) {
      close(ch, args);
    },
    open: () => [...live.values()].map(([ch, a]) => [ch, [...a]]),
  };
}
