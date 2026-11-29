# TradeMax web — deploy on a Hetzner server with Docker Compose

The web version is the desktop app converted to run in a browser: the same screens and tools, the same Petronous SSO
sign-in page, and the desktop's own main-process code running on the server. Two things are different on purpose:

* **No auto-trading and no live orders.** Live trading cannot be armed, the Report's ⚡ Auto-trade tab is not there,
  and the server refuses broker order requests. Charts, indicators, scanners, backtests, the Report and paper trading work.
* **Alerts run 24/7 on the server.** A headless copy of the app runs on the server with your workspace — drawing alerts,
  IDE / script alerts, the Setup monitor, indicator and strategy alerts, and your Notifications rules. It sends to
  Telegram, e-mail and WhatsApp with the chart image and trade plan, whether or not a browser is open. While it runs,
  open browser tabs leave the automatic alerts to it, so nothing is sent twice. Manual sends from a tab still go.

Result: `https://trademax.petronous.com` → Caddy (HTTPS, Let's Encrypt) → TradeMax server (port 8080 inside Docker).

---

## 1. Server

* Hetzner Cloud **CX32** or larger (4 vCPU / 8 GB) is comfortable. CX22 (2 vCPU / 4 GB) works for one user with a few
  charts. The alert engine is a Chromium instance and uses about 0.5–1.5 GB.
* Ubuntu 24.04 or Debian 12. Open ports **22, 80, 443** (Hetzner Firewall: TCP 80, TCP 443, UDP 443).
* Install Docker:

```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER   # log out and in again
```

## 2. DNS

At your DNS provider for `petronous.com`, add:

| Type | Name       | Value                        | TTL |
|------|------------|------------------------------|-----|
| A    | `trademax` | the server's public IPv4     | 300 |
| AAAA | `trademax` | the server's IPv6 (optional) | 300 |

Check it before starting (Let's Encrypt needs it): `dig +short trademax.petronous.com` shows the server's IP.

## 3. Petronous SSO (Keycloak) — one-time change, needs a Keycloak admin

The web version signs in exactly like the desktop app (realm `petronous`, client `petro-ai-workforce`, role
`petro-ai-workforce-user`, PKCE). Only the return address differs: the desktop returns to `http://127.0.0.1:53682/callback`,
the web version to its own address. Keycloak currently **refuses** the web address (checked: it answers
"Invalid parameter: redirect_uri"), so add it once:

1. `https://sso.petronous.com/admin` → realm **petronous** → **Clients** → **petro-ai-workforce** → **Settings**.
2. **Valid redirect URIs**: add `https://trademax.petronous.com/auth/callback` (keep the existing desktop entry).
3. **Valid post logout redirect URIs**: add `https://trademax.petronous.com/login`.
4. Save. Users still need the `petro-ai-workforce-user` role, as for the desktop.

(Prefer a separate client for the web? Create one with the same role and set `TRADEMAX_SSO_CLIENT_ID`, plus
`TRADEMAX_SSO_CLIENT_SECRET` if it is confidential, in `.env`.)

## 4. Get the code onto the server

```bash
git clone <your TradeMax repository> trademax && cd trademax/orderflow-platform
# or copy the orderflow-platform folder with scp / rsync
cp .env.example .env
nano .env          # set ACME_EMAIL (TRADEMAX_DOMAIN is already trademax.petronous.com)
chmod 600 .env
```

Optional but recommended: set `TRADEMAX_SECRET_KEY` (`openssl rand -hex 32`) and keep a copy in your password manager.
It encrypts the stored Telegram / SMTP / WhatsApp / AI keys. If empty, a key is generated in the data volume.

## 5. Start

```bash
docker compose up -d --build
docker compose ps          # trademax: healthy, caddy: running
docker compose logs -f     # "TradeMax web server on http://0.0.0.0:8080 …" and "[alert-engine] running"
```

The first build takes a few minutes (it downloads Chromium). Caddy gets the certificate on the first request.

`openbb` is the OpenBB Platform data sidecar (internal only, no public port): stock / ETF / S&P 500 / Nasdaq-100
options chains from yfinance for Tools → Options levels (IV walls, gamma and open-interest walls). It needs about a
minute to start; until it answers (or if you remove the service) those levels fall back to realised volatility. The
economic calendar's actual values come from Nasdaq directly and do not need it.
Open `https://trademax.petronous.com`, click **Sign in with Petronous SSO**, and you are in the app.

## 6. Notifications — in the app, as in the desktop

**Tools → Notifications → Connect.** Credentials are stored encrypted on the server and never shown again.

**Telegram**
1. In Telegram, open **@BotFather** → `/newbot` → name and username → copy the **bot token**.
2. Send any message to your new bot (or add it to a group or channel).
3. In TradeMax: paste the token → **Find my chat id** → pick the chat → **Save** → **Send test**.

**E-mail (SMTP)**, e.g. Gmail:
1. Turn on 2-Step Verification for the Google account, then create an **App password**
   (Google Account → Security → App passwords). Copy the 16-character password.
2. In TradeMax: host `smtp.gmail.com`, port `587` (or `465`), user = your Gmail address, password = the app password,
   to = where alerts should go → **Save** → **Send test**.
   Outlook / Microsoft 365: `smtp.office365.com`, port 587, with an app password if MFA is on.
   Hetzner blocks outgoing ports 25 and 465 on new accounts by default: use **587**, or ask Hetzner support to unblock.

**WhatsApp**: two options, as in the desktop app.
* **WhatsApp Cloud API** (official, sends the chart image and plan). At developers.facebook.com create an app →
  add **WhatsApp** → note the **Phone number ID**, create a **permanent access token** (a System user in Business
  Settings with the `whatsapp_business_messaging` permission), and add your number as a recipient. In TradeMax: token,
  phone number ID, your number in international format → **Save** → **Send test**. Meta only delivers free-form messages
  within 24 h of your last message to the business number, so message it once a day, or use a template.
* **CallMeBot** (free, text only): follow callmebot.com's WhatsApp activation from your phone, then enter the API key
  and your number.

Then set **Monitor / Rules** (which alerts, strategies, feeds, quiet hours, image) exactly as in the desktop app.
The server picks up workspace changes about a minute after you stop editing.

**Scan every market, 24/7:** Tools → Notifications → Monitor → **Strategy scanners** lists the strategy scanners
(POI·CISD, ICC, CRT·IRL, CRT·Loc, AMD Fractal, BOE, Sniper 50%, Sweeps & IFVGs, Engulfing Bar, Spike Sniper). For each:
tick the feeds to scan, pick **All markets**, set Auto to **Continuous** (or every N minutes) and the alert filter
(e.g. POI·CISD → *CISD formed*), and tick the same strategy under *Strategies to notify*. The server's alert engine
runs them around the clock; an alert goes out when a market reaches the stage you chose, and the same alert is never
sent twice (the server remembers sent alerts for 12 hours, also across restarts). Very large feeds on Continuous
(hundreds of markets) can hit the exchange's rate limits — prefer Top 150 or 1–5 min there.

## 7. Check the alert engine

* `https://trademax.petronous.com/healthz` → `{"ok":true,"alertEngine":"running"}` (no sign-in needed).
* Signed in: `/api/status` (engine state, restarts) and `/api/sendlog` (every Telegram / e-mail / WhatsApp send with
  result, attempts, and whether the engine or a browser sent it).
* `docker compose logs trademax | grep alert-engine`.

The engine restarts by itself after a crash (back-off 5 s → 10 min). It reloads when you change the workspace and
starts fresh once a day. `restart: unless-stopped` brings everything back after a server reboot.

## 8. Updates, backups, stop

```bash
git pull && docker compose up -d --build                    # update
docker run --rm -v orderflow-platform_trademax-data:/data -v $PWD:/b alpine tar czf /b/trademax-data.tgz -C /data .   # backup
docker compose down                                          # stop (data stays in the volume)
```

The volume `trademax-data` holds the workspace (`state.json`), encrypted credentials (`userData/`), SSO sessions,
recordings, archives, the send log and `.secret-key`. Back it up: without the key, stored credentials cannot be read.

## What the web version leaves out (desktop only)

* Live trading, auto-trading, TradingView trade signals, the MT5 / NT8 / ATAS bridge installers, the MT5 listener and
  the local DTC server. These either need your PC or place orders.
* The built-in web browser window: links open in a new browser tab. Chart windows and the Journal also open as tabs.
* Windows-only settings: Secure DNS has no effect on the server, and "Reveal recordings folder" is not available
  (recordings are kept on the server).

## Local test (developers)

```bash
npm run build:web && npm run build:server
TRADEMAX_SSO=off HOST=127.0.0.1 PORT=8090 CHROMIUM_PATH="<path to chrome>" node dist-server/main.mjs
```

`TRADEMAX_SSO=off` works like the desktop's development switch. The server refuses it unless it listens on 127.0.0.1.
