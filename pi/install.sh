#!/bin/bash
# Installs the alert sender as a service that starts with the Pi.
#   sudo bash pi/install.sh /path/to/firebase-key.json    install or update
#   sudo bash pi/install.sh --remove                      take it off again
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
app=/opt/chore-alerts; conf=/etc/chore-alerts; unit=/etc/systemd/system/chore-alerts.service
die() { echo "Error: $*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "Run this with sudo."

if [ "${1:-}" = --remove ]; then
  systemctl disable --now chore-alerts 2>/dev/null || true
  rm -rf "$app" "$conf" "$unit"
  systemctl daemon-reload
  echo "Removed."
  exit 0
fi

# The key is only needed the first time.
key="${1:-$conf/key.json}"
[ -f "$key" ] || die "Give the path of your Firebase key: sudo bash pi/install.sh /path/to/key.json"

if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  echo "Installing Node.js…"
  apt-get update -qq && apt-get install -y -qq nodejs npm
fi
node="$(command -v node)"
[ "$("$node" -p 'process.versions.node.split(".")[0]')" -ge 18 ] \
  || die "Node.js 18 or newer is needed, this is $("$node" -v). Update Raspberry Pi OS, or install a newer Node.js from nodejs.org."

"$node" -e '
  const k = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (k.type !== "service_account" || !k.private_key) throw "This is not a Firebase service account key.";
  if (k.project_id !== "trash-removal-27506") throw "This key belongs to another Firebase project: " + k.project_id;
' "$key" 2>/dev/null || die "$key is not the service account key of the trash-removal-27506 project."

echo "Installing…"
mkdir -p "$app" "$conf"
chmod 700 "$conf"
[ "$key" -ef "$conf/key.json" ] || install -m 600 -o root -g root "$key" "$conf/key.json"
install -m 644 "$here/package.json" "$here/../functions/listen.js" "$here/../functions/process-pending-alerts.js" "$app/"
(cd "$app" && npm install --omit=dev --no-audit --no-fund --silent)
chmod -R a+rX "$app"
sed "s|@NODE@|$node|" "$here/chore-alerts.service" > "$unit"
systemctl daemon-reload
systemctl enable --quiet chore-alerts
since="$(date '+%Y-%m-%d %H:%M:%S')"
systemctl restart chore-alerts

echo "Waiting for it to connect…"
for _ in $(seq "${WAIT:-60}"); do
  if journalctl -u chore-alerts --since "$since" --no-pager | grep -q "Listening for trash alerts"; then
    echo "Done. Trash alerts are now sent within seconds."
    exit 0
  fi
  sleep 1
done
journalctl -u chore-alerts --since "$since" --no-pager | tail -15
die "It was installed but hasn't connected to Firebase yet. The lines above say why."
