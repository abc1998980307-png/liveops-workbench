import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.join(import.meta.dirname, '..');
const rpa = fs.readFileSync(path.join(root, 'rpa-ui.js'), 'utf8');
const feishu = fs.readFileSync(path.join(root, 'feishu-ui.js'), 'utf8');
const dependency = fs.readFileSync(path.join(root, 'dependency-ui.js'), 'utf8');
const recordingSessions = fs.readFileSync(path.join(root, 'recording-sessions-ui.js'), 'utf8');
const operations = fs.readFileSync(path.join(root, 'operations-ui.js'), 'utf8');
const html = fs.readFileSync(path.join(root, '直播操盘台.html'), 'utf8');
const slice = (source, start, end) => {
  const from = source.indexOf(start), to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `${start} exists`);
  return source.slice(from, to);
};

test('business only shows account connections and collection, without the local review workspace', () => {
  const pane = slice(html, '<section class="view" id="view-business">', '<section class="view" id="view-sources">');
  assert.match(pane, /<h1>账号连接与采集<\/h1>/);
  assert.match(pane, /id="rpaProviders"/);
  assert.match(pane, /id="rpaIdentity"/);
  assert.match(pane, /id="feishuWorkspace"/);
  const coverage = slice(pane, 'aria-labelledby="rpaCoverageTitle"', 'id="rpaProviders"');
  assert.deepEqual(Array.from(coverage.matchAll(/<h3>([^<]+)<\/h3>/g), match => match[1]),
    ['直播号（电商罗盘）', '店铺订单', '千川投放']);
  assert.equal(Array.from(coverage.matchAll(/最近一次成功采集/g)).length, 3);
  assert.match(coverage, /店铺订单[\s\S]*平台未接通 · 不可采集[\s\S]*最近一次成功采集<\/dt><dd>不可用/);
  assert.match(pane, /id="store-connection"[\s\S]*平台店铺未接通[\s\S]*仅支持本机登记。保存资料不会授权平台或同步店铺数据。/);
  assert.match(pane, /本机已登记店铺/);
  assert.match(operations, /本机已登记 · .* · 平台未接通/);
  assert.match(pane, /href="#store-connection"/);
  assert.doesNotMatch(pane, /role="tablist"|recordingSessionRows|sessionReviewForm|reviewTimelineChart|sessionSearchForm|sessionRows|mediaJobRows/);
  assert.ok(!/场次复盘|>查看录屏<\/button>|id="view-sessions"|src="\/(?:recording-sessions|session-timeline)-ui\.js"/.test(html), 'retired review entry points are absent');
  assert.match(html, /data-go-view="business">账号连接与采集<\/button>/);
  assert.doesNotMatch(html, /data-view="operations"|id="view-operations"|data-ops-tab=|team-overview-ui\.js/);
  assert.doesNotMatch(html, /我的直播号|我的直播间|团队与店铺|实绩与待办|团队与排班|店铺与商品|日历与目标/);
  for (const view of ['monitor', 'keywords', 'sources', 'settings']) {
    assert.ok(html.includes(`id="view-${view}"`), `${view} is retained`);
  }
  assert.doesNotMatch(slice(rpa, '  function ensureWorkspaceShell() {', '  function render() {'), /data-rpa-view="(?:accounts|rooms)"/);
  assert.doesNotMatch(rpa, /直播数据概览|场次趋势与直播间预览|本机采样趋势|历史经营汇总/);
  assert.match(rpa, /真实评论源尚未接通/);
});

function routingHarness(hash) {
  const node = id => ({
    id, hidden: false, dataset: {}, attrs: {},
    classList: {active: false, contains: () => false, toggle(_class, active) { this.active = active; }},
    setAttribute(key, value) { this.attrs[key] = value; },
    removeAttribute(key) { delete this.attrs[key]; },
  });
  const views = ['monitor', 'business', 'keywords', 'sources', 'settings'].map(id => node(`view-${id}`));
  const nav = views.map(({id}) => Object.assign(node(id.slice(5)), {dataset: {view: id.slice(5)}}));
  const ids = Object.fromEntries([
    ...views, ...['breadcrumbTitle', 'store-connection'].map(node),
  ].map(item => [item.id, item]));
  const calls = [];
  const refreshes = [];
  ids['store-connection'].focus = () => calls.push('focus');
  ids['store-connection'].scrollIntoView = () => calls.push('stores');
  const location = {protocol: 'http:', hash};
  const listeners = {};
  vm.runInNewContext(`
    let currentView = "monitor";
    ${slice(html, '    const validViews = ', '    function openModal(')}
    ${slice(html, '    document.addEventListener("click", event => {\n      const button = event.target.closest("[data-view]', '    document.querySelectorAll("[data-recorder-action]")')}
    ${slice(html, '      restoreView();\n      refreshAll();', '      startPolling();')}
  `, {
    document: {
      body: node('body'),
      getElementById: id => ids[id],
      querySelectorAll: selector => selector === '.view' ? views : nav,
      addEventListener: (name, fn) => { listeners[name] = fn; },
    },
    window: {
      location, addEventListener: (name, fn) => { listeners[name] = fn; },
      scrollTo: () => calls.push('top'),
      LiveRpa: {refresh: () => refreshes.push('rpa')},
      LiveFeishu: {refresh: () => refreshes.push('feishu')},
      LiveOperations: {refresh: () => refreshes.push('stores')},
    },
    history: {replaceState: (_state, _title, hash) => { location.hash = hash; }},
    matchMedia: () => ({matches: true}),
    setNavigation() {}, refreshAll() {}, refreshServiceStatus() {},
  });
  const expectBusiness = (hash, scrolling) => {
    assert.equal(location.hash, hash);
    assert.deepEqual(views.filter(view => view.classList.active).map(view => view.id), ['view-business']);
    assert.equal(nav.find(button => button.id === 'business').attrs['aria-current'], 'page');
    assert.equal(ids.breadcrumbTitle.textContent, '账号连接与采集');
    assert.deepEqual(calls.splice(0), scrolling);
    assert.deepEqual(refreshes.splice(0), ['rpa', 'feishu', 'stores']);
  };
  const click = (entrySelector, button) => listeners.click({target: {
    closest: selector => selector.split(/,\s*/).includes(entrySelector) ? button : null,
  }});
  return {location, listeners, calls, refreshes, expectBusiness, click};
}

test('legacy operations bookmarks and buttons still open and focus store connection', () => {
  const {location, listeners, calls, refreshes, expectBusiness, click} = routingHarness('#operations');
  const expectStores = () => expectBusiness('#store-connection', ['focus', 'stores']);
  expectStores();
  for (const hash of ['#operations/stores', '#operations?tab=team', '#operations#ops-brands', '#ops-overview',
    '#ops-team', '#ops-stores', '#ops-brands', '#ops-calendar', '#store-connection']) {
    location.hash = hash;
    listeners.hashchange();
    expectStores();
  }
  for (const [selector, dataset] of [['[data-view]', {view: 'operations'}], ['[data-go-view]', {goView: 'operations'}]]) {
    location.hash = '#business';
    listeners.hashchange();
    assert.deepEqual(calls.splice(0), ['top']);
    assert.deepEqual(refreshes.splice(0), ['rpa', 'feishu', 'stores']);
    click(selector, {dataset});
    expectStores();
  }
});

test('old sessions bookmarks and buttons fall back to the account connection page', () => {
  const {location, listeners, calls, expectBusiness, click} = routingHarness('#sessions');
  const expectConnections = () => expectBusiness('#business', ['top']);
  expectConnections();
  location.hash = '#sessions';
  listeners.hashchange();
  expectConnections();
  for (const [selector, button] of [
    ['[data-business-view]', {dataset: {businessView: 'sessions'}}],
    ['[data-view]', {dataset: {view: 'sessions'}}],
    ['[data-go-view]', {dataset: {goView: 'sessions'}}],
    ['#openReview', {id: 'openReview', dataset: {}}],
    ['[data-go-view]', {dataset: {goView: 'business'}}],
  ]) {
    location.hash = '#sources';
    listeners.hashchange();
    assert.deepEqual(calls.splice(0), ['top']);
    click(selector, button);
    expectConnections();
  }
});

test('user guidance uses the account connection heading and keeps the Feishu table name', () => {
  for (const source of [html, dependency, feishu, recordingSessions]) {
    assert.doesNotMatch(source, /经营与复盘\s*→\s*(?:经营数据|连接与采集)/);
    assert.match(source, /经营与复盘 → 账号连接与采集/);
  }
  assert.match(html, /直播场次与经营数据/);
  assert.match(feishu, /打开直播经营数据表/);
});

function coverageHarness() {
  const nodes = new Map();
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id, {textContent:''});
    return nodes.get(id);
  };
  const context = {
    $, state: {accounts: [], qianchuanHourlyCoverage: {lastCollectedAt:null, lastFailedAt:null}},
    qianchuanState:'unknown', qianchuanCheckUnavailable:false, coverageUnavailable:false, qianchuanAccount:null,
    qianchuanLabels:{logged_in:'已登录', unknown:'待确认'}, date: value => value,
    document:{querySelector: () => null},
  };
  context.account = () => context.state.accounts[0];
  vm.runInNewContext(`
    ${slice(rpa, '  const verified =', '  const uncertain =')}
    ${slice(rpa, '  function qianchuanSampleMessage(', '  function render() {')}
    ${slice(rpa, '  function showQianchuanStatus(', '  function renderCredentials() {')}
  `, context);
  const read = source => ['Status', 'Time', 'Reason'].map(field => $(`rpaCoverage${source}${field}`).textContent);
  return {context, read, render: context.renderCoverage, providerStatus: context.showQianchuanStatus};
}

test('empty coverage and opened or logged-in backends do not imply data connection', () => {
  const {context, read, render, providerStatus} = coverageHarness();
  render();
  assert.deepEqual(read('Compass'), ['未接通 · 不可采集', '尚无记录', '尚未添加罗盘账号。']);
  assert.deepEqual(read('Qianchuan'), ['未接通 · 可采集未确认', '尚无记录', '尚未取得千川官方分时记录。']);
  context.state.accounts = [{state:'ready', enabled:true, opened:true}];
  providerStatus({state:'logged_in', lastSuccessAt:'2026-06-01T08:00:00Z'});
  assert.deepEqual(read('Compass'), ['未接通 · 不可采集', '尚无记录', '所选罗盘账号尚未核验达人。']);
  assert.deepEqual(read('Qianchuan'), ['未接通 · 可采集未确认', '尚无记录', '尚未取得千川官方分时记录。官网登录仅确认会话。']);
  context.state.targetName = '合成直播号';
  Object.assign(context.state.accounts[0], {observedName:'合成直播号', observedUidMatchesStored:true,
    verifiedAt:'2026-06-01T08:00:00Z'});
  render();
  assert.deepEqual(read('Compass'), ['未接通 · 不可采集', '尚无记录', '罗盘账号已核验，尚无成功采集记录。']);
});

test('coverage uses only saved successful collection times and explains current failures', () => {
  const {context, read, render, providerStatus} = coverageHarness();
  const lastSync = '2026-06-01T08:00:00Z', lastCollectedAt = '2026-06-01T09:00:00Z';
  const format = value => new Date(value).toLocaleString('zh-CN', {dateStyle:'medium', timeStyle:'medium'});
  const account = {state:'partial', enabled:true, observedName:'合成直播号', observedUidMatchesStored:true,
    verifiedAt:'2026-06-01T10:00:00Z', lastSync};
  context.state = {targetName:'合成直播号', accounts:[account],
    qianchuanHourlyCoverage:{lastCollectedAt, lastFailedAt:'2026-06-01T11:00:00Z'}};
  providerStatus({state:'logged_in', lastSuccessAt:'2026-06-01T12:00:00Z'});
  assert.deepEqual(read('Compass'), ['已接通 · 部分可采集', format(lastSync), '部分罗盘数据接口失败。']);
  const [qStatus, qTime, qReason] = read('Qianchuan');
  assert.equal(qStatus, '曾采集 · 当前可采集未确认');
  assert.equal(qTime, format(lastCollectedAt));
  assert.match(qReason, /未取得千川官方分时数据/);
  account.state = 'ready';
  render();
  assert.equal(read('Compass')[0], '已接通 · 可采集');
  account.state = 'error';
  render();
  assert.deepEqual(read('Compass'), ['曾采集 · 当前不可采集', format(lastSync), '罗盘最近一次采集失败。']);
  context.coverageUnavailable = true;
  providerStatus(null, true);
  assert.match(read('Compass')[2], /读取本机罗盘采集状态失败/);
  assert.match(read('Qianchuan')[2], /读取本机千川分时采集状态失败.*官网会话状态读取失败/);
});

test('cumulative coverage distinguishes a baseline, a delta and a subsequent failure', () => {
  const {context, read, render} = coverageHarness();
  const baselineAt = '2026-06-01T08:07:00Z', deltaAt = '2026-06-01T09:05:00Z';
  const format = value => new Date(value).toLocaleString('zh-CN', {dateStyle:'medium', timeStyle:'medium'});
  const cumulative = {lastSampledAt:baselineAt, latestStatus:'baseline', latestReason:null};
  context.state.accounts = [{id:'synthetic', state:'ready'}];
  context.state.qianchuanCumulativeCoverage = {synthetic:cumulative, ignored:{lastCollectedAt:deltaAt}};
  render();
  assert.deepEqual(read('Qianchuan'), ['累计快照已采集 · 尚无差值', format(baselineAt), '已保存基线，尚无差值。 尚未取得千川官方分时记录。']);
  Object.assign(cumulative, {lastSampledAt:deltaAt, lastCollectedAt:deltaAt, latestStatus:'derived'});
  render();
  assert.equal(read('Qianchuan')[0], '已有累计快照差值');
  Object.assign(cumulative, {lastSampledAt:'2026-06-01T10:05:00Z', latestStatus:'read_failed', latestReason:'account_mismatch'});
  render();
  assert.deepEqual(read('Qianchuan'), ['累计快照 · 最近采样失败', format(deltaAt), '千川页面与已保存目标户不匹配，已停止采集。 尚未取得千川官方分时记录。']);
});

test('store registration describes local metadata without implying order collection', async () => {
  const create = () => ({
    textContent:'', children:[], classList:{toggle() {}}, addEventListener() {}, setAttribute() {},
    replaceChildren() { this.children = []; }, append(...children) { this.children.push(...children); },
  });
  const nodes = new Map();
  const getElementById = id => {
    if (!nodes.has(id)) nodes.set(id, create());
    return nodes.get(id);
  };
  let result = {stores:[]};
  const window = {};
  vm.runInNewContext(operations, {
    document:{getElementById, createElement:create}, window, currentView:'monitor',
    fetch: async (path, options) => {
      assert.equal(path, '/api/operations-workspace');
      assert.equal(options, undefined);
      return {ok:!!result, json:async () => result || {}};
    },
  });
  const reason = getElementById('opsStoreCoverageReason');
  assert.equal(await window.LiveOperations.refresh(), true);
  assert.match(reason.textContent, /尚未在本机登记店铺.*未接入平台订单/);
  result = {stores:[{name:'合成店铺', platform:'douyin', active:true}]};
  assert.equal(await window.LiveOperations.refresh(), true);
  assert.match(reason.textContent, /仅在本机登记.*未接入订单数据/);
  assert.match(getElementById('opsStoreRows').children[0].children[0].children[2].textContent, /平台未接通/);
  result = null;
  assert.equal(await window.LiveOperations.refresh(), false);
  assert.match(reason.textContent, /读取本机登记失败.*平台订单仍未接入/);
});

test('collection detail shows coverage and source state without rendering business metrics', () => {
  const host = { innerHTML:'' };
  const code = slice(rpa, '  function renderCollectionDetail(data) {', '  async function loadDetail() {');
  const context = { $: id => { assert.equal(id, 'rpaDetail'); return host; },
    account: () => ({ interval:3600 }), actionBusy:false, retryAfter: () => null,
    date: () => '采样时间', esc: value => String(value), Date };
  const data = { room:{state:'ended'}, latest:{time:new Date().toISOString(),
    endpoints:{one:{ok:true},two:{ok:false}}, metrics:[{display:'SHOULD_NOT_RENDER'}]},
    historyReport:{retrievedAt:new Date().toISOString(), endpoints:{one:{ok:true}},
      metrics:[{display:'SHOULD_NOT_RENDER'}]}, hourly:[{grain:'官方小时', status:'已读取'},
        {grain:'边界快照', status:'缺失'}, {grain:'实际采样窗口', status:'已读取',
          source:'累计快照差值', derivation:'累计快照差值', display:'SHOULD_NOT_RENDER'}] };
  const render = () => vm.runInNewContext(`${code}\nrenderCollectionDetail(data);`, {...context, data});
  render();
  assert.match(host.innerHTML, /部分来源失败，待核对/);
  assert.match(host.innerHTML, /官方小时：1\/1.*边界快照：0\/1.*累计快照差值：1\/1/);
  assert.match(host.innerHTML, /读取历史报表|重新读取历史报表/);
  assert.doesNotMatch(host.innerHTML, /采集千川累计快照/);
  data.room.state = 'live';
  render();
  assert.match(host.innerHTML, /采集千川累计快照/);
  assert.doesNotMatch(host.innerHTML, /SHOULD_NOT_RENDER|<svg|<table|本机采样趋势|商品表现/);
});

test('old-table success never marks the new hourly fact sync enabled or verified', () => {
  const code = slice(feishu, '  function safeLink(value) {', '  function refresh() {');
  const host = { innerHTML:'' };
  const context = { $: id => { assert.equal(id, 'feishuWorkspace'); return host; },
    state:{configured:true, enabled:true, verified:true, url:'https://example.invalid/base',
      pending:0, synced:1, lastSuccess:'2026-11-17T01:00:00Z', fields:[], accounts:[], accountIds:[]},
    hourlyState:{configured:true, enabled:false, verified:false, delivered:0, pending:1,
      deferred:1, lastSuccess:null, nextRetry:'2026-11-17T02:00:00Z', error:'合成失败'},
    localError:'', hourlyError:'', actionBusy:false, count: value => String(value ?? 0),
    date: value => value || '尚无记录', esc: value => String(value), URL };
  vm.runInNewContext(`${code}\nrender();`, context);
  assert.match(host.innerHTML, /小时事实表交付[\s\S]*未启用 \/ 未验证/);
  assert.match(host.innerHTML, /本地待交付[\s\S]*等待重试[\s\S]*最后成功/);
  assert.match(host.innerHTML, /错误：合成失败/);
  assert.match(host.innerHTML, /旧表同步（兼容）/);
  assert.doesNotMatch(host.innerHTML, /href="https:\/\/example\.invalid/);
  context.state.verified = false;
  vm.runInNewContext(`${code}\nrender();`, context);
  assert.match(host.innerHTML, /旧表已开启，连接未验证/);
  assert.doesNotMatch(host.innerHTML, /feishu-badge active/);
});
