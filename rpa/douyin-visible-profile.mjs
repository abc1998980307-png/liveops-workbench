export const PROFILE_ORIGIN = 'https://www.douyin.com';
export const ROOM_ORIGIN = 'https://live.douyin.com';
export const PROFILE_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;

export const unknownVisibleProfile = reason => ({
  status: 'unknown', nickname: '', roomUrl: null, roomOwnerVerified: false, reason,
});

// Playwright serializes this function into the page. Keep it self-contained and
// return only the fields needed for the decision, never a page fragment.
export function visibleProfilePageSnapshot({ expectedSecUserId, profileUrl, roomUrl = null, phase = 'profile' }) {
  const state = reason => ({ reason, nickname: '', live: false, offline: false, roomUrl: null, ownerVerified: false });
  const current = new URL(location.href);
  const expected = new URL(phase === 'room' ? roomUrl : profileUrl);
  const samePage = (a, b) => a.origin === b.origin && !a.username && !a.password &&
    a.pathname.replace(/\/$/, '') === b.pathname.replace(/\/$/, '');
  const path = current.pathname;
  if (/\/(?:login|signin|passport|captcha|challenge|verify|security-check)(?:\/|$)/i.test(path))
    return state('access_restricted');
  if (!samePage(current, expected)) return state('page_mismatch');

  const normalize = value => value.replace(/\s+/gu, ' ').trim();
  const excluded = 'script, style, template, noscript, nav, aside, article, [role=navigation], [role=feed], ' +
    '[data-e2e*="recommend" i], [data-e2e*="comment" i], [data-e2e*="related" i]';
  const visuallyPresent = el => {
    if (!el?.isConnected) return false;
    for (let node = el; node; node = node.parentElement) {
      if (node.matches('[hidden], [aria-hidden="true"], [inert]')) return false;
      const style = getComputedStyle(node);
      if (style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility) ||
          Number(style.opacity) === 0 || style.contentVisibility === 'hidden' ||
          /\bopacity\(\s*0(?:%|\.0+%?)?\s*\)/i.test(style.filter || '') ||
          // A clipped label may be present for screen readers but never painted.
          (style.clip && style.clip !== 'auto') || (style.clipPath && style.clipPath !== 'none')) return false;
    }
    return true;
  };
  const renderedRects = (rects, el, requireWhole = false) => {
    let [left, top, right, bottom] = [0, 0, innerWidth, innerHeight];
    for (let node = el; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.overflowX && style.overflowX !== 'visible') {
        const { left: x, right: x2 } = node.getBoundingClientRect();
        [left, right] = [Math.max(left, x), Math.min(right, x2)];
      }
      if (style.overflowY && style.overflowY !== 'visible') {
        const { top: y, bottom: y2 } = node.getBoundingClientRect();
        [top, bottom] = [Math.max(top, y), Math.min(bottom, y2)];
      }
    }
    if (left >= right || top >= bottom) return false;
    const boxes = [...rects].filter(rect => rect.width > 0 && rect.height > 0);
    return requireWhole ? boxes.length > 0 && boxes.every(rect =>
      rect.left >= left && rect.top >= top && rect.right <= right && rect.bottom <= bottom) :
      boxes.some(rect => rect.right > left && rect.bottom > top && rect.left < right && rect.top < bottom);
  };
  const inViewport = el => visuallyPresent(el) && renderedRects(el.getClientRects(), el);
  const cleanScope = (el, scope) => {
    const blocked = el.closest(excluded);
    return !blocked || (!scope.contains(blocked) && !blocked.contains(scope));
  };
  const renderedText = (el, scope = el) => {
    if (!inViewport(el) || !cleanScope(el, scope)) return '';
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const chunks = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!visuallyPresent(node.parentElement) || !cleanScope(node.parentElement, scope))
        continue;
      const textStyle = getComputedStyle(node.parentElement);
      const transparent = /^(?:transparent|rgba\([^,]+,[^,]+,[^,]+,\s*0\))$/i;
      if (textStyle.fontSize === '0px' || transparent.test(textStyle.color) || transparent.test(textStyle.webkitTextFillColor))
        continue;
      range.selectNodeContents(node);
      const rects = range.getClientRects();
      if (!renderedRects(rects, node.parentElement)) continue;
      if (!renderedRects(rects, node.parentElement, true)) return '';
      chunks.push(node.nodeValue);
    }
    return normalize(chunks.join(''));
  };
  const visible = (scope, selector) => [...scope.querySelectorAll(selector)].filter(el =>
    inViewport(el) && (scope === document ? !el.closest(excluded) : cleanScope(el, scope)));

  const wallLabels = /登录后观看|登录后查看|请先登录|扫码登录|安全验证|验证码|访问受限|访问过于频繁|请求过于频繁|暂无权限|无权访问|拒绝访问/;
  const blocking = '[role=dialog], dialog, [aria-modal="true"], main > [role=alert], ' +
    '[data-e2e="login-wall"], [data-e2e="captcha"], [data-e2e="security-challenge"], [data-e2e="access-denied"]';
  if (visible(document, blocking).some(el => wallLabels.test(renderedText(el)))) return state('access_restricted');

  // These are supported candidate markers, not verified live-site selectors.
  const rootSelector = phase === 'room' ? '[data-e2e="live-room-owner"], [data-e2e="live-host"]' :
    '[data-e2e="user-info"], [data-e2e="user-profile-header"]';
  const scopes = visible(document, rootSelector);
  if (scopes.length !== 1) return state(scopes.length ? 'owner_conflict' : 'owner_missing');
  const scope = scopes[0];

  const liveWords = /^(?:当前正在直播|正在直播|直播中)$/;
  const offlineWords = /^(?:当前未开播|当前未在直播)$/;
  const oppositeWords = /^(?:当前未开播|当前未在直播|未在直播|不在直播|未开播|暂未开播|已下播|直播已结束|直播预告|直播回放|回放中)$/;
  const markers = visible(scope, phase === 'room' ?
    '[data-e2e="user-live-status"], [data-e2e="live-status"]' : '[data-e2e="user-live-status"]')
    .map(el => renderedText(el, scope));
  const live = markers.some(text => liveWords.test(text));
  const offline = markers.some(text => offlineWords.test(text));
  const opposed = markers.some(text => oppositeWords.test(text));
  const conflict = live && opposed;

  const link = el => {
    try {
      const url = new URL(el.href);
      return url.protocol === 'https:' && !url.username && !url.password ? url : null;
    } catch { return null; }
  };
  const profile = new URL(profileUrl);
  const ownerLinks = visible(scope, 'a[href]').filter(el => renderedText(el, scope)).map(link)
    .filter(url => url?.origin === profile.origin && /^\/user\/[A-Za-z0-9_-]{10,200}\/?$/.test(url.pathname));
  if (phase === 'room') {
    const ownerVerified = ownerLinks.length === 1 && samePage(ownerLinks[0], profile);
    return { ...state(conflict ? 'state_conflict' : !ownerVerified ?
      (ownerLinks.length ? 'room_owner_conflict' : 'room_owner_unverified') :
      !live ? (opposed ? 'room_not_live' : 'live_unconfirmed') : 'room_verified'),
      live: live && !conflict, ownerVerified };
  }
  if (ownerLinks.some(url => !samePage(url, profile))) return state('owner_conflict');

  const names = visible(scope, '[data-e2e="user-nickname"], h1')
    .filter(el => !el.closest('a[href], button, [role=button]'));
  const nicknameCandidates = names.filter(el => !names.some(other => other !== el && el.contains(other)))
    .map(el => renderedText(el, scope)).filter(Boolean);
  const candidate = nicknameCandidates.length === 1 ? nicknameCandidates[0] : '';
  const candidateKey = candidate.normalize('NFKC').replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/gu, '');
  const nickname = candidate.length <= 100 && candidateKey.toLowerCase() !== expectedSecUserId.toLowerCase() &&
    !/^(?:[A-Za-z0-9_-]{24,}$|\d+$|@|https?:|抖音号|用户\s*ID|(?:个人主页|抖音|主页|作品|推荐|直播)$)/iu.test(candidateKey) ? candidate : '';

  const roomCandidates = visible(scope, 'a[href]').filter(el =>
    /^(?:进入直播间|去直播间|正在直播|当前正在直播|直播中)$/.test(renderedText(el, scope)))
    .map(link).filter(url => url?.origin === 'https://live.douyin.com' && /^\/\d{1,30}\/?$/.test(url.pathname));
  const roomUrls = new Set(roomCandidates.map(url => url.origin + url.pathname.replace(/\/$/, '')));
  const anyConflict = conflict || roomUrls.size > 1 || (offline && roomUrls.size > 0);
  return { ...state(anyConflict ? 'state_conflict' : live ? 'live_marker' : offline ? 'offline_explicit' : 'live_unconfirmed'),
    nickname, live: live && !anyConflict, offline: offline && !anyConflict,
    roomUrl: !opposed && roomUrls.size === 1 ? [...roomUrls][0] : null };
}
