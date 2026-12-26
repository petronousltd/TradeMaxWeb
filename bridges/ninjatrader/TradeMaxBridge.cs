// TradeMax bridge for NinjaTrader 8 (protocol v2).
// Streams the chart instrument's trades (with aggressor side), market depth and chart history to TradeMax
// over a local WebSocket (ws://127.0.0.1:<Port>), and — ONLY when "Allow order commands from TradeMax" is
// switched on in the indicator properties — executes TradeMax order commands through the NinjaTrader Account
// API (Account.CreateOrder / Submit / Change / Cancel / Flatten) with bridge-side OCO stop-loss/take-profit.
// It uses whatever your NinjaTrader connection already provides (Rithmic, CQG, Tradovate, Kinetick, Apex…),
// so normal data licensing applies. Sim101 (and any Sim account) works for testing.
//
// Install: TradeMax → Tools → Bridges → NinjaTrader 8 → Install (or copy this file to
// Documents\NinjaTrader 8\bin\Custom\Indicators\), then press F5 in the NinjaScript Editor (or restart NT8),
// and add "TradeMaxBridge" to a chart of the instrument you want in TradeMax. In TradeMax choose
// Feed → "NinjaTrader 8 bridge" (or "Apex").
//
// Protocol v2 (JSON text frames). Bridge → TradeMax on every connect: hello {t:"hello",v:2,src:"nt8",symbol,
// tickSize,pointValue,…}, account events, history (hticks [ts,p,s,side] when Tick Replay is on or the chart is a
// 1-tick series, otherwise hbars [closeTime,o,h,l,c,v] stamped at bar close) and history-end; then live trade /
// book frames, ping every HeartbeatSec, fill / position / account / order-ack / order-reject events.
// TradeMax → bridge: resync, ping, accounts, order, modify, cancel, flatten.
// Uses a TcpListener on 127.0.0.1 only with a minimal RFC 6455 implementation (no admin URL reservation).
// C# 7.3, no extra assemblies.
#region Using declarations
using System;
using System.Collections.Generic;
using System.ComponentModel.DataAnnotations;
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using NinjaTrader.Cbi;
using NinjaTrader.Data;
using NinjaTrader.NinjaScript;
#endregion

namespace NinjaTrader.NinjaScript.Indicators
{
    public class TradeMaxBridge : Indicator
    {
        private class Client
        {
            public TcpClient Tcp;
            public NetworkStream Stream;
            public bool Ready;
            public bool Closed;
            public readonly List<byte[]> Queue = new List<byte[]>();
        }

        private struct TickRec { public long Ts; public double P; public double S; public int Side; }
        private struct BarRec { public long T; public double O, H, L, C, V; }

        private class Tracked
        {
            public string Id;
            public Account Acct;
            public Order Entry;
            public readonly List<Order> Sls = new List<Order>();
            public readonly List<Order> Tps = new List<Order>();
            public double SlPrice;
            public double TpPrice;
            public bool IsLong;
            /// <summary>Contracts that already have a stop-loss / take-profit.</summary>
            public int Protected;
        }

        private TcpListener listener;
        private readonly List<Client> clients = new List<Client>();
        private readonly object sync = new object();
        private readonly SortedDictionary<double, long> bids = new SortedDictionary<double, long>();
        private readonly SortedDictionary<double, long> asks = new SortedDictionary<double, long>();
        private readonly List<TickRec> ticks = new List<TickRec>();
        private readonly List<BarRec> bars = new List<BarRec>();
        private int barBase = -1;
        private double lastBid, lastAsk, lastPrice;
        private int lastDir = 1;
        private bool tickReplaySeen;
        private bool isTickSeries;
        private long barTfMs;
        private DateTime lastBookSent = DateTime.MinValue;
        private System.Threading.Timer heartbeat;
        private string symbol = "";
        private string root = "";
        private double tickSize;
        private double pointValue;
        private readonly Dictionary<string, Tracked> tracked = new Dictionary<string, Tracked>();
        private readonly HashSet<Account> subscribed = new HashSet<Account>();
        private readonly Dictionary<string, string> lastAccountMsg = new Dictionary<string, string>();
        private const int MaxTicks = 1500000;

        [NinjaScriptProperty]
        [Range(1024, 65535)]
        [Display(Name = "Port", GroupName = "TradeMax", Order = 1)]
        public int Port { get; set; }

        [NinjaScriptProperty]
        [Range(0, 48)]
        [Display(Name = "Tick history (hours)", Description = "Ticks sent on connect when Tick Replay is on or the chart is a 1-tick series", GroupName = "TradeMax", Order = 2)]
        public int HistoryHours { get; set; }

        [NinjaScriptProperty]
        [Range(0, 100000)]
        [Display(Name = "Max history bars", Description = "Chart bars sent on connect as approximate candles", GroupName = "TradeMax", Order = 3)]
        public int MaxHistoryBars { get; set; }

        [NinjaScriptProperty]
        [Range(1, 60)]
        [Display(Name = "Heartbeat (s)", GroupName = "TradeMax", Order = 4)]
        public int HeartbeatSec { get; set; }

        [NinjaScriptProperty]
        [Display(Name = "Allow order commands from TradeMax", Description = "OFF by default. When off every TradeMax order/modify/cancel/flatten is rejected.", GroupName = "TradeMax orders", Order = 10)]
        public bool AllowOrderCommands { get; set; }

        protected override void OnStateChange()
        {
            if (State == State.SetDefaults)
            {
                Name = "TradeMaxBridge";
                Description = "Streams trades, depth and history to TradeMax over ws://127.0.0.1:Port; optional order commands (off by default)";
                Calculate = Calculate.OnEachTick;
                IsOverlay = true;
                IsSuspendedWhileInactive = false;
                DisplayInDataBox = false;
                PaintPriceMarkers = false;
                Port = 8765;
                HistoryHours = 4;
                MaxHistoryBars = 5000;
                HeartbeatSec = 5;
                AllowOrderCommands = false;
            }
            else if (State == State.DataLoaded)
            {
                symbol = Instrument.FullName;
                root = Instrument.MasterInstrument.Name;
                tickSize = Instrument.MasterInstrument.TickSize;
                pointValue = Instrument.MasterInstrument.PointValue;
                isTickSeries = BarsPeriod.BarsPeriodType == BarsPeriodType.Tick && BarsPeriod.Value == 1;
                barTfMs = BarsPeriod.BarsPeriodType == BarsPeriodType.Minute ? BarsPeriod.Value * 60000L
                        : BarsPeriod.BarsPeriodType == BarsPeriodType.Second ? BarsPeriod.Value * 1000L
                        : BarsPeriod.BarsPeriodType == BarsPeriodType.Day ? 86400000L : 0L;
            }
            else if (State == State.Realtime)
            {
                try
                {
                    listener = new TcpListener(IPAddress.Loopback, Port);
                    listener.Start();
                    new Thread(AcceptLoop) { IsBackground = true, Name = "TradeMaxBridge" }.Start();
                    Print("TradeMaxBridge v2 listening on ws://127.0.0.1:" + Port + " (" + symbol + ", orders " + (AllowOrderCommands ? "ALLOWED" : "off") + ")");
                }
                catch (Exception ex)
                {
                    Print("TradeMaxBridge: cannot listen on 127.0.0.1:" + Port + " — " + ex.Message + " (is another chart already running the bridge on this port?)");
                    listener = null;
                }
                SubscribeAccounts();
                int ms = Math.Max(1, HeartbeatSec) * 1000;
                heartbeat = new System.Threading.Timer(OnHeartbeat, null, ms, ms);
            }
            else if (State == State.Terminated)
            {
                try { if (heartbeat != null) heartbeat.Dispose(); } catch { }
                heartbeat = null;
                try { if (listener != null) listener.Stop(); } catch { }
                lock (sync)
                {
                    foreach (var c in clients) CloseClient(c);
                    clients.Clear();
                }
                lock (subscribed)
                {
                    foreach (var a in subscribed)
                    {
                        a.OrderUpdate -= OnOrderUpdate;
                        a.ExecutionUpdate -= OnExecutionUpdate;
                        a.PositionUpdate -= OnPositionUpdate;
                    }
                    subscribed.Clear();
                }
            }
        }

        // ───────────────────────────── Data ─────────────────────────────

        protected override void OnBarUpdate()
        {
            if (BarsInProgress != 0) return;
            var b = new BarRec { T = ToMs(Time[0]), O = Open[0], H = High[0], L = Low[0], C = Close[0], V = Volume[0] };
            lock (sync)
            {
                if (barBase < 0) barBase = CurrentBar;
                int pos = CurrentBar - barBase;
                if (pos == bars.Count) bars.Add(b);
                else if (pos == bars.Count - 1) bars[pos] = b;
                int cap = Math.Max(100, MaxHistoryBars) * 2;
                if (bars.Count > cap)
                {
                    int drop = bars.Count - cap / 2;
                    bars.RemoveRange(0, drop);
                    barBase += drop;
                }
            }
            // A 1-tick chart without Tick Replay: every historical bar is one trade (bid/ask stored with tick data).
            if (isTickSeries && State == State.Historical && !tickReplaySeen)
            {
                double bid = 0, ask = 0;
                try { bid = Bars.GetBid(CurrentBar); ask = Bars.GetAsk(CurrentBar); } catch { }
                RecordTick(Time[0], Close[0], Volume[0], bid, ask, false);
            }
        }

        protected override void OnMarketData(MarketDataEventArgs e)
        {
            if (e.MarketDataType == MarketDataType.Bid) { lastBid = e.Price; return; }
            if (e.MarketDataType == MarketDataType.Ask) { lastAsk = e.Price; return; }
            if (e.MarketDataType != MarketDataType.Last) return;
            if (State == State.Historical) tickReplaySeen = true; // Tick Replay delivers historical ticks here
            RecordTick(e.Time, e.Price, e.Volume, e.Bid > 0 ? e.Bid : lastBid, e.Ask > 0 ? e.Ask : lastAsk, State == State.Realtime);
        }

        /// <summary>Aggressor: at/above the ask = buy, at/below the bid = sell, otherwise tick rule.</summary>
        private void RecordTick(DateTime time, double price, double volume, double bid, double ask, bool broadcast)
        {
            if (price <= 0 || volume <= 0) return;
            int dir = ask > 0 && price >= ask ? 1 : bid > 0 && price <= bid ? -1 : price > lastPrice ? 1 : price < lastPrice ? -1 : lastDir;
            lastDir = dir;
            lastPrice = price;
            var t = new TickRec { Ts = ToMs(time), P = price, S = volume, Side = dir };
            lock (sync)
            {
                ticks.Add(t);
                if (ticks.Count > MaxTicks) ticks.RemoveRange(0, ticks.Count - MaxTicks * 9 / 10);
                if (broadcast)
                    BroadcastLocked(string.Format(CultureInfo.InvariantCulture, "{{\"t\":\"trade\",\"ts\":{0},\"p\":{1},\"s\":{2},\"side\":\"{3}\"}}",
                        t.Ts, N(price), N(volume), dir > 0 ? "buy" : "sell"));
            }
        }

        protected override void OnMarketDepth(MarketDepthEventArgs e)
        {
            var side = e.MarketDataType == MarketDataType.Ask ? asks : e.MarketDataType == MarketDataType.Bid ? bids : null;
            if (side == null) return;
            lock (sync)
            {
                if (e.Operation == Operation.Remove || e.Volume <= 0) side.Remove(e.Price);
                else side[e.Price] = (long)e.Volume;
                if ((DateTime.UtcNow - lastBookSent).TotalMilliseconds < 100) return;
                lastBookSent = DateTime.UtcNow;
                var sb = new StringBuilder();
                sb.Append("{\"t\":\"book\",\"ts\":").Append(ToMs(e.Time)).Append(",\"bids\":[");
                AppendLevels(sb, bids, true);
                sb.Append("],\"asks\":[");
                AppendLevels(sb, asks, false);
                sb.Append("]}");
                BroadcastLocked(sb.ToString());
            }
        }

        private static void AppendLevels(StringBuilder sb, SortedDictionary<double, long> side, bool desc)
        {
            var keys = new List<double>(side.Keys);
            if (desc) keys.Reverse();
            for (int i = 0; i < keys.Count; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append('[').Append(N(keys[i])).Append(',').Append(side[keys[i]]).Append(']');
            }
        }

        private static string N(double x) { return x.ToString("R", CultureInfo.InvariantCulture); }

        private static string Q(string s)
        {
            if (s == null) return "\"\"";
            return "\"" + s.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
        }

        private static long ToMs(DateTime t)
        {
            return (long)(t.ToUniversalTime() - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
        }

        // ───────────────────────────── Connections ─────────────────────────────

        private void AcceptLoop()
        {
            while (true)
            {
                TcpClient tcp;
                try { tcp = listener.AcceptTcpClient(); } catch { return; }
                var remote = tcp.Client.RemoteEndPoint as IPEndPoint;
                if (remote == null || !IPAddress.IsLoopback(remote.Address)) { try { tcp.Close(); } catch { } continue; }
                var th = new Thread(() => Serve(tcp)) { IsBackground = true, Name = "TradeMaxBridge client" };
                th.Start();
            }
        }

        private void Serve(TcpClient tcp)
        {
            var c = new Client { Tcp = tcp };
            try
            {
                c.Stream = tcp.GetStream();
                string path;
                if (!Handshake(c.Stream, out path)) { tcp.Close(); return; }
                if (path.StartsWith("/probe", StringComparison.OrdinalIgnoreCase))
                {
                    // "Test connection" from TradeMax: hello only, then close.
                    WriteFrame(c.Stream, 0x1, Encoding.UTF8.GetBytes(HelloJson()));
                    WriteFrame(c.Stream, 0x8, new byte[0]);
                    tcp.Close();
                    return;
                }
                lock (sync) clients.Add(c);
                SendHistory(c);
                ReadLoop(c);
            }
            catch { }
            finally
            {
                lock (sync) { clients.Remove(c); CloseClient(c); }
            }
        }

        /// <summary>Hello + accounts + history. Live frames for this client are queued meanwhile, so nothing is lost or doubled.</summary>
        private void SendHistory(Client c)
        {
            List<TickRec> tickSnap;
            List<BarRec> barSnap;
            lock (sync)
            {
                c.Ready = false;
                tickSnap = new List<TickRec>(ticks);
                barSnap = new List<BarRec>(bars);
            }
            WriteFrame(c.Stream, 0x1, Encoding.UTF8.GetBytes(HelloJson()));
            foreach (var a in AccountJsons(true)) WriteFrame(c.Stream, 0x1, Encoding.UTF8.GetBytes(a));
            foreach (var p in PositionJsons()) WriteFrame(c.Stream, 0x1, Encoding.UTF8.GetBytes(p));
            int nb = 0, nt = 0;
            if (!isTickSeries && barSnap.Count > 0 && MaxHistoryBars > 0)
            {
                int from = Math.Max(0, barSnap.Count - MaxHistoryBars);
                var sb = new StringBuilder();
                int inChunk = 0;
                for (int i = from; i < barSnap.Count; i++)
                {
                    var b = barSnap[i];
                    if (inChunk > 0) sb.Append(',');
                    sb.Append('[').Append(b.T).Append(',').Append(N(b.O)).Append(',').Append(N(b.H)).Append(',').Append(N(b.L)).Append(',').Append(N(b.C)).Append(',').Append(N(b.V)).Append(']');
                    inChunk++;
                    nb++;
                    if (inChunk >= 500 || i == barSnap.Count - 1)
                    {
                        WriteFrame(c.Stream, 0x1, Encoding.UTF8.GetBytes("{\"t\":\"hbars\",\"tf\":" + barTfMs + ",\"stamp\":\"close\",\"d\":[" + sb + "]}"));
                        sb.Clear();
                        inChunk = 0;
                    }
                }
            }
            if (tickSnap.Count > 0 && HistoryHours > 0)
            {
                long since = tickSnap[tickSnap.Count - 1].Ts - HistoryHours * 3600000L;
                var sb = new StringBuilder();
                int inChunk = 0;
                for (int i = 0; i < tickSnap.Count; i++)
                {
                    var t = tickSnap[i];
                    if (t.Ts < since) continue;
                    if (inChunk > 0) sb.Append(',');
                    sb.Append('[').Append(t.Ts).Append(',').Append(N(t.P)).Append(',').Append(N(t.S)).Append(',').Append(t.Side).Append(']');
                    inChunk++;
                    nt++;
                    if (inChunk >= 400)
                    {
                        WriteFrame(c.Stream, 0x1, Encoding.UTF8.GetBytes("{\"t\":\"hticks\",\"d\":[" + sb + "]}"));
                        sb.Clear();
                        inChunk = 0;
                    }
                }
                if (inChunk > 0) WriteFrame(c.Stream, 0x1, Encoding.UTF8.GetBytes("{\"t\":\"hticks\",\"d\":[" + sb + "]}"));
            }
            WriteFrame(c.Stream, 0x1, Encoding.UTF8.GetBytes("{\"t\":\"history-end\",\"ticks\":" + nt + ",\"bars\":" + nb + "}"));
            lock (sync)
            {
                foreach (var f in c.Queue) c.Stream.Write(f, 0, f.Length);
                c.Queue.Clear();
                c.Ready = true;
            }
        }

        private string HelloJson()
        {
            var names = new StringBuilder();
            foreach (var a in AccountsSnapshot())
            {
                if (names.Length > 0) names.Append(',');
                names.Append(Q(a.Name));
            }
            return "{\"t\":\"hello\",\"v\":2,\"src\":\"nt8\",\"symbol\":" + Q(symbol) + ",\"root\":" + Q(root) + ",\"tickSize\":" + N(tickSize) +
                   ",\"pointValue\":" + N(pointValue) + ",\"hbMs\":" + (Math.Max(1, HeartbeatSec) * 1000) + ",\"tickReplay\":" + (tickReplaySeen ? "true" : "false") +
                   ",\"orders\":{\"allowed\":" + (AllowOrderCommands ? "true" : "false") + "},\"accounts\":[" + names + "]}";
        }

        private void ReadLoop(Client c)
        {
            while (!c.Closed)
            {
                int opcode;
                byte[] payload = ReadFrame(c.Stream, out opcode);
                if (payload == null || opcode == 0x8) return;
                if (opcode == 0x9) { lock (sync) WriteFrame(c.Stream, 0xA, payload); continue; }
                if (opcode != 0x1) continue;
                string msg = Encoding.UTF8.GetString(payload);
                try { HandleCommand(c, msg); }
                catch (Exception ex) { SendTo(c, "{\"t\":\"order-reject\",\"id\":" + Q(JStr(msg, "id")) + ",\"reason\":" + Q("bridge error: " + ex.Message) + "}"); }
            }
        }

        private static bool Handshake(NetworkStream stream, out string path)
        {
            path = "/";
            var buf = new byte[8192];
            int n = stream.Read(buf, 0, buf.Length);
            if (n <= 0) return false;
            string req = Encoding.ASCII.GetString(buf, 0, n);
            int sp1 = req.IndexOf(' ');
            int sp2 = sp1 >= 0 ? req.IndexOf(' ', sp1 + 1) : -1;
            if (sp1 > 0 && sp2 > sp1) path = req.Substring(sp1 + 1, sp2 - sp1 - 1);
            // Only TradeMax may connect: browsers always send Origin, so a web page (any http/https site open in the
            // user's browser) is refused. Allowed: no Origin (native clients), "null" / file:// (the desktop app),
            // and localhost (the dev preview).
            const string originHeader = "Origin:";
            int oi = req.IndexOf("\r\n" + originHeader, StringComparison.OrdinalIgnoreCase);
            if (oi >= 0)
            {
                string origin = req.Substring(oi + 2 + originHeader.Length).Split('\r')[0].Trim().ToLowerInvariant();
                bool okOrigin = origin == "null" || origin.StartsWith("file://")
                    || origin.StartsWith("http://localhost") || origin.StartsWith("http://127.0.0.1");
                if (!okOrigin)
                {
                    byte[] deny = Encoding.ASCII.GetBytes("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    stream.Write(deny, 0, deny.Length);
                    return false;
                }
            }
            const string keyHeader = "Sec-WebSocket-Key:";
            int i = req.IndexOf(keyHeader, StringComparison.OrdinalIgnoreCase);
            if (i < 0) return false;
            string key = req.Substring(i + keyHeader.Length).Split('\r')[0].Trim();
            string accept;
            using (var sha1 = SHA1.Create())
                accept = Convert.ToBase64String(sha1.ComputeHash(Encoding.ASCII.GetBytes(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")));
            byte[] resp = Encoding.ASCII.GetBytes("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
            stream.Write(resp, 0, resp.Length);
            return true;
        }

        private static byte[] ReadExact(NetworkStream s, int n)
        {
            var b = new byte[n];
            int got = 0;
            while (got < n)
            {
                int r = s.Read(b, got, n - got);
                if (r <= 0) return null;
                got += r;
            }
            return b;
        }

        /// <summary>One client frame (masked per RFC 6455); null when the socket closed.</summary>
        private static byte[] ReadFrame(NetworkStream s, out int opcode)
        {
            opcode = 0;
            byte[] h = ReadExact(s, 2);
            if (h == null) return null;
            opcode = h[0] & 0x0F;
            bool masked = (h[1] & 0x80) != 0;
            long len = h[1] & 0x7F;
            if (len == 126) { var e = ReadExact(s, 2); if (e == null) return null; len = (e[0] << 8) | e[1]; }
            else if (len == 127) { var e = ReadExact(s, 8); if (e == null) return null; len = 0; for (int k = 0; k < 8; k++) len = (len << 8) | e[k]; }
            if (len > 1 << 20) return null; // commands are small
            byte[] mask = masked ? ReadExact(s, 4) : null;
            if (masked && mask == null) return null;
            byte[] p = len > 0 ? ReadExact(s, (int)len) : new byte[0];
            if (p == null) return null;
            if (masked) for (int k = 0; k < p.Length; k++) p[k] ^= mask[k % 4];
            return p;
        }

        private static byte[] Frame(byte opcode, byte[] payload)
        {
            byte[] header;
            if (payload.Length < 126) header = new byte[] { (byte)(0x80 | opcode), (byte)payload.Length };
            else if (payload.Length <= ushort.MaxValue) header = new byte[] { (byte)(0x80 | opcode), 126, (byte)(payload.Length >> 8), (byte)payload.Length };
            else
            {
                header = new byte[10];
                header[0] = (byte)(0x80 | opcode); header[1] = 127;
                long len = payload.Length;
                for (int k = 0; k < 8; k++) header[9 - k] = (byte)(len >> (8 * k));
            }
            var f = new byte[header.Length + payload.Length];
            Buffer.BlockCopy(header, 0, f, 0, header.Length);
            Buffer.BlockCopy(payload, 0, f, header.Length, payload.Length);
            return f;
        }

        private static void WriteFrame(NetworkStream s, byte opcode, byte[] payload)
        {
            var f = Frame(opcode, payload);
            s.Write(f, 0, f.Length);
        }

        private void CloseClient(Client c)
        {
            c.Closed = true;
            try { c.Stream.Close(); } catch { }
            try { c.Tcp.Close(); } catch { }
        }

        /// <summary>Broadcast one text frame (caller holds sync). Clients still receiving history get it queued.</summary>
        private void BroadcastLocked(string json)
        {
            byte[] f = Frame(0x1, Encoding.UTF8.GetBytes(json));
            for (int i = clients.Count - 1; i >= 0; i--)
            {
                var c = clients[i];
                if (!c.Ready) { if (c.Queue.Count < 200000) c.Queue.Add(f); continue; }
                try { c.Stream.Write(f, 0, f.Length); }
                catch { CloseClient(c); clients.RemoveAt(i); }
            }
        }

        private void Broadcast(string json) { lock (sync) BroadcastLocked(json); }

        private void SendTo(Client c, string json)
        {
            byte[] f = Frame(0x1, Encoding.UTF8.GetBytes(json));
            lock (sync)
            {
                if (!c.Ready) { c.Queue.Add(f); return; }
                try { c.Stream.Write(f, 0, f.Length); } catch { CloseClient(c); }
            }
        }

        private void OnHeartbeat(object state)
        {
            try
            {
                Broadcast("{\"t\":\"ping\",\"ts\":" + ToMs(DateTime.UtcNow) + "}");
                SubscribeAccounts();
                foreach (var a in AccountJsons(false)) Broadcast(a);
            }
            catch { }
        }

        // ───────────────────────────── Accounts / orders ─────────────────────────────

        private static List<Account> AccountsSnapshot()
        {
            var list = new List<Account>();
            lock (Account.All) foreach (Account a in Account.All) list.Add(a);
            return list;
        }

        private void SubscribeAccounts()
        {
            foreach (var a in AccountsSnapshot())
            {
                lock (subscribed)
                {
                    if (subscribed.Contains(a)) continue;
                    subscribed.Add(a);
                }
                a.OrderUpdate += OnOrderUpdate;
                a.ExecutionUpdate += OnExecutionUpdate;
                a.PositionUpdate += OnPositionUpdate;
            }
        }

        private static bool IsSim(Account a)
        {
            return a.Name.StartsWith("Sim", StringComparison.OrdinalIgnoreCase) || a.Name.StartsWith("Playback", StringComparison.OrdinalIgnoreCase);
        }

        private string OrdersBlockReason(Account a)
        {
            if (!AllowOrderCommands) return "\"Allow order commands from TradeMax\" is off in the TradeMaxBridge indicator properties";
            if (a != null && a.ConnectionStatus != ConnectionStatus.Connected) return "account " + a.Name + " is not connected";
            return "";
        }

        private List<string> AccountJsons(bool force)
        {
            var list = new List<string>();
            foreach (var a in AccountsSnapshot())
            {
                string reason = OrdersBlockReason(a);
                string json = "{\"t\":\"account\",\"id\":" + Q(a.Name) + ",\"name\":" + Q(a.Name) +
                    ",\"balance\":" + N(a.Get(AccountItem.CashValue, Currency.UsDollar)) +
                    ",\"equity\":" + N(a.Get(AccountItem.NetLiquidation, Currency.UsDollar)) +
                    ",\"rpnl\":" + N(a.Get(AccountItem.RealizedProfitLoss, Currency.UsDollar)) +
                    ",\"upnl\":" + N(a.Get(AccountItem.UnrealizedProfitLoss, Currency.UsDollar)) +
                    ",\"currency\":\"USD\",\"allowOrders\":" + (reason == "" ? "true" : "false") + ",\"reason\":" + Q(reason) +
                    ",\"demo\":" + (IsSim(a) ? "true" : "false") + "}";
                lock (lastAccountMsg)
                {
                    string prev;
                    if (!force && lastAccountMsg.TryGetValue(a.Name, out prev) && prev == json) continue;
                    lastAccountMsg[a.Name] = json;
                }
                list.Add(json);
            }
            return list;
        }

        private static string JStr(string s, string key)
        {
            var m = Regex.Match(s, "\"" + Regex.Escape(key) + "\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"");
            return m.Success ? Regex.Unescape(m.Groups[1].Value) : "";
        }

        private static bool JNum(string s, string key, out double v)
        {
            v = 0;
            var m = Regex.Match(s, "\"" + Regex.Escape(key) + "\"\\s*:\\s*(-?[0-9][0-9.eE+\\-]*)");
            return m.Success && double.TryParse(m.Groups[1].Value, NumberStyles.Float, CultureInfo.InvariantCulture, out v);
        }

        private void Reject(Client c, string id, string account, string reason)
        {
            string json = "{\"t\":\"order-reject\",\"id\":" + Q(id) + ",\"account\":" + Q(account) + ",\"reason\":" + Q(reason) + "}";
            if (c != null) SendTo(c, json); else Broadcast(json);
        }

        private void Ack(string id, string account, string status)
        {
            Broadcast("{\"t\":\"order-ack\",\"id\":" + Q(id) + ",\"account\":" + Q(account) + ",\"status\":" + Q(status) + "}");
        }

        private static Account FindAccount(string name)
        {
            foreach (var a in AccountsSnapshot()) if (a.Name == name) return a;
            return null;
        }

        private void HandleCommand(Client c, string msg)
        {
            string t = JStr(msg, "t");
            if (t == "ping")
            {
                double id;
                JNum(msg, "id", out id);
                SendTo(c, "{\"t\":\"pong\",\"id\":" + ((long)id) + ",\"ts\":" + ToMs(DateTime.UtcNow) + "}");
                return;
            }
            if (t == "pong") return;
            if (t == "resync") { SendHistory(c); return; }
            if (t == "accounts") { SubscribeAccounts(); foreach (var a in AccountJsons(true)) SendTo(c, a); return; }
            if (t != "order" && t != "modify" && t != "cancel" && t != "flatten") return;

            string oid = JStr(msg, "id");
            if (oid == "") oid = t;
            string accountName = JStr(msg, "account");
            Account acct = accountName == "" ? null : FindAccount(accountName);
            string block = OrdersBlockReason(acct);
            if (block != "") { Reject(c, oid, accountName, block); return; }
            if (acct == null) { Reject(c, oid, accountName, "account '" + accountName + "' not found in NinjaTrader"); return; }

            if (t == "order") DoOrder(c, msg, oid, acct);
            else if (t == "modify") DoModify(c, msg, oid, acct);
            else if (t == "cancel") DoCancel(c, oid, acct);
            else DoFlatten(c, oid, acct, JStr(msg, "symbol"));
        }

        private int SignedPosition(Account acct, Instrument inst)
        {
            lock (acct.Positions)
                foreach (Position p in acct.Positions)
                    if (p.Instrument == inst)
                        return p.MarketPosition == MarketPosition.Long ? p.Quantity : p.MarketPosition == MarketPosition.Short ? -p.Quantity : 0;
            return 0;
        }

        /// <summary>This instrument's position on every account (0 = flat), so TradeMax knows what was open before it connected.</summary>
        private List<string> PositionJsons()
        {
            var list = new List<string>();
            foreach (var a in AccountsSnapshot())
            {
                int q = 0;
                double avg = 0;
                lock (a.Positions)
                    foreach (Position p in a.Positions)
                        if (p.Instrument == Instrument && p.MarketPosition != MarketPosition.Flat)
                        {
                            q = p.MarketPosition == MarketPosition.Long ? p.Quantity : -p.Quantity;
                            avg = p.AveragePrice;
                        }
                list.Add("{\"t\":\"position\",\"account\":" + Q(a.Name) + ",\"symbol\":" + Q(symbol) + ",\"qty\":" + q + ",\"avg\":" + N(avg) + "}");
            }
            return list;
        }

        private double Round(double price)
        {
            return tickSize > 0 ? Instrument.MasterInstrument.RoundToTickSize(price) : price;
        }

        private void DoOrder(Client c, string msg, string id, Account acct)
        {
            string sym = JStr(msg, "symbol");
            if (sym != symbol) { Reject(c, id, acct.Name, "symbol " + sym + " is not this chart's instrument " + symbol); return; }
            string side = JStr(msg, "side");
            string type = JStr(msg, "type");
            double q, price, sl, tp;
            if (!JNum(msg, "qty", out q) || q < 1 || Math.Abs(q - Math.Round(q)) > 1e-9) { Reject(c, id, acct.Name, "qty must be a whole number of contracts ≥ 1"); return; }
            if (!JNum(msg, "sl", out sl) || sl <= 0) { Reject(c, id, acct.Name, "stop-loss required"); return; }
            if (!JNum(msg, "tp", out tp)) tp = 0;
            JNum(msg, "price", out price);
            lock (tracked) if (tracked.ContainsKey(id)) { Reject(c, id, acct.Name, "duplicate order id"); return; }
            int qty = (int)Math.Round(q);
            bool buy = side == "buy";
            int pos = SignedPosition(acct, Instrument);
            OrderAction action = buy ? (pos < 0 ? OrderAction.BuyToCover : OrderAction.Buy) : (pos > 0 ? OrderAction.Sell : OrderAction.SellShort);
            OrderType ot;
            double limit = 0, stop = 0;
            if (type == "market") ot = OrderType.Market;
            else if (type == "limit" && price > 0) { ot = OrderType.Limit; limit = Round(price); }
            else if (type == "stop" && price > 0) { ot = OrderType.StopMarket; stop = Round(price); }
            else { Reject(c, id, acct.Name, "unsupported order type " + type); return; }
            TimeInForce tif = JStr(msg, "tif") == "gtc" ? TimeInForce.Gtc : TimeInForce.Day;
            Order entry = acct.CreateOrder(Instrument, action, ot, OrderEntry.Automated, tif, qty, limit, stop, string.Empty, "TM-" + id, Core.Globals.MaxDate, null);
            var tr = new Tracked { Id = id, Acct = acct, Entry = entry, SlPrice = Round(sl), TpPrice = tp > 0 ? Round(tp) : 0, IsLong = buy };
            lock (tracked) tracked[id] = tr;
            acct.Submit(new[] { entry });
        }

        /// <summary>OCO stop-loss + take-profit for the contracts filled so far that have none yet (one pair per partial fill).</summary>
        private void PlaceBracket(Tracked tr, int filled)
        {
            int qty;
            lock (tr)
            {
                qty = filled - tr.Protected;
                if (qty <= 0) return;
                tr.Protected = filled;
            }
            string oco = "TMOCO-" + tr.Id + "-" + DateTime.UtcNow.Ticks + "-" + filled;
            OrderAction exit = tr.IsLong ? OrderAction.Sell : OrderAction.BuyToCover;
            var list = new List<Order>();
            Order sl = tr.Acct.CreateOrder(Instrument, exit, OrderType.StopMarket, OrderEntry.Automated, TimeInForce.Gtc, qty, 0, tr.SlPrice, oco, "TM-SL-" + tr.Id, Core.Globals.MaxDate, null);
            list.Add(sl);
            lock (tr) tr.Sls.Add(sl);
            if (tr.TpPrice > 0)
            {
                Order tp = tr.Acct.CreateOrder(Instrument, exit, OrderType.Limit, OrderEntry.Automated, TimeInForce.Gtc, qty, tr.TpPrice, 0, oco, "TM-TP-" + tr.Id, Core.Globals.MaxDate, null);
                list.Add(tp);
                lock (tr) tr.Tps.Add(tp);
            }
            tr.Acct.Submit(list.ToArray());
        }

        private void DoModify(Client c, string msg, string id, Account acct)
        {
            Tracked tr;
            lock (tracked) tracked.TryGetValue(id, out tr);
            if (tr == null) { Reject(c, id, acct.Name, "unknown order id " + id); return; }
            double sl, tp, price;
            var change = new List<Order>();
            if (JNum(msg, "sl", out sl) && sl > 0)
            {
                tr.SlPrice = Round(sl);
                lock (tr) foreach (Order o in tr.Sls) if (o != null && !Order.IsTerminalState(o.OrderState)) { o.StopPriceChanged = tr.SlPrice; change.Add(o); }
            }
            if (JNum(msg, "tp", out tp) && tp > 0)
            {
                tr.TpPrice = Round(tp);
                lock (tr) foreach (Order o in tr.Tps) if (o != null && !Order.IsTerminalState(o.OrderState)) { o.LimitPriceChanged = tr.TpPrice; change.Add(o); }
            }
            if (JNum(msg, "price", out price) && price > 0 && tr.Entry != null && !Order.IsTerminalState(tr.Entry.OrderState))
            {
                if (tr.Entry.OrderType == OrderType.Limit) { tr.Entry.LimitPriceChanged = Round(price); change.Add(tr.Entry); }
                else if (tr.Entry.OrderType == OrderType.StopMarket) { tr.Entry.StopPriceChanged = Round(price); change.Add(tr.Entry); }
            }
            if (change.Count > 0) acct.Change(change.ToArray());
            Ack(id, acct.Name, "modified");
        }

        private void DoCancel(Client c, string id, Account acct)
        {
            Tracked tr;
            lock (tracked) tracked.TryGetValue(id, out tr);
            if (tr == null || tr.Entry == null || Order.IsTerminalState(tr.Entry.OrderState)) { Reject(c, id, acct.Name, "no working order " + id); return; }
            acct.Cancel(new[] { tr.Entry });
        }

        /// <summary>Closes positions and cancels working orders: this instrument, or (no symbol) every instrument on the account (kill switch).</summary>
        private void DoFlatten(Client c, string id, Account acct, string sym)
        {
            var insts = new List<Instrument>();
            if (sym != "")
            {
                if (sym != symbol) { Reject(c, id, acct.Name, "symbol " + sym + " is not this chart's instrument " + symbol); return; }
                insts.Add(Instrument);
            }
            else
            {
                lock (acct.Positions) foreach (Position p in acct.Positions) if (p.MarketPosition != MarketPosition.Flat && !insts.Contains(p.Instrument)) insts.Add(p.Instrument);
                lock (acct.Orders) foreach (Order o in acct.Orders) if (!Order.IsTerminalState(o.OrderState) && !insts.Contains(o.Instrument)) insts.Add(o.Instrument);
                if (!insts.Contains(Instrument)) insts.Add(Instrument);
            }
            acct.Flatten(insts);
            Ack(id, acct.Name, "flatten sent for " + insts.Count + " instrument(s)");
        }

        private string IdOf(Order o, out string role)
        {
            role = "exit";
            if (o == null || o.Name == null || !o.Name.StartsWith("TM-")) return "";
            if (o.Name.StartsWith("TM-SL-")) { role = "sl"; return o.Name.Substring(6); }
            if (o.Name.StartsWith("TM-TP-")) { role = "tp"; return o.Name.Substring(6); }
            role = "entry";
            return o.Name.Substring(3);
        }

        private void OnOrderUpdate(object sender, OrderEventArgs e)
        {
            try
            {
                string role;
                string id = IdOf(e.Order, out role);
                if (id == "") return;
                string acct = e.Order.Account != null ? e.Order.Account.Name : "";
                if (e.OrderState == OrderState.Rejected)
                {
                    Reject(null, id, acct, (role == "entry" ? "" : role.ToUpperInvariant() + " order: ") + e.Error + (string.IsNullOrEmpty(e.Comment) ? "" : " — " + e.Comment));
                    return;
                }
                if (role == "entry" && (e.OrderState == OrderState.Accepted || e.OrderState == OrderState.Working)) Ack(id, acct, e.OrderState.ToString().ToLowerInvariant());
                if (role == "entry" && e.OrderState == OrderState.Cancelled) Ack(id, acct, "cancelled");
                // Every partial fill is protected at once; a cancelled entry keeps the stop of the part that filled.
                if (role == "entry" && e.Filled > 0 && (e.OrderState == OrderState.PartFilled || e.OrderState == OrderState.Filled || e.OrderState == OrderState.Cancelled))
                {
                    Tracked tr;
                    lock (tracked) tracked.TryGetValue(id, out tr);
                    if (tr != null) PlaceBracket(tr, e.Filled);
                }
            }
            catch (Exception ex) { Print("TradeMaxBridge order update: " + ex.Message); }
        }

        private void OnExecutionUpdate(object sender, ExecutionEventArgs e)
        {
            try
            {
                var ex = e.Execution;
                if (ex == null || ex.Instrument != Instrument) return;
                string role;
                string id = IdOf(ex.Order, out role);
                bool buy = ex.MarketPosition == MarketPosition.Long;
                Broadcast("{\"t\":\"fill\",\"id\":" + Q(id) + ",\"account\":" + Q(ex.Account != null ? ex.Account.Name : "") + ",\"symbol\":" + Q(symbol) +
                          ",\"side\":\"" + (buy ? "buy" : "sell") + "\",\"qty\":" + ex.Quantity + ",\"price\":" + N(ex.Price) + ",\"ts\":" + ToMs(ex.Time) + ",\"role\":\"" + role + "\"}");
            }
            catch (Exception x) { Print("TradeMaxBridge execution update: " + x.Message); }
        }

        private void OnPositionUpdate(object sender, PositionEventArgs e)
        {
            try
            {
                if (e.Position == null || e.Position.Instrument != Instrument) return;
                int q = e.MarketPosition == MarketPosition.Long ? e.Quantity : e.MarketPosition == MarketPosition.Short ? -e.Quantity : 0;
                Broadcast("{\"t\":\"position\",\"account\":" + Q(e.Position.Account != null ? e.Position.Account.Name : "") + ",\"symbol\":" + Q(symbol) +
                          ",\"qty\":" + q + ",\"avg\":" + N(e.AveragePrice) + "}");
            }
            catch (Exception x) { Print("TradeMaxBridge position update: " + x.Message); }
        }
    }
}
