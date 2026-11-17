import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.join(import.meta.dirname, '..');
const rpa = fs.readFileSync(path.join(root, 'rpa-ui.js'), 'utf8');
const feishu = fs.readFileSync(path.join(root, 'feishu-ui.js'), 'utf8');
const html = fs.readFileSync(path.join(root, '直播操盘台.html'), 'utf8');
const slice = (source, start, end) => {
  const from = source.indexOf(start), to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `${start} exists`);
  return source.slice(from, to);
};

test('business pane keeps login and review, and removes dashboard navigation', () => {
  const pane = slice(html, '<div id="businessDataPane"', '<section class="business-pane" id="view-sessions"');
  assert.match(pane, /id="rpaProviders"/);
  assert.match(pane, /id="rpaIdentity"/);
  assert.match(pane, /id="feishuWorkspace"/);
  assert.doesNotMatch(slice(rpa, '  function ensureWorkspaceShell() {', '  function render() {'), /data-rpa-view="(?:accounts|rooms)"/);
  assert.doesNotMatch(rpa, /直播数据概览|场次趋势与直播间预览|本机采样趋势|历史经营汇总/);
  assert.match(rpa, /真实评论源尚未接通/);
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
        {grain:'边界快照', status:'缺失'}] };
  vm.runInNewContext(`${code}\nrenderCollectionDetail(data);`, {...context, data});
  assert.match(host.innerHTML, /部分来源失败，待核对/);
  assert.match(host.innerHTML, /官方小时：1\/1.*边界快照：0\/1/);
  assert.match(host.innerHTML, /读取历史报表|重新读取历史报表/);
  assert.match(host.innerHTML, /刷新千川分时/);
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
