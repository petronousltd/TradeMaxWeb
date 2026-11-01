import type { BrokerResponse } from './types';

/**
 * "Unknown ≠ rejected": when an order request times out, the connection drops mid-request, or the broker answers 5xx,
 * the order may well be live (even filled) at the broker. Treating that as a rejection would leave a position without
 * its stop-loss, and re-sending it could double it. Adapters look the order up by its client id instead.
 */

/** Status-0 bodies (vendorNet.cjs) that mean the request never left this machine — a real "not sent". */
const NEVER_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'unknown broker', 'bad url']);

/**
 * True when `r` does not say whether the broker executed the request: a network error / timeout after the request may
 * have been written (vendorNet reports status 0 with the error code or 'network error'), HTTP 408, or any 5xx.
 * Refusals by the main-process allow-list or missing keys (status 0 with a sentence) were never sent → false.
 */
export function outcomeUnknown(r: BrokerResponse): boolean {
  if (r.status === 408 || (r.status >= 500 && r.status < 600)) return true;
  if (r.status !== 0) return false;
  const b = r.body.trim();
  if (NEVER_CONNECTED.has(b)) return false;
  return b === '' || b === 'network error' || b === 'timeout' || /^E[A-Z_]+$/.test(b);
}

export type Lookup<T> = { state: 'found'; order: T } | { state: 'absent' } | { state: 'unknown'; error: string };

/**
 * Looks an order up a few times (the broker can still be processing it right after a timeout). Found → at once;
 * absent only when every attempt said so; otherwise unknown. Never re-sends anything.
 */
export async function lookupOrder<T>(look: () => Promise<Lookup<T>>, attempts = 3, delayMs = 500): Promise<Lookup<T>> {
  let unknown: Lookup<T> | undefined;
  for (let i = 0; i < attempts; i++) {
    if (i) await new Promise((r) => setTimeout(r, delayMs * i));
    const l = await look();
    if (l.state === 'found') return l;
    if (l.state === 'unknown') unknown = l;
  }
  return unknown ?? { state: 'absent' };
}

/** Status text for an order whose outcome stays unknown. */
export function unknownText(id: string, broker: string, why: string): string {
  return `order ${id}: outcome UNKNOWN (${why}) — it may be working or filled at ${broker} without TradeMax tracking it. It was NOT re-sent. Check ${broker} and flatten / cancel there if needed.`;
}
