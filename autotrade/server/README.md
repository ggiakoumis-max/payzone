# Pay Zone bot server

The auto-trader runs on a small server of your own in Sydney, not on GitHub. Binance blocks GitHub's US servers, and
running it on your own server means your Binance key is never stored on GitHub.

The scan, the page and the alerts stay on GitHub. Each morning the server downloads the scan and the bot trades from it.

## How your money is protected

| Layer | What it stops |
|---|---|
| An account (or sub-account) holding only the money to automate | Nothing outside it can ever be touched |
| Key with Spot trading only, no withdrawal, no transfers | A stolen key can't move money out. **The bot checks this every run and refuses to trade otherwise** |
| Key locked to this server's IP address | A stolen key is useless anywhere else (checked every run in live mode) |
| Bot code pinned to a version you approve (`payzone-update`) | A change on GitHub, including by someone who got into your GitHub account, does nothing here until you install it |
| Binance's own 24-hour volume check for every new pick | A faked scan can't make the bot buy a thinly traded coin (pump-and-dump) |
| At most 3 new picks per day, price within 5% of the signal, a real stop-loss below the price | Bad or tampered data |
| Circuit breaker: a fall of more than 30% since the last run pauses the bot | Anything unexpected. Send `/resume` once you've checked |
| Telegram `/stop` (only from your own chat) | Pauses everything at once. Stop-losses already on Binance stay in place, and a missing one is put back. Only you can `/resume` |
| Bitcoin's trend recomputed from Binance's own prices (live) | A faked scan can't switch the core in or out of Bitcoin |
| Money cap (`AT_CAP_USD`) | Limits what a mistake can cost |
| Quiet-server alert (Healthchecks.io, optional) | The server dying, or the bot stopping, without anyone noticing |
| Firewall, SSH keys only, automatic security updates, the bot runs as a locked-down user | Attacks on the server itself |

## Setting it up (about 30 minutes)

1. **Create the server** (you): Ubuntu 24.04, the smallest size, Sydney region, with your SSH key added when you create
   it. Turn on two-factor login for the server provider account.
2. **Paste one script**: in the "startup script" (user data) box on the same page, paste the script Claude gives you, then create the
   server. It sets up, locks down and installs everything by itself in about 5 minutes, checking every file against its fingerprint.
   (Claude makes it with `node dev/boot.js <commit>` from `boot.sh`. It holds no keys.)
3. **Binance** (you): keep only the money to automate in the account, or in a sub-account if yours has them. Under API
   Management create a key (system-generated, HMAC). Choose "Restrict access to trusted IPs only" and enter the IP address
   `payzone-keys` shows (it is the server's own address). Then tick only **Enable Reading** and **Enable Spot & Margin Trading**. Leave withdrawals, transfers,
   margin loans and futures off.
4. **Keys**: log in as root and run `payzone-keys`. It asks for your Telegram token, chat id, Binance key and secret, one at a
   time, and shows none of them. The server starts in check-only mode (`AUTOTRADE=check` in `/etc/payzone/env`): it reads live Binance and reports, but can't place an order.
5. **Check it**: run `payzone-check`. One report arrives in Telegram: the key, the clock, every coin's trading rules and
   what a live run would do now. It works at any time of day, once the day's scan is done.
6. **Go live**: after several clean mornings on `check`, set `AUTOTRADE=live` with a small `AT_CAP_USD`.

## The schedule

- 10:20 am to 12:40 pm Brisbane, every 20 minutes: the bot. It trades once and then only checks.
- Every 5 minutes, all day: the stop keeper (`autotrade/keeper.js`). It moves safety stops down as the price falls, because Binance
  refuses one more than 20% below the price, and puts back a missing one. If this server stops, the last stop stays on Binance.

  Each time it finishes without trouble it also pings Healthchecks.io, an empty "still here" with nothing about the account. After an hour
  without one, Healthchecks sends a Telegram message, and another when the server is back. It is off until `payzone-keys` has the link.

`payzone-update` puts this schedule in place.

## Everyday use

- `payzone-check` on the server: a full test without trading, whatever `AUTOTRADE` is set to.
- Telegram: `/status` for the state, `/stop` to pause, `/resume` to restart. They are answered within 5 minutes, and so is a message the bot doesn't understand.
- Telegram: the emergency button takes two messages. `/sellall` asks if you are sure; `/sellallyes` within 30 minutes sells
- Telegram: `/withdraw 500` gets money ready to take out. It takes two messages as well (`/withdrawyes` within 30 minutes). In check-only mode it only shows what it would do. Taking money out without it still works as before: more than 30% at once pauses the bot until `/resume`
  all the Bitcoin in the account, and every coin the bot holds, to USDT and stops it. In check-only mode it only says what it would sell.
- If Telegram is down, the bot keeps its messages and sends them, marked "Sent late", when it is back. If it can't read your
  messages for 15 minutes, it tells you that `/stop` doesn't work right now, and holds back the "still here" ping until it does.
- `payzone-keys` on the server: enter or change a key. Press Enter to keep one as it is.
- Updates: `payzone-update <commit> <fingerprint>` with the two values Claude gives you.
- Emergency: delete the API key on Binance. The bot can do nothing without it.
