/**
 * Key Levels in the Market on the chart: Indicators & Strategies → Key Levels. Engine: src/indicators/keyLevels.ts.
 * Draws the strongest price-action support / resistance zones above and below the price (green support, red
 * resistance; a dashed border = the zone has been broken before), each from its first swing to the right edge with a
 * label: role, strength ★, swings, rejects, flip, HTF and confluent levels (PDH/PDL, PWH/PWL, PMH/PML, day / week /
 * month open, from the Marketplace Suite's key-level maths on the app's trading day). Markers: ▲ / ▼ rejects,
 * ✕ breaks, RT retests. Alerts (live only): KL_REJECT / KL_BREAK / KL_RETEST with a webhook / MT5 JSON payload.
 * Signals only.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { DEFAULT_LEVELS, sessionLevels } from '../indicators/marketplaceSuite';
import {
  KEY_LEVELS_DEFAULTS,
  KeyLevelsParams,
  KeyLevelsResult,
  keyLevelsAlertJson,
  KeyZone,
  klDecimals,
  KlRef,
  runKeyLevels,
} from '../indicators/keyLevels';
import type { ChartTransform, ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { onSettingsChanged } from './settingsBus';

const KEY = 'trademax.keyLevels.v1';
export interface KeyLevelsUi {
  on: boolean;
  alerts: boolean;
  /** Use PDH/PDL, PWH/PWL, PMH/PML and the opens as confluence. */
  confluence: boolean;
  showLabels: boolean;
  showEvents: boolean;
  /** Also draw every other live zone, faint. */
  showWeak: boolean;
  supColor: string;
  resColor: string;
  p: KeyLevelsParams;
}
const DEF: KeyLevelsUi = {
  on: false,
  alerts: true,
  confluence: true,
  showLabels: true,
  showEvents: true,
  showWeak: false,
  supColor: '#089981',
  resColor: '#f23645',
  p: { ...KEY_LEVELS_DEFAULTS },
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const rgba = (hex: string, a: number) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const n = m ? parseInt(m[1], 16) : 0x888888;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};
const stars = (n: number) => '★'.repeat(n) + '☆'.repeat(Math.max(0, 5 - n));
const tfOf = (t: number[]) => {
  const ms = t.length > 1 ? t[t.length - 1] - t[t.length - 2] : 0;
  return ms >= 86_400_000 ? `${Math.round(ms / 86_400_000)}D` : ms >= 3_600_000 ? `${Math.round(ms / 3_600_000)}H` : ms >= 60_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 1000)}s`;
};

export function loadKeyLevelsUi(): KeyLevelsUi {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<KeyLevelsUi>;
    return { ...DEF, ...raw, p: { ...KEY_LEVELS_DEFAULTS, ...(raw.p ?? {}) } };
  } catch {
    return { ...DEF, p: { ...KEY_LEVELS_DEFAULTS } };
  }
}

/** The zone label: "R ★★★★☆ · 4 swings · 2 rejects · flip · HTF · PDH". */
export function keyZoneLabel(z: KeyZone): string {
  const parts = [`${z.role === 'support' ? 'S' : 'R'} ${stars(z.strength)}`, `${z.touches} swing${z.touches === 1 ? '' : 's'}`];
  if (z.rejects) parts.push(`${z.rejects} reject${z.rejects === 1 ? '' : 's'}`);
  if (z.flips) parts.push('flip');
  if (z.htf) parts.push('HTF');
  if (z.refs.length) parts.push(z.refs.join('/'));
  return parts.join(' · ');
}

/** Short confluence names for the Marketplace Suite's level labels. */
export function keyRefLabel(label: string): string {
  return label === 'Day open' ? 'DO' : label === 'Week open' ? 'WO' : label === 'Month open' ? 'MO' : label;
}

export function keyLevelsOf(fp: readonly FootprintBar[], p: KeyLevelsParams, refs: readonly KlRef[] = []): KeyLevelsResult {
  return runKeyLevels(
    fp.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume })),
    p,
    refs,
  );
}

export function mountKeyLevels(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: KeyLevelsUi = loadKeyLevelsUi();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };

  let cache: { key: string; t: number[]; r: KeyLevelsResult; last: number } | undefined;
  let alerted = new Set<string>();

  const refsOf = (fp: FootprintBar[]): KlRef[] => {
    if (!S.confluence) return [];
    try {
      const day = { tz: app.cfg.strategy.tz, sessionStart: app.cfg.strategy.sessionStart };
      const lv = sessionLevels(fp, { ...DEFAULT_LEVELS, day, sessions: [], adrDays: 0 }, Date.now());
      return lv.levels.map((l) => ({ label: keyRefLabel(l.label), price: l.price }));
    } catch {
      return [];
    }
  };

  const result = () => {
    const fp = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1).slice(-3000);
    if (fp.length < 30) return undefined;
    const last = fp[fp.length - 1];
    const sym = app.feed?.symbol ?? '';
    const key = `${JSON.stringify(S.p)}|${S.confluence}|${sym}|${fp.length}|${fp[0].start}|${last.start}|${last.close}`;
    if (cache?.key === key) return cache;
    const t = fp.map((b) => b.start);
    const r = keyLevelsOf(fp, S.p, refsOf(fp));
    const prev = cache;
    cache = { key, t, r, last: last.close };
    fireAlerts(r, t, !prev);
    queueMicrotask(render);
    return cache;
  };

  /** Alerts on events on the newest bars, for zones that are drawn (live only); the first run only records them. */
  const fireAlerts = (r: KeyLevelsResult, t: number[], first: boolean) => {
    const li = t.length - 1;
    const sym = app.feed?.symbol ?? '';
    const live = !first && S.alerts && !app.replaying && app.status.state === 'live';
    const tf = tfOf(t);
    const d = klDecimals(r.tick);
    const shown = new Set(r.shown);
    const byId = new Map(r.zones.map((z) => [z.id, z]));
    for (const ev of r.events.slice(-30)) {
      const id = `${ev.kind}|${ev.zone}|${t[ev.i]}`;
      if (alerted.has(id)) continue;
      alerted.add(id);
      if (!live || ev.i < li - 1 || !shown.has(ev.zone)) continue;
      const z = byId.get(ev.zone);
      const what =
        ev.kind === 'break'
          ? `${ev.dir === 1 ? 'Broke above resistance' : 'Broke below support'} ${ev.price.toFixed(d)}`
          : ev.kind === 'retest'
            ? `Retest ${ev.dir === 1 ? 'of new support' : 'of new resistance'} ${ev.price.toFixed(d)}`
            : `${ev.dir === 1 ? 'Rejected at support' : 'Rejected at resistance'} ${ev.price.toFixed(d)}`;
      app.pushEvent({
        ts: Date.now(),
        level: 'signal',
        text: `Key Levels · ${sym} ${tf} · ${what}${z ? ` (${stars(z.strength)})` : ''} · ${keyLevelsAlertJson(ev, z, r.tick, sym, tf, t[ev.i])}`,
      });
    }
  };

  // ── Chart layer ──
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.on || tr.priceBased) return;
    const c = result();
    if (c) draw(g, tr, c.t, c.r);
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, t: number[], r: KeyLevelsResult) => {
    const top = tr.priceTop ?? 0;
    const half = Math.max(2, (tr.barW ?? 8) / 2);
    const li = t.length - 1;
    const xOf = (i: number) => tr.tsToX(t[Math.min(i, li)]);
    const right = tr.plotRight;
    const d = klDecimals(r.tick);
    const shown = new Set(r.shown);
    const zones = r.zones.filter((z) => shown.has(z.id) || (S.showWeak && z.dead === undefined));
    g.save();
    g.beginPath();
    g.rect(0, top, right, tr.priceBottom - top);
    g.clip();
    g.font = '10px Inter, system-ui, sans-serif';
    for (const z of zones) {
      const strong = shown.has(z.id);
      const col = z.role === 'support' ? S.supColor : S.resColor;
      const x0 = Math.max(-2, xOf(z.i0) - half);
      if (x0 > right) continue;
      const yT = tr.pToY(z.top);
      const yB = tr.pToY(z.bottom);
      const h = Math.max(2, yB - yT);
      g.fillStyle = rgba(col, strong ? 0.06 + 0.035 * z.strength : 0.05);
      g.fillRect(x0, yT, right - x0, h);
      g.strokeStyle = rgba(col, strong ? 0.85 : 0.35);
      g.lineWidth = strong && z.strength >= 4 ? 1.5 : 1;
      g.setLineDash(z.breaks ? [5, 3] : []);
      g.beginPath();
      g.moveTo(x0, yT);
      g.lineTo(right, yT);
      g.moveTo(x0, yT + h);
      g.lineTo(right, yT + h);
      g.stroke();
      g.setLineDash([]);
      g.lineWidth = 1;
      if (S.showLabels && strong) {
        const txt = `${keyZoneLabel(z)}  ${z.bottom.toFixed(d)}–${z.top.toFixed(d)}`;
        const w = g.measureText(txt).width + 8;
        const lx = Math.max(x0 + 2, right - w - 4);
        const ly = yT - 2 >= top + 12 ? yT - 2 : yT + h + 12;
        g.fillStyle = 'rgba(20,24,33,.78)';
        g.beginPath();
        g.roundRect?.(lx, ly - 10, w, 13, 3);
        g.fill();
        g.fillStyle = rgba(col, 1);
        g.fillText(txt, lx + 4, ly);
      }
    }
    if (S.showEvents) {
      const ids = new Set(zones.map((z) => z.id));
      for (const ev of r.events.slice(-150)) {
        if (!ids.has(ev.zone)) continue;
        const x = xOf(ev.i);
        if (x < -10 || x > right + 10) continue;
        const y = tr.pToY(ev.price);
        const col = ev.dir === 1 ? S.supColor : S.resColor;
        g.fillStyle = rgba(col, ev.outcome === 'failed' ? 0.45 : 0.95);
        if (ev.kind === 'break') {
          g.strokeStyle = rgba(col, 0.95);
          g.lineWidth = 1.5;
          g.beginPath();
          g.moveTo(x - 4, y - 4);
          g.lineTo(x + 4, y + 4);
          g.moveTo(x + 4, y - 4);
          g.lineTo(x - 4, y + 4);
          g.stroke();
          g.lineWidth = 1;
        } else {
          const s = ev.dir === 1 ? 1 : -1;
          const yy = y + s * 9;
          g.beginPath();
          g.moveTo(x, yy - s * 5);
          g.lineTo(x - 4, yy + s * 2);
          g.lineTo(x + 4, yy + s * 2);
          g.closePath();
          g.fill();
          if (ev.kind === 'retest') g.fillText('RT', x + 5, yy + s * 4 + 3);
        }
      }
    }
    g.restore();
  };

  // ── Settings / results window ──
  const bodies = new Set<HTMLElement>();
  const render = () => {
    if (!bodies.size) return;
    const c = S.on ? result() : undefined;
    const p = S.p;
    const num = (k: keyof KeyLevelsParams, label: string) => `<label class="kl-row"><span>${esc(label)}</span><input type="number" step="any" data-kl="p.${k}" value="${p[k]}"></label>`;
    const chk = (k: keyof KeyLevelsUi, label: string) => `<label><input type="checkbox" data-kl="${k}" ${S[k] ? 'checked' : ''}> ${esc(label)}</label>`;
    const d = c ? klDecimals(c.r.tick) : 2;
    const shown = c ? c.r.shown.map((id) => c.r.zones.find((z) => z.id === id)).filter((z): z is KeyZone => !!z).sort((a, b) => b.mid - a.mid) : [];
    const st = c?.r.stats;
    const html = `<div class="kl-win">
<div class="kl-row"><label><input type="checkbox" data-kl="on" ${S.on ? 'checked' : ''}> Show on the chart</label><label><input type="checkbox" data-kl="alerts" ${S.alerts ? 'checked' : ''}> Alerts</label></div>
<div class="kl-row"><button type="button" data-open-scan="key-levels-scan">🔎 Open the Key Levels scanner (many assets)</button></div>
<div class="kl-note">Zones where the market turned more than once: swing highs and lows close to each other join one zone. Green = support (price above), red = resistance. A wick into a zone that closes back out is a reject (▲ / ▼); a close through it is a break (✕) and the zone flips role; a reject from the other side soon after is a retest (RT). Dashed = broken before. More ★ = more swings, rejects, flips, higher-timeframe swings, volume and confluence.</div>
<div class="kl-h">ZONES</div>
${num('pivot', 'Swing length (bars each side)')}${num('zoneAtr', 'Zone width (× ATR)')}${num('maxZoneAtr', 'Max zone width (× ATR)')}${num('atrLen', 'ATR length')}
${num('minTouches', 'Minimum swings + rejects')}${num('htfMult', 'Higher timeframe (× chart TF, 0 = off)')}${num('htfPivot', 'HTF swing length')}
${num('maxAbove', 'Zones shown above price')}${num('maxBelow', 'Zones shown below price')}${num('maxAge', 'Drop after (bars untouched)')}
<div class="kl-row"><span>Confluence</span>${chk('confluence', 'PDH/PDL, PWH/PWL, PMH/PML, opens')}</div>
<div class="kl-h">BREAKS &amp; REACTIONS</div>
${num('breakAtr', 'Break = close beyond by (× ATR)')}${num('retestBars', 'Retest within (bars)')}${num('reactAtr', 'Reaction held at (× ATR)')}${num('reactBars', 'Reaction window (bars)')}${num('tick', 'Tick size (0 = from the prices)')}
<div class="kl-h">DISPLAY</div>
<div class="kl-row kl-chips">${chk('showLabels', 'Labels')}${chk('showEvents', 'Reject / break / retest markers')}${chk('showWeak', 'All live zones (faint)')}
<label>Support <input type="color" data-kl="supColor" value="${esc(S.supColor)}"></label><label>Resistance <input type="color" data-kl="resColor" value="${esc(S.resColor)}"></label></div>
${
  c && st
    ? `<div class="kl-h">Results · ${c.t.length} closed bars · ${esc(tfOf(c.t))} · ATR ${c.r.atr.toFixed(d)}</div>
<div class="kl-grid"><span>Live zones</span><b>${st.zones}</b><span>Rejects</span><b>${st.rejects}</b><span>Held</span><b>${st.rejects ? `${st.heldPct.toFixed(0)}%` : '–'}</b><span>Breaks</span><b>${st.breaks}</b><span>Retests held</span><b>${st.retestsHeld} / ${st.retests}</b></div>
<table class="kl-t"><tr><th>Zone</th><th>Role</th><th>Strength</th><th>Swings</th><th>Rejects</th><th>Held</th><th>Flips</th><th>HTF</th><th>Confluence</th><th>Distance</th></tr>${shown
        .map(
          (z) =>
            `<tr><td>${z.bottom.toFixed(d)}–${z.top.toFixed(d)}</td><td class="${z.role === 'support' ? 'kl-up' : 'kl-dn'}">${z.role === 'support' ? 'Support' : 'Resistance'}</td><td>${stars(z.strength)} ${z.score}</td><td>${z.touches} (${z.highs}H/${z.lows}L)</td><td>${z.rejects}</td><td>${z.held + z.failed ? `${z.held}/${z.held + z.failed}` : '–'}</td><td>${z.flips}</td><td>${z.htf || ''}</td><td>${esc(z.refs.join(', '))}</td><td>${c.r.atr > 0 ? `${((z.mid - c.last) / c.r.atr).toFixed(1)} ATR` : ''}</td></tr>`,
        )
        .join('')}</table>`
    : `<div class="kl-note">${S.on ? 'Connect a chart with at least 30 closed bars.' : 'Tick “Show on the chart” to run it on the current chart.'}</div>`
}
<div class="kl-note">Swings are confirmed Swing-length bars late and rejects / breaks are decided on candle closes, so markers never repaint; the ★ ranking describes the zones as of the latest bar. "Held" = price moved Reaction-held × ATR away before closing through the zone. Signals only.</div></div>`;
    for (const b of bodies) b.innerHTML = html;
  };
  const onWin = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const k = el.dataset.kl;
    if (!k) return;
    if (k.startsWith('p.')) {
      const pk = k.slice(2) as keyof KeyLevelsParams;
      const v = Number(el.value);
      if (!(Number.isFinite(v) && v >= 0)) return;
      if ((pk === 'pivot' || pk === 'atrLen' || pk === 'htfPivot' || pk === 'zoneAtr' || pk === 'maxZoneAtr') && v <= 0) return;
      S.p[pk] = v;
    } else if (el.type === 'checkbox') (S as unknown as Record<string, unknown>)[k] = el.checked;
    else (S as unknown as Record<string, unknown>)[k] = el.value;
    save();
    cache = undefined;
    alerted = new Set();
    btn?.classList.toggle('kl-on', S.on);
    app.dirty = true;
    render();
  };
  if (!document.getElementById('kl-style')) {
    const stl = document.createElement('style');
    stl.id = 'kl-style';
    stl.textContent = `.kl-win{display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:360px;max-width:680px}
.kl-row{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap}
.kl-row input[type=number]{width:90px}
.kl-row input[type=color]{width:34px;height:20px;padding:0;border:0;background:none;cursor:pointer;vertical-align:middle}
.kl-chips{justify-content:flex-start}
.kl-h{font-weight:700;margin-top:6px;font-size:11px;letter-spacing:.04em;color:var(--muted,#8a93a6)}
.kl-note{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.kl-grid{display:grid;grid-template-columns:repeat(10,auto);gap:2px 8px}
.kl-grid span{color:var(--muted,#8a93a6)}
.kl-t{border-collapse:collapse;width:100%;font-size:11px}
.kl-t th,.kl-t td{padding:2px 5px;text-align:right;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
.kl-t th:first-child,.kl-t td:first-child{text-align:left}
.kl-up{color:#26a69a}.kl-dn{color:#ef5350}
.kl-on{background:#2962ff !important;color:#fff !important;border-radius:4px}`;
    document.head.append(stl);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'key-levels',
        title: 'Key Levels — price-action support / resistance zones · rejects · breaks · flips',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('change', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('change', onWin);
          };
        },
      },
    }),
  );
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'key-levels' } }));

  // ── Ribbon: Indicators & Strategies → Key Levels (click = on + window, click again = off; right-click = settings) ──
  let btn: HTMLButtonElement | null = null;
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="keyLevelsBtn" title="Key Levels in the Market: the strongest support / resistance zones above and below price, built from repeated swing highs / lows (and higher-timeframe swings), ranked by touches, rejections, flips, volume and confluence with PDH/PDL and the opens. Click again to remove; right-click for settings."><span>🧱</span>Key Levels</button></div>' +
      '<div class="rcap">Key Levels</div>';
    pane.append(group);
    btn = group.querySelector('#keyLevelsBtn');
    btn?.addEventListener('click', () => {
      S.on = !S.on;
      save();
      cache = undefined;
      app.dirty = true;
      btn?.classList.toggle('kl-on', S.on);
      render();
      if (S.on) open();
    });
    btn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      open();
    });
    btn?.classList.toggle('kl-on', S.on);
  }
  registerChartLayer('key-levels', {
    label: 'Key Levels',
    isOn: () => S.on,
    off: () => {
      S.on = false;
      save();
      cache = undefined;
      btn?.classList.remove('kl-on');
      app.dirty = true;
      render();
    },
  });
  // The Report's ⚙ Inputs rewrote the saved settings: reload them (in place) and redraw.
  onSettingsChanged(KEY, () => {
    Object.assign(S, loadKeyLevelsUi());
    cache = undefined;
    alerted = new Set();
    btn?.classList.toggle('kl-on', S.on);
    app.dirty = true;
    render();
  });
}
