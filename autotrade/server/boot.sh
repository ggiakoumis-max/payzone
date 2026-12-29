#!/bin/bash
# Pay Zone bot server: the one-paste set-up. Paste this whole script into the "startup script" (user data) box when you create an
# Ubuntu 24.04 server. It holds no keys or passwords. On first start it downloads one exact version of the set-up files,
# checks each against its fingerprint, sets up and locks down the server, and installs the bot in check-only mode (it can't trade).
# This is the template: dev/boot.js fills in the version and the fingerprints.
C=@COMMIT@
F=@FINGERPRINT@
SUMS="@SUMS@"
note() { printf '\n  PAY ZONE SERVER: %s\n\n' "$1" > /etc/motd; }   # shown when you log in
note "still setting up. Wait 5 minutes, log out and log in again."
(
  set -euo pipefail
  export HOME=/root DEBIAN_FRONTEND=noninteractive
  echo 'DPkg::Lock::Timeout "600";' > /etc/apt/apt.conf.d/99payzone-wait   # a new server is often busy updating itself: wait for it
  d="$(mktemp -d)"; cd "$d"
  for f in setup.sh update.sh keys.sh env.example; do
    curl -fsS --retry 5 --retry-all-errors --max-time 60 -o "$f" "https://raw.githubusercontent.com/ggiakoumis-max/payzone/$C/autotrade/server/$f"
  done
  echo "$SUMS" | sha256sum -c -
  bash setup.sh
  payzone-update "$C" "$F"
  cd /; rm -rf "$d"
) > /var/log/payzone-setup.log 2>&1
if [ $? = 0 ]; then note "ready. Type  payzone-keys  to enter your keys, then  payzone-check  to test."
else note "SET-UP DID NOT FINISH. Type  tail -n 20 /var/log/payzone-setup.log  and show Claude what it says."; fi
