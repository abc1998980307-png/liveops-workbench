import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server
import visible_profile


PROFILE_ID = "Synthetic_Profile_001"
PROFILE_URL = f"https://www.douyin.com/user/{PROFILE_ID}"
ROOM = "https://live.douyin.com/000000000000001"
NOW = 1_800_000_000
LIVE = {"status": "live", "reason": "room_verified", "nickname": "Fixture Nickname",
        "roomUrl": ROOM, "roomOwnerVerified": True}


class ProfileMonitorTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        directory = stack.enter_context(tempfile.TemporaryDirectory())
        stack.enter_context(mock.patch.object(server, "ACCOUNT_FILE", Path(directory) / "accounts.json"))
        stack.enter_context(mock.patch.object(server, "PROFILE_AUTO_READ_ENABLED", True))
        stack.enter_context(mock.patch.object(server, "PROFILE_RECORDER_SYNC_ENABLED", False))
        self.recorder = stack.enter_context(mock.patch.object(server, "service_request", return_value=[]))
        self.resolver = stack.enter_context(mock.patch.object(server, "resolve_profile_state", return_value=LIVE))
        server.write_accounts([{
            "id": "fixture-account", "name": PROFILE_ID, "handle": PROFILE_ID,
            "profileUrl": PROFILE_URL, "secUserId": PROFILE_ID, "monitoring": True,
        }])

    def tick(self, **fields):
        server.profile_monitor_tick(now=NOW, **fields)
        return server.read_accounts()[0]

    def test_reading_without_recorder_flag_never_contacts_recorder(self):
        saved = self.tick()
        self.assertEqual(saved["profileStatus"], "live")
        self.assertEqual(saved["roomUrl"], ROOM)
        self.assertEqual(saved["name"], "Fixture Nickname")
        self.assertEqual(saved["profileLastCheck"], "2027-01-15T08:00:00+00:00")
        self.recorder.assert_not_called()

    def test_recorder_flag_alone_cannot_start_either_workflow(self):
        with mock.patch.object(server, "PROFILE_AUTO_READ_ENABLED", False), \
             mock.patch.object(server, "PROFILE_RECORDER_SYNC_ENABLED", True):
            self.tick()
        self.resolver.assert_not_called()
        self.recorder.assert_not_called()

    def test_live_marker_with_unverified_room_never_contacts_recorder(self):
        self.resolver.return_value = {**LIVE, "reason": "live_marker"}
        with mock.patch.object(server, "PROFILE_RECORDER_SYNC_ENABLED", True):
            saved = self.tick()
        self.assertEqual(saved["profileStatus"], "live")
        self.assertFalse(saved.get("roomUrl"))
        self.recorder.assert_not_called()

    def test_missing_status_does_not_retire_previous_room(self):
        self.resolver.return_value = {**LIVE, "status": "unknown", "reason": "live_unconfirmed"}
        server.write_accounts([{**server.read_accounts()[0], "roomUrl": ROOM, "profileSyncedRoomUrl": ROOM}])
        with mock.patch.object(server, "PROFILE_RECORDER_SYNC_ENABLED", True):
            saved = self.tick()
        self.assertEqual(saved["profileStatus"], "unknown")
        self.assertEqual(saved["profileNickname"], "Fixture Nickname")
        self.recorder.assert_not_called()

    def test_verified_new_room_retires_idle_previously_synchronized_room(self):
        previous = "https://live.douyin.com/000000000000002"
        server.write_accounts([{**server.read_accounts()[0], "roomUrl": previous, "profileManagedRoomUrls": [previous]}])
        self.recorder.return_value = [{"id": 1, "live_url": previous, "listening": True}]
        with mock.patch.object(server, "PROFILE_RECORDER_SYNC_ENABLED", True):
            saved = self.tick()
        self.assertEqual(saved["profileManagedRoomUrls"], [previous, ROOM])
        self.assertEqual(saved["retiredRoomUrls"], [previous])
        self.recorder.assert_any_call(server.BGO, path="/api/lives/1/stop", timeout=10)

    def test_existing_recorder_room_stays_unowned_whether_paused_or_listening(self):
        initial = server.read_accounts()[0]
        for listening in (False, True):
            with self.subTest(listening=listening), mock.patch.object(server, "PROFILE_RECORDER_SYNC_ENABLED", True):
                server.write_accounts([initial])
                self.recorder.reset_mock()
                self.recorder.return_value = [{"id": 1, "live_url": ROOM, "listening": listening}]
                saved = self.tick()
                self.assertNotIn("profileManagedRoomUrls", saved)
                self.recorder.assert_called_once_with(server.BGO, path="/api/lives", timeout=5)

    def test_room_rotation_never_stops_a_legacy_possible_adoption(self):
        previous = "https://live.douyin.com/000000000000002"
        server.write_accounts([{**server.read_accounts()[0], "roomUrl": previous, "profileSyncedRoomUrl": previous}])
        self.recorder.return_value = [{"id": 1, "live_url": previous, "listening": True}]
        with mock.patch.object(server, "PROFILE_RECORDER_SYNC_ENABLED", True):
            saved = self.tick()
        self.assertEqual(saved["profileManagedRoomUrls"], [ROOM])
        self.assertEqual(self.recorder.call_args_list, [
            mock.call(server.BGO, path="/api/lives", timeout=5),
            mock.call(server.BGO, method="POST", path="/api/lives", payload=[{"url": ROOM, "listen": True}], timeout=15),
        ])

    def test_not_due_account_is_not_polled(self):
        server.write_accounts([{**server.read_accounts()[0], "profileNextCheckAt": "2035-01-01T00:00:00+00:00"}])
        self.tick()
        self.resolver.assert_not_called()

    def test_pause_resume_or_rebind_during_read_discards_stale_result(self):
        for changes in ({"monitoring": False}, {"profileRevision": "fixture-new-revision"},
                        {"secUserId": "Synthetic_Profile_002"}):
            with self.subTest(changes=changes):
                def rebind(_sec):
                    server.write_accounts([{**server.read_accounts()[0], **changes}])
                    return LIVE

                account = server.read_accounts()[0]
                with mock.patch.object(server, "PROFILE_RECORDER_SYNC_ENABLED", True):
                    saved = self.tick(resolver=rebind)
                self.assertNotIn("profileLastCheck", saved)
                self.recorder.assert_not_called()
                server.write_accounts([account])

    def test_lookup_failure_retains_only_reason_and_later_retry(self):
        self.resolver.side_effect = RuntimeError("FIXTURE_PRIVATE_BROWSER_ERROR")
        saved = self.tick()
        self.assertEqual(saved["profileStatus"], "unknown")
        self.assertEqual(saved["profileReason"], "read_failed")
        self.assertNotIn("FIXTURE_PRIVATE_BROWSER_ERROR", server.ACCOUNT_FILE.read_text())
        self.assertEqual(saved["profileNextCheckAt"], "2027-01-15T08:02:00+00:00")

    def test_bridge_checks_its_own_gate_before_discovering_the_runtime(self):
        with mock.patch.object(visible_profile, "discover_node") as node, \
             mock.patch.object(visible_profile, "discover_playwright") as playwright, \
             mock.patch.object(visible_profile.subprocess, "run") as run:
            for value in ("", "true", "01", "1 "):
                with self.subTest(value=value), mock.patch.dict(os.environ, {"LIVEOPS_PROFILE_AUTO_READ": value}):
                    self.assertEqual(visible_profile.resolve_profile_state(PROFILE_ID)["reason"], "auto_read_disabled")
        node.assert_not_called()
        playwright.assert_not_called()
        run.assert_not_called()

    def test_bridge_passes_identifier_outside_command_line_and_discards_failed_output(self):
        with mock.patch.dict(os.environ, {"LIVEOPS_PROFILE_AUTO_READ": "1"}), \
             mock.patch.object(visible_profile, "discover_node", return_value="fixture-node"), \
             mock.patch.object(visible_profile, "discover_playwright", return_value="fixture-module"), \
             mock.patch.object(visible_profile.subprocess, "run", side_effect=subprocess.TimeoutExpired([], 45)) as run:
            result = visible_profile.resolve_profile_state(PROFILE_ID)
        self.assertEqual((result["status"], result["reason"]), ("unknown", "read_failed"))
        args, kwargs = run.call_args
        self.assertNotIn(PROFILE_ID, args[0])
        self.assertEqual(kwargs["input"], PROFILE_ID + "\n")
        self.assertEqual(kwargs["stderr"], subprocess.DEVNULL)


if __name__ == "__main__":
    unittest.main()
