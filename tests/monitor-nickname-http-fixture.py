"""Standalone account acceptance: python3 tests/monitor-nickname-http-fixture.py -v."""

import http.client
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
import urllib.request
from contextlib import ExitStack, contextmanager
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
HOST = "127.0.0.1"
PROFILE = "Synthetic_Profile_001"
CANDIDATE = "Synthetic_Profile_002"
ROOM = "https://live.douyin.com/000000000000001"
PAUSED_ROOM = "https://live.douyin.com/000000000000002"


def profile_url(key):
    return f"https://www.douyin.com/user/{key}"


def visible_result(nickname, room_url=None):
    return {"nickname": nickname, "status": "live" if room_url else "unknown", "roomUrl": room_url,
            "roomOwnerVerified": bool(room_url), "reason": "room_verified" if room_url else "live_unconfirmed"}


class RecorderFixture(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def reply(self, payload, status=200):
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.dispatch()

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.dispatch(body)

    def do_DELETE(self):
        self.dispatch()

    def dispatch(self, body=None):
        state = self.server.fixture
        if self.command in ("POST", "DELETE") or self.path.endswith(("/start", "/stop")):
            state["mutations"].append((self.command, self.path, body))
        if not state["connected"]:
            self.reply({"error": "fixture recorder disconnected"}, 503)
        elif self.path == "/api/info" and self.command == "GET":
            self.reply({"app_version": "fixture"})
        elif self.path == "/api/lives" and self.command == "GET":
            self.reply(state["rooms"])
        elif self.path == "/api/lives" and self.command == "POST":
            for payload in body:
                state["rooms"].append({"id": 1 + len(state["rooms"]), "live_url": payload["url"],
                                       "listening": payload["listen"], "status": True})
            self.reply({"ok": True})
        elif self.path.endswith("/start"):
            room_id = int(self.path.split("/")[-2])
            next(room for room in state["rooms"] if room["id"] == room_id)["listening"] = True
            self.reply({"ok": True})
        else:
            self.reply({"error": "unexpected fixture request"}, 404)


@contextmanager
def running(http):
    thread = threading.Thread(target=http.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
    thread.start()
    try:
        yield http
    finally:
        http.shutdown()
        thread.join()


class MonitorNicknameHTTPFixture(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # A standalone invocation lets us set the data root before importing any app code.
        for module in ("server", "runtime_config", "rpa_bridge"):
            if module in sys.modules:
                raise RuntimeError("run this fixture as a standalone script")
        context = ExitStack()
        cls.addClassCleanup(context.close)
        data = Path(context.enter_context(tempfile.TemporaryDirectory(prefix=".monitor-fixture-", dir=ROOT)))
        recorder = context.enter_context(ThreadingHTTPServer((HOST, 0), RecorderFixture))
        recorder_port = recorder.server_address[1]
        recorder_url = f"http://{HOST}:{recorder_port}"
        context.enter_context(mock.patch.dict(os.environ, {
            "LIVEOPS_DATA_ROOT": str(data), "LIVEOPS_RPA_DATA": str(data / "rpa"),
            "LIVEOPS_PORT": "0", "LIVEOPS_BGO_URL": recorder_url,
            "LIVEOPS_HOT_API_URL": recorder_url,
            "LIVEOPS_PROFILE_AUTO_READ": "", "LIVEOPS_PROFILE_RECORDER_SYNC": "",
        }))
        context.enter_context(mock.patch.object(sys, "path", [str(ROOT), *sys.path]))
        import server

        cls.app = server
        assert server.DATA_ROOT == data and server.RPA_DATA == data / "rpa"
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

        def fixture_urlopen(request, *args, **kwargs):
            url = request.full_url if isinstance(request, urllib.request.Request) else request
            target = urllib.parse.urlsplit(url)
            if (target.scheme, target.netloc) != ("http", f"{HOST}:{recorder_port}"):
                raise AssertionError("unexpected outbound fixture request")
            return opener.open(request, *args, **kwargs)

        context.enter_context(mock.patch.object(urllib.request, "urlopen", side_effect=fixture_urlopen))
        context.enter_context(mock.patch.object(urllib.request, "build_opener",
                                                side_effect=AssertionError("unexpected outbound fixture opener")))
        context.enter_context(mock.patch.object(server.RECORDER, "start", side_effect=AssertionError("unexpected recorder start")))
        context.enter_context(mock.patch.object(server.COLLECTOR, "call", side_effect=AssertionError("unexpected collector call")))
        cls.resolver = context.enter_context(mock.patch.object(server, "resolve_profile_state"))
        # The OS assigns open loopback ports; no fixture can use an existing listener.
        dashboard = context.enter_context(server.LocalHTTPServer((HOST, 0), server.Handler))
        cls.dashboard_port = dashboard.server_address[1]
        context.enter_context(mock.patch.object(server, "PORT", cls.dashboard_port))
        cls.recorder = context.enter_context(running(recorder))
        context.enter_context(running(dashboard))

    def setUp(self):
        self.app.ACCOUNT_FILE.unlink(missing_ok=True)
        self.app.PROFILE_MONITOR_WAKE.clear()
        self.resolver.reset_mock(side_effect=True, return_value=True)
        self.recorder.fixture = {"connected": False, "rooms": [], "mutations": []}

    def enable_simulated_monitoring(self):
        auto_read = mock.patch.object(self.app, "PROFILE_AUTO_READ_ENABLED", True)
        recorder_sync = mock.patch.object(self.app, "PROFILE_RECORDER_SYNC_ENABLED", True)
        for patch in (auto_read, recorder_sync):
            patch.start()
            self.addCleanup(patch.stop)

    def request(self, method, path, payload=None):
        headers = {"Origin": f"http://{HOST}:{self.dashboard_port}"}
        if payload is not None:
            headers["Content-Type"] = "application/json"
        connection = http.client.HTTPConnection(HOST, self.dashboard_port, timeout=5)
        try:
            connection.request(method, path, None if payload is None else json.dumps(payload), headers)
            response = connection.getresponse()
            return response.status, json.loads(response.read())
        finally:
            connection.close()

    def snapshot(self, account_id, *, connected=False):
        status, result = self.request("GET", "/api/accounts")
        self.assertEqual(status, 200)
        self.assertIs(result["connected"], connected)
        return next(row for row in result["accounts"] if row["id"] == account_id)

    def tick(self, next_due=None):
        now = datetime.fromisoformat(next_due).timestamp() + 1 if next_due else time.time() + 1
        self.app.profile_monitor_tick(now=now)

    def test_default_neither_polls_previously_enabled_account_nor_mutates_recorder(self):
        self.app.write_accounts([{
            "id": "fixture-enabled", "name": "", "profileUrl": profile_url(PROFILE), "secUserId": PROFILE,
            "type": "own", "roomUrl": ROOM, "monitoring": True, "profileSyncedRoomUrl": ROOM,
        }])
        self.recorder.fixture["connected"] = True
        self.recorder.fixture["rooms"] = [{"id": 1, "live_url": ROOM, "listening": True}]
        self.resolver.return_value = visible_result("Fixture Nickname", ROOM)
        self.tick()
        self.resolver.assert_not_called()
        self.assertEqual(self.recorder.fixture["mutations"], [])
        status, _ = self.request("POST", "/api/accounts/fixture-enabled/monitor", {"enabled": True})
        self.assertEqual(status, 409)
        self.resolver.assert_not_called()
        self.assertEqual(self.recorder.fixture["mutations"], [])
        status, _ = self.request("DELETE", "/api/accounts/fixture-enabled")
        self.assertEqual(status, 200)
        self.assertEqual(self.app.read_accounts(), [])
        self.assertEqual(self.recorder.fixture["mutations"], [])

    def test_profile_nickname_is_read_while_live_is_unknown_then_registers_verified_room(self):
        self.enable_simulated_monitoring()
        profile = {"profileUrl": profile_url(PROFILE), "type": "own"}
        status, added = self.request("POST", "/api/accounts", profile)
        self.assertEqual(status, 201)
        account_id = added["account"]["id"]
        self.assertEqual(added["account"]["name"], "")
        saved = self.snapshot(account_id)
        self.assertEqual(saved["name"], "")
        self.assertEqual(saved["nicknameStatus"], "pending")
        self.assertRegex(saved["nicknameReason"], "未开启|开启监测")
        self.assertIsNone(saved["profileNickname"])

        duplicate = {**profile, "profileUrl": profile_url(PROFILE) + "/?fixture=1"}
        status, existing = self.request("POST", "/api/accounts", duplicate)
        self.assertEqual((status, existing["existingAccountId"]), (409, account_id))
        self.tick()
        self.resolver.assert_not_called()
        self.assertFalse(self.snapshot(account_id)["monitoring"])

        self.resolver.return_value = {**visible_result(None), "reason": "page_unavailable"}
        status, enabled = self.request("POST", f"/api/accounts/{account_id}/monitor", {"enabled": True})
        self.assertEqual(status, 200)
        self.assertTrue(enabled["ok"])
        self.assertTrue(self.app.PROFILE_MONITOR_WAKE.is_set())
        self.assertTrue(self.snapshot(account_id)["monitoring"])
        self.tick()
        self.resolver.assert_called_once_with(PROFILE)
        failed = self.snapshot(account_id)
        self.assertEqual(failed["name"], "")
        self.assertEqual(failed["profileStatus"], "unknown")
        self.assertEqual(failed["profileReason"], "page_unavailable")
        self.assertNotEqual(failed["nicknameStatus"], "read")
        self.assertEqual(self.recorder.fixture["mutations"], [])

        self.resolver.return_value = visible_result("Fixture Nickname")
        self.tick(failed["profileNextCheckAt"])
        unknown = self.snapshot(account_id)
        self.assertEqual(unknown["name"], "Fixture Nickname")
        self.assertEqual(unknown["profileNickname"], "Fixture Nickname")
        self.assertEqual(unknown["nicknameStatus"], "read")
        self.assertEqual(unknown["profileStatus"], "unknown")
        self.assertEqual(unknown["profileReason"], "live_unconfirmed")
        self.assertNotEqual(unknown["state"], "offline")

        self.resolver.return_value = visible_result("Fixture Nickname", ROOM)
        self.tick(unknown["profileNextCheckAt"])
        live = self.snapshot(account_id)
        self.assertEqual(live["profileStatus"], "live")
        self.assertEqual(live["state"], "live")
        self.assertEqual(live["profileReason"], "room_verified")
        self.assertEqual(live["roomUrl"], ROOM)
        self.assertFalse(live["recording"])
        self.assertEqual(self.recorder.fixture["mutations"], [])

        persisted = next(row for row in json.loads(self.app.ACCOUNT_FILE.read_text(encoding="utf-8"))
                         if row["id"] == account_id)
        self.assertEqual(persisted["profileNickname"], "Fixture Nickname")
        self.assertEqual(persisted["roomUrl"], ROOM)
        self.assertTrue(persisted["monitoring"])

        self.recorder.fixture["connected"] = True
        self.tick(live["profileNextCheckAt"])
        synchronized = self.snapshot(account_id, connected=True)
        self.assertIsNotNone(synchronized["bgoId"])
        self.tick(synchronized["profileNextCheckAt"])
        self.assertEqual(self.recorder.fixture["mutations"], [
            ("POST", "/api/lives", [{"url": ROOM, "listen": True}]),
        ])

    def test_candidate_preserves_custom_display_and_leaves_unowned_room_paused_after_connecting(self):
        self.enable_simulated_monitoring()
        status, added = self.request("POST", "/api/accounts", {
            "name": "Fixture Display", "handle": f"Fixture share {profile_url(CANDIDATE)}", "type": "competitor",
        })
        self.assertEqual(status, 201)
        account_id = added["account"]["id"]
        candidate = self.snapshot(account_id)
        self.assertTrue(candidate["profileCandidate"])
        self.assertEqual(candidate["name"], "Fixture Display")
        self.assertEqual(candidate["nicknameStatus"], "pending")
        self.assertTrue(candidate["nicknameReason"])

        self.resolver.return_value = visible_result(None, PAUSED_ROOM)
        status, _ = self.request("POST", f"/api/accounts/{account_id}/monitor", {"enabled": True})
        self.assertEqual(status, 200)
        self.tick()
        live = self.snapshot(account_id)
        self.assertEqual(live["profileUrl"], profile_url(CANDIDATE))
        self.assertEqual(live["name"], "Fixture Display")
        self.assertNotEqual(live["nicknameStatus"], "read")
        self.assertTrue(live["nicknameReason"])
        self.assertEqual(self.recorder.fixture["mutations"], [])

        self.recorder.fixture["rooms"] = [{"id": 42, "live_url": PAUSED_ROOM, "listening": False, "status": True}]
        self.recorder.fixture["connected"] = True
        self.resolver.return_value = visible_result("Fixture Platform Name", PAUSED_ROOM)
        self.tick(live["profileNextCheckAt"])
        synchronized = self.snapshot(account_id, connected=True)
        self.assertEqual(synchronized["name"], "Fixture Display")
        self.assertEqual(synchronized["profileNickname"], "Fixture Platform Name")
        self.assertEqual(synchronized["nicknameStatus"], "read")
        self.assertEqual(self.recorder.fixture["mutations"], [])
        self.assertFalse(self.recorder.fixture["rooms"][0]["listening"])

    def test_profile_pause_and_delete_leave_legacy_possible_adoption_untouched(self):
        self.enable_simulated_monitoring()
        self.app.write_accounts([{
            "id": "fixture-legacy", "name": "", "profileUrl": profile_url(PROFILE), "secUserId": PROFILE,
            "type": "own", "roomUrl": ROOM, "monitoring": True, "profileSyncedRoomUrl": ROOM,
            "profileReason": "room_verified",
        }])
        self.recorder.fixture["connected"] = True
        self.recorder.fixture["rooms"] = [{"id": 42, "live_url": ROOM, "listening": True}]
        status, _ = self.request("POST", "/api/accounts/fixture-legacy/monitor", {"enabled": False})
        self.assertEqual(status, 200)
        status, _ = self.request("DELETE", "/api/accounts/fixture-legacy")
        self.assertEqual(status, 200)
        self.assertEqual(self.app.read_accounts(), [])
        self.assertEqual(self.recorder.fixture["mutations"], [])

    def test_candidate_resolution_failure_has_a_persisted_reason_and_does_not_start(self):
        self.enable_simulated_monitoring()
        candidate = "https://v.douyin.com/SyntheticFixture/"
        self.app.write_accounts([{
            "id": "fixture-unparsed", "name": candidate, "handle": candidate,
            "type": "own", "roomUrl": "", "monitoring": False,
        }])
        with mock.patch.object(self.app, "normalize_profile_link",
                               side_effect=self.app.ProfileLookupError("fixture link could not be resolved")):
            status, _ = self.request("POST", "/api/accounts/fixture-unparsed/monitor", {"enabled": True})
        self.assertEqual(status, 400)
        failed = self.snapshot("fixture-unparsed")
        self.assertEqual(failed["name"], "")
        self.assertEqual(failed["nicknameStatus"], "error")
        self.assertEqual(failed["profileLinkError"], "invalid_link")
        self.assertNotIn("fixture link could not be resolved", failed["nicknameReason"])
        self.assertFalse(failed["monitoring"])
        self.resolver.assert_not_called()
        self.assertEqual(self.recorder.fixture["mutations"], [])


if __name__ == "__main__":
    unittest.main()
