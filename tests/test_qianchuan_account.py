import json
import stat
import tempfile
import unittest
from pathlib import Path

from qianchuan_account import QianchuanAccountStore


class QianchuanAccountStoreTests(unittest.TestCase):
    def test_local_account_survives_reopen_without_exposing_id(self):
        with tempfile.TemporaryDirectory() as directory:
            account_id = "7" * 12
            store = QianchuanAccountStore(directory)
            result = store.save({"name": "演示户", "accountId": account_id})
            self.assertEqual(result, {"configured": True, "name": "演示户", "maskedId": "********7777"})
            self.assertNotIn(account_id, str(result))
            self.assertEqual(stat.S_IMODE(store.path.stat().st_mode), 0o600)
            reopened = QianchuanAccountStore(directory)
            self.assertEqual(reopened.state(), result)
            self.assertEqual(reopened.current_id(), account_id)
            self.assertEqual(reopened.save({"name": "新户名", "accountId": ""})["maskedId"], result["maskedId"])
            self.assertEqual(reopened.clear()["configured"], False)
            self.assertFalse(Path(directory, "qianchuan-current-account.json").exists())
            with self.assertRaisesRegex(ValueError, "填写并保存户 ID"):
                reopened.current_id()

    def test_rejects_invalid_values(self):
        with tempfile.TemporaryDirectory() as directory:
            store = QianchuanAccountStore(directory)
            for value in ({"name": "", "accountId": ""}, {"name": "x", "accountId": "not numeric"},
                          {"name": "x\n", "accountId": ""}):
                with self.subTest(value=value), self.assertRaises(ValueError):
                    store.save(value)
            self.assertFalse(store.path.exists())
            store.save({"name": "仅名称", "accountId": ""})
            with self.assertRaisesRegex(ValueError, "填写并保存户 ID"):
                store.current_id()

    def test_preserves_explicit_connection_mapping_when_current_selection_changes(self):
        with tempfile.TemporaryDirectory() as directory:
            store = QianchuanAccountStore(directory)
            mappings = {"connection-one": "10", "connection-two": "20"}
            result = store.save({"name": "演示户", "accountId": "30", "accountMappings": mappings})
            self.assertNotIn("accountMappings", result)
            store.save({"name": "另一演示户", "accountId": "40"})
            saved = json.loads(store.path.read_text())
            self.assertEqual(saved["accountMappings"], mappings)
            self.assertEqual(saved["accountId"], "40")
            with self.assertRaisesRegex(ValueError, "映射格式无效"):
                store.save({"name": "无效映射", "accountMappings": {"connection-one": 10}})


if __name__ == "__main__":
    unittest.main()
