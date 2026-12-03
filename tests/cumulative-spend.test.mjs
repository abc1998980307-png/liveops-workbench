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

function collectorFixture(t) {
  const f = fixture(t);
  // The account resolver honors LIVEOPS_DATA_ROOT before the engine root.
  const roots = { LIVEOPS_DATA_ROOT: f.root, LIVEOPS_RPA_DATA: f.data };
  for (const [key, value] of Object.entries(roots)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  f.setAdvertiser = accountId => fs.writeFileSync(path.join(f.root, 'qianchuan-current-account.json'),
    JSON.stringify({ accountId }), { mode: 0o600 });
  return f;
}

test('raw observations survive restart without calculating differences or rewriting old facts', t => {
  const f = fixture(t);
  const old = '{"fixture":"retained legacy fact"}';
  f.store.db.prepare('INSERT INTO cumulative_spend_facts VALUES (?,?,?,?,?)')
    .run(f.account.id, f.room.id, 'old-start', 'old-end', old);
  assert.equal(f.read('2026-03-12T09:14:01+08:00', '4.10').status, 'captured');
  f.reopen();
  assert.equal(f.read('2026-03-12T10:15:22+08:00', '5.30').status, 'captured');
  assert.equal(f.read('2026-03-12T12:15:22+08:00', '0.00').status, 'captured');
  const rows = f.store.db.prepare('SELECT json FROM cumulative_spend_samples ORDER BY sampled_at').all()
    .map(row => JSON.parse(row.json));
  assert.deepEqual(rows.map(row => row.amount), ['4.10', '5.30', '0.00']);
  assert.deepEqual(rows.map(row => row.unit), ['元', '元', '元']);
  assert.equal(f.store.db.prepare('SELECT json FROM cumulative_spend_facts').get().json, old);
});

test('duplicate, conflicting and late reads preserve the first original observation', t => {
  const f = fixture(t), at = '2026-01-12T11:13:00+08:00';
  assert.equal(f.read(at, '0.10').status, 'captured');
  assert.equal(f.read(at, '0.10').status, 'duplicate');
  assert.equal(f.read(at, '42').status, 'conflict');
  assert.equal(f.read('2026-01-12T10:13:00+08:00', '0.01').status, 'late');
  assert.equal(f.store.latestCumulativeSpendSample(f.account.id, f.room.id).amount, '0.10');
  assert.deepEqual(f.store.cumulativeSpendFacts(f.account.id), []);
});

test('failed and unknown readings stay distinct from visible zero and never derive growth', t => {
  const f = fixture(t);
  assert.equal(f.read('2026-01-12T08:13:00+08:00', null,
    { sample: { ok: false, error: 'challenge' } }).status, 'read_failed');
  assert.equal(f.store.latestCumulativeSpendSample(f.account.id, f.room.id).amount, undefined);
  assert.equal(f.read('2026-01-12T09:13:00+08:00', '0.00').status, 'captured');
  assert.throws(() => f.read('2026-01-12T10:13:00+08:00', '2.00', { sample: { unit: '' } }), /口径/);
  assert.throws(() => f.read('2026-01-12T10:13:00+08:00', '2.00', { sample: { display: '-' } }), /口径/);
  assert.deepEqual(f.store.cumulativeSpendFacts(f.account.id), []);
});

test('collector reads saved mapping, rechecks it after the page read, and sanitizes failures', async t => {
  const f = collectorFixture(t);
  f.setAdvertiser('2005');
  let reads = 0;
  const engine = { root: f.data, close: async () => {}, qianchuanCumulativeSpend: async (advertiser, room) => {
    reads++;
    assert.ok(advertiser === '2005');
    assert.ok(room.id === f.room.id);
    f.setAdvertiser('2006');
    return { roomId: room.id, accountVerified: true, streamState: 'live', unit: '元', amount: '4.10',
      scope: 'fixture-live-overall-v1', sampledAt: new Date().toISOString() };
  } };
  const collector = new Collector(f.store, engine);
  try {
    const mismatch = { kind: 'account_mismatch', message: /已保存的目标户/ };
    await assert.rejects(collector.refreshHourly(f.account.id, f.room.id), mismatch);
    assert.equal(reads, 1);
    assert.equal(f.store.cumulativeSpendFacts(f.account.id).length, 0);
    assert.equal(f.store.qianchuanCumulativeCoverage(f.account.id).latestReason, 'account_mismatch');
    await assert.rejects(collector.refreshHourly(f.account.id, f.room.id), mismatch);
    assert.equal(reads, 1);
  } finally { await collector.close(); f.detach(); }
});

test('existing hourly collector cadence stores the visible cumulative originals without differences', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-12T01:04:00.000Z') });
  const f = collectorFixture(t);
  f.setAdvertiser('2005');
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
    assert.equal(reads, 2);
    assert.deepEqual(f.store.cumulativeSpendFacts(f.account.id), []);
    const values = f.store.db.prepare('SELECT json FROM cumulative_spend_samples ORDER BY sampled_at').all()
      .map(row => JSON.parse(row.json).amount);
    assert.deepEqual(values, ['1.80', '3.10']);
    assert.equal(collector.state().qianchuanCumulativeCoverage[f.account.id].latestStatus, 'captured');
    assert.equal(f.store.hourly(f.account.id, f.room.id).some(row => row.source === '巨量千川'), false);
  } finally { await collector.close(); f.detach(); }
});
