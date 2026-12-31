#!/usr/bin/env bash
# Enter or change the bot's keys on this server. It asks for them one at a time and saves them in /etc/payzone/env, which only
# root and the bot can read. Nothing you type is shown on the screen, sent anywhere else, or written to a log.
#   payzone-keys
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this as root."; exit 1; }
env=/etc/payzone/env
[ -f "$env" ] || { echo "The server isn't set up yet."; exit 1; }
have() { grep -qE "^$1=.+" "$env"; }

# ask NAME "question" "pattern it must match" "what it should look like"
ask() {
  local v; while :; do
    if have "$1"; then echo "$2 (already saved: press Enter to keep it)"; else echo "$2 (press Enter to skip for now)"; fi
    read -rs -p "  paste it, then press Enter: " v || { echo; echo "Stopped. Nothing more was changed."; exit 1; }
    echo; v="$(printf %s "$v" | tr -d '[:space:]')"
    [ -z "$v" ] && { echo "  no change"; echo; return; }
    [[ "$v" =~ $3 ]] && break
    echo "  That doesn't look right: $4 You pasted ${#v} characters. Try again."
  done
  local tmp; tmp="$(mktemp /etc/payzone/.env.XXXXXX)"; chmod 640 "$tmp"; chgrp payzone "$tmp"
  grep -vE "^$1=" "$env" > "$tmp" || true; printf '%s=%s\n' "$1" "$v" >> "$tmp"; mv "$tmp" "$env"   # all or nothing
  echo "  saved (${#v} characters)"; echo
}

echo "This server's address, to lock the Binance key to:  $(curl -4 -fsS --max-time 10 https://api.ipify.org || echo 'see your server provider')"
echo "Nothing shows while you paste. That's normal."; echo
ask TG_TOKEN "1 of 5  Telegram bot token" '^[0-9]{6,}:[A-Za-z0-9_-]{30,}$' "it has numbers, a colon, then letters and numbers."
ask TG_CHAT "2 of 5  Telegram chat id" '^-?[0-9]{5,}$' "it is only a number."
ask BINANCE_KEY "3 of 5  Binance API key" '^[A-Za-z0-9]{64}$' "it is 64 letters and numbers."
ask BINANCE_SECRET "4 of 5  Binance secret key" '^[A-Za-z0-9]{64}$' "it is 64 letters and numbers."
ask HEARTBEAT_URL "5 of 5  Healthchecks.io ping link (the quiet-server alert)" '^https://hc-ping\.com/[0-9a-f-]{36}$' "it starts with https://hc-ping.com/ and ends in a long code."
for k in TG_TOKEN TG_CHAT BINANCE_KEY BINANCE_SECRET HEARTBEAT_URL; do if have "$k"; then echo "  ok       $k"; else echo "  missing  $k"; fi; done
echo; echo "Mode: $(grep -E '^AUTOTRADE=' "$env" | cut -d= -f2)   (check = reads and reports, can't trade)"
echo "Next: payzone-check"
