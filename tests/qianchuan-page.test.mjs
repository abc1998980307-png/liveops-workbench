import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { BrowserEngine } from '../rpa/engine.mjs';
import { savedQianchuanAccountId } from '../rpa/qianchuan-account.mjs';

const accountId = '00';
const roomId = '01';
const room = { id: roomId };
const report = 'https://qianchuan.jinritemai.com/dataV2/bidding/site-promotion';
const exact = `${report}?aavid=${accountId}`;
const v3Report = 'https://qianchuan.jinritemai.com/dataV3/roi2-live-analysis';
const v3Exact = `${v3Report}?aavid=${accountId}`;
const v3WholeRoomNote = '展示本账号直播全域投放和和乘方直播投放的直播间数据，统计周期内有在播会将整场数据计入';
const element = (innerText, children = {}, attributes = {}) => ({
  innerText, getClientRects: () => [1], getAttribute: name => attributes[name] || null,
  querySelector: selector => children[selector]?.[0],
  querySelectorAll: selector => children[selector] || [],
});

function fixture({ initialUrl = exact, heading = '本场累计消耗（元）', amount = '0.00',
  rooms = [roomId], banner = '', text = '直播列表', state = '直播中', afterRead,
  reportLink = null, linkLabel = '直播数据', expectedNavigation = reportLink,
  afterNavigation = exact, responseStatus = 200, articles = [] } = {}) {
  let url = initialUrl;
  let reads = 0;
  let navigations = 0;
  const headings = element('', { 'th,[role="columnheader"]':
    ['直播间 ID', heading, '直播状态'].map(value => element(value)) });
  const rows = rooms.map(id => element('', { 'td,[role="cell"],[role="gridcell"]':
    [id, amount, state].map(value => element(value)) }));
  const table = element('', { 'tr,[role="row"]': [headings, ...rows] });
  const document = {
    body: { get innerText() {
      return url.includes('/home') ? '首页\n工作台' : [text, ...articles.map(article => article.innerText)].join('\n');
    } },
    querySelectorAll(selector) {
      if (selector === 'table,[role="table"],[role="grid"]') return [table];
      if (selector.startsWith('header,')) return banner ? [element(banner)] : [];
      if (selector === 'a[href]') return reportLink ? [{ ...element(linkLabel), href: reportLink }] : [];
      if (selector === 'article') return articles;
      return [];
    },
  };
  const page = {
    isClosed: () => false, url: () => url,
    goto: async href => {
      assert.equal(href, expectedNavigation);
      navigations++;
      url = afterNavigation;
      return { status: () => responseStatus };
    },
    waitForFunction: async (fn, arg) => assert.ok(vm.runInNewContext(`(${fn.toString()})(arg)`, {
      document, arg, URL, location: new URL(url), getComputedStyle: () => ({ visibility: 'visible' }),
    })),
    evaluate: async (fn, arg) => {
      const result = vm.runInNewContext(`(${fn.toString()})(arg)`, {
        document, arg, URL, location: new URL(url), getComputedStyle: () => ({ visibility: 'visible' }),
      });
      if (fn.name === 'qianchuanCumulativePageValue') {
        reads++;
        if (afterRead) url = afterRead;
      }
      return JSON.parse(JSON.stringify(result));
    },
  };
  const engine = new BrowserEngine('/unused', () => {});
  engine.sessions.set('provider-qianchuan', { page, context: { pages: () => [page] } });
  return { engine, get reads() { return reads; }, get navigations() { return navigations; } };
}

function v3Fixture({ initialUrl = v3Exact, note = v3WholeRoomNote, roomIds = [roomId],
  state = '直播中', metric = '整体消耗(元)\n1,020.30', ...options } = {}) {
  const articles = roomIds.map(id => element([state, `直播间ID ${id}`, metric].filter(Boolean).join('\n')));
  return fixture({ initialUrl, text: ['直播分析', '直播列表', note].filter(Boolean).join('\n'), articles,
    rooms: [], linkLabel: '直播分析', afterNavigation: v3Exact, ...options });
}

test('V3 official room cards read only the exact room under the whole-room note', async () => {
  for (const [state, streamState] of [['直播中', 'live'], ['已结束', 'ended']]) {
    const v3 = v3Fixture({ state, roomIds: ['011', roomId] });
    const { scope, sampledAt, ...sample } = await v3.engine.qianchuanCumulativeSpend(accountId, room);
    assert.deepEqual(sample, { roomId, amount: '1020.30', display: '1,020.30', unit: '元', streamState, accountVerified: true });
    assert.equal(scope, 'qianchuan-visible-room-total-v3-cards');
    assert.ok(Number.isFinite(Date.parse(sampledAt)));
    assert.equal(v3.reads, 1);
  }
});

test('V3 official room cards reject duplicate rooms, missing scope, ambiguous units, and missing status', async () => {
  for (const [details, kind] of [
    [{ roomIds: ['011'] }, 'room_mismatch'],
    [{ roomIds: [roomId, roomId] }, 'room_mismatch'],
    [{ note: '' }, 'scope_unknown'],
    [{ note: '统计周期内的直播间数据' }, 'scope_unknown'],
    [{ metric: '整体消耗\n1,020.30' }, 'scope_unknown'],
    [{ metric: '整体消耗(元)\n1,020.30\n整体消耗(元)\n0.00' }, 'scope_unknown'],
    [{ state: '' }, 'scope_unknown'],
  ]) {
    const v3 = v3Fixture(details);
    await assert.rejects(v3.engine.qianchuanCumulativeSpend(accountId, room), { kind });
  }
});

test('V3 report navigation verifies the landed account before reading any card', async () => {
  const initialUrl = `https://qianchuan.jinritemai.com/home?aavid=${accountId}`;
  const good = v3Fixture({ initialUrl, reportLink: v3Exact });
  assert.equal((await good.engine.qianchuanCumulativeSpend(accountId, room)).accountVerified, true);
  assert.equal(good.navigations, 1);
  assert.equal(good.reads, 1);
  const wrong = v3Fixture({ initialUrl, reportLink: v3Exact, afterNavigation: `${v3Report}?aavid=99` });
  await assert.rejects(wrong.engine.qianchuanCumulativeSpend(accountId, room), { kind: 'account_mismatch' });
  assert.equal(wrong.navigations, 1);
  assert.equal(wrong.reads, 0);
  const fallback = v3Fixture({ initialUrl, expectedNavigation: v3Exact });
  assert.equal((await fallback.engine.qianchuanCumulativeSpend(accountId, room)).scope,
    'qianchuan-visible-room-total-v3-cards');
  assert.equal(fallback.navigations, 1);
  const changed = v3Fixture({ afterRead: exact });
  await assert.rejects(changed.engine.qianchuanCumulativeSpend(accountId, room), { kind: 'account_mismatch' });
});

test('verified current official page reads an explicit whole-room cumulative value in yuan, including zero', async () => {
  const { engine } = fixture();
  const result = await engine.qianchuanCumulativeSpend(accountId, room);
  assert.deepEqual({ ...result, sampledAt: null }, { roomId, amount: '0.00', display: '0.00', unit: '元', sampledAt: null,
    scope: 'qianchuan-visible-room-total-v1', streamState: 'live', accountVerified: true });
  assert.ok(Number.isFinite(Date.parse(result.sampledAt)));
  const ended = fixture({ amount: '￥1,020.30', state: '已结束' });
  const after = await ended.engine.qianchuanCumulativeSpend(accountId, room);
  assert.equal(after.amount, '1020.30');
  assert.equal(after.display, '￥1,020.30');
  assert.equal(after.streamState, 'ended');
});

test('cumulative page rejects ambiguous room, unlabeled period, or ambiguous units', async () => {
  for (const [details, kind] of [
    [{ rooms:['011'] }, 'room_mismatch'],
    [{ rooms:[roomId, roomId] }, 'room_mismatch'],
    [{ heading:'整体消耗（元）' }, 'scope_unknown'],
    [{ heading:'累计消耗（元）' }, 'scope_unknown'],
    [{ heading:'本场累计消耗' }, 'scope_unknown'],
    [{ amount:'—' }, 'scope_unknown'],
  ]) {
    const { engine } = fixture(details);
    await assert.rejects(engine.qianchuanCumulativeSpend(accountId, room), { kind });
  }
});

test('cumulative page discards result if account changes and stops before reading a challenge', async () => {
  const challenge = fixture({ text:'直播列表\n请完成安全验证' });
  await assert.rejects(challenge.engine.qianchuanCumulativeSpend(accountId, room), { kind:'challenge' });
  assert.equal(challenge.reads, 0);
  const moved = fixture({ afterRead:`${report}?aavid=11` });
  await assert.rejects(moved.engine.qianchuanCumulativeSpend(accountId, room), { kind:'account_mismatch' });
  assert.equal(moved.reads, 1);
  const contradictory = fixture({ banner:'广告主 ID：11' });
  await assert.rejects(contradictory.engine.qianchuanCumulativeSpend(accountId, room),
    error => error.kind === 'account_mismatch' && !error.message.includes(accountId));
  assert.equal(contradictory.reads, 0);
});

test('cumulative reader follows a visible official report link and checks its destination before sampling', async () => {
  const initialUrl = `https://qianchuan.jinritemai.com/home?aavid=${accountId}`;
  const good = fixture({ initialUrl, reportLink: exact });
  assert.equal((await good.engine.qianchuanCumulativeSpend(accountId, room)).accountVerified, true);
  assert.equal(good.navigations, 1);
  assert.equal(good.reads, 1);
  const wrong = fixture({ initialUrl, reportLink: exact, afterNavigation: `${report}?aavid=99` });
  await assert.rejects(wrong.engine.qianchuanCumulativeSpend(accountId, room), { kind: 'account_mismatch' });
  assert.equal(wrong.navigations, 1);
  assert.equal(wrong.reads, 0);
  const denied = fixture({ initialUrl, reportLink: exact, responseStatus: 403 });
  await assert.rejects(denied.engine.qianchuanCumulativeSpend(accountId, room), { kind: 'forbidden' });
  assert.equal(denied.reads, 0);
  const external = fixture({ initialUrl, reportLink: 'https://example.test/dataV2/bidding/site-promotion' });
  await assert.rejects(external.engine.qianchuanCumulativeSpend(accountId, room), { kind: 'scope_unknown' });
  assert.equal(external.navigations, 0);
  assert.equal(external.reads, 0);
});

test('cumulative account work is serialized and rejected selections do not poison the queue', async () => {
  const engine = new BrowserEngine('/unused', () => {});
  const order = [];
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  engine.confirmOrEnterQianchuanAccount = async id => { order.push(id); return {}; };
  const first = engine.withQianchuanAccount('01', async () => { await blocked; throw new Error('synthetic failure'); });
  const second = engine.withQianchuanAccount('02', async () => true);
  await Promise.resolve();
  assert.deepEqual(order, ['01']);
  release();
  await assert.rejects(first, /官方页面操作失败/);
  assert.equal(await second, true);
  assert.deepEqual(order, ['01', '02']);
});

test('cumulative entry never initializes a missing browser profile', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'liveops-qianchuan-page-'));
  try {
    const engine = new BrowserEngine(root, () => {});
    await assert.rejects(engine.enterQianchuanAccount(accountId), { kind: 'needs_login' });
    assert.equal(fs.existsSync(path.join(root, 'profiles')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('saved account resolution uses legacy single connection or an exact stored connection mapping', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'liveops-qianchuan-config-'));
  try {
    const config = path.join(root, 'qianchuan-current-account.json');
    const first = { id: 'synthetic-connection-one', name: '同名' };
    const other = { id: 'synthetic-connection-two', name: '同名' };
    const resolve = (account, accounts) => savedQianchuanAccountId(path.join(root, 'rpa-elsewhere'),
      { account, accounts, dataRoot: root });
    fs.writeFileSync(config, JSON.stringify({ accountId: '00' }), { mode: 0o600 });
    assert.equal(resolve(first, [first]), '00');
    assert.throws(() => resolve(first, [first, other]), { kind: 'account_unconfigured' });
    fs.writeFileSync(config, JSON.stringify({ accountId: '00', accountMappings: { [other.id]: '02' } }));
    assert.equal(resolve(other, [first, other]), '02');
    assert.throws(() => resolve(first, [first, other]), { kind: 'account_unconfigured' });
    assert.throws(() => resolve(first, [first]), { kind: 'account_unconfigured' });
    fs.writeFileSync(config, JSON.stringify({ accountId: '00', accountMappings: { [other.id]: 2 } }));
    assert.throws(() => resolve(other, [first, other]), { kind: 'account_unconfigured' });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
