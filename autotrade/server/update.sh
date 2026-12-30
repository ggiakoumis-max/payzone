#!/usr/bin/env bash
# Install or update the Pay Zone bot, from one exact version (commit) on GitHub, after you confirm its fingerprint.
#   payzone-update <commit> [fingerprint]
# The bot code on this server only changes when you run this. A change pushed to GitHub (by you, or by anyone who got
# into your GitHub account) does nothing here until you install it. Give the fingerprint Claude gave you and it is compared for you;
# leave it out and you are asked to compare it yourself.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this as root."; exit 1; }
commit="${1:-}"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo "Usage: payzone-update <the full 40-character commit id> [fingerprint]"; exit 1; }
files="autotrade/binance.js autotrade/plan.js autotrade/run.js autotrade/guard.js autotrade/check.js autotrade/checkonly.js autotrade/telegram.js autotrade/keeper.js autotrade/server/daily.sh autotrade/server/update.sh autotrade/server/keys.sh"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
for f in $files; do
  mkdir -p "$tmp/$(dirname "$f")"
  curl -fsS --max-time 30 -o "$tmp/$f" "https://raw.githubusercontent.com/ggiakoumis-max/payzone/$commit/$f"
done
fp="$(cd "$tmp" && sha256sum $files | sha256sum | cut -c1-16)"
echo
echo "Version ${commit:0:7}   fingerprint: $fp"
if [ -n "${2:-}" ]; then
  [ "$fp" = "$2" ] || { echo "The fingerprint does NOT match ($2 was expected). Not installed. Tell Claude."; exit 1; }
  echo "It matches."
else
  read -r -p "Type YES if that fingerprint matches the one Claude gave you: " ok
  [ "$ok" = "YES" ] || { echo "Not installed."; exit 1; }
fi
[ -e /var/lib/payzone/.lock ] || install -m 600 -o payzone -g payzone /dev/null /var/lib/payzone/.lock   # it must belong to the bot, or the bot could never run
exec 9<>/var/lib/payzone/.lock; flock -w 600 9 || { echo "The bot is busy. Try again in a few minutes."; exit 1; }   # never swap the code under a running bot
for f in $files; do case "$f" in autotrade/*.js) install -m 644 -o root -g root "$tmp/$f" "/opt/payzone/$f";; esac; done
rm -f /opt/payzone/autotrade/bybit.js   # retired
install -m 755 -o root -g root "$tmp/autotrade/server/daily.sh" /opt/payzone/daily.sh
install -m 755 -o root -g root "$tmp/autotrade/server/keys.sh" /usr/local/bin/payzone-keys
# the schedule: the bot at 00:20, 00:40 ... 02:40 UTC (10:20 am to 12:40 pm Brisbane), and its stop keeper every 5 minutes, all day
printf '20,40 0-2 * * * payzone /opt/payzone/daily.sh\n2-57/5 * * * * payzone /opt/payzone/daily.sh keep\n' > /etc/cron.d/payzone.new
chmod 644 /etc/cron.d/payzone.new; mv /etc/cron.d/payzone.new /etc/cron.d/payzone
install -m 755 -o root -g root "$tmp/autotrade/server/update.sh" /usr/local/bin/.payzone-update.new && mv /usr/local/bin/.payzone-update.new /usr/local/bin/payzone-update   # swapped in one go: this script is still running
echo "$commit $fp $(date -u +%FT%TZ)" >> /opt/payzone/installed.log
echo "Installed. The bot's code is owned by root: the bot itself can't change it."
