/**
 * Secure DNS for the TradeMax server: what Tools → Network → Secure DNS does in the desktop app (Chromium's resolver
 * set to DNS-over-HTTPS), done for the server's own connections — feeds (CCXT, proxied REST, vendor sockets), AI,
 * Telegram / e-mail / WhatsApp. Every hostname is resolved with RFC 8484 DoH (wire format, GET) through the resolvers
 * the user sees in that panel; if they fail, the system resolver answers, so turning it on can never break a feed.
 * Installed by replacing `dns.lookup` (Node's fetch, http(s), net and tls all resolve through it).
 */
import dns from 'node:dns';
import net from 'node:net';

type Addr = { address: string; family: 4 | 6 };
type LookupCb = (err: NodeJS.ErrnoException | null, address?: string | Addr[], family?: number) => void;
type Lookup = (host: string, opts: unknown, cb: LookupCb) => void;

/** DNS query packet for one name (id 0, recursion desired), as RFC 8484 asks for GET. */
export function buildDnsQuery(name: string, type: 1 | 28): Uint8Array {
  const labels = name.replace(/\.$/, '').split('.');
  const q: number[] = [0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0];
  for (const l of labels) {
    const b = Buffer.from(l, 'utf8');
    if (!b.length || b.length > 63) throw new Error('bad name');
    q.push(b.length, ...b);
  }
  q.push(0, 0, type, 0, 1);
  return Uint8Array.from(q);
}

/** A / AAAA answers of a DNS response, with the smallest TTL (seconds). */
export function parseDnsAnswer(buf: Uint8Array): { addrs: Addr[]; ttl: number } {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (buf.length < 12 || (v.getUint8(3) & 0x0f) !== 0) return { addrs: [], ttl: 0 };
  const qd = v.getUint16(4);
  const an = v.getUint16(6);
  let i = 12;
  const skipName = () => {
    while (i < buf.length) {
      const n = buf[i];
      if ((n & 0xc0) === 0xc0) return void (i += 2);
      i += 1;
      if (n === 0) return;
      i += n;
    }
  };
  for (let k = 0; k < qd; k++) {
    skipName();
    i += 4;
  }
  const addrs: Addr[] = [];
  let ttl = Infinity;
  for (let k = 0; k < an && i + 10 <= buf.length; k++) {
    skipName();
    const type = v.getUint16(i);
    const t = v.getUint32(i + 4);
    const len = v.getUint16(i + 8);
    i += 10;
    if (type === 1 && len === 4) addrs.push({ address: [...buf.subarray(i, i + 4)].join('.'), family: 4 });
    if (type === 28 && len === 16) {
      const parts: string[] = [];
      for (let j = 0; j < 16; j += 2) parts.push(((buf[i + j] << 8) | buf[i + j + 1]).toString(16));
      addrs.push({ address: parts.join(':'), family: 6 });
    }
    if (type === 1 || type === 28) ttl = Math.min(ttl, t);
    i += len;
  }
  return { addrs, ttl: Number.isFinite(ttl) ? ttl : 0 };
}

export interface DohOpts {
  servers: () => string[] | undefined;
  fallback: Lookup;
  fetchFn?: typeof fetch;
  now?: () => number;
}

/** A `dns.lookup` replacement that resolves with DoH while `servers()` gives resolvers. */
export function createDohLookup(o: DohOpts): Lookup {
  const fetchFn = o.fetchFn ?? fetch;
  const now = o.now ?? (() => Date.now());
  const cache = new Map<string, { addrs: Addr[]; exp: number }>();
  const query = async (server: string, host: string, type: 1 | 28): Promise<{ addrs: Addr[]; ttl: number }> => {
    const u = new URL(server);
    u.searchParams.set('dns', Buffer.from(buildDnsQuery(host, type)).toString('base64url'));
    const r = await fetchFn(u, { headers: { accept: 'application/dns-message' }, signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`DoH HTTP ${r.status}`);
    return parseDnsAnswer(new Uint8Array(await r.arrayBuffer()));
  };
  const resolve = async (host: string, servers: string[]): Promise<Addr[]> => {
    const hit = cache.get(host);
    if (hit && hit.exp > now()) return hit.addrs;
    for (const s of servers) {
      try {
        const [a, aaaa] = await Promise.all([query(s, host, 1), query(s, host, 28).catch(() => ({ addrs: [] as Addr[], ttl: 0 }))]);
        const addrs = [...a.addrs, ...aaaa.addrs];
        if (!addrs.length) continue;
        const ttl = Math.max(30, Math.min(600, a.ttl || 60));
        if (cache.size > 2000) cache.clear();
        cache.set(host, { addrs, exp: now() + ttl * 1000 });
        return addrs;
      } catch {
        /* next resolver */
      }
    }
    throw new Error('DoH: no answer');
  };
  return (host, opts, cb) => {
    const servers = o.servers();
    let resolverHosts: string[] = [];
    try {
      resolverHosts = (servers ?? []).map((s) => new URL(s).hostname);
    } catch {
      /* bad URL: system resolver */
    }
    // Addresses, single-label names (Docker services, localhost) and the resolvers themselves: the system resolver.
    if (!servers?.length || net.isIP(host) || !host.includes('.') || resolverHosts.includes(host)) return o.fallback(host, opts, cb);
    const op = (typeof opts === 'number' ? { family: opts } : (opts ?? {})) as { family?: number | string; all?: boolean };
    const fam = op.family === 'IPv4' ? 4 : op.family === 'IPv6' ? 6 : Number(op.family) || 0;
    resolve(host, servers).then(
      (all) => {
        // IPv4 first: many servers have no IPv6 route.
        const list = (fam ? all.filter((a) => a.family === fam) : all).sort((a, b) => a.family - b.family);
        if (!list.length) return o.fallback(host, opts, cb);
        if (op.all) cb(null, list);
        else cb(null, list[0].address, list[0].family);
      },
      () => o.fallback(host, opts, cb),
    );
  };
}

let dohServers: string[] | undefined;
/** Turns DoH on (resolver URLs) or off (undefined) for the whole server process. */
export function setDohServers(servers: string[] | undefined): void {
  dohServers = servers?.length ? servers.slice() : undefined;
}
export const dohActive = (): boolean => !!dohServers;

let installed = false;
export function installDohLookup(): void {
  if (installed) return;
  installed = true;
  const orig = dns.lookup.bind(dns) as unknown as Lookup;
  (dns as unknown as { lookup: Lookup }).lookup = createDohLookup({ servers: () => dohServers, fallback: orig });
}
