# Pay Zone auto-trader (runs on your own server; off until AUTOTRADE is set there)

Places the model's orders on Bybit spot after the daily scan. It runs on a small server of your own in Sydney
(see `server/README.md`), never on GitHub: Bybit blocks GitHub's US servers, and no Bybit key is ever stored on GitHub.

## Files
| File | What it does |
|---|---|
| `plan.js` | The brain. Pure maths, no internet: today's scan + your balances → the orders. Data checks first. |
| `check.js` | The check after trading: reads the account again and compares it with the scan (stops, exits, Bitcoin, stray orders, lost money). Faults go to Telegram; `/status` shows the last result. |
| `checkonly.js` | The check-only run: real key, live Bybit, reading only. `bybit.js` refuses anything but reads in this mode. |
| `guard.js` | The safety guards: the key check, the circuit breaker and your Telegram commands. |
| `bybit.js` | Talks to Bybit (testnet or live): prices, volumes, lot rules, balances, orders, stop-losses, Earn, the key's permissions. |
| `telegram.js` | Reports to your Telegram chat and reads your commands. |
| `run.js` | Joins them: reads the scan, checks the key, asks Bybit, places orders, sets stop-losses, reports. |
| `test.js` | Tests against a pretend Bybit that behaves like the real one (no keys, no internet): `node autotrade/test.js` |
| `server/` | Setting up and hardening the server, installing an approved version, the daily schedule. |

## Safety rails
- **Can't move money out.** Every run reads the key's permissions from Bybit and refuses to trade if it can withdraw,
  transfer, or trade anything but spot. In live mode the key must also be locked to the server's IP and come from a sub-account.
- **Your off switch.** Telegram `/stop` pauses everything, `/resume` restarts it, `/status` replies. Only your own chat counts, and only you can `/resume`.
- **Bitcoin's trend double-checked (live).** The 150-day signal is recomputed from Bybit's own prices; if a faked scan disagrees, nothing trades.
- **Circuit breaker.** A fall of more than 30% in the account's value since the last run pauses the bot until you `/resume`.
- **Never hangs.** Every Bybit and Telegram call has a 20-second limit, and each run a 10-minute limit.
- **Tamper checks on the scan.** At most 3 new picks per day. Every new pick needs $2m+ traded on Bybit in 24 hours
  (checked on Bybit, not taken from the scan), a price within 5% of the signal and a real stop-loss below today's price.
  A scan with too few coins or too many picks is refused.
- **Pinned code.** The server runs only a version you approved by its fingerprint (`payzone-update`).
- **Never trades late.** Refuses more than 3 hours after the 10:00 am Brisbane close (a day late cost about 30% in testing).
- **Never trades on odd data.** Refuses if today's scan hasn't run, Bitcoin data is missing, or Bybit's price is more than 5% from the scan's.
- **Model version lock.** Refuses if the scan's rules aren't the version it was tested for (`Pay Zone v1.3`).
- **No double orders.** Compares holdings with the target, and reads every order's result back from Bybit. If Bybit gives no
  answer it stops sending, and the next run continues from what the account really holds.
- **Trades are always completed.** A trade bigger than `AT_MAX_ORDER_USD` is split into several orders in the same run, and
  anything part-filled is sent again. A sale is never cut short. To limit the money at risk use `AT_CAP_USD`.
- **New picks fit the coin's market.** At most 1% of the coin's own 24-hour trading on Bybit.
- **Leaves other coins alone.** Anything in the account that the scan doesn't cover is not sold and not counted.
- **A failed order** stops further buying and alerts you; the other sells and all stop-losses still go through, and the next
  run that morning tries again. A repeated notice goes to Telegram once a day at most.
- **Earn.** `AT_EARN` on: waiting USDT goes into Bybit Flexible Savings by the Earn recall rule (the key needs Earn permission). Off on testnet.

## Switching on
1. Set up the server (`server/README.md`) with a Bybit sub-account key (Spot trading only, locked to the server's IP) and
   `AUTOTRADE=check`. Run `payzone-check`: nothing can be traded in this mode.
2. Let it run for several mornings. Each report should be clean and match the page's Bot dry run.
3. **Live:** only the money to automate in the sub-account, `AUTOTRADE=live`, and a small `AT_CAP_USD` to start.
   (Bybit's testnet is optional: `AUTOTRADE=testnet` with a testnet key.)
