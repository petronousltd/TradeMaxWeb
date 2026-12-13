import { ATAS_PRESETS } from '../feeds/atasPresets';
import { desktopVendorApi, desktopVendorTransport, listRithmicSystems, testDatabento, testDxFeed, testExante, testIb, testIqFeed, testRithmic, VENDOR_KINDS } from '../feeds/vendors';
import type { VendorKind } from '../feeds/vendors';
import { IB_SETUP } from '../feeds/vendors/ib';
import { IQFEED_SETUP } from '../feeds/vendors/iqfeed';
import { DXFEED_SETUP } from '../feeds/vendors/dxlink';
import { EXANTE_SETUP } from '../feeds/vendors/exante';
import { DATABENTO_SETUP } from '../feeds/vendors/databento';
import { RITHMIC_SETUP, RITHMIC_SYSTEMS, RITHMIC_TEST_GATEWAY } from '../feeds/vendors/rithmic';
import { BROKER_KINDS } from '../exec/brokers';
import { desktopBrokerTransport } from '../exec/brokers/attach';
import type { BrokerKind } from '../exec/brokers/types';
import { VENUE_PROFILES } from '../feeds/venue/venueProfiles';
import { testFixVenue } from '../feeds/venue/fixVenueFeed';

/**
 * Tools → Connections: settings for the native broker / data-vendor connectors (Interactive Brokers, IQFeed,
 * dxFeed and its resellers, Exante) with a Test button each, plus the list of ATAS-routed connections.
 *
 * Credentials are sent to the desktop main process once (Save) and stored there (userData, OS-encrypted when
 * available). They are never read back into this page: secret inputs stay empty and only show "saved". Nothing
 * here logs, and the values are only sent by the main process to that vendor's own endpoint / local gateway.
 */

type Cfg = Record<string, Record<string, string | number | boolean | undefined>>;

interface FieldDef {
  name: string;
  label: string;
  secret?: boolean;
  type?: 'number' | 'text' | 'checkbox';
  hint?: string;
}

const FIELDS: Record<string, FieldDef[]> = {
  rithmic: [
    { name: 'user', label: 'Rithmic user', secret: true },
    { name: 'password', label: 'Password', secret: true },
    { name: 'systemName', label: 'System name', hint: '"Rithmic Test" now; after conformance e.g. Rithmic 01, Rithmic Paper Trading or your prop firm’s system (Test lists them)' },
    { name: 'gateway', label: 'Gateway', hint: 'wss://rituz00100.rithmic.com:443 = Rithmic Test; production gateways come from Rithmic after conformance' },
    { name: 'appName', label: 'App name', hint: 'the application name Rithmic approved for you (conformance); TradeMax by default' },
    { name: 'appVersion', label: 'App version' },
  ],
  databento: [
    { name: 'apiKey', label: 'API key', secret: true, hint: 'db-… from databento.com → Portal → API keys; used only in the main process (hashed for the Live login, Basic auth for history)' },
    { name: 'dataset', label: 'Dataset', hint: 'GLBX.MDP3 = CME Group futures (CME, CBOT, NYMEX, COMEX)' },
    { name: 'depth', label: 'Depth schema', hint: 'mbp-10 (10 levels, default) · mbp-1 (top of book, cheaper) · none (trades only). The MBO feed always uses mbo.' },
    { name: 'histBars', label: 'History: 1-min bars', type: 'number', hint: 'ohlcv-1m candles loaded on connect (0 = off); billed per byte by Databento' },
    { name: 'histTradeMinutes', label: 'History: trade minutes', type: 'number', hint: 'minutes of exact trades loaded on connect (0 = off, max 240); billed per byte by Databento' },
  ],
  ib: [
    { name: 'host', label: 'Host', hint: '127.0.0.1 = TWS / IB Gateway on this PC' },
    { name: 'port', label: 'Port', type: 'number', hint: 'TWS 7497 paper / 7496 live · Gateway 4002 / 4001' },
    { name: 'clientId', label: 'Client id', type: 'number', hint: 'any number not used by another API program' },
  ],
  iqfeed: [
    { name: 'productId', label: 'Product id', hint: 'optional: your DTN developer product id (lets TradeMax ask IQConnect to log in)' },
    { name: 'login', label: 'IQFeed login', secret: true },
    { name: 'password', label: 'Password', secret: true },
    { name: 'l1Port', label: 'Level 1 port', type: 'number' },
    { name: 'l2Port', label: 'Level 2 port', type: 'number' },
    { name: 'histPort', label: 'History port', type: 'number' },
    { name: 'adminPort', label: 'Admin port', type: 'number' },
  ],
  exante: [
    { name: 'baseUrl', label: 'API base URL', hint: 'https://api-live.exante.eu (live) · https://api-demo.exante.eu (demo)' },
    { name: 'appId', label: 'Application id', secret: true },
    { name: 'accessKey', label: 'Access key', secret: true },
  ],
  dxfeed: [
    { name: 'endpoint', label: 'dxLink endpoint', hint: 'wss://… from dxFeed or your data provider' },
    { name: 'token', label: 'Token', secret: true, hint: 'sent only inside the dxLink AUTH message, never in the URL' },
    { name: 'orderSource', label: 'Order book source', hint: 'optional dxFeed Order source for depth (e.g. GLBX); empty = top of book from Quote' },
  ],
};

/** FIX market-data session of an institutional FX venue (LMAX, Cboe FX). */
const FIX_FIELDS: FieldDef[] = [
  { name: 'host', label: 'Host', hint: 'market-data host / IP from the venue (LMAX demo: fix-marketdata.london-demo.lmax.com)' },
  { name: 'port', label: 'Port', type: 'number', hint: 'LMAX: 443 · Cboe FX: the BookFeed port Cboe issued' },
  { name: 'tls', label: 'TLS', type: 'checkbox', hint: 'on for internet hosts (LMAX requires it); off only on a cross-connect / VPN' },
  { name: 'senderCompId', label: 'SenderCompID', hint: 'LMAX: your username · Cboe FX: DATA_FIX_<company id>' },
  { name: 'targetCompId', label: 'TargetCompID', hint: 'LMAX: LMXBDM demo / LMXBLM live · Cboe FX: from Cboe (e.g. HSFX-FIX-BRIDGE)' },
  { name: 'username', label: 'Username', secret: true, hint: 'sent only inside the FIX Logon (553), filled in by the desktop app' },
  { name: 'password', label: 'Password', secret: true, hint: 'sent only inside the FIX Logon (554)' },
  { name: 'depth', label: 'Book depth', type: 'number', hint: 'levels per side (LMAX ≤ 20, per your data tier; Cboe FX 0 = full depth)' },
  { name: 'instruments', label: 'Instrument ids', hint: 'LMAX only: your pair → LMAX id list, e.g. EUR/USD=4001, GBP/USD=4002 (from your LMAX platform). Lets you type EUR/USD.' },
  { name: 'heartBtInt', label: 'Heartbeat (s)', type: 'number' },
  { name: 'senderSubId', label: 'SenderSubID', hint: 'only if the venue asks for it' },
  { name: 'targetSubId', label: 'TargetSubID', hint: 'only if the venue asks for it' },
];

const SETUP: Record<string, string> = { rithmic: RITHMIC_SETUP, ib: IB_SETUP, iqfeed: IQFEED_SETUP, exante: EXANTE_SETUP, dxfeed: DXFEED_SETUP, databento: DATABENTO_SETUP };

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

const hasKey = (s: string) => `has${s[0].toUpperCase()}${s.slice(1)}`;

export function mountVendorConnections(ctx: { anchorId?: string } = {}): { destroy(): void } {
  const tools = document.getElementById('toolsTab');
  // Web: the admin sets up the data connections for everyone; other users never see this setup.
  if (!tools || document.getElementById('vendorConnections') || document.documentElement.dataset.tmRole === 'member') return { destroy() {} };
  const root = el('div', { id: 'vendorConnections' });
  const anchor = document.getElementById(ctx.anchorId ?? 'bridgeSetup');
  if (anchor?.nextSibling) tools.insertBefore(root, anchor.nextSibling);
  else tools.append(root);

  root.append(
    el('h3', { text: 'Connections — brokers & data vendors (your account)' }),
    el('div', {
      class: 'muted',
      text: 'Native connectors for Rithmic, Interactive Brokers, Databento (CME futures, billed per usage by Databento plus CME license fees), IQFeed, dxFeed (and dxFeed resellers) and Exante, using your own account. Settings are stored only on this PC (TradeMax userData, secrets OS-encrypted when Windows allows) and sent only to that vendor’s endpoint or your local gateway. Then pick the connection in Home → Feed → "Brokers & data vendors".',
    }),
  );

  const api = desktopVendorApi();
  if (!api) {
    root.append(el('div', { class: 'muted', text: 'These connections run in the TradeMax desktop app (raw sockets / credential store live in its main process); not available in a browser.' }));
    return { destroy: () => root.remove() };
  }
  const transport = desktopVendorTransport()!;
  let cfg: Cfg = {};
  const boxes: Array<() => void> = [];

  interface StdConn {
    /** Stored connection id (vendorNet.cjs). */
    cfgKey: string;
    /** Feed kinds this box configures (space-separated). */
    feeds: string;
    label: string;
    defs: FieldDef[];
    setup: string;
    test: (c: Record<string, string | number | boolean | undefined>) => Promise<string>;
  }
  const conns: StdConn[] = [];
  for (const v of VENDOR_KINDS) {
    if (v.vendor === 'rithmic') {
      rithmicBox(v);
      continue;
    }
    // Both Databento feeds (MBP-10 and MBO) share one stored connection: the box is shown once, under 'databento'.
    if (v.vendor === 'databento' && v.kind !== 'databento') continue;
    const schemaKey = v.vendor === 'dxfeed' ? 'dxfeed' : v.vendor;
    conns.push({
      cfgKey: v.vendor === 'databento' ? 'databento' : v.kind,
      feeds: v.vendor === 'databento' ? VENDOR_KINDS.filter((x) => x.vendor === 'databento').map((x) => x.kind).join(' ') : v.kind,
      label: v.label,
      defs: FIELDS[schemaKey],
      setup: SETUP[schemaKey] ?? '',
      test: (c) =>
        v.vendor === 'ib'
          ? testIb(transport, Number(c.clientId) || 0)
          : v.vendor === 'iqfeed'
            ? testIqFeed(transport)
            : v.vendor === 'exante'
              ? testExante(transport)
              : v.vendor === 'databento'
                ? testDatabento(transport)
                : testDxFeed(transport, v.kind, !!c.hasToken),
    });
  }
  // Institutional FX venues (FIX): one stored session per venue, used by its own feed and by the multi-venue feed.
  for (const p of VENUE_PROFILES)
    conns.push({ cfgKey: p.vendor, feeds: `${p.kind} fx-multivenue`, label: p.label, defs: FIX_FIELDS, setup: p.setup, test: () => testFixVenue(transport, p) });

  for (const v of conns) {
    const defs = v.defs;
    // data-feeds: the Home → Connections window opens this box as the credentials mini screen of these feeds.
    const box = el('details', { class: 'vendorConn', 'data-feeds': v.feeds });
    const out = el('div', { class: 'muted', style: 'font-size:12px' });
    const inputs = new Map<string, HTMLInputElement>();
    const grid = el('div', { style: 'display:grid;grid-template-columns:max-content 1fr;gap:4px 8px;align-items:center;margin:6px 0' });
    for (const d of defs) {
      const inp = el('input', { type: d.secret ? 'password' : d.type ?? 'text', autocomplete: 'off', spellcheck: 'false', style: d.type === 'checkbox' ? 'justify-self:start' : 'min-width:220px' });
      if (d.hint) inp.title = d.hint;
      inputs.set(d.name, inp);
      grid.append(el('label', { text: d.label }), inp);
    }
    const save = el('button', { text: 'Save' });
    const test = el('button', { text: 'Test' });
    const clear = el('button', { text: 'Forget secrets' });
    box.append(el('summary', { text: v.label }), el('div', { class: 'muted', style: 'font-size:12px', text: v.setup }), grid, el('div', { class: 'btnrow' }, save, test, clear), out);
    root.append(box);

    const render = () => {
      const c = cfg[v.cfgKey] ?? {};
      for (const d of defs) {
        const inp = inputs.get(d.name)!;
        if (d.secret) {
          inp.value = '';
          inp.placeholder = c[hasKey(d.name)] ? 'saved (type to replace)' : 'not set';
        } else if (d.type === 'checkbox') inp.checked = c[d.name] === true;
        else if (document.activeElement !== inp) inp.value = String(c[d.name] ?? '');
      }
    };
    boxes.push(render);

    save.addEventListener('click', async () => {
      const patch: Record<string, unknown> = {};
      for (const d of defs) {
        const val = inputs.get(d.name)!.value.trim();
        if (d.secret) {
          if (val) patch[d.name] = val;
        } else patch[d.name] = d.type === 'checkbox' ? inputs.get(d.name)!.checked : d.type === 'number' ? Number(val) : val;
      }
      const r = await api.saveConfig(v.cfgKey, patch);
      for (const d of defs) if (d.secret) inputs.get(d.name)!.value = '';
      if (r.ok && r.config) cfg = r.config as Cfg;
      out.textContent = r.ok ? `Saved on this PC${(cfg as { _secretsEncrypted?: unknown })._secretsEncrypted === false ? ' (OS encryption unavailable: secrets are only obfuscated in the settings file)' : ''}.` : `Not saved: ${r.error ?? 'error'}`;
      boxes.forEach((f) => f());
    });
    clear.addEventListener('click', async () => {
      const patch: Record<string, unknown> = {};
      for (const d of defs) if (d.secret) patch[d.name] = null;
      if (!Object.keys(patch).length) return void (out.textContent = 'No secrets for this connection.');
      const r = await api.saveConfig(v.cfgKey, patch);
      if (r.ok && r.config) cfg = r.config as Cfg;
      out.textContent = r.ok ? 'Secrets removed from this PC.' : `Error: ${r.error ?? ''}`;
      boxes.forEach((f) => f());
    });
    test.addEventListener('click', async () => {
      out.textContent = 'Testing…';
      out.textContent = await v.test(cfg[v.cfgKey] ?? {});
    });
  }

  /**
   * Rithmic, laid out like the ATAS connection dialog: Basic (name, login, password, Server = System + Gateway) and
   * Advanced (aggregated quotes, timeout, app id), plus the pre-connect checklist and the rejected-login steps.
   */
  function rithmicBox(v: VendorKind): void {
    ensureRithmicCss();
    const box = el('details', { class: 'vendorConn rxConn', 'data-feeds': v.kind });
    const out = el('div', { class: 'rx-out muted' });
    const state = el('span', { class: 'rx-state' });
    const title = el('span', { text: 'Rithmic' });
    const inp = (type: string, attrs: Record<string, string> = {}) => el('input', { type, autocomplete: 'off', spellcheck: 'false', ...attrs });
    const f = {
      connName: inp('text', { placeholder: 'e.g. My account', maxlength: '64' }),
      user: inp('password', { title: 'Your Rithmic user ID from the broker / prop-firm / Rithmic demo email — not your account number' }),
      password: inp('password'),
      systemName: inp('text', { list: 'rxSystems', title: 'Exactly the system named in your Rithmic email (wrong system = login rejected)' }),
      gateway: inp('text', { list: 'rxGateways', title: 'R | Protocol gateway URL (wss://…)' }),
      aggregatedQuotes: inp('checkbox'),
      timeoutMs: inp('number', { min: '2000', max: '60000', step: '1000' }),
      appName: inp('text'),
      appVersion: inp('text'),
    };
    const sysList = el('datalist', { id: 'rxSystems' }, ...RITHMIC_SYSTEMS.map((n) => el('option', { value: n })));
    const gwList = el('datalist', { id: 'rxGateways' }, el('option', { value: RITHMIC_TEST_GATEWAY, label: 'Rithmic Test (works before conformance)' }));
    const row = (label: string, input: HTMLElement, hint = '') => el('div', { class: 'rx-row' }, el('label', { text: label }), input, ...(hint ? [el('div', { class: 'rx-hint', text: hint })] : []));
    const listBtn = el('button', { type: 'button', text: 'List systems', title: 'Ask the gateway which systems it serves' });

    const basic = el(
      'div',
      { class: 'rx-pane' },
      row('Connection name', f.connName, 'Shown as "Rithmic (name)".'),
      row('Login', f.user, 'Rithmic user ID — not your TradeMax login, not the account number. Spaces are trimmed.'),
      row('Password', f.password),
      row('Server · System', el('div', { class: 'rx-server' }, f.systemName, listBtn), 'The system from your broker / prop-firm email (the one you pick in R | Trader Pro), e.g. Rithmic Paper Trading, Apex, TopstepTrader.'),
      row('Server · Gateway', f.gateway, 'Closest location. Production gateways are issued by Rithmic for an approved app; Rithmic Test works now.'),
    );
    const advanced = el(
      'div',
      { class: 'rx-pane', hidden: '' },
      el('div', { class: 'rx-row' }, el('label', { text: 'Aggregated quotes' }), el('label', { class: 'rx-check' }, f.aggregatedQuotes, ' on (default) — lighter CPU, less frequent updates; turn off for full detail')),
      row('Connection timeout (ms)', f.timeoutMs, '10000 by default.'),
      row('App name', f.appName, 'The application name Rithmic approved (conformance). TradeMax by default.'),
      row('App version', f.appVersion),
      el('div', {
        class: 'rx-hint rx-note',
        text: 'Connect via R | Trader Pro: not available here — TradeMax always connects directly. Rithmic keeps one session per login, so close R | Trader Pro (or other platforms) using the same login, or use "Rithmic (via ATAS)" in the feed list.',
      }),
    );
    const tabBasic = el('button', { type: 'button', class: 'rx-tab on', text: 'Basic' });
    const tabAdv = el('button', { type: 'button', class: 'rx-tab', text: 'Advanced' });
    const pick = (adv: boolean) => {
      tabBasic.classList.toggle('on', !adv);
      tabAdv.classList.toggle('on', adv);
      basic.hidden = adv;
      advanced.hidden = !adv;
    };
    tabBasic.addEventListener('click', () => pick(false));
    tabAdv.addEventListener('click', () => pick(true));

    const ok = el('button', { type: 'button', class: 'rx-primary', text: 'OK — Save' });
    const test = el('button', { type: 'button', text: 'Test connection' });
    const clear = el('button', { type: 'button', text: 'Forget login' });
    const li = (t: string) => el('li', { text: t });
    const before = el(
      'details',
      { class: 'rx-help' },
      el('summary', { text: 'What you need before you connect' }),
      el(
        'ul',
        {},
        li('A Rithmic login, password and system name from your broker or prop firm (usually by email), or a free 14-day Rithmic demo (choose Non-Professional, activate the user from the Rithmic email).'),
        li('Market data for your exchanges enabled on that login: NQ / ES = CME, GC / MGC = COMEX, CL = NYMEX. A missing exchange = the chart does not move.'),
        li('Direct production access needs R | Protocol API permission for the login (TradeMax app conformance with Rithmic). Until then: Rithmic Test here, or connect Rithmic in ATAS and pick "Rithmic (via ATAS)".'),
        li('Use the current contract month or the root (NQ, ES, GC, CL = front month): an expired contract stops updating.'),
      ),
    );
    const rejected = el(
      'details',
      { class: 'rx-help' },
      el('summary', { text: 'If the login is rejected' }),
      el(
        'ol',
        {},
        li('Check the System: it must be exactly the one in the Rithmic email. A wrong system is the most common cause.'),
        li('Log in with the same login in R | Trader Pro or R | Trader web. If that fails too, the Rithmic account is the problem (not activated, agreements not accepted, password) — contact the firm that issued it.'),
        li('If R | Trader Pro works but TradeMax does not: same system + gateway as R | Trader Pro, and the login is not open in another program at that moment.'),
        li('TradeMax does not retry after a rejected login — repeated attempts can get the login blocked.'),
        li('"Logged in from elsewhere" / drops after 20–40 s: the same login is open elsewhere (R | Trader Pro, another platform, a VPS, a broker app). Close it.'),
        li('Timeout: check the internet, allow TradeMax in the firewall / antivirus, try without VPN.'),
      ),
    );
    box.append(
      el('summary', {}, title, state),
      el('div', { class: 'rx-dialog' }, el('div', { class: 'rx-tabs' }, tabBasic, tabAdv), basic, advanced, el('div', { class: 'rx-btns' }, ok, test, clear), out, sysList, gwList),
      before,
      rejected,
    );
    root.append(box);

    const render = () => {
      const c = cfg[v.kind] ?? {};
      for (const k of ['user', 'password'] as const) {
        f[k].value = '';
        f[k].placeholder = c[hasKey(k)] ? 'saved (type to replace)' : 'not set';
      }
      for (const k of ['connName', 'systemName', 'gateway', 'timeoutMs', 'appName', 'appVersion'] as const) if (document.activeElement !== f[k]) f[k].value = String(c[k] ?? '');
      f.aggregatedQuotes.checked = c.aggregatedQuotes !== false;
      title.textContent = c.connName ? `Rithmic (${String(c.connName)})` : 'Rithmic';
      const ready = !!(c.hasUser && c.hasPassword);
      state.textContent = ready ? `${String(c.systemName ?? '')} · login saved` : 'login not set';
      state.className = `rx-state${ready ? ' ok' : ''}`;
    };
    boxes.push(render);

    const patch = (): Record<string, unknown> => {
      const p: Record<string, unknown> = {
        connName: f.connName.value.trim(),
        systemName: f.systemName.value.trim(),
        gateway: f.gateway.value.trim(),
        aggregatedQuotes: f.aggregatedQuotes.checked,
        timeoutMs: Math.round(Number(f.timeoutMs.value) || 10_000),
        appName: f.appName.value.trim() || 'TradeMax',
        appVersion: f.appVersion.value.trim() || '1.0',
      };
      for (const k of ['user', 'password'] as const) if (f[k].value.trim()) p[k] = f[k].value.trim();
      return p;
    };
    const saveNow = async (): Promise<boolean> => {
      const r = await api!.saveConfig(v.kind, patch());
      f.user.value = f.password.value = '';
      if (r.ok && r.config) cfg = r.config as Cfg;
      out.textContent = r.ok ? 'Saved on this PC (login / password OS-encrypted). Home → Connect: pick Rithmic and press Connect (or 🔑 on its row to come back here).' : `Not saved: ${r.error ?? 'error'}`;
      boxes.forEach((fn) => fn());
      return r.ok;
    };
    ok.addEventListener('click', () => void saveNow());
    test.addEventListener('click', async () => {
      if (!(await saveNow())) return;
      out.textContent = 'Testing: gateway → system list → login → logout…';
      out.textContent = await testRithmic(transport, Number(cfg[v.kind]?.timeoutMs) || 12_000);
    });
    listBtn.addEventListener('click', async () => {
      if (!(await saveNow())) return;
      out.textContent = 'Asking the gateway for its systems…';
      const r = await listRithmicSystems(transport, Number(cfg[v.kind]?.timeoutMs) || 10_000);
      if (r.error) return void (out.textContent = `Could not list systems: ${r.error}`);
      sysList.replaceChildren(...[...new Set([...r.systems, ...RITHMIC_SYSTEMS])].map((n) => el('option', { value: n })));
      out.textContent = r.systems.length ? `This gateway serves: ${r.systems.join(', ')}` : 'The gateway listed no systems.';
    });
    clear.addEventListener('click', async () => {
      const r = await api!.saveConfig(v.kind, { user: null, password: null });
      if (r.ok && r.config) cfg = r.config as Cfg;
      out.textContent = r.ok ? 'Login and password removed from this PC.' : `Error: ${r.error ?? ''}`;
      boxes.forEach((fn) => fn());
    });
  }

  // ── Trade with your broker: direct broker-API accounts (orders go through the LIVE safety controller) ──
  const brokerTransport = desktopBrokerTransport();
  if (BROKER_KINDS.length && brokerTransport) {
    root.append(
      el('h3', { text: 'Trade with your broker (API keys)' }),
      el('div', {
        class: 'muted',
        text: 'Your own broker / exchange account for real orders. Keys stay on this PC (OS-encrypted) and only go to that broker. Give keys TRADE permission only — never withdrawal — and start with the demo / testnet / practice environment. A saved account becomes the trading connection of its feed when you press Connect; LIVE stays off until you arm it in the Trade panel (typed account name, stop-loss on every order, daily limits, kill switch).',
      }),
    );
    for (const b of BROKER_KINDS) brokerBox(b);
  }

  function brokerBox(b: BrokerKind): void {
    const box = el('details', { class: 'vendorConn', 'data-feeds': b.feedKinds.join(' '), 'data-broker': b.broker });
    const grid = el('div', { style: 'display:grid;grid-template-columns:max-content 1fr;gap:4px 8px;align-items:center;margin:6px 0' });
    const out = el('div', { class: 'muted', style: 'font-size:12px' });
    const inputs = new Map<string, { inp: HTMLInputElement; secret: boolean; num: boolean }>();
    const human = (k: string) => k.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());
    const save = el('button', { text: 'Save' });
    const test = el('button', { text: 'Test' });
    const clear = el('button', { text: 'Forget keys' });
    box.append(el('summary', { text: b.label }), el('div', { class: 'muted', style: 'font-size:12px;white-space:pre-line', text: b.setup }), grid, el('div', { class: 'btnrow' }, save, test, clear), out);
    root.append(box);
    const render = () => {
      const c = cfg[b.broker] ?? {};
      if (!inputs.size) {
        for (const [k, v] of Object.entries(c)) {
          if (k.startsWith('_')) continue;
          const secret = /^has[A-Z]/.test(k);
          const name = secret ? k[3].toLowerCase() + k.slice(4) : k;
          const inp = el('input', { type: secret ? 'password' : 'text', autocomplete: 'off', spellcheck: 'false', style: 'min-width:220px' });
          inputs.set(name, { inp, secret, num: typeof v === 'number' });
          grid.append(el('label', { text: human(name) }), inp);
        }
      }
      for (const [name, x] of inputs) {
        if (x.secret) {
          x.inp.value = '';
          x.inp.placeholder = c[`has${name[0].toUpperCase()}${name.slice(1)}`] ? 'saved (type to replace)' : 'not set';
        } else if (document.activeElement !== x.inp) x.inp.value = String(c[name] ?? '');
      }
    };
    boxes.push(render);
    save.addEventListener('click', async () => {
      const patch: Record<string, unknown> = {};
      for (const [name, x] of inputs) {
        const v = x.inp.value.trim();
        if (x.secret) {
          if (v) patch[name] = v;
        } else patch[name] = x.num ? Number(v) : v;
      }
      const r = await api!.saveConfig(b.broker, patch);
      for (const x of inputs.values()) if (x.secret) x.inp.value = '';
      if (r.ok && r.config) cfg = r.config as Cfg;
      out.textContent = r.ok ? 'Saved on this PC. Start the matching feed to use it for trading.' : `Not saved: ${r.error ?? 'error'}`;
      boxes.forEach((fn) => fn());
    });
    clear.addEventListener('click', async () => {
      const patch: Record<string, unknown> = {};
      for (const [name, x] of inputs) if (x.secret) patch[name] = null;
      const r = await api!.saveConfig(b.broker, patch);
      if (r.ok && r.config) cfg = r.config as Cfg;
      out.textContent = r.ok ? 'Keys removed from this PC.' : `Error: ${r.error ?? ''}`;
      boxes.forEach((fn) => fn());
    });
    // Test: connect the adapter without a chart and report the first account it sees (no orders are sent).
    test.addEventListener('click', () => {
      out.textContent = 'Connecting…';
      const adapter = b.create();
      let done = false;
      const finish = (text: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        adapter.stop();
        out.textContent = text;
      };
      const timer = setTimeout(() => finish('No account reported within 15 s — check the keys, the environment and your network.'), 15_000);
      adapter.start({
        symbol: '',
        transport: brokerTransport!,
        emit: (m) => {
          if (m.t !== 'account') return;
          const a = m as { name?: string; balance?: number; currency?: string; ordersAllowed?: boolean; reason?: string; demo?: boolean };
          finish(
            `OK — ${a.name ?? 'account'}${a.demo ? ' (demo / practice)' : a.demo === false ? ' (REAL money)' : ''}${a.balance !== undefined ? ` · balance ${a.balance} ${a.currency ?? ''}` : ''} · ${a.ordersAllowed ? 'trading allowed' : `trading NOT allowed: ${a.reason ?? 'check key permissions'}`}`,
          );
        },
        status: (level, text) => {
          if (level === 'error') finish(`Error: ${text}`);
        },
        lastPrice: () => undefined,
        now: Date.now,
      });
    });
  }

  root.append(
    el('h4', { text: 'Via ATAS (licensed connections without a public API)' }),
    el('div', {
      class: 'muted',
      text: `${ATAS_PRESETS.map((p) => p.connection).join(', ')}: choose e.g. "Rithmic (via ATAS)" in Home → Feed and connect that data connection in ATAS (Settings → Connections) with the TradeMax Bridge indicator on a chart — see the ATAS bridge setup above.`,
    }),
  );

  void api.getConfig().then((c) => {
    cfg = c as Cfg;
    boxes.forEach((f) => f());
  });
  return { destroy: () => root.remove() };
}

function ensureRithmicCss(): void {
  if (document.getElementById('rxCss')) return;
  const st = document.createElement('style');
  st.id = 'rxCss';
  st.textContent = `
.rxConn>summary{display:flex;gap:10px;align-items:center}
.rx-state{font-size:11px;padding:1px 7px;border-radius:9px;background:rgba(239,83,80,.15);color:#ef9a9a}
.rx-state.ok{background:rgba(38,166,154,.15);color:#80cbc4}
.rx-dialog{border:1px solid rgba(212,175,55,.35);border-radius:6px;margin:8px 0;background:rgba(0,0,0,.18);max-width:640px}
.rx-tabs{display:flex;border-bottom:1px solid rgba(212,175,55,.25)}
.rx-tab{background:none;border:0;border-bottom:2px solid transparent;padding:6px 16px;color:inherit;opacity:.7;cursor:pointer;border-radius:0}
.rx-tab.on{opacity:1;border-bottom-color:#d4af37;color:#d4af37}
.rx-pane{padding:8px 12px}
.rx-row{display:grid;grid-template-columns:170px 1fr;gap:2px 10px;align-items:center;margin:5px 0}
.rx-row>input,.rx-server{width:100%;box-sizing:border-box;min-width:0}
.rx-server{display:flex;gap:6px}.rx-server>input{flex:1;min-width:0}
.rx-hint{grid-column:2;font-size:11px;opacity:.65}
.rx-note{grid-column:auto;margin-top:8px}
.rx-check{display:flex;align-items:center;gap:4px;font-size:12px}
.rx-btns{display:flex;gap:6px;justify-content:flex-end;padding:8px 12px;border-top:1px solid rgba(212,175,55,.2)}
.rx-primary{background:#b71c1c;border-color:#d4af37;color:#fff}
.rx-out{font-size:12px;padding:0 12px 8px;white-space:pre-line}
.rx-help{margin:4px 0;font-size:12px;max-width:640px}.rx-help li{margin:3px 0}
@media (max-width:620px){.rx-row{grid-template-columns:1fr}.rx-hint{grid-column:1}}
`;
  document.head.append(st);
}
