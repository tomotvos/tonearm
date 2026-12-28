#!/bin/bash
# Keeps an unattended host on the network and its services running. Safe to run again.
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"

install -d /etc/systemd/journald.conf.d
printf '[Journal]\nStorage=persistent\nSystemMaxUse=200M\n' > /etc/systemd/journald.conf.d/60-tonearm.conf
systemctl restart systemd-journald
journalctl --flush

for unit in owntone avahi-daemon; do
    install -d "/etc/systemd/system/$unit.service.d"
    printf '[Unit]\nStartLimitIntervalSec=0\n\n[Service]\nRestart=always\nRestartSec=5\n' \
        > "/etc/systemd/system/$unit.service.d/tonearm.conf"
done
systemctl daemon-reload

WIFI=""
if systemctl is-active --quiet NetworkManager; then
    WIFI="$(nmcli -t -f DEVICE,TYPE,STATE device | awk -F: '$2 == "wifi" && $3 == "connected" { print $1; exit }')"
fi
if [ -z "$WIFI" ]; then
    echo "No Wi-Fi connection managed by NetworkManager; skipping Wi-Fi recovery."
    exit 0
fi

install -d /etc/NetworkManager/conf.d
printf '[main]\nautoconnect-retries-default=0\n\n[connection]\nwifi.powersave=2\n' \
    > /etc/NetworkManager/conf.d/tonearm-wifi.conf

install -m 0755 -o root -g root "$SRC/netwatch.py" /usr/local/sbin/tonearm-netwatch
install -m 0644 -o root -g root "$SRC/tonearm-netwatch.service" /etc/systemd/system/tonearm-netwatch.service
systemctl daemon-reload
systemctl enable tonearm-netwatch
systemctl restart tonearm-netwatch

nmcli general reload conf
echo "Reconnecting $WIFI to apply the Wi-Fi settings..."
nmcli -w 45 device connect "$WIFI"
