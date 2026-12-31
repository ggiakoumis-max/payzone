#!/usr/bin/env bash
# Run by the schedule (/etc/cron.d/payzone) as the payzone user, several times each morning. Downloads today's scan from
# GitHub, then runs the bot. The bot trades once: on later runs it finds the account already in line and does nothing.
#   daily.sh keep   every 5 minutes, all day: only looks after the stop-losses (autotrade/keeper.js)
set -uo pipefail
cd /var/lib/payzone || exit 1
exec 9>/var/lib/payzone/.lock                                     # never two runs at once: the stop keeper gives way, the others wait their turn
if [ "${1:-}" = keep ]; then flock -n 9 || exit 0; else flock -w 300 9 || exit 0; fi
if [ "${1:-}" != keep ] && curl -fsS --max-time 30 -o scan.new "https://raw.githubusercontent.com/ggiakoumis-max/payzone/main/site/data/scan.json?t=$(date +%s)"; then mv scan.new scan.json; fi
set -a; . /etc/payzone/env; set +a
[ "${1:-}" = check ] && export AUTOTRADE=check AT_CHECK_NOW=1      # payzone-check: reads everything, can't trade, whatever the settings say
export AT_SCAN_FILE=/var/lib/payzone/scan.json AT_STATE=/var/lib/payzone/state.json
if [ "${1:-}" = keep ]; then
  timeout 240 node /opt/payzone/autotrade/keeper.js >> bot.log 2>&1 || exit 1
  # all well: tell Healthchecks.io, which sends a Telegram message when this goes quiet. An empty "still here", nothing about the account
  [ -z "${HEARTBEAT_URL:-}" ] || curl -fsS --max-time 10 -o /dev/null "$HEARTBEAT_URL" 2>/dev/null || true
  exit 0
fi
timeout 600 node /opt/payzone/autotrade/run.js >> /var/lib/payzone/bot.log 2>&1   # never more than 10 minutes
tail -n 2000 bot.log > bot.log.tmp && mv bot.log.tmp bot.log      # keep the log small
