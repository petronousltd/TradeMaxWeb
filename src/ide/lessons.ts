/**
 * IDE content: script templates (the New menu) and the interactive tutorial (the Learn panel).
 * Each lesson explains one idea, loads a working example into the editor, gives a small task and checks
 * the user's own run result — so learning happens by writing code that runs.
 */
import type { IdeResult, Lang } from './runtime';

export interface Template {
  id: string;
  name: string;
  lang: Lang;
  desc: string;
  code: string;
}

export const TEMPLATES: Template[] = [
  {
    id: 'blank-ind',
    name: 'Blank indicator',
    lang: 'tms',
    desc: 'The smallest valid script.',
    code: `indicator("My indicator", overlay=true)

len = input.int(20, "Length", minval=1)
plot(ta.sma(close, len), "SMA", color=color.orange, linewidth=2)
`,
  },
  {
    id: 'blank-strat',
    name: 'Blank strategy',
    lang: 'tms',
    desc: 'Entry, ATR stop and target — ready for the Tester.',
    code: `strategy("My strategy", overlay=true, initial_capital=10000, commission_value=0.05)

fastLen = input.int(9, "Fast EMA")
slowLen = input.int(21, "Slow EMA")
atrMult = input.float(2.0, "Stop (ATR ×)", step=0.1)
rr = input.float(2.0, "Target (R)", step=0.1)

fast = ta.ema(close, fastLen)
slow = ta.ema(close, slowLen)
atr = ta.atr(14)
plot(fast, "Fast", color=color.aqua)
plot(slow, "Slow", color=color.orange)

if ta.crossover(fast, slow) and strategy.position_size == 0
    strategy.entry("Long", strategy.long)
if ta.crossunder(fast, slow) and strategy.position_size == 0
    strategy.entry("Short", strategy.short)

// Stop and target are measured from the entry price, so they are set while a position is open.
if strategy.position_size > 0
    risk = atrMult * atr
    strategy.exit("XL", "Long", stop=strategy.position_avg_price - risk, limit=strategy.position_avg_price + rr * risk)
if strategy.position_size < 0
    risk = atrMult * atr
    strategy.exit("XS", "Short", stop=strategy.position_avg_price + risk, limit=strategy.position_avg_price - rr * risk)
`,
  },
  {
    id: 'rsi',
    name: 'RSI with zones',
    lang: 'tms',
    desc: 'Oscillator in its own pane, levels, fill, background and alerts.',
    code: `indicator("RSI zones", overlay=false)

len = input.int(14, "Length", minval=2)
src = input.source(close, "Source")
upper = input.int(70, "Overbought")
lower = input.int(30, "Oversold")

r = ta.rsi(src, len)
plot(r, "RSI", color=color.from_gradient(r, lower, upper, color.red, color.green), linewidth=2)
h1 = hline(upper, "Overbought", color=color.red)
h2 = hline(lower, "Oversold", color=color.green)
fill(h1, h2, color=color.new(color.purple, 92))
bgcolor(r > upper ? color.new(color.red, 88) : r < lower ? color.new(color.green, 88) : na)

alertcondition(ta.crossunder(r, upper), "RSI leaves overbought", "RSI crossed below the overbought level")
alertcondition(ta.crossover(r, lower), "RSI leaves oversold", "RSI crossed above the oversold level")
`,
  },
  {
    id: 'bb-squeeze',
    name: 'Bollinger squeeze breakout',
    lang: 'tms',
    desc: 'Bands inside Keltner = squeeze; trade the break with an ATR stop.',
    code: `strategy("Squeeze breakout", overlay=true, commission_value=0.05)

len = input.int(20, "Length")
bbMult = input.float(2.0, "BB ×")
kcMult = input.float(1.5, "KC ×")

[mid, bbUp, bbDn] = ta.bb(close, len, bbMult)
[kMid, kcUp, kcDn] = ta.kc(close, len, kcMult)
squeeze = bbUp < kcUp and bbDn > kcDn
p1 = plot(bbUp, "BB up", color=color.new(color.blue, 30))
p2 = plot(bbDn, "BB down", color=color.new(color.blue, 30))
fill(p1, p2, color=squeeze ? color.new(color.orange, 85) : color.new(color.blue, 94))

wasSqueeze = squeeze[1]
if wasSqueeze and not squeeze and close > bbUp
    strategy.entry("L", strategy.long)
if wasSqueeze and not squeeze and close < bbDn
    strategy.entry("S", strategy.short)
atr = ta.atr(14)
if strategy.position_size > 0
    strategy.exit("xl", "L", stop=strategy.position_avg_price - 1.5 * atr, limit=strategy.position_avg_price + 3 * atr)
if strategy.position_size < 0
    strategy.exit("xs", "S", stop=strategy.position_avg_price + 1.5 * atr, limit=strategy.position_avg_price - 3 * atr)
`,
  },
  {
    id: 'supertrend',
    name: 'Supertrend trend-follower',
    lang: 'tms',
    desc: 'Flips with the Supertrend; the line is the trailing stop.',
    code: `strategy("Supertrend", overlay=true, commission_value=0.05)

factor = input.float(3.0, "Factor", step=0.1)
atrLen = input.int(10, "ATR length")
[st, dir] = ta.supertrend(factor, atrLen)
plot(st, "Supertrend", color=dir < 0 ? color.green : color.red, linewidth=2)

if ta.change(dir) < 0
    strategy.entry("Long", strategy.long)
if ta.change(dir) > 0
    strategy.entry("Short", strategy.short)
`,
  },
  {
    id: 'delta-div',
    name: 'Order-flow delta divergence',
    lang: 'tms',
    desc: 'TradeMax extra: price makes a new high while cumulative delta does not.',
    code: `indicator("Delta divergence", overlay=true)

len = input.int(20, "Lookback")
cvd = ta.cum(delta)
newHigh = high >= ta.highest(high, len)
newLow = low <= ta.lowest(low, len)
cvdHigh = cvd >= ta.highest(cvd, len)
cvdLow = cvd <= ta.lowest(cvd, len)

bearDiv = newHigh and not cvdHigh
bullDiv = newLow and not cvdLow
plotshape(bearDiv, "Bearish divergence", shape.triangledown, location.abovebar, color.red)
plotshape(bullDiv, "Bullish divergence", shape.triangleup, location.belowbar, color.green)
alertcondition(bearDiv or bullDiv, "Delta divergence", "Price and delta disagree")
`,
  },
  {
    id: 'pivots',
    name: 'Pivot levels with labels',
    lang: 'tms',
    desc: 'Confirmed pivots (no look-ahead), labels and lines.',
    code: `indicator("Pivots", overlay=true)

left = input.int(5, "Left bars")
right = input.int(5, "Right bars")
ph = ta.pivothigh(left, right)
pl = ta.pivotlow(left, right)
// A pivot is known only 'right' bars after it happened: draw it back there.
if not na(ph)
    label.new(bar_index - right, ph, str.tostring(ph, "#.##"), color=color.red, style=label.style_label_down)
if not na(pl)
    label.new(bar_index - right, pl, str.tostring(pl, "#.##"), color=color.green, style=label.style_label_up)
lastHigh = ta.valuewhen(not na(ph), ph, 0)
lastLow = ta.valuewhen(not na(pl), pl, 0)
plot(lastHigh, "Resistance", color=color.new(color.red, 40), style=plot.style_stepline)
plot(lastLow, "Support", color=color.new(color.green, 40), style=plot.style_stepline)
`,
  },
  {
    id: 'js-ema',
    name: 'EMA cross (JavaScript)',
    lang: 'js',
    desc: 'Language A: the same API in JavaScript.',
    code: `strategy('EMA cross (JS)', { overlay: true, commission_value: 0.05 })

const fastLen = input.int('Fast', 9, { minval: 1 })
const slowLen = input.int('Slow', 21, { minval: 2 })
const fast = ta.ema(close, fastLen)
const slow = ta.ema(close, slowLen)
plot(fast, 'Fast', { color: color.aqua })
plot(slow, 'Slow', { color: color.orange })

// ref(x, k) is x k bars ago; bar(k) gives every value of an earlier bar.
watch('spread', fast - slow)
if (ta.crossover(fast, slow)) strategy.entry('L', strategy.long)
if (ta.crossunder(fast, slow)) strategy.entry('S', strategy.short)

// persist(): an object that survives from bar to bar.
const st = persist({ crosses: 0 })
if (ta.cross(fast, slow)) st.crosses++
if (barstate.islast) log.info('crosses seen', st.crosses)
`,
  },
  {
    id: 'pine-rsi',
    name: 'Pine Script example (import)',
    lang: 'pine',
    desc: 'Language C: paste TradingView Pine v4 / v5; it is converted and run.',
    code: `//@version=5
indicator("MACD (Pine)", overlay=false)
fastLength = input.int(12, "Fast")
slowLength = input.int(26, "Slow")
signalLength = input.int(9, "Signal")
[macdLine, signalLine, hist] = ta.macd(close, fastLength, slowLength, signalLength)
plot(hist, "Histogram", color=hist >= 0 ? color.new(color.green, 30) : color.new(color.red, 30), style=plot.style_columns)
plot(macdLine, "MACD", color=color.blue)
plot(signalLine, "Signal", color=color.orange)
hline(0, "Zero", color=color.gray)
alertcondition(ta.crossover(macdLine, signalLine), "MACD cross up", "MACD crossed above its signal")
`,
  },
];

export interface Lesson {
  id: string;
  title: string;
  level: 'Basics' | 'Core' | 'Strategies' | 'Pro';
  /** HTML explanation (trusted, written here). */
  body: string;
  lang: Lang;
  code: string;
  task: string;
  /** true when the user's last run satisfies the task, else a hint. */
  check: (r: IdeResult, src: string, lang: Lang) => true | string;
}

const has = (src: string, re: RegExp) => re.test(src.replace(/\/\/.*$/gm, ''));

export const LESSONS: Lesson[] = [
  {
    id: 'first',
    title: '1 · Your first script',
    level: 'Basics',
    body: `<p>A script runs <b>once per bar</b>, from the oldest bar to the newest. On each run, <code>close</code>, <code>open</code>, <code>high</code>, <code>low</code>, <code>volume</code> hold that bar's values.</p>
<p>Line 1 declares what the script is: <code>indicator("Name")</code> (draws) or <code>strategy("Name")</code> (draws and trades). <code>overlay=true</code> puts it on the price chart.</p>
<p><code>plot(value)</code> draws one value per bar — a line.</p>`,
    lang: 'tms',
    code: `indicator("My first script", overlay=true)
plot(close)
`,
    task: 'Run it (Ctrl+Enter), then change it to plot hl2 (the middle of each bar) in orange.',
    check: (r, src) => (r.plots.length && has(src, /plot\(\s*hl2/) && has(src, /orange/) ? true : 'Use plot(hl2, color=color.orange).'),
  },
  {
    id: 'ma',
    title: '2 · Moving averages and inputs',
    level: 'Basics',
    body: `<p><code>ta.sma(source, length)</code>, <code>ta.ema</code>, <code>ta.wma</code>, <code>ta.hma</code> … are built in. All <code>ta.*</code> functions remember their own history, so you call them every bar with the current value.</p>
<p><code>input.int(20, "Length")</code> creates a setting: it appears in <b>Settings</b> under the editor and on the chart, and the script re-runs when you change it.</p>
<p>Named arguments: <code>plot(x, "Title", color=color.red, linewidth=2)</code>.</p>`,
    lang: 'tms',
    code: `indicator("Two averages", overlay=true)
fastLen = input.int(9, "Fast length", minval=1)
plot(ta.ema(close, fastLen), "Fast", color=color.aqua)
`,
    task: 'Add a second input "Slow length" (default 21) and plot ta.sma(close, slow) in red with linewidth=2.',
    check: (r) => (r.inputs.length >= 2 && r.plots.length >= 2 ? true : 'You need two inputs and two plots.'),
  },
  {
    id: 'vars',
    title: '3 · Variables, maths and history [ ]',
    level: 'Basics',
    body: `<p><code>name = expression</code> declares a variable; <code>name := expression</code> changes it later.</p>
<p><b>History</b>: <code>close[1]</code> is the previous bar's close, <code>x[5]</code> is x five bars ago. It works on any variable. The future is never reachable — <code>close[-1]</code> is an error, which is what keeps backtests honest.</p>
<p>Maths: <code>+ - * / %</code>, <code>math.abs</code>, <code>math.max</code>, <code>math.round(x, 2)</code> …</p>`,
    lang: 'tms',
    code: `indicator("Change %", overlay=false)
chg = (close - close[1]) / close[1] * 100
plot(chg, "Change %", style=plot.style_histogram)
hline(0)
`,
    task: 'Add a variable mom = close - close[10] and plot it as a second line.',
    check: (r, src) => (r.plots.length >= 2 && has(src, /close\s*\[\s*10\s*\]/) ? true : 'Use close[10] and plot the result.'),
  },
  {
    id: 'colors',
    title: '4 · Conditions and colours',
    level: 'Basics',
    body: `<p>Comparisons give true / false: <code>close > open</code>. Combine with <code>and</code>, <code>or</code>, <code>not</code>.</p>
<p>The ternary <code>cond ? a : b</code> picks a value. Colours: <code>color.green</code>, <code>#26a69a</code>, <code>color.new(color.red, 80)</code> (80 % transparent). <code>na</code> means "nothing".</p>
<p><code>bgcolor(colour)</code> tints a bar's background; <code>barcolor</code> recolours candles.</p>`,
    lang: 'tms',
    code: `indicator("Trend colour", overlay=true)
ma = ta.ema(close, 50)
plot(ma, "EMA 50", color=close > ma ? color.green : color.red, linewidth=2)
`,
    task: 'Add bgcolor that is light green (color.new(color.green, 90)) when close is above the EMA, otherwise na.',
    check: (r) => (r.bg.some((c) => c) ? true : 'bgcolor(close > ma ? color.new(color.green, 90) : na)'),
  },
  {
    id: 'osc',
    title: '5 · Oscillators, levels and fills',
    level: 'Core',
    body: `<p><code>overlay=false</code> draws in its own pane (below the price on the chart). <code>hline(70)</code> draws a level; <code>fill(a, b, color)</code> shades between two plots or two hlines (keep what plot / hline return).</p>`,
    lang: 'tms',
    code: `indicator("RSI", overlay=false)
r = ta.rsi(close, 14)
plot(r, "RSI", color=color.purple)
`,
    task: 'Add hline 70 and hline 30, and fill between them with color.new(color.purple, 90).',
    check: (r) => (r.hlines.length >= 2 && r.fills.length >= 1 ? true : 'a = hline(70) … b = hline(30) … fill(a, b, color=…)'),
  },
  {
    id: 'ifvar',
    title: '6 · if / else and var',
    level: 'Core',
    body: `<p>Blocks are made by <b>indentation</b> (4 spaces):</p><pre>if close > open
    green += 1
else
    red += 1</pre>
<p>A normal variable starts again on every bar. <code>var x = 0</code> is set <b>once</b> and keeps its value from bar to bar — counters, running totals, the last signal price.</p>`,
    lang: 'tms',
    code: `indicator("Up bars count", overlay=false)
var ups = 0
if close > open
    ups += 1
plot(ups, "Up bars")
`,
    task: 'Add var downs = 0, count down bars in an else branch and plot ups - downs.',
    check: (r, src) => (has(src, /var\s+downs/) && has(src, /else/) && r.plots.length >= 2 ? true : 'var downs = 0, an else branch, and plot(ups - downs).'),
  },
  {
    id: 'signals',
    title: '7 · Signals and shapes',
    level: 'Core',
    body: `<p><code>ta.crossover(a, b)</code> is true on the one bar where a crosses above b (<code>ta.crossunder</code> below). <code>plotshape(cond, "Title", shape.triangleup, location.belowbar, color.green)</code> marks those bars.</p>
<p>Tip: compute <code>ta.*</code> values on every bar (top level), then use them inside if — a ta call inside an if only sees the bars where that line runs. The Problems tab warns about it.</p>`,
    lang: 'tms',
    code: `indicator("Cross signals", overlay=true)
fast = ta.ema(close, 9)
slow = ta.ema(close, 21)
up = ta.crossover(fast, slow)
plotshape(up, "Up", shape.triangleup, location.belowbar, color.green)
`,
    task: 'Add the down-cross: a red triangle down above the bar.',
    check: (r, src) => (has(src, /crossunder/) && r.marks.length > 0 ? true : 'dn = ta.crossunder(fast, slow) and a plotshape with shape.triangledown, location.abovebar.'),
  },
  {
    id: 'funcs',
    title: '8 · Functions and tuples',
    level: 'Core',
    body: `<p>Define a function with <code>=></code>: <code>pct(a, b) => (a - b) / b * 100</code>. Several lines: put the body indented under it; the last line is the result.</p>
<p>Some built-ins return several values — unpack them: <code>[mid, up, dn] = ta.bb(close, 20, 2)</code>. A function can return a tuple too: <code>[a, b]</code> on its last line.</p>`,
    lang: 'tms',
    code: `indicator("Band position", overlay=false)
[mid, up, dn] = ta.bb(close, 20, 2)
plot((close - dn) / (up - dn), "%B")
hline(1)
hline(0)
`,
    task: 'Write a function pos(x, lo, hi) => (x - lo) / (hi - lo) and use it for the plot.',
    check: (r, src) => (has(src, /pos\s*\([^)]*\)\s*=>/) && r.plots.length ? true : 'pos(x, lo, hi) => (x - lo) / (hi - lo)'),
  },
  {
    id: 'loops',
    title: '9 · Loops',
    level: 'Core',
    body: `<p><code>for i = 0 to 9</code> runs the block for i = 0, 1, … 9 (both ends included; <code>by 2</code> for steps). <code>while cond</code> repeats while true; <code>break</code> / <code>continue</code> work as usual.</p>
<p>An endless loop is stopped after a few seconds and reported — nothing freezes.</p>`,
    lang: 'tms',
    code: `indicator("Up closes in last 10", overlay=false)
count = 0
for i = 0 to 9
    if close[i] > close[i + 1]
        count += 1
plot(count)
`,
    task: 'Change it to a 20-bar window and plot count / 20 * 100 (a percentage).',
    check: (r, src) => (has(src, /to\s+19/) && r.plots.length ? true : 'for i = 0 to 19, then plot(count / 20 * 100).'),
  },
  {
    id: 'strategy',
    title: '10 · Your first strategy',
    level: 'Strategies',
    body: `<p>Replace <code>indicator</code> by <code>strategy</code> and place orders: <code>strategy.entry("Long", strategy.long)</code>. A market order fills at the <b>next bar's open</b> — you decide on a closed bar and trade the next one, exactly like real life.</p>
<p>An entry in the opposite direction reverses the position. <code>strategy.position_size</code> is &gt; 0 when long, &lt; 0 when short, 0 when flat.</p>
<p>Open the <b>Tester</b> tab for trades, equity, drawdown and the honesty checks.</p>`,
    lang: 'tms',
    code: `strategy("EMA cross", overlay=true)
fast = ta.ema(close, 9)
slow = ta.ema(close, 21)
if ta.crossover(fast, slow)
    strategy.entry("Long", strategy.long)
`,
    task: 'Add the short side: enter "Short" on ta.crossunder(fast, slow). Run and read the Tester.',
    check: (r, src) => (r.meta.kind === 'strategy' && has(src, /strategy\.short/) && r.trades.length > 0 ? true : 'strategy.entry("Short", strategy.short) on the down-cross.'),
  },
  {
    id: 'risk',
    title: '11 · Stops, targets and R',
    level: 'Strategies',
    body: `<p><code>strategy.exit("X", "Long", stop=…, limit=…)</code> attaches a stop-loss and a take-profit to the "Long" entry. They are checked inside every bar; when a bar touches both, the <b>stop counts first</b> (the cautious assumption) and gaps fill at the open.</p>
<p>With a stop, every trade gets an <b>R multiple</b>: profit ÷ the risk at entry. Expectancy in R is the cleanest way to compare strategies.</p>`,
    lang: 'tms',
    code: `strategy("ATR risk", overlay=true)
fast = ta.ema(close, 9)
slow = ta.ema(close, 21)
atr = ta.atr(14)
if ta.crossover(fast, slow)
    strategy.entry("Long", strategy.long)
`,
    task: 'While long, add strategy.exit with stop = entry − 2×ATR and limit = entry + 4×ATR (entry = strategy.position_avg_price).',
    check: (r) => (r.trades.some((t) => t.r !== undefined) ? true : 'if strategy.position_size > 0 → strategy.exit("X", "Long", stop=…, limit=…)'),
  },
  {
    id: 'honest',
    title: '12 · Reading results honestly',
    level: 'Strategies',
    body: `<p>Press <b>Test</b>. Besides the numbers, the Tester runs checks:</p><ul>
<li><b>Repaint</b>: the script is re-run with the future cut off — the past must not change.</li>
<li><b>In-sample / out-of-sample</b>: first 70 % vs last 30 % of bars. Profit only in the first part = fitted to the past.</li>
<li><b>Walk-forward thirds</b>: three periods; a real edge is stable.</li>
<li><b>Noise test</b>: the same strategy on 20 shuffled versions of this market (same volatility, no pattern). If it does as well on noise, the result is luck.</li>
<li><b>Costs</b>: the same run with commission.</li></ul>
<p>Fewer than ~30 trades says little either way.</p>`,
    lang: 'tms',
    code: `strategy("Check me", overlay=true, commission_value=0.05)
[st, dir] = ta.supertrend(3, 10)
plot(st, color=dir < 0 ? color.green : color.red)
if ta.change(dir) < 0
    strategy.entry("L", strategy.long)
if ta.change(dir) > 0
    strategy.entry("S", strategy.short)
`,
    task: 'Press Test (with checks) and read the verdict. Then change the factor 3 → 2 and compare out-of-sample.',
    check: (r) => (r.meta.kind === 'strategy' && r.trades.length ? true : 'Run a strategy with trades.'),
  },
  {
    id: 'alerts',
    title: '13 · Alerts',
    level: 'Pro',
    body: `<p><code>alertcondition(cond, "Title", "Message")</code> defines an alert; <code>alert("msg")</code> inside an if fires one directly. With the script on the chart and <b>Alerts on</b>, TradeMax notifies you when it fires on the live bar. Past firings are listed in the Console.</p>`,
    lang: 'tms',
    code: `indicator("Breakout alert", overlay=true)
hi = ta.highest(high, 20)[1]
plot(hi, "20-bar high")
`,
    task: 'Add alertcondition(close > hi, "Breakout", "Close above the 20-bar high").',
    check: (r) => (r.alerts.length ? true : 'alertcondition(close > hi, "Breakout", "…")'),
  },
  {
    id: 'debug',
    title: '14 · Debugging like a pro',
    level: 'Pro',
    body: `<ul><li><b>Problems</b>: errors and warnings with line numbers while you type; click to jump.</li>
<li><b>Console</b>: <code>log.info("rsi", r)</code> / <code>print()</code> write with the bar number; click a line to go to that bar.</li>
<li><b>Breakpoints</b>: click a line number. Debug runs record on which bars that line ran — step through those bars with ◀ ▶.</li>
<li><b>Debugger</b>: every top-level variable is recorded per bar. Scrub the bar slider (time travel), jump to the next trade / alert / log / breakpoint, or to the next bar where a condition you type is true (e.g. <code>r &lt; 30 and close &gt; open</code>).</li>
<li><b>Data window</b>: all plot values, position and equity on the selected bar. <b>Profiler</b>: run time and how often each line ran.</li></ul>`,
    lang: 'tms',
    code: `indicator("Debug me", overlay=false)
r = ta.rsi(close, 14)
if r < 30
    log.info("oversold", r)
plot(r)
`,
    task: 'Run with Debug, set a breakpoint on line 4, and use the debugger to step to the bars where it ran.',
    check: (r) => (r.logs.length ? true : 'The log line must run at least once (lower 30 to 40 if needed).'),
  },
  {
    id: 'js',
    title: '15 · The same in JavaScript (language A)',
    level: 'Pro',
    body: `<p>Pick <b>JavaScript</b> in the language menu. Same API, JavaScript syntax: <code>const</code> / <code>let</code>, <code>&&</code> / <code>||</code>, <code>{ }</code> blocks, named arguments as an object: <code>plot(x, 'Title', { color: color.red })</code>; inputs as <code>input.int('Length', 14)</code>.</p>
<p>History: <code>ref(x, 1)</code> instead of <code>x[1]</code>, <code>bar(1).close</code> for an earlier bar; <code>persist({…})</code> instead of <code>var</code>; <code>watch('name', value)</code> sends a value to the debugger.</p>`,
    lang: 'js',
    code: `indicator('JS RSI', { overlay: false })
const len = input.int('Length', 14, { minval: 2 })
const r = ta.rsi(close, len)
plot(r, 'RSI', { color: color.purple })
hline(70)
hline(30)
`,
    task: "Add a plot of the RSI change: r - ref(r, 1), as a histogram (style: plot.style_histogram).",
    check: (r, src, lang) => (lang === 'js' && has(src, /ref\(\s*r\s*,\s*1\s*\)/) && r.plots.length >= 2 ? true : "plot(r - ref(r, 1), 'Change', { style: plot.style_histogram })"),
  },
  {
    id: 'pine',
    title: '16 · Importing Pine Script (language C)',
    level: 'Pro',
    body: `<p>Pick <b>Pine (import)</b> and paste a TradingView script. v4 names are upgraded (<code>sma</code> → <code>ta.sma</code>, <code>study</code> → <code>indicator</code>, <code>transp=</code> → <code>color.new</code>). Inputs, <code>ta.*</code>, plots, shapes, labels / lines, <code>strategy.*</code> and alerts run.</p>
<p>Not available: other symbols / timeframes (<code>request.security</code>), arrays, matrices, maps, tables, boxes, user types — the Problems tab names each line. <b>Convert</b> turns the import into an editable TMScript script.</p>`,
    lang: 'pine',
    code: `//@version=4
study("Old Pine", overlay=true)
len = input(20, title="Length", type=input.integer)
basis = sma(close, len)
dev = 2 * stdev(close, len)
plot(basis, color=color.orange)
plot(basis + dev, color=color.blue, transp=40)
plot(basis - dev, color=color.blue, transp=40)
`,
    task: 'Run it, then press Convert and see the TMScript version.',
    check: (r, _s, lang) => (lang === 'pine' && r.plots.length >= 3 ? true : 'Run it in the Pine (import) language.'),
  },
];

/** One-page syntax summary (the Learn panel's cheat sheet). */
export const CHEAT_SHEET = `<table class="ide-cheat">
<tr><th></th><th>TMScript (B) / Pine (C)</th><th>JavaScript (A)</th></tr>
<tr><td>Declare</td><td><code>indicator("Name", overlay=true)</code></td><td><code>indicator('Name', { overlay: true })</code></td></tr>
<tr><td>Setting</td><td><code>len = input.int(14, "Length")</code></td><td><code>const len = input.int('Length', 14)</code></td></tr>
<tr><td>Variable</td><td><code>x = close * 2</code> · change: <code>x := 3</code></td><td><code>let x = close * 2</code> · <code>x = 3</code></td></tr>
<tr><td>Keep between bars</td><td><code>var n = 0</code></td><td><code>const s = persist({ n: 0 })</code></td></tr>
<tr><td>History</td><td><code>close[1]</code>, <code>x[5]</code></td><td><code>ref(close, 1)</code>, <code>bar(1).close</code></td></tr>
<tr><td>Logic</td><td><code>and or not</code></td><td><code>&& || !</code></td></tr>
<tr><td>If</td><td><code>if c</code> + indented block, <code>else if</code>, <code>else</code></td><td><code>if (c) { … } else { … }</code></td></tr>
<tr><td>Loop</td><td><code>for i = 0 to 9</code>, <code>while c</code></td><td><code>for (let i = 0; i &lt;= 9; i++)</code></td></tr>
<tr><td>Function</td><td><code>f(a, b) => a + b</code></td><td><code>const f = (a, b) => a + b</code></td></tr>
<tr><td>Tuple</td><td><code>[m, s, h] = ta.macd(close)</code></td><td><code>const [m, s, h] = ta.macd(close)</code></td></tr>
<tr><td>Named args</td><td><code>plot(x, "T", color=color.red)</code></td><td><code>plot(x, 'T', { color: color.red })</code></td></tr>
<tr><td>No value</td><td><code>na</code>, <code>na(x)</code>, <code>nz(x)</code></td><td><code>na</code>, <code>isna(x)</code>, <code>nz(x)</code></td></tr>
<tr><td>Comment</td><td><code>// text</code></td><td><code>// text</code></td></tr>
</table>`;
