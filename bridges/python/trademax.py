"""TradeMax Python API — dependency-free (standard library only).

Run your script, then in TradeMax enable "Python bridge" (Plugins tab). TradeMax connects to
ws://127.0.0.1:8770 and streams closed footprint bars (and optionally trades / top-10 book).
Your handlers answer with chart markers, horizontal lines and alerts.

    from trademax import TradeMax
    tm = TradeMax()

    @tm.on_bar
    def bar(b):                       # b: dict start, open, high, low, close, volume, delta, levels=[[price,bid,ask],...]
        if abs(b["delta"]) > 0.4 * b["volume"]:
            tm.marker(b["start"], b["close"], "#ffd54f", "one-sided bar")

    tm.run()
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import struct
from typing import Any, Callable

Handler = Callable[[dict], Any]
_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


class TradeMax:
    def __init__(self, host: str = "127.0.0.1", port: int = 8770) -> None:
        self.host, self.port = host, port
        self._handlers: dict[str, list[Handler]] = {"bar": [], "trade": [], "book": [], "hello": []}
        self._writers: set[asyncio.StreamWriter] = set()

    # ── decorators ──────────────────────────────────────────────────────────
    def on_bar(self, fn: Handler) -> Handler:
        self._handlers["bar"].append(fn)
        return fn

    def on_trade(self, fn: Handler) -> Handler:
        self._handlers["trade"].append(fn)
        return fn

    def on_book(self, fn: Handler) -> Handler:
        self._handlers["book"].append(fn)
        return fn

    def on_connect(self, fn: Handler) -> Handler:
        self._handlers["hello"].append(fn)
        return fn

    # ── commands back to TradeMax ───────────────────────────────────────────
    def marker(self, ts: int, price: float, color: str = "#ffd54f", label: str | None = None) -> None:
        self._send({"type": "marker", "ts": ts, "price": price, "color": color, "label": label})

    def line(self, price: float, color: str = "#ffd54f", label: str | None = None) -> None:
        self._send({"type": "line", "price": price, "color": color, "label": label})

    def clear_lines(self) -> None:
        self._send({"type": "clear_lines"})

    def alert(self, text: str, level: str = "signal") -> None:
        self._send({"type": "alert", "text": text, "level": level})

    def run(self) -> None:
        print(f"TradeMax Python bridge listening on ws://{self.host}:{self.port}")
        asyncio.run(self._serve())

    # ── WebSocket plumbing (RFC 6455, text frames only) ─────────────────────
    async def _serve(self) -> None:
        server = await asyncio.start_server(self._client, self.host, self.port)
        async with server:
            await server.serve_forever()

    async def _client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        request = await reader.readuntil(b"\r\n\r\n")
        key = ""
        for line in request.decode("latin-1").split("\r\n"):
            if line.lower().startswith("sec-websocket-key:"):
                key = line.split(":", 1)[1].strip()
        if not key:
            writer.close()
            return
        accept = base64.b64encode(hashlib.sha1((key + _GUID).encode()).digest()).decode()
        writer.write(
            ("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
             f"Sec-WebSocket-Accept: {accept}\r\n\r\n").encode()
        )
        await writer.drain()
        self._writers.add(writer)
        try:
            while True:
                msg = await self._read_frame(reader)
                if msg is None:
                    break
                try:
                    event = json.loads(msg)
                except json.JSONDecodeError:
                    continue
                for fn in self._handlers.get(event.get("type", ""), []):
                    try:
                        fn(event)
                    except Exception as exc:  # keep the bridge alive on user errors
                        self.alert(f"python handler error: {exc!r}", "warn")
                await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            self._writers.discard(writer)
            writer.close()

    @staticmethod
    async def _read_frame(reader: asyncio.StreamReader) -> str | None:
        b1, b2 = await reader.readexactly(2)
        opcode = b1 & 0x0F
        length = b2 & 0x7F
        if length == 126:
            (length,) = struct.unpack(">H", await reader.readexactly(2))
        elif length == 127:
            (length,) = struct.unpack(">Q", await reader.readexactly(8))
        mask = await reader.readexactly(4) if b2 & 0x80 else b"\0\0\0\0"
        data = bytearray(await reader.readexactly(length))
        for i in range(length):
            data[i] ^= mask[i % 4]
        if opcode == 0x8:  # close
            return None
        if opcode == 0x9:  # ping → ignore (browsers don't send them)
            return ""
        return data.decode("utf-8", "replace")

    def _send(self, obj: dict) -> None:
        payload = json.dumps({k: v for k, v in obj.items() if v is not None}).encode()
        n = len(payload)
        if n < 126:
            header = bytes([0x81, n])
        elif n < 65536:
            header = bytes([0x81, 126]) + struct.pack(">H", n)
        else:
            header = bytes([0x81, 127]) + struct.pack(">Q", n)
        for w in list(self._writers):
            try:
                w.write(header + payload)
            except Exception:
                self._writers.discard(w)
