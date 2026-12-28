#!/usr/bin/env python3
"""Gets the host back on the network when the router stops answering. Runs as root."""
import argparse
import logging
import os
import subprocess
import time
from pathlib import Path

log = logging.getLogger("netwatch")

CHECK_INTERVAL_S = 60
RECONNECT_AFTER_S = 180
RESTART_AFTER_S = 360
REBOOT_AFTER_S = 900
MARKER = Path("/var/lib/tonearm-netwatch/rebooted")


class Watch:
    def __init__(self, marker, reconnect, restart_network, reboot):
        self._marker = marker
        self._steps = [(RECONNECT_AFTER_S, reconnect), (RESTART_AFTER_S, restart_network),
                       (REBOOT_AFTER_S, self._reboot_once)]
        self._reboot = reboot
        self._down_since = None
        self._next_step = 0

    def check(self, reachable, now):
        if reachable:
            if self._down_since is not None:
                log.info("router reachable again after %d s", now - self._down_since)
            self._down_since = None
            self._next_step = 0
            self._marker.unlink(missing_ok=True)
            return
        if self._down_since is None:
            log.warning("router not reachable")
            self._down_since = now
        after, action = self._steps[self._next_step]
        if now - self._down_since < after:
            return
        try:
            action()
        except Exception:
            log.exception("recovery step failed")
        self._next_step += 1
        if self._next_step == len(self._steps):
            self._next_step = 0
            self._down_since = now

    def _reboot_once(self):
        if self._marker.exists():
            log.warning("already rebooted during this outage; not rebooting again")
            return
        # Without a record that survives the reboot, a long outage would become a reboot loop.
        self._marker.parent.mkdir(parents=True, exist_ok=True)
        with open(self._marker, "w") as f:
            f.flush()
            os.fsync(f.fileno())
        self._reboot()


def parse_gateway(routes):
    for line in routes.splitlines():
        words = line.split()
        if words[:2] == ["default", "via"]:
            return words[2]
    return None


def parse_wifi_device(devices):
    for line in devices.splitlines():
        device, _, kind = line.rpartition(":")
        if kind == "wifi":
            return device
    return None


def output(*command):
    return subprocess.run(command, capture_output=True, text=True, timeout=20).stdout


def router_reachable(gateway=None):
    try:
        gateway = gateway or parse_gateway(output("ip", "route", "show", "default"))
        if gateway is None:
            return False
        ping = subprocess.run(["ping", "-c", "3", "-W", "2", gateway], capture_output=True, timeout=20)
        # Some routers ignore pings but still answer ARP.
        return ping.returncode == 0 or "REACHABLE" in output("ip", "neigh", "show", gateway)
    except (OSError, subprocess.SubprocessError) as e:
        log.warning("could not check the router: %s", e)
        return False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true", help="log recovery steps without running them")
    parser.add_argument("--gateway", help="check this address instead of the default route's")
    parser.add_argument("--speed", type=float, default=1.0, help="run the clock this much faster (dry run only)")
    args = parser.parse_args()
    if args.speed != 1.0 and not args.dry_run:
        parser.error("--speed needs --dry-run")
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")

    def run(*command):
        log.warning("%s%s", "would run: " if args.dry_run else "running: ", " ".join(command))
        if not args.dry_run:
            subprocess.run(command, timeout=60, check=True)

    def reconnect():
        device = parse_wifi_device(output("nmcli", "-t", "-f", "DEVICE,TYPE", "device"))
        if device is None:
            log.warning("no Wi-Fi device found")
            return
        run("nmcli", "-w", "45", "device", "connect", device)

    marker = Path(f"/tmp/netwatch-dry-run-{os.getpid()}") if args.dry_run else MARKER
    watch = Watch(marker, reconnect,
                  restart_network=lambda: run("systemctl", "restart", "NetworkManager"),
                  reboot=lambda: run("systemctl", "reboot"))
    log.info("watching the router")
    while True:
        watch.check(router_reachable(args.gateway), time.monotonic() * args.speed)
        time.sleep(CHECK_INTERVAL_S / args.speed)


if __name__ == "__main__":
    main()
