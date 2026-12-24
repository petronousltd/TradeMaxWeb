/**
 * CDX Mage on the chart — Indicators & Strategies → ICT / SMC → CDX Mage. Draws src/indicators/cdxMage.ts (the user's
 * Pine script "Session Range Toolkit"): the opening-range box of Asia, London and New York, range levels and fixed
 * targets after a break, ▲ ▼ range breaks, ◆ rotation breaks, ● three drives, the status and counts tables.
 * Alerts go to the Signals & Trades log when a live bar closes. Closed bars only; it marks levels, it does not trade.
 *
 * Usage (main.ts): mountCdxMage({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { MAGE_DEFAULTS, MAGE_NAME, MAGE_SESSIONS, type MageBar, type MageEvent, type MageEventKind, type MageId, mageLive, type MageParams, type MageResult, parseMageSession, runCdxMage } from '../indicators/cdxMage';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { panelPos } from './panelDrag';
import { checklistTop } from './perfPanel';

const KEY = 'trademax.cdxMage.v1';
const WIN = 'cdx-mage';
type AlertKey = 'aBreak' | 'aRotation' | 'aExtreme' | 'aDrive';
export interface MageUi extends Record<AlertKey, boolean> {
  enabled: boolean;
  p: MageParams;
  colors: Record<MageId, string>;
  status: boolean;
  counts: boolean;
}
const defaults = (): MageUi => ({
  enabled: false,
  p: structuredClone(MAGE_DEFAULTS),
  colors: { asia: '#9c27b0', london: '#2962ff', ny: '#ff9800' },
  status: true,
  counts: true,
  aBreak: true,
  aRotation: true,
  aExtreme: false,
  aDrive: true,
});
const UP = '#00897b', DOWN = '#f23645', ROT = '#fdd835', GRAY = '#787b86';
const ALERT_OF: Record<MageEventKind, AlertKey> = { up: 'aBreak', down: 'aBreak', rotation: 'aRotation', extreme: 'aExtreme', sellDrive: 'aDrive', buyDrive: 'aDrive' };

/** Saved settings; anything damaged falls back to the script's default. */
export function loadMageUi(raw: string | null): MageUi {
  const S = defaults();
  let v: Partial<MageUi> | null = null;
  try {
    v = JSON.parse(raw ?? '{}') as Partial<MageUi> | null;
  } catch {
    /* corrupt storage */
  }
  if (!v || typeof v !== 'object') return S;
  for (const k of ['enabled', 'status', 'counts', 'aBreak', 'aRotation', 'aExtreme', 'aDrive'] as const) if (typeof v[k] === 'boolean') S[k] = v[k];
  if (typeof v.p?.drives === 'boolean') S.p.drives = v.p.drives;
  if (Number.isFinite(v.p?.pivLen)) S.p.pivLen = Math.max(1, Math.min(50, Math.round(v.p!.pivLen)));
  for (const id of MAGE_SESSIONS) {
    const s = v.p?.[id];
    if (typeof s?.on === 'boolean') S.p[id].on = s.on;
    for (const k of ['range', 'window'] as const) if (typeof s?.[k] === 'string' && parseMageSession(s[k])) S.p[id][k] = s[k];
    const c = v.colors?.[id];
    if (typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c)) S.colors[id] = c;
  }
  return S;
}

export function mageAlertText(e: MageEvent, sym: string, price: string): string {
  const name = e.id ? MAGE_NAME[e.id] : '';
  const what =
    e.kind === 'up' || e.kind === 'down' ? `${name} range break ${e.kind === 'up' ? 'up' : 'down'}`
    : e.kind === 'rotation' ? `${name} rotation break ${e.dir === 1 ? 'up' : 'down'}`
    : e.kind === 'extreme' ? `${name} new ${e.dir === 1 ? 'high' : 'low'} since the break`
    : `Three drive ${e.kind === 'sellDrive' ? 'sell' : 'buy'} side`;
  return `CDX Mage · ${what} · ${sym} · close ${price}`;
}

export function mountCdxMage(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(KEY);
  } catch {
    /* storage unavailable */
  }
  let S = loadMageUi(stored);
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const toBar = (b: FootprintBar): MageBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close });
  const tfMs = () => app.cfg.timeframeMs || 60_000;
  let fmtP = (v: number) => (Math.abs(v) >= 1000 ? v.toFixed(2) : String(Number(v.toPrecision(6))));

  // ── Engine run: once per closed bar or settings change ──
  let cache: { key: string; market: string; bars: MageBar[]; res: MageResult } | undefined;
  let alertedT = 0;
  const state = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    const n = all.length - 1;
    if (n < 1) return undefined;
    const last = all[n - 1];
    const market = `${app.feed?.feedKind ?? ''}|${app.feed?.symbol ?? ''}|${tfMs()}`;
    const key = `${JSON.stringify(S.p)}|${market}|${n}|${all[0].start}|${last.start}|${last.close}`;
    if (cache?.key !== key) {
      const bars = all.slice(0, n).map(toBar);
      const prev = cache;
      cache = { key, market, bars, res: runCdxMage(bars, S.p, tfMs()) };
      if (prev?.market === market && last.start > prev.bars[prev.bars.length - 1].t) fireAlerts();
    }
    return cache;
  };
  const fireAlerts = () => {
    const { bars, res } = cache!;
    const li = bars.length - 1;
    if (bars[li].t <= alertedT || app.replaying || app.status.state !== 'live') return;
    alertedT = bars[li].t;
    for (const e of res.events.slice(-12))
      if (e.i === li && S[ALERT_OF[e.kind]]) app.pushEvent({ ts: Date.now(), level: 'signal', text: mageAlertText(e, app.feed?.symbol ?? '', fmtP(bars[li].c)) });
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cs = state();
    if (cs) draw(g, tr, cs.bars, cs.res);
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, bars: MageBar[], res: MageResult) => {
    const all = app.fp!.bars as FootprintBar[];
    const tf = tfMs();
    const live = mageLive(res, toBar(all[all.length - 1]), S.p, tf);
    const top = tr.priceTop ?? 0;
    const xR = tr.plotRight;
    const bw = tr.barW ?? 8;
    // A time after the newest bar has no bar of its own: one bar width past it.
    const X = (t: number) => tr.tsToX(t - tf) + bw;
    const Y = (p: number) => tr.pToY(p);
    const v0 = all[Math.max(0, Math.floor(tr.first))]?.start ?? 0;
    const v1 = (all[Math.min(all.length - 1, Math.ceil(tr.last))]?.start ?? Infinity) + tf;
    g.save();
    g.beginPath();
    g.rect(0, top, xR, tr.priceBottom - top);
    g.clip();
    g.lineWidth = 1;
    for (const b of live.boxes) {
      if (b.t1 < v0 || b.t0 > v1) continue;
      const x0 = tr.tsToX(b.t0), y0 = Y(b.hi), w = X(b.t1) - x0, h = Y(b.lo) - y0;
      g.fillStyle = `${S.colors[b.id]}1f`;
      g.fillRect(x0, y0, w, h);
      g.strokeStyle = S.colors[b.id];
      g.strokeRect(x0 + 0.5, y0 + 0.5, w, h);
    }
    for (const L of res.levels) {
      const t1 = live.levelEnd.get(L) ?? L.t1;
      if (t1 < v0 || L.t0 > v1) continue;
      const y = Math.round(Y(L.p)) + 0.5;
      g.strokeStyle = L.kind === 'target' ? S.colors[L.id] : GRAY;
      g.setLineDash(L.kind === 'target' ? [] : L.kind === 'mid' ? [6, 4] : [2, 3]);
      g.beginPath();
      g.moveTo(tr.tsToX(L.t0), y);
      g.lineTo(X(t1), y);
      g.stroke();
    }
    g.setLineDash([]);
    for (const e of res.events) {
      if (e.kind === 'extreme') continue;
      const b = bars[e.at];
      if (b.t < v0 || b.t > v1) continue;
      const x = tr.tsToX(b.t) + bw / 2;
      const below = e.kind === 'up' || e.kind === 'buyDrive';
      const small = e.kind === 'sellDrive' || e.kind === 'buyDrive';
      const s = small ? 3 : 5;
      // Drives sit further out, so one on a break candle does not cover its triangle.
      const y = below ? Y(b.l) + (small ? 20 : 9) : Y(b.h) - (small ? 20 : 9);
      g.fillStyle = e.kind === 'rotation' ? ROT : below ? UP : DOWN;
      g.beginPath();
      if (small) g.arc(x, y, s, 0, Math.PI * 2);
      else if (e.kind === 'rotation') {
        g.moveTo(x, y - s);
        g.lineTo(x + s, y);
        g.lineTo(x, y + s);
        g.lineTo(x - s, y);
      } else {
        const d = below ? 1 : -1;
        g.moveTo(x, y - d * s);
        g.lineTo(x + s, y + d * s);
        g.lineTo(x - s, y + d * s);
      }
      g.closePath();
      g.fill();
    }
    g.restore();

    const row = (id: MageId, cells: string[]): Array<[string, string]> => cells.map((t, k) => [t, k ? '#ffffff' : S.colors[id]]);
    const head = (cells: string[]): Array<[string, string]> => cells.map((t) => [t, '#b8bcc8']);
    const px = (on: boolean, v: number) => (on && Number.isFinite(v) ? fmtP(v) : '');
    if (S.status)
      table(g, tr, 'status', [
        head(['CDX Mage', 'Break', 'High', 'Low']),
        ...MAGE_SESSIONS.map((id) => {
          const s = live.sessions[id];
          return row(id, [MAGE_NAME[id], !s.on ? 'Off' : s.dir === 1 ? 'Up' : s.dir === -1 ? 'Down' : 'Waiting', px(s.on, s.hi), px(s.on, s.lo)]);
        }),
      ]);
    if (S.counts)
      table(g, tr, 'counts', [
        head(['Counts', 'Breaks', 'Rotations', 'Drives']),
        ...MAGE_SESSIONS.map((id) => {
          const s = live.sessions[id];
          return row(id, [MAGE_NAME[id], ...[s.breaks, s.rotations, s.drives].map((n) => (s.on ? String(n) : ''))]);
        }),
      ]);
  };
  const table = (g: CanvasRenderingContext2D, tr: ChartTransform, id: 'status' | 'counts', rows: Array<Array<[string, string]>>) => {
    g.save();
    g.font = '600 11px system-ui, sans-serif';
    const cw = rows[0].map((_, k) => Math.max(...rows.map((r) => g.measureText(r[k][0]).width)) + 14);
    const w = cw.reduce((a, x) => a + x, 0);
    const h = rows.length * 17 + 4;
    const top = tr.priceTop ?? 0;
    const { x, y } = panelPos(`cdxMage:${id}`, tr.plotRight - w - 8, id === 'status' ? checklistTop(g.canvas, top, h) : tr.priceBottom - h - 8, w, h);
    g.fillStyle = 'rgba(0,0,0,0.8)';
    g.fillRect(x, y, w, h);
    g.strokeStyle = 'rgba(138,143,156,0.35)';
    g.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    g.textBaseline = 'middle';
    g.textAlign = 'left';
    rows.forEach((r, ri) => {
      let cx = x + 7;
      r.forEach(([t, c], k) => {
        g.fillStyle = c;
        g.fillText(t, cx, y + 2 + ri * 17 + 9);
        cx += cw[k];
      });
    });
    g.restore();
  };

  // ── Settings window ──
  const bodies = new Set<HTMLElement>();
  let onBtn: HTMLButtonElement | null = null;
  const chk = (k: string, label: string, on: boolean) => `<label class="mg-row"><input type="checkbox" data-mg="${k}"${on ? ' checked' : ''}> ${label}</label>`;
  const render = () => {
    const html =
      `<div class="mg-win"><div><button data-mg-act="toggle" class="${S.enabled ? 'mg-on' : ''}">${S.enabled ? '● CDX Mage on chart' : '○ CDX Mage off'}</button> <button data-mg-act="reset">Reset to defaults</button></div>` +
      '<div class="mg-note">Opening range of each session, then the first close outside it: ▲ up, ▼ down, with the 0.382 / 0.5 / 0.618 range levels and fixed targets at 0.272 and 0.618 of the range. ◆ = one later close beyond the other side. ● = three rising swing highs or three falling swing lows. Times are New York time. Use a chart of 30 minutes or less: a bar counts in a session only when it opens inside it. Closed bars only; it marks levels and has no entries, stops or win rate.</div>' +
      MAGE_SESSIONS.map((id) => {
        const s = S.p[id];
        const time = (k: 'range' | 'window', label: string) => `<label>${label} <input type="text" data-mg="${id}.${k}" value="${s[k]}" size="10" maxlength="9" placeholder="HHMM-HHMM"></label>`;
        return `<fieldset class="mg-set"><legend>${MAGE_NAME[id]}</legend>${chk(`${id}.on`, 'Enabled', s.on)}${time('range', 'Opening range')}${time('window', 'Trading window')}<label>Colour <input type="color" data-mg="${id}.color" value="${S.colors[id]}"></label></fieldset>`;
      }).join('') +
      `<fieldset class="mg-set"><legend>Three drive</legend>${chk('drives', 'Show markers', S.p.drives)}<label>Swing strength <input type="number" data-mg="pivLen" min="1" max="50" step="1" value="${S.p.pivLen}" style="width:56px"></label></fieldset>` +
      `<fieldset class="mg-set"><legend>Tables</legend>${chk('status', 'Status', S.status)}${chk('counts', 'Counts', S.counts)}</fieldset>` +
      `<fieldset class="mg-set"><legend>Alerts</legend>${chk('aBreak', 'Range break', S.aBreak)}${chk('aRotation', 'Rotation break', S.aRotation)}${chk('aDrive', 'Three drive', S.aDrive)}${chk('aExtreme', 'New extreme (frequent)', S.aExtreme)}</fieldset></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const changed = () => {
    save();
    app.dirty = true;
    if (onBtn) {
      onBtn.classList.toggle('mg-on', S.enabled);
      onBtn.setAttribute('aria-pressed', String(S.enabled));
    }
    render();
  };
  const setEnabled = (on: boolean) => {
    S.enabled = on;
    changed();
  };
  const onClick = (e: Event) => {
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-mg-act]')?.dataset.mgAct;
    if (act === 'toggle') setEnabled(!S.enabled);
    else if (act === 'reset') {
      S = { ...defaults(), enabled: S.enabled };
      changed();
    }
  };
  const onChange = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.mg;
    if (!k) return;
    const [a, f] = k.split('.') as [string, string | undefined];
    if (f) {
      const id = a as MageId;
      if (f === 'on') S.p[id].on = el.checked;
      else if (f === 'color') S.colors[id] = el.value;
      // A time that is not HHMM-HHMM is refused: the field goes back to the last good one.
      else if (parseMageSession(el.value)) S.p[id][f as 'range' | 'window'] = el.value.trim();
    } else if (k === 'pivLen') S.p.pivLen = Math.max(1, Math.min(50, Math.round(Number(el.value) || 5)));
    else if (k === 'drives') S.p.drives = el.checked;
    else S[k as AlertKey | 'status' | 'counts'] = el.checked;
    changed();
  };
  if (!document.getElementById('mg-style')) {
    const st = document.createElement('style');
    st.id = 'mg-style';
    st.textContent = `.mg-win{display:flex;flex-direction:column;gap:8px;font-size:12px;min-width:300px}.mg-win button{cursor:pointer;padding:4px 10px}
.mg-on{outline:1px solid #b388ff;color:#b388ff}.mg-note{color:var(--muted,#a8957d);font-size:11px;line-height:1.4}
.mg-set{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;border:1px solid rgba(138,143,156,.3);border-radius:6px;margin:0;padding:6px 10px}
.mg-set label{display:flex;gap:6px;align-items:center}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: WIN,
        title: '🔮 CDX Mage settings',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('click', onClick);
          body.addEventListener('change', onChange);
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onClick);
            body.removeEventListener('change', onChange);
          };
        },
      },
    }),
  );

  // ── Ribbon: Indicators & Strategies → CDX Mage ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: WIN } }));
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="cdxMageBtn" title="CDX Mage: Asia, London and New York opening ranges, breaks, rotations, fixed targets and three drives. Right-click: settings."><span>🔮</span>CDX Mage</button>' +
      '<button class="rbig" id="cdxMageSettingsBtn" title="CDX Mage: sessions, colours, three drive, tables and alerts"><span>⚙️</span>CDX Mage settings</button></div>' +
      '<div class="rcap">CDX Mage</div>';
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('#cdxMageBtn');
    onBtn?.addEventListener('click', () => setEnabled(!S.enabled));
    onBtn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    group.querySelector('#cdxMageSettingsBtn')?.addEventListener('click', open);
  }
  changed();
  registerChartLayer('cdx-mage', { label: 'CDX Mage', isOn: () => S.enabled, off: () => setEnabled(false) });
}
