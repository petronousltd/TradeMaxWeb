/**
 * Built-in order-flow course. Mount: `new LessonsPanel(document.getElementById('lessonsRoot')!, { openTab, setChartMode })`.
 * Lessons are original, concise summaries; each has a "Try it" action wired through `hooks` and a 3-question
 * quiz with instant feedback. Progress lives in localStorage under "trademax.lessons".
 */

export interface LessonHooks {
  /** Activate a sidebar tab by its id, e.g. 'tapeTab', 'optionsTab', 'backtestTab'. */
  openTab(id: string): void;
  setChartMode?(m: 'footprint' | 'candles'): void;
}

interface Question {
  q: string;
  options: string[];
  answer: number;
  why: string;
}

export interface Lesson {
  id: string;
  title: string;
  /** Trusted static HTML (authored here). */
  body: string;
  tryLabel: string;
  tryIt(h: LessonHooks): void;
  quiz: Question[];
}

interface Progress {
  current?: string;
  /** lesson id → best score (0..3) and completion time. */
  done: Record<string, { score: number; at: number }>;
}

export const LESSONS_KEY = 'trademax.lessons';

const fp = (h: LessonHooks) => h.setChartMode?.('footprint');

export const LESSONS: Lesson[] = [
  {
    id: 'amt',
    title: 'Auction market theory',
    body: `<p>Price moves to <b>advertise</b> for business. When both sides are happy trading at a price the market
      <b>balances</b> and rotates around fair value. When one side becomes urgent, price leaves balance to find the
      other side — an <b>imbalance</b> phase.</p>
      <p>Two questions frame every read: <i>is the market accepting or rejecting this price?</i> (time and volume
      building vs. a quick move away) and <i>who is forced to act?</i> (late or trapped traders must exit, which moves price).</p>`,
    tryLabel: 'Open the chart in candle mode',
    tryIt: (h) => h.setChartMode?.('candles'),
    quiz: [
      { q: 'A market rotating sideways with volume building around one price is…', options: ['in balance', 'trending', 'illiquid'], answer: 0, why: 'Two-sided trade around accepted value = balance.' },
      { q: 'A fast move away from a level with little volume traded usually means the level was…', options: ['accepted', 'rejected', 'irrelevant'], answer: 1, why: 'Price did not stay to do business there — rejection.' },
      { q: 'Why do trapped traders matter?', options: ['They add liquidity', 'They must exit, pushing price the other way', 'They set the open'], answer: 1, why: 'Forced exits are fuel for the move against them.' },
    ],
  },
  {
    id: 'footprint',
    title: 'Reading the footprint',
    body: `<p>A footprint splits each bar into price rows. Left number = volume that <b>hit the bid</b> (aggressive
      sellers), right number = volume that <b>lifted the offer</b> (aggressive buyers). The row with the most volume is the
      bar's <b>POC</b>.</p>
      <p>Read it for <i>where</i> the effort happened inside the bar: heavy selling at the low that does not push price lower
      tells a different story from heavy selling in the middle of a down move.</p>`,
    tryLabel: 'Switch to footprint mode',
    tryIt: fp,
    quiz: [
      { q: 'The right column of a bid×ask footprint shows…', options: ['passive buyers', 'aggressive buyers lifting the offer', 'cancelled orders'], answer: 1, why: 'Ask-side volume = market buys.' },
      { q: 'The POC of a bar is…', options: ['its closing price', 'the price row with the most volume', 'the midpoint of high and low'], answer: 1, why: 'Point of control = highest-volume row.' },
      { q: 'Large selling at the bar low with a bullish close suggests…', options: ['sellers in control', 'sellers absorbed', 'no information'], answer: 1, why: 'Effort without result — the bid soaked it up.' },
    ],
  },
  {
    id: 'delta',
    title: 'Delta & CVD',
    body: `<p><b>Delta</b> = aggressive buy volume − aggressive sell volume (per row, per bar). <b>CVD</b> is the running
      sum of bar deltas.</p>
      <p>Delta measures <i>initiative</i>, not direction: a bar can close up on negative delta when passive buyers absorb
      sellers. The useful signal is <b>divergence</b> — price makes a new high while CVD does not (buyers are no longer
      paying up), or price holds while delta is heavily negative.</p>`,
    tryLabel: 'Open the Tape tab',
    tryIt: (h) => h.openTab('tapeTab'),
    quiz: [
      { q: 'Delta for a bar with 600 lots at the ask and 900 at the bid is…', options: ['+300', '−300', '1500'], answer: 1, why: '600 − 900 = −300.' },
      { q: 'Price makes a higher high, CVD makes a lower high. This is…', options: ['confirmation', 'a bearish divergence', 'an imbalance'], answer: 1, why: 'Less aggressive buying for the new high.' },
      { q: 'Can a bar close green with negative delta?', options: ['No, never', 'Yes — passive buyers absorbed the selling', 'Only on low volume'], answer: 1, why: 'Limit orders can outlast market orders.' },
    ],
  },
  {
    id: 'imbalance',
    title: 'Imbalances & stacked imbalances',
    body: `<p>An <b>imbalance</b> compares diagonally: ask volume at a price vs. bid volume one row <i>below</i> (buy
      side), or bid volume vs. ask one row above (sell side). A ratio of 3–4× (300–400%) is a common threshold.</p>
      <p>Three or more consecutive imbalances on the same side form a <b>stacked imbalance</b> — a zone where one side
      was clearly in control. Unfilled stacks often act as support/resistance on a retest; a stack that gets run through
      is a sign the other side has taken over.</p>`,
    tryLabel: 'Switch to footprint mode',
    tryIt: fp,
    quiz: [
      { q: 'A buy imbalance compares ask volume at price P with…', options: ['bid volume at P', 'bid volume one row below P', 'ask volume at P−1'], answer: 1, why: 'Diagonal comparison: buyers lift the ask above where sellers hit the bid.' },
      { q: 'How many consecutive same-side imbalances form a "stack" (common rule)?', options: ['1', '3+', '10+'], answer: 1, why: 'Three or more is the usual definition.' },
      { q: 'Price returns to a buy-side stack and slices through it. This suggests…', options: ['buyers are still in control', 'control has shifted to sellers', 'nothing'], answer: 1, why: 'Defended zones that fail flag a change in control.' },
    ],
  },
  {
    id: 'absorption',
    title: 'Absorption',
    body: `<p>Absorption is <b>effort without result</b>: lots of aggressive volume hits one side but price barely moves,
      because large passive orders keep refilling.</p>
      <p>On its own it is <b>not</b> a reversal signal — it happens constantly. It becomes tradable when it shows up at a
      location you planned in advance <i>and</i> is followed by a <b>shift of dominance</b> (the absorbing side starts
      lifting/hitting and price progresses).</p>`,
    tryLabel: 'Open the Tape tab',
    tryIt: (h) => h.openTab('tapeTab'),
    quiz: [
      { q: 'Absorption is best described as…', options: ['high effort, little price result', 'low volume, fast move', 'a gap'], answer: 0, why: 'Effort vs. result.' },
      { q: 'Is absorption alone enough to enter?', options: ['Yes', 'No — wait for location and a dominance shift', 'Only on Fridays'], answer: 1, why: 'Confirmation is the shift, not the absorption itself.' },
      { q: 'Heavy selling into a low, then the next bar closes strong with buy imbalances. That second bar is the…', options: ['shift of dominance', 'exhaustion gap', 'value area'], answer: 0, why: 'Buyers take over after sellers fail.' },
    ],
  },
  {
    id: 'profile',
    title: 'Volume profile, value area, HVN/LVN',
    body: `<p>A volume profile stacks volume by price over a period. The <b>POC</b> is the busiest price; the <b>value
      area</b> (VAH–VAL) holds ~70% of the volume around it.</p>
      <p><b>HVNs</b> (high-volume nodes) are accepted prices — price tends to slow and rotate there. <b>LVNs</b> (low-volume
      nodes) were rejected quickly — price tends to move through them fast or reject them again. Above value is
      "premium", below value is "discount".</p>`,
    tryLabel: 'Switch to candles (profiles on the right)',
    tryIt: (h) => h.setChartMode?.('candles'),
    quiz: [
      { q: 'The value area usually contains about…', options: ['30% of volume', '70% of volume', '100% of volume'], answer: 1, why: '~70% (one standard deviation convention).' },
      { q: 'Price approaching an LVN tends to…', options: ['stall and build volume', 'move through quickly or reject', 'always reverse'], answer: 1, why: 'Thin areas offered little two-sided trade.' },
      { q: 'Price trading above VAH is said to be in…', options: ['discount', 'premium', 'balance'], answer: 1, why: 'Above value = premium.' },
    ],
  },
  {
    id: 'vwap',
    title: 'VWAP',
    body: `<p>VWAP is the volume-weighted average price since an anchor (session open, or any bar for an anchored VWAP).
      It is the average price paid, so it shows who is underwater: above VWAP the average buyer is in profit.</p>
      <p>Use it as context, not a signal: trending days hold one side of VWAP, balanced days cross it repeatedly. Its
      standard-deviation bands mark stretched prices. An anchored VWAP from a major swing tells you the average cost of
      everyone who traded since that swing.</p>`,
    tryLabel: 'Open the Strategy tab',
    tryIt: (h) => h.openTab('strategyTab'),
    quiz: [
      { q: 'VWAP stands for…', options: ['Volume-weighted average price', 'Value with average participation', 'Velocity-weighted average price'], answer: 0, why: 'Σ(price×volume)/Σvolume.' },
      { q: 'On a strong trend day price usually…', options: ['crosses VWAP every bar', 'stays on one side of VWAP', 'ignores VWAP entirely'], answer: 1, why: 'One side is in control all day.' },
      { q: 'An anchored VWAP from a swing low shows…', options: ['tomorrow’s high', 'average cost of everyone since that low', 'the POC'], answer: 1, why: 'Same formula, different start point.' },
    ],
  },
  {
    id: 'creamer',
    title: 'The 4-step process',
    body: `<p>A structured way to make order flow selective rather than reactive:</p>
      <ol><li><b>Environment</b> (pre-market): higher-timeframe structure (value up/down/sideways) and the volatility
      regime (positive gamma dampens, negative gamma amplifies).</li>
      <li><b>Location</b> (pre-market): where you are willing to do business — e.g. a deep retracement zone outside value,
      with a clear invalidation level.</li>
      <li><b>Confirmation</b> (live): at that location, the aggressive side fails (absorption), dominance shifts, and a
      retest fails at a better price.</li>
      <li><b>Execution</b>: stop beyond the failed side, targets at value / swing points, trail behind successful aggression,
      and scratch if price can't get back into value.</li></ol>
      <p>Order flow is mostly a <b>filter</b>: most locations never confirm, and that's fine.</p>`,
    tryLabel: 'Open the Options tab (gamma regime)',
    tryIt: (h) => h.openTab('optionsTab'),
    quiz: [
      { q: 'Which steps are done before the open?', options: ['Confirmation and execution', 'Environment and location', 'All four'], answer: 1, why: 'Plan calmly; react only at planned places.' },
      { q: 'Negative gamma mainly implies…', options: ['price will fall', 'volatility tends to be amplified', 'low volume'], answer: 1, why: 'Gamma is about volatility, not direction.' },
      { q: 'Price reaches your zone but sellers keep making progress. You…', options: ['buy anyway — it’s discount', 'stand aside; no confirmation', 'double size'], answer: 1, why: 'Location without confirmation is anticipation.' },
    ],
  },
  {
    id: 'risk',
    title: 'Risk & the A/B/C journal',
    body: `<p>Size every trade from the stop: <i>size = risk per trade ÷ distance to stop</i>. Measure results in
      <b>R</b> (multiples of initial risk), not dollars.</p>
      <p>Grade each session by <b>execution</b>, not P&amp;L: <b>A</b> = followed the plan, <b>B</b> = small slips,
      <b>C</b> = broke rules (chased, anticipated, revenge traded). Consistency comes from removing C sessions. Write
      rules as concrete actions you can check ("stop after 2 consecutive losses"), based on where your own journal shows
      decisions start to degrade.</p>`,
    tryLabel: 'Open the Journal tab',
    tryIt: (h) => h.openTab('journalTab'),
    quiz: [
      { q: 'Risk $100 with a 20-point stop on a $1/point contract →', options: ['5 contracts', '20 contracts', '2 contracts'], answer: 0, why: '100 / (20×1) = 5.' },
      { q: 'A rule-following trade that loses is…', options: ['a C-game trade', 'a good loss (variance)', 'a reason to change the system'], answer: 1, why: 'Grade process, not outcome.' },
      { q: 'Which is a usable rule?', options: ['"Don’t overtrade"', '"Stop after 2 consecutive losses"', '"Trade better"'], answer: 1, why: 'Specific and checkable.' },
    ],
  },
  {
    id: 'backtest',
    title: 'Using the backtester honestly',
    body: `<p>A backtest is a hypothesis test, not a sales pitch. Common traps:</p>
      <ul><li><b>Overfitting</b>: tuning many parameters until the past looks perfect. More knobs = more ways to fit noise.</li>
      <li><b>In-sample only</b>: use <b>walk-forward</b> — optimise on one window, test on the next unseen one, roll forward.
      Judge the out-of-sample results only.</li>
      <li><b>Too few trades</b>: under ~30 trades the stats are mostly luck.</li>
      <li><b>Missing costs</b>: include fees and slippage; order-flow edges are often small.</li></ul>
      <p>Use Monte Carlo to see the range of drawdowns the same trades could have produced in a different order.</p>`,
    tryLabel: 'Open the Backtest tab',
    tryIt: (h) => h.openTab('backtestTab'),
    quiz: [
      { q: 'Walk-forward testing judges a strategy on…', options: ['the optimisation window', 'unseen out-of-sample windows', 'the best month'], answer: 1, why: 'Only unseen data tells you anything.' },
      { q: 'In-sample results are great, out-of-sample results are flat. Likely cause?', options: ['Overfitting', 'Too much data', 'Low fees'], answer: 0, why: 'The parameters fitted noise.' },
      { q: 'Monte Carlo resampling of trades helps estimate…', options: ['the next trade', 'the plausible range of drawdowns', 'the optimal stop'], answer: 1, why: 'Order of trades changes the path, not the edge.' },
    ],
  },
];

interface Store {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
}

export class LessonsPanel {
  private progress: Progress;
  private answers: Array<number | undefined> = [];
  private readonly store?: Store;

  constructor(
    private readonly root: HTMLElement,
    private readonly hooks: LessonHooks,
    store?: Store,
  ) {
    try {
      this.store = store ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    } catch {
      this.store = undefined;
    }
    this.progress = this.loadProgress();
    root.addEventListener('click', (e) => this.onClick(e));
    this.render();
  }

  private loadProgress(): Progress {
    try {
      const raw = JSON.parse(this.store?.getItem(LESSONS_KEY) ?? 'null') as Partial<Progress> | null;
      if (raw && typeof raw === 'object' && raw.done && typeof raw.done === 'object') return { current: typeof raw.current === 'string' ? raw.current : undefined, done: raw.done };
    } catch {
      /* corrupt */
    }
    return { done: {} };
  }

  private saveProgress(): void {
    try {
      this.store?.setItem(LESSONS_KEY, JSON.stringify(this.progress));
    } catch {
      /* storage unavailable */
    }
  }

  private get lesson(): Lesson {
    return LESSONS.find((l) => l.id === this.progress.current) ?? LESSONS[0];
  }

  private onClick(e: Event): void {
    const el = (e.target as HTMLElement).closest<HTMLElement>('[data-ls]');
    if (!el) return;
    const act = el.dataset.ls;
    const idx = LESSONS.indexOf(this.lesson);
    if (act === 'open' && el.dataset.id) this.go(el.dataset.id);
    else if (act === 'prev' && idx > 0) this.go(LESSONS[idx - 1].id);
    else if (act === 'next' && idx < LESSONS.length - 1) this.go(LESSONS[idx + 1].id);
    else if (act === 'try') this.lesson.tryIt(this.hooks);
    else if (act === 'reset') {
      this.progress = { done: {} };
      this.answers = [];
      this.saveProgress();
      this.render();
    } else if (act === 'ans') {
      const qi = Number(el.dataset.q);
      if (this.answers[qi] !== undefined) return;
      this.answers[qi] = Number(el.dataset.o);
      const quiz = this.lesson.quiz;
      if (quiz.every((_, i) => this.answers[i] !== undefined)) {
        const score = quiz.filter((q, i) => this.answers[i] === q.answer).length;
        const prev = this.progress.done[this.lesson.id];
        if (!prev || score >= prev.score) this.progress.done[this.lesson.id] = { score, at: Date.now() };
        this.saveProgress();
      }
      this.render();
    } else if (act === 'retry') {
      this.answers = [];
      this.render();
    }
  }

  private go(id: string): void {
    this.progress.current = id;
    this.answers = [];
    this.saveProgress();
    this.render();
  }

  private render(): void {
    const L = this.lesson;
    const done = this.progress.done;
    const nDone = LESSONS.filter((l) => (done[l.id]?.score ?? 0) === 3).length;
    const idx = LESSONS.indexOf(L);
    const list = LESSONS.map((l, i) => {
      const d = done[l.id];
      const mark = d ? (d.score === 3 ? '<span class="pos">✓</span>' : `<span class="muted">${d.score}/3</span>`) : '<span class="muted">·</span>';
      const style = l.id === L.id ? 'font-weight:bold' : '';
      return `<div data-ls="open" data-id="${l.id}" style="cursor:pointer;${style}">${mark} ${i + 1}. ${l.title}</div>`;
    }).join('');
    const quiz = L.quiz
      .map((q, qi) => {
        const a = this.answers[qi];
        const opts = q.options
          .map((o, oi) => {
            let cls = '';
            if (a !== undefined) cls = oi === q.answer ? 'pos' : oi === a ? 'neg' : 'muted';
            return `<button data-ls="ans" data-q="${qi}" data-o="${oi}" class="${cls}"${a !== undefined ? ' disabled' : ''}>${o}</button>`;
          })
          .join('');
        const fb = a === undefined ? '' : `<div class="${a === q.answer ? 'pos' : 'neg'}">${a === q.answer ? 'Correct.' : 'Not quite.'} <span class="muted">${q.why}</span></div>`;
        return `<div style="margin:6px 0"><div>${qi + 1}. ${q.q}</div><div class="btnrow">${opts}</div>${fb}</div>`;
      })
      .join('');
    const finished = L.quiz.every((_, i) => this.answers[i] !== undefined);
    const score = L.quiz.filter((q, i) => this.answers[i] === q.answer).length;
    this.root.innerHTML = `<div class="crowd">
      <div class="muted">${nDone}/${LESSONS.length} lessons mastered (3/3)</div>
      <div style="margin:6px 0">${list}</div>
      <h4 style="margin:8px 0 4px">${idx + 1}. ${L.title}</h4>
      <div>${L.body}</div>
      <div class="btnrow"><button data-ls="try">Try it: ${L.tryLabel}</button></div>
      <h4 style="margin:8px 0 4px">Quiz</h4>${quiz}
      ${finished ? `<div><b>Score ${score}/3</b> <button data-ls="retry">Retry</button></div>` : ''}
      <div class="btnrow"><button data-ls="prev"${idx === 0 ? ' disabled' : ''}>◀ Prev</button><button data-ls="next"${idx === LESSONS.length - 1 ? ' disabled' : ''}>Next ▶</button>
      <button data-ls="reset">Reset progress</button></div>
      <div class="muted">Education only — not financial advice.</div></div>`;
  }
}
