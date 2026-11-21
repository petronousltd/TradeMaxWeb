// TradeMax bridge for ATAS (protocol v2 + optional hclusters), DATA ONLY.
// Streams the chart instrument's trades (with ATAS's real aggressor direction), market depth and the chart's
// footprint (cluster) history to TradeMax over a local WebSocket (ws://127.0.0.1:<Port>, default 8768).
// It forwards whatever your ATAS connection already provides (Rithmic, CQG, crypto exchanges …), so normal
// data licensing applies. No order routing: the hello always says orders: { allowed: false }.
//
// Install: TradeMax → Tools → Bridges → ATAS → Install bridge (copies TradeMax.AtasBridge.dll into
// %APPDATA%\ATAS\Indicators), restart ATAS, add the indicator "TradeMax Bridge" to a chart of the instrument,
// then in TradeMax choose Feed → ATAS bridge.
//
// Bridge → TradeMax on every connect: hello {t:"hello",v:2,src:"atas",symbol,exchange,tickSize,tickValue?,
// pointValue?,mode:"trade",hbMs,orders:{allowed:false},clusters:true}, then history:
//   hclusters {tf:<candle ms, 0 = irregular>, stamp:"open", d:[[t,o,h,l,c,v,[[price,bid,ask(,between)],…],
//              maxDelta,minDelta,ticks], …]}   (closed chart candles, exact per-price bid/ask volume)
//   hticks    {d:[[ts,price,size,side], …]}  (trades of the forming candle when the bridge saw all of them)
//   history-end {ticks,bars,clusters}
// then live trade / book frames and a ping every HeartbeatSec. TradeMax → bridge: resync, ping, pong
// (order commands are answered with order-reject). All timestamps are UTC epoch milliseconds.
//
// Threads: ATAS's calculation/data thread only appends to small locked structures (trade log, book) and enqueues
// pre-built frames; serialization of history and book snapshots, sockets and heartbeats run on background threads.
// Uses a TcpListener bound to 127.0.0.1 with a minimal RFC 6455 implementation (no admin URL reservation).
using System.Collections.Concurrent;
using System.ComponentModel;
using System.ComponentModel.DataAnnotations;
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

using ATAS.Indicators;

namespace TradeMax.AtasBridge;

[DisplayName("TradeMax Bridge")]
[Description("Streams trades (real aggressor side), market depth and footprint history to TradeMax on ws://127.0.0.1:Port. Data only — no order routing.")]
public class TradeMaxBridge : Indicator
{
    private sealed class Client
    {
        public TcpClient Tcp;
        public NetworkStream Stream;
        /// <summary>Frames for the sender thread (the only writer on the socket).</summary>
        public readonly BlockingCollection<byte[]> Out = new(new ConcurrentQueue<byte[]>());
        /// <summary>Live frames parked while the client's history is being built.</summary>
        public readonly List<byte[]> Pending = new();
        public bool Ready;
        public volatile bool Closed;
        public int HistoryGen;
    }

    private struct TickRec
    {
        public long Ts;
        public decimal P;
        public decimal S;
        public int Side;
    }

    private const int MaxLogTicks = 2_000_000;
    private const int MaxQueuedFrames = 300_000;
    private static readonly CultureInfo Inv = CultureInfo.InvariantCulture;

    private readonly object _sync = new();
    private readonly object _bookLock = new();
    private readonly object _serverLock = new();
    private readonly List<Client> _clients = new();
    private readonly List<TickRec> _log = new();
    /// <summary>Timestamp of the oldest logged trade (long.MaxValue = log empty / reset).</summary>
    private long _logFrom = long.MaxValue;
    private readonly SortedDictionary<decimal, decimal> _bids = new();
    private readonly SortedDictionary<decimal, decimal> _asks = new();
    private bool _bookDirty;
    private bool _bookSeeded;
    private DateTime _lastBookSent = DateTime.MinValue;
    private decimal _bestBid, _bestAsk, _lastPrice;
    private int _lastDir = 1;

    private TcpListener _listener;
    private int _listenPort;
    private Timer _timer;
    private DateTime _lastPing = DateTime.MinValue;
    private volatile bool _historyReady;
    private volatile bool _disposed;
    private string _helloKey = "";
    private decimal _tickCost;

    private int _port = 8768;

    [Display(Name = "Port", GroupName = "TradeMax", Order = 10, Description = "Local WebSocket port (127.0.0.1 only). TradeMax's ATAS bridge feed uses 8768.")]
    [Range(1024, 65535)]
    public int Port
    {
        get => _port;
        set
        {
            if (_port == value) return;
            _port = value;
            if (_listener != null) RestartServer();
        }
    }

    [Display(Name = "Max history candles", GroupName = "TradeMax", Order = 20, Description = "Chart candles (with their footprint clusters) sent on connect.")]
    [Range(0, 20000)]
    public int MaxHistoryBars { get; set; } = 3000;

    [Display(Name = "Depth levels per side", GroupName = "TradeMax", Order = 30)]
    [Range(1, 200)]
    public int DepthLevels { get; set; } = 20;

    [Display(Name = "Book updates (ms)", GroupName = "TradeMax", Order = 40, Description = "Minimum interval between order-book frames (100 ms ≈ 10/s).")]
    [Range(20, 5000)]
    public int BookIntervalMs { get; set; } = 100;

    [Display(Name = "Heartbeat (s)", GroupName = "TradeMax", Order = 50)]
    [Range(1, 60)]
    public int HeartbeatSec { get; set; } = 5;

    [Display(Name = "Time correction (hours)", GroupName = "TradeMax", Order = 60, Description = "Added to ATAS times before sending. Leave 0: ATAS candle and trade times are UTC.")]
    [Range(-24, 24)]
    public int TimeShiftHours { get; set; }

    public TradeMaxBridge()
        : base(true)
    {
        Panel = IndicatorDataProvider.CandlesPanel;
        if (DataSeries.Count > 0 && DataSeries[0] is ValueDataSeries vs)
        {
            vs.VisualType = VisualMode.Hide;
            vs.IsHidden = true;
            vs.ShowZeroValue = false;
        }
    }

    // ───────────────────────────── ATAS callbacks (calculation / data thread) ─────────────────────────────

    protected override void OnRecalculate()
    {
        // History reload (instrument / timeframe change, reconnect): drop everything built on the old series.
        _historyReady = false;
        lock (_sync)
        {
            _log.Clear();
            _logFrom = long.MaxValue;
        }
        lock (_bookLock)
        {
            _bids.Clear();
            _asks.Clear();
            _bookSeeded = false;
        }
    }

    protected override void OnFinishRecalculate()
    {
        try { _tickCost = TradingManager?.Security?.TickCost ?? 0m; } catch { _tickCost = 0m; }
        _historyReady = true;
        EnsureServer();
        // Every connected client gets a fresh hello + history (new instrument, timeframe or reloaded candles).
        string key = HelloKey();
        bool changed = key != _helloKey;
        _helloKey = key;
        List<Client> snap;
        lock (_sync) snap = _clients.Where(c => c.Ready && !c.Closed).ToList();
        if (snap.Count > 0)
        {
            Log($"TradeMaxBridge: chart reloaded{(changed ? " (" + key + ")" : "")} — re-sending hello + history to {snap.Count} client(s)");
            foreach (var c in snap) ThreadPool.QueueUserWorkItem(_ => SafeSendHistory(c));
        }
    }

    protected override void OnCalculate(int bar, decimal value)
    {
        if (bar != CurrentBar - 1 || !_historyReady) return;
        EnsureServer();
        if (!_bookSeeded) SeedBook();
    }

    protected override void OnNewTrade(MarketDataArg trade)
    {
        if (trade == null || trade.Price <= 0 || trade.Volume <= 0) return;
        int dir;
        if (trade.Direction == TradeDirection.Buy) dir = 1;
        else if (trade.Direction == TradeDirection.Sell) dir = -1;
        else
        {
            // "Between" (no aggressor from the exchange): quote rule, then tick rule.
            decimal bid = _bestBid, ask = _bestAsk;
            dir = ask > 0 && trade.Price >= ask ? 1 : bid > 0 && trade.Price <= bid ? -1 : trade.Price > _lastPrice ? 1 : trade.Price < _lastPrice ? -1 : _lastDir;
        }
        _lastDir = dir;
        _lastPrice = trade.Price;
        var t = new TickRec { Ts = ToMs(trade.Time), P = trade.Price, S = trade.Volume, Side = dir };
        byte[] frame = TextFrame("{\"t\":\"trade\",\"ts\":" + t.Ts + ",\"p\":" + N(t.P) + ",\"s\":" + N(t.S) + ",\"side\":\"" + (dir > 0 ? "buy" : "sell") + "\"}");
        lock (_sync)
        {
            _log.Add(t);
            if (_logFrom == long.MaxValue) _logFrom = t.Ts;
            if (_log.Count > MaxLogTicks)
            {
                _log.RemoveRange(0, _log.Count - MaxLogTicks * 9 / 10);
                _logFrom = _log[0].Ts;
            }
            BroadcastLocked(frame);
        }
    }

    protected override void OnBestBidAskChanged(MarketDataArg depth)
    {
        if (depth == null) return;
        if (depth.DataType == MarketDataType.Bid) _bestBid = depth.Price;
        else if (depth.DataType == MarketDataType.Ask) _bestAsk = depth.Price;
    }

    protected override void MarketDepthChanged(MarketDataArg depth)
    {
        if (depth == null) return;
        lock (_bookLock) ApplyDepth(depth);
    }

    private void ApplyDepth(MarketDataArg d)
    {
        var side = d.DataType == MarketDataType.Bid ? _bids : d.DataType == MarketDataType.Ask ? _asks : null;
        if (side == null) return;
        if (d.Volume <= 0) side.Remove(d.Price);
        else side[d.Price] = d.Volume;
        _bookDirty = true;
    }

    private void SeedBook()
    {
        try
        {
            var snap = MarketDepthInfo?.GetMarketDepthSnapshot();
            lock (_bookLock)
            {
                _bids.Clear();
                _asks.Clear();
                if (snap != null) foreach (var d in snap) ApplyDepth(d);
                _bookSeeded = true;
                _bookDirty = true;
            }
        }
        catch
        {
            _bookSeeded = true; // no depth on this connection; MarketDepthChanged still fills the book
        }
    }

    protected override void OnDispose()
    {
        _disposed = true;
        StopServer();
        base.OnDispose();
    }

    // ───────────────────────────── Server ─────────────────────────────

    private void EnsureServer()
    {
        if (_disposed) return;
        lock (_serverLock)
        {
            if (_listener != null) return;
            try
            {
                var l = new TcpListener(IPAddress.Loopback, _port);
                l.Start();
                _listener = l;
                _listenPort = _port;
                new Thread(() => AcceptLoop(l)) { IsBackground = true, Name = "TradeMaxBridge accept" }.Start();
                _timer ??= new Timer(OnTimer, null, 50, 50);
                Log($"TradeMaxBridge listening on ws://127.0.0.1:{_port} ({InstrumentInfo?.Instrument}) — data only, orders off");
            }
            catch (Exception ex)
            {
                _listener = null;
                Log($"TradeMaxBridge: cannot listen on 127.0.0.1:{_port} — {ex.Message} (is another chart already running the bridge on this port?)");
            }
        }
    }

    private void StopServer()
    {
        lock (_serverLock)
        {
            try { _timer?.Dispose(); } catch { }
            _timer = null;
            try { _listener?.Stop(); } catch { }
            _listener = null;
        }
        lock (_sync)
        {
            foreach (var c in _clients) CloseClient(c);
            _clients.Clear();
        }
    }

    private void RestartServer()
    {
        StopServer();
        EnsureServer();
    }

    private void AcceptLoop(TcpListener l)
    {
        while (!_disposed)
        {
            TcpClient tcp;
            try { tcp = l.AcceptTcpClient(); }
            catch { return; }
            if (tcp.Client.RemoteEndPoint is not IPEndPoint remote || !IPAddress.IsLoopback(remote.Address))
            {
                try { tcp.Close(); } catch { }
                continue;
            }
            new Thread(() => Serve(tcp)) { IsBackground = true, Name = "TradeMaxBridge client" }.Start();
        }
    }

    private void Serve(TcpClient tcp)
    {
        var c = new Client { Tcp = tcp };
        try
        {
            tcp.NoDelay = true;
            c.Stream = tcp.GetStream();
            if (!Handshake(c.Stream, out string path)) { tcp.Close(); return; }
            if (path.StartsWith("/probe", StringComparison.OrdinalIgnoreCase))
            {
                // "Test connection" from TradeMax: hello only, then close.
                WriteRaw(c.Stream, TextFrame(HelloJson()));
                WriteRaw(c.Stream, Frame(0x8, Array.Empty<byte>()));
                tcp.Close();
                return;
            }
            lock (_sync) _clients.Add(c); // Ready = false: live frames are parked in Pending
            new Thread(() => SendLoop(c)) { IsBackground = true, Name = "TradeMaxBridge sender" }.Start();
            SafeSendHistory(c);
            ReadLoop(c);
        }
        catch { }
        finally
        {
            lock (_sync)
            {
                _clients.Remove(c);
                CloseClient(c);
            }
        }
    }

    private void SendLoop(Client c)
    {
        try
        {
            foreach (var f in c.Out.GetConsumingEnumerable())
            {
                if (c.Closed) break;
                c.Stream.Write(f, 0, f.Length);
            }
        }
        catch { }
        lock (_sync) CloseClient(c);
    }

    private void ReadLoop(Client c)
    {
        while (!c.Closed)
        {
            byte[] payload = ReadFrame(c.Stream, out int opcode);
            if (payload == null || opcode == 0x8) return;
            if (opcode == 0x9) { Enqueue(c, Frame(0xA, payload), true); continue; }
            if (opcode != 0x1) continue;
            string msg = Encoding.UTF8.GetString(payload);
            string t = JStr(msg, "t");
            switch (t)
            {
                case "ping":
                    JNum(msg, "id", out double id);
                    Enqueue(c, TextFrame("{\"t\":\"pong\",\"id\":" + (long)id + ",\"ts\":" + NowMs() + "}"), true);
                    break;
                case "resync":
                    ThreadPool.QueueUserWorkItem(_ => SafeSendHistory(c));
                    break;
                case "order":
                case "modify":
                case "cancel":
                case "flatten":
                    Enqueue(c, TextFrame("{\"t\":\"order-reject\",\"id\":" + Q(JStr(msg, "id")) + ",\"reason\":\"the ATAS bridge is data only (no order routing)\"}"), true);
                    break;
            }
        }
    }

    /// <summary>Queues a frame for one client; `direct` skips the history parking (pong, rejects).</summary>
    private void Enqueue(Client c, byte[] frame, bool direct)
    {
        lock (_sync)
        {
            if (c.Closed) return;
            if (!c.Ready && !direct) { if (c.Pending.Count < MaxQueuedFrames) c.Pending.Add(frame); return; }
            if (c.Out.Count > MaxQueuedFrames) { CloseClient(c); return; }
            try { c.Out.Add(frame); } catch { }
        }
    }

    /// <summary>Broadcast one frame (caller holds _sync). Clients still receiving history get it parked.</summary>
    private void BroadcastLocked(byte[] frame)
    {
        for (int i = _clients.Count - 1; i >= 0; i--)
        {
            var c = _clients[i];
            if (c.Closed) { _clients.RemoveAt(i); continue; }
            if (!c.Ready) { if (c.Pending.Count < MaxQueuedFrames) c.Pending.Add(frame); continue; }
            if (c.Out.Count > MaxQueuedFrames) { CloseClient(c); _clients.RemoveAt(i); continue; } // client too slow
            try { c.Out.Add(frame); } catch { }
        }
    }

    private void Broadcast(byte[] frame)
    {
        lock (_sync) BroadcastLocked(frame);
    }

    private static void CloseClient(Client c)
    {
        if (c.Closed) return;
        c.Closed = true;
        try { c.Out.CompleteAdding(); } catch { }
        try { c.Stream?.Close(); } catch { }
        try { c.Tcp?.Close(); } catch { }
    }

    private void OnTimer(object state)
    {
        try
        {
            var now = DateTime.UtcNow;
            if ((now - _lastPing).TotalSeconds >= Math.Max(1, HeartbeatSec))
            {
                _lastPing = now;
                Broadcast(TextFrame("{\"t\":\"ping\",\"ts\":" + NowMs() + "}"));
            }
            if ((now - _lastBookSent).TotalMilliseconds >= Math.Max(20, BookIntervalMs))
            {
                string json = null;
                lock (_bookLock)
                {
                    if (_bookDirty)
                    {
                        _bookDirty = false;
                        json = BookJson();
                    }
                }
                if (json != null)
                {
                    _lastBookSent = now;
                    Broadcast(TextFrame(json));
                }
            }
        }
        catch { }
    }

    /// <summary>Top DepthLevels per side (caller holds _bookLock). Bids descending, asks ascending.</summary>
    private string BookJson()
    {
        int n = Math.Max(1, DepthLevels);
        var sb = new StringBuilder(64 + n * 40);
        sb.Append("{\"t\":\"book\",\"ts\":").Append(NowMs()).Append(",\"bids\":[");
        int k = 0;
        foreach (var kv in _bids.Reverse())
        {
            if (k >= n) break;
            if (k++ > 0) sb.Append(',');
            sb.Append('[').Append(N(kv.Key)).Append(',').Append(N(kv.Value)).Append(']');
        }
        sb.Append("],\"asks\":[");
        k = 0;
        foreach (var kv in _asks)
        {
            if (k >= n) break;
            if (k++ > 0) sb.Append(',');
            sb.Append('[').Append(N(kv.Key)).Append(',').Append(N(kv.Value)).Append(']');
        }
        sb.Append("]}");
        return sb.ToString();
    }

    // ───────────────────────────── Hello + history ─────────────────────────────

    private string HelloKey() => $"{InstrumentInfo?.Instrument}|{InstrumentInfo?.TickSize}|{ChartInfo?.ChartType}|{ChartInfo?.TimeFrame}";

    private string HelloJson()
    {
        var info = InstrumentInfo;
        decimal tick = info?.TickSize ?? 0m;
        decimal tickValue = _tickCost;
        var sb = new StringBuilder(256);
        sb.Append("{\"t\":\"hello\",\"v\":2,\"src\":\"atas\",\"symbol\":").Append(Q(info?.Instrument ?? ""))
          .Append(",\"exchange\":").Append(Q(info?.Exchange ?? ""))
          .Append(",\"tickSize\":").Append(N(tick));
        if (tickValue > 0 && tick > 0)
            sb.Append(",\"tickValue\":").Append(N(tickValue)).Append(",\"pointValue\":").Append(N(tickValue / tick));
        string chartType = "", timeFrame = "";
        try { chartType = ChartInfo?.ChartType ?? ""; timeFrame = ChartInfo?.TimeFrame ?? ""; } catch { }
        sb.Append(",\"mode\":\"trade\",\"hbMs\":").Append(Math.Max(1, HeartbeatSec) * 1000)
          .Append(",\"orders\":{\"allowed\":false},\"clusters\":true")
          .Append(",\"chartType\":").Append(Q(chartType)).Append(",\"timeFrame\":").Append(Q(timeFrame))
          .Append(",\"atasTimeZone\":").Append(info?.TimeZone ?? 0)
          .Append('}');
        return sb.ToString();
    }

    private void SafeSendHistory(Client c)
    {
        try { SendHistory(c); }
        catch (Exception ex)
        {
            Log("TradeMaxBridge history: " + ex.Message);
            lock (_sync) CloseClient(c);
        }
    }

    /// <summary>
    /// Hello + footprint history for one client. Live frames for it are parked from the snapshot on and flushed
    /// after history-end, so nothing is lost or doubled: closed candles come from ATAS's clusters; the forming
    /// candle comes as exact ticks from the bridge's own trade log when the log covers it (it saw a trade before
    /// the candle opened), otherwise as a cluster read now (a print or two at the boundary may differ).
    /// </summary>
    private void SendHistory(Client c)
    {
        for (int i = 0; i < 600 && !_historyReady && !c.Closed; i++) Thread.Sleep(100); // chart still loading
        if (c.Closed) return;
        int gen;
        List<TickRec> ticks = new();
        int forming;
        long formingTime = 0;
        bool useTicks = false;
        lock (_sync)
        {
            gen = ++c.HistoryGen;
            c.Ready = false;
            c.Pending.Clear(); // everything before this point is covered by the snapshot below
            try
            {
                forming = CurrentBar - 1;
                if (forming >= 0) formingTime = ToMs(GetCandle(forming).Time);
            }
            catch
            {
                forming = -1; // no candles available (chart not loaded): hello + live data only
            }
            if (forming >= 0)
            {
                useTicks = _logFrom < formingTime;
                if (useTicks)
                    foreach (var t in _log)
                        if (t.Ts >= formingTime) ticks.Add(t);
            }
        }
        var frames = new List<byte[]> { TextFrame(HelloJson()) };
        int nClusters = 0;
        if (forming >= 0 && MaxHistoryBars > 0)
        {
            int last = useTicks ? forming - 1 : forming;
            int first = Math.Max(0, forming + 1 - MaxHistoryBars);
            var rows = new List<string>(Math.Max(0, last - first + 1));
            var times = new List<long>(rows.Capacity);
            for (int b = first; b <= last; b++)
            {
                string row = null;
                long t = 0;
                for (int attempt = 0; attempt < 3 && row == null; attempt++)
                {
                    try { row = ClusterRow(GetCandle(b), out t); }
                    catch { Thread.Sleep(5); } // candle mutated under us (reload): retry
                }
                if (row == null) continue;
                rows.Add(row);
                times.Add(t);
            }
            long tf = InferTimeframe(times);
            for (int i = 0; i < rows.Count; i += 200)
            {
                var sb = new StringBuilder();
                sb.Append("{\"t\":\"hclusters\",\"tf\":").Append(tf).Append(",\"stamp\":\"open\",\"d\":[");
                for (int j = i; j < Math.Min(rows.Count, i + 200); j++)
                {
                    if (j > i) sb.Append(',');
                    sb.Append(rows[j]);
                }
                sb.Append("]}");
                frames.Add(TextFrame(sb.ToString()));
            }
            nClusters = rows.Count;
        }
        for (int i = 0; i < ticks.Count; i += 400)
        {
            var sb = new StringBuilder("{\"t\":\"hticks\",\"d\":[");
            for (int j = i; j < Math.Min(ticks.Count, i + 400); j++)
            {
                var t = ticks[j];
                if (j > i) sb.Append(',');
                sb.Append('[').Append(t.Ts).Append(',').Append(N(t.P)).Append(',').Append(N(t.S)).Append(',').Append(t.Side).Append(']');
            }
            sb.Append("]}");
            frames.Add(TextFrame(sb.ToString()));
        }
        frames.Add(TextFrame("{\"t\":\"history-end\",\"ticks\":" + ticks.Count + ",\"bars\":0,\"clusters\":" + nClusters + "}"));
        lock (_sync)
        {
            if (c.Closed || c.HistoryGen != gen) return; // a newer resync superseded this one
            try
            {
                foreach (var f in frames) c.Out.Add(f);
                foreach (var f in c.Pending) c.Out.Add(f);
            }
            catch { }
            c.Pending.Clear();
            c.Ready = true;
        }
    }

    /// <summary>[t,o,h,l,c,v,[[price,bid,ask(,between)],…],maxDelta,minDelta,ticks] for one candle.</summary>
    private string ClusterRow(IndicatorCandle k, out long t)
    {
        t = ToMs(k.Time);
        var sb = new StringBuilder(128);
        sb.Append('[').Append(t).Append(',').Append(N(k.Open)).Append(',').Append(N(k.High)).Append(',').Append(N(k.Low))
          .Append(',').Append(N(k.Close)).Append(',').Append(N(k.Volume)).Append(",[");
        int n = 0;
        var levels = k.GetAllPriceLevels();
        if (levels != null)
            foreach (var p in levels.OrderBy(x => x.Price))
            {
                if (p == null || (p.Bid <= 0 && p.Ask <= 0 && p.Between <= 0)) continue;
                if (n++ > 0) sb.Append(',');
                sb.Append('[').Append(N(p.Price)).Append(',').Append(N(p.Bid)).Append(',').Append(N(p.Ask));
                if (p.Between > 0) sb.Append(',').Append(N(p.Between));
                sb.Append(']');
            }
        sb.Append("],").Append(N(k.MaxDelta)).Append(',').Append(N(k.MinDelta)).Append(',').Append(N(k.Ticks)).Append(']');
        return sb.ToString();
    }

    /// <summary>
    /// Candle length in ms when the chart is a regular time chart (smallest gap, and ≥ 90% of the candle times
    /// aligned to it), else 0 (tick / volume / range / delta charts, or session-anchored daily bars).
    /// </summary>
    internal static long InferTimeframe(IReadOnlyList<long> times)
    {
        if (times.Count < 3) return 0;
        long min = long.MaxValue;
        for (int i = 1; i < times.Count; i++)
        {
            long d = times[i] - times[i - 1];
            if (d > 0 && d < min) min = d;
        }
        if (min == long.MaxValue || min < 1000 || min % 1000 != 0 || min > 86_400_000L) return 0;
        int aligned = 0;
        foreach (var t in times) if (t % min == 0) aligned++;
        return aligned >= times.Count * 0.9 ? min : 0;
    }

    // ───────────────────────────── WebSocket (RFC 6455, minimal) ─────────────────────────────

    private static bool Handshake(NetworkStream stream, out string path)
    {
        path = "/";
        var buf = new byte[8192];
        int n = 0;
        // Read until the end of the HTTP header (it may arrive in pieces).
        while (n < buf.Length)
        {
            int r = stream.Read(buf, n, buf.Length - n);
            if (r <= 0) return false;
            n += r;
            if (Encoding.ASCII.GetString(buf, 0, n).Contains("\r\n\r\n")) break;
        }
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
        string accept = Convert.ToBase64String(SHA1.HashData(Encoding.ASCII.GetBytes(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")));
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
        byte[] p = len > 0 ? ReadExact(s, (int)len) : Array.Empty<byte>();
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
            header[0] = (byte)(0x80 | opcode);
            header[1] = 127;
            long len = payload.Length;
            for (int k = 0; k < 8; k++) header[9 - k] = (byte)(len >> (8 * k));
        }
        var f = new byte[header.Length + payload.Length];
        Buffer.BlockCopy(header, 0, f, 0, header.Length);
        Buffer.BlockCopy(payload, 0, f, header.Length, payload.Length);
        return f;
    }

    private static byte[] TextFrame(string json) => Frame(0x1, Encoding.UTF8.GetBytes(json));

    private static void WriteRaw(NetworkStream s, byte[] f) => s.Write(f, 0, f.Length);

    // ───────────────────────────── Helpers ─────────────────────────────

    private static string N(decimal x) => x.ToString("0.############", Inv);

    private static string Q(string s)
    {
        if (s == null) return "\"\"";
        var sb = new StringBuilder(s.Length + 2).Append('"');
        foreach (char ch in s)
        {
            if (ch == '"' || ch == '\\') sb.Append('\\').Append(ch);
            else if (ch < 0x20) sb.Append("\\u").Append(((int)ch).ToString("x4", Inv));
            else sb.Append(ch);
        }
        return sb.Append('"').ToString();
    }

    private long ToMs(DateTime t)
    {
        // ATAS candle and trade times are UTC; an Unspecified kind is treated as UTC (never as local time).
        DateTime u = t.Kind == DateTimeKind.Local ? t.ToUniversalTime() : DateTime.SpecifyKind(t, DateTimeKind.Utc);
        if (TimeShiftHours != 0) u = u.AddHours(TimeShiftHours);
        return (long)(u - DateTime.UnixEpoch).TotalMilliseconds;
    }

    private static long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private static string JStr(string s, string key)
    {
        var m = Regex.Match(s, "\"" + Regex.Escape(key) + "\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"");
        return m.Success ? Regex.Unescape(m.Groups[1].Value) : "";
    }

    private static bool JNum(string s, string key, out double v)
    {
        v = 0;
        var m = Regex.Match(s, "\"" + Regex.Escape(key) + "\"\\s*:\\s*(-?[0-9][0-9.eE+\\-]*)");
        return m.Success && double.TryParse(m.Groups[1].Value, NumberStyles.Float, Inv, out v);
    }

    private void Log(string message)
    {
        try { Utils.Common.Logging.LoggerHelper.LogInfo(this, "{0}", new object[] { message }); } catch { }
    }
}
