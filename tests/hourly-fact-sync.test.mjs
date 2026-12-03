import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../rpa/store.mjs';
import { FeishuSync, FeishuClient, FEISHU_FIELDS } from '../rpa/feishu.mjs';
import { FACT_DATE_FIELDS, FACT_FIELDS, FACT_NUMBER_FIELDS, saveFactLocation } from '../rpa/hourly-fact.mjs';
import { HourlyFactSync, prepareFactRows } from '../rpa/hourly-fact-sync.mjs';
import { reconcileSpend } from '../rpa/spend-reconciliation.mjs';

const since = '2026-11-30T00:00:00.000Z';
const firstAt = '2026-11-30T01:17:00.000Z', secondAt = '2026-11-30T02:18:00.000Z';
const account = { id: '3385a016-82a5-4438-ab2e-cb0abbfeea9b', uid: '960320393707584', name: '麦奇说-同步背单词',
  observedName: '麦奇说-同步背单词', observedUidMatchesStored: true, verifiedAt: since, state: 'paused' };
const room = { id: '20001', state: 'live' };
const sessionKey = `compass:${account.uid}:${room.id}`;
const fields = (names, types = {}) => names.map(field_name => ({ field_name, type: types[field_name] ?? 1 }));
const textSegments = text => [{ text: text.slice(0, 3), type: 'text' }, { text: '', type: 'text' },
  { text: text.slice(3), type: 'text' }];
const originals = fields => JSON.parse(fields['指标可信性']);
const response = data => ({ ok: true, status: 200, json: async () => ({ code: 0, data }) });

function api() {
  const remote = new Map(), calls = [];
  const state = { lose: false, fail: false, duplicate: false, hourlyFields: [...FACT_FIELDS],
    hourlyTypes: {}, searchFields: null, onSearch: null };
  const fetcher = async (url, request) => {
    const route = new URL(url).pathname, body = request.body && JSON.parse(request.body);
    const table = route.match(/\/tables\/([^/]+)/)?.[1];
    calls.push({ route, method: request.method, body, token: new URL(url).searchParams.get('client_token') });
    if (route.endsWith('/oauth/v3/token')) return { ok: true, status: 200,
      json: async () => ({ code: 0, access_token: 'fixture-token', expires_in: 7200 }) };
    if (route.endsWith('/tables')) return response({ items: [
      { name: '小时事实表', table_id: 'tblHourly' }, { name: '场次累计', table_id: 'tblSession' },
    ], has_more: false });
    if (route.endsWith('/fields')) {
      assert.equal(request.method, 'GET', 'sync must never create fields');
      return response({ items: table === 'tblSession' ? fields(FEISHU_FIELDS)
        : fields(state.hourlyFields, state.hourlyTypes), has_more: false });
    }
    if (route.endsWith('/records/search')) {
      state.onSearch?.();
      const key = body.filter.conditions[0].value[0];
      const found = [...remote.values()].filter(item => item.table === table && item.fields.同步键 === key)
        .map(item => state.searchFields && table === 'tblHourly'
          ? { ...item, fields: state.searchFields(structuredClone(item.fields)) } : item);
      return response({ items: state.duplicate && found.length ? [...found, found[0]] : found, has_more: false });
    }
    if (route.includes('/records')) {
      if (state.fail) throw new Error('fixture network failure');
      assert.ok(Object.entries(body.fields).every(([name, value]) => {
        const type = table === 'tblSession' ? 1 : state.hourlyTypes[name] ?? 1;
        return (table === 'tblSession' ? FEISHU_FIELDS : state.hourlyFields).includes(name) &&
          (type === 1 ? typeof value === 'string' : value === null || typeof value === 'number');
      }), 'writes must match existing column types');
      const record_id = request.method === 'PUT' ? route.split('/').at(-1) : 'recFixture' + remote.size;
      const old = remote.get(record_id);
      const record = { table, record_id, fields: { ...old?.fields, ...body.fields } };
      remote.set(record_id, record);
      if (state.lose) { state.lose = false; throw new Error('fixture lost response'); }
      return response({ record });
    }
    throw new Error('Unexpected fixture route');
  };
  return { state, remote, calls, fetcher };
}

const compassMetrics = [
  ['online_user_cnt', '在线人数', 1200, '1,200', '人'],
  ['pay_ucnt', '支付人数', 32, '32', '人'],
  ['pay_amt', '成交金额', 1234.5, '1,234.50', '元'],
  ['pay_combo_cnt', '成交订单', 35, '35', '单'],
  ['gpm', '千次观看成交额', 500.02, '500.02', '元'],
  ['watch_pay_ucnt_ratio', '观看支付转化', 0.0625, '6.25', '%'],
  ['avg_watch_duration', '平均观看时长', 41, '41', '秒'],
  ['follow_anchor_ucnt', '新增关注', 0, '0', '人'],
];

function fixture(t, { hourlySince = since, target = account.name } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hourly-original-fixture-'));
  const store = new Store(root), remote = api();
  store.save({ ...account, name: target, observedName: target });
  store.setTargetName(target); store.saveRoom(account.id, room);
  const sync = new FeishuSync(store, { clientFactory: config => new FeishuClient(config, remote.fetcher) });
  sync.configure({ url: 'https://fixture.feishu.cn/base/appFixture?table=tblSession',
    appId: 'cli_fixture', appSecret: 'fixture-secret', accountIds: [account.id], hourlySince });
  saveFactLocation(path.join(root, 'hourly-fact-table.json'), 'appFixture', 'tblHourly');
  let clock = Date.parse(secondAt);
  const writers = [];
  const writer = () => {
    const result = new HourlyFactSync(root, store, { fetcher: remote.fetcher, now: () => clock });
    writers.push(result); return result;
  };
  const sample = (at, amount, extra = {}) => store.saveCumulativeSpend(account.id, room.id, '30001', {
    accountVerified: true, roomId: room.id, streamState: 'live', scope: 'fixture-visible-room-total',
    amount, display: amount, unit: '元', sampledAt: at, ...extra,
  });
  const saveSnapshot = (time, { metrics, products, state, endpoints, spendReconciliation, ...overrides } = {}) => {
    const sampledAt = new Date(Date.parse(time) - 2000).toISOString();
    const snapshot = {
      state: state ?? 'live',
      metrics: metrics ?? compassMetrics.map(([key, label, value, display, unit]) => ({ key, label, value, display, unit })),
      products: products ?? [{ id: '40001' }, { id: '40002' }],
      endpoints: endpoints ?? { base: { ok: true }, core: { ok: true }, products: { ok: true } },
      spendReconciliation: spendReconciliation === undefined
        ? reconcileSpend(room.id, { roomId: room.id, amount: '34.50', unit: '元', sampledAt }, null)
        : spendReconciliation,
      ...overrides,
    };
    store.db.prepare('INSERT INTO snapshots(account,room,time,json,raw) VALUES (?,?,?,?,?)')
      .run(account.id, room.id, time, JSON.stringify(snapshot), '{}');
    return snapshot;
  };
  t.after(async () => {
    await sync.close();
    writers.forEach(item => item.close());
    store.close(); fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, store, sync, remote, writer, sample, saveSnapshot, advance: () => { clock += 3600000; } };
}

test('product sync appends two hourly originals for the current account while retaining one session row', async t => {
  const f = fixture(t);
  f.remote.remote.set('recExistingSession', { table: 'tblSession', record_id: 'recExistingSession',
    fields: { 同步键: sessionKey, 在线人数: 'old' } });
  assert.equal(f.sample('2026-11-30T01:16:59.000Z', null, { ok: false, error: 'room_mismatch' }).status, 'read_failed');
  const firstSnapshot = f.saveSnapshot(firstAt);
  f.sync.sync(); await f.sync.busy;
  assert.equal(f.sync.state().error, null);
  const firstHourly = [...f.remote.remote.values()].find(row => row.table === 'tblHourly');
  const firstJson = JSON.stringify(firstHourly);
  const secondSnapshot = f.saveSnapshot(secondAt, {
    metrics: firstSnapshot.metrics.map(metric => metric.key === 'online_user_cnt'
      ? { ...metric, value: 1350, display: '1,350' } : metric),
  });
  f.sync.sync(); await f.sync.busy;
  assert.equal(f.sync.state().error, null);
  const hours = [...f.remote.remote.values()].filter(row => row.table === 'tblHourly');
  assert.equal(hours.length, 2);
  const sessionRows = [...f.remote.remote.values()].filter(row => row.table === 'tblSession');
  assert.deepEqual(sessionRows.map(row => [row.record_id, row.fields.同步键, row.fields.在线人数]),
    [['recExistingSession', sessionKey, '1,350 人']]);
  assert.equal(sessionRows[0].fields['罗盘消耗'], '34.50 元');
  assert.equal(sessionRows[0].fields['千川消耗'], '');
  assert.equal(f.remote.calls.filter(call => call.route.endsWith('/tblSession/records/recExistingSession') &&
    call.method === 'PUT').length, 2);
  assert.equal(JSON.stringify(f.remote.remote.get(firstHourly.record_id)), firstJson);
  assert.deepEqual(hours.map(row => row.fields['小时开始（北京时间）']), ['2026-11-30 09:00:00', '2026-11-30 10:00:00']);
  assert.deepEqual(hours.map(row => row.fields['小时结束（北京时间）']), ['2026-11-30 10:00:00', '2026-11-30 11:00:00']);
  assert.deepEqual(hours.map(row => row.fields['边界快照·在线人数']), ['1200', '1350']);
  assert.deepEqual(hours.map(row => row.fields['采样时间']), [firstAt, secondAt]);
  const capture = ({ value, display, unit, sampledAt }) => ({ value, display, unit, sampledAt });
  for (const [index, snapshot] of [firstSnapshot, secondSnapshot].entries()) {
    const { accountName, metrics } = originals(hours[index].fields);
    assert.equal(accountName, account.name);
    const sampledAt = [firstAt, secondAt][index];
    for (const { key, value, display, unit } of snapshot.metrics)
      assert.deepEqual(capture(metrics[key]), { value, display, unit, sampledAt }, key);
    assert.equal(metrics.product_count.value, snapshot.products.length);
    assert.equal(metrics.product_count.display, String(snapshot.products.length));
    assert.equal(typeof metrics.product_count.unit, 'string');
    assert.equal(metrics.product_count.sampledAt, sampledAt);
    const spend = snapshot.spendReconciliation.compass;
    assert.deepEqual(capture(metrics.compass_spend), { value: spend.amount, display: spend.display,
      unit: spend.unit, sampledAt: spend.time });
    assert.equal(metrics.qianchuan_spend, undefined);
    assert.ok(!hours[index].fields['官方小时消耗（元）']);
  }
  assert.ok(hours.every(row => !Object.keys(row.fields).some(key => /差值|增长|变化|上一小时/.test(key))));
  assert.ok(hours.every(row => !/room_mismatch|累计快照差值/.test(row.fields['指标可信性'])));
  assert.deepEqual(f.store.cumulativeSpendFacts(account.id), []);
  assert.ok(!f.remote.calls.some(call => call.route.includes('/tblHourly/records/') && call.method === 'PUT'));
  assert.equal(f.sync.pendingHourly().length, 0);
  assert.equal(f.sync.state().hourlySynced, 2);
});

test('any exact configured target works; similar names, changed identity and ambiguity fail closed', async t => {
  const f = fixture(t, { target: '另一完整演示名称' });
  f.saveSnapshot(firstAt);
  f.store.save({ ...account, id: 'fixture-old', uid: '10002', name: '雪梨老师阅读100篇',
    observedName: '雪梨老师阅读100篇' });
  assert.equal((await f.writer().sync({ since })).delivered, 1);
  const original = f.store.account(account.id);
  for (const patch of [{ observedName: '另一完整演示' }, { state: 'account_changed' },
    { observedUidMatchesStored: false }, { uid: '' }]) {
    f.store.save({ ...original, ...patch });
    assert.throws(() => prepareFactRows(f.store, since), /账号|身份/);
  }
  f.store.save(original);
  f.store.setTargetName('另一完整演示名');
  assert.throws(() => prepareFactRows(f.store, since), /唯一/);
  f.store.setTargetName(original.name);
  f.store.save({ ...original, id: 'fixture-duplicate', uid: '10002' });
  assert.throws(() => prepareFactRows(f.store, since), /唯一/);
});

test('same-hour samples and later since boundaries never replace the original hourly row', async t => {
  const f = fixture(t);
  f.saveSnapshot('2026-11-30T01:05:00.000Z', { metrics: [], products: [], spendReconciliation: null,
    endpoints: { base: { ok: false }, core: { ok: false }, products: { ok: false } } });
  const first = f.saveSnapshot(firstAt, {
    metrics: [{ key: 'online_user_cnt', label: '在线人数', value: 0, display: '0', unit: '人' }],
    products: [], endpoints: { base: { ok: true }, core: { ok: false }, products: { ok: false } },
    spendReconciliation: null,
  });
  const writer = f.writer();
  assert.equal((await writer.sync({ since })).delivered, 1);
  f.saveSnapshot(firstAt, first);
  assert.equal((await writer.sync({ since })).delivered, 0);
  assert.equal(f.remote.calls.filter(call => call.route.endsWith('/records')).length, 1);
  f.saveSnapshot('2026-11-30T01:57:00.000Z');
  assert.equal((await writer.sync({ since })).delivered, 0);
  assert.equal(f.remote.remote.size, 1);
  const { fields: saved } = [...f.remote.remote.values()][0];
  assert.equal(saved['采样时间'], firstAt);
  assert.equal(saved['边界快照·在线人数'], '0');
  assert.equal(originals(saved).metrics.online_user_cnt.value, 0);
  assert.equal(originals(saved).metrics.pay_ucnt, undefined);
  assert.equal(originals(saved).metrics.product_count, undefined);
  assert.deepEqual(prepareFactRows(f.store, '2026-11-30T01:30:00.000Z'), []);
});

test('verified captured spend joins the same room and hour without adding or updating rows', async t => {
  const f = fixture(t), writer = f.writer();
  const spendAt = '2026-11-30T01:16:59.000Z';
  assert.equal(f.sample(spendAt, '1234.50', { display: '1,234.50' }).status, 'captured');
  assert.deepEqual(prepareFactRows(f.store, since), [], 'Qianchuan by itself cannot create a row');
  const otherRoom = { id: '20002', state: 'live' };
  f.store.saveRoom(account.id, otherRoom);
  assert.equal(f.store.saveCumulativeSpend(account.id, otherRoom.id, '30001', {
    accountVerified: true, roomId: otherRoom.id, streamState: 'live', scope: 'fixture-visible-room-total',
    amount: '55.00', unit: '元', sampledAt: '2026-11-30T02:17:00.000Z',
  }).status, 'captured');
  f.saveSnapshot(firstAt);
  f.saveSnapshot(secondAt);
  assert.equal((await writer.sync({ since })).delivered, 2);
  const [first, second] = [...f.remote.remote.values()].map(row => originals(row.fields).metrics);
  const { value, display, unit, sampledAt } = first.qianchuan_spend;
  assert.deepEqual({ value, display, unit, sampledAt },
    { value: '1234.50', display: '1,234.50', unit: '元', sampledAt: spendAt });
  assert.equal(second.qianchuan_spend, undefined, 'a captured sample from another room cannot fill the gap');
  assert.equal(f.sample('2026-11-30T02:19:00.000Z', '1300.00').status, 'captured');
  f.saveSnapshot('2026-11-30T02:20:00.000Z');
  assert.equal((await writer.sync({ since })).delivered, 0);
  assert.equal(f.remote.remote.size, 2);
  assert.equal(originals([...f.remote.remote.values()][1].fields).metrics.qianchuan_spend, undefined);
});

test('lost responses reconcile after restart with stable create tokens and no hourly updates', async t => {
  const f = fixture(t);
  f.saveSnapshot(firstAt); f.remote.state.lose = true;
  await assert.rejects(f.writer().sync({ since }), /请求失败/);
  f.advance();
  assert.equal((await f.writer().sync({ since })).delivered, 1);
  assert.equal(f.remote.remote.size, 1);
  const writes = f.remote.calls.filter(call => call.route.endsWith('/records'));
  assert.equal(writes.length, 1);
  assert.match(writes[0].token, /^[a-f0-9-]{36}$/);
});

test('official text segments reconcile an existing row into delivery without another write', async t => {
  const f = fixture(t), writer = f.writer();
  f.saveSnapshot(firstAt, { metrics: [
    { key: 'online_user_cnt', value: 61015, display: '61,015', unit: '人' },
  ] });
  f.remote.state.lose = true;
  await assert.rejects(writer.sync({ since }), /请求失败/);
  const pending = writer.db.prepare('SELECT * FROM attempt').get();
  const expected = JSON.parse(pending.fields);
  assert.equal(expected['边界快照·在线人数'], '61015');
  assert.equal(typeof expected['指标可信性'], 'string');
  assert.equal(writer.db.prepare('SELECT COUNT(*) AS n FROM delivery').get().n, 0);
  const before = structuredClone([...f.remote.remote.values()]);
  let emptyIndex = 0;
  const emptyForms = [[], [{ text: '', type: 'text' }], null, '', undefined];
  f.remote.state.searchFields = saved => ({ ...Object.fromEntries(Object.entries(saved).map(([name, value]) =>
    [name, value === '' ? emptyForms[emptyIndex++ % emptyForms.length] : textSegments(value)])),
  '远端公式列': { type: 2, value: [999] } });
  f.advance();
  const restarted = f.writer();
  assert.deepEqual(await restarted.sync({ since }), { delivered: 1, pending: 0, deferred: 0 });
  assert.ok(emptyIndex >= emptyForms.length, 'all empty search representations were exercised');
  const delivered = restarted.db.prepare('SELECT * FROM delivery').get();
  assert.equal(delivered.record, before[0].record_id);
  assert.equal(delivered.fields, pending.fields);
  assert.equal(restarted.db.prepare('SELECT COUNT(*) AS n FROM attempt').get().n, 0);
  assert.deepEqual([...f.remote.remote.values()], before);
  assert.equal(f.remote.calls.filter(call => call.route.includes('/records') &&
    !call.route.endsWith('/search')).length, 1);
});

test('metric credibility JSON text segments compare as the original encoded string', async t => {
  const f = fixture(t), writer = f.writer();
  f.saveSnapshot(firstAt); f.remote.state.lose = true;
  await assert.rejects(writer.sync({ since }), /请求失败/);
  f.remote.state.searchFields = saved => ({ ...saved, 指标可信性: textSegments(saved['指标可信性']) });
  f.advance();
  assert.deepEqual(await writer.sync({ since }), { delivered: 1, pending: 0, deferred: 0 });
  const delivered = writer.db.prepare('SELECT fields,record FROM delivery').get();
  assert.equal(JSON.parse(delivered.fields)['指标可信性'],
    f.remote.remote.get(delivered.record).fields['指标可信性']);
  assert.equal(f.remote.calls.filter(call => call.route.endsWith('/records')).length, 1);
});

test('changed or malformed text segments stay conflicts without delivery or remote writes', async t => {
  for (const [label, name, actual] of [
    ['changed text', '边界快照·在线人数', textSegments('99')],
    ['leading zero', '边界快照·在线人数', textSegments('01200')],
    ['whitespace', '边界快照·在线人数', textSegments('1200 ')],
    ['changed JSON', '指标可信性', textSegments('{"metrics":{}}')],
    ['missing text', '边界快照·新增关注', [{ type: 'text' }]],
    ['non-text segment', '边界快照·新增关注', [{ type: 'mention', text: '0' }]],
    ['missing zero', '边界快照·新增关注', []],
  ]) await t.test(label, async t => {
    const f = fixture(t), writer = f.writer();
    f.saveSnapshot(firstAt); f.remote.state.lose = true;
    await assert.rejects(writer.sync({ since }), /请求失败/);
    [...f.remote.remote.values()][0].fields[name] = actual;
    const before = structuredClone([...f.remote.remote.values()]);
    f.advance();
    await assert.rejects(writer.sync({ since }), /小时累计原值已固定，远端内容不一致，已保留冲突/);
    assert.deepEqual([...f.remote.remote.values()], before);
    assert.equal(writer.db.prepare('SELECT COUNT(*) AS n FROM delivery').get().n, 0);
    assert.equal(writer.db.prepare('SELECT COUNT(*) AS n FROM attempt').get().n, 1);
    assert.equal(f.remote.calls.filter(call => call.route.includes('/records') &&
      !call.route.endsWith('/search')).length, 1);
  });
});

test('numeric and date search values preserve equality, zero, missing values and conflicts', async t => {
  const types = Object.fromEntries([...FACT_NUMBER_FIELDS.map(name => [name, 2]),
    ...FACT_DATE_FIELDS.map(name => [name, 5])]);
  for (const [label, patch, matches] of [
    ['native numbers and timestamps', {}, true],
    ['equivalent decimal and timestamp strings', { '边界快照·成交金额': '1234.50',
      '边界快照·新增关注': '0', 采样时间: String(Date.parse(firstAt)) }, true],
    ['equivalent exponent and signed zero', { '边界快照·成交金额': '00123450e-2',
      '边界快照·新增关注': '-0.00e+2' }, true],
    ['empty numeric field', { '边界快照·支付人数': '' }, true],
    ['different number', { '边界快照·成交金额': '1234.51' }, false],
    ['different timestamp', { 采样时间: Date.parse(firstAt) + 1 }, false],
    ['seconds are not milliseconds', { 采样时间: String(Date.parse(firstAt) / 1000) }, false],
    ['zero is not missing', { '边界快照·支付人数': 0 }, false],
    ['missing is not zero', { '边界快照·新增关注': null }, false],
    ['blank is not zero', { '边界快照·新增关注': '' }, false],
    ['whitespace is not zero', { '边界快照·新增关注': ' ' }, false],
    ['boolean is not zero', { '边界快照·新增关注': false }, false],
    ['non-finite string', { '边界快照·成交金额': 'Infinity' }, false],
    ['underflow is not zero', { '边界快照·新增关注': '1e-400' }, false],
    ['extra decimal precision', { '边界快照·成交金额': '1234.5000000000000001' }, false],
    ['extra timestamp precision', { 采样时间: `${Date.parse(firstAt)}.0001` }, false],
  ]) await t.test(label, async t => {
    const f = fixture(t), writer = f.writer();
    f.remote.state.hourlyTypes = types;
    f.saveSnapshot(firstAt, { metrics: compassMetrics.filter(([key]) => key !== 'pay_ucnt')
      .map(([key, label, value, display, unit]) => ({ key, label, value, display, unit })) });
    f.remote.state.lose = true;
    await assert.rejects(writer.sync({ since }), /请求失败/);
    const before = structuredClone([...f.remote.remote.values()]);
    assert.equal(before[0].fields['边界快照·支付人数'], null);
    assert.equal(before[0].fields['边界快照·新增关注'], 0);
    assert.equal(before[0].fields['采样时间'], Date.parse(firstAt));
    f.remote.state.searchFields = saved => ({ ...Object.fromEntries(Object.entries(saved).map(([name, value]) =>
      [name, types[name] ? value : textSegments(value)])), ...patch });
    f.advance();
    if (matches) assert.deepEqual(await writer.sync({ since }), { delivered: 1, pending: 0, deferred: 0 });
    else await assert.rejects(writer.sync({ since }), /小时累计原值已固定，远端内容不一致，已保留冲突/);
    assert.equal(writer.db.prepare('SELECT COUNT(*) AS n FROM delivery').get().n, matches ? 1 : 0);
    assert.equal(writer.db.prepare('SELECT COUNT(*) AS n FROM attempt').get().n, matches ? 0 : 1);
    assert.deepEqual([...f.remote.remote.values()], before);
    assert.equal(f.remote.calls.filter(call => call.route.includes('/records') &&
      !call.route.endsWith('/search')).length, 1);
  });
});

test('old derived and other-account attempts remain stored but cannot be sent', async t => {
  const f = fixture(t), writer = f.writer();
  f.saveSnapshot(firstAt);
  f.remote.state.fail = true;
  await assert.rejects(writer.sync({ since }), /请求失败/);
  writer.db.prepare('INSERT INTO attempt(destination,key,sampled_at,fields,token) VALUES (?,?,?,?,?)')
    .run('appFixture:tblHourly', 'fixture-old-delta', firstAt, '{"来源":"累计快照差值"}', 'fixture-old-token');
  f.store.setTargetName('其他完整演示户');
  assert.throws(() => prepareFactRows(f.store, since), /唯一/);
  const writes = f.remote.calls.filter(call => call.route.endsWith('/records')).length;
  await assert.rejects(writer.sync({ since }), /唯一/);
  assert.equal(f.remote.calls.filter(call => call.route.endsWith('/records')).length, writes);
  assert.equal(writer.db.prepare('SELECT COUNT(*) AS n FROM attempt').get().n, 2);
  f.store.setTargetName(account.name); f.remote.state.fail = false; f.advance();
  assert.equal((await writer.sync({ since })).delivered, 1);
  assert.equal(writer.db.prepare('SELECT COUNT(*) AS n FROM attempt').get().n, 1);
});

test('unwritten legacy columns are not required, missing or duplicate written columns stop without provisioning', async t => {
  const f = fixture(t);
  f.saveSnapshot(firstAt);
  for (const names of [FACT_FIELDS.filter(name => name !== '指标可信性'),
    [...FACT_FIELDS, '小时开始（北京时间）']]) {
    f.remote.state.hourlyFields = names;
    await assert.rejects(f.writer().sync({ since }), /字段/);
    assert.equal(f.remote.remote.size, 0);
    assert.ok(!f.remote.calls.some(call => call.route.includes('/records')));
    assert.ok(f.remote.calls.filter(call => call.route.endsWith('/fields'))
      .every(call => call.method === 'GET'));
  }
  f.remote.state.hourlyFields = [...FACT_FIELDS.filter(name => name !== '官方小时消耗（元）'),
    '边界快照·进入人数'];
  assert.equal((await f.writer().sync({ since })).delivered, 1);
});

test('session-table locator and mid-write account changes block writes', async t => {
  const f = fixture(t);
  f.saveSnapshot(firstAt);
  const location = path.join(f.root, 'hourly-fact-table.json'), before = fs.readFileSync(location);
  fs.writeFileSync(location, before.toString().replace('tblHourly', 'tblSession'));
  await assert.rejects(f.writer().sync({ since }), /定位/);
  fs.writeFileSync(location, before);
  f.remote.state.onSearch = () => f.store.save({ ...f.store.account(account.id), state: 'account_changed' });
  await assert.rejects(f.writer().sync({ since }), /身份/);
  assert.equal(f.remote.remote.size, 0);
});

test('unconfigured hourly start never creates a schema or backfills old hourly rows', async t => {
  const f = fixture(t, { hourlySince: null });
  f.saveSnapshot(firstAt);
  assert.deepEqual(f.sync.pendingHourly(), []);
  const calls = [];
  await f.sync.syncHourly({ fetcher: () => calls.push('network') }, () => true);
  assert.deepEqual(calls, []);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM snapshots').get().n, 1);
});

test('duplicate remote keys and manual edits are conflicts, never overwritten', async t => {
  const f = fixture(t), writer = f.writer();
  f.saveSnapshot(firstAt); f.remote.state.lose = true;
  await assert.rejects(writer.sync({ since }), /请求失败/);
  f.remote.state.duplicate = true; f.advance();
  await assert.rejects(writer.sync({ since }), /重复/);
  f.remote.state.duplicate = false;
  [...f.remote.remote.values()][0].fields['边界快照·在线人数'] = '99'; f.advance();
  const before = structuredClone([...f.remote.remote.values()]);
  await assert.rejects(writer.sync({ since }), /不一致/);
  assert.equal([...f.remote.remote.values()][0].fields['边界快照·在线人数'], '99');
  assert.deepEqual([...f.remote.remote.values()], before);
  assert.equal(writer.db.prepare('SELECT COUNT(*) AS n FROM delivery').get().n, 0);
  assert.equal(writer.db.prepare('SELECT COUNT(*) AS n FROM attempt').get().n, 1);
  assert.equal(f.remote.calls.filter(call => call.route.includes('/records') &&
    !call.route.endsWith('/search')).length, 1);
});
