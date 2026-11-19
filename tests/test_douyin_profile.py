import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from douyin_profile import ProfileLookupError, normalize_profile_link


PROFILE_ID = "MS4wLjABAAAA1234567890"


class FakeResponse:
    def __init__(self, body=b"", url=""):
        self.body = body
        self.url = url

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return None

    def read(self, size=-1):
        return self.body[:size]

    def geturl(self):
        return self.url


class FakeOpener:
    def __init__(self, response):
        self.response = response
        self.request = None

    def open(self, request, timeout):
        self.request = request
        self.timeout = timeout
        return self.response


class DouyinProfileTests(unittest.TestCase):
    def test_normalizes_standard_and_shared_profile_links(self):
        expected = {"secUserId": PROFILE_ID, "profileUrl": f"https://www.douyin.com/user/{PROFILE_ID}"}
        self.assertEqual(normalize_profile_link(f"https://www.douyin.com/user/{PROFILE_ID}/?from=share"), expected)
        self.assertEqual(normalize_profile_link(f"https://douyin.com/share/user/{PROFILE_ID}#tab"), expected)
        self.assertEqual(normalize_profile_link(f"https://www.iesdouyin.com/share/user/{PROFILE_ID}?from=copy"), expected)

    def test_resolves_douyin_short_link_and_rejects_external_redirect(self):
        expected_url = f"https://www.douyin.com/user/{PROFILE_ID}"
        opener = FakeOpener(FakeResponse(url=expected_url))
        self.assertEqual(normalize_profile_link("长按复制此条消息查看主页 https://v.douyin.com/AbCdEf/ 2@5.com :4pm", opener), {
            "secUserId": PROFILE_ID, "profileUrl": expected_url,
        })
        self.assertEqual(opener.timeout, 10)
        self.assertEqual(opener.request.full_url, "https://v.douyin.com/AbCdEf/")
        with self.assertRaisesRegex(ProfileLookupError, "抖音"):
            normalize_profile_link("https://v.douyin.com/AbCdEf/", FakeOpener(FakeResponse(url="https://127.0.0.1/user/anything")))

    def test_rejects_unsafe_hosts_and_non_profile_paths(self):
        for url in (
            "http://www.douyin.com/user/" + PROFILE_ID,
            "https://douyin.com.attacker.example/user/" + PROFILE_ID,
            "https://www.douyin.com.evil/user/" + PROFILE_ID,
            "https://user:pass@www.douyin.com/user/" + PROFILE_ID,
            "https://www.douyin.com/video/123456789",
        ):
            with self.subTest(url=url), self.assertRaises(ProfileLookupError):
                normalize_profile_link(url)

if __name__ == "__main__":
    unittest.main()
