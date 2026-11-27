// Prop-firm rule pages for the Report's prop-firm checker (src/report/propRules.ts): the renderer asks for a firm's
// official rules page to see whether its numbers changed since the dataset was verified. Firm sites send no CORS
// headers, so the request is made here. Only GET, only https, only the firms' own domains (and their subdomains, e.g.
// help.<firm>), no cookies or credentials; redirects are followed only inside those domains. Returns the page as plain
// text (scripts, styles and tags removed). Keep the domain list in sync with src/report/propFirms.json.
const { net } = require('electron');

const DOMAINS = [
  'ftmo.com',
  'fundednext.com',
  'the5ers.com',
  'fundingpips.com',
  'e8markets.com',
  'alphacapitalgroup.uk',
  'goatfundedtrader.com',
  'blueguardian.com',
  'maventrading.com',
  'fxify.com',
  'fundedtradingplus.com',
  'topstep.com',
  'apextraderfunding.com',
  'takeprofittrader.com',
  'myfundedfutures.com',
  'vestmarkets.com',
  'breakoutprop.com',
  'lucidtrading.com',
];
// Shared help-centre hosts: only the firm's own path on them.
const SHARED = [['intercom.help', '/breakoutprop/'], ['intercom.help', '/lucid-trading/']];
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TEXT = 400_000;

function allowed(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
    const h = u.hostname.toLowerCase();
    return DOMAINS.some((d) => h === d || h.endsWith(`.${d}`)) || SHARED.some(([host, path]) => h === host && u.pathname.startsWith(path));
  } catch {
    return false;
  }
}

function toText(html) {
  return String(html)
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6]|td|th)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n) & 0xffff))
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/\n\s*/g, '\n')
    .trim()
    .slice(0, MAX_TEXT);
}

async function getText(url) {
  let cur = String(url);
  for (let hop = 0; hop < 4; hop++) {
    if (!allowed(cur)) throw new Error('host not allowed');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20_000);
    try {
      const r = await net.fetch(cur, { method: 'GET', redirect: 'manual', signal: ctl.signal, credentials: 'omit', cache: 'no-store', headers: { Accept: 'text/html,application/xhtml+xml' } });
      if (r.status >= 300 && r.status < 400) {
        const loc = r.headers.get('location');
        if (!loc) throw new Error('redirect without location');
        cur = new URL(loc, cur).toString();
        continue;
      }
      const body = await r.text();
      if (body.length > MAX_BYTES) throw new Error('response too large');
      return { status: r.status, url: cur, text: toText(body) };
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('too many redirects');
}

function registerPropRules(ipcMain) {
  ipcMain.handle('prop-rules-get', (_e, url) => getText(url));
}

module.exports = { registerPropRules, allowed, toText, DOMAINS };
