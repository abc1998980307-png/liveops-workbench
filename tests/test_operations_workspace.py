import http.client
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server
from operations_workspace import OperationsWorkspace, WorkspaceError


class OperationsWorkspaceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = OperationsWorkspace(self.temp.name)

    def test_local_records_upsert_and_keep_related_ids(self):
        member = self.store.save("teamMembers", {"name":"主播甲", "role":"主播", "active":True})
        shift = self.store.save("shifts", {"date":"2026-11-11", "memberId":member["id"], "role":"主播",
                                             "start":"10:00", "end":"12:00", "status":"planned"})
        store = self.store.save("stores", {"name":"示例店铺", "platform":"douyin", "active":True})
        product = self.store.save("products", {"storeId":store["id"], "name":"商品甲", "price":"12.50", "status":"active"})
        brand = self.store.save("brands", {"name":"品牌甲", "storeId":store["id"], "active":True})
        goal = self.store.save("goals", {"date":"2026-11-11", "account":"直播号甲", "targetGmv":"10000", "targetOrders":"50"})

        snapshot = OperationsWorkspace(self.temp.name).snapshot()
        self.assertEqual(len(snapshot["teamMembers"]), 1)
        self.assertEqual(snapshot["shifts"][0]["memberId"], member["id"])
        self.assertEqual(snapshot["products"][0]["storeId"], store["id"])
        self.assertEqual(snapshot["brands"][0]["storeId"], store["id"])
        self.assertEqual(snapshot["goals"][0]["id"], goal["id"])
        self.assertEqual(product["price"], "12.50")
        self.assertEqual(shift["status"], "planned")
        self.assertEqual(brand["name"], "品牌甲")

    def test_update_preserves_id_and_creation_time(self):
        created = self.store.save("teamMembers", {"name":"主播甲", "role":"主播", "active":True})
        updated = self.store.save("teamMembers", {"id":created["id"], "name":"主播乙", "role":"主播", "active":False})
        self.assertEqual(updated["id"], created["id"])
        self.assertEqual(updated["createdAt"], created["createdAt"])
        self.assertEqual(updated["name"], "主播乙")
        self.assertFalse(updated["active"])
        self.assertEqual(len(self.store.snapshot()["teamMembers"]), 1)

    def test_delete_records_and_protect_related_entries(self):
        member = self.store.save("teamMembers", {"name":"主播甲", "role":"主播", "active":True})
        shift = self.store.save("shifts", {"date":"2026-11-11", "memberId":member["id"], "role":"主播"})
        store = self.store.save("stores", {"name":"示例店铺", "platform":"douyin", "active":True})
        product = self.store.save("products", {"storeId":store["id"], "name":"商品甲"})
        mapping = self.store.save("accountMappings", {"name":"直播号甲", "sourceAlias":"来源甲",
                                                       "memberId":member["id"], "storeId":store["id"], "active":True})
        with self.assertRaisesRegex(WorkspaceError, "引用"):
            self.store.delete("teamMembers", member["id"])
        with self.assertRaisesRegex(WorkspaceError, "引用"):
            self.store.delete("stores", store["id"])
        self.store.delete("shifts", shift["id"])
        self.store.delete("products", product["id"])
        self.store.delete("accountMappings", mapping["id"])
        self.store.delete("teamMembers", member["id"])
        self.store.delete("stores", store["id"])
        self.assertFalse(any(self.store.snapshot()[key] for key in ("teamMembers", "shifts", "stores", "products", "accountMappings")))

    def test_delete_rejects_invalid_or_missing_id(self):
        with self.assertRaisesRegex(WorkspaceError, "ID 无效"):
            self.store.delete("goals", "not-an-id")
        with self.assertRaisesRegex(WorkspaceError, "不存在"):
            self.store.delete("goals", "00000000-0000-0000-0000-000000000000")

    def test_delete_mapping_requires_source_confirmation_revoke(self):
        mapping = self.store.save("accountMappings", {"name":"直播号甲", "sourceAlias":"来源甲", "active":True})
        confirmation = self.store.confirm_source("a" * 64, "来源甲", mapping["id"], "确认人甲",
                                                 [{"sourceRef":"a" * 64, "sourceAlias":"来源甲"}])
        with self.assertRaisesRegex(WorkspaceError, "撤销确认"):
            self.store.delete("accountMappings", mapping["id"])
        self.store.revoke_source(confirmation["id"], "确认人甲")
        self.store.delete("accountMappings", mapping["id"])

    def test_rejects_invalid_dates_prices_enums_and_missing_relationships(self):
        invalid_records = [
            ("shifts", {"date":"20261111", "memberId":"missing", "role":"主播"}),
            ("shifts", {"date":"2026-11-11", "memberId":"missing", "role":"主播"}),
            ("products", {"storeId":"missing", "name":"商品甲", "price":"1e4", "status":"active"}),
            ("products", {"storeId":"missing", "name":"商品甲", "price":"-1", "status":"active"}),
            ("stores", {"name":"示例店铺", "platform":"unknown", "active":True}),
            ("goals", {"date":"20261111", "account":"直播号甲", "targetGmv":"10000"}),
        ]
        for collection, payload in invalid_records:
            with self.subTest(collection=collection, payload=payload), self.assertRaises(WorkspaceError):
                self.store.save(collection, payload)
        self.assertTrue(all(not rows for rows in self.store.snapshot().values() if isinstance(rows, list)))

    def test_corrupt_file_is_preserved(self):
        original = b'{"schemaVersion":1,"teamMembers":"bad"}'
        self.store.file.write_bytes(original)
        with self.assertRaises(WorkspaceError):
            self.store.snapshot()
        self.assertEqual(self.store.file.read_bytes(), original)


class OperationsWorkspaceHttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.http = server.LocalHTTPServer(("127.0.0.1", 0), server.Handler)
        cls.port = cls.http.server_address[1]
        cls.old_port = server.PORT
        server.PORT = cls.port
        cls.thread = threading.Thread(target=cls.http.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.http.shutdown()
        cls.http.server_close()
        cls.thread.join()
        server.PORT = cls.old_port

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.workspace = OperationsWorkspace(self.temp.name)
        patcher = mock.patch.object(server, "OPERATIONS_WORKSPACE", self.workspace)
        patcher.start()
        self.addCleanup(patcher.stop)

    def request(self, method, path, value=None, origin=None):
        body = json.dumps(value, ensure_ascii=False).encode("utf-8") if value is not None else None
        headers = {"Host":f"127.0.0.1:{self.port}", "Content-Type":"application/json"}
        if origin:
            headers["Origin"] = origin
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        result = response.status, response.read()
        connection.close()
        return result

    def test_local_get_and_post_share_saved_workspace(self):
        status, body = self.request("POST", "/api/operations-workspace/teamMembers",
                                    {"name":"主播甲", "role":"主播", "active":True},
                                    f"http://127.0.0.1:{self.port}")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["record"]["name"], "主播甲")
        status, body = self.request("GET", "/api/operations-workspace")
        self.assertEqual(status, 200)
        self.assertEqual(len(json.loads(body)["teamMembers"]), 1)

    def test_delete_requires_local_origin_and_removes_record(self):
        origin = f"http://127.0.0.1:{self.port}"
        status, body = self.request("POST", "/api/operations-workspace/teamMembers",
                                    {"name":"主播甲", "role":"主播", "active":True}, origin)
        self.assertEqual(status, 200)
        record_id = json.loads(body)["record"]["id"]
        path = f"/api/operations-workspace/teamMembers/{record_id}"
        self.assertEqual(self.request("DELETE", path, origin="https://attacker.example")[0], 403)
        self.assertEqual(self.request("DELETE", path, origin=origin)[0], 200)
        status, body = self.request("GET", "/api/operations-workspace")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["teamMembers"], [])

    def test_static_page_serves_the_operations_module(self):
        status, body = self.request("GET", "/operations-ui.js")
        self.assertEqual(status, 200)
        self.assertIn(b"LiveOperations", body)

    def test_store_page_and_edit_keep_existing_workspace_records(self):
        store = self.workspace.save("stores", {"name": "合成旧店铺", "platform": "wechat", "active": True})
        self.workspace.save("stores", {"name": "合成其他店铺", "platform": "kuaishou"})
        self.workspace.save("products", {"name": "合成商品", "storeId": store["id"]})
        self.workspace.save("brands", {"name": "合成品牌", "storeId": store["id"]})
        self.workspace.save("accountMappings", {"name": "合成账号", "sourceAlias": "合成来源", "storeId": store["id"]})
        before = self.workspace.snapshot()
        path = "/api/operations-workspace"

        status, page = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn(b'id="store-connection"', page)
        self.assertNotIn(b'id="view-operations"', page)
        status, body = self.request("GET", path)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), before)
        self.assertEqual(self.workspace.snapshot(), before)

        origin = f"http://127.0.0.1:{self.port}"
        status, body = self.request("POST", path + "/stores", {
            "id": store["id"], "name": "合成改名店铺", "platform": "wechat",
            "shopId": "fixture-alias", "active": False,
        }, origin)
        self.assertEqual(status, 200)
        edited = json.loads(body)["record"]
        self.assertEqual(edited["id"], store["id"])
        self.assertEqual(edited["createdAt"], store["createdAt"])
        self.assertFalse(edited["active"])

        status, body = self.request("GET", path)
        self.assertEqual(status, 200)
        after = json.loads(body)
        before["stores"][0] = edited
        self.assertEqual(after, before)
        self.assertEqual(OperationsWorkspace(self.temp.name).snapshot(), before)

    def test_foreign_origin_cannot_read_or_write_local_records(self):
        status, _ = self.request("GET", "/api/operations-workspace", origin="https://attacker.example")
        self.assertEqual(status, 403)
        status, _ = self.request("POST", "/api/operations-workspace/teamMembers",
                                 {"name":"主播甲", "role":"主播", "active":True},
                                 origin="https://attacker.example")
        self.assertEqual(status, 403)


if __name__ == "__main__":
    unittest.main()
