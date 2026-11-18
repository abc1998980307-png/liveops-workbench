import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

function localPage(request) {
  const nodes = new Map();
  function get(id) {
    if (!nodes.has(id)) nodes.set(id, {
      dataset: {}, textContent: '', value: '', classList: {toggle() {}},
      addEventListener(name, fn) { this[name] = fn; },
      querySelector: selector => get(`${id} ${selector}`),
      set innerHTML(value) {
        this.markup = value;
        for (const [, childId, initial] of value.matchAll(/\bid="([^"]+)"(?:[^>]*?\bvalue="([^"]*)")?/g)) {
          get(childId).value = initial || '';
        }
      },
      get innerHTML() { return this.markup || ''; },
    });
    return nodes.get(id);
  }
  const context = {
    apiRequest: request, currentView: 'monitor', location: {hash:''}, window: {}, URL,
    document: {getElementById:get, querySelector:() => null, querySelectorAll:() => []},
    localStorage: new Map(), setInterval() {}, esc: String, toast() {},
    MutationObserver: class { observe() {} },
  };
  context.localStorage.getItem = key => context.localStorage.get(key);
  context.localStorage.setItem = (key, value) => context.localStorage.set(key, value);
  return {get, nodes, context};
}

test('collection renders status and progress without reading or rendering saved business detail', async () => {
  const time = new Date().toISOString();
  const room = {id:'fixture-room', title:'PRIVATE_ROOM_FIXTURE', state:'live', latest:{metrics:[{display:'PRIVATE_METRIC_FIXTURE'}]}};
  const account = {id:'fixture-connection', label:'合成连接', state:'ready', enabled:true, busy:true, uid:'fixture-uid',
    observedName:'合成连接', observedUidMatchesStored:true, verifiedAt:time, lastSync:time,
    error:'目录格式未识别。请查看同步记录。', rooms:[room], historyBatch:{
      status:'running', roomIds:[room.id], nextIndex:0, succeeded:0, partial:0, failed:0,
      skippedExisting:0, skippedOnResume:0, startDate:'2026-06-01', endDate:'2026-06-02',
    }};
  const calls = [];
  const {get, nodes, context} = localPage(async (path, options) => {
    calls.push([path, options]);
    if (path === '/api/rpa/state') return {accounts:[account], targetName:account.observedName,
      historyBounds:{earliest:'2026-06-01', latest:'2026-06-02'},
      events:[{account:account.id, time, message:'PRIVATE_EVENT_FIXTURE'}],
      qianchuanHourlyCoverage:{lastCollectedAt:time}};
    if (path === '/api/rpa/providers/qianchuan/status') return {state:'logged_in', lastSuccessAt:time};
    return {configured:false};
  });
  vm.runInNewContext(source('rpa-ui.js'), context);
  await context.window.LiveRpa.refresh();

  assert.equal(get('rpaCompassSession').textContent, '已登录');
  assert.equal(get('qianchuanHomeStatus').textContent, '已登录');
  assert.equal(get('rpaSync').textContent, '正在同步…');
  assert.match(get('rpaBatchStatus').textContent, /正在后台读取/);
  assert.equal(get('rpaBatchPause').hidden, false);
  assert.match(get('rpaAccountError').innerHTML, /目录格式未识别/);
  const rendered = [...nodes.values()].map(node => node.innerHTML + node.textContent).join('\n');
  assert.doesNotMatch(rendered, /PRIVATE_|fixture-room|本场经营|罗盘后台数据|同步记录|导出本场|rpaDetail|rpaRoom|rpaEvents|rpaExport/);
  assert.deepEqual(calls.map(([path]) => path).sort(), [
    '/api/rpa/providers/qianchuan/account', '/api/rpa/providers/qianchuan/credentials',
    '/api/rpa/providers/qianchuan/status', '/api/rpa/state',
  ]);
  assert.ok(calls.every(([, options]) => options === undefined));
});

test('dashboard entry opens setup or a saved Feishu link without making a write', async () => {
  let state = {configured:false, url:''};
  let modal;
  const {get, context} = localPage(async (path, options) => {
    assert.equal(options, undefined);
    assert.ok(['/api/rpa/feishu/state', '/api/rpa/hourly-fact/status'].includes(path));
    return path === '/api/rpa/feishu/state' ? state : {configured:false};
  });
  context.openModal = (title, body, actions) => { modal = {title, body, actions}; };
  context.closeModal = () => {};
  vm.runInNewContext(source('feishu-ui.js'), context);

  for (const url of ['', 'https://feishu.cn.example.invalid/base/fixture', 'https://tenant.feishu.cn/base/fixture']) {
    state = {...state, url};
    await context.window.LiveFeishu.refresh();
    get('feishuDashboard').click();
    assert.equal(modal.title, '一键建看板');
    if (url.startsWith('https://tenant.feishu.cn/')) {
      assert.match(modal.body, /飞书多维表格中新增「仪表盘」/);
      assert.match(modal.actions, /href="https:\/\/tenant\.feishu\.cn\/base\/fixture" target="_blank" rel="noopener noreferrer"/);
    } else {
      assert.match(modal.actions, /连接多维表格/);
      assert.doesNotMatch(modal.actions, /href=/);
    }
  }
});
