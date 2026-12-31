# Pay Zone

Daily crypto trend scanner. Runs on GitHub Actions every morning after the 10:00 am Brisbane daily close, sends a Telegram message, and publishes the page at https://ggiakoumis-max.github.io/payzone/. No Mac and no Claude needed.

**The rules: Pay Zone v1.5 (31 Dec 2026).** The Bitcoin core holds Bitcoin only while it closes above both its 50-day and 150-day averages, less of it when its price swings more than 50% a year, and USDT the rest of the time. Coin picks: 55-day breakouts above the 200-day average that beat Bitcoin, sized by strength, bought and kept only while the core rule holds Bitcoin; new ones also need Bitcoin above its 200-day and at least 40% of the 50 most-traded coins above theirs. The full rulebook, with every idea tested and why it was kept or rejected, is the Pay Zone rulebook doc on claude.ai.

## How the code is laid out

| Path | What it does |
|---|---|
| `engine/rules.js` | **The one copy of the trading rules**: settings, indicators, and the buy/sell walk through a coin's history |
| `engine/coins.js` | Which coins are scanned: the biggest by market cap plus the most-traded on Binance, without stablecoins and copies (shared by the scan and the stress test) |
| `engine/account.js` | **The one copy of the money rules**: the model account day by day (shared by the live record and the stress test) |
| `engine/scan.js` | The daily scan: picks, stops, Bitcoin core, breadth, past-signal odds, the live record and the bot dry run |
| `engine/earn.js` | The Earn recall rule: how much waiting cash may sit in an Earn product |
| `engine/botsim.js` | **The bot dry run**: the bot's exact protocol on paper. One copy, used by the daily dry run (from 1 Oct) and the stress test (from 2018) |
| `engine/cycle.js`, `engine/heat.js` | Context lines for the alert (halving cycle clock, market heat). Never signals |
| `scan/sources.js` | Where the data comes from: CoinGecko / CoinMarketCap list, Binance (or OKX) candles and coin list, funding |
| `scan/run.js` | The daily runner: runs the scan, saves `site/data/`, sends the alert |
| `scan/check.js` | **The health check**: a second opinion on every scan, worked out from the raw prices with separate code, before anything is saved. A bad coin is set aside; a bad scan is blocked |
| `scan/alert.js` | Builds the Telegram / email message, including your own trades |
| `scan/backtest.js` | The monthly stress test (uses `rules.js` and `account.js`): every year, nearby settings, tune-then-test |
| `scan/experiments.js` | The stress test's comparisons: the checks behind the rules in use |
| `autotrade/` | The auto-trader (Binance). Runs on your own server, never on GitHub; see `autotrade/README.md` |
| `site/index.html`, `site/payzone.css`, `site/app.js` | The page (the same code runs on the claude.ai copy) |
| `site/data-github.js` | GitHub page only: reads `site/data/` and keeps your trades in this browser |
| `site/data/` | Written by the scans: `scan.json`, `history.json`, `robust.json` (stress test), `health.json` (health checks), `listed.json` (coins on Binance); `strategy.json` is the Oct 2026 backtest table |
| `dev/test.js` | Automatic tests (no internet): `node dev/test.js`. The auto-trader's own: `node autotrade/test.js` |
| `dev/fake.js`, `dev/fakebinance.js`, `dev/fakeaccount.js` | A made-up market and a pretend Binance for the tests |
| `dev/deep.js` | **The weekly deep check**: all tests, random accounts, 200 rehearsed mornings, live data formats. `OFFLINE=1 node dev/deep.js` to run it anywhere |
| `dev/build-claude.js` | Builds the claude.ai copy of the page from the same parts |
| `dev/golden.json` | Reference results the tests compare against |
| `.github/workflows/scan.yml` | Daily scan: checks every hour (GitHub often starts scheduled runs hours late); the first check after the 10:00 am Brisbane close scans, sends the alert and publishes the page, the rest stop in seconds |
| `.github/workflows/backtest.yml` | Stress test: 1st of each month, or from the Actions tab |
| `.github/workflows/deepcheck.yml` | Weekly deep check: Sundays, or from the Actions tab |
| `.github/workflows/test.yml` | Runs both test suites after every upload |
| `.github/workflows/pages.yml` | Publishes the page whenever files change |

## Secrets and settings (Settings → Secrets and variables → Actions)

| Name | What | Where to get it |
|---|---|---|
| `TG_TOKEN`, `TG_CHAT` | Telegram alert | @BotFather → /newbot; your chat id from @userinfobot |
| `ACCOUNT` | Your account size, e.g. `2000` | your own figure; pick sizes in the alert use it (default 1000) |
| `MY_TRADES` | Your open trades, for trade alerts | the page → My trades → “Copy for Telegram alerts” |
| `CG_KEY` | CoinGecko demo key (optional) | coingecko.com → Developers |
| `RESEND_KEY`, `EMAIL_TO` | Email alert (optional) | resend.com |

Variables tab: `SITE_URL` = the page address. Optional `PLAN`: leave unset for the Bitcoin-core plan; set to `picks` for the plan with picks at 1.5% risk in the alert's sizes.

Secrets never appear in the code or in the public Actions log; your trades and account size are not printed there either. No exchange key is ever stored on GitHub: the auto-trader's keys live only on your own server.

## Alerts

One Telegram message a day. Quiet days get one short line; Mondays, manual runs and any day with something to do (a buy, an exit, a Bitcoin core switch, a stop to raise) get the full summary. If a message doesn't arrive, check the Actions tab. The Claude scheduled task "Pay Zone GitHub sync" also warns you at 10:52 am Brisbane if that day's scan hasn't landed.

## The claude.ai copy

The Pay Zone page on claude.ai is built from the same files (`node dev/build-claude.js`) and shows the same data, copied from this repository at 10:52 am Brisbane each day by the Claude scheduled task "Pay Zone GitHub sync". Trades are logged only on the GitHub page.

## Changing things safely

Run `node dev/test.js` before and after a change. The reference check fails if the scan or stress test would produce different results; after a deliberate rule change, run `node dev/test.js --update` and keep the new `dev/golden.json`.

Educational tool only. Not financial advice. Past results don't predict future ones.
