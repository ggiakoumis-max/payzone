# Pay Zone (standalone)

Daily crypto trend scanner, Rules v1.1. Runs on GitHub Actions every morning after the 10:00 am Brisbane daily close, with no Mac and no Claude needed.

## What's in here

| Folder | What it does |
|---|---|
| `engine/engine.js` | The Pay Zone rules (same engine as the claude.ai version) |
| `scan/run.js` | Daily runner: coin list, price history, scan, saves results |
| `scan/alert.js` | Builds and sends the Telegram and email alert, including your own trades |
| `scan/backtest.js` | Monthly stress test: every year, nearby settings, tune-then-test (writes `site/data/robust.json`) |
| `site/` | The Pay Zone page. `site/data/` is updated by every scan |
| `.github/workflows/scan.yml` | The schedule: 10:07 am Brisbane, with retries up to 4:31 pm in case GitHub drops a run; publishes the page after each scan |
| `.github/workflows/pages.yml` | Publishes the page whenever files change |
| `.github/workflows/backtest.yml` | Runs the stress test on the 1st of each month, or from the Actions tab |

## Secrets (Settings → Secrets and variables → Actions)

| Name | What | Where to get it |
|---|---|---|
| `CG_KEY` | CoinGecko demo API key | coingecko.com → Developers → free Demo plan |
| `TG_TOKEN` | Telegram bot token | Telegram → @BotFather → /newbot |
| `TG_CHAT` | Your Telegram chat id | message your bot, then see the setup guide |
| `RESEND_KEY` | Email sending key | resend.com → API Keys |
| `EMAIL_TO` | Your email address | the address you signed up to Resend with |
| `MY_TRADES` | Your open trades, for trade alerts | the page → My trades → “Copy for Telegram alerts” |
| `ACCOUNT` | Your account size in USD, e.g. `5000` | your own figure; pick sizes in the alert use it (default 1000) |

Variable (same page, "Variables" tab): `SITE_URL` = the address of your Pay Zone page, https://ggiakoumis-max.github.io/payzone/

Optional variable `PLAN`: leave it unset for the current plan (Bitcoin core is the plan, coin picks are optional at 1% risk, chosen after the 8 Dec 2026 stress test). Set it to `picks` to go back to the original v1.1 plan with picks at 1.5% risk.

The page is served by GitHub Pages (Settings → Pages → Source: GitHub Actions). It is not indexed by search engines; your own trades are saved only in your browser, never in this repository. Use “Download backup” on the page to keep a copy, and “Restore from backup” on a new device.

## Alerts

Every day after the scan you get one Telegram message. On a quiet day (no new buy, no exit, no Bitcoin core switch, nothing to do on your trades) it is a single short line. On action days, Mondays and manual runs you get the full summary. You still get a message every day, so if one doesn't arrive, check the Actions tab.

Your trades and account size are never printed in the public Actions log.

## Run it now

Actions tab → "Pay Zone daily scan" → Run workflow (tick "Scan again" to force a re-run).

## Data sources

Coin list from CoinGecko (falls back to CoinMarketCap). Daily candles from Binance; if Binance blocks the server's region, OKX is used automatically. The Bybit coin list is saved in `site/data/bybit.json` and refreshed whenever Bybit is reachable.

Educational tool only. Not financial advice.
