// TradeMax dxFeed bridge — connects to a dxFeed market-data server with YOUR OWN dxFeed credentials (the same
// vendor library ATAS uses) and serves TradeMax's bridge protocol v2 on a local WebSocket, so CME / equities order
// flow reaches TradeMax straight from a dxFeed subscription, without ATAS in the middle.
//
// Build:   dotnet build -c Release          (needs the .NET 8 SDK; on Windows x64 also the VC++ 2015+ redistributable)
// Run:     dotnet run -c Release -- dxfeed-bridge.config.json
// Then in TradeMax: Home → Feed → "dxFeed bridge" → Start. The bridge serves ws://127.0.0.1:<port> (default 8769).
//
// Your credentials live only in the local config file on your machine; they are never sent anywhere but to dxFeed.
//
// LICENCE NOTE: a dxFeed login provisioned for another application (e.g. an ATAS_* login) may be bound to that app
// and rejected for this client, or may breach your data agreement. Confirm with your provider that the login may be
// used by a third-party / custom client before relying on this.
using System.Net;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using DxFeed.Graal.Net.Api;
using DxFeed.Graal.Net.Events.Market;

namespace TradeMax.DxFeedBridge;

/// <summary>Bridge configuration, read from the JSON file given on the command line.</summary>
internal sealed class BridgeConfig
{
    /// <summary>dxFeed data server, e.g. "carema.dxfeed.com:7920" (the "Data server" field in ATAS).</summary>
    public string Address { get; set; } = "demo.dxfeed.com:7300";
    /// <summary>dxFeed login (the "Login" field). Leave empty for the no-auth demo server.</summary>
    public string User { get; set; } = "";
    /// <summary>dxFeed password. Leave empty for the demo server.</summary>
    public string Password { get; set; } = "";
    /// <summary>Optional entitlement token. When set it is appended as [login=entitle:TOKEN] and User/Password are ignored.</summary>
    public string Token { get; set; } = "";
    /// <summary>dxFeed symbol, e.g. "/NQZ26:XCME" or "NQ" for the front month.</summary>
    public string Symbol { get; set; } = "/ESH26:XCME";
    /// <summary>Instrument tick size, sent to TradeMax so it sizes the footprint rows (e.g. 0.25 for ES, 0.1 for NQ).</summary>
    public double TickSize { get; set; } = 0.25;
    /// <summary>Local port TradeMax connects to.</summary>
    public int Port { get; set; } = 8769;
}

internal static class Program
{
    private static readonly JsonSerializerOptions JsonOpts = new() { PropertyNameCaseInsensitive = true };
    private static readonly HashSet<WebSocket> Clients = new();
    private static readonly object ClientLock = new();
    private static BridgeConfig _cfg = new();

    private static async Task<int> Main(string[] args)
    {
        var path = args.Length > 0 ? args[0] : "dxfeed-bridge.config.json";
        if (File.Exists(path))
        {
            try { _cfg = JsonSerializer.Deserialize<BridgeConfig>(File.ReadAllText(path), JsonOpts) ?? new BridgeConfig(); }
            catch (Exception e) { Console.Error.WriteLine($"Could not read {path}: {e.Message}"); return 1; }
        }
        else
        {
            Console.Error.WriteLine($"Config file '{path}' not found — using the dxFeed demo server (no auth, delayed data). Copy dxfeed-bridge.config.example.json to {path} and fill in your credentials for real data.");
        }

        Console.WriteLine($"TradeMax dxFeed bridge — symbol {_cfg.Symbol}, serving ws://127.0.0.1:{_cfg.Port}");

        try { ConnectDxFeed(); }
        catch (Exception e) { Console.Error.WriteLine($"dxFeed connection failed: {e.Message}"); return 2; }

        await ServeAsync();
        return 0;
    }

    /// <summary>Opens the dxFeed connection and starts streaming TimeAndSale (trades with the exchange aggressor side).</summary>
    private static void ConnectDxFeed()
    {
        var endpoint = DXEndpoint.Create();
        var address = _cfg.Address;
        if (!string.IsNullOrWhiteSpace(_cfg.Token))
        {
            address = $"{_cfg.Address}[login=entitle:{_cfg.Token}]";
        }
        else if (!string.IsNullOrWhiteSpace(_cfg.User))
        {
            // Fixed user credentials, applied before Connect (dxFeed resolves them against its authorization service).
            endpoint.User(_cfg.User);
            endpoint.Password(_cfg.Password);
        }
        endpoint.Connect(address);

        var sub = endpoint.GetFeed().CreateSubscription(typeof(TimeAndSale));
        sub.AddEventListener(events =>
        {
            foreach (var ev in events)
            {
                if (ev is not TimeAndSale t) continue;
                // Only prints with a real size and a known aggressor side (TradeMax labels buys / sells from it).
                if (t.Size <= 0) continue;
                var side = t.AggressorSide == Side.Buy ? "buy" : t.AggressorSide == Side.Sell ? "sell" : null;
                if (side is null) continue;
                Broadcast($"{{\"t\":\"trade\",\"ts\":{t.Time},\"p\":{Num(t.Price)},\"s\":{Num(t.Size)},\"side\":\"{side}\"}}");
            }
        });
        sub.AddSymbols(_cfg.Symbol);
        Console.WriteLine("dxFeed connected; streaming TimeAndSale.");
    }

    /// <summary>Minimal WebSocket server: TradeMax connects, gets a hello + history-end, then live trades.</summary>
    private static async Task ServeAsync()
    {
        var listener = new HttpListener();
        listener.Prefixes.Add($"http://127.0.0.1:{_cfg.Port}/");
        try { listener.Start(); }
        catch (Exception e) { Console.Error.WriteLine($"Cannot listen on port {_cfg.Port}: {e.Message} (is another bridge already running?)"); return; }

        while (true)
        {
            HttpListenerContext ctx;
            try { ctx = await listener.GetContextAsync(); }
            catch { break; }
            if (!ctx.Request.IsWebSocketRequest)
            {
                ctx.Response.StatusCode = 426; // Upgrade Required
                ctx.Response.Close();
                continue;
            }
            _ = HandleClientAsync(ctx);
        }
    }

    private static async Task HandleClientAsync(HttpListenerContext ctx)
    {
        WebSocket ws;
        try { ws = (await ctx.AcceptWebSocketAsync(null)).WebSocket; }
        catch { return; }

        lock (ClientLock) Clients.Add(ws);
        Console.WriteLine("TradeMax connected.");
        try
        {
            // Hello (v2): instrument + tick size; this bridge streams data only, no orders. History is empty (live-forward).
            await SendAsync(ws, $"{{\"t\":\"hello\",\"v\":2,\"src\":\"dxfeed\",\"symbol\":{Str(_cfg.Symbol)},\"tickSize\":{Num(_cfg.TickSize)},\"mode\":\"trade\",\"hbMs\":5000,\"orders\":{{\"allowed\":false}}}}");
            await SendAsync(ws, "{\"t\":\"history-end\",\"ticks\":0,\"bars\":0}");

            var buf = new byte[4096];
            while (ws.State == WebSocketState.Open)
            {
                var res = await ws.ReceiveAsync(new ArraySegment<byte>(buf), CancellationToken.None);
                if (res.MessageType == WebSocketMessageType.Close) break;
                var text = Encoding.UTF8.GetString(buf, 0, res.Count);
                // Answer a ping so TradeMax's idle watchdog stays happy; ignore everything else (data-only bridge).
                if (text.Contains("\"ping\"")) await SendAsync(ws, "{\"t\":\"pong\"}");
            }
        }
        catch { /* client went away */ }
        finally
        {
            lock (ClientLock) Clients.Remove(ws);
            try { await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None); } catch { /* already closed */ }
            Console.WriteLine("TradeMax disconnected.");
        }
    }

    private static void Broadcast(string line)
    {
        WebSocket[] snapshot;
        lock (ClientLock) snapshot = Clients.ToArray();
        foreach (var ws in snapshot)
        {
            if (ws.State == WebSocketState.Open) _ = SendAsync(ws, line);
        }
    }

    private static Task SendAsync(WebSocket ws, string line)
    {
        var bytes = Encoding.UTF8.GetBytes(line);
        return ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, CancellationToken.None);
    }

    /// <summary>Invariant-culture number so the JSON never emits a comma decimal separator.</summary>
    private static string Num(double v) => v.ToString("R", System.Globalization.CultureInfo.InvariantCulture);

    /// <summary>Minimal JSON string escaping for the symbol.</summary>
    private static string Str(string s) => "\"" + s.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
}
