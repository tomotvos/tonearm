import importlib.util
from pathlib import Path

import pytest

spec = importlib.util.spec_from_file_location(
    "netwatch", Path(__file__).resolve().parent.parent / "deploy" / "netwatch.py")
netwatch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(netwatch)


@pytest.fixture
def make_watch(tmp_path):
    def make():
        actions = []
        marker = tmp_path / "state" / "rebooted"
        watch = netwatch.Watch(marker,
                               reconnect=lambda: actions.append("reconnect"),
                               restart_network=lambda: actions.append("restart"),
                               reboot=lambda: actions.append("reboot"))
        return watch, actions, marker
    return make


def run(watch, start_min, end_min, up=False):
    for minute in range(start_min, end_min + 1):
        watch.check(up, minute * 60)


def test_nothing_happens_while_the_router_answers(make_watch):
    watch, actions, _ = make_watch()
    run(watch, 0, 60, up=True)
    assert actions == []


def test_short_outage_is_left_alone(make_watch):
    watch, actions, _ = make_watch()
    run(watch, 0, 2)
    run(watch, 3, 3, up=True)
    run(watch, 4, 6)
    assert actions == []


def test_outage_escalates_to_a_reboot(make_watch):
    watch, actions, _ = make_watch()
    run(watch, 0, 2)
    assert actions == []
    run(watch, 3, 5)
    assert actions == ["reconnect"]
    run(watch, 6, 14)
    assert actions == ["reconnect", "restart"]
    run(watch, 15, 15)
    assert actions == ["reconnect", "restart", "reboot"]


def test_only_one_reboot_per_outage_but_wifi_is_still_retried(make_watch):
    watch, actions, _ = make_watch()
    run(watch, 0, 15)
    after_reboot, actions, _ = make_watch()
    run(after_reboot, 0, 45)
    assert "reboot" not in actions
    assert actions == ["reconnect", "restart"] * 3


def test_a_later_outage_may_reboot_again(make_watch):
    watch, _, _ = make_watch()
    run(watch, 0, 15)
    after_reboot, actions, marker = make_watch()
    run(after_reboot, 0, 0, up=True)
    assert not marker.exists()
    run(after_reboot, 1, 16)
    assert actions == ["reconnect", "restart", "reboot"]


def test_no_reboot_when_it_cannot_be_recorded(make_watch, tmp_path):
    (tmp_path / "state").write_text("not a directory")
    watch, actions, _ = make_watch()
    run(watch, 0, 40)
    assert "reboot" not in actions


def test_failing_action_does_not_stop_the_escalation(tmp_path):
    actions = []

    def broken():
        raise OSError("nmcli missing")

    watch = netwatch.Watch(tmp_path / "rebooted", reconnect=broken,
                           restart_network=lambda: actions.append("restart"),
                           reboot=lambda: actions.append("reboot"))
    run(watch, 0, 15)
    assert actions == ["restart", "reboot"]


def test_gateway_is_read_from_the_default_route():
    text = "default via 10.0.0.1 dev wlan0 proto dhcp src 10.0.0.224 metric 600 \n"
    assert netwatch.parse_gateway(text) == "10.0.0.1"
    assert netwatch.parse_gateway("") is None
    assert netwatch.parse_gateway("default dev ppp0 scope link\n") is None


def test_wifi_device_is_found_and_p2p_ignored():
    text = "lo:loopback\np2p-dev-wlan0:wifi-p2p\nwlan0:wifi\n"
    assert netwatch.parse_wifi_device(text) == "wlan0"
    assert netwatch.parse_wifi_device("eth0:ethernet\n") is None
