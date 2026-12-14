/**
 * Stats → Global Flow: a live 3D Earth (or flat map) of where crypto orders trade right now, plus big-money tracking.
 *  - Trades at Binance, Coinbase, OKX, Bybit, Kraken, Bitstamp, Deribit (public feeds, no key): green = aggressive buy,
 *    red = aggressive sell, size = notional. Whale shockwaves, liquidation bursts, Deribit options ("contracts").
 *  - Impulse arcs: a whale print at one venue followed by a same-direction move at another, with the measured lag.
 *  - Day / night from the real sun; exchange sessions (NYSE, CME, LSE, JPX…) glow while open.
 *  - Users choose what they see: Globe / Map, layers, minimum size, side, venues, region, spin; saved locally.
 *  - Side panel: 5-min volume by venue, buy share, Coinbase premium, whale / liquidation / options / impulse tapes.
 * Data: src/stats/flowStreams.ts. Rendering: Canvas 2D (orthographic globe or equirectangular map, no WebGL).
 */
import { ASSETS, ChainWatch, DERIBIT_ASSETS, EXCHANGES, FEEDS, FlowHub, isOpen, MARKETS, netFlows, subSolar, VENUES, venueOf, whaleUsd, type Asset, type ChainTx, type FeedKey, type Impulse, type Liquidation, type Market, type OptionPrint, type Trade, type VenueId } from '../stats/flowStreams';
import { LAND_B64, LAND_H, LAND_W } from './globeLand';

const D2R = Math.PI / 180;
const BUY = '#2bd99f';
const SELL = '#ff5d73';
const LIQ = '#ff9f1a';
const OPT = '#b48cff';
const CHAIN = '#ffd166';
const FLOW = '#5ec8ff';
const COIN_COLORS: Record<string, string> = { BTC: '#f7931a', ETH: '#8c9eff', SOL: '#14f195', XRP: '#6fb7ff', DOGE: '#c2a633', BNB: '#f3ba2f', ADA: '#3c8dff', AVAX: '#e84142', LINK: '#4a7dff', LTC: '#b8c4d6', TON: '#0098ea', SUI: '#6fbcf0', PEPE: '#4caf50', TRX: '#ff4b4b' };
const coinColor = (a: string) => COIN_COLORS[a] ?? `hsl(${[...a].reduce((h, c) => h * 31 + c.charCodeAt(0), 7) % 360} 70% 62%)`;
const CHAIN_MIN = [1, 10, 25, 100, 500];
const STORE = 'trademax.globalFlow.v2';

const usd = (v: number) => (v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(0)}K` : `$${v.toFixed(0)}`);
const hhmmss = (ts: number) => new Date(ts).toTimeString().slice(0, 8);
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
const pxFmt = (p: number) => (p >= 1000 ? p.toLocaleString(undefined, { maximumFractionDigits: 1 }) : p >= 1 ? p.toFixed(3) : p.toFixed(5));

type V3 = [number, number, number];
const vec = (lat: number, lon: number): V3 => [Math.cos(lat * D2R) * Math.cos(lon * D2R), Math.sin(lat * D2R), Math.cos(lat * D2R) * Math.sin(lon * D2R)];

/** Land points (unit vectors + lat/lon in degrees), thinned toward the poles so dots stay evenly spaced. */
function landPoints(): { xyz: Float32Array; ll: Float32Array } {
  const bin = atob(LAND_B64);
  const xyz: number[] = [];
  const ll: number[] = [];
  for (let y = 0; y < LAND_H; y++) {
    const latD = 89.5 - y;
    const lat = latD * D2R;
    const step = Math.max(1, Math.round(1 / Math.max(0.05, Math.cos(lat))));
    for (let x = 0; x < LAND_W; x += step) {
      const i = y * LAND_W + x;
      if (!(bin.charCodeAt(i >> 3) & (1 << (i & 7)))) continue;
      const lonD = -179.5 + x;
      const lon = lonD * D2R;
      xyz.push(Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon));
      ll.push(latD, lonD);
    }
  }
  return { xyz: new Float32Array(xyz), ll: new Float32Array(ll) };
}

type Layer = 'flows' | 'trades' | 'whales' | 'liqs' | 'contracts' | 'impulses' | 'chain' | 'markets' | 'labels' | 'daynight';
const LAYERS: [Layer, string, string][] = [
  ['flows', 'Money flow', 'Animated streams from venues where sellers dominate to venues where buyers dominate (last 30 s)'],
  ['trades', 'Trades', 'Every trade as a pulse at its venue'],
  ['whales', 'Whales', 'Large prints as shockwaves'],
  ['liqs', 'Liqs', 'Forced liquidations (perpetuals)'],
  ['contracts', 'Options', 'Deribit options prints (BTC, ETH)'],
  ['impulses', 'Impulses', 'Whale print → follow-through at another venue'],
  ['chain', 'On-chain', 'Large Bitcoin transfers as a halo around the Earth'],
  ['markets', 'Markets', 'Stock and futures exchanges; glow = open'],
  ['labels', 'Labels', 'Venue and market names'],
  ['daynight', 'Day/night', 'Real sun position'],
];
const MIN_SIZES = [0, 10_000, 50_000, 250_000, 1_000_000];
const REGIONS: [string, number, number][] = [
  ['Americas', -85, 20],
  ['Europe', 10, 38],
  ['Asia', 115, 22],
];

interface Settings {
  mode: 'globe' | 'map';
  layers: Record<Layer, boolean>;
  minUsd: number;
  side: 'both' | 'buy' | 'sell';
  market: 'all' | Market;
  chainMin: number;
  feedsOff: FeedKey[];
  chainOn: boolean;
  hidden: VenueId[];
  spin: boolean;
  /** Coins streamed at once. */
  assets: Asset[];
  /** '' = all selected coins; otherwise only this coin is shown. */
  focus: Asset;
  tab: TabKey;
}
const DEFAULTS: Settings = {
  mode: 'globe',
  layers: { flows: true, trades: true, whales: true, liqs: true, contracts: true, impulses: true, chain: true, markets: true, labels: true, daynight: true },
  minUsd: 0,
  side: 'both',
  market: 'all',
  chainMin: 10,
  feedsOff: [],
  chainOn: true,
  hidden: [],
  spin: true,
  assets: ['BTC', 'ETH', 'SOL'],
  focus: '',
  tab: 'flows',
};
const SYM = /^[A-Z0-9]{2,12}$/;
const MAX_ASSETS = 12;
function loadSettings(): Settings {
  try {
    const s = JSON.parse(localStorage.getItem(STORE) ?? '{}') as Partial<Settings>;
    const old = (s as { asset?: string }).asset;
    const assets = (Array.isArray(s.assets) ? s.assets : old ? [old] : DEFAULTS.assets).filter((a) => typeof a === 'string' && SYM.test(a)).slice(0, MAX_ASSETS);
    return { ...DEFAULTS, ...s, layers: { ...DEFAULTS.layers, ...(s.layers ?? {}) }, assets: assets.length ? assets : DEFAULTS.assets, focus: assets.includes(s.focus as string) ? (s.focus as string) : '' };
  } catch {
    return { ...DEFAULTS };
  }
}

interface Pulse { v: V3; t0: number; life: number; color: string; size: number; ring: boolean }
interface Arc { a: V3; b: V3; t0: number; color: string; label: string }

const CSS = `
.fg{display:flex;height:100%;min-height:0;background:radial-gradient(120% 90% at 30% 20%,#0b1a33 0%,#050a14 55%,#02050b 100%);color:var(--text,#e8ecf3);font-size:12px}
.fg-stage{position:relative;flex:1;min-width:0;overflow:hidden}
.fg-stage canvas{position:absolute;inset:0;width:100%;height:100%;cursor:grab}
.fg-stage canvas:active{cursor:grabbing}
.fg-hud{position:absolute;left:14px;top:12px;pointer-events:none}
.fg-hud b{display:block;font-size:17px;letter-spacing:.3px}
.fg-hud span{color:var(--muted,#8b93a5);font-size:11px;font-variant-numeric:tabular-nums}
.fg-bar{position:absolute;right:10px;top:10px;display:flex;flex-direction:column;align-items:flex-end;gap:6px;max-width:calc(100% - 180px)}
.fg-grp{display:flex;gap:3px;flex-wrap:wrap;justify-content:flex-end;padding:3px;border-radius:10px;background:rgba(8,14,26,.62);border:1px solid rgba(255,255,255,.08);backdrop-filter:blur(8px);box-shadow:0 6px 18px rgba(0,0,0,.35)}
.fg-grp button,.fg-grp select{padding:3px 8px;font-size:11px;border-radius:7px;border:1px solid transparent;background:transparent;color:var(--muted,#8b93a5)}
.fg-grp button.on{color:var(--text,#e8ecf3);background:linear-gradient(180deg,rgba(255,255,255,.14),rgba(255,255,255,.05));border-color:rgba(255,255,255,.14)}
.fg-grp button:hover{color:var(--text,#e8ecf3)}
.fg-grp select{background:rgba(255,255,255,.06);color:var(--text,#e8ecf3);border-color:rgba(255,255,255,.1)}
.fg-grp label{font-size:10px;color:var(--muted,#8b93a5);align-self:center;padding:0 2px 0 6px}
.fg-feeds{position:absolute;right:10px;top:46px;z-index:2;width:250px;padding:10px 12px;border-radius:12px;background:rgba(8,14,26,.9);border:1px solid rgba(255,255,255,.12);box-shadow:0 14px 34px rgba(0,0,0,.55);backdrop-filter:blur(10px);display:none;animation:fgIn .2s ease}
.fg-feeds.on{display:block}
.fg-feeds h5{margin:0 0 6px;font-size:11px;letter-spacing:.6px;text-transform:uppercase;color:var(--muted,#8b93a5)}
.fg-feeds label{display:flex;align-items:center;gap:8px;padding:3px 0;font-size:12px;cursor:pointer}
.fg-feeds small{display:block;margin-top:6px;font-size:10px;color:var(--muted,#8b93a5)}
.fg-leg{position:absolute;left:14px;bottom:62px;display:flex;gap:12px;flex-wrap:wrap;font-size:10.5px;color:var(--muted,#8b93a5);pointer-events:none}
.fg-leg i{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:5px;vertical-align:-1px}
.fg-tip{position:absolute;pointer-events:none;min-width:150px;padding:8px 10px;border-radius:10px;background:rgba(8,14,26,.86);border:1px solid rgba(255,255,255,.12);box-shadow:0 10px 26px rgba(0,0,0,.5);backdrop-filter:blur(8px);font-size:11px;line-height:1.5;opacity:0;transform:translateY(4px);transition:opacity .15s,transform .15s}
.fg-tip.on{opacity:1;transform:none}
.fg-tip b{font-size:12.5px}
.fg-tip span{color:var(--muted,#8b93a5)}
.fg-side{width:310px;flex:none;display:flex;flex-direction:column;border-left:1px solid rgba(255,255,255,.07);background:linear-gradient(180deg,rgba(255,255,255,.04),rgba(255,255,255,.01));backdrop-filter:blur(8px);min-height:0}
.fg-sec{padding:10px 12px;border-bottom:1px solid rgba(255,255,255,.06)}
.fg-assets{display:flex;gap:4px;flex-wrap:wrap}
.fg-assets button{flex:1 0 auto;min-width:44px;padding:5px 6px;border-radius:8px;font-weight:700;font-size:11px}
.fg-feeds .fg-ac{display:grid;grid-template-columns:1fr 1fr 1fr;gap:0 6px;margin-bottom:6px}
.fg-feeds .fg-add{display:flex;gap:4px;margin:4px 0 8px}
.fg-feeds .fg-add input{flex:1;min-width:0;padding:4px 6px;border-radius:7px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.14);color:inherit;font-size:12px;text-transform:uppercase}
.fg-feeds{max-height:calc(100% - 60px);overflow:auto}
.fg-assets button.on{background:linear-gradient(180deg,rgba(245,179,1,.28),rgba(245,179,1,.1));border-color:rgba(245,179,1,.6)}
.fg-kpis{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:8px}
.fg-kpi{padding:6px 8px;border-radius:9px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.06)}
.fg-kpi small{display:block;font-size:9.5px;letter-spacing:.6px;text-transform:uppercase;color:var(--muted,#8b93a5)}
.fg-kpi b{font-size:14px;font-variant-numeric:tabular-nums}
.fg-v{display:grid;grid-template-columns:10px 64px 1fr 62px;gap:6px;align-items:center;padding:3px 4px;margin:0 -4px;border-radius:6px;font-variant-numeric:tabular-nums;cursor:pointer}
.fg-v:hover{background:rgba(255,255,255,.05)}
.fg-v i{width:8px;height:8px;border-radius:50%}
.fg-v .bar{height:7px;border-radius:4px;background:rgba(255,255,255,.06);overflow:hidden;display:flex}
.fg-v .bar u{display:block;height:100%;transition:width .5s ease}
.fg-v em{font-style:normal;text-align:right;color:var(--muted,#8b93a5);font-size:11px}
.fg-v.off{opacity:.45}
.fg-v.hid{opacity:.3;text-decoration:line-through}
.fg-hint{font-size:10px;color:var(--muted,#8b93a5);margin-top:4px}
.fg-tabs{display:flex;gap:2px;padding:8px 12px 0}
.fg-tabs button{flex:1;padding:4px 0;font-size:11px;border-radius:7px 7px 0 0;opacity:.6}
.fg-tabs button.on{opacity:1;background:rgba(255,255,255,.07)}
.fg-list{flex:1;overflow:auto;padding:4px 12px 10px;min-height:0}
.fg-row{display:grid;grid-template-columns:52px 1fr auto;gap:6px;padding:4px 0;border-bottom:1px solid rgba(255,255,255,.04);font-variant-numeric:tabular-nums;animation:fgIn .35s ease}
.fg-row time{color:var(--muted,#8b93a5);font-size:10.5px}
.fg-row .b{color:${BUY}}.fg-row .s{color:${SELL}}.fg-row .l{color:${LIQ}}.fg-row .o{color:${OPT}}
.fg-empty{padding:16px 0;color:var(--muted,#8b93a5);text-align:center}
.fg-foot{padding:6px 12px;font-size:10px;color:var(--muted,#8b93a5);border-top:1px solid rgba(255,255,255,.06)}
@keyframes fgIn{from{opacity:0;transform:translateX(6px)}to{opacity:1;transform:none}}
`;

type TabKey = 'flows' | 'whales' | 'liqs' | 'options' | 'impulses' | 'chain' | 'sessions';
const TABS: [TabKey, string][] = [['flows', 'Flow'], ['whales', 'Whales'], ['liqs', 'Liqs'], ['options', 'Options'], ['impulses', 'Impulses'], ['chain', 'On-chain'], ['sessions', 'Markets']];

function build(body: HTMLElement): () => void {
  const cfg = loadSettings();
  const save = () => {
    try {
      localStorage.setItem(STORE, JSON.stringify(cfg));
    } catch {
      /* storage full / blocked */
    }
  };
  body.innerHTML = `<div class="fg"><div class="fg-stage"><canvas></canvas><div class="fg-hud"><b>Global Flow</b><span data-k="clock"></span></div>
<div class="fg-bar">
 <div class="fg-grp" data-k="view"><button data-mode="globe" title="3D globe">Globe</button><button data-mode="map" title="Flat world map">Map</button><button data-act="spin" title="Auto-rotate">Spin</button><button data-act="feeds" title="Choose which live feeds connect">Feeds ▾</button>${REGIONS.map(([n]) => `<button data-region="${n}" title="Jump to ${n}">${n}</button>`).join('')}</div>
 <div class="fg-grp" data-k="layers">${LAYERS.map(([k, l, t]) => `<button data-layer="${k}" title="${t}">${l}</button>`).join('')}</div>
 <div class="fg-grp" data-k="filters"><label>Min</label><select data-k="min" title="Hide trades below this size">${MIN_SIZES.map((v) => `<option value="${v}">${v ? usd(v) : 'All'}</option>`).join('')}</select><label>Market</label><button data-market="all">All</button>${MARKETS.map(([k, l]) => `<button data-market="${k}">${l}</button>`).join('')}<label>Side</label><button data-side="both">Both</button><button data-side="buy" title="Aggressive buys only">Buys</button><button data-side="sell" title="Aggressive sells only">Sells</button></div>
</div>
<div class="fg-leg"><span><i style="background:${FLOW}"></i>Money flow (net sellers → net buyers)</span><span><i style="background:${BUY}"></i>Buy</span><span><i style="background:${SELL}"></i>Sell</span><span><i style="background:${LIQ}"></i>Liquidation</span><span><i style="background:${OPT}"></i>Option</span><span><i style="background:${CHAIN}"></i>On-chain</span><span><i style="background:#9fd8ff"></i>Impulse</span><span><i style="background:#3ee0a8;box-shadow:0 0 6px #3ee0a8"></i>Market open</span></div>
<div class="fg-tip" data-k="tip"></div><div class="fg-feeds" data-k="feeds"><h5>Assets</h5><div class="fg-ac" data-k="assetpick"></div><div class="fg-add"><input data-k="addsym" placeholder="Add coin, e.g. ARB" maxlength="12"><button data-act="addsym">Add</button></div><h5>Live feeds</h5>${FEEDS.map(([k, l]) => `<label><input type="checkbox" data-feed="${k}">${l}</label>`).join('')}<label><input type="checkbox" data-feed="chain">Bitcoin on-chain (blockchain.info)</label><small>Up to 12 coins. Off = not connected. Saved on this device. A venue that does not list a coin simply shows no trades for it.</small></div></div>
<div class="fg-side"><div class="fg-sec"><div class="fg-assets" data-k="assets"></div><div class="fg-kpis" data-k="kpis"></div><div data-k="mkts" style="margin-top:8px"></div></div>
<div class="fg-sec"><div data-k="venues"></div><div class="fg-hint">Click a venue to hide or show it.</div></div><div class="fg-tabs">${TABS.map(([k, l]) => `<button data-tab="${k}">${l}</button>`).join('')}</div><div class="fg-list" data-k="list"></div>
<div class="fg-foot">Live public feeds · 5-min window · venue = engine region (approx.) · sessions exclude holidays</div></div></div>`;
  const win = body.closest<HTMLElement>('.mini-win');
  if (win && win.offsetWidth < 1000) win.style.width = `${Math.min(1200, innerWidth - 40)}px`;
  if (win && win.offsetHeight < 620) win.style.height = `${Math.min(720, innerHeight - 70)}px`;
  if (win) {
    const r = win.getBoundingClientRect();
    if (r.right > innerWidth - 8) win.style.left = `${Math.max(8, innerWidth - r.width - 8)}px`;
    if (r.bottom > innerHeight - 8) win.style.top = `${Math.max(8, innerHeight - r.height - 8)}px`;
  }

  const canvas = body.querySelector('canvas')!;
  const g = canvas.getContext('2d')!;
  const $ = (k: string) => body.querySelector<HTMLElement>(`[data-k="${k}"]`)!;
  const tip = $('tip');
  const land = landPoints();
  const stars = Array.from({ length: 160 }, () => [Math.random(), Math.random(), Math.random() * 1.2 + 0.2]);
  const venueVec = new Map(VENUES.map((v) => [v.id, vec(v.lat, v.lon)]));
  const exVec = EXCHANGES.map((x) => vec(x.lat, x.lon));

  // View: centre longitude / latitude (degrees), zoom; eased toward targets for smooth region jumps.
  let lon0 = -20;
  let lat0 = 18;
  let tLon: number | undefined;
  let tLat: number | undefined;
  let zoom = 1;
  let lastInput = 0;
  let modeK = cfg.mode === 'map' ? 1 : 0; // 0 = globe, 1 = map (animated cross-fade)
  const pulses: Pulse[] = [];
  const arcs: Arc[] = [];
  const whales: Trade[] = [];
  const liqs: Liquidation[] = [];
  const options: OptionPrint[] = [];
  const impulses: Impulse[] = [];
  let dirty = true;
  const push = <T>(arr: T[], x: T, max = 80) => {
    arr.unshift(x);
    if (arr.length > max) arr.length = max;
    dirty = true;
  };
  const shown = (v: VenueId) => !cfg.hidden.includes(v);
  const sideOk = (s: 'buy' | 'sell') => cfg.side === 'both' || cfg.side === s;
  const mktOk = (m: Market) => cfg.market === 'all' || cfg.market === m;
  const assetOk = (a: string | undefined) => !cfg.focus || !a || a === cfg.focus;
  /** Rolling stats matching the venue / market / coin filters ('venue:mkt:coin' keys). */
  const sel = (o: { venue?: VenueId; mkt?: Market; ignoreVenue?: boolean } = {}) => {
    const out: { venue: VenueId; mkt: Market; asset: string; st: import('../stats/flowStreams').VenueStats }[] = [];
    if (!hub) return out;
    for (const [k, st] of hub.byVenueMarket) {
      const [venue, mkt, asset] = k.split(':') as [VenueId, Market, string];
      if (o.venue && venue !== o.venue) continue;
      if (!o.ignoreVenue && !shown(venue)) continue;
      if (o.mkt ? mkt !== o.mkt : !mktOk(mkt)) continue;
      if (!assetOk(asset)) continue;
      out.push({ venue, mkt, asset, st });
    }
    return out;
  };
  const sumTot = (xs: { st: { totals(): { buy: number; sell: number; n: number } } }[]) => xs.reduce((a, x) => { const t = x.st.totals(); return { buy: a.buy + t.buy, sell: a.sell + t.sell, n: a.n + t.n }; }, { buy: 0, sell: 0, n: 0 });
  const focusLabel = () => cfg.focus || (cfg.assets.length === 1 ? cfg.assets[0] : `${cfg.assets.length} coins`);
  const derOk = () => (cfg.focus ? [cfg.focus] : cfg.assets).some((a) => DERIBIT_ASSETS.includes(a));
  const chainTxs: ChainTx[] = [];
  const halos: { t0: number; size: number }[] = [];
  const chain = new ChainWatch((tx) => {
    push(chainTxs, tx);
    if (cfg.layers.chain && halos.length < 12) halos.push({ t0: performance.now(), size: tx.btc });
  }, cfg.chainMin);
  if (cfg.chainOn) chain.start();
  else chain.status = 'off';

  let hub: FlowHub | undefined;
  const connect = () => {
    hub?.stop();
    pulses.length = arcs.length = whales.length = liqs.length = options.length = impulses.length = 0;
    hub = new FlowHub(cfg.assets, {
      trade: (t) => {
        const whale = t.usd >= whaleUsd(t.asset);
        if (whale) push(whales, t);
        if (!assetOk(t.asset) || !shown(t.venue) || !sideOk(t.side) || !mktOk(t.mkt) || t.usd < cfg.minUsd) return;
        if (whale ? !cfg.layers.whales : !cfg.layers.trades) return;
        if (pulses.length < 450 && (whale || cfg.minUsd > 0 || t.usd >= whaleUsd(t.asset) / 50 || Math.random() < 0.3)) {
          pulses.push({ v: venueVec.get(t.venue)!, t0: performance.now(), life: whale ? 2600 : 1100, color: t.side === 'buy' ? BUY : SELL, size: Math.max(2, Math.log10(t.usd) * (whale ? 4.2 : 1.6) - (whale ? 8 : 3)), ring: whale });
        }
      },
      liq: (l) => {
        push(liqs, l);
        if (!cfg.layers.liqs || !assetOk(l.asset) || !shown(l.venue) || l.usd < cfg.minUsd) return;
        pulses.push({ v: venueVec.get(l.venue)!, t0: performance.now(), life: 2200, color: LIQ, size: Math.max(6, Math.log10(l.usd) * 3.4 - 8), ring: true });
      },
      option: (o) => {
        if (o.usd >= 100_000 || o.block) push(options, o);
        if (!cfg.layers.contracts || !assetOk(o.asset) || !mktOk('options') || !shown('deribit') || !sideOk(o.side) || o.usd < Math.max(cfg.minUsd, 25_000)) return;
        pulses.push({ v: venueVec.get('deribit')!, t0: performance.now(), life: o.block ? 2800 : 1600, color: OPT, size: Math.max(3, Math.log10(o.usd) * 2.6 - 7), ring: o.block || o.usd >= 500_000 });
      },
      impulse: (i) => {
        push(impulses, i);
        if (!cfg.layers.impulses || !assetOk(i.asset) || !shown(i.from) || !shown(i.to) || !sideOk(i.side)) return;
        if (arcs.length < 40) arcs.push({ a: venueVec.get(i.from)!, b: venueVec.get(i.to)!, t0: performance.now(), color: i.side === 'buy' ? '#7ff5c9' : '#ff9aa9', label: `${i.lagMs} ms` });
      },
    }, new Set(cfg.feedsOff));
    hub.start();
  };
  // Constructor-time arguments: re-created on each connect().

  // ── Projection: globe (orthographic) or map (equirectangular), cross-faded by modeK ──
  let W = 0, H = 0, R = 0, cx = 0, cy = 0, sl0 = 0, cl0 = 1, sp0 = 0, cp0 = 1, mw = 0, mh = 0;
  const P = [0, 0, 0];
  const rot = (x: number, y: number, z: number) => {
    const x1 = x * cl0 + z * sl0;
    const z1 = -x * sl0 + z * cl0;
    P[0] = -x1; // east to the right
    P[1] = y * cp0 - z1 * sp0;
    P[2] = y * sp0 + z1 * cp0;
  };
  /** Screen position of a unit vector (lifted by alt), plus depth (z) and whether it is drawable. */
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

  const series = () => {
    // Last 120 s of buy / sell notional across shown venues.
    const n = 120;
    const buy = new Float64Array(n), sell = new Float64Array(n);
    const nowS = Math.floor(Date.now() / 1000);
    for (const { st } of sel()) {
      st.roll(nowS);
      for (let i = 0; i < n; i++) {
        const j = (((nowS - (n - 1 - i)) % 300) + 300) % 300;
        buy[i] += st.buy[j];
        sell[i] += st.sell[j];
      }
    }
    return { buy, sell };
  };
  let seriesCache = series();
  let seriesAt = 0;
  let hoverVenue: VenueId | undefined;
  /** Live money-flow streams keyed 'from>to', eased toward the latest net-flow sizes. */
  const streams = new Map<string, { a: V3; b: V3; from: VenueId; to: VenueId; usd: number; show: number; target: number }>();
  let flowList: { from: VenueId; to: VenueId; usd: number }[] = [];
  let flowsAt = 0;
  const computeFlows = () => {
    const net: { id: VenueId; net: number }[] = [];
    for (const v of VENUES) {
      if (!shown(v.id)) continue;
      let b = 0, s = 0;
      for (const { st } of sel({ venue: v.id })) {
        const r = st.recent(30);
        b += cfg.side === 'sell' ? 0 : r.buy;
        s += cfg.side === 'buy' ? 0 : r.sell;
      }
      if (b || s) net.push({ id: v.id, net: b - s });
    }
    const total = net.reduce((x, n) => x + Math.abs(n.net), 0);
    flowList = netFlows(net, total * 0.02);
    for (const s of streams.values()) s.target = 0;
    for (const fl of flowList) {
      const k = `${fl.from}>${fl.to}`;
      const s = streams.get(k);
      if (s) ((s.target = 1), (s.usd = fl.usd));
      else streams.set(k, { a: venueVec.get(fl.from)!, b: venueVec.get(fl.to)!, from: fl.from, to: fl.to, usd: fl.usd, show: 0, target: 1 });
    }
    dirty = true;
  };
  const venueScreen = new Map<VenueId, { x: number; y: number; ok: boolean }>();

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
    const tlH = 46; // flow timeline height at the bottom
    cx = W / 2; cy = (H - tlH) / 2 + 8;
    R = Math.min(W, H - tlH) * 0.42 * zoom;
    mw = Math.min(W - 24, (H - tlH - 30) * 2) * zoom; mh = mw / 2;
    if (tLon !== undefined && tLat !== undefined) {
      const dl = ((((tLon - lon0 + 180) % 360) + 360) % 360) - 180;
      lon0 += dl * 0.08; lat0 += (tLat - lat0) * 0.08;
      if (Math.abs(dl) < 0.1 && Math.abs(tLat - lat0) < 0.1) tLon = tLat = undefined;
    } else if (cfg.spin && now - lastInput > 3500) lon0 -= 0.035;
    const lr = (lon0 - 90) * D2R;
    const latV = lat0 * (1 - modeK);
    sl0 = Math.sin(lr); cl0 = Math.cos(lr);
    sp0 = Math.sin(latV * D2R); cp0 = Math.cos(latV * D2R);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);

    for (const [sx0, sy0, s] of stars) {
      g.fillStyle = `rgba(200,220,255,${(0.15 + 0.35 * Math.abs(Math.sin(now / 1800 + sx0 * 40))) * (1 - modeK * 0.7)})`;
      g.fillRect(sx0 * W, sy0 * H, s, s);
    }
    const globeA = 1 - modeK;
    if (globeA > 0.01) {
      g.globalAlpha = globeA;
      const atm = g.createRadialGradient(cx, cy, R * 0.92, cx, cy, R * 1.22);
      atm.addColorStop(0, 'rgba(70,160,255,0.35)'); atm.addColorStop(0.35, 'rgba(60,140,255,0.12)'); atm.addColorStop(1, 'rgba(40,120,255,0)');
      g.fillStyle = atm; g.beginPath(); g.arc(cx, cy, R * 1.22, 0, Math.PI * 2); g.fill();
      const sea = g.createRadialGradient(cx - R * 0.35, cy - R * 0.4, R * 0.05, cx, cy, R);
      sea.addColorStop(0, '#16345e'); sea.addColorStop(0.55, '#0a1d3a'); sea.addColorStop(1, '#040c1c');
      g.fillStyle = sea; g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.fill();
      g.globalAlpha = 1;
    }
    if (modeK > 0.01) {
      g.globalAlpha = modeK;
      const x0 = cx - mw / 2, y0 = cy - mh / 2;
      const sea = g.createLinearGradient(0, y0, 0, y0 + mh);
      sea.addColorStop(0, '#0b1f3d'); sea.addColorStop(0.5, '#0a1a33'); sea.addColorStop(1, '#06122a');
      g.fillStyle = sea;
      g.beginPath(); g.roundRect(x0, y0, mw, mh, 14); g.fill();
      g.strokeStyle = 'rgba(140,200,255,0.25)'; g.lineWidth = 1; g.stroke();
      g.globalAlpha = 1;
    }

    const sun = subSolar();
    const sv = vec(sun.lat, sun.lon);
    const dn = cfg.layers.daynight;

    // Graticule (every 30°)
    g.strokeStyle = 'rgba(120,170,255,0.07)'; g.lineWidth = 0.6;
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
    for (let la = -60; la <= 60; la += 30) { const pts: V3[] = []; for (let lo = -180; lo <= 180; lo += 4) pts.push(vec(la, lo)); line(pts); }
    for (let lo = -180; lo < 180; lo += 30) { const pts: V3[] = []; for (let la = -88; la <= 88; la += 4) pts.push(vec(la, lo)); line(pts); }

    // Land dots, lit by the sun (world-space dot product), dimmed at the globe's limb.
    const ds = Math.max(1, (modeK > 0.5 ? mw / 520 : R / 230));
    const xyz = land.xyz;
    for (let i = 0, j = 0; i < xyz.length; i += 3, j += 2) {
      const v: V3 = [xyz[i], xyz[i + 1], xyz[i + 2]];
      const s = scr(v);
      if (s.z <= 0.02) continue;
      const light = dn ? v[0] * sv[0] + v[1] * sv[1] + v[2] * sv[2] : 0.6;
      const day = light > 0 ? Math.min(1, 0.4 + light) : 0;
      const a = (0.3 + 0.7 * s.z) * (0.55 + 0.45 * day);
      g.fillStyle = day > 0 ? `rgba(${(130 + 90 * day) | 0},${(195 + 50 * day) | 0},255,${a.toFixed(3)})` : `rgba(90,135,205,${(a * 0.9).toFixed(3)})`;
      g.fillRect(s.x - ds / 2, s.y - ds / 2, ds, ds);
    }
    if (globeA > 0.01) {
      g.globalAlpha = globeA;
      g.strokeStyle = 'rgba(140,200,255,0.35)'; g.lineWidth = 1.2;
      g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.stroke();
      g.globalAlpha = 1;
    }
    // Sub-solar marker on the map (where it is noon now)
    if (dn && modeK > 0.5) {
      const s = scr(sv);
      const glow = g.createRadialGradient(s.x, s.y, 0, s.x, s.y, 26);
      glow.addColorStop(0, 'rgba(255,220,120,.55)'); glow.addColorStop(1, 'rgba(255,220,120,0)');
      g.fillStyle = glow; g.beginPath(); g.arc(s.x, s.y, 26, 0, Math.PI * 2); g.fill();
    }

    // Exchange sessions
    if (cfg.layers.markets) {
      const t = Date.now();
      g.font = '600 9.5px system-ui, sans-serif';
      EXCHANGES.forEach((x, i) => {
        const s = scr(exVec[i]);
        if (s.z <= 0.05) return;
        const open = isOpen(x, t);
        if (open) {
          const k = 1 + 0.35 * Math.sin(now / 500 + x.lon);
          g.fillStyle = 'rgba(62,224,168,0.18)';
          g.beginPath(); g.arc(s.x, s.y, 7 * k, 0, Math.PI * 2); g.fill();
        }
        g.fillStyle = open ? '#3ee0a8' : 'rgba(160,170,190,0.55)';
        g.save(); g.translate(s.x, s.y); g.rotate(Math.PI / 4); g.fillRect(-2.5, -2.5, 5, 5); g.restore();
        if (cfg.layers.labels && open && s.z > 0.3) { g.fillStyle = 'rgba(190,255,230,0.85)'; g.fillText(x.name, s.x + 7, s.y + 12); }
      });
    }

    // Money-flow streams: great-circle arcs with particles travelling from net sellers to net buyers.
    if (now - flowsAt > 3000) { flowsAt = now; computeFlows(); }
    if (cfg.layers.flows && streams.size) {
      let fmax = 1;
      for (const s of streams.values()) fmax = Math.max(fmax, s.usd);
      let top: { x: number; y: number; usd: number } | undefined;
      for (const [k, s] of streams) {
        s.show += (s.target - s.show) * 0.06;
        if (s.target === 0 && s.show < 0.02) { streams.delete(k); continue; }
        const dot = Math.max(-1, Math.min(1, s.a[0] * s.b[0] + s.a[1] * s.b[1] + s.a[2] * s.b[2]));
        const om = Math.acos(dot) || 1e-6;
        const lift = 0.06 + 0.32 * (om / Math.PI);
        const at = (fr: number) => {
          const s1 = Math.sin((1 - fr) * om) / Math.sin(om), s2 = Math.sin(fr * om) / Math.sin(om);
          return scr([s.a[0] * s1 + s.b[0] * s2, s.a[1] * s1 + s.b[1] * s2, s.a[2] * s1 + s.b[2] * s2], lift * Math.sin(Math.PI * fr));
        };
        const wgt = Math.sqrt(s.usd / fmax);
        // Base ribbon: source colour → destination colour.
        const pa = at(0), pb = at(1);
        const grad = g.createLinearGradient(pa.x, pa.y, pb.x, pb.y);
        grad.addColorStop(0, venueOf(s.from).color); grad.addColorStop(1, venueOf(s.to).color);
        g.strokeStyle = grad; g.lineCap = 'round';
        g.lineWidth = 1 + wgt * 4;
        g.globalAlpha = 0.28 * s.show;
        g.beginPath();
        let prev: { x: number; y: number } | undefined;
        const N = 40;
        for (let j = 0; j <= N; j++) {
          const p = at(j / N);
          if (!p.ok || (prev && modeK > 0.5 && Math.abs(p.x - prev.x) > mw / 2)) { prev = undefined; continue; }
          if (prev) g.lineTo(p.x, p.y); else g.moveTo(p.x, p.y);
          prev = p;
        }
        g.stroke();
        // Particles: more and faster for bigger flows.
        const n = 3 + Math.round(wgt * 7);
        const speed = 2600 - wgt * 1200;
        g.globalAlpha = s.show;
        for (let q = 0; q < n; q++) {
          const fr = (now / speed + q / n) % 1;
          const p = at(fr);
          if (!p.ok || p.z <= 0) continue;
          g.fillStyle = '#ffffff';
          g.shadowColor = FLOW; g.shadowBlur = 8;
          g.beginPath(); g.arc(p.x, p.y, 1.4 + wgt * 1.8, 0, Math.PI * 2); g.fill();
        }
        g.shadowBlur = 0;
        const mid = at(0.5);
        if (mid.ok && mid.z > 0 && s.show > 0.6 && (!top || s.usd > top.usd)) top = { x: mid.x, y: mid.y, usd: s.usd };
      }
      g.globalAlpha = 1;
      if (top && cfg.layers.labels) {
        const label = `${usd(top.usd)} / 30s`;
        g.font = '700 11px system-ui, sans-serif';
        const w = g.measureText(label).width + 12;
        g.fillStyle = 'rgba(8,14,26,.8)'; g.beginPath(); g.roundRect(top.x - w / 2, top.y - 22, w, 17, 8); g.fill();
        g.fillStyle = FLOW; g.textAlign = 'center'; g.fillText(label, top.x, top.y - 9.5); g.textAlign = 'left';
      }
    }

    // Pulses
    for (let i = pulses.length - 1; i >= 0; i--) {
      const p = pulses[i];
      const k = (now - p.t0) / p.life;
      if (k >= 1) { pulses.splice(i, 1); continue; }
      const s = scr(p.v, 0.01 + k * 0.05);
      if (s.z <= 0) continue;
      g.globalAlpha = (1 - k) * (0.4 + 0.6 * s.z);
      if (p.ring) {
        g.strokeStyle = p.color; g.lineWidth = 2 * (1 - k) + 0.5;
        g.beginPath(); g.arc(s.x, s.y, p.size * (0.4 + k * 2.4), 0, Math.PI * 2); g.stroke();
      }
      const top = scr(p.v, 0.02 + k * (p.ring ? 0.22 : 0.1));
      g.strokeStyle = p.color; g.lineWidth = p.ring ? 2 : 1;
      g.beginPath(); g.moveTo(s.x, s.y); g.lineTo(top.x, top.y); g.stroke();
      g.fillStyle = p.color;
      g.beginPath(); g.arc(top.x, top.y, Math.max(1, p.size * 0.35 * (1 - k * 0.5)), 0, Math.PI * 2); g.fill();
    }
    g.globalAlpha = 1;

    // Impulse arcs
    for (let i = arcs.length - 1; i >= 0; i--) {
      const a = arcs[i];
      const age = (now - a.t0) / 2400;
      if (age >= 1.4) { arcs.splice(i, 1); continue; }
      const dot = Math.max(-1, Math.min(1, a.a[0] * a.b[0] + a.a[1] * a.b[1] + a.a[2] * a.b[2]));
      const om = Math.acos(dot) || 1e-6;
      const lift = 0.08 + 0.3 * (om / Math.PI);
      const head = Math.min(1, age), tail = Math.max(0, head - 0.45);
      const fade = age > 1 ? 1 - (age - 1) / 0.4 : 1;
      g.lineWidth = 1.8; g.lineCap = 'round';
      let prev: { x: number; y: number } | undefined;
      const N = 48;
      for (let j = 0; j <= N; j++) {
        const f = tail + ((head - tail) * j) / N;
        const s1 = Math.sin((1 - f) * om) / Math.sin(om), s2 = Math.sin(f * om) / Math.sin(om);
        const s = scr([a.a[0] * s1 + a.b[0] * s2, a.a[1] * s1 + a.b[1] * s2, a.a[2] * s1 + a.b[2] * s2], lift * Math.sin(Math.PI * f));
        if (!s.ok || (prev && Math.abs(s.x - prev.x) > mw / 2 && modeK > 0.5)) { prev = s.ok ? s : undefined; continue; }
        if (prev) { g.strokeStyle = a.color; g.globalAlpha = fade * (j / N); g.beginPath(); g.moveTo(prev.x, prev.y); g.lineTo(s.x, s.y); g.stroke(); }
        prev = s;
      }
      if (prev && age <= 1) {
        g.globalAlpha = fade; g.fillStyle = '#fff'; g.shadowColor = a.color; g.shadowBlur = 12;
        g.beginPath(); g.arc(prev.x, prev.y, 2.6, 0, Math.PI * 2); g.fill(); g.shadowBlur = 0;
      }
      if (prev && age > 0.95 && cfg.layers.labels) { g.globalAlpha = fade; g.fillStyle = a.color; g.font = '600 10px system-ui, sans-serif'; g.fillText(a.label, prev.x + 6, prev.y - 6); }
      g.globalAlpha = 1;
    }

    // On-chain halos: a large BTC transfer ripples around the Earth (no geography: wallets have no location).
    for (let i = halos.length - 1; i >= 0; i--) {
      const h = halos[i];
      const k = (now - h.t0) / 2600;
      if (k >= 1) { halos.splice(i, 1); continue; }
      g.globalAlpha = (1 - k) * Math.min(1, 0.35 + Math.log10(h.size) / 4);
      g.strokeStyle = CHAIN; g.lineWidth = 1.5 + 2 * (1 - k);
      g.beginPath();
      if (modeK > 0.5) g.roundRect(cx - mw / 2 - k * 18, cy - mh / 2 - k * 18, mw + k * 36, mh + k * 36, 14 + k * 10);
      else g.arc(cx, cy, R * (1.02 + k * 0.18), 0, Math.PI * 2);
      g.stroke();
      g.globalAlpha = 1;
    }

    // Venues
    g.font = '700 10.5px system-ui, sans-serif';
    for (const v of VENUES) {
      const s = scr(venueVec.get(v.id)!, 0.004);
      venueScreen.set(v.id, { x: s.x, y: s.y, ok: s.z > 0.02 });
      if (s.z <= 0.02 || !shown(v.id)) continue;
      const live = hub?.stats.get(v.id)?.status === 'live';
      const hov = hoverVenue === v.id;
      const rr = hov ? 20 : 14;
      const glow = g.createRadialGradient(s.x, s.y, 0, s.x, s.y, rr);
      glow.addColorStop(0, v.color + 'cc'); glow.addColorStop(1, v.color + '00');
      g.fillStyle = glow; g.globalAlpha = live ? 0.9 : 0.35;
      g.beginPath(); g.arc(s.x, s.y, rr, 0, Math.PI * 2); g.fill();
      g.globalAlpha = 1; g.fillStyle = live ? '#fff' : 'rgba(255,255,255,.5)';
      g.beginPath(); g.arc(s.x, s.y, hov ? 4 : 3, 0, Math.PI * 2); g.fill();
      if (cfg.layers.labels && s.z > 0.25) {
        const dy = v.id === 'deribit' ? 14 : -8;
        const dx = v.id === 'deribit' ? -54 : 9;
        const w = g.measureText(v.name).width + 10;
        g.fillStyle = 'rgba(5,10,20,.55)'; g.fillRect(s.x + dx - 3, s.y + dy - 10, w, 14);
        g.fillStyle = v.color; g.fillText(v.name, s.x + dx + 2, s.y + dy + 1);
      }
    }

    // Flow timeline: last 120 s, buys up / sells down, across shown venues.
    if (now - seriesAt > 1000) { seriesCache = series(); seriesAt = now; }
    const { buy, sell } = seriesCache;
    const tx = 14, tw = W - 28, ty = H - tlH / 2 - 4, th = tlH / 2 - 6;
    let mx = 1;
    for (let i = 0; i < buy.length; i++) mx = Math.max(mx, buy[i], sell[i]);
    g.fillStyle = 'rgba(8,14,26,.55)'; g.beginPath(); g.roundRect(tx - 6, ty - th - 8, tw + 12, th * 2 + 16, 10); g.fill();
    const bw = tw / buy.length;
    for (let i = 0; i < buy.length; i++) {
      const hb = (buy[i] / mx) * th, hs = (sell[i] / mx) * th;
      const a = 0.35 + 0.65 * (i / buy.length);
      g.fillStyle = `rgba(43,217,159,${a})`; g.fillRect(tx + i * bw, ty - hb, Math.max(1, bw - 1), hb);
      g.fillStyle = `rgba(255,93,115,${a})`; g.fillRect(tx + i * bw, ty, Math.max(1, bw - 1), hs);
    }
    g.fillStyle = 'rgba(255,255,255,.12)'; g.fillRect(tx, ty, tw, 1);
    g.fillStyle = 'rgba(200,210,230,.6)'; g.font = '600 9.5px system-ui, sans-serif';
    g.fillText('Buy vs sell notional · last 2 min', tx, ty - th - 1);
    g.textAlign = 'right'; g.fillText(`peak ${usd(mx)}/s`, tx + tw, ty - th - 1); g.textAlign = 'left';
  };

  let raf = 0;
  const loop = (now: number) => {
    raf = requestAnimationFrame(loop);
    if (document.hidden) return;
    frame(now);
  };
  raf = requestAnimationFrame(loop);

  // ── Interaction: drag to rotate / pan, wheel to zoom, hover venues ──
  let drag: { x: number; y: number; lon: number; lat: number } | undefined;
  canvas.addEventListener('pointerdown', (e) => {
    drag = { x: e.clientX, y: e.clientY, lon: lon0, lat: lat0 };
    tLon = tLat = undefined;
    canvas.setPointerCapture(e.pointerId);
    lastInput = performance.now();
  });
  canvas.addEventListener('pointermove', (e) => {
    const rect = canvas.getBoundingClientRect();
    const px = e.clientX - rect.left, py = e.clientY - rect.top;
    if (drag) {
      const k = cfg.mode === 'map' ? 360 / Math.max(200, mw) : 180 / (Math.PI * Math.max(60, R));
      lon0 = drag.lon - (e.clientX - drag.x) * k;
      lat0 = Math.max(-70, Math.min(70, drag.lat + (e.clientY - drag.y) * k));
      lastInput = performance.now();
      return;
    }
    let best: VenueId | undefined;
    let bd = 16;
    for (const [id, s] of venueScreen) {
      if (!s.ok || !shown(id)) continue;
      const d = Math.hypot(s.x - px, s.y - py);
      if (d < bd) ((bd = d), (best = id));
    }
    hoverVenue = best;
    if (best) {
      const v = venueOf(best);
      const st = hub?.stats.get(best);
      const tot = sumTot(sel({ venue: best, ignoreVenue: true }));
      const lastPx = cfg.focus ? hub?.lastPx.get(cfg.focus)?.get(best) : cfg.assets.length === 1 ? st?.last : undefined;
      const vol = tot.buy + tot.sell;
      tip.innerHTML = `<b style="color:${v.color}">${v.name}</b> <span>${esc(v.where)}</span><br>${lastPx ? `${esc(cfg.focus || cfg.assets[0])} ${pxFmt(lastPx)}<br>` : ''}5m ${vol ? usd(vol) : '—'} · <span style="color:${BUY}">${vol ? ((tot.buy / vol) * 100).toFixed(0) : '—'}% buy</span><br><span>${tot.n} trades · ${esc(st?.status ?? '')}</span>`;
      const s = venueScreen.get(best)!;
      tip.style.left = `${Math.min(s.x + 14, canvas.clientWidth - 170)}px`;
      tip.style.top = `${Math.max(8, s.y - 40)}px`;
      tip.classList.add('on');
      canvas.style.cursor = 'pointer';
    } else {
      tip.classList.remove('on');
      canvas.style.cursor = '';
    }
  });
  canvas.addEventListener('pointerup', () => (drag = undefined));
  canvas.addEventListener('pointerleave', () => { hoverVenue = undefined; tip.classList.remove('on'); });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoom = Math.max(0.6, Math.min(3, zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1)));
    lastInput = performance.now();
  }, { passive: false });

  // ── Panel ──
  const renderControls = () => {
    body.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === cfg.mode));
    body.querySelector('[data-act="spin"]')?.classList.toggle('on', cfg.spin);
    body.querySelectorAll<HTMLInputElement>('[data-feed]').forEach((c) => (c.checked = c.dataset.feed === 'chain' ? cfg.chainOn : !cfg.feedsOff.includes(c.dataset.feed as FeedKey)));
    body.querySelectorAll<HTMLButtonElement>('[data-layer]').forEach((b) => b.classList.toggle('on', cfg.layers[b.dataset.layer as Layer]));
    body.querySelectorAll<HTMLButtonElement>('[data-side]').forEach((b) => b.classList.toggle('on', b.dataset.side === cfg.side));
    body.querySelectorAll<HTMLButtonElement>('[data-market]').forEach((b) => b.classList.toggle('on', b.dataset.market === cfg.market));
    $('assets').innerHTML = [['', 'All'], ...cfg.assets.map((a) => [a, a])].map(([k, l]) => `<button data-focus="${k}" class="${cfg.focus === k ? 'on' : ''}" title="${k ? `Show ${k} only` : 'Show all selected coins'}">${l}</button>`).join('');
    const pick = [...new Set([...ASSETS, ...cfg.assets])];
    $('assetpick').innerHTML = pick.map((a) => `<label><input type="checkbox" data-coin="${a}"${cfg.assets.includes(a) ? ' checked' : ''}>${a}</label>`).join('');
    body.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === cfg.tab));
    $('min').querySelectorAll('option').forEach((o) => (o.selected = Number(o.value) === cfg.minUsd));
  };
  const renderPanel = () => {
    $('clock').textContent = `${focusLabel()} · ${new Date().toUTCString().slice(17, 25)} UTC`;
    const rows = VENUES.map((v) => ({ v, st: hub?.stats.get(v.id), tot: sumTot(sel({ venue: v.id, ignoreVenue: true })) }));
    const vis = rows.filter((r) => shown(r.v.id));
    const all = vis.reduce((s, r) => s + r.tot.buy + r.tot.sell, 0);
    const buy = vis.reduce((s, r) => s + r.tot.buy, 0);
    const n = vis.reduce((s, r) => s + r.tot.n, 0);
    const prem = hub?.coinbasePremiumBps(cfg.focus || cfg.assets[0]);
    const max = Math.max(1, ...rows.map((r) => r.tot.buy + r.tot.sell));
    $('kpis').innerHTML = [
      ['Volume 5m', all ? usd(all) : '—', ''],
      ['Buy share', all ? `<span style="color:${buy / all >= 0.5 ? BUY : SELL}">${((buy / all) * 100).toFixed(1)}%</span>` : '—', ''],
      ['Trades / min', n ? (n / 5).toFixed(0) : '—', ''],
      [`Coinbase premium${cfg.focus || cfg.assets.length === 1 ? '' : ` · ${cfg.assets[0]}`}`, prem === undefined ? '—' : `<span style="color:${prem >= 0 ? BUY : SELL}">${prem >= 0 ? '+' : ''}${prem.toFixed(1)} bps</span>`, 'Coinbase USD price vs Binance USDT price. Positive = US buyers paying up, often read as institutional demand.'],
    ]
      .map(([k, v, t]) => `<div class="fg-kpi"${t ? ` title="${t}"` : ''}><small>${k}</small><b>${v}</b></div>`)
      .join('');
    const mk = MARKETS.map(([k, l]) => ({ k, l, tot: sumTot(sel({ mkt: k })) }));
    const mmax = Math.max(1, ...mk.map((m) => m.tot.buy + m.tot.sell));
    $('mkts').innerHTML = mk
      .map(({ k, l, tot }) => {
        const vol = tot.buy + tot.sell;
        const none = k === 'options' && !derOk();
        return `<div class="fg-v${cfg.market !== 'all' && cfg.market !== k ? ' hid' : ''}" data-market="${cfg.market === k ? 'all' : k}" title="${l}: ${vol ? usd(vol) : 'no trades yet'} in 5 min${vol ? `, ${((tot.buy / vol) * 100).toFixed(0)}% buy` : ''}. Click to filter."><i style="background:${k === 'spot' ? '#9fd8ff' : k === 'perp' ? '#f5b301' : OPT}"></i><span>${l}</span><div class="bar"><u style="width:${((tot.buy / mmax) * 100).toFixed(1)}%;background:${BUY}"></u><u style="width:${((tot.sell / mmax) * 100).toFixed(1)}%;background:${SELL}"></u></div><em>${none ? 'n/a' : vol ? usd(vol) : '…'}</em></div>`;
      })
      .join('') + (cfg.assets.length > 1 ? (() => {
        const co = cfg.assets.map((a) => {
          let buy = 0, sell = 0;
          for (const [k, st] of hub?.byVenueMarket ?? []) {
            const [vn, mm, aa] = k.split(':');
            if (aa !== a || !shown(vn as VenueId) || !mktOk(mm as Market)) continue;
            const t2 = st.totals();
            buy += t2.buy; sell += t2.sell;
          }
          return { a, buy, sell };
        });
        const cmax = Math.max(1, ...co.map((c) => c.buy + c.sell));
        return '<div style="height:6px"></div>' + co.map(({ a, buy, sell }) => {
          const vol = buy + sell;
          const px = hub?.lastPx.get(a)?.get('binance') ?? hub?.lastPx.get(a)?.get('coinbase') ?? [...(hub?.lastPx.get(a)?.values() ?? [])][0];
          return `<div class="fg-v${cfg.focus && cfg.focus !== a ? ' hid' : ''}" data-focus="${cfg.focus === a ? '' : a}" title="${a}: ${vol ? usd(vol) : 'no trades yet'} in 5 min${vol ? `, ${((buy / vol) * 100).toFixed(0)}% buy` : ''}${px ? ` · last ${pxFmt(px)}` : ''}. Click to show only ${a}."><i style="background:${coinColor(a)}"></i><span>${a}</span><div class="bar"><u style="width:${((buy / cmax) * 100).toFixed(1)}%;background:${BUY}"></u><u style="width:${((sell / cmax) * 100).toFixed(1)}%;background:${SELL}"></u></div><em>${vol ? usd(vol) : '…'}</em></div>`;
        }).join('');
      })() : '');
    $('venues').innerHTML = rows
      .map(({ v, st, tot }) => {
        const vol = tot.buy + tot.sell;
        const live = st?.status === 'live';
        const cls = !shown(v.id) ? ' hid' : live ? '' : ' off';
        return `<div class="fg-v${cls}" data-venue="${v.id}" title="${esc(`${v.name} · ${v.where} · ${st?.status ?? ''} · click to ${shown(v.id) ? 'hide' : 'show'}`)}"><i style="background:${v.color}"></i><span>${v.name}</span><div class="bar"><u style="width:${((tot.buy / max) * 100).toFixed(1)}%;background:${BUY}"></u><u style="width:${((tot.sell / max) * 100).toFixed(1)}%;background:${SELL}"></u></div><em>${vol ? usd(vol) : live ? '…' : esc(st?.status ?? '')}</em></div>`;
      })
      .join('');
    if (!dirty && cfg.tab !== 'sessions') return;
    dirty = false;
    const list = $('list');
    const empty = (s: string) => `<div class="fg-empty">${s}</div>`;
    const tag = (a?: string) => (a && cfg.assets.length > 1 && !cfg.focus ? `<small style="color:${coinColor(a)};font-weight:700">${esc(a)}</small> ` : '');
    const keep = <T extends { venue?: VenueId; side?: 'buy' | 'sell'; usd: number; mkt?: Market; asset?: string }>(x: T) => assetOk(x.asset) && (!x.venue || shown(x.venue)) && (!x.side || sideOk(x.side)) && (!x.mkt || mktOk(x.mkt)) && x.usd >= cfg.minUsd;
    if (cfg.tab === 'flows') {
      list.innerHTML = flowList.length
        ? flowList.map((x) => `<div class="fg-row" style="grid-template-columns:1fr auto"><span><b style="color:${venueOf(x.from).color}">${venueOf(x.from).name}</b> <span style="color:${FLOW}">→</span> <b style="color:${venueOf(x.to).color}">${venueOf(x.to).name}</b></span><b>${usd(x.usd)}</b></div>`).join('') +
          '<div class="fg-empty" style="font-size:10.5px">Net aggressive selling at one venue matched to net buying at another, last 30 s. Shows where pressure moves, not transfers between accounts.</div>'
        : empty('Measuring net flow…');
    } else if (cfg.tab === 'whales') {
      const w = whales.filter(keep);
      list.innerHTML = w.length
        ? w.map((t) => `<div class="fg-row"><time>${hhmmss(t.ts)}</time><span>${tag(t.asset)}${venueOf(t.venue).name}${t.mkt === 'perp' ? ' <small style="color:#f5b301">PERP</small>' : ''} <span class="${t.side === 'buy' ? 'b' : 's'}">${t.side === 'buy' ? 'BUY' : 'SELL'}</span> @ ${pxFmt(t.px)}</span><b class="${t.side === 'buy' ? 'b' : 's'}">${usd(t.usd)}</b></div>`).join('')
        : empty(`Waiting for prints ≥ ${usd(Math.max(whaleUsd(cfg.focus || cfg.assets[0]), cfg.minUsd))}${cfg.focus ? '' : ' (BTC; other coins have their own size)'}`);
    } else if (cfg.tab === 'liqs') {
      const l = liqs.filter(keep);
      list.innerHTML = l.length
        ? l.map((x) => `<div class="fg-row"><time>${hhmmss(x.ts)}</time><span>${tag(x.asset)}${venueOf(x.venue).name} <span class="l">${x.pos.toUpperCase()} liquidated</span> @ ${pxFmt(x.px)}</span><b class="l">${usd(x.usd)}</b></div>`).join('')
        : empty('No liquidations yet');
    } else if (cfg.tab === 'options') {
      const o = options.filter(keep);
      list.innerHTML = !derOk()
        ? empty('Deribit options: BTC and ETH only')
        : o.length
          ? o.map((x) => `<div class="fg-row"><time>${hhmmss(x.ts)}</time><span>${x.block ? '<b class="o">BLOCK</b> ' : ''}<span class="${x.side === 'buy' ? 'b' : 's'}">${x.side.toUpperCase()}</span> ${esc(x.instrument)}${x.iv ? ` · IV ${x.iv.toFixed(0)}` : ''}</span><b class="o">${usd(x.usd)}</b></div>`).join('')
          : empty('Waiting for Deribit options ≥ $100K or blocks');
    } else if (cfg.tab === 'chain') {
      const p = chain.btcUsd;
      const short = (a: string) => (a.length > 16 ? `${a.slice(0, 8)}…${a.slice(-6)}` : a || 'script');
      list.innerHTML =
        `<div class="fg-row" style="grid-template-columns:1fr auto;animation:none"><span style="color:var(--muted)">Bitcoin network · min</span><select data-k="chainmin">${CHAIN_MIN.map((v) => `<option value="${v}"${v === cfg.chainMin ? ' selected' : ''}>${v} BTC</option>`).join('')}</select></div>` +
        (chainTxs.length
          ? chainTxs.map((x) => `<div class="fg-row"><time>${hhmmss(x.ts)}</time><span><a href="https://mempool.space/tx/${esc(x.hash)}" target="_blank" rel="noopener" style="color:${CHAIN}">${x.btc.toFixed(2)} BTC</a> → ${esc(short(x.topAddr))}<br><small style="color:var(--muted)">${x.inputs} in · ${x.outputs} out${x.outputs > 1 ? ` · top ${x.topBtc.toFixed(2)}` : ''}</small></span><b>${p ? usd(x.btc * p) : ''}</b></div>`).join('')
          : empty(`Waiting for transfers ≥ ${cfg.chainMin} BTC (${esc(chain.status)})`)) +
        '<div class="fg-empty" style="font-size:10.5px">Live unconfirmed transactions. Owners (exchanges, funds, banks) are not identified: that needs a labelled-wallet data provider.</div>';
    } else if (cfg.tab === 'impulses') {
      const im = impulses.filter((i) => assetOk(i.asset) && shown(i.from) && shown(i.to) && sideOk(i.side));
      list.innerHTML = im.length
        ? im.map((i) => `<div class="fg-row"><time>${hhmmss(i.ts)}</time><span>${tag(i.asset)}${venueOf(i.from).name} → ${venueOf(i.to).name} <span class="${i.side === 'buy' ? 'b' : 's'}">${i.side === 'buy' ? '▲' : '▼'} ${i.bps.toFixed(1)} bps</span></span><b>${i.lagMs} ms</b></div>`).join('')
        : empty('A whale print followed by a move at another venue within 3 s shows here');
    } else {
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
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-focus],[data-tab],[data-mode],[data-layer],[data-side],[data-region],[data-act],[data-venue],[data-market]');
    if (!b) return;
    const d = b.dataset;
    if (d.focus !== undefined) cfg.focus = d.focus;
    if (d.act === 'addsym') {
      const inp = $('addsym') as HTMLInputElement;
      const sym = inp.value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!SYM.test(sym) || cfg.assets.includes(sym) || cfg.assets.length >= MAX_ASSETS) {
        inp.style.borderColor = 'rgba(255,93,115,.8)';
        inp.title = cfg.assets.length >= MAX_ASSETS ? 'Up to 12 coins' : cfg.assets.includes(sym) ? 'Already added' : '2–12 letters or digits';
        return;
      }
      inp.value = '';
      inp.style.borderColor = '';
      cfg.assets = [...cfg.assets, sym];
      connect();
    }
    if (d.tab) cfg.tab = d.tab as TabKey;
    if (d.mode) cfg.mode = d.mode as Settings['mode'];
    if (d.layer) cfg.layers[d.layer as Layer] = !cfg.layers[d.layer as Layer];
    if (d.side) cfg.side = d.side as Settings['side'];
    if (d.market) cfg.market = d.market as Settings['market'];
    if (d.act === 'spin') cfg.spin = !cfg.spin;
    if (d.act === 'feeds') $('feeds').classList.toggle('on');
    if (d.region) {
      const r = REGIONS.find(([n]) => n === d.region);
      if (r) ((tLon = r[1]), (tLat = r[2]), (lastInput = performance.now()));
    }
    if (d.venue) {
      const id = d.venue as VenueId;
      cfg.hidden = shown(id) ? [...cfg.hidden, id] : cfg.hidden.filter((x) => x !== id);
    }
    save();
    dirty = true;
    renderControls();
    renderPanel();
  };
  const onChange = (e: Event) => {
    const t = e.target as HTMLSelectElement;
    const coin = (t as unknown as HTMLInputElement).dataset.coin;
    if (coin) {
      const onNow = (t as unknown as HTMLInputElement).checked;
      const next = onNow ? [...cfg.assets, coin] : cfg.assets.filter((x) => x !== coin);
      if (!next.length || next.length > MAX_ASSETS) return renderControls();
      cfg.assets = next;
      if (cfg.focus && !next.includes(cfg.focus)) cfg.focus = '';
      connect();
      save();
      dirty = true;
      renderControls();
      return renderPanel();
    }
    const fk = (t as unknown as HTMLInputElement).dataset.feed;
    if (fk) {
      const onNow = (t as unknown as HTMLInputElement).checked;
      if (fk === 'chain') {
        cfg.chainOn = onNow;
        if (onNow) chain.start();
        else ((chain.status = 'off'), chain.stop());
      } else {
        cfg.feedsOff = onNow ? cfg.feedsOff.filter((x) => x !== fk) : [...cfg.feedsOff, fk as FeedKey];
        connect();
      }
      save();
      dirty = true;
      return renderPanel();
    }
    if (t.dataset.k === 'chainmin') {
      cfg.chainMin = Number(t.value) || 10;
      chain.minBtc = cfg.chainMin;
      save();
      dirty = true;
      return renderPanel();
    }
    if (t.dataset.k !== 'min') return;
    cfg.minUsd = Number(t.value) || 0;
    save();
    dirty = true;
    renderPanel();
  };
  body.addEventListener('click', onClick);
  body.addEventListener('change', onChange);
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && (e.target as HTMLElement).dataset.k === 'addsym') (body.querySelector('[data-act="addsym"]') as HTMLElement).click();
  };
  body.addEventListener('keydown', onKey);
  const onMode = (e: Event) => {
    const m = (e as CustomEvent<{ mode?: string }>).detail?.mode;
    if (m !== 'globe' && m !== 'map') return;
    cfg.mode = m;
    save();
    renderControls();
  };
  document.addEventListener('trademax:flow-mode', onMode);
  connect();
  renderControls();
  renderPanel();
  return () => {
    cancelAnimationFrame(raf);
    clearInterval(panelTimer);
    body.removeEventListener('click', onClick);
    body.removeEventListener('change', onChange);
    body.removeEventListener('keydown', onKey);
    document.removeEventListener('trademax:flow-mode', onMode);
    hub?.stop();
    chain.stop();
  };
}

export function mountFlowGlobe(): void {
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);
  document.dispatchEvent(new CustomEvent('trademax:mini-register', { detail: { key: 'flow-globe', title: '🌐 Global Flow', build } }));
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'flow-globe' } }));
  /** Open the window, optionally in globe or map mode. */
  const openIn = (mode?: 'globe' | 'map') => {
    open();
    if (mode) setTimeout(() => document.dispatchEvent(new CustomEvent('trademax:flow-mode', { detail: { mode } })), 0);
  };
  // The Stats and Coin ribbon panes are (re)built by their own mounts: keep our group in each.
  const attach = (paneSel: string, id: string, html: string) => {
    const pane = document.querySelector<HTMLElement>(paneSel);
    if (!pane) return;
    const ensure = () => {
      if (pane.querySelector('#' + id)) return;
      const grp = document.createElement('div');
      grp.className = 'rgroup';
      grp.id = id;
      grp.innerHTML = html;
      grp.addEventListener('click', (e) => {
        const b = (e.target as HTMLElement).closest<HTMLElement>('[data-fg]');
        if (b) openIn(b.dataset.fg === 'map' ? 'map' : b.dataset.fg === 'globe' ? 'globe' : undefined);
      });
      pane.append(grp);
    };
    ensure();
    new MutationObserver(ensure).observe(pane, { childList: true });
  };
  attach('[data-rpane="stats"]', 'fgGrpStats', '<div class="rrow"><button class="rbig" id="fgBtn" data-fg="open" title="Live globe or map of where orders trade: whales, liquidations, options, impulses, markets"><span>🌐</span>Flow Globe</button></div><div class="rcap">Global flow</div>');
  attach('[data-rpane="coin"]', 'fgGrpCoin', '<div class="rrow"><button class="rbig" data-fg="globe" title="3D globe of live crypto order flow: coins you pick, money flow between exchanges, whales, liquidations, on-chain BTC"><span>🌐</span>Globe</button><button class="rbig" data-fg="map" title="World map view of the same live flow"><span>🗺</span>Map</button></div><div class="rcap">Global flow</div>');
}
