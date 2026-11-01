/**
 * Minimal Protocol Buffers wire codec (no schema compiler, no dependency) for the Rithmic R | Protocol API connector.
 * Supports what Rithmic's messages use: varint (int32 / uint32 / uint64 / bool / enum), double (fixed64) and
 * length-delimited strings / bytes; repeated scalars are read whether packed or not.
 * Wire format: https://protobuf.dev/programming-guides/encoding/
 */

export type PbValue = number | boolean | string | readonly number[] | readonly string[];
/** Field kinds used when encoding. */
export type PbKind = 'varint' | 'double' | 'string';

const enc = new TextEncoder();
const dec = new TextDecoder();

class Writer {
  private buf = new Uint8Array(256);
  private len = 0;

  private ensure(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const b = new Uint8Array(size);
    b.set(this.buf.subarray(0, this.len));
    this.buf = b;
  }

  varint(v: number): void {
    this.ensure(10);
    if (v < 0) {
      // Negative int32 / int64: two's complement over 64 bits (10 bytes).
      let big = BigInt.asUintN(64, BigInt(Math.trunc(v)));
      while (big >= 0x80n) {
        this.buf[this.len++] = Number(big & 0x7fn) | 0x80;
        big >>= 7n;
      }
      this.buf[this.len++] = Number(big);
      return;
    }
    let x = Math.trunc(v);
    while (x >= 0x80) {
      this.buf[this.len++] = (x % 0x80) | 0x80;
      x = Math.floor(x / 0x80);
    }
    this.buf[this.len++] = x;
  }

  bytes(b: Uint8Array): void {
    this.ensure(b.length);
    this.buf.set(b, this.len);
    this.len += b.length;
  }

  double(v: number): void {
    this.ensure(8);
    new DataView(this.buf.buffer, this.buf.byteOffset + this.len, 8).setFloat64(0, v, true);
    this.len += 8;
  }

  result(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

/** Encodes [fieldNumber, kind, value] triples in order. Undefined values are skipped; arrays become repeated fields. */
export function pbEncode(fields: ReadonlyArray<readonly [number, PbKind, PbValue | undefined]>): Uint8Array {
  const w = new Writer();
  const one = (no: number, kind: PbKind, v: number | boolean | string) => {
    if (kind === 'varint') {
      w.varint(no * 8);
      w.varint(typeof v === 'boolean' ? (v ? 1 : 0) : Number(v));
    } else if (kind === 'double') {
      w.varint(no * 8 + 1);
      w.double(Number(v));
    } else {
      const b = enc.encode(String(v));
      w.varint(no * 8 + 2);
      w.varint(b.length);
      w.bytes(b);
    }
  };
  for (const [no, kind, v] of fields) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const x of v as Array<number | string>) one(no, kind, x);
    else one(no, kind, v as number | boolean | string);
  }
  return w.result();
}

/** One decoded field occurrence: varints as numbers, fixed64 / fixed32 / length-delimited as raw bytes. */
interface RawField {
  wt: number;
  v: number | Uint8Array;
}

/** Decoded message: field number → occurrences, with typed accessors. */
export class PbMessage {
  constructor(readonly fields: Map<number, RawField[]>) {}

  has(no: number): boolean {
    return this.fields.has(no);
  }

  /** First value of a varint field (int32 negatives decoded). */
  int(no: number): number | undefined {
    return this.ints(no)[0];
  }

  ints(no: number): number[] {
    const out: number[] = [];
    for (const f of this.fields.get(no) ?? []) {
      if (f.wt === 0) out.push(f.v as number);
      else if (f.wt === 2) {
        const b = f.v as Uint8Array; // packed varints
        let i = 0;
        while (i < b.length) {
          const [x, n] = readVarint(b, i);
          out.push(x);
          i = n;
        }
      }
    }
    return out;
  }

  double(no: number): number | undefined {
    return this.doubles(no)[0];
  }

  doubles(no: number): number[] {
    const out: number[] = [];
    for (const f of this.fields.get(no) ?? []) {
      if (f.wt === 0) {
        out.push(f.v as number);
        continue;
      }
      const b = f.v as Uint8Array;
      const step = f.wt === 1 || f.wt === 2 ? 8 : 0;
      for (let i = 0; step && i + 8 <= b.length; i += step) out.push(new DataView(b.buffer, b.byteOffset + i, 8).getFloat64(0, true));
    }
    return out;
  }

  str(no: number): string | undefined {
    return this.strs(no)[0];
  }

  strs(no: number): string[] {
    return (this.fields.get(no) ?? []).filter((f) => f.wt === 2).map((f) => dec.decode(f.v as Uint8Array));
  }

  bool(no: number): boolean | undefined {
    const v = this.int(no);
    return v === undefined ? undefined : v !== 0;
  }
}

/** Reads a varint at `i` → [value, nextIndex]. Values above 2^53 lose precision; 10-byte negatives map to int64. */
function readVarint(b: Uint8Array, i: number): [number, number] {
  const start = i;
  let v = 0;
  let mul = 1;
  let n = 0;
  for (;;) {
    if (i >= b.length) throw new Error('truncated varint');
    const byte = b[i++];
    v += (byte & 0x7f) * mul;
    mul *= 128;
    if (++n > 10) throw new Error('varint too long');
    if (byte < 0x80) break;
  }
  if (n === 10) {
    // 64-bit value: exact two's complement through BigInt (negative int32 / int64 use all 10 bytes).
    let big = 0n;
    for (let k = n - 1; k >= 0; k--) big = (big << 7n) | BigInt(b[start + k] & 0x7f);
    v = Number(BigInt.asIntN(64, big));
  }
  return [v, i];
}

export function pbDecode(b: Uint8Array): PbMessage {
  const fields = new Map<number, RawField[]>();
  let i = 0;
  while (i < b.length) {
    const [key, k2] = readVarint(b, i);
    i = k2;
    const no = Math.floor(key / 8);
    const wt = key % 8;
    let v: number | Uint8Array;
    if (wt === 0) [v, i] = readVarint(b, i);
    else if (wt === 1 || wt === 5) {
      const n = wt === 1 ? 8 : 4;
      if (i + n > b.length) throw new Error('truncated fixed field');
      v = b.subarray(i, i + n);
      i += n;
    } else if (wt === 2) {
      const [len, k3] = readVarint(b, i);
      i = k3;
      if (i + len > b.length) throw new Error('truncated field');
      v = b.subarray(i, i + len);
      i += len;
    } else throw new Error(`unsupported wire type ${wt}`);
    let list = fields.get(no);
    if (!list) fields.set(no, (list = []));
    list.push({ wt, v });
  }
  return new PbMessage(fields);
}
