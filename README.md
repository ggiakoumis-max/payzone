# Pay Zone

Daily crypto trend scanner. Runs on GitHub Actions every morning after the 10:00 am Brisbane daily close, sends a Telegram message, and publishes the page at https://ggiakoumis-max.github.io/payzone/. No Mac and no Claude needed.

**The plan (since 8 Dec 2026):** the Bitcoin core. Hold Bitcoin while it closes above its 150-day average, USDT in Bybit Earn below it. Coin picks are optional (1% risk), because the stress test found they made less than the core alone since 2022. Rules v1.1, unchanged since 4 Oct 2026.

## How the code is laid out

| Path | What it does |
|---|---|
| `engine/rules.js` | **The one copy of the trading rules**: settings, indicators, and the buy/sell walk through a coin's history |
| `engine/scan.js` | The daily scan: picks, stops, Bitcoin core, past-signal odds and the live record (uses `rules.js`) |
| `scan/sources.js` | Where the data comes from: CoinGecko / CoinMarketCap list, Binance (or OKX) candles, Bybit coin list |
| `scan/run.js` | The daily runner: runs the scan, saves `site/data/`, sends the alert |
| `scan/alert.js` | Builds the Telegram / email message, including your own trades |
| `scan/backtest.js` | The monthly stress test (uses `rules.js`): every year, nearby settings, tune-then-test |
| `site/index.html` | The page layout |
| `site/payzone.css` | The page's styles |
| `site/app.js` | The page's code (the same code runs on the claude.ai copy) |
| `site/data-github.js` | GitHub page only: reads `site/data/` and keeps your trades in this browser |
| `site/data/` | Written by the scans: `scan.json`, `history.json`, `robust.json` (stress test), `bybit.json`; `strategy.json` is the Oct 2026 backtest table |
| `dev/test.js` | Automatic tests (no internet). `node dev/test.js` |
| `dev/fake.js` | A made-up market for the tests |
| `dev/build-claude.js` | Builds the claude.ai copy of the page from the same parts |
| `dev/golden.json` | Reference results the tests compare against |
| `.github/workflows/scan.yml` | Daily scan: checks every hour (GitHub often starts scheduled runs hours late); the first check after the 10:00 am Brisbane close scans, sends the alert and publishes the page, the rest stop in seconds |
| `.github/workflows/backtest.yml` | Stress test: 1st of each month, or from the Actions tab |
| `.github/workflows/test.yml` | Runs the tests after every upload |
| `.github/workflows/pages.yml` | Publishes the page whenever files change |

## Secrets and settings (Settings → Secrets and variables → Actions)

| Name | What | Where to get it |
|---|---|---|
| `TG_TOKEN`, `TG_CHAT` | Telegram alert | @BotFather → /newbot; your chat id from @userinfobot |
| `ACCOUNT` | Your account size, e.g. `2000` | your own figure; pick sizes in the alert use it (default 1000) |
| `MY_TRADES` | Your open trades, for trade alerts | the page → My trades → “Copy for Telegram alerts” |
| `CG_KEY` | CoinGecko demo key (optional) | coingecko.com → Developers |
| `RESEND_KEY`, `EMAIL_TO` | Email alert (optional) | resend.com |

Variables tab: `SITE_URL` = the page address. Optional `PLAN`: leave unset for the Bitcoin-core plan; set to `picks` to go back to the original v1.1 plan with picks at 1.5% risk.

Secrets never appear in the code or in the public Actions log; your trades and account size are not printed there either.

## Alerts

One Telegram message a day. Quiet days get one short line; Mondays, manual runs and any day with something to do (a buy, an exit, a Bitcoin core switch, a stop to raise) get the full summary. If a message doesn't arrive, check the Actions tab. A separate Claude scheduled task checks at 4:47 pm Brisbane that the scan ran.

## The claude.ai copy

The Pay Zone page on claude.ai is built from the same files (`node dev/build-claude.js`) and shows the same data, copied from this repository at 11:47 am and 4:47 pm Brisbane by the Claude scheduled task "Pay Zone GitHub sync & check". Trades are logged only on the GitHub page.

## Changing things safely

Run `node dev/test.js` before and after a change. The reference check fails if the scan or stress test would produce different results; after a deliberate rule change, run `node dev/test.js --update` and keep the new `dev/golden.json`.

Educational tool only. Not financial advice. Past results don't predict future ones.
