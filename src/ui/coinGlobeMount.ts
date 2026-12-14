/**
 * Coin → Global flow: a live canvas Earth globe (or flat world map) of on-chain MEME-COIN swaps.
 *
 * Each blockchain is pinned to a FIXED node on the globe (Ethereum, Solana, BSC, Base, …) and every live DEX
 * swap appears as a pulse at that node — green buy, red sell, sized by USD — with a decorative arc to a point
 * scattered from the signer's address (a hint of "counterparty", not a real place). On-chain transactions have
 * no geography; a permanent caption says so. Data: src/coin/memeFlow.ts (GeckoTerminal pool trades, keyless).
 *
 * Coins: AUTO (the user's watchlist `trademax.coin.watch.v1` + the last coin opened in the Coin tab, with a few
 * well-known meme coins as a fallback) or MANUAL (paste a token address / pick a chain). Rendering: Canvas 2D,
 * reusing src/ui/globeLand.ts land mask. Read-only: nothing here trades, signs or connects a wallet.
 */
import { interpretVerification, tokenKey } from '../coin/autoEntry';
import { chainOf, explorerUrl } from '../coin/chains';
import { scanExplorer } from '../coin/explorers';
import {
  chainNode,
  DEFAULT_MEME_COINS,
  hashStr,
  MemeFlowStream,
  readWatchlist,
  resolveCoins,
  scatterPoint,
  toVec,
  topVerifiedSwaps,
  totalsByChain,
  totalsByCoin,
  type MemeCoin,
  type MemeTrade,
} from '../coin/memeFlow';
import { LAND_B64, LAND_H, LAND_W } from './globeLand';

const D2R = Math.PI / 180;
const BUY = '#2bd99f';
const SELL = '#ff5d73';
const STORE = 'trademax.coinGlobe.v1';
const MINS = [0, 100, 500, 2_000, 10_000];
/** Top-5 "verified contracts" window: largest swaps over the last few minutes. */
const VERIFY_WINDOW_MS = 5 * 60_000;
const CAPTION = 'Positions are by blockchain, not physical location — on-chain transactions have no geography.';

const usd = (v: number) => (!v ? '$0' : v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}K` : `$${v.toFixed(v < 10 ? 2 : 0)}`);
const hhmmss = (ts: number) => new Date(ts).toTimeString().slice(0, 8);
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
const short = (a: string) => (a.length > 13 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

/** Explorer transaction page for a tx hash (derived from the chain's token-page prefix). */
function txUrl(chainId: string, hash: string): string | undefined {
  const base = explorerUrl(chainId, '');
  if (!base || !hash) return undefined;
  if (base.includes('solscan.io')) return `https://solscan.io/tx/${hash}`;
  if (base.includes('suivision.xyz')) return `https://suivision.xyz/txblock/${hash}`;
  if (base.includes('tonviewer.com')) return `https://tonviewer.com/transaction/${hash}`;
  if (base.includes('/#/token20/')) return base.replace('/#/token20/', '/#/transaction/') + hash;
  return base.replace(/\/token\/?$/, '/tx/') + hash;
}

type V3 = [number, number, number];

/** Land dots (unit vectors), thinned toward the poles. Copied approach from flowGlobe. */
function landPoints(): Float32Array {
  const bin = atob(LAND_B64);
  const xyz: number[] = [];
  for (let y = 0; y < LAND_H; y++) {
    const lat = (89.5 - y) * D2R;
    const step = Math.max(1, Math.round(1 / Math.max(0.05, Math.cos(lat))));
    for (let x = 0; x < LAND_W; x += step) {
      const i = y * LAND_W + x;
      if (!(bin.charCodeAt(i >> 3) & (1 << (i & 7)))) continue;
      const lon = (-179.5 + x) * D2R;
      xyz.push(Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon));
    }
  }
  return new Float32Array(xyz);
}

/** A coin's anchor: its chain node, nudged a little (deterministically) so coins on one chain don't overlap. */
function coinAnchor(coin: { chainId: string; address: string }): { v: V3; lon: number; lat: number; color: string; label: string } {
  const n = chainNode(coin.chainId);
  const h = hashStr(coin.address);
  const lon = n.lon + (((h % 120) / 10) - 6);
  const lat = Math.max(-72, Math.min(72, n.lat + ((((h >>> 8) % 100) / 10) - 5)));
  return { v: toVec(lat, lon), lon, lat, color: n.color, label: n.label };
}

interface Settings {
  mode: 'globe' | 'map';
  spin: boolean;
  minUsd: number;
  source: 'auto' | 'manual';
  manual: MemeCoin[];
}
const DEFAULTS: Settings = { mode: 'globe', spin: true, minUsd: 0, source: 'auto', manual: [] };
function load(): Settings {
  try {
    const s = JSON.parse(localStorage.getItem(STORE) ?? '{}') as Partial<Settings>;
    return { ...DEFAULTS, ...s, manual: Array.isArray(s.manual) ? s.manual.filter((m) => m && typeof m.chainId === 'string' && typeof m.address === 'string') : [] };
  } catch {
    return { ...DEFAULTS };
  }
}

/** The most recent token opened in the Coin tab (module-scope so it survives window re-opens). */
let lastOpened: { chainId: string; address: string } | undefined;

interface Pulse { v: V3; t0: number; life: number; color: string; size: number }
interface Arc { a: V3; b: V3; t0: number; color: string }

const CSS = `
.mg{display:flex;height:100%;min-height:0;background:radial-gradient(120% 90% at 30% 20%,#141026 0%,#0a0714 55%,#050309 100%);color:var(--text,#e8ecf3);font:12px/1.4 system-ui,-apple-system,Segoe UI,sans-serif}
.mg-stagecol{flex:1;min-width:0;display:flex;flex-direction:column;overflow:hidden}
.mg-stage{position:relative;flex:1 1 0;min-width:0;min-height:0;overflow:hidden;container-type:size}
.mg-stage canvas{position:absolute;inset:0;width:100%;height:100%;cursor:grab}
.mg-stage canvas:active{cursor:grabbing}
/* Top bar: HUD (left, ellipsizes) + controls (right, fixed) share one flex row so they never overlap. */
.mg-topbar{position:absolute;left:0;right:0;top:0;display:flex;align-items:flex-start;gap:8px;padding:10px 10px 0 14px;pointer-events:none}
.mg-hud{flex:1 1 auto;min-width:0;pointer-events:none}
.mg-hud b{display:block;font-size:16px;letter-spacing:.3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mg-hud span{display:block;color:var(--muted,#9a93b5);font-size:11px;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mg-bar{flex:none;display:flex;gap:4px;padding:3px;border-radius:10px;background:rgba(16,10,30,.62);border:1px solid rgba(255,255,255,.08);backdrop-filter:blur(8px);pointer-events:auto;max-width:100%}
.mg-bar button,.mg-bar select{padding:3px 8px;font-size:11px;border-radius:7px;border:1px solid transparent;background:transparent;color:var(--muted,#9a93b5);cursor:pointer}
.mg-bar button.on{color:#fff;background:linear-gradient(180deg,rgba(255,255,255,.14),rgba(255,255,255,.05));border-color:rgba(255,255,255,.14)}
.mg-bar select{background:rgba(255,255,255,.06);color:#fff;border-color:rgba(255,255,255,.1)}
/* Honesty caption: its OWN band BELOW the stage — on-canvas text never enters it. */
.mg-cap{flex:none;font-size:10.5px;line-height:1.35;color:var(--muted,#9a93b5);background:rgba(10,7,20,.55);padding:5px 12px;border-top:1px solid rgba(255,255,255,.07)}
/* Legend: top band under the HUD, clear of the bottom timeline the canvas draws. */
.mg-leg{position:absolute;left:14px;top:54px;display:flex;flex-wrap:wrap;gap:4px 10px;font-size:10.5px;color:var(--muted,#9a93b5);background:rgba(10,7,20,.5);padding:2px 7px;border-radius:7px;pointer-events:none;max-width:calc(100% - 24px)}
.mg-leg i{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:4px;vertical-align:-1px}
/* Cramped stage: fold the HUD (narrow) and decorative legend (short) so they never collide
   with the control bar or the bottom timeline. Window title still names the panel. */
@container (max-width:300px){.mg-hud{display:none}}
@container (max-height:170px){.mg-leg{display:none}}
.mg-side{width:320px;max-width:60%;flex:none;display:flex;flex-direction:column;border-left:1px solid rgba(255,255,255,.07);background:linear-gradient(180deg,rgba(255,255,255,.04),rgba(255,255,255,.01));min-height:0;overflow:hidden}
.mg-sec{flex:none;padding:9px 11px;border-bottom:1px solid rgba(255,255,255,.06)}
.mg-seg{display:inline-flex;border:1px solid rgba(255,255,255,.12);border-radius:8px;overflow:hidden}
.mg-seg button{background:transparent;border:0;color:inherit;padding:4px 10px;cursor:pointer;opacity:.7;font:inherit}
.mg-seg button.on{background:rgba(124,92,255,.28);opacity:1;font-weight:600}
.mg-add{display:flex;gap:4px;margin-top:6px}
.mg-add select,.mg-add input{background:rgba(0,0,0,.25);color:inherit;border:1px solid rgba(255,255,255,.12);border-radius:7px;padding:4px 6px;font:inherit}
.mg-add input{flex:1;min-width:0}
.mg-go{background:linear-gradient(135deg,#8c5cff,#6a3bff);border:0;color:#fff;border-radius:7px;padding:4px 10px;font-weight:600;cursor:pointer}
.mg-chips{display:flex;flex-wrap:wrap;gap:4px;margin-top:6px}
.mg-chip{display:inline-flex;align-items:center;gap:4px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.1);border-radius:7px;padding:2px 6px;font-size:11px;cursor:pointer}
.mg-chip b{font-weight:700}
.mg-chip u{cursor:pointer;opacity:.6;text-decoration:none}.mg-chip u:hover{opacity:1;color:${SELL}}
.mg-kpis{display:grid;grid-template-columns:1fr 1fr;gap:6px}
.mg-kpi{padding:6px 8px;border-radius:9px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.06)}
.mg-kpi small{display:block;font-size:9.5px;letter-spacing:.5px;text-transform:uppercase;color:var(--muted,#9a93b5)}
.mg-kpi b{font-size:14px;font-variant-numeric:tabular-nums}
.mg-row2{display:grid;grid-template-columns:8px 1fr auto;gap:6px;align-items:center;padding:3px 2px;border-radius:6px;cursor:pointer;font-variant-numeric:tabular-nums}
.mg-row2:hover{background:rgba(255,255,255,.05)}
.mg-row2 i{width:8px;height:8px;border-radius:50%}
.mg-bars{height:6px;border-radius:4px;background:rgba(255,255,255,.06);overflow:hidden;display:flex}
.mg-bars u{display:block;height:100%}
.mg-scroll{flex:1 1 0;min-height:0;overflow-y:auto;overflow-x:hidden;display:flex;flex-direction:column}
.mg-list{flex:1 1 auto;padding:4px 10px 8px;min-height:0}
.mg-t{display:grid;grid-template-columns:54px 1fr auto;gap:6px;padding:4px 0;border-bottom:1px solid rgba(255,255,255,.05);font-variant-numeric:tabular-nums;animation:mgIn .35s ease}
.mg-t time{color:var(--muted,#9a93b5);font-size:10.5px}
.mg-t a{color:inherit;text-decoration:none}.mg-t a:hover{text-decoration:underline}
.mg-b{color:${BUY}}.mg-s{color:${SELL}}
.mg-empty{padding:16px 6px;color:var(--muted,#9a93b5);text-align:center}
.mg-hd{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:5px}
.mg-hd small{color:var(--muted,#9a93b5)}
.mg-foot{flex:none;padding:6px 10px;font-size:10px;line-height:1.35;color:var(--muted,#9a93b5);border-top:1px solid rgba(255,255,255,.06)}
/* Top 5 · verified-contract swaps */
.mg-top{display:flex;flex-direction:column;gap:2px}
.mg-vnote{font-size:10px;color:var(--muted,#9a93b5);margin:-1px 0 4px}
.mg-tv{display:grid;grid-template-columns:50px 1fr auto;gap:6px;align-items:center;padding:3px 0;border-bottom:1px solid rgba(255,255,255,.05);font-variant-numeric:tabular-nums;text-decoration:none;color:inherit}
.mg-tv:last-child{border-bottom:0}
.mg-tv time{color:var(--muted,#9a93b5);font-size:10px}
.mg-tv a,.mg-tv.mg-tvlink:hover{text-decoration:none}
a.mg-tv:hover{background:rgba(255,255,255,.05)}
.mg-tv .mg-sym{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mg-rank{display:inline-block;min-width:13px;color:var(--muted,#9a93b5);font-size:10px}
.mg-vflag{font-size:9.5px;margin-left:3px;opacity:.9}
.mg-vflag.ok{color:${BUY}}.mg-vflag.no{color:${SELL}}.mg-vflag.chk{color:var(--muted,#9a93b5)}
/* Long window title must ellipsize and never ride over the control buttons. */
.mini-win[data-key="coin-globe"] .mini-name{min-width:0;flex:1 1 auto}
.mini-win[data-key="coin-globe"] .mini-title button{flex:0 0 auto}
@keyframes mgIn{from{opacity:0;transform:translateX(6px)}to{opacity:1;transform:none}}
`;

function build(body: HTMLElement): () => void {
  const cfg = load();
  const save = () => {
    try {
      localStorage.setItem(STORE, JSON.stringify(cfg));
    } catch {
      /* full */
    }
  };

  body.innerHTML = `<div class="mg"><div class="mg-stagecol"><div class="mg-stage"><canvas></canvas>
<div class="mg-topbar"><div class="mg-hud"><b>Meme-coin flow</b><span data-k="sub">live on-chain swaps</span></div>
<div class="mg-bar"><button data-mode="globe" title="3D globe">Globe</button><button data-mode="map" title="Flat world map">Map</button><button data-act="spin" title="Auto-rotate">Spin</button><label style="align-self:center;color:var(--muted);font-size:10px;padding:0 2px 0 6px">Min</label><select data-k="min" title="Hide swaps below this size">${MINS.map((v) => `<option value="${v}">${v ? usd(v) : 'All'}</option>`).join('')}</select></div></div>
<div class="mg-leg"><span><i style="background:${BUY}"></i>Buy</span><span><i style="background:${SELL}"></i>Sell</span><span>● = blockchain node</span></div></div>
<div class="mg-cap">⚠ ${esc(CAPTION)}</div></div>
<div class="mg-side">
<div class="mg-scroll">
<div class="mg-sec"><div class="mg-hd"><b>Coins</b><span class="mg-seg"><button data-src="auto" title="Coins you track + the last coin you opened">Auto</button><button data-src="manual" title="Pick coins by address">Manual</button></span></div>
<div data-k="coinctl"></div><div class="mg-chips" data-k="chips"></div></div>
<div class="mg-sec"><div class="mg-kpis" data-k="kpis"></div></div>
<div class="mg-sec"><div class="mg-hd"><b>Top 5 · verified contracts</b><small>5 min</small></div><div class="mg-vnote">Largest swaps whose token contract passed the on-chain verification scan — verified-contract coins only.</div><div class="mg-top" data-k="top5"></div></div>
<div class="mg-sec"><div class="mg-hd"><b>By chain</b><small>5 min</small></div><div data-k="chains"></div></div>
<div class="mg-list"><div class="mg-hd"><b>Recent swaps</b><small>all tracked · click → explorer</small></div><div data-k="tape"></div></div>
</div>
<div class="mg-foot">GeckoTerminal on-chain trades · polled ~8 s · dedup by tx · not financial advice</div></div></div>`;

  const winEl = body.closest<HTMLElement>('.mini-win');
  if (winEl && winEl.offsetWidth < 1000) winEl.style.width = `${Math.min(1200, innerWidth - 40)}px`;
  if (winEl && winEl.offsetHeight < 600) winEl.style.height = `${Math.min(700, innerHeight - 70)}px`;

  const canvas = body.querySelector('canvas')!;
  const g = canvas.getContext('2d')!;
  const $ = (k: string) => body.querySelector<HTMLElement>(`[data-k="${k}"]`)!;
  const land = landPoints();
  const stars = Array.from({ length: 130 }, () => [Math.random(), Math.random(), Math.random() * 1.1 + 0.2]);

  let coins: MemeCoin[] = [];
  const pulses: Pulse[] = [];
  const arcs: Arc[] = [];
  let stream: MemeFlowStream | undefined;
  const anchors = new Map<string, ReturnType<typeof coinAnchor>>();
  const anchorOf = (c: { chainId: string; address: string }) => {
    const k = `${c.chainId}:${c.address.toLowerCase()}`;
    let a = anchors.get(k);
    if (!a) ((a = coinAnchor(c)), anchors.set(k, a));
    return a;
  };

  // ── Contract verification (resolved ONCE per token via the shared explorer scan, then cached) ──
  type VState = 'checking' | 'verified' | 'unverified';
  const verifyCache = new Map<string, { state: VState; reason: string }>();
  const vstate = (c: { chainId: string; address: string }): VState => verifyCache.get(tokenKey(c.chainId, c.address))?.state ?? 'checking';
  const isCoinVerified = (c: { chainId: string; address: string }): boolean => vstate(c) === 'verified';
  /** Kick off (once) the same on-chain verification the Auto-entry scanner uses: scanExplorer → interpretVerification. */
  const resolveVerification = (coin: MemeCoin): void => {
    const key = tokenKey(coin.chainId, coin.address);
    if (verifyCache.has(key)) return;
    verifyCache.set(key, { state: 'checking', reason: 'Scanning the contract on its chain explorer…' });
    void scanExplorer(coin.address, { chainId: coin.chainId })
      .then((rep) => {
        const v = interpretVerification(rep);
        verifyCache.set(key, { state: v.verified ? 'verified' : 'unverified', reason: v.reason });
      })
      .catch((e) => verifyCache.set(key, { state: 'unverified', reason: `Verification scan failed: ${e instanceof Error ? e.message : String(e)}` }))
      .finally(() => renderPanel());
  };
  const vflag = (c: { chainId: string; address: string }): string => {
    const s = verifyCache.get(tokenKey(c.chainId, c.address));
    if (!s || s.state === 'checking') return `<span class="mg-vflag chk" title="Scanning the contract on its chain explorer…">verifying…</span>`;
    if (s.state === 'verified') return `<span class="mg-vflag ok" title="${esc(s.reason)}">✓ verified</span>`;
    return `<span class="mg-vflag no" title="${esc(s.reason)}">✗ unverified</span>`;
  };

  const onTrade = (t: MemeTrade) => {
    if (t.usd < cfg.minUsd) return;
    const a = anchorOf(t);
    const size = Math.max(2, Math.log10(Math.max(10, t.usd)) * 2.6 - 2);
    pulses.push({ v: a.v, t0: performance.now(), life: 2200, color: t.kind === 'buy' ? BUY : SELL, size });
    if (arcs.length < 60) {
      const sp = scatterPoint(t.wallet);
      arcs.push({ a: a.v, b: toVec(sp.lat, sp.lon), t0: performance.now(), color: t.kind === 'buy' ? '#7ff5c9' : '#ff9aa9' });
    }
  };

  const currentWatch = (): Array<{ chainId: string; address: string; symbol: string }> => {
    const w = readWatchlist();
    const list = [...w];
    if (lastOpened && !list.some((x) => x.chainId === lastOpened!.chainId && x.address.toLowerCase() === lastOpened!.address.toLowerCase())) list.unshift({ ...lastOpened, symbol: '' });
    return list;
  };

  let reloadToken = 0;
  async function reload(): Promise<void> {
    const my = ++reloadToken;
    stream?.stop();
    pulses.length = arcs.length = 0;
    $('sub').textContent = 'resolving pools…';
    const want = cfg.source === 'manual' ? cfg.manual : currentWatch();
    const base = want.length ? want : DEFAULT_MEME_COINS;
    const resolved = await resolveCoins(base);
    if (my !== reloadToken) return; // superseded
    coins = resolved;
    anchors.clear();
    for (const c of coins) resolveVerification(c); // resolve each tracked coin's contract verification once (cached)
    stream = new MemeFlowStream(coins, { minUsd: cfg.minUsd, onTrade });
    stream.start(8_000);
    $('sub').textContent = coins.length ? `${coins.length} coin${coins.length === 1 ? '' : 's'} · live` : 'no pools found';
    renderPanel();
  }

  // ── Projection (orthographic globe / equirectangular map, cross-faded) ──
  let lon0 = -20, lat0 = 16, zoom = 1, lastInput = 0;
  let modeK = cfg.mode === 'map' ? 1 : 0;
  let W = 0, H = 0, R = 0, cx = 0, cy = 0, sl0 = 0, cl0 = 1, sp0 = 0, cp0 = 1, mw = 0, mh = 0;
  const P = [0, 0, 0];
  const rot = (x: number, y: number, z: number) => {
    const x1 = x * cl0 + z * sl0;
    const z1 = -x * sl0 + z * cl0;
    P[0] = -x1;
    P[1] = y * cp0 - z1 * sp0;
    P[2] = y * sp0 + z1 * cp0;
  };
  const scr = (v: V3, alt = 0) => {
    const k = 1 + alt;
    rot(v[0], v[1], v[2]);
    const gx = cx + P[0] * R * k, gy = cy - P[1] * R * k, gz = P[2], gr = Math.hypot(P[0], P[1]) * k;
    if (modeK <= 0) return { x: gx, y: gy, z: gz, ok: gz > 0 || gr > 1 };
    const lat = Math.asin(Math.max(-1, Math.min(1, v[1]))) / D2R;
    let lon = Math.atan2(v[2], v[0]) / D2R - lon0;
    lon = ((((lon + 180) % 360) + 360) % 360) - 180;
    const mx = cx + (lon / 360) * mw, my = cy - (lat / 180) * mh - alt * mh * 0.9;
    if (modeK >= 1) return { x: mx, y: my, z: 1, ok: true };
    const f = modeK;
    return { x: gx + (mx - gx) * f, y: gy + (my - gy) * f, z: gz + (1 - gz) * f, ok: gz > 0 || f > 0.5 };
  };

  const nodeScreen = new Map<string, { x: number; y: number; ok: boolean; label: string; color: string }>();

  const frame = (now: number) => {
    const dpr = devicePixelRatio || 1;
    const cw = canvas.clientWidth, ch = canvas.clientHeight;
    if (!cw || !ch) return;
    if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
      canvas.width = Math.round(cw * dpr);
      canvas.height = Math.round(ch * dpr);
    }
    const target = cfg.mode === 'map' ? 1 : 0;
    modeK += (target - modeK) * 0.12;
    if (Math.abs(target - modeK) < 0.002) modeK = target;
    W = cw; H = ch;
    const tlH = 44;
    cx = W / 2; cy = (H - tlH) / 2 + 6;
    R = Math.min(W, H - tlH) * 0.42 * zoom;
    mw = Math.min(W - 24, (H - tlH - 30) * 2) * zoom; mh = mw / 2;
    if (cfg.spin && now - lastInput > 3500) lon0 -= 0.04;
    const lr = (lon0 - 90) * D2R;
    const latV = lat0 * (1 - modeK);
    sl0 = Math.sin(lr); cl0 = Math.cos(lr);
    sp0 = Math.sin(latV * D2R); cp0 = Math.cos(latV * D2R);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);

    for (const [sx0, sy0, s] of stars) {
      g.fillStyle = `rgba(210,200,255,${(0.14 + 0.32 * Math.abs(Math.sin(now / 1800 + sx0 * 40))) * (1 - modeK * 0.7)})`;
      g.fillRect(sx0 * W, sy0 * H, s, s);
    }
    const globeA = 1 - modeK;
    if (globeA > 0.01) {
      g.globalAlpha = globeA;
      const atm = g.createRadialGradient(cx, cy, R * 0.92, cx, cy, R * 1.22);
      atm.addColorStop(0, 'rgba(150,110,255,0.3)'); atm.addColorStop(0.4, 'rgba(120,90,255,0.1)'); atm.addColorStop(1, 'rgba(90,70,255,0)');
      g.fillStyle = atm; g.beginPath(); g.arc(cx, cy, R * 1.22, 0, Math.PI * 2); g.fill();
      const sea = g.createRadialGradient(cx - R * 0.35, cy - R * 0.4, R * 0.05, cx, cy, R);
      sea.addColorStop(0, '#2a2152'); sea.addColorStop(0.55, '#16113a'); sea.addColorStop(1, '#0a0820');
      g.fillStyle = sea; g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.fill();
      g.globalAlpha = 1;
    }
    if (modeK > 0.01) {
      g.globalAlpha = modeK;
      const x0 = cx - mw / 2, y0 = cy - mh / 2;
      const sea = g.createLinearGradient(0, y0, 0, y0 + mh);
      sea.addColorStop(0, '#1b1442'); sea.addColorStop(0.5, '#141035'); sea.addColorStop(1, '#0c0928');
      g.fillStyle = sea; g.beginPath(); g.roundRect(x0, y0, mw, mh, 14); g.fill();
      g.strokeStyle = 'rgba(170,150,255,0.22)'; g.lineWidth = 1; g.stroke();
      g.globalAlpha = 1;
    }

    // Graticule
    g.strokeStyle = 'rgba(160,140,255,0.07)'; g.lineWidth = 0.6;
    const line = (pts: V3[]) => {
      g.beginPath(); let prev: { x: number; y: number } | undefined;
      for (const v of pts) {
        const s = scr(v);
        if (!s.ok || s.z <= 0) { prev = undefined; continue; }
        if (prev && Math.abs(s.x - prev.x) < mw / 3 + R) g.lineTo(s.x, s.y); else g.moveTo(s.x, s.y);
        prev = s;
      }
      g.stroke();
    };
    for (let la = -60; la <= 60; la += 30) { const pts: V3[] = []; for (let lo = -180; lo <= 180; lo += 4) pts.push(toVec(la, lo)); line(pts); }
    for (let lo = -180; lo < 180; lo += 30) { const pts: V3[] = []; for (let la = -88; la <= 88; la += 4) pts.push(toVec(la, lo)); line(pts); }

    // Land
    const ds = Math.max(1, (modeK > 0.5 ? mw / 520 : R / 230));
    for (let i = 0; i < land.length; i += 3) {
      const v: V3 = [land[i], land[i + 1], land[i + 2]];
      const s = scr(v);
      if (s.z <= 0.02) continue;
      const a = 0.26 + 0.5 * s.z;
      g.fillStyle = `rgba(150,135,215,${a.toFixed(3)})`;
      g.fillRect(s.x - ds / 2, s.y - ds / 2, ds, ds);
    }
    if (globeA > 0.01) {
      g.globalAlpha = globeA;
      g.strokeStyle = 'rgba(170,150,255,0.32)'; g.lineWidth = 1.2;
      g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.stroke();
      g.globalAlpha = 1;
    }

    // Decorative counterparty arcs
    for (let i = arcs.length - 1; i >= 0; i--) {
      const ar = arcs[i];
      const age = (now - ar.t0) / 2400;
      if (age >= 1.3) { arcs.splice(i, 1); continue; }
      const dot = Math.max(-1, Math.min(1, ar.a[0] * ar.b[0] + ar.a[1] * ar.b[1] + ar.a[2] * ar.b[2]));
      const om = Math.acos(dot) || 1e-6;
      const lift = 0.08 + 0.3 * (om / Math.PI);
      const head = Math.min(1, age), tail = Math.max(0, head - 0.5);
      const fade = age > 1 ? 1 - (age - 1) / 0.3 : 1;
      g.lineWidth = 1.5; g.lineCap = 'round';
      let prev: { x: number; y: number } | undefined;
      const N = 42;
      for (let j = 0; j <= N; j++) {
        const f = tail + ((head - tail) * j) / N;
        const s1 = Math.sin((1 - f) * om) / Math.sin(om), s2 = Math.sin(f * om) / Math.sin(om);
        const s = scr([ar.a[0] * s1 + ar.b[0] * s2, ar.a[1] * s1 + ar.b[1] * s2, ar.a[2] * s1 + ar.b[2] * s2], lift * Math.sin(Math.PI * f));
        if (!s.ok || (prev && Math.abs(s.x - prev.x) > mw / 2 && modeK > 0.5)) { prev = s.ok ? s : undefined; continue; }
        if (prev) { g.strokeStyle = ar.color; g.globalAlpha = fade * (j / N) * 0.8; g.beginPath(); g.moveTo(prev.x, prev.y); g.lineTo(s.x, s.y); g.stroke(); }
        prev = s;
      }
      g.globalAlpha = 1;
    }

    // Pulses at chain nodes
    for (let i = pulses.length - 1; i >= 0; i--) {
      const p = pulses[i];
      const k = (now - p.t0) / p.life;
      if (k >= 1) { pulses.splice(i, 1); continue; }
      const s = scr(p.v, 0.01 + k * 0.05);
      if (s.z <= 0) continue;
      g.globalAlpha = (1 - k) * (0.4 + 0.6 * s.z);
      g.strokeStyle = p.color; g.lineWidth = 2 * (1 - k) + 0.5;
      g.beginPath(); g.arc(s.x, s.y, p.size * (0.4 + k * 2.4), 0, Math.PI * 2); g.stroke();
      const top = scr(p.v, 0.02 + k * 0.18);
      g.strokeStyle = p.color; g.lineWidth = 1.6;
      g.beginPath(); g.moveTo(s.x, s.y); g.lineTo(top.x, top.y); g.stroke();
      g.fillStyle = p.color;
      g.beginPath(); g.arc(top.x, top.y, Math.max(1, p.size * 0.36 * (1 - k * 0.5)), 0, Math.PI * 2); g.fill();
    }
    g.globalAlpha = 1;

    // Chain nodes (labelled)
    nodeScreen.clear();
    g.font = '700 10.5px system-ui, sans-serif';
    const chainsSeen = new Map<string, { v: V3; color: string; label: string }>();
    for (const c of coins) {
      const a = anchorOf(c);
      if (!chainsSeen.has(c.chainId)) chainsSeen.set(c.chainId, { v: a.v, color: a.color, label: a.label });
    }
    for (const [id, nd] of chainsSeen) {
      const s = scr(nd.v, 0.004);
      nodeScreen.set(id, { x: s.x, y: s.y, ok: s.z > 0.02, label: nd.label, color: nd.color });
      if (s.z <= 0.02) continue;
      const glow = g.createRadialGradient(s.x, s.y, 0, s.x, s.y, 15);
      glow.addColorStop(0, nd.color + 'cc'); glow.addColorStop(1, nd.color + '00');
      g.fillStyle = glow; g.beginPath(); g.arc(s.x, s.y, 15, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#fff'; g.beginPath(); g.arc(s.x, s.y, 3, 0, Math.PI * 2); g.fill();
      if (s.z > 0.25) {
        const w = g.measureText(nd.label).width + 10;
        g.fillStyle = 'rgba(10,7,20,.6)'; g.fillRect(s.x + 7, s.y - 16, w, 14);
        g.fillStyle = nd.color; g.fillText(nd.label, s.x + 11, s.y - 5);
      }
    }

    // Buy/sell timeline (last 2 min)
    drawTimeline(now, tlH);
  };

  let tlCache: { buy: Float64Array; sell: Float64Array } = { buy: new Float64Array(120), sell: new Float64Array(120) };
  let tlAt = 0;
  const drawTimeline = (now: number, tlH: number) => {
    if (now - tlAt > 1000 && stream) { tlCache = stream.timeline(1000, 120); tlAt = now; }
    const { buy, sell } = tlCache;
    const tx = 14, tw = W - 28, ty = H - tlH / 2 - 2, th = tlH / 2 - 6;
    let mx = 1;
    for (let i = 0; i < buy.length; i++) mx = Math.max(mx, buy[i], sell[i]);
    g.fillStyle = 'rgba(16,10,30,.55)'; g.beginPath(); g.roundRect(tx - 6, ty - th - 8, tw + 12, th * 2 + 16, 10); g.fill();
    const bw = tw / buy.length;
    for (let i = 0; i < buy.length; i++) {
      const hb = (buy[i] / mx) * th, hs = (sell[i] / mx) * th;
      const a = 0.35 + 0.65 * (i / buy.length);
      g.fillStyle = `rgba(43,217,159,${a})`; g.fillRect(tx + i * bw, ty - hb, Math.max(1, bw - 1), hb);
      g.fillStyle = `rgba(255,93,115,${a})`; g.fillRect(tx + i * bw, ty, Math.max(1, bw - 1), hs);
    }
    g.fillStyle = 'rgba(255,255,255,.12)'; g.fillRect(tx, ty, tw, 1);
    g.fillStyle = 'rgba(210,200,235,.6)'; g.font = '600 9.5px system-ui, sans-serif';
    g.fillText('Buy vs sell USD · last 2 min', tx, ty - th - 1);
    g.textAlign = 'right'; g.fillText(`peak ${usd(mx)}/s`, tx + tw, ty - th - 1); g.textAlign = 'left';
  };

  let raf = 0;
  const loop = (now: number) => {
    raf = requestAnimationFrame(loop);
    if (document.hidden) return;
    frame(now);
  };
  raf = requestAnimationFrame(loop);

  // ── Drag / zoom ──
  let drag: { x: number; y: number; lon: number; lat: number } | undefined;
  canvas.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, lon: lon0, lat: lat0 }; canvas.setPointerCapture(e.pointerId); lastInput = performance.now(); });
  canvas.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const k = cfg.mode === 'map' ? 360 / Math.max(200, mw) : 180 / (Math.PI * Math.max(60, R));
    lon0 = drag.lon - (e.clientX - drag.x) * k;
    lat0 = Math.max(-70, Math.min(70, drag.lat + (e.clientY - drag.y) * k));
    lastInput = performance.now();
  });
  canvas.addEventListener('pointerup', () => (drag = undefined));
  canvas.addEventListener('wheel', (e) => { e.preventDefault(); zoom = Math.max(0.6, Math.min(3, zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1))); lastInput = performance.now(); }, { passive: false });

  // ── Panel ──
  const renderControls = () => {
    body.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === cfg.mode));
    body.querySelector('[data-act="spin"]')?.classList.toggle('on', cfg.spin);
    body.querySelectorAll<HTMLButtonElement>('[data-src]').forEach((b) => b.classList.toggle('on', b.dataset.src === cfg.source));
    $('min').querySelectorAll('option').forEach((o) => ((o as HTMLOptionElement).selected = Number((o as HTMLOptionElement).value) === cfg.minUsd));
    $('coinctl').innerHTML = cfg.source === 'manual'
      ? `<div class="mg-add"><select data-k="mchain">${['solana', 'ethereum', 'bsc', 'base', 'arbitrum', 'polygon', 'optimism', 'linea'].map((c) => `<option value="${c}">${esc(chainOf(c).label)}</option>`).join('')}</select><input data-k="maddr" placeholder="Token address"><button class="mg-go" data-act="add">Add</button></div>`
      : `<div style="font-size:11px;color:var(--muted)">Your watchlist (★) and the last coin you opened. Star tokens in the Scanner to add them.</div>`;
  };

  const renderChips = () => {
    const list = cfg.source === 'manual' ? cfg.manual : coins;
    const byCoin = totalsByCoin(stream?.trades ?? []);
    $('chips').innerHTML = list.length
      ? list.map((c) => {
          const t = byCoin.get(`${c.chainId}:${c.address.toLowerCase()}`);
          const v = t ? t.buy + t.sell : 0;
          return `<span class="mg-chip" data-open="${esc(c.chainId)}|${esc(c.address)}" title="${esc(c.symbol || short(c.address))} on ${esc(chainOf(c.chainId).label)}${t ? ` · ${usd(v)} in ${t.n} swaps (5 min)` : ''} · click to open in the Coin scanner"><i style="width:7px;height:7px;border-radius:50%;background:${chainNode(c.chainId).color};display:inline-block"></i><b>${esc(c.symbol || short(c.address))}</b> <span style="color:var(--muted);font-size:10px">${v ? usd(v) : esc(chainOf(c.chainId).label)}</span>${vflag(c)}${cfg.source === 'manual' ? `<u data-rm="${esc(c.chainId)}|${esc(c.address)}" title="Remove">✕</u>` : ''}</span>`;
        }).join('')
      : '<span style="font-size:11px;color:var(--muted)">No coins yet.</span>';
  };

  const renderTop5 = () => {
    const el = $('top5');
    const top = topVerifiedSwaps(stream?.trades ?? [], isCoinVerified, 5, { windowMs: VERIFY_WINDOW_MS });
    if (top.length) {
      el.innerHTML = top
        .map((t, i) => {
          const u = txUrl(t.chainId, t.txHash);
          const inner = `<time>${hhmmss(t.ts)}</time><span class="mg-sym"><span class="mg-rank">#${i + 1}</span><b style="color:${chainNode(t.chainId).color}">${esc(t.symbol || short(t.address))}</b> <span class="${t.kind === 'buy' ? 'mg-b' : 'mg-s'}">${t.kind === 'buy' ? 'BUY' : 'SELL'}</span> <span style="color:var(--muted)">${esc(short(t.wallet))}</span></span><b class="${t.kind === 'buy' ? 'mg-b' : 'mg-s'}">${usd(t.usd)}</b>`;
          return u ? `<a class="mg-tv" href="${esc(u)}" target="_blank" rel="noopener noreferrer" title="Open this tx on the chain explorer">${inner}</a>` : `<div class="mg-tv">${inner}</div>`;
        })
        .join('');
      return;
    }
    const tracked = cfg.source === 'manual' ? cfg.manual : coins;
    const anyChecking = tracked.some((c) => vstate(c) === 'checking');
    const anyVerified = tracked.some((c) => vstate(c) === 'verified');
    el.innerHTML = `<div class="mg-empty">${anyChecking && !anyVerified ? 'Checking contracts…' : 'No verified-contract swaps yet'}</div>`;
  };

  const renderPanel = () => {
    renderChips();
    renderTop5();
    const byChain = totalsByChain(stream?.trades ?? []);
    let buy = 0, sell = 0, n = 0;
    for (const t of byChain.values()) { buy += t.buy; sell += t.sell; n += t.n; }
    const vol = buy + sell;
    $('kpis').innerHTML = [
      ['Swaps', String(n), ''],
      ['Volume', vol ? usd(vol) : '—', ''],
      ['Buy share', vol ? `<span style="color:${buy / vol >= 0.5 ? BUY : SELL}">${((buy / vol) * 100).toFixed(0)}%</span>` : '—', ''],
      ['Coins', String(coins.length), ''],
    ].map(([k, v]) => `<div class="mg-kpi"><small>${k}</small><b>${v}</b></div>`).join('');
    const max = Math.max(1, ...[...byChain.values()].map((t) => t.buy + t.sell));
    $('chains').innerHTML = [...byChain.entries()].sort((a, b) => (b[1].buy + b[1].sell) - (a[1].buy + a[1].sell)).map(([id, t]) => {
      const nd = chainNode(id);
      const v = t.buy + t.sell;
      return `<div class="mg-row2"><i style="background:${nd.color}"></i><div class="mg-bars"><u style="width:${((t.buy / max) * 100).toFixed(1)}%;background:${BUY}"></u><u style="width:${((t.sell / max) * 100).toFixed(1)}%;background:${SELL}"></u></div><em style="font-style:normal;color:var(--muted)">${usd(v)}</em></div><div style="font-size:10px;color:var(--muted);margin:-2px 0 2px 14px">${esc(nd.label)}</div>`;
    }).join('') || '<div style="font-size:11px;color:var(--muted)">Waiting for swaps…</div>';
    const trades = (stream?.trades ?? []).slice(0, 80);
    $('tape').innerHTML = trades.length
      ? trades.map((t) => {
          const u = txUrl(t.chainId, t.txHash);
          const inner = `<time>${hhmmss(t.ts)}</time><span><b style="color:${chainNode(t.chainId).color}">${esc(t.symbol || short(t.address))}</b> <span class="${t.kind === 'buy' ? 'mg-b' : 'mg-s'}">${t.kind === 'buy' ? 'BUY' : 'SELL'}</span> <span style="color:var(--muted)">${esc(short(t.wallet))}</span></span><b class="${t.kind === 'buy' ? 'mg-b' : 'mg-s'}">${usd(t.usd)}</b>`;
          return u ? `<a class="mg-t" href="${esc(u)}" target="_blank" rel="noopener noreferrer">${inner}</a>` : `<div class="mg-t">${inner}</div>`;
        }).join('')
      : '<div class="mg-empty">Waiting for on-chain swaps…</div>';
  };
  const panelTimer = setInterval(renderPanel, 900);

  const onClick = (e: Event) => {
    const open = (e.target as HTMLElement).closest<HTMLElement>('[data-open]')?.dataset.open;
    const rm = (e.target as HTMLElement).closest<HTMLElement>('[data-rm]')?.dataset.rm;
    if (rm) {
      const [chainId, address] = rm.split('|');
      cfg.manual = cfg.manual.filter((m) => !(m.chainId === chainId && m.address.toLowerCase() === address.toLowerCase()));
      save();
      void reload();
      return;
    }
    if (open && !(e.target as HTMLElement).closest('[data-rm]')) {
      const [chainId, address] = open.split('|');
      document.dispatchEvent(new CustomEvent('trademax:coin-open', { detail: { chainId, address } }));
      return;
    }
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-mode],[data-act],[data-src]');
    if (!b) return;
    const d = b.dataset;
    if (d.mode) { cfg.mode = d.mode as Settings['mode']; save(); renderControls(); return; }
    if (d.act === 'spin') { cfg.spin = !cfg.spin; save(); renderControls(); return; }
    if (d.src && (d.src === 'auto' || d.src === 'manual')) { cfg.source = d.src; save(); renderControls(); void reload(); return; }
    if (d.act === 'add') {
      const chain = ($('coinctl').querySelector('[data-k="mchain"]') as HTMLSelectElement)?.value || 'solana';
      const addrEl = $('coinctl').querySelector('[data-k="maddr"]') as HTMLInputElement;
      const address = (addrEl?.value ?? '').trim();
      if (!address) return;
      if (!cfg.manual.some((m) => m.chainId === chain && m.address.toLowerCase() === address.toLowerCase())) {
        cfg.manual = [...cfg.manual, { chainId: chain, address, symbol: '', poolAddress: '' }];
        if (addrEl) addrEl.value = '';
        save();
        void reload();
      }
    }
  };
  const onChange = (e: Event) => {
    const t = e.target as HTMLSelectElement;
    if (t.dataset.k !== 'min') return;
    cfg.minUsd = Number(t.value) || 0;
    if (stream) stream.minUsd = cfg.minUsd;
    save();
    renderPanel();
  };
  body.addEventListener('click', onClick);
  body.addEventListener('change', onChange);

  // React to the user opening a coin elsewhere, or editing the watchlist.
  const onCoinOpen = (e: Event) => {
    const d = (e as CustomEvent<{ chainId?: string; address?: string }>).detail;
    if (d?.chainId && d.address) {
      lastOpened = { chainId: d.chainId, address: d.address };
      if (cfg.source === 'auto') void reload();
    }
  };
  document.addEventListener('trademax:coin-open', onCoinOpen);

  // Globe / Map ribbon buttons on an already-open window.
  const onMode = (e: Event) => {
    const m = (e as CustomEvent<{ mode?: string }>).detail?.mode;
    if (m !== 'globe' && m !== 'map') return;
    cfg.mode = m;
    save();
    renderControls();
  };
  document.addEventListener('trademax:coin-globe-mode', onMode);

  renderControls();
  void reload();

  return () => {
    cancelAnimationFrame(raf);
    clearInterval(panelTimer);
    stream?.stop();
    body.removeEventListener('click', onClick);
    body.removeEventListener('change', onChange);
    document.removeEventListener('trademax:coin-open', onCoinOpen);
    document.removeEventListener('trademax:coin-globe-mode', onMode);
  };
}

let mounted = false;
/** Registers the Meme-coin flow window and the Coin → Global flow ribbon group (Globe + Map). */
export function mountCoinGlobe(): void {
  if (mounted) return;
  mounted = true;
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key: 'coin-globe', title: '🌐 Meme-coin flow — live on-chain swaps', build } }));
  const open = (mode?: 'globe' | 'map') => {
    document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'coin-globe' } }));
    if (mode) {
      try {
        const cfg = load();
        cfg.mode = mode;
        localStorage.setItem(STORE, JSON.stringify(cfg));
      } catch {
        /* ignore */
      }
      setTimeout(() => document.dispatchEvent(new CustomEvent('trademax:coin-globe-mode', { detail: { mode } })), 0);
    }
  };

  // Remember the last coin opened in the Coin tab even before the window is first opened.
  document.addEventListener('trademax:coin-open', (e) => {
    const d = (e as CustomEvent<{ chainId?: string; address?: string }>).detail;
    if (d?.chainId && d.address) lastOpened = { chainId: d.chainId, address: d.address };
  });

  const pane = document.querySelector<HTMLElement>('[data-rpane="coin"]');
  if (!pane) return;
  const ensure = () => {
    if (pane.querySelector('[data-coinglobe]')) return;
    const grp = document.createElement('div');
    grp.className = 'rgroup';
    grp.dataset.coinglobe = '1';
    grp.id = 'fgGrpCoin'; // the Coin-tab "Global flow" group (the guided tour targets #fgGrpCoin)
    grp.innerHTML = `<div class="rrow">
<button class="rbig" data-cg="globe" title="3D globe of live meme-coin on-chain swaps: buys/sells per blockchain, sized by USD (positions are by chain, not geography)"><span>🌐</span>Globe</button>
<button class="rbig" data-cg="map" title="World-map view of the same live meme-coin on-chain swaps"><span>🗺</span>Map</button>
</div><div class="rcap">Global flow</div>`;
    grp.addEventListener('click', (e) => {
      const m = (e.target as HTMLElement).closest<HTMLElement>('[data-cg]')?.dataset.cg;
      if (m) open(m === 'map' ? 'map' : 'globe');
    });
    pane.append(grp);
  };
  ensure();
  // coinMount rebuilds the pane's innerHTML on mount: keep our group in place.
  new MutationObserver(ensure).observe(pane, { childList: true });
}
