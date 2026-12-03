import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Collector } from '../rpa/collector.mjs';
import { FeishuSync } from '../rpa/feishu.mjs';
import { saveFactLocation } from '../rpa/hourly-fact.mjs';
import { normalizeSnapshot } from '../rpa/model.mjs';
import { Store } from '../rpa/store.mjs';

const account = { id: '3385a016-82a5-4438-ab2e-cb0abbfeea9b', uid: '960320393707584',
  name: '麦奇说-同步背单词', enabled: false, state: 'paused' };
const room = { id: '20001', title: '合成场次', state: 'live' };
const iso = time => `2026-12-01T${time}:00.000Z`;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hourly-enable-fixture-'));
  const store = new Store(root);
  const collector = new Collector(store, {
    async request(id, task) {
      assert.equal(id, account.id);
      if (task === 'identity') return { data: { author_id: account.uid } };
      if (task === 'account') return { data: { account_name: account.name } };
      assert.fail(`Unexpected synthetic request: ${task}`);
    },
    async close() {},
  });
  const noNetwork = () => assert.fail('Unexpected Feishu connection');
  collector.feishu.clientFactory = noNetwork;
  collector.start = id => {
    assert.equal(store.account(id).enabled, true);
    return { ok: true, queued: true };
  };
  store.save(account);
  store.setTargetName(account.name);
  store.saveRoom(account.id, room);
  saveFactLocation(path.join(root, 'hourly-fact-table.json'), 'appFixture', 'tblHourly');
  const configure = (id = account.id) => collector.command('feishu.config', {
    url: 'https://fixture.feishu.cn/base/appFixture?table=tblSession',
    appId: 'cli_fixture', appSecret: 'fixture-secret', accountIds: [id],
  });
  const at = time => t.mock.timers.setTime(Date.parse(iso(time)));
  const snapshot = (time, value) => {
    at(time);
    const results = {
      base: { ok: true, body: { data: { room_status: 2 } } },
      core: { ok: true, body: { data: { online_user_cnt: { value, value_str: String(value), unit: '人' } } } },
    };
    store.snapshot(account.id, room.id, normalizeSnapshot(results), results);
  };
  const monitor = enabled => collector.command('monitor', { id: account.id, enabled });
  const reopenFeishu = () => new FeishuSync(store, { clientFactory: noNetwork });
  const readCutoff = () => JSON.parse(store.db.prepare('SELECT json FROM feishu_config WHERE id=1').get().json);
  t.after(async () => {
    try { await collector.close(); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  t.mock.timers.enable({ apis: ['Date'], now: new Date(iso('00:00')) });
  return { store, collector, at, snapshot, monitor, configure, reopenFeishu, readCutoff };
}

test('turning on the selected account persists a fresh cutoff and only queues later first reads', async t => {
  const f = fixture(t);
  await f.configure();
  f.snapshot('00:05', 1);
  f.snapshot('01:05', 2);
  assert.deepEqual(f.collector.feishu.pendingHourly(), []);
  f.at('01:20');
  await f.monitor(true);
  assert.equal(f.readCutoff().hourlySince, iso('01:20'));
  assert.equal(f.readCutoff().hourlySinceAccountId, account.id);
  assert.equal(f.readCutoff().enabled, false, 'account enable does not change the Feishu switch');
  f.snapshot('01:35', 3);
  f.snapshot('02:05', 4);
  await f.monitor(true);
  const reloaded = f.reopenFeishu();
  assert.equal(reloaded.config.hourlySince, iso('01:20'));
  assert.deepEqual(reloaded.pendingHourly().map(row => row.sampledAt), [iso('02:05')]);

  await f.monitor(false);
  f.snapshot('03:05', 5);
  f.at('03:20');
  await f.monitor(true);
  assert.equal(f.readCutoff().hourlySince, iso('03:20'));
  f.snapshot('04:05', 6);
  assert.deepEqual(f.collector.feishu.pendingHourly().map(row => row.sampledAt), [iso('04:05')]);
});

test('an unselected or ambiguous account cannot arm hourly delivery', async t => {
  const f = fixture(t);
  const other = f.store.save({ ...account, id: 'fixture-other', uid: '12345', name: `${account.name}备用` });
  await f.configure(other.id);
  await f.monitor(true);
  assert.equal(f.readCutoff().hourlySince, null);
  await f.monitor(false);

  f.store.save({ ...other, name: account.name });
  await f.configure();
  await f.monitor(true);
  assert.equal(f.readCutoff().hourlySince, null);
  assert.deepEqual(f.collector.feishu.pendingHourly(), []);
});
