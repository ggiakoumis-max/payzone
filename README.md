# Pay Zone (standalone)

Daily crypto trend scanner, Rules v1.1. Runs on GitHub Actions every morning after the 10:00 am Brisbane daily close, with no Mac and no Claude needed.

## What's in here

| Folder | What it does |
|---|---|
| `engine/engine.js` | The Pay Zone rules (same engine as the claude.ai version) |
| `scan/run.js` | Daily runner: coin list, price history, scan, saves results |
| `scan/alert.js` | Builds and sends the Telegram and email alert |
| `site/` | The Pay Zone page. `site/data/` is updated by every scan |
| `.github/workflows/scan.yml` | The schedule: 10:07 am Brisbane, retries 11:37 am and 2:07 pm; publishes the page after each scan |
| `.github/workflows/pages.yml` | Publishes the page whenever files change |

## Secrets (Settings → Secrets and variables → Actions)

| Name | What | Where to get it |
|---|---|---|
| `CG_KEY` | CoinGecko demo API key | coingecko.com → Developers → free Demo plan |
| `TG_TOKEN` | Telegram bot token | Telegram → @BotFather → /newbot |
| `TG_CHAT` | Your Telegram chat id | message your bot, then see the setup guide |
| `RESEND_KEY` | Email sending key | resend.com → API Keys |
| `EMAIL_TO` | Your email address | the address you signed up to Resend with |

Variable (same page, "Variables" tab): `SITE_URL` = the address of your Pay Zone page, https://ggiakoumis-max.github.io/payzone/

The page is served by GitHub Pages (Settings → Pages → Source: GitHub Actions). It is not indexed by search engines; your own trades are saved only in your browser, never in this repository.

## Run it now

Actions tab → "Pay Zone daily scan" → Run workflow (tick "Scan again" to force a re-run).

## Data sources

Coin list from CoinGecko (falls back to CoinMarketCap). Daily candles from Binance; if Binance blocks the server's region, OKX is used automatically. The Bybit coin list is saved in `site/data/bybit.json` and refreshed whenever Bybit is reachable.

Educational tool only. Not financial advice.
