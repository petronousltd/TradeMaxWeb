/**
 * Stats → Flow Globe: a live 3D Earth of where crypto orders trade right now, plus institutional-flow tracking.
 *  - Venue pulses: every trade at Binance, Coinbase, OKX, Bybit, Kraken, Bitstamp, Deribit (public feeds, no key),
 *    green = aggressive buy, red = aggressive sell, size = notional.
 *  - Whale shockwaves (≥ WHALE_USD), liquidation bursts (Binance / Bybit perpetuals).
 *  - Impulse arcs: a whale print at one venue followed by a same-direction move at another, with the measured lag.
 *  - Day / night from the real sun position; exchange sessions (NYSE, CME, LSE, JPX…) glow while open.
 *  - Side panel: 5-min volume by venue, buy share, Coinbase premium, whale / liquidation / Deribit options tapes.
 * Data: src/stats/flowStreams.ts. Rendering: Canvas 2D orthographic projection (no WebGL dependency).
 */
import { EXCHANGES, FlowHub, isOpen, subSolar, VENUES, venueOf, WHALE_USD, type Asset, type Impulse, type Liquidation, type OptionPrint, type Trade, type VenueId } from '../stats/flowStreams';
import { LAND_B64, LAND_H, LAND_W } from './globeLand';

const D2R = Math.PI / 180;
const BUY = '#2bd99f';
const SELL = '#ff5d73';
const LIQ = '#ff9f1a';

const usd = (v: number) => (v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(0)}K` : `$${v.toFixed(0)}`);
const hhmmss = (ts: number) => new Date(ts).toTimeString().slice(0, 8);
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);

/** Land points as unit-sphere coordinates, thinned toward the poles so dots stay evenly spaced. */
function landPoints(): Float32Array {
  const bin = atob(LAND_B64);
  const pts: number[] = [];
  for (let y = 0; y < LAND_H; y++) {
    const lat = (89.5 - y) * D2R;
    const step = Math.max(1, Math.round(1 / Math.max(0.05, Math.cos(lat))));
    for (let x = 0; x < LAND_W; x += step) {
      const i = y * LAND_W + x;
      if (!(bin.charCodeAt(i >> 3) & (1 << (i & 7)))) continue;
      const lon = (-179.5 + x) * D2R;
      pts.push(Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon));
    }
  }
  return new Float32Array(pts);
}
const vec = (lat: number, lon: number): [number, number, number] => [Math.cos(lat * D2R) * Math.cos(lon * D2R), Math.sin(lat * D2R), Math.cos(lat * D2R) * Math.sin(lon * D2R)];

interface Pulse { v: [number, number, number]; t0: number; life: number; color: string; size: number; ring: boolean }
interface Arc { a: [number, number, number]; b: [number, number, number]; t0: number; color: string; label: string }

const CSS = `
.fg{display:flex;height:100%;min-height:0;background:radial-gradient(120% 90% at 30% 20%,#0b1a33 0%,#050a14 55%,#02050b 100%);color:var(--text,#e8ecf3);font-size:12px}
.fg-stage{position:relative;flex:1;min-width:0}
.fg-stage canvas{position:absolute;inset:0;width:100%;height:100%;cursor:grab}
.fg-stage canvas:active{cursor:grabbing}
.fg-hud{position:absolute;left:14px;top:12px;pointer-events:none}
.fg-hud b{display:block;font-size:17px;letter-spacing:.3px}
.fg-hud span{color:var(--muted,#8b93a5);font-size:11px;font-variant-numeric:tabular-nums}
.fg-leg{position:absolute;left:14px;bottom:12px;display:flex;gap:12px;flex-wrap:wrap;font-size:10.5px;color:var(--muted,#8b93a5);pointer-events:none}
.fg-leg i{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:5px;vertical-align:-1px}
.fg-side{width:310px;flex:none;display:flex;flex-direction:column;border-left:1px solid rgba(255,255,255,.07);background:linear-gradient(180deg,rgba(255,255,255,.04),rgba(255,255,255,.01));backdrop-filter:blur(8px);min-height:0}
.fg-sec{padding:10px 12px;border-bottom:1px solid rgba(255,255,255,.06)}
.fg-assets{display:flex;gap:4px}
.fg-assets button{flex:1;padding:5px 0;border-radius:8px;font-weight:700}
.fg-assets button.on{background:linear-gradient(180deg,rgba(245,179,1,.28),rgba(245,179,1,.1));border-color:rgba(245,179,1,.6)}
.fg-kpis{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:8px}
.fg-kpi{padding:6px 8px;border-radius:9px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.06)}
.fg-kpi small{display:block;font-size:9.5px;letter-spacing:.6px;text-transform:uppercase;color:var(--muted,#8b93a5)}
.fg-kpi b{font-size:14px;font-variant-numeric:tabular-nums}
.fg-v{display:grid;grid-template-columns:10px 64px 1fr 62px;gap:6px;align-items:center;padding:3px 0;font-variant-numeric:tabular-nums}
.fg-v i{width:8px;height:8px;border-radius:50%}
.fg-v .bar{height:7px;border-radius:4px;background:rgba(255,255,255,.06);overflow:hidden;display:flex}
.fg-v .bar u{display:block;height:100%}
.fg-v em{font-style:normal;text-align:right;color:var(--muted,#8b93a5);font-size:11px}
.fg-v.off{opacity:.45}
.fg-tabs{display:flex;gap:2px;padding:8px 12px 0}
.fg-tabs button{flex:1;padding:4px 0;font-size:11px;border-radius:7px 7px 0 0;opacity:.6}
.fg-tabs button.on{opacity:1;background:rgba(255,255,255,.07)}
.fg-list{flex:1;overflow:auto;padding:4px 12px 10px;min-height:0}
.fg-row{display:grid;grid-template-columns:52px 1fr auto;gap:6px;padding:4px 0;border-bottom:1px solid rgba(255,255,255,.04);font-variant-numeric:tabular-nums;animation:fgIn .35s ease}
.fg-row time{color:var(--muted,#8b93a5);font-size:10.5px}
.fg-row .b{color:${BUY}}.fg-row .s{color:${SELL}}.fg-row .l{color:${LIQ}}
.fg-empty{padding:16px 0;color:var(--muted,#8b93a5);text-align:center}
.fg-foot{padding:6px 12px;font-size:10px;color:var(--muted,#8b93a5);border-top:1px solid rgba(255,255,255,.06)}
@keyframes fgIn{from{opacity:0;transform:translateX(6px)}to{opacity:1;transform:none}}
`;

type TabKey = 'whales' | 'liqs' | 'options' | 'impulses' | 'sessions';
const TABS: [TabKey, string][] = [['whales', 'Whales'], ['liqs', 'Liqs'], ['options', 'Options'], ['impulses', 'Impulses'], ['sessions', 'Markets']];

function build(body: HTMLElement): () => void {
  body.innerHTML = `<div class="fg"><div class="fg-stage"><canvas></canvas><div class="fg-hud"><b>Global Flow</b><span data-k="clock"></span></div>
<div class="fg-leg"><span><i style="background:${BUY}"></i>Buy</span><span><i style="background:${SELL}"></i>Sell</span><span><i style="background:${LIQ}"></i>Liquidation</span><span><i style="background:#9fd8ff"></i>Impulse</span><span><i style="background:#3ee0a8;box-shadow:0 0 6px #3ee0a8"></i>Market open</span></div></div>
<div class="fg-side"><div class="fg-sec"><div class="fg-assets">${(['BTC', 'ETH', 'SOL'] as Asset[]).map((a) => `<button data-asset="${a}">${a}</button>`).join('')}</div><div class="fg-kpis" data-k="kpis"></div></div>
<div class="fg-sec" data-k="venues"></div><div class="fg-tabs">${TABS.map(([k, l]) => `<button data-tab="${k}">${l}</button>`).join('')}</div><div class="fg-list" data-k="list"></div>
<div class="fg-foot">Live public feeds · 5-min window · venue = engine region (approx.) · sessions exclude holidays</div></div></div>`;
  const win = body.closest<HTMLElement>('.mini-win');
  if (win && win.offsetWidth < 1000) win.style.width = `${Math.min(1180, innerWidth - 40)}px`;
  if (win && win.offsetHeight < 600) win.style.height = `${Math.min(700, innerHeight - 70)}px`;
  // Keep the whole window on screen (the side panel was cut off when it opened near the right edge).
  if (win) {
    const r = win.getBoundingClientRect();
    if (r.right > innerWidth - 8) win.style.left = `${Math.max(8, innerWidth - r.width - 8)}px`;
    if (r.bottom > innerHeight - 8) win.style.top = `${Math.max(8, innerHeight - r.height - 8)}px`;
  }

  const canvas = body.querySelector('canvas')!;
  const g = canvas.getContext('2d')!;
  const $ = (k: string) => body.querySelector<HTMLElement>(`[data-k="${k}"]`)!;
  const land = landPoints();
  const stars = Array.from({ length: 160 }, () => [Math.random(), Math.random(), Math.random() * 1.2 + 0.2]);

  // View: centre longitude / latitude (degrees), zoom.
  let lon0 = -20;
  let lat0 = 18;
  let zoom = 1;
  let lastInput = 0;
  let asset: Asset = 'BTC';
  let tab: TabKey = 'whales';
  const pulses: Pulse[] = [];
  const arcs: Arc[] = [];
  const whales: Trade[] = [];
  const liqs: Liquidation[] = [];
  const options: OptionPrint[] = [];
  const impulses: Impulse[] = [];
  let dirty = true;
  const push = <T>(arr: T[], x: T, max = 60) => {
    arr.unshift(x);
    if (arr.length > max) arr.length = max;
    dirty = true;
  };

  let hub: FlowHub | undefined;
  const connect = () => {
    hub?.stop();
    pulses.length = arcs.length = whales.length = liqs.length = options.length = impulses.length = 0;
    hub = new FlowHub(asset, {
      trade: (t) => {
        const whale = t.usd >= WHALE_USD[asset];
        if (pulses.length < 400 && (t.usd >= WHALE_USD[asset] / 50 || Math.random() < 0.25)) {
          const v = venueOf(t.venue);
          pulses.push({ v: vec(v.lat, v.lon), t0: performance.now(), life: whale ? 2600 : 1100, color: t.side === 'buy' ? BUY : SELL, size: Math.max(2, Math.log10(t.usd) * (whale ? 4.2 : 1.6) - (whale ? 8 : 3)), ring: whale });
        }
        if (whale) push(whales, t);
      },
      liq: (l) => {
        const v = venueOf(l.venue);
        pulses.push({ v: vec(v.lat, v.lon), t0: performance.now(), life: 2200, color: LIQ, size: Math.max(6, Math.log10(l.usd) * 3.4 - 8), ring: true });
        push(liqs, l);
      },
      option: (o) => {
        if (o.usd >= 100_000 || o.block) push(options, o);
      },
      impulse: (i) => {
        const a = venueOf(i.from);
        const b = venueOf(i.to);
        if (arcs.length < 40) arcs.push({ a: vec(a.lat, a.lon), b: vec(b.lat, b.lon), t0: performance.now(), color: i.side === 'buy' ? '#7ff5c9' : '#ff9aa9', label: `${i.lagMs} ms` });
        push(impulses, i);
      },
    });
    hub.start();
    body.querySelectorAll<HTMLButtonElement>('[data-asset]').forEach((b) => b.classList.toggle('on', b.dataset.asset === asset));
  };

  // ── Projection ──
  let W = 0, H = 0, R = 0, cx = 0, cy = 0, sl0 = 0, cl0 = 1, sp0 = 0, cp0 = 1;
  /** Rotate a unit vector into view space: returns [x, y, z] with z > 0 facing the viewer. */
  const proj = (x: number, y: number, z: number, out: number[]) => {
    // Longitude rotation (around Y), then latitude tilt (around X).
    const x1 = x * cl0 + z * sl0;
    const z1 = -x * sl0 + z * cl0;
    out[0] = -x1; // east to the right
    out[1] = y * cp0 - z1 * sp0;
    out[2] = y * sp0 + z1 * cp0;
  };
  const P = [0, 0, 0];

  const frame = (now: number) => {
    const dpr = devicePixelRatio || 1;
    const cw = canvas.clientWidth, ch = canvas.clientHeight;
    if (!cw || !ch) return;
    if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
      canvas.width = Math.round(cw * dpr);
      canvas.height = Math.round(ch * dpr);
    }
    W = cw; H = ch; cx = W / 2; cy = H / 2 + 6; R = Math.min(W, H) * 0.42 * zoom;
    if (now - lastInput > 3500) lon0 -= 0.035; // slow auto-spin when idle
    // View rotation puts (lat0, lon0) at the centre facing the viewer (+z): rotate by -(lon0 + 90°) around Y.
    const lr = (lon0 - 90) * D2R;
    sl0 = Math.sin(lr); cl0 = Math.cos(lr);
    sp0 = Math.sin(lat0 * D2R); cp0 = Math.cos(lat0 * D2R);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);

    // Stars
    for (const [sx, sy, s] of stars) {
      g.fillStyle = `rgba(200,220,255,${0.15 + 0.35 * Math.abs(Math.sin(now / 1800 + sx * 40))})`;
      g.fillRect(sx * W, sy * H, s, s);
    }
    // Atmosphere glow
    const atm = g.createRadialGradient(cx, cy, R * 0.92, cx, cy, R * 1.22);
    atm.addColorStop(0, 'rgba(70,160,255,0.35)');
    atm.addColorStop(0.35, 'rgba(60,140,255,0.12)');
    atm.addColorStop(1, 'rgba(40,120,255,0)');
    g.fillStyle = atm;
    g.beginPath(); g.arc(cx, cy, R * 1.22, 0, Math.PI * 2); g.fill();
    // Ocean sphere with specular highlight
    const sea = g.createRadialGradient(cx - R * 0.35, cy - R * 0.4, R * 0.05, cx, cy, R);
    sea.addColorStop(0, '#16345e');
    sea.addColorStop(0.55, '#0a1d3a');
    sea.addColorStop(1, '#040c1c');
    g.fillStyle = sea;
    g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.fill();

    // Sun direction in view space (day / night)
    const sun = subSolar();
    const sv = vec(sun.lat, sun.lon);
    proj(sv[0], sv[1], sv[2], P);
    const sx = P[0], sy = P[1], sz = P[2];
    // Night-side shade
    const nx = cx - sx * R * 0.9, ny = cy + sy * R * 0.9;
    const night = g.createRadialGradient(nx, ny, R * 0.1, nx, ny, R * 1.5);
    night.addColorStop(0, 'rgba(0,0,8,0.55)');
    night.addColorStop(1, 'rgba(0,0,8,0)');
    g.save(); g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.clip();
    g.fillStyle = night; g.fillRect(cx - R, cy - R, R * 2, R * 2);

    // Graticule (every 30°)
    g.strokeStyle = 'rgba(120,170,255,0.07)'; g.lineWidth = 0.6;
    for (let la = -60; la <= 60; la += 30) {
      g.beginPath(); let pen = false;
      for (let lo = -180; lo <= 180; lo += 4) {
        const v = vec(la, lo); proj(v[0], v[1], v[2], P);
        if (P[2] > 0) { const X = cx + P[0] * R, Y = cy - P[1] * R; if (pen) g.lineTo(X, Y); else g.moveTo(X, Y); pen = true; } else pen = false;
      }
      g.stroke();
    }
    for (let lo = -180; lo < 180; lo += 30) {
      g.beginPath(); let pen = false;
      for (let la = -88; la <= 88; la += 4) {
        const v = vec(la, lo); proj(v[0], v[1], v[2], P);
        if (P[2] > 0) { const X = cx + P[0] * R, Y = cy - P[1] * R; if (pen) g.lineTo(X, Y); else g.moveTo(X, Y); pen = true; } else pen = false;
      }
      g.stroke();
    }
    // Land dots: lit by the sun, dimmed at the limb.
    const ds = Math.max(1, R / 230);
    for (let i = 0; i < land.length; i += 3) {
      proj(land[i], land[i + 1], land[i + 2], P);
      if (P[2] <= 0.02) continue;
      const light = P[0] * sx + P[1] * sy + P[2] * sz;
      const day = light > 0 ? Math.min(1, 0.4 + light) : 0;
      const a = (0.3 + 0.7 * P[2]) * (0.55 + 0.45 * day);
      g.fillStyle = day > 0 ? `rgba(${(130 + 90 * day) | 0},${(195 + 50 * day) | 0},255,${a.toFixed(3)})` : `rgba(90,135,205,${(a * 0.9).toFixed(3)})`;
      g.fillRect(cx + P[0] * R - ds / 2, cy - P[1] * R - ds / 2, ds, ds);
    }
    g.restore();
    // Rim light
    g.strokeStyle = 'rgba(140,200,255,0.35)'; g.lineWidth = 1.2;
    g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.stroke();

    const screen = (v: [number, number, number], alt = 0) => {
      proj(v[0], v[1], v[2], P);
      const k = 1 + alt;
      return { x: cx + P[0] * R * k, y: cy - P[1] * R * k, z: P[2], r: Math.hypot(P[0], P[1]) * k };
    };
    const visible = (s: { z: number; r: number }) => s.z > 0 || s.r > 1;

    // Exchange sessions
    const t = Date.now();
    g.font = '600 9.5px system-ui, sans-serif';
    for (const x of EXCHANGES) {
      const s = screen(vec(x.lat, x.lon));
      if (s.z <= 0.05) continue;
      const open = isOpen(x, t);
      if (open) {
        const k = 1 + 0.35 * Math.sin(now / 500 + x.lon);
        g.fillStyle = 'rgba(62,224,168,0.18)';
        g.beginPath(); g.arc(s.x, s.y, 7 * k, 0, Math.PI * 2); g.fill();
      }
      g.fillStyle = open ? '#3ee0a8' : 'rgba(160,170,190,0.55)';
      g.save(); g.translate(s.x, s.y); g.rotate(Math.PI / 4); g.fillRect(-2.5, -2.5, 5, 5); g.restore();
      if (open && s.z > 0.3) {
        g.fillStyle = 'rgba(190,255,230,0.85)';
        g.fillText(x.name, s.x + 7, s.y + 12);
      }
    }

    // Pulses (trades, whales, liquidations)
    for (let i = pulses.length - 1; i >= 0; i--) {
      const p = pulses[i];
      const k = (now - p.t0) / p.life;
      if (k >= 1) { pulses.splice(i, 1); continue; }
      const s = screen(p.v, 0.01 + k * 0.05);
      if (s.z <= 0) continue;
      g.globalAlpha = (1 - k) * (0.4 + 0.6 * s.z);
      if (p.ring) {
        g.strokeStyle = p.color; g.lineWidth = 2 * (1 - k) + 0.5;
        g.beginPath(); g.arc(s.x, s.y, p.size * (0.4 + k * 2.4), 0, Math.PI * 2); g.stroke();
      }
      // Spark rising off the surface
      const top = screen(p.v, 0.02 + k * (p.ring ? 0.22 : 0.1));
      g.strokeStyle = p.color; g.lineWidth = p.ring ? 2 : 1;
      g.beginPath(); g.moveTo(s.x, s.y); g.lineTo(top.x, top.y); g.stroke();
      g.fillStyle = p.color;
      g.beginPath(); g.arc(top.x, top.y, Math.max(1, p.size * 0.35 * (1 - k * 0.5)), 0, Math.PI * 2); g.fill();
    }
    g.globalAlpha = 1;

    // Impulse arcs (great circle, lifted, animated head + fading trail)
    for (let i = arcs.length - 1; i >= 0; i--) {
      const a = arcs[i];
      const age = (now - a.t0) / 2400;
      if (age >= 1.4) { arcs.splice(i, 1); continue; }
      const dot = Math.max(-1, Math.min(1, a.a[0] * a.b[0] + a.a[1] * a.b[1] + a.a[2] * a.b[2]));
      const om = Math.acos(dot) || 1e-6;
      const lift = 0.08 + 0.3 * (om / Math.PI);
      const head = Math.min(1, age);
      const tail = Math.max(0, head - 0.45);
      const fade = age > 1 ? 1 - (age - 1) / 0.4 : 1;
      g.lineWidth = 1.8; g.lineCap = 'round';
      let prev: { x: number; y: number } | undefined;
      const N = 48;
      for (let j = 0; j <= N; j++) {
        const f = tail + ((head - tail) * j) / N;
        const s1 = Math.sin((1 - f) * om) / Math.sin(om), s2 = Math.sin(f * om) / Math.sin(om);
        const v: [number, number, number] = [a.a[0] * s1 + a.b[0] * s2, a.a[1] * s1 + a.b[1] * s2, a.a[2] * s1 + a.b[2] * s2];
        const s = screen(v, lift * Math.sin(Math.PI * f));
        if (!visible(s)) { prev = undefined; continue; }
        if (prev) {
          g.strokeStyle = a.color; g.globalAlpha = fade * (j / N);
          g.beginPath(); g.moveTo(prev.x, prev.y); g.lineTo(s.x, s.y); g.stroke();
        }
        prev = s;
      }
      if (prev && age <= 1) {
        g.globalAlpha = fade; g.fillStyle = '#ffffff';
        g.shadowColor = a.color; g.shadowBlur = 12;
        g.beginPath(); g.arc(prev.x, prev.y, 2.6, 0, Math.PI * 2); g.fill();
        g.shadowBlur = 0;
      }
      if (prev && age > 0.95) { g.globalAlpha = fade; g.fillStyle = a.color; g.font = '600 10px system-ui, sans-serif'; g.fillText(a.label, prev.x + 6, prev.y - 6); }
      g.globalAlpha = 1;
    }

    // Venues
    g.font = '700 10.5px system-ui, sans-serif';
    for (const v of VENUES) {
      const s = screen(vec(v.lat, v.lon), 0.004);
      if (s.z <= 0.02) continue;
      const st = hub?.stats.get(v.id);
      const live = st?.status === 'live';
      const glow = g.createRadialGradient(s.x, s.y, 0, s.x, s.y, 14);
      glow.addColorStop(0, v.color + 'cc'); glow.addColorStop(1, v.color + '00');
      g.fillStyle = glow; g.globalAlpha = live ? 0.9 : 0.35;
      g.beginPath(); g.arc(s.x, s.y, 14, 0, Math.PI * 2); g.fill();
      g.globalAlpha = 1; g.fillStyle = live ? '#fff' : 'rgba(255,255,255,.5)';
      g.beginPath(); g.arc(s.x, s.y, 3, 0, Math.PI * 2); g.fill();
      if (s.z > 0.25) {
        // Offset labels for the two London venues so they do not overlap.
        const dy = v.id === 'deribit' ? 14 : v.id === 'bitstamp' ? -8 : -8;
        const dx = v.id === 'deribit' ? -54 : 9;
        g.fillStyle = 'rgba(5,10,20,.55)';
        const w = g.measureText(v.name).width + 10;
        g.fillRect(s.x + dx - 3, s.y + dy - 10, w, 14);
        g.fillStyle = v.color; g.fillText(v.name, s.x + dx + 2, s.y + dy + 1);
      }
    }
  };

  let raf = 0;
  const loop = (now: number) => {
    raf = requestAnimationFrame(loop);
    if (document.hidden) return;
    frame(now);
  };
  raf = requestAnimationFrame(loop);

  // ── Interaction: drag to rotate, wheel to zoom ──
  let drag: { x: number; y: number; lon: number; lat: number } | undefined;
  canvas.addEventListener('pointerdown', (e) => {
    drag = { x: e.clientX, y: e.clientY, lon: lon0, lat: lat0 };
    canvas.setPointerCapture(e.pointerId);
    lastInput = performance.now();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const k = 180 / (Math.PI * Math.max(60, R));
    lon0 = drag.lon - (e.clientX - drag.x) * k;
    lat0 = Math.max(-70, Math.min(70, drag.lat + (e.clientY - drag.y) * k));
    lastInput = performance.now();
  });
  canvas.addEventListener('pointerup', () => (drag = undefined));
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoom = Math.max(0.6, Math.min(2.6, zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1)));
    lastInput = performance.now();
  }, { passive: false });

  // ── Panel ──
  const venueRow = (id: VenueId) => {
    const v = venueOf(id);
    const st = hub?.stats.get(id);
    const tot = st?.totals() ?? { buy: 0, sell: 0, n: 0 };
    return { v, st, tot };
  };
  const renderPanel = () => {
    $('clock').textContent = `${asset} · ${new Date().toUTCString().slice(17, 25)} UTC`;
    const rows = VENUES.map((v) => venueRow(v.id));
    const all = rows.reduce((s, r) => s + r.tot.buy + r.tot.sell, 0);
    const buy = rows.reduce((s, r) => s + r.tot.buy, 0);
    const n = rows.reduce((s, r) => s + r.tot.n, 0);
    const prem = hub?.coinbasePremiumBps();
    const max = Math.max(1, ...rows.map((r) => r.tot.buy + r.tot.sell));
    $('kpis').innerHTML = [
      ['Volume 5m', all ? usd(all) : '—'],
      ['Buy share', all ? `${((buy / all) * 100).toFixed(1)}%` : '—'],
      ['Trades / min', n ? (n / 5).toFixed(0) : '—'],
      ['Coinbase premium', prem === undefined ? '—' : `<span style="color:${prem >= 0 ? BUY : SELL}">${prem >= 0 ? '+' : ''}${prem.toFixed(1)} bps</span>`],
    ]
      .map(([k, v]) => `<div class="fg-kpi" ${k === 'Coinbase premium' ? 'title="Coinbase USD price vs Binance USDT price. Positive = US buyers paying up, often read as institutional demand."' : ''}><small>${k}</small><b>${v}</b></div>`)
      .join('');
    $('venues').innerHTML = rows
      .map(({ v, st, tot }) => {
        const vol = tot.buy + tot.sell;
        const live = st?.status === 'live';
        return `<div class="fg-v${live ? '' : ' off'}" title="${esc(`${v.name} · ${v.where} · ${st?.status ?? ''}`)}"><i style="background:${v.color}"></i><span>${v.name}</span><div class="bar"><u style="width:${((tot.buy / max) * 100).toFixed(1)}%;background:${BUY}"></u><u style="width:${((tot.sell / max) * 100).toFixed(1)}%;background:${SELL}"></u></div><em>${vol ? usd(vol) : live ? '…' : esc(st?.status ?? '')}</em></div>`;
      })
      .join('');
    body.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
    if (!dirty && tab !== 'sessions') return;
    dirty = false;
    const list = $('list');
    const empty = (s: string) => `<div class="fg-empty">${s}</div>`;
    if (tab === 'whales')
      list.innerHTML = whales.length
        ? whales.map((w) => `<div class="fg-row"><time>${hhmmss(w.ts)}</time><span>${venueOf(w.venue).name} <span class="${w.side === 'buy' ? 'b' : 's'}">${w.side === 'buy' ? 'BUY' : 'SELL'}</span> @ ${w.px.toLocaleString()}</span><b class="${w.side === 'buy' ? 'b' : 's'}">${usd(w.usd)}</b></div>`).join('')
        : empty(`Waiting for prints ≥ ${usd(WHALE_USD[asset])}`);
    else if (tab === 'liqs')
      list.innerHTML = liqs.length
        ? liqs.map((l) => `<div class="fg-row"><time>${hhmmss(l.ts)}</time><span>${venueOf(l.venue).name} <span class="l">${l.pos.toUpperCase()} liquidated</span> @ ${l.px.toLocaleString()}</span><b class="l">${usd(l.usd)}</b></div>`).join('')
        : empty('No liquidations yet');
    else if (tab === 'options')
      list.innerHTML =
        asset === 'SOL'
          ? empty('Deribit options: BTC and ETH only')
          : options.length
            ? options.map((o) => `<div class="fg-row"><time>${hhmmss(o.ts)}</time><span>${o.block ? '<b>BLOCK</b> ' : ''}<span class="${o.side === 'buy' ? 'b' : 's'}">${o.side.toUpperCase()}</span> ${esc(o.instrument)}${o.iv ? ` · IV ${o.iv.toFixed(0)}` : ''}</span><b>${usd(o.usd)}</b></div>`).join('')
            : empty('Waiting for Deribit options ≥ $100K or blocks');
    else if (tab === 'impulses')
      list.innerHTML = impulses.length
        ? impulses.map((i) => `<div class="fg-row"><time>${hhmmss(i.ts)}</time><span>${venueOf(i.from).name} → ${venueOf(i.to).name} <span class="${i.side === 'buy' ? 'b' : 's'}">${i.side === 'buy' ? '▲' : '▼'} ${i.bps.toFixed(1)} bps</span></span><b>${i.lagMs} ms</b></div>`).join('')
        : empty('A whale print followed by a move at another venue within 3 s shows here');
    else {
      const t = Date.now();
      list.innerHTML = EXCHANGES.map((x) => {
        const open = isOpen(x, t);
        const local = new Intl.DateTimeFormat('en-GB', { timeZone: x.tz, hour: '2-digit', minute: '2-digit' }).format(t);
        return `<div class="fg-row"><time>${local}</time><span>${x.name} <span style="color:var(--muted)">${x.city}</span></span><b style="color:${open ? '#3ee0a8' : 'var(--muted)'}">${open ? 'Open' : 'Closed'}</b></div>`;
      }).join('');
    }
  };
  const panelTimer = setInterval(renderPanel, 700);

  const onClick = (e: Event) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-asset],[data-tab]');
    if (!b) return;
    if (b.dataset.asset && b.dataset.asset !== asset) {
      asset = b.dataset.asset as Asset;
      connect();
    }
    if (b.dataset.tab) tab = b.dataset.tab as TabKey;
    dirty = true;
    renderPanel();
  };
  body.addEventListener('click', onClick);
  connect();
  renderPanel();
  return () => {
    cancelAnimationFrame(raf);
    clearInterval(panelTimer);
    body.removeEventListener('click', onClick);
    hub?.stop();
  };
}

export function mountFlowGlobe(): void {
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key: 'flow-globe', title: '🌐 Flow Globe', build } }));
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'flow-globe' } }));
  // The Stats ribbon pane is (re)built by statsMount: keep our group in it.
  const pane = document.querySelector<HTMLElement>('[data-rpane="stats"]');
  if (!pane) return;
  const ensure = () => {
    if (pane.querySelector('#fgBtn')) return;
    const grp = document.createElement('div');
    grp.className = 'rgroup';
    grp.innerHTML = '<div class="rrow"><button class="rbig" id="fgBtn" title="Live 3D globe: where orders trade now, whales, liquidations, options blocks, cross-venue impulses and market sessions"><span>🌐</span>Flow Globe</button></div><div class="rcap">Global flow</div>';
    grp.querySelector('#fgBtn')!.addEventListener('click', open);
    pane.append(grp);
  };
  ensure();
  new MutationObserver(ensure).observe(pane, { childList: true });
}
