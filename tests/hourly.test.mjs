import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../rpa/store.mjs';
import { Collector } from '../rpa/collector.mjs';
import { boundaryWindow, compassHourlyRows, qianchuanHourCoverage, qianchuanHourlyFailure, qianchuanHourlyRequest, qianchuanHourlyRows } from '../rpa/hourly.mjs';
import { FEISHU_FIELDS, FeishuClient, FeishuSync } from '../rpa/feishu.mjs';
import { REVIEW_FIELDS, REVIEW_METRICS, reviewRows } from '../rpa/hourly-review.mjs';

const account = { id: 'local-test', uid: '1001', name: '雪梨老师阅读100篇' };
const room = { id: '2001', startedAt: '2026-11-15 08:12:00', state: 'live' };
const sampledAt = '2026-11-15T01:01:00.000Z';

test('hour boundary stores Compass observations without claiming hourly increments', () => {
  assert.deepEqual(boundaryWindow(sampledAt), { hourStart: '2026-11-15 08:00:00', hourEnd: '2026-11-15 09:00:00' });
  assert.equal(boundaryWindow('2026-11-15T01:06:00Z'), null);
  const snapshot = { state: 'live', metrics: [
    { key: 'online_user_cnt', value: 0, display: '0', unit: '人' },
    { key: 'watch_pay_ucnt_ratio', value: 0.03, display: '3%', unit: '%' },
    { key: 'gpm', value: 8, display: '8', unit: '元' },
    { key: 'avg_watch_duration', value: 20, display: '20', unit: '秒' },
  ], spendReconciliation: { compass: { amount: '2.00', display: '2.00' } } };
  const rows = compassHourlyRows(account, room, snapshot, sampledAt);
  assert.equal(rows.length, 15);
  assert.equal(rows[0].grain, '边界快照');
  assert.match(rows[0].statisticalWindow, /字段级小时映射未核实/);
  assert.equal(rows[0].value, 0);
  assert.equal(rows.find(row => row.metricKey === 'pay_amt').status, '缺失');
  assert.equal(rows.at(-1).grain, '独立对照');
  assert.match(rows.at(-1).statisticalWindow, /非小时消耗/);
  assert.ok(!rows[0].sessionKey.includes(account.uid));
  assert.equal(rows[0].display, '0');
  assert.equal(rows.find(row => row.metricKey === 'gpm').value, 8);
  assert.equal(rows.find(row => row.metricKey === 'avg_watch_duration').value, 20);
});

test('review schema uses the official five dimensions and four rates without guessing room totals', () => {
  assert.deepEqual(REVIEW_METRICS.slice(0, 9).map(([name]) => name), [
    '直播间曝光人数', '直播间进入人数', '商品曝光人数', '商品点击人数', '商品成交人数',
    '观看点击率', '商品曝光率', '商品点击率', '点击支付率',
  ]);
  assert.equal(new Set(REVIEW_FIELDS).size, REVIEW_FIELDS.length);
  assert.ok(REVIEW_FIELDS.length < 300);
  for (const type of ['直投', '短视频', '合计']) {
    for (const metric of ['消耗', '展现', '点击', 'CPM', '点击率', '转化数',
      '转化率', '转化成本', '转化目标', '成交金额', 'ROI']) {
      assert.ok(REVIEW_FIELDS.includes(`千川${type}·${metric}·性质`));
    }
  }
  const base = { account: account.id, room: room.id, sessionKey: 'session:synthetic',
    hourStart: '2026-11-15 08:00:00', hourEnd: '2026-11-15 09:00:00',
    sampledAt, status: '已读取', version: 'live:fixed', source: '电商罗盘',
    grain: '边界快照', value: 12, display: '12', unit: '人' };
  const fields = reviewRows([
    { ...base, metricKey: 'product_show_ucnt' },
    { ...base, metricKey: 'product_click_ucnt' },
    { ...base, metricKey: 'pay_ucnt' },
  ], Date.parse('2026-11-15T02:00:00Z'))[0].fields;
  for (const name of ['商品曝光人数', '商品点击人数', '商品成交人数'])
    assert.equal(fields[`${name}·性质`], '未采集');
  assert.equal(fields['商品点击人数（罗盘候选）·性质'], '边界快照');
  assert.equal(fields['支付人数·性质'], '边界快照');
});

test('hourly follow unit discards nan and state needs a reliable signal', () => {
  const snapshot = { state: 'unknown', metrics: [
    { key: 'follow_anchor_ucnt', value: 3, display: '3', unit: 'nan' },
  ] };
  const uncertain = compassHourlyRows(account, { ...room, state: 'unknown' }, snapshot, sampledAt);
  assert.equal(uncertain.find(row => row.metricKey === 'follow_anchor_ucnt').unit, '人');
  assert.equal(uncertain[0].streamState, '直播状态待确认');
  const ended = compassHourlyRows(account, { ...room, state: 'ended' }, snapshot, sampledAt);
  assert.equal(ended[0].streamState, '下播后');
  assert.equal(compassHourlyRows(account, room, { state: 'unknown', metrics: [] }, sampledAt)[0].streamState, '在播观测');
});

test('stored uncertain hourly row resolves only with ended report and final values', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'liveops-hourly-final-'));
  const store = new Store(root);
  try {
    store.save(account);
    store.saveRoom(account.id, { ...room, state: 'ended' });
    const row = compassHourlyRows(account, { ...room, state: 'unknown' },
      { state: 'unknown', metrics: [{ key: 'follow_anchor_ucnt', value: 3, display: '3', unit: 'nan' }] }, sampledAt)
      .find(item => item.metricKey === 'follow_anchor_ucnt');
    store.saveHourly([{ ...row, unit: 'nan' }]);
    const state = () => store.hourly(account.id, room.id)[0];
    assert.equal(state().streamState, '直播状态待确认');
    assert.equal(state().unit, '人');
    const report = { roomState: 'ended', endedAt: '2026-11-15T00:30:00.000Z',
      endpoints: { historyBasic: { ok: true } }, metrics: [{ key: 'follow_anchor_ucnt', value: 3 }] };
    store.saveHistoryReport(account.id, room.id, report, {});
    assert.equal(state().streamState, '下播后');
    store.saveHistoryReport(account.id, room.id, { ...report, metrics: [{ value: null }] }, {});
    assert.equal(state().streamState, '直播状态待确认');
  } finally { store.close(); fs.rmSync(root, { recursive: true }); }
});

test('Qianchuan hourly report keeps official buckets, current room and live/post-live versions', () => {
  const request = qianchuanHourlyRequest('3001', room, new Date(sampledAt));
  assert.deepEqual(request.body.Dimensions, ['room_id', 'stat_time_hour']);
  assert.equal(request.body.Filters.Conditions.find(item => item.Field === 'room_id').Values[0], room.id);
  const item = (hour, id = room.id) => ({ Dimensions: { room_id: { Value: id }, stat_time_hour: { ValueStr: hour } },
    Metrics: { stat_cost: { Value: 1.25, ValueStr: '1.25' } } });
  const body = { status_code: 0, data: { StatsData: { Rows: [item('2026-11-15 08:00:00')] } } };
  const [live] = qianchuanHourlyRows(body, account, room, sampledAt);
  const [ended] = qianchuanHourlyRows(body, account, { ...room, state: 'ended' }, '2026-11-15T02:01:00Z');
  assert.equal(live.grain, '官方小时');
  assert.equal(live.value, 1.25);
  assert.equal(live.streamState, '在播读数');
  assert.equal(ended.streamState, '下播后重报');
  assert.notEqual(live.version, ended.version);
  assert.equal(qianchuanHourlyRows(body, account, { ...room, state: 'unknown' }, sampledAt)[0].streamState, '直播状态待确认');
  const failure = qianchuanHourlyFailure(account, room, sampledAt, '无权读取');
  assert.equal(failure.value, null);
  assert.equal(failure.valueKind, '未取得官方值');
  assert.equal(failure.reason, '无权读取');
  assert.throws(() => qianchuanHourlyRows({ ...body, data: { StatsData: { Rows: [item('2026-11-15 08:00:00', 'other')] } } }, account, room, sampledAt), /其他直播间/);
  assert.throws(() => qianchuanHourlyRows({ ...body, data: { StatsData: { Rows: [item('2026-11-15 08:00:00'), item('2026-11-15 08:00:00')] } } }, account, room, sampledAt), /重复/);
  assert.throws(() => qianchuanHourlyRows({ ...body, data: { StatsData: { Rows: Array(1000).fill(null) } } }, account, room, sampledAt), /分页完整性未核实/);
  assert.throws(() => qianchuanHourlyRows({ ...body, data: { StatsData: { Rows: [item('2026-11-15 07:00:00')] } } }, account, room, sampledAt), /超出目标场次/);
  assert.throws(() => qianchuanHourlyRows({ ...body, data: { StatsData: { Rows: [item('2026-11-15 10:00:00')] } } }, account, room, sampledAt), /超出目标场次/);
  assert.throws(() => qianchuanHourlyRows({ ...body, data: { StatsData: { Rows: body.data.StatsData.Rows, HasMore: true } } }, account, room, sampledAt), /仍有后页/);
  assert.throws(() => qianchuanHourlyRows({ ...body, data: { StatsData: { Rows: body.data.StatsData.Rows, Total: 2 } } }, account, room, sampledAt), /总数与单页不符/);
  assert.equal(qianchuanHourlyRows({ ...body, data: { StatsData: { Rows: body.data.StatsData.Rows, Total: 1, HasMore: false } } }, account, room, sampledAt)[0].hourCoverage, '已覆盖');
});

test('official hour coverage identifies gaps without synthesizing zero rows', () => {
  const row = hourStart => ({ hourStart });
  const live = { ...room, startedAt: '2026-11-15 08:12:00' };
  const complete = qianchuanHourCoverage([row('2026-11-15 08:00:00'), row('2026-11-15 09:00:00')],
    live, '2026-11-15T02:01:00Z');
  assert.deepEqual(complete, { status: '已覆盖', expected: 2, observed: 2, missing: [] });
  const partial = qianchuanHourCoverage([row('2026-11-15 08:00:00')], live, '2026-11-15T02:01:00Z');
  assert.deepEqual(partial.missing, ['2026-11-15 09:00:00']);
  assert.equal(partial.status, '有缺口');
  const report = { status_code: 0, data: { StatsData: { Rows: [{
    Dimensions: { room_id: { Value: room.id }, stat_time_hour: { ValueStr: '2026-11-15 08:00:00' } },
    Metrics: { stat_cost: { Value: 0, ValueStr: '0' } },
  }] } } };
  const parsed = qianchuanHourlyRows(report, account, live, '2026-11-15T02:01:00Z');
  assert.equal(parsed[0].value, 0);
  assert.equal(parsed[0].paginationVerified, true);
  assert.equal(parsed[0].hourCoverage, '有缺口');
  assert.deepEqual(parsed[0].missingHours, ['2026-11-15 09:00:00']);
  assert.equal(parsed.length, 1);
  assert.equal(qianchuanHourCoverage([], live, '2026-11-15T02:01:00Z').status, '有缺口');
  assert.equal(qianchuanHourCoverage([row('2026-11-15 08:00:00')],
    { ...live, state: 'ended' }, '2026-11-15T04:01:00Z').status, '待确认');
  const ended = qianchuanHourCoverage([row('2026-11-15 08:00:00')],
    { ...live, state: 'ended', endedAt: '2026-11-15 08:35:00' }, '2026-11-15T04:01:00Z');
  assert.equal(ended.status, '已覆盖');
  assert.equal(ended.expected, 1);
  assert.equal(qianchuanHourCoverage([row('2026-11-15 08:00:00')],
    { ...live, startedAt: '2026-11-15' }, '2026-11-15T02:01:00Z').status, '待确认');
});

test('hourly store retains separate source and report versions', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'liveops-hourly-'));
  const store = new Store(root);
  try {
    store.save(account); store.saveRoom(account.id, room);
    const report = { status_code: 0, data: { StatsData: { Rows: [{
      Dimensions: { room_id: { Value: room.id }, stat_time_hour: { ValueStr: '2026-11-15 08:00:00' } },
      Metrics: { stat_cost: { Value: 1.25, ValueStr: '1.25' } },
    }] } } };
    const first = qianchuanHourlyRows(report, account, room, sampledAt);
    store.saveHourly(first);
    store.saveHourly(first);
    store.saveHourly(qianchuanHourlyRows(report, account, { ...room, state: 'ended' }, '2026-11-15T02:01:00Z'));
    assert.equal(store.hourly(account.id, room.id).length, 2);
    assert.notEqual(store.hourly(account.id, room.id)[0].key, store.hourly(account.id, room.id)[1].key);
  } finally { store.close(); fs.rmSync(root, { recursive: true }); }
});

test('startup snapshot backfill stays within the enabled target connection', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'liveops-hourly-scope-'));
  const store = new Store(root);
  try {
    store.save({ ...account, enabled: false }); store.setTargetName(account.name);
    store.saveRoom(account.id, room);
    store.db.prepare('INSERT INTO snapshots(account,room,time,json,raw) VALUES (?,?,?,?,?)')
      .run(account.id, room.id, sampledAt, JSON.stringify({ state: 'live', metrics: [] }), '{}');
    const collector = new Collector(store, { root });
    assert.equal(store.hourly(account.id, room.id).length, 0);
    await collector.feishu.close();
  } finally { store.close(); fs.rmSync(root, { recursive: true }); }
});

test('review rows keep separate hours, versions, provenance and previous-hour comparison', () => {
  const base = { account: account.id, room: room.id, sessionKey: 'session:synthetic', source: '巨量千川',
    metricKey: 'stat_cost', grain: '官方小时', status: '已读取', unit: '元', version: 'live:2026-11-15 10:00:00' };
  const rows = [
    { ...base, hourStart: '2026-11-15 08:00:00', hourEnd: '2026-11-15 09:00:00', sampledAt: '2026-11-15T01:01:00Z', value: 2, display: '2' },
    { ...base, hourStart: '2026-11-15 09:00:00', hourEnd: '2026-11-15 10:00:00', sampledAt: '2026-11-15T02:01:00Z', value: 3, display: '3' },
    { ...base, hourStart: '2026-11-15 09:00:00', hourEnd: '2026-11-15 10:00:00', sampledAt: '2026-11-15T02:02:00Z', value: 99, display: '99' },
    { ...base, hourStart: '2026-11-15 09:00:00', hourEnd: '2026-11-15 10:00:00', sampledAt: '2026-11-15T02:03:00Z', value: 4, display: '4', version: 'post-live:2026-11-15 10:00:00' },
  ];
  const reviews = reviewRows(rows, Date.parse('2026-11-15T03:00:00Z'));
  assert.equal(reviews.length, 3);
  assert.notEqual(reviews[0].key, reviews[1].key);
  assert.notEqual(reviews[1].key, reviews[2].key);
  const live = reviews.find(row => row.hourStart.endsWith('09:00:00') && row.version === 'live');
  assert.equal(live.fields['投放消耗·本小时'], '99 元');
  assert.equal(live.fields['投放消耗·上一小时'], '2 元');
  assert.equal(live.fields['投放消耗·变化'], '97 元');
  assert.equal(live.fields['CPM·性质'], '未采集');
  assert.equal(reviews.find(row => row.version === 'post-live').fields['投放消耗·上一小时'], '');
});

test('review calculations require matching official-hour inputs and mark calculated values', () => {
  const base = { account: account.id, room: room.id, sessionKey: 'session:synthetic',
    hourStart: '2026-11-15 08:00:00', hourEnd: '2026-11-15 09:00:00',
    sampledAt: '2026-11-15T01:01:00Z', status: '已读取', version: 'live:fixed' };
  const revenue = { ...base, source: '电商罗盘', metricKey: 'pay_amt',
    value: 20, display: '20', unit: '元', grain: '官方小时' };
  const viewers = { ...base, source: '电商罗盘', metricKey: 'watch_ucnt',
    value: 10, display: '10', unit: '人', grain: '官方小时' };
  const calculated = reviewRows([revenue, viewers], Date.parse('2026-11-15T02:00:00Z'))[0].fields;
  assert.equal(calculated['GPM·本小时'], '2000.00 元');
  assert.equal(calculated['GPM·性质'], '本机计算值');
  assert.equal(calculated['CPM·性质'], '未采集');
  const boundary = reviewRows([{ ...revenue, grain: '边界快照' }, viewers], Date.parse('2026-11-15T02:00:00Z'))[0].fields;
  assert.equal(boundary['GPM·性质'], '未采集');
  const otherSource = reviewRows([revenue, { ...viewers, source: '巨量千川' }],
    Date.parse('2026-11-15T02:00:00Z'))[0].fields;
  assert.equal(otherSource['GPM·性质'], '未采集');
  const customers = { ...viewers, metricKey: 'pay_ucnt', value: 4, display: '4' };
  const unitPrice = reviewRows([revenue, customers], Date.parse('2026-11-15T02:00:00Z'))[0].fields;
  assert.equal(unitPrice['客单价·本小时'], '5.00 元');
  assert.equal(unitPrice['客单价·性质'], '本机计算值');
});

test('official total spend never fills unverified direct, video or traffic-source columns', () => {
  const base = { account: account.id, room: room.id, sessionKey: 'session:synthetic',
    hourStart: '2026-11-15 08:00:00', hourEnd: '2026-11-15 09:00:00',
    sampledAt, status: '已读取', version: 'live:fixed' };
  const fields = reviewRows([
    { ...base, source: '巨量千川', metricKey: 'stat_cost', value: 7, display: '7',
      unit: '元', grain: '官方小时' },
    { ...base, source: '电商罗盘', metricKey: 'gpm', value: 9, display: '9',
      unit: '元', grain: '边界快照' },
    { ...base, source: '电商罗盘', metricKey: 'avg_watch_duration', value: 20,
      display: '20', unit: '秒', grain: '边界快照' },
    { ...base, source: '电商罗盘', metricKey: 'product_click_pay_ucnt_ratio', value: 0.1,
      display: '10%', unit: '%', grain: '边界快照' },
    { ...base, source: '电商罗盘', metricKey: 'watch_pay_ucnt_ratio', value: 0.02,
      display: '2%', unit: '%', grain: '边界快照' },
  ], Date.parse('2026-11-15T02:00:00Z'))[0].fields;
  assert.equal(fields['千川合计·消耗·本小时'], '7 元');
  assert.equal(fields['千川合计·消耗·性质'], '官方小时值');
  for (const type of ['直投', '短视频']) {
    assert.equal(fields[`千川${type}·消耗·性质`], '未采集');
    assert.equal(fields[`千川${type}·转化率·性质`], '未采集');
    assert.equal(fields[`千川${type}·CPM·性质`], '未采集');
  }
  assert.equal(fields['流量千川·进房人数·性质'], '未采集');
  assert.equal(fields['GPM·性质'], '未采集');
  assert.equal(fields['人均观看时长·性质'], '边界快照');
  assert.equal(fields['点击支付率·本小时'], '');
  assert.equal(fields['观看支付转化率·本小时'], '');
});
