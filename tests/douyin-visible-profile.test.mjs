import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import vm from 'node:vm';
import { PROFILE_ORIGIN, ROOM_ORIGIN, visibleProfilePageSnapshot } from '../rpa/douyin-visible-profile.mjs';
import { guardDocumentNavigation, readVisibleProfile, readVisibleProfileEntry } from '../rpa/douyin-visible-profile-reader.mjs';

const fixtureId = 'Synthetic_Fixture_Profile_001';
const otherId = 'Synthetic_Fixture_Profile_002';
const profileUrl = `${PROFILE_ORIGIN}/user/${fixtureId}`;
const roomUrl = `${ROOM_ORIGIN}/000000000000011`;
const fixtureName = '夹具人物·纸月';
const liveMarker = '<span data-e2e="user-live-status">当前正在直播</span>';
const offlineMarker = '<span data-e2e="user-live-status">当前未开播</span>';
const roomEntry = `<a href="${roomUrl}">进入直播间</a>`;
const ownerHeader = (content = '', name = `<h1>${fixtureName}</h1>`) =>
  `<header data-e2e="user-info">${name}${content}</header>`;

test('reader entry checks explicit opt-in before reading input or resolving a profile', async () => {
  const unexpected = () => assert.fail('reader should be disabled');
  for (const value of [undefined, 'true', '01', '1 ']) {
    assert.equal((await readVisibleProfileEntry({
      env: { LIVEOPS_PROFILE_AUTO_READ: value }, read: unexpected, resolve: unexpected,
    })).reason, 'auto_read_disabled');
  }
  const result = await readVisibleProfileEntry({
    env: { LIVEOPS_PROFILE_AUTO_READ: '1' }, read: () => fixtureId, resolve: id => ({ id }),
  });
  assert.deepEqual(result, { id: fixtureId });
});

// Use the standard HTML parser and a deliberately small DOM substitute. This
// evaluates the real page function on fictional markup without a browser or a socket.
const parseHTML = String.raw`
import json, sys
from html.parser import HTMLParser

class FixtureHTML(HTMLParser):
    def __init__(self):
        super().__init__()
        self.stack = [["document", {}, []]]

    def handle_starttag(self, tag, attrs):
        node = [tag, dict(attrs), []]
        self.stack[-1][2].append(node)
        if tag not in ('area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'):
            self.stack.append(node)

    def handle_endtag(self, tag):
        if self.stack[-1][0] != tag:
            raise ValueError('fixture markup must be balanced')
        self.stack.pop()

    def handle_data(self, data):
        self.stack[-1][2].append(data)

parser = FixtureHTML()
parser.feed(sys.stdin.buffer.read().decode('utf-8'))
parser.close()
if len(parser.stack) != 1:
    raise ValueError('fixture markup must be balanced')
print(json.dumps(parser.stack[0]))
`;

const rect = { width: 100, height: 20, left: 20, top: 20, right: 120, bottom: 40 };
const selectorMatches = (element, selector) => selector.split(',').some(part => {
  const [ancestor, child] = part.trim().split(/\s*>\s*/);
  if (child) return selectorMatches(element, child) && Boolean(element.parentElement?.matches(ancestor));
  const [, tag, attributes] = ancestor.match(/^([a-z][a-z\d-]*)?(.*)$/i);
  if (tag && element.tag !== tag.toLowerCase()) return false;
  const attributeRe = /\[([\w-]+)(?:([*]?=)(?:"([^"]*)"|'([^']*)'|([\w-]+))( i)?)?\]/g;
  assert.equal(attributes.replace(attributeRe, ''), '', 'unsupported fixture selector');
  return [...attributes.matchAll(attributeRe)].every(([, key, operator, double, single, bare, insensitive]) => {
    let actual = element.getAttribute(key);
    if (actual === null) return false;
    if (!operator) return true;
    let expected = double ?? single ?? bare;
    if (insensitive) [actual, expected] = [actual.toLowerCase(), expected.toLowerCase()];
    return operator === '*=' ? actual.includes(expected) : actual === expected;
  });
});

function fixtureDom(markup, url) {
  const parsed = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', parseHTML], {
    encoding: 'utf-8', input: markup, timeout: 5000,
  });
  assert.ifError(parsed.error);
  assert.equal(parsed.status, 0, 'failed to parse fictional HTML');
  const makeElement = ([tag, attrs, children], parentElement = null) => {
    const element = {
      tag, parentElement, isConnected: true,
      getAttribute: key => Object.hasOwn(attrs, key) ? (attrs[key] ?? '') : null,
      get href() { return attrs.href ? new URL(attrs.href, url).href : ''; },
      getClientRects: () => attrs['data-fixture-offscreen'] === undefined ? [rect] : [],
      getBoundingClientRect: () => attrs['data-fixture-clipped'] === undefined ? rect :
        { ...rect, right: rect.left + Number(attrs['data-fixture-clipped'] || 0) },
      matches: selector => selectorMatches(element, selector),
      closest: selector => element.matches(selector) ? element : parentElement?.closest(selector) ?? null,
      contains: target => target === element || Boolean(target.parentElement && element.contains(target.parentElement)),
      querySelectorAll: selector => descendants().filter(node => node.matches?.(selector)),
    };
    element.childNodes = children.map(child => typeof child === 'string' ?
      { nodeValue: child, parentElement: element } : makeElement(child, element));
    const descendants = () => element.childNodes.flatMap(child => [child, ...(child.allDescendants?.() ?? [])]);
    element.allDescendants = descendants;
    return element;
  };
  const document = makeElement(JSON.parse(parsed.stdout));
  document.createTreeWalker = root => {
    const nodes = root.allDescendants().filter(node => typeof node.nodeValue === 'string');
    let index = 0;
    return { nextNode: () => nodes[index++] ?? null };
  };
  document.createRange = () => {
    let text;
    return { selectNodeContents: node => { text = node; }, getClientRects: () => text.parentElement.getClientRects() };
  };
  const getComputedStyle = element => {
    const properties = Object.fromEntries((element.getAttribute('style') || '').split(';')
      .map(rule => rule.split(':').map(part => part.trim())).filter(rule => rule.length === 2));
    return { display: properties.display ?? 'block', visibility: properties.visibility ?? 'visible',
      opacity: properties.opacity ?? '1', contentVisibility: properties['content-visibility'] ?? 'visible',
      clip: properties.clip ?? 'auto', clipPath: properties['clip-path'] ?? 'none',
      overflowX: properties.overflow ?? 'visible', filter: properties.filter,
      color: properties.color, webkitTextFillColor: properties['-webkit-text-fill-color'], fontSize: properties['font-size'] };
  };
  return { document, location: new URL(url), getComputedStyle, URL, NodeFilter: { SHOW_TEXT: 4 },
    innerWidth: 1280, innerHeight: 720 };
}

function runInFixture(fn, args, dom) {
  const result = vm.runInNewContext(`(${fn.toString()})(args)`, {
    ...dom, args,
  }, { timeout: 1000 });
  return JSON.parse(JSON.stringify(result));
}

function readHtml(markup, { url = profileUrl, phase = 'profile' } = {}) {
  return runInFixture(visibleProfilePageSnapshot, { expectedSecUserId: fixtureId, profileUrl, roomUrl, phase },
    fixtureDom(markup, url));
}

async function readFixture(profile, room) {
  const markup = new Map([[profileUrl, profile], [roomUrl, room]]);
  const navigations = [];
  let url, dom;
  const page = {
    url: () => url,
    async goto(target) {
      navigations.push(target);
      if (!markup.get(target)) throw new Error('unexpected fixture navigation');
      url = target;
      dom = fixtureDom(markup.get(target), url);
      return { status: () => 200 };
    },
    async evaluate(fn, args) { return runInFixture(fn, args, dom); },
  };
  const result = await readVisibleProfile(page, fixtureId, { renderTimeoutMs: 0, settleMs: 0 });
  assert.ok(navigations.every(target => markup.get(target)), 'only fictional local fixture navigation is allowed');
  return { result, navigations };
}

test('fictional owner header supplies a name without any live evidence; a site login button is harmless', () => {
  const result = readHtml(`<nav><button>登录</button></nav><main>${ownerHeader()}</main>`);
  assert.equal(result.nickname, fixtureName);
  assert.equal(result.live, false);
  assert.equal(result.reason, 'live_unconfirmed');
  assert.equal(result.roomUrl, null);
});

test('saved IDs and different long identifiers do not become the nickname', () => {
  for (const text of [fixtureId, 'Different_Synthetic_Long_Fixture_Key']) {
    const result = readHtml(`<main>${ownerHeader(liveMarker, `<h1>${text}</h1>`)}</main>`);
    assert.equal(result.nickname, '');
    assert.equal(result.live, true);
    assert.equal(result.roomUrl, null);
    assert.equal(result.reason, 'live_marker');
  }
});

test('ambiguous visible names and names outside the owner header are ignored', () => {
  const result = readHtml(`<title>夹具页面标题</title><main>${ownerHeader('', '<h1>夹具名一</h1><h1>夹具名二</h1>')}
    <aside><h1>夹具推荐人物</h1></aside></main>`);
  assert.equal(result.nickname, '');
  assert.equal(result.live, false);
});

test('a generic page heading and nearby status do not establish an owner', () => {
  const result = readHtml(`<main><header><h1 data-e2e="user-nickname">夹具页面标题</h1>${liveMarker}</header></main>`);
  assert.equal(result.nickname, '');
  assert.equal(result.live, false);
  assert.equal(result.reason, 'owner_missing');
});

test('a nested owner candidate or generic status within the owner area is not evidence of live', () => {
  const nestedOwner = readHtml(`<main>${ownerHeader(`<div data-e2e="user-profile-header">
    <h1>夹具推荐人物</h1>${liveMarker}</div>`)}</main>`);
  assert.equal(nestedOwner.reason, 'owner_conflict');
  assert.equal(nestedOwner.nickname, '');
  assert.equal(nestedOwner.live, false);
  for (const marker of ['role="status"', 'data-e2e="live-status"']) {
    const genericStatus = readHtml(`<main>${ownerHeader(`<div><span ${marker}>正在直播</span></div>`)}</main>`);
    assert.equal(genericStatus.nickname, fixtureName);
    assert.equal(genericStatus.live, false);
  }
});

test('a visible competing profile identity invalidates the candidate owner header', () => {
  const content = `<a href="${PROFILE_ORIGIN}/user/${otherId}">${fixtureName}</a>${liveMarker}${roomEntry}`;
  const result = readHtml(`<main>${ownerHeader(content)}</main>`);
  assert.equal(result.reason, 'owner_conflict');
  assert.equal(result.nickname, '');
  assert.equal(result.live, false);
  assert.equal(result.roomUrl, null);
});

test('a hidden heading does not invalidate the unique visible owner name', () => {
  const result = readHtml(`<main>${ownerHeader('', `<h1 hidden>夹具隐藏名</h1><h1>${fixtureName}</h1>`)}</main>`);
  assert.equal(result.nickname, fixtureName);
});

test('an explicit visible owner marker is accepted independently of the room', () => {
  const result = readHtml(`<main>${ownerHeader(liveMarker)}</main>`);
  assert.equal(result.nickname, fixtureName);
  assert.equal(result.live, true);
  assert.equal(result.roomUrl, null);
  assert.equal(result.ownerVerified, false);
});

test('conflicting real-time markers do not suppress the independently verified nickname', () => {
  const result = readHtml(`<main>${ownerHeader(`${liveMarker}${offlineMarker}${roomEntry}`)}</main>`);
  assert.equal(result.nickname, fixtureName);
  assert.equal(result.live, false);
  assert.equal(result.reason, 'state_conflict');
  assert.equal(result.roomUrl, null);
});

test('hidden, offscreen, script, announcement, replay, and recommendation content cannot confirm live', () => {
  const result = readHtml(`<main>${ownerHeader(`
    <span style="display:none">${liveMarker}</span><span aria-hidden="true">${liveMarker}</span>
    <span style="clip-path:inset(50%)">${liveMarker}</span>
    <span style="overflow:hidden" data-fixture-clipped>${liveMarker}</span>
    <span data-fixture-offscreen data-e2e="user-live-status">当前正在直播</span><script>当前正在直播</script>
    <span data-e2e="user-live-status">直播预告</span><span data-e2e="user-live-status">直播回放</span>
    <article>${liveMarker}${roomEntry}</article><a href="${roomUrl}">直播广场</a>`)}
    <aside>${liveMarker}${roomEntry}</aside></main>`);
  assert.equal(result.nickname, fixtureName);
  assert.equal(result.live, false);
  assert.equal(result.roomUrl, null);
  assert.equal(result.reason, 'live_unconfirmed');
});

test('text clipped mid-string or made transparent does not confirm live', () => {
  for (const markup of [
    `<div style="overflow:hidden" data-fixture-clipped="8">${liveMarker}</div>`,
    `<div style="filter:opacity(0)">${liveMarker}</div>`,
    '<span data-e2e="user-live-status" style="-webkit-text-fill-color:transparent">正在直播</span>',
  ]) {
    const snapshot = readHtml(`<main>${ownerHeader(markup)}</main>`);
    assert.equal(snapshot.reason, 'live_unconfirmed');
    assert.equal(snapshot.nickname, fixtureName);
    assert.equal(snapshot.live, false);
  }
});

test('a real login wall prevents reading otherwise visible owner data', () => {
  const result = readHtml(`<div role="dialog">请先登录</div><main>${ownerHeader(liveMarker)}</main>`);
  assert.equal(result.nickname, '');
  assert.equal(result.live, false);
  assert.equal(result.reason, 'access_restricted');
});

test('a room owner link must point to the exact profile, not merely have the same name', () => {
  const room = id => `<main><header data-e2e="live-room-owner"><h1>${fixtureName}</h1>
    <a href="${PROFILE_ORIGIN}/user/${id}">主播主页</a>${liveMarker}</header></main>`;
  const options = { url: roomUrl, phase: 'room' };
  assert.equal(readHtml(room(fixtureId), options).ownerVerified, true);
  assert.equal(readHtml(room(otherId), options).ownerVerified, false);
});

test('missing, generic, and replay-only evidence produce unknown at the reader boundary', async () => {
  for (const markup of ['', `<a href="${roomUrl}">直播广场</a>`, '<span data-e2e="user-live-status">直播回放</span>']) {
    const { result, navigations } = await readFixture(`<main>${ownerHeader(markup)}</main>`);
    assert.equal(result.status, 'unknown');
    assert.equal(result.nickname, fixtureName);
    assert.equal(result.roomUrl, null);
    assert.equal(result.roomOwnerVerified, false);
    assert.deepEqual(navigations, [profileUrl]);
  }
});

test('a current live marker produces live even without a valid nickname or confirmed room', async () => {
  const { result, navigations } = await readFixture(`<main>${ownerHeader(liveMarker, `<h1>${fixtureId}</h1>`)}</main>`);
  assert.equal(result.status, 'live');
  assert.equal(result.nickname, '');
  assert.equal(result.roomUrl, null);
  assert.equal(result.roomOwnerVerified, false);
  assert.deepEqual(navigations, [profileUrl]);
});

test('only an explicit current negative marker can produce offline', async () => {
  const { result: negative } = await readFixture(`<main>${ownerHeader(offlineMarker)}</main>`);
  assert.equal(negative.status, 'offline');
  assert.equal(negative.nickname, fixtureName);
  const { result: conflict } = await readFixture(`<main>${ownerHeader(`${offlineMarker}${liveMarker}`)}</main>`);
  assert.equal(conflict.status, 'unknown');
  assert.equal(conflict.nickname, fixtureName);
});

test('the room reached from the owner area is reported only with a matching active host', async () => {
  const room = id => `<main><header data-e2e="live-room-owner"><h1>${fixtureName}</h1>
    <a href="${PROFILE_ORIGIN}/user/${id}">主播主页</a>${liveMarker}</header></main>`;
  const profile = `<main>${ownerHeader(roomEntry)}</main>`;
  const matched = await readFixture(profile, room(fixtureId));
  assert.equal(matched.result.status, 'live');
  assert.equal(matched.result.roomUrl, roomUrl);
  assert.equal(matched.result.roomOwnerVerified, true);
  assert.deepEqual(matched.navigations, [profileUrl, roomUrl]);
  const mismatched = await readFixture(profile, room(otherId));
  assert.equal(mismatched.result.status, 'unknown');
  assert.equal(mismatched.result.nickname, fixtureName);
  assert.equal(mismatched.result.roomUrl, null);
  assert.equal(mismatched.result.roomOwnerVerified, false);
  assert.deepEqual(mismatched.navigations, [profileUrl, roomUrl]);
});

test('reader failures emit a fixed reason without raw errors or account data', async () => {
  const result = await readVisibleProfile({ async goto() { throw new Error(`fixture exception ${profileUrl}`); } }, fixtureId);
  assert.deepEqual(result, { status: 'unknown', nickname: '', roomUrl: null, roomOwnerVerified: false,
    reason: 'page_unavailable' });
});

test('the reader does not trust the snapshot to authorize another navigation', async () => {
  const destinations = ['https://fixture.invalid/000000000000011', `${roomUrl}?mock=1`, `${ROOM_ORIGIN}/not-a-room`];
  for (const destination of destinations) {
    const navigations = [];
    const result = await readVisibleProfile({
      url: () => profileUrl,
      async goto(target) { navigations.push(target); return { status: () => 200 }; },
      async evaluate() { return { reason: 'live_marker', live: true, roomUrl: destination }; },
    }, fixtureId, { renderTimeoutMs: 0 });
    assert.deepEqual(navigations, [profileUrl]);
    assert.equal(result.reason, 'page_mismatch');
    assert.equal(result.status, 'unknown');
    assert.equal(result.roomUrl, null);
  }
});

test('an access failure or changed actual route prevents inspection of the DOM', async () => {
  for (const [status, route, reason] of [
    [403, profileUrl, 'access_restricted'],
    [429, profileUrl, 'access_restricted'],
    [503, profileUrl, 'page_unavailable'],
    [200, `${profileUrl}?mock=1`, 'page_mismatch'],
  ]) {
    let inspected = false;
    const result = await readVisibleProfile({
      url: () => route,
      async goto() { return { status: () => status }; },
      async evaluate() { inspected = true; },
    }, fixtureId, { renderTimeoutMs: 0 });
    assert.equal(inspected, false);
    assert.deepEqual(result, { reason, status: 'unknown', nickname: '', roomUrl: null, roomOwnerVerified: false });
  }
});

test('mock CDP guard rejects unexpected document redirects and subframe requests', async () => {
  const page = {};
  const sent = [];
  let onPaused;
  const session = {
    async send(command, params) {
      sent.push([command, params]);
      if (command === 'Page.getFrameTree') return { frameTree: { frame: { id: 'fixture-main' } } };
    },
    on(event, callback) { assert.equal(event, 'Fetch.requestPaused'); onPaused = callback; },
  };
  const authorize = await guardDocumentNavigation({
    async newCDPSession(actual) { assert.equal(actual, page); return session; },
  }, page);
  assert.deepEqual(sent.splice(0), [
    ['Page.getFrameTree', undefined],
    ['Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Request' }] }],
  ]);
  const paused = (requestId, url, { frameId = 'fixture-main', method = 'GET', redirectedRequestId } = {}) =>
    onPaused({ requestId, frameId, request: { url, method }, redirectedRequestId });
  paused('unarmed', profileUrl);
  authorize(profileUrl);
  paused('profile', profileUrl);
  paused('slash', `${profileUrl}/`, { redirectedRequestId: 'profile' });
  paused('redirect', 'https://fixture.invalid/redirect', { redirectedRequestId: 'slash' });
  paused('query', `${profileUrl}?mock=1`);
  paused('nested', profileUrl, { frameId: 'fixture-child' });
  paused('unsafe-method', profileUrl, { method: 'POST' });
  authorize(roomUrl);
  paused('previous-target', profileUrl);
  paused('room', roomUrl);
  assert.deepEqual(sent.map(([command, { requestId }]) => [requestId, command]), [
    ['unarmed', 'Fetch.failRequest'], ['profile', 'Fetch.continueRequest'], ['slash', 'Fetch.continueRequest'],
    ['redirect', 'Fetch.failRequest'], ['query', 'Fetch.failRequest'], ['nested', 'Fetch.failRequest'],
    ['unsafe-method', 'Fetch.failRequest'], ['previous-target', 'Fetch.failRequest'], ['room', 'Fetch.continueRequest'],
  ]);
});
