/**
 * The script API as documentation: one entry per built-in. It drives autocomplete, hover docs, the
 * Reference panel, the compiler's "does this exist?" check and the Kumo AI system prompt, so the three
 * languages, the editor and the assistant always agree on what is available.
 */
export type ApiKind = 'fn' | 'var' | 'const' | 'kw' | 'ns';
export interface ApiDoc {
  name: string;
  sig: string;
  desc: string;
  kind: ApiKind;
  ex?: string;
  /** Topic group in the Reference panel. */
  group: string;
}
const d = (group: string, kind: ApiKind, name: string, sig: string, desc: string, ex?: string): ApiDoc => ({ group, kind, name, sig, desc, ex });

export const API: ApiDoc[] = [
  // ── Declarations ──
  d('Declarations', 'fn', 'indicator', 'indicator(title, shorttitle?, overlay=false)', 'Declares an indicator. overlay=true draws on the price chart; false draws in its own pane.', 'indicator("My RSI", overlay=false)'),
  d('Declarations', 'fn', 'strategy', 'strategy(title, overlay=true, initial_capital=10000, default_qty_type=strategy.percent_of_equity, default_qty_value=100, commission_value=0, slippage=0, pyramiding=1, process_orders_on_close=false)', 'Declares a strategy: the script can place orders and the Tester reports its results. Market orders fill at the NEXT bar open (or this bar close with process_orders_on_close).', 'strategy("EMA cross", overlay=true, commission_value=0.05)'),
  // ── Bar values ──
  d('Bar values', 'var', 'open', 'open → float', 'Open of the current bar. History: open[1] is the previous bar.'),
  d('Bar values', 'var', 'high', 'high → float', 'High of the current bar.'),
  d('Bar values', 'var', 'low', 'low → float', 'Low of the current bar.'),
  d('Bar values', 'var', 'close', 'close → float', 'Close of the current bar (the live price on the last, still-forming bar).', 'close > close[1]'),
  d('Bar values', 'var', 'volume', 'volume → float', 'Volume of the current bar.'),
  d('Bar values', 'var', 'delta', 'delta → float', 'Order-flow delta (ask − bid volume) of the bar — TradeMax extra; 0 when the feed has no trades.'),
  d('Bar values', 'var', 'time', 'time → int', 'Bar open time, milliseconds since 1970 (UTC).'),
  d('Bar values', 'var', 'bar_index', 'bar_index → int', 'Index of the current bar: 0 for the oldest.'),
  d('Bar values', 'var', 'last_bar_index', 'last_bar_index → int', 'Index of the last bar on the chart.'),
  d('Bar values', 'var', 'hl2', 'hl2 → float', '(high + low) / 2'),
  d('Bar values', 'var', 'hlc3', 'hlc3 → float', '(high + low + close) / 3'),
  d('Bar values', 'var', 'ohlc4', 'ohlc4 → float', '(open + high + low + close) / 4'),
  d('Bar values', 'var', 'hlcc4', 'hlcc4 → float', '(high + low + 2·close) / 4'),
  d('Bar values', 'var', 'hour', 'hour → int', 'Hour of the bar (UTC, 0–23). hour(t) for any time.'),
  d('Bar values', 'var', 'minute', 'minute → int', 'Minute of the bar (UTC).'),
  d('Bar values', 'var', 'dayofweek', 'dayofweek → int', 'Day of week, 1 = Sunday … 7 = Saturday (UTC).'),
  d('Bar values', 'var', 'dayofmonth', 'dayofmonth → int', 'Day of month (UTC).'),
  d('Bar values', 'var', 'month', 'month → int', 'Month 1–12 (UTC).'),
  d('Bar values', 'var', 'year', 'year → int', 'Year (UTC).'),
  d('Bar values', 'var', 'barstate.isfirst', 'barstate.isfirst → bool', 'True on the oldest bar.'),
  d('Bar values', 'var', 'barstate.islast', 'barstate.islast → bool', 'True on the last bar.', 'if barstate.islast\n    label.new(bar_index, high, "last")'),
  d('Bar values', 'var', 'barstate.isconfirmed', 'barstate.isconfirmed → bool', 'True when the bar is closed.'),
  d('Bar values', 'var', 'syminfo.ticker', 'syminfo.ticker → string', 'Symbol of the chart.'),
  d('Bar values', 'var', 'syminfo.mintick', 'syminfo.mintick → float', 'Price step of the symbol (used by strategy.exit profit / loss in ticks).'),
  d('Bar values', 'var', 'timeframe.period', 'timeframe.period → string', 'Chart timeframe: "1", "5", "60", "1D" …'),
  d('Bar values', 'var', 'timeframe.in_seconds', 'timeframe.in_seconds → int', 'Chart timeframe in seconds.'),
  d('Bar values', 'fn', 'bar', 'bar(k = 0) → {open, high, low, close, volume, delta, time}', 'All values of the bar k bars ago (k ≥ 0 — the future is not reachable).', 'const prev = bar(1)'),
  d('Bar values', 'fn', 'ref', 'ref(x, k = 1) → value', 'Value x had k bars ago (JavaScript scripts; TMScript writes x[k]).', 'const prevRsi = ref(r, 1)'),
  // ── Inputs ──
  d('Inputs', 'fn', 'input.int', 'input.int(defval, title, minval?, maxval?, step?, tooltip?, group?)', 'Whole-number setting shown in the Settings panel.', 'len = input.int(14, "Length", minval=1)'),
  d('Inputs', 'fn', 'input.float', 'input.float(defval, title, minval?, maxval?, step?)', 'Decimal setting.', 'mult = input.float(2.0, "Multiplier", step=0.1)'),
  d('Inputs', 'fn', 'input.bool', 'input.bool(defval, title)', 'On / off setting.', 'showBands = input.bool(true, "Show bands")'),
  d('Inputs', 'fn', 'input.string', 'input.string(defval, title, options=[…])', 'Text setting, optionally a list of choices.', 'mode = input.string("Fast", "Mode", options=["Fast", "Slow"])'),
  d('Inputs', 'fn', 'input.source', 'input.source(defval, title)', 'Price source picker (close, open, high, low, hl2, hlc3, ohlc4, hlcc4, volume, delta). Returns the value on the current bar.', 'src = input.source(close, "Source")'),
  d('Inputs', 'fn', 'input.color', 'input.color(defval, title)', 'Colour setting.', 'col = input.color(color.orange, "Line")'),
  d('Inputs', 'fn', 'input', 'input(defval, title)', 'Generic setting (type from the default).'),
  // ── Plotting ──
  d('Plotting', 'fn', 'plot', 'plot(series, title?, color?, linewidth=1, style=plot.style_line)', 'Draws a value per bar. Returns a plot id for fill(). Styles: plot.style_line, style_stepline, style_histogram, style_columns, style_circles, style_area.', 'plot(ta.sma(close, 50), "SMA 50", color=color.orange, linewidth=2)'),
  d('Plotting', 'fn', 'plotshape', 'plotshape(series, title?, style=shape.circle, location=location.abovebar, color?, text?)', 'Marks bars where series is true. Shapes: shape.triangleup / triangledown / arrowup / arrowdown / circle / cross / labelup / labeldown / square / diamond / flag.', 'plotshape(buy, "Buy", shape.triangleup, location.belowbar, color.green)'),
  d('Plotting', 'fn', 'plotchar', 'plotchar(series, title?, char="★", location?, color?)', 'Marks bars with a character.'),
  d('Plotting', 'fn', 'hline', 'hline(price, title?, color?, linestyle=hline.style_dashed)', 'Horizontal level (e.g. 70 / 30 on an oscillator). Returns an id for fill().', 'hline(70, "Overbought", color.red)'),
  d('Plotting', 'fn', 'fill', 'fill(plot1, plot2, color)', 'Shades between two plots or two hlines.', 'fill(pUp, pDn, color.new(color.blue, 85))'),
  d('Plotting', 'fn', 'bgcolor', 'bgcolor(color)', 'Colours the background of the current bar (na = none).', 'bgcolor(r > 70 ? color.new(color.red, 85) : na)'),
  d('Plotting', 'fn', 'barcolor', 'barcolor(color)', 'Recolours the current candle.'),
  d('Plotting', 'fn', 'label.new', 'label.new(x, y, text, color?, style=label.style_label_down, textcolor?, yloc=yloc.price)', 'Text label at bar x (this bar or earlier) and price y. Returns an id.', 'label.new(bar_index, high, "Top")'),
  d('Plotting', 'fn', 'label.delete', 'label.delete(id)', 'Removes a label.'),
  d('Plotting', 'fn', 'label.set_text', 'label.set_text(id, text)', 'Changes a label text.'),
  d('Plotting', 'fn', 'label.set_xy', 'label.set_xy(id, x, y)', 'Moves a label.'),
  d('Plotting', 'fn', 'line.new', 'line.new(x1, y1, x2, y2, color?, width=1, style=line.style_solid, extend=extend.none)', 'Trend line between two bars (both this bar or earlier). Returns an id.', 'line.new(bar_index - 20, low[20], bar_index, low)'),
  d('Plotting', 'fn', 'line.delete', 'line.delete(id)', 'Removes a line.'),
  d('Plotting', 'fn', 'line.set_xy2', 'line.set_xy2(id, x, y)', 'Moves the second point of a line.'),
  // ── Colours ──
  d('Colours', 'const', 'color.red', 'color.red', 'Red (#F23645). Also green, blue, orange, yellow, purple, aqua, lime, fuchsia, maroon, navy, olive, teal, silver, gray, white, black. Hex: #RRGGBB.'),
  d('Colours', 'const', 'color.green', 'color.green', 'Green (#089981).'),
  d('Colours', 'const', 'color.blue', 'color.blue', 'Blue (#2962FF).'),
  d('Colours', 'const', 'color.orange', 'color.orange', 'Orange (#FF9800).'),
  d('Colours', 'const', 'color.yellow', 'color.yellow', 'Yellow.'),
  d('Colours', 'const', 'color.purple', 'color.purple', 'Purple.'),
  d('Colours', 'const', 'color.aqua', 'color.aqua', 'Aqua.'),
  d('Colours', 'const', 'color.lime', 'color.lime', 'Lime.'),
  d('Colours', 'const', 'color.teal', 'color.teal', 'Teal.'),
  d('Colours', 'const', 'color.gray', 'color.gray', 'Gray.'),
  d('Colours', 'const', 'color.white', 'color.white', 'White.'),
  d('Colours', 'const', 'color.black', 'color.black', 'Black.'),
  d('Colours', 'const', 'color.silver', 'color.silver', 'Silver.'),
  d('Colours', 'const', 'color.fuchsia', 'color.fuchsia', 'Fuchsia.'),
  d('Colours', 'const', 'color.maroon', 'color.maroon', 'Maroon.'),
  d('Colours', 'const', 'color.navy', 'color.navy', 'Navy.'),
  d('Colours', 'const', 'color.olive', 'color.olive', 'Olive.'),
  d('Colours', 'fn', 'color.new', 'color.new(color, transp)', 'Same colour with transparency 0 (solid) … 100 (invisible).', 'color.new(color.green, 80)'),
  d('Colours', 'fn', 'color.rgb', 'color.rgb(r, g, b, transp=0)', 'Colour from red / green / blue 0–255.'),
  d('Colours', 'fn', 'color.from_gradient', 'color.from_gradient(value, bottom, top, bottomColor, topColor)', 'Blends two colours by where value sits between bottom and top.', 'color.from_gradient(r, 30, 70, color.red, color.green)'),
  // ── Technical analysis ──
  d('Technical analysis', 'fn', 'ta.sma', 'ta.sma(source, length) → float', 'Simple moving average.', 'ta.sma(close, 20)'),
  d('Technical analysis', 'fn', 'ta.ema', 'ta.ema(source, length) → float', 'Exponential moving average (seeded with the SMA).', 'ta.ema(close, 50)'),
  d('Technical analysis', 'fn', 'ta.rma', 'ta.rma(source, length) → float', "Wilder's moving average (used by RSI / ATR)."),
  d('Technical analysis', 'fn', 'ta.wma', 'ta.wma(source, length) → float', 'Linearly weighted moving average.'),
  d('Technical analysis', 'fn', 'ta.vwma', 'ta.vwma(source, length) → float', 'Volume-weighted moving average.'),
  d('Technical analysis', 'fn', 'ta.hma', 'ta.hma(source, length) → float', 'Hull moving average.'),
  d('Technical analysis', 'fn', 'ta.alma', 'ta.alma(source, length, offset=0.85, sigma=6) → float', 'Arnaud Legoux moving average.'),
  d('Technical analysis', 'fn', 'ta.rsi', 'ta.rsi(source, length) → float', 'Relative strength index 0–100.', 'ta.rsi(close, 14)'),
  d('Technical analysis', 'fn', 'ta.macd', 'ta.macd(source, fast=12, slow=26, signal=9) → [macd, signal, hist]', 'MACD line, signal line and histogram.', '[m, s, h] = ta.macd(close, 12, 26, 9)'),
  d('Technical analysis', 'fn', 'ta.bb', 'ta.bb(source, length, mult=2) → [middle, upper, lower]', 'Bollinger Bands.', '[mid, up, dn] = ta.bb(close, 20, 2)'),
  d('Technical analysis', 'fn', 'ta.bbw', 'ta.bbw(source, length, mult=2) → float', 'Bollinger Band width in % of the middle band.'),
  d('Technical analysis', 'fn', 'ta.kc', 'ta.kc(source, length, mult=1.5) → [middle, upper, lower]', 'Keltner Channels (EMA ± ATR-like range).'),
  d('Technical analysis', 'fn', 'ta.atr', 'ta.atr(length) → float', 'Average true range (Wilder).', 'stop = close - 2 * ta.atr(14)'),
  d('Technical analysis', 'var', 'ta.tr', 'ta.tr → float', 'True range of the current bar.'),
  d('Technical analysis', 'fn', 'ta.stdev', 'ta.stdev(source, length) → float', 'Standard deviation (population).'),
  d('Technical analysis', 'fn', 'ta.variance', 'ta.variance(source, length) → float', 'Variance.'),
  d('Technical analysis', 'fn', 'ta.dev', 'ta.dev(source, length) → float', 'Mean absolute deviation.'),
  d('Technical analysis', 'fn', 'ta.highest', 'ta.highest(source, length) → float', 'Highest value of the last length bars (ta.highest(length) uses high).', 'ta.highest(high, 20)'),
  d('Technical analysis', 'fn', 'ta.lowest', 'ta.lowest(source, length) → float', 'Lowest value of the last length bars.'),
  d('Technical analysis', 'fn', 'ta.highestbars', 'ta.highestbars(source, length) → int', 'Offset (≤ 0) to the highest bar.'),
  d('Technical analysis', 'fn', 'ta.lowestbars', 'ta.lowestbars(source, length) → int', 'Offset (≤ 0) to the lowest bar.'),
  d('Technical analysis', 'fn', 'ta.change', 'ta.change(source, length=1) → float', 'source − source[length].'),
  d('Technical analysis', 'fn', 'ta.mom', 'ta.mom(source, length) → float', 'Momentum: source − source[length].'),
  d('Technical analysis', 'fn', 'ta.roc', 'ta.roc(source, length) → float', 'Rate of change in %.'),
  d('Technical analysis', 'fn', 'ta.crossover', 'ta.crossover(a, b) → bool', 'True on the bar a crosses above b.', 'ta.crossover(fast, slow)'),
  d('Technical analysis', 'fn', 'ta.crossunder', 'ta.crossunder(a, b) → bool', 'True on the bar a crosses below b.'),
  d('Technical analysis', 'fn', 'ta.cross', 'ta.cross(a, b) → bool', 'True on any cross.'),
  d('Technical analysis', 'fn', 'ta.rising', 'ta.rising(source, length) → bool', 'Rising for length bars in a row.'),
  d('Technical analysis', 'fn', 'ta.falling', 'ta.falling(source, length) → bool', 'Falling for length bars in a row.'),
  d('Technical analysis', 'fn', 'ta.stoch', 'ta.stoch(source, high, low, length) → float', 'Stochastic %K 0–100.', 'k = ta.sma(ta.stoch(close, high, low, 14), 3)'),
  d('Technical analysis', 'fn', 'ta.cci', 'ta.cci(source, length) → float', 'Commodity channel index.'),
  d('Technical analysis', 'fn', 'ta.mfi', 'ta.mfi(source, length) → float', 'Money flow index 0–100.'),
  d('Technical analysis', 'fn', 'ta.wpr', 'ta.wpr(length) → float', 'Williams %R (−100 … 0).'),
  d('Technical analysis', 'var', 'ta.obv', 'ta.obv → float', 'On-balance volume.'),
  d('Technical analysis', 'var', 'ta.vwap', 'ta.vwap → float', 'Session VWAP of hlc3 (resets each UTC day). ta.vwap(source) for another source.'),
  d('Technical analysis', 'fn', 'ta.supertrend', 'ta.supertrend(factor, atrPeriod) → [line, direction]', 'Supertrend. direction < 0 = up-trend (line under price), > 0 = down-trend.', '[st, dir] = ta.supertrend(3, 10)'),
  d('Technical analysis', 'fn', 'ta.dmi', 'ta.dmi(diLength, adxSmoothing) → [plusDI, minusDI, adx]', 'Directional movement and ADX.', '[pdi, mdi, adx] = ta.dmi(14, 14)'),
  d('Technical analysis', 'fn', 'ta.sar', 'ta.sar(start=0.02, inc=0.02, max=0.2) → float', 'Parabolic SAR.'),
  d('Technical analysis', 'fn', 'ta.pivothigh', 'ta.pivothigh(source?, leftbars, rightbars) → float', 'Pivot high, reported rightbars bars AFTER it (when it is confirmed — no look-ahead); na elsewhere.', 'ph = ta.pivothigh(5, 5)'),
  d('Technical analysis', 'fn', 'ta.pivotlow', 'ta.pivotlow(source?, leftbars, rightbars) → float', 'Pivot low, confirmed rightbars later.'),
  d('Technical analysis', 'fn', 'ta.barssince', 'ta.barssince(condition) → int', 'Bars since the condition was last true (na before the first time).'),
  d('Technical analysis', 'fn', 'ta.valuewhen', 'ta.valuewhen(condition, source, occurrence=0) → float', 'Value of source when the condition was true (0 = the latest time).'),
  d('Technical analysis', 'fn', 'ta.cum', 'ta.cum(source) → float', 'Running total.'),
  d('Technical analysis', 'fn', 'ta.linreg', 'ta.linreg(source, length, offset=0) → float', 'Linear-regression value (least squares).'),
  d('Technical analysis', 'fn', 'ta.correlation', 'ta.correlation(a, b, length) → float', 'Pearson correlation −1 … 1.'),
  d('Technical analysis', 'fn', 'ta.percentrank', 'ta.percentrank(source, length) → float', '% of the previous length values ≤ the current one.'),
  d('Technical analysis', 'fn', 'ta.median', 'ta.median(source, length) → float', 'Median of the last length values.'),
  // ── Maths ──
  d('Maths', 'fn', 'math.abs', 'math.abs(x)', 'Absolute value.'),
  d('Maths', 'fn', 'math.max', 'math.max(a, b, …)', 'Largest value.'),
  d('Maths', 'fn', 'math.min', 'math.min(a, b, …)', 'Smallest value.'),
  d('Maths', 'fn', 'math.avg', 'math.avg(a, b, …)', 'Average.'),
  d('Maths', 'fn', 'math.round', 'math.round(x, precision=0)', 'Rounds (to precision decimals).'),
  d('Maths', 'fn', 'math.floor', 'math.floor(x)', 'Rounds down.'),
  d('Maths', 'fn', 'math.ceil', 'math.ceil(x)', 'Rounds up.'),
  d('Maths', 'fn', 'math.sqrt', 'math.sqrt(x)', 'Square root.'),
  d('Maths', 'fn', 'math.pow', 'math.pow(x, y)', 'x to the power y.'),
  d('Maths', 'fn', 'math.log', 'math.log(x)', 'Natural logarithm.'),
  d('Maths', 'fn', 'math.log10', 'math.log10(x)', 'Base-10 logarithm.'),
  d('Maths', 'fn', 'math.exp', 'math.exp(x)', 'e to the power x.'),
  d('Maths', 'fn', 'math.sign', 'math.sign(x)', '−1, 0 or 1.'),
  d('Maths', 'fn', 'math.sum', 'math.sum(source, length)', 'Sum of the last length values.'),
  d('Maths', 'fn', 'math.sin', 'math.sin(x)', 'Sine.'),
  d('Maths', 'fn', 'math.cos', 'math.cos(x)', 'Cosine.'),
  d('Maths', 'fn', 'math.tan', 'math.tan(x)', 'Tangent.'),
  d('Maths', 'fn', 'math.atan', 'math.atan(x)', 'Arc tangent.'),
  d('Maths', 'fn', 'math.todegrees', 'math.todegrees(radians)', 'Radians → degrees.'),
  d('Maths', 'fn', 'math.toradians', 'math.toradians(degrees)', 'Degrees → radians.'),
  d('Maths', 'const', 'math.pi', 'math.pi', 'π.'),
  d('Maths', 'const', 'math.e', 'math.e', "Euler's number."),
  d('Maths', 'const', 'na', 'na', 'Not-a-number: "no value". na(x) tests for it; nz(x, y) replaces it.'),
  d('Maths', 'fn', 'nz', 'nz(x, replacement=0)', 'x, or the replacement when x is na.', 'nz(close[1], close)'),
  d('Maths', 'fn', 'isna', 'isna(x) → bool', 'True when x is na (TMScript / Pine: na(x)).'),
  d('Maths', 'fn', 'fixnan', 'fixnan(x)', 'Replaces na with the last non-na value.'),
  // ── Text ──
  d('Text', 'fn', 'str.tostring', 'str.tostring(value, format?)', 'Number → text. format: decimals (2) or "#.##" or "percent".', 'str.tostring(close, "#.00")'),
  d('Text', 'fn', 'str.format', 'str.format("{0} / {1}", a, b)', 'Fills {0}, {1} … with values.'),
  d('Text', 'fn', 'str.length', 'str.length(s)', 'Number of characters.'),
  d('Text', 'fn', 'str.contains', 'str.contains(s, part)', 'True when s contains part.'),
  d('Text', 'fn', 'str.upper', 'str.upper(s)', 'Upper case.'),
  d('Text', 'fn', 'str.lower', 'str.lower(s)', 'Lower case.'),
  d('Text', 'fn', 'str.replace_all', 'str.replace_all(s, find, replace)', 'Replaces every occurrence.'),
  // ── Strategy ──
  d('Strategy', 'const', 'strategy.long', 'strategy.long', 'Long direction.'),
  d('Strategy', 'const', 'strategy.short', 'strategy.short', 'Short direction.'),
  d('Strategy', 'fn', 'strategy.entry', 'strategy.entry(id, direction, qty?, limit?, stop?, comment?)', 'Opens (or reverses into) a position. Market orders fill at the next bar open; limit / stop orders wait for price.', 'strategy.entry("Long", strategy.long)'),
  d('Strategy', 'fn', 'strategy.exit', 'strategy.exit(id, from_entry, stop?, limit?, loss?, profit?, trail_points?, trail_offset?)', 'Protective stop and target for an entry (absolute prices, or loss / profit in ticks). Checked inside every bar — stop first when both are touched.', 'strategy.exit("X", "Long", stop=close - 2*ta.atr(14), limit=close + 4*ta.atr(14))'),
  d('Strategy', 'fn', 'strategy.close', 'strategy.close(id, comment?)', 'Closes the position opened by entry id at the next bar open.'),
  d('Strategy', 'fn', 'strategy.close_all', 'strategy.close_all(comment?)', 'Closes any position.'),
  d('Strategy', 'fn', 'strategy.cancel', 'strategy.cancel(id)', 'Cancels a waiting limit / stop entry.'),
  d('Strategy', 'fn', 'strategy.cancel_all', 'strategy.cancel_all()', 'Cancels all waiting entries.'),
  d('Strategy', 'var', 'strategy.position_size', 'strategy.position_size → float', '> 0 long, < 0 short, 0 flat.', 'if strategy.position_size == 0'),
  d('Strategy', 'var', 'strategy.position_avg_price', 'strategy.position_avg_price → float', 'Average entry price (na when flat).'),
  d('Strategy', 'var', 'strategy.equity', 'strategy.equity → float', 'Capital + closed + open profit.'),
  d('Strategy', 'var', 'strategy.netprofit', 'strategy.netprofit → float', 'Closed-trade profit.'),
  d('Strategy', 'var', 'strategy.openprofit', 'strategy.openprofit → float', 'Profit of the open position.'),
  d('Strategy', 'var', 'strategy.closedtrades', 'strategy.closedtrades → int', 'Number of closed trades.'),
  d('Strategy', 'var', 'strategy.opentrades', 'strategy.opentrades → int', '1 while a position is open.'),
  d('Strategy', 'const', 'strategy.percent_of_equity', 'strategy.percent_of_equity', 'default_qty_type: size = % of equity.'),
  d('Strategy', 'const', 'strategy.fixed', 'strategy.fixed', 'default_qty_type: fixed units.'),
  d('Strategy', 'const', 'strategy.cash', 'strategy.cash', 'default_qty_type: fixed cash amount.'),
  // ── Alerts & debugging ──
  d('Alerts & debugging', 'fn', 'alertcondition', 'alertcondition(condition, title, message)', 'Defines an alert; fires on bars where condition is true (TradeMax notifies on the live bar when alerts are on).', 'alertcondition(ta.crossover(fast, slow), "Cross up", "Fast EMA crossed above")'),
  d('Alerts & debugging', 'fn', 'alert', 'alert(message)', 'Fires an alert now (call it inside an if).'),
  d('Alerts & debugging', 'fn', 'log.info', 'log.info(…values)', 'Writes to the Console with the bar number (also log.warning, log.error).', 'log.info("rsi", r)'),
  d('Alerts & debugging', 'fn', 'log.warning', 'log.warning(…values)', 'Console warning.'),
  d('Alerts & debugging', 'fn', 'log.error', 'log.error(…values)', 'Console error.'),
  d('Alerts & debugging', 'fn', 'print', 'print(…values)', 'Same as log.info.'),
  d('Alerts & debugging', 'fn', 'watch', 'watch(name, value) → value', 'Records value per bar for the Debugger (TMScript / Pine watch every top-level variable automatically).', 'watch("spread", fast - slow)'),
  // ── Language ──
  d('Language', 'kw', 'if', 'if condition', 'Runs the indented block when the condition is true. else if / else follow at the same indent.', 'if close > open\n    bgcolor(color.new(color.green, 90))'),
  d('Language', 'kw', 'else', 'else', 'Alternative block of an if.'),
  d('Language', 'kw', 'for', 'for i = 0 to n [by step]', 'Loop (both ends included).', 'for i = 0 to 9\n    total += close[i]'),
  d('Language', 'kw', 'while', 'while condition', 'Loop while the condition holds.'),
  d('Language', 'kw', 'var', 'var x = init', 'Keeps its value from bar to bar (initialised once). Without var a variable restarts every bar.', 'var count = 0\ncount += 1'),
  d('Language', 'kw', 'and', 'a and b', 'Logical and.'),
  d('Language', 'kw', 'or', 'a or b', 'Logical or.'),
  d('Language', 'kw', 'not', 'not a', 'Logical not.'),
  d('Language', 'kw', 'switch', 'switch [value]', 'Picks the first matching case (value => result).'),
  d('Language', 'kw', 'true', 'true', 'Boolean true.'),
  d('Language', 'kw', 'false', 'false', 'Boolean false.'),
  d('Language', 'kw', 'break', 'break', 'Leaves the loop.'),
  d('Language', 'kw', 'continue', 'continue', 'Next loop iteration.'),
  d('Language', 'kw', 'persist', 'persist(init) (JavaScript)', 'JavaScript scripts: an object that keeps its contents from bar to bar.', 'const s = persist({ count: 0 })\ns.count++'),
];

export const API_BY_NAME = new Map(API.map((a) => [a.name, a]));
/** Namespaces whose members the compiler checks. */
export const NAMESPACES = ['ta', 'math', 'str', 'color', 'input', 'strategy', 'label', 'line', 'barstate', 'syminfo', 'timeframe', 'log', 'shape', 'location', 'size', 'extend', 'yloc', 'display', 'plot', 'hline'];
/** Members that exist but are not listed above (style constants, extra colours …). */
export const EXTRA_MEMBERS = new Set([
  ...['triangleup', 'triangledown', 'circle', 'cross', 'xcross', 'arrowup', 'arrowdown', 'labelup', 'labeldown', 'square', 'diamond', 'flag'].map((s) => `shape.${s}`),
  ...['abovebar', 'belowbar', 'top', 'bottom', 'absolute'].map((s) => `location.${s}`),
  ...['auto', 'tiny', 'small', 'normal', 'large', 'huge'].map((s) => `size.${s}`),
  ...['none', 'left', 'right', 'both'].map((s) => `extend.${s}`),
  ...['price', 'abovebar', 'belowbar'].map((s) => `yloc.${s}`),
  'display.all',
  'display.none',
  ...['line', 'linebr', 'stepline', 'histogram', 'columns', 'circles', 'cross', 'area'].map((s) => `plot.style_${s}`),
  ...['solid', 'dashed', 'dotted'].flatMap((s) => [`hline.style_${s}`, `line.style_${s}`]),
  ...['label_up', 'label_down', 'label_left', 'label_right', 'none'].map((s) => `label.style_${s}`),
  'barstate.isnew',
  'barstate.ishistory',
  'barstate.isrealtime',
  'syminfo.tickerid',
  'syminfo.type',
  'timeframe.isintraday',
  'timeframe.isdaily',
  'timeframe.multiplier',
  'strategy.wintrades',
  'strategy.losstrades',
  'strategy.initial_capital',
  'strategy.position_entry_name',
  'strategy.commission.percent',
  'strategy.order',
  'log.warn',
  'input.timeframe',
  'ta.trOf',
  'ta.vwapOf',
]);
export function memberExists(full: string): boolean {
  return API_BY_NAME.has(full) || EXTRA_MEMBERS.has(full);
}

/** Closest known names (for "did you mean …"). */
export function suggest(name: string, pool: Iterable<string>, max = 3): string[] {
  const dist = (a: string, b: string) => {
    const m = a.length;
    const n = b.length;
    const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...new Array(n).fill(0)]);
    for (let j = 1; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return dp[m][n];
  };
  return [...pool]
    .map((p) => [p, dist(name.toLowerCase(), p.toLowerCase())] as const)
    .filter(([, k]) => k <= Math.max(2, Math.floor(name.length / 3)))
    .sort((a, b) => a[1] - b[1])
    .slice(0, max)
    .map(([p]) => p);
}

/** Compact language reference for the AI assistant's system prompt. */
export function apiCheatSheet(): string {
  const groups = new Map<string, string[]>();
  for (const a of API) {
    if (!groups.has(a.group)) groups.set(a.group, []);
    groups.get(a.group)!.push(a.sig);
  }
  return [...groups].map(([g, s]) => `${g}: ${s.join('; ')}`).join('\n');
}
