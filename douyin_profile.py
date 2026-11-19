"""Normalize a Douyin profile link supplied for manual account binding."""

import re
import urllib.error
import urllib.parse
import urllib.request


PROFILE_HOSTS = {"www.douyin.com", "douyin.com", "www.iesdouyin.com", "iesdouyin.com"}
SHORT_LINK_HOSTS = {"v.douyin.com"}
REDIRECT_HOSTS = PROFILE_HOSTS | SHORT_LINK_HOSTS
PROFILE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{10,200}$")
URL_RE = re.compile(r"https?://[^\s<>\"']+", re.IGNORECASE)
USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


class ProfileLookupError(RuntimeError):
    pass


def _validate_douyin_url(value):
    parsed = urllib.parse.urlsplit(value)
    try:
        port = parsed.port
    except ValueError as error:
        raise ProfileLookupError("主页链接格式无效") from error
    if (parsed.scheme != "https" or parsed.hostname not in REDIRECT_HOSTS
            or parsed.username or parsed.password or port not in (None, 443)):
        raise ProfileLookupError("请粘贴抖音主页链接或 v.douyin.com 分享短链")
    return parsed


class _DouyinRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, file_pointer, code, message, headers, new_url):
        parsed = urllib.parse.urlsplit(new_url)
        if (parsed.scheme != "https" or parsed.hostname not in REDIRECT_HOSTS
                or parsed.username or parsed.password or parsed.port not in (None, 443)):
            raise ProfileLookupError("主页短链跳转到了非抖音域名，已拒绝访问")
        _validate_douyin_url(new_url)
        return super().redirect_request(request, file_pointer, code, message, headers, new_url)


def _profile_id_from_url(value):
    parsed = _validate_douyin_url(value)
    if parsed.hostname not in PROFILE_HOSTS:
        return None
    path = urllib.parse.unquote(parsed.path)
    match = re.fullmatch(r"/(?:user|share/user)/([A-Za-z0-9_-]{10,200})/?", path)
    if not match or not PROFILE_ID_RE.fullmatch(match.group(1)):
        raise ProfileLookupError("没有识别到抖音主页 ID，请复制个人主页分享链接")
    return match.group(1)


def normalize_profile_link(value, opener=None):
    if not isinstance(value, str) or len(value.strip()) > 2048:
        raise ProfileLookupError("主页链接无效")
    value = value.strip()
    candidates = [match.rstrip(".,，。!?！？;；:：)]}》") for match in URL_RE.findall(value)]
    if candidates:
        if len(candidates) != 1:
            raise ProfileLookupError("请只粘贴一个抖音主页链接")
        value = candidates[0]
    parsed = _validate_douyin_url(value)
    if parsed.hostname in PROFILE_HOSTS:
        sec_user_id = _profile_id_from_url(value)
    else:
        request = urllib.request.Request(value, headers={
            "User-Agent": USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        })
        redirect_opener = opener or urllib.request.build_opener(_DouyinRedirectHandler)
        try:
            with redirect_opener.open(request, timeout=10) as response:
                final_url = response.geturl()
        except ProfileLookupError:
            raise
        except (OSError, urllib.error.URLError, TimeoutError) as error:
            raise ProfileLookupError("无法解析抖音主页短链，请粘贴主页完整链接") from error
        final = _validate_douyin_url(final_url)
        if final.hostname not in PROFILE_HOSTS:
            raise ProfileLookupError("主页短链没有跳转到抖音个人主页")
        sec_user_id = _profile_id_from_url(final_url)
    canonical = "https://www.douyin.com/user/" + urllib.parse.quote(sec_user_id, safe="")
    return {"secUserId": sec_user_id, "profileUrl": canonical}
