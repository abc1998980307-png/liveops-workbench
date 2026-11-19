"""Run the visible profile reader without a collector connection."""

import json
import os
import re
import subprocess
from pathlib import Path

from rpa_bridge import discover_node, discover_playwright


READER = Path(__file__).resolve().parent / "rpa" / "douyin-visible-profile-reader.mjs"
ROOM_URL = re.compile(r"https://live\.douyin\.com/[0-9]{1,30}")
REASONS = {
    "live_marker": "live",
    "room_verified": "live",
    "offline_explicit": "offline",
    "live_unconfirmed": "unknown",
    "state_conflict": "unknown",
    "owner_conflict": "unknown",
    "owner_missing": "unknown",
    "page_mismatch": "unknown",
    "access_restricted": "unknown",
    "page_unavailable": "unknown",
    "browser_unavailable": "unknown",
    "auto_read_disabled": "unknown",
    "read_failed": "unknown",
    "invalid_profile": "unknown",
    "room_owner_unverified": "unknown",
    "room_owner_conflict": "unknown",
    "room_not_live": "unknown",
}
READ_FAILURES = {"page_mismatch", "access_restricted", "page_unavailable", "browser_unavailable", "read_failed", "invalid_profile"}


def checked_result(value, sec_user_id):
    value = value if isinstance(value, dict) else {}
    reason = value.get("reason")
    if not isinstance(reason, str) or reason not in REASONS or REASONS[reason] != value.get("status"):
        reason = "read_failed"
    nickname = value.get("nickname")
    nickname = nickname.strip() if isinstance(nickname, str) else ""
    if (reason in {"browser_unavailable", "auto_read_disabled", "read_failed", "invalid_profile"}
            or nickname.casefold() == sec_user_id.casefold() or len(nickname) > 100):
        nickname = ""
    room_url = value.get("roomUrl")
    verified = (reason == "room_verified" and value.get("roomOwnerVerified") is True
                and isinstance(room_url, str) and ROOM_URL.fullmatch(room_url) is not None)
    if reason == "room_verified" and not verified:
        reason = "state_conflict"
    return {"status": REASONS[reason], "reason": reason, "nickname": nickname,
            "roomUrl": room_url if verified else None, "roomOwnerVerified": verified}


def resolve_profile_state(sec_user_id):
    """Pass the identifier over a private one-shot pipe and discard raw errors."""
    if os.environ.get("LIVEOPS_PROFILE_AUTO_READ") != "1":
        return checked_result({"status": "unknown", "reason": "auto_read_disabled"}, sec_user_id)
    try:
        node, playwright = discover_node(), discover_playwright()
    except (OSError, RuntimeError):
        return checked_result({"status": "unknown", "reason": "browser_unavailable"}, sec_user_id)
    env = dict(os.environ, LIVEOPS_PLAYWRIGHT_MODULE=playwright)
    for key in ("DEBUG", "NODE_DEBUG", "NODE_DEBUG_NATIVE", "NODE_OPTIONS", "PWDEBUG"):
        env.pop(key, None)
    try:
        process = subprocess.run([node, str(READER)], input=sec_user_id + "\n", text=True,
                                 encoding="utf-8", stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                 env=env, timeout=45, check=True)
        return checked_result(json.loads(process.stdout), sec_user_id)
    except (OSError, ValueError, subprocess.SubprocessError):
        return checked_result(None, sec_user_id)
