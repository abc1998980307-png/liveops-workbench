import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from hourly_fact_status import hourly_fact_status


class HourlyFactStatusTests(unittest.TestCase):
    def test_unconfigured_is_disabled_and_does_not_create_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.assertEqual(hourly_fact_status(root)["mode"], "manual_only")
            self.assertFalse(hourly_fact_status(root)["enabled"])
            self.assertFalse(hourly_fact_status(root)["verified"])
            self.assertFalse((root / "hourly-fact-delivery.sqlite").exists())

    def test_reads_only_selected_destination_and_redacts_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "hourly-fact-table.json").write_text(json.dumps({
                "tableName": "小时事实表", "schemaVersion": 1,
                "appToken": "appSynthetic", "tableId": "tblSynthetic"}), encoding="utf-8")
            cache = root / "hourly-fact-delivery.sqlite"
            with sqlite3.connect(cache) as db:
                db.executescript("""
                    CREATE TABLE delivery (destination TEXT, delivered_at TEXT);
                    CREATE TABLE attempt (destination TEXT, retry_at INTEGER, error TEXT);
                """)
                db.execute("INSERT INTO delivery VALUES (?,?)", ("appSynthetic:tblSynthetic", "2026-11-17T01:00:00.000Z"))
                db.execute("INSERT INTO delivery VALUES (?,?)", ("other:table", "2026-11-17T02:00:00.000Z"))
                db.execute("INSERT INTO attempt VALUES (?,?,?)", ("appSynthetic:tblSynthetic", 2000000000000, "private detail"))
                db.execute("INSERT INTO attempt VALUES (?,?,?)", ("other:table", 2000000000000, "other detail"))
            result = hourly_fact_status(root, now_ms=1900000000000)
            self.assertEqual((result["delivered"], result["pending"], result["deferred"]), (1, 1, 1))
            self.assertEqual(result["lastSuccess"], "2026-11-17T01:00:00.000Z")
            self.assertIsNotNone(result["nextRetry"])
            self.assertNotIn("private detail", result["error"])
            self.assertFalse(result["enabled"])
            self.assertFalse(result["verified"])


if __name__ == "__main__":
    unittest.main()
