/**
 * File → Account: the signed-in Petronous SSO user and Sign out (desktop app only). Signing out ends the Keycloak
 * session, forgets the stored token and returns to the login page (electron/sso.cjs + main.cjs).
 */
interface SsoUser {
  username: string;
  name?: string;
  email?: string;
  roles: string[];
}
interface SsoApi {
  user(): Promise<SsoUser | null>;
  signOut(): Promise<boolean>;
}

export function mountSsoAccount(): void {
  const api = (window as unknown as { trademaxDesktop?: { sso?: SsoApi } }).trademaxDesktop?.sso;
  const pane = document.querySelector<HTMLElement>('[data-rpane="file"]');
  if (!api || !pane) return;
  const group = document.createElement('div');
  group.className = 'rgroup';
  group.innerHTML =
    `<div class="rrow"><div class="ssoWho" style="display:flex;flex-direction:column;justify-content:center;max-width:180px;padding:0 6px;font-size:12px;line-height:1.3"></div>` +
    `<button class="rbig" id="ssoSignOut" title="Sign out of Petronous SSO"><span>🔒</span>Sign out</button></div>` +
    `<div class="rcap">Account</div>`;
  pane.append(group);
  const who = group.querySelector<HTMLElement>('.ssoWho')!;
  void api.user().then((u) => {
    if (!u) {
      who.textContent = 'Not signed in';
      return;
    }
    const name = document.createElement('b');
    name.textContent = u.name || u.username;
    const sub = document.createElement('span');
    sub.style.cssText = 'color:var(--muted);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
    sub.textContent = u.email || u.username;
    who.append(name, sub);
  });
  group.querySelector('#ssoSignOut')!.addEventListener('click', () => {
    if (confirm('Sign out of TradeMax?')) void api.signOut();
  });
}
