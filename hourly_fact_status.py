"""Read-only local delivery status for the manual hourly fact table."""

import json
import sqlite3
import time
from contextlib import closing
from pathlib import Path


def hourly_fact_status(root, now_ms=None):
    root = Path(root)
    result = {"enabled": False, "verified": False, "configured": False,
              "mode": "manual_only", "schemaVersion": None, "delivered": 0, "pending": 0, "deferred": 0,
              "lastSuccess": None, "nextRetry": None, "error": None}
    try:
        typed = root / "hourly-fact-table-v2.json"
        if typed.exists() or typed.is_symlink():
            location, name, version = typed, "小时事实表（数字日期）", 2
        else:
            location, name, version = root / "hourly-fact-table.json", "小时事实表", 1
            if not location.exists() and not location.is_symlink():
                return result
        if location.is_symlink() or not location.is_file() or location.stat().st_size > 4096:
            raise ValueError("invalid location")
        data = json.loads(location.read_text(encoding="utf-8"))
        if (not isinstance(data, dict) or data.get("tableName") != name or
                type(data.get("schemaVersion")) is not int or data["schemaVersion"] != version):
            raise ValueError("invalid location")
        app_token, table_id = data["appToken"], data["tableId"]
        if not all(isinstance(value, str) and value.isascii() and value.replace("_", "").replace("-", "").isalnum()
                   for value in (app_token, table_id)):
            raise ValueError("invalid destination")
        result["configured"] = True
        result["schemaVersion"] = version
        cache = root / "hourly-fact-delivery.sqlite"
        if not cache.is_file():
            return result
        if cache.is_symlink():
            raise ValueError("invalid cache")
        destination = f"{app_token}:{table_id}"
        uri = cache.resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=1)) as db:
            result["delivered"], result["lastSuccess"] = db.execute(
                "SELECT COUNT(*), MAX(delivered_at) FROM delivery WHERE destination=?", (destination,)).fetchone()
            now = int(time.time() * 1000) if now_ms is None else now_ms
            result["pending"], result["deferred"], retry, failures = db.execute(
                "SELECT COUNT(*), COALESCE(SUM(retry_at > ?), 0), "
                "MIN(CASE WHEN retry_at > ? THEN retry_at END), COALESCE(SUM(error != ''), 0) "
                "FROM attempt WHERE destination=?", (now, now, destination)).fetchone()
            if retry is not None:
                result["nextRetry"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(retry / 1000))
            if failures:
                result["error"] = "最近一次小时交付失败，请在本机检查待同步状态"
    except (OSError, ValueError, KeyError, sqlite3.Error):
        result["error"] = "本机小时交付状态读取失败"
    return result
