import type { OrderflowApp } from '../app';
import { BridgeLink, isBridgeFeed, parseHello, pointValueFromHello, rowSizeFromHello } from '../feeds/bridgeProtocol';
import { APEX_SETUP } from '../feeds/ninjaBridge';
import { mt5Api } from '../feeds/mt5Bridge';
import { ATAS_PORT, ATAS_SETUP } from '../feeds/atasBridge';

/**
 * Tools → Bridges: one-click setup of the NinjaTrader 8 / Apex, MetaTrader 5 and ATAS bridges (desktop app) plus a
 * live status block with "Test connection". Setup never edits MT5/NT8/ATAS settings and never starts or closes a
 * terminal / ATAS; the steps that cannot be automated safely are listed instead.
 */

interface Mt5Terminal {
  id: string;
  label: string;
  dataDir: string;
  installDir: string;
  terminal64: string;
  metaeditor: string;
  running: boolean;
  expertsDir: string;
  installed: boolean;
  compiled: boolean;
}
interface CompileItem {
  file: string;
  line?: number;
  col?: number;
  code: number;
  text: string;
}
interface CompileResult {
  ok: boolean;
  errors: CompileItem[];
  warnings: CompileItem[];
  errorCount: number;
  warningCount: number;
  summary: string;
  log?: string;
  ex5?: boolean;
}
interface DetectResult {
  root: string;
  mt5: Mt5Terminal[];
  nt8: { found: boolean; root: string; indicators: string; installed: boolean };
  atas?: AtasDetect;
  mt5Steps: string[];
  nt8Steps: string[];
  atasSteps?: string[];
  listener: { listening: boolean; port: number; error?: string; connections: number; active?: { lastMsgAt: number; hello?: string } };
}
interface AtasDetect {
  found: boolean;
  installDir: string;
  dataDir: string;
  dataFound: boolean;
  indicators: string;
  indicatorsFound: boolean;
  installed: boolean;
  running: boolean;
}
interface Mt5LoginRequest {
  termId: string;
  login: string;
  server: string;
  password?: string;
  /** Keep the password in TradeMax (encrypted with the OS keychain). */
  remember: boolean;
  /** Let MT5 itself remember the password. */
  mt5Remember: boolean;
  allowOrders: boolean;
  symbol: string;
  tfMs: number;
}

interface BridgesApi {
  detect(): Promise<DetectResult>;
  installMt5(id: string): Promise<{ ok: boolean; file?: string; compile?: CompileResult; error?: string }>;
  compileMt5(id: string): Promise<{ ok: boolean; compile?: CompileResult; error?: string }>;
  launchMt5(id: string): Promise<{ ok: boolean; already?: boolean; error?: string }>;
  revealMt5(id: string): Promise<boolean>;
  mt5Accounts?(): Promise<{ accounts: Array<{ login: string; server: string; hasPassword: boolean }>; canEncrypt: boolean }>;
  mt5Login?(req: Mt5LoginRequest): Promise<{ ok: boolean; error?: string; period?: string; symbol?: string; usedSavedPassword?: boolean; noPassword?: boolean }>;
  mt5Forget?(login: string, server: string): Promise<boolean>;
  installNt8(): Promise<{ ok: boolean; file?: string; error?: string }>;
  installAtas?(): Promise<{ ok: boolean; file?: string; running?: boolean; error?: string }>;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: Array<Node | string>): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else e.setAttribute(k, v);
  }
  e.append(...kids);
  return e;
}

function ageText(ms: number): string {
  if (!(ms >= 0) || !Number.isFinite(ms)) return '—';
  return ms < 1500 ? 'just now' : ms < 90_000 ? `${Math.round(ms / 1000)} s ago` : `${Math.round(ms / 60_000)} min ago`;
}

/** Renders a MetaEditor compile result. */
export function compileSummary(c: CompileResult): HTMLElement {
  const box = el('div', { class: c.ok ? 'pos' : 'neg' });
  box.append(el('div', { text: `${c.ok ? '✔ compiled' : '✖ compile failed'} — ${c.summary}` }));
  const list = el('ul', { style: 'margin:4px 0;padding-left:18px;font-size:11px' });
  for (const e of c.errors) list.append(el('li', { class: 'neg', text: `error ${e.code} (line ${e.line ?? '?'}:${e.col ?? '?'}): ${e.text}` }));
  for (const w of c.warnings) list.append(el('li', { class: 'muted', text: `warning ${w.code} (line ${w.line ?? '?'}:${w.col ?? '?'}): ${w.text}` }));
  if (list.childElementCount) box.append(list);
  return box;
}

/** "Test connection" for the NT8 / ATAS indicator without a running feed: ws://…/probe answers with a hello only. */
function probeNt8(port = 8765, timeoutMs = 3000, who = 'NT8'): Promise<string> {
  return new Promise((resolve) => {
    let ws: WebSocket;
    const t0 = performance.now();
    try {
      ws = new WebSocket(`ws://127.0.0.1:${port}/probe`);
    } catch (e) {
      return resolve(`cannot open socket: ${String(e)}`);
    }
    let done = false;
    const finish = (s: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* closed */
      }
      resolve(s);
    };
    const timer = setTimeout(() => finish(ws.readyState === WebSocket.OPEN ? 'connected, but no hello within 3 s (v1 indicator? it only sends trades)' : `no ${who} bridge on 127.0.0.1:${port}`), timeoutMs);
    ws.onmessage = (ev) => {
      let m: unknown;
      try {
        m = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      const h = parseHello(m);
      if (h) finish(`OK · v${h.v} · ${h.symbol} · tick ${rowSizeFromHello(h)} · point value ${pointValueFromHello(h) ?? '?'} · orders ${h.ordersAllowed ? 'ALLOWED' : 'off'} · ${Math.round(performance.now() - t0)} ms`);
      else finish('connected (v1 indicator: data only, no hello / history)');
    };
    ws.onerror = () => finish(`no ${who} bridge on 127.0.0.1:${port} (indicator not on a chart, or ${who} not running)`);
  });
}

export function mountBridgeSetup(ctx: { app: OrderflowApp; feedKind: () => string }): { destroy(): void } {
  const { app } = ctx;
  const tools = document.getElementById('toolsTab');
  if (!tools || document.getElementById('bridgeSetup')) return { destroy() {} };
  const desktop = (window as unknown as { trademaxDesktop?: { bridges?: BridgesApi; openExternal?(url: string): Promise<boolean> } }).trademaxDesktop;
  const api = desktop?.bridges;
  const root = el('div', { id: 'bridgeSetup' });
  // Before the TradingView/Apex block (feedBridges) when present, so the setup comes first.
  const anchor = document.getElementById('feedBridges');
  if (anchor) tools.insertBefore(root, anchor);
  else tools.append(root);

  // ── Live status ─────────────────────────────────────────────────────────
  const status = el('div', { class: 'crowd', style: 'font-size:12px' });
  const testBtn = el('button', { text: 'Test connection' });
  const testOut = el('div', { class: 'muted', style: 'font-size:12px' });
  root.append(el('h3', { text: 'Bridges — NinjaTrader 8 / Apex / MetaTrader 5 / ATAS' }), status, el('div', { class: 'btnrow' }, testBtn), testOut);

  const renderStatus = () => {
    const f = app.feed;
    if (!f || !isBridgeFeed(f)) {
      status.innerHTML = '';
      status.append(el('div', { class: 'muted', text: `No bridge feed running (Home → Feed → NinjaTrader 8 bridge / Apex / MetaTrader 5 bridge / ATAS bridge, then Start). Selected: ${ctx.feedKind()}.` }));
      return;
    }
    const link: BridgeLink = f.bridge;
    const h = link.hello;
    const now = Date.now();
    const state = app.status.state;
    const bars = app.fp?.bars ?? [];
    const exactBars = bars.reduce((n, b) => n + (b.approx ? 0 : 1), 0);
    const historyText = app.historyLoading
      ? app.status.detail ?? 'loading…'
      : app.history
        ? link.kind === 'atas'
          ? `${exactBars} exact footprint bars (ATAS clusters + live), ${bars.length - exactBars} approx`
          : `${app.history.trades} ticks exact, ${app.history.approxBars} approx bars`
        : h
          ? 'none'
          : 'v1 bridge: no history';
    const rows: Array<[string, string, string?]> = [
      ['Bridge', link.kind === 'vendor' ? `${f.name} — direct connection (Tools → Connections)` : `${link.kind === 'mt5' ? 'MetaTrader 5 EA' : link.kind === 'atas' ? 'ATAS indicator "TradeMax Bridge"' : 'NinjaTrader 8 indicator'} · protocol v${link.version || '?'}`],
      ['Connection', link.connected ? 'connected' : 'waiting…', link.connected ? 'pos' : 'neg'],
      ['Last message', link.lastMsgAt ? ageText(now - link.lastMsgAt) : 'none yet'],
      ['Last market data', link.lastDataAt ? ageText(now - link.lastDataAt) : 'none yet'],
      ['Instrument', `${h?.symbol ?? f.symbol}${h?.exchange ? ` (${h.exchange})` : ''}`],
      ['Tick size / row', `${h ? rowSizeFromHello(h) ?? '?' : '?'} / ${app.grid?.rowSize ?? '?'}`],
      ['Point value', `${h ? pointValueFromHello(h) ?? '?' : '?'} (strategy uses ${app.cfg.risk.pointValue})`],
      ['History', historyText],
      ['Orders', h ? (h.ordersAllowed ? 'allowed by the bridge' : 'off in the bridge (data only)') : '—'],
      ['Auto-reconnect', link.kind === 'mt5' ? 'EA reconnects every few seconds (it is the client)' : link.kind === 'vendor' ? (state === 'reconnecting' ? `reconnecting… ${app.status.detail ?? ''}` : 'on (backoff 0.5 s → 30 s)') : state === 'reconnecting' ? `reconnecting… ${app.status.detail ?? ''}` : 'on (backoff 0.5 s → 30 s, heartbeat watchdog)', state === 'reconnecting' ? 'neg' : undefined],
    ];
    const t = el('table');
    for (const [k, v, cls] of rows) t.append(el('tr', {}, el('td', { text: k }), el('td', cls ? { class: cls, text: v } : { text: v })));
    status.innerHTML = '';
    status.append(t);
  };
  const statusTimer = setInterval(renderStatus, 1000);
  renderStatus();

  testBtn.addEventListener('click', async () => {
    testOut.textContent = 'Testing…';
    const f = app.feed;
    if (f && isBridgeFeed(f) && f.bridge.kind === 'vendor') {
      testOut.textContent = `${f.name}: ${f.bridge.connected ? `connected · last market data ${f.bridge.lastDataAt ? ageText(Date.now() - f.bridge.lastDataAt) : 'none yet'}` : 'not connected'} — use Tools → Connections → Test for the vendor check`;
      return;
    }
    if (f && isBridgeFeed(f) && f.bridge.connected) {
      const rtt = await f.bridge.ping();
      testOut.textContent =
        rtt !== undefined
          ? `OK · ping ${Math.round(rtt)} ms · ${f.bridge.hello?.symbol ?? f.symbol}`
          : f.bridge.version >= 2
            ? 'no pong within 3 s — the bridge is connected but not answering'
            : `connected v1 bridge (no ping support) · last message ${ageText(Date.now() - f.bridge.lastMsgAt)}`;
      return;
    }
    const kind = ctx.feedKind();
    if (kind === 'mt5') {
      const st = await mt5Api()?.mt5Status?.();
      testOut.textContent = !st
        ? 'MT5 bridge needs the TradeMax desktop app'
        : !st.listening
          ? `listener not running: ${st.error ?? 'unknown'}`
          : st.active
            ? `EA connected · last message ${ageText(Date.now() - st.active.lastMsgAt)} · press Start to use it`
            : `listening on 127.0.0.1:${st.port} — no EA connected (attach TradeMaxBridge to a chart, allow 127.0.0.1)`;
      return;
    }
    if (kind === 'atas') {
      testOut.textContent = `ATAS: ${await probeNt8(ATAS_PORT, 3000, 'ATAS')}`;
      return;
    }
    testOut.textContent = `NT8: ${await probeNt8()}`;
  });

  // ── MetaTrader 5 setup ─────────────────────────────────────────────────
  const mt5Box = el('div');
  const nt8Box = el('div');
  const atasBox = el('div', { id: 'atasBridgeSetup' });
  const detectBtn = el('button', { text: 'Detect' });
  root.append(
    el('h3', { text: 'MetaTrader 5 bridge setup' }),
    mt5Box,
    el('h3', { text: 'NinjaTrader 8 / Apex bridge setup' }),
    nt8Box,
    el('h3', { text: 'ATAS bridge setup (Rithmic / CQG / crypto data from your ATAS)' }),
    atasBox,
    el('div', { class: 'btnrow' }, detectBtn),
  );

  if (!api) {
    mt5Box.append(el('div', { class: 'muted', text: 'One-click install needs the TradeMax desktop app. Manually: copy bridges/mt5/TradeMaxBridge.mq5 into <MT5 data folder>\\MQL5\\Experts\\ and compile it in MetaEditor.' }));
    nt8Box.append(el('div', { class: 'muted', text: APEX_SETUP }));
    atasBox.append(
      el('div', {
        class: 'muted',
        text: `${ATAS_SETUP}. Without the desktop app: build bridges/atas (dotnet build -c Release) and copy bin\\TradeMax.AtasBridge.dll into %APPDATA%\\ATAS\\Indicators yourself, then restart ATAS.`,
      }),
    );
    detectBtn.hidden = true;
    return {
      destroy() {
        clearInterval(statusTimer);
        root.remove();
      },
    };
  }

  const steps = (list: string[]) => {
    const ol = el('ol', { style: 'margin:4px 0;padding-left:18px;font-size:12px' });
    for (const s of list) ol.append(el('li', { text: s }));
    return ol;
  };

  const renderMt5 = (d: DetectResult) => {
    mt5Box.innerHTML = '';
    const L = d.listener;
    mt5Box.append(
      el('div', { class: L.listening ? 'muted' : 'neg', text: L.listening ? `Listener 127.0.0.1:${L.port} · ${L.connections} EA connection(s)` : `Listener not running: ${L.error ?? 'unknown'}` }),
    );
    if (!d.mt5.length) {
      mt5Box.append(el('div', { class: 'muted', text: 'No MetaTrader 5 terminal data folders found under %APPDATA%\\MetaQuotes\\Terminal.' }));
      return;
    }
    for (const t of d.mt5) {
      const out = el('div', { style: 'font-size:12px' });
      const install = el('button', { class: 'primary', text: t.installed ? 'Reinstall + compile' : 'Install bridge' });
      const compile = el('button', { text: 'Compile' });
      compile.hidden = !t.installed;
      const reveal = el('button', { text: 'Open folder' });
      const launch = el('button', { text: t.running ? 'Running' : 'Start terminal', title: 'Starts this terminal (TradeMax never closes a terminal)' });
      launch.toggleAttribute('disabled', t.running || !t.terminal64);
      install.addEventListener('click', async () => {
        install.disabled = true;
        out.textContent = 'Copying and compiling with MetaEditor…';
        const r = await api.installMt5(t.id);
        install.disabled = false;
        out.innerHTML = '';
        if (r.error) out.append(el('div', { class: 'neg', text: r.error }));
        if (r.file) out.append(el('div', { class: 'muted', text: `Installed: ${r.file}` }));
        if (r.compile) out.append(compileSummary(r.compile));
        if (r.ok) out.append(el('div', { text: 'Remaining manual steps (cannot be automated safely):' }), steps(d.mt5Steps));
        compile.hidden = false;
      });
      compile.addEventListener('click', async () => {
        out.textContent = 'Compiling…';
        const r = await api.compileMt5(t.id);
        out.innerHTML = '';
        if (r.error) out.append(el('div', { class: 'neg', text: r.error }));
        if (r.compile) out.append(compileSummary(r.compile));
      });
      reveal.addEventListener('click', () => void api.revealMt5(t.id));
      launch.addEventListener('click', async () => {
        const r = await api.launchMt5(t.id);
        out.textContent = r.ok ? (r.already ? 'Already running.' : 'Terminal starting…') : `Could not start: ${r.error}`;
      });
      const login = el('button', { text: 'Log in to MT5 account…', title: 'Start this MetaTrader 5 terminal logged in to your broker account, with the TradeMax bridge attached' });
      login.hidden = !api.mt5Login;
      login.addEventListener('click', () => void openLogin(t, out));
      mt5Box.append(
        el(
          'div',
          { class: 'crowd', style: 'margin:6px 0' },
          el('div', {}, el('b', { text: t.label }), ' ', el('span', { class: t.running ? 'pos' : 'muted', text: t.running ? '● running' : '○ not running' })),
          el('div', { class: 'muted', style: 'font-size:11px;word-break:break-all', text: `${t.installDir} · data ${t.dataDir}` }),
          el('div', { class: 'muted', style: 'font-size:11px', text: `Bridge: ${t.installed ? (t.compiled ? 'installed + compiled' : 'installed, not compiled') : 'not installed'}${t.metaeditor ? '' : ' · MetaEditor64.exe not found'}` }),
          el('div', { class: 'btnrow' }, install, compile, reveal, launch, login),
          out,
        ),
      );
    }
    mt5Box.append(el('details', {}, el('summary', { text: 'Manual steps after installing' }), steps(d.mt5Steps)));
  };

  /** Account login form: the official terminal starts logged in to your account with the bridge on a chart. */
  const openLogin = async (t: DetectResult['mt5'][number], out: HTMLElement): Promise<void> => {
    if (!api.mt5Login || !api.mt5Accounts) return;
    const saved = await api.mt5Accounts();
    out.innerHTML = '';
    const inp = (attrs: Record<string, string>) => el('input', { style: 'width:170px', ...attrs });
    const fLogin = inp({ type: 'text', inputmode: 'numeric', placeholder: 'Login (account number)', autocomplete: 'off' });
    const fServer = inp({ type: 'text', placeholder: 'Server (e.g. MetaQuotes-Demo)', autocomplete: 'off', spellcheck: 'false' });
    const fPass = inp({ type: 'password', placeholder: 'Password', autocomplete: 'new-password' });
    const sym = ctx.app.feed?.feedKind === 'mt5' && ctx.app.feed.symbol !== 'MT5' ? ctx.app.feed.symbol : 'EURUSD';
    const fSym = inp({ type: 'text', value: sym, placeholder: 'Chart symbol', spellcheck: 'false' });
    const chk = (label: string, on: boolean, title = '') => {
      const c = el('input', { type: 'checkbox' });
      c.checked = on;
      return { c, row: el('label', { style: 'display:flex;gap:6px;align-items:center', title }, c, label) };
    };
    const remember = chk('Remember the password in TradeMax (encrypted)', saved.canEncrypt, saved.canEncrypt ? '' : 'Encryption is not available on this PC: the password is not stored');
    remember.c.disabled = !saved.canEncrypt;
    const mt5Remember = chk('Let MetaTrader 5 remember it too', false);
    const orders = chk('Allow order commands from TradeMax (live orders on this account)', false, 'Off = data only. On = the EA accepts TradeMax orders (every order needs a stop loss); TradeMax live trading still starts in PAPER.');
    const go = el('button', { class: 'primary', text: 'Log in + start MT5' });
    const msg = el('div', { style: 'font-size:12px' });
    const list = el('div', { style: 'display:flex;flex-wrap:wrap;gap:4px' });
    for (const a of saved.accounts) {
      const chip = el('button', { text: `${a.login} · ${a.server}${a.hasPassword ? ' 🔒' : ''}`, title: a.hasPassword ? 'Saved (password encrypted)' : 'Saved (no password stored)' });
      chip.addEventListener('click', () => {
        fLogin.value = a.login;
        fServer.value = a.server;
        fPass.value = '';
        fPass.placeholder = a.hasPassword ? 'Saved password will be used' : 'Password';
      });
      const x = el('button', { text: '✕', title: 'Forget this account (and its saved password)' });
      x.addEventListener('click', async () => {
        await api.mt5Forget?.(a.login, a.server);
        void openLogin(t, out);
      });
      list.append(el('span', { style: 'display:inline-flex;gap:2px' }, chip, x));
    }
    go.addEventListener('click', async () => {
      const sv = saved.accounts.find((a) => a.login === fLogin.value.trim() && a.server === fServer.value.trim());
      if (!fPass.value && !sv?.hasPassword && !confirm('No password entered and none saved for this account. MetaTrader 5 will open its own login window and ask for it (unless it already remembers it). Start anyway?')) return;
      go.disabled = true;
      msg.className = 'muted';
      msg.textContent = 'Starting MetaTrader 5…';
      const r = await api.mt5Login!({
        termId: t.id,
        login: fLogin.value.trim(),
        server: fServer.value.trim(),
        password: fPass.value || undefined,
        remember: remember.c.checked,
        mt5Remember: mt5Remember.c.checked,
        allowOrders: orders.c.checked,
        symbol: fSym.value.trim(),
        tfMs: ctx.app.cfg.timeframeMs,
      });
      fPass.value = '';
      go.disabled = false;
      if (!r.ok) {
        msg.className = 'neg';
        msg.textContent = r.error ?? 'could not start';
        return;
      }
      msg.className = 'pos';
      msg.textContent = `MetaTrader 5 is starting, logged in to ${fLogin.value.trim()} on ${fServer.value.trim()}, with TradeMaxBridge on ${r.symbol} ${r.period}${r.usedSavedPassword ? ' (saved password)' : ''}${r.noPassword ? ' (no password given: MT5 uses the one it remembers, or asks)' : ''}. Then choose Feed → MetaTrader 5 bridge and press Connect. First time only: in MT5 Tools → Options → Expert Advisors, allow WebRequest for 127.0.0.1.`;
    });
    out.append(
      el(
        'div',
        { class: 'crowd', style: 'margin-top:6px;display:grid;gap:4px' },
        el('b', { text: 'Log in to your MetaTrader 5 account' }),
        el('div', { class: 'muted', style: 'font-size:11px', text: 'TradeMax starts the official MetaTrader 5 terminal logged in to your broker account (MetaQuotes allows no other client) and attaches the bridge to a chart. Close the terminal first. Your password goes only to that terminal; it is kept only if you tick Remember (encrypted with Windows), and the short-lived startup file holding it is deleted after 20 s.' }),
        saved.accounts.length ? list : el('span'),
        el('div', { class: 'btnrow' }, fLogin, fServer),
        el('div', { class: 'btnrow' }, fPass, fSym),
        remember.row,
        mt5Remember.row,
        orders.row,
        el('div', { class: 'btnrow' }, go),
        msg,
      ),
    );
  };

  const renderNt8 = (d: DetectResult) => {
    nt8Box.innerHTML = '';
    const out = el('div', { style: 'font-size:12px' });
    if (d.nt8.found) {
      const install = el('button', { class: 'primary', text: d.nt8.installed ? 'Reinstall indicator' : 'Install bridge' });
      install.addEventListener('click', async () => {
        const r = await api.installNt8();
        out.innerHTML = '';
        if (!r.ok) return void out.append(el('div', { class: 'neg', text: r.error ?? 'install failed' }));
        out.append(
          el('div', { class: 'pos', text: `Installed: ${r.file}` }),
          el('div', { text: 'Now press F5 in the NinjaScript Editor (or restart NinjaTrader 8) — NT8 compiles changed scripts. Then:' }),
          steps(d.nt8Steps.slice(1)),
        );
      });
      nt8Box.append(el('div', { class: 'muted', text: `NinjaTrader 8 found: ${d.nt8.root} · indicator ${d.nt8.installed ? 'installed' : 'not installed'}` }), el('div', { class: 'btnrow' }, install), out);
    } else {
      const link = el('button', { text: 'Get NinjaTrader 8 (ninjatrader.com)' });
      link.addEventListener('click', () => void desktop?.openExternal?.('https://ninjatrader.com/'));
      nt8Box.append(
        el('div', { class: 'neg', text: 'NinjaTrader 8 not found (no Documents\\NinjaTrader 8).' }),
        el('div', { class: 'btnrow' }, link),
        el('div', { text: 'Apex setup checklist:' }),
        steps([
          'Install NinjaTrader 8 and log in with the NinjaTrader license Apex gives you.',
          'Connect NT8 to your Apex account: Connections → the Apex Rithmic or Tradovate connection from the Apex dashboard.',
          'Come back here and press Install bridge (Detect first), then press F5 in the NinjaScript Editor or restart NT8.',
          'Open a chart of the instrument and add the TradeMaxBridge indicator.',
          'In TradeMax choose Feed → Apex and press Start.',
        ]),
      );
    }
  };

  const renderAtas = (d: DetectResult) => {
    atasBox.innerHTML = '';
    const a = d.atas;
    const atasSteps = d.atasSteps ?? [];
    if (!a) {
      atasBox.append(el('div', { class: 'muted', text: ATAS_SETUP }));
      return;
    }
    const out = el('div', { style: 'font-size:12px' });
    atasBox.append(
      el('div', {
        class: a.found ? 'muted' : 'neg',
        text: a.found ? `ATAS found: ${a.installDir} · ${a.running ? '● running' : '○ not running'}` : 'ATAS Platform not found in Program Files (x86)\\ATAS Platform.',
      }),
      el('div', {
        class: 'muted',
        style: 'font-size:11px;word-break:break-all',
        text: `Indicators folder: ${a.indicators}${a.indicatorsFound ? '' : ' (will be created)'} · bridge ${a.installed ? 'installed (TradeMax.AtasBridge.dll)' : 'not installed'}`,
      }),
    );
    if (a.found || a.dataFound) {
      const install = el('button', { class: 'primary', text: a.installed ? 'Reinstall bridge' : 'Install bridge' });
      install.addEventListener('click', async () => {
        if (!api.installAtas) return void (out.textContent = 'This TradeMax build cannot install the ATAS bridge (update the desktop app).');
        install.disabled = true;
        out.textContent = 'Copying TradeMax.AtasBridge.dll…';
        const r = await api.installAtas();
        install.disabled = false;
        out.innerHTML = '';
        if (!r.ok) return void out.append(el('div', { class: 'neg', text: r.error ?? 'install failed' }));
        out.append(
          el('div', { class: 'pos', text: `Installed: ${r.file}` }),
          el('div', { text: r.running ? 'ATAS is running: restart ATAS so it loads the new indicator DLL. Then:' : 'Start ATAS (it loads indicator DLLs at startup). Then:' }),
          steps(atasSteps.slice(1)),
        );
      });
      atasBox.append(el('div', { class: 'btnrow' }, install), out);
    } else {
      const link = el('button', { text: 'Get ATAS (atas.net)' });
      link.addEventListener('click', () => void desktop?.openExternal?.('https://atas.net/'));
      atasBox.append(el('div', { class: 'btnrow' }, link));
    }
    atasBox.append(el('div', { text: 'Checklist:' }), steps(atasSteps.length ? atasSteps : [ATAS_SETUP]));
  };

  const detect = async () => {
    detectBtn.disabled = true;
    try {
      const d = await api.detect();
      renderMt5(d);
      renderNt8(d);
      renderAtas(d);
    } catch (e) {
      mt5Box.textContent = `Detection failed: ${String(e)}`;
    } finally {
      detectBtn.disabled = false;
    }
  };
  detectBtn.addEventListener('click', () => void detect());
  void detect();

  return {
    destroy() {
      clearInterval(statusTimer);
      root.remove();
    },
  };
}
