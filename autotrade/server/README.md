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
| Telegram `/stop` (only from your own chat) | Pauses everything at once. Stop-losses already on Binance stay in place. Only you can `/resume` |
| Bitcoin's trend recomputed from Binance's own prices (live) | A faked scan can't switch the core in or out of Bitcoin |
| Money cap (`AT_CAP_USD`) | Limits what a mistake can cost |
| Firewall, SSH keys only, automatic security updates, the bot runs as a locked-down user | Attacks on the server itself |

## Setting it up (about 30 minutes)

1. **Create the server** (you): Ubuntu 24.04, the smallest size, Sydney region, with your SSH key added when you create
   it. Turn on two-factor login for the server provider account.
2. **Log in** as root and run (Claude gives you the exact commit id):
   ```
   C=<commit>
   for f in setup.sh update.sh env.example; do curl -fsSO https://raw.githubusercontent.com/ggiakoumis-max/payzone/$C/autotrade/server/$f; done
   bash setup.sh
   payzone-update $C
   ```
   Before `bash setup.sh`, check the downloaded files with `sha256sum setup.sh update.sh env.example` against the
   values Claude gives you. `payzone-update` then shows a fingerprint. Type YES only if it matches the one Claude gives you.
3. **Binance** (you): keep only the money to automate in the account, or in a sub-account if yours has them. Under API
   Management create a key (system-generated, HMAC). Choose "Restrict access to trusted IPs only" and enter the IP address
   `setup.sh` printed. Then tick only **Enable Reading** and **Enable Spot & Margin Trading**. Leave withdrawals, transfers,
   margin loans and futures off.
4. **Settings**: `nano /etc/payzone/env` and fill in the key, its secret and your Telegram token and chat id. Leave
   `AUTOTRADE=check`: it reads live Binance and reports, but can't place an order.
5. **Check it**: run `payzone-check`. One report arrives in Telegram: the key, the clock, every coin's trading rules and
   what a live run would do now. It works at any time of day, once the day's scan is done.
6. **Go live**: after several clean mornings on `check`, set `AUTOTRADE=live` with a small `AT_CAP_USD`.

## Everyday use

- `payzone-check` on the server: a full test without trading, whatever `AUTOTRADE` is set to.
- Telegram: `/status` for the state, `/stop` to pause, `/resume` to restart.
- Updates: `payzone-update <commit>` with the commit and fingerprint Claude gives you.
- Emergency: delete the API key on Binance. The bot can do nothing without it.
