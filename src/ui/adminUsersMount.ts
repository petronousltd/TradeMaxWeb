/**
 * Tools → Admin → Users (web, admins only): add, edit and remove users; set role, access and rights.
 * Talks to the server's /api/admin/users (server/main.ts); every change applies at once (the server signs out
 * accounts that lose access and enforces rights on its side).
 */

type RightKey = 'alerts' | 'notify' | 'ai' | 'premiumFeeds' | 'reports' | 'trading';
/** A user's own Alpaca trading account as the server shows it (server/userBroker.ts): never a secret. */
interface BrokerView {
  environment: 'paper' | 'live';
  liveEnabled: boolean;
  paper: { set: boolean; hint?: string };
  live: { set: boolean; hint?: string };
}
interface Row {
  id: string;
  listed: boolean;
  inSettings: boolean;
  primary: boolean;
  role: 'admin' | 'member';
  roleFromSettings: boolean;
  enabled: boolean;
  rights: Record<RightKey, boolean>;
  note: string;
  workspace: { name: string; createdAt: string } | null;
  lastSeen: number | null;
  online: number;
}
interface ListReply {
  users: Row[];
  rights: Record<RightKey, string>;
  me: string;
}

const RIGHT_ICON: Record<RightKey, [string, string]> = {
  alerts: ['🔔', 'Alerts'],
  notify: ['✉', 'Notify'],
  ai: ['✨', 'AI'],
  premiumFeeds: ['🔑', 'Feeds'],
  reports: ['📄', 'Reports'],
  trading: ['📈', 'Trading'],
};
const RIGHT_KEYS = Object.keys(RIGHT_ICON) as RightKey[];

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

/** "now", "5 min ago", "3 h ago", "2 d ago" (exported for tests). */
export function ago(ts: number | null, now = Date.now()): string {
  if (!ts) return '—';
  const s = Math.max(0, (now - ts) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

const CSS = `
.au{display:flex;flex-direction:column;gap:10px;padding:12px;font-size:12px;height:100%;box-sizing:border-box;overflow:auto}
.au-top{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.au-top h4{margin:0;font-size:14px;flex:1;min-width:120px}
.au-top h4 small{font-weight:400;color:var(--muted);margin-left:6px}
.au-top input{width:180px}
.au-add{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:10px;border-radius:10px;background:rgba(255,255,255,.035);border:1px solid rgba(255,255,255,.07)}
.au-add input[name=id]{flex:1;min-width:200px}
.au-msg{min-height:16px;font-size:11.5px;color:var(--muted)}
.au-msg.bad{color:#ff7a8a}.au-msg.ok{color:#3ee0a8}
.au table{width:100%;border-collapse:separate;border-spacing:0 4px}
.au th{font-size:10px;font-weight:700;letter-spacing:.8px;text-transform:uppercase;color:var(--muted);text-align:left;padding:0 8px}
.au td{padding:7px 8px;background:rgba(255,255,255,.035);border-top:1px solid rgba(255,255,255,.06);border-bottom:1px solid rgba(0,0,0,.35);vertical-align:middle}
.au td:first-child{border-radius:9px 0 0 9px}.au td:last-child{border-radius:0 9px 9px 0;text-align:right;white-space:nowrap}
.au tr.off td{opacity:.55}
.au-id{font-weight:700;color:var(--text)}
.au-b{display:inline-block;margin-left:5px;padding:1px 6px;border-radius:999px;font-size:9.5px;font-weight:700;letter-spacing:.4px;vertical-align:1px;background:rgba(255,255,255,.08);color:var(--muted)}
.au-b.on{background:rgba(43,217,159,.15);color:#3ee0a8}.au-b.own{background:rgba(245,179,1,.16);color:#f5b301}
.au-sub{display:block;font-size:10.5px;color:var(--muted);margin-top:2px}
.au-sw{position:relative;display:inline-block;width:34px;height:18px;cursor:pointer}
.au-sw input{opacity:0;width:0;height:0;position:absolute}
.au-sw i{position:absolute;inset:0;border-radius:999px;background:rgba(0,0,0,.45);box-shadow:inset 0 1px 3px rgba(0,0,0,.6);transition:background .15s}
.au-sw i::after{content:'';position:absolute;left:2px;top:2px;width:14px;height:14px;border-radius:50%;background:linear-gradient(180deg,#fff,#cfd5e0);box-shadow:0 1px 3px rgba(0,0,0,.5);transition:transform .15s}
.au-sw input:checked+i{background:linear-gradient(180deg,#3ee0a8,#17a879)}
.au-sw input:checked+i::after{transform:translateX(16px)}
.au-sw input:disabled+i{opacity:.45;cursor:not-allowed}
.au-r{display:flex;gap:4px;flex-wrap:wrap}
.au-r button{padding:2px 7px;font-size:11px;border-radius:999px;opacity:.45}
.au-r button.on{opacity:1;border-color:rgba(245,179,1,.55);background:linear-gradient(180deg,rgba(245,179,1,.22),rgba(245,179,1,.08))}
.au-r button:disabled{cursor:not-allowed}
.au-empty{padding:18px;text-align:center;color:var(--muted)}
.au-help{font-size:11px;color:var(--muted);line-height:1.5}
.au-bk{border:1px solid rgba(245,179,1,.35);border-radius:10px;padding:10px;margin:8px 0;background:rgba(245,179,1,.04)}
.au-bk h5{margin:0 0 6px;font-size:12px}
.au-bk .row{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin:5px 0}
.au-bk input[type=text],.au-bk input[type=password]{min-width:170px;flex:1}
.au-bk .live{color:#ff6b6b;font-weight:700}.au-bk .paper{color:#3ee0a8;font-weight:700}
.au-bk small{color:var(--muted)}
`;

export function mountAdminUsers(): void {
  // Web only, admins only (src/web/bootstrap.ts sets the role before the app loads).
  if (document.documentElement.dataset.tmRole !== 'admin' || !(window as { trademaxWeb?: unknown }).trademaxWeb) return;
  const tools = document.querySelector<HTMLElement>('[data-rpane="toolsR"]');
  if (!tools || document.getElementById('admUsersBtn')) return;
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.append(st);

  const g = document.createElement('div');
  g.className = 'rgroup';
  g.innerHTML = '<div class="rrow"><button class="rbig" id="admUsersBtn" title="Add, edit and remove users; set their role, access and rights"><span>👥</span>Users</button></div><div class="rcap">Admin</div>';
  tools.prepend(g);

  let data: ListReply | undefined;
  let query = '';
  let msg: { text: string; kind: '' | 'ok' | 'bad' } = { text: '', kind: '' };
  const bodies = new Set<HTMLElement>();
  /** The user whose Alpaca keys are being set up (the 30 s refresh pauses while this is open). */
  let bk: { id: string; view?: BrokerView; busy?: boolean } | undefined;
  const bkCall = async (id: string, body?: unknown): Promise<BrokerView> => {
    const r = await fetch(`./api/admin/users/${encodeURIComponent(id)}/broker`, {
      method: body === undefined ? 'GET' : 'PUT',
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'X-TradeMax': '1' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const j = (await r.json().catch(() => ({}))) as { account?: BrokerView; error?: string };
    if (!r.ok || !j.account) throw new Error(j.error || `HTTP ${r.status}`);
    return j.account;
  };
  const bkDo = async (body: unknown | undefined, done: string) => {
    if (!bk) return;
    const id = bk.id;
    try {
      const v = await bkCall(id, body);
      if (bk?.id === id) bk.view = v;
      msg = { text: done ? `${id}: ${done}` : '', kind: done ? 'ok' : '' };
    } catch (e) {
      msg = { text: `${id}: ${(e as Error).message}`, kind: 'bad' };
    }
    render();
  };
  const slotHtml = (env: 'paper' | 'live', v: BrokerView) => {
    const s = v[env];
    const name = env === 'paper' ? '<span class="paper">PAPER</span> (fake money, key id starts with PK)' : '<span class="live">REAL MONEY</span> (live account, key id starts with AK)';
    return `<div class="row"><b>${name}</b> <small>${s.set ? `saved ${esc(s.hint ?? '')}` : 'not set'}</small></div>
<div class="row"><input type="text" data-bk="${env}-id" placeholder="API key id" autocomplete="off" spellcheck="false"><input type="password" data-bk="${env}-secret" placeholder="Secret key" autocomplete="new-password"><button data-a="bk-save" data-env="${env}">Save ${env === 'paper' ? 'paper' : 'real-money'} keys</button>${s.set ? `<button data-a="bk-clear" data-env="${env}">Remove</button>` : ''}</div>`;
  };
  const brokerHtml = (): string => {
    if (!bk) return '';
    const v = bk.view;
    if (!v) return `<div class="au-bk tm-busy">Loading ${esc(bk.id)}'s Alpaca account…</div>`;
    return `<div class="au-bk"><h5>🔑 Alpaca trading keys for ${esc(bk.id)} <button data-a="bk-close" style="float:right">Close</button></h5>
<small>Only this user's pages can trade with these keys (never shared). Secrets are encrypted on the server and cannot be read back here. The user can also change them in Trade → Your Alpaca account.</small>
${slotHtml('paper', v)}${slotHtml('live', v)}
<div class="row">Active account: <select data-bk="active"><option value="paper"${v.environment === 'paper' ? ' selected' : ''}>Paper</option><option value="live"${v.environment === 'live' ? ' selected' : ''}${v.live.set && v.liveEnabled ? '' : ' disabled'}>Real money</option></select>
<label><input type="checkbox" data-bk="liveEnabled"${v.liveEnabled ? ' checked' : ''}${v.live.set ? '' : ' disabled'}> Allow real-money orders</label> <small>${v.environment === 'live' ? '<span class="live">REAL MONEY is active</span>' : '<span class="paper">paper is active</span>'}</small></div></div>`;
  };

  const call = async (method: string, path: string, body?: unknown): Promise<ListReply & { error?: string; note?: string }> => {
    const r = await fetch(`./api/admin/users${path}`, {
      method,
      credentials: 'same-origin',
      headers: method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-TradeMax': '1' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const j = (await r.json().catch(() => ({}))) as ListReply & { error?: string; note?: string };
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  };
  const load = async () => {
    try {
      const j = await call('GET', '');
      data = { users: j.users, rights: j.rights, me: j.me };
    } catch (e) {
      msg = { text: (e as Error).message, kind: 'bad' };
    }
    render();
  };
  const change = async (method: string, path: string, body: unknown, done: string) => {
    try {
      const j = await call(method, path, body);
      if (data) data.users = j.users;
      msg = { text: j.note ?? done, kind: j.note ? '' : 'ok' };
    } catch (e) {
      msg = { text: (e as Error).message, kind: 'bad' };
    }
    render();
  };

  const rowHtml = (u: Row, me: string): string => {
    const locked = u.primary || u.id === me;
    const fixedRole = u.roleFromSettings;
    const badges = [u.id === me ? '<span class="au-b own">You</span>' : '', u.primary ? '<span class="au-b own">Owner</span>' : '', u.online ? `<span class="au-b on">● ${u.online} online</span>` : '', u.inSettings && !u.listed ? '<span class="au-b" title="Listed in the server settings (.env)">.env</span>' : ''].join('');
    const rights = RIGHT_KEYS.map((k) => {
      const [ic, label] = RIGHT_ICON[k];
      const on = u.rights[k];
      const title = `${data?.rights[k] ?? label}: ${on ? 'allowed' : 'blocked'}${u.role === 'admin' ? ' (admins have every right)' : ''}`;
      return `<button data-right="${k}" class="${on ? 'on' : ''}" title="${esc(title)}"${u.role === 'admin' ? ' disabled' : ''}>${ic} ${label}</button>`;
    }).join('');
    return `<tr data-id="${esc(u.id)}" class="${u.enabled ? '' : 'off'}">
<td><span class="au-id">${esc(u.id)}</span>${badges}<span class="au-sub">${u.workspace ? `🗂 ${esc(u.workspace.name)}` : 'No workspace yet'}${u.note ? ` · ${esc(u.note)}` : ''}</span></td>
<td><select data-k="role"${fixedRole || locked ? ' disabled' : ''} title="${fixedRole ? 'Set in the server settings (.env)' : 'Admins manage feeds, keys, channels and users'}"><option value="member"${u.role === 'member' ? ' selected' : ''}>Member</option><option value="admin"${u.role === 'admin' ? ' selected' : ''}>Admin</option></select></td>
<td><label class="au-sw" title="${u.enabled ? 'Can sign in' : 'Blocked'}"><input type="checkbox" data-k="enabled"${u.enabled ? ' checked' : ''}${locked ? ' disabled' : ''}><i></i></label></td>
<td><div class="au-r">${rights}</div></td>
<td>${ago(u.lastSeen)}</td>
<td>${!u.workspace && !u.primary ? '<button data-a="mkws" title="Create this user\'s workspace now (starts from the admin\'s setup)">🗂 Create workspace</button> ' : ''}<button data-a="broker" title="Set up this user's own Alpaca trading keys (paper / real money)">🔑 Alpaca</button> <button data-a="note" title="Edit note">✎</button> <button data-a="remove"${locked ? ' disabled' : ''} title="Remove this user">Remove</button></td></tr>`;
  };

  const render = () => {
    for (const body of bodies) {
      // Keep what is being typed in the Add box across refreshes.
      const addIn = body.querySelector<HTMLInputElement>('input[name=id]');
      const keep = addIn?.value ?? '';
      const keepWs = body.querySelector<HTMLInputElement>('input[name=ws]')?.value ?? '';
      const hadFocus = !!addIn && document.activeElement === addIn;
      const users = (data?.users ?? []).filter((u) => !query || u.id.includes(query) || (u.workspace?.name ?? '').toLowerCase().includes(query));
      const n = data?.users.length ?? 0;
      body.innerHTML = `<div class="au">
<div class="au-top"><h4>Users<small>${n} total · ${data?.users.filter((u) => u.online).length ?? 0} online</small></h4><input type="search" data-k="q" placeholder="Search" value="${esc(query)}"><button data-a="refresh" title="Reload">⟳</button></div>
<form class="au-add" data-a="add"><input name="id" placeholder="Keycloak username or e-mail" autocomplete="off" spellcheck="false"><input name="ws" placeholder="Workspace name (optional)" maxlength="60" autocomplete="off" title="Create their workspace now, so they go straight into the app on first sign-in. Leave empty to let them name it themselves."><select name="role"><option value="member">Member</option><option value="admin">Admin</option></select><button class="primary" type="submit">Add user</button></form>
<div class="au-msg ${msg.kind}" role="status">${esc(msg.text)}</div>
${brokerHtml()}
${
  !data
    ? '<div class="au-empty tm-busy">Loading users…</div>'
    : users.length
      ? `<table><thead><tr><th>User</th><th>Role</th><th>Access</th><th>Rights</th><th>Last seen</th><th></th></tr></thead><tbody>${users.map((u) => rowHtml(u, data!.me)).join('')}</tbody></table>`
      : '<div class="au-empty">No users match.</div>'
}
<div class="au-help">Changes apply at once. Blocked users are signed out. Rights are enforced by the server.</div></div>`;
      const nextIn = body.querySelector<HTMLInputElement>('input[name=id]');
      if (nextIn && keep) nextIn.value = keep;
      const nextWs = body.querySelector<HTMLInputElement>('input[name=ws]');
      if (nextWs && keepWs) nextWs.value = keepWs;
      if (nextIn && hadFocus) nextIn.focus();
    }
  };

  const rowOf = (el: Element) => {
    const id = el.closest<HTMLElement>('tr[data-id]')?.dataset.id;
    return id ? data?.users.find((u) => u.id === id) : undefined;
  };
  const onClick = (e: Event) => {
    const t = e.target as HTMLElement;
    const a = t.closest<HTMLElement>('[data-a],[data-right]');
    if (!a || a.tagName === 'FORM') return;
    if (a.dataset.a === 'refresh') return void load();
    if (a.dataset.a === 'bk-close') {
      bk = undefined;
      return void render();
    }
    if ((a.dataset.a === 'bk-save' || a.dataset.a === 'bk-clear') && bk) {
      const env = a.dataset.env === 'live' ? 'live' : 'paper';
      if (a.dataset.a === 'bk-clear') {
        if (!confirm(`Remove ${bk.id}'s ${env === 'live' ? 'REAL-MONEY' : 'paper'} Alpaca keys?`)) return;
        return void bkDo({ [env]: null }, `${env} keys removed.`);
      }
      const box = a.closest('.au-bk');
      const keyId = box?.querySelector<HTMLInputElement>(`[data-bk="${env}-id"]`)?.value.trim() ?? '';
      const secretKey = box?.querySelector<HTMLInputElement>(`[data-bk="${env}-secret"]`)?.value.trim() ?? '';
      if (!keyId || !secretKey) return void ((msg = { text: 'Enter both the API key id and the secret key.', kind: 'bad' }), render());
      return void bkDo({ [env]: { keyId, secretKey } }, `${env === 'live' ? 'real-money' : 'paper'} keys saved.`);
    }
    const u = rowOf(a);
    if (!u) return;
    if (a.dataset.right) {
      const k = a.dataset.right as RightKey;
      return void change('PUT', `/${encodeURIComponent(u.id)}`, { rights: { [k]: !u.rights[k] } }, `${u.id}: ${RIGHT_ICON[k][1]} ${u.rights[k] ? 'blocked' : 'allowed'}.`);
    }
    if (a.dataset.a === 'broker') {
      bk = { id: u.id };
      render();
      return void bkDo(undefined, '');
    }
    if (a.dataset.a === 'mkws') {
      return void askText(`Workspace name for ${u.id}`, u.id.split('@')[0], { okLabel: 'Create', placeholder: '2–60 characters' }).then((name) => {
        if (name !== null && name.trim()) void change('POST', `/${encodeURIComponent(u.id)}/workspace`, { name: name.trim() }, `Workspace "${name.trim()}" created for ${u.id}. They go straight into the app on sign-in.`);
      });
    }
    if (a.dataset.a === 'note') {
      return void askText(`Note for ${u.id}`, u.note, { okLabel: 'Save', placeholder: 'Visible to admins only' }).then((note) => {
        if (note !== null) void change('PUT', `/${encodeURIComponent(u.id)}`, { note }, 'Note saved.');
      });
    }
    if (a.dataset.a === 'remove') {
      if (!confirm(`Remove ${u.id}? They can no longer sign in.`)) return;
      const wipe = !!u.workspace && confirm(`Also delete ${u.id}'s workspace (their settings, alerts, journal)? This cannot be undone.\n\nOK = delete it · Cancel = keep it`);
      void change('DELETE', `/${encodeURIComponent(u.id)}${wipe ? '?wipe=1' : ''}`, undefined, `${u.id} removed${wipe ? ' with their workspace' : ''}.`);
    }
  };
  const onChange = (e: Event) => {
    const t = e.target as HTMLInputElement | HTMLSelectElement;
    if (t.dataset.k === 'q') return;
    if (bk && t.dataset.bk === 'active') return void bkDo({ active: t.value }, `active account is now ${t.value === 'live' ? 'REAL MONEY' : 'paper'}.`);
    if (bk && t.dataset.bk === 'liveEnabled') {
      const on = (t as HTMLInputElement).checked;
      if (!on) return void bkDo({ liveEnabled: false, active: 'paper' }, 'real-money orders turned off (back to paper).');
      const typed = prompt(`Allow REAL-MONEY Alpaca orders for ${bk.id}?\n\nOrders on the live account move real money. Type REAL MONEY to confirm.`);
      if (typed !== 'REAL MONEY') return void ((t as HTMLInputElement).checked = false);
      return void bkDo({ liveEnabled: true, confirm: 'REAL MONEY' }, 'real-money orders allowed (still off until the active account is Real money and LIVE is armed).');
    }
    const u = rowOf(t);
    if (!u) return;
    if (t.dataset.k === 'role') void change('PUT', `/${encodeURIComponent(u.id)}`, { role: t.value }, `${u.id} is now ${t.value === 'admin' ? 'an admin' : 'a member'}.`);
    if (t.dataset.k === 'enabled') void change('PUT', `/${encodeURIComponent(u.id)}`, { enabled: (t as HTMLInputElement).checked }, `${u.id} ${(t as HTMLInputElement).checked ? 'can sign in' : 'is blocked and signed out'}.`);
  };
  const onInput = (e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.k !== 'q') return;
    query = t.value.trim().toLowerCase();
    const pos = t.selectionStart;
    render();
    for (const b of bodies) {
      const q = b.querySelector<HTMLInputElement>('[data-k="q"]');
      if (q) (q.focus(), q.setSelectionRange(pos, pos));
    }
  };
  const onSubmit = (e: Event) => {
    const f = e.target as HTMLFormElement;
    if (f.dataset.a !== 'add') return;
    e.preventDefault();
    const fd = new FormData(f);
    const id = String(fd.get('id') ?? '').trim();
    if (!id) return;
    const ws = String(fd.get('ws') ?? '').trim();
    void change('POST', '', { id, role: fd.get('role'), ...(ws ? { workspace: ws } : {}) }, ws ? `${id} added with the workspace "${ws}". They can sign in now.` : `${id} added. They can sign in now (they name their workspace on first visit).`);
  };

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'admin-users',
        title: '👥 Users',
        build: (body: HTMLElement) => {
          bodies.add(body);
          // Open wide enough for the table (the user can still resize or move it).
          const win = body.closest<HTMLElement>('.mini-win');
          if (win && win.offsetWidth < 820) win.style.width = `${Math.min(860, innerWidth - 40)}px`;
          if (win && win.offsetHeight < 420) win.style.height = `${Math.min(480, innerHeight - 80)}px`;
          body.addEventListener('click', onClick);
          body.addEventListener('change', onChange);
          body.addEventListener('input', onInput);
          body.addEventListener('submit', onSubmit);
          render();
          void load();
          const timer = setInterval(() => !bk && void load(), 30_000);
          return () => {
            clearInterval(timer);
            bodies.delete(body);
            body.removeEventListener('click', onClick);
            body.removeEventListener('change', onChange);
            body.removeEventListener('input', onInput);
            body.removeEventListener('submit', onSubmit);
          };
        },
      },
    }),
  );
  g.querySelector('#admUsersBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'admin-users' } })));
}
import { askText } from './askText';
