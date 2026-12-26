# Pay Zone auto-trader (installed; off until the AUTOTRADE variable is set)

Places the model's orders on Bybit spot right after the daily scan. Off unless you switch it on.

## Files
| File | What it does |
|---|---|
| `plan.js` | The brain. Pure maths, no internet: today's scan + your balances → the orders. Safety checks first. |
| `bybit.js` | Talks to Bybit (testnet or live): prices, lot rules, balances, market orders, stop-losses. |
| `run.js` | Joins them: reads the scan, asks Bybit, places orders, sets stop-losses, reports to Telegram. |
| `test.js` | 30 tests against a pretend Bybit (no keys, no internet). Run: `node autotrade/test.js` (also runs in the Pay Zone tests workflow) |

It runs as the last step of the daily scan (`.github/workflows/scan.yml`), only on the run that actually scanned.

## Safety rails
- **Off by default.** Nothing happens unless the GitHub variable `AUTOTRADE` is `testnet` or `live`.
- **Never trades late.** Refuses more than 3 hours after the 10:00 am Brisbane close (a day late cost ~30% in testing).
- **Never trades on odd data.** Refuses if today's scan hasn't run, Bitcoin data is missing, or Bybit's price is >5% from the scan's.
- **Model version lock.** Refuses if the scan's rules aren't the version it was tested for (`Pay Zone v1.3`). When new strategies are added, re-test and update `rules` in `plan.js`.
- **No double orders.** Compares holdings with the target, and every order has a daily id that Bybit refuses to repeat.
- **Limits.** `AT_CAP_USD` (most money managed), `AT_MAX_ORDER_USD` (largest order, default $5,000), lot sizes rounded down.
- **One failure stops everything** for the day and sends a Telegram alert.
- **Private amounts.** Amounts go only to Telegram; the public GitHub log shows counts only.
- **Earn.** `AT_EARN` on (default): waiting USDT goes into Bybit Flexible Savings by the Earn recall rule (the key needs Earn permission). Set `off` on testnet if Earn isn't available there.
- **Scope.** `core+picks` (default): Bitcoin core plus coin picks — buys picks at 1% risk with a Bybit stop-loss at the safety price, and sells exited picks. `core`: Bitcoin core only.

## Switching on
1. **Testnet first:** sign up at testnet.bybit.com, create an API key (read + spot trade only), add `BYBIT_KEY` and `BYBIT_SECRET` to GitHub Secrets yourself, set variables `AUTOTRADE = testnet` and `AT_EARN = off`.
2. Watch a few weeks of testnet trades and compare with the page's Bot dry run.
3. **Live:** a Bybit sub-account holding only the money to automate; a new key with **trade permission only, never withdrawal**; replace the secrets; set `AUTOTRADE = live` and `AT_CAP_USD`.
