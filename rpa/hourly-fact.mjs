import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FeishuClient, FeishuError } from './feishu.mjs';
import { METRICS } from './model.mjs';
import { CUMULATIVE_GRAIN, CUMULATIVE_SOURCE, CUMULATIVE_VERSION, CUMULATIVE_ZONE, MAX_WINDOW_DRIFT_MS,
  SNAPSHOT_SOURCE, exactInstant, windowKindFor } from './cumulative-spend.mjs';

export const FACT_TABLE_NAME = '小时事实表';
export const TYPED_FACT_TABLE_NAME = '小时事实表（数字日期）';
export const FACT_VIEW_NAME = '小时事实';
export const factTable = typed => typed
  ? { tableName: TYPED_FACT_TABLE_NAME, filename: 'hourly-fact-table-v2.json', schemaVersion: 2 }
  : { tableName: FACT_TABLE_NAME, filename: 'hourly-fact-table.json', schemaVersion: 1 };
export const DELTA_VALUE_FIELD = '累计快照差值消耗（元）';
export const DELTA_START_FIELD = '采样窗口开始（北京时间）';
export const DELTA_END_FIELD = '采样窗口结束（北京时间）';
export const FACT_METRICS = Object.freeze({
  stat_cost: ['官方小时消耗（元）', '巨量千川', '官方小时'],
  online_user_cnt: ['边界快照·在线人数', '电商罗盘', '边界快照'],
  watch_ucnt: ['边界快照·进入人数', '电商罗盘', '边界快照'],
  pay_ucnt: ['边界快照·支付人数', '电商罗盘', '边界快照'],
  pay_amt: ['边界快照·成交金额', '电商罗盘', '边界快照'],
  pay_combo_cnt: ['边界快照·成交订单', '电商罗盘', '边界快照'],
  avg_watch_duration: ['边界快照·人均观看时长', '电商罗盘', '边界快照'],
  follow_anchor_ucnt: ['边界快照·新增关注', '电商罗盘', '边界快照'],
});
export const FACT_FIELDS = [
  '同步键', '账号稳定键', '平台', '场次稳定键', '小时开始（北京时间）', '小时结束（北京时间）',
  '版本', '来源', '粒度', '采集状态', '同步状态', '采样时间',
  ...Object.values(FACT_METRICS).map(([name]) => name), '指标可信性',
];
const DELTA_TYPES = Object.freeze({ 推导方式: 1, 千川账户稳定键: 1, 累计口径稳定键: 1, 窗口类型: 1,
  [DELTA_START_FIELD]: 5, [DELTA_END_FIELD]: 5, [DELTA_VALUE_FIELD]: 2 });
export const CUMULATIVE_VALUE_FIELD = '累计原值';
export const CUMULATIVE_FIELDS = ['账号名称', CUMULATIVE_VALUE_FIELD, '累计可见文本', '累计单位', '累计指标'];
export const TYPED_FACT_FIELDS = [...FACT_FIELDS, ...Object.keys(DELTA_TYPES), ...CUMULATIVE_FIELDS];
export const FACT_NUMBER_FIELDS = Object.freeze([...Object.values(FACT_METRICS).map(([name]) => name), DELTA_VALUE_FIELD, CUMULATIVE_VALUE_FIELD]);
export const FACT_DATE_FIELDS = Object.freeze(['小时开始（北京时间）', '小时结束（北京时间）', '采样时间',
  DELTA_START_FIELD, DELTA_END_FIELD]);
const ID = /^[A-Za-z0-9_-]+$/;
const HOUR = /^\d{4}-\d{2}-\d{2} \d{2}:00:00$/;
const HOUR_MS = 3600000;
const shanghaiWindow = time => new Date(time + 8 * HOUR_MS).toISOString().slice(0, -1).replace('T', ' ');

export function accountStableKey(uid) {
  if (!/^\d{1,30}$/.test(String(uid))) throw new Error('账号身份未核验');
  return `account:${crypto.createHash('sha256').update(String(uid)).digest('hex').slice(0, 24)}`;
}

export function factKey({ accountKey, platform, sessionKey, hourStart, hourEnd, version }) {
  if (!/^account:[a-f0-9]{24}$/.test(accountKey) || !['电商罗盘', '巨量千川'].includes(platform) ||
      !/^session:[a-f0-9]{24}$/.test(sessionKey) || !HOUR.test(hourStart) || !HOUR.test(hourEnd) ||
      !['live', 'post-live', 'unknown'].includes(version) ||
      Date.parse(hourEnd.replace(' ', 'T') + '+08:00') - Date.parse(hourStart.replace(' ', 'T') + '+08:00') !== 3600000)
    throw new Error('小时事实同步维度无效');
  return JSON.stringify([accountKey, platform, sessionKey, hourStart, hourEnd, version]);
}

export function factFields({ accountUid, platform, sessionKey, hourStart, hourEnd, version,
  source, grain, status, sampledAt, metrics = {} }) {
  if (!((platform === '巨量千川' && source === '巨量千川' && grain === '官方小时') ||
        (platform === '电商罗盘' && source === '电商罗盘' && grain === '边界快照')))
    throw new Error('来源与粒度未核验');
  if (!['已读取', '缺失', '失败'].includes(status) || !Number.isFinite(Date.parse(sampledAt)))
    throw new Error('采集状态或采样时间无效');
  const accountKey = accountStableKey(accountUid);
  const fields = {
    同步键: factKey({ accountKey, platform, sessionKey, hourStart, hourEnd, version }),
    账号稳定键: accountKey, 平台: platform, 场次稳定键: sessionKey,
    '小时开始（北京时间）': hourStart, '小时结束（北京时间）': hourEnd,
    版本: version, 来源: source, 粒度: grain, 采集状态: status,
    同步状态: '待同步', 采样时间: sampledAt,
  };
  const trust = {};
  for (const [name] of Object.values(FACT_METRICS)) fields[name] = '';
  for (const [key, item] of Object.entries(metrics)) {
    const spec = FACT_METRICS[key];
    if (!spec || spec[1] !== source || spec[2] !== grain) throw new Error('指标来源或粒度未核验');
    if (!item || !['已读取', '缺失', '失败'].includes(item.status)) throw new Error('指标状态无效');
    if (key === 'stat_cost' && item.status === '已读取' && item.unit !== '元')
      throw new Error('官方小时消耗单位未核验');
    if (item.status === '已读取' && !Number.isFinite(item.value)) throw new Error('可信指标缺少数值');
    fields[spec[0]] = item.status === '已读取' ? String(item.value) : '';
    trust[key] = { ...(item.evidence || {}), status: item.status, source, grain,
      unit: String(item.unit || '') };
  }
  fields['指标可信性'] = JSON.stringify(trust);
  return fields;
}

export function deltaFactFields(accountUid, row) {
  const { platform, source, derivation, grain, metricKey, unit, status, timeZone, version, valueKind,
    sessionKey, advertiserKey, scopeKey, windowStart, windowEnd, sampledAt, value, durationMs, windowKind } = row;
  const start = Date.parse(windowStart), end = Date.parse(windowEnd);
  if (platform !== '巨量千川' || source !== CUMULATIVE_SOURCE || derivation !== source || valueKind !== source ||
      grain !== CUMULATIVE_GRAIN || metricKey !== 'stat_cost' || unit !== '元' || status !== '已读取' ||
      timeZone !== CUMULATIVE_ZONE || version !== CUMULATIVE_VERSION ||
      !/^session:[a-f0-9]{24}$/.test(sessionKey) || !/^advertiser:[a-f0-9]{24}$/.test(advertiserKey) ||
      !/^scope:[a-f0-9]{24}$/.test(scopeKey) || !exactInstant(windowStart) || !exactInstant(windowEnd) ||
      windowEnd !== sampledAt || end - start !== durationMs || Math.abs(durationMs - HOUR_MS) > MAX_WINDOW_DRIFT_MS ||
      windowKind !== windowKindFor(windowStart, windowEnd) ||
      shanghaiWindow(start).slice(0, 10) !== shanghaiWindow(end).slice(0, 10) ||
      !Number.isFinite(value) || value < 0 || !Number.isSafeInteger(Math.round(value * 100)) ||
      Math.round(value * 100) / 100 !== value)
    throw new Error('累计快照差值行缺少可核验的采样窗口、口径或数值');
  const accountKey = accountStableKey(accountUid);
  return {
    同步键: JSON.stringify([accountKey, platform, source, sessionKey, advertiserKey, scopeKey, windowStart, windowEnd, version]),
    账号稳定键: accountKey, 平台: platform, 场次稳定键: sessionKey,
    版本: version, 来源: source, 粒度: grain, 采集状态: status, 同步状态: '待同步', 采样时间: sampledAt,
    推导方式: derivation, 千川账户稳定键: advertiserKey, 累计口径稳定键: scopeKey, 窗口类型: windowKind,
    [DELTA_START_FIELD]: shanghaiWindow(start), [DELTA_END_FIELD]: shanghaiWindow(end),
    [DELTA_VALUE_FIELD]: value,
    指标可信性: JSON.stringify({ stat_cost: { status, source, grain, derivation, unit, timeZone,
      accountBinding: '采样前后核对已保存千川户；与罗盘账号为本机保存映射', windowStart, windowEnd, durationMs } }),
  };
}

export function qianchuanCumulativeOriginal(row) {
  if (row.source !== SNAPSHOT_SOURCE || row.error || !exactInstant(row.sampledAt) ||
      !/^session:[a-f0-9]{24}$/.test(row.sessionKey) ||
      !/^advertiser:[a-f0-9]{24}$/.test(row.advertiserKey) ||
      !/^scope:[a-f0-9]{24}$/.test(row.scopeKey) || row.metricKey !== 'stat_cost' ||
      row.unit !== '元' || typeof row.amount !== 'string' || !/^[0-9]+(?:\.[0-9]{1,2})?$/.test(row.amount) ||
      !Number.isSafeInteger(row.cents) || row.cents < 0 || Math.round(Number(row.amount) * 100) !== row.cents ||
      typeof row.display !== 'string' || !/^[¥￥]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?\s*元?$/.test(row.display.trim()) ||
      Number(row.display.replace(/[¥￥,\s元]/g, '')) !== Number(row.amount) ||
      !/^[a-z][a-z0-9_-]{1,79}$/.test(row.scope || '') ||
      row.scopeKey !== `scope:${crypto.createHash('sha256').update(row.scope).digest('hex').slice(0, 24)}` ||
      row.timeZone !== CUMULATIVE_ZONE ||
      !['live', 'ended'].includes(row.streamState))
    return null;
  return { value: row.amount, display: row.display, unit: row.unit, sampledAt: row.sampledAt,
    source: row.source, scope: row.scopeKey, advertiserKey: row.advertiserKey, streamState: row.streamState };
}

const COMPASS_ORIGINAL_SOURCE = '电商罗盘场次快照';
const COMPASS_ORIGINAL_SCOPE = '罗盘场次实时面板';
const CUMULATIVE_VERSION_FIELD = 'hourly_cumulative_v1';
const CUMULATIVE_METRIC_COLUMNS = METRICS.filter(([key]) => Object.hasOwn(FACT_METRICS, key));
export const cumulativeFactHour = sampledAt => Math.floor(Date.parse(sampledAt) / HOUR_MS) * HOUR_MS;

export function compassCumulativeOriginals(snapshot, room) {
  const metrics = {};
  const compass = (value, display, unit, sampledAt = snapshot.time) =>
    ({ value, display, unit, sampledAt, source: COMPASS_ORIGINAL_SOURCE, scope: COMPASS_ORIGINAL_SCOPE });
  if (snapshot.endpoints?.base?.ok === true || snapshot.endpoints?.core?.ok === true) {
    for (const [key] of METRICS) {
      const metric = snapshot.metrics?.find(item => item.key === key);
      if (typeof metric?.display !== 'string' || !metric.display.trim() || metric.display === '—') continue;
      metrics[key] = compass(Number.isFinite(metric.value) ? metric.value : null, metric.display, metric.unit || '');
    }
  }
  if (snapshot.endpoints?.products?.ok === true && Array.isArray(snapshot.products)) {
    metrics.product_count = compass(snapshot.products.length, String(snapshot.products.length), '个');
  }
  const spend = snapshot.spendReconciliation?.compass;
  if (spend?.roomId === room.id && typeof spend.amount === 'string' && /^\d+(?:\.\d+)?$/.test(spend.amount) &&
      typeof spend.display === 'string' && spend.display.trim() && typeof spend.unit === 'string' && spend.unit.trim() &&
      exactInstant(spend.time) && spend.time <= snapshot.time) {
    metrics.compass_spend = compass(spend.amount, spend.display, spend.unit, spend.time);
  }
  return metrics;
}

export function cumulativeFactFields(account, sessionKey, snapshot, metrics) {
  const accountKey = accountStableKey(account.uid);
  const hour = cumulativeFactHour(snapshot.time);
  const hourStart = shanghaiWindow(hour).slice(0, 19), hourEnd = shanghaiWindow(hour + HOUR_MS).slice(0, 19);
  return {
    同步键: JSON.stringify([accountKey, CUMULATIVE_VERSION_FIELD, sessionKey, hourStart]),
    账号稳定键: accountKey, 平台: '电商罗盘', 场次稳定键: sessionKey,
    '小时开始（北京时间）': hourStart, '小时结束（北京时间）': hourEnd,
    版本: CUMULATIVE_VERSION_FIELD, 来源: COMPASS_ORIGINAL_SOURCE, 粒度: '每小时累计原值',
    采集状态: '已读取', 同步状态: '已同步', 采样时间: snapshot.time,
    ...Object.fromEntries(CUMULATIVE_METRIC_COLUMNS.map(([key]) => [FACT_METRICS[key][0], metrics[key]?.value ?? ''])),
    指标可信性: JSON.stringify({ accountName: account.name, streamState: snapshot.state, metrics }),
  };
}

function expectedType(name) {
  return FACT_NUMBER_FIELDS.includes(name) ? 2 : FACT_DATE_FIELDS.includes(name) ? 5 : 1;
}

export function factSchemaTypes(fields, { requireDelta = false, names } = {}) {
  const types = {};
  for (const name of names ?? (requireDelta ? TYPED_FACT_FIELDS : FACT_FIELDS)) {
    const found = fields.filter(field => field.field_name === name);
    const allowed = requireDelta ? [expectedType(name)] : [1, expectedType(name)];
    if (found.length !== 1 || !allowed.includes(found[0].type))
      throw new FeishuError(`小时事实表字段「${name}」缺失、重复或类型不适配，已停止写入`);
    types[name] = found[0].type;
  }
  return types;
}

export function encodeFactFields(fields, types) {
  const encoded = {};
  for (const name of TYPED_FACT_FIELDS) {
    if (!(name in fields)) continue;
    const value = fields[name];
    if (types[name] === 2) {
      if (value === '' || value == null) encoded[name] = null;
      else {
        const number = Number(value);
        if (!Number.isFinite(number)) throw new Error('小时事实数值无效');
        encoded[name] = number;
      }
    } else if (types[name] === 5) {
      if (value === '' || value == null) { encoded[name] = null; continue; }
      const time = name === '采样时间' ? Date.parse(value) : Date.parse(String(value).replace(' ', 'T') + '+08:00');
      if (!Number.isFinite(time)) throw new Error('小时事实日期无效');
      encoded[name] = time;
    } else if (types[name] === 1) encoded[name] = String(value ?? '');
    else throw new Error('小时事实字段类型未经核验');
  }
  return encoded;
}

export function factDashboardSpec(fields) {
  factSchemaTypes(fields, { requireDelta: true });
  const dimensions = ['账号稳定键', '场次稳定键', '千川账户稳定键', '累计口径稳定键', '版本'];
  const filters = { 平台: '巨量千川', 来源: CUMULATIVE_SOURCE, 推导方式: CUMULATIVE_SOURCE, 粒度: CUMULATIVE_GRAIN,
    采集状态: '已读取', 同步状态: '已同步', 版本: CUMULATIVE_VERSION };
  return { tableName: TYPED_FACT_TABLE_NAME, title: '千川消耗 · 累计快照差值', timezone: CUMULATIVE_ZONE,
    filter: { conjunction: 'and', conditions: Object.entries(filters).map(([field_name, value]) =>
      ({ field_name, operator: 'is', value: [value] })) },
    dimensions, windowStart: DELTA_START_FIELD, windowEnd: DELTA_END_FIELD,
    value: DELTA_VALUE_FIELD, aggregation: 'none' };
}

export async function listTables(client) {
  const items = []; let cursor = '';
  for (let page = 0; page < 20; page++) {
    const data = await client.request(`/bitable/v1/apps/${client.config.appToken}/tables?page_size=100${cursor ? '&page_token=' + encodeURIComponent(cursor) : ''}`);
    if (!Array.isArray(data.items)) throw new FeishuError('数据表列表格式异常');
    items.push(...data.items);
    if (!data.has_more) return items;
    if (!data.page_token || data.page_token === cursor) throw new FeishuError('数据表分页异常');
    cursor = data.page_token;
  }
  throw new FeishuError('数据表过多，无法完整核对');
}

export async function ensureFactTable(config, fetcher = globalThis.fetch, expectedTableId = null, { typed = false } = {}) {
  const client = new FeishuClient(config, fetcher);
  const { tableName } = factTable(typed);
  const names = typed ? TYPED_FACT_FIELDS : FACT_FIELDS;
  const typeOf = name => typed ? expectedType(name) : 1;
  const route = `/bitable/v1/apps/${config.appToken}/tables`;
  let matches = (await listTables(client)).filter(item => item.name === tableName);
  if (matches.length > 1) throw new FeishuError('发现多个同名小时事实表，已停止');
  let created = false;
  if (!matches.length) {
    if (expectedTableId) throw new FeishuError('已保存的小时事实表定位与远端不一致');
    try {
      await client.request(route, { method: 'POST', body: { table: { name: tableName,
        default_view_name: FACT_VIEW_NAME, fields: names.map(field_name => ({ field_name, type: typeOf(field_name) })) } } });
      created = true;
    } catch (error) {
      // A lost response may follow a successful create; explicit API errors are terminal.
      if (error.code || !/请求失败或超时/.test(error.message)) throw error;
    }
    matches = (await listTables(client)).filter(item => item.name === tableName);
    if (matches.length !== 1) throw new FeishuError('建表结果无法唯一确认，已停止');
  }
  const tableId = matches[0].table_id;
  if (!ID.test(tableId || '')) throw new FeishuError('小时事实表定位无效');
  if ([config.tableId, config.reviewTableId, config.otherHourlyFactTableId].includes(tableId))
    throw new FeishuError('小时事实表定位指向其他同步表，已停止适配');
  if (expectedTableId && tableId !== expectedTableId) throw new FeishuError('已保存的小时事实表定位与远端不一致');
  const tableClient = new FeishuClient({ ...config, tableId }, fetcher);
  let fields = await tableClient.fields();
  if (!fields.some(item => item.field_name === '同步键' && item.type === 1))
    throw new FeishuError('同名小时事实表缺少预期主键字段，已停止适配');
  for (const name of names) {
    const found = fields.filter(item => item.field_name === name);
    if (found.length > 1 || found.some(item => item.type !== typeOf(name)))
      throw new FeishuError('小时事实表同名字段类型或数量不符');
  }
  for (const name of names.filter(name => !fields.some(field => field.field_name === name)))
    await tableClient.request(`${tableClient.base}/fields`, { method: 'POST', body: { field_name: name, type: typeOf(name) } });
  fields = await tableClient.fields();
  if (!names.every(name => fields.filter(item => item.field_name === name && item.type === typeOf(name)).length === 1) ||
      fields.filter(item => names.includes(item.field_name)).length !== names.length)
    throw new FeishuError('小时事实表字段核验未通过');
  return { tableId, created, fields: fields.filter(item => names.includes(item.field_name)) };
}

export function saveFactLocation(file, appToken, tableId, { typed = false } = {}) {
  if (!ID.test(appToken || '') || !ID.test(tableId || '')) throw new Error('小时事实表定位无效');
  const { tableName, schemaVersion } = factTable(typed);
  const content = JSON.stringify({ appToken, tableId, tableName, schemaVersion }) + '\n';
  if (fs.existsSync(file)) {
    if (fs.readFileSync(file, 'utf8') === content) return;
    throw new Error('本地小时事实表定位与已保存内容不一致');
  }
  const temporary = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}
