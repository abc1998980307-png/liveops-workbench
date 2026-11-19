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
        setAttribute() {}, focus() {},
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
      const [status, body] = request(method, path);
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
  assert.match(get('detailPanel').innerHTML, /id="toggleMonitor" disabled>开启监测/);

  connected = true;
  await run('refreshAccounts()');
  assert.doesNotMatch(get('lastChecked').textContent, /录制器未连接/);
  assert.match(get('detailPanel').innerHTML, /id="toggleMonitor"\s*>开启监测/);
});

test('an unavailable recorder leaves direct room status unknown and prevents a monitor command', async () => {
  const {get, calls, run} = monitorPage(() => [200, {connected: false, accounts: [{
    ...savedAccount, profileUrl: undefined, roomUrl: 'https://example.invalid/live',
    state: 'unavailable', room: '录制器未连接',
  }]}]);
  get('stateFilter').value = 'unavailable';
  await run('refreshAccounts()');
  assert.match(get('accountRows').innerHTML, /状态待确认/);
  assert.match(get('detailPanel').innerHTML, /<strong>状态待确认<\/strong>/);
  assert.match(get('detailPanel').innerHTML, /录制状态<\/div><div class="metric-value">未确认/);
  assert.match(get('detailPanel').innerHTML, /id="toggleMonitor" disabled>/);
  await get('toggleMonitor').click();
  assert.deepEqual(calls, [['GET', '/api/accounts']]);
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
