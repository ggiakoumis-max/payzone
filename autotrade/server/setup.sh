#!/usr/bin/env bash
# Pay Zone bot server: one-time setup and hardening. Run once, as root, on a fresh Ubuntu 24.04 server:
#   bash setup.sh
# What it does: security updates (now and automatic from then on), a firewall that lets nothing in except SSH,
# SSH by key only (no passwords), a locked-down user that runs the bot, and the daily schedule.
# It never asks for, or touches, your Binance or Telegram keys: you put those in /etc/payzone/env yourself afterwards.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run this as root."; exit 1; }
here="$(cd "$(dirname "$0")" && pwd)"

# refuse to lock out password logins unless an SSH key is already set up (or you would be locked out)
if ! grep -qsE '^(ssh-|ecdsa-)' /root/.ssh/authorized_keys; then
  echo "No SSH key found for root. Add your SSH key when creating the server (or to /root/.ssh/authorized_keys) first."; exit 1
fi

echo "== Clock on UTC, system up to date =="
timedatectl set-timezone UTC
timedatectl set-ntp true        # an accurate clock: Binance refuses requests signed with the wrong time
export DEBIAN_FRONTEND=noninteractive
apt-get update -q && apt-get -y -q upgrade
apt-get install -y -q nodejs curl ufw fail2ban unattended-upgrades
node -e 'process.exit(+process.versions.node.split(".")[0] >= 18 ? 0 : 1)' || { echo "Node 18 or newer is needed (Ubuntu 24.04 has it)."; exit 1; }

echo "== Automatic security updates =="
printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' > /etc/apt/apt.conf.d/20auto-upgrades
# restart for security updates when needed, at 04:30 UTC: well after the bot's 00:20-02:40 UTC window
printf 'Unattended-Upgrade::Automatic-Reboot "true";\nUnattended-Upgrade::Automatic-Reboot-Time "04:30";\n' > /etc/apt/apt.conf.d/52payzone-reboot
systemctl enable --now unattended-upgrades

echo "== Firewall: nothing comes in except SSH =="
ufw default deny incoming
ufw default allow outgoing
ufw allow OpenSSH
ufw --force enable

echo "== SSH: keys only, no passwords; repeated failed logins get banned =="
cat > /etc/ssh/sshd_config.d/10-payzone.conf <<'CONF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
MaxAuthTries 3
X11Forwarding no
CONF
sshd -t && systemctl try-reload-or-restart ssh   # on a fresh server ssh may not be running yet: it starts with these settings
systemctl enable --now fail2ban

echo "== The bot's own user (cannot log in, cannot change the bot's code) =="
id payzone >/dev/null 2>&1 || useradd --system --home-dir /var/lib/payzone --shell /usr/sbin/nologin payzone
install -d -m 755 -o root -g root /opt/payzone /opt/payzone/autotrade
install -d -m 750 -o root -g payzone /etc/payzone
install -d -m 700 -o payzone -g payzone /var/lib/payzone
[ -f /etc/payzone/env ] || install -m 640 -o root -g payzone "$here/env.example" /etc/payzone/env
install -m 755 -o root -g root "$here/update.sh" /usr/local/bin/payzone-update
install -m 755 -o root -g root "$here/keys.sh" /usr/local/bin/payzone-keys
cat > /usr/local/bin/payzone-check <<'CMD'
#!/usr/bin/env bash
# Check-only run on live Binance: tests the key, prices, rules and today's plan. It can't place an order.
sudo -u payzone /opt/payzone/daily.sh check; tail -n 3 /var/lib/payzone/bot.log
CMD
chmod 755 /usr/local/bin/payzone-check

echo "== Daily schedule: checks at 00:20, 00:40 ... 02:40 UTC (10:20 am to 12:40 pm Brisbane) =="
cat > /etc/cron.d/payzone <<'CRON'
20,40 0-2 * * * payzone /opt/payzone/daily.sh
CRON
chmod 644 /etc/cron.d/payzone

echo
echo "Done. Next:"
echo "  1. Install the bot at the version Claude gives you:   payzone-update <commit>"
echo "  2. Enter your keys (it asks for them one by one):      payzone-keys"
echo "  3. This server's IP address (lock your Binance key to it): $(curl -4 -fsS --max-time 10 https://api.ipify.org || echo 'see your server provider')"
echo "  4. Test it all without trading:                        payzone-check"
