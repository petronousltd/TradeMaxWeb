// The part of the `ws` package (already installed with ccxt) that server/ uses; @types/ws is not a dependency.
declare module 'ws' {
  import type { IncomingMessage } from 'node:http';
  import type { Duplex } from 'node:stream';
  class WebSocket {
    static readonly OPEN: number;
    readonly readyState: number;
    readonly bufferedAmount: number;
    constructor(url: string, opts?: { headers?: Record<string, string>; perMessageDeflate?: boolean; handshakeTimeout?: number });
    send(data: string | Buffer, cb?: (err?: Error) => void): void;
    close(code?: number, reason?: string): void;
    terminate(): void;
    ping(): void;
    on(ev: 'message', cb: (data: Buffer, isBinary: boolean) => void): this;
    on(ev: 'close', cb: (code: number, reason: Buffer) => void): this;
    on(ev: 'error', cb: (err: Error) => void): this;
    on(ev: 'open' | 'pong', cb: () => void): this;
  }
  class WebSocketServer {
    constructor(opts: { noServer: true; maxPayload?: number; perMessageDeflate?: boolean });
    handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, cb: (ws: WebSocket) => void): void;
    close(): void;
  }
  export { WebSocket, WebSocketServer };
  export default WebSocket;
}
