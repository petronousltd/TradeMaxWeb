//+------------------------------------------------------------------+
//| TradeMaxBridge.mq5 v3 - streams ticks (with buy/sell flags),      |
//| market depth and recent history from MetaTrader 5 to the TradeMax |
//| desktop app, and (only when you allow it) executes TradeMax order |
//| commands on this terminal's account.                              |
//|                                                                   |
//| Install: TradeMax -> Tools -> Bridges -> MT5 -> Install bridge     |
//| (copies + compiles it), or copy to <MT5 data>\MQL5\Experts\ and   |
//| compile in MetaEditor. Then attach "TradeMaxBridge" to a chart,    |
//| turn Algo Trading on, and in Tools -> Options -> Expert Advisors    |
//| tick "Allow WebRequest for listed URL" and add 127.0.0.1 (MT5      |
//| applies this list to socket connections too).                      |
//| In TradeMax choose Feed -> "MetaTrader 5 bridge".                   |
//|                                                                   |
//| Protocol v2 (newline-delimited JSON over TCP 127.0.0.1:8766, EA is |
//| the client and reconnects on a timer):                             |
//|  EA -> TradeMax: hello, hbars (M1), hticks, history-end, trade,     |
//|                  book, ping, pong, account, position, fill,         |
//|                  order-ack, order-reject                            |
//|  TradeMax -> EA: resync, ping, accounts, order, modify, cancel,     |
//|                  flatten                                            |
//| v3 data API (read-only, works with order commands off):            |
//|  symbols -> symbols-res (Market Watch list)                         |
//|  rates   -> rates-res   (candles, any symbol / timeframe / range)   |
//|  ticks   -> ticks-res   (tick history, any symbol / range)          |
//|  subscribe / unsubscribe -> live trade/book messages with "sym"     |
//|  spec    -> spec-res    (bid/ask, swap, margin, stop-out, your     |
//|              average commission per lot from this account's deals) |
//| All timestamps are sent as UTC ms (server time - server offset).   |
//|                                                                   |
//| Real aggressor flags (TICK_FLAG_BUY/SELL) exist only on exchange   |
//| symbols; forex/CFD symbols have no last price, so the EA streams   |
//| bid changes as 1-unit "quote ticks" classified by the tick rule.   |
//|                                                                   |
//| ORDER COMMANDS ARE OFF BY DEFAULT ("Allow order commands from      |
//| TradeMax" = false): every order/modify/cancel/flatten is rejected. |
//| Every order must carry a stop-loss. Orders are only accepted from  |
//| the TradeMax app this EA itself connected to on 127.0.0.1.         |
//+------------------------------------------------------------------+
#property copyright "TradeMax"
#property version   "3.00"
#property strict

#include <Trade\Trade.mqh>

input string Host = "127.0.0.1";                 // TradeMax host (loopback only)
input uint   Port = 8766;                        // TradeMax port
input string Token = "";                        // Pairing token (written by TradeMax: Tools -> Bridges -> MT5 -> Install)
input int    BookThrottleMs = 100;               // Min ms between depth snapshots
input int    HistoryHours = 4;                   // Tick history sent on connect (hours, 0 = none)
input int    HistoryDays = 2;                    // M1 candle history sent on connect (days, 0 = none)
input int    HeartbeatSec = 5;                   // Ping interval (s)
input int    ReconnectSec = 3;                   // Reconnect interval (s)
input bool   AllowOrderCommands = false;         // Allow order commands from TradeMax
input long   MagicNumber = 8766001;              // Magic number of TradeMax orders
input int    MaxDeviationPoints = 20;            // Max slippage for market orders (points)

int      sock = INVALID_HANDLE;
ulong    lastTickMsc = 0;      // server-time msc of the newest tick already processed
int      sentAtLast = 0;       // ticks with time_msc == lastTickMsc already processed
double   lastPrice = 0;
int      lastDir = 1;
ulong    lastBookMs = 0;
ulong    lastHbMs = 0;
ulong    lastConnTryMs = 0;
ulong    lastAcctMs = 0;
long     tzOff = 0;            // server time - UTC, seconds
bool     quoteMode = false;    // no last prices -> bid ticks
string   rx = "";
string   lastPosMsg = "";
string   lastAcctMsg = "";
CTrade   trade;

// TradeMax order id <-> MT5 order ticket
string   mapIds[];
ulong    mapTickets[];

//+------------------------------------------------------------------+
string Esc(string s)
{
   StringReplace(s, "\\", "\\\\");
   StringReplace(s, "\"", "\\\"");
   return s;
}

string D(double x) { return StringFormat("%.10g", x); }

long UtcMsL(long serverMsc) { return serverMsc - tzOff * 1000; }

void ComputeTzOffset()
{
   long off = (long)(TimeTradeServer() - TimeGMT());
   tzOff = (long)MathRound(off / 900.0) * 900;
}

string AccountId() { return IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN)); }

//+------------------------------------------------------------------+
//| Why order commands are refused right now ("" = allowed).         |
//+------------------------------------------------------------------+
string OrdersBlockReason()
{
   if(!AllowOrderCommands) return "Allow order commands from TradeMax is off in the EA inputs";
   if(!TerminalInfoInteger(TERMINAL_CONNECTED)) return "terminal not connected to the trade server";
   if(!TerminalInfoInteger(TERMINAL_TRADE_ALLOWED)) return "Algo Trading is off in the terminal (toolbar button)";
   if(!MQLInfoInteger(MQL_TRADE_ALLOWED)) return "Allow Algo Trading is off in the EA properties";
   if(!AccountInfoInteger(ACCOUNT_TRADE_ALLOWED)) return "trading is not allowed on this account";
   if(!AccountInfoInteger(ACCOUNT_TRADE_EXPERT)) return "the broker does not allow expert advisors on this account";
   return "";
}

//+------------------------------------------------------------------+
bool SendRaw(string json)
{
   if(sock == INVALID_HANDLE) return false;
   uchar data[];
   int n = StringToCharArray(json + "\n", data, 0, WHOLE_ARRAY, CP_UTF8) - 1; // drop terminating \0
   if(n <= 0) return false;
   int sent = SocketSend(sock, data, n);
   if(sent != n) { SocketClose(sock); sock = INVALID_HANDLE; rx = ""; return false; }
   return true;
}

void SendLine(string json) { SendRaw(json); }

//+------------------------------------------------------------------+
//| v3 data API (read-only, always allowed): Market Watch symbols,     |
//| candles and tick history for any symbol, live ticks / depth for     |
//| extra subscribed symbols. Replies carry the request id; long        |
//| answers are sent in chunks, the last one has "done":true.           |
//+------------------------------------------------------------------+
#define MAX_SUBS        30
#define SUB_TTL_MS      90000
#define MAX_RATES       20000
#define MAX_TICKS       50000

string   subSyms[];
ulong    subLastMsc[];
int      subAtLast[];
double   subLastPrice[];
int      subLastDir[];
bool     subQuote[];
ulong    subSeenMs[];
ulong    subBookMs[];

// Tick -> trade with explicit per-symbol state (Classify uses the chart symbol's globals).
bool ClassifyFor(const MqlTick &k, bool qm, double &lp, int &ld, double &price, double &vol, int &dir)
{
   if(qm)
   {
      if((k.flags & TICK_FLAG_BID) == 0 || k.bid <= 0 || k.bid == lp) return false;
      price = k.bid;
      vol = 1;
      dir = price > lp ? 1 : (price < lp ? -1 : ld);
   }
   else
   {
      if(k.last <= 0) return false;
      price = k.last;
      vol = k.volume_real > 0 ? k.volume_real : (double)k.volume;
      if(vol <= 0) return false;
      if((k.flags & TICK_FLAG_BUY) != 0 && (k.flags & TICK_FLAG_SELL) == 0) dir = 1;
      else if((k.flags & TICK_FLAG_SELL) != 0 && (k.flags & TICK_FLAG_BUY) == 0) dir = -1;
      else dir = price > lp ? 1 : (price < lp ? -1 : ld);
   }
   ld = dir;
   lp = price;
   return true;
}

bool IsQuoteSymbol(string sym) { return SymbolInfoInteger(sym, SYMBOL_CHART_MODE) != SYMBOL_CHART_MODE_LAST; }

bool TfFromSec(long sec, ENUM_TIMEFRAMES &tf)
{
   switch((int)sec)
   {
      case 60: tf = PERIOD_M1; return true;
      case 120: tf = PERIOD_M2; return true;
      case 180: tf = PERIOD_M3; return true;
      case 240: tf = PERIOD_M4; return true;
      case 300: tf = PERIOD_M5; return true;
      case 360: tf = PERIOD_M6; return true;
      case 600: tf = PERIOD_M10; return true;
      case 720: tf = PERIOD_M12; return true;
      case 900: tf = PERIOD_M15; return true;
      case 1200: tf = PERIOD_M20; return true;
      case 1800: tf = PERIOD_M30; return true;
      case 3600: tf = PERIOD_H1; return true;
      case 7200: tf = PERIOD_H2; return true;
      case 10800: tf = PERIOD_H3; return true;
      case 14400: tf = PERIOD_H4; return true;
      case 21600: tf = PERIOD_H6; return true;
      case 28800: tf = PERIOD_H8; return true;
      case 43200: tf = PERIOD_H12; return true;
      case 86400: tf = PERIOD_D1; return true;
      case 604800: tf = PERIOD_W1; return true;
      case 2592000: tf = PERIOD_MN1; return true;
   }
   return false;
}

void DataError(string kind, string id, string err)
{
   SendLine(StringFormat("{\"t\":\"%s-res\",\"id\":\"%s\",\"error\":\"%s\",\"done\":true}", kind, Esc(id), Esc(err)));
}

// Symbol known to this terminal (adds it to Market Watch so its history can be loaded).
bool UseSymbol(string sym)
{
   if(sym == "" || StringLen(sym) > 64) return false;
   bool custom = false;
   if(!SymbolExist(sym, custom)) return false;
   return SymbolSelect(sym, true);
}

// Swap of 1 lot for one night in the deposit currency (negative = you pay), from the symbol's swap mode.
double SwapMoney(string sym, double swap, double price)
{
   double tv = SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_VALUE);
   double tsz = SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_SIZE);
   double pt = SymbolInfoDouble(sym, SYMBOL_POINT);
   double cs = SymbolInfoDouble(sym, SYMBOL_TRADE_CONTRACT_SIZE);
   if(tsz <= 0) tsz = pt;
   if(tsz <= 0) return 0;
   double perPrice = tv / tsz;                 // deposit money per 1.0 price move per lot
   double prof2dep = cs > 0 ? perPrice / cs : 1; // profit currency -> deposit currency
   switch((int)SymbolInfoInteger(sym, SYMBOL_SWAP_MODE))
   {
      case SYMBOL_SWAP_MODE_POINTS:           return swap * pt * perPrice;
      case SYMBOL_SWAP_MODE_CURRENCY_DEPOSIT: return swap;
      case SYMBOL_SWAP_MODE_CURRENCY_PROFIT:  return swap * prof2dep;
      case SYMBOL_SWAP_MODE_CURRENCY_SYMBOL:
      case SYMBOL_SWAP_MODE_CURRENCY_MARGIN:  return swap * price * prof2dep;
      case SYMBOL_SWAP_MODE_INTEREST_CURRENT:
      case SYMBOL_SWAP_MODE_INTEREST_OPEN:    return price * perPrice * swap / 100.0 / 360.0;
      default:                                return 0;
   }
}

// Read-only trading conditions of one symbol on this account: {t:"spec", id, symbol}.
void DoSpec(string line, string id)
{
   string sym = JStr(line, "symbol");
   if(!UseSymbol(sym)) { DataError("spec", id, "unknown symbol " + sym); return; }
   MqlTick tk;
   if(!SymbolInfoTick(sym, tk) || tk.bid <= 0) { DataError("spec", id, "no quote for " + sym + " yet - is the market open?"); return; }
   double mBuy = 0, mSell = 0;
   if(!OrderCalcMargin(ORDER_TYPE_BUY, sym, 1.0, tk.ask, mBuy)) mBuy = 0;
   if(!OrderCalcMargin(ORDER_TYPE_SELL, sym, 1.0, tk.bid, mSell)) mSell = 0;
   // Your real commission: everything this account paid on this symbol in the last 180 days / lots traded (in + out).
   double comm = 0, vol = 0;
   int deals = 0;
   if(HistorySelect(TimeCurrent() - 180 * 86400, TimeCurrent() + 86400))
   {
      for(int i = HistoryDealsTotal() - 1; i >= 0 && deals < 2000; i--)
      {
         ulong d = HistoryDealGetTicket(i);
         if(d == 0 || HistoryDealGetString(d, DEAL_SYMBOL) != sym) continue;
         comm += HistoryDealGetDouble(d, DEAL_COMMISSION);
         vol += HistoryDealGetDouble(d, DEAL_VOLUME);
         deals++;
      }
   }
   double tsz = SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_SIZE);
   if(tsz <= 0) tsz = SymbolInfoDouble(sym, SYMBOL_POINT);
   string row = StringFormat("{\"symbol\":\"%s\",\"ts\":%I64d,\"bid\":%s,\"ask\":%s,\"digits\":%d,\"point\":%s,\"tickSize\":%s,\"tickValue\":%s,\"contractSize\":%s,"
                             + "\"volMin\":%s,\"volStep\":%s,\"volMax\":%s,\"swapLong\":%s,\"swapShort\":%s,\"swapMode\":%d,\"swap3Day\":%d,"
                             + "\"swapLongMoney\":%s,\"swapShortMoney\":%s,\"marginBuy\":%s,\"marginSell\":%s,\"commPerLotSide\":%s,\"commDeals\":%d,",
                             Esc(sym), UtcMsL((long)tk.time_msc), D(tk.bid), D(tk.ask), (int)SymbolInfoInteger(sym, SYMBOL_DIGITS), D(SymbolInfoDouble(sym, SYMBOL_POINT)), D(tsz),
                             D(SymbolInfoDouble(sym, SYMBOL_TRADE_TICK_VALUE)), D(SymbolInfoDouble(sym, SYMBOL_TRADE_CONTRACT_SIZE)),
                             D(SymbolInfoDouble(sym, SYMBOL_VOLUME_MIN)), D(SymbolInfoDouble(sym, SYMBOL_VOLUME_STEP)), D(SymbolInfoDouble(sym, SYMBOL_VOLUME_MAX)),
                             D(SymbolInfoDouble(sym, SYMBOL_SWAP_LONG)), D(SymbolInfoDouble(sym, SYMBOL_SWAP_SHORT)), (int)SymbolInfoInteger(sym, SYMBOL_SWAP_MODE), (int)SymbolInfoInteger(sym, SYMBOL_SWAP_ROLLOVER3DAYS),
                             D(SwapMoney(sym, SymbolInfoDouble(sym, SYMBOL_SWAP_LONG), tk.ask)), D(SwapMoney(sym, SymbolInfoDouble(sym, SYMBOL_SWAP_SHORT), tk.bid)), D(mBuy), D(mSell),
                             vol > 0 ? D(MathAbs(comm) / vol) : "null", deals);
   row += StringFormat("\"leverage\":%I64d,\"soCall\":%s,\"soStop\":%s,\"soMode\":\"%s\",\"currency\":\"%s\",\"balance\":%s,\"equity\":%s,\"server\":\"%s\",\"company\":\"%s\",\"login\":\"%s\",\"demo\":%s}",
                       AccountInfoInteger(ACCOUNT_LEVERAGE), D(AccountInfoDouble(ACCOUNT_MARGIN_SO_CALL)), D(AccountInfoDouble(ACCOUNT_MARGIN_SO_SO)),
                       AccountInfoInteger(ACCOUNT_MARGIN_SO_MODE) == ACCOUNT_STOPOUT_MODE_MONEY ? "money" : "percent",
                       Esc(AccountInfoString(ACCOUNT_CURRENCY)), D(AccountInfoDouble(ACCOUNT_BALANCE)), D(AccountInfoDouble(ACCOUNT_EQUITY)),
                       Esc(AccountInfoString(ACCOUNT_SERVER)), Esc(AccountInfoString(ACCOUNT_COMPANY)), AccountId(),
                       AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO ? "true" : "false");
   SendLine("{\"t\":\"spec-res\",\"id\":\"" + Esc(id) + "\",\"d\":[" + row + "],\"done\":true}");
}

void DoSymbols(string id)
{
   int total = SymbolsTotal(true);
   string chunk = "";
   int inChunk = 0;
   for(int i = 0; i < total; i++)
   {
      string name = SymbolName(i, true);
      if(name == "") continue;
      double ts = SymbolInfoDouble(name, SYMBOL_TRADE_TICK_SIZE);
      double pt = SymbolInfoDouble(name, SYMBOL_POINT);
      if(ts <= 0) ts = pt;
      string row = StringFormat("[\"%s\",\"%s\",%d,%s,%s,%s,%s,%s,\"%s\",\"%s\",\"%s\",%s]",
                                Esc(name), Esc(SymbolInfoString(name, SYMBOL_DESCRIPTION)), (int)SymbolInfoInteger(name, SYMBOL_DIGITS),
                                D(pt), D(ts), D(SymbolInfoDouble(name, SYMBOL_TRADE_TICK_VALUE)), D(SymbolInfoDouble(name, SYMBOL_TRADE_CONTRACT_SIZE)),
                                IsQuoteSymbol(name) ? "true" : "false",
                                Esc(SymbolInfoString(name, SYMBOL_CURRENCY_BASE)), Esc(SymbolInfoString(name, SYMBOL_CURRENCY_PROFIT)),
                                Esc(SymbolInfoString(name, SYMBOL_PATH)), D(SymbolInfoDouble(name, SYMBOL_BID)));
      chunk = inChunk == 0 ? row : chunk + "," + row;
      if(++inChunk >= 200)
      {
         if(!SendRaw("{\"t\":\"symbols-res\",\"id\":\"" + Esc(id) + "\",\"d\":[" + chunk + "],\"done\":false}")) return;
         chunk = "";
         inChunk = 0;
      }
   }
   SendLine("{\"t\":\"symbols-res\",\"id\":\"" + Esc(id) + "\",\"d\":[" + chunk + "],\"done\":true}");
}

// Candles: {t:"rates", id, symbol, tf:<seconds>, from?:<utc ms>, to?:<utc ms>, max?}. Newest `max` bars of the range.
void DoRates(string line, string id)
{
   string sym = JStr(line, "symbol");
   if(!UseSymbol(sym)) { DataError("rates", id, "unknown symbol " + sym); return; }
   double tfs = 60, from = 0, to = 0, mx = 5000;
   JNum(line, "tf", tfs);
   JNum(line, "from", from);
   JNum(line, "to", to);
   JNum(line, "max", mx);
   ENUM_TIMEFRAMES tf;
   if(!TfFromSec((long)tfs, tf)) { DataError("rates", id, StringFormat("unsupported timeframe %.0f s", tfs)); return; }
   int maxN = (int)MathMax(1, MathMin(MAX_RATES, mx));
   datetime dTo = to > 0 ? (datetime)((long)(to / 1000) + tzOff) : TimeCurrent() + 86400;
   MqlRates r[];
   int n = -1;
   // History may still be downloading from the trade server: a few short retries.
   for(int k = 0; k < 6 && n < 0; k++)
   {
      if(from > 0) n = CopyRates(sym, tf, (datetime)((long)(from / 1000) + tzOff), dTo, r);
      else n = CopyRates(sym, tf, dTo, maxN, r);
      if(n < 0) Sleep(250);
   }
   if(n < 0) { DataError("rates", id, StringFormat("no candles for %s yet (error %d) - try again in a moment", sym, GetLastError())); return; }
   bool qm = IsQuoteSymbol(sym);
   int start = n > maxN ? n - maxN : 0;
   string chunk = "";
   int inChunk = 0;
   for(int i = start; i < n; i++)
   {
      double v = r[i].real_volume > 0 && !qm ? (double)r[i].real_volume : (double)r[i].tick_volume;
      string row = StringFormat("[%I64d,%s,%s,%s,%s,%s]", ((long)r[i].time - tzOff) * 1000, D(r[i].open), D(r[i].high), D(r[i].low), D(r[i].close), D(v));
      chunk = inChunk == 0 ? row : chunk + "," + row;
      if(++inChunk >= 500)
      {
         if(!SendRaw("{\"t\":\"rates-res\",\"id\":\"" + Esc(id) + "\",\"d\":[" + chunk + "],\"done\":false}")) return;
         chunk = "";
         inChunk = 0;
      }
   }
   SendLine(StringFormat("{\"t\":\"rates-res\",\"id\":\"%s\",\"tf\":%I64d,\"d\":[%s],\"done\":true}", Esc(id), (long)tfs * 1000, chunk));
}

// Ticks: {t:"ticks", id, symbol, from:<utc ms>, to?:<utc ms>, max?}. Rows [ts, price, size, dir]; newest `max` prints.
void DoTicks(string line, string id)
{
   string sym = JStr(line, "symbol");
   if(!UseSymbol(sym)) { DataError("ticks", id, "unknown symbol " + sym); return; }
   double from = 0, to = 0, mx = 20000;
   JNum(line, "from", from);
   JNum(line, "to", to);
   JNum(line, "max", mx);
   int maxN = (int)MathMax(1, MathMin(MAX_TICKS, mx));
   bool qm = IsQuoteSymbol(sym);
   MqlTick cur;
   ulong toMsc = to > 0 ? (ulong)((long)to + tzOff * 1000) : (SymbolInfoTick(sym, cur) ? (ulong)cur.time_msc + 1 : (ulong)(TimeCurrent() + 60) * 1000);
   ulong fromMsc = from > 0 ? (ulong)((long)from + tzOff * 1000) : (toMsc > 3600000 ? toMsc - 3600000 : 0);
   MqlTick ticks[];
   int n = -1;
   for(int k = 0; k < 6 && n < 0; k++)
   {
      n = CopyTicksRange(sym, ticks, qm ? COPY_TICKS_INFO : COPY_TICKS_TRADE, fromMsc, toMsc);
      if(n < 0) Sleep(250);
   }
   if(n < 0) { DataError("ticks", id, StringFormat("no ticks for %s yet (error %d) - try again in a moment", sym, GetLastError())); return; }
   string rows[];
   ArrayResize(rows, maxN);
   int head = 0, count = 0;   // ring buffer: keeps the newest maxN prints
   double lp = 0;
   int ld = 1;
   for(int i = 0; i < n; i++)
   {
      double p, v; int dir;
      if(!ClassifyFor(ticks[i], qm, lp, ld, p, v, dir)) continue;
      rows[head] = StringFormat("[%I64d,%s,%s,%d]", UtcMsL(ticks[i].time_msc), D(p), D(v), dir);
      head = (head + 1) % maxN;
      if(count < maxN) count++;
   }
   string chunk = "";
   int inChunk = 0;
   int first = count < maxN ? 0 : head;
   for(int j = 0; j < count; j++)
   {
      string row = rows[(first + j) % maxN];
      chunk = inChunk == 0 ? row : chunk + "," + row;
      if(++inChunk >= 1000)
      {
         if(!SendRaw("{\"t\":\"ticks-res\",\"id\":\"" + Esc(id) + "\",\"d\":[" + chunk + "],\"done\":false}")) return;
         chunk = "";
         inChunk = 0;
      }
   }
   SendLine(StringFormat("{\"t\":\"ticks-res\",\"id\":\"%s\",\"mode\":\"%s\",\"d\":[%s],\"done\":true}", Esc(id), qm ? "quote" : "trade", chunk));
}

int SubFind(string sym)
{
   for(int i = ArraySize(subSyms) - 1; i >= 0; i--) if(subSyms[i] == sym) return i;
   return -1;
}

void SubRemove(int i)
{
   if(subSyms[i] != _Symbol) MarketBookRelease(subSyms[i]);
   ArrayRemove(subSyms, i, 1);
   ArrayRemove(subLastMsc, i, 1);
   ArrayRemove(subAtLast, i, 1);
   ArrayRemove(subLastPrice, i, 1);
   ArrayRemove(subLastDir, i, 1);
   ArrayRemove(subQuote, i, 1);
   ArrayRemove(subSeenMs, i, 1);
   ArrayRemove(subBookMs, i, 1);
}

void SubClear()
{
   for(int i = ArraySize(subSyms) - 1; i >= 0; i--) SubRemove(i);
}

// {t:"subscribe", symbols:"EURUSD,GBPUSD"} adds or refreshes (a subscription lapses after 90 s without a refresh);
// {t:"unsubscribe", symbols:"..."} drops them. Live messages for these symbols carry "sym".
void DoSubscribe(string line, bool add)
{
   string parts[];
   int k = StringSplit(JStr(line, "symbols"), ',', parts);
   ulong now = GetTickCount64();
   for(int j = 0; j < k; j++)
   {
      string sym = parts[j];
      StringTrimLeft(sym);
      StringTrimRight(sym);
      if(sym == "") continue;
      int i = SubFind(sym);
      if(!add) { if(i >= 0) SubRemove(i); continue; }
      if(i >= 0) { subSeenMs[i] = now; continue; }
      if(ArraySize(subSyms) >= MAX_SUBS || !UseSymbol(sym)) continue;
      int n = ArraySize(subSyms);
      ArrayResize(subSyms, n + 1); ArrayResize(subLastMsc, n + 1); ArrayResize(subAtLast, n + 1); ArrayResize(subLastPrice, n + 1);
      ArrayResize(subLastDir, n + 1); ArrayResize(subQuote, n + 1); ArrayResize(subSeenMs, n + 1); ArrayResize(subBookMs, n + 1);
      MqlTick t;
      subSyms[n] = sym;
      subLastMsc[n] = SymbolInfoTick(sym, t) ? (ulong)t.time_msc : 0;
      subAtLast[n] = 0;
      subLastPrice[n] = 0;
      subLastDir[n] = 1;
      subQuote[n] = IsQuoteSymbol(sym);
      subSeenMs[n] = now;
      subBookMs[n] = 0;
      if(sym != _Symbol) MarketBookAdd(sym);
   }
}

void PollSubs()
{
   ulong now = GetTickCount64();
   for(int i = ArraySize(subSyms) - 1; i >= 0; i--)
   {
      if(now - subSeenMs[i] > SUB_TTL_MS) { SubRemove(i); continue; }
      string sym = subSyms[i];
      MqlTick ticks[];
      int n = CopyTicks(sym, ticks, subQuote[i] ? COPY_TICKS_INFO : COPY_TICKS_TRADE, subLastMsc[i], 2000);
      int skip = subAtLast[i];
      double lp = subLastPrice[i];
      int ld = subLastDir[i];
      for(int j = 0; j < n; j++)
      {
         ulong tm = (ulong)ticks[j].time_msc;
         if(tm < subLastMsc[i]) continue;
         if(tm == subLastMsc[i] && skip > 0) { skip--; continue; }
         if(tm == subLastMsc[i]) subAtLast[i]++; else { subLastMsc[i] = tm; subAtLast[i] = 1; }
         double p, v; int dir;
         if(!ClassifyFor(ticks[j], subQuote[i], lp, ld, p, v, dir)) continue;
         if(!SendRaw(StringFormat("{\"t\":\"trade\",\"sym\":\"%s\",\"ts\":%I64d,\"p\":%s,\"s\":%s,\"side\":\"%s\"}", Esc(sym), UtcMsL(ticks[j].time_msc), D(p), D(v), dir > 0 ? "buy" : "sell"))) return;
      }
      subLastPrice[i] = lp;
      subLastDir[i] = ld;
   }
}

//+------------------------------------------------------------------+
bool Connect()
{
   if(sock != INVALID_HANDLE) return true;
   ulong now = GetTickCount64();
   if(lastConnTryMs != 0 && now - lastConnTryMs < (ulong)MathMax(1, ReconnectSec) * 1000) return false;
   lastConnTryMs = now;
   sock = SocketCreate();
   if(sock == INVALID_HANDLE) return false;
   if(!SocketConnect(sock, Host, Port, 1000)) { SocketClose(sock); sock = INVALID_HANDLE; return false; }
   rx = "";
   lastPosMsg = "";
   lastAcctMsg = "";
   SubClear();
   OnConnected();
   return sock != INVALID_HANDLE;
}

void OnConnected()
{
   SendHello();
   SendAccount(true);
   SendHistory();
   SendPosition(true);
}

//+------------------------------------------------------------------+
void SendHello()
{
   ComputeTzOffset();
   long chartMode = SymbolInfoInteger(_Symbol, SYMBOL_CHART_MODE);
   quoteMode = (chartMode != SYMBOL_CHART_MODE_LAST);
   double tickSize = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
   double point = SymbolInfoDouble(_Symbol, SYMBOL_POINT);
   if(tickSize <= 0) tickSize = point;
   string allowed = (OrdersBlockReason() == "") ? "true" : "false";
   SendLine(StringFormat("{\"t\":\"hello\",\"token\":\"%s\",\"v\":3,\"data\":true,\"src\":\"mt5\",\"symbol\":\"%s\",\"digits\":%d,\"point\":%s,\"tickSize\":%s,\"tickValue\":%s,\"contractSize\":%s,\"mode\":\"%s\",\"hbMs\":%d,\"tzOffsetSec\":%I64d,\"orders\":{\"allowed\":%s},\"accounts\":[\"%s\"]}",
                         Esc(Token), Esc(_Symbol), (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS), D(point), D(tickSize),
                         D(SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_VALUE)), D(SymbolInfoDouble(_Symbol, SYMBOL_TRADE_CONTRACT_SIZE)),
                         quoteMode ? "quote" : "trade", MathMax(1, HeartbeatSec) * 1000, tzOff, allowed, AccountId()));
}

void SendAccount(bool force)
{
   string reason = OrdersBlockReason();
   bool demo = AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO;
   string msg = StringFormat("{\"t\":\"account\",\"id\":\"%s\",\"name\":\"%s\",\"holder\":\"%s\",\"server\":\"%s\",\"balance\":%s,\"equity\":%s,\"upnl\":%s,\"currency\":\"%s\",\"allowOrders\":%s,\"reason\":\"%s\",\"demo\":%s}",
                             AccountId(), AccountId(), Esc(AccountInfoString(ACCOUNT_NAME)), Esc(AccountInfoString(ACCOUNT_SERVER)),
                             D(AccountInfoDouble(ACCOUNT_BALANCE)), D(AccountInfoDouble(ACCOUNT_EQUITY)), D(AccountInfoDouble(ACCOUNT_PROFIT)),
                             Esc(AccountInfoString(ACCOUNT_CURRENCY)), reason == "" ? "true" : "false", Esc(reason), demo ? "true" : "false");
   if(!force && msg == lastAcctMsg) return;
   lastAcctMsg = msg;
   SendLine(msg);
}

void SendPosition(bool force)
{
   double qty = 0, notional = 0, upnl = 0;
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0 || PositionGetString(POSITION_SYMBOL) != _Symbol) continue;
      double v = PositionGetDouble(POSITION_VOLUME);
      double s = PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY ? 1.0 : -1.0;
      qty += s * v;
      notional += s * v * PositionGetDouble(POSITION_PRICE_OPEN);
      upnl += PositionGetDouble(POSITION_PROFIT) + PositionGetDouble(POSITION_SWAP);
   }
   double avg = MathAbs(qty) > 1e-12 ? notional / qty : 0;
   string msg = StringFormat("{\"t\":\"position\",\"account\":\"%s\",\"symbol\":\"%s\",\"qty\":%s,\"avg\":%s,\"upnl\":%s}", AccountId(), Esc(_Symbol), D(qty), D(avg), D(upnl));
   if(!force && msg == lastPosMsg) return;
   lastPosMsg = msg;
   SendLine(msg);
}

//+------------------------------------------------------------------+
//| Tick -> trade. Returns false for ticks that are not prints.      |
//+------------------------------------------------------------------+
bool Classify(const MqlTick &k, double &price, double &vol, int &dir)
{
   if(quoteMode)
   {
      if((k.flags & TICK_FLAG_BID) == 0 || k.bid <= 0 || k.bid == lastPrice) return false;
      price = k.bid;
      vol = 1;
      dir = price > lastPrice ? 1 : (price < lastPrice ? -1 : lastDir);
   }
   else
   {
      if(k.last <= 0) return false;
      price = k.last;
      vol = k.volume_real > 0 ? k.volume_real : (double)k.volume;
      if(vol <= 0) return false;
      if((k.flags & TICK_FLAG_BUY) != 0 && (k.flags & TICK_FLAG_SELL) == 0) dir = 1;
      else if((k.flags & TICK_FLAG_SELL) != 0 && (k.flags & TICK_FLAG_BUY) == 0) dir = -1;
      else dir = price > lastPrice ? 1 : (price < lastPrice ? -1 : lastDir); // tick rule fallback
   }
   lastDir = dir;
   lastPrice = price;
   return true;
}

uint TickFlagsMode() { return quoteMode ? COPY_TICKS_INFO : COPY_TICKS_TRADE; }

//+------------------------------------------------------------------+
void SendHistory()
{
   int nb = 0, nt = 0;
   // 1) M1 candles (approximate footprint in TradeMax).
   if(HistoryDays > 0)
   {
      MqlRates r[];
      datetime to = TimeCurrent();
      int n = CopyRates(_Symbol, PERIOD_M1, to - (datetime)HistoryDays * 86400, to, r);
      string chunk = "";
      int inChunk = 0;
      for(int i = 0; i < n; i++)
      {
         double v = r[i].real_volume > 0 && !quoteMode ? (double)r[i].real_volume : (double)r[i].tick_volume;
         string row = StringFormat("[%I64d,%s,%s,%s,%s,%s]", ((long)r[i].time - tzOff) * 1000, D(r[i].open), D(r[i].high), D(r[i].low), D(r[i].close), D(v));
         chunk = inChunk == 0 ? row : chunk + "," + row;
         if(++inChunk >= 500 || i == n - 1)
         {
            if(!SendRaw("{\"t\":\"hbars\",\"tf\":60000,\"stamp\":\"open\",\"d\":[" + chunk + "]}")) return;
            chunk = "";
            inChunk = 0;
         }
         nb++;
      }
   }
   // 2) Recent ticks (exact footprint in TradeMax).
   MqlTick cur;
   if(SymbolInfoTick(_Symbol, cur))
   {
      lastTickMsc = (ulong)cur.time_msc;
      sentAtLast = 0;
   }
   if(HistoryHours > 0)
   {
      MqlTick ticks[];
      ulong toMsc = (ulong)cur.time_msc;
      ulong fromMsc = toMsc > (ulong)HistoryHours * 3600000 ? toMsc - (ulong)HistoryHours * 3600000 : 0;
      int n = CopyTicksRange(_Symbol, ticks, TickFlagsMode(), fromMsc, toMsc);
      lastPrice = 0;
      lastDir = 1;
      string chunk = "";
      int inChunk = 0;
      ulong lastT = 0;
      int atLast = 0;
      for(int i = 0; i < n; i++)
      {
         ulong tm = (ulong)ticks[i].time_msc;
         if(tm == lastT) atLast++; else { lastT = tm; atLast = 1; }
         double p, v; int dir;
         if(Classify(ticks[i], p, v, dir))
         {
            string row = StringFormat("[%I64d,%s,%s,%d,%u]", UtcMsL(ticks[i].time_msc), D(p), D(v), dir, ticks[i].flags);
            chunk = inChunk == 0 ? row : chunk + "," + row;
            inChunk++;
            nt++;
         }
         if(inChunk >= 400 || (i == n - 1 && inChunk > 0))
         {
            if(!SendRaw("{\"t\":\"hticks\",\"d\":[" + chunk + "]}")) return;
            chunk = "";
            inChunk = 0;
         }
      }
      if(n > 0)
      {
         lastTickMsc = lastT;     // live ticks continue right after the history
         sentAtLast = atLast;
      }
   }
   SendLine(StringFormat("{\"t\":\"history-end\",\"ticks\":%d,\"bars\":%d}", nt, nb));
}

//+------------------------------------------------------------------+
int OnInit()
{
   // Also runs after a chart symbol change (globals survive): start clean, the hello announces the new symbol.
   if(sock != INVALID_HANDLE) { SocketClose(sock); sock = INVALID_HANDLE; }
   lastTickMsc = 0; sentAtLast = 0; lastPrice = 0; lastDir = 1; lastConnTryMs = 0; rx = "";
   ArrayResize(mapIds, 0);
   ArrayResize(mapTickets, 0);
   SubClear();
   trade.SetExpertMagicNumber(MagicNumber);
   trade.SetDeviationInPoints(MaxDeviationPoints);
   trade.SetTypeFilling(FillingMode());
   trade.LogLevel(LOG_LEVEL_ERRORS);
   MarketBookAdd(_Symbol);
   EventSetMillisecondTimer(250);
   ComputeTzOffset();
   quoteMode = SymbolInfoInteger(_Symbol, SYMBOL_CHART_MODE) != SYMBOL_CHART_MODE_LAST;
   MqlTick t;
   if(SymbolInfoTick(_Symbol, t)) lastTickMsc = (ulong)t.time_msc;
   Connect();
   return INIT_SUCCEEDED;
}

void OnDeinit(const int reason)
{
   SubClear();
   MarketBookRelease(_Symbol);
   EventKillTimer();
   if(sock != INVALID_HANDLE) { SocketClose(sock); sock = INVALID_HANDLE; }
}

//+------------------------------------------------------------------+
void OnTimer()
{
   if(sock == INVALID_HANDLE) { Connect(); return; }
   ReadCommands();
   if(sock == INVALID_HANDLE) return;
   PollSubs();
   if(sock == INVALID_HANDLE) return;
   ulong now = GetTickCount64();
   if(now - lastHbMs >= (ulong)MathMax(1, HeartbeatSec) * 1000)
   {
      lastHbMs = now;
      SendLine(StringFormat("{\"t\":\"ping\",\"ts\":%I64d}", (long)TimeGMT() * 1000));
   }
   if(now - lastAcctMs >= 2000)
   {
      lastAcctMs = now;
      SendAccount(false);
      SendPosition(false);
   }
}

void OnTick()
{
   MqlTick ticks[];
   int n = CopyTicks(_Symbol, ticks, TickFlagsMode(), lastTickMsc, 5000);
   int skip = sentAtLast;
   for(int i = 0; i < n; i++)
   {
      MqlTick k = ticks[i];
      ulong tm = (ulong)k.time_msc;
      if(tm < lastTickMsc) continue;
      if(tm == lastTickMsc && skip > 0) { skip--; continue; } // already processed
      if(tm == lastTickMsc) sentAtLast++; else { lastTickMsc = tm; sentAtLast = 1; }
      double p, v; int dir;
      if(!Classify(k, p, v, dir)) continue;
      if(sock != INVALID_HANDLE)
         SendLine(StringFormat("{\"t\":\"trade\",\"ts\":%I64d,\"p\":%s,\"s\":%s,\"side\":\"%s\"}", UtcMsL(k.time_msc), D(p), D(v), dir > 0 ? "buy" : "sell"));
   }
}

string BookJson(string sym, string tag)
{
   MqlBookInfo book[];
   if(!MarketBookGet(sym, book)) return "";
   string bids = "", asks = "";
   for(int i = 0; i < ArraySize(book); i++)
   {
      double vol = book[i].volume_real > 0 ? book[i].volume_real : (double)book[i].volume;
      string lvl = StringFormat("[%s,%s]", D(book[i].price), D(vol));
      if(book[i].type == BOOK_TYPE_SELL || book[i].type == BOOK_TYPE_SELL_MARKET) asks = (asks == "" ? lvl : lvl + "," + asks); // MT5 lists asks high->low
      else bids = (bids == "" ? lvl : bids + "," + lvl);
   }
   return StringFormat("{\"t\":\"book\"%s,\"ts\":%I64d,\"bids\":[%s],\"asks\":[%s]}", tag, (long)TimeGMT() * 1000, bids, asks);
}

void OnBookEvent(const string &symbol)
{
   if(sock == INVALID_HANDLE) return;
   ulong now = GetTickCount64();
   int si = SubFind(symbol);
   if(si >= 0 && now - subBookMs[si] >= (ulong)BookThrottleMs)
   {
      subBookMs[si] = now;
      string tagged = BookJson(symbol, ",\"sym\":\"" + Esc(symbol) + "\"");
      if(tagged != "") SendLine(tagged);
   }
   if(symbol != _Symbol) return;
   if(now - lastBookMs < (ulong)BookThrottleMs) return;
   lastBookMs = now;
   string msg = BookJson(_Symbol, "");
   if(msg != "") SendLine(msg);
}

//+------------------------------------------------------------------+
//| Commands from TradeMax                                            |
//+------------------------------------------------------------------+
void ReadCommands()
{
   uint avail = SocketIsReadable(sock);
   if(avail == 0) return;
   uchar buf[];
   int r = SocketRead(sock, buf, avail, 50);
   if(r <= 0) return;
   rx += CharArrayToString(buf, 0, r, CP_UTF8);
   int nl;
   while((nl = StringFind(rx, "\n")) >= 0)
   {
      string line = StringSubstr(rx, 0, nl);
      rx = StringSubstr(rx, nl + 1);
      StringTrimLeft(line);
      StringTrimRight(line);
      if(StringLen(line) > 0) HandleCommand(line);
      if(sock == INVALID_HANDLE) return;
   }
   if(StringLen(rx) > 65536) rx = ""; // malformed sender guard
}

// Minimal JSON field readers for the flat command objects TradeMax sends.
int JPos(const string &s, const string key)
{
   int i = StringFind(s, "\"" + key + "\":");
   return i < 0 ? -1 : i + StringLen(key) + 3;
}

string JStr(const string &s, const string key)
{
   int i = JPos(s, key);
   if(i < 0 || StringGetCharacter(s, i) != '"') return "";
   string out = "";
   for(int k = i + 1; k < StringLen(s); k++)
   {
      ushort c = StringGetCharacter(s, k);
      if(c == '\\' && k + 1 < StringLen(s)) { k++; out += ShortToString(StringGetCharacter(s, k)); continue; }
      if(c == '"') break;
      out += ShortToString(c);
   }
   return out;
}

bool JNum(const string &s, const string key, double &v)
{
   int i = JPos(s, key);
   if(i < 0) return false;
   int k = i;
   while(k < StringLen(s))
   {
      ushort c = StringGetCharacter(s, k);
      if(c == ',' || c == '}' || c == ' ') break;
      k++;
   }
   string num = StringSubstr(s, i, k - i);
   if(num == "" || num == "null") return false;
   v = StringToDouble(num);
   return true;
}

void Reject(string id, string reason)
{
   SendLine(StringFormat("{\"t\":\"order-reject\",\"id\":\"%s\",\"account\":\"%s\",\"reason\":\"%s\"}", Esc(id), AccountId(), Esc(reason)));
}

void Ack(string id, string status, ulong brokerId)
{
   SendLine(StringFormat("{\"t\":\"order-ack\",\"id\":\"%s\",\"account\":\"%s\",\"status\":\"%s\",\"brokerId\":\"%I64u\"}", Esc(id), AccountId(), Esc(status), brokerId));
}

void HandleCommand(string line)
{
   string t = JStr(line, "t");
   if(t == "ping")
   {
      double id = 0;
      JNum(line, "id", id);
      SendLine(StringFormat("{\"t\":\"pong\",\"id\":%I64d,\"ts\":%I64d}", (long)id, (long)TimeGMT() * 1000));
      return;
   }
   if(t == "pong") return;
   if(t == "resync") { OnConnected(); return; }
   if(t == "accounts") { SendAccount(true); SendPosition(true); return; }
   // v3 data API: read-only, never touches orders, so it works with order commands off.
   if(t == "symbols") { DoSymbols(JStr(line, "id")); return; }
   if(t == "rates") { DoRates(line, JStr(line, "id")); return; }
   if(t == "ticks") { DoTicks(line, JStr(line, "id")); return; }
   if(t == "spec") { DoSpec(line, JStr(line, "id")); return; }
   if(t == "subscribe") { DoSubscribe(line, true); return; }
   if(t == "unsubscribe") { DoSubscribe(line, false); return; }
   if(t != "order" && t != "modify" && t != "cancel" && t != "flatten") return;

   string id = JStr(line, "id");
   if(id == "") id = t;
   string block = OrdersBlockReason();
   if(block != "") { Reject(id, block); return; }
   string acct = JStr(line, "account");
   if(acct != "" && acct != AccountId()) { Reject(id, "account " + acct + " is not the account of this terminal (" + AccountId() + ")"); return; }

   if(t == "order") DoOrder(line, id);
   else if(t == "modify") DoModify(line, id);
   else if(t == "cancel") DoCancel(id);
   else DoFlatten(id, JStr(line, "symbol"));
}

ENUM_ORDER_TYPE_FILLING FillingMode()
{
   long fm = SymbolInfoInteger(_Symbol, SYMBOL_FILLING_MODE);
   if((fm & SYMBOL_FILLING_FOK) == SYMBOL_FILLING_FOK) return ORDER_FILLING_FOK;
   if((fm & SYMBOL_FILLING_IOC) == SYMBOL_FILLING_IOC) return ORDER_FILLING_IOC;
   return ORDER_FILLING_RETURN;
}

double NormPrice(double p)
{
   double ts = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
   if(ts > 0) p = MathRound(p / ts) * ts;
   return NormalizeDouble(p, (int)SymbolInfoInteger(_Symbol, SYMBOL_DIGITS));
}

void MapAdd(string id, ulong ticket)
{
   int n = ArraySize(mapIds);
   if(n >= 500) { ArrayRemove(mapIds, 0, 100); ArrayRemove(mapTickets, 0, 100); n -= 100; }
   ArrayResize(mapIds, n + 1);
   ArrayResize(mapTickets, n + 1);
   mapIds[n] = id;
   mapTickets[n] = ticket;
}

ulong MapTicket(string id)
{
   for(int i = ArraySize(mapIds) - 1; i >= 0; i--) if(mapIds[i] == id) return mapTickets[i];
   return 0;
}

string MapId(ulong ticket)
{
   for(int i = ArraySize(mapTickets) - 1; i >= 0; i--) if(mapTickets[i] == ticket) return mapIds[i];
   return "";
}

void DoOrder(string line, string id)
{
   string sym = JStr(line, "symbol");
   if(sym != _Symbol) { Reject(id, "symbol " + sym + " is not this EA's chart symbol " + _Symbol); return; }
   string side = JStr(line, "side");
   string type = JStr(line, "type");
   double qty = 0, price = 0, sl = 0, tp = 0;
   if(!JNum(line, "qty", qty) || qty <= 0) { Reject(id, "invalid qty"); return; }
   if(!JNum(line, "sl", sl) || sl <= 0) { Reject(id, "stop-loss required"); return; }
   JNum(line, "tp", tp);
   JNum(line, "price", price);
   double step = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_STEP);
   double vmin = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MIN);
   double vmax = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MAX);
   double vol = step > 0 ? MathFloor(qty / step + 1e-9) * step : qty;
   vol = NormalizeDouble(vol, 8);
   if(vol < vmin || vol > vmax) { Reject(id, StringFormat("volume %s outside %s..%s (step %s)", D(qty), D(vmin), D(vmax), D(step))); return; }
   sl = NormPrice(sl);
   if(tp > 0) tp = NormPrice(tp);
   string comment = "TM:" + id;
   trade.SetTypeFilling(FillingMode());
   bool ok;
   if(type == "market")
      ok = side == "buy" ? trade.Buy(vol, _Symbol, 0.0, sl, tp, comment) : trade.Sell(vol, _Symbol, 0.0, sl, tp, comment);
   else if(type == "limit" && price > 0)
      ok = side == "buy" ? trade.BuyLimit(vol, NormPrice(price), _Symbol, sl, tp, ORDER_TIME_GTC, 0, comment) : trade.SellLimit(vol, NormPrice(price), _Symbol, sl, tp, ORDER_TIME_GTC, 0, comment);
   else if(type == "stop" && price > 0)
      ok = side == "buy" ? trade.BuyStop(vol, NormPrice(price), _Symbol, sl, tp, ORDER_TIME_GTC, 0, comment) : trade.SellStop(vol, NormPrice(price), _Symbol, sl, tp, ORDER_TIME_GTC, 0, comment);
   else { Reject(id, "unsupported order type " + type); return; }
   uint rc = trade.ResultRetcode();
   if(ok && (rc == TRADE_RETCODE_DONE || rc == TRADE_RETCODE_DONE_PARTIAL || rc == TRADE_RETCODE_PLACED))
   {
      ulong ticket = trade.ResultOrder();
      MapAdd(id, ticket);
      Ack(id, rc == TRADE_RETCODE_PLACED ? "working" : "filled", ticket);
   }
   else Reject(id, StringFormat("%u %s", rc, trade.ResultRetcodeDescription()));
}

// Position opened by the TradeMax order `id` (hedging: identifier = opening order ticket; netting: the symbol's position).
ulong FindPosition(string id)
{
   ulong orderTicket = MapTicket(id);
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0 || PositionGetString(POSITION_SYMBOL) != _Symbol) continue;
      if(orderTicket != 0 && (ulong)PositionGetInteger(POSITION_IDENTIFIER) == orderTicket) return ticket;
      if(PositionGetString(POSITION_COMMENT) == "TM:" + id) return ticket;
   }
   if(AccountInfoInteger(ACCOUNT_MARGIN_MODE) != ACCOUNT_MARGIN_MODE_RETAIL_HEDGING && PositionSelect(_Symbol)) return (ulong)PositionGetInteger(POSITION_TICKET);
   return 0;
}

void DoModify(string line, string id)
{
   double sl = 0, tp = 0, price = 0;
   bool hasSl = JNum(line, "sl", sl), hasTp = JNum(line, "tp", tp), hasPrice = JNum(line, "price", price);
   ulong orderTicket = MapTicket(id);
   if(orderTicket != 0 && OrderSelect(orderTicket))
   {
      double p = hasPrice ? NormPrice(price) : OrderGetDouble(ORDER_PRICE_OPEN);
      double s = hasSl ? NormPrice(sl) : OrderGetDouble(ORDER_SL);
      double t = hasTp ? NormPrice(tp) : OrderGetDouble(ORDER_TP);
      if(trade.OrderModify(orderTicket, p, s, t, ORDER_TIME_GTC, 0)) Ack(id, "modified", orderTicket);
      else Reject(id, StringFormat("modify: %u %s", trade.ResultRetcode(), trade.ResultRetcodeDescription()));
      return;
   }
   ulong pos = FindPosition(id);
   if(pos == 0 || !PositionSelectByTicket(pos)) { Reject(id, "no working order or position for " + id); return; }
   double s = hasSl ? NormPrice(sl) : PositionGetDouble(POSITION_SL);
   double t = hasTp ? NormPrice(tp) : PositionGetDouble(POSITION_TP);
   if(trade.PositionModify(pos, s, t)) Ack(id, "modified", pos);
   else Reject(id, StringFormat("modify: %u %s", trade.ResultRetcode(), trade.ResultRetcodeDescription()));
}

void DoCancel(string id)
{
   ulong orderTicket = MapTicket(id);
   if(orderTicket == 0 || !OrderSelect(orderTicket)) { Reject(id, "no working order " + id); return; }
   if(trade.OrderDelete(orderTicket)) Ack(id, "cancelled", orderTicket);
   else Reject(id, StringFormat("cancel: %u %s", trade.ResultRetcode(), trade.ResultRetcodeDescription()));
}

// Closes positions and deletes pending orders: one symbol, or (symbol empty) the whole account = kill switch.
void DoFlatten(string id, string sym)
{
   int closed = 0, deleted = 0, failed = 0;
   for(int i = OrdersTotal() - 1; i >= 0; i--)
   {
      ulong ticket = OrderGetTicket(i);
      if(ticket == 0) continue;
      if(sym != "" && OrderGetString(ORDER_SYMBOL) != sym) continue;
      if(trade.OrderDelete(ticket)) deleted++; else failed++;
   }
   for(int i = PositionsTotal() - 1; i >= 0; i--)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(sym != "" && PositionGetString(POSITION_SYMBOL) != sym) continue;
      if(trade.PositionClose(ticket)) closed++; else failed++;
   }
   if(failed > 0) Reject(id, StringFormat("flatten: %d positions closed, %d orders deleted, %d FAILED (%u %s)", closed, deleted, failed, trade.ResultRetcode(), trade.ResultRetcodeDescription()));
   else Ack(id, StringFormat("flattened: %d positions closed, %d orders deleted", closed, deleted), 0);
   SendPosition(true);
}

//+------------------------------------------------------------------+
//| Fills -> TradeMax                                                 |
//+------------------------------------------------------------------+
void OnTradeTransaction(const MqlTradeTransaction &trans, const MqlTradeRequest &request, const MqlTradeResult &result)
{
   if(sock == INVALID_HANDLE) return;
   if(trans.type != TRADE_TRANSACTION_DEAL_ADD) return;
   if(!HistoryDealSelect(trans.deal)) return;
   string sym = HistoryDealGetString(trans.deal, DEAL_SYMBOL);
   long dtype = HistoryDealGetInteger(trans.deal, DEAL_TYPE);
   if(dtype != DEAL_TYPE_BUY && dtype != DEAL_TYPE_SELL) return;
   long entry = HistoryDealGetInteger(trans.deal, DEAL_ENTRY);
   long reason = HistoryDealGetInteger(trans.deal, DEAL_REASON);
   ulong order = (ulong)HistoryDealGetInteger(trans.deal, DEAL_ORDER);
   ulong posId = (ulong)HistoryDealGetInteger(trans.deal, DEAL_POSITION_ID);
   string id = MapId(order);
   if(id == "") id = MapId(posId);
   string role = entry == DEAL_ENTRY_IN ? "entry" : (reason == DEAL_REASON_SL ? "sl" : (reason == DEAL_REASON_TP ? "tp" : "exit"));
   SendLine(StringFormat("{\"t\":\"fill\",\"id\":\"%s\",\"account\":\"%s\",\"symbol\":\"%s\",\"side\":\"%s\",\"qty\":%s,\"price\":%s,\"ts\":%I64d,\"role\":\"%s\",\"brokerId\":\"%I64u\"}",
                         Esc(id), AccountId(), Esc(sym), dtype == DEAL_TYPE_BUY ? "buy" : "sell",
                         D(HistoryDealGetDouble(trans.deal, DEAL_VOLUME)), D(HistoryDealGetDouble(trans.deal, DEAL_PRICE)),
                         UtcMsL(HistoryDealGetInteger(trans.deal, DEAL_TIME_MSC)), role, trans.deal));
   if(sym == _Symbol) SendPosition(true);
   SendAccount(true);
}
//+------------------------------------------------------------------+
