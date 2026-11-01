// Minimal RFC 6455 WebSocket client for the Electron main process (Electron 33 ships Node 20, which has no
// global WebSocket). Used by vendorNet.cjs for dxFeed's dxLink endpoint so the user's token never has to reach
// the renderer. Text and binary frames, fragmentation, ping/pong and close; client frames are masked (RFC 6455 §5.3).
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Encodes one frame. Client → server frames must be masked. */
function encodeFrame(opcode, payload, mask) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '');
  const len = data.length;
  const head = [0x80 | opcode];
  let ext = Buffer.alloc(0);
  if (len < 126) head.push((mask ? 0x80 : 0) | len);
  else if (len < 65536) {
    head.push((mask ? 0x80 : 0) | 126);
    ext = Buffer.alloc(2);
    ext.writeUInt16BE(len);
  } else {
    head.push((mask ? 0x80 : 0) | 127);
    ext = Buffer.alloc(8);
    ext.writeBigUInt64BE(BigInt(len));
  }
  if (!mask) return Buffer.concat([Buffer.from(head), ext, data]);
  const key = crypto.randomBytes(4);
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = data[i] ^ key[i & 3];
  return Buffer.concat([Buffer.from(head), ext, key, masked]);
}

/** Incremental frame parser; calls onFrame(opcode, fin, payload). */
function createFrameParser(onFrame, maxFrame = 64 * 1024 * 1024) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      if (len > maxFrame) throw new Error('websocket frame too large');
      const keyOff = off;
      if (masked) off += 4;
      if (buf.length < off + len) return;
      let payload = buf.subarray(off, off + len);
      if (masked) {
        const key = buf.subarray(keyOff, keyOff + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= key[i & 3];
      }
      buf = buf.subarray(off + len);
      onFrame(opcode, fin, payload);
    }
  };
}

/**
 * Opens ws:// or wss:// `url`. Handlers: onOpen(), onMessage(text | Buffer), onClose(code, reason), onError(err).
 * Returns { send(text), sendBinary(buffer), close() }.
 */
function connectWebSocket(url, handlers, opts = {}) {
  const u = new URL(url);
  const secure = u.protocol === 'wss:';
  if (!secure && u.protocol !== 'ws:') throw new Error('not a ws:// or wss:// URL');
  const key = crypto.randomBytes(16).toString('base64');
  const lib = secure ? https : http;
  let socket;
  let closed = false;
  const finish = (code, reason) => {
    if (closed) return;
    closed = true;
    handlers.onClose && handlers.onClose(code, reason);
  };
  const req = lib.request({
    protocol: secure ? 'https:' : 'http:',
    hostname: u.hostname,
    port: u.port || (secure ? 443 : 80),
    path: `${u.pathname || '/'}${u.search || ''}`,
    method: 'GET',
    headers: {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Key': key,
      'Sec-WebSocket-Version': '13',
      'User-Agent': 'TradeMax',
      ...(opts.protocols ? { 'Sec-WebSocket-Protocol': opts.protocols } : {}),
    },
    timeout: opts.timeoutMs || 15000,
  });
  req.on('timeout', () => req.destroy(new Error('connect timeout')));
  req.on('response', (res) => {
    res.resume();
    handlers.onError && handlers.onError(new Error(`HTTP ${res.statusCode} (no websocket upgrade)`));
    finish(1006, `HTTP ${res.statusCode}`);
  });
  req.on('error', (e) => {
    handlers.onError && handlers.onError(e);
    finish(1006, String(e && e.message));
  });
  req.on('upgrade', (res, sock, head) => {
    const expect = crypto.createHash('sha1').update(key + GUID).digest('base64');
    if (res.headers['sec-websocket-accept'] !== expect) {
      sock.destroy();
      handlers.onError && handlers.onError(new Error('bad Sec-WebSocket-Accept'));
      return finish(1006, 'bad handshake');
    }
    socket = sock;
    sock.setNoDelay(true);
    sock.setTimeout(0);
    let parts = [];
    let partOp = 0;
    const parse = createFrameParser((op, fin, payload) => {
      if (op === 8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        try {
          sock.write(encodeFrame(8, payload.subarray(0, 2), true));
        } catch {}
        sock.end();
        return finish(code, payload.subarray(2).toString('utf8'));
      }
      if (op === 9) return sock.write(encodeFrame(10, payload, true));
      if (op === 10) return;
      if (op === 1 || op === 2) {
        partOp = op;
        parts = [payload];
      } else if (op === 0) parts.push(payload);
      else return;
      if (!fin) return;
      const all = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      parts = [];
      handlers.onMessage && handlers.onMessage(partOp === 1 ? all.toString('utf8') : all);
    });
    sock.on('data', (c) => {
      try {
        parse(c);
      } catch (e) {
        handlers.onError && handlers.onError(e);
        sock.destroy();
      }
    });
    sock.on('close', () => finish(1006, 'socket closed'));
    sock.on('error', (e) => {
      handlers.onError && handlers.onError(e);
      finish(1006, String(e && e.message));
    });
    handlers.onOpen && handlers.onOpen();
    if (head && head.length) sock.emit('data', head);
  });
  req.end();
  return {
    send(text) {
      if (!socket || closed) return false;
      socket.write(encodeFrame(1, Buffer.from(String(text), 'utf8'), true));
      return true;
    },
    /** Binary frame (Rithmic R | Protocol API protobuf messages). */
    sendBinary(buf) {
      if (!socket || closed) return false;
      socket.write(encodeFrame(2, Buffer.from(buf), true));
      return true;
    },
    close() {
      if (socket && !closed) {
        try {
          socket.write(encodeFrame(8, Buffer.from([0x03, 0xe8]), true));
        } catch {}
        socket.end();
      } else req.destroy();
      finish(1000, 'closed by client');
    },
  };
}

module.exports = { connectWebSocket, encodeFrame, createFrameParser, GUID };
