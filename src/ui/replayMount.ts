import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import type { ChartView } from './chart';
import { barIndexAtTs, IntrabarPlan, isReplayView, partialBar, planIntrabar, rawFp, ReplayAccount, REPLAY_SPEEDS, REPLAY_UPDATES, replayView, revealedBars, stepCount } from '../replay/replayCore';
import { barAfter } from '../core/timeframes';

/**
 * Bar replay, TradingView style:
 *  - Select bar: a blue line follows the mouse and everything to its right is shaded as "the future"; click to start.
 *  - Jump to: a date, the first available bar, a random bar, or back to where this replay started.
 *  - Play / pause, step forward / back, speed 0.1×–10× (updates per second) and "Update every": whole bars, ½, ¼,
 *    1/10 of a bar or tick by tick — the forming bar builds up (price path, volume, delta, footprint cells) instead
 *    of appearing whole.
 *  - Scrubber to drag through history, the replay date/time, and practice trading (buy / sell / flatten at the
 *    replay price with position line, open and closed P&L) that never touches a broker.
 *  - A timeframe change keeps the replay date; another symbol ends the replay.
 *  - Shortcuts: Shift+→ step forward, Shift+← step back, Shift+↓ play / pause, Esc stops selecting.
 */
export interface ReplayHandle {
  exit(): void;
  dispose(): void;
}

interface Prefs {
  speed: number;
  perBar: number;
  qty: number;
  x?: number;
  y?: number;
}
const KEY = 'trademax.replay.v1';
function loadPrefs(): Prefs {
  const d: Prefs = { speed: 1, perBar: 1, qty: 1 };
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Prefs> | null;
    if (!v) return d;
    return {
      speed: REPLAY_SPEEDS.some(([s]) => s === v.speed) ? v.speed! : d.speed,
      perBar: REPLAY_UPDATES.some(([s]) => s === v.perBar) ? v.perBar! : d.perBar,
      qty: typeof v.qty === 'number' && v.qty > 0 ? v.qty : d.qty,
      x: typeof v.x === 'number' ? v.x : undefined,
      y: typeof v.y === 'number' ? v.y : undefined,
    };
  } catch {
    return d;
  }
}

const CSS = `
.rpl{position:absolute;z-index:6;display:flex;flex-direction:column;gap:4px;background:rgba(14,21,32,.95);border:1px solid #2a3446;
  border-radius:8px;padding:5px 8px;font:12px 'Segoe UI',system-ui,sans-serif;color:#f1e6d6;box-shadow:0 6px 24px rgba(0,0,0,.45);user-select:none}
.rpl[hidden]{display:none}
.rpl-row{display:flex;gap:4px;align-items:center;white-space:nowrap}
.rpl button{background:#1b2433;border:1px solid #2f3b50;color:#f1e6d6;border-radius:5px;min-width:26px;height:24px;padding:0 6px;cursor:pointer;font:inherit}
.rpl button:hover{background:#26324a}.rpl button.on{background:#1e4f8a;border-color:#42a5f5}
.rpl button.buy{background:#1c5b3a;border-color:#2e8b57}.rpl button.sell{background:#6b2430;border-color:#b23b4b}
.rpl select,.rpl input[type=number]{background:#111824;border:1px solid #2f3b50;color:#f1e6d6;border-radius:5px;height:24px;font:inherit}
.rpl-grip{cursor:move;color:#42a5f5;font-weight:700;letter-spacing:.5px;padding-right:4px}
.rpl-when{min-width:150px;text-align:center;color:#cfd8e6;font-variant-numeric:tabular-nums}
.rpl-scrub{width:100%;accent-color:#42a5f5;margin:0}
.rpl-pos{min-width:220px;font-variant-numeric:tabular-nums;color:#cfd8e6}
.rpl-pos .up{color:#4caf50}.rpl-pos .dn{color:#ef5350}
.rpl-msg{color:#ffb74d;font-size:11px}
.rpl-menu{position:fixed;z-index:3000;background:#111824;border:1px solid #2f3b50;border-radius:8px;padding:6px;display:flex;flex-direction:column;gap:4px;
  font:12px 'Segoe UI',system-ui,sans-serif;color:#f1e6d6;box-shadow:0 8px 28px rgba(0,0,0,.5);min-width:220px}
.rpl-menu button{background:none;border:0;color:inherit;text-align:left;padding:6px 8px;border-radius:5px;cursor:pointer;font:inherit}
.rpl-menu button:hover{background:#1e2a3d}
.rpl-menu .rpl-date{display:flex;gap:4px;padding:4px}
.rpl-menu input{background:#0b1018;border:1px solid #2f3b50;color:#f1e6d6;border-radius:5px;height:26px;font:inherit;flex:1}
`;

const END_MSG = 'Reached the latest bar — press ⇥ Real-time to go live, or ⏮ to step back.';

export function mountReplay(o: { app: OrderflowApp; chart: ChartView; startBtn: HTMLElement; jumpBtn?: HTMLElement | null; exitBtn: HTMLElement }): ReplayHandle {
  const { app, chart } = o;
  const prefs = loadPrefs();
  const savePrefs = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(prefs));
    } catch {
      /* storage full / blocked */
    }
  };
  if (!document.getElementById('rpl-style')) {
    const s = document.createElement('style');
    s.id = 'rpl-style';
    s.textContent = CSS;
    document.head.append(s);
  }
  const dirty = () => {
    app.dirty = true;
  };
  /** The real bars (replay navigates them; what the app shows is the replay view below). */
  const bars = (): FootprintBar[] => rawFp(app.fp)?.bars ?? [];

  // ── Replay view: every indicator replays, not just the candles ──
  // While replay runs, app.fp is a view of the real bar store that shows only the replayed bars (the forming bar as
  // far as it has formed). Everything that reads app.fp.bars — chart, indicators, overlays, derived VWAP / CVD /
  // profiles, strategy panels — therefore sees the replay; live trades keep building the real store underneath.
  let viewCache: { src: FootprintBar[]; len: number; first?: FootprintBar; idx?: number; partial?: FootprintBar; out: FootprintBar[] } | undefined;
  const viewOf = (real: FootprintBar[]): FootprintBar[] => {
    const idx = chart.replayIndex;
    const partial = chart.replayPartial;
    const c = viewCache;
    if (c && c.src === real && c.len === real.length && c.first === real[0] && c.idx === idx && c.partial === partial) return c.out;
    const out = revealedBars(real, idx, partial);
    viewCache = { src: real, len: real.length, first: real[0], idx, partial, out };
    return out;
  };
  /** Puts the view in place (again after a reconnect / history load replaced the store). */
  const installView = () => {
    if (app.fp && !isReplayView(app.fp)) {
      app.fp = replayView(app.fp, viewOf);
      app.dirty = true;
    }
  };
  const removeView = () => {
    if (app.fp && isReplayView(app.fp)) app.fp = rawFp(app.fp);
    viewCache = undefined;
  };
  const rowSize = () => app.grid?.rowSize ?? 0;

  // ── Control bar ──
  const host = (document.getElementById('chart') as HTMLCanvasElement).parentElement!;
  const bar = document.createElement('div');
  bar.className = 'rpl';
  bar.hidden = true;
  bar.innerHTML = `
    <div class="rpl-row">
      <span class="rpl-grip" title="Drag to move">⠿ REPLAY</span>
      <button data-r="select" title="Select bar: pick a new starting bar on the chart">⌖</button>
      <button data-r="jump" title="Jump to a date, the first bar or a random bar">📅</button>
      <button data-r="back" title="Step back (Shift+←)">⏮</button>
      <button data-r="play" title="Play / pause (Shift+↓)">▶</button>
      <button data-r="fwd" title="Step forward (Shift+→)">⏭</button>
      <select data-r="speed" title="Replay speed (updates per second)">${REPLAY_SPEEDS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>
      <select data-r="per" title="Update every: how the bar forms during replay">${REPLAY_UPDATES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>
      <span class="rpl-when" data-r="when"></span>
      <button data-r="live" title="Jump to real-time (ends the replay)">⇥ Real-time</button>
      <button data-r="exit" title="Exit replay">✕</button>
    </div>
    <input class="rpl-scrub" data-r="scrub" type="range" min="0" max="0" value="0" title="Drag through history" />
    <div class="rpl-row">
      <span style="color:#8d96aa">Practice</span>
      <input data-r="qty" type="number" min="0" step="any" style="width:58px" title="Quantity" />
      <button class="buy" data-r="buy" title="Buy at the replay price">Buy</button>
      <button class="sell" data-r="sell" title="Sell at the replay price">Sell</button>
      <button data-r="flat" title="Close the position">Flatten</button>
      <span class="rpl-pos" data-r="pos"></span>
      <button data-r="reset" title="Reset the practice account">⟲</button>
    </div>
    <div class="rpl-msg" data-r="msg" hidden></div>`;
  host.appendChild(bar);
  const rq = <T extends HTMLElement>(r: string) => bar.querySelector<T>(`[data-r="${r}"]`)!;
  const speedSel = rq<HTMLSelectElement>('speed');
  const perSel = rq<HTMLSelectElement>('per');
  const qtyIn = rq<HTMLInputElement>('qty');
  const scrub = rq<HTMLInputElement>('scrub');
  speedSel.value = String(prefs.speed);
  perSel.value = String(prefs.perBar);
  qtyIn.value = String(prefs.qty);

  const place = () => {
    const w = host.clientWidth;
    const h = host.clientHeight;
    const bw = bar.offsetWidth || 640;
    const bh = bar.offsetHeight || 90;
    const x = prefs.x ?? (w - bw) / 2;
    const y = prefs.y ?? h - bh - 34;
    bar.style.left = `${Math.max(0, Math.min(w - bw, x))}px`;
    bar.style.top = `${Math.max(0, Math.min(h - bh, y))}px`;
  };
  // Drag by the grip.
  bar.querySelector<HTMLElement>('.rpl-grip')!.addEventListener('pointerdown', (e) => {
    const sx = e.clientX - bar.offsetLeft;
    const sy = e.clientY - bar.offsetTop;
    const move = (ev: PointerEvent) => {
      prefs.x = ev.clientX - sx;
      prefs.y = ev.clientY - sy;
      place();
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      savePrefs();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });

  // ── State ──
  let active = false;
  /** Start time of the bar being replayed (indices shift when old bars drop off the ring buffer; times do not). */
  let ts = 0;
  /** Reveal step inside that bar, 1-based. */
  let sub = 1;
  let startTs = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let feedKey = '';
  let planCache: { bar: FootprintBar; vol: number; rowSize: number; plan: IntrabarPlan } | undefined;
  const account = new ReplayAccount();
  const feedId = () => `${app.feed?.name ?? ''}|${app.feed?.symbol ?? ''}`;

  const planFor = (b: FootprintBar): IntrabarPlan => {
    const rs = rowSize();
    if (planCache && planCache.bar === b && planCache.vol === b.volume && planCache.rowSize === rs) return planCache.plan;
    const plan = planIntrabar(b, rs);
    planCache = { bar: b, vol: b.volume, rowSize: rs, plan };
    return plan;
  };
  const totalSteps = (b: FootprintBar | undefined) => (!b || prefs.perBar === 1 || !(rowSize() > 0) ? 1 : stepCount(planFor(b), prefs.perBar));
  const index = () => Math.max(0, barIndexAtTs(bars(), ts));
  const price = () => chart.replayPartial?.close ?? bars()[index()]?.close ?? NaN;

  const fmtWhen = (t: number) => {
    try {
      return new Intl.DateTimeFormat(undefined, {
        timeZone: chart.displayTz || undefined,
        year: 'numeric',
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: app.cfg.timeframeMs < 60_000 ? '2-digit' : undefined,
      }).format(t);
    } catch {
      return new Date(t).toLocaleString();
    }
  };
  const money = (v: number) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
  const showMsg = (t: string) => {
    const m = rq('msg');
    m.textContent = t;
    m.hidden = !t;
  };

  const renderUi = () => {
    const all = bars();
    const i = index();
    const b = all[i];
    const total = totalSteps(b);
    rq('play').textContent = timer ? '⏸' : '▶';
    rq('play').classList.toggle('on', !!timer);
    rq('when').textContent = b ? `${fmtWhen(b.start)}${total > 1 ? `  ·  ${Math.round((100 * Math.min(sub, total)) / total)}%` : ''}` : '';
    scrub.max = String(Math.max(0, all.length - 1));
    if (document.activeElement !== scrub) scrub.value = String(i);
    const px = price();
    const pv = app.cfg.risk?.pointValue;
    account.pointValue = typeof pv === 'number' && pv > 0 ? pv : 1;
    const u = account.unrealized(px);
    const cls = (v: number) => (v > 0 ? 'up' : v < 0 ? 'dn' : '');
    const fmtPx = (p: number) => (Number.isFinite(p) ? p.toLocaleString(undefined, { maximumFractionDigits: 8 }) : '—');
    rq('pos').innerHTML =
      (account.qty === 0 ? 'Flat' : `${account.qty > 0 ? 'Long' : 'Short'} ${Math.abs(account.qty)} @ ${fmtPx(account.avg)} · open <span class="${cls(u)}">${money(u)}</span>`) +
      ` · closed <span class="${cls(account.realized)}">${money(account.realized)}</span>` +
      (account.wins + account.losses ? ` · ${account.wins}W/${account.losses}L` : '');
    chart.replayLines =
      active && account.qty !== 0
        ? [{ price: account.avg, color: account.qty > 0 ? '#2e8b57' : '#b23b4b', label: `${account.qty > 0 ? 'LONG' : 'SHORT'} ${Math.abs(account.qty)}  ${money(u)}` }]
        : [];
  };

  /** Puts the chart at (ts, sub): only bars up to the replay bar, that one as far as it has formed. */
  const apply = (follow = true) => {
    const all = bars();
    if (!all.length) return;
    const i = index();
    const b = all[i];
    const total = totalSteps(b);
    sub = Math.max(1, Math.min(sub, total));
    chart.replayIndex = i;
    chart.replayPartial = total > 1 && sub < total ? partialBar(planFor(b), sub, total) : undefined;
    installView();
    if (follow) chart.offset = 0;
    renderUi();
    dirty();
  };

  const pause = () => {
    clearInterval(timer);
    timer = undefined;
    renderUi();
  };
  const atEnd = () => {
    const all = bars();
    const i = index();
    return i >= all.length - 1 && sub >= totalSteps(all[i]);
  };
  const forward = (): boolean => {
    const all = bars();
    if (!all.length) return false;
    const i = index();
    if (sub < totalSteps(all[i])) sub++;
    else if (i + 1 < all.length) {
      ts = all[i + 1].start;
      sub = 1;
    } else {
      pause();
      showMsg(END_MSG);
      return false;
    }
    showMsg('');
    apply();
    return true;
  };
  const back = () => {
    const all = bars();
    if (!all.length) return;
    const i = index();
    // Mid-bar: one formation step back; at a finished bar: the previous whole bar.
    if (sub > 1 && sub < totalSteps(all[i])) sub--;
    else if (i > 0) {
      ts = all[i - 1].start;
      sub = totalSteps(all[i - 1]);
    }
    showMsg('');
    apply();
  };
  const play = () => {
    if (timer) return pause();
    if (!active) return;
    if (atEnd()) return showMsg(END_MSG);
    showMsg('');
    // Paced by the clock, not by timer ticks: a busy moment (history loading, heavy indicators) delays a tick, and
    // the next one catches up, so 10× really is 10 updates a second.
    let due = performance.now();
    const every = 1000 / prefs.speed;
    timer = setInterval(() => {
      const now = performance.now();
      let n = 0;
      while (due <= now && n < 50) {
        due += every;
        n++;
        if (!forward()) return pause();
      }
      if (now - due > 2000) due = now; // after a long stall (sleep, minimised) do not race to catch up
    }, Math.min(100, every));
    renderUi();
  };

  /** Starts (or moves) the replay at the bar containing `t`, shown as a finished bar like TradingView. */
  const begin = (t: number) => {
    const all = bars();
    if (!all.length) return;
    pause();
    const i = Math.max(0, barIndexAtTs(all, t));
    if (!active) {
      startTs = all[i].start;
      account.reset();
    }
    active = true;
    feedKey = feedId();
    ts = all[i].start;
    sub = totalSteps(all[i]);
    bar.hidden = false;
    showMsg('');
    place();
    apply();
  };

  const exit = () => {
    pause();
    chart.pickHandler = undefined;
    const was = active;
    active = false;
    chart.replayIndex = undefined;
    chart.replayPartial = undefined;
    chart.replayLines = [];
    removeView();
    bar.hidden = true;
    closeMenu();
    if (was) chart.offset = 0;
    dirty();
  };

  const selectBar = () => {
    if (!bars().length) return alert('Start a feed first — replay runs over the loaded bars.');
    pause();
    // While choosing, show the whole history so any bar can be picked.
    chart.replayIndex = undefined;
    chart.replayPartial = undefined;
    removeView();
    chart.pickHandler = (t) => begin(t);
    dirty();
  };

  // ── Jump-to menu ──
  let menu: HTMLDivElement | undefined;
  const outside = (e: Event) => {
    if (menu && !menu.contains(e.target as Node)) closeMenu();
  };
  function closeMenu() {
    menu?.remove();
    menu = undefined;
    window.removeEventListener('pointerdown', outside, true);
  }
  const openMenu = (anchor: HTMLElement) => {
    if (menu) return closeMenu();
    const all = bars();
    if (!all.length) return alert('Start a feed first — replay runs over the loaded bars.');
    menu = document.createElement('div');
    menu.className = 'rpl-menu';
    const toLocalInput = (t: number) => new Date(t - new Date(t).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    menu.innerHTML = `
      <div class="rpl-date"><input type="datetime-local" data-m="date" value="${toLocalInput(active ? ts : all[Math.max(0, all.length - 50)].start)}" min="${toLocalInput(all[0].start)}" /><button data-m="go">Go</button></div>
      <button data-m="first">⇤ First available bar <span style="color:#8d96aa">${fmtWhen(all[0].start)}</span></button>
      <button data-m="random">🎲 Random bar</button>
      ${active ? `<button data-m="start">↺ Back to where this replay started</button>` : ''}
      <button data-m="select">⌖ Select bar on the chart…</button>`;
    document.body.append(menu);
    const r = anchor.getBoundingClientRect();
    menu.style.left = `${Math.max(4, Math.min(window.innerWidth - menu.offsetWidth - 4, r.left))}px`;
    const below = r.bottom + 4;
    menu.style.top = `${below + menu.offsetHeight > window.innerHeight ? Math.max(4, r.top - menu.offsetHeight - 4) : below}px`;
    const m = <T extends HTMLElement>(k: string) => menu!.querySelector<T>(`[data-m="${k}"]`);
    const go = (fn: () => void) => () => {
      closeMenu();
      fn();
    };
    const dateIn = m<HTMLInputElement>('date')!;
    m('go')!.addEventListener(
      'click',
      go(() => {
        const t = dateIn.value ? new Date(dateIn.value).getTime() : NaN;
        if (Number.isFinite(t)) begin(t);
      }),
    );
    dateIn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') m('go')!.click();
    });
    m('first')!.addEventListener('click', go(() => begin(bars()[0].start)));
    m('random')!.addEventListener(
      'click',
      go(() => {
        const n = bars().length;
        // Not too close to either end, so there is history behind and bars ahead to replay.
        const i = Math.floor(n * 0.1 + Math.random() * Math.max(1, n * 0.8));
        begin(bars()[Math.min(n - 1, i)].start);
      }),
    );
    m('start')?.addEventListener('click', go(() => begin(startTs)));
    m('select')!.addEventListener('click', go(selectBar));
    setTimeout(() => window.addEventListener('pointerdown', outside, true));
  };

  // ── Wiring ──
  o.startBtn.addEventListener('click', selectBar);
  o.jumpBtn?.addEventListener('click', () => openMenu(o.jumpBtn!));
  o.exitBtn.addEventListener('click', exit);
  rq('select').addEventListener('click', selectBar);
  rq('jump').addEventListener('click', () => openMenu(rq('jump')));
  rq('back').addEventListener('click', () => {
    pause();
    back();
  });
  rq('fwd').addEventListener('click', () => {
    pause();
    forward();
  });
  rq('play').addEventListener('click', play);
  rq('live').addEventListener('click', exit);
  rq('exit').addEventListener('click', exit);
  speedSel.addEventListener('change', () => {
    prefs.speed = Number(speedSel.value);
    savePrefs();
    if (timer) {
      pause();
      play();
    }
  });
  perSel.addEventListener('change', () => {
    const b = bars()[index()];
    const before = totalSteps(b);
    const frac = before > 1 ? sub / before : 1;
    prefs.perBar = Number(perSel.value);
    savePrefs();
    // Keep the same point of the bar (a finished bar stays finished).
    if (b) sub = Math.max(1, Math.round(frac * totalSteps(b)));
    if (active) apply();
  });
  scrub.addEventListener('input', () => {
    const all = bars();
    const i = Math.max(0, Math.min(all.length - 1, Number(scrub.value)));
    if (!all[i]) return;
    pause();
    ts = all[i].start;
    sub = totalSteps(all[i]);
    showMsg('');
    apply();
  });
  qtyIn.addEventListener('change', () => {
    const v = Number(qtyIn.value);
    if (v > 0) {
      prefs.qty = v;
      savePrefs();
    } else qtyIn.value = String(prefs.qty);
  });
  const replayTime = () => {
    const b = bars()[index()];
    return !b ? Date.now() : chart.replayPartial ? b.start : barAfter(b.start, app.cfg.timeframeMs) - 1;
  };
  const trade = (side: 'buy' | 'sell') => {
    if (!active) return;
    account.order(side, prefs.qty, price(), replayTime());
    renderUi();
    dirty();
  };
  rq('buy').addEventListener('click', () => trade('buy'));
  rq('sell').addEventListener('click', () => trade('sell'));
  rq('flat').addEventListener('click', () => {
    account.flatten(price(), replayTime());
    renderUi();
    dirty();
  });
  rq('reset').addEventListener('click', () => {
    account.reset();
    renderUi();
    dirty();
  });

  const onKey = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement | null;
    if (t && t !== scrub && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (e.key === 'Escape' && chart.pickHandler) {
      chart.pickHandler = undefined;
      if (active) apply(false);
      dirty();
      return;
    }
    if (!active || !e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      pause();
      forward();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      pause();
      back();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      play();
    }
  };
  window.addEventListener('keydown', onKey);
  const onResize = () => {
    if (!bar.hidden) place();
  };
  window.addEventListener('resize', onResize);

  // Keeps the replay in place while the app works underneath: a timeframe change or reconnect reloads the bars
  // (the replay date is kept and re-found in the new bars), live bars keep arriving, old bars drop off.
  const sync = setInterval(() => {
    if (!active || chart.pickHandler) return;
    if (feedId() !== feedKey) return exit(); // another symbol / feed: replay ends, like a fresh chart
    if (!bars().length) return;
    // A reconnect / history load replaced the bar store: the indicators go back to the replay view at once.
    installView();
    if (chart.replayIndex !== index()) apply(false);
    else renderUi();
  }, 150);

  return {
    exit,
    dispose() {
      exit();
      clearInterval(sync);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
      bar.remove();
    },
  };
}
