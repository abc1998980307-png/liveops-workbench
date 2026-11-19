import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import vm from 'node:vm';

const html = readFileSync(new URL('../直播操盘台.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const savedAccount = {
  id: 'fixture-saved-account', name: '示例账号', handle: 'example-profile', type: 'own',
  profileUrl: 'https://www.douyin.com/user/ExampleProfile', state: 'paused', monitoring: false,
};
const unreadAccount = {
  ...savedAccount, name: '', handle: 'fixture-sec-identifier-not-a-nickname',
  nicknameStatus: 'pending', nicknameReason: '开启主页检测后读取昵称',
};

function monitorPage(request) {
  const nodes = new Map();
  function get(id) {
    if (!nodes.has(id)) {
      const classes = new Set();
      nodes.set(id, {
        classList: {
          add: name => classes.add(name), remove: name => classes.delete(name),
          contains: name => classes.has(name),
          toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name),
        },
        innerHTML: '', textContent: '', value: '',
        addEventListener(name, listener) { this[name] = listener; },
        setAttribute() {}, focus() { this.focused = true; },
      });
    }
    return nodes.get(id);
  }
  const calls = [];
  const context = vm.createContext({
    document: {getElementById: get, querySelector: get, querySelectorAll: () => [], addEventListener() {}, body: get('body')},
    window: {location: {protocol: 'file:', replace() {}}, addEventListener() {}},
    matchMedia: () => ({matches: false, addEventListener() {}}),
    setTimeout() {}, clearTimeout() {}, CSS: {escape: String},
    async fetch(path, options) {
      const method = options.method ?? 'GET';
      calls.push([method, path]);
      const [status, body] = request(method, path, options.body ? JSON.parse(options.body) : undefined);
      return {ok: status >= 200 && status < 300, status, json: async () => body};
    },
  });
  get('typeFilter').value = get('stateFilter').value = 'all';
  get('input[name="accountType"]:checked').value = 'own';
  vm.runInContext(script, context);
  return {get, calls, run: expression => vm.runInContext(expression, context)};
}

test('saved paused account remains selectable while recorder is offline', async () => {
  let connected = false;
  const {get, run} = monitorPage((method, path) => {
    assert.equal(method, 'GET');
    if (path === '/api/status') return [200, {lastChecked: '2026-06-01T00:00:00Z'}];
    assert.equal(path, '/api/accounts');
    return [200, {connected, accounts: [savedAccount]}];
  });
  await run('refreshAccounts()');
  await run('refreshServiceStatus()');
  assert.equal(get('accountTotal').textContent, '显示 1 / 1 个账号');
  assert.match(get('lastChecked').textContent, /录制器未连接，已显示本地账号/);
  assert.match(get('accountRows').innerHTML, /示例账号.*监测已暂停/s);
  assert.match(get('detailPanel').innerHTML, /id="toggleMonitor" aria-describedby="monitorHint">开启主页检测/);
  assert.match(get('detailPanel').innerHTML, /录制器未连接，暂不能自动录制/);

  connected = true;
  await run('refreshAccounts()');
  assert.doesNotMatch(get('lastChecked').textContent, /录制器未连接/);
  assert.match(get('detailPanel').innerHTML, /id="toggleMonitor"\s*>开启监测/);
});

test('a direct room without a recorder and an account without a detection link explain different limits', async () => {
  const {get, calls, run} = monitorPage(() => [200, {connected: false, accounts: [{
    ...savedAccount, profileUrl: undefined, roomUrl: 'https://example.invalid/live',
    state: 'unavailable', room: '录制器未连接',
  }, {
    ...savedAccount, id: 'fixture-no-link', profileUrl: undefined, state: 'pending',
  }]}]);
  get('stateFilter').value = 'unavailable';
  await run('refreshAccounts()');
  assert.match(get('accountRows').innerHTML, /状态待确认/);
  assert.match(get('detailPanel').innerHTML, /<strong>状态待确认<\/strong>/);
  assert.match(get('detailPanel').innerHTML, /录制状态<\/div><div class="metric-value">未确认/);
  assert.match(get('detailPanel').innerHTML, /id="toggleMonitor" disabled/);
  assert.match(get('detailPanel').innerHTML, /录制器未连接，暂不能检测此直播间/);
  await get('toggleMonitor').click();

  run('selectedId = "fixture-no-link"; renderDetail()');
  assert.match(get('detailPanel').innerHTML, /id="toggleMonitor" disabled/);
  assert.match(get('detailPanel').innerHTML, /还不能检测：缺少抖音主页或直播间链接/);
  await get('toggleMonitor').click();
  assert.deepEqual(calls, [['GET', '/api/accounts']]);
});

test('an unknown profile is never displayed or exported as offline and default controls cannot enable reading', async () => {
  const {get, calls, run} = monitorPage(() => [200, {connected: true, accounts: [{
    ...savedAccount, state: 'unknown', profileStatus: 'unknown', room: '主页无法确认开播状态',
    profileAutoReadEnabled: false,
  }]}]);
  get('stateFilter').value = 'unknown';
  await run('refreshAccounts()');
  assert.match(get('accountRows').innerHTML, /状态待确认/);
  assert.match(get('detailPanel').innerHTML, /<strong>状态待确认<\/strong>/);
  assert.doesNotMatch(get('accountRows').innerHTML + get('detailPanel').innerHTML, /未开播/);
  assert.match(get('detailPanel').innerHTML, /id="toggleMonitor" disabled.*主页自动读取已关闭/s);
  await get('toggleMonitor').click();
  assert.deepEqual(calls, [['GET', '/api/accounts']]);
  assert.equal(run('let csv; downloadCsv = (_name, rows) => { csv = rows; }; exportAccounts(); csv[1][3]'), '状态待确认');
});

test('adding a homepage without a display name leaves it paused and shows the nickname placeholder and reason', async () => {
  const {get, calls} = monitorPage((method, path, body) => {
    assert.equal(path, '/api/accounts');
    if (method === 'POST') {
      assert.deepEqual(body, {name: '', type: 'own', profileUrl: unreadAccount.profileUrl});
      return [201, {account: unreadAccount}];
    }
    return [200, {connected: false, accounts: [unreadAccount]}];
  });
  get('addAccountBtn').click();
  assert.match(get('modalBody').innerHTML, /留空则显示「待读取」/);
  get('profileUrl').value = unreadAccount.profileUrl;
  await get('saveAccount').click();
  assert.match(get('accountRows').innerHTML, /class="account-name">待读取<.*开启主页检测后读取昵称.*监测已暂停/s);
  assert.match(get('detailPanel').innerHTML, /class="detail-name">待读取<.*开启主页检测后读取昵称/s);
  assert.doesNotMatch(get('accountRows').innerHTML + get('detailPanel').innerHTML, new RegExp(unreadAccount.handle));
  assert.deepEqual(calls, [['POST', '/api/accounts'], ['GET', '/api/accounts']]);
});

test('a homepage candidate can be started and paused with the recorder disconnected', async () => {
  const account = {...unreadAccount, profileUrl: undefined, profileCandidate: true, state: 'pending'};
  const monitorPath = `/api/accounts/${account.id}/monitor`;
  const {get, calls, run} = monitorPage((method, path, body) => {
    if (method === 'POST') {
      assert.equal(path, monitorPath);
      assert.deepEqual(body, {enabled: !account.monitoring});
      Object.assign(account, {
        monitoring: body.enabled, profileUrl: savedAccount.profileUrl, profileCandidate: false,
        state: body.enabled ? 'offline' : 'paused', profileStatus: 'offline',
        name: '夹具昵称', profileNickname: '夹具昵称', nicknameStatus: 'read', nicknameReason: '',
      });
      return [200, {connected: false, accounts: [account]}];
    }
    return [200, {connected: false, accounts: [account]}];
  });
  await run('refreshAccounts()');
  assert.match(get('detailPanel').innerHTML, /id="toggleMonitor" aria-describedby="monitorHint">开启主页检测/);
  await get('toggleMonitor').click();
  assert.match(get('accountRows').innerHTML, /class="account-name">夹具昵称<.*未开播/s);
  assert.match(get('detailPanel').innerHTML, /id="toggleMonitor" aria-describedby="monitorHint">暂停监测/);
  await get('toggleMonitor').click();
  assert.match(get('detailPanel').innerHTML, /监测已暂停/);
  assert.deepEqual(calls, [
    ['GET', '/api/accounts'], ['POST', monitorPath], ['GET', '/api/accounts'], ['POST', monitorPath], ['GET', '/api/accounts'],
  ]);
});

test('a candidate resolution failure immediately shows the reason on the unread account', async () => {
  const account = {...unreadAccount, profileUrl: undefined, profileCandidate: true, state: 'pending'};
  const failure = '主页分享链接暂无法解析';
  const {get, run} = monitorPage(method => {
    if (method === 'POST') {
      Object.assign(account, {nicknameStatus: 'error', nicknameReason: failure});
      return [400, {error: failure}];
    }
    return [200, {connected: false, accounts: [account]}];
  });
  await run('refreshAccounts()');
  await get('toggleMonitor').click();
  assert.match(get('accountRows').innerHTML, /class="account-name">待读取<.*主页分享链接暂无法解析/s);
  assert.match(get('detailPanel').innerHTML, /class="detail-name">待读取<.*主页分享链接暂无法解析/s);
  assert.match(get('detailPanel').innerHTML, /id="toggleMonitor" aria-describedby="monitorHint">开启主页检测/);
});

test('a custom name stays in the title through unread, failed and read nickname states', async () => {
  const account = {...unreadAccount, name: '自定义名称'};
  const {get, run} = monitorPage(() => [200, {connected: false, accounts: [account]}]);
  await run('refreshAccounts()');
  assert.match(get('accountRows').innerHTML, /class="account-name">自定义名称<.*抖音昵称待读取 · 开启主页检测后读取昵称/s);

  Object.assign(account, {nicknameStatus: 'error', nicknameReason: '主页解析失败：缺少昵称 & <重试>', monitoring: true, state: 'error'});
  await run('refreshAccounts()');
  assert.match(get('accountRows').innerHTML, /抖音昵称待读取 · 主页解析失败：缺少昵称 &amp; &lt;重试&gt;/);
  assert.match(get('detailPanel').innerHTML, /class="detail-name">自定义名称<.*抖音昵称待读取 · 主页解析失败/s);

  Object.assign(account, {nicknameStatus: 'read', profileNickname: '已读昵称', nicknameReason: '', state: 'live', profileStatus: 'live'});
  await run('refreshAccounts()');
  assert.match(get('accountRows').innerHTML, /class="account-name">自定义名称<.*抖音昵称：已读昵称.*直播中.*录制器未连接/s);
  assert.match(get('detailPanel').innerHTML, /class="detail-name">自定义名称<.*抖音昵称：已读昵称.*正在直播/s);
  assert.doesNotMatch(get('detailPanel').innerHTML, /待读取|录制中/);
});

test('a duplicate switches from the add modal to the existing row even through active filters', async () => {
  const {get, calls} = monitorPage((method, path) => {
    assert.equal(path, '/api/accounts');
    if (method === 'POST') return [409, {error: '该账号已经存在', existingAccountId: savedAccount.id}];
    return [200, {connected: false, accounts: [{...savedAccount, id: 'fixture-other-account', name: '另一账号'}, savedAccount]}];
  });
  get('accountSearch').value = '其他关键词';
  get('typeFilter').value = 'competitor';
  get('stateFilter').value = 'live';
  get('addAccountBtn').click();
  get('profileUrl').value = savedAccount.profileUrl;
  await get('saveAccount').click();

  assert.equal(get('modalBackdrop').classList.contains('open'), false);
  assert.equal(get('accountTotal').textContent, '显示 2 / 2 个账号');
  assert.match(get('accountRows').innerHTML, /data-account="fixture-saved-account" class="selected"/);
  assert.match(get('detailPanel').innerHTML, /class="detail-name">示例账号</);
  assert.equal(get('button[data-open="fixture-saved-account"]').focused, true);
  assert.match(get('toast').textContent, /已定位到账号详情/);
  assert.deepEqual(calls, [['POST', '/api/accounts'], ['GET', '/api/accounts']]);
});

test('other add failures leave the modal open and retain the original error', async () => {
  const {get, calls} = monitorPage(() => [400, {error: '主页链接无效'}]);
  get('addAccountBtn').click();
  get('profileUrl').value = savedAccount.profileUrl;
  await get('saveAccount').click();

  assert.equal(get('modalBackdrop').classList.contains('open'), true);
  assert.equal(get('toast').textContent, '主页链接无效');
  assert.deepEqual(calls, [['POST', '/api/accounts']]);
});
