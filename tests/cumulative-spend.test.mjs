import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../rpa/store.mjs';
import { Collector } from '../rpa/collector.mjs';
import { CUMULATIVE_SOURCE, readCumulativeSpendFacts } from '../rpa/cumulative-spend.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cumulative-spend-test-'));
  const data = path.join(root, 'rpa');
  let store = new Store(data);
  const account = store.save({ ...store.create('合成连接'), uid: '510', name: '合成达人', enabled: true,
    observedName: '合成达人', observedUidMatchesStored: true });
  store.setTargetName(account.name);
  const room = { id: '810', state: 'live' };
  store.saveRoom(account.id, room);
  t.after(() => { if (store) store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const read = (sampledAt, amount, options = {}) => {
    const targetRoom = options.room || room;
    return store.saveCumulativeSpend(account.id, targetRoom.id, options.advertiser || '2005', {
      roomId: targetRoom.id, accountVerified: true, streamState: 'live', unit: '元',
      scope: 'fixture-live-overall-v1', amount, sampledAt: new Date(sampledAt).toISOString(), ...options.sample });
  };
  return { root, data, account, room, read, get store() { return store; },
    detach() { store = null; }, reopen() { store.close(); store = new Store(data); } };
}

test('persists only an adjacent actual window, including true zero, and does not alter historical unknown', t => {
  const f = fixture(t);
  const prior = { account: f.account.id, room: f.room.id, sessionKey: 'fixture-legacy', source: '巨量千川',
    metricKey: 'stat_cost', version: 'unknown:fixture', sampledAt: '2026-03-12T01:02:00.000Z',
    hourStart: '2026-03-12 09:00:00', status: '已读取', value: 2 };
  f.store.saveHourly([prior]);
  assert.equal(f.read('2026-03-12T09:04:01+08:00', '4.10').status, 'baseline');
  assert.equal(f.store.cumulativeSpendFacts(f.account.id).length, 0);
  f.reopen();
  const { fact, status } = f.read('2026-03-12T10:05:22+08:00', '4.10');
  assert.equal(status, 'derived');
  assert.equal(fact.value, 0);
  assert.equal(fact.source, CUMULATIVE_SOURCE);
  assert.equal(fact.derivation, CUMULATIVE_SOURCE);
  assert.equal(fact.windowKind, '非整点采样窗口');
  assert.equal(fact.windowStart, '2026-03-12T01:04:01.000Z');
  assert.equal(fact.windowEnd, '2026-03-12T02:05:22.000Z');
  assert.equal(fact.timeZone, 'Asia/Shanghai');
  assert.equal(fact.durationMs, 3681000);
  assert.equal(fact.hourStart, undefined);
  assert.equal(f.store.hourly(f.account.id, f.room.id)[0].version, prior.version);
  assert.equal(f.store.hourly(f.account.id, f.room.id).length, 1);
  assert.equal(f.store.detail(f.account.id, f.room.id).hourly.length, 2);
  assert.deepEqual(readCumulativeSpendFacts(f.store.db, f.account.id, fact.windowEnd), []);
});

test('late, duplicate and conflicting retries do not rewrite windows or replace the baseline', t => {
  const { account, read, store } = fixture(t);
  const at = hour => `2026-01-12T${hour}:00:00+08:00`;
  assert.equal(read(at('11'), '0.10').status, 'baseline');
  assert.equal(read(at('11'), '0.10').status, 'duplicate');
  assert.equal(read(at('11'), '42').status, 'conflict');
  assert.equal(read(at('10'), '0.01').status, 'late');
  assert.equal(read('2026-01-12T11:20:00+08:00', '0.11').status, 'too_soon');
  assert.equal(read('2026-01-12T11:10:00+08:00', '0.10').status, 'late');
  const result = read(at('12'), '0.30');
  assert.equal(result.fact.value, 0.2);
  assert.equal(result.fact.windowKind, '自然小时边界');
  assert.equal(read(at('12'), '91').status, 'conflict');
  assert.deepEqual(store.cumulativeSpendFacts(account.id), [result.fact]);
});

test('gap, rollback and a failed sampling cycle start new baselines; recovery resumes only on the next good window', t => {
  const f = fixture(t);
  const at = hour => `2026-01-12T${hour}:03:00+08:00`;
  assert.equal(f.read(at('08'), '10').status, 'baseline');
  assert.equal(f.read(at('10'), '20').status, 'gap');
  assert.equal(f.read(at('11'), '4').status, 'rollback');
  assert.equal(f.read(at('12'), '4.25').fact.value, 0.25);
  assert.equal(f.read(at('13'), null, { sample: { ok: false, error: 'challenge' } }).status, 'read_failed');
  assert.equal(f.store.qianchuanCumulativeCoverage(f.account.id).latestReason, 'challenge');
  f.reopen();
  assert.equal(f.read(at('14'), '40').status, 'recovery');
  assert.equal(f.read(at('15'), '40.01').fact.value, 0.01);
  assert.equal(f.store.cumulativeSpendFacts(f.account.id).length, 2);
});

test('uses Shanghai dates, rejects a midnight crossing and isolates room, advertiser, scope and reporting version', t => {
  const f = fixture(t);
  assert.equal(f.read('2026-01-12T15:10:00Z', '22').status, 'baseline');
  assert.equal(f.read('2026-01-12T16:10:00Z', '2').status, 'day_boundary');
  const room2 = { id: '820', state: 'live' };
  f.store.saveRoom(f.account.id, room2);
  assert.equal(f.read('2026-01-13T01:10:00+08:00', '13', { room: room2 }).status, 'baseline');
  assert.equal(f.read('2026-01-13T01:10:00+08:00', '13', { advertiser: '2006' }).status, 'scope_changed');
  assert.equal(f.read('2026-01-13T02:10:00+08:00', '23', { advertiser: '2006',
    sample: { scope: 'different-fixture-scope' } }).status, 'scope_changed');
  assert.equal(f.read('2026-01-13T03:10:00+08:00', '23', { sample: { streamState: 'unknown' } }).status, 'unknown_version');
  assert.equal(f.read('2026-01-13T04:10:00+08:00', '23').status, 'version_changed');
  assert.equal(f.read('2026-01-13T05:10:00+08:00', '25').status, 'derived');
  f.store.saveRoom(f.account.id, { ...f.room, state: 'ended' });
  assert.equal(f.read('2026-01-13T06:10:00+08:00', '30', { sample: { streamState: 'ended' } }).status, 'post_live');
  assert.equal(f.read('2026-01-13T07:10:00+08:00', '39', { sample: { streamState: 'ended' } }).status, 'post_live');
  assert.equal(f.store.cumulativeSpendFacts(f.account.id).length, 1);
});

test('collector reads saved mapping, rechecks it after the page read, and sanitizes failures', async t => {
  const f = fixture(t);
  const config = path.join(f.root, 'qianchuan-current-account.json');
  const setConfig = accountId => fs.writeFileSync(config, JSON.stringify({ accountId }), { mode: 0o600 });
  setConfig('2005');
  let reads = 0;
  const engine = { root: f.data, close: async () => {}, qianchuanCumulativeSpend: async (advertiser, room) => {
    reads++;
    assert.ok(advertiser === '2005');
    assert.ok(room.id === f.room.id);
    setConfig('2006');
    return { roomId: room.id, accountVerified: true, streamState: 'live', unit: '元', amount: '4.10',
      scope: 'fixture-live-overall-v1', sampledAt: new Date().toISOString() };
  } };
  const collector = new Collector(f.store, engine);
  try {
    await assert.rejects(collector.refreshHourly(f.account.id, f.room.id), /已保存的目标户/);
    assert.equal(reads, 1);
    assert.equal(f.store.cumulativeSpendFacts(f.account.id).length, 0);
    assert.equal(f.store.qianchuanCumulativeCoverage(f.account.id).latestReason, 'account_mismatch');
    await assert.rejects(collector.refreshHourly(f.account.id, f.room.id), /已保存的目标户/);
    assert.equal(reads, 1);
  } finally { await collector.close(); f.detach(); }
});

test('existing collector cadence feeds the official-page snapshots into the durable difference path', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-12T01:04:00.000Z') });
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'qianchuan-current-account.json'), JSON.stringify({ accountId: '2005' }), { mode: 0o600 });
  let reads = 0;
  const responses = {
    identity: { data: { author_id: f.account.uid } }, account: { data: { account_name: f.account.name } },
    rooms: { data: { card_list: [{ room_info: { room_id: f.room.id, room_status: 2 } }] } },
    base: { data: { room_status: 2 } }, core: { data: {} }, products: { data: {} },
  };
  const engine = { root: f.data, close: async () => {}, request: async (_id, task) => structuredClone(responses[task]),
    qianchuanCumulativeSpend: async (advertiser, room) => {
      assert.ok(advertiser === '2005' && room.id === f.room.id);
      return { accountVerified: true, roomId: room.id, streamState: 'live', scope: 'fixture-live-overall-v1',
        unit: '元', amount: reads++ ? '3.10' : '1.80', sampledAt: new Date().toISOString() };
    } };
  const collector = new Collector(f.store, engine);
  try {
    collector.tick();
    await collector.busy.get(f.account.id);
    assert.equal(reads, 1);
    assert.equal(f.store.cumulativeSpendFacts(f.account.id).length, 0);
    t.mock.timers.tick(59 * 60_000);
    collector.tick();
    assert.equal(collector.busy.has(f.account.id), false);
    t.mock.timers.tick(60_000);
    collector.tick();
    await collector.busy.get(f.account.id);
    const [fact] = f.store.cumulativeSpendFacts(f.account.id);
    assert.equal(reads, 2);
    assert.equal(fact?.value, 1.3);
    assert.equal(collector.state().qianchuanCumulativeCoverage[f.account.id].latestStatus, 'derived');
    assert.equal(f.store.hourly(f.account.id, f.room.id).some(row => row.source === '巨量千川'), false);
  } finally { await collector.close(); f.detach(); }
});
