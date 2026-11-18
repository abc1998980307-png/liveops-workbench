import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../rpa/store.mjs';
import { compassHourlyRows, qianchuanHourlyRows } from '../rpa/hourly.mjs';
import { FACT_FIELDS, TYPED_FACT_FIELDS, TYPED_FACT_TABLE_NAME, FACT_NUMBER_FIELDS, FACT_DATE_FIELDS,
  DELTA_VALUE_FIELD, DELTA_START_FIELD, DELTA_END_FIELD, encodeFactFields, factDashboardSpec,
  factSchemaTypes, saveFactLocation } from '../rpa/hourly-fact.mjs';
import { HourlyFactSync, prepareFactRows } from '../rpa/hourly-fact-sync.mjs';
import { CUMULATIVE_SOURCE } from '../rpa/cumulative-spend.mjs';

const target = '雪梨老师阅读100篇';
const since = '2026-11-17T00:00:00.000Z';
const sampledAt = '2026-11-17T03:01:00.000Z';
const account = { id: 'synthetic-account', uid: '100000000000001', name: target,
  observedName: target, observedUidMatchesStored: true, verifiedAt: sampledAt };
const room = { id: 'synthetic-room', startedAt: '2026-11-17 10:00:00', state: 'live' };
const reply = data => ({ ok: true, status: 200, json: async () => ({ code: 0, data }) });

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'liveops-fact-sync-'));
  const store = new Store(root);
  store.save(account); store.setTargetName(target); store.saveRoom(account.id, room);
  store.db.exec('CREATE TABLE feishu_config (id INTEGER PRIMARY KEY, json TEXT NOT NULL)');
  store.db.prepare('INSERT INTO feishu_config VALUES (1,?)').run(JSON.stringify({ appId: 'cli_synthetic',
    appSecret: 'synthetic-secret', appToken: 'appSynthetic', tableId: 'tblOld' }));
  saveFactLocation(path.join(root, 'hourly-fact-table.json'), 'appSynthetic', 'tblFact');
  saveFactLocation(path.join(root, 'hourly-fact-table-v2.json'), 'appSynthetic', 'tblTyped', { typed: true });
  const close = () => { store.close(); fs.rmSync(root, { recursive: true, force: true }); };
  return { root, store, close };
}

function official(value, time = sampledAt) {
  return qianchuanHourlyRows({ status_code: 0, data: { StatsData: { Rows: [{
    Dimensions: { room_id: { Value: room.id }, stat_time_hour: { ValueStr: '2026-11-17 10:00:00' } },
    Metrics: { stat_cost: { Value: value, ValueStr: value.toFixed(2) } },
  }] } } }, account, room, time);
}

function delta(store, { local = account, advertiserId = '9000001', start = '2026-11-17T02:01:00.123Z',
  end = '2026-11-17T03:02:00.456Z', endValue = '13.20' } = {}) {
  const sample = (sampledAt, amount) => ({ accountVerified: true, roomId: room.id, sampledAt, amount,
    unit: '元', scope: 'synthetic-cumulative', streamState: 'live' });
  assert.equal(store.saveCumulativeSpend(local.id, room.id, advertiserId, sample(start, '13.20')).status, 'baseline');
  const result = store.saveCumulativeSpend(local.id, room.id, advertiserId, sample(end, endValue));
  assert.equal(result.status, 'derived');
  return result.fact;
}

const typedSchema = (overrides = {}) => TYPED_FACT_FIELDS.map(field_name => ({ field_name, type:
  overrides[field_name] ?? (FACT_NUMBER_FIELDS.includes(field_name) ? 2 : FACT_DATE_FIELDS.includes(field_name) ? 5 : 1) }));

function syntheticApi({ deny = false, lose = false, loseUpdate = false, duplicate = false, wrongTable = false,
  fieldTypes = {}, typed = false } = {}) {
  const records = new Map(); const calls = [];
  let lost = lose, updateLost = loseUpdate;
  const fetcher = async (url, request) => {
    const parsed = new URL(url), route = parsed.pathname;
    const body = request.body ? JSON.parse(request.body) : null;
    calls.push({ route, method: request.method, token: parsed.searchParams.get('client_token') });
    if (route.endsWith('/oauth/v3/token'))
      return { ok: true, status: 200, json: async () => ({ code: 0, access_token: 'synthetic-token', expires_in: 7200 }) };
    if (route.endsWith('/tables')) return reply({ items: [{ name: '旧宽表', table_id: 'tblOld' },
      { name: wrongTable && !typed ? '其他合成表' : '小时事实表', table_id: 'tblFact' },
      { name: wrongTable && typed ? '其他合成表' : TYPED_FACT_TABLE_NAME, table_id: 'tblTyped' }], has_more: false });
    if (route.endsWith('/fields')) return reply({ items: route.includes('/tblTyped/') ? typedSchema(fieldTypes) :
      FACT_FIELDS.map(field_name => ({ field_name, type: fieldTypes[field_name] || 1 })), has_more: false });
    if (route.endsWith('/records/search')) {
      const key = body.filter.conditions[0].value[0];
      const found = [...records.values()].filter(item => item.fields['同步键'] === key);
      return reply({ items: duplicate && found.length ? [found[0], { ...found[0], record_id: 'recDuplicate' }] : found,
        has_more: false });
    }
    if (route.includes('/records')) {
      if (deny) return { ok: false, status: 403, json: async () => ({ code: 1254302, msg: 'synthetic-secret' }) };
      const recordId = request.method === 'PUT' ? route.split('/').at(-1) : `recSynthetic${records.size}`;
      const record = { record_id: recordId, fields: body.fields };
      records.set(recordId, record);
      if (lost) { lost = false; throw new Error('synthetic lost response'); }
      if (request.method === 'PUT' && updateLost) {
        updateLost = false; throw new Error('synthetic lost update response');
      }
      return reply({ record });
    }
    throw new Error('unexpected synthetic endpoint');
  };
  return { fetcher, records, calls };
}

test('source mapping preserves zero, missing, snapshots and official hourly evidence', () => {
  const f = fixture();
  try {
    f.store.saveHourly(compassHourlyRows(account, room, { state: 'live', metrics: [
      { key: 'pay_ucnt', value: 0, unit: '人' }, { key: 'pay_amt', value: null, unit: '元' },
    ] }, sampledAt));
    f.store.saveHourly(official(0));
    const prepared = prepareFactRows(f.store, since);
    assert.equal(prepared.length, 2);
    const snapshot = prepared.find(item => item.fields.平台 === '电商罗盘').fields;
    const hourly = prepared.find(item => item.fields.平台 === '巨量千川').fields;
    assert.equal(snapshot['边界快照·支付人数'], '0');
    assert.equal(snapshot['边界快照·成交金额'], '');
    assert.equal(hourly['官方小时消耗（元）'], '0');
    assert.equal(snapshot['官方小时消耗（元）'], '');
    assert.equal(hourly['边界快照·支付人数'], '');
    assert.notEqual(snapshot['同步键'], hourly['同步键']);
    assert.equal(JSON.parse(snapshot['指标可信性']).pay_amt.status, '缺失');
    assert.equal(JSON.parse(hourly['指标可信性']).stat_cost.pagination, '单页已核验');
    assert.match(JSON.parse(hourly['指标可信性']).stat_cost.accountBinding, /未证明/);
    assert.throws(() => prepareFactRows(f.store, ''), /采样起点/);
    assert.equal(prepareFactRows(f.store, '2026-11-17T03:00:00.000Z').length, 0);
    f.store.save({ ...account, observedUidMatchesStored: false });
    assert.throws(() => prepareFactRows(f.store, since), /账号映射未经核验/);
  } finally { f.close(); }
});

test('typed delivery reads persisted verified windows, keeps official hours separate, and supports explicit accounts', async () => {
  const f = fixture();
  try {
    f.store.saveHourly(official(1));
    const first = delta(f.store);
    const other = { ...account, id: 'synthetic-other-delta', uid: '100000000000002', name: '其他合成账号' };
    f.store.save(other); f.store.saveRoom(other.id, room);
    const second = delta(f.store, { local: other, advertiserId: '9000002', endValue: '15.00' });
    assert.equal(prepareFactRows(f.store, since).length, 1);
    const prepared = prepareFactRows(f.store, since, { includeDelta: true });
    assert.equal(prepared.length, 3);
    const derived = prepared.filter(row => row.fields.来源 === CUMULATIVE_SOURCE);
    assert.equal(derived.length, 2);
    assert.notEqual(derived[0].key, derived[1].key);
    assert.equal(derived.every(row => row.fields['窗口类型'] === '非整点采样窗口'), true);
    assert.equal(derived.every(row => !Object.hasOwn(row.fields, '小时开始（北京时间）') &&
      !Object.hasOwn(row.fields, '官方小时消耗（元）')), true);
    assert.equal(prepareFactRows(f.store, first.windowStart, { includeDelta: true }).length, 3);
    assert.equal(prepareFactRows(f.store, '2026-11-17T02:02:00.000Z', { includeDelta: true }).length, 1);
    const api = syntheticApi({ typed: true });
    const sync = new HourlyFactSync(f.root, f.store, { fetcher: api.fetcher, typed: true });
    try {
      assert.deepEqual(await sync.sync({ since }), { delivered: 3, pending: 0, deferred: 0 });
      const rows = [...api.records.values()].map(record => record.fields);
      const written = rows.filter(row => row.来源 === CUMULATIVE_SOURCE);
      assert.deepEqual(written.map(row => row[DELTA_VALUE_FIELD]).sort(), [first.value, second.value]);
      for (const row of written) {
        assert.equal(row[DELTA_START_FIELD], Date.parse(first.windowStart));
        assert.equal(row[DELTA_END_FIELD], Date.parse(first.windowEnd));
        assert.equal(row.采样时间, Date.parse(first.sampledAt));
        assert.equal(row.推导方式, CUMULATIVE_SOURCE);
        assert.notEqual(row.版本, 'post-live');
      }
      assert.equal(rows.find(row => row.来源 === '巨量千川')['官方小时消耗（元）'], 1);
      assert.equal((await sync.sync({ since })).delivered, 0);
      assert.equal(api.calls.some(call => call.route.includes('/tblFact/')), false);
    } finally { sync.close(); }
  } finally { f.close(); }
});

test('typed delta attempts reconcile lost creates and refuse alternate values under the same key', async () => {
  const f = fixture(); let now = Date.parse(sampledAt);
  try {
    const fact = delta(f.store);
    const api = syntheticApi({ typed: true, lose: true });
    let sync = new HourlyFactSync(f.root, f.store, { fetcher: api.fetcher, typed: true, now: () => now });
    try {
      await assert.rejects(sync.sync({ since }), /请求失败/);
      assert.equal(sync.db.prepare('SELECT failures FROM attempt').get().failures, 1);
      assert.equal(api.records.size, 1);
      assert.equal((await sync.sync({ since })).deferred, 1);
    } finally { sync.close(); }
    now += 31000;
    sync = new HourlyFactSync(f.root, f.store, { fetcher: api.fetcher, typed: true, now: () => now });
    try {
      const callsBefore = api.calls.filter(call => call.route.includes('/records')).length;
      assert.deepEqual(await sync.sync({ since: '2026-11-17T02:02:00.000Z' }), { delivered: 0, pending: 1, deferred: 0 });
      assert.equal(api.calls.filter(call => call.route.includes('/records')).length, callsBefore);
      assert.deepEqual(await sync.sync({ since }), { delivered: 1, pending: 0, deferred: 0 });
      assert.equal(api.calls.filter(call => call.method === 'POST' && call.route.endsWith('/records')).length, 1);
      f.store.cumulativeSpendFacts = () => [{ ...fact, value: fact.value + 1 }];
      await assert.rejects(sync.sync({ since }), /同同步键改写/);
      assert.equal(api.calls.some(call => call.method === 'PUT'), false);
    } finally { sync.close(); }
  } finally { f.close(); }
});

test('typed delivery requires native date and number fields and a distinct locator before writing', async () => {
  const f = fixture();
  try {
    delta(f.store);
    const api = syntheticApi({ typed: true, fieldTypes: { [DELTA_START_FIELD]: 1 } });
    const sync = new HourlyFactSync(f.root, f.store, { fetcher: api.fetcher, typed: true });
    try {
      await assert.rejects(sync.sync({ since }), /字段.*不适配/);
      assert.ok(!api.calls.some(call => call.route.includes('/records')));
      const locator = path.join(f.root, 'hourly-fact-table-v2.json');
      fs.unlinkSync(locator);
      saveFactLocation(locator, 'appSynthetic', 'tblFact', { typed: true });
      const requestCount = api.calls.length;
      await assert.rejects(sync.sync({ since }), /定位.*不一致/);
      assert.equal(api.calls.length, requestCount);
    } finally { sync.close(); }
  } finally { f.close(); }
});

test('the local dashboard contract selects typed attributable window facts only', () => {
  const plan = factDashboardSpec(typedSchema());
  assert.equal(plan.tableName, TYPED_FACT_TABLE_NAME);
  assert.equal(plan.value, DELTA_VALUE_FIELD);
  assert.equal(plan.windowStart, DELTA_START_FIELD);
  assert.equal(plan.windowEnd, DELTA_END_FIELD);
  assert.equal(plan.aggregation, 'none');
  assert.deepEqual(plan.filter.conditions.find(filter => filter.field_name === '来源').value, [CUMULATIVE_SOURCE]);
  assert.ok(plan.dimensions.includes('累计口径稳定键'));
  assert.throws(() => factDashboardSpec(typedSchema({ [DELTA_VALUE_FIELD]: 1 })), /不适配/);
});

test('unrelated saved accounts do not block the unique verified target', () => {
  const f = fixture();
  try {
    const other = { ...account, id: 'synthetic-other', uid: '100000000000002',
      name: '其他合成账号', observedName: '其他合成账号' };
    f.store.save(other); f.store.saveRoom(other.id, room);
    f.store.saveHourly(qianchuanHourlyRows({ status_code: 0, data: { StatsData: { Rows: [{
      Dimensions: { room_id: { Value: room.id }, stat_time_hour: { ValueStr: '2026-11-17 10:00:00' } },
      Metrics: { stat_cost: { Value: 1, ValueStr: '1.00' } },
    }] } } }, other, room, sampledAt));
    f.store.saveHourly(official(0));
    assert.equal(prepareFactRows(f.store, since).length, 1);
  } finally { f.close(); }
});

test('numeric and date adapter requires an exact schema and preserves numeric zero', () => {
  const fields = FACT_FIELDS.map(field_name => ({ field_name, type:
    FACT_NUMBER_FIELDS.includes(field_name) ? 2 : FACT_DATE_FIELDS.includes(field_name) ? 5 : 1 }));
  const types = factSchemaTypes(fields);
  const encoded = encodeFactFields({ '官方小时消耗（元）': '0', '边界快照·支付人数': '',
    '小时开始（北京时间）': '2026-11-17 10:00:00', 采样时间: sampledAt }, types);
  assert.equal(encoded['官方小时消耗（元）'], 0);
  assert.equal(encoded['边界快照·支付人数'], null);
  assert.equal(encoded['小时开始（北京时间）'], Date.parse('2026-11-17T10:00:00+08:00'));
  assert.equal(encoded.采样时间, Date.parse(sampledAt));
  assert.throws(() => factSchemaTypes(fields.slice(1)), /缺失/);
  assert.throws(() => factSchemaTypes([...fields, fields[0]]), /重复/);
  assert.throws(() => factSchemaTypes(fields.map(f => f.field_name === '同步键' ? { ...f, type: 2 } : f)), /不适配/);
});

test('later missing snapshot clears an earlier value without turning it into zero', () => {
  const f = fixture();
  try {
    f.store.saveHourly(compassHourlyRows(account, room, { state: 'live', metrics: [
      { key: 'pay_ucnt', value: 3, unit: '人' },
    ] }, sampledAt));
    f.store.saveHourly(compassHourlyRows(account, room, { state: 'live', metrics: [
      { key: 'pay_ucnt', value: null, unit: '人' },
    ] }, '2026-11-17T03:02:00.000Z'));
    const fields = prepareFactRows(f.store, since)[0].fields;
    assert.equal(fields['边界快照·支付人数'], '');
    assert.equal(JSON.parse(fields['指标可信性']).pay_ucnt.status, '缺失');
  } finally { f.close(); }
});

test('location cannot point at either legacy table or a permissive config file', async () => {
  const f = fixture();
  try {
    const location = path.join(f.root, 'hourly-fact-table.json');
    fs.writeFileSync(location, JSON.stringify({ appToken: 'appSynthetic', tableId: 'tblOld',
      tableName: '小时事实表', schemaVersion: 1 }));
    const api = syntheticApi();
    const sync = new HourlyFactSync(f.root, f.store, { fetcher: api.fetcher });
    await assert.rejects(sync.sync({ since }), /定位.*不一致/);
    assert.equal(api.calls.length, 0);
    if (process.platform !== 'win32') {
      fs.chmodSync(location, 0o644);
      await assert.rejects(sync.sync({ since }), /权限或格式无效/);
    }
    sync.close();
  } finally { f.close(); }
});

test('remote table identity must match the protected locator before record access', async () => {
  const f = fixture();
  try {
    f.store.saveHourly(official(0));
    const api = syntheticApi({ wrongTable: true });
    const sync = new HourlyFactSync(f.root, f.store, { fetcher: api.fetcher });
    await assert.rejects(sync.sync({ since }), /远端身份不一致/);
    assert.equal(api.calls.filter(call => call.route.includes('/records')).length, 0);
    sync.close();
  } finally { f.close(); }
});

test('permission error retains a persistent attempt and retry resumes after backoff', async () => {
  const f = fixture(); let now = Date.parse(sampledAt);
  try {
    f.store.saveHourly(official(0));
    const denied = syntheticApi({ deny: true });
    let sync = new HourlyFactSync(f.root, f.store, { fetcher: denied.fetcher, now: () => now });
    await assert.rejects(sync.sync({ since }), error => {
      assert.equal(error.code, 1254302);
      assert.ok(!error.message.includes('synthetic-secret'));
      return true;
    });
    assert.equal(sync.db.prepare('SELECT failures FROM attempt').get().failures, 1);
    sync.close();
    now += 31000;
    const recovered = syntheticApi();
    sync = new HourlyFactSync(f.root, f.store, { fetcher: recovered.fetcher, now: () => now });
    assert.deepEqual(await sync.sync({ since }), { delivered: 1, pending: 0, deferred: 0 });
    assert.equal(recovered.records.size, 1);
    sync.close();
  } finally { f.close(); }
});

test('lost response reconciles remote write; duplicate and manual conflict remain pending', async () => {
  const f = fixture(); let now = Date.parse(sampledAt);
  try {
    f.store.saveHourly(official(1));
    const api = syntheticApi({ lose: true });
    let sync = new HourlyFactSync(f.root, f.store, { fetcher: api.fetcher, now: () => now });
    await assert.rejects(sync.sync({ since }), /请求失败/);
    assert.equal(api.records.size, 1);
    sync.close(); now += 31000;
    sync = new HourlyFactSync(f.root, f.store, { fetcher: api.fetcher, now: () => now });
    assert.equal((await sync.sync({ since })).delivered, 1);
    assert.equal(api.calls.filter(call => call.method === 'POST' && call.route.endsWith('/records')).length, 1);
    f.store.saveHourly(official(2, '2026-11-17T03:02:00.000Z'));
    assert.equal((await sync.sync({ since })).delivered, 1);
    assert.equal(api.records.values().next().value.fields['官方小时消耗（元）'], '2');
    f.store.saveHourly(official(3, '2026-11-17T03:03:00.000Z'));
    api.records.values().next().value.fields['官方小时消耗（元）'] = 'manual';
    await assert.rejects(sync.sync({ since }), /远端内容/);
    assert.equal(sync.db.prepare('SELECT COUNT(*) AS n FROM attempt').get().n, 1);
    sync.close();
    now += 31000;
    const repeated = syntheticApi({ duplicate: true });
    for (const [id, record] of api.records) repeated.records.set(id, record);
    sync = new HourlyFactSync(f.root, f.store, { fetcher: repeated.fetcher, now: () => now });
    await assert.rejects(sync.sync({ since }), /远端重复/);
    assert.equal(sync.db.prepare('SELECT COUNT(*) AS n FROM attempt').get().n, 1);
    sync.close();
  } finally { f.close(); }
});

test('lost update response reconciles, while remote deletion stays a conflict', async () => {
  const f = fixture(); let now = Date.parse(sampledAt);
  try {
    f.store.saveHourly(official(1));
    const api = syntheticApi({ loseUpdate: true });
    let sync = new HourlyFactSync(f.root, f.store, { fetcher: api.fetcher, now: () => now });
    assert.equal((await sync.sync({ since })).delivered, 1);
    f.store.saveHourly(official(2, '2026-11-17T03:02:00.000Z'));
    await assert.rejects(sync.sync({ since }), /请求失败/);
    sync.close(); now += 31000;
    sync = new HourlyFactSync(f.root, f.store, { fetcher: api.fetcher, now: () => now });
    assert.equal((await sync.sync({ since })).delivered, 1);
    assert.equal(api.calls.filter(call => call.method === 'PUT').length, 1);
    api.records.clear();
    f.store.saveHourly(official(3, '2026-11-17T03:03:00.000Z'));
    await assert.rejects(sync.sync({ since }), /远端缺失/);
    assert.equal(api.records.size, 0);
    sync.close();
  } finally { f.close(); }
});
