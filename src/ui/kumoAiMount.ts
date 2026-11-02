/**
 * Kumo AI panel (Indicators → Institutional → 🔮 Kumo AI): asks an NVIDIA-hosted model where the chart's market goes
 * next, how far, and what would prove it wrong — from the app's own measured analysis (src/ai/kumo.ts builds the
 * prompt). The answer is drawn on the chart (arrow to the target, invalidation line, horizon) and recorded; each
 * forecast is scored against what price then did, next to the distance-only chance, so the track record shows
 * whether the model is worth listening to on this market. It never places orders.
 *
 * The NVIDIA API key is entered here once and goes straight to the main process (electron/aiForecast.cjs), which
 * keeps it encrypted; this page only ever learns whether a key is set.
 *
 * Usage (main.ts): mountKumoAi({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { atrOf, baselineChance, buildKumoPrompt, KUMO_SYSTEM, KumoForecast, KumoRecord, kumoStats, parseKumo, scoreKumo } from '../ai/kumo';
import { buildKumoRelational, KUMO_HORIZON, kumoRelationalForecast, parseKumoRelational } from '../ai/kumoRelational';
import { FootprintBar, PriceGrid } from '../core/types';
import { fetchHistoryBars, hasHistory } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import type { ExpBar } from '../indicators/expansion';
import { analyzeMarket } from '../indicators/liquidityBehaviour';
import type { DrawModel } from '../indicators/liquidityMap';
import study from '../indicators/liquidityDraw.json';
import { analyzeTf, TfRead, topDown } from '../indicators/mtf';
import { categoryOf } from '../setups/quantStudy';
import type { ChartView } from './chart';

type AiStatus = { hasKey: boolean; model: string; stored: string; error?: string };
interface AiApi {
  status(): Promise<AiStatus>;
  setKey(key: string): Promise<AiStatus>;
  setModel(id: string): Promise<AiStatus>;
  models(): Promise<{ models?: string[]; error?: string }>;
  kumo(payload: Record<string, unknown>): Promise<{ result?: unknown; error?: string }>;
  forecast(req: { system: string; user: string }): Promise<{ text?: string; model?: string; error?: string; switched?: { from: string; to: string } }>;
}

const KEY = 'trademax.kumo.v1';
const MAX_RECORDS = 300;
const HTF: Array<{ tf: string; ms: number; bars: number }> = [
  { tf: '1D', ms: 86_400_000, bars: 150 },
  { tf: '4H', ms: 14_400_000, bars: 200 },
  { tf: '1H', ms: 3_600_000, bars: 200 },
  { tf: '15m', ms: 900_000, bars: 200 },
];
const MODELS = (study as unknown as { classes: Record<string, { model: DrawModel }> }).classes;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Number(v.toPrecision(6)).toString());
const pct = (x: number | undefined, d = 0) => (x === undefined || !Number.isFinite(x) ? '—' : `${(x * 100).toFixed(d)} %`);
const tfLabel = (ms: number) => (ms >= 86_400_000 ? `${ms / 86_400_000}D` : ms >= 3_600_000 ? `${ms / 3_600_000}H` : ms >= 60_000 ? `${ms / 60_000}m` : `${ms / 1000}s`);
const toExp = (b: FootprintBar): ExpBar => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume });

const CSS = `
.kai{display:flex;flex-direction:column;gap:8px;font-size:12px;min-width:340px}
.kai-row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.kai-row input[type=password]{flex:1;min-width:160px}
.kai-row select{max-width:260px}
.kai-go{background:var(--accent,#2962ff);color:#fff;border:0;padding:5px 12px;border-radius:4px;font-weight:600;cursor:pointer}
.kai-go:disabled{opacity:.5;cursor:default}
.kai-card{border:1px solid var(--border,#333);border-radius:6px;padding:8px 10px}
.kai-dir{font-size:16px;font-weight:700}
.kai-up{color:#26a69a}.kai-down{color:#ef5350}.kai-range{color:#ffb74d}
.kai-muted{color:var(--muted,#8a8f98)}
.kai-err{color:#ef5350}
.kai ul{margin:4px 0 0 16px;padding:0}
.kai-table{width:100%;border-collapse:collapse}
.kai-table td,.kai-table th{padding:2px 4px;border-bottom:1px solid var(--border,#2a2e39);text-align:left}
`;

export function mountKumoAi(ctx: { app: OrderflowApp; chart: ChartView }): { open(): void; destroy(): void } {
  const { app, chart } = ctx;
  const api = (): AiApi | undefined => (window as unknown as { trademaxAi?: AiApi }).trademaxAi;
  let records: KumoRecord[] = (() => {
    try {
      const r = JSON.parse(localStorage.getItem(KEY) ?? '[]') as KumoRecord[];
      return Array.isArray(r) ? r.slice(-MAX_RECORDS) : [];
    } catch {
      return [];
    }
  })();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(records.slice(-MAX_RECORDS)));
    } catch {
      /* storage unavailable: kept for this session */
    }
  };
  let status: AiStatus | undefined;
  let models: string[] = [];
  let busy = '';
  let error = '';
  let notice = '';
  let last: { rec: KumoRecord; f: KumoForecast } | undefined;
  let showOnChart = true;
  /** 'kumo' = NVIDIA kumo-relational (structured-data predictions); 'chat' = an NVIDIA chat model reading the analysis. */
  let engine: 'kumo' | 'chat' = (() => {
    try {
      return localStorage.getItem(`${KEY}.engine`) === 'chat' ? 'chat' : 'kumo';
    } catch {
      return 'kumo';
    }
  })();
  const bodies = new Set<HTMLElement>();

  const refreshStatus = async () => {
    const a = api();
    if (!a) return;
    try {
      status = await a.status();
    } catch {
      status = undefined;
    }
    render();
  };

  const statsHtml = () => {
    if (!records.length) return '<div class="kai-muted">No forecasts yet.</div>';
    const s = kumoStats(records);
    const verdict =
      s.decided < 30
        ? `Too few resolved forecasts to judge (${s.decided} of the 30 needed).`
        : s.z !== undefined && s.z >= 2
          ? 'Beating distance alone on this sample (≥ 2 standard errors).'
          : s.z !== undefined && s.z <= -2
            ? 'Doing WORSE than distance alone on this sample — do not follow it.'
            : 'No better than distance alone so far — treat it as an opinion, not an edge.';
    const rows = [...records]
      .slice(-12)
      .reverse()
      .map((r) => {
        const out = r.outcome
          ? r.outcome === 'target'
            ? '<span class="kai-up">✓ target</span>'
            : r.outcome === 'invalidated'
              ? '<span class="kai-down">✗ invalidated</span>'
              : `<span class="kai-muted">expired${r.rightSide ? ' (right side)' : ''}</span>`
          : '<span class="kai-muted">open</span>';
        return `<tr><td>${esc(r.symbol)} ${tfLabel(r.tfMs)}</td><td class="kai-${r.dir}">${r.dir}</td><td>${fmtP(r.target)}</td><td>${pct(baselineChance(r))}</td><td>${out}</td></tr>`;
      })
      .join('');
    return `<div><b>Track record</b> · ${s.decided} decided · hit ${pct(s.hitRate)} vs distance alone ${pct(s.baseline)}${s.z !== undefined ? ` · z ${s.z.toFixed(1)}` : ''} · ${s.expired} expired · ranges held ${s.rangeOk}/${s.rangeN} · ${s.open} open</div>
      <div class="kai-muted">${esc(verdict)}</div>
      <table class="kai-table"><thead><tr><th>Market</th><th>Dir</th><th>Target</th><th>Chance*</th><th>Result</th></tr></thead><tbody>${rows}</tbody></table>
      <div class="kai-muted">* chance of reaching the target before the invalidation from distance alone. <button data-kai="rescore">Re-score other markets</button> <button data-kai="clear">Clear record</button></div>`;
  };

  const forecastHtml = () => {
    if (!last) return '';
    const { rec, f } = last;
    const dist = rec.target - rec.price;
    const arrow = f.dir === 'up' ? '▲' : f.dir === 'down' ? '▼' : '◆';
    const head =
      f.dir === 'range'
        ? `RANGE ${fmtP(f.invalidation)} – ${fmtP(f.target)}`
        : `${arrow} ${f.dir.toUpperCase()} to ${fmtP(f.target)} (${dist >= 0 ? '+' : ''}${fmtP(dist)} · ${((dist / rec.price) * 100).toFixed(2)} %)`;
    return `<div class="kai-card">
      <div class="kai-dir kai-${f.dir}">${esc(head)}</div>
      <div>${f.dir === 'range' ? 'Breaking either edge = wrong' : `Wrong if price reaches ${fmtP(f.invalidation)}`} · within ~${f.horizonBars} candles (${tfLabel(rec.tfMs * f.horizonBars)}) · model confidence ${pct(f.confidence)}${f.dir !== 'range' ? ` · distance alone gives ${pct(baselineChance(rec))}` : ''}</div>
      ${f.path.length ? `<div class="kai-muted">On the way: ${f.path.map((p) => `${fmtP(p.price)} ${esc(p.label)}`).join(' · ')}</div>` : ''}
      ${f.summary ? `<div style="margin-top:4px">${esc(f.summary)}</div>` : ''}
      ${f.reasons.length ? `<ul>${f.reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}
      ${f.risks.length ? `<div class="kai-muted" style="margin-top:4px">Risks: ${f.risks.map(esc).join(' · ')}</div>` : ''}
      <div class="kai-muted" style="margin-top:4px">${esc(rec.symbol)} · ${tfLabel(rec.tfMs)} · from ${fmtP(rec.price)} · ${esc(rec.model)}</div>
    </div>`;
  };

  const render = () => {
    const a = api();
    for (const body of bodies) {
      if (!a) {
        body.innerHTML = '<div class="kai"><p>Kumo AI needs the TradeMax desktop app (the NVIDIA key is kept by the desktop process).</p></div>';
        continue;
      }
      const keyRow = status?.hasKey
        ? `<div class="kai-row">✅ NVIDIA key saved (${status.stored === 'encrypted' ? 'encrypted' : 'this session only'}) <button data-kai="forget">Remove key</button></div>`
        : `<div class="kai-row"><input type="password" data-kai="key" placeholder="NVIDIA API key (nvapi-…)" autocomplete="off" spellcheck="false"><button data-kai="savekey">Save key</button></div>
           <div class="kai-muted">Create one at build.nvidia.com → API Keys. It is stored encrypted on this computer and only sent to NVIDIA.</div>`;
      const opts = [...new Set([status?.model ?? '', ...models].filter(Boolean))];
      body.innerHTML = `<div class="kai">
        ${keyRow}
        <div class="kai-row">Engine <select data-kai="engine">
          <option value="kumo"${engine === 'kumo' ? ' selected' : ''}>Kumo relational (NVIDIA) — learns this market's history</option>
          <option value="chat"${engine === 'chat' ? ' selected' : ''}>Chat model — reads the analysis in words</option></select></div>
        ${
          engine === 'chat'
            ? `<div class="kai-row">Model <select data-kai="model">${opts.map((m) => `<option${m === status?.model ? ' selected' : ''}>${esc(m)}</option>`).join('')}</select>
          <button data-kai="models" ${status?.hasKey ? '' : 'disabled'}>Load models</button></div>`
            : `<div class="kai-muted">Sends ~200 past candles of this market (features + whether price reached ±1/2/3 ATR within ${KUMO_HORIZON} candles) and asks the same for now.</div>`
        }
        <div class="kai-row"><button class="kai-go" data-kai="go" ${status?.hasKey && !busy && app.feed ? '' : 'disabled'}>🔮 Forecast ${esc(app.feed?.symbol ?? '')} ${tfLabel(app.cfg.timeframeMs)}</button>
          <label><input type="checkbox" data-kai="show"${showOnChart ? ' checked' : ''}> Draw on chart</label>
          ${busy ? `<span class="kai-muted">${esc(busy)}</span>` : ''}</div>
        ${app.feed ? '' : '<div class="kai-muted">Start a feed first.</div>'}
        ${notice ? `<div class="kai-muted">ℹ ${esc(notice)}</div>` : ''}
        ${error ? `<div class="kai-err">${esc(error)}</div>` : ''}
        ${forecastHtml()}
        ${statsHtml()}
        <p class="kai-muted">${engine === 'kumo' ? "Kumo's probabilities come from this market's own recent history; each is shown next to its base rate" : "A language model's reading of the measured analysis"} — not a proven predictor and not financial advice. Kumo never places orders; check its track record before acting on it.</p>
      </div>`;
    }
  };

  /** Closed candles of the chart's market and timeframe (venue history when available, else the chart's own). */
  const closedBars = async (signal: AbortSignal): Promise<ExpBar[]> => {
    const feed = app.feed!;
    const tf = app.cfg.timeframeMs;
    let bars: ExpBar[] = [];
    if (hasHistory(feed)) {
      try {
        bars = (await fetchHistoryBars(feed, tf, new PriceGrid(Math.max(app.grid?.rowSize ?? 1, 1e-9)), 1000, signal)).map(toExp);
      } catch {
        bars = [];
      }
    }
    if (bars.length < 150) bars = (app.fp?.bars ?? []).map(toExp);
    const now = Date.now();
    return bars.filter((b) => b.t + tf <= now);
  };

  const forecast = async () => {
    const a = api();
    const feed = app.feed;
    if (!a || !feed || busy) return;
    const tf = app.cfg.timeframeMs;
    const ac = new AbortController();
    const changed = () => app.feed !== feed || app.cfg.timeframeMs !== tf;
    error = '';
    notice = '';
    busy = 'Reading the market…';
    render();
    try {
      const bars = await closedBars(ac.signal);
      if (changed()) throw new Error('The feed or timeframe changed — forecast again.');
      if (bars.length < 150) throw new Error(`Need at least 150 closed candles (have ${bars.length}).`);
      const lastBar = bars[bars.length - 1];
      let f: KumoForecast;
      let modelName: string;
      if (engine === 'kumo') {
        const req = buildKumoRelational(bars);
        if (!req) throw new Error(`Kumo needs at least 300 closed candles (have ${bars.length}).`);
        busy = `Asking NVIDIA kumo-relational (${req.anchors} past candles as context)…`;
        render();
        const res = await a.kumo(req.payload);
        if (res.error || res.result === undefined) throw new Error(res.error ?? 'No answer.');
        if (changed()) throw new Error('The feed or timeframe changed — forecast again.');
        f = kumoRelationalForecast(parseKumoRelational(res.result, req), req, fmtP);
        modelName = 'nvidia/kumo-relational';
      } else {
        const cat = categoryOf(feed.feedKind ?? '', feed.symbol);
        const analysis = analyzeMarket(bars, tf, cat ? MODELS[cat]?.model : undefined, fmtP);
        const reads: TfRead[] = [];
        if (hasHistory(feed)) {
          for (const h of HTF) {
            if (h.ms <= tf) continue;
            try {
              const hb = (await fetchHistoryBars(feed, h.ms, new PriceGrid(1), h.bars, ac.signal)).map(toExp).filter((b) => b.t + h.ms <= Date.now());
              const r = analyzeTf(h.tf, hb);
              if (r) reads.push(r);
            } catch {
              /* that timeframe is unavailable on this venue */
            }
            if (changed()) throw new Error('The feed or timeframe changed — forecast again.');
          }
        }
        const own = analyzeTf(tfLabel(tf), bars.slice(-300));
        if (own) reads.push(own);
        // Real aggressor delta only (history-built candles carry estimates).
        const delta = (app.fp?.bars ?? [])
          .filter((b) => !b.approx && b.start + tf <= Date.now())
          .slice(-20)
          .map((b) => b.delta);
        const user = buildKumoPrompt({ symbol: feed.symbol, tfLabel: tfLabel(tf), tfMs: tf, bars, analysis, reads, top: reads.length ? topDown(reads) : undefined, delta: delta.length >= 5 ? delta : undefined, fmt: fmtP });
        busy = `Asking ${status?.model ?? 'the model'}…`;
        render();
        const res = await a.forecast({ system: KUMO_SYSTEM, user });
        if (res.switched) {
          notice = `NVIDIA retired ${res.switched.from}; switched to ${res.switched.to} (change it under Model).`;
          status = await a.status();
        }
        if (res.error || !res.text) throw new Error(res.error ?? 'No answer.');
        if (changed()) throw new Error('The feed or timeframe changed — forecast again.');
        const parsed = parseKumo(res.text, lastBar.c, atrOf(bars));
        if (!parsed.ok) throw new Error(`Forecast not usable: ${parsed.error}`);
        f = parsed.forecast;
        modelName = res.model ?? status?.model ?? '';
      }
      const rec: KumoRecord = {
        id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        symbol: feed.symbol,
        kind: feed.feedKind ?? '',
        tfMs: tf,
        at: lastBar.t,
        price: lastBar.c,
        dir: f.dir,
        target: f.target,
        invalidation: f.invalidation,
        horizonBars: f.horizonBars,
        confidence: f.confidence,
        model: modelName,
      };
      records.push(rec);
      records = records.slice(-MAX_RECORDS);
      save();
      last = { rec, f };
      app.dirty = true;
    } catch (e) {
      error = String((e as Error)?.message ?? e).slice(0, 300);
    } finally {
      busy = '';
      render();
    }
  };

  /** Scores open forecasts of the chart's market from its live candles (cheap; runs every few seconds). */
  const scoreLive = () => {
    const feed = app.feed;
    if (!feed) return;
    const tf = app.cfg.timeframeMs;
    const open = records.filter((r) => !r.outcome && r.symbol === feed.symbol && r.kind === (feed.feedKind ?? '') && r.tfMs === tf);
    if (!open.length) return;
    const now = Date.now();
    const bars = (app.fp?.bars ?? []).map(toExp).filter((b) => b.t + tf <= now);
    let changed = false;
    for (const r of open) {
      const s = scoreKumo(r, bars);
      if (s) {
        Object.assign(r, s);
        changed = true;
      }
    }
    if (changed) {
      save();
      render();
      app.dirty = true;
    }
  };

  /** Scores open forecasts of other markets from venue history (on request). */
  const rescoreAll = async () => {
    if (busy) return;
    busy = 'Re-scoring…';
    render();
    const groups = new Map<string, KumoRecord[]>();
    for (const r of records) {
      if (r.outcome) continue;
      const k = `${r.kind}|${r.symbol}|${r.tfMs}`;
      groups.set(k, [...(groups.get(k) ?? []), r]);
    }
    for (const [k, rs] of groups) {
      const [kind, symbol, tfS] = k.split('|');
      const tf = Number(tfS);
      try {
        const feed = createFeed(kind, symbol);
        if (!feed || !hasHistory(feed)) continue;
        const oldest = Math.min(...rs.map((r) => r.at));
        const need = Math.min(1500, Math.ceil((Date.now() - oldest) / tf) + 5);
        const now = Date.now();
        const bars = (await fetchHistoryBars(feed, tf, new PriceGrid(1), need)).map(toExp).filter((b) => b.t + tf <= now);
        for (const r of rs) {
          const s = scoreKumo(r, bars);
          if (s) Object.assign(r, s);
        }
      } catch {
        /* venue unavailable: try again later */
      }
    }
    save();
    busy = '';
    render();
  };

  const onWin = async (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-kai]')?.dataset.kai;
    const a = api();
    if (!act || !a) return;
    if (e.type === 'change') {
      if (act === 'model') {
        const r = await a.setModel((t as HTMLSelectElement).value);
        error = r.error ?? '';
        status = r;
        render();
      } else if (act === 'engine') {
        engine = (t as HTMLSelectElement).value === 'chat' ? 'chat' : 'kumo';
        try {
          localStorage.setItem(`${KEY}.engine`, engine);
        } catch {
          /* storage unavailable */
        }
        render();
      } else if (act === 'show') {
        showOnChart = (t as HTMLInputElement).checked;
        app.dirty = true;
      }
      return;
    }
    if (act === 'savekey') {
      const input = t.closest('.kai')?.querySelector<HTMLInputElement>('[data-kai="key"]');
      const v = input?.value ?? '';
      if (input) input.value = '';
      const r = await a.setKey(v);
      error = r.error ?? '';
      status = r;
      render();
    } else if (act === 'forget') {
      if (!confirm('Remove the saved NVIDIA API key from this computer?')) return;
      status = await a.setKey('');
      render();
    } else if (act === 'models') {
      busy = 'Loading models…';
      render();
      const r = await a.models();
      busy = '';
      error = r.error ?? '';
      models = r.models ?? [];
      render();
    } else if (act === 'go') void forecast();
    else if (act === 'rescore') void rescoreAll();
    else if (act === 'clear') {
      if (!confirm('Clear the Kumo AI track record on this computer?')) return;
      records = [];
      last = undefined;
      save();
      render();
      app.dirty = true;
    }
  };

  // ── Chart: arrow from the forecast candle to the target at the horizon, invalidation line, label ──
  let dead = false;
  const prev = chart.overlay;
  chart.overlay = (g, t) => {
    prev?.(g, t);
    if (dead || !showOnChart) return;
    const feed = app.feed;
    if (!feed) return;
    const tf = app.cfg.timeframeMs;
    const r = [...records].reverse().find((x) => x.symbol === feed.symbol && x.kind === (feed.feedKind ?? '') && x.tfMs === tf);
    // A resolved forecast stays visible for one more horizon so the result can be seen.
    if (!r || (r.outcome && Date.now() - (r.resolvedAt ?? 0) > r.horizonBars * tf)) return;
    // The forecast points into the future (right of the last candle) and its levels may lie outside the visible
    // price range: clamp into the plot so it is always visible, and say when a level is off-screen.
    const top = (t.priceTop ?? 0) + 14;
    const bottom = t.priceBottom - 14;
    const clampY = (y: number) => Math.min(bottom, Math.max(top, y));
    const xEnd = Math.min(t.tsToX(r.at + tf * (r.horizonBars + 1)), t.plotRight - 6);
    const x0 = Math.min(t.tsToX(r.at + tf), xEnd - 60);
    const x1 = xEnd;
    const y0 = t.pToY(r.price);
    const ytRaw = t.pToY(r.target);
    const yiRaw = t.pToY(r.invalidation);
    if (![x0, x1, y0, ytRaw, yiRaw].every(Number.isFinite)) return;
    const yt = clampY(ytRaw);
    const yi = clampY(yiRaw);
    const off = (raw: number, y: number) => (raw < y ? ' ↑ off-screen' : raw > y ? ' ↓ off-screen' : '');
    const col = r.dir === 'up' ? '#26a69a' : r.dir === 'down' ? '#ef5350' : '#ffb74d';
    g.lineWidth = 1.5;
    if (r.dir === 'range') {
      g.fillStyle = 'rgba(255,183,77,0.10)';
      g.fillRect(x0, Math.min(yt, yi), x1 - x0, Math.abs(yi - yt));
      g.strokeStyle = col;
      g.setLineDash([5, 4]);
      g.strokeRect(x0, Math.min(yt, yi), x1 - x0, Math.abs(yi - yt));
    } else {
      g.strokeStyle = col;
      g.setLineDash([]);
      g.beginPath();
      g.moveTo(x0, y0);
      g.lineTo(x1, yt);
      g.stroke();
      const ang = Math.atan2(yt - y0, x1 - x0);
      g.fillStyle = col;
      g.beginPath();
      g.moveTo(x1, yt);
      g.lineTo(x1 - 9 * Math.cos(ang - 0.4), yt - 9 * Math.sin(ang - 0.4));
      g.lineTo(x1 - 9 * Math.cos(ang + 0.4), yt - 9 * Math.sin(ang + 0.4));
      g.closePath();
      g.fill();
      g.setLineDash([6, 4]);
      g.beginPath();
      g.moveTo(x0, yt);
      g.lineTo(x1, yt);
      g.stroke();
      g.strokeStyle = '#ef5350';
      g.beginPath();
      g.moveTo(x0, yi);
      g.lineTo(x1, yi);
      g.stroke();
    }
    g.setLineDash([]);
    g.font = '11px system-ui, sans-serif';
    g.fillStyle = col;
    const res = r.outcome ? (r.outcome === 'target' ? ' ✓' : r.outcome === 'invalidated' ? ' ✗' : ' · expired') : '';
    const lbl =
      r.dir === 'range'
        ? `Kumo AI range ${fmtP(r.invalidation)}–${fmtP(r.target)}${res}`
        : `Kumo AI ${r.dir === 'up' ? '▲' : '▼'} ${fmtP(r.target)} (${(((r.target - r.price) / r.price) * 100).toFixed(2)} %)${res}${off(ytRaw, yt)}`;
    // Labels end at the arrow tip (the plot's right edge can sit under the volume profile).
    g.fillText(lbl, Math.max(8, x1 - g.measureText(lbl).width - 6), yt + (yt <= top + 1 ? 14 : -5));
    if (r.dir !== 'range') {
      g.fillStyle = '#ef5350';
      const w = `wrong at ${fmtP(r.invalidation)}${off(yiRaw, yi)}`;
      g.fillText(w, Math.max(8, x1 - g.measureText(w).width - 6), yi + (yi > y0 ? 14 : -5));
    }
  };

  const timer = setInterval(scoreLive, 5000);

  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.append(style);

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'kumo-ai',
        title: '🔮 Kumo AI — where next, how far',
        build: (body: HTMLElement) => {
          bodies.add(body);
          const h = (e: Event) => void onWin(e);
          body.addEventListener('click', h);
          body.addEventListener('change', h);
          void refreshStatus();
          render();
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', h);
            body.removeEventListener('change', h);
          };
        },
      },
    }),
  );
  const open = () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'kumo-ai' } }));

  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const group = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup') ?? []).find((g) => g.querySelector('.rcap')?.textContent?.trim() === 'Institutional');
  const col = group?.querySelector<HTMLElement>('.rcol2');
  if (col) {
    const btn = document.createElement('button');
    btn.textContent = '🔮 Kumo AI forecast';
    btn.title = 'NVIDIA-hosted AI: where this market goes next, how far, and what proves it wrong — scored afterwards';
    btn.addEventListener('click', open);
    col.append(btn);
  }

  return {
    open,
    destroy() {
      dead = true;
      clearInterval(timer);
      style.remove();
      app.dirty = true;
    },
  };
}
