import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FeishuClient, FeishuError } from './feishu.mjs';
import { compassCumulativeOriginals, cumulativeFactFields, cumulativeFactHour, encodeFactFields, factTable,
  factSchemaTypes, listTables, qianchuanCumulativeOriginal } from './hourly-fact.mjs';
import { exactInstant } from './cumulative-spend.mjs';

const ID = /^[A-Za-z0-9_-]+$/;

function privateJson(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 4096 || (process.platform !== 'win32' && (stat.mode & 0o077)))
    throw new Error('小时事实表定位文件权限或格式无效');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function factDestination(root, store, typed = false) {
  const target = factTable(typed);
  const location = privateJson(path.join(root, target.filename));
  const legacy = path.join(root, factTable(false).filename);
  const otherDestination = typed && fs.existsSync(legacy) ? privateJson(legacy) : null;
  const saved = store.db.prepare('SELECT json FROM feishu_config WHERE id=1').get();
  if (!saved) throw new Error('本机飞书应用配置不存在');
  const config = JSON.parse(saved.json);
  if (location.tableName !== target.tableName || location.schemaVersion !== target.schemaVersion ||
      !ID.test(location.appToken || '') || !ID.test(location.tableId || '') ||
      location.tableId === config.tableId || location.tableId === config.reviewTableId ||
      (location.appToken === otherDestination?.appToken && location.tableId === otherDestination.tableId) ||
      location.appToken !== config.appToken || !config.appId || !config.appSecret)
    throw new Error('小时事实表定位与本机应用配置不一致');
  return { appId: config.appId, appSecret: config.appSecret,
    appToken: location.appToken, tableId: location.tableId };
}

function verifyIdentity(account) {
  if (!account.uid || account.observedUidMatchesStored !== true ||
      !Number.isFinite(Date.parse(account.verifiedAt || '')))
    throw new Error('小时事实账号映射未经核验');
}

function sessionKey(account, room) {
  return `session:${crypto.createHash('sha256').update(`${account.uid}:${room.id}`).digest('hex').slice(0, 24)}`;
}

function factConfig(store) {
  return JSON.parse(store.db.prepare('SELECT json FROM feishu_config WHERE id=1').get()?.json || '{}');
}

// A single exact, UID-confirmed current connection. Similar names never bind.
export function currentFactAccount(store) {
  const target = store.targetName();
  const accounts = store.db.prepare('SELECT json FROM accounts').all().map(item => JSON.parse(item.json))
    .filter(item => !item.archivedAt);
  const matches = accounts.filter(item => item.name === target || item.observedName === target);
  const config = factConfig(store);
  if (!target || matches.length !== 1 || matches[0].name !== target || matches[0].observedName !== target ||
      !['ready', 'paused', 'partial'].includes(matches[0].state) ||
      !config.accountIds?.includes(matches[0].id)) throw new Error('小时事实目标账号无法唯一确认');
  verifyIdentity(matches[0]);
  return matches[0];
}

export function prepareFactRows(store, since) {
  if (!exactInstant(since)) throw new Error('必须提供明确的 ISO 采样起点，避免隐式历史回填');
  const account = currentFactAccount(store);
  const config = factConfig(store);
  if (config.hourlySinceAccountId != null) {
    if (config.hourlySinceAccountId !== account.id || !exactInstant(config.hourlySince))
      throw new Error('小时累计原值起点与当前账号不一致');
    if (config.hourlySince > since) since = config.hourlySince;
  }
  const snapshots = store.db.prepare(`SELECT room,time,json FROM snapshots WHERE account=? AND time>=?
    ORDER BY time,id`).all(account.id, new Date(cumulativeFactHour(since)).toISOString());
  const spendByRoomHour = new Map();
  const samples = store.db.prepare(`SELECT room,sampled_at,json FROM cumulative_spend_samples
    WHERE account=? AND status='captured' AND sampled_at>=? ORDER BY sampled_at`).all(account.id, since);
  const hourKey = (room, at) => `${room}:${cumulativeFactHour(at)}`;
  const rooms = new Map();
  for (const row of snapshots) {
    if (!rooms.has(row.room)) rooms.set(row.room, store.room(account.id, row.room));
  }
  for (const stored of samples) {
    const room = rooms.get(stored.room);
    if (!room) continue;
    let row;
    try { row = JSON.parse(stored.json); }
    catch { continue; }
    if (row?.account !== account.id || row.room !== room.id || row.sampledAt !== stored.sampled_at ||
        row.sessionKey !== sessionKey(account, room)) continue;
    const spend = qianchuanCumulativeOriginal(row);
    if (!spend) continue;
    const key = hourKey(room.id, row.sampledAt);
    if (!spendByRoomHour.has(key)) spendByRoomHour.set(key, []);
    spendByRoomHour.get(key).push(spend);
  }
  const hours = new Map();
  for (const row of snapshots) {
    const room = rooms.get(row.room);
    if (!room || room.id !== row.room || !/^\d{1,30}$/.test(room.id) || !exactInstant(row.time)) continue;
    const hour = hourKey(room.id, row.time);
    if (hours.has(hour)) continue;
    const snapshot = { ...JSON.parse(row.json), time: row.time };
    if (!['live', 'ended', 'unknown'].includes(snapshot.state)) continue;
    const metrics = compassCumulativeOriginals(snapshot, room);
    if (!Object.keys(metrics).length) continue;
    // A successful pre-cutoff read reserves its hour without being delivered.
    if (row.time < since) { hours.set(hour, null); continue; }
    if (metrics.compass_spend?.sampledAt < since) delete metrics.compass_spend;
    if (!Object.keys(metrics).length) { hours.set(hour, null); continue; }
    const qianchuan = spendByRoomHour.get(hour)?.findLast(item => item.sampledAt <= row.time);
    if (qianchuan) metrics.qianchuan_spend = qianchuan;
    const fields = cumulativeFactFields(account, sessionKey(account, room), snapshot, metrics);
    hours.set(hour, { key: fields['同步键'], sampledAt: row.time, fields });
  }
  return [...hours.values()].filter(Boolean);
}

function decimalFieldValue(text) {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) return null;
  const fraction = match[3] || '';
  const digits = (match[2] + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  const significant = digits.replace(/0+$/, '');
  const exponent = BigInt(match[4] || '0') - BigInt(fraction.length) + BigInt(digits.length - significant.length);
  return `${match[1]}${significant}e${exponent}`;
}

function searchFieldValue(actual, expected) {
  // Text writes are strings, but records/search returns ordered text segments.
  if (Array.isArray(actual) && actual.every(part => part?.type === 'text' && typeof part.text === 'string'))
    return actual.map(part => part.text).join('');
  // Numeric cells and millisecond dates: compare decimal strings without rounding.
  if (typeof expected === 'number' && Number.isFinite(expected) && typeof actual === 'string' &&
      decimalFieldValue(actual) === decimalFieldValue(String(expected))) return expected;
  return actual;
}

function sameFields(remote, expected) {
  return remote && Object.entries(expected).every(([name, value]) => {
    const actual = searchFieldValue(remote[name], value);
    return value == null || value === '' ? actual == null || actual === '' : actual === value;
  });
}

function factCreateToken(destination, key) {
  const bytes = crypto.createHash('sha256').update(JSON.stringify([destination, key])).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex', 0, 16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function upsertFact(client, key, fields, token, previous, active) {
  const data = await client.request(`${client.base}/records/search?page_size=2`, { method: 'POST',
    body: { filter: { conjunction: 'and', conditions: [{ field_name: '同步键', operator: 'is', value: [key] }] },
      automatic_fields: false } });
  if (!Array.isArray(data.items)) throw new FeishuError('小时事实查询格式异常');
  if (data.has_more || data.items.length > 1) throw new FeishuError('小时事实同步键远端重复，已停止写入');
  const found = data.items[0];
  if (found && (!ID.test(found.record_id || '') || !found.fields))
    throw new FeishuError('小时事实远端记录格式异常，已停止写入');
  if (found && sameFields(found.fields, fields)) return found.record_id;
  if (!found && previous)
    throw new FeishuError('小时事实已交付记录在远端缺失，已保留冲突');
  if (found) throw new FeishuError('小时累计原值已固定，远端内容不一致，已保留冲突');
  if (!active()) throw new FeishuError('小时累计原值身份或同步状态已变化，已停止写入');
  const route = client.base + '/records?client_token=' + token;
  const result = await client.request(route, { method: 'POST', body: { fields } });
  if (!ID.test(result.record?.record_id || ''))
    throw new FeishuError('小时事实写入响应缺少记录 ID，待按同步键核对');
  return result.record.record_id;
}

export class HourlyFactSync {
  constructor(root, store, { fetcher = globalThis.fetch, now = () => Date.now(), typed = false } = {}) {
    this.root = root; this.store = store; this.fetcher = fetcher; this.now = now; this.typed = typed;
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const file = path.join(root, 'hourly-fact-delivery.sqlite');
    this.db = new DatabaseSync(file);
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS delivery (destination TEXT NOT NULL, key TEXT NOT NULL, sampled_at TEXT NOT NULL,
        fields TEXT NOT NULL, record TEXT NOT NULL, delivered_at TEXT NOT NULL, PRIMARY KEY(destination,key));
      CREATE TABLE IF NOT EXISTS attempt (destination TEXT NOT NULL, key TEXT NOT NULL, sampled_at TEXT NOT NULL,
        fields TEXT NOT NULL, token TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', PRIMARY KEY(destination,key));`);
  }
  close() { this.db.close(); }
  async sync({ since, limit = 20, active = () => true } = {}) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = await this.run({ since, limit, active });
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      // Failed attempts and their backoff remain durable after an API error.
      try { this.db.exec('COMMIT'); } catch { this.db.exec('ROLLBACK'); }
      throw error;
    }
  }
  async run({ since, limit, active }) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('小时事实单次写入上限无效');
    const prepared = prepareFactRows(this.store, since);
    if (!prepared.length) return { delivered: 0, pending: 0, deferred: 0 };
    const owner = currentFactAccount(this.store);
    const hourlyConfig = factConfig(this.store);
    const config = factDestination(this.root, this.store, this.typed);
    const current = () => {
      if (!active()) return false;
      try {
        const next = currentFactAccount(this.store), destination = factDestination(this.root, this.store, this.typed);
        const latest = factConfig(this.store);
        return next.id === owner.id && next.uid === owner.uid && next.name === owner.name &&
          latest.hourlySince === hourlyConfig.hourlySince && latest.hourlySinceAccountId === hourlyConfig.hourlySinceAccountId &&
          Object.keys(config).every(key => destination[key] === config[key]);
      }
      catch { return false; }
    };
    if (!current()) return { delivered: 0, pending: 0, deferred: 0 };
    const destination = `${config.appToken}:${config.tableId}`;
    const client = new FeishuClient(config, this.fetcher);
    const matching = (await listTables(client)).filter(table => table.table_id === config.tableId &&
      table.name === factTable(this.typed).tableName);
    if (matching.length !== 1) throw new FeishuError('小时事实表远端身份不一致，已停止写入');
    const names = [...new Set(prepared.flatMap(row => Object.keys(row.fields)))];
    const types = factSchemaTypes(await client.fields(), { names });
    for (const item of prepared) {
      const fields = encodeFactFields(item.fields, types);
      const json = JSON.stringify(fields);
      const delivered = this.db.prepare('SELECT fields FROM delivery WHERE destination=? AND key=?').get(destination, item.key);
      if (delivered?.fields === json) continue;
      const pending = this.db.prepare('SELECT fields FROM attempt WHERE destination=? AND key=?')
        .get(destination, item.key);
      if (delivered || pending && pending.fields !== json)
        throw new Error('小时累计原值已固定，不允许同同步键改写');
      if (!pending)
        this.db.prepare('INSERT INTO attempt(destination,key,sampled_at,fields,token) VALUES (?,?,?,?,?)')
          .run(destination, item.key, item.sampledAt, json, factCreateToken(destination, item.key));
    }
    const eligible = new Set(prepared.map(row => row.key));
    const due = this.db.prepare('SELECT * FROM attempt WHERE destination=? AND retry_at<=? ORDER BY sampled_at,key')
      .all(destination, this.now()).filter(row => eligible.has(row.key)).slice(0, limit);
    let deliveredCount = 0;
    for (const attempt of due) {
      if (!current()) break;
      const previous = this.db.prepare('SELECT fields FROM delivery WHERE destination=? AND key=?')
        .get(destination, attempt.key);
      try {
        const record = await upsertFact(client, attempt.key, JSON.parse(attempt.fields), attempt.token,
          previous ? JSON.parse(previous.fields) : null, current);
        this.db.exec('SAVEPOINT delivered');
        try {
          this.db.prepare(`INSERT INTO delivery VALUES (?,?,?,?,?,?) ON CONFLICT(destination,key) DO UPDATE SET
            sampled_at=excluded.sampled_at,fields=excluded.fields,record=excluded.record,delivered_at=excluded.delivered_at`)
            .run(destination, attempt.key, attempt.sampled_at, attempt.fields, record, new Date(this.now()).toISOString());
          this.db.prepare('DELETE FROM attempt WHERE destination=? AND key=?').run(destination, attempt.key);
          this.db.exec('RELEASE delivered');
        } catch (error) { this.db.exec('ROLLBACK TO delivered'); this.db.exec('RELEASE delivered'); throw error; }
        deliveredCount++;
      } catch (error) {
        const failures = attempt.failures + 1;
        const delay = Math.min(600, 30 * 2 ** Math.min(failures - 1, 5)) * 1000;
        this.db.prepare('UPDATE attempt SET failures=?,retry_at=?,error=? WHERE destination=? AND key=?')
          .run(failures, this.now() + delay, error instanceof FeishuError ? error.message.slice(0, 300) :
            '小时事实本地处理失败', destination, attempt.key);
        throw error;
      }
    }
    return { delivered: deliveredCount,
      pending: this.db.prepare('SELECT COUNT(*) AS n FROM attempt WHERE destination=?').get(destination).n,
      deferred: this.db.prepare('SELECT COUNT(*) AS n FROM attempt WHERE destination=? AND retry_at>?').get(destination, this.now()).n };
  }
}
