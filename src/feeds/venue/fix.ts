/**
 * FIX 4.4 tag=value codec and a client session engine (logon, heartbeats, test requests, gap handling, logout) for the
 * institutional FX venues' market-data sessions (LMAX, Cboe FX, EBS, LSEG — see venueProfiles.ts).
 *
 * Written from the public FIX 4.4 specification (FIX Trading Community). The session runs in the renderer over a
 * VendorTransport byte stream; the socket and the credentials live in the Electron main process: the renderer sends
 * the Logon with `{{username}}` / `{{password}}` placeholders and electron/fixLogon.cjs fills them in (recomputing
 * BodyLength and CheckSum) on that venue's own connection only. Nothing here sees or logs a secret.
 */

export const SOH = '\u0001';

/** One decoded message: ordered fields (repeating groups keep their order) plus first-value lookup. */
export interface FixMessage {
  type: string;
  fields: Array<[number, string]>;
  get(tag: number): string | undefined;
}

export function fixMessage(fields: Array<[number, string]>): FixMessage {
  const first = new Map<number, string>();
  for (const [t, v] of fields) if (!first.has(t)) first.set(t, v);
  return { type: first.get(35) ?? '', fields, get: (t) => first.get(t) };
}

function checksum(s: string): string {
  let sum = 0;
  for (let i = 0; i < s.length; i++) sum = (sum + (s.charCodeAt(i) & 0xff)) % 256;
  return String(sum).padStart(3, '0');
}

/** Encodes header + body fields with BodyLength (9) and CheckSum (10). Values must be ASCII (FIX 4.4 default). */
export function encodeFix(beginString: string, type: string, fields: Array<[number, string | number]>): string {
  const body = `35=${type}${SOH}` + fields.map(([t, v]) => `${t}=${v}${SOH}`).join('');
  const head = `8=${beginString}${SOH}9=${body.length}${SOH}`;
  return `${head}${body}10=${checksum(head + body)}${SOH}`;
}

/** UTCTimestamp (52 / 60): YYYYMMDD-HH:MM:SS.sss */
/** Bytes → one char per byte (true ISO-8859-1). TextDecoder('latin1') is windows-1252 in browsers and remaps
 *  0x80–0x9F, which breaks BodyLength/CheckSum on any message carrying those bytes. */
export function bytesToFixText(d: ArrayBuffer | ArrayBufferView): string {
  const b = d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
}

export function fixTime(ms = Date.now()): string {
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}.${p(d.getUTCMilliseconds(), 3)}`;
}

/** UTCTimestamp, or UTCDateOnly (272) + UTCTimeOnly (273), with optional micro / nanoseconds → epoch ms (NaN if unparsable). */
export function parseFixTime(ts: string | undefined, date?: string): number {
  if (!ts) return NaN;
  let s = ts;
  if (date && !s.includes('-')) s = `${date}-${s}`;
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?$/.exec(s);
  if (!m) return NaN;
  const frac = m[7] ? Number(`0.${m[7]}`) * 1000 : 0;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) + Math.floor(frac);
}

/**
 * Streaming decoder: feed it raw text chunks, get complete messages. Messages with a wrong BodyLength framing or
 * CheckSum are dropped (counted in `bad`), and the decoder resynchronises on the next "8=FIX".
 */
export class FixDecoder {
  private buf = '';
  bad = 0;

  push(chunk: string): FixMessage[] {
    this.buf += chunk;
    const out: FixMessage[] = [];
    for (;;) {
      const start = this.buf.indexOf('8=FIX');
      if (start < 0) {
        this.buf = this.buf.slice(-8); // keep a possible partial "8=FIX" prefix
        break;
      }
      if (start > 0) this.buf = this.buf.slice(start);
      const s1 = this.buf.indexOf(SOH);
      if (s1 < 0) break;
      const s2 = this.buf.indexOf(SOH, s1 + 1);
      if (s2 < 0) break;
      const lenField = this.buf.slice(s1 + 1, s2);
      if (!lenField.startsWith('9=') || !/^\d{1,7}$/.test(lenField.slice(2))) {
        this.bad++;
        this.buf = this.buf.slice(5);
        continue;
      }
      const end = s2 + 1 + Number(lenField.slice(2));
      // "10=nnn" + SOH = 7 chars after the body
      if (this.buf.length < end + 7) break;
      const trailer = this.buf.slice(end, end + 7);
      if (!/^10=\d{3}\u0001$/.test(trailer) || trailer.slice(3, 6) !== checksum(this.buf.slice(0, end))) {
        this.bad++;
        this.buf = this.buf.slice(5);
        continue;
      }
      const raw = this.buf.slice(0, end);
      this.buf = this.buf.slice(end + 7);
      const fields: Array<[number, string]> = [];
      for (const part of raw.split(SOH)) {
        if (!part) continue;
        const eq = part.indexOf('=');
        const tag = Number(part.slice(0, eq));
        if (eq > 0 && Number.isInteger(tag)) fields.push([tag, part.slice(eq + 1)]);
      }
      out.push(fixMessage(fields));
    }
    if (this.buf.length > 4_000_000) this.buf = ''; // runaway garbage guard
    return out;
  }
}

/**
 * Splits a repeating group into entries. `countTag` is the NoXxx tag; each entry starts at `firstTag` (the group's
 * first field, which FIX requires in every entry). A tag outside `memberTags` ends the group.
 */
export function groupEntries(m: FixMessage, countTag: number, firstTag: number, memberTags: ReadonlySet<number>): Array<Map<number, string>> {
  const out: Array<Map<number, string>> = [];
  let inGroup = false;
  let cur: Map<number, string> | undefined;
  for (const [t, v] of m.fields) {
    if (t === countTag) {
      inGroup = true;
      continue;
    }
    if (!inGroup) continue;
    if (t === firstTag) {
      cur = new Map([[t, v]]);
      out.push(cur);
    } else if (cur && memberTags.has(t)) {
      if (!cur.has(t)) cur.set(t, v);
    } else if (cur) {
      inGroup = false;
      cur = undefined;
    }
  }
  return out;
}

export interface FixSessionConfig {
  beginString: string;
  senderCompId: string;
  targetCompId: string;
  /** SenderSubID (50) / TargetSubID (57) when a venue asks for them. */
  senderSubId?: string;
  targetSubId?: string;
  heartBtIntSec: number;
  /** Logon extras besides 98/108/141 (the Username 553 / Password 554 placeholders go here). */
  logonFields: Array<[number, string | number]>;
  /** ResetSeqNumFlag 141=Y on logon (market-data sessions normally restart at 1). */
  resetOnLogon: boolean;
}

export interface FixSessionIo {
  send(text: string): void;
  onAppMessage(m: FixMessage): void;
  onLoggedOn(): void;
  /** Session-level failure / logout; `fatal` = do not retry (logon refused). */
  onDown(reason: string, fatal: boolean): void;
}

/**
 * Initiator session state machine. Market data needs no resend of old messages, so an inbound gap is reported
 * (`onGap`: the owner re-requests a snapshot) and closed with a ResendRequest the venue answers with a gap fill;
 * a ResendRequest from the venue is answered with a gap fill too.
 */
export class FixSession {
  private outSeq = 1;
  private inSeq = 1;
  private loggedOn = false;
  private lastIn = 0;
  private lastOut = 0;
  private testReqPending?: string;
  private timer?: ReturnType<typeof setInterval>;
  private readonly decoder = new FixDecoder();
  onGap?: (expected: number, got: number) => void;

  constructor(private readonly cfg: FixSessionConfig, private readonly io: FixSessionIo, private readonly now: () => number = Date.now) {}

  get isLoggedOn(): boolean {
    return this.loggedOn;
  }

  private header(): Array<[number, string | number]> {
    const h: Array<[number, string | number]> = [[49, this.cfg.senderCompId], [56, this.cfg.targetCompId], [34, this.outSeq++], [52, fixTime(this.now())]];
    if (this.cfg.senderSubId) h.push([50, this.cfg.senderSubId]);
    if (this.cfg.targetSubId) h.push([57, this.cfg.targetSubId]);
    return h;
  }

  send(type: string, body: Array<[number, string | number]>): void {
    this.lastOut = this.now();
    this.io.send(encodeFix(this.cfg.beginString, type, [...this.header(), ...body]));
  }

  /** Sends with an explicit MsgSeqNum (gap fill) without consuming the outbound sequence. */
  private sendAt(seq: number, type: string, body: Array<[number, string | number]>, possDup: boolean): void {
    this.lastOut = this.now();
    const ts = fixTime(this.now());
    const h: Array<[number, string | number]> = [[49, this.cfg.senderCompId], [56, this.cfg.targetCompId], [34, seq]];
    if (possDup) h.push([43, 'Y']);
    h.push([52, ts]);
    if (possDup) h.push([122, ts]);
    if (this.cfg.senderSubId) h.push([50, this.cfg.senderSubId]);
    if (this.cfg.targetSubId) h.push([57, this.cfg.targetSubId]);
    this.io.send(encodeFix(this.cfg.beginString, type, [...h, ...body]));
  }

  logon(): void {
    this.outSeq = 1;
    this.inSeq = 1;
    this.lastIn = this.lastOut = this.now();
    const body: Array<[number, string | number]> = [[98, 0], [108, this.cfg.heartBtIntSec]];
    if (this.cfg.resetOnLogon) body.push([141, 'Y']);
    this.send('A', [...body, ...this.cfg.logonFields]);
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), 1000);
  }

  logout(text = 'bye'): void {
    if (this.loggedOn) this.send('5', [[58, text]]);
    this.dispose();
  }

  dispose(): void {
    this.loggedOn = false;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Heartbeat / test-request / logon timeouts (run every second; callable directly in tests). */
  tick(): void {
    const t = this.now();
    const hb = this.cfg.heartBtIntSec * 1000;
    if (!this.loggedOn) {
      if (t - this.lastOut > 15_000) {
        this.dispose();
        this.io.onDown('no logon reply in 15 s', false);
      }
      return;
    }
    if (t - this.lastOut >= hb) this.send('0', []);
    if (this.testReqPending && t - this.lastIn > hb * 2.5) {
      this.dispose();
      this.io.onDown(`no heartbeat from the venue for ${Math.round((t - this.lastIn) / 1000)} s`, false);
    } else if (!this.testReqPending && t - this.lastIn > hb * 1.2) {
      this.testReqPending = `TR${t}`;
      this.send('1', [[112, this.testReqPending]]);
    }
  }

  /** Raw text from the transport. */
  receive(chunk: string): void {
    for (const m of this.decoder.push(chunk)) this.handle(m);
  }

  private handle(m: FixMessage): void {
    this.lastIn = this.now();
    this.testReqPending = undefined;
    const seq = Number(m.get(34));
    if (m.type === '4') {
      const n = Number(m.get(36));
      if (n > this.inSeq) this.inSeq = n;
      return;
    }
    if (Number.isFinite(seq)) {
      if (seq < this.inSeq && m.get(43) !== 'Y' && m.type !== 'A' && m.type !== '5') {
        this.dispose();
        this.io.onDown(`sequence number too low (got ${seq}, expected ${this.inSeq})`, false);
        return;
      }
      // A possible duplicate we already processed (resent after our ResendRequest): applying it again would
      // double a trade print or re-apply a book delta.
      if (seq < this.inSeq && m.get(43) === 'Y' && m.type !== '5') return;
      if (seq > this.inSeq && m.type !== 'A') {
        this.onGap?.(this.inSeq, seq);
        this.send('2', [[7, this.inSeq], [16, 0]]);
      }
      if (seq >= this.inSeq) this.inSeq = seq + 1;
    }
    switch (m.type) {
      case 'A':
        this.loggedOn = true;
        this.io.onLoggedOn();
        return;
      case '0':
        return;
      case '1':
        this.send('0', [[112, m.get(112) ?? '']]);
        return;
      case '2': {
        // Gap-fill everything the venue asked for: SequenceReset-GapFill carries the first requested number
        // (not a fresh one), PossDup, and NewSeqNo = the next number we will really send.
        const begin = Number(m.get(7));
        const from = Number.isFinite(begin) && begin >= 1 && begin < this.outSeq ? begin : this.outSeq;
        this.sendAt(from, '4', [[123, 'Y'], [36, this.outSeq]], true);
        return;
      }
      case '5': {
        const wasOn = this.loggedOn;
        this.dispose();
        this.io.onDown(`venue logout: ${m.get(58) ?? 'no reason given'}`, !wasOn);
        return;
      }
      default:
        this.io.onAppMessage(m); // includes session Reject (3) so the feed can show it
    }
  }
}
