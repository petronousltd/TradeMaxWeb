import { ATAS_PRESETS } from '../feeds/atasPresets';
import { desktopVendorApi, desktopVendorTransport, listRithmicSystems, testDatabento, testDxFeed, testExante, testIb, testIqFeed, testLse, testRithmic, VENDOR_KINDS } from '../feeds/vendors';
import { LSE_SETUP } from '../feeds/vendors/lse';
import type { VendorKind } from '../feeds/vendors';
import { IB_SETUP } from '../feeds/vendors/ib';
import { IQFEED_SETUP } from '../feeds/vendors/iqfeed';
import { DXFEED_SETUP } from '../feeds/vendors/dxlink';
import { EXANTE_SETUP } from '../feeds/vendors/exante';
import { DATABENTO_SETUP } from '../feeds/vendors/databento';
import { RITHMIC_SETUP, RITHMIC_SYSTEMS, RITHMIC_TEST_GATEWAY } from '../feeds/vendors/rithmic';
import { BROKER_KINDS, hasCredentials } from '../exec/brokers';
import { desktopBrokerTransport } from '../exec/brokers/attach';
import type { BrokerKind } from '../exec/brokers/types';
import { VENUE_PROFILES } from '../feeds/venue/venueProfiles';
import type { VenueProfile } from '../feeds/venue/venueProfiles';
import { testFixVenue } from '../feeds/venue/fixVenueFeed';
import { feedKey, setFeedKey } from '../feeds/keyStore';
import type { FeedKeyName } from '../feeds/keyStore';

/**
 * Tools → Connections: one card per data vendor / broker account (name + status, what it gives, the credential
 * fields, where to get them, Save / Test / Clear), grouped by market.
 *
 * Credentials are sent to the desktop main process once (Save) and stored there (userData, OS-encrypted when
 * available). They are never read back into this page: the config view carries `has<Secret>` flags only, so secret
 * inputs stay empty and show "saved". Nothing here logs, and the values are only sent by the main process to that
 * vendor's own endpoint / local gateway.
 *
 * Kept for other modules: #vendorConnections, `details.vendorConn[data-feeds]` (Home → Connections opens a card as
 * its credentials mini screen and uses the summary text as its title), `data-broker` on broker cards.
 */

type Vals = Record<string, string | number | boolean | undefined>;
type Cfg = Record<string, Vals>;
type State = 'unset' | 'ready' | 'ok' | 'err';
type GroupId = 'futures' | 'fx' | 'crypto' | 'multi';

interface FieldDef {
  name: string;
  label: string;
  secret?: boolean;
  type?: 'number' | 'text' | 'checkbox' | 'select';
  /** select: [value, label]. */
  options?: Array<[string, string]>;
  /** Suggestions (datalist) for a text field. */
  list?: string[];
  ph?: string;
  hint?: string;
  /** Shown under "Advanced". */
  adv?: boolean;
  /** Checkbox value when the stored config has none. */
  dflt?: boolean;
  /** Optional text: an empty input clears it (other empty text / number inputs keep the stored value). */
  opt?: boolean;
}

interface Card {
  group: GroupId;
  /** Stored connection id (vendorNet.cjs); '' = not a vendorNet connection. */
  cfgKey: string;
  /** Feed kinds this card configures (space-separated), for Home → Connections. */
  feeds?: string;
  broker?: string;
  name: string;
  gives: string;
  defs: FieldDef[];
  link?: [string, string];
  notes?: string;
  ready(c: Vals): boolean;
  test?(c: Vals): Promise<string>;
  /** Custom store (feed-picker keys); default = vendorNet via the desktop API. */
  store?: { get(): Vals; save(patch: Record<string, unknown>): Promise<{ ok: boolean; error?: string }> };
  actions?: Array<{ label: string; title?: string; run(h: CardHelpers): Promise<void> }>;
  /** Raw-socket vendor: refused by the web server. */
  desktopOnly?: boolean;
}

interface CardHelpers {
  save(): Promise<boolean>;
  say(text: string, state?: State): void;
  cfg(): Vals;
}

const GROUPS: Array<[GroupId, string]> = [
  ['futures', 'Futures & CME'],
  ['fx', 'FX institutional'],
  ['crypto', 'Crypto'],
  ['multi', 'Stocks & multi-asset'],
];

/** Vendors the web server refuses (raw sockets: IB API, IQConnect, FIX) — RAW_SOCKET_VENDORS in electron/vendorNet.cjs. */
const RAW_SOCKET_VENDORS = new Set(['ib', 'iqfeed', 'lmax', 'cboefx']);

const STATE_LABEL: Record<State, string> = { unset: 'Not set', ready: 'Ready', ok: 'Connected', err: 'Error' };
const STATE_TITLE: Record<State, string> = {
  unset: 'Credentials missing',
  ready: 'Credentials saved — press Test to check them',
  ok: 'Last test in this session succeeded',
  err: 'Last save / test failed — see the message in the card',
};

const hasKey = (s: string) => `has${s[0].toUpperCase()}${s.slice(1)}`;
const hasAll = (c: Vals, names: string[]) => names.every((n) => c[hasKey(n)] === true);

// ── Field definitions (labels / placeholders match the vendors' own wording) ──

const RITHMIC_FIELDS: FieldDef[] = [
  { name: 'user', label: 'User ID', secret: true, hint: 'Your own Rithmic user ID (broker / prop-firm email), not the account number — one login per person, kept in your workspace' },
  { name: 'password', label: 'Password', secret: true },
  { name: 'systemName', label: 'System', list: RITHMIC_SYSTEMS, ph: 'Rithmic Test', hint: 'Exactly as in your Rithmic email (wrong system = login rejected)' },
  { name: 'gateway', label: 'Gateway', list: [RITHMIC_TEST_GATEWAY], ph: RITHMIC_TEST_GATEWAY, hint: 'Rithmic Test gateway works now; production gateways come with Rithmic conformance' },
  { name: 'connName', label: 'Display name', ph: 'optional, e.g. My account', adv: true, opt: true },
  { name: 'aggregatedQuotes', label: 'Aggregated quotes', type: 'checkbox', dflt: true, adv: true, hint: 'On = lighter CPU, fewer updates' },
  { name: 'timeoutMs', label: 'Timeout (ms)', type: 'number', ph: '10000', adv: true },
  { name: 'appName', label: 'App name', ph: 'TradeMax', adv: true, hint: 'Name Rithmic approved at conformance' },
  { name: 'appVersion', label: 'App version', ph: '1.0', adv: true },
];

const LSE_FIELDS: FieldDef[] = [
  { name: 'apiKey', label: 'API key', secret: true, ph: 'your LSE key', hint: 'Sent only to londonstrategicedge.com (X-API-Key / the socket\'s auth frame)' },
  { name: 'histDays', label: 'History (days of 1m)', type: 'number', ph: '5', hint: '0–30; each day is about 1,440 rows of your plan\'s daily allowance' },
];

const DATABENTO_FIELDS: FieldDef[] = [
  { name: 'apiKey', label: 'API key', secret: true, ph: 'db-…', hint: '32-character key; hashed for the Live login, never sent in clear' },
  { name: 'dataset', label: 'Dataset', list: ['GLBX.MDP3'], ph: 'GLBX.MDP3', hint: 'GLBX.MDP3 = CME, CBOT, NYMEX, COMEX' },
  {
    name: 'depth',
    label: 'Depth',
    type: 'select',
    options: [
      ['mbp-10', 'MBP-10 (10 levels)'],
      ['mbp-1', 'MBP-1 (top of book)'],
      ['none', 'Trades only'],
    ],
  },
  { name: 'histBars', label: '1-min bars on connect', type: 'number', ph: '600', adv: true, hint: '0 = off; billed per byte' },
  { name: 'histTradeMinutes', label: 'Trade minutes on connect', type: 'number', ph: '30', adv: true, hint: '0 = off, max 240; billed per byte' },
];

const IB_FIELDS: FieldDef[] = [
  { name: 'host', label: 'Host', ph: '127.0.0.1', hint: 'TWS / IB Gateway on this PC or your LAN' },
  { name: 'port', label: 'Port', type: 'number', ph: '7497', hint: 'TWS 7497 paper / 7496 live · Gateway 4002 / 4001' },
  { name: 'clientId', label: 'Client ID', type: 'number', ph: '17', hint: 'Any number not used by another API app' },
];

const IQFEED_FIELDS: FieldDef[] = [
  { name: 'login', label: 'Login', secret: true, hint: 'Optional if IQConnect is already logged in' },
  { name: 'password', label: 'Password', secret: true },
  { name: 'productId', label: 'Product ID', ph: 'optional', opt: true, hint: 'DTN developer product ID — lets TradeMax start the IQConnect login' },
  { name: 'l1Port', label: 'Level 1 port', type: 'number', ph: '5009', adv: true },
  { name: 'l2Port', label: 'Level 2 port', type: 'number', ph: '9200', adv: true },
  { name: 'histPort', label: 'History port', type: 'number', ph: '9100', adv: true },
  { name: 'adminPort', label: 'Admin port', type: 'number', ph: '9300', adv: true },
];

const EXANTE_FIELDS: FieldDef[] = [
  { name: 'appId', label: 'Application ID', secret: true, hint: 'Basic-auth user (the application ID, not the client ID)' },
  { name: 'accessKey', label: 'Access key', secret: true, hint: 'Also called shared key' },
  { name: 'baseUrl', label: 'Environment', list: ['https://api-live.exante.eu', 'https://api-demo.exante.eu'], ph: 'https://api-live.exante.eu', hint: 'Live and demo keys are separate' },
];

const dxFields = (preset: boolean): FieldDef[] => [
  { name: 'endpoint', label: 'dxLink endpoint', ph: preset ? 'wss://… from your provider' : 'wss://demo.dxfeed.com/dxlink-ws', list: preset ? undefined : ['wss://demo.dxfeed.com/dxlink-ws'], opt: true },
  { name: 'token', label: 'Token', secret: true, ph: preset ? 'token' : 'not needed for the demo', hint: 'Sent only in the dxLink AUTH message, never in the URL' },
  { name: 'orderSource', label: 'Order book source', ph: 'e.g. GLBX (empty = top of book)', adv: true, opt: true },
];

const fixFields = (p: VenueProfile): FieldDef[] => {
  const lmax = p.vendor === 'lmax';
  return [
    { name: 'host', label: 'Host', ph: lmax ? 'fix-marketdata.london-demo.lmax.com' : 'from Cboe onboarding', list: lmax ? ['fix-marketdata.london-demo.lmax.com'] : undefined },
    { name: 'port', label: 'Port', type: 'number', ph: lmax ? '443' : 'BookFeed port' },
    { name: 'senderCompId', label: 'SenderCompID', ph: lmax ? 'your LMAX username' : 'DATA_FIX_<company id>' },
    { name: 'targetCompId', label: 'TargetCompID', ph: lmax ? 'LMXBDM demo · LMXBLM live' : 'from Cboe' },
    { name: 'username', label: 'Username', secret: true, hint: 'Sent only in the FIX Logon (553)' },
    { name: 'password', label: 'Password', secret: true, hint: 'Sent only in the FIX Logon (554)' },
    ...(lmax ? [{ name: 'instruments', label: 'Instrument IDs', ph: 'EUR/USD=4001, GBP/USD=4002', hint: 'Pair → LMAX instrument ID, from your LMAX platform', opt: true }] : []),
    { name: 'tls', label: 'TLS', type: 'checkbox', dflt: true, adv: true, hint: 'Off only on a cross-connect / VPN host' },
    { name: 'depth', label: 'Book depth', type: 'number', ph: lmax ? '10 (≤ 20)' : '0 = full', adv: true },
    { name: 'heartBtInt', label: 'Heartbeat (s)', type: 'number', ph: '30', adv: true },
    { name: 'senderSubId', label: 'SenderSubID', ph: 'only if required', adv: true, opt: true },
    { name: 'targetSubId', label: 'TargetSubID', ph: 'only if required', adv: true, opt: true },
  ];
};

interface BrokerMeta {
  group: GroupId;
  name: string;
  gives: string;
  link: [string, string];
  defs: FieldDef[];
}

const BROKER_META: Record<string, BrokerMeta> = {
  deriv: {
    group: 'multi',
    name: 'Deriv',
    gives: 'Synthetic indices & FX · multiplier trading',
    link: ['https://developers.deriv.com/', 'developers.deriv.com'],
    defs: [
      { name: 'token', label: 'Personal access token', secret: true, hint: 'PAT with the trade scope (create it in the Deriv dashboard)' },
      { name: 'appId', label: 'App ID', ph: 'from Registered apps', hint: 'Sent as Deriv-App-ID — required with a PAT' },
      { name: 'accountId', label: 'Account ID', ph: 'empty = demo account', opt: true },
      {
        name: 'api',
        label: 'API',
        type: 'select',
        options: [
          ['v1', 'Deriv API (api.derivws.com)'],
          ['legacy', 'Legacy v3 websocket'],
        ],
        adv: true,
      },
      { name: 'multiplier', label: 'Multiplier', type: 'number', ph: '100', adv: true },
      { name: 'baseUrl', label: 'REST base', ph: 'https://api.derivws.com', adv: true },
      { name: 'endpoint', label: 'Legacy websocket', ph: 'wss://ws.derivws.com/websockets/v3', adv: true },
    ],
  },
  'binance-usdm': {
    group: 'crypto',
    name: 'Binance USDⓈ-M futures',
    gives: 'USDT perpetuals · trading',
    link: ['https://www.binance.com/en/my/settings/api-management', 'Binance → API management'],
    defs: [
      { name: 'apiKey', label: 'API key', secret: true },
      { name: 'apiSecret', label: 'Secret key', secret: true, hint: 'HMAC (system-generated) key; enable Futures, never withdrawals' },
      { name: 'baseUrl', label: 'Environment', list: ['https://fapi.binance.com', 'https://demo-fapi.binance.com'], ph: 'https://fapi.binance.com', hint: 'demo-fapi = testnet / demo trading keys' },
      { name: 'recvWindow', label: 'recvWindow (ms)', type: 'number', ph: '5000', adv: true },
    ],
  },
  bybit: {
    group: 'crypto',
    name: 'Bybit',
    gives: 'USDT perpetuals · trading',
    link: ['https://www.bybit.com/app/user/api-management', 'Bybit → API management'],
    defs: [
      { name: 'apiKey', label: 'API key', secret: true },
      { name: 'apiSecret', label: 'API secret', secret: true, hint: 'System-generated (HMAC) key; Contract trade permission, never withdrawals' },
      {
        name: 'baseUrl',
        label: 'Environment',
        list: ['https://api.bybit.com', 'https://api-demo.bybit.com', 'https://api-testnet.bybit.com', 'https://api.bybit.eu', 'https://api.bybit.tr', 'https://api.bybit.kz', 'https://api.bybitgeorgia.ge', 'https://api.bybit.ae', 'https://api.bybit.id', 'https://api.manepa.jp', 'https://api.spark-fintech.com'],
        ph: 'https://api.bybit.com',
        hint: 'Regional accounts use their own host (EU, TR, KZ, GE, AE, ID, JP, HK)',
      },
      { name: 'recvWindow', label: 'recvWindow (ms)', type: 'number', ph: '5000', adv: true },
    ],
  },
  oanda: {
    group: 'multi',
    name: 'OANDA',
    gives: 'Spot FX & CFDs · trading',
    link: ['https://developer.oanda.com/rest-live-v20/introduction/', 'OANDA v20 docs (token: My Account → Manage API Access)'],
    defs: [
      { name: 'token', label: 'API token', secret: true, hint: 'Personal access token; practice and live tokens differ' },
      { name: 'accountId', label: 'Account ID', ph: '101-001-1234567-001', opt: true },
      {
        name: 'environment',
        label: 'Environment',
        type: 'select',
        options: [
          ['practice', 'Practice (fxPractice)'],
          ['live', 'Live (fxTrade)'],
        ],
      },
    ],
  },
  alpaca: {
    group: 'multi',
    name: 'Alpaca',
    gives: 'US stocks · trading',
    link: ['https://app.alpaca.markets/', 'Alpaca dashboard → API keys'],
    defs: [
      { name: 'keyId', label: 'API key ID', secret: true, ph: 'PK… (paper) / AK… (live)' },
      { name: 'secretKey', label: 'Secret key', secret: true },
      {
        name: 'environment',
        label: 'Environment',
        type: 'select',
        options: [
          ['paper', 'Paper'],
          ['live', 'Live'],
        ],
        hint: 'Paper and live keys are separate',
      },
    ],
  },
};

const FEED_KEY_FIELDS: FieldDef[] = [
  { name: 'finnhubKey', label: 'Finnhub API key', secret: true },
  { name: 'alpacaKey', label: 'Alpaca key ID', secret: true, hint: 'Same key pair as the Alpaca account (paper keys work)' },
  { name: 'alpacaSecret', label: 'Alpaca secret key', secret: true },
];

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

function openLink(url: string): void {
  const d = (window as unknown as { trademaxDesktop?: { openExternal?(u: string): Promise<boolean> } }).trademaxDesktop;
  if (d?.openExternal) void d.openExternal(url);
  else window.open(url, '_blank', 'noopener,noreferrer');
}

export function mountVendorConnections(ctx: { anchorId?: string } = {}): { destroy(): void } {
  const tools = document.getElementById('toolsTab');
  // Web: the admin sets up the data connections for everyone; other users never see this setup.
  if (!tools || document.getElementById('vendorConnections') || document.documentElement.dataset.tmRole === 'member') return { destroy() {} };
  ensureCss();
  const root = el('div', { id: 'vendorConnections' });
  const anchor = document.getElementById(ctx.anchorId ?? 'bridgeSetup');
  if (anchor?.nextSibling) tools.insertBefore(root, anchor.nextSibling);
  else tools.append(root);

  const web = !!(window as unknown as { trademaxWeb?: unknown }).trademaxWeb;
  root.append(
    el('div', { class: 'vc-head' }, el('h3', { text: 'Connections' }), el('span', { class: 'muted', text: 'Your own data and broker accounts. Then pick the feed in Home → Feed.' })),
  );

  const api = desktopVendorApi();
  if (!api) {
    root.append(el('div', { class: 'muted vc-line', text: 'Available in the TradeMax desktop app.' }));
    return { destroy: () => root.remove() };
  }
  root.append(
    el('div', {
      class: 'muted vc-line',
      text: web
        ? 'Web version: IB, IQFeed, LMAX and Cboe FX need the desktop app; broker accounts give market data only (no orders).'
        : 'Stored on this PC only, secrets OS-encrypted; sent only to that vendor or your local gateway.',
    }),
  );

  const transport = desktopVendorTransport()!;
  const brokerTransport = desktopBrokerTransport();
  let cfg: Cfg = {};
  const renders: Array<() => void> = [];
  const rerender = () => renders.forEach((f) => f());

  // ── Cards ──
  const cards: Card[] = [];
  for (const v of VENDOR_KINDS) cards.push(...vendorCards(v));
  for (const p of VENUE_PROFILES)
    cards.push({
      group: 'fx',
      cfgKey: p.vendor,
      feeds: `${p.kind} fx-multivenue`,
      name: p.vendor === 'lmax' ? 'LMAX' : p.vendor === 'cboefx' ? 'Cboe FX' : p.label,
      gives: p.vendor === 'lmax' ? 'Spot FX depth · FIX 4.4 market data' : p.vendor === 'cboefx' ? 'Spot FX depth · FIX BookFeed' : 'FX depth · FIX',
      defs: fixFields(p),
      link: p.vendor === 'lmax' ? ['https://www.lmax.com/connectivity-guide', 'LMAX connectivity guide'] : p.vendor === 'cboefx' ? ['https://www.cboe.com/fx/', 'Cboe FX onboarding'] : undefined,
      notes: p.setup,
      ready: (c) => !!c.host && !!c.senderCompId && hasAll(c, ['username', 'password']),
      test: () => testFixVenue(transport, p),
      desktopOnly: true,
    });
  if (brokerTransport) for (const b of BROKER_KINDS) cards.push(brokerCard(b));
  cards.push(feedKeysCard());

  function vendorCards(v: VendorKind): Card[] {
    switch (v.vendor) {
      case 'rithmic':
        return [
          {
            group: 'futures',
            cfgKey: v.kind,
            feeds: v.kind,
            name: 'Rithmic',
            gives: 'CME futures · aggressor trades + depth',
            defs: RITHMIC_FIELDS,
            link: ['https://www.rithmic.com/', 'from your broker / prop firm, or a Rithmic demo'],
            notes: RITHMIC_SETUP,
            ready: (c) => hasAll(c, ['user', 'password']),
            test: (c) => testRithmic(transport, Number(c.timeoutMs) || 12_000),
            actions: [
              {
                label: 'List systems',
                title: 'Ask the gateway which systems it serves',
                run: async (h) => {
                  if (!(await h.save())) return;
                  h.say('Asking the gateway…');
                  const r = await listRithmicSystems(transport, Number(h.cfg().timeoutMs) || 10_000);
                  if (r.error) return h.say(`Could not list systems: ${r.error}`, 'err');
                  const dl = document.getElementById(`vc-dl-${v.kind}-systemName`);
                  dl?.replaceChildren(...[...new Set([...r.systems, ...RITHMIC_SYSTEMS])].map((n) => el('option', { value: n })));
                  h.say(r.systems.length ? `Systems: ${r.systems.join(', ')}` : 'The gateway listed no systems.');
                },
              },
            ],
          },
        ];
      case 'databento':
        // Both Databento feeds (MBP-10 and MBO) share one stored connection: one card, under 'databento'.
        if (v.kind !== 'databento') return [];
        return [
          {
            group: 'futures',
            cfgKey: 'databento',
            feeds: VENDOR_KINDS.filter((x) => x.vendor === 'databento').map((x) => x.kind).join(' '),
            name: 'Databento',
            gives: 'CME futures · MBP-10 depth, MBO, history (usage-billed)',
            defs: DATABENTO_FIELDS,
            link: ['https://databento.com/portal/keys', 'Databento portal → API keys'],
            notes: DATABENTO_SETUP,
            ready: (c) => hasAll(c, ['apiKey']),
            test: () => testDatabento(transport),
          },
        ];
      case 'dxfeed': {
        const preset = v.kind !== 'dxfeed';
        return [
          {
            group: 'futures',
            cfgKey: v.kind,
            feeds: v.kind,
            name: preset ? v.label.replace(/\s*\(.*\)$/, '') : 'dxFeed',
            gives: preset ? 'dxFeed data from this provider · trades + depth' : 'Futures & stocks · aggressor trades + depth (dxLink)',
            defs: dxFields(preset),
            link: preset ? undefined : ['https://dxfeed.com/', 'dxFeed (token on request; demo needs none)'],
            notes: preset ? v.notes : DXFEED_SETUP,
            ready: (c) => !!c.endpoint && (c.hasToken === true || /^wss:\/\/demo\.dxfeed\.com\//.test(String(c.endpoint))),
            test: (c) => testDxFeed(transport, v.kind, !!c.hasToken),
          },
        ];
      }
      case 'lse':
        return [
          {
            group: 'multi',
            cfgKey: 'lse',
            feeds: v.kind,
            name: 'London Strategic Edge',
            gives: 'Forex, stocks, crypto, futures · live ticks + 1m history',
            defs: LSE_FIELDS,
            link: ['https://londonstrategicedge.com/', 'londonstrategicedge.com → your API key'],
            notes: LSE_SETUP,
            ready: (c) => hasAll(c, ['apiKey']),
            test: () => testLse(transport),
          },
        ];
      case 'iqfeed':
        return [
          {
            group: 'futures',
            cfgKey: v.kind,
            feeds: v.kind,
            name: 'IQFeed',
            gives: 'Futures & stocks · Level 1/2 via IQConnect',
            defs: IQFEED_FIELDS,
            link: ['https://www.iqfeed.net/', 'iqfeed.net (subscription; developer product ID)'],
            notes: IQFEED_SETUP,
            ready: () => true,
            test: () => testIqFeed(transport),
            desktopOnly: true,
          },
        ];
      case 'ib':
        return [
          {
            group: 'multi',
            cfgKey: v.kind,
            feeds: v.kind,
            name: 'Interactive Brokers',
            gives: 'Stocks, futures, FX · ticks + depth via TWS / IB Gateway',
            defs: IB_FIELDS,
            link: ['https://www.interactivebrokers.com/en/trading/ib-api.php', 'TWS → Settings → API: enable socket clients'],
            notes: IB_SETUP,
            ready: () => true,
            test: (c) => testIb(transport, Number(c.clientId) || 0),
            desktopOnly: true,
          },
        ];
      case 'exante':
        return [
          {
            group: 'multi',
            cfgKey: v.kind,
            feeds: v.kind,
            name: 'Exante',
            gives: 'Multi-asset · quotes, trades, depth, history',
            defs: EXANTE_FIELDS,
            link: ['https://support.exante.eu/en/articles/234193-http-api-access-and-api-keys-management', 'Exante → Settings → API management'],
            notes: EXANTE_SETUP,
            ready: (c) => hasAll(c, ['appId', 'accessKey']),
            test: () => testExante(transport),
          },
        ];
      default:
        return [];
    }
  }

  function brokerCard(b: BrokerKind): Card {
    const m = BROKER_META[b.broker];
    return {
      group: m?.group ?? 'multi',
      cfgKey: b.broker,
      feeds: b.feedKinds.join(' '),
      broker: b.broker,
      name: m?.name ?? b.label,
      gives: m?.gives ?? 'Broker account · trading',
      defs: m?.defs ?? [],
      link: m?.link,
      notes: b.setup,
      ready: (c) => hasCredentials(c),
      test: () => testBroker(b),
    };
  }

  /** Finnhub / Alpaca data keys of the feed picker: kept in the Connect form inputs (src/main.ts reads them there). */
  function feedKeysCard(): Card {
    const write = async (name: FeedKeyName, value: string) => {
      const inp = document.getElementById(name) as HTMLInputElement | null;
      if (inp) {
        inp.value = value;
        inp.dispatchEvent(new Event('change', { bubbles: true }));
      } else await setFeedKey(name, value);
    };
    return {
      group: 'multi',
      cfgKey: '',
      name: 'Finnhub & Alpaca data keys',
      gives: 'Free stock / FX / crypto trades in the feed picker',
      defs: FEED_KEY_FIELDS,
      link: ['https://finnhub.io/dashboard', 'Finnhub dashboard (free key)'],
      ready: (c) => c.hasFinnhubKey === true || (c.hasAlpacaKey === true && c.hasAlpacaSecret === true),
      store: {
        get: () => ({ hasFinnhubKey: !!feedKey('finnhubKey'), hasAlpacaKey: !!feedKey('alpacaKey'), hasAlpacaSecret: !!feedKey('alpacaSecret') }),
        save: async (patch) => {
          for (const [k, v] of Object.entries(patch)) await write(k as FeedKeyName, v === null ? '' : String(v));
          return { ok: true };
        },
      },
    };
  }

  /** Broker test: connect the adapter without a chart and report the first account it sees (no orders are sent). */
  function testBroker(b: BrokerKind): Promise<string> {
    return new Promise((resolve) => {
      const adapter = b.create();
      let done = false;
      const finish = (text: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        adapter.stop();
        resolve(text);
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

  // ── Layout ──
  const shown = cards.filter((c) => !(web && (c.desktopOnly || RAW_SOCKET_VENDORS.has(c.cfgKey))));
  for (const [g, title] of GROUPS) {
    const list = shown.filter((c) => c.group === g);
    if (!list.length) continue;
    const grid = el('div', { class: 'vc-grid' });
    root.append(el('section', { class: 'vc-group' }, el('h4', { class: 'vc-gtitle', text: title }), grid));
    for (const c of list) grid.append(cardEl(c));
  }

  function cardEl(card: Card): HTMLDetailsElement {
    const attrs: Record<string, string> = { class: 'vendorConn vc-card' };
    if (card.feeds) attrs['data-feeds'] = card.feeds;
    if (card.broker) attrs['data-broker'] = card.broker;
    const box = el('details', attrs);
    const badge = el('span', { class: 'vc-badge' });
    // Badge / description text comes from CSS (data-*), so the summary's textContent stays the plain name
    // (Home → Connections uses it as the mini-screen title).
    const desc = el('span', { class: 'vc-desc', 'data-text': card.gives });
    const nameEl = el('span', { class: 'vc-name', text: card.name });
    box.append(el('summary', {}, nameEl, badge, desc));

    let lastTest: State | undefined;
    const out = el('div', { class: 'vc-out', role: 'status' });
    const inputs = new Map<string, HTMLInputElement | HTMLSelectElement>();
    const rows = new Map<string, HTMLElement>();
    const main = el('div', { class: 'vc-fields' });
    const adv = el('div', { class: 'vc-fields' });
    const extra = el('div', { class: 'vc-fields' });
    const fieldRow = (d: FieldDef): HTMLElement => {
      let inp: HTMLInputElement | HTMLSelectElement;
      if (d.type === 'select') inp = el('select', {}, ...(d.options ?? []).map(([v, l]) => el('option', { value: v, text: l })));
      else {
        inp = el('input', { type: d.secret ? 'password' : d.type === 'checkbox' ? 'checkbox' : d.type === 'number' ? 'number' : 'text', autocomplete: d.secret ? 'new-password' : 'off', spellcheck: 'false' });
        if (d.ph && !d.secret) inp.placeholder = d.ph;
        if (d.list) {
          const id = `vc-dl-${card.cfgKey || 'feedkeys'}-${d.name}`;
          inp.setAttribute('list', id);
          box.append(el('datalist', { id }, ...d.list.map((o) => el('option', { value: o }))));
        }
      }
      if (d.hint) inp.title = d.hint;
      const id = `vc-${card.cfgKey || 'feedkeys'}-${d.name}`.replace(/[^A-Za-z0-9_-]/g, '_');
      inp.id = id;
      inputs.set(d.name, inp);
      const row = el('div', { class: `vc-row${d.type === 'checkbox' ? ' vc-check' : ''}` }, el('label', { for: id, text: d.label }), inp);
      if (d.hint && !d.adv) row.append(el('div', { class: 'vc-hint', text: d.hint }));
      rows.set(d.name, row);
      return row;
    };
    for (const d of card.defs) (d.adv ? adv : main).append(fieldRow(d));

    const btn = (text: string, cls = '') => el('button', { type: 'button', class: cls, text });
    const save = btn('Save', 'vc-primary');
    const test = btn('Test');
    const clear = btn('Clear');
    clear.title = 'Remove the saved secrets of this connection';
    const btns = el('div', { class: 'vc-btns' }, save, ...(card.test ? [test] : []), ...(card.actions ?? []).map((a) => {
      const b = btn(a.label);
      if (a.title) b.title = a.title;
      b.addEventListener('click', () => void a.run(helpers));
      return b;
    }), clear);

    const foot = el('div', { class: 'vc-foot' });
    if (card.link) {
      const [url, text] = card.link;
      const a = el('a', { href: url, class: 'vc-link', text: `Where to get it: ${text}`, rel: 'noopener noreferrer' });
      a.addEventListener('click', (e) => {
        e.preventDefault();
        openLink(url);
      });
      foot.append(a);
    }
    const body = el('div', { class: 'vc-body' }, main);
    const advBox = el('details', { class: 'vc-sub' }, el('summary', { text: 'Advanced' }), adv, extra);
    if (card.defs.some((d) => d.adv)) body.append(advBox);
    if (card.notes) body.append(el('details', { class: 'vc-sub' }, el('summary', { text: 'Setup notes' }), el('div', { class: 'vc-notes', text: card.notes })));
    body.append(btns, out, foot);
    box.append(body);

    const current = (): Vals => (card.store ? card.store.get() : (cfg[card.cfgKey] ?? {}));
    const setState = (s: State) => {
      badge.dataset.state = s;
      badge.dataset.label = STATE_LABEL[s];
      badge.title = STATE_TITLE[s];
    };
    const say = (text: string, s?: State) => {
      out.textContent = text;
      out.dataset.state = s ?? '';
      if (s === 'ok' || s === 'err') lastTest = s;
      render();
    };
    const known = (c: Vals, name: string) => card.store || card.broker === undefined || name in c || hasKey(name) in c;

    function render(): void {
      const c = current();
      // Broker settings not covered by the field list (newer module fields) still get an input.
      if (card.broker && Object.keys(c).length) {
        for (const k of Object.keys(c)) {
          if (k.startsWith('_')) continue;
          const secret = /^has[A-Z]/.test(k);
          const name = secret ? k[3].toLowerCase() + k.slice(4) : k;
          if (inputs.has(name)) continue;
          const d: FieldDef = { name, label: name.replace(/([A-Z])/g, ' $1').replace(/^./, (x) => x.toUpperCase()), secret, type: typeof c[k] === 'number' ? 'number' : 'text', adv: true };
          card.defs = [...card.defs, d];
          extra.append(fieldRow(d));
          if (!advBox.isConnected) body.insertBefore(advBox, body.querySelector('.vc-btns'));
        }
      }
      for (const d of card.defs) {
        const inp = inputs.get(d.name)!;
        const row = rows.get(d.name)!;
        row.hidden = !known(c, d.name);
        if (d.secret) {
          inp.value = '';
          (inp as HTMLInputElement).placeholder = c[hasKey(d.name)] ? '•••••• saved — type to replace' : d.ph ?? 'not set';
          row.classList.toggle('vc-saved', c[hasKey(d.name)] === true);
        } else if (d.type === 'checkbox') (inp as HTMLInputElement).checked = c[d.name] === undefined ? d.dflt === true : c[d.name] === true;
        else if (document.activeElement !== inp) {
          const val = c[d.name] === undefined ? '' : String(c[d.name]);
          if (inp instanceof HTMLSelectElement && val && ![...inp.options].some((o) => o.value === val)) inp.append(el('option', { value: val, text: val }));
          inp.value = val;
        }
      }
      if (card.cfgKey === 'rithmic') nameEl.textContent = c.connName ? `Rithmic (${String(c.connName)})` : 'Rithmic';
      const ready = card.ready(c);
      setState(!ready ? (lastTest === 'err' ? 'err' : 'unset') : (lastTest ?? 'ready'));
    }
    renders.push(render);

    const patch = (): Record<string, unknown> => {
      const c = current();
      const p: Record<string, unknown> = {};
      for (const d of card.defs) {
        if (!known(c, d.name)) continue;
        const inp = inputs.get(d.name)!;
        const val = inp.value.trim();
        if (d.secret) {
          if (val) p[d.name] = val;
        } else if (d.type === 'checkbox') p[d.name] = (inp as HTMLInputElement).checked;
        else if (d.type === 'number') {
          if (val !== '') p[d.name] = Number(val);
        } else if (val !== '' || d.opt) p[d.name] = val;
      }
      return p;
    };
    const saveNow = async (): Promise<boolean> => {
      const r = card.store ? await card.store.save(patch()) : await api!.saveConfig(card.cfgKey, patch());
      for (const d of card.defs) if (d.secret) inputs.get(d.name)!.value = '';
      if (!card.store && r.ok && 'config' in r && r.config) cfg = r.config as Cfg;
      lastTest = undefined;
      if (!r.ok) say(`Not saved: ${r.error ?? 'error'}`, 'err');
      else say(`Saved${(cfg as { _secretsEncrypted?: unknown })._secretsEncrypted === false && !card.store ? ' (OS encryption unavailable: secrets only obfuscated)' : ''}.`);
      rerender();
      return r.ok;
    };
    const helpers: CardHelpers = { save: saveNow, say, cfg: current };

    save.addEventListener('click', () => void saveNow());
    test.addEventListener('click', async () => {
      if (!card.test || !(await saveNow())) return;
      test.disabled = true;
      say('Testing…');
      try {
        const r = await card.test(current());
        say(r, /^OK\b/.test(r) ? 'ok' : 'err');
      } finally {
        test.disabled = false;
      }
    });
    clear.addEventListener('click', async () => {
      const p: Record<string, unknown> = {};
      const c = current();
      for (const d of card.defs) if (d.secret && known(c, d.name)) p[d.name] = null;
      if (!Object.keys(p).length) return say('Nothing secret stored for this connection.');
      const r = card.store ? await card.store.save(p) : await api!.saveConfig(card.cfgKey, p);
      if (!card.store && r.ok && 'config' in r && r.config) cfg = r.config as Cfg;
      lastTest = undefined;
      say(r.ok ? 'Secrets removed.' : `Error: ${r.error ?? ''}`, r.ok ? undefined : 'err');
      rerender();
    });
    render();
    return box;
  }

  root.append(
    el('div', {
      class: 'muted vc-line',
      text: `Via ATAS (${ATAS_PRESETS.map((p) => p.connection).join(', ')}): pick e.g. "Rithmic (via ATAS)" in Home → Feed and connect it in ATAS with the TradeMax Bridge indicator.`,
    }),
  );

  void api.getConfig().then((c) => {
    cfg = c as Cfg;
    rerender();
  });
  return { destroy: () => root.remove() };
}

function ensureCss(): void {
  if (document.getElementById('vcCss')) return;
  const st = document.createElement('style');
  st.id = 'vcCss';
  st.textContent = `
#vendorConnections{--vc-ok:#4fd1a5;--vc-bad:#ff7a6b}
#vendorConnections .vc-head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
#vendorConnections .vc-head h3{margin:0}
#vendorConnections .vc-line{font-size:12px;margin:4px 0 8px}
#vendorConnections .vc-group{margin:12px 0 4px}
#vendorConnections .vc-gtitle{margin:0 0 6px;font-size:11px;letter-spacing:1.2px;text-transform:uppercase;color:var(--muted)}
#vendorConnections .vc-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:8px;align-items:start}
#vendorConnections details.vendorConn{border:1px solid var(--border,rgba(255,255,255,.08));border-radius:10px;background:linear-gradient(180deg,rgba(255,255,255,.05),rgba(255,255,255,.015)),var(--panel);box-shadow:0 6px 18px rgba(0,0,0,.28),inset 0 1px 0 rgba(255,255,255,.06);margin:0 0 8px;transition:border-color .15s}
#vendorConnections .vc-grid details.vendorConn{margin:0}
#vendorConnections details.vendorConn[open]{border-color:color-mix(in srgb,var(--accent) 45%,transparent)}
#vendorConnections details.vendorConn>summary{cursor:pointer;padding:9px 12px;list-style:none;color:var(--text)}
#vendorConnections details.vendorConn>summary::-webkit-details-marker{display:none}
#vendorConnections .vc-card>summary{display:grid;grid-template-columns:1fr auto;gap:2px 8px;align-items:center}
#vendorConnections .vc-name{font-weight:600}
#vendorConnections .vc-desc{grid-column:1/-1;font-size:11.5px;color:var(--muted)}
#vendorConnections .vc-desc::after{content:attr(data-text)}
#vendorConnections .vc-badge{font-size:10.5px;font-weight:700;padding:2px 8px;border-radius:999px;background:rgba(255,255,255,.07);color:var(--muted);white-space:nowrap}
#vendorConnections .vc-badge::after{content:attr(data-label)}
#vendorConnections .vc-badge[data-state=ready]{background:color-mix(in srgb,var(--accent) 16%,transparent);color:var(--accent)}
#vendorConnections .vc-badge[data-state=ok]{background:rgba(79,209,165,.15);color:var(--vc-ok)}
#vendorConnections .vc-badge[data-state=err]{background:rgba(255,122,107,.15);color:var(--vc-bad)}
#vendorConnections .vc-body{padding:2px 12px 10px;border-top:1px solid var(--border,rgba(255,255,255,.08))}
#vendorConnections .vc-fields{display:grid;gap:6px;margin:8px 0}
#vendorConnections .vc-row{display:grid;grid-template-columns:130px 1fr;gap:2px 8px;align-items:center}
#vendorConnections .vc-row>label{font-size:12px;color:var(--muted)}
#vendorConnections .vc-row>input:not([type=checkbox]),#vendorConnections .vc-row>select{width:100%;min-width:0;box-sizing:border-box}
#vendorConnections .vc-check>input{justify-self:start}
#vendorConnections .vc-row.vc-saved>label::after{content:' ✓';color:var(--vc-ok)}
#vendorConnections .vc-hint{grid-column:2;font-size:11px;color:var(--muted);opacity:.85}
#vendorConnections .vc-sub{margin:4px 0;font-size:12px}
#vendorConnections .vc-sub>summary{cursor:pointer;color:var(--muted)}
#vendorConnections .vc-notes{white-space:pre-line;font-size:11.5px;color:var(--muted);margin:6px 0;max-height:220px;overflow:auto}
#vendorConnections .vc-btns{display:flex;gap:6px;flex-wrap:wrap;margin-top:10px}
#vendorConnections .vc-primary{background:linear-gradient(180deg,color-mix(in srgb,var(--accent) 85%,#fff 15%),var(--accent));color:#111;border-color:transparent;font-weight:600}
#vendorConnections .vc-out{font-size:12px;margin-top:6px;white-space:pre-line;color:var(--muted);min-height:0}
#vendorConnections .vc-out:empty{display:none}
#vendorConnections .vc-out[data-state=ok]{color:var(--vc-ok)}
#vendorConnections .vc-out[data-state=err]{color:var(--vc-bad)}
#vendorConnections .vc-foot{margin-top:6px;font-size:11.5px}
#vendorConnections .vc-link{color:var(--accent);text-decoration:none}
#vendorConnections .vc-link:hover{text-decoration:underline}
@media (max-width:620px){#vendorConnections .vc-row{grid-template-columns:1fr}#vendorConnections .vc-hint{grid-column:1}}
`;
  document.head.append(st);
}
