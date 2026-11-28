/**
 * Tools → Notifications: Telegram and WhatsApp alerts with a PNG of the chart and the trade plan.
 *
 *   Connect  — Telegram bot (token + chat id, "Find my chat id", Send test); WhatsApp via the official Cloud API
 *              (access token + phone number id + recipient; images) or CallMeBot (free, text only). Credentials go to
 *              the desktop app's main process (electron/notifyOut.cjs), encrypted with the OS keychain; this page
 *              only ever sees "connected ••••1234".
 *   Monitor  — which strategies (multi-select: every Setup monitor strategy, indicator / strategy alerts, drawing
 *              alerts, IDE scripts) and which feeds (multi-select) are forwarded, optional symbols, and "monitor
 *              several feeds at once": one Setup monitor watchlist row per ticked feed.
 *   Rules    — alert types, Setup monitor event types, chart image, quiet hours, rate limit, de-duplication.
 *   Log      — every send with its result; failed ones can be retried.
 * Notifications only: nothing here places, changes or arms a trade.
 *
 * Usage (src/main.ts): mountNotify({ app, setups: setupsHandle });
 */
import type { OrderflowApp } from '../app';
import type { SetupEngine } from '../setups/engine';
import type { Notifier } from '../setups/notify';
import { OTHER_VENUES, REACHABLE_VENUES, TF_CHOICES, Watchlist } from '../setups/watchlist';
import { getOutbox, notifyOut, NotifyChannel, OutboxSettings, SETUP_EVENTS, type NotifyStatus } from '../notify/outbox';
import { planFromText, rulesFor, STRATEGIES, strategyOfText } from '../notify/rules';
import { chartPng } from '../notify/snapshot';

interface NotifyApi {
  status(): Promise<NotifyStatus>;
  set(channel: NotifyChannel, value: unknown): Promise<NotifyStatus & { error?: string }>;
  telegramChats(token: string): Promise<{ chats?: Array<{ id: string; name: string }>; error?: string }>;
}
const api = (): NotifyApi | undefined => (window as unknown as { trademaxNotify?: NotifyApi }).trademaxNotify;

const esc = (s: string) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Alert sources outside the Setup monitor (their `source` names in Notifier.custom calls). */
export const INDICATOR_SOURCES = ['Flow pack', 'HVN Profile', 'Profile pack', 'Pressure flip', 'TradeMax Pressure flip', 'TradeMax IV walls', 'TradeMax Stops Tracker', 'TradeMax TM Structure Pro', 'TM Creamer', 'TradeMax TradingView', 'TradeMax'];

type Tab = 'connect' | 'monitor' | 'rules' | 'log';

export function mountNotify({ app, setups }: { app: OrderflowApp; setups?: { engine: SetupEngine; notifier: Notifier; watchlist: Watchlist; open(section?: string): void } }): { open(tab?: Tab): void } {
  const ob = getOutbox();
  const feedSel = () => document.getElementById('feed') as HTMLSelectElement | null;
  const feeds = (): Array<[string, string]> => [...(feedSel()?.options ?? [])].map((o) => [o.value, o.text.trim()] as [string, string]).filter(([v]) => !!v);
  const feedLabel = (k: string) => feeds().find(([v]) => v === k)?.[1];
  ob.feedLabelOf = feedLabel;
  ob.context = () => {
    const f = feedSel()?.value;
    return { symbol: app.feed?.symbol, feed: f, feedLabel: f ? feedLabel(f) : undefined, tfMs: app.cfg?.timeframeMs };
  };
  ob.snapshot = async () => chartPng(ob.context?.());
  ob.register(STRATEGIES.map((x) => x.name), 'Chart strategies');
  ob.register(INDICATOR_SOURCES, 'Indicators & strategies');
  // Chart strategies write their signals to the event list ("ICC · …", "CDX LONG on …"): each goes out under its own
  // name (so the Monitor checkboxes decide), with the plan read from the alert and the strategy's rules checker.
  app.onEvent((e) => {
    if (e.level !== 'signal' && e.level !== 'trade') return;
    const name = strategyOfText(e.text);
    if (!name) return;
    const r = rulesFor(name);
    notifyOut({ kind: 'strategy', source: name, title: name, status: 'SIGNAL', body: e.text, plan: planFromText(e.text), rules: r ? { head: r.head, lines: r.lines } : undefined, ts: e.ts, entry: true, dedupeKey: `${name}|${e.text}` });
  });
  ob.register(['Drawing alerts'], 'Drawing alerts');
  if (setups) ob.register(setups.engine.detectors.map((d) => ({ name: d.name, group: 'Setup monitor' })));
  void ob.refreshStatus();

  // ── Ribbon: Tools → Notifications ──
  const pane = document.querySelector<HTMLElement>('[data-rpane="toolsR"]');
  const group = document.createElement('div');
  group.className = 'rgroup';
  group.innerHTML = `<div class="rrow"><button class="rbig" id="ntfBtn" title="Telegram and WhatsApp alerts with the chart image and the trade plan"><span>📨</span><b id="ntfLbl">Telegram / WhatsApp</b></button></div><div class="rcap">Notifications</div>`;
  pane?.append(group);
  const lbl = group.querySelector<HTMLElement>('#ntfLbl')!;
  const paintLabel = () => {
    const on = ob.activeChannels();
    lbl.textContent = on.length ? `On: ${on.map((c) => (c === 'telegram' ? 'Telegram' : 'WhatsApp')).join(' + ')}` : 'Telegram / WhatsApp';
    group.querySelector('#ntfBtn')!.classList.toggle('active', on.length > 0);
  };

  // ── Panel ──
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.append(style);
  const box = document.createElement('div');
  box.className = 'ntf';
  box.hidden = true;
  document.body.append(box);
  let tab: Tab = 'connect';
  let waMode: 'cloud' | 'callmebot' = 'cloud';
  let tgChats: Array<{ id: string; name: string }> = [];
  let msg: { ch: string; text: string; bad?: boolean } | undefined;
  let stratQ = '';
  let feedQ = '';
  let busy = false;

  const st = () => ob.settings;
  const save = () => {
    ob.save();
    paintLabel();
  };
  const badge = (c: NotifyChannel) => {
    const s = ob.status?.[c];
    if (!s?.configured) return '<span class="ntf-b off">not connected</span>';
    return `<span class="ntf-b ok">connected ${esc(s.hint ?? '')}${c === 'whatsapp' ? ` · ${s.mode === 'callmebot' ? 'CallMeBot' : 'Cloud API'}` : ''}</span>${s.stored === 'session' ? '<span class="ntf-b warn" title="This PC cannot encrypt secrets: kept until TradeMax closes, never written to disk">this session only</span>' : '<span class="ntf-b" title="Encrypted with the Windows account (DPAPI)">🔒 encrypted</span>'}`;
  };
  const note = (ch: string) => (msg && msg.ch === ch ? `<p class="ntf-msg${msg.bad ? ' bad' : ''}">${esc(msg.text)}</p>` : '');
  const onOff = (c: NotifyChannel) => `<label class="ntf-sw"><input type="checkbox" data-on="${c}"${st().channels[c] ? ' checked' : ''}${ob.status?.[c]?.configured ? '' : ' disabled'}> Send alerts here</label>`;

  const connectHtml = () => {
    const legacy = setups?.notifier.settings.telegram;
    const hasLegacy = !!(legacy && legacy.token && legacy.chatId);
    return `
    <section class="ntf-card"><h4>✈️ Telegram ${badge('telegram')}</h4>
      <ol class="ntf-steps"><li>In Telegram open <b>@BotFather</b>, send <code>/newbot</code>, pick a name — it replies with the <b>bot token</b>.</li>
      <li>Open your new bot and press <b>Start</b> (for a group or channel: add the bot there and post one message).</li>
      <li>Paste the token, press <b>Find my chat id</b> (or type it), then <b>Save</b> and <b>Send test</b>.</li></ol>
      <div class="ntf-grid"><label>Bot token<input type="password" data-k="tgToken" autocomplete="off" spellcheck="false" placeholder="${ob.status?.telegram.configured ? 'saved — paste a new one to replace it' : '123456789:AA…'}"></label>
      <label>Chat id<span class="ntf-row"><input data-k="tgChat" spellcheck="false" placeholder="123456789 / -100… / @channel"><button data-a="tgFind">Find my chat id</button></span></label></div>
      ${tgChats.length ? `<div class="ntf-chips">${tgChats.map((c) => `<button data-chat="${esc(c.id)}">${esc(c.name || 'chat')} · ${esc(c.id)}</button>`).join('')}</div>` : ''}
      ${hasLegacy && !ob.status?.telegram.configured ? '<p class="ntf-m">The Setup monitor already has a Telegram bot (stored unencrypted in this browser profile). <button data-a="tgImport">Move it here (encrypted)</button></p>' : ''}
      <div class="ntf-row"><button class="primary" data-a="tgSave">Save</button><button data-a="test" data-ch="telegram"${ob.status?.telegram.configured ? '' : ' disabled'}>Send test</button>${onOff('telegram')}<span style="flex:1"></span>${ob.status?.telegram.configured ? '<button data-a="forget" data-ch="telegram">Disconnect</button>' : ''}</div>
      ${note('telegram')}
    </section>
    <section class="ntf-card"><h4>🟢 WhatsApp ${badge('whatsapp')}</h4>
      <div class="ntf-seg"><label><input type="radio" name="waMode" value="cloud"${waMode === 'cloud' ? ' checked' : ''}> WhatsApp Cloud API — official (Meta), chart image + plan</label><label><input type="radio" name="waMode" value="callmebot"${waMode === 'callmebot' ? ' checked' : ''}> CallMeBot — free, quick, <b>text only</b></label></div>
      ${
        waMode === 'cloud'
          ? `<ol class="ntf-steps"><li>At <b>developers.facebook.com</b> create an app (type <i>Business</i>) and add the <b>WhatsApp</b> product.</li>
      <li>In WhatsApp → <b>API Setup</b> copy the <b>Phone number ID</b> and an <b>access token</b>. The temporary token expires after 24 h; for a lasting one create a <i>System user</i> in Meta Business settings with the <code>whatsapp_business_messaging</code> permission.</li>
      <li>With Meta's free test number, add your own number under <b>To</b> and verify it (up to 5 numbers).</li>
      <li><b>Send any WhatsApp message to that business number</b> from your phone. Meta delivers free-form messages only within 24 h of your last message to it; outside that window WhatsApp only allows pre-approved templates, so the send log will say so — message the number again to reopen the window.</li></ol>
      <div class="ntf-grid"><label>Access token<input type="password" data-k="waToken" autocomplete="off" spellcheck="false" placeholder="${ob.status?.whatsapp.configured && ob.status.whatsapp.mode === 'cloud' ? 'saved — paste a new one to replace it' : 'EAAG…'}"></label>
      <label>Phone number ID<input data-k="waPhoneId" spellcheck="false" placeholder="e.g. 1234567890123456"></label>
      <label>Send to (your WhatsApp number)<input data-k="waTo" spellcheck="false" placeholder="+2348012345678"></label></div>`
          : `<ol class="ntf-steps"><li>Follow the WhatsApp steps on <b>callmebot.com</b>: from your phone, send their activation message to the CallMeBot number they list.</li>
      <li>CallMeBot replies with your <b>api key</b>. Paste it with your number below.</li>
      <li>CallMeBot is a third-party free service: it receives the message text (no images) and has its own rate limits.</li></ol>
      <div class="ntf-grid"><label>Your WhatsApp number<input data-k="cmbTo" spellcheck="false" placeholder="+2348012345678"></label>
      <label>CallMeBot api key<input type="password" data-k="cmbKey" autocomplete="off" spellcheck="false" placeholder="${ob.status?.whatsapp.configured && ob.status.whatsapp.mode === 'callmebot' ? 'saved — paste a new one to replace it' : '1234567'}"></label></div>`
      }
      <div class="ntf-row"><button class="primary" data-a="waSave">Save</button><button data-a="test" data-ch="whatsapp"${ob.status?.whatsapp.configured ? '' : ' disabled'}>Send test</button>${onOff('whatsapp')}<span style="flex:1"></span>${ob.status?.whatsapp.configured ? '<button data-a="forget" data-ch="whatsapp">Disconnect</button>' : ''}</div>
      ${note('whatsapp')}
    </section>
    <p class="ntf-m">🔒 Tokens, chat ids and numbers are kept by the desktop app's main process, encrypted with your Windows account, and are never shown again here or written to logs. Messages go only to api.telegram.org, graph.facebook.com or api.callmebot.com.</p>`;
  };

  const groups = () => {
    const out = new Map<string, string[]>();
    for (const [name, g] of ob.known) {
      if (!out.has(g)) out.set(g, []);
      out.get(g)!.push(name);
    }
    return out;
  };
  const detOf = (name: string) => setups?.engine.detectors.find((d) => d.name === name);
  const ORDER = ['Chart strategies', 'Setup monitor', 'Indicators & strategies', 'Drawing alerts', 'IDE scripts'];
  const rank = (g: string) => (ORDER.includes(g) ? ORDER.indexOf(g) : ORDER.length);

  const monitorHtml = () => {
    const s = st();
    const q = stratQ.trim().toLowerCase();
    const sel = new Set(s.strategies.list);
    const gs = [...groups()].sort((a, b) => rank(a[0]) - rank(b[0]));
    const stratList = gs
      .map(([g, names]) => {
        const shown = names.filter((n) => !q || n.toLowerCase().includes(q)).sort((a, b) => a.localeCompare(b));
        if (!shown.length) return '';
        return `<div class="ntf-grp"><div class="ntf-gh"><b>${esc(g)}</b> <span class="ntf-m">${s.strategies.all ? shown.length : shown.filter((n) => sel.has(n)).length}/${shown.length}</span><button data-gsel="${esc(g)}" data-v="1">all</button><button data-gsel="${esc(g)}" data-v="0">none</button></div>${shown
          .map((n) => {
            const d = detOf(n);
            const run = d && setups ? (setups.engine.enabled.has(d.id) ? '<span class="ntf-b ok">running</span>' : setups.engine.blocked.has(d.id) ? '<span class="ntf-b off">blocked</span>' : '<span class="ntf-b">off in Setup monitor</span>') : '';
            const killer = d?.risk === 'account-killer' ? '<span class="ntf-b warn">account killer</span>' : '';
            return `<label class="ntf-ck"><input type="checkbox" data-strat="${esc(n)}"${s.strategies.all || sel.has(n) ? ' checked' : ''}${s.strategies.all ? ' disabled' : ''}> ${esc(n)} ${run}${killer}</label>`;
          })
          .join('')}</div>`;
      })
      .join('');
    const fq = feedQ.trim().toLowerCase();
    const fsel = new Set(s.feeds.list);
    const feedList = feeds()
      .filter(([v, l]) => !fq || v.toLowerCase().includes(fq) || l.toLowerCase().includes(fq))
      .map(([v, l]) => `<label class="ntf-ck"><input type="checkbox" data-feed="${esc(v)}"${s.feeds.all || fsel.has(v) ? ' checked' : ''}${s.feeds.all ? ' disabled' : ''}> ${esc(l)}${v === feedSel()?.value ? ' <span class="ntf-b ok">on the chart</span>' : ''}</label>`)
      .join('');
    const venues = [...REACHABLE_VENUES, ...OTHER_VENUES];
    const rows = setups?.watchlist.rows ?? [];
    return `
    <section class="ntf-card"><h4>🧠 Strategies to notify <span class="ntf-m">${s.strategies.all ? 'all' : `${s.strategies.list.length} selected`}</span></h4>
      <div class="ntf-row"><label class="ntf-sw"><input type="checkbox" data-a="stratAll"${s.strategies.all ? ' checked' : ''}> All strategies and alerts (including ones added later)</label><span style="flex:1"></span><input class="ntf-q" data-q="strat" placeholder="Search strategies" value="${esc(stratQ)}"></div>
      <div class="ntf-list">${stratList || '<p class="ntf-m">No strategy matches.</p>'}</div>
      ${setups ? `<div class="ntf-row"><button data-a="enableSel"${s.strategies.all ? ' disabled' : ''} title="Setup-monitor strategies only send signals while they run">▶ Also run the ticked Setup-monitor strategies</button><span class="ntf-m">Account-killer and blocked strategies are never switched on from here.</span></div>` : ''}
      ${note('strat')}
    </section>
    <section class="ntf-card"><h4>📡 Feeds to notify <span class="ntf-m">${s.feeds.all ? 'all' : `${s.feeds.list.length} selected`}</span></h4>
      <div class="ntf-row"><label class="ntf-sw"><input type="checkbox" data-a="feedAll"${s.feeds.all ? ' checked' : ''}> All feeds</label><button data-a="feedNone"${s.feeds.all ? ' disabled' : ''}>none</button><span style="flex:1"></span><input class="ntf-q" data-q="feed" placeholder="Search feeds" value="${esc(feedQ)}"></div>
      <div class="ntf-list ntf-cols">${feedList}</div>
      <label class="ntf-inl">Only these symbols (comma-separated, empty = all) <input data-k="symbols" value="${esc(s.symbols)}" placeholder="BTC, ETHUSDT, XAUUSD"></label>
    </section>
    ${
      setups
        ? `<section class="ntf-card"><h4>🛰 Monitor several feeds at once</h4>
      <p class="ntf-m">The chart shows one feed; the Setup monitor's watchlist runs the enabled strategies on more markets in the background (candles polled once per bar, approximate footprint). Tick the feeds, type a symbol and pick a timeframe: one watchlist row is added per feed. Alerts from those rows come as text with the plan — the chart image is only attached when the chart shows that market.</p>
      <div class="ntf-list ntf-cols">${venues.map((v) => `<label class="ntf-ck"><input type="checkbox" data-wv="${esc(v)}"> ${esc(feedLabel(v) ?? v)}${REACHABLE_VENUES.includes(v) ? '' : ' <span class="ntf-b warn" title="Candle history may be blocked from some regions">may be blocked</span>'}</label>`).join('')}</div>
      <div class="ntf-row"><input data-k="wSym" placeholder="symbol (BTC, ETH, xyz:CL, R_100…)" style="max-width:220px"><select data-k="wTf">${TF_CHOICES.map(([l, ms]) => `<option value="${ms}"${ms === 900_000 ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select><button class="primary" data-a="wAdd">Add watchlist rows</button><button data-a="wOpen">Open watchlist</button></div>
      <p class="ntf-m">${rows.length ? `Watching now: ${rows.map((r) => `${esc(r.symbol)} ${esc(r.venue)}${r.on ? '' : ' (off)'}`).join(' · ')}` : 'No watchlist rows yet.'}</p>
      ${note('watch')}</section>`
        : ''
    }`;
  };

  const rulesHtml = () => {
    const s = st();
    const kinds: Array<[keyof OutboxSettings['kinds'], string]> = [
      ['setup', 'Setup monitor signals'],
      ['strategy', 'Indicator & strategy alerts'],
      ['drawing', 'Drawing alerts (lines, zones, boxes)'],
      ['ide', 'IDE script alerts'],
    ];
    return `
    <section class="ntf-card"><h4>What to send</h4>
      <div class="ntf-list ntf-cols">${kinds.map(([k, l]) => `<label class="ntf-ck"><input type="checkbox" data-kind="${k}"${s.kinds[k] ? ' checked' : ''}> ${l}</label>`).join('')}</div>
      <div class="ntf-sub">Setup monitor events</div>
      <div class="ntf-list ntf-cols">${SETUP_EVENTS.map(([k, l]) => `<label class="ntf-ck"><input type="checkbox" data-ev="${k}"${s.setupEvents[k] !== false ? ' checked' : ''}> ${l}</label>`).join('')}</div>
    </section>
    <section class="ntf-card"><h4>Chart image &amp; limits</h4>
      <label class="ntf-inl">Chart image <select data-k="image"><option value="entries"${s.image === 'entries' ? ' selected' : ''}>With entries and alerts (forming, triggered, drawing, IDE)</option><option value="always"${s.image === 'always' ? ' selected' : ''}>With every message</option><option value="never"${s.image === 'never' ? ' selected' : ''}>Never (text only)</option></select></label>
      <label class="ntf-inl">At most <input type="number" min="0" max="60" data-k="perMinute" value="${s.perMinute}" style="width:60px"> alerts per minute (0 = no limit; extra ones are logged as held)</label>
      <label class="ntf-inl">Same alert again within <input type="number" min="0" max="3600" data-k="dedupeSec" value="${s.dedupeSec}" style="width:70px"> s is sent once</label>
      <label class="ntf-inl"><input type="checkbox" data-k="quietOn"${s.quiet.on ? ' checked' : ''}> Quiet hours from <input type="time" data-k="quietStart" value="${esc(s.quiet.start)}"> to <input type="time" data-k="quietEnd" value="${esc(s.quiet.end)}"> (this PC's clock)</label>
    </section>`;
  };

  const logHtml = () => {
    const rows = ob.log.slice(0, 100);
    const skip = ob.lastSkip;
    return `<div class="ntf-row"><span class="ntf-m">${rows.length ? `${ob.log.filter((x) => x.status === 'sent').length} sent · ${ob.log.filter((x) => x.status === 'failed').length} failed · ${ob.log.filter((x) => x.status === 'held').length} held` : 'Nothing sent yet.'}${skip ? ` · last filtered: ${esc(skip.source)} (${esc(skip.reason)}, ${new Date(skip.ts).toLocaleTimeString()})` : ''}</span><span style="flex:1"></span><button data-a="clearLog"${rows.length ? '' : ' disabled'}>Clear log</button></div>
      <div class="ntf-tw"><table class="ntf-t"><tr><th>Time</th><th>To</th><th>Source</th><th>Message</th><th>Result</th><th></th></tr>${rows
        .map(
          (x) =>
            `<tr><td>${new Date(x.ts).toLocaleTimeString()}</td><td>${x.channel === 'telegram' ? '✈️' : '🟢'}${x.image ? ' 🖼' : ''}</td><td>${esc(x.source)}</td><td>${esc(x.line)}</td><td class="s-${x.status}">${x.status}${x.attempts > 1 ? ` (×${x.attempts})` : ''}${x.error ? `<br><small>${esc(x.error)}</small>` : ''}</td><td>${ob.canRetry(x.id) ? `<button data-retry="${x.id}">Retry</button>` : ''}</td></tr>`,
        )
        .join('')}</table></div>`;
  };

  const render = () => {
    if (box.hidden) return;
    const keep = [...box.querySelectorAll<HTMLInputElement>('input[data-k]')].filter((i) => /^(tg|wa|cmb|wSym)/.test(i.dataset.k!)).map((i) => [i.dataset.k!, i.value] as const);
    const scroll = box.querySelector('.ntf-body')?.scrollTop ?? 0;
    const focus = (document.activeElement as HTMLInputElement | null)?.dataset?.q;
    const body = !ob.desktop
      ? '<p class="ntf-m">Telegram and WhatsApp notifications are sent by the TradeMax desktop app (so your tokens never sit in a web page). Open the desktop app to set them up.</p>'
      : tab === 'connect'
        ? connectHtml()
        : tab === 'monitor'
          ? monitorHtml()
          : tab === 'rules'
            ? rulesHtml()
            : logHtml();
    box.innerHTML = `<div class="ntf-head"><b>📨 Telegram &amp; WhatsApp notifications</b><span class="ntf-m">chart image + trade plan · notifications only, never orders</span><span style="flex:1"></span><button data-a="close" title="Close">✕</button></div>
      <div class="ntf-tabs">${(['connect', 'monitor', 'rules', 'log'] as Tab[]).map((t) => `<button data-tab="${t}" class="${t === tab ? 'on' : ''}">${{ connect: 'Connect', monitor: 'Monitor', rules: 'Rules', log: `Log${ob.log.some((x) => x.status === 'failed') ? ' ⚠' : ''}` }[t]}</button>`).join('')}</div>
      <div class="ntf-body">${body}</div>`;
    for (const [k, v] of keep) {
      const i = box.querySelector<HTMLInputElement>(`input[data-k="${k}"]`);
      if (i) i.value = v;
    }
    box.querySelector('.ntf-body')!.scrollTop = scroll;
    if (focus) {
      const i = box.querySelector<HTMLInputElement>(`[data-q="${focus}"]`);
      i?.focus();
      i?.setSelectionRange(i.value.length, i.value.length);
    }
  };
  ob.onChange(() => {
    paintLabel();
    if (!box.hidden && tab === 'log') render();
  });

  const val = (k: string) => box.querySelector<HTMLInputElement>(`[data-k="${k}"]`)?.value.trim() ?? '';
  const setMsg = (ch: string, text: string, bad = false) => {
    msg = { ch, text, bad };
    render();
  };
  const afterSet = (ch: NotifyChannel, r: NotifyStatus & { error?: string }) => {
    ob.status = { desktop: true, telegram: r.telegram, whatsapp: r.whatsapp };
    if (r.error) return setMsg(ch, r.error, true);
    if (r[ch].configured && !st().channels[ch]) st().channels[ch] = true;
    if (!r[ch].configured) st().channels[ch] = false;
    save();
    for (const i of box.querySelectorAll<HTMLInputElement>('input[type="password"]')) i.value = '';
    setMsg(ch, r[ch].configured ? 'Saved (encrypted). Press “Send test” to check it reaches you.' : 'Disconnected.');
  };
  const test = async (ch: NotifyChannel) => {
    const ctx = ob.context?.() ?? {};
    const res = await ob.sendNow({ kind: 'test', source: 'Test', title: 'TradeMax test message', status: 'TEST', body: `If you can read this, ${ch === 'telegram' ? 'Telegram' : 'WhatsApp'} alerts work.${ctx.symbol ? ` The image is the chart as it is now (${ctx.symbol}).` : ''}`, ts: Date.now() }, ch);
    const r = res[0];
    setMsg(ch, r?.status === 'sent' ? `✓ Test sent${r.image ? ' with the chart image' : ''}${r.error ? ` — ${r.error}` : ''}. Check ${ch === 'telegram' ? 'Telegram' : 'WhatsApp'}.` : `✗ ${r?.error ?? 'Not sent.'}`, r?.status !== 'sent');
  };

  box.addEventListener('click', async (e) => {
    const t = e.target as HTMLElement;
    const b = t.closest<HTMLElement>('button, input[type="checkbox"][data-a]');
    if (!b || busy) return;
    const n = api();
    if (b.dataset.tab) {
      tab = b.dataset.tab as Tab;
      msg = undefined;
      if (tab === 'connect') void ob.refreshStatus().then(render);
      return render();
    }
    if (b.dataset.chat) {
      const i = box.querySelector<HTMLInputElement>('[data-k="tgChat"]');
      if (i) i.value = b.dataset.chat;
      return;
    }
    if (b.dataset.retry) return void ob.retry(b.dataset.retry).then(render);
    if (b.dataset.gsel) {
      const s = st();
      const names = groups().get(b.dataset.gsel) ?? [];
      const set = new Set(s.strategies.all ? [...ob.known.keys()] : s.strategies.list);
      for (const nm of names) {
        if (b.dataset.v === '1') set.add(nm);
        else set.delete(nm);
      }
      s.strategies.all = false;
      s.strategies.list = [...set];
      save();
      return render();
    }
    const a = b.dataset.a;
    if (!a) return;
    busy = true;
    try {
      switch (a) {
        case 'close':
          box.hidden = true;
          break;
        case 'tgFind': {
          if (!n) break;
          const r = await n.telegramChats(val('tgToken'));
          tgChats = r.chats ?? [];
          setMsg('telegram', r.error ?? (tgChats.length ? 'Pick your chat below.' : 'No chats yet: open the bot in Telegram, press Start (or post in the group), then try again.'), !!r.error);
          break;
        }
        case 'tgImport': {
          if (!n || !setups) break;
          const l = setups.notifier.settings.telegram;
          const r = await n.set('telegram', { token: l.token, chatId: l.chatId });
          if (!r.error && r.telegram.configured) {
            // The vault has it now: the plain-text copy in localStorage goes.
            setups.notifier.settings.telegram = { on: false, token: '', chatId: '' };
            setups.notifier.save();
          }
          afterSet('telegram', r);
          break;
        }
        case 'tgSave': {
          if (!n) break;
          const token = val('tgToken');
          const chatId = val('tgChat');
          if (!token && !chatId && ob.status?.telegram.configured) {
            setMsg('telegram', 'Already saved. Paste a new token and chat id to replace them.');
            break;
          }
          afterSet('telegram', await n.set('telegram', { token, chatId }));
          break;
        }
        case 'waSave': {
          if (!n) break;
          const v = waMode === 'cloud' ? { mode: 'cloud', token: val('waToken'), phoneId: val('waPhoneId'), to: val('waTo') } : { mode: 'callmebot', apiKey: val('cmbKey'), to: val('cmbTo') };
          afterSet('whatsapp', await n.set('whatsapp', v));
          break;
        }
        case 'forget': {
          if (!n) break;
          const ch = b.dataset.ch as NotifyChannel;
          if (!confirm(`Disconnect ${ch === 'telegram' ? 'Telegram' : 'WhatsApp'}? The saved credentials are deleted from this PC.`)) break;
          afterSet(ch, await n.set(ch, null));
          break;
        }
        case 'test':
          await test(b.dataset.ch as NotifyChannel);
          break;
        case 'stratAll': {
          const s = st();
          s.strategies.all = (b as HTMLInputElement).checked;
          if (!s.strategies.all && !s.strategies.list.length) s.strategies.list = [...ob.known.keys()];
          save();
          render();
          break;
        }
        case 'feedAll': {
          const s = st();
          s.feeds.all = (b as HTMLInputElement).checked;
          if (!s.feeds.all && !s.feeds.list.length) s.feeds.list = feedSel()?.value ? [feedSel()!.value] : [];
          save();
          render();
          break;
        }
        case 'feedNone':
          st().feeds.list = [];
          save();
          render();
          break;
        case 'enableSel': {
          if (!setups) break;
          let on = 0;
          let refused = 0;
          for (const nm of st().strategies.list) {
            const d = detOf(nm);
            if (!d || setups.engine.enabled.has(d.id)) continue;
            if (setups.engine.setEnabled(d.id, true)) on++;
            else refused++;
          }
          setMsg('strat', `${on} strateg${on === 1 ? 'y' : 'ies'} switched on in the Setup monitor${refused ? ` · ${refused} not switched on (account killer or blocked — do that in the Setup monitor if you really want it)` : ''}.`);
          break;
        }
        case 'wAdd': {
          if (!setups) break;
          const sym = val('wSym');
          const tf = Number(box.querySelector<HTMLSelectElement>('[data-k="wTf"]')?.value) || 900_000;
          const vs = [...box.querySelectorAll<HTMLInputElement>('input[data-wv]:checked')].map((i) => i.dataset.wv!);
          if (!sym || !vs.length) {
            setMsg('watch', 'Tick at least one feed and type a symbol.', true);
            break;
          }
          const have = new Set(setups.watchlist.rows.map((r) => `${r.venue}|${r.symbol.toUpperCase()}|${r.tfMs}`));
          let added = 0;
          for (const v of vs) {
            if (have.has(`${v}|${sym.toUpperCase()}|${tf}`)) continue;
            setups.watchlist.add(v, sym, tf);
            added++;
          }
          // Those feeds must also pass the feed filter.
          const s = st();
          if (!s.feeds.all) {
            s.feeds.list = [...new Set([...s.feeds.list, ...vs])];
            save();
          }
          setMsg('watch', `${added} watchlist row${added === 1 ? '' : 's'} added — the Setup monitor now runs its enabled strategies on ${vs.length} feed${vs.length === 1 ? '' : 's'} for ${sym}.`);
          break;
        }
        case 'wOpen':
          setups?.open('watch');
          break;
        case 'clearLog':
          if (confirm('Clear the send log?')) ob.clearLog();
          render();
          break;
      }
    } finally {
      busy = false;
    }
  });

  box.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement;
    const s = st();
    if (t.name === 'waMode') {
      waMode = t.value === 'callmebot' ? 'callmebot' : 'cloud';
      msg = undefined;
      return render();
    }
    if (t.dataset.on) {
      s.channels[t.dataset.on as NotifyChannel] = t.checked;
      return save();
    }
    if (t.dataset.strat) {
      const set = new Set(s.strategies.list);
      if (t.checked) set.add(t.dataset.strat);
      else set.delete(t.dataset.strat);
      s.strategies.list = [...set];
      save();
      return render();
    }
    if (t.dataset.feed) {
      const set = new Set(s.feeds.list);
      if (t.checked) set.add(t.dataset.feed);
      else set.delete(t.dataset.feed);
      s.feeds.list = [...set];
      save();
      return render();
    }
    if (t.dataset.kind) {
      s.kinds[t.dataset.kind as keyof OutboxSettings['kinds']] = t.checked;
      return save();
    }
    if (t.dataset.ev) {
      s.setupEvents[t.dataset.ev] = t.checked;
      return save();
    }
    switch (t.dataset.k) {
      case 'symbols':
        s.symbols = t.value;
        return save();
      case 'image':
        s.image = t.value as OutboxSettings['image'];
        return save();
      case 'perMinute':
        s.perMinute = Math.max(0, Math.min(60, Math.round(Number(t.value) || 0)));
        return save();
      case 'dedupeSec':
        s.dedupeSec = Math.max(0, Math.min(3600, Math.round(Number(t.value) || 0)));
        return save();
      case 'quietOn':
        s.quiet.on = t.checked;
        return save();
      case 'quietStart':
        s.quiet.start = t.value || s.quiet.start;
        return save();
      case 'quietEnd':
        s.quiet.end = t.value || s.quiet.end;
        return save();
    }
  });
  box.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.q === 'strat') stratQ = t.value;
    else if (t.dataset.q === 'feed') feedQ = t.value;
    else return;
    render();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !box.hidden) box.hidden = true;
  });

  const open = (t: Tab = tab) => {
    tab = t;
    box.hidden = false;
    const wa = ob.status?.whatsapp;
    if (wa?.configured && wa.mode) waMode = wa.mode;
    render();
    void ob.refreshStatus().then(() => {
      const w = ob.status?.whatsapp;
      if (w?.configured && w.mode) waMode = w.mode;
      render();
    });
  };
  group.querySelector('#ntfBtn')!.addEventListener('click', () => {
    if (box.hidden) open();
    else box.hidden = true;
  });
  paintLabel();
  return { open };
}

const CSS = `
.ntf{position:fixed;z-index:9000;top:70px;right:16px;width:min(760px,calc(100vw - 32px));max-height:calc(100vh - 90px);display:flex;flex-direction:column;background:#11151f;color:#e8ecf4;border:1px solid #2a3142;border-radius:10px;box-shadow:0 18px 50px rgba(0,0,0,.55);font:13px system-ui,Segoe UI,sans-serif}
.ntf[hidden]{display:none}
.ntf-head{display:flex;gap:10px;align-items:center;padding:10px 14px;border-bottom:1px solid #232a39;flex-wrap:wrap}
.ntf-head button{background:none;border:0;color:#9aa3b5;font-size:15px;cursor:pointer}
.ntf-tabs{display:flex;gap:2px;padding:6px 10px 0;border-bottom:1px solid #232a39}
.ntf-tabs button{background:none;border:0;border-bottom:2px solid transparent;color:#9aa3b5;padding:6px 12px;cursor:pointer;border-radius:0}
.ntf-tabs button.on{color:#4dd0b5;border-bottom-color:#4dd0b5}
.ntf-body{overflow:auto;padding:12px 14px}
.ntf-card{border:1px solid #232a39;border-radius:8px;padding:10px 12px;margin-bottom:10px;background:#0d1119}
.ntf-card h4{margin:0 0 8px;display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:14px}
.ntf-steps{margin:0 0 8px 18px;padding:0;color:#c4cad6;line-height:1.45}
.ntf-steps code,.ntf-card code{background:#1b2130;padding:0 4px;border-radius:3px}
.ntf-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px;margin-bottom:8px}
.ntf-grid label{display:flex;flex-direction:column;gap:3px;color:#9aa3b5;font-size:12px}
.ntf input,.ntf select{background:#0a0d14;color:#e8ecf4;border:1px solid #2a3142;border-radius:5px;padding:5px 7px;font:inherit}
.ntf input[type=checkbox],.ntf input[type=radio]{padding:0}
.ntf button{background:#1b2130;color:#e8ecf4;border:1px solid #2a3142;border-radius:5px;padding:5px 10px;cursor:pointer;font:inherit}
.ntf button:hover:not(:disabled){border-color:#4dd0b5}
.ntf button:disabled{opacity:.45;cursor:default}
.ntf button.primary{background:#16594d;border-color:#1f7d6c}
.ntf-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0}
.ntf-row input:not([type]),.ntf-row input[type=password]{flex:1;min-width:120px}
.ntf-grid .ntf-row{margin:0}
.ntf-b{font-size:11px;padding:1px 6px;border-radius:9px;background:#1b2130;color:#9aa3b5;font-weight:400}
.ntf-b.ok{background:#123d35;color:#7fe6cf}.ntf-b.off{background:#2a1c1f;color:#ff9b9b}.ntf-b.warn{background:#3a2f12;color:#f2c94c}
.ntf-m{color:#8b93a5;font-size:12px}
.ntf-msg{margin:6px 0 0;color:#7fe6cf}.ntf-msg.bad{color:#ff9b9b}
.ntf-chips{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px}
.ntf-seg{display:flex;flex-direction:column;gap:4px;margin-bottom:8px}
.ntf-sw{display:flex;gap:6px;align-items:center}
.ntf-list{max-height:260px;overflow:auto;border:1px solid #1c2230;border-radius:6px;padding:6px 8px;background:#0a0d14}
.ntf-cols{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:2px 10px;max-height:200px}
.ntf-ck{display:block;padding:2px 0 2px 22px;text-indent:-22px;line-height:1.35}
.ntf-ck input{vertical-align:middle;margin:0 6px 0 0;text-indent:0}
.ntf-ck .ntf-b{text-indent:0;display:inline-block;margin-left:4px}
.ntf-grp{margin-bottom:6px}.ntf-gh{display:flex;gap:6px;align-items:center;margin:4px 0;position:sticky;top:-6px;background:#0a0d14;padding:2px 0}
.ntf-gh button{padding:1px 7px;font-size:11px}
.ntf-q{max-width:200px}
.ntf-inl{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:8px 0}
.ntf-sub{margin:8px 0 4px;color:#9aa3b5}
.ntf-tw{overflow:auto}.ntf-t{width:100%;border-collapse:collapse;font-size:12px}
.ntf-t th,.ntf-t td{border-bottom:1px solid #1c2230;padding:4px 6px;text-align:left;vertical-align:top}
.ntf-t .s-sent{color:#7fe6cf}.ntf-t .s-failed{color:#ff9b9b}.ntf-t .s-held{color:#f2c94c}
@media (max-width:600px){.ntf{right:8px;left:8px;width:auto}}
`;
